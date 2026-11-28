import { existsSync, readdirSync } from "node:fs";
import * as path from "node:path";
import type { PlanConfig, UsageReport } from "@spaces/types";
import {
  defaultSpacesDir,
  loadProfileConfig,
  realHomeDir,
} from "../plugins/profiles";
import type { HarnessPluginRegistry } from "../plugins/registry";
import type {
  HarnessPlugin,
  UsageFileCache,
  UsageRecordInput,
} from "../plugins/types";
import type { SpacesStore } from "../store/db";
import { aggregateUsageReport, type CostEstimator } from "./aggregator";

export const USAGE_REPORT_META_KEY = "usage_report_v1" as const;
export const USAGE_RETENTION_DAYS = 92;
const DEFAULT_TTL_MS = 30_000;
const DEFAULT_MAX_WORKERS = 6;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface UsageCollectorOptions {
  registry: HarnessPluginRegistry;
  store: SpacesStore;
  estimator?: CostEstimator;
  ensureRates?: () => Promise<void>;
  homeDir?: string;
  spacesDir?: string;
  ttlMs?: number;
  maxWorkers?: number;
  plans?: readonly PlanConfig[];
  now?: () => number;
}

export interface GetUsageReportOptions {
  force?: boolean;
  windowDays?: number;
  signal?: AbortSignal;
}

export interface DiscoveredProfile {
  name: string;
  displayName?: string;
  homeDir: string;
  env?: Record<string, string>;
  binaryPath?: string;
}

/**
 * Discovers enabled named profiles for `agentId` under:
 * 1. `<spacesDir>/profiles/<agentId>/<name>`
 * 2. `<realHome>/.harness/profiles/<agentId>/<name>`
 *
 * Profiles in `<spacesDir>` take precedence over `.harness` when both exist.
 */
export function discoverNamedProfiles(
  agentId: string,
  realHome: string,
  spacesDir: string,
): DiscoveredProfile[] {
  const normAgent = agentId.trim().toLowerCase();
  if (!normAgent || !realHome) {
    return [];
  }

  const roots = [
    path.join(spacesDir, "profiles", normAgent),
    path.join(realHome, ".harness", "profiles", normAgent),
  ];

  const seen = new Set<string>();
  const out: DiscoveredProfile[] = [];

  for (const root of roots) {
    if (!existsSync(root)) {
      continue;
    }
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const name = entry.name.trim();
      if (!name || name === "default" || name.startsWith(".") || seen.has(name)) {
        continue;
      }
      seen.add(name);

      const cfg = loadProfileConfig(normAgent, name, { homeDir: realHome, spacesDir });
      if (cfg && !cfg.enabled) {
        continue;
      }

      const profileRoot = path.join(root, name);
      const defaultHomeSubdir = path.join(profileRoot, "home");
      const resolvedHome =
        cfg?.shadowHomePath ??
        cfg?.homePath ??
        (existsSync(defaultHomeSubdir) ? defaultHomeSubdir : profileRoot);

      out.push({
        name,
        ...(cfg?.displayName ? { displayName: cfg.displayName } : {}),
        homeDir: resolvedHome,
        ...(cfg && Object.keys(cfg.env).length > 0 ? { env: { ...cfg.env } } : {}),
        ...(cfg?.binaryPath ? { binaryPath: cfg.binaryPath } : {}),
      });
    }
  }

  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const concurrency = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;

  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) {
        return;
      }
      await worker(items[idx]!, idx);
    }
  });

  await Promise.all(workers);
}

interface ScanJob {
  plugin: HarnessPlugin;
  providerId: string;
  homeDir: string;
  profile?: string;
  isRealHome: boolean;
  env?: Record<string, string>;
}

/**
 * Orchestrates incremental historical usage scanning across all registered
 * `HarnessPlugin` implementations with SQLite persistence, 92-day retention
 * pruning, instant cold-open snapshots, TTL caching, and singleflight
 * coalescing.
 */
export class UsageCollector {
  private readonly registry: HarnessPluginRegistry;
  private readonly store: SpacesStore;
  private readonly estimator?: CostEstimator;
  private readonly ensureRates?: () => Promise<void>;
  private readonly homeDir?: string;
  private readonly spacesDir?: string;
  private readonly ttlMs: number;
  private readonly maxWorkers: number;
  private readonly plans?: readonly PlanConfig[];
  private readonly now: () => number;

  private cached: UsageReport | null = null;
  private cachedAtMs = 0;
  private hasCached = false;
  private readonly inflight = new Map<number, Promise<UsageReport>>();

  constructor(opts: UsageCollectorOptions) {
    this.registry = opts.registry;
    this.store = opts.store;
    this.estimator = opts.estimator;
    this.ensureRates = opts.ensureRates;
    this.homeDir = opts.homeDir;
    this.spacesDir = opts.spacesDir;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.maxWorkers = Math.max(1, opts.maxWorkers ?? DEFAULT_MAX_WORKERS);
    this.plans = opts.plans;
    this.now = opts.now ?? Date.now;
  }

