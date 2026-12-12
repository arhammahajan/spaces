import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import * as path from "node:path";
import {
  SPACES_CONFIG_DIR_NAME,
  type LiveMCPServer,
  type LiveMCPThread,
  type ResetCredits,
  type TokenUsage,
  type TurnUsage,
  type UsageLimitWindow,
} from "@spaces/types";
import { CodexHeadlessExecutor } from "./executor";
import type { VendorSessionLookup } from "../../../resurrect/capture";
import {
  isSafeRegularFile,
  resolveProfileEnv,
  resolveProfileHome,
  safeLimitFetch,
  sanitizeAndRedact,
  scanJsonlFileIncremental,
  sha256Fingerprint,
} from "../../../telemetry/helpers";
import { loadSpacesConfig, resolveConfiguredDotfilesRoots } from "../../config";
import { prepareStandardProfileHome } from "../../helpers/launch";
import { materializeProfileOverlay, type SharedConfigLink } from "../../helpers/overlay";
import { transferCodexSession } from "../../helpers/transfer";
import {
  defaultSpacesDir,
  effectiveProfileHomePath,
  loadEffectiveProfileConfig,
  loadProfileConfig,
  loadRouterConfig,
  realHomeDir,
} from "../../profiles";
import type {
  AccessLevel,
  ConversationListOptions,
  ConversationRecord,
  DeltaCursor,
  DeltaReadResult,
  HarnessPlugin,
  HarnessPluginSpec,
  HarnessProfileConfig,
  HeadlessSession,
  HeadlessStartRequest,
  InteractiveLaunchRequest,
  InteractiveLaunchSpec,
  ParsedDiskTurn,
  ParsedLogMessage,
  ProcessInfoLite,
  ProcessSnapshotLike,
  ProfilePrepareContext,
  ProviderUsageLimits,
  QuotaQuery,
  SessionMetrics,
  SessionTelemetryQuery,
  StopAndFlushOptions,
  UsageRecordInput,
  UsageScanOptions,
} from "../../types";

const MAX_DERIVED_TITLE_LEN = 120;
const ROLLOUT_FILE_PREFIX = "rollout-";
const UUID_SUFFIX_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const CODEX_FORK_BURST_WINDOW_MS = 1000;
const CODEX_TELEMETRY_MAX_HISTORY = 64;
const CODEX_MCP_ACTIVE_MTIME_SECS = 30 * 60;
const CODEX_SESSION_WINDOW_MINS = 300;
const CODEX_WEEKLY_WINDOW_MINS = 10080;
const CODEX_MONTHLY_WINDOW_MINS = 43200;
const CODEX_USAGE_API_URL = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_WHAM_ORIGINATOR = "codex_cli_rs";

const BOILERPLATE_USER_PREFIXES = [
  "<environment_context>",
  "<instructions>",
  "<user_instructions>",
  "# agents.md",
  "<turn_aborted>",
  "<system-reminder>",
] as const;

const CODEX_ACCESS_ARGS: Record<AccessLevel, readonly string[]> = {
  "read-only": ["--sandbox", "read-only", "--ask-for-approval", "on-request"],
  default: [],
  auto: ["--full-auto"],
  full: ["--dangerously-bypass-approvals-and-sandbox"],
};

export interface CodexPluginOptions {
  homeDir?: string;
  spacesDir?: string;
  headlessFactory?: (
    req: HeadlessStartRequest,
    launch: InteractiveLaunchSpec,
  ) => HeadlessSession;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function strField(obj: Record<string, unknown> | undefined, key: string): string {
  if (!obj) {
    return "";
  }
  const val = obj[key];
  return typeof val === "string" ? val.trim() : "";
}

function firstNonEmpty(...vals: Array<string | undefined>): string {
  for (const v of vals) {
    if (v && v.trim() !== "") {
      return v.trim();
    }
  }
  return "";
}

function finiteNumber(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val;
  }
  if (typeof val === "string" && val.trim() !== "") {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

function normalizeNumericTimestamp(n: number): number {
  if (!Number.isFinite(n) || n <= 0) {
    return 0;
  }
  if (n >= 1e17) return Math.floor(n / 1e6);
  if (n >= 1e14) return Math.floor(n / 1e3);
  if (n >= 1e11) return Math.floor(n);
  if (n >= 1e9) return Math.floor(n * 1000);
  return Math.floor(n);
}

function parseTimestampMs(val: unknown): number | undefined {
  if (typeof val === "number") {
    const ms = normalizeNumericTimestamp(val);
    return ms > 0 ? ms : undefined;
  }
  if (typeof val === "string") {
    const s = val.trim();
    if (!s) {
      return undefined;
    }
    const num = Number(s);
    if (Number.isFinite(num) && num > 0) {
      const ms = normalizeNumericTimestamp(num);
      return ms > 0 ? ms : undefined;
    }
    const parsed = Date.parse(s);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

function firstTimestampMs(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const ms = parseTimestampMs(obj[key]);
    if (ms !== undefined) {
      return ms;
    }
  }
  return undefined;
}

function cleanSingleLine(s: string, maxLen = MAX_DERIVED_TITLE_LEN): string {
  const collapsed = s.trim().replace(/\s+/g, " ");
  if (maxLen <= 0 || collapsed.length <= maxLen) {
    return collapsed;
  }
  return collapsed.slice(0, maxLen);
}

function isBoilerplateUserMessage(text: string): boolean {
  const lower = text.trim().toLowerCase();
  if (!lower) {
    return true;
  }
  return BOILERPLATE_USER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    if (!val || seen.has(val)) {
      continue;
    }
    seen.add(val);
    out.push(val);
  }
  return out;
}

function normalizeCwd(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) {
    return "";
  }
  return path.resolve(trimmed);
}

function isRegularFile(targetPath: string): boolean {
  try {
    return statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(targetPath: string): boolean {
  try {
    return statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function readBytesSlice(filePath: string, offset: number, length: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  const fd = openSync(filePath, "r");
  try {
    let totalRead = 0;
    while (totalRead < length) {
      const n = readSync(fd, buf, totalRead, length - totalRead, offset + totalRead);
      if (n <= 0) {
        break;
      }
      totalRead += n;
    }
    return totalRead === length ? buf : buf.subarray(0, totalRead);
  } finally {
    closeSync(fd);
  }
}

function walkRolloutFiles(dir: string, out: string[], maxDepth = 6, depth = 0): void {
  if (depth > maxDepth || !isDirectory(dir)) {
    return;
  }
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkRolloutFiles(full, out, maxDepth, depth + 1);
    } else if (
      entry.isFile() &&
      entry.name.startsWith(ROLLOUT_FILE_PREFIX) &&
      entry.name.endsWith(".jsonl")
    ) {
      out.push(full);
    }
  }
}

function extractSessionIdFromFilename(filePath: string): string {
  const stem = path.basename(filePath, ".jsonl");
  const uuidMatch = UUID_SUFFIX_RE.exec(stem);
  if (uuidMatch && uuidMatch[1]) {
    return uuidMatch[1];
  }
  if (stem.startsWith(ROLLOUT_FILE_PREFIX)) {
    return stem.slice(ROLLOUT_FILE_PREFIX.length);
  }
  return stem;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") {
    return content.trim();
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        const s = item.trim();
        if (s) parts.push(s);
        continue;
      }
      if (!isRecord(item)) {
        continue;
      }
      const blockType = strField(item, "type").toLowerCase();
      if (
        blockType === "tool_use" ||
        blockType === "tool_result" ||
        blockType === "tool_call" ||
        blockType === "function_call" ||
        blockType === "function_call_output" ||
        blockType === "thinking" ||
        blockType === "reasoning"
      ) {
        continue;
      }
      if (
        blockType === "" ||
        blockType === "text" ||
        blockType === "output_text" ||
        blockType === "input_text"
      ) {
        const txt = firstNonEmpty(
          typeof item.text === "string" ? item.text : undefined,
          typeof item.content === "string" ? item.content : undefined,
          typeof item.value === "string" ? item.value : undefined,
        );
        if (txt) {
          parts.push(txt);
        }
      }
    }
    return parts.join("\n").trim();
  }
  if (isRecord(content)) {
    return firstNonEmpty(
      typeof content.text === "string" ? content.text : undefined,
      typeof content.content === "string" ? content.content : undefined,
      typeof content.message === "string" ? content.message : undefined,
    );
  }
  return "";
}

function parseTokenUsageObject(raw: unknown): TurnUsage | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const inputTokens = finiteNumber(raw.input_tokens) ?? finiteNumber(raw.inputTokens) ?? 0;
  const outputTokens = finiteNumber(raw.output_tokens) ?? finiteNumber(raw.outputTokens) ?? 0;
  const reasoningTokens =
    finiteNumber(raw.reasoning_output_tokens) ??
    finiteNumber(raw.reasoning_tokens) ??
    finiteNumber(raw.reasoningTokens) ??
    0;
  const cacheReadTokens =
    finiteNumber(raw.cached_input_tokens) ??
    finiteNumber(raw.cache_read_tokens) ??
    finiteNumber(raw.cache_read_input_tokens) ??
    finiteNumber(raw.cacheReadTokens) ??
    0;
  const cacheWriteTokens =
    finiteNumber(raw.cache_write_tokens) ??
    finiteNumber(raw.cache_creation_input_tokens) ??
    finiteNumber(raw.cacheWriteTokens) ??
    0;
  const costUsd =
    finiteNumber(raw.cost_usd) ?? finiteNumber(raw.total_cost_usd) ?? finiteNumber(raw.costUsd) ?? 0;
  const costPriced =
    typeof raw.cost_priced === "boolean" ? raw.cost_priced : costUsd > 0;

  if (
    inputTokens === 0 &&
    outputTokens === 0 &&
    reasoningTokens === 0 &&
    cacheReadTokens === 0 &&
    cacheWriteTokens === 0 &&
    costUsd === 0 &&
    !costPriced
  ) {
    return undefined;
  }

  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    reasoning_tokens: reasoningTokens,
    cache_read_tokens: cacheReadTokens,
    cache_write_tokens: cacheWriteTokens,
    cost_usd: costUsd,
    cost_priced: costPriced,
  };
}

interface SessionIndexEntry {
  title?: string;
  cwd?: string;
  updatedAtMs?: number;
  deleted?: boolean;
}

