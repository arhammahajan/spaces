import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";
import type {
  LimitAccount,
  LimitNotice,
  LimitsSnapshot,
  UsageLimitWindow,
} from "@spaces/types";
import { createProfileStore } from "../plugins/profile-store";
import {
  defaultSpacesDir,
  effectiveProfileHomePath,
  realHomeDir,
} from "../plugins/profiles";
import type { HarnessPluginRegistry } from "../plugins/registry";
import type {
  HarnessPlugin,
  ProviderUsageLimits,
  QuotaQuery,
} from "../plugins/types";
import {
  discoverNamedProfiles,
  type ProfileStoreLike,
} from "./usage-collector";

export const LIMITS_CACHE_VERSION = 1 as const;
const DEFAULT_MAX_WORKERS = 8;
const DEFAULT_PROBE_TIMEOUT_MS = 12_000;
const MIN_HEADROOM_RECOMMEND_DELTA = 20;
const READY_HEADROOM_THRESHOLD = 50;
const SKIPPED_QUOTA_PROFILE_KINDS = new Set(["api_key", "router"]);

export interface LimitsCollectorOptions {
  registry: HarnessPluginRegistry;
  homeDir?: string;
  spacesDir?: string;
  cachePath?: string;
  maxWorkers?: number;
  probeTimeoutMs?: number;
  fetchFn?: typeof fetch;
  now?: () => number;
  profileStore?: ProfileStoreLike;
}

export interface GetLimitsOptions {
  force?: boolean;
  signal?: AbortSignal;
}

interface PersistedLimitsCache {
  version: number;
  generated_at_ms: number;
  accounts: LimitAccount[];
  notices: LimitNotice[];
}

interface ProbeTarget {
  plugin: HarnessPlugin;
  providerId: string;
  providerOrder: number;
  query: QuotaQuery;
}

interface ProbeOutcome {
  target: ProbeTarget;
  result: ProviderUsageLimits | null;
}

interface MergedAccountState {
  account: LimitAccount;
  providerOrder: number;
  observedAtMs: number;
  creditsObservedAtMs: number;
  profiles: Set<string>;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    return 0;
  }
  if (value > 100) {
    return 100;
  }
  return value;
}

function normalizeWindowKind(kind: string): string {
  switch (kind.trim().toLowerCase()) {
    case "session":
      return "session";
    case "weekly":
      return "weekly";
    case "monthly":
      return "monthly";
    default:
      return "other";
  }
}

function windowKindRank(kind: string): number {
  switch (kind) {
    case "session":
      return 0;
    case "weekly":
      return 1;
    case "monthly":
      return 2;
    default:
      return 3;
  }
}

/**
 * Agent-agnostic window normalization: deduplicates by `id` (keeping higher
 * `used_percent`), clamps `used_percent` to `[0, 100]`, normalizes `kind`,
 * and sorts by kind then `id`. Provider-specific rules are delegated to
 * `plugin.normalizeQuotaWindows`.
 */
