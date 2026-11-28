import { existsSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";
import { scanJsonlFileIncremental } from "../../telemetry/helpers";
import {
  buildStandardInteractiveLaunch,
  buildStandardResumeArgs,
  createEmptyDelta,
  runStandardStopAndFlush,
  unsupportedHeadless,
  type StandardLaunchConfig,
} from "../helpers/launch";
import type {
  DeltaCursor,
  DeltaReadResult,
  HarnessPlugin,
  HarnessPluginSpec,
  InteractiveLaunchRequest,
  InteractiveLaunchSpec,
  StopAndFlushOptions,
  UsageRecordInput,
  UsageScanOptions,
} from "../types";

export const PI_SPEC: HarnessPluginSpec = {
  id: "pi",
  aliases: ["herdr:pi"],
  displayApp: "pi",
  cliDisplayApp: "pi",
  binary: "pi",
  screenManifestId: "pi",
  oscAuthority: true,
  positionalResume: false,
  uniqueExplicitSessions: false,
  titlePrefixes: [],
  mcpTargets: [".pi/agent/mcp.json"],
};

const PI_LAUNCH_CONFIG: StandardLaunchConfig = {
  shadowVar: "PI_CODING_AGENT_DIR",
};

export interface PiPluginOptions {
  homeDir?: string;
  spacesDir?: string;
}

interface PiUsageScanState {
  sessionId: string;
  cwd: string;
}

function expandHomePath(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/")) return path.join(homeDir, trimmed.slice(2));
  return trimmed;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function strField(obj: Record<string, unknown> | undefined, key: string): string {
  if (!obj) return "";
  const val = obj[key];
  return typeof val === "string" ? val.trim() : "";
}

function nonNegInt(val: unknown): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) return 0;
  return Math.trunc(val);
}

function posFloat(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) return val;
  return undefined;
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw !== "string") return 0;
  const s = raw.trim();
  if (!s) return 0;
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function walkJsonlFiles(dir: string, out: string[], signal?: AbortSignal, depth = 0): void {
  if (depth > 8 || signal?.aborted) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (signal?.aborted) return;
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJsonlFiles(full, out, signal, depth + 1);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) {
      out.push(full);
    }
  }
}

export class PiPlugin implements HarnessPlugin {
  readonly spec: HarnessPluginSpec = PI_SPEC;
  private readonly defaults: PiPluginOptions;

  constructor(opts: PiPluginOptions = {}) {
    this.defaults = opts;
  }