function loadCodexSessionIndex(codexDir: string): Map<string, SessionIndexEntry> {
  const map = new Map<string, SessionIndexEntry>();
  const indexPath = path.join(codexDir, "session_index.jsonl");
  if (!isRegularFile(indexPath)) {
    return map;
  }
  let raw: string;
  try {
    raw = readFileSync(indexPath, "utf8");
  } catch {
    return map;
  }
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) {
      continue;
    }
    const id = firstNonEmpty(
      strField(parsed, "id"),
      strField(parsed, "session_id"),
      strField(parsed, "sessionId"),
    );
    if (!id) {
      continue;
    }
    const existing = map.get(id) ?? {};
    const title = firstNonEmpty(
      strField(parsed, "thread_name"),
      strField(parsed, "title"),
      existing.title,
    );
    const cwd = firstNonEmpty(strField(parsed, "cwd"), existing.cwd);
    const updatedAtMs =
      firstTimestampMs(parsed, "updated_at", "updatedAt", "timestamp") ?? existing.updatedAtMs;
    const deleted = parsed.deleted === true ? true : existing.deleted;
    map.set(id, {
      ...(title ? { title: cleanSingleLine(title) } : {}),
      ...(cwd ? { cwd } : {}),
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
      ...(deleted ? { deleted: true } : {}),
    });
  }
  return map;
}

interface ParsedRolloutLine {
  sessionId?: string;
  cwd?: string;
  model?: string;
  timestampMs?: number;
  turn?: ParsedDiskTurn;
  usage?: TurnUsage;
  isTotalUsage?: boolean;
}

function parseRolloutRecord(obj: Record<string, unknown>): ParsedRolloutLine {
  const out: ParsedRolloutLine = {};
  const typ = strField(obj, "type").toLowerCase();
  const payload = isRecord(obj.payload) ? obj.payload : undefined;
  const tsMs =
    firstTimestampMs(obj, "timestamp", "ts", "created_at", "createdAt") ??
    (payload ? firstTimestampMs(payload, "timestamp", "ts", "created_at", "createdAt") : undefined);
  if (tsMs !== undefined) {
    out.timestampMs = tsMs;
  }

  if (typ === "session_meta") {
    const sid = firstNonEmpty(
      strField(payload, "id"),
      strField(payload, "session_id"),
      strField(obj, "id"),
      strField(obj, "session_id"),
    );
    const cwd = firstNonEmpty(strField(payload, "cwd"), strField(obj, "cwd"));
    const model = firstNonEmpty(strField(payload, "model"), strField(obj, "model"));
    if (sid) out.sessionId = sid;
    if (cwd) out.cwd = cwd;
    if (model) out.model = model;
    return out;
  }

  if (typ === "turn_context") {
    const cwd = firstNonEmpty(strField(payload, "cwd"), strField(obj, "cwd"));
    const model = firstNonEmpty(strField(payload, "model"), strField(obj, "model"));
    if (cwd) out.cwd = cwd;
    if (model) out.model = model;
    return out;
  }

  if (typ === "event_msg" && payload) {
    const evType = strField(payload, "type").toLowerCase();
    if (evType === "user_message") {
      const text =
        firstNonEmpty(
          typeof payload.message === "string" ? payload.message : undefined,
          typeof payload.text === "string" ? payload.text : undefined,
        ) || extractTextFromContent(payload.content);
      if (text) {
        out.turn = {
          role: "user",
          text,
          ...(tsMs !== undefined ? { timestampMs: tsMs } : {}),
        };
      }
      return out;
    }
    if (evType === "agent_message") {
      const text =
        firstNonEmpty(
          typeof payload.message === "string" ? payload.message : undefined,
          typeof payload.text === "string" ? payload.text : undefined,
        ) || extractTextFromContent(payload.content);
      const model = strField(payload, "model");
      if (model) out.model = model;
      if (text) {
        out.turn = {
          role: "assistant",
          text,
          ...(tsMs !== undefined ? { timestampMs: tsMs } : {}),
          ...(model ? { model } : {}),
        };
      }
      return out;
    }
    if (evType === "token_count") {
      const info = isRecord(payload.info) ? payload.info : undefined;
      const totalUsage = parseTokenUsageObject(info?.total_token_usage ?? payload.total_token_usage);
      if (totalUsage) {
        out.usage = totalUsage;
        out.isTotalUsage = true;
      } else {
        const lastUsage = parseTokenUsageObject(info?.last_token_usage ?? payload.usage);
        if (lastUsage) {
          out.usage = lastUsage;
        }
      }
      return out;
    }
    return out;
  }

  if (typ === "response_item" && payload) {
    const itemType = strField(payload, "type").toLowerCase();
    if (itemType === "message") {
      const role = strField(payload, "role").toLowerCase();
      if (role === "user" || role === "assistant") {
        const text =
          extractTextFromContent(payload.content) ||
          firstNonEmpty(
            typeof payload.text === "string" ? payload.text : undefined,
            typeof payload.message === "string" ? payload.message : undefined,
          );
        const model = strField(payload, "model");
        if (model) out.model = model;
        if (text) {
          out.turn = {
            role,
            text,
            ...(tsMs !== undefined ? { timestampMs: tsMs } : {}),
            ...(model ? { model } : {}),
          };
        }
      }
    }
    return out;
  }

  return out;
}

interface RolloutInspection {
  sessionId: string;
  cwd: string;
  model: string;
  firstUserMessage: string;
  lastMessage: string;
  createdAtMs: number;
  latestTimestampMs: number;
  messageCount: number;
}

function inspectRolloutFile(filePath: string): RolloutInspection {
  const fallbackId = extractSessionIdFromFilename(filePath);
  let sessionId = "";
  let cwd = "";
  let model = "";
  let firstUserMessage = "";
  let lastMessage = "";
  let createdAtMs = 0;
  let latestTimestampMs = 0;
  let messageCount = 0;
  let prevRole = "";
  let prevText = "";

  let raw = "";
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return {
      sessionId: fallbackId,
      cwd: "",
      model: "",
      firstUserMessage: "",
      lastMessage: "",
      createdAtMs: 0,
      latestTimestampMs: 0,
      messageCount: 0,
    };
  }

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) {
      continue;
    }

    const rec = parseRolloutRecord(parsed);
    if (rec.sessionId && !sessionId) {
      sessionId = rec.sessionId;
    }
    if (rec.cwd && !cwd) {
      cwd = rec.cwd;
    }
    if (rec.model) {
      model = rec.model;
    }
    if (rec.timestampMs !== undefined) {
      if (createdAtMs === 0 || rec.timestampMs < createdAtMs) {
        createdAtMs = rec.timestampMs;
      }
      if (rec.timestampMs > latestTimestampMs) {
        latestTimestampMs = rec.timestampMs;
      }
    }
    if (rec.turn) {
      if (rec.turn.role === prevRole && rec.turn.text === prevText) {
        continue;
      }
      prevRole = rec.turn.role;
      prevText = rec.turn.text;
      messageCount += 1;
      lastMessage = rec.turn.text;
      if (rec.turn.role === "user" && !firstUserMessage && !isBoilerplateUserMessage(rec.turn.text)) {
        firstUserMessage = rec.turn.text;
      }
    }
  }

  return {
    sessionId: sessionId || fallbackId,
    cwd,
    model,
    firstUserMessage,
    lastMessage,
    createdAtMs,
    latestTimestampMs,
    messageCount,
  };
}

const CODEX_SHARED_DIRS = [
  "sessions",
  "archived_sessions",
  "skills",
  "plugins",
  "cache",
  "sqlite",
  "worktrees",
] as const;
const CODEX_SHARED_FILES = ["config.toml", "hooks.json"] as const;
const CODEX_PRIVATE_FILES = ["auth.json", "auth.lock", "models_cache.json"] as const;

/**
 * Prepares an auth-isolated Codex shadow home (`0o700`) by symlinking shared
 * non-credential state from `<realHome>/.codex/` while keeping auth and cache
 * files (`auth.json`, `auth.lock`, `models_cache.json`) strictly private.
 */
export function prepareCodexAuthOverlay(opts: {
  shadowHome: string;
  realHome: string;
  env?: Record<string, string | undefined>;
  dotfilesRoots?: readonly string[];
  extraOverlaySources?: Record<string, string>;
}): { linked: string[]; skippedPrivate: string[] } {
  const shadowHome = opts.shadowHome.trim();
  const realHome = opts.realHome.trim();
  if (!shadowHome) {
    return { linked: [], skippedPrivate: [] };
  }

  const realCodexDir = realHome ? path.join(realHome, ".codex") : "";
  if (!realHome || !isDirectory(realCodexDir)) {
    materializeProfileOverlay({
      shadowHome,
      realHome,
      links: [],
      privateFiles: CODEX_PRIVATE_FILES,
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.dotfilesRoots ? { dotfilesRoots: opts.dotfilesRoots } : {}),
    });
    return { linked: [], skippedPrivate: [] };
  }

  const skippedPrivate: string[] = [];
  for (const priv of CODEX_PRIVATE_FILES) {
    try {
      lstatSync(path.join(realCodexDir, priv));
      skippedPrivate.push(priv);
    } catch {
      // Not present in real ~/.codex.
    }
  }

  const links: SharedConfigLink[] = [
    ...CODEX_SHARED_DIRS.map((name) => ({
      shadowRel: name,
      homeRel: path.join(".codex", name),
      dirOnly: true,
    })),
    ...CODEX_SHARED_FILES.map((name) => ({
      shadowRel: name,
      homeRel: path.join(".codex", name),
    })),
  ];

  const result = materializeProfileOverlay({
    shadowHome,
    realHome,
    links,
    privateFiles: CODEX_PRIVATE_FILES,
    agent: "codex",
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.dotfilesRoots ? { dotfilesRoots: opts.dotfilesRoots } : {}),
    ...(opts.extraOverlaySources ? { extraOverlaySources: opts.extraOverlaySources } : {}),
  });

  return {
    linked: result.linked.map((dest) => path.relative(shadowHome, dest)),
    skippedPrivate,
  };
}

/**
 * Unified `HarnessPlugin` implementation for OpenAI Codex CLI (`codex`).
 */
export class CodexPlugin implements HarnessPlugin {
  readonly spec: HarnessPluginSpec = {
    id: "codex",
    aliases: ["openai-codex"],
    displayApp: "codex",
    cliDisplayApp: "codex",
    binary: "codex",
    screenManifestId: "codex",
    oscAuthority: true,
    resumeSubcommand: "resume",
    positionalResume: true,
    uniqueExplicitSessions: true,
    titlePrefixes: ["Codex - ", "Codex: "],
    mcpTargets: [".codex/config.toml"],
    profileLayout: {
      sharedHomeRel: { base: "home", rel: ".codex" },
      privateFiles: CODEX_PRIVATE_FILES,
      overlayLinks: [
        {
          shadowRel: "hooks.json",
          homeRel: path.join(".codex", "hooks.json"),
          dotfilesRel: path.join("codex", ".codex", "hooks.json"),
          base: true,
        },
        {
          shadowRel: "config.toml",
          homeRel: path.join(".codex", "config.toml"),
          dotfilesRel: path.join("codex", ".codex", "config.toml"),
        },
        {
          shadowRel: path.join("skills", "shared"),
          homeRel: path.join(".codex", "skills", "shared"),
          dotfilesRel: path.join("agents", ".agents", "skills"),
          dirOnly: true,
        },
      ],
    },
  };

