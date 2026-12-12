import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LimitAccount, UsageLimitWindow } from "@spaces/types";
import { HarnessPluginRegistry } from "../plugins/registry";
import type {
  HarnessPlugin,
  HarnessProfileConfig,
  ProviderUsageLimits,
  QuotaQuery,
  UsageRecordInput,
  UsageScanOptions,
} from "../plugins/types";
import { SpacesStore } from "../store/db";
import { aggregateUsageReport, type CostEstimator } from "./aggregator";
import { sha256Fingerprint } from "./helpers";
import { annotateQuotaHeadroom, LimitsCollector } from "./limits-collector";
import {
  discoverNamedProfiles,
  type ProfileStoreLike,
  USAGE_REPORT_META_KEY,
  UsageCollector,
} from "./usage-collector";

const HOUR_MS = 3_600_000;
const FIVE_HOUR_MS = 5 * HOUR_MS;
const DAY_MS = 24 * HOUR_MS;

const tempDirs: string[] = [];

function makeTempDir(prefix = "spaces-telemetry-test-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeFakePlugin(opts: {
  id: string;
  readUsage?: (scanOpts: UsageScanOptions) => Promise<UsageRecordInput[]> | UsageRecordInput[];
  readQuota?: (q: QuotaQuery) => Promise<ProviderUsageLimits | null> | ProviderUsageLimits | null;
  normalizeQuotaWindows?: (windows: UsageLimitWindow[]) => UsageLimitWindow[];
}): HarnessPlugin {
  return {
    spec: {
      id: opts.id,
      aliases: [],
      displayApp: opts.id,
      cliDisplayApp: opts.id,
      binary: opts.id,
      screenManifestId: opts.id,
      oscAuthority: false,
      positionalResume: false,
      uniqueExplicitSessions: false,
      titlePrefixes: [],
      mcpTargets: [],
    },
    resumeArgs: () => [],
    ...(opts.readUsage ? { readUsage: opts.readUsage } : {}),
    ...(opts.readQuota ? { readQuota: opts.readQuota } : {}),
    ...(opts.normalizeQuotaWindows
      ? { normalizeQuotaWindows: opts.normalizeQuotaWindows }
      : {}),
    buildInteractiveLaunch: () => ({
      argv: [opts.id],
      env: {},
      unsetEnv: [],
      cwd: "/",
    }),
    startHeadless: () => {
      throw new Error("not implemented");
    },
    stopAndFlush: async () => null,
    readDelta: () => ({
      nextCursor: { sessionPath: "", byteOffset: 0 },
      turns: [],
    }),
  };
}

function makeRecord(overrides: Partial<UsageRecordInput> = {}): UsageRecordInput {
  return {
    filePath: "/tmp/log.jsonl",
    provider: "alpha",
    sessionId: "sess-1",
    cwd: "/work/repo-a",
    model: "model-pro",
    tsMs: Date.UTC(2026, 4, 15, 12, 0, 0),
    uncachedInput: 1000,
    cachedInput: 500,
    cacheCreation: 200,
    outputTokens: 300,
    reasoningTokens: 100,
    ...overrides,
  };
}

const mockEstimator: CostEstimator = {
  isLoaded: () => true,
  estimateCost: (model, tokens, speed) => {
    if (model === "unpriced-model") {
      return { costUsd: 0, cacheSavingsUsd: 0, priced: false };
    }
    const mult = speed === "fast" ? 2 : 1;
    // Simple deterministic math: $1/1k uncached, $0.1/1k cached, $0.5/1k cacheCreation, $2/1k output
    const costUsd =
      ((tokens.uncachedInput * 1.0 +
        tokens.cachedInput * 0.1 +
        tokens.cacheCreation * 0.5 +
        tokens.outputTokens * 2.0) /
        1000) *
      mult;
    // Savings from cached input vs uncached input: $0.9/1k
    const cacheSavingsUsd = ((tokens.cachedInput * 0.9) / 1000) * mult;
    return { costUsd, cacheSavingsUsd, priced: true };
  },
};

