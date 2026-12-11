import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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
  ConversationListOptions,
  ConversationRecord,
  DeltaCursor,
  DeltaReadResult,
  HarnessPlugin,
  HarnessPluginSpec,
  HeadlessSession,
  HeadlessStartRequest,
  InteractiveLaunchRequest,
  InteractiveLaunchSpec,
  ParsedLogMessage,
  StopAndFlushOptions,
  UsageRecordInput,
  UsageScanOptions,
} from "../../types";
import { PiHeadlessExecutor } from "./executor";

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
  profileLayout: {
    sharedHomeRel: { base: "home", rel: path.join(".pi", "agent") },
    overlayLinks: [
      {
        shadowRel: "settings.json",
        homeRel: path.join(".pi", "agent", "settings.json"),
        dotfilesRel: path.join("pi", ".pi", "agent", "settings.json"),
      },
      {
        shadowRel: "mcp.json",
        homeRel: path.join(".pi", "agent", "mcp.json"),
        dotfilesRel: path.join("pi", ".pi", "agent", "mcp.json"),
      },
      {
        shadowRel: path.join("extensions", "router.ts"),
        homeRel: path.join(".pi", "agent", "extensions", "router.ts"),
      },
    ],
  },
};

const PI_LAUNCH_CONFIG: StandardLaunchConfig = {
  shadowVar: "PI_CODING_AGENT_DIR",
  // Spaces hosts pi inside its own PTY and nothing answers pi-tui's OSC 7501
  // feature-detection query, so pi would stay silent about its program
  // status. Force reporting on; the Spaces PTY host scans PTY output for
  // OSC 7501 directly (working/done/blocked drive pane attention state).
  env: { PI_PROGRAM_STATUS: "1" },
};

export interface PiPluginOptions {
  homeDir?: string;
  spacesDir?: string;
  headlessFactory?: (
    req: HeadlessStartRequest,
    launch: InteractiveLaunchSpec,
  ) => HeadlessSession;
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
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? Math.trunc(raw) : Math.trunc(raw * 1000);
  }
  if (typeof raw !== "string") return 0;
  const s = raw.trim();
  if (!s) return 0;
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function extractPiContentText(content: unknown): string {
  if (typeof content === "string") {
    return content.trim();
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        const s = block.trim();
        if (s) parts.push(s);
        continue;
      }
      if (!isRecord(block)) continue;
      const blockType = strField(block, "type").toLowerCase();
      if (
        blockType === "thinking" ||
        blockType === "redacted_thinking" ||
        blockType === "toolcall" ||
        blockType === "tool_use" ||
        blockType === "toolresult" ||
        blockType === "tool_result"
      ) {
        continue;
      }
      const text =
        typeof block.text === "string"
          ? block.text.trim()
          : typeof block.content === "string"
            ? block.content.trim()
            : "";
      if (text) parts.push(text);
    }
    return parts.join("\n").trim();
  }
  return "";
}

function formatPiModel(provider: string, rateModel: string): string | undefined {
  if (provider && rateModel) {
    return `${provider}/${rateModel}`;
  }
  return rateModel || undefined;
}

interface ParsedPiSessionFile {
  sessionId?: string;
  cwd?: string;
  title?: string;
  sessionTsMs: number;
  lastModel?: string;
  messages: ParsedLogMessage[];
}