  private readonly homeDir?: string;
  private readonly spacesDir?: string;
  private readonly headlessFactory?: (
    req: HeadlessStartRequest,
    launch: InteractiveLaunchSpec,
  ) => HeadlessSession;

  constructor(options: CodexPluginOptions = {}) {
    this.homeDir = options.homeDir;
    this.spacesDir = options.spacesDir;
    this.headlessFactory = options.headlessFactory;
  }

  resumeArgs(sessionId: string): string[] {
    const sid = sessionId.trim();
    return sid ? ["resume", sid] : [];
  }

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    const baseEnv = req.env ?? process.env;
    const explicitHome = req.homeDir ?? this.homeDir;
    const { realHome, spacesDir } = this.resolvePaths(
      req.homeDir,
      req.spacesDir,
      baseEnv,
    );

    const userConfig = loadSpacesConfig({
      homeDir: realHome,
      spacesDir,
      env: baseEnv,
    });
    const defaultRouter = userConfig.profiles.defaultRouter ?? true;

    const { profile, isExplicit } = loadEffectiveProfileConfig("codex", req.profile, {
      homeDir: realHome,
      spacesDir,
      defaultRouter,
    });
    if (profile && !profile.enabled) {
      throw new Error(`profile disabled: codex/${profile.name}`);
    }

    const shadowHome = profile?.shadowHomePath?.trim() || undefined;
    const effectiveHome = effectiveProfileHomePath(
      "codex",
      profile,
      realHome,
      baseEnv,
      this.spec.profileLayout?.sharedHomeRel,
    );
    const routerEnabled = !req.noRouter && (profile ? profile.router : defaultRouter);

    const env: Record<string, string> = {};
    const routerArgs: string[] = [];

    if (routerEnabled) {
      const routerEnvInput =
        explicitHome && !req.env?.HOME ? { ...baseEnv, HOME: realHome } : baseEnv;
      const xdgConfigHome =
        explicitHome && !req.env?.XDG_CONFIG_HOME
          ? path.join(realHome, ".config")
          : undefined;
      const router = loadRouterConfig({
        env: routerEnvInput,
        xdgConfigHome,
        ...(userConfig.profiles.routerEnvFile
          ? { routerEnvFile: userConfig.profiles.routerEnvFile }
          : {}),
      });
      const baseUrl = `${router.url}/v1`;
      routerArgs.push(
        "-c",
        'model_provider="model_router"',
        "-c",
        'model="gpt-6-luna"',
        "-c",
        'service_tier="default"',
        "-c",
        'model_providers.model_router.name="model_router"',
        "-c",
        `model_providers.model_router.base_url="${baseUrl}"`,
        "-c",
        'model_providers.model_router.env_key="MODEL_ROUTER_API_KEY"',
        "-c",
        'model_providers.model_router.wire_api="responses"',
        "-c",
        "model_providers.model_router.requires_openai_auth=false",
        "-c",
        "model_providers.model_router.supports_websockets=false",
      );
      env.MODEL_ROUTER_API_KEY = router.apiKey;
    }

    if (shadowHome) {
      env.CODEX_HOME = shadowHome;
    } else if (effectiveHome) {
      env.CODEX_HOME = effectiveHome;
    }

    if (isExplicit && profile) {
      env.HARNESS_PROFILE = profile.name;
    }

    if (profile?.env) {
      for (const [k, v] of Object.entries(profile.env)) {
        if (k === "HOME") {
          continue;
        }
        env[k] = v;
      }
    }

    const unsetEnvList: string[] = ["HARNESS_AGENT"];
    if (!isExplicit || !profile) {
      unsetEnvList.push("HARNESS_PROFILE");
    }
    if (!routerEnabled) {
      unsetEnvList.push("OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL");
    } else if (profile?.kind === "subscription") {
      unsetEnvList.push("OPENAI_API_KEY", "CODEX_API_KEY");
    }
    const unsetEnv = dedupeStrings(unsetEnvList).filter((key) => !Object.hasOwn(env, key));

    const defaultBinary = path.join(realHome, ".local", "bin", "codex");
    const binary = profile?.binaryPath?.trim() || defaultBinary;
    const accessArgs = req.accessLevel ? CODEX_ACCESS_ARGS[req.accessLevel] ?? [] : [];
    const modelArgs = req.model?.trim() ? ["--model", req.model.trim()] : [];
    const effortArgs = req.effort?.trim()
      ? ["-c", `model_reasoning_effort="${req.effort.trim()}"`]
      : [];
    const resumeArgs = req.sessionId?.trim() ? this.resumeArgs(req.sessionId) : [];

    const argv = [
      binary,
      ...(profile?.prependArgs ?? []),
      ...routerArgs,
      ...accessArgs,
      ...modelArgs,
      ...effortArgs,
      ...resumeArgs,
      ...(req.extraArgs ?? []),
    ];

    const configDir =
      env.CODEX_HOME ||
      (explicitHome ? req.env?.CODEX_HOME : baseEnv.CODEX_HOME)?.trim() ||
      path.join(realHome, ".codex");