  async getReport(opts: GetUsageReportOptions = {}): Promise<UsageReport> {
    const force = opts.force ?? false;
    const windowDays = Math.max(
      1,
      Math.floor(
        opts.windowDays !== undefined && Number.isFinite(opts.windowDays)
          ? opts.windowDays
          : 30,
      ),
    );
    const nowMs = this.now();

    // 1. In-memory TTL cache hit
    if (
      !force &&
      this.hasCached &&
      this.cached &&
      this.cached.window_days === windowDays &&
      nowMs - this.cachedAtMs < this.ttlMs
    ) {
      return this.cached;
    }

    // 2. Fast cold-open from persisted SQLite usage_meta
    if (!force && !this.hasCached) {
      const persisted = this.store.getUsageMeta<UsageReport>(USAGE_REPORT_META_KEY);
      if (
        persisted &&
        persisted.value.window_days === windowDays &&
        nowMs - persisted.updatedAtMs < this.ttlMs
      ) {
        this.cached = persisted.value;
        this.cachedAtMs = persisted.updatedAtMs;
        this.hasCached = true;
        return persisted.value;
      }
    }

    // 3. Singleflight coalescing for concurrent scans
    const existing = this.inflight.get(windowDays);
    if (existing) {
      return existing;
    }

    const promise = this.runScan(windowDays, opts.signal).finally(() => {
      this.inflight.delete(windowDays);
    });
    this.inflight.set(windowDays, promise);
    return promise;
  }

  private async runScan(
    windowDays: number,
    signal?: AbortSignal,
  ): Promise<UsageReport> {
    const nowMs = this.now();
    const cutoffMs = nowMs - USAGE_RETENTION_DAYS * DAY_MS;

    if (this.ensureRates) {
      try {
        await this.ensureRates();
      } catch {
        // Proceed with whatever rates are currently loaded (or unpriced).
      }
    }

    const realHome = realHomeDir(this.homeDir);
    const spacesDir =
      this.spacesDir?.trim() ||
      (this.homeDir ? path.join(realHome, ".spaces") : defaultSpacesDir(realHome));

    const jobs: ScanJob[] = [];
    for (const plugin of this.registry.runtimePlugins()) {
      if (typeof plugin.readUsage !== "function") {
        continue;
      }
      const providerId = plugin.spec.id.trim().toLowerCase();
      if (realHome) {
        jobs.push({
          plugin,
          providerId,
          homeDir: realHome,
          isRealHome: true,
        });
      }
      for (const prof of discoverNamedProfiles(providerId, realHome, spacesDir)) {
        if (prof.homeDir && prof.homeDir !== realHome) {
          jobs.push({
            plugin,
            providerId,
            homeDir: prof.homeDir,
            profile: prof.name,
            isRealHome: false,
            ...(prof.env ? { env: prof.env } : {}),
          });
        }
      }
    }

    const baseCache = this.store.asUsageFileCache();
    const cacheUsedByProvider = new Set<string>();
    const nonCacheRecordsByProvider = new Map<string, UsageRecordInput[]>();

    await runWithConcurrency(jobs, this.maxWorkers, async (job) => {
      if (signal?.aborted) {
        return;
      }

      let touchedCache = false;
      const trackedCache: UsageFileCache = {
        get: (filePath) => {
          const hit = baseCache.get(filePath);
          if (hit) {
            touchedCache = true;
          }
          return hit;
        },
        put: (entry) => {
          touchedCache = true;
          baseCache.put(entry);
        },
      };

      try {
        const scanned = await job.plugin.readUsage!({
          homeDir: job.homeDir,
          ...(job.profile ? { profile: job.profile } : {}),
          sinceMs: cutoffMs,
          isRealHome: job.isRealHome,
          cache: trackedCache,
          ...(job.env ? { env: job.env } : {}),
          ...(signal ? { signal } : {}),
        });

        if (touchedCache) {
          cacheUsedByProvider.add(job.providerId);
          return;
        }

        if (scanned.length > 0) {
          const normalized = scanned.map((rec) => ({
            ...rec,
            provider: rec.provider.trim() || job.providerId,
            ...(!rec.profile && job.profile ? { profile: job.profile } : {}),
          }));
          const bucket = nonCacheRecordsByProvider.get(job.providerId) ?? [];
          bucket.push(...normalized);
          nonCacheRecordsByProvider.set(job.providerId, bucket);
        }
      } catch {
        // Isolate per-plugin scan failures so other providers still report.
      }
    });

    // Persist records for providers that did not manage persistence via UsageFileCache.
    for (const [providerId, recs] of nonCacheRecordsByProvider) {
      if (!cacheUsedByProvider.has(providerId)) {
        this.store.replaceProviderUsageRecords(providerId, recs);
      }
    }

    // Prune records and cached files older than 92 days.
    this.store.pruneUsageBefore(cutoffMs);

    const retainedRecords = this.store.listUsageRecords(0);
    const report = aggregateUsageReport(retainedRecords, {
      nowMs,
      windowDays,
      estimator: this.estimator,
      plans: this.plans,
    });

    this.store.setUsageMeta(USAGE_REPORT_META_KEY, report, nowMs);

    this.cached = report;
    this.cachedAtMs = nowMs;
    this.hasCached = true;

    return report;
  }
}
