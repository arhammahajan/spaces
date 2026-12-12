import type { UsageLimitWindow } from "@spaces/types";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import {
  isSafeRegularFile,
  resolveProfileEnv,
  resolveProfileHome,
  safeLimitFetch,
  scanJsonlFileIncremental,
  sha256Fingerprint,
} from "../../../telemetry/helpers";
import {
  buildStandardInteractiveLaunch,
  buildStandardResumeArgs,
  createEmptyDelta,
  expandTilde,
  runStandardStopAndFlush,
  type StandardLaunchConfig,
} from "../../helpers/launch";
import type {
  DeltaCursor,
  DeltaReadResult,
  HarnessPlugin,
  HarnessPluginSpec,
  HeadlessSession,
  HeadlessStartRequest,
  InteractiveLaunchRequest,
  InteractiveLaunchSpec,
  LimitUnavailableReason,
  ProviderUsageLimits,
  QuotaQuery,
  StopAndFlushOptions,
  UsageRecordInput,
  UsageScanOptions,
} from "../../types";
import { GrokHeadlessExecutor } from "./executor";

export const GROK_SPEC: HarnessPluginSpec = {
  id: "grok",
  aliases: ["grok-build"],
  displayApp: "grok",
  cliDisplayApp: "grok",
  binary: "grok",
  screenManifestId: "grok",
  oscAuthority: true,
  positionalResume: false,
  uniqueExplicitSessions: false,
  titlePrefixes: [],
  mcpTargets: [".grok/config.toml"],
  profileLayout: {
    sharedHomeRel: { base: "home", rel: ".grok" },
    overlayLinks: [
      {
        shadowRel: path.join("hooks", "zellij.json"),
        homeRel: path.join(".grok", "hooks", "zellij.json"),
        dotfilesRel: path.join("grok", ".grok", "hooks", "zellij.json"),
        base: true,
      },
      {
        shadowRel: "config.toml",
        homeRel: path.join(".grok", "config.toml"),
        dotfilesRel: path.join("grok", ".grok", "config.toml"),
      },
    ],
  },
};

const GROK_LAUNCH_CONFIG: StandardLaunchConfig = {
  shadowVar: "GROK_HOME",
  defaultBinary: "~/.local/bin/grok",
  routerEnv: (router, _homeDir, _env, spacesDir) => ({
    GROK_HOME: path.join(spacesDir, "grok", "model-router"),
    GROK_MODELS_BASE_URL: `${router.url}/v1`,
    GROK_MODELS_LIST_URL: `${router.url}/v1/models`,
    XAI_API_KEY: router.apiKey,
    GROK_MODEL_ROUTER_SESSION: router.apiKey,
  }),
  noRouterUnsets: [
    "XAI_API_KEY",
    "GROK_MODELS_BASE_URL",
    "GROK_MODELS_LIST_URL",
    "GROK_MODEL_ROUTER_SESSION",
  ],
  accessArgs: {
    full: ["--yolo"],
  },
  customize: (spec) => {
    if (spec.shadowHome) {
      spec.env.GROK_HOME = spec.shadowHome;
    }
    return spec;
  },
};

export interface GrokPluginOptions {
  homeDir?: string;
  spacesDir?: string;
  headlessFactory?: (
    req: HeadlessStartRequest,
    launch: InteractiveLaunchSpec,
  ) => HeadlessSession;
}

export class GrokPlugin implements HarnessPlugin {
  readonly spec: HarnessPluginSpec = GROK_SPEC;
  private readonly defaults: GrokPluginOptions;
  private readonly headlessFactory?: GrokPluginOptions["headlessFactory"];

  constructor(opts: GrokPluginOptions = {}) {
    this.defaults = opts;
    this.headlessFactory = opts.headlessFactory;
  }