describe("aggregateUsageReport", () => {
  test("deduplicates by dedupeKey, filters by windowDays, and aggregates totals/daily/hourly/providers/models/projects/sessions/tools", () => {
    // 2026-05-15T12:30:00Z
    const nowMs = Date.UTC(2026, 4, 15, 12, 30, 0);

    const records: UsageRecordInput[] = [
      // Duplicate pair (same dedupeKey) -> only first counted
      makeRecord({
        dedupeKey: "dup-1",
        provider: "alpha",
        sessionId: "s1",
        cwd: "/work/repo-a",
        model: "model-pro",
        tsMs: Date.UTC(2026, 4, 15, 11, 0, 0),
        uncachedInput: 1000,
        cachedInput: 1000,
        cacheCreation: 0,
        outputTokens: 500,
        reasoningTokens: 0,
        tools: ["read_file", "edit_file", "read_file"],
      }),
      makeRecord({
        dedupeKey: "dup-1",
        provider: "alpha",
        sessionId: "s1",
        cwd: "/work/repo-a",
        model: "model-pro",
        tsMs: Date.UTC(2026, 4, 15, 11, 0, 0),
        uncachedInput: 999999,
        cachedInput: 0,
        cacheCreation: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      }),
      // Higher-cost provider beta with reportedCostUsd
      makeRecord({
        provider: "beta",
        profile: "work",
        sessionId: "s2",
        cwd: "/work/repo-b",
        model: "beta-max",
        tsMs: Date.UTC(2026, 4, 14, 22, 15, 0),
        uncachedInput: 500,
        cachedInput: 2000,
        cacheCreation: 0,
        outputTokens: 1000,
        reasoningTokens: 200,
        reportedCostUsd: 12.5,
        tools: ["bash", "read_file"],
      }),
      // Unpriced model record
      makeRecord({
        provider: "gamma",
        sessionId: "s3",
        cwd: "/work/repo-a",
        model: "unpriced-model",
        tsMs: Date.UTC(2026, 4, 15, 12, 0, 0),
        uncachedInput: 400,
        cachedInput: 0,
        cacheCreation: 0,
        outputTokens: 100,
        reasoningTokens: 0,
      }),
      // Out of 7-day window -> excluded when windowDays = 7
      makeRecord({
        provider: "alpha",
        sessionId: "s-old",
        tsMs: nowMs - 10 * DAY_MS,
        uncachedInput: 5000,
        cachedInput: 0,
        cacheCreation: 0,
        outputTokens: 5000,
        reasoningTokens: 0,
      }),
    ];

    const report = aggregateUsageReport(records, {
      nowMs,
      windowDays: 7,
      estimator: mockEstimator,
      plans: [
        { provider: "beta", name: "Beta Pro", monthly_cost_usd: 20 },
        { provider: "all", name: "All", monthly_cost_usd: 50 },
      ],
    });

    expect(report.generated_at_ms).toBe(nowMs);
    expect(report.window_days).toBe(7);
    expect(report.rates_loaded).toBe(true);
    expect(report.total_turns).toBe(3);
    expect(report.total_sessions).toBe(3);

    // Totals: alpha(1000/1000/0/500/0) + beta(500/2000/0/1000/200) + gamma(400/0/0/100/0)
    expect(report.totals).toEqual({
      uncached_input_tokens: 1900,
      cached_input_tokens: 3000,
      cache_creation_tokens: 0,
      output_tokens: 1600,
      reasoning_tokens: 200,
    });

    // Costs:
    // alpha: (1000*1 + 1000*0.1 + 500*2)/1000 = 2.1, cacheSavings = 0.9
    // beta: reportedCostUsd = 12.5, cacheSavings = 2000*0.9/1000 = 1.8
    // gamma: unpriced = 0
    expect(report.total_cost_usd).toBeCloseTo(14.6, 6);
    expect(report.total_cache_savings_usd).toBeCloseTo(2.7, 6);

    // Daily sorted ascending by YYYY-MM-DD UTC
    expect(report.daily.map((d) => d.date)).toEqual(["2026-05-14", "2026-05-15"]);
    expect(report.daily[0]!.turns).toBe(1);
    expect(report.daily[0]!.sessions).toBe(1);
    expect(report.daily[1]!.turns).toBe(2);
    expect(report.daily[1]!.sessions).toBe(2);

    // Hourly has 24 slots (0..23)
    expect(report.hourly).toHaveLength(24);
    expect(report.hourly[11]!.turns).toBe(1);
    expect(report.hourly[12]!.turns).toBe(1);
    expect(report.hourly[22]!.turns).toBe(1);
    expect(report.hourly[0]!.turns).toBe(0);

    // Providers sorted by cost desc: beta ($12.5) > alpha ($2.1) > gamma ($0)
    expect(report.providers.map((p) => p.provider)).toEqual(["beta", "alpha", "gamma"]);
    expect(report.providers[0]!.priced_turns).toBe(1);
    expect(report.providers[1]!.priced_turns).toBe(1);
    expect(report.providers[2]!.priced_turns).toBe(0);

    // Models
    const gammaModel = report.models.find((m) => m.model === "unpriced-model");
    expect(gammaModel?.priced).toBe(false);
    const alphaModel = report.models.find((m) => m.model === "model-pro");
    expect(alphaModel?.priced).toBe(true);

    // Projects
    expect(report.projects.map((p) => p.name)).toEqual(["repo-b", "repo-a"]);
    expect(report.projects[1]!.sessions).toBe(2);

    // Sessions sorted by last_active_ms desc
    expect(report.sessions.map((s) => s.session_id)).toEqual(["s3", "s1", "s2"]);
    expect(report.sessions[2]!.profile).toBe("work");

    // Tools sorted by calls desc
    expect(report.tools).toEqual([
      { name: "read_file", calls: 3 },
      { name: "bash", calls: 1 },
      { name: "edit_file", calls: 1 },
    ]);

    // Plan projections: beta projected_30d = 12.5 * (30/7)
    expect(report.burndown.projections).toHaveLength(2);
    const betaProj = report.burndown.projections[0]!;
    expect(betaProj.provider).toBe("beta");
    expect(betaProj.projected_30d_usd).toBeCloseTo(12.5 * (30 / 7), 5);
    expect(betaProj.value_multiplier).toBeCloseTo((12.5 * (30 / 7)) / 20, 5);
  });

  test("computes streaks, active 5h UTC block burn rate, and recent 5h blocks", () => {
    // Pick a deterministic timestamp 2h into a 5h UTC block:
    // floor(ts / 5h) * 5h + 2h
    const baseSlot = Math.floor(Date.UTC(2026, 4, 20, 10, 0, 0) / FIVE_HOUR_MS);
    const blockStart = baseSlot * FIVE_HOUR_MS;
    const nowMs = blockStart + 2 * HOUR_MS; // 2 hours elapsed, 3 hours remaining

    const records: UsageRecordInput[] = [
      // Older 4-day streak: May 10, 11, 12, 13
      makeRecord({ tsMs: Date.UTC(2026, 4, 10, 8, 0, 0), reportedCostUsd: 1 }),
      makeRecord({ tsMs: Date.UTC(2026, 4, 11, 8, 0, 0), reportedCostUsd: 1 }),
      makeRecord({ tsMs: Date.UTC(2026, 4, 12, 8, 0, 0), reportedCostUsd: 1 }),
      makeRecord({ tsMs: Date.UTC(2026, 4, 13, 8, 0, 0), reportedCostUsd: 1 }),
      // Gap on May 14..17
      // Current 3-day streak: May 18, 19, 20 (today)
      makeRecord({ tsMs: Date.UTC(2026, 4, 18, 9, 0, 0), reportedCostUsd: 2 }),
      makeRecord({ tsMs: Date.UTC(2026, 4, 19, 9, 0, 0), reportedCostUsd: 2 }),
      // Active 5h block: 2 turns totaling 4000 tokens and $4 over 2h -> 2000 tok/hr, $2/hr -> projected 10000 tok, $10
      makeRecord({
        tsMs: blockStart + 30 * 60_000,
        uncachedInput: 1000,
        cachedInput: 0,
        cacheCreation: 0,
        outputTokens: 1000,
        reasoningTokens: 0,
        reportedCostUsd: 2,
      }),
      makeRecord({
        tsMs: blockStart + 90 * 60_000,
        uncachedInput: 1500,
        cachedInput: 0,
        cacheCreation: 0,
        outputTokens: 500,
        reasoningTokens: 0,
        reportedCostUsd: 2,
      }),
    ];

    const report = aggregateUsageReport(records, { nowMs, windowDays: 30 });

    expect(report.burndown.longest_streak_days).toBe(4);
    expect(report.burndown.current_streak_days).toBe(3);
    expect(report.burndown.active_days_30d).toBe(7);

    const active = report.burndown.active_block;
    expect(active).toBeDefined();
    expect(active!.start_ms).toBe(blockStart);
    expect(active!.end_ms).toBe(blockStart + FIVE_HOUR_MS);
    expect(active!.elapsed_ms).toBe(2 * HOUR_MS);
    expect(active!.remaining_ms).toBe(3 * HOUR_MS);
    expect(active!.turns).toBe(2);
    expect(active!.cost_usd).toBeCloseTo(4, 6);
    expect(active!.burn_rate_tokens_per_hr).toBeCloseTo(2000, 6);
    expect(active!.burn_rate_cost_per_hr).toBeCloseTo(2, 6);
    expect(active!.projected_tokens).toBe(10000);
    expect(active!.projected_cost_usd).toBeCloseTo(10, 6);

    // Recent blocks are sorted newest first
    expect(report.burndown.recent_blocks.length).toBeGreaterThanOrEqual(3);
    expect(report.burndown.recent_blocks[0]!.start_ms).toBe(blockStart);
    for (let i = 1; i < report.burndown.recent_blocks.length; i += 1) {
      expect(report.burndown.recent_blocks[i - 1]!.start_ms).toBeGreaterThan(
        report.burndown.recent_blocks[i]!.start_ms,
      );
    }
  });

  test("handles empty input, streak ending yesterday, unpriced estimator, and top-25 tool cap", () => {
    const nowMs = Date.UTC(2026, 4, 20, 12, 0, 0);

    const empty = aggregateUsageReport([], { nowMs });
    expect(empty.total_turns).toBe(0);
    expect(empty.hourly).toHaveLength(24);
    expect(empty.burndown.active_block).toBeUndefined();
    expect(empty.burndown.current_streak_days).toBe(0);
    expect(empty.burndown.longest_streak_days).toBe(0);
    expect(empty.rates_loaded).toBe(false);

    const unloadedEstimator: CostEstimator = {
      isLoaded: () => false,
      estimateCost: () => ({ costUsd: 0, cacheSavingsUsd: 0, priced: false }),
    };

    const manyTools = Array.from({ length: 30 }, (_, i) => `tool_${String(i).padStart(2, "0")}`);
    const report = aggregateUsageReport(
      [
        makeRecord({
          tsMs: Date.UTC(2026, 4, 18, 10, 0, 0),
          tools: manyTools,
        }),
        makeRecord({
          tsMs: Date.UTC(2026, 4, 19, 10, 0, 0),
          tools: ["tool_29", "tool_29"],
        }),
      ],
      { nowMs, estimator: unloadedEstimator },
    );

    expect(report.rates_loaded).toBe(false);
    expect(report.total_cost_usd).toBe(0);
    expect(report.providers[0]!.priced_turns).toBe(0);
    expect(report.models[0]!.priced).toBe(false);
    // Streak ending yesterday (May 18, 19; today is May 20)
    expect(report.burndown.current_streak_days).toBe(2);
    expect(report.burndown.longest_streak_days).toBe(2);
    // Tools capped at 25 with tool_29 first (3 calls)
    expect(report.tools).toHaveLength(25);
    expect(report.tools[0]).toEqual({ name: "tool_29", calls: 3 });
  });
});