    return {
      argv,
      env,
      unsetEnv,
      cwd: req.cwd,
      ...(shadowHome ? { shadowHome } : {}),
      configDir,
      ...(profile?.overlay !== undefined ? { overlay: profile.overlay } : {}),
      ...(profile?.isolationMode ? { isolationMode: profile.isolationMode } : {}),
    };
  }

  prepareProfileHome(ctx: ProfilePrepareContext): void {
    const shadowHome = ctx.launch.shadowHome?.trim();
    if (!shadowHome) {
      return;
    }
    let isAuthOverlay = ctx.launch.isolationMode === "auth_overlay";
    if (ctx.launch.isolationMode === undefined) {
      const profileName = ctx.profileName?.trim() || ctx.launch.env.HARNESS_PROFILE?.trim();
      if (profileName) {
        const cfg = loadProfileConfig("codex", profileName, {
          homeDir: ctx.realHome,
          spacesDir: ctx.spacesDir,
        });
        isAuthOverlay = cfg?.isolationMode === "auth_overlay";
      }
    }
    if (isAuthOverlay) {
      const userConfig = loadSpacesConfig({
        homeDir: ctx.realHome,
        spacesDir: ctx.spacesDir,
        env: ctx.env,
      });
      const dotfilesRoots = resolveConfiguredDotfilesRoots(
        ctx.realHome,
        ctx.env,
        userConfig,
      );
      prepareCodexAuthOverlay({
        shadowHome,
        realHome: ctx.realHome,
        env: ctx.env,
        dotfilesRoots,
        ...(userConfig.profiles.extraOverlaySources
          ? { extraOverlaySources: userConfig.profiles.extraOverlaySources }
          : {}),
      });
      return;
    }
    prepareStandardProfileHome(this.spec, ctx);
  }

  transferSession(req: {
    sessionId: string;
    fromConfigDir: string;
    toConfigDir: string;
    cwd?: string;
    overwrite?: boolean;
  }) {
    return transferCodexSession(req);
  }

  startHeadless(req: HeadlessStartRequest): HeadlessSession {
    const launch = this.buildInteractiveLaunch(req);
    if (this.headlessFactory) {
      return this.headlessFactory(req, launch);
    }
    return new CodexHeadlessExecutor({
      threadId: req.threadId,
      launch,
      sessionId: req.sessionId,
      accessLevel: req.accessLevel,
      model: req.model,
      effort: req.effort,
    });
  }

  storePaths(homeDir: string): string[] {
    return [
      path.join(homeDir, ".codex", "sessions"),
      path.join(homeDir, ".codex", "archived_sessions"),
    ];
  }

  listConversations(opts: ConversationListOptions): ConversationRecord[] {
    const codexDirs = this.resolveListCodexDirs(opts.homeDir);
    const seenPaths = new Set<string>();
    const records: ConversationRecord[] = [];

    for (const codexDir of codexDirs) {
      const indexMap = loadCodexSessionIndex(codexDir);
      const sources: Array<{ dir: string; archived: boolean }> = [
        { dir: path.join(codexDir, "sessions"), archived: false },
      ];
      if (opts.includeArchived) {
        sources.push({ dir: path.join(codexDir, "archived_sessions"), archived: true });
      }

      for (const source of sources) {
        const files: string[] = [];
        walkRolloutFiles(source.dir, files);
        for (const filePath of files) {
          const absPath = path.resolve(filePath);
          if (seenPaths.has(absPath)) {
            continue;
          }
          seenPaths.add(absPath);

          let st;
          try {
            st = statSync(absPath);
          } catch {
            continue;
          }

          const meta = inspectRolloutFile(absPath);
          const idx = indexMap.get(meta.sessionId);
          if (idx?.deleted) {
            continue;
          }

          const cwd = meta.cwd || idx?.cwd || "";
          const title = idx?.title || "";
          const createdAtMs = meta.createdAtMs || Math.trunc(st.birthtimeMs || st.mtimeMs);
          const updatedAtMs = Math.max(
            Math.trunc(st.mtimeMs),
            meta.latestTimestampMs,
            idx?.updatedAtMs ?? 0,
          );

          records.push({
            id: meta.sessionId,
            agent: this.spec.id,
            app: this.spec.cliDisplayApp,
            ...(opts.profile ? { profile: opts.profile } : {}),
            ...(cwd ? { cwd } : {}),
            ...(title ? { title } : {}),
            ...(meta.firstUserMessage ? { firstMessage: meta.firstUserMessage } : {}),
            ...(meta.lastMessage ? { lastMessage: meta.lastMessage } : {}),
            ...(meta.model ? { model: meta.model } : {}),
            sourcePath: absPath,
            resumeTarget: meta.sessionId,
            createdAtMs,
            updatedAtMs,
            messageCount: meta.messageCount,
            ...(source.archived ? { archived: true } : {}),
          });
        }
      }
    }

    records.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return records;
  }

  parseLog(sourcePath: string): ParsedLogMessage[] {
    if (!existsSync(sourcePath)) {
      return [];
    }
    let raw: string;
    try {
      raw = readFileSync(sourcePath, "utf8");
    } catch {
      return [];
    }

    const messages: ParsedLogMessage[] = [];
    let currentModel = "";
    let prevRole = "";
    let prevText = "";

    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(parsed)) {
        continue;
      }

      const rec = parseRolloutRecord(parsed);
      if (rec.model) {
        currentModel = rec.model;
      }
      if (!rec.turn) {
        continue;
      }
      if (rec.turn.role === prevRole && rec.turn.text === prevText) {
        continue;
      }
      prevRole = rec.turn.role;
      prevText = rec.turn.text;

      const model = rec.turn.model || (rec.turn.role === "assistant" ? currentModel : "");
      messages.push({
        role: rec.turn.role,
        text: rec.turn.text,
        ...(rec.turn.timestampMs !== undefined ? { timestampMs: rec.turn.timestampMs } : {}),
        ...(model ? { model } : {}),
      });
    }

    return messages;
  }

  readDelta(
    sessionId: string,
    _cwd: string,
    cursor?: DeltaCursor,
    configDir?: string,
  ): DeltaReadResult {
    const effectiveConfigDir = this.resolveConfigDir(configDir);
    const resolvedPath = this.locateSessionFile(
      sessionId,
      effectiveConfigDir,
      cursor?.sessionPath,
    );

    if (!resolvedPath || !isRegularFile(resolvedPath)) {
      return {
        nextCursor: {
          sessionPath: resolvedPath,
          byteOffset: 0,
        },
        turns: [],
      };
    }

    const fileSize = statSync(resolvedPath).size;
    let offset = cursor?.byteOffset ?? 0;
    let partial = cursor?.partialLine ?? "";

    if (offset < 0 || offset > fileSize) {
      offset = 0;
      partial = "";
    }

    if (offset === fileSize) {
      return {
        nextCursor: {
          sessionPath: resolvedPath,
          byteOffset: offset,
          ...(partial ? { partialLine: partial } : {}),
        },
        turns: [],
      };
    }

    const chunk = readBytesSlice(resolvedPath, offset, fileSize - offset);
    const nextOffset = offset + chunk.length;
    const combined = partial + chunk.toString("utf8");
    const endsWithNewline = combined.endsWith("\n");
    const rawLines = combined.split("\n");

    let nextPartial = "";
    if (!endsWithNewline) {
      nextPartial = rawLines.pop() ?? "";
    } else if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
      rawLines.pop();
    }

    const turns: ParsedDiskTurn[] = [];
    let lastModel = "";
    let lastUsage: TurnUsage | undefined;
    let prevRole = "";
    let prevText = "";

    for (const rawLine of rawLines) {
      const line = rawLine.replace(/\r$/, "").trim();
      if (!line) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(parsed)) {
        continue;
      }

      const rec = parseRolloutRecord(parsed);
      if (rec.model) {
        lastModel = rec.model;
      }
      if (rec.usage) {
        lastUsage = rec.usage;
      }
      if (rec.turn) {
        if (rec.turn.role === prevRole && rec.turn.text === prevText) {
          continue;
        }
        prevRole = rec.turn.role;
        prevText = rec.turn.text;
        const turn: ParsedDiskTurn = {
          role: rec.turn.role,
          text: rec.turn.text,
        };
        if (rec.turn.timestampMs !== undefined) turn.timestampMs = rec.turn.timestampMs;
        const turnModel = rec.turn.model || (rec.turn.role === "assistant" ? lastModel : "");
        if (turnModel) turn.model = turnModel;
        turns.push(turn);
      }
    }

    const indexMap = loadCodexSessionIndex(effectiveConfigDir);
    const effectiveSid = sessionId.trim() || extractSessionIdFromFilename(resolvedPath);
    const indexTitle = indexMap.get(effectiveSid)?.title;

    const result: DeltaReadResult = {
      nextCursor: {
        sessionPath: resolvedPath,
        byteOffset: nextOffset,
        ...(nextPartial ? { partialLine: nextPartial } : {}),
      },
      turns,
    };
    if (indexTitle) result.title = indexTitle;
    if (lastModel) result.model = lastModel;
    if (lastUsage) result.usage = lastUsage;
    return result;
  }

  resolveVendorSession: VendorSessionLookup = (
    _agent: string,
    cwd: string,
    profile: string,
    title: string,
    exclude: ReadonlySet<string>,
  ) => {
    const configDirs = this.resolveCandidateConfigDirs(profile);
    const wantCwd = normalizeCwd(cwd);
    const wantTitle = title.trim().toLowerCase();

    interface Candidate {
      sessionId: string;
      title: string;
      firstMessage: string;
      mtimeMs: number;
      latestTimestampMs: number;
    }

    let storeAvailable = false;
    const seenPaths = new Set<string>();
    const candidates: Candidate[] = [];

    for (const cfgDir of configDirs) {
      const sessionsRoot = path.join(cfgDir, "sessions");
      if (!isDirectory(sessionsRoot)) {
        continue;
      }
      storeAvailable = true;

      const indexMap = loadCodexSessionIndex(cfgDir);
      const files: string[] = [];
      walkRolloutFiles(sessionsRoot, files);

      for (const filePath of files) {
        const absPath = path.resolve(filePath);
        if (seenPaths.has(absPath)) {
          continue;
        }
        seenPaths.add(absPath);

        let mtimeMs = 0;
        try {
          mtimeMs = statSync(absPath).mtimeMs;
        } catch {
          continue;
        }

        const meta = inspectRolloutFile(absPath);
        if (!meta.sessionId) {
          continue;
        }
        const idx = indexMap.get(meta.sessionId);
        if (idx?.deleted) {
          continue;
        }

        const effectiveCwd = meta.cwd || idx?.cwd || "";
        if (wantCwd) {
          const normEffectiveCwd = normalizeCwd(effectiveCwd);
          if (!normEffectiveCwd || normEffectiveCwd !== wantCwd) {
            continue;
          }
        }

        candidates.push({
          sessionId: meta.sessionId,
          title: idx?.title || "",
          firstMessage: cleanSingleLine(meta.firstUserMessage),
          mtimeMs,
          latestTimestampMs: meta.latestTimestampMs,
        });
      }
    }

    if (!storeAvailable) {
      return { sessionId: "", storeAvailable: false };
    }

    candidates.sort((a, b) => {
      if (a.mtimeMs !== b.mtimeMs) {
        return b.mtimeMs - a.mtimeMs;
      }
      if (a.latestTimestampMs !== b.latestTimestampMs) {
        return b.latestTimestampMs - a.latestTimestampMs;
      }
      return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0;
    });

    if (wantTitle) {
      for (const cand of candidates) {
        if (exclude.has(cand.sessionId)) {
          continue;
        }
        if (
          (cand.title && cand.title.trim().toLowerCase() === wantTitle) ||
          (cand.firstMessage && cand.firstMessage.trim().toLowerCase() === wantTitle)
        ) {
          return { sessionId: cand.sessionId, storeAvailable: true };
        }
      }
    }

    for (const cand of candidates) {
      if (exclude.has(cand.sessionId)) {
        continue;
      }
      return { sessionId: cand.sessionId, storeAvailable: true };
    }

    return { sessionId: "", storeAvailable: true };
  };

  async stopAndFlush(opts: StopAndFlushOptions): Promise<DeltaReadResult | null> {
    let sessionId = opts.sessionId?.trim() ?? "";

    if (opts.headlessSession) {
      const stopResult = await opts.headlessSession.stopAndFlush();
      if (!sessionId && stopResult.sessionId?.trim()) {
        sessionId = stopResult.sessionId.trim();
      }
      if (!sessionId) {
        sessionId = opts.headlessSession.getSessionId()?.trim() ?? "";
      }
    }

    if (opts.stopInteractive) {
      await opts.stopInteractive();
    }

    if (!sessionId && !opts.cursor?.sessionPath) {
      return null;
    }

    const effectiveSessionId =
      sessionId || extractSessionIdFromFilename(opts.cursor!.sessionPath);

    let effectiveConfigDir = opts.configDir?.trim() || undefined;
    if (!effectiveConfigDir && opts.profile?.trim()) {
      const { realHome, spacesDir } = this.resolvePaths();
      const profileCfg = loadProfileConfig("codex", opts.profile.trim(), {
        homeDir: realHome,
        spacesDir,
      });
      if (profileCfg?.shadowHomePath) {
        effectiveConfigDir = profileCfg.shadowHomePath;
      } else if (profileCfg?.homePath) {
        effectiveConfigDir = profileCfg.homePath;
      }
    }

    return this.readDelta(effectiveSessionId, opts.cwd, opts.cursor, effectiveConfigDir);
  }

  private resolvePaths(
    reqHomeDir?: string,
    reqSpacesDir?: string,
    env: Record<string, string | undefined> = process.env,
  ): { realHome: string; spacesDir: string } {
    const explicitHome = reqHomeDir ?? this.homeDir;
    const realHome = realHomeDir(explicitHome ?? env.HOME);
    const explicitSpaces = reqSpacesDir?.trim() || this.spacesDir?.trim();
    const spacesDir =
      explicitSpaces ||
      (explicitHome ? path.join(realHome, SPACES_CONFIG_DIR_NAME) : defaultSpacesDir(realHome, env));
    return { realHome, spacesDir };
  }

  private resolveConfigDir(explicitConfigDir?: string): string {
    const trimmed = explicitConfigDir?.trim();
    if (trimmed) {
      return trimmed;
    }
    if (!this.homeDir) {
      const envDir = (process.env.CODEX_HOME ?? "").trim();
      if (envDir) {
        return envDir;
      }
    }
    return path.join(realHomeDir(this.homeDir), ".codex");
  }

  private resolveListCodexDirs(homeDir: string): string[] {
    const dotCodex = path.join(homeDir, ".codex");
    const dirs: string[] = [];
    if (
      isDirectory(path.join(dotCodex, "sessions")) ||
      isDirectory(path.join(dotCodex, "archived_sessions"))
    ) {
      dirs.push(dotCodex);
    }
    if (
      isDirectory(path.join(homeDir, "sessions")) ||
      isDirectory(path.join(homeDir, "archived_sessions"))
    ) {
      dirs.push(homeDir);
    }
    if (dirs.length === 0) {
      dirs.push(dotCodex);
    }
    return dedupeStrings(dirs);
  }

  private resolveCandidateConfigDirs(profile: string): string[] {
    const { realHome, spacesDir } = this.resolvePaths();
    const wantProfile = profile.trim();
    const dirs: string[] = [];

    const pushShadowVariants = (shadowHome: string) => {
      if (!shadowHome) return;
      dirs.push(shadowHome);
      dirs.push(path.join(shadowHome, ".codex"));
    };

    if (wantProfile && wantProfile.toLowerCase() !== "default") {
      const cfg = loadProfileConfig("codex", wantProfile, {
        homeDir: realHome,
        spacesDir,
      });
      if (cfg?.shadowHomePath) {
        pushShadowVariants(cfg.shadowHomePath);
      } else if (cfg?.homePath) {
        pushShadowVariants(cfg.homePath);
      }
      const spacesShadowHome = path.join(spacesDir, "profiles", "codex", wantProfile, "home");
      if (isDirectory(spacesShadowHome)) {
        pushShadowVariants(spacesShadowHome);
      }
      if (dirs.length > 0) {
        return dedupeStrings(dirs);
      }
    }

    if (!this.homeDir) {
      const envDir = (process.env.CODEX_HOME ?? "").trim();
      if (envDir) {
        dirs.push(envDir);
      }
    }
    dirs.push(path.join(realHome, ".codex"));

    return dedupeStrings(dirs);
  }

  private locateSessionFile(
    sessionId: string,
    configDir: string,
    cursorSessionPath?: string,
  ): string {
    if (cursorSessionPath && isRegularFile(cursorSessionPath)) {
      return cursorSessionPath;
    }

    const sid = sessionId.trim();
    if (!sid) {
      return cursorSessionPath ?? "";
    }

    const roots = [
      path.join(configDir, "sessions"),
      path.join(configDir, "archived_sessions"),
    ];
    const allFiles: string[] = [];
    for (const root of roots) {
      walkRolloutFiles(root, allFiles);
    }

    // Fast path: filename contains sessionId (e.g. rollout-2026-...-<uuid>.jsonl)
    for (const filePath of allFiles) {
      const base = path.basename(filePath);
      if (base.includes(sid)) {
        return filePath;
      }
    }

    // Fallback: inspect session_meta header in each rollout file
    for (const filePath of allFiles) {
      const meta = inspectRolloutFile(filePath);
      if (meta.sessionId === sid) {
        return filePath;
      }
    }

    return cursorSessionPath ?? "";
  }

  private readonly telemetryCache = new Map<string, CodexRolloutTelemetryCacheEntry>();
  private readonly rateLimitCache = new Map<string, CodexCachedRateLimit>();

  readUsage(opts: UsageScanOptions): UsageRecordInput[] {
    if (opts.signal?.aborted) return [];
    const homeDir = opts.homeDir.trim();
    if (!homeDir) return [];

    const roots = new Set<string>([
      path.join(homeDir, ".codex", "sessions"),
      path.join(homeDir, ".codex", "archived_sessions"),
    ]);
    const envCodexHome = (
      opts.env?.CODEX_HOME ??
      (opts.isRealHome ? process.env.CODEX_HOME : undefined) ??
      ""
    ).trim();
    if (envCodexHome) {
      const expanded = expandCodexHomePath(envCodexHome, homeDir);
      roots.add(path.join(expanded, "sessions"));
      roots.add(path.join(expanded, "archived_sessions"));
    }
    if (!opts.isRealHome) {
      if (isDirectory(path.join(homeDir, "sessions"))) {
        roots.add(path.join(homeDir, "sessions"));
      }
      if (isDirectory(path.join(homeDir, "archived_sessions"))) {
        roots.add(path.join(homeDir, "archived_sessions"));
      }
    }

    const all: UsageRecordInput[] = [];
    for (const root of roots) {
      if (opts.signal?.aborted) break;
      if (!isDirectory(root)) continue;
      const files: string[] = [];
      walkCodexJsonlFiles(root, files, opts.signal);
      for (const filePath of files) {
        if (opts.signal?.aborted) break;
        const scanned = scanJsonlFileIncremental<CodexUsageScanState>({
          filePath,
          provider: "codex",
          sinceMs: opts.sinceMs,
          cache: opts.cache,
          initialState: () => ({
            sessionId: "",
            cwd: "",
            model: "",
            speed: "standard",
            sawSessionMeta: false,
            isFork: false,
            suppressingForkCopies: false,
            hasForkAnchor: false,
            forkAnchorMs: 0,
            lastUsageSignature: "",
            prevTotal: null,
            pendingTools: [],
          }),
          parseLine: (line, state, emit) => {
            const rec = parseCodexUsageLine(line, filePath, state, opts.profile);
            if (rec) emit(rec);
            return false;
          },
        });

        for (const rec of scanned) {
          if (opts.sinceMs && rec.tsMs < opts.sinceMs) continue;
          all.push(opts.profile && !rec.profile ? { ...rec, profile: opts.profile } : rec);
        }
      }
    }

    return all;
  }

  readSessionTelemetry(q: SessionTelemetryQuery): SessionMetrics | null {
    if (q.signal?.aborted) return null;
    const homeDir = q.homeDir.trim() || realHomeDir(this.homeDir);

    const { rolloutPath, configRoot } = locateCodexTelemetryRollout(q, homeDir);
    if (!rolloutPath || !isSafeRegularFile(rolloutPath)) return null;

    const entry = updateCodexTelemetryCache(this.telemetryCache, rolloutPath);
    if (!entry) return null;

    if (entry.rateLimit) {
      const cacheKey = configRoot || path.join(homeDir, ".codex");
      const existing = this.rateLimitCache.get(cacheKey);
      if (!existing || entry.rateLimit.observedAtMs >= existing.observedAtMs) {
        this.rateLimitCache.set(cacheKey, entry.rateLimit);
      }
    }

    const sessionId = entry.sessionId || (q.sessionId ?? "").trim() || extractSessionIdFromFilename(rolloutPath);
    const contextWindow =
      entry.contextWindow > 0
        ? entry.contextWindow
        : codexContextWindowForModel(entry.model, entry.maxContextTokens);

    return {
      sessionId,
      ...(entry.model ? { model: entry.model } : {}),
      ...(entry.effort ? { effort: entry.effort } : {}),
      ...(entry.summary ? { summary: entry.summary } : {}),
      ...(entry.currentTask ? { currentTask: entry.currentTask } : {}),
      usage: { ...entry.usage },
      contextTokens: entry.lastContextTokens,
      contextWindow,
      turnCount: entry.turnCount,
      compactions: entry.compactionCount,
      tokenHistory: entry.tokenHistory.slice(),
      contextHistory: entry.contextHistory.slice(),
    };
  }

  async readQuota(q: QuotaQuery): Promise<ProviderUsageLimits | null> {
    const nowMs = Date.now();
    const homeDir = resolveProfileHome(q);
    const codexHome =
      resolveProfileEnv(q, "CODEX_HOME") || (homeDir ? path.join(homeDir, ".codex") : "");

    const unavailable = (
      reason: "unsupported" | "missing_credentials" | "probe_failed" | "rate_limited",
      message: string,
    ): ProviderUsageLimits => ({
      provider: "codex",
      profile: q.profile,
      ...(q.displayName ? { displayName: q.displayName } : {}),
      source: "api",
      observedAtMs: nowMs,
      windows: [],
      unavailable: { reason, message },
    });

    if (!codexHome) {
      return unavailable("unsupported", "Codex home directory not found.");
    }

    const authPath = path.join(codexHome, "auth.json");
    const authExists = isSafeRegularFile(authPath);
    let authDoc: Record<string, unknown> | null = null;
    if (authExists) {
      try {
        const parsed = JSON.parse(readFileSync(authPath, "utf8")) as unknown;
        if (isRecord(parsed)) authDoc = parsed;
      } catch {
        if (q.mode !== "localOnly") {
          return unavailable("probe_failed", "Could not read Codex auth.json.");
        }
      }
    }

    const authMode = strField(authDoc ?? undefined, "auth_mode").toLowerCase();
    if (authMode === "api_key") {
      return unavailable("unsupported", "Codex usage limits require ChatGPT OAuth authentication.");
    }

    if (q.mode === "localOnly") {
      return this.readLocalCodexQuota(codexHome, homeDir, q, nowMs);
    }

    if (!authExists || !authDoc) {
      return unavailable("missing_credentials", "Codex auth.json not found.");
    }

    const tokensObj = isRecord(authDoc.tokens) ? authDoc.tokens : undefined;
    const accessToken = strField(tokensObj, "access_token");
    if (!accessToken) {
      return unavailable("unsupported", "Codex usage limits require ChatGPT OAuth authentication.");
    }

    const idToken = strField(tokensObj, "id_token");
    const claims = decodeCodexJwtClaims(idToken || accessToken);
    const accountId =
      strField(tokensObj, "account_id") ||
      strField(tokensObj, "chatgpt_account_id") ||
      strField(authDoc, "account_id") ||
      claims.accountId;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      originator: CODEX_WHAM_ORIGINATOR,
    };
    if (accountId) {
      headers["ChatGPT-Account-Id"] = accountId;
    }

    let resp;
    try {
      resp = await safeLimitFetch(CODEX_USAGE_API_URL, {
        method: "GET",
        headers,
        fetchFn: q.fetchFn,
        signal: q.signal,
      });
    } catch {
      return unavailable("probe_failed", "Could not read Codex usage limits.");
    }

    if (resp.status === 429) {
      return unavailable("rate_limited", "Codex usage endpoint rate limited.");
    }
    if (!resp.ok) {
      return unavailable("probe_failed", `Codex usage endpoint returned HTTP ${resp.status}.`);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(resp.bodyText);
    } catch {
      return unavailable("probe_failed", "Could not decode Codex usage response.");
    }
    if (!isRecord(payload)) {
      return unavailable("probe_failed", "Could not decode Codex usage response.");
    }

    const plan = strField(payload, "plan_type") || claims.plan;
    const windows = parseCodexWhamWindows(payload, plan, nowMs);
    const resetCredits = parseCodexResetCredits(payload);

    return {
      provider: "codex",
      profile: q.profile,
      ...(q.displayName ? { displayName: q.displayName } : {}),
      ...(claims.email ? { email: claims.email } : {}),
      ...(plan ? { plan } : {}),
      source: "api",
      observedAtMs: nowMs,
      credentialFingerprint: sha256Fingerprint("codex", accessToken),
      windows,
      ...(resetCredits ? { resetCredits } : {}),
    };
  }

  normalizeQuotaWindows(windows: UsageLimitWindow[]): UsageLimitWindow[] {
    const weekly = windows.find((w) => w.kind === "weekly" && w.used_percent >= 100);
    if (!weekly) return windows;
    return windows.map((w) => {
      if (w.kind !== "session") return w;
      return {
        ...w,
        used_percent: 100,
        ...(weekly.resets_at_ms !== undefined ? { resets_at_ms: weekly.resets_at_ms } : {}),
      };
    });
  }

  collectLiveMcp(snapshot: ProcessSnapshotLike): LiveMCPServer[] {
    if (!snapshot || snapshot.processes.size === 0) return [];
    const nowSec = Math.floor(Date.now() / 1000);
    const servers: LiveMCPServer[] = [];

    for (const proc of snapshot.processes.values()) {
      if (!isCodexMcpServerProcess(proc)) continue;

      const parentCli = resolveMcpParentCli(proc.ppid, snapshot.processes);
      const profile = parseCodexMcpProfile(proc.cmdline);
      const memKb = sumProcessTreeRssKb(proc.pid, snapshot);
      const openFiles = snapshot.getOpenFiles(proc.pid);

      const seenRollouts = new Set<string>();
      const threads: LiveMCPThread[] = [];
      let activeCount = 0;
      let lastActivity = 0;

      for (const f of openFiles) {
        if (!isCodexRolloutPath(f) || seenRollouts.has(f)) continue;
        seenRollouts.add(f);

        let updatedAt = 0;
        let sizeBytes = 0;
        let active = false;
        try {
          const st = statSync(f);
          updatedAt = Math.floor(st.mtimeMs / 1000);
          sizeBytes = st.size;
          const ageSec = nowSec - updatedAt;
          if (ageSec >= 0 && ageSec < CODEX_MCP_ACTIVE_MTIME_SECS) {
            active = true;
            activeCount += 1;
          }
          if (updatedAt > lastActivity) {
            lastActivity = updatedAt;
          }
        } catch {
          // File may have been deleted; keep zeroed metadata.
        }

        threads.push({
          path: f,
          updated_at: updatedAt,
          size_bytes: sizeBytes,
          active,
        });
      }

      threads.sort((a, b) => b.updated_at - a.updated_at);

      servers.push({
        agent: "codex",
        pid: proc.pid,
        ppid: proc.ppid,
        parent_cli: parentCli,
        profile,
        command: proc.cmdline.join(" "),
        mem_kb: memKb,
        active_threads: activeCount,
        total_threads: threads.length,
        last_activity_at: lastActivity,
        threads,
      });
    }

    servers.sort((a, b) => {
      if (a.parent_cli !== b.parent_cli) {
        return a.parent_cli < b.parent_cli ? -1 : 1;
      }
      return a.pid - b.pid;
    });

    return servers;
  }

  private readLocalCodexQuota(
    codexHome: string,
    homeDir: string,
    q: QuotaQuery,
    nowMs: number,
  ): ProviderUsageLimits | null {
    let best: CodexCachedRateLimit | null = null;
    const mem = this.rateLimitCache.get(codexHome) ?? this.rateLimitCache.get(path.resolve(codexHome));
    if (mem) {
      best = mem;
    }

    const diskCandidates: string[] = [];
    if (homeDir) {
      diskCandidates.push(
        path.join(homeDir, ".cache", "spaces", "codex-rate-limits.json"),
        path.join(homeDir, ".cache", "abtop", "codex-rate-limits.json"),
      );
    }
    diskCandidates.push(path.join(codexHome, "rate-limits.json"));

    for (const filePath of diskCandidates) {
      const parsed = readCodexDiskRateLimitCache(filePath);
      if (!parsed) continue;
      if (!best || parsed.observedAtMs > best.observedAtMs) {
        best = parsed;
      }
    }

    if (!best || best.windows.length === 0) return null;

    return {
      provider: "codex",
      profile: q.profile,
      ...(q.displayName ? { displayName: q.displayName } : {}),
      ...(best.plan ? { plan: best.plan } : {}),
      source: best.source,
      observedAtMs: best.observedAtMs || nowMs,
      windows: best.windows.map((w) => ({ ...w })),
    };
  }
}