function parsePiSessionFile(filePath: string): ParsedPiSessionFile | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  let sessionId: string | undefined;
  let cwd: string | undefined;
  let title: string | undefined;
  let sessionTsMs = 0;
  let lastModel: string | undefined;
  const messages: ParsedLogMessage[] = [];

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;

    const entryType = strField(entry, "type");
    if (entryType === "session") {
      const id = strField(entry, "id");
      const dir = strField(entry, "cwd");
      const name = strField(entry, "title") || strField(entry, "name");
      const ts = parseTimestampMs(entry.timestamp);
      if (id) sessionId = id;
      if (dir) cwd = dir;
      if (name) title = name;
      if (ts > 0 && sessionTsMs === 0) sessionTsMs = ts;
      continue;
    }

    if (entryType === "session_info") {
      const name = strField(entry, "name") || strField(entry, "title");
      if (name) title = name;
      continue;
    }

    if (entryType === "model_change") {
      const provider = strField(entry, "provider");
      const modelId = strField(entry, "modelId") || strField(entry, "model");
      const formatted = formatPiModel(provider, modelId);
      if (formatted) lastModel = formatted;
      continue;
    }

    if (entryType !== "message" || !isRecord(entry.message)) {
      continue;
    }

    const msg = entry.message;
    const rawRole = strField(msg, "role").toLowerCase();
    let role: "user" | "assistant" | null = null;
    if (rawRole === "user" || rawRole === "human") {
      role = "user";
    } else if (rawRole === "assistant") {
      role = "assistant";
    }
    if (!role) continue;

    const text = extractPiContentText(msg.content);
    if (!text) continue;

    const tsMs = parseTimestampMs(entry.timestamp ?? msg.timestamp);
    const model =
      role === "assistant"
        ? formatPiModel(
            strField(msg, "provider"),
            strField(msg, "responseModel") || strField(msg, "model"),
          )
        : undefined;
    if (model) {
      lastModel = model;
    }

    messages.push({
      role,
      text,
      ...(tsMs > 0 ? { timestampMs: tsMs } : {}),
      ...(model ? { model } : {}),
    });
  }

  return {
    sessionId,
    cwd,
    title,
    sessionTsMs,
    lastModel,
    messages,
  };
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
  private readonly headlessFactory?: PiPluginOptions["headlessFactory"];

  constructor(opts: PiPluginOptions = {}) {
    this.defaults = opts;
    this.headlessFactory = opts.headlessFactory;
  }

  resumeArgs(sessionId: string): string[] {
    return buildStandardResumeArgs(this.spec, sessionId);
  }

  storePaths(homeDir: string): string[] {
    return [path.join(homeDir, ".pi", "agent", "sessions")];
  }

  parseLog(sourcePath: string): ParsedLogMessage[] {
    if (!sourcePath.trim() || !existsSync(sourcePath)) {
      return [];
    }
    return parsePiSessionFile(sourcePath)?.messages ?? [];
  }

  listConversations(opts: ConversationListOptions): ConversationRecord[] {
    const homeDir = opts.homeDir.trim();
    if (!homeDir) {
      return [];
    }

    const roots = new Set<string>([
      path.resolve(path.join(homeDir, ".pi", "agent", "sessions")),
    ]);
    const directSessions = path.join(homeDir, "sessions");
    if (existsSync(directSessions)) {
      roots.add(path.resolve(directSessions));
    }

    const seenFiles = new Set<string>();
    const records: ConversationRecord[] = [];

    for (const root of roots) {
      try {
        if (!statSync(root).isDirectory()) continue;
      } catch {
        continue;
      }
      const files: string[] = [];
      walkJsonlFiles(root, files);

      for (const filePath of files) {
        const resolvedPath = path.resolve(filePath);
        if (seenFiles.has(resolvedPath)) continue;
        seenFiles.add(resolvedPath);

        let st;
        try {
          st = statSync(filePath);
        } catch {
          continue;
        }

        const parsed = parsePiSessionFile(filePath);
        if (!parsed) continue;

        const stem = path.basename(filePath).replace(/\.jsonl$/iu, "");
        const id = parsed.sessionId || stem;
        const firstMessage = parsed.messages.find((m) => m.role === "user")?.text;
        const lastMessage =
          parsed.messages.length > 0
            ? parsed.messages[parsed.messages.length - 1]!.text
            : undefined;
        const firstMsgTs = parsed.messages.find(
          (m) => m.timestampMs !== undefined,
        )?.timestampMs;
        const lastMsgTs = [...parsed.messages]
          .reverse()
          .find((m) => m.timestampMs !== undefined)?.timestampMs;

        const createdAtMs =
          parsed.sessionTsMs ||
          firstMsgTs ||
          Math.trunc(st.birthtimeMs || st.mtimeMs);
        const updatedAtMs =
          lastMsgTs || Math.trunc(st.mtimeMs) || createdAtMs;

        records.push({
          id,
          agent: this.spec.id,
          app: this.spec.displayApp,
          ...(opts.profile ? { profile: opts.profile } : {}),
          ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
          ...(parsed.title ? { title: parsed.title } : {}),
          ...(firstMessage ? { firstMessage } : {}),
          ...(lastMessage ? { lastMessage } : {}),
          ...(parsed.lastModel ? { model: parsed.lastModel } : {}),
          sourcePath: filePath,
          resumeTarget: id,
          createdAtMs,
          updatedAtMs,
          messageCount: parsed.messages.length,
        });
      }
    }

    records.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return records;
  }

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    return buildStandardInteractiveLaunch(this.spec, req, PI_LAUNCH_CONFIG, this.defaults);
  }

  startHeadless(req: HeadlessStartRequest): HeadlessSession {
    const launch = this.buildInteractiveLaunch(req);
    if (this.headlessFactory) {
      return this.headlessFactory(req, launch);
    }
    return new PiHeadlessExecutor({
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