function normalizeWindowsGeneric(
  windows: readonly UsageLimitWindow[],
): UsageLimitWindow[] {
  if (windows.length === 0) {
    return [];
  }

  const byId = new Map<string, UsageLimitWindow>();
  for (const raw of windows) {
    const id = raw.id.trim();
    if (!id) {
      continue;
    }
    const next: UsageLimitWindow = {
      id,
      label: raw.label.trim(),
      kind: normalizeWindowKind(raw.kind),
      used_percent: clampPercent(raw.used_percent),
      ...(raw.duration_mins !== undefined &&
      Number.isFinite(raw.duration_mins) &&
      raw.duration_mins > 0
        ? { duration_mins: Math.trunc(raw.duration_mins) }
        : {}),
      ...(raw.resets_at_ms !== undefined &&
      Number.isFinite(raw.resets_at_ms) &&
      raw.resets_at_ms > 0
        ? { resets_at_ms: raw.resets_at_ms }
        : {}),
    };

    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, next);
      continue;
    }

    if (next.used_percent > existing.used_percent) {
      byId.set(id, {
        ...next,
        label: next.label || existing.label,
        ...(next.duration_mins !== undefined
          ? { duration_mins: next.duration_mins }
          : existing.duration_mins !== undefined
            ? { duration_mins: existing.duration_mins }
            : {}),
        ...(next.resets_at_ms !== undefined
          ? { resets_at_ms: next.resets_at_ms }
          : existing.resets_at_ms !== undefined
            ? { resets_at_ms: existing.resets_at_ms }
            : {}),
      });
    } else {
      byId.set(id, {
        ...existing,
        label: existing.label || next.label,
        ...(existing.duration_mins !== undefined
          ? { duration_mins: existing.duration_mins }
          : next.duration_mins !== undefined
            ? { duration_mins: next.duration_mins }
            : {}),
        ...(existing.resets_at_ms !== undefined
          ? { resets_at_ms: existing.resets_at_ms }
          : next.resets_at_ms !== undefined
            ? { resets_at_ms: next.resets_at_ms }
            : {}),
      });
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    const kr = windowKindRank(a.kind) - windowKindRank(b.kind);
    if (kr !== 0) {
      return kr;
    }
    return a.id.localeCompare(b.id);
  });
}

function normalizeWindowsForPlugin(
  plugin: HarnessPlugin | undefined,
  windows: readonly UsageLimitWindow[],
): UsageLimitWindow[] {
  const generic = normalizeWindowsGeneric(windows);
  if (plugin?.normalizeQuotaWindows) {
    return plugin.normalizeQuotaWindows(generic);
  }
  return generic;
}

function cloneAccount(acc: LimitAccount): LimitAccount {
  return {
    ...acc,
    profiles: acc.profiles.slice(),
    windows: acc.windows.map((w) => ({ ...w })),
    ...(acc.reset_credits ? { reset_credits: { ...acc.reset_credits } } : {}),
  };
}

function buildIdentityKey(
  provider: string,
  profile: string,
  res: ProviderUsageLimits,
): string {
  const fp = res.credentialFingerprint?.trim();
  const email = res.email?.trim().toLowerCase();
  const suffix = fp || email || profile;
  return `${provider}:${suffix}`;
}

function shouldSkipQuotaProbeForKind(kind: string | undefined): boolean {
  return kind !== undefined && SKIPPED_QUOTA_PROFILE_KINDS.has(kind.trim().toLowerCase());
}

function computeAccountHeadroom(account: LimitAccount): number {
  let minHeadroom = 100;
  for (const w of account.windows) {
    const remaining = 100 - clampPercent(w.used_percent);
    if (remaining < minHeadroom) {
      minHeadroom = remaining;
    }
  }
  return minHeadroom;
}

function isHeadroomEligible(account: LimitAccount): boolean {
  const unavailable = (account as { unavailable?: unknown }).unavailable;
  return !unavailable && !account.stale && account.windows.length > 0;
}

/**
 * Annotates multi-account providers in-place with `recommended` and
 * `headroom_hint` based on minimum remaining quota headroom across windows.
 */