  resumeArgs(sessionId: string): string[] {
    return buildStandardResumeArgs(this.spec, sessionId);
  }

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    return buildStandardInteractiveLaunch(this.spec, req, PI_LAUNCH_CONFIG, this.defaults);
  }

  startHeadless = unsupportedHeadless(PI_SPEC.id);

  stopAndFlush(opts: StopAndFlushOptions): Promise<DeltaReadResult | null> {
    return runStandardStopAndFlush(this, opts);
  }

  readDelta(sessionId: string, _cwd: string, cursor?: DeltaCursor): DeltaReadResult {
    return createEmptyDelta(sessionId, cursor);
  }

  readUsage(opts: UsageScanOptions): UsageRecordInput[] {
    if (opts.signal?.aborted) return [];
    const homeDir = opts.homeDir.trim();
    if (!homeDir) return [];

    const roots = new Set<string>([path.join(homeDir, ".pi", "agent", "sessions")]);
    const sessionDirEnv = (
      opts.env?.PI_CODING_AGENT_SESSION_DIR ??
      (opts.isRealHome ? process.env.PI_CODING_AGENT_SESSION_DIR : undefined) ??
      ""
    ).trim();
    const agentDirEnv = (
      opts.env?.PI_CODING_AGENT_DIR ??
      (opts.isRealHome ? process.env.PI_CODING_AGENT_DIR : undefined) ??
      ""
    ).trim();

    if (sessionDirEnv) {
      roots.add(expandHomePath(sessionDirEnv, homeDir));
    } else if (agentDirEnv) {
      roots.add(path.join(expandHomePath(agentDirEnv, homeDir), "sessions"));
    }

    if (!opts.isRealHome) {
      const directSessions = path.join(homeDir, "sessions");
      if (existsSync(directSessions)) {
        roots.add(directSessions);
      }
    }

    const seenDedupe = new Set<string>();
    const all: UsageRecordInput[] = [];

    for (const root of roots) {
      if (opts.signal?.aborted) break;
      try {
        if (!statSync(root).isDirectory()) continue;
      } catch {
        continue;
      }
      const files: string[] = [];
      walkJsonlFiles(root, files, opts.signal);
      for (const filePath of files) {
        if (opts.signal?.aborted) break;
        const scanned = scanJsonlFileIncremental<PiUsageScanState>({
          filePath,
          provider: "pi",
          sinceMs: opts.sinceMs,
          cache: opts.cache,
          initialState: () => ({ sessionId: "", cwd: "" }),
          parseLine: (line, state, emit) => {
            if (!line.includes('"usage"') && !line.includes('"session"')) return false;
            let entry: unknown;
            try {
              entry = JSON.parse(line);
            } catch {
              return false;
            }
            if (!isRecord(entry)) return false;

            const entryType = strField(entry, "type");
            if (entryType === "session") {
              const id = strField(entry, "id");
              const cwd = strField(entry, "cwd");
              if (id) state.sessionId = id;
              if (cwd) state.cwd = cwd;
              return false;
            }

            let usageObj: Record<string, unknown> | undefined;
            let provider = "";
            let rateModel = "";

            if (entryType === "message") {
              const msg = isRecord(entry.message) ? entry.message : undefined;
              const u = msg && isRecord(msg.usage) ? msg.usage : undefined;
              if (!msg || !u) return false;
              const role = strField(msg, "role");
              if (role === "assistant") {
                usageObj = u;
                provider = strField(msg, "provider");
                rateModel = strField(msg, "responseModel") || strField(msg, "model");
              } else if (role === "toolResult") {
                usageObj = u;
              } else {
                return false;
              }
            } else if (entryType === "usage") {
              if (!isRecord(entry.usage)) return false;
              usageObj = entry.usage;
              provider = strField(entry, "provider");
              rateModel = strField(entry, "model");
            } else if (entryType === "compaction" || entryType === "branch_summary") {
              if (!isRecord(entry.usage)) return false;
              usageObj = entry.usage;
            } else {
              return false;
            }

            const rawTs = strField(entry, "timestamp");
            const tsMs = parseTimestampMs(rawTs);
            if (tsMs <= 0) return false;

            const model =
              provider && rateModel
                ? `${provider}/${rateModel}`
                : rateModel || "Tools/summaries";

            const uncachedInput = nonNegInt(usageObj.input);
            const cachedInput = nonNegInt(usageObj.cacheRead);
            const cacheCreation = nonNegInt(usageObj.cacheWrite);
            const outputTokens = nonNegInt(usageObj.output);
            const reasoningTokens = Math.min(nonNegInt(usageObj.reasoning), outputTokens);

            const costObj = isRecord(usageObj.cost) ? usageObj.cost : undefined;
            const reportedCostUsd = posFloat(costObj?.total);

            if (
              uncachedInput + cachedInput + cacheCreation + outputTokens <= 0 &&
              reportedCostUsd === undefined
            ) {
              return false;
            }

            const id = strField(entry, "id");
            const dedupeKey = id ? `pi:${id}:${rawTs}:${model}` : undefined;

            emit({
              filePath,
              ...(dedupeKey ? { dedupeKey } : {}),
              provider: "pi",
              ...(opts.profile ? { profile: opts.profile } : {}),
              sessionId: state.sessionId,
              ...(state.cwd ? { cwd: state.cwd } : {}),
              model,
              ...(rateModel ? { rateModel } : {}),
              speed: "standard",
              tsMs,
              uncachedInput,
              cachedInput,
              cacheCreation,
              outputTokens,
              reasoningTokens,
              ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}),
            });
            return false;
          },
        });

        for (const rec of scanned) {
          if (opts.sinceMs && rec.tsMs < opts.sinceMs) continue;
          if (rec.dedupeKey) {
            if (seenDedupe.has(rec.dedupeKey)) continue;
            seenDedupe.add(rec.dedupeKey);
          }
          all.push(opts.profile && !rec.profile ? { ...rec, profile: opts.profile } : rec);
        }
      }
    }

    return all;
  }
}