interface CodexTokenSnapshot {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

interface CodexUsageScanState {
  sessionId: string;
  cwd: string;
  model: string;
  speed: "standard" | "fast" | "ultrafast";
  sawSessionMeta: boolean;
  isFork: boolean;
  suppressingForkCopies: boolean;
  hasForkAnchor: boolean;
  forkAnchorMs: number;
  lastUsageSignature: string;
  prevTotal: CodexTokenSnapshot | null;
  pendingTools: string[];
}

interface CodexCachedRateLimit {
  source: string;
  plan?: string;
  observedAtMs: number;
  windows: UsageLimitWindow[];
}

interface CodexRolloutTelemetryCacheEntry {
  dev: bigint;
  ino: bigint;
  offset: number;
  sessionId: string;
  cwd: string;
  model: string;
  effort: string;
  contextWindow: number;
  usage: TokenUsage;
  lastContextTokens: number;
  maxContextTokens: number;
  prevContextTokens: number;
  prevCacheRead: number;
  compactionCount: number;
  turnCount: number;
  tokenHistory: number[];
  contextHistory: number[];
  summary: string;
  currentTask: string;
  rateLimit: CodexCachedRateLimit | null;
}

function expandCodexHomePath(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/")) return path.join(homeDir, trimmed.slice(2));
  return trimmed;
}

function codexNonNegInt(val: unknown): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) return 0;
  return Math.trunc(val);
}