  resumeArgs(sessionId: string): string[] {
    return buildStandardResumeArgs(this.spec, sessionId);
  }

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    return buildStandardInteractiveLaunch(this.spec, req, GROK_LAUNCH_CONFIG, this.defaults);
  }

  startHeadless(req: HeadlessStartRequest): HeadlessSession {
    const launch = this.buildInteractiveLaunch(req);
    if (this.headlessFactory) {
      return this.headlessFactory(req, launch);
    }
    return new GrokHeadlessExecutor({
      threadId: req.threadId,
      launch,
      sessionId: req.sessionId,
      accessLevel: req.accessLevel,
      model: req.model,
      effort: req.effort,
    });
  }

  stopAndFlush(opts: StopAndFlushOptions): Promise<DeltaReadResult | null> {
    return runStandardStopAndFlush(this, opts);
  }

  readDelta(sessionId: string, _cwd: string, cursor?: DeltaCursor): DeltaReadResult {
    return createEmptyDelta(sessionId, cursor);
  }

  readUsage(opts: UsageScanOptions): UsageRecordInput[] {
    if (opts.signal?.aborted) {
      return [];
    }
    const home = opts.homeDir.trim();
    if (!home) {
      return [];
    }

    const rawRoots: string[] = [
      path.join(home, ".grok", "sessions"),
      path.join(home, "sessions"),
    ];
    const envGrokHome = (
      opts.env?.GROK_HOME ??
      (opts.isRealHome ? process.env.GROK_HOME : undefined) ??
      ""
    ).trim();
    if (envGrokHome) {
      rawRoots.push(path.join(expandTilde(envGrokHome, home), "sessions"));
    }

    const roots = Array.from(new Set(rawRoots.map((r) => path.resolve(r))));
    const seenDedupe = new Set<string>();
    const all: UsageRecordInput[] = [];

    for (const root of roots) {
      if (opts.signal?.aborted) {
        return all;
      }
      const files = collectGrokUpdateFiles(root, opts.signal);
      for (const filePath of files) {
        if (opts.signal?.aborted) {
          return all;
        }
        const fallbackSessionId = path.basename(path.dirname(filePath));
        const scanned = scanJsonlFileIncremental<Record<string, never>>({
          filePath,
          provider: "grok",
          sinceMs: opts.sinceMs,
          cache: opts.cache,
          initialState: () => ({}),
          parseLine: (line, _state, emit) => {
            const recs = parseGrokUsageLine(
              line,
              filePath,
              fallbackSessionId,
              opts.profile,
            );
            for (const rec of recs) {
              emit(rec);
            }
          },
        });

        for (const rec of scanned) {
          if (opts.sinceMs && rec.tsMs < opts.sinceMs) {
            continue;
          }
          if (rec.dedupeKey) {
            if (seenDedupe.has(rec.dedupeKey)) {
              continue;
            }
            seenDedupe.add(rec.dedupeKey);
          }
          all.push(rec);
        }
      }
    }

    return all;
  }

  async readQuota(q: QuotaQuery): Promise<ProviderUsageLimits | null> {
    if (q.mode === "localOnly") {
      return null;
    }

    const nowMs = Date.now();
    if (resolveProfileEnv(q, "XAI_API_KEY") !== "") {
      return grokUnavailable(
        q,
        "unsupported",
        "Grok usage limits are not available with XAI_API_KEY.",
        nowMs,
      );
    }

    const authRes = readGrokAuthEntry(q);
    if (authRes.error) {
      return grokUnavailable(
        q,
        "probe_failed",
        "Could not read Grok credentials.",
        nowMs,
      );
    }

    const entry = authRes.entry;
    if (
      !entry ||
      (entry.auth_mode ?? "").trim().toLowerCase() === "api_key" ||
      !(entry.key ?? "").trim()
    ) {
      return grokUnavailable(
        q,
        "unsupported",
        "Grok subscription credentials not found.",
        nowMs,
      );
    }

    const key = entry.key!.trim();
    const email = (entry.email ?? "").trim();

    let resp;
    try {
      resp = await safeLimitFetch(GROK_BILLING_API_URL, {
        method: "GET",
        headers: { Authorization: `Bearer ${key}` },
        fetchFn: q.fetchFn,
        signal: q.signal,
      });
    } catch {
      return grokUnavailable(
        q,
        "probe_failed",
        "Grok could not read usage limits.",
        nowMs,
      );
    }

    if (!resp.ok) {
      return grokUnavailable(
        q,
        "probe_failed",
        "Grok could not read usage limits.",
        nowMs,
      );
    }

    let payload: GrokBillingResponse;
    try {
      payload = JSON.parse(resp.bodyText) as GrokBillingResponse;
    } catch {
      return grokUnavailable(
        q,
        "probe_failed",
        "Grok returned invalid billing payload.",
        nowMs,
      );
    }

    const windows = parseGrokBillingWindows(payload);
    return {
      provider: "grok",
      profile: q.profile,
      ...(q.displayName ? { displayName: q.displayName } : {}),
      ...(email ? { email } : {}),
      source: "api",
      observedAtMs: nowMs,
      credentialFingerprint: sha256Fingerprint("grok", key),
      windows,
    };
  }
}

const GROK_COST_TICKS_PER_DOLLAR = 1e10;
const GROK_BILLING_API_URL =
  "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const GROK_PRIMARY_AUTH_KEY =
  "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828";
const GROK_SECONDARY_AUTH_KEY = "https://accounts.x.ai/sign-in";

interface GrokUsageTotals {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cacheCreationTokens?: number;
  reasoningTokens?: number;
  costUsdTicks?: number;
}

interface GrokUsageBlock extends GrokUsageTotals {
  modelUsage?: Record<string, GrokUsageTotals>;
}

