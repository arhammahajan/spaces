import { existsSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";
import { scanJsonlFileIncremental } from "../../../telemetry/helpers";
import {
  buildStandardInteractiveLaunch,
  buildStandardResumeArgs,
  createEmptyDelta,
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
  StopAndFlushOptions,
  UsageRecordInput,
  UsageScanOptions,
} from "../../types";
import { CopilotHeadlessExecutor } from "./executor";

export const COPILOT_SPEC: HarnessPluginSpec = {
  id: "copilot",
  aliases: ["github-copilot", "ghcs"],
  displayApp: "copilot",
  cliDisplayApp: "copilot",
  binary: "copilot",
  screenManifestId: "copilot",
  oscAuthority: true,
  positionalResume: false,
  uniqueExplicitSessions: false,
  titlePrefixes: [],
  mcpTargets: [".copilot/mcp-config.json"],
  profileLayout: {
    sharedHomeRel: { base: "home", rel: ".copilot" },
    overlayLinks: [
      {
        shadowRel: path.join("hooks", "zellij.json"),
        homeRel: path.join(".copilot", "hooks", "zellij.json"),
        dotfilesRel: path.join("copilot", ".copilot", "hooks", "zellij.json"),
        base: true,
      },
      {
        shadowRel: "settings.json",
        homeRel: path.join(".copilot", "settings.json"),
        dotfilesRel: path.join("copilot", ".copilot", "settings.json"),
      },
      {
        shadowRel: "mcp-config.json",
        homeRel: path.join(".copilot", "mcp-config.json"),
        dotfilesRel: path.join("copilot", ".copilot", "mcp-config.json"),
      },
    ],
  },
};

const COPILOT_LAUNCH_CONFIG: StandardLaunchConfig = {
  shadowVar: "COPILOT_HOME",
  routerEnv: (router, _homeDir, env) => ({
    COPILOT_PROVIDER_BASE_URL: `${router.url}/v1`,
    COPILOT_PROVIDER_API_KEY: router.apiKey,
    COPILOT_PROVIDER_TYPE: "openai",
    COPILOT_PROVIDER_WIRE_API: "responses",
    COPILOT_PROVIDER_TRANSPORT: "http",
    COPILOT_MODEL: env.COPILOT_MODEL || "gpt-6-luna",
  }),
  noRouterUnsets: [
    "COPILOT_PROVIDER_BASE_URL",
    "COPILOT_PROVIDER_API_KEY",
    "COPILOT_PROVIDER_TYPE",
    "COPILOT_PROVIDER_WIRE_API",
    "COPILOT_PROVIDER_TRANSPORT",
  ],
  accessArgs: {
    full: ["--allow-all-tools"],
  },
};

export interface CopilotPluginOptions {
  homeDir?: string;
  spacesDir?: string;
  headlessFactory?: (
    req: HeadlessStartRequest,
    launch: InteractiveLaunchSpec,
  ) => HeadlessSession;
}

interface CopilotUsageScanState {
  cwd: string;
  tools: string[];
  emittedShutdown: boolean;
}

function expandHomePath(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/")) return path.join(homeDir, trimmed.slice(2));
  return trimmed;
}

function nonNegInt(val: unknown): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) return 0;
  return Math.trunc(val);
}