function codexClampPct(val: number): number {
  if (!Number.isFinite(val)) return 0;
  if (val < 0) return 0;
  if (val > 100) return 100;
  return val;
}

function codexAppendCapped(arr: number[], value: number, maxLen: number): void {
  arr.push(value);
  if (arr.length > maxLen) {
    arr.splice(0, arr.length - maxLen);
  }
}

function walkCodexJsonlFiles(
  dir: string,
  out: string[],
  signal?: AbortSignal,
  depth = 0,
): void {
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
      walkCodexJsonlFiles(full, out, signal, depth + 1);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) {
      out.push(full);
    }
  }
}

function toCodexTokenSnapshot(raw: Record<string, unknown>): CodexTokenSnapshot {
  return {
    inputTokens: codexNonNegInt(raw.input_tokens),
    cachedInputTokens: codexNonNegInt(raw.cached_input_tokens),
    cacheWriteInputTokens: codexNonNegInt(raw.cache_write_input_tokens),
    outputTokens: codexNonNegInt(raw.output_tokens),
    reasoningOutputTokens: codexNonNegInt(raw.reasoning_output_tokens),
  };
}

function codexSnapSignature(s: CodexTokenSnapshot): string {
  return `${s.inputTokens}:${s.cachedInputTokens}:${s.cacheWriteInputTokens}:${s.outputTokens}:${s.reasoningOutputTokens}`;
}

function codexSnapsEqual(a: CodexTokenSnapshot, b: CodexTokenSnapshot): boolean {
  return (
    a.inputTokens === b.inputTokens &&
    a.cachedInputTokens === b.cachedInputTokens &&
    a.cacheWriteInputTokens === b.cacheWriteInputTokens &&
    a.outputTokens === b.outputTokens &&
    a.reasoningOutputTokens === b.reasoningOutputTokens
  );
}

function normalizeCodexSpeed(tier: string): "standard" | "fast" | "ultrafast" {
  const low = tier.trim().toLowerCase();
  if (low === "priority" || low === "fast") return "fast";
  if (low === "ultrafast") return "ultrafast";
  return "standard";
}

function normalizeCodexToolName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "exec_command" || trimmed === "shell") return "Bash";
  if (trimmed === "apply_patch") return "Edit";
  return trimmed;
}

function isCodexForkMeta(payload: Record<string, unknown>): boolean {
  if (strField(payload, "forked_from_id")) return true;
  const source = isRecord(payload.source) ? payload.source : undefined;
  const subagent = source && isRecord(source.subagent) ? source.subagent : undefined;
  const spawn = subagent && isRecord(subagent.thread_spawn) ? subagent.thread_spawn : undefined;
  return Boolean(strField(spawn, "parent_thread_id"));
}

function parseCodexUsageLine(
  line: string,
  filePath: string,
  state: CodexUsageScanState,
  profile?: string,
): UsageRecordInput | null {
  if (
    !line.includes('"token_count"') &&
    !line.includes('"turn_context"') &&
    !line.includes('"thread_settings_applied"') &&
    !line.includes('"service_tier"') &&
    !line.includes('"session_meta"') &&
    !line.includes('"function_call"')
  ) {
    return null;
  }

  let rec: unknown;
  try {
    rec = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(rec) || !isRecord(rec.payload)) return null;

  const recType = strField(rec, "type");
  const payload = rec.payload;
  const payloadType = strField(payload, "type");

  if (recType === "session_meta") {
    if (state.sawSessionMeta) return null;
    state.sawSessionMeta = true;
    const sid = strField(payload, "id") || strField(payload, "session_id");
    if (sid) state.sessionId = sid;
    const cwd = strField(payload, "cwd");
    if (cwd) state.cwd = cwd;
    const model = strField(payload, "model");
    if (model) state.model = model;
    if (isCodexForkMeta(payload)) {
      state.isFork = true;
      state.suppressingForkCopies = true;
    }
    return null;
  }

  if (recType === "turn_context") {
    const model = strField(payload, "model");
    if (model) state.model = model;
    if (!state.cwd) {
      const cwd = strField(payload, "cwd");
      if (cwd) state.cwd = cwd;
    }
    const tier = strField(payload, "service_tier");
    if (tier) state.speed = normalizeCodexSpeed(tier);
    return null;
  }

  if (recType === "response_item") {
    if (payloadType === "function_call") {
      const tool = normalizeCodexToolName(strField(payload, "name"));
      if (tool) state.pendingTools.push(tool);
    }
    return null;
  }

  if (payloadType === "thread_settings_applied" || recType === "thread_settings_applied") {
    const tsObj = isRecord(payload.thread_settings) ? payload.thread_settings : undefined;
    const tier = strField(tsObj, "service_tier") || strField(payload, "service_tier");
    state.speed = normalizeCodexSpeed(tier);
    return null;
  }

  if (payloadType !== "token_count" || !isRecord(payload.info)) return null;

  const tsMs = parseTimestampMs(rec.timestamp);
  if (!tsMs || tsMs <= 0 || !state.model) return null;

  const info = payload.info;
  const curTotal = isRecord(info.total_token_usage)
    ? toCodexTokenSnapshot(info.total_token_usage)
    : null;
  const lastRaw = isRecord(info.last_token_usage) ? info.last_token_usage : null;

  let snap: CodexTokenSnapshot | null = null;
  if (lastRaw) {
    const lastSnap = toCodexTokenSnapshot(lastRaw);
    const sig = codexSnapSignature(lastSnap);
    if (sig === state.lastUsageSignature) return null;
    if (curTotal && state.prevTotal && codexSnapsEqual(curTotal, state.prevTotal)) return null;
    state.lastUsageSignature = sig;
    if (curTotal) state.prevTotal = { ...curTotal };
    snap = lastSnap;
  } else if (curTotal) {
    if (state.prevTotal && codexSnapsEqual(curTotal, state.prevTotal)) return null;
    if (state.prevTotal) {
      snap = {
        inputTokens: Math.max(0, curTotal.inputTokens - state.prevTotal.inputTokens),
        cachedInputTokens: Math.max(0, curTotal.cachedInputTokens - state.prevTotal.cachedInputTokens),
        cacheWriteInputTokens: Math.max(
          0,
          curTotal.cacheWriteInputTokens - state.prevTotal.cacheWriteInputTokens,
        ),
        outputTokens: Math.max(0, curTotal.outputTokens - state.prevTotal.outputTokens),
        reasoningOutputTokens: Math.max(
          0,
          curTotal.reasoningOutputTokens - state.prevTotal.reasoningOutputTokens,
        ),
      };
    } else {
      snap = { ...curTotal };
    }
    state.prevTotal = { ...curTotal };
  }

  if (!snap) return null;

  if (state.isFork && state.suppressingForkCopies) {
    if (!state.hasForkAnchor) {
      state.hasForkAnchor = true;
      state.forkAnchorMs = tsMs;
      return null;
    }
    if (tsMs - state.forkAnchorMs < CODEX_FORK_BURST_WINDOW_MS) {
      return null;
    }
    state.suppressingForkCopies = false;
  }

  const uncachedInput = Math.max(
    0,
    snap.inputTokens - snap.cachedInputTokens - snap.cacheWriteInputTokens,
  );
  const outputTokens = snap.outputTokens;
  const reasoningTokens = Math.min(snap.reasoningOutputTokens, outputTokens);

  if (
    uncachedInput +
      snap.cachedInputTokens +
      snap.cacheWriteInputTokens +
      outputTokens <=
    0
  ) {
    return null;
  }

  const tools = state.pendingTools.length > 0 ? state.pendingTools.slice() : undefined;
  state.pendingTools = [];

  return {
    filePath,
    provider: "codex",
    ...(profile ? { profile } : {}),
    sessionId: state.sessionId,
    ...(state.cwd ? { cwd: state.cwd } : {}),
    model: state.model,
    speed: state.speed || "standard",
    tsMs,
    uncachedInput,
    cachedInput: snap.cachedInputTokens,
    cacheCreation: snap.cacheWriteInputTokens,
    outputTokens,
    reasoningTokens,
    ...(tools ? { tools } : {}),
  };
}