interface GrokUpdateLine {
  timestamp?: unknown;
  params?: {
    sessionId?: string;
    _meta?: {
      agentTimestampMs?: unknown;
    };
    update?: {
      sessionUpdate?: string;
      prompt_id?: string;
      usage?: GrokUsageBlock;
    };
  };
}

interface GrokAuthEntry {
  key?: string;
  auth_mode?: string;
  email?: string;
}

interface GrokBillingResponse {
  config?: {
    creditUsagePercent?: number;
    currentPeriod?: {
      type?: string;
      end?: string;
    };
  };
}

function collectGrokUpdateFiles(
  root: string,
  signal?: AbortSignal,
): string[] {
  const out: string[] = [];
  const stack: string[] = [root];

  while (stack.length > 0) {
    if (signal?.aborted) break;
    const dir = stack.pop()!;
    let entries;
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && ent.name === "updates.jsonl") {
        out.push(full);
      }
    }
  }

  return out;
}

function grokNonNegInt(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    return Math.trunc(v);
  }
  return 0;
}

function grokTicksToUsd(ticks: unknown): number | undefined {
  if (typeof ticks !== "number" || !Number.isFinite(ticks) || ticks < 0) {
    return undefined;
  }
  return ticks / GROK_COST_TICKS_PER_DOLLAR;
}

function grokParseTimestampMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.trunc(raw * 1000) : Math.trunc(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return 0;
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0) {
      return num < 1e12 ? Math.trunc(num * 1000) : Math.trunc(num);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.trunc(parsed);
    }
  }
  return 0;
}

function grokTotalsToUsage(t: GrokUsageTotals): {
  uncachedInput: number;
  cachedInput: number;
  cacheCreation: number;
  outputTokens: number;
  reasoningTokens: number;
  total: number;
} {
  const cachedInput = grokNonNegInt(t.cachedReadTokens);
  const cacheCreation = grokNonNegInt(t.cacheCreationTokens);
  const uncachedInput = Math.max(
    0,
    grokNonNegInt(t.inputTokens) - cachedInput - cacheCreation,
  );
  const outputTokens = grokNonNegInt(t.outputTokens);
  const reasoningTokens = Math.min(
    outputTokens,
    grokNonNegInt(t.reasoningTokens),
  );
  return {
    uncachedInput,
    cachedInput,
    cacheCreation,
    outputTokens,
    reasoningTokens,
    total: uncachedInput + cachedInput + cacheCreation + outputTokens,
  };
}

function parseGrokUsageLine(
  line: string,
  filePath: string,
  fallbackSessionId: string,
  profile: string | undefined,
): UsageRecordInput[] {
  if (!line.includes('"turn_completed"')) {
    return [];
  }

  let raw: GrokUpdateLine;
  try {
    raw = JSON.parse(line) as GrokUpdateLine;
  } catch {
    return [];
  }

  const upd = raw?.params?.update;
  if (
    !upd ||
    upd.sessionUpdate !== "turn_completed" ||
    !upd.usage ||
    typeof upd.usage !== "object"
  ) {
    return [];
  }

  let tsMs = grokParseTimestampMs(raw.params?._meta?.agentTimestampMs);
  if (tsMs <= 0) {
    tsMs = grokParseTimestampMs(raw.timestamp);
  }
  if (tsMs <= 0) {
    return [];
  }

  const sessionId =
    (typeof raw.params?.sessionId === "string"
      ? raw.params.sessionId.trim()
      : "") || fallbackSessionId;
  const promptId =
    typeof upd.prompt_id === "string" ? upd.prompt_id.trim() : "";
  const usage = upd.usage;
  const modelUsage = usage.modelUsage;

  if (
    !modelUsage ||
    typeof modelUsage !== "object" ||
    Object.keys(modelUsage).length === 0
  ) {
    const totals = grokTotalsToUsage(usage);
    if (totals.total === 0) {
      return [];
    }
    const cost = grokTicksToUsd(usage.costUsdTicks);
    const dedupeKey = promptId
      ? `grok:${sessionId}:${promptId}:${tsMs}:grok`
      : undefined;
    return [
      {
        filePath,
        ...(dedupeKey ? { dedupeKey } : {}),
        provider: "grok",
        ...(profile ? { profile } : {}),
        sessionId,
        model: "grok",
        speed: "standard",
        tsMs,
        uncachedInput: totals.uncachedInput,
        cachedInput: totals.cachedInput,
        cacheCreation: totals.cacheCreation,
        outputTokens: totals.outputTokens,
        reasoningTokens: totals.reasoningTokens,
        ...(cost !== undefined ? { reportedCostUsd: cost } : {}),
      },
    ];
  }

  const models = Object.keys(modelUsage)
    .filter((m) => m.trim() !== "")
    .sort();

  const topLevelCost = grokTicksToUsd(usage.costUsdTicks);
  let usedTickedCost = 0;
  let untickedTokens = 0;

  for (const m of models) {
    const entry = modelUsage[m];
    if (!entry) continue;
    const tok = grokTotalsToUsage(entry).total;
    if (tok === 0) continue;
    const c = grokTicksToUsd(entry.costUsdTicks);
    if (c !== undefined) {
      usedTickedCost += c;
    } else {
      untickedTokens += tok;
    }
  }

  const remainingCost =
    topLevelCost !== undefined
      ? Math.max(0, topLevelCost - usedTickedCost)
      : undefined;

  const results: UsageRecordInput[] = [];
  for (const m of models) {
    const entry = modelUsage[m];
    if (!entry) continue;
    const totals = grokTotalsToUsage(entry);
    if (totals.total === 0) continue;

    let cost = grokTicksToUsd(entry.costUsdTicks);
    if (
      cost === undefined &&
      remainingCost !== undefined &&
      untickedTokens > 0
    ) {
      cost = remainingCost * (totals.total / untickedTokens);
    }

    const dedupeKey = promptId
      ? `grok:${sessionId}:${promptId}:${tsMs}:${m}`
      : undefined;

    results.push({
      filePath,
      ...(dedupeKey ? { dedupeKey } : {}),
      provider: "grok",
      ...(profile ? { profile } : {}),
      sessionId,
      model: m,
      speed: "standard",
      tsMs,
      uncachedInput: totals.uncachedInput,
      cachedInput: totals.cachedInput,
      cacheCreation: totals.cacheCreation,
      outputTokens: totals.outputTokens,
      reasoningTokens: totals.reasoningTokens,
      ...(cost !== undefined ? { reportedCostUsd: cost } : {}),
    });
  }

  return results;
}