export function annotateQuotaHeadroom(accounts: LimitAccount[]): void {
  const byProvider = new Map<string, Array<{ account: LimitAccount; headroom: number }>>();

  for (const account of accounts) {
    delete account.recommended;
    delete account.headroom_hint;

    if (!isHeadroomEligible(account)) {
      continue;
    }

    const provider = account.provider.trim().toLowerCase();
    const headroom = computeAccountHeadroom(account);
    let group = byProvider.get(provider);
    if (!group) {
      group = [];
      byProvider.set(provider, group);
    }
    group.push({ account, headroom });
  }

  for (const group of byProvider.values()) {
    if (group.length < 2) {
      continue;
    }

    let best = group[0]!;
    let worst = group[0]!;
    for (let i = 1; i < group.length; i += 1) {
      const entry = group[i]!;
      if (
        entry.headroom > best.headroom ||
        (entry.headroom === best.headroom &&
          !best.account.profiles.includes("default") &&
          entry.account.profiles.includes("default"))
      ) {
        best = entry;
      }
      if (entry.headroom < worst.headroom) {
        worst = entry;
      }
    }

    const defaultEntry = group.find((entry) => entry.account.profiles.includes("default"));
    const baseline =
      defaultEntry && defaultEntry !== best ? defaultEntry : worst;

    if (best.headroom - baseline.headroom >= MIN_HEADROOM_RECOMMEND_DELTA) {
      best.account.recommended = true;
      best.account.headroom_hint = "most_room";
    }

    for (const entry of group) {
      if (
        entry.account.headroom_hint !== "most_room" &&
        entry.headroom >= READY_HEADROOM_THRESHOLD
      ) {
        entry.account.headroom_hint = "ready";
      }
    }
  }
}