describe("UsageCollector", () => {
  test("coalesces concurrent scans (singleflight), respects TTL, supports cold-open from SQLite usage_meta, and prunes >92d records", async () => {
    const tmp = makeTempDir();
    const dbPath = path.join(tmp, "spaces.db");
    const store = new SpacesStore(dbPath);
    try {
      let currentNow = Date.UTC(2026, 4, 20, 12, 0, 0);
      let scanCalls = 0;
      let ratesCalls = 0;

      // Seed an old (>92d) record and a fresh record in SQLite to verify pruning.
      store.putUsageFile(
        {
          path: "/tmp/ancient.jsonl",
          provider: "alpha",
          size: 100,
          mtimeNs: "100",
          resumeOffset: 100,
          guardHash: "0000000000000000",
          records: [
            makeRecord({
              filePath: "/tmp/ancient.jsonl",
              dedupeKey: "ancient-rec",
              provider: "alpha",
              tsMs: currentNow - 100 * DAY_MS,
              reportedCostUsd: 99,
            }),
          ],
        },
        currentNow - 100 * DAY_MS,
      );

      const registry = new HarnessPluginRegistry();
      registry.register(
        makeFakePlugin({
          id: "alpha",
          readUsage: async (opts) => {
            scanCalls += 1;
            // Simulate async work to test singleflight coalescing.
            await Bun.sleep(25);
            const rec = makeRecord({
              filePath: "/tmp/fresh.jsonl",
              dedupeKey: "fresh-rec",
              provider: "alpha",
              tsMs: currentNow - HOUR_MS,
              reportedCostUsd: 3.5,
            });
            opts.cache?.put({
              path: "/tmp/fresh.jsonl",
              provider: "alpha",
              size: 42,
              mtimeNs: "42000",
              resumeOffset: 42,
              guardHash: "1234567890abcdef",
              records: [rec],
            });
            return [rec];
          },
        }),
      );

      const collector = new UsageCollector({
        registry,
        store,
        homeDir: tmp,
        spacesDir: path.join(tmp, ".spaces"),
        ttlMs: 30_000,
        ensureRates: async () => {
          ratesCalls += 1;
        },
        now: () => currentNow,
      });

      // Concurrent calls coalesce into a single scan.
      const [r1, r2, r3] = await Promise.all([
        collector.getReport(),
        collector.getReport(),
        collector.getReport(),
      ]);
      expect(scanCalls).toBe(1);
      expect(ratesCalls).toBe(1);
      expect(r1.total_turns).toBe(1);
      expect(r1.total_cost_usd).toBeCloseTo(3.5, 6);
      expect(r2).toEqual(r1);
      expect(r3).toEqual(r1);

      // Verify >92d record and file were pruned from SQLite.
      expect(store.getUsageFile("/tmp/ancient.jsonl")).toBeUndefined();
      expect(store.listUsageRecords(0).map((r) => r.dedupeKey)).toEqual(["fresh-rec"]);

      // Verify usage_meta was persisted.
      const meta = store.getUsageMeta(USAGE_REPORT_META_KEY);
      expect(meta).not.toBeNull();

      // Within TTL: in-memory hit does not rescan.
      currentNow += 10_000;
      const rCached = await collector.getReport();
      expect(scanCalls).toBe(1);
      expect(rCached.total_cost_usd).toBeCloseTo(3.5, 6);

      // Fresh collector instance cold-opens from SQLite usage_meta without scanning!
      const coldCollector = new UsageCollector({
        registry,
        store,
        homeDir: tmp,
        spacesDir: path.join(tmp, ".spaces"),
        ttlMs: 30_000,
        now: () => currentNow,
      });
      const rCold = await coldCollector.getReport();
      expect(scanCalls).toBe(1);
      expect(rCold.total_cost_usd).toBeCloseTo(3.5, 6);

      // Force bypasses TTL and rescans.
      await collector.getReport({ force: true });
      expect(scanCalls).toBe(2);
    } finally {
      store.close();
    }
  });

  test("persists non-cache plugin records and isolates failing plugins", async () => {
    const tmp = makeTempDir();
    const store = new SpacesStore(path.join(tmp, "spaces.db"));
    try {
      const nowMs = Date.UTC(2026, 4, 20, 12, 0, 0);
      const registry = new HarnessPluginRegistry();
      registry.register(
        makeFakePlugin({
          id: "broken",
          readUsage: async () => {
            throw new Error("boom");
          },
        }),
      );
      registry.register(
        makeFakePlugin({
          id: "direct",
          readUsage: async () => [
            makeRecord({
              provider: "direct",
              dedupeKey: "direct-1",
              tsMs: nowMs - 1000,
              reportedCostUsd: 1.25,
            }),
          ],
        }),
      );

      const collector = new UsageCollector({
        registry,
        store,
        homeDir: tmp,
        spacesDir: path.join(tmp, ".spaces"),
        now: () => nowMs,
      });

      const report = await collector.getReport({ force: true });
      expect(report.total_turns).toBe(1);
      expect(report.total_cost_usd).toBeCloseTo(1.25, 6);
      expect(store.listUsageRecords(0).map((r) => r.dedupeKey)).toEqual(["direct-1"]);
    } finally {
      store.close();
    }
  });
});