function readGrokAuthEntry(q: QuotaQuery): {
  entry?: GrokAuthEntry;
  error?: boolean;
} {
  let creds: Record<string, GrokAuthEntry> | null = null;
  const rawEnv = resolveProfileEnv(q, "GROK_AUTH");
  if (rawEnv) {
    try {
      creds = JSON.parse(rawEnv) as Record<string, GrokAuthEntry>;
    } catch {
      return { error: true };
    }
  } else {
    let grokHome = resolveProfileEnv(q, "GROK_HOME");
    if (!grokHome) {
      const homeDir = resolveProfileHome(q);
      if (homeDir) {
        grokHome = path.join(homeDir, ".grok");
      }
    }
    if (!grokHome) {
      return {};
    }
    const authPath = path.join(grokHome, "auth.json");
    if (!isSafeRegularFile(authPath)) {
      return {};
    }
    try {
      creds = JSON.parse(readFileSync(authPath, "utf8")) as Record<
        string,
        GrokAuthEntry
      >;
    } catch {
      return { error: true };
    }
  }

  if (!creds || typeof creds !== "object") {
    return {};
  }
  const entry = creds[GROK_PRIMARY_AUTH_KEY] ?? creds[GROK_SECONDARY_AUTH_KEY];
  return entry ? { entry } : {};
}

function parseGrokBillingWindows(
  payload: GrokBillingResponse,
): UsageLimitWindow[] {
  const pct = payload.config?.creditUsagePercent;
  if (typeof pct !== "number" || !Number.isFinite(pct)) {
    return [];
  }

  let kind = "other";
  let label = "Subscription";
  let resetsAtMs: number | undefined;

  const period = payload.config?.currentPeriod;
  if (period) {
    const pt = (period.type ?? "")
      .trim()
      .replace(/^USAGE_PERIOD_TYPE_/u, "");
    if (pt === "WEEKLY") {
      kind = "weekly";
      label = "Weekly";
    } else if (pt === "MONTHLY") {
      kind = "monthly";
      label = "Monthly";
    }
    const parsedEnd = grokParseTimestampMs(period.end);
    if (parsedEnd > 0) {
      resetsAtMs = parsedEnd;
    }
  }

  return [
    {
      id: "subscription",
      kind,
      label,
      used_percent: Math.max(0, Math.min(100, pct)),
      ...(resetsAtMs !== undefined ? { resets_at_ms: resetsAtMs } : {}),
    },
  ];
}

function grokUnavailable(
  q: QuotaQuery,
  reason: LimitUnavailableReason,
  message: string,
  observedAtMs: number,
): ProviderUsageLimits {
  return {
    provider: "grok",
    profile: q.profile,
    ...(q.displayName ? { displayName: q.displayName } : {}),
    source: "api",
    observedAtMs,
    windows: [],
    unavailable: { reason, message },
  };
}