function isCodexRolloutPath(p: string): boolean {
  const base = path.basename(p);
  return base.startsWith(ROLLOUT_FILE_PREFIX) && base.endsWith(".jsonl");
}

function codexConfigRootFromRollout(p: string): string {
  const slashed = p.replace(/\\/g, "/");
  const idx = slashed.indexOf("/sessions/");
  return idx > 0 ? slashed.slice(0, idx) : "";
}

function locateCodexTelemetryRollout(
  q: SessionTelemetryQuery,
  homeDir: string,
): { rolloutPath: string; configRoot: string } {
  for (const f of q.openFiles) {
    if (isCodexRolloutPath(f) && isSafeRegularFile(f)) {
      return { rolloutPath: f, configRoot: codexConfigRootFromRollout(f) };
    }
  }

  const sessionDirs: string[] = [];
  const seen = new Set<string>();
  const addRoot = (root: string) => {
    const trimmed = root.trim();
    if (!trimmed) return;
    const sd = path.resolve(trimmed, "sessions");
    if (seen.has(sd)) return;
    if (isDirectory(sd)) {
      seen.add(sd);
      sessionDirs.push(sd);
    }
  };
  for (const r of q.configRoots) addRoot(r);
  if (homeDir) addRoot(path.join(homeDir, ".codex"));

  if (sessionDirs.length === 0) return { rolloutPath: "", configRoot: "" };

  const cands: Array<{ filePath: string; cfgRoot: string; mtimeMs: number }> = [];
  for (const sd of sessionDirs) {
    const cfgRoot = path.dirname(sd);
    const files: string[] = [];
    walkRolloutFiles(sd, files);
    for (const f of files) {
      if (!isSafeRegularFile(f)) continue;
      try {
        cands.push({ filePath: f, cfgRoot, mtimeMs: statSync(f).mtimeMs });
      } catch {
        // ignore
      }
    }
  }

  cands.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const qSid = (q.sessionId ?? "").trim();
  if (qSid) {
    for (const c of cands) {
      if (path.basename(c.filePath).includes(qSid)) {
        return { rolloutPath: c.filePath, configRoot: c.cfgRoot };
      }
    }
    for (const c of cands) {
      const meta = peekCodexSessionMeta(c.filePath);
      if (meta.sessionId === qSid) {
        return { rolloutPath: c.filePath, configRoot: c.cfgRoot };
      }
    }
  }

  const qCwd = normalizeCwd(q.cwd);
  if (qCwd) {
    for (const c of cands) {
      const meta = peekCodexSessionMeta(c.filePath);
      if (meta.cwd && normalizeCwd(meta.cwd) === qCwd) {
        return { rolloutPath: c.filePath, configRoot: c.cfgRoot };
      }
    }
  }

  return { rolloutPath: "", configRoot: "" };
}

function peekCodexSessionMeta(filePath: string): { sessionId: string; cwd: string } {
  try {
    const head = readFileSync(filePath, "utf8").slice(0, 16_384);
    for (const line of head.split(/\r?\n/).slice(0, 8)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const doc = JSON.parse(trimmed) as unknown;
        if (isRecord(doc) && strField(doc, "type") === "session_meta" && isRecord(doc.payload)) {
          return {
            sessionId: strField(doc.payload, "id"),
            cwd: strField(doc.payload, "cwd"),
          };
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return { sessionId: "", cwd: "" };
}

function updateCodexTelemetryCache(
  cache: Map<string, CodexRolloutTelemetryCacheEntry>,
  filePath: string,
): CodexRolloutTelemetryCacheEntry | null {
  let st;
  try {
    st = lstatSync(filePath, { bigint: true });
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile()) return null;

  const size = Number(st.size);
  let entry = cache.get(filePath);
  if (!entry || entry.dev !== st.dev || entry.ino !== st.ino || size < entry.offset) {
    entry = {
      dev: st.dev,
      ino: st.ino,
      offset: 0,
      sessionId: "",
      cwd: "",
      model: "",
      effort: "",
      contextWindow: 0,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        reasoning_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cost_usd: 0,
        cost_priced: false,
      },
      lastContextTokens: 0,
      maxContextTokens: 0,
      prevContextTokens: 0,
      prevCacheRead: 0,
      compactionCount: 0,
      turnCount: 0,
      tokenHistory: [],
      contextHistory: [],
      summary: "",
      currentTask: "",
      rateLimit: null,
    };
    cache.set(filePath, entry);
  }
  if (size === entry.offset) return entry;

  const chunk = readBytesSlice(filePath, entry.offset, size - entry.offset);
  const text = chunk.toString("utf8");
  const endsWithNewline = text.endsWith("\n");
  const lines = text.split("\n");
  let consumedBytes = entry.offset;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const isLast = i === lines.length - 1;
    if (isLast && !endsWithNewline) {
      const trimmed = rawLine.trim();
      if (!trimmed) break;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (isRecord(parsed)) parseCodexTelemetryLine(parsed, entry);
      } catch {
        break;
      }
      consumedBytes += Buffer.byteLength(rawLine, "utf8");
      break;
    }

    const lineBytes = Buffer.byteLength(rawLine, "utf8") + (isLast ? 0 : 1);
    const trimmed = rawLine.trim();
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (isRecord(parsed)) parseCodexTelemetryLine(parsed, entry);
      } catch {
        // ignore
      }
    }
    consumedBytes += lineBytes;
  }

  entry.offset = consumedBytes;
  return entry;
}

function parseCodexTelemetryLine(
  val: Record<string, unknown>,
  entry: CodexRolloutTelemetryCacheEntry,
): void {
  const payload = isRecord(val.payload) ? val.payload : undefined;
  if (!payload) return;
  const tsMs = parseTimestampMs(val.timestamp) ?? Date.now();
  const typ = strField(val, "type");

  if (typ === "session_meta") {
    const id = strField(payload, "id");
    if (id) entry.sessionId = id;
    const cwd = strField(payload, "cwd");
    if (cwd) entry.cwd = cwd;
    return;
  }

  if (typ === "turn_context") {
    const m = strField(payload, "model");
    if (m) entry.model = m;
    const e = strField(payload, "effort");
    if (e) entry.effort = e;
    const cw = codexNonNegInt(payload.model_context_window);
    if (cw > 0) entry.contextWindow = cw;
    return;
  }

  if (typ === "event_msg") {
    const evType = strField(payload, "type");
    if (evType === "task_started") {
      const cw = codexNonNegInt(payload.model_context_window);
      if (cw > 0) entry.contextWindow = cw;
      const m = strField(payload, "model");
      if (m) entry.model = m;
      return;
    }
    if (evType === "user_message") {
      const msg = sanitizeAndRedact(strField(payload, "message"), 120);
      if (msg) {
        if (!entry.summary) entry.summary = msg;
        entry.currentTask = msg;
      }
      return;
    }
    if (evType === "agent_message") {
      entry.turnCount += 1;
      return;
    }
    if (evType === "item_completed" && isRecord(payload.item)) {
      const itemType = strField(payload.item, "type");
      if (itemType === "AgentMessage") {
        entry.turnCount += 1;
      } else if (itemType === "UserMessage") {
        const txt = sanitizeAndRedact(extractTextFromContent(payload.item.content), 120);
        if (txt) {
          if (!entry.summary) entry.summary = txt;
          entry.currentTask = txt;
        }
      }
      return;
    }
    if (evType === "token_count") {
      if (isRecord(payload.info)) {
        const info = payload.info;
        if (isRecord(info.total_token_usage)) {
          const t = info.total_token_usage;
          const inp = codexNonNegInt(t.input_tokens);
          const out = codexNonNegInt(t.output_tokens);
          const reasoning = codexNonNegInt(t.reasoning_output_tokens);
          const cache =
            codexNonNegInt(t.cached_input_tokens) || codexNonNegInt(t.cache_read_input_tokens);
          entry.usage.input_tokens = Math.max(0, inp - cache);
          entry.usage.output_tokens = out;
          entry.usage.reasoning_tokens = reasoning;
          entry.usage.cache_read_tokens = cache;
        }
        if (isRecord(info.last_token_usage)) {
          const l = info.last_token_usage;
          const inp = codexNonNegInt(l.input_tokens);
          const out = codexNonNegInt(l.output_tokens);
          const cr =
            codexNonNegInt(l.cached_input_tokens) || codexNonNegInt(l.cache_read_input_tokens);
          if (
            entry.prevContextTokens > 0 &&
            inp > 0 &&
            inp < entry.prevContextTokens * 0.7
          ) {
            if (entry.prevCacheRead > 1000) {
              if (cr < entry.prevCacheRead / 5) entry.compactionCount += 1;
            } else if (entry.prevContextTokens > 10_000) {
              entry.compactionCount += 1;
            }
          }
          entry.lastContextTokens = inp;
          if (inp > entry.maxContextTokens) entry.maxContextTokens = inp;
          entry.prevContextTokens = inp;
          entry.prevCacheRead = cr;
          codexAppendCapped(entry.tokenHistory, inp + out, CODEX_TELEMETRY_MAX_HISTORY);
          codexAppendCapped(entry.contextHistory, inp, CODEX_TELEMETRY_MAX_HISTORY);
        }
        const cw = codexNonNegInt(info.model_context_window);
        if (cw > 0) entry.contextWindow = cw;
      }

      if (isRecord(payload.rate_limits)) {
        const rl = parseCodexEmbeddedRateLimits(payload.rate_limits, tsMs);
        if (rl && (!entry.rateLimit || rl.observedAtMs >= entry.rateLimit.observedAtMs)) {
          entry.rateLimit = rl;
        }
      }
      return;
    }
    return;
  }

  if (typ === "response_item") {
    const itemType = strField(payload, "type");
    if (itemType === "function_call" || itemType === "custom_tool_call") {
      const name = strField(payload, "name");
      if (name) {
        entry.currentTask = sanitizeAndRedact(name, 120);
      }
    }
  }
}