describe("LimitsCollector", () => {
  test("discovers profiles, deduplicates via sha256 fingerprint, delegates normalizeQuotaWindows, silently omits unsupported, falls back to stale on failure, and persists 0600 cache", async () => {
    const tmp = makeTempDir();
    const homeDir = path.join(tmp, "home");
    const spacesDir = path.join(homeDir, ".spaces");
    const cachePath = path.join(spacesDir, "usage-limits-cache.json");

    // Create named profiles under <spacesDir>/profiles/:
    // 1. spacesDir profile "work" for prov-a (enabled)
    mkdirSync(path.join(spacesDir, "profiles", "prov-a", "work", "home"), {
      recursive: true,
    });
    writeFileSync(
      path.join(spacesDir, "profiles", "prov-a", "work", "profile.json"),
      JSON.stringify({ display_name: "Work A", enabled: true }),
    );
    // 2. spacesDir profile "api-only" for prov-a (enabled, returns unsupported)
    mkdirSync(path.join(spacesDir, "profiles", "prov-a", "api-only", "home"), {
      recursive: true,
    });
    // 3. disabled profile for prov-a (should be skipped)
    mkdirSync(path.join(spacesDir, "profiles", "prov-a", "disabled-prof"), {
      recursive: true,
    });
    writeFileSync(
      path.join(spacesDir, "profiles", "prov-a", "disabled-prof", "profile.json"),
      JSON.stringify({ enabled: false }),
    );

    const sharedSecret = "sk-super-secret-token-never-persist";
    const sharedFp = sha256Fingerprint("prov-a", sharedSecret);

    let nowMs = Date.UTC(2026, 4, 20, 15, 0, 0);
    let failProvA = false;
    let probeCount = 0;
    const probedProfiles: string[] = [];

    const registry = new HarnessPluginRegistry();

    // prov-a: default + work share the same sha256 fingerprint -> deduped into 1 account;
    // api-only returns unsupported -> silently omitted;
    // custom normalizeQuotaWindows suppresses session window when weekly >= 100.
    registry.register(
      makeFakePlugin({
        id: "prov-a",
        readQuota: async (q) => {
          probeCount += 1;
          probedProfiles.push(`${q.profile}:${q.isDefault}`);
          await Bun.sleep(15);

          if (q.profile === "api-only") {
            return {
              provider: "prov-a",
              profile: "api-only",
              source: "api",
              observedAtMs: nowMs,
              windows: [],
              unavailable: {
                reason: "unsupported",
                message: "API key auth has no quota",
              },
            };
          }

          if (failProvA) {
            return {
              provider: "prov-a",
              profile: q.profile,
              source: "api",
              observedAtMs: nowMs,
              windows: [],
              unavailable: {
                reason: q.profile === "work" ? "rate_limited" : "probe_failed",
                message: "upstream 429/500",
              },
            };
          }

          return {
            provider: "prov-a",
            profile: q.profile,
            displayName: q.displayName,
            email: "dev@example.com",
            plan: "max",
            source: "oauth",
            observedAtMs: q.profile === "work" ? nowMs + 1000 : nowMs,
            credentialFingerprint: sharedFp,
            windows: [
              {
                id: "session_5h",
                label: "5h Session",
                kind: "session",
                used_percent: 42,
                duration_mins: 300,
              },
              {
                id: "weekly_7d",
                label: "7d Weekly",
                kind: "weekly",
                used_percent: 100,
                duration_mins: 10080,
              },
            ],
          };
        },
        normalizeQuotaWindows: (windows) => {
          const weeklyFull = windows.some(
            (w) => w.kind === "weekly" && w.used_percent >= 100,
          );
          if (!weeklyFull) return windows;
          return windows.map((w) =>
            w.kind === "session" ? { ...w, used_percent: 100, label: `${w.label} (weekly cap)` } : w,
          );
        },
      }),
    );

    const collector = new LimitsCollector({
      registry,
      homeDir,
      spacesDir,
      cachePath,
      now: () => nowMs,
    });

    // Singleflight coalescing on initial probe
    const [snap1, snap2] = await Promise.all([
      collector.getLimits(),
      collector.getLimits(),
    ]);
    expect(snap2).toEqual(snap1);
    // 3 enabled profiles probed once each: api-only, default, work (disabled-prof skipped)
    expect(probeCount).toBe(3);
    expect(probedProfiles.sort()).toEqual(["api-only:false", "default:true", "work:false"]);

    // Deduped into 1 account with merged profiles ["default", "work"]
    expect(snap1.accounts).toHaveLength(1);
    expect(snap1.notices).toHaveLength(0); // unsupported silently omitted!
    const acc = snap1.accounts[0]!;
    expect(acc.provider).toBe("prov-a");
    expect(acc.identity_key).toBe(`prov-a:${sharedFp}`);
    expect(acc.profiles).toEqual(["default", "work"]);
    expect(acc.stale).toBe(false);
    // normalizeQuotaWindows was delegated and transformed the session window
    const sessionWin = acc.windows.find((w) => w.id === "session_5h");
    expect(sessionWin?.used_percent).toBe(100);
    expect(sessionWin?.label).toBe("5h Session (weekly cap)");

    // Verify atomic 0600 disk cache exists and contains no raw secret
    const st = statSync(cachePath);
    expect(st.mode & 0o777).toBe(0o600);
    const rawCache = readFileSync(cachePath, "utf8");
    expect(rawCache).not.toContain(sharedSecret);
    expect(rawCache).toContain(sharedFp);

    // Fresh collector instance with !force serves disk cache without probing!
    const coldCollector = new LimitsCollector({
      registry,
      homeDir,
      spacesDir,
      cachePath,
      now: () => nowMs,
    });
    const coldSnap = await coldCollector.getLimits({ force: false });
    expect(probeCount).toBe(3); // no new probes!
    expect(coldSnap.accounts).toHaveLength(1);

    // Now force a probe while prov-a fails -> preserves last-good account as stale + notices!
    failProvA = true;
    nowMs += 60_000;
    const staleSnap = await coldCollector.getLimits({ force: true });
    expect(staleSnap.accounts).toHaveLength(1);
    expect(staleSnap.accounts[0]!.stale).toBe(true);
    expect(staleSnap.accounts[0]!.identity_key).toBe(`prov-a:${sharedFp}`);
    expect(staleSnap.accounts[0]!.profiles).toEqual(["default", "work"]);
    expect(staleSnap.notices).toEqual([
      {
        provider: "prov-a",
        profile: "default",
        reason: "probe_failed",
        message: "upstream 429/500",
      },
      {
        provider: "prov-a",
        profile: "work",
        reason: "rate_limited",
        message: "upstream 429/500",
      },
    ]);
  });

  test("falls back to email/profile identity keys and catches thrown/timed-out probes", async () => {
    const tmp = makeTempDir();
    const homeDir = path.join(tmp, "home");
    const spacesDir = path.join(homeDir, ".spaces");
    const cachePath = path.join(spacesDir, "usage-limits-cache.json");
    const nowMs = Date.UTC(2026, 4, 20, 16, 0, 0);

    const registry = new HarnessPluginRegistry();
    registry.register(
      makeFakePlugin({
        id: "email-prov",
        readQuota: async (q) => ({
          provider: "email-prov",
          profile: q.profile,
          email: "User@Example.COM",
          source: "cli",
          observedAtMs: nowMs,
          windows: [
            { id: "w1", label: "Daily", kind: "other", used_percent: 150 },
            { id: "w1", label: "Daily", kind: "other", used_percent: 25 },
          ],
        }),
      }),
    );
    registry.register(
      makeFakePlugin({
        id: "throwing-prov",
        readQuota: async () => {
          throw new Error("network down");
        },
      }),
    );

    const collector = new LimitsCollector({
      registry,
      homeDir,
      spacesDir,
      cachePath,
      now: () => nowMs,
    });

    const snap = await collector.getLimits({ force: true });
    expect(snap.accounts).toHaveLength(1);
    expect(snap.accounts[0]!.identity_key).toBe("email-prov:user@example.com");
    // Clamped to 100 and deduplicated by id keeping higher used_percent
    expect(snap.accounts[0]!.windows).toEqual([
      { id: "w1", label: "Daily", kind: "other", used_percent: 100 },
    ]);
    expect(snap.notices).toEqual([
      {
        provider: "throwing-prov",
        profile: "default",
        reason: "probe_failed",
        message: "network down",
      },
    ]);
  });

  test("ignores shared default home_path on default profiles so plugins do not double-nest config dirs", async () => {
    const tmp = makeTempDir();
    const homeDir = path.join(tmp, "home");
    const spacesDir = path.join(homeDir, ".spaces");
    const cachePath = path.join(spacesDir, "usage-limits-cache.json");
    const nowMs = Date.UTC(2026, 4, 20, 17, 0, 0);

    // Default profile with home_path set to ~/.codex (the shared default config dir).
    const profileDir = path.join(spacesDir, "profiles", "codex", "default");
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
      path.join(profileDir, "profile.json"),
      JSON.stringify({
        agent: "codex",
        display_name: "Default",
        enabled: true,
        home_path: "~/.codex",
      }),
      "utf8",
    );

    const seenHomeDirs: string[] = [];
    const registry = new HarnessPluginRegistry();
    registry.register(
      makeFakePlugin({
        id: "codex",
        readQuota: async (q) => {
          seenHomeDirs.push(q.homeDir);
          return {
            provider: "codex",
            profile: q.profile,
            source: "api",
            observedAtMs: nowMs,
            windows: [
              { id: "primary", label: "Session", kind: "session", used_percent: 12 },
            ],
          };
        },
      }),
    );

    const collector = new LimitsCollector({
      registry,
      homeDir,
      spacesDir,
      cachePath,
      now: () => nowMs,
    });

    const snap = await collector.getLimits({ force: true });
    expect(seenHomeDirs).toEqual([homeDir]);
    expect(snap.accounts).toHaveLength(1);
    expect(snap.notices).toEqual([]);
  });

  test("skips remote quota probing for explicit kind api_key or router while probing subscription and omitted kind", async () => {
    const tmp = makeTempDir();
    const homeDir = path.join(tmp, "home");
    const spacesDir = path.join(homeDir, ".spaces");
    const cachePath = path.join(spacesDir, "usage-limits-cache.json");
    const nowMs = Date.UTC(2026, 4, 20, 18, 0, 0);

    const writeProfile = (provider: string, name: string, doc: Record<string, unknown>) => {
      const dir = path.join(spacesDir, "profiles", provider, name);
      mkdirSync(path.join(dir, "home"), { recursive: true });
      writeFileSync(path.join(dir, "profile.json"), JSON.stringify(doc), "utf8");
    };

    writeProfile("prov-a", "default", { enabled: true, kind: "api_key" });
    writeProfile("prov-a", "router-prof", { enabled: true, kind: "router" });
    writeProfile("prov-a", "sub-prof", { enabled: true, kind: "subscription" });
    writeProfile("prov-a", "legacy-prof", { enabled: true });

    writeProfile("prov-b", "default", { enabled: true, kind: "router" });
    writeProfile("prov-b", "sub-b", { enabled: true, kind: "subscription" });

    const probed: string[] = [];
    const registry = new HarnessPluginRegistry();

    for (const id of ["prov-a", "prov-b", "prov-c"]) {
      registry.register(
        makeFakePlugin({
          id,
          readQuota: async (q) => {
            probed.push(`${id}:${q.profile}`);
            return {
              provider: id,
              profile: q.profile,
              source: "oauth",
              observedAtMs: nowMs,
              windows: [
                { id: "session", label: "Session", kind: "session", used_percent: 15 },
              ],
            };
          },
        }),
      );
    }

    const collector = new LimitsCollector({
      registry,
      homeDir,
      spacesDir,
      cachePath,
      now: () => nowMs,
    });

    const snap = await collector.getLimits({ force: true });
    expect(probed.sort()).toEqual([
      "prov-a:legacy-prof",
      "prov-a:sub-prof",
      "prov-b:sub-b",
      "prov-c:default",
    ]);
    expect(snap.accounts.map((a) => `${a.provider}:${a.profiles[0]}`).sort()).toEqual([
      "prov-a:legacy-prof",
      "prov-a:sub-prof",
      "prov-b:sub-b",
      "prov-c:default",
    ]);
  });

  test("annotates quota headroom ranking across multi-account providers in snapshot", async () => {
    const tmp = makeTempDir();
    const homeDir = path.join(tmp, "home");
    const spacesDir = path.join(homeDir, ".spaces");
    const cachePath = path.join(spacesDir, "usage-limits-cache.json");
    const nowMs = Date.UTC(2026, 4, 20, 19, 0, 0);

    mkdirSync(path.join(spacesDir, "profiles", "prov-a", "work", "home"), {
      recursive: true,
    });
    writeFileSync(
      path.join(spacesDir, "profiles", "prov-a", "work", "profile.json"),
      JSON.stringify({ enabled: true, kind: "subscription" }),
      "utf8",
    );

    const registry = new HarnessPluginRegistry();
    registry.register(
      makeFakePlugin({
        id: "prov-a",
        readQuota: async (q) => ({
          provider: "prov-a",
          profile: q.profile,
          source: "oauth",
          observedAtMs: nowMs,
          windows: [
            {
              id: "session",
              label: "Session",
              kind: "session",
              used_percent: q.profile === "default" ? 75 : 15,
            },
          ],
        }),
      }),
    );

    const collector = new LimitsCollector({
      registry,
      homeDir,
      spacesDir,
      cachePath,
      now: () => nowMs,
    });

    const snap = await collector.getLimits({ force: true });
    expect(snap.accounts).toHaveLength(2);
    const defAcc = snap.accounts.find((a) => a.profiles.includes("default"))!;
    const workAcc = snap.accounts.find((a) => a.profiles.includes("work"))!;
    expect(workAcc.recommended).toBe(true);
    expect(workAcc.headroom_hint).toBe("most_room");
    expect(defAcc.recommended).toBeUndefined();
    expect(defAcc.headroom_hint).toBeUndefined();
  });

  test("uses injected ProfileStoreLike for default (including disabled default) and named profiles", async () => {
    const tmp = makeTempDir();
    const homeDir = path.join(tmp, "home");
    const spacesDir = path.join(homeDir, ".spaces");
    const cachePath = path.join(spacesDir, "usage-limits-cache.json");
    const nowMs = Date.UTC(2026, 4, 20, 18, 0, 0);

    const makeProfile = (
      overrides: Partial<HarnessProfileConfig> & { name: string },
    ): HarnessProfileConfig => ({
      agent: "codex",
      enabled: true,
      env: {},
      prependArgs: [],
      router: true,
      ...overrides,
    });

    const workShadow = path.join(tmp, "work-shadow");
    const altHome = path.join(tmp, "alt-home");
    const customDefaultHome = path.join(tmp, "custom-default-home");

    let defaultCfg: HarnessProfileConfig | null = makeProfile({
      name: "default",
      displayName: "Primary Codex",
      homePath: customDefaultHome,
      env: { CODEX_DEFAULT: "1" },
      binaryPath: "/opt/bin/codex-default",
    });

    const namedConfigs: HarnessProfileConfig[] = [
      makeProfile({
        name: "zeta",
        displayName: "Zeta",
        homePath: altHome,
        env: { FOO: "bar" },
        binaryPath: "/opt/bin/codex-zeta",
      }),
      makeProfile({
        name: "disabled-named",
        enabled: false,
        shadowHomePath: path.join(tmp, "disabled-shadow"),
      }),
      makeProfile({
        name: "alpha",
        displayName: "Alpha",
        shadowHomePath: workShadow,
        homePath: path.join(tmp, "ignored-home"),
        env: { ALPHA_KEY: "abc" },
        binaryPath: "/opt/bin/codex-alpha",
      }),
    ];

    const listCalls: Array<Parameters<ProfileStoreLike["list"]>[0]> = [];
    const getCalls: Array<[string, string]> = [];
    const profileStore: ProfileStoreLike = {
      list: (opts) => {
        listCalls.push(opts);
        return namedConfigs.filter((cfg) => {
          if (opts?.agent && cfg.agent !== opts.agent) return false;
          if (opts?.includeDisabled === false && !cfg.enabled) return false;
          if (opts?.includeDefault === false && cfg.name === "default") return false;
          return true;
        });
      },
      get: (agent, name) => {
        getCalls.push([agent, name]);
        if (agent === "codex" && name === "default") {
          return defaultCfg;
        }
        return namedConfigs.find((c) => c.agent === agent && c.name === name) ?? null;
      },
    };

    const seenQueries: QuotaQuery[] = [];
    const registry = new HarnessPluginRegistry();
    registry.register(
      makeFakePlugin({
        id: "codex",
        readQuota: async (q) => {
          seenQueries.push(q);
          return {
            provider: "codex",
            profile: q.profile,
            displayName: q.displayName,
            source: "api",
            observedAtMs: nowMs,
            windows: [{ id: "primary", label: "Session", kind: "session", used_percent: 5 }],
          };
        },
      }),
    );

    const collector = new LimitsCollector({
      registry,
      homeDir,
      spacesDir,
      cachePath,
      now: () => nowMs,
      profileStore,
    });

    const snap1 = await collector.getLimits({ force: true });
    expect(getCalls).toEqual([["codex", "default"]]);
    expect(listCalls).toEqual([
      {
        agent: "codex",
        includeDisabled: false,
        includeDefault: false,
        includeImplicitDirs: true,
      },
    ]);
    expect(seenQueries.map((q) => q.profile)).toEqual(["default", "alpha", "zeta"]);
    expect(seenQueries[0]).toMatchObject({
      profile: "default",
      displayName: "Primary Codex",
      homeDir: customDefaultHome,
      realHomeDir: homeDir,
      isDefault: true,
      env: { CODEX_DEFAULT: "1" },
      binaryPath: "/opt/bin/codex-default",
    });
    expect(seenQueries[1]).toMatchObject({
      profile: "alpha",
      displayName: "Alpha",
      homeDir: workShadow,
      realHomeDir: homeDir,
      isDefault: false,
      env: { ALPHA_KEY: "abc" },
      binaryPath: "/opt/bin/codex-alpha",
    });
    expect(seenQueries[2]).toMatchObject({
      profile: "zeta",
      displayName: "Zeta",
      homeDir: altHome,
      realHomeDir: homeDir,
      isDefault: false,
      env: { FOO: "bar" },
      binaryPath: "/opt/bin/codex-zeta",
    });
    expect(snap1.accounts).toHaveLength(3);

    // Disabled default profile should be omitted from targets.
    seenQueries.length = 0;
    defaultCfg = makeProfile({
      name: "default",
      enabled: false,
    });
    const snap2 = await collector.getLimits({ force: true });
    expect(seenQueries.map((q) => q.profile)).toEqual(["alpha", "zeta"]);
    expect(seenQueries.every((q) => !q.isDefault)).toBe(true);
    expect(snap2.accounts).toHaveLength(2);

    // Missing default profile (get returns null) still probes default at realHome.
    seenQueries.length = 0;
    defaultCfg = null;
    const snap3 = await collector.getLimits({ force: true });
    expect(seenQueries.map((q) => q.profile)).toEqual(["default", "alpha", "zeta"]);
    expect(seenQueries[0]).toMatchObject({
      profile: "default",
      displayName: "Default",
      homeDir,
      realHomeDir: homeDir,
      isDefault: true,
    });
    expect(snap3.accounts).toHaveLength(3);
  });
});