function parseTimestampMs(val: unknown): number {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return val > 1e12 ? Math.trunc(val) : Math.trunc(val * 1000);
  }
  if (typeof val === "string" && val.trim()) {
    const s = val.trim();
    const num = Number(s);
    if (Number.isFinite(num) && num > 0) {
      return num > 1e12 ? Math.trunc(num) : Math.trunc(num * 1000);
    }
    const parsed = Date.parse(s);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

export class CopilotPlugin implements HarnessPlugin {
  readonly spec: HarnessPluginSpec = COPILOT_SPEC;
  private readonly defaults: CopilotPluginOptions;
  private readonly headlessFactory?: CopilotPluginOptions["headlessFactory"];

  constructor(opts: CopilotPluginOptions = {}) {
    this.defaults = opts;
    this.headlessFactory = opts.headlessFactory;
  }

  resumeArgs(sessionId: string): string[] {
    return buildStandardResumeArgs(this.spec, sessionId);
  }

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    return buildStandardInteractiveLaunch(this.spec, req, COPILOT_LAUNCH_CONFIG, this.defaults);
  }

  startHeadless(req: HeadlessStartRequest): HeadlessSession {
    const launch = this.buildInteractiveLaunch(req);
    if (this.headlessFactory) {
      return this.headlessFactory(req, launch);
    }
    return new CopilotHeadlessExecutor({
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
    if (opts.signal?.aborted) return [];
    const homeDir = opts.homeDir.trim();
    if (!homeDir) return [];

    const roots = new Set<string>([path.join(homeDir, ".copilot", "session-state")]);
    if (opts.isRealHome) {
      const copilotHome = (opts.env?.COPILOT_HOME ?? process.env.COPILOT_HOME ?? "").trim();
      if (copilotHome) {
        roots.add(path.join(expandHomePath(copilotHome, homeDir), "session-state"));
      }
    } else {
      const envCopilotHome = (opts.env?.COPILOT_HOME ?? "").trim();
      if (envCopilotHome) {
        roots.add(path.join(expandHomePath(envCopilotHome, homeDir), "session-state"));
      }
      const directState = path.join(homeDir, "session-state");
      if (existsSync(directState)) {
        roots.add(directState);
      }
    }

    const seenDedupe = new Set<string>();
    const all: UsageRecordInput[] = [];

    for (const root of roots) {
      if (opts.signal?.aborted) break;
      let entries;
      try {
        entries = readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (opts.signal?.aborted) break;
        if (!entry.isDirectory()) continue;
        const sessionUUID = entry.name;
        const eventsPath = path.join(root, sessionUUID, "events.jsonl");
        try {
          if (!statSync(eventsPath).isFile()) continue;
        } catch {
          continue;
        }

        const scanned = scanJsonlFileIncremental<CopilotUsageScanState>({
          filePath: eventsPath,
          provider: "copilot",
          sinceMs: opts.sinceMs,
          cache: opts.cache,
          initialState: () => ({ cwd: "", tools: [], emittedShutdown: false }),
          parseLine: (line, state, emit) => {
            if (state.emittedShutdown) return true;
            let ev: unknown;
            try {
              ev = JSON.parse(line);
            } catch {
              return false;
            }
            if (!isRecord(ev)) return false;
            const evType = typeof ev.type === "string" ? ev.type : "";
            const data = isRecord(ev.data) ? ev.data : undefined;

            if (evType === "session.start") {
              const ctx = data && isRecord(data.context) ? data.context : undefined;
              const cwd = typeof ctx?.cwd === "string" ? ctx.cwd.trim() : "";
              if (cwd) state.cwd = cwd;
              return false;
            }

            if (evType === "tool.execution_start") {
              const name = typeof data?.toolName === "string" ? data.toolName.trim() : "";
              if (name) state.tools.push(name);
              return false;
            }

            if (evType === "session.shutdown") {
              const tsMs = parseTimestampMs(ev.timestamp);
              if (tsMs <= 0) return false;
              const modelMetrics = data && isRecord(data.modelMetrics) ? data.modelMetrics : undefined;
              if (!modelMetrics) return false;

              const models = Object.keys(modelMetrics)
                .map((m) => m.trim())
                .filter((m) => m.length > 0)
                .sort();

              let emitted = 0;
              let first = true;
              for (const model of models) {
                const metric = modelMetrics[model];
                if (!isRecord(metric) || !isRecord(metric.usage)) continue;
                const u = metric.usage;
                const uncachedInput = nonNegInt(u.inputTokens);
                const cachedInput = nonNegInt(u.cacheReadTokens);
                const cacheCreation = nonNegInt(u.cacheWriteTokens);
                const outputTokens = nonNegInt(u.outputTokens);
                if (uncachedInput + cachedInput + cacheCreation + outputTokens <= 0) continue;

                const tools = first && state.tools.length > 0 ? state.tools.slice() : undefined;
                first = false;
                emitted += 1;
                emit({
                  filePath: eventsPath,
                  dedupeKey: `copilot:${sessionUUID}:${model}`,
                  provider: "copilot",
                  ...(opts.profile ? { profile: opts.profile } : {}),
                  sessionId: sessionUUID,
                  ...(state.cwd ? { cwd: state.cwd } : {}),
                  model,
                  speed: "standard",
                  tsMs,
                  uncachedInput,
                  cachedInput,
                  cacheCreation,
                  outputTokens,
                  reasoningTokens: 0,
                  reportedCostUsd: undefined,
                  ...(tools ? { tools } : {}),
                });
              }

              if (emitted > 0) {
                state.emittedShutdown = true;
                state.tools = [];
                return true;
              }
            }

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