function codexContextWindowForModel(model: string, maxObserved: number): number {
  const low = model.toLowerCase();
  let base = 200_000;
  if (low.includes("gpt-5") || low.includes("codex")) {
    base = 272_000;
  }
  if (maxObserved > base) {
    return maxObserved > 400_000 ? 1_000_000 : Math.max(base, maxObserved);
  }
  return base;
}

function codexKindForDuration(mins: number): "session" | "weekly" | "monthly" {
  if (mins >= CODEX_MONTHLY_WINDOW_MINS) return "monthly";
  if (mins >= CODEX_WEEKLY_WINDOW_MINS) return "weekly";
  return "session";
}

function codexLabelForKind(kind: "session" | "weekly" | "monthly"): string {
  if (kind === "session") return "Session";
  if (kind === "weekly") return "Weekly";
  return "Monthly";
}

function parseCodexEmbeddedRateLimits(
  rl: Record<string, unknown>,
  tsMs: number,
): CodexCachedRateLimit | null {
  const limitId = strField(rl, "limit_id");
  if (limitId && limitId !== "codex") return null;

  const windows: UsageLimitWindow[] = [];
  for (const slot of ["primary", "secondary"] as const) {
    const w = isRecord(rl[slot]) ? rl[slot] : undefined;
    if (!w) continue;
    const pct = finiteNumber(w.used_percent) ?? finiteNumber(w.used_percentage);
    if (pct === undefined) continue;
    const mins =
      codexNonNegInt(w.window_minutes) ||
      (slot === "primary" ? CODEX_SESSION_WINDOW_MINS : CODEX_WEEKLY_WINDOW_MINS);
    const kind = codexKindForDuration(mins);
    const resetsMs = parseTimestampMs(w.resets_at) ?? parseTimestampMs(w.reset_at);
    windows.push({
      id: slot,
      kind,
      label: codexLabelForKind(kind),
      used_percent: codexClampPct(pct),
      duration_mins: mins,
      ...(resetsMs ? { resets_at_ms: resetsMs } : {}),
    });
  }
  if (windows.length === 0) return null;
  return {
    source: "rollout",
    observedAtMs: tsMs,
    windows,
  };
}

function readCodexDiskRateLimitCache(filePath: string): CodexCachedRateLimit | null {
  if (!isSafeRegularFile(filePath)) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(doc)) return null;

  const windows: UsageLimitWindow[] = [];
  const parseWin = (
    raw: unknown,
    id: string,
    defaultMins: number,
  ) => {
    if (!isRecord(raw)) return;
    const pct = finiteNumber(raw.used_percentage) ?? finiteNumber(raw.used_percent) ?? finiteNumber(raw.pct);
    if (pct === undefined) return;
    const mins = codexNonNegInt(raw.window_minutes) || defaultMins;
    const kind = codexKindForDuration(mins);
    const resetsMs = parseTimestampMs(raw.resets_at) ?? parseTimestampMs(raw.reset_at);
    windows.push({
      id,
      kind,
      label: codexLabelForKind(kind),
      used_percent: codexClampPct(pct),
      duration_mins: mins,
      ...(resetsMs ? { resets_at_ms: resetsMs } : {}),
    });
  };

  parseWin(doc.five_hour ?? doc.primary, "primary", CODEX_SESSION_WINDOW_MINS);
  parseWin(doc.seven_day ?? doc.secondary, "secondary", CODEX_WEEKLY_WINDOW_MINS);
  if (windows.length === 0) return null;

  const observedAtMs =
    parseTimestampMs(doc.updated_at) ??
    (() => {
      try {
        return Math.trunc(statSync(filePath).mtimeMs);
      } catch {
        return Date.now();
      }
    })();

  return {
    source: strField(doc, "source") || "local-cache",
    ...(strField(doc, "plan_type") ? { plan: strField(doc, "plan_type") } : {}),
    observedAtMs,
    windows,
  };
}

function decodeCodexJwtClaims(token: string): { email: string; plan: string; accountId: string } {
  const parts = token.trim().split(".");
  if (parts.length < 2 || !parts[1]) return { email: "", plan: "", accountId: "" };
  try {
    const raw = Buffer.from(parts[1], "base64url").toString("utf8");
    const claims = JSON.parse(raw) as unknown;
    if (!isRecord(claims)) return { email: "", plan: "", accountId: "" };
    const email = strField(claims, "email");
    const auth = isRecord(claims["https://api.openai.com/auth"])
      ? (claims["https://api.openai.com/auth"] as Record<string, unknown>)
      : undefined;
    const plan = strField(auth, "chatgpt_plan_type");
    const accountId = strField(auth, "chatgpt_account_id");
    return { email, plan, accountId };
  } catch {
    return { email: "", plan: "", accountId: "" };
  }
}

function parseCodexWhamWindows(
  payload: Record<string, unknown>,
  plan: string,
  nowMs: number,
): UsageLimitWindow[] {
  const rl = isRecord(payload.rate_limit) ? payload.rate_limit : undefined;
  if (!rl) return [];

  const isMonthlyPlan =
    plan.toLowerCase() === "free" || plan.toLowerCase() === "go";
  const slots: Array<{ id: string; w: unknown; fallbackMins: number }> = [
    {
      id: "primary",
      w: rl.primary_window,
      fallbackMins: isMonthlyPlan ? CODEX_MONTHLY_WINDOW_MINS : CODEX_SESSION_WINDOW_MINS,
    },
    {
      id: "secondary",
      w: rl.secondary_window,
      fallbackMins: CODEX_WEEKLY_WINDOW_MINS,
    },
  ];

  const windows: UsageLimitWindow[] = [];
  for (const slot of slots) {
    if (!isRecord(slot.w)) continue;
    const pct = finiteNumber(slot.w.used_percent);
    if (pct === undefined) continue;
    const winSecs = finiteNumber(slot.w.limit_window_seconds);
    const mins =
      winSecs !== undefined && winSecs > 0
        ? Math.trunc(winSecs / 60)
        : slot.fallbackMins;
    const kind = codexKindForDuration(mins);

    let resetsAtMs: number | undefined;
    const resetAt = finiteNumber(slot.w.reset_at) ?? finiteNumber(slot.w.resets_at);
    const resetAfter = finiteNumber(slot.w.reset_after_seconds);
    if (resetAt !== undefined && resetAt > 0) {
      resetsAtMs = normalizeNumericTimestamp(resetAt);
    } else if (resetAfter !== undefined && resetAfter > 0) {
      resetsAtMs = Math.trunc(nowMs + resetAfter * 1000);
    }

    windows.push({
      id: slot.id,
      kind,
      label: codexLabelForKind(kind),
      used_percent: codexClampPct(pct),
      duration_mins: mins,
      ...(resetsAtMs ? { resets_at_ms: resetsAtMs } : {}),
    });
  }

  return windows;
}

function parseCodexResetCredits(payload: Record<string, unknown>): ResetCredits | undefined {
  for (const raw of [payload.reset_credits, payload.resetCredits, payload.credits]) {
    if (!isRecord(raw)) continue;
    const count = finiteNumber(raw.available_count) ?? finiteNumber(raw.availableCount);
    if (count === undefined) continue;
    const avail = Math.max(0, Math.trunc(count));
    let earliestMs = 0;
    const credits = Array.isArray(raw.credits) ? raw.credits : [];
    for (const c of credits) {
      if (!isRecord(c) || strField(c, "status") !== "available") continue;
      const exp = finiteNumber(c.expires_at) ?? finiteNumber(c.expiresAt);
      if (exp === undefined || exp <= 0) continue;
      const expMs = normalizeNumericTimestamp(exp);
      if (expMs > 0 && (earliestMs === 0 || expMs < earliestMs)) {
        earliestMs = expMs;
      }
    }
    return {
      available_count: avail,
      ...(earliestMs > 0 ? { next_expires_at_ms: earliestMs } : {}),
    };
  }
  return undefined;
}

function normalizeCommandToken(raw: string): string {
  const base = path.basename(raw.trim()).toLowerCase();
  return base.replace(/\.exe$/u, "");
}

function isCodexMcpServerProcess(proc: ProcessInfoLite): boolean {
  const joined = proc.cmdline.join(" ").toLowerCase();
  if (joined.includes("grep") || joined.includes("app-server")) return false;
  if (!joined.includes("mcp-server")) return false;
  return proc.cmdline.some((arg) => normalizeCommandToken(arg) === "codex");
}

function resolveMcpParentCli(
  ppid: number,
  procs: ReadonlyMap<number, ProcessInfoLite>,
): string {
  const known = new Set([
    "claude",
    "codex",
    "opencode",
    "cursor",
    "kilo",
    "kimi",
    "muse",
    "antigravity",
  ]);
  let cur = ppid;
  for (let depth = 0; depth < 4 && cur > 1; depth += 1) {
    const p = procs.get(cur);
    if (!p) break;
    for (const arg of p.cmdline) {
      const norm = normalizeCommandToken(arg);
      if (known.has(norm)) return norm;
    }
    if (p.ppid === cur) break;
    cur = p.ppid;
  }
  return "?";
}

function parseCodexMcpProfile(args: readonly string[]): string {
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!.trim();
    if (tok === "--profile" && i + 1 < args.length) {
      const val = args[i + 1]!.trim().replace(/^["']|["']$/g, "");
      if (val) return val;
    }
    if (tok.startsWith("--profile=")) {
      const val = tok.slice("--profile=".length).trim().replace(/^["']|["']$/g, "");
      if (val) return val;
    }
    if (tok === "-c" && i + 1 < args.length) {
      const next = args[i + 1]!.trim();
      if (next.startsWith("profile=")) {
        const val = next.slice("profile=".length).trim().replace(/^["']|["']$/g, "");
        if (val) return val;
      }
    }
    const idx = tok.indexOf("profile=");
    if (idx >= 0) {
      const tail = tok.slice(idx + "profile=".length).split(/\s+/)[0] ?? "";
      const val = tail.replace(/^["']|["']$/g, "");
      if (val) return val;
    }
  }
  return "";
}

function sumProcessTreeRssKb(rootPid: number, snapshot: ProcessSnapshotLike): number {
  const visited = new Set<number>();
  const queue: number[] = [rootPid];
  let total = 0;
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (visited.has(pid)) continue;
    visited.add(pid);
    const proc = snapshot.processes.get(pid);
    if (proc && Number.isFinite(proc.rssKb) && proc.rssKb > 0) {
      total += proc.rssKb;
    }
    const children = snapshot.childrenByPid.get(pid);
    if (children) {
      for (const childPid of children) {
        if (!visited.has(childPid)) queue.push(childPid);
      }
    }
  }
  return total;
}