describe("discoverNamedProfiles with ProfileStoreLike", () => {
  test("filters enabled/default, sorts by name, resolves shadowHomePath vs homePath vs fallback, and propagates env & binaryPath", () => {
    const tmp = makeTempDir();
    const realHome = path.join(tmp, "home");
    const spacesDir = path.join(realHome, ".spaces");

    // Create <profileRoot>/home for "implicit-home" fallback check, and bare <profileRoot> for "implicit-root".
    const implicitHomeSubdir = path.join(
      spacesDir,
      "profiles",
      "codex",
      "implicit-home",
      "home",
    );
    mkdirSync(implicitHomeSubdir, { recursive: true });
    const implicitRootDir = path.join(spacesDir, "profiles", "codex", "implicit-root");
    mkdirSync(implicitRootDir, { recursive: true });

    const configs: HarnessProfileConfig[] = [
      {
        agent: "codex",
        name: "zeta",
        displayName: "Zeta Profile",
        enabled: true,
        homePath: path.join(tmp, "zeta-home"),
        env: { ZETA_VAR: "1" },
        prependArgs: [],
        router: true,
        binaryPath: "/usr/local/bin/codex-zeta",
      },
      {
        agent: "codex",
        name: "disabled-one",
        enabled: false,
        shadowHomePath: path.join(tmp, "disabled-shadow"),
        env: {},
        prependArgs: [],
        router: true,
      },
      {
        agent: "codex",
        name: "default",
        enabled: true,
        homePath: path.join(tmp, "default-home"),
        env: {},
        prependArgs: [],
        router: true,
      },
      {
        agent: "codex",
        name: ".hidden",
        enabled: true,
        homePath: path.join(tmp, "hidden-home"),
        env: {},
        prependArgs: [],
        router: true,
      },
      {
        agent: "codex",
        name: "alpha",
        displayName: "Alpha Shadow",
        enabled: true,
        shadowHomePath: path.join(tmp, "alpha-shadow"),
        homePath: path.join(tmp, "alpha-home-ignored"),
        env: { ALPHA_ENV: "yes" },
        prependArgs: [],
        router: true,
        binaryPath: "/usr/local/bin/codex-alpha",
      },
      {
        agent: "codex",
        name: "implicit-root",
        enabled: true,
        env: {},
        prependArgs: [],
        router: true,
      },
      {
        agent: "codex",
        name: "implicit-home",
        enabled: true,
        env: {},
        prependArgs: [],
        router: true,
      },
    ];

    const listCalls: Array<Parameters<ProfileStoreLike["list"]>[0]> = [];
    // Intentionally return all entries regardless of opts to verify defensive filtering & sorting too.
    const profileStore: ProfileStoreLike = {
      list: (opts) => {
        listCalls.push(opts);
        return configs;
      },
      get: () => null,
    };

    const discovered = discoverNamedProfiles("Codex", realHome, spacesDir, profileStore);

    expect(listCalls).toEqual([
      {
        agent: "codex",
        includeDisabled: false,
        includeDefault: false,
        includeImplicitDirs: true,
      },
    ]);

    expect(discovered).toEqual([
      {
        name: "alpha",
        displayName: "Alpha Shadow",
        homeDir: path.join(tmp, "alpha-shadow"),
        env: { ALPHA_ENV: "yes" },
        binaryPath: "/usr/local/bin/codex-alpha",
      },
      {
        name: "implicit-home",
        homeDir: implicitHomeSubdir,
      },
      {
        name: "implicit-root",
        homeDir: implicitRootDir,
      },
      {
        name: "zeta",
        displayName: "Zeta Profile",
        homeDir: path.join(tmp, "zeta-home"),
        env: { ZETA_VAR: "1" },
        binaryPath: "/usr/local/bin/codex-zeta",
      },
    ]);

    // Returned env objects should be defensive clones.
    discovered[0]!.env!.ALPHA_ENV = "mutated";
    expect(configs.find((c) => c.name === "alpha")!.env.ALPHA_ENV).toBe("yes");
  });

  test("UsageCollector threads ProfileStoreLike into discoverNamedProfiles", async () => {
    const tmp = makeTempDir();
    const homeDir = path.join(tmp, "home");
    const spacesDir = path.join(homeDir, ".spaces");
    mkdirSync(homeDir, { recursive: true });
    const db = new SpacesStore(path.join(tmp, "spaces.db"));

    try {
      const workHome = path.join(tmp, "work-shadow");
      const profileConfigs: HarnessProfileConfig[] = [
        {
          agent: "alpha",
          name: "work",
          enabled: true,
          shadowHomePath: workHome,
          env: { WORK_TOKEN: "secret" },
          prependArgs: [],
          router: true,
        },
        {
          agent: "alpha",
          name: "off",
          enabled: false,
          shadowHomePath: path.join(tmp, "off-shadow"),
          env: {},
          prependArgs: [],
          router: true,
        },
      ];
      const profileStore: ProfileStoreLike = {
        list: () => profileConfigs,
        get: () => null,
      };

      const scanCalls: Array<{ homeDir: string; profile?: string; isRealHome: boolean; env?: Record<string, string | undefined> }> = [];
      const registry = new HarnessPluginRegistry();
      registry.register(
        makeFakePlugin({
          id: "alpha",
          readUsage: async (opts) => {
            scanCalls.push({
              homeDir: opts.homeDir,
              profile: opts.profile,
              isRealHome: opts.isRealHome,
              env: opts.env,
            });
            return [];
          },
        }),
      );

      const collector = new UsageCollector({
        registry,
        store: db,
        homeDir,
        spacesDir,
        profileStore,
      });

      await collector.getReport({ force: true });
      expect(scanCalls).toEqual([
        { homeDir, profile: undefined, isRealHome: true, env: undefined },
        { homeDir: workHome, profile: "work", isRealHome: false, env: { WORK_TOKEN: "secret" } },
      ]);
    } finally {
      db.close();
    }
  });
});