function loadLimitsCache(cachePath: string): LimitsSnapshot | null {
  if (!cachePath || !existsSync(cachePath)) {
    return null;
  }
  try {
    const raw = readFileSync(cachePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedLimitsCache>;
    if (
      parsed.version !== LIMITS_CACHE_VERSION ||
      typeof parsed.generated_at_ms !== "number" ||
      !Array.isArray(parsed.accounts) ||
      !Array.isArray(parsed.notices)
    ) {
      return null;
    }
    return {
      generated_at_ms: parsed.generated_at_ms,
      accounts: parsed.accounts,
      notices: parsed.notices,
    };
  } catch {
    return null;
  }
}

function saveLimitsCacheAtomic(cachePath: string, snapshot: LimitsSnapshot): void {
  if (!cachePath) {
    return;
  }
  const dir = path.dirname(cachePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const payload: PersistedLimitsCache = {
    version: LIMITS_CACHE_VERSION,
    generated_at_ms: snapshot.generated_at_ms,
    accounts: snapshot.accounts,
    notices: snapshot.notices,
  };
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  const tmpPath = path.join(
    dir,
    `.usage-limits-cache-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
  );

  try {
    writeFileSync(tmpPath, body, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, cachePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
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

/**
 * 100% agent-agnostic usage-limits collector: discovers profiles for every
 * registered plugin implementing `readQuota`, probes in parallel with bounded
 * concurrency and per-probe timeouts, delegates window normalization to
 * `plugin.normalizeQuotaWindows?`, deduplicates accounts by `identity_key`,
 * preserves stale last-good accounts on transient failures, and persists an
 * atomic `0600` disk cache.
 */
export class LimitsCollector {
  private readonly registry: HarnessPluginRegistry;
  private readonly homeDir?: string;
  private readonly spacesDir?: string;
  private readonly cachePath?: string;
  private readonly maxWorkers: number;
  private readonly probeTimeoutMs: number;
  private readonly fetchFn?: typeof fetch;
  private readonly now: () => number;
  private readonly profileStore?: ProfileStoreLike;

  private cached: LimitsSnapshot | null = null;
  private inflight: Promise<LimitsSnapshot> | null = null;

  constructor(opts: LimitsCollectorOptions) {
    this.registry = opts.registry;
    this.homeDir = opts.homeDir;
    this.spacesDir = opts.spacesDir;
    this.cachePath = opts.cachePath;
    this.maxWorkers = Math.max(1, opts.maxWorkers ?? DEFAULT_MAX_WORKERS);
    this.probeTimeoutMs = Math.max(100, opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
    this.fetchFn = opts.fetchFn;
    this.now = opts.now ?? Date.now;
    this.profileStore = opts.profileStore;
  }

  private resolvePaths(): { realHome: string; spacesDir: string; cachePath: string } {
    const realHome = realHomeDir(this.homeDir);
    const spacesDir =
      this.spacesDir?.trim() ||
      (this.homeDir ? path.join(realHome, ".spaces") : defaultSpacesDir(realHome));
    const cachePath =
      this.cachePath?.trim() || path.join(spacesDir, "usage-limits-cache.json");
    return { realHome, spacesDir, cachePath };
  }

  async getLimits(opts: GetLimitsOptions = {}): Promise<LimitsSnapshot> {
    const force = opts.force ?? false;
    const { cachePath } = this.resolvePaths();

    if (!force) {
      if (this.cached) {
        return this.cached;
      }
      const disk = loadLimitsCache(cachePath);
      if (disk) {
        this.cached = disk;
        return disk;
      }
    }

    if (this.inflight) {
      return this.inflight;
    }

    const previous = this.cached ?? loadLimitsCache(cachePath);
    const promise = this.probeLive(previous, opts.signal).finally(() => {
      this.inflight = null;
    });
    this.inflight = promise;
    return promise;
  }

  private buildTargets(realHome: string, spacesDir: string): ProbeTarget[] {
    const targets: ProbeTarget[] = [];
    const plugins = this.registry.runtimePlugins();

    for (let i = 0; i < plugins.length; i += 1) {
      const plugin = plugins[i]!;
      if (typeof plugin.readQuota !== "function") {
        continue;
      }
      const providerId = plugin.spec.id.trim().toLowerCase();

      const store = this.profileStore ?? createProfileStore({ homeDir: realHome, spacesDir });

      // 1. Default profile
      const defaultCfg = store.get(providerId, "default");
      if ((!defaultCfg || defaultCfg.enabled) && !shouldSkipQuotaProbeForKind(defaultCfg?.kind)) {
        targets.push({
          plugin,
          providerId,
          providerOrder: i,
          query: {
            profile: "default",
            displayName: defaultCfg?.displayName ?? "Default",
            homeDir:
              effectiveProfileHomePath(providerId, defaultCfg, realHome) ?? realHome,
            realHomeDir: realHome,
            isDefault: true,
            ...(defaultCfg && Object.keys(defaultCfg.env).length > 0
              ? { env: { ...defaultCfg.env } }
              : {}),
            ...(defaultCfg?.binaryPath ? { binaryPath: defaultCfg.binaryPath } : {}),
            mode: "live",
            ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
          },
        });
      }

      // 2. Named profiles under <spacesDir>/profiles/<agent>/<name>
      const named = discoverNamedProfiles(
        providerId,
        realHome,
        spacesDir,
        store,
      );
      for (const prof of named) {
        if (shouldSkipQuotaProbeForKind(prof.kind)) {
          continue;
        }
        targets.push({
          plugin,
          providerId,
          providerOrder: i,
          query: {
            profile: prof.name,
            ...(prof.displayName ? { displayName: prof.displayName } : {}),
            homeDir: prof.homeDir,
            realHomeDir: realHome,
            isDefault: false,
            ...(prof.env ? { env: prof.env } : {}),
            ...(prof.binaryPath ? { binaryPath: prof.binaryPath } : {}),
            mode: "live",
            ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
          },
        });
      }
    }

    return targets;
  }

  private async probeLive(
    previous: LimitsSnapshot | null,
    callerSignal?: AbortSignal,
  ): Promise<LimitsSnapshot> {
    const nowMs = this.now();
    const { realHome, spacesDir, cachePath } = this.resolvePaths();
    const targets = this.buildTargets(realHome, spacesDir);
    const outcomes: Array<ProbeOutcome | undefined> = new Array(targets.length);

    await runWithConcurrency(targets, this.maxWorkers, async (target, idx) => {
      if (callerSignal?.aborted) {
        return;
      }

      const timeoutSignal = AbortSignal.timeout(this.probeTimeoutMs);
      const signal = callerSignal
        ? AbortSignal.any([timeoutSignal, callerSignal])
        : timeoutSignal;

      try {
        const res = await target.plugin.readQuota!({
          ...target.query,
          signal,
        });
        outcomes[idx] = { target, result: res };
      } catch (err) {
        const message =
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : "Quota probe failed.";
        outcomes[idx] = {
          target,
          result: {
            provider: target.providerId,
            profile: target.query.profile,
            ...(target.query.displayName
              ? { displayName: target.query.displayName }
              : {}),
            source: "probe",
            observedAtMs: nowMs,
            windows: [],
            unavailable: {
              reason: "probe_failed",
              message,
            },
          },
        };
      }
    });

    const snapshot = this.normalizeAndMerge(outcomes, previous, nowMs);
    try {
      saveLimitsCacheAtomic(cachePath, snapshot);
    } catch {
      // Cache persistence is best-effort; never fail returning the live snapshot.
    }

    this.cached = snapshot;
    return snapshot;
  }

  private normalizeAndMerge(
    outcomes: readonly (ProbeOutcome | undefined)[],
    previous: LimitsSnapshot | null,
    nowMs: number,
  ): LimitsSnapshot {
    const providerOrderById = new Map<string, number>();
    const pluginById = new Map<string, HarnessPlugin>();
    const plugins = this.registry.runtimePlugins();
    for (let i = 0; i < plugins.length; i += 1) {
      const p = plugins[i]!;
      const id = p.spec.id.trim().toLowerCase();
      providerOrderById.set(id, i);
      pluginById.set(id, p);
    }

    const prevByKey = new Map<string, LimitAccount>();
    const prevByProviderProfile = new Map<string, LimitAccount>();
    if (previous) {
      for (const acc of previous.accounts) {
        if (!acc.identity_key || (acc.windows.length === 0 && !acc.reset_credits)) {
          continue;
        }
        prevByKey.set(acc.identity_key, acc);
        const prov = acc.provider.trim().toLowerCase();
        for (const prof of acc.profiles) {
          const trimmed = prof.trim();
          if (trimmed) {
            prevByProviderProfile.set(`${prov}\0${trimmed}`, acc);
          }
        }
      }
    }

    const live = new Map<string, MergedAccountState>();
    const staleFallbacks = new Map<string, MergedAccountState>();
    const notices: LimitNotice[] = [];
    const seenNotices = new Set<string>();

    const addNotice = (notice: LimitNotice) => {
      const key = `${notice.provider}\0${notice.profile}\0${notice.reason}\0${notice.message}`;
      if (seenNotices.has(key)) {
        return;
      }
      seenNotices.add(key);
      notices.push(notice);
    };

    for (const outcome of outcomes) {
      if (!outcome || !outcome.result) {
        continue;
      }
      const { target, result: res } = outcome;
      const provider = (res.provider || target.providerId).trim().toLowerCase();
      const profile = (res.profile || target.query.profile || "default").trim();
      const idKey = buildIdentityKey(provider, profile, res);
      const plugin = pluginById.get(provider) ?? target.plugin;
      const providerOrder = providerOrderById.get(provider) ?? target.providerOrder;

      if (res.unavailable) {
        if (res.unavailable.reason === "unsupported") {
          continue;
        }

        const reason = res.unavailable.reason;
        const message = res.unavailable.message.trim() || "Could not read limits.";
        addNotice({ provider, profile, reason, message });

        if (reason === "probe_failed" || reason === "rate_limited") {
          let prev = prevByKey.get(idKey);
          if (!prev) {
            prev = prevByProviderProfile.get(`${provider}\0${profile}`);
          }
          if (prev) {
            const prevKey = prev.identity_key;
            const existingStale = staleFallbacks.get(prevKey);
            if (!existingStale) {
              const cloned = cloneAccount(prev);
              cloned.stale = true;
              cloned.windows = normalizeWindowsForPlugin(plugin, cloned.windows);
              const profSet = new Set<string>(cloned.profiles.filter((p) => p.trim()));
              profSet.add(profile);
              staleFallbacks.set(prevKey, {
                account: cloned,
                providerOrder,
                observedAtMs: cloned.observed_at_ms,
                creditsObservedAtMs: cloned.reset_credits ? cloned.observed_at_ms : 0,
                profiles: profSet,
              });
            } else {
              existingStale.profiles.add(profile);
            }
          }
        }
        continue;
      }

      const windows = normalizeWindowsForPlugin(plugin, res.windows);
      if (windows.length === 0 && !res.resetCredits) {
        continue;
      }

      const observedAtMs =
        Number.isFinite(res.observedAtMs) && res.observedAtMs > 0
          ? res.observedAtMs
          : nowMs;
      const displayName = (res.displayName ?? target.query.displayName)?.trim() || undefined;
      const email = res.email?.trim() || undefined;
      const plan = res.plan?.trim() || undefined;
      const source = res.source.trim() || "probe";

      const existing = live.get(idKey);
      if (!existing) {
        const account: LimitAccount = {
          provider,
          identity_key: idKey,
          profiles: [profile],
          ...(displayName ? { display_name: displayName } : {}),
          ...(email ? { email } : {}),
          ...(plan ? { plan } : {}),
          source,
          observed_at_ms: observedAtMs,
          stale: false,
          windows,
          ...(res.resetCredits ? { reset_credits: { ...res.resetCredits } } : {}),
        };
        live.set(idKey, {
          account,
          providerOrder,
          observedAtMs,
          creditsObservedAtMs: res.resetCredits ? observedAtMs : 0,
          profiles: new Set([profile]),
        });
        continue;
      }

      existing.profiles.add(profile);
      if (observedAtMs > existing.observedAtMs) {
        existing.observedAtMs = observedAtMs;
        existing.account.observed_at_ms = observedAtMs;
        existing.account.windows = windows;
        if (source) {
          existing.account.source = source;
        }
      }
      if (!existing.account.display_name && displayName) {
        existing.account.display_name = displayName;
      }
      if (!existing.account.email && email) {
        existing.account.email = email;
      }
      if (!existing.account.plan && plan) {
        existing.account.plan = plan;
      }
      if (
        res.resetCredits &&
        (!existing.account.reset_credits || observedAtMs > existing.creditsObservedAtMs)
      ) {
        existing.account.reset_credits = { ...res.resetCredits };
        existing.creditsObservedAtMs = observedAtMs;
      }
    }

    const merged: MergedAccountState[] = [];
    for (const st of live.values()) {
      st.account.profiles = Array.from(st.profiles).sort((a, b) => a.localeCompare(b));
      merged.push(st);
    }
    for (const [key, st] of staleFallbacks) {
      if (live.has(key)) {
        continue;
      }
      st.account.profiles = Array.from(st.profiles).sort((a, b) => a.localeCompare(b));
      merged.push(st);
    }

    merged.sort((a, b) => {
      if (a.providerOrder !== b.providerOrder) {
        return a.providerOrder - b.providerOrder;
      }
      const pc = a.account.provider.localeCompare(b.account.provider);
      if (pc !== 0) {
        return pc;
      }
      const na = (
        a.account.display_name ||
        a.account.email ||
        a.account.identity_key
      ).toLowerCase();
      const nb = (
        b.account.display_name ||
        b.account.email ||
        b.account.identity_key
      ).toLowerCase();
      const nc = na.localeCompare(nb);
      if (nc !== 0) {
        return nc;
      }
      return a.account.identity_key.localeCompare(b.account.identity_key);
    });

    notices.sort((a, b) => {
      const pc = a.provider.localeCompare(b.provider);
      if (pc !== 0) return pc;
      const prc = a.profile.localeCompare(b.profile);
      if (prc !== 0) return prc;
      const rc = a.reason.localeCompare(b.reason);
      if (rc !== 0) return rc;
      return a.message.localeCompare(b.message);
    });

    const accounts = merged.map((m) => m.account);
    annotateQuotaHeadroom(accounts);

    return {
      generated_at_ms: nowMs,
      accounts,
      notices,
    };
  }
}
