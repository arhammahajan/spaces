import {
  chmodSync,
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
  type ResetCredits,
  type TokenUsage,
  type TurnUsage,
  type UsageLimitWindow,
} from "@spaces/types";
import { isHorizontalRule } from "../../../detection/regions";
import { cleanViewportTitle, splitLines } from "../../../detection/titles";
import { ClaudeHeadlessExecutor } from "./executor";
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
import { parseJsonOrJsonlLog } from "../../helpers/json-store";
import { loadSpacesConfig, type SpacesUserConfig } from "../../config";
import { prepareStandardProfileHome } from "../../helpers/launch";
import { transferClaudeSession } from "../../helpers/transfer";
import {
  claudeRouterSettingsPath,
  refreshClaudeRouterSettings,
} from "./router-settings";
import {
  defaultSpacesDir,
  effectiveProfileHomePath,
  loadEffectiveProfileConfig,
  loadProfileConfig,
  loadRouterConfig,
  realHomeDir,
  type RouterConfig,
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
const CLAUDE_SYNTHETIC_MODEL = "<synthetic>";
const CLAUDE_TELEMETRY_MAX_HISTORY = 64;
const CLAUDE_TIER2_MAX_FILES = 32;
const CLAUDE_TIER2_DEFAULT_LIMIT = 2_500_000;
const CLAUDE_TIER2_BLOCK_HOURS = 5;
const CLAUDE_SESSION_WINDOW_MINS = 300;
const CLAUDE_WEEKLY_WINDOW_MINS = 10080;
const CLAUDE_USAGE_API_URL =
  "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1";
const CLAUDE_GRANT_ID_RE = /^[a-z0-9_-]{1,40}$/;
const CLAUDE_NON_ALNUM_RE = /[^a-z0-9]+/g;

const BOILERPLATE_USER_PREFIXES = [
  "<local-command-caveat>",
  "<local-command-stdout>",
  "<local-command-stderr>",
  "<command-name>",
  "<command-message>",
  "<command-args>",
  "<task-notification>",
  "<system-reminder>",
  "<ide_opened_file>",
  "<ide_selection>",
  "[request interrupted",
] as const;

const CLAUDE_ACCESS_ARGS: Record<AccessLevel, readonly string[]> = {
  "read-only": ["--permission-mode", "plan"],
  default: [],
  auto: ["--permission-mode", "acceptEdits"],
  full: ["--dangerously-skip-permissions"],
};

export interface ClaudePluginOptions {
  homeDir?: string;
  spacesDir?: string;
  headlessFactory?: (
    req: HeadlessStartRequest,
    launch: InteractiveLaunchSpec,
  ) => HeadlessSession;
}

/**
 * Encodes a working directory into Claude Code's project directory slug under
 * `~/.claude/projects/<encoded-cwd>/` by replacing path separators and any
 * non-alphanumeric characters with `-`.
 */
export function encodeClaudeProjectSlug(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) {
    return "";
  }
  const normalized = trimmed.length > 1 ? trimmed.replace(/[\\/]+$/, "") : trimmed;
  return normalized.replace(/[^a-zA-Z0-9]/g, "-");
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

function parseUsageObject(
  raw: unknown,
  fallbackObj?: Record<string, unknown>,
): TurnUsage | undefined {
  const u = isRecord(raw) ? raw : undefined;
  const fb = fallbackObj;
  if (!u && !fb) {
    return undefined;
  }

  const inputTokens =
    finiteNumber(u?.input_tokens) ??
    finiteNumber(u?.inputTokens) ??
    finiteNumber(fb?.input_tokens) ??
    finiteNumber(fb?.inputTokens) ??
    0;
  const outputTokens =
    finiteNumber(u?.output_tokens) ??
    finiteNumber(u?.outputTokens) ??
    finiteNumber(fb?.output_tokens) ??
    finiteNumber(fb?.outputTokens) ??
    0;
  const reasoningTokens =
    finiteNumber(u?.reasoning_tokens) ??
    finiteNumber(u?.reasoningTokens) ??
    finiteNumber(fb?.reasoning_tokens) ??
    finiteNumber(fb?.reasoningTokens) ??
    0;
  const cacheReadTokens =
    finiteNumber(u?.cache_read_tokens) ??
    finiteNumber(u?.cache_read_input_tokens) ??
    finiteNumber(u?.cacheReadTokens) ??
    finiteNumber(u?.cacheReadInputTokens) ??
    finiteNumber(fb?.cache_read_tokens) ??
    finiteNumber(fb?.cache_read_input_tokens) ??
    finiteNumber(fb?.cacheReadTokens) ??
    0;
  const cacheWriteTokens =
    finiteNumber(u?.cache_write_tokens) ??
    finiteNumber(u?.cache_creation_input_tokens) ??
    finiteNumber(u?.cacheWriteTokens) ??
    finiteNumber(u?.cacheCreationInputTokens) ??
    finiteNumber(fb?.cache_write_tokens) ??
    finiteNumber(fb?.cache_creation_input_tokens) ??
    finiteNumber(fb?.cacheWriteTokens) ??
    0;
  const costUsd =
    finiteNumber(u?.cost_usd) ??
    finiteNumber(u?.costUSD) ??
    finiteNumber(u?.costUsd) ??
    finiteNumber(u?.total_cost_usd) ??
    finiteNumber(u?.totalCostUSD) ??
    finiteNumber(fb?.cost_usd) ??
    finiteNumber(fb?.costUSD) ??
    finiteNumber(fb?.costUsd) ??
    finiteNumber(fb?.total_cost_usd) ??
    finiteNumber(fb?.totalCostUSD) ??
    0;
  const explicitPriced =
    typeof u?.cost_priced === "boolean"
      ? u.cost_priced
      : typeof fb?.cost_priced === "boolean"
        ? fb.cost_priced
        : undefined;
  const costPriced = explicitPriced ?? costUsd > 0;

  if (
    !u &&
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

function emptyUsage(): TurnUsage {
  return {
    input_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_usd: 0,
    cost_priced: false,
  };
}

function addUsage(acc: TurnUsage, next: TurnUsage): TurnUsage {
  const costUsd = acc.cost_usd + next.cost_usd;
  return {
    input_tokens: acc.input_tokens + next.input_tokens,
    output_tokens: acc.output_tokens + next.output_tokens,
    reasoning_tokens: acc.reasoning_tokens + next.reasoning_tokens,
    cache_read_tokens: acc.cache_read_tokens + next.cache_read_tokens,
    cache_write_tokens: acc.cache_write_tokens + next.cache_write_tokens,
    cost_usd: costUsd,
    cost_priced: acc.cost_priced || next.cost_priced || costUsd > 0,
  };
}

function mergeTurnAndCostStateUsage(
  turnTotals: TurnUsage | undefined,
  costState: TurnUsage | undefined,
): TurnUsage | undefined {
  if (!turnTotals && !costState) {
    return undefined;
  }
  if (!turnTotals) {
    return costState;
  }
  if (!costState) {
    return turnTotals;
  }
  const costUsd = Math.max(turnTotals.cost_usd, costState.cost_usd);
  return {
    input_tokens: Math.max(turnTotals.input_tokens, costState.input_tokens),
    output_tokens: Math.max(turnTotals.output_tokens, costState.output_tokens),
    reasoning_tokens: Math.max(turnTotals.reasoning_tokens, costState.reasoning_tokens),
    cache_read_tokens: Math.max(turnTotals.cache_read_tokens, costState.cache_read_tokens),
    cache_write_tokens: Math.max(turnTotals.cache_write_tokens, costState.cache_write_tokens),
    cost_usd: costUsd,
    cost_priced: turnTotals.cost_priced || costState.cost_priced || costUsd > 0,
  };
}

function normalizeCwd(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) {
    return "";
  }
  return path.resolve(trimmed);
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

interface SessionFileMetadata {
  sessionId: string;
  cwd: string;
  title: string;
  archived: boolean;
  latestTimestampMs: number;
}

function inspectClaudeSessionFile(filePath: string): SessionFileMetadata {
  const fallbackId = path.basename(filePath, ".jsonl");
  let sessionId = "";
  let cwd = "";
  let customTitle = "";
  let summaryTitle = "";
  let firstUserTitle = "";
  let archived = false;
  let latestTimestampMs = 0;

  let raw = "";
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return {
      sessionId: fallbackId,
      cwd: "",
      title: "",
      archived: false,
      latestTimestampMs: 0,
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
    if (parsed.isSidechain === true) {
      continue;
    }

    if (!sessionId) {
      sessionId = firstNonEmpty(strField(parsed, "sessionId"), strField(parsed, "session_id"));
    }
    if (!cwd) {
      cwd = firstNonEmpty(strField(parsed, "cwd"), strField(parsed, "project_dir"));
    }
    if (parsed.archived === true || parsed.isArchived === true || parsed.is_archived === true) {
      archived = true;
    }
    const ts = firstTimestampMs(parsed, "timestamp", "ts", "created_at", "createdAt");
    if (ts !== undefined && ts > latestTimestampMs) {
      latestTimestampMs = ts;
    }

    const typ = strField(parsed, "type").toLowerCase();
    if (typ === "custom-title") {
      const ct = firstNonEmpty(
        strField(parsed, "customTitle"),
        strField(parsed, "custom_title"),
        strField(parsed, "title"),
        strField(parsed, "text"),
      );
      if (ct) {
        customTitle = cleanSingleLine(ct);
      }
      continue;
    }
    if (typ === "ai-title" || typ === "ai_title") {
      const at = firstNonEmpty(
        strField(parsed, "aiTitle"),
        strField(parsed, "ai_title"),
        strField(parsed, "title"),
        strField(parsed, "text"),
      );
      if (at) {
        summaryTitle = cleanSingleLine(at);
      }
      continue;
    }
    if (typ === "summary") {
      const sm = firstNonEmpty(strField(parsed, "summary"), strField(parsed, "text"));
      if (sm && !summaryTitle) {
        summaryTitle = cleanSingleLine(sm);
      }
      continue;
    }

    const inlineCustom = firstNonEmpty(
      strField(parsed, "customTitle"),
      strField(parsed, "custom_title"),
    );
    if (inlineCustom) {
      customTitle = cleanSingleLine(inlineCustom);
    }

    if (parsed.isMeta === true) {
      continue;
    }
    if (typ && typ !== "user" && typ !== "assistant" && typ !== "message") {
      continue;
    }

    const msg = isRecord(parsed.message) ? parsed.message : undefined;
    const role = firstNonEmpty(
      strField(msg, "role"),
      strField(parsed, "role"),
      typ === "user" || typ === "assistant" ? typ : "",
    ).toLowerCase();
    if (role === "user" && !firstUserTitle) {
      const text = extractTextFromContent(msg?.content ?? parsed.content) || strField(parsed, "text");
      if (text && !isBoilerplateUserMessage(text)) {
        firstUserTitle = cleanSingleLine(text);
      }
    }
  }

  return {
    sessionId: sessionId || fallbackId,
    cwd,
    title: customTitle || summaryTitle || firstUserTitle,
    archived,
    latestTimestampMs,
  };
}

/**
 * Unified `HarnessPlugin` implementation for Claude Code (`claude`).
 */
export class ClaudePlugin implements HarnessPlugin {
  readonly spec: HarnessPluginSpec = {
    id: "claude",
    aliases: ["claude-code", "claude_code", "claudecode"],
    displayApp: "claude",
    cliDisplayApp: "claude-code",
    binary: "claude",
    screenManifestId: "claude",
    oscAuthority: true,
    resumeFlag: "--resume",
    positionalResume: false,
    uniqueExplicitSessions: false,
    titlePrefixes: ["Claude Code - ", "Claude Code: ", "Claude - ", "Claude: "],
    mcpTargets: [".claude.json", ".claude/mcp.json", ".claude/settings.json"],
    profileLayout: {
      sharedHomeRel: { base: "home", rel: ".claude" },
      overlayLinks: [
        {
          shadowRel: "settings.json",
          homeRel: path.join(".claude", "settings.json"),
          dotfilesRel: path.join("claude", ".claude", "settings.json"),
          base: true,
        },
        {
          shadowRel: "skills",
          homeRel: path.join(".claude", "skills"),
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

  constructor(options: ClaudePluginOptions = {}) {
    this.homeDir = options.homeDir;
    this.spacesDir = options.spacesDir;
    this.headlessFactory = options.headlessFactory;
  }

  resumeArgs(sessionId: string): string[] {
    const sid = sessionId.trim();
    return sid ? ["--resume", sid] : [];
  }

  private resolveLaunchState(req: InteractiveLaunchRequest): {
    baseEnv: Record<string, string | undefined>;
    explicitHome: string | undefined;
    realHome: string;
    spacesDir: string;
    userConfig: SpacesUserConfig;
    defaultRouter: boolean;
    profile: HarnessProfileConfig | null;
    isExplicit: boolean;
    routerEnabled: boolean;
  } {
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

    const { profile, isExplicit } = loadEffectiveProfileConfig("claude", req.profile, {
      homeDir: realHome,
      spacesDir,
      defaultRouter,
    });
    if (profile && !profile.enabled) {
      throw new Error(`profile disabled: claude/${profile.name}`);
    }

    const routerEnabled = !req.noRouter && (profile ? profile.router : defaultRouter);
    return {
      baseEnv,
      explicitHome,
      realHome,
      spacesDir,
      userConfig,
      defaultRouter,
      profile,
      isExplicit,
      routerEnabled,
    };
  }

  private resolveRouterConfig(state: {
    baseEnv: Record<string, string | undefined>;
    explicitHome: string | undefined;
    realHome: string;
    userConfig: SpacesUserConfig;
  }): RouterConfig {
    const routerEnvInput =
      state.explicitHome && !state.baseEnv.HOME
        ? { ...state.baseEnv, HOME: state.realHome }
        : state.baseEnv;
    const xdgConfigHome =
      state.explicitHome && !state.baseEnv.XDG_CONFIG_HOME
        ? path.join(state.realHome, ".config")
        : undefined;
    return loadRouterConfig({
      env: routerEnvInput,
      xdgConfigHome,
      ...(state.userConfig.profiles.routerEnvFile
        ? { routerEnvFile: state.userConfig.profiles.routerEnvFile }
        : {}),
    });
  }

  async prepareLaunchAsync(req: InteractiveLaunchRequest): Promise<void> {
    const state = this.resolveLaunchState(req);
    if (!state.routerEnabled) {
      return;
    }
    const router = this.resolveRouterConfig(state);
    await refreshClaudeRouterSettings(router, state.spacesDir);
  }

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    const state = this.resolveLaunchState(req);
    const {
      baseEnv,
      explicitHome,
      realHome,
      spacesDir,
      profile,
      isExplicit,
      routerEnabled,
    } = state;

    const shadowHome = profile?.shadowHomePath?.trim() || undefined;
    const effectiveHome = effectiveProfileHomePath(
      "claude",
      profile,
      realHome,
      baseEnv,
      this.spec.profileLayout?.sharedHomeRel,
    );

    const env: Record<string, string> = {};
    if (routerEnabled) {
      const router = this.resolveRouterConfig(state);
      env.ANTHROPIC_BASE_URL = router.url;
      env.ANTHROPIC_AUTH_TOKEN = router.apiKey;
    }

    const profileDir = shadowHome ?? effectiveHome;
    if (profileDir) {
      if (profile?.isolationMode === "credential_only") {
        env.CLAUDE_SECURESTORAGE_CONFIG_DIR = profileDir;
      } else {
        env.CLAUDE_CONFIG_DIR = profileDir;
        env.CLAUDE_SECURESTORAGE_CONFIG_DIR = profileDir;
      }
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

    const unsetEnvList: string[] = [
      "HARNESS_AGENT",
      "CLAUDECODE",
      "CLAUDE_CODE_SSE_PORT",
      "CLAUDE_CODE_ENTRYPOINT",
    ];
    if (!isExplicit || !profile) {
      unsetEnvList.push("HARNESS_PROFILE");
    }
    if (!routerEnabled) {
      unsetEnvList.push(
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        "CLAUDE_CODE_OAUTH_TOKEN",
      );
    } else if (profile?.kind === "subscription") {
      unsetEnvList.push("ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN");
    }
    const unsetEnv = dedupeStrings(unsetEnvList).filter((key) => !Object.hasOwn(env, key));

    const binary = profile?.binaryPath?.trim() || this.spec.binary;
    const accessArgs = req.accessLevel ? CLAUDE_ACCESS_ARGS[req.accessLevel] ?? [] : [];
    const modelArgs = req.model?.trim() ? ["--model", req.model.trim()] : [];
    const effortArgs = req.effort?.trim() ? ["--effort", req.effort.trim()] : [];
    const resumeArgs = req.sessionId?.trim() ? this.resumeArgs(req.sessionId) : [];
    const userArgs = [...(profile?.prependArgs ?? []), ...(req.extraArgs ?? [])];
    const hasSettingsFlag = userArgs.some(
      (tok) => tok === "--settings" || tok.startsWith("--settings="),
    );
    const routerSettingsFile = claudeRouterSettingsPath(spacesDir);
    const routerSettingsArgs =
      routerEnabled && !hasSettingsFlag && existsSync(routerSettingsFile)
        ? ["--settings", routerSettingsFile]
        : [];

    const argv = [
      binary,
      ...(profile?.prependArgs ?? []),
      ...accessArgs,
      ...modelArgs,
      ...effortArgs,
      ...resumeArgs,
      ...routerSettingsArgs,
      ...(req.extraArgs ?? []),
    ];

    const configDir =
      env.CLAUDE_CONFIG_DIR ||
      (explicitHome ? req.env?.CLAUDE_CONFIG_DIR : baseEnv.CLAUDE_CONFIG_DIR)?.trim() ||
      path.join(realHome, ".claude");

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
    // In credential_only mode, CLAUDE_CONFIG_DIR is omitted (sharing ~/.claude)
    // and only CLAUDE_SECURESTORAGE_CONFIG_DIR is isolated at 0o700.
    if (
      ctx.launch.env.CLAUDE_SECURESTORAGE_CONFIG_DIR &&
      !ctx.launch.env.CLAUDE_CONFIG_DIR
    ) {
      mkdirSync(shadowHome, { recursive: true, mode: 0o700 });
      try {
        chmodSync(shadowHome, 0o700);
      } catch {
        // Ignore chmod errors on filesystems that don't support POSIX modes.
      }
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
    return transferClaudeSession(req);
  }

  startHeadless(req: HeadlessStartRequest): HeadlessSession {
    const launch = this.buildInteractiveLaunch(req);
    if (this.headlessFactory) {
      return this.headlessFactory(req, launch);
    }
    return new ClaudeHeadlessExecutor({
      threadId: req.threadId,
      launch,
      sessionId: req.sessionId,
      accessLevel: req.accessLevel,
      model: req.model,
      effort: req.effort,
    });
  }

  readDelta(
    sessionId: string,
    cwd: string,
    cursor?: DeltaCursor,
    configDir?: string,
  ): DeltaReadResult {
    const effectiveConfigDir = this.resolveConfigDir(configDir);
    const resolvedPath = this.locateSessionFile(
      sessionId,
      cwd,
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
    let customTitle = "";
    let summaryTitle = "";
    let lastModel = "";
    let turnUsageSum: TurnUsage | undefined;
    let costStateUsage: TurnUsage | undefined;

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
      if (!isRecord(parsed) || parsed.isSidechain === true) {
        continue;
      }

      const typ = strField(parsed, "type").toLowerCase();
      const tsMs = firstTimestampMs(parsed, "timestamp", "ts", "created_at", "createdAt");

      if (typ === "custom-title") {
        const titleVal = firstNonEmpty(
          strField(parsed, "customTitle"),
          strField(parsed, "custom_title"),
          strField(parsed, "title"),
          strField(parsed, "text"),
        );
        if (titleVal) {
          customTitle = cleanSingleLine(titleVal);
        }
        continue;
      }

      if (typ === "ai-title" || typ === "ai_title") {
        const aiVal = firstNonEmpty(
          strField(parsed, "aiTitle"),
          strField(parsed, "ai_title"),
          strField(parsed, "title"),
          strField(parsed, "text"),
        );
        if (aiVal) {
          summaryTitle = cleanSingleLine(aiVal);
        }
        continue;
      }

      if (typ === "summary") {
        const sumVal = firstNonEmpty(strField(parsed, "summary"), strField(parsed, "text"));
        if (sumVal && !summaryTitle) {
          summaryTitle = cleanSingleLine(sumVal);
        }
        continue;
      }

      if (typ === "cost-state" || typ === "cost_state") {
        const costContainer =
          (isRecord(parsed.usage) ? parsed.usage : undefined) ??
          (isRecord(parsed.state) ? parsed.state : undefined) ??
          (isRecord(parsed.cost) ? parsed.cost : undefined) ??
          parsed;
        const parsedCost = parseUsageObject(costContainer, parsed);
        if (parsedCost) {
          costStateUsage = parsedCost;
        }
        continue;
      }

      const inlineCustom = firstNonEmpty(
        strField(parsed, "customTitle"),
        strField(parsed, "custom_title"),
      );
      if (inlineCustom) {
        customTitle = cleanSingleLine(inlineCustom);
      }

      if (parsed.isMeta === true) {
        continue;
      }
      if (typ && typ !== "user" && typ !== "assistant" && typ !== "message") {
        continue;
      }

      const msg = isRecord(parsed.message) ? parsed.message : undefined;
      const role = firstNonEmpty(
        strField(msg, "role"),
        strField(parsed, "role"),
        typ === "user" || typ === "assistant" ? typ : "",
      ).toLowerCase();

      if (role !== "user" && role !== "assistant") {
        continue;
      }

      const model = firstNonEmpty(strField(msg, "model"), strField(parsed, "model"));
      if (model) {
        lastModel = model;
      }

      const stopReason = firstNonEmpty(
        strField(msg, "stop_reason"),
        strField(msg, "stopReason"),
        strField(parsed, "stop_reason"),
        strField(parsed, "stopReason"),
      );

      const lineUsage = parseUsageObject(msg?.usage ?? parsed.usage, parsed);
      if (lineUsage) {
        turnUsageSum = addUsage(turnUsageSum ?? emptyUsage(), lineUsage);
      }

      const text =
        extractTextFromContent(msg?.content ?? parsed.content) || strField(parsed, "text");
      if (!text) {
        continue;
      }
      if (role === "user" && isBoilerplateUserMessage(text)) {
        continue;
      }

      const turn: ParsedDiskTurn = {
        role,
        text,
      };
      if (tsMs !== undefined) turn.timestampMs = tsMs;
      if (model) turn.model = model;
      if (stopReason) turn.stopReason = stopReason;
      if (lineUsage) turn.usage = lineUsage;
      turns.push(turn);
    }

    const finalTitle = customTitle || summaryTitle || undefined;
    const finalUsage = mergeTurnAndCostStateUsage(turnUsageSum, costStateUsage);

    const result: DeltaReadResult = {
      nextCursor: {
        sessionPath: resolvedPath,
        byteOffset: nextOffset,
        ...(nextPartial ? { partialLine: nextPartial } : {}),
      },
      turns,
    };
    if (finalTitle) result.title = finalTitle;
    if (lastModel) result.model = lastModel;
    if (finalUsage) result.usage = finalUsage;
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
    const slug = encodeClaudeProjectSlug(cwd);
    const wantCwd = normalizeCwd(cwd);
    const wantTitle = title.trim().toLowerCase();

    interface Candidate {
      sessionId: string;
      title: string;
      mtimeMs: number;
      latestTimestampMs: number;
    }

    const seenPaths = new Set<string>();
    const candidates: Candidate[] = [];

    const collectFile = (filePath: string, requireMatchingCwd: boolean) => {
      const absPath = path.resolve(filePath);
      if (seenPaths.has(absPath) || !isRegularFile(absPath)) {
        return;
      }
      seenPaths.add(absPath);

      let mtimeMs = 0;
      try {
        mtimeMs = statSync(absPath).mtimeMs;
      } catch {
        return;
      }

      const meta = inspectClaudeSessionFile(absPath);
      if (meta.archived || !meta.sessionId) {
        return;
      }
      if (requireMatchingCwd && wantCwd) {
        const metaCwd = normalizeCwd(meta.cwd);
        if (!metaCwd || metaCwd !== wantCwd) {
          return;
        }
      }

      candidates.push({
        sessionId: meta.sessionId,
        title: meta.title,
        mtimeMs,
        latestTimestampMs: meta.latestTimestampMs,
      });
    };

    for (const cfgDir of configDirs) {
      const projectsRoot = path.join(cfgDir, "projects");
      if (!isDirectory(projectsRoot)) {
        continue;
      }

      const exactProjDir = slug ? path.join(projectsRoot, slug) : "";
      if (exactProjDir && isDirectory(exactProjDir)) {
        for (const entry of readdirSync(exactProjDir, { withFileTypes: true })) {
          if (entry.name.toLowerCase().endsWith(".jsonl")) {
            collectFile(path.join(exactProjDir, entry.name), false);
          }
        }
        continue;
      }

      // Fallback when exact slug dir does not exist (e.g. non-standard dir name):
      // scan sibling project directories and match by recorded JSONL `cwd`.
      for (const projEntry of readdirSync(projectsRoot, { withFileTypes: true })) {
        const projPath = path.join(projectsRoot, projEntry.name);
        if (!isDirectory(projPath)) {
          continue;
        }
        for (const fileEntry of readdirSync(projPath, { withFileTypes: true })) {
          if (fileEntry.name.toLowerCase().endsWith(".jsonl")) {
            collectFile(path.join(projPath, fileEntry.name), wantCwd !== "");
          }
        }
      }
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
        if (cand.title.trim().toLowerCase() === wantTitle) {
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
      sessionId || path.basename(opts.cursor!.sessionPath, ".jsonl");

    let effectiveConfigDir = opts.configDir?.trim() || undefined;
    if (!effectiveConfigDir && opts.profile?.trim()) {
      const { realHome, spacesDir } = this.resolvePaths();
      const profileCfg = loadProfileConfig("claude", opts.profile.trim(), {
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
      const envDir = (process.env.CLAUDE_CONFIG_DIR ?? "").trim();
      if (envDir) {
        return envDir;
      }
    }
    return path.join(realHomeDir(this.homeDir), ".claude");
  }

  private resolveCandidateConfigDirs(profile: string): string[] {
    const { realHome, spacesDir } = this.resolvePaths();
    const wantProfile = profile.trim();
    const dirs: string[] = [];

    const pushShadowVariants = (shadowHome: string) => {
      if (!shadowHome) return;
      dirs.push(shadowHome);
      dirs.push(path.join(shadowHome, ".claude"));
    };

    if (wantProfile && wantProfile.toLowerCase() !== "default") {
      const cfg = loadProfileConfig("claude", wantProfile, {
        homeDir: realHome,
        spacesDir,
      });
      if (cfg?.shadowHomePath) {
        pushShadowVariants(cfg.shadowHomePath);
      } else if (cfg?.homePath) {
        pushShadowVariants(cfg.homePath);
      }
      const spacesShadowHome = path.join(spacesDir, "profiles", "claude", wantProfile, "home");
      if (isDirectory(spacesShadowHome)) {
        pushShadowVariants(spacesShadowHome);
      }
      if (dirs.length > 0) {
        return dedupeStrings(dirs);
      }
    }

    if (!this.homeDir) {
      const envDir = (process.env.CLAUDE_CONFIG_DIR ?? "").trim();
      if (envDir) {
        dirs.push(envDir);
      }
    }
    dirs.push(path.join(realHome, ".claude"));

    return dedupeStrings(dirs);
  }

  private locateSessionFile(
    sessionId: string,
    cwd: string,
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

    const slug = encodeClaudeProjectSlug(cwd);
    const projectsRoot = path.join(configDir, "projects");
    const exactPath = slug ? path.join(projectsRoot, slug, `${sid}.jsonl`) : "";
    if (exactPath && isRegularFile(exactPath)) {
      return exactPath;
    }

    if (isDirectory(projectsRoot)) {
      const targetName = `${sid}.jsonl`;
      for (const projEntry of readdirSync(projectsRoot, { withFileTypes: true })) {
        const projPath = path.join(projectsRoot, projEntry.name);
        if (!isDirectory(projPath)) {
          continue;
        }
        const candidate = path.join(projPath, targetName);
        if (isRegularFile(candidate)) {
          return candidate;
        }
      }
    }

    return exactPath || cursorSessionPath || "";
  }

  storePaths(homeDir: string): string[] {
    return [
      path.join(homeDir, ".claude", "projects"),
      path.join(homeDir, "projects"),
    ];
  }

  listConversations(opts: ConversationListOptions): ConversationRecord[] {
    const roots = [
      path.join(opts.homeDir, ".claude", "projects"),
      path.join(opts.homeDir, "projects"),
    ].filter((dir, idx, arr) => arr.indexOf(dir) === idx && isDirectory(dir));
    if (roots.length === 0) {
      return [];
    }
    const records: ConversationRecord[] = [];
    const seenIds = new Set<string>();
    for (const projectsRoot of roots) {
      for (const projEntry of readdirSync(projectsRoot, { withFileTypes: true })) {
        if (projEntry.name.startsWith(".")) continue;
        const projDir = path.join(projectsRoot, projEntry.name);
        if (!isDirectory(projDir)) continue;
        let files;
        try {
          files = readdirSync(projDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const f of files) {
          if (!f.isFile() || !f.name.endsWith(".jsonl") || f.name.startsWith("agent-")) continue;
          const id = f.name.slice(0, -".jsonl".length);
          if (seenIds.has(id)) continue;
          const fullPath = path.join(projDir, f.name);
          let st;
          try {
            st = statSync(fullPath);
          } catch {
            continue;
          }
          const delta = this.readDelta(id, "", { sessionPath: fullPath, byteOffset: 0 });
          if (!delta.title && delta.turns.length === 0) {
            continue;
          }
          const firstUser = delta.turns.find((t) => t.role === "user")?.text;
          const lastTurn =
            delta.turns.length > 0 ? delta.turns[delta.turns.length - 1]!.text : undefined;
          let cwd: string | undefined;
          try {
            const head = readFileSync(fullPath, "utf8").slice(0, 8192);
            for (const line of head.split("\n")) {
              if (!line.trim()) continue;
              try {
                const obj = JSON.parse(line) as Record<string, unknown>;
                if (typeof obj.cwd === "string" && obj.cwd.trim()) {
                  cwd = obj.cwd.trim();
                  break;
                }
              } catch {
                // ignore
              }
            }
          } catch {
            // ignore
          }
          seenIds.add(id);
          records.push({
            id,
            agent: this.spec.id,
            app: this.spec.cliDisplayApp,
            ...(opts.profile ? { profile: opts.profile } : {}),
            ...(cwd ? { cwd } : {}),
            ...(delta.title ? { title: delta.title } : {}),
            ...(firstUser ? { firstMessage: firstUser } : {}),
            ...(lastTurn ? { lastMessage: lastTurn } : {}),
            ...(delta.model ? { model: delta.model } : {}),
            sourcePath: fullPath,
            resumeTarget: id,
            createdAtMs: Math.trunc(st.birthtimeMs || st.mtimeMs),
            updatedAtMs: Math.trunc(st.mtimeMs),
            messageCount: delta.turns.length,
          });
        }
      }
    }
    return records;
  }

  parseLog(sourcePath: string): ParsedLogMessage[] {
    if (sourcePath.endsWith(".jsonl")) {
      const delta = this.readDelta(path.basename(sourcePath, ".jsonl"), "", {
        sessionPath: sourcePath,
        byteOffset: 0,
      });
      return delta.turns.map((t) => ({
        role: t.role,
        text: t.text,
        ...(t.timestampMs !== undefined ? { timestampMs: t.timestampMs } : {}),
        ...(t.model ? { model: t.model } : {}),
      }));
    }
    return parseJsonOrJsonlLog(sourcePath);
  }

  private readonly telemetryCache = new Map<string, ClaudeTranscriptCacheEntry>();

  readUsage(opts: UsageScanOptions): UsageRecordInput[] {
    if (opts.signal?.aborted) return [];
    const homeDir = opts.homeDir.trim();
    if (!homeDir) return [];

    const roots = new Set<string>([path.join(homeDir, ".claude", "projects")]);
    const envConfigDir = (
      opts.env?.CLAUDE_CONFIG_DIR ??
      (opts.isRealHome ? process.env.CLAUDE_CONFIG_DIR : undefined) ??
      ""
    ).trim();
    if (envConfigDir) {
      roots.add(path.join(expandClaudeHomePath(envConfigDir, homeDir), "projects"));
    }
    if (!opts.isRealHome && isDirectory(path.join(homeDir, "projects"))) {
      roots.add(path.join(homeDir, "projects"));
    }

    const seenDedupe = new Set<string>();
    const all: UsageRecordInput[] = [];

    for (const root of roots) {
      if (opts.signal?.aborted) break;
      if (!isDirectory(root)) continue;
      const files: string[] = [];
      walkClaudeJsonlFiles(root, files, opts.signal);
      for (const filePath of files) {
        if (opts.signal?.aborted) break;
        const fileStem = path.basename(filePath, path.extname(filePath));
        const scanned = scanJsonlFileIncremental<Record<string, never>>({
          filePath,
          provider: "claude",
          sinceMs: opts.sinceMs,
          cache: opts.cache,
          initialState: () => ({}),
          parseLine: (line, _state, emit) => {
            if (!line.includes('"usage"')) return false;
            const rec = parseClaudeUsageLine(line, filePath, fileStem, opts.profile);
            if (rec) emit(rec);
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

  readSessionTelemetry(q: SessionTelemetryQuery): SessionMetrics | null {
    if (q.signal?.aborted) return null;
    const homeDir = q.homeDir.trim() || realHomeDir(this.homeDir);

    const located = locateClaudeTranscript(q, homeDir);
    if (!located.transcriptPath || !isSafeRegularFile(located.transcriptPath)) {
      return null;
    }

    const entry = updateClaudeTelemetryCache(
      this.telemetryCache,
      located.transcriptPath,
      located.configRoot,
    );
    if (!entry) return null;

    const cwd = located.cwd || q.cwd;
    const sessionId =
      located.sessionId || path.basename(located.transcriptPath, path.extname(located.transcriptPath));
    const configuredModel = readClaudeConfiguredModel(cwd, entry.configRoot, homeDir);
    const effort = readClaudeEffortLevel(cwd, entry.configRoot, homeDir);
    const contextWindow = claudeContextWindowForModel(
      entry.model,
      configuredModel,
      entry.maxContextTokens,
    );
    const projectDir = path.dirname(located.transcriptPath);
    const { files: memoryFiles, lines: memoryLines } = readClaudeMemoryStatus(
      path.join(projectDir, "memory"),
    );

    return {
      sessionId,
      ...(entry.model ? { model: entry.model } : {}),
      ...(configuredModel ? { configuredModel } : {}),
      ...(effort ? { effort } : {}),
      ...(entry.summary ? { summary: entry.summary } : {}),
      ...(entry.currentTask ? { currentTask: entry.currentTask } : {}),
      usage: { ...entry.usage },
      contextTokens: entry.lastContextTokens,
      contextWindow,
      turnCount: entry.turnCount,
      compactions: entry.compactionCount,
      memoryFiles,
      memoryLines,
      tokenHistory: entry.tokenHistory.slice(),
      contextHistory: entry.contextHistory.slice(),
    };
  }

  async readQuota(q: QuotaQuery): Promise<ProviderUsageLimits | null> {
    const nowMs = Date.now();
    const homeDir = resolveProfileHome(q);
    let configDir = resolveProfileEnv(q, "CLAUDE_CONFIG_DIR");
    if (!configDir && homeDir) {
      const dotClaude = path.join(homeDir, ".claude");
      const shadowCreds = path.join(homeDir, ".credentials.json");
      const dotClaudeCreds = path.join(dotClaude, ".credentials.json");
      if (!isRegularFile(dotClaudeCreds) && isRegularFile(shadowCreds)) {
        configDir = homeDir;
      } else {
        configDir = dotClaude;
      }
    }

    const unavailable = (
      reason: "unsupported" | "missing_credentials" | "probe_failed" | "rate_limited",
      message: string,
    ): ProviderUsageLimits => ({
      provider: "claude",
      profile: q.profile,
      ...(q.displayName ? { displayName: q.displayName } : {}),
      source: "api",
      observedAtMs: nowMs,
      windows: [],
      unavailable: { reason, message },
    });

    if (!configDir) {
      return unavailable("unsupported", "Claude configuration directory not found.");
    }

    const creds = readJsonRecord(path.join(configDir, ".credentials.json"));
    let acctCfg = readJsonRecord(path.join(configDir, ".claude.json"));
    if ((!acctCfg || !isRecord(acctCfg.oauthAccount)) && q.isDefault && homeDir) {
      acctCfg = readJsonRecord(path.join(homeDir, ".claude.json"));
    }

    const oauth = creds && isRecord(creds.claudeAiOauth) ? creds.claudeAiOauth : undefined;
    const acct = acctCfg && isRecord(acctCfg.oauthAccount) ? acctCfg.oauthAccount : undefined;

    const accessToken = strField(oauth, "accessToken");
    let plan = strField(oauth, "subscriptionType");
    const email = strField(acct, "emailAddress");
    if (!plan) {
      plan = strField(acct, "billingType");
    }

    if (q.mode !== "localOnly" && accessToken) {
      let resp;
      try {
        resp = await safeLimitFetch(CLAUDE_USAGE_API_URL, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "anthropic-beta": "oauth-2025-04-20",
            "User-Agent": "claude-cli/2.1.0 (external, cli)",
          },
          fetchFn: q.fetchFn,
          signal: q.signal,
        });
      } catch {
        return unavailable("probe_failed", "Could not read Claude usage limits.");
      }

      if (resp.status === 429) {
        return unavailable("rate_limited", "Claude usage endpoint rate limited.");
      }
      if (!resp.ok) {
        return unavailable("probe_failed", `Claude usage endpoint returned HTTP ${resp.status}.`);
      }

      let payload: unknown;
      try {
        payload = JSON.parse(resp.bodyText);
      } catch {
        return unavailable("probe_failed", "Could not decode Claude usage response.");
      }
      if (!isRecord(payload)) {
        return unavailable("probe_failed", "Could not decode Claude usage response.");
      }

      const windows = parseClaudeUsageWindows(payload);
      const resetCredits = parseClaudeCedarEmber(payload.cedar_ember, nowMs);

      return {
        provider: "claude",
        profile: q.profile,
        ...(q.displayName ? { displayName: q.displayName } : {}),
        ...(email ? { email } : {}),
        ...(plan ? { plan } : {}),
        source: "api",
        observedAtMs: nowMs,
        credentialFingerprint: sha256Fingerprint("claude", accessToken),
        windows,
        ...(resetCredits ? { resetCredits } : {}),
      };
    }

    // Local fallback: {spaces,abtop}-rate-limits.json, then Tier-2 5h local JSONL estimator.
    const localLimits = readClaudeLocalRateLimits(configDir, q, email, plan, nowMs);
    if (localLimits) {
      return localLimits;
    }

    const estimated = estimateClaudeTier2Quota(configDir, q, email, plan, nowMs);
    if (estimated) {
      return estimated;
    }

    if (q.mode === "localOnly") {
      return null;
    }

    return unavailable("unsupported", "Claude OAuth credentials not found.");
  }

  normalizeQuotaWindows(windows: UsageLimitWindow[]): UsageLimitWindow[] {
    const sevenDay = windows.find((w) => w.id === "seven_day");
    if (!sevenDay || sevenDay.used_percent < 100) {
      return windows;
    }
    return windows.map((w) => {
      if (w.kind !== "session") return w;
      return {
        ...w,
        used_percent: 100,
        ...(sevenDay.resets_at_ms !== undefined ? { resets_at_ms: sevenDay.resets_at_ms } : {}),
      };
    });
  }

  extractViewportTitle(viewport: string): string {
    return extractClaudeViewportTitle(viewport);
  }

  extractAssignedOscTitle(oscTitle: string): string {
    return extractClaudeAssignedOscTitle(oscTitle, this.spec.titlePrefixes);
  }
}

const CLAUDE_OSC_SPINNER_PREFIX_RE =
  /^[\u2800-\u28ff\u2733\u273b\u273d\u2736\u2722\u25cf\u25cb\u25c9\u25cc\u25d0-\u25d3\u25dc-\u25df\u25f0-\u25f7\u2713\u2714\u2717\u2715\u23f3\u231b\u26a1\u25b6\u25b8\u23f8\u23f9\u00b7\u2022]+\s+/u;
const CLAUDE_GENERIC_SELF_TITLES = new Set([
  "claude",
  "claude code",
  "claude-code",
  "claude_code",
  "claudecode",
  "claude cli",
]);
const CLAUDE_PLACEHOLDER_PROMPT_RE = /^try\s+["'“”‘’]/i;
const CLAUDE_NUMBERED_MENU_RE = /^\d+\.\s+/;
const CLAUDE_DIALOG_FOOTER_RE =
  /\b(?:enter to confirm|esc to cancel|space to select|↑\/↓|tab to cycle)\b/i;
const CLAUDE_BANNER_LINE_RE =
  /(?:Claude Code v\d|Welcome to Claude Code|▐▛███▛█|▝▜██████▀)/i;
const RIGHT_ALIGNED_SHELL_PROMPT_RE = /^[\s\u00a0]{4,}/u;

function isInsideClaudeComposerBox(lines: readonly string[], idx: number): boolean {
  let topRule = -1;
  for (let up = idx - 1; up >= Math.max(0, idx - 6); up -= 1) {
    const trimmed = lines[up]!.trim();
    if (isHorizontalRule(trimmed)) {
      topRule = up;
      break;
    }
    if (trimmed.startsWith("●") || trimmed.startsWith("✻") || trimmed.startsWith("⎿")) {
      break;
    }
  }
  if (topRule < 0) {
    return false;
  }
  for (let down = idx + 1; down <= Math.min(lines.length - 1, idx + 6); down += 1) {
    const trimmed = lines[down]!.trim();
    if (isHorizontalRule(trimmed)) {
      return true;
    }
    if (trimmed.startsWith("●") || trimmed.startsWith("✻") || trimmed.startsWith("⎿")) {
      break;
    }
  }
  return false;
}

function isClaudeMenuSelectionLine(lines: readonly string[], idx: number, rest: string): boolean {
  if (CLAUDE_NUMBERED_MENU_RE.test(rest)) {
    return true;
  }
  // Check nearby lines below for interactive confirmation dialog footers
  // (e.g. workspace trust check: `❯ No, exit` / `Yes, I trust this folder` / `Enter to confirm · Esc to cancel`).
  let nonEmptySeen = 0;
  for (let down = idx + 1; down < lines.length && nonEmptySeen < 6; down += 1) {
    const trimmed = lines[down]!.trim();
    if (!trimmed) continue;
    nonEmptySeen += 1;
    if (isHorizontalRule(trimmed)) {
      break;
    }
    if (CLAUDE_DIALOG_FOOTER_RE.test(trimmed)) {
      return true;
    }
  }
  return false;
}

export function extractClaudeViewportTitle(viewport: string): string {
  const lines = splitLines(viewport);
  let startIdx = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (CLAUDE_BANNER_LINE_RE.test(lines[i]!)) {
      startIdx = i + 1;
    }
  }
  let found = "";
  for (let i = startIdx; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed.startsWith("❯")) {
      continue;
    }
    if (isInsideClaudeComposerBox(lines, i)) {
      continue;
    }
    const afterMarker = trimmed.slice(1);
    if (RIGHT_ALIGNED_SHELL_PROMPT_RE.test(afterMarker)) {
      continue;
    }
    const rest = afterMarker.replace(/^[\s\u00a0]+/u, "").trim();
    if (
      rest === "" ||
      rest.startsWith("Auto mode:") ||
      rest.startsWith("You are in ") ||
      CLAUDE_PLACEHOLDER_PROMPT_RE.test(rest) ||
      isClaudeMenuSelectionLine(lines, i, rest)
    ) {
      continue;
    }
    const cleaned = cleanViewportTitle(rest);
    if (cleaned !== "") {
      found = cleaned;
    }
  }
  return found;
}

export function extractClaudeAssignedOscTitle(
  oscTitle: string,
  titlePrefixes: readonly string[] = ["Claude Code - ", "Claude Code: ", "Claude - ", "Claude: "],
): string {
  let raw = oscTitle.trim();
  if (!raw) {
    return "";
  }
  let hasClaudePrefix = false;
  if (CLAUDE_OSC_SPINNER_PREFIX_RE.test(raw)) {
    raw = raw.replace(CLAUDE_OSC_SPINNER_PREFIX_RE, "").trim();
    hasClaudePrefix = true;
  }
  for (const prefix of titlePrefixes) {
    if (raw.toLowerCase().startsWith(prefix.toLowerCase())) {
      raw = raw.slice(prefix.length).trim();
      hasClaudePrefix = true;
      break;
    }
  }
  if (!hasClaudePrefix || !raw) {
    return "";
  }
  if (CLAUDE_GENERIC_SELF_TITLES.has(raw.toLowerCase())) {
    return "";
  }
  return cleanViewportTitle(raw);
}

interface ClaudeTranscriptCacheEntry {
  dev: bigint;
  ino: bigint;
  offset: number;
  usage: TokenUsage;
  lastContextTokens: number;
  maxContextTokens: number;
  prevContextTokens: number;
  prevCacheRead: number;
  compactionCount: number;
  turnCount: number;
  tokenHistory: number[];
  contextHistory: number[];
  model: string;
  summary: string;
  currentTask: string;
  configRoot: string;
}

function expandClaudeHomePath(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/")) return path.join(homeDir, trimmed.slice(2));
  return trimmed;
}

function claudeNonNegInt(val: unknown): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) return 0;
  return Math.trunc(val);
}

function clampPercent(val: number): number {
  if (!Number.isFinite(val)) return 0;
  if (val < 0) return 0;
  if (val > 100) return 100;
  return val;
}

function appendCappedNum(arr: number[], value: number, maxLen: number): void {
  arr.push(value);
  if (arr.length > maxLen) {
    arr.splice(0, arr.length - maxLen);
  }
}

function walkClaudeJsonlFiles(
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
      walkClaudeJsonlFiles(full, out, signal, depth + 1);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) {
      out.push(full);
    }
  }
}

function parseClaudeUsageLine(
  line: string,
  filePath: string,
  fallbackSessionId: string,
  profile?: string,
): UsageRecordInput | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.type !== "assistant") return null;
  const msg = isRecord(raw.message) ? raw.message : undefined;
  const u = msg && isRecord(msg.usage) ? msg.usage : undefined;
  if (!msg || !u) return null;

  const model = strField(msg, "model");
  if (model === CLAUDE_SYNTHETIC_MODEL) return null;

  const tsMs = parseTimestampMs(raw.timestamp);
  if (!tsMs || tsMs <= 0) return null;

  const uncachedInput = claudeNonNegInt(u.input_tokens);
  const cachedInput = claudeNonNegInt(u.cache_read_input_tokens);
  const cacheCreation = claudeNonNegInt(u.cache_creation_input_tokens);
  const outputTokens = claudeNonNegInt(u.output_tokens);
  const hasTokens = uncachedInput + cachedInput + cacheCreation + outputTokens > 0;

  if (!model && !hasTokens) return null;

  const rawCost = finiteNumber(raw.costUSD);
  const reportedCostUsd = rawCost !== undefined && rawCost >= 0 ? rawCost : undefined;
  if (!hasTokens && reportedCostUsd === undefined) return null;

  const speed = strField(u, "speed") === "fast" ? "fast" : "standard";

  const msgId = strField(msg, "id");
  const reqId = strField(raw, "requestId");
  const dedupeKey = msgId && reqId ? `claude:${msgId}:${reqId}` : undefined;

  const sessionId = strField(raw, "sessionId") || fallbackSessionId;
  const cwd = strField(raw, "cwd");
  const tools = extractClaudeToolNames(msg.content);

  return {
    filePath,
    ...(dedupeKey ? { dedupeKey } : {}),
    provider: "claude",
    ...(profile ? { profile } : {}),
    sessionId,
    ...(cwd ? { cwd } : {}),
    model,
    speed,
    tsMs,
    uncachedInput,
    cachedInput,
    cacheCreation,
    outputTokens,
    reasoningTokens: 0,
    ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}),
    ...(tools.length > 0 ? { tools } : {}),
  };
}

function extractClaudeToolNames(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const tools: string[] = [];
  for (const item of content) {
    if (!isRecord(item)) continue;
    if (strField(item, "type") === "tool_use") {
      const name = strField(item, "name");
      if (name) tools.push(name);
    }
  }
  return tools;
}

function readJsonRecord(filePath: string): Record<string, unknown> | null {
  if (!isSafeRegularFile(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function updateClaudeTelemetryCache(
  cache: Map<string, ClaudeTranscriptCacheEntry>,
  filePath: string,
  configRoot: string,
): ClaudeTranscriptCacheEntry | null {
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
      usage: emptyUsage(),
      lastContextTokens: 0,
      maxContextTokens: 0,
      prevContextTokens: 0,
      prevCacheRead: 0,
      compactionCount: 0,
      turnCount: 0,
      tokenHistory: [],
      contextHistory: [],
      model: "",
      summary: "",
      currentTask: "",
      configRoot,
    };
    cache.set(filePath, entry);
  }
  if (configRoot) entry.configRoot = configRoot;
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
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        break;
      }
      if (isRecord(parsed)) {
        parseClaudeTelemetryLine(parsed, entry);
      }
      consumedBytes += Buffer.byteLength(rawLine, "utf8");
      break;
    }

    const lineBytes = Buffer.byteLength(rawLine, "utf8") + (isLast ? 0 : 1);
    const trimmed = rawLine.trim();
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (isRecord(parsed)) {
          parseClaudeTelemetryLine(parsed, entry);
        }
      } catch {
        // Ignore malformed complete line.
      }
    }
    consumedBytes += lineBytes;
  }

  entry.offset = consumedBytes;
  return entry;
}

function parseClaudeTelemetryLine(
  val: Record<string, unknown>,
  entry: ClaudeTranscriptCacheEntry,
): void {
  const typ = strField(val, "type");
  if (typ === "summary") {
    const sum = sanitizeAndRedact(strField(val, "summary"), 160);
    if (sum) entry.summary = sum;
    return;
  }

  if (typ === "assistant") {
    entry.turnCount += 1;
    entry.currentTask = "";
    const msg = isRecord(val.message) ? val.message : undefined;
    if (!msg) return;
    const m = strField(msg, "model");
    if (m) entry.model = m;

    const u = isRecord(msg.usage) ? msg.usage : undefined;
    if (u) {
      const inp = claudeNonNegInt(u.input_tokens);
      const out = claudeNonNegInt(u.output_tokens);
      const cr = claudeNonNegInt(u.cache_read_input_tokens);
      const cc = claudeNonNegInt(u.cache_creation_input_tokens);

      entry.usage.input_tokens += inp;
      entry.usage.output_tokens += out;
      entry.usage.cache_read_tokens += cr;
      entry.usage.cache_write_tokens += cc;

      const curCtx = cr === 0 && cc > 0 ? inp + cc : inp + cr;
      if (
        entry.prevContextTokens > 0 &&
        curCtx < entry.prevContextTokens * 0.7 &&
        entry.prevCacheRead > 1000 &&
        cr < entry.prevCacheRead / 5
      ) {
        entry.compactionCount += 1;
      }

      entry.lastContextTokens = curCtx;
      if (curCtx > entry.maxContextTokens) {
        entry.maxContextTokens = curCtx;
      }
      entry.prevContextTokens = curCtx;
      entry.prevCacheRead = cr;

      appendCappedNum(entry.tokenHistory, inp + out + cr + cc, CLAUDE_TELEMETRY_MAX_HISTORY);
      appendCappedNum(entry.contextHistory, curCtx, CLAUDE_TELEMETRY_MAX_HISTORY);
    }

    if (Array.isArray(msg.content)) {
      for (const item of msg.content) {
        if (!isRecord(item) || strField(item, "type") !== "tool_use") continue;
        const toolName = strField(item, "name") || "?";
        const inputObj = isRecord(item.input) ? item.input : undefined;
        const arg =
          strField(inputObj, "file_path") ||
          strField(inputObj, "command").split("\n")[0] ||
          strField(inputObj, "pattern");
        const task = arg ? `${toolName} ${arg}` : toolName;
        entry.currentTask = sanitizeAndRedact(task, 120);
      }
    }
    return;
  }

  if (typ === "user") {
    if (val.isMeta === true) return;
    const msg = isRecord(val.message) ? val.message : undefined;
    if (!msg) return;
    if (Array.isArray(msg.content) && msg.content.length > 0) {
      const allToolResults = msg.content.every(
        (item) => isRecord(item) && strField(item, "type") === "tool_result",
      );
      if (allToolResults) return;
    }
    const text = extractTextFromContent(msg.content);
    if (!text || isBoilerplateUserMessage(text)) return;
    const cleaned = sanitizeAndRedact(text, 120);
    if (!cleaned) return;
    if (!entry.summary) entry.summary = cleaned;
    entry.currentTask = cleaned;
  }
}

function locateClaudeTranscript(
  q: SessionTelemetryQuery,
  homeDir: string,
): { transcriptPath: string; sessionId: string; cwd: string; configRoot: string } {
  // 1. Check openFiles for *.jsonl under a .claude*/projects/ directory (excluding /subagents/).
  for (const f of q.openFiles) {
    const slashed = f.replace(/\\/g, "/");
    if (!slashed.endsWith(".jsonl")) continue;
    const idx = slashed.indexOf("/projects/");
    if (idx < 0) continue;
    if (slashed.slice(idx).includes("/subagents/")) continue;
    const baseRoot = slashed.slice(0, idx);
    const baseName = path.basename(baseRoot);
    if (baseName !== ".claude" && !baseName.startsWith(".claude-")) continue;
    if (isSafeRegularFile(f)) {
      return {
        transcriptPath: f,
        sessionId: path.basename(f, ".jsonl"),
        cwd: q.cwd,
        configRoot: baseRoot,
      };
    }
  }

  const configDirs = collectClaudeTelemetryConfigDirs(q.configRoots, homeDir);

  // 2. Check <configDir>/sessions/<pid>.json.
  const candidatePids: number[] = [];
  if (q.agentPid > 0) candidatePids.push(q.agentPid);
  if (q.pid > 0 && q.pid !== q.agentPid) candidatePids.push(q.pid);
  for (const pid of candidatePids) {
    for (const cfgDir of configDirs) {
      const sfPath = path.join(cfgDir, "sessions", `${pid}.json`);
      const sf = readJsonRecord(sfPath);
      if (!sf) continue;
      const origSid = strField(sf, "sessionId");
      if (!origSid) continue;
      const sfCwd = strField(sf, "cwd");
      const startedAt = finiteNumber(sf.startedAt) ?? 0;
      const projDir = resolveClaudeTelemetryProjectDir(
        path.join(cfgDir, "projects"),
        sfCwd,
        origSid,
      );
      if (!projDir) continue;
      const sid = findClaudeLiveSessionId(projDir, startedAt) || origSid;
      const tp = path.join(projDir, `${sid}.jsonl`);
      if (isSafeRegularFile(tp)) {
        return { transcriptPath: tp, sessionId: sid, cwd: sfCwd || q.cwd, configRoot: cfgDir };
      }
    }
  }

  // 3. Fallback: q.sessionId across config dirs.
  const qSid = (q.sessionId ?? "").trim();
  if (qSid) {
    for (const cfgDir of configDirs) {
      const projDir = resolveClaudeTelemetryProjectDir(
        path.join(cfgDir, "projects"),
        q.cwd,
        qSid,
      );
      if (!projDir) continue;
      const tp = path.join(projDir, `${qSid}.jsonl`);
      if (isSafeRegularFile(tp)) {
        return { transcriptPath: tp, sessionId: qSid, cwd: q.cwd, configRoot: cfgDir };
      }
    }
  }

  // 4. Fallback: newest non-symlink .jsonl in encoded q.cwd project dir.
  const cwdClean = q.cwd.trim();
  if (cwdClean) {
    const slugs = dedupeStrings([encodeClaudeProjectSlug(cwdClean), encodeClaudeCwdPath(cwdClean)]);
    let bestPath = "";
    let bestCfg = "";
    let bestMtime = 0;
    for (const cfgDir of configDirs) {
      for (const slug of slugs) {
        if (!slug) continue;
        const projDir = path.join(cfgDir, "projects", slug);
        if (!isDirectory(projDir)) continue;
        let entries;
        try {
          entries = readdirSync(projDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const e of entries) {
          if (e.isDirectory() || e.isSymbolicLink() || !e.name.endsWith(".jsonl")) continue;
          const full = path.join(projDir, e.name);
          if (!isSafeRegularFile(full)) continue;
          try {
            const mtime = statSync(full).mtimeMs;
            if (mtime > bestMtime) {
              bestMtime = mtime;
              bestPath = full;
              bestCfg = cfgDir;
            }
          } catch {
            // ignore
          }
        }
      }
    }
    if (bestPath) {
      return {
        transcriptPath: bestPath,
        sessionId: path.basename(bestPath, ".jsonl"),
        cwd: cwdClean,
        configRoot: bestCfg,
      };
    }
  }

  return { transcriptPath: "", sessionId: "", cwd: "", configRoot: "" };
}

function encodeClaudeCwdPath(cwd: string): string {
  return cwd.replace(/[/\\:_.]/g, "-");
}

function collectClaudeTelemetryConfigDirs(extraRoots: readonly string[], homeDir: string): string[] {
  const dirs: string[] = [];
  const add = (dir: string) => {
    const trimmed = dir.trim();
    if (trimmed && isDirectory(trimmed)) dirs.push(path.resolve(trimmed));
  };
  for (const r of extraRoots) add(r);
  if (process.env.CLAUDE_CONFIG_DIR) add(process.env.CLAUDE_CONFIG_DIR);
  if (homeDir) {
    add(path.join(homeDir, ".claude"));
    try {
      for (const e of readdirSync(homeDir, { withFileTypes: true })) {
        if (e.isDirectory() && e.name.startsWith(".claude-")) {
          add(path.join(homeDir, e.name));
        }
      }
    } catch {
      // ignore
    }
  }
  return dedupeStrings(dirs);
}

function resolveClaudeTelemetryProjectDir(
  projectsDir: string,
  cwd: string,
  originalSid: string,
): string {
  const jsonlName = `${originalSid}.jsonl`;
  if (cwd) {
    for (const slug of dedupeStrings([encodeClaudeProjectSlug(cwd), encodeClaudeCwdPath(cwd)])) {
      if (!slug) continue;
      const primary = path.join(projectsDir, slug);
      if (originalSid && isSafeRegularFile(path.join(primary, jsonlName))) {
        return primary;
      }
      if (!originalSid && isDirectory(primary)) {
        return primary;
      }
    }
  }
  if (originalSid && isDirectory(projectsDir)) {
    try {
      for (const e of readdirSync(projectsDir, { withFileTypes: true })) {
        if (e.isSymbolicLink() || !e.isDirectory()) continue;
        const candDir = path.join(projectsDir, e.name);
        if (isSafeRegularFile(path.join(candDir, jsonlName))) {
          return candDir;
        }
      }
    } catch {
      // ignore
    }
  }
  return "";
}

function findClaudeLiveSessionId(projectDir: string, startedAtMs: number): string {
  let entries;
  try {
    entries = readdirSync(projectDir, { withFileTypes: true });
  } catch {
    return "";
  }
  const minMtime = startedAtMs > 5000 ? startedAtMs - 5000 : 0;
  let bestSid = "";
  let bestMtime = 0;
  for (const e of entries) {
    if (e.isDirectory() || e.isSymbolicLink() || !e.name.endsWith(".jsonl")) continue;
    const full = path.join(projectDir, e.name);
    if (!isSafeRegularFile(full)) continue;
    try {
      const mtime = statSync(full).mtimeMs;
      if (minMtime > 0 && mtime < minMtime) continue;
      if (mtime > bestMtime) {
        bestMtime = mtime;
        bestSid = e.name.slice(0, -".jsonl".length);
      }
    } catch {
      // ignore
    }
  }
  return bestSid;
}

function claudeSettingsCandidates(cwd: string, configRoot: string, homeDir: string): string[] {
  const out: string[] = [];
  if (cwd) {
    out.push(path.join(cwd, ".claude", "settings.local.json"));
    out.push(path.join(cwd, ".claude", "settings.json"));
  }
  if (configRoot) {
    out.push(path.join(configRoot, "settings.local.json"));
    out.push(path.join(configRoot, "settings.json"));
  }
  if (homeDir) {
    out.push(path.join(homeDir, ".claude", "settings.local.json"));
    out.push(path.join(homeDir, ".claude", "settings.json"));
  }
  return dedupeStrings(out.map((p) => path.resolve(p)));
}

function readClaudeConfiguredModel(cwd: string, configRoot: string, homeDir: string): string {
  for (const p of claudeSettingsCandidates(cwd, configRoot, homeDir)) {
    const doc = readJsonRecord(p);
    const m = strField(doc ?? undefined, "model");
    if (m) return m;
  }
  return (process.env.CLAUDE_CODE_MODEL ?? "").trim();
}

function readClaudeEffortLevel(cwd: string, configRoot: string, homeDir: string): string {
  for (const p of claudeSettingsCandidates(cwd, configRoot, homeDir)) {
    const doc = readJsonRecord(p);
    const lvl = strField(doc ?? undefined, "effortLevel");
    if (lvl) return lvl;
  }
  return (process.env.CLAUDE_CODE_EFFORT_LEVEL ?? "").trim();
}

function claudeContextWindowForModel(
  model: string,
  configuredModel: string,
  maxObserved: number,
): number {
  const combined = `${model} ${configuredModel}`.toLowerCase();
  if (combined.includes("[1m]") || combined.includes("1m") || maxObserved > 200_000) {
    return 1_000_000;
  }
  return 200_000;
}

function readClaudeMemoryStatus(memoryDir: string): { files: number; lines: number } {
  let files = 0;
  let lines = 0;
  try {
    for (const e of readdirSync(memoryDir, { withFileTypes: true })) {
      if (!e.isDirectory()) files += 1;
    }
  } catch {
    // ignore
  }
  const memFile = path.join(memoryDir, "MEMORY.md");
  if (isSafeRegularFile(memFile)) {
    try {
      const content = readFileSync(memFile, "utf8").replace(/\n$/, "");
      if (content) {
        lines = content.split("\n").length;
      }
    } catch {
      // ignore
    }
  }
  return { files, lines };
}

function parseClaudeUsageWindows(payload: Record<string, unknown>): UsageLimitWindow[] {
  const rl = isRecord(payload.rate_limits) ? payload.rate_limits : undefined;
  const fiveHour = (isRecord(payload.five_hour) ? payload.five_hour : undefined) ??
    (rl && isRecord(rl.five_hour) ? rl.five_hour : undefined);
  const sevenDay = (isRecord(payload.seven_day) ? payload.seven_day : undefined) ??
    (rl && isRecord(rl.seven_day) ? rl.seven_day : undefined);
  const modelScopedRaw = Array.isArray(payload.model_scoped)
    ? payload.model_scoped
    : rl && Array.isArray(rl.model_scoped)
      ? rl.model_scoped
      : [];

  const windows: UsageLimitWindow[] = [];
  const extractPct = (w: Record<string, unknown>): number | undefined =>
    finiteNumber(w.utilization) ?? finiteNumber(w.used_percentage) ?? finiteNumber(w.pct);

  if (fiveHour) {
    const pct = extractPct(fiveHour);
    if (pct !== undefined) {
      const resetsMs = parseTimestampMs(fiveHour.resets_at);
      const mins = finiteNumber(fiveHour.window_minutes);
      windows.push({
        id: "five_hour",
        kind: "session",
        label: "Session",
        used_percent: clampPercent(pct),
        duration_mins: mins && mins > 0 ? Math.trunc(mins) : CLAUDE_SESSION_WINDOW_MINS,
        ...(resetsMs ? { resets_at_ms: resetsMs } : {}),
      });
    }
  }

  if (sevenDay) {
    const pct = extractPct(sevenDay);
    if (pct !== undefined) {
      const resetsMs = parseTimestampMs(sevenDay.resets_at);
      const mins = finiteNumber(sevenDay.window_minutes);
      windows.push({
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        used_percent: clampPercent(pct),
        duration_mins: mins && mins > 0 ? Math.trunc(mins) : CLAUDE_WEEKLY_WINDOW_MINS,
        ...(resetsMs ? { resets_at_ms: resetsMs } : {}),
      });
    }
  }

  const seenIds = new Set(windows.map((w) => w.id));

  for (const item of modelScopedRaw) {
    if (!isRecord(item)) continue;
    const name = strField(item, "display_name");
    const pct = extractPct(item);
    if (!name || pct === undefined) continue;
    const slug = name.toLowerCase().replace(CLAUDE_NON_ALNUM_RE, "_").replace(/^_+|_+$/g, "");
    const id = `seven_day_${slug}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const resetsMs = parseTimestampMs(item.resets_at);
    windows.push({
      id,
      kind: "weekly",
      label: `Weekly · ${name}`,
      used_percent: clampPercent(pct),
      duration_mins: CLAUDE_WEEKLY_WINDOW_MINS,
      ...(resetsMs ? { resets_at_ms: resetsMs } : {}),
    });
  }

  // Also support top-level seven_day_* keys (e.g. seven_day_sonnet, seven_day_opus).
  for (const sourceObj of [payload, rl]) {
    if (!sourceObj) continue;
    for (const [key, val] of Object.entries(sourceObj)) {
      if (!key.startsWith("seven_day_") || seenIds.has(key) || !isRecord(val)) continue;
      const pct = extractPct(val);
      if (pct === undefined) continue;
      seenIds.add(key);
      const suffix = key.slice("seven_day_".length).replace(/_/g, " ");
      const labelName = suffix.charAt(0).toUpperCase() + suffix.slice(1);
      const resetsMs = parseTimestampMs(val.resets_at);
      windows.push({
        id: key,
        kind: "weekly",
        label: `Weekly · ${labelName}`,
        used_percent: clampPercent(pct),
        duration_mins: CLAUDE_WEEKLY_WINDOW_MINS,
        ...(resetsMs ? { resets_at_ms: resetsMs } : {}),
      });
    }
  }

  return windows;
}

function parseClaudeCedarEmber(raw: unknown, nowMs: number): ResetCredits | undefined {
  if (!isRecord(raw) || raw.eligible !== true) return undefined;
  const grants = Array.isArray(raw.grants) ? raw.grants : [];
  const nextGrantId = strField(raw, "next_grant_id");

  interface LiveGrant {
    id: string;
    resetsLeft: number;
    endsAtMs?: number;
  }
  const live: LiveGrant[] = [];
  for (const item of grants) {
    if (!isRecord(item)) continue;
    const id = strField(item, "id");
    if (!CLAUDE_GRANT_ID_RE.test(id)) continue;
    const resetsLeft = finiteNumber(item.resets_left);
    if (resetsLeft === undefined || resetsLeft < 0) continue;
    if (item.paused === true || item.usable_now !== true) continue;
    const endsAtRaw = strField(item, "ends_at");
    let endsAtMs: number | undefined;
    if (endsAtRaw) {
      endsAtMs = parseTimestampMs(endsAtRaw);
      if (!endsAtMs || endsAtMs <= nowMs) continue;
    }
    live.push({ id, resetsLeft: Math.trunc(resetsLeft), endsAtMs });
  }

  const next = live.find((g) => g.id === nextGrantId);
  if (!next) {
    return { available_count: 0 };
  }
  const total = live.reduce((acc, g) => acc + g.resetsLeft, 0);
  return {
    available_count: total,
    ...(next.endsAtMs ? { next_expires_at_ms: next.endsAtMs } : {}),
    next_credit_id: next.id,
  };
}

function readClaudeLocalRateLimits(
  configDir: string,
  q: QuotaQuery,
  email: string,
  plan: string,
  nowMs: number,
): ProviderUsageLimits | null {
  for (const name of ["spaces-rate-limits.json", "abtop-rate-limits.json"]) {
    const filePath = path.join(configDir, name);
    const payload = readJsonRecord(filePath);
    if (!payload) continue;
    const windows = parseClaudeUsageWindows(payload);
    if (windows.length === 0) continue;
    const resetCredits = parseClaudeCedarEmber(payload.cedar_ember, nowMs);
    return {
      provider: "claude",
      profile: q.profile,
      ...(q.displayName ? { displayName: q.displayName } : {}),
      ...(email ? { email } : {}),
      ...(plan || strField(payload, "plan_type")
        ? { plan: plan || strField(payload, "plan_type") }
        : {}),
      source: "local-state",
      observedAtMs: nowMs,
      windows,
      ...(resetCredits ? { resetCredits } : {}),
    };
  }
  return null;
}

function estimateClaudeTier2Quota(
  configDir: string,
  q: QuotaQuery,
  email: string,
  plan: string,
  nowMs: number,
): ProviderUsageLimits | null {
  const windowMs = CLAUDE_TIER2_BLOCK_HOURS * 60 * 60 * 1000;
  const cutoffMs = nowMs - windowMs;
  const projectsDir = path.join(configDir, "projects");
  if (!isDirectory(projectsDir)) return null;

  const candidates: Array<{ filePath: string; mtimeMs: number }> = [];
  try {
    for (const pe of readdirSync(projectsDir, { withFileTypes: true })) {
      if (pe.isSymbolicLink() || !pe.isDirectory()) continue;
      const pDir = path.join(projectsDir, pe.name);
      let entries;
      try {
        entries = readdirSync(pDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (e.isDirectory() || e.isSymbolicLink() || !e.name.endsWith(".jsonl")) continue;
        const full = path.join(pDir, e.name);
        if (!isSafeRegularFile(full)) continue;
        try {
          const st = statSync(full);
          if (st.mtimeMs >= cutoffMs) {
            candidates.push({ filePath: full, mtimeMs: st.mtimeMs });
          }
        } catch {
          // ignore
        }
      }
    }
  } catch {
    return null;
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const topFiles = candidates.slice(0, CLAUDE_TIER2_MAX_FILES);

  const calls: Array<{ tsMs: number; activeTokens: number }> = [];
  for (const cf of topFiles) {
    let raw: string;
    try {
      raw = readFileSync(cf.filePath, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.includes('"usage"')) continue;
      let doc: unknown;
      try {
        doc = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(doc) || doc.type !== "assistant") continue;
      const tsMs = parseTimestampMs(doc.timestamp);
      if (!tsMs || tsMs <= 0) continue;
      const msg = isRecord(doc.message) ? doc.message : undefined;
      const u = msg && isRecord(msg.usage) ? msg.usage : undefined;
      if (!u) continue;
      const active =
        claudeNonNegInt(u.input_tokens) +
        claudeNonNegInt(u.output_tokens) +
        claudeNonNegInt(u.cache_creation_input_tokens);
      if (active > 0) {
        calls.push({ tsMs, activeTokens: active });
      }
    }
  }

  if (calls.length === 0) return null;
  calls.sort((a, b) => a.tsMs - b.tsMs);

  let hasBlock = false;
  let blockStartMs = 0;
  let lastEntryMs = 0;
  let totalTokens = 0;
  const hourMs = 60 * 60 * 1000;

  for (const c of calls) {
    if (!hasBlock) {
      hasBlock = true;
      blockStartMs = Math.floor(c.tsMs / hourMs) * hourMs;
      lastEntryMs = c.tsMs;
      totalTokens = c.activeTokens;
      continue;
    }
    if (c.tsMs - blockStartMs >= windowMs || c.tsMs - lastEntryMs >= windowMs) {
      blockStartMs = Math.floor(c.tsMs / hourMs) * hourMs;
      lastEntryMs = c.tsMs;
      totalTokens = c.activeTokens;
    } else {
      lastEntryMs = c.tsMs;
      totalTokens += c.activeTokens;
    }
  }

  const blockEndMs = blockStartMs + windowMs;
  if (!hasBlock || nowMs < blockStartMs || nowMs > blockEndMs || nowMs - lastEntryMs >= windowMs) {
    return null;
  }

  const limitEnv = resolveProfileEnv(q, "SPACES_CLAUDE_5H_TOKEN_LIMIT");
  const parsedLimit = limitEnv ? Number(limitEnv) : NaN;
  const limit =
    Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.trunc(parsedLimit)
      : CLAUDE_TIER2_DEFAULT_LIMIT;
  const usedPct = clampPercent((totalTokens / limit) * 100);

  return {
    provider: "claude",
    profile: q.profile,
    ...(q.displayName ? { displayName: q.displayName } : {}),
    ...(email ? { email } : {}),
    ...(plan ? { plan } : {}),
    source: "estimated_5h",
    observedAtMs: nowMs,
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "5h (est)",
        used_percent: usedPct,
        duration_mins: CLAUDE_SESSION_WINDOW_MINS,
        resets_at_ms: blockEndMs,
      },
    ],
  };
}