describe("annotateQuotaHeadroom", () => {
  function makeAccount(
    overrides: Partial<LimitAccount> & { provider: string; identity_key: string },
  ): LimitAccount {
    return {
      profiles: ["default"],
      source: "oauth",
      observed_at_ms: 1_700_000_000_000,
      stale: false,
      windows: [],
      ...overrides,
    };
  }

  test("marks best account recommended with most_room when >= 20% ahead and marks >= 50% peers ready", () => {
    const accounts: LimitAccount[] = [
      makeAccount({
        provider: "claude",
        identity_key: "claude:def",
        profiles: ["default"],
        windows: [
          { id: "session", label: "Session", kind: "session", used_percent: 45 },
          { id: "weekly", label: "Weekly", kind: "weekly", used_percent: 70 },
        ],
      }),
      makeAccount({
        provider: "claude",
        identity_key: "claude:work",
        profiles: ["work"],
        windows: [
          { id: "session", label: "Session", kind: "session", used_percent: -10 },
          { id: "weekly", label: "Weekly", kind: "weekly", used_percent: 15 },
        ],
      }),
      makeAccount({
        provider: "claude",
        identity_key: "claude:spare",
        profiles: ["spare"],
        windows: [{ id: "session", label: "Session", kind: "session", used_percent: 40 }],
      }),
    ];

    annotateQuotaHeadroom(accounts);

    expect(accounts[0]!.recommended).toBeUndefined();
    expect(accounts[0]!.headroom_hint).toBeUndefined();

    expect(accounts[1]!.recommended).toBe(true);
    expect(accounts[1]!.headroom_hint).toBe("most_room");

    expect(accounts[2]!.recommended).toBeUndefined();
    expect(accounts[2]!.headroom_hint).toBe("ready");
  });

  test("does not set recommended when accounts are within < 20% or only 1 available account exists", () => {
    const accounts: LimitAccount[] = [
      makeAccount({
        provider: "codex",
        identity_key: "codex:a",
        profiles: ["default"],
        windows: [{ id: "session", label: "Session", kind: "session", used_percent: 20 }],
      }),
      makeAccount({
        provider: "codex",
        identity_key: "codex:b",
        profiles: ["work"],
        windows: [{ id: "session", label: "Session", kind: "session", used_percent: 35 }],
      }),
      makeAccount({
        provider: "gemini",
        identity_key: "gemini:only",
        profiles: ["default"],
        recommended: true,
        headroom_hint: "most_room",
        windows: [{ id: "session", label: "Session", kind: "session", used_percent: 10 }],
      }),
      makeAccount({
        provider: "gemini",
        identity_key: "gemini:stale",
        profiles: ["work"],
        stale: true,
        windows: [{ id: "session", label: "Session", kind: "session", used_percent: 95 }],
      }),
      makeAccount({
        provider: "gemini",
        identity_key: "gemini:empty",
        profiles: ["empty"],
        windows: [],
      }),
    ];

    annotateQuotaHeadroom(accounts);

    expect(accounts[0]!.recommended).toBeUndefined();
    expect(accounts[0]!.headroom_hint).toBe("ready");
    expect(accounts[1]!.recommended).toBeUndefined();
    expect(accounts[1]!.headroom_hint).toBe("ready");

    expect(accounts[2]!.recommended).toBeUndefined();
    expect(accounts[2]!.headroom_hint).toBeUndefined();
    expect(accounts[3]!.recommended).toBeUndefined();
    expect(accounts[3]!.headroom_hint).toBeUndefined();
    expect(accounts[4]!.recommended).toBeUndefined();
    expect(accounts[4]!.headroom_hint).toBeUndefined();
  });
});
