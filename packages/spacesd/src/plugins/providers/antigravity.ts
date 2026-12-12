import type { UsageLimitWindow } from "@spaces/types";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { VendorSessionLookup } from "../../resurrect/capture";
import { isHorizontalRule } from "../../detection/regions";
import {
  bottomNonEmptyLines,
  cleanViewportTitle,
  splitLines,
} from "../../detection/titles";
import {
  isSafeRegularFile,
  resolveProfileHome,
  scanJsonlFileIncremental,
  sha256Fingerprint,
} from "../../telemetry/helpers";
import { loadSpacesConfig } from "../config";
import {
  buildStandardResumeArgs,
  createEmptyDelta,
  expandTilde,
  prepareStandardProfileHome,
  runStandardStopAndFlush,
} from "../helpers/launch";
import {
  normalizeEpochMs,
  sqliteTableExists,
  withReadOnlySqlite,
} from "../helpers/sqlite-store";
import {
  defaultSpacesDir,
  effectiveProfileHomePath,
  ensureRestoreEnvScript,
  loadEffectiveProfileConfig,
  loadProfileConfig,
  loadRouterConfig,
  realHomeDir,
  resolveRealDBusAddress,
  resolveRealXdgPaths,
  resolveRestoreEnvScriptPath,
  RESTORE_ENV_SCRIPT_NAME,
} from "../profiles";
import {
  HeadlessUnsupportedError,
  type AccessLevel,
  type ConversationListOptions,
  type ConversationRecord,
  type DeltaCursor,
  type DeltaReadResult,
  type HarnessPlugin,
  type HarnessPluginSpec,
  type HeadlessSession,
  type HeadlessStartRequest,
  type InteractiveLaunchRequest,
  type InteractiveLaunchSpec,
  type LimitUnavailableReason,
  type ParsedLogMessage,
  type ProfilePrepareContext,
  type ProviderUsageLimits,
  type QuotaQuery,
  type StopAndFlushOptions,
  type UsageRecordInput,
  type UsageScanOptions,
} from "../types";

const MAX_PROC_BFS_DEPTH = 6;
const DEFAULT_ANTIGRAVITY_BINARY = "~/.local/libexec/antigravity/agy";
const DEFAULT_ROUTER_MODEL = "gemini-4-argon";
const DEFAULT_ROUTER_SETTINGS_JSON = '{"modelProvider":"gemini"}';

const CONVERSATION_DB_RE =
  /antigravity-cli\/conversations\/([^/\s]+?)\.db(?:-(?:wal|shm))?$/;
const PRESENCE_LOCK_RE = /antigravity-cli\/presence\/([^/\s]+?)\.lock$/;

const ANTIGRAVITY_ACCESS_ARGS: Record<AccessLevel, readonly string[]> = {
  "read-only": ["--sandbox"],
  default: [],
  auto: ["--mode", "accept-edits"],
  full: ["--yolo"],
};

const SHADOW_UNSET_ENV = [
  "ANTIGRAVITY_APP_DATA_DIR",
  "ANTIGRAVITY_CONFIG_REL_DIR",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GEMINI_API_KEY",
] as const;

export const ANTIGRAVITY_PLUGIN_SPEC: HarnessPluginSpec = {
  id: "antigravity",
  aliases: ["agy", "antigravity-cli"],
  displayApp: "antigravity",
  cliDisplayApp: "antigravity",
  binary: "antigravity",
  screenManifestId: "agy",
  oscAuthority: false,
  resumeFlag: "--conversation",
  positionalResume: false,
  uniqueExplicitSessions: false,
  titlePrefixes: [],
  mcpTargets: [
    ".gemini/config/mcp_config.json",
    ".gemini/antigravity-cli/settings.json",
  ],
  profileLayout: {
    sharedHomeRel: { base: "home", rel: ".gemini" },
    overlayLinks: [
      {
        shadowRel: path.join(".gemini", "config", "hooks.json"),
        homeRel: path.join(".gemini", "config", "hooks.json"),
        dotfilesRel: path.join("antigravity", ".gemini", "config", "hooks.json"),
        base: true,
      },
      {
        shadowRel: path.join(".gemini", "config", "mcp_config.json"),
        homeRel: path.join(".gemini", "config", "mcp_config.json"),
        dotfilesRel: path.join("antigravity", ".gemini", "config", "mcp_config.json"),
      },
      {
        shadowRel: path.join(".gemini", "config", "skills"),
        homeRel: path.join(".gemini", "config", "skills"),
        dotfilesRel: path.join("agents", ".agents", "skills"),
        dirOnly: true,
      },
      {
        shadowRel: path.join(".gemini", "skills"),
        homeRel: path.join(".gemini", "skills"),
        dotfilesRel: path.join("agents", ".agents", "skills"),
        dirOnly: true,
      },
    ],
  },
};

/**
 * Injectable `/proc` reader abstraction so Linux `/proc/<pid>/fd` live session
 * discovery can be tested deterministically without real processes.
 */
export interface AntigravityProcReader {
  /** Direct child PIDs of `pid` (e.g. from `/proc/<pid>/task/*\/children`). */
  listChildren(pid: number): number[];
  /** Resolved symlink targets of `/proc/<pid>/fd/*`. */
  listFdTargets(pid: number): string[];
}

export interface AntigravityPluginOptions {
  homeDir?: string;
  spacesDir?: string;
  procReader?: AntigravityProcReader;
}

/**
 * Default Linux `/proc` reader inspecting `/proc/<pid>/task/*\/children` and
 * `/proc/<pid>/fd/*` symlinks.
 */
export function createLinuxProcReader(procRoot = "/proc"): AntigravityProcReader {
  return {
    listChildren(pid: number): number[] {
      const taskDir = path.join(procRoot, String(pid), "task");
      let tids: string[];
      try {
        tids = readdirSync(taskDir).sort();
      } catch {
        return [];
      }
      const children: number[] = [];
      const seen = new Set<number>();
      for (const tid of tids) {
        let raw: string;
        try {
          raw = readFileSync(path.join(taskDir, tid, "children"), "utf8");
        } catch {
          continue;
        }
        for (const tok of raw.trim().split(/\s+/)) {
          if (!tok) continue;
          const child = Number.parseInt(tok, 10);
          if (Number.isInteger(child) && child > 0 && !seen.has(child)) {
            seen.add(child);
            children.push(child);
          }
        }
      }
      return children;
    },

    listFdTargets(pid: number): string[] {
      const fdDir = path.join(procRoot, String(pid), "fd");
      let entries: string[];
      try {
        entries = readdirSync(fdDir).sort();
      } catch {
        return [];
      }
      const targets: string[] = [];
      for (const ent of entries) {
        try {
          targets.push(readlinkSync(path.join(fdDir, ent)));
        } catch {
          // FD may have closed concurrently or be unreadable.
        }
      }
      return targets;
    },
  };
}

function stripDeletedSuffix(target: string): string {
  return target.replace(/ \(deleted\)$/u, "").trim();
}

function matchAntigravityFdTarget(
  rawTarget: string,
): { kind: "db" | "lock"; sessionId: string } | null {
  const normalized = stripDeletedSuffix(rawTarget).replaceAll("\\", "/");
  const dbMatch = CONVERSATION_DB_RE.exec(normalized);
  if (dbMatch?.[1]) {
    return { kind: "db", sessionId: dbMatch[1] };
  }
  const lockMatch = PRESENCE_LOCK_RE.exec(normalized);
  if (lockMatch?.[1]) {
    return { kind: "lock", sessionId: lockMatch[1] };
  }
  return null;
}

function hasFlag(argv: readonly string[], flags: readonly string[]): boolean {
  for (const tok of argv) {
    for (const flag of flags) {
      if (tok === flag || tok.startsWith(`${flag}=`)) {
        return true;
      }
    }
  }
  return false;
}

function readAntigravitySettingsModel(
  shadowHome: string | undefined,
  baseHome: string,
): string | undefined {
  const candidates = [
    ...(shadowHome
      ? [path.join(shadowHome, ".gemini", "antigravity-cli", "settings.json")]
      : []),
    path.join(baseHome, ".gemini", "antigravity-cli", "settings.json"),
  ];
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const model = (parsed as Record<string, unknown>).model;
        if (typeof model === "string" && model.trim() !== "") {
          return model.trim();
        }
      }
    } catch {
      // Ignore malformed settings.json.
    }
  }
  return undefined;
}

const SANDBOX_TOOLCHAIN_HOME_RELS = [
  ".bun",
  ".cargo",
  ".rustup",
  path.join(".local", "bin"),
  path.join(".local", "share", "fnm"),
  path.join(".local", "share", "pnpm"),
  path.join(".local", "share", "mise"),
  path.join(".local", "share", "deepseek-harness"),
  ".nvm",
  ".volta",
  ".asdf",
  ".pyenv",
  ".rbenv",
  ".npm-global",
  "go",
  "bin",
] as const;

const SANDBOX_SYSTEM_ROOTS = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/etc",
  "/System",
] as const;

const SANDBOX_SENSITIVE_NAMES = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  ".config",
  ".netrc",
  ".git-credentials",
  ".env",
]);

function isExistingDirectory(dirPath: string): boolean {
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isSameOrInside(candidate: string, parent: string): boolean {
  if (!parent) return false;
  const normCandidate = path.resolve(candidate);
  const normParent = path.resolve(parent);
  if (normParent === path.parse(normParent).root) {
    return normCandidate === normParent;
  }
  return (
    normCandidate === normParent ||
    normCandidate.startsWith(`${normParent}${path.sep}`)
  );
}

function isSensitiveSandboxDir(resolved: string, normRealHome: string): boolean {
  const base = path.basename(resolved);
  if (SANDBOX_SENSITIVE_NAMES.has(base)) {
    return true;
  }
  if (normRealHome) {
    for (const sensitive of SANDBOX_SENSITIVE_NAMES) {
      if (isSameOrInside(resolved, path.join(normRealHome, sensitive))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Collects existing user toolchain directories (under `realHome` and on `pathEnv`)
 * that Antigravity's terminal sandbox hides when `HOME` points at `shadowHome`.
 * System roots already mounted by the sandbox, `realHome` itself, `shadowHome`,
 * `spacesDir`, and sensitive credential/config directories are excluded, and
 * nested child directories are collapsed into their parent root.
 */
export function collectAntigravitySandboxToolDirs(
  realHome: string,
  pathEnv?: string,
  shadowHome?: string,
  spacesDir?: string,
): string[] {
  const trimmedRealHome = realHome.trim();
  const normRealHome =
    trimmedRealHome && path.isAbsolute(trimmedRealHome)
      ? path.resolve(trimmedRealHome)
      : "";
  const normShadowHome =
    shadowHome?.trim() && path.isAbsolute(shadowHome.trim())
      ? path.resolve(shadowHome.trim())
      : "";
  const normSpacesDir =
    spacesDir?.trim() && path.isAbsolute(spacesDir.trim())
      ? path.resolve(spacesDir.trim())
      : "";

  const candidates = new Set<string>();
  const tryAdd = (rawDir: string, filterSystemRoots: boolean): void => {
    const trimmed = rawDir.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) return;
    const resolved = path.resolve(trimmed);
    const fsRoot = path.parse(resolved).root;
    if (resolved === fsRoot) return;
    if (normRealHome) {
      if (resolved === normRealHome) return;
      if (normRealHome.startsWith(`${resolved}${path.sep}`)) return;
    }
    if (normShadowHome && isSameOrInside(resolved, normShadowHome)) return;
    if (normSpacesDir && isSameOrInside(resolved, normSpacesDir)) return;
    if (isSensitiveSandboxDir(resolved, normRealHome)) return;
    if (
      filterSystemRoots &&
      SANDBOX_SYSTEM_ROOTS.some((root) => isSameOrInside(resolved, root))
    ) {
      return;
    }
    if (isExistingDirectory(resolved)) {
      candidates.add(resolved);
    }
  };

  if (normRealHome) {
    for (const rel of SANDBOX_TOOLCHAIN_HOME_RELS) {
      tryAdd(path.join(normRealHome, rel), false);
    }
  }

  if (pathEnv) {
    for (const entry of pathEnv.split(path.delimiter)) {
      tryAdd(entry, true);
    }
  }

  const sorted = Array.from(candidates).sort(
    (a, b) => a.length - b.length || a.localeCompare(b),
  );
  const collapsed: string[] = [];
  for (const dir of sorted) {
    if (collapsed.some((parent) => isSameOrInside(dir, parent))) {
      continue;
    }
    collapsed.push(dir);
  }
  return collapsed;
}

/**
 * Ensures `<shadowHome>/.gemini/antigravity-cli/settings.json` includes
 * read-only `read_file(<dir>)` sandbox permissions for user toolchain roots
 * without clobbering existing settings, permissions, or `permissions.deny`.
 */
export function ensureAntigravitySandboxToolPaths(
  shadowHome: string,
  realHome: string,
  opts?: { pathEnv?: string; spacesDir?: string },
): string[] {
  const settingsPath = path.join(shadowHome, ".gemini", "antigravity-cli", "settings.json");
  let settings: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return [];
      }
      settings = parsed as Record<string, unknown>;
    } catch {
      return [];
    }
  }

  let permissions: Record<string, unknown>;
  if (settings.permissions === undefined) {
    permissions = {};
    settings.permissions = permissions;
  } else if (
    settings.permissions &&
    typeof settings.permissions === "object" &&
    !Array.isArray(settings.permissions)
  ) {
    permissions = settings.permissions as Record<string, unknown>;
  } else {
    return [];
  }

  let allow: unknown[];
  if (permissions.allow === undefined) {
    allow = [];
    permissions.allow = allow;
  } else if (Array.isArray(permissions.allow)) {
    allow = permissions.allow;
  } else {
    return [];
  }

  const existingAllow = new Set(
    allow.filter((entry): entry is string => typeof entry === "string"),
  );
  const existingDeny = new Set(
    Array.isArray(permissions.deny)
      ? permissions.deny.filter((entry): entry is string => typeof entry === "string")
      : [],
  );

  const toolDirs = collectAntigravitySandboxToolDirs(
    realHome,
    opts?.pathEnv,
    shadowHome,
    opts?.spacesDir,
  );
  const added: string[] = [];
  for (const dir of toolDirs) {
    const rule = `read_file(${dir})`;
    if (!existingAllow.has(rule) && !existingDeny.has(rule)) {
      allow.push(rule);
      existingAllow.add(rule);
      added.push(rule);
    }
  }

  if (added.length === 0) {
    return [];
  }

  const dir = path.dirname(settingsPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.settings.json.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(settings, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmpPath, settingsPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }

  return added;
}

function parseWorkspaceUriToPath(uri: string): string | undefined {
  const trimmed = uri.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      const stripped = trimmed.slice("file://".length);
      try {
        return decodeURIComponent(stripped);
      } catch {
        return stripped;
      }
    }
  }
  if (path.isAbsolute(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function parseWorkspaceUrisCwd(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === "string") {
            const resolved = parseWorkspaceUriToPath(item);
            if (resolved) return resolved;
          }
        }
      }
    } catch {
      // Fall through to plain-string parsing.
    }
  }

  for (const part of trimmed.split(/[\n,]/)) {
    const resolved = parseWorkspaceUriToPath(part);
    if (resolved) return resolved;
  }
  return undefined;
}

function nonEmptyString(val: unknown): string {
  return typeof val === "string" ? val.trim() : "";
}

function nonNegativeInt(val: unknown): number {
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
    return Math.trunc(val);
  }
  if (typeof val === "string" && val.trim()) {
    const n = Number(val);
    if (Number.isFinite(n) && n >= 0) {
      return Math.trunc(n);
    }
  }
  return 0;
}

function isTruthyFlag(val: unknown): boolean {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase();
    return lower === "1" || lower === "true" || lower === "yes";
  }
  return false;
}

export function antigravitySummaryDbPath(homeDir: string): string {
  return path.join(homeDir, ".gemini", "antigravity-cli", "conversation_summaries.db");
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function resolveAntigravityTranscriptPath(sourcePath: string): string | null {
  const trimmed = sourcePath.trim();
  if (!trimmed || trimmed.toLowerCase().endsWith(".db")) {
    return null;
  }
  let st;
  try {
    st = statSync(trimmed);
  } catch {
    return null;
  }
  if (st.isFile()) {
    return trimmed;
  }
  if (!st.isDirectory()) {
    return null;
  }
  const candidates = [
    path.join(trimmed, ".system_generated", "logs", "transcript_full.jsonl"),
    path.join(trimmed, ".system_generated", "logs", "transcript.jsonl"),
    path.join(trimmed, "transcript_full.jsonl"),
    path.join(trimmed, "transcript.jsonl"),
  ];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Candidate does not exist.
    }
  }
  return null;
}

function extractAntigravityLogText(val: unknown): string {
  if (typeof val === "string") {
    return val.trim();
  }
  if (Array.isArray(val)) {
    const parts: string[] = [];
    for (const item of val) {
      if (typeof item === "string") {
        const s = item.trim();
        if (s) parts.push(s);
        continue;
      }
      if (!isPlainObject(item)) continue;
      if (item.thought === true) continue;
      const itemType = nonEmptyString(item.type).toLowerCase();
      if (
        itemType === "thinking" ||
        itemType === "thought" ||
        itemType === "tool_use" ||
        itemType === "tool_result" ||
        itemType === "tool_call" ||
        itemType === "function_call" ||
        itemType === "function_response" ||
        "functionCall" in item ||
        "functionResponse" in item
      ) {
        continue;
      }
      const text =
        typeof item.text === "string"
          ? item.text.trim()
          : typeof item.content === "string"
            ? item.content.trim()
            : "";
      if (text) parts.push(text);
    }
    return parts.join("\n").trim();
  }
  if (isPlainObject(val)) {
    if (typeof val.text === "string") {
      return val.text.trim();
    }
    if (Array.isArray(val.parts)) {
      return extractAntigravityLogText(val.parts);
    }
    if (val.content !== undefined) {
      return extractAntigravityLogText(val.content);
    }
  }
  return "";
}

function parseAntigravityLogLine(line: string): ParsedLogMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) {
    return null;
  }

  const msg = isPlainObject(parsed.message) ? parsed.message : undefined;
  const source = nonEmptyString(parsed.source).toUpperCase();
  const entryType = nonEmptyString(parsed.type).toUpperCase();
  const rawRole = (
    nonEmptyString(parsed.role) || nonEmptyString(msg?.role)
  ).toLowerCase();

  if (
    source === "SYSTEM" ||
    entryType === "SYSTEM" ||
    entryType === "SYSTEM_MESSAGE" ||
    entryType === "EPHEMERAL_MESSAGE" ||
    rawRole === "system" ||
    rawRole === "tool" ||
    rawRole === "toolresult"
  ) {
    return null;
  }

  // Tool output blobs in Antigravity transcripts are logged as MODEL + GENERIC.
  if (source === "MODEL" && entryType === "GENERIC") {
    return null;
  }

  let role: "user" | "assistant" | null = null;
  if (
    source === "USER_EXPLICIT" ||
    source === "USER" ||
    entryType === "USER_INPUT" ||
    rawRole === "user" ||
    rawRole === "human"
  ) {
    role = "user";
  } else if (
    source === "MODEL" ||
    entryType === "PLANNER_RESPONSE" ||
    entryType === "MODEL_RESPONSE" ||
    rawRole === "assistant" ||
    rawRole === "model" ||
    rawRole === "ai"
  ) {
    role = "assistant";
  }

  if (!role) {
    return null;
  }

  const rawText = extractAntigravityLogText(
    parsed.content ??
      parsed.parts ??
      parsed.text ??
      msg?.content ??
      msg?.parts ??
      msg?.text,
  );
  const text =
    role === "user" ? extractAntigravityUserRequest(rawText) : rawText;
  if (!text) {
    return null;
  }

  const tsMs = normalizeEpochMs(
    parsed.created_at ??
      parsed.timestamp ??
      parsed.ts ??
      msg?.created_at ??
      msg?.timestamp ??
      msg?.ts,
  );
  const model =
    role === "assistant"
      ? nonEmptyString(parsed.model) || nonEmptyString(msg?.model) || undefined
      : undefined;

  return {
    role,
    text,
    ...(tsMs > 0 ? { timestampMs: tsMs } : {}),
    ...(model ? { model } : {}),
  };
}

const ANTIGRAVITY_NON_PROMPT_SCREEN_MARKERS = [
  "choose your color scheme:",
  "terms of service & data use",
  "do you trust the contents of this project?",
  "welcome to the antigravity cli.",
] as const;

const ANTIGRAVITY_MENU_FOOTER_MARKERS = [
  "↑/↓ navigate",
  "↑↓ navigate",
  "tab amend",
  "esc skip",
] as const;

function isInsideAntigravityComposerBox(lines: readonly string[], idx: number): boolean {
  if (idx <= 0 || !isHorizontalRule(lines[idx - 1]!)) {
    return false;
  }
  for (let j = idx + 1; j < lines.length && j <= idx + 6; j += 1) {
    const trimmed = lines[j]!.trim();
    const lower = trimmed.toLowerCase();
    if (lower.includes("esc to cancel") && trimmed.startsWith("─")) {
      return true;
    }
    if (isHorizontalRule(lines[j]!)) {
      if (j === idx + 1) {
        return true;
      }
      for (let k = j + 1; k < lines.length && k <= j + 2; k += 1) {
        const nextTrim = lines[k]!.trim();
        if (nextTrim === "") {
          continue;
        }
        const nextLower = nextTrim.toLowerCase();
        return nextLower.includes("? for shortcuts") || nextLower.includes("esc to cancel");
      }
      return false;
    }
    if (
      trimmed === "" ||
      trimmed.startsWith("●") ||
      trimmed.startsWith("▸") ||
      trimmed.startsWith("◆") ||
      trimmed.startsWith("•") ||
      trimmed.startsWith("⎿") ||
      trimmed.startsWith(">") ||
      /^[\u2801-\u28FF]/.test(trimmed)
    ) {
      return false;
    }
  }
  return false;
}

/**
 * Parses Antigravity CLI viewports (`> <prompt>` with up to 3 indented
 * continuation lines), ignoring onboarding/trust/selection menus and composer drafts.
 */
export function extractAntigravityViewportTitle(viewport: string): string {
  const lowerViewport = viewport.toLowerCase();
  for (const marker of ANTIGRAVITY_NON_PROMPT_SCREEN_MARKERS) {
    if (lowerViewport.includes(marker)) {
      return "";
    }
  }

  const lines = splitLines(viewport);
  const bottomLower = bottomNonEmptyLines(viewport, 3).toLowerCase();
  const hasMenuFooter = ANTIGRAVITY_MENU_FOOTER_MARKERS.some((m) =>
    bottomLower.includes(m),
  );

  let found = "";
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line.startsWith(">")) {
      continue;
    }
    if (isInsideAntigravityComposerBox(lines, i)) {
      continue;
    }
    const rest = line.slice(1).trim();
    if (
      rest === "" ||
      rest.startsWith("Auto mode:") ||
      rest.includes(" Default ") ||
      rest.startsWith("[x]") ||
      rest.startsWith("[ ]") ||
      rest.startsWith("[✓]")
    ) {
      continue;
    }
    if (hasMenuFooter && i >= Math.max(0, lines.length - 12)) {
      continue;
    }
    const parts = [rest];
    for (let j = i + 1; j < lines.length && j <= i + 3; j += 1) {
      const nextRaw = lines[j]!;
      const nextTrim = nextRaw.trim();
      if (
        nextTrim === "" ||
        isHorizontalRule(nextTrim) ||
        nextTrim.startsWith("●") ||
        nextTrim.startsWith("▸") ||
        nextTrim.startsWith("◆") ||
        nextTrim.startsWith("•") ||
        nextTrim.startsWith("⎿") ||
        nextTrim.startsWith(">")
      ) {
        break;
      }
      if (nextRaw.startsWith("  ")) {
        parts.push(nextTrim);
      } else {
        break;
      }
    }
    const cleaned = cleanViewportTitle(parts.join(" "));
    if (cleaned !== "") {
      found = cleaned;
    }
  }
  return found;
}

/**
 * Reports whether `viewport` is a fresh/cleared Antigravity CLI welcome screen
 * with no submitted user prompt yet.
 */
export function isAntigravityFreshIdleViewport(viewport: string): boolean {
  return (
    viewport.toLowerCase().includes("antigravity cli") &&
    extractAntigravityViewportTitle(viewport) === ""
  );
}

/**
 * Unified `HarnessPlugin` implementation for Google Antigravity CLI (`antigravity` / `agy`).
 */
export class AntigravityPlugin implements HarnessPlugin {
  readonly spec: HarnessPluginSpec = ANTIGRAVITY_PLUGIN_SPEC;

  private readonly homeDir?: string;
  private readonly spacesDir?: string;
  private readonly procReader: AntigravityProcReader;

  constructor(options: AntigravityPluginOptions = {}) {
    this.homeDir = options.homeDir;
    this.spacesDir = options.spacesDir;
    this.procReader = options.procReader ?? createLinuxProcReader();
  }

  resumeArgs(sessionId: string): string[] {
    return buildStandardResumeArgs(this.spec, sessionId);
  }

  extractViewportTitle(viewport: string): string {
    return extractAntigravityViewportTitle(viewport);
  }

  isFreshIdleViewport(viewport: string): boolean {
    return isAntigravityFreshIdleViewport(viewport);
  }

  /**
   * BFS over descendant PIDs (depth <= 6) via `/proc/<pid>/task/*\/children`,
   * reading `/proc/<pid>/fd/*` symlinks for:
   * 1. `antigravity-cli/conversations/<id>.db{,-wal,-shm}` (preferred)
   * 2. `antigravity-cli/presence/<id>.lock` (fallback)
   */
  discoverLiveSessionId(pid: number): string {
    if (!Number.isInteger(pid) || pid <= 0) {
      return "";
    }

    const visited = new Set<number>([pid]);
    const queue: Array<{ pid: number; depth: number }> = [{ pid, depth: 0 }];
    let fallbackLockId = "";

    while (queue.length > 0) {
      const current = queue.shift()!;

      for (const target of this.procReader.listFdTargets(current.pid)) {
        const match = matchAntigravityFdTarget(target);
        if (!match) continue;
        if (match.kind === "db") {
          return match.sessionId;
        }
        if (!fallbackLockId) {
          fallbackLockId = match.sessionId;
        }
      }

      if (current.depth >= MAX_PROC_BFS_DEPTH) {
        continue;
      }

      for (const child of this.procReader.listChildren(current.pid)) {
        if (Number.isInteger(child) && child > 0 && !visited.has(child)) {
          visited.add(child);
          queue.push({ pid: child, depth: current.depth + 1 });
        }
      }
    }

    return fallbackLockId;
  }

  storePaths(homeDir: string): string[] {
    return [antigravitySummaryDbPath(homeDir)];
  }

  listConversations(opts: ConversationListOptions): ConversationRecord[] {
    const dbPath = antigravitySummaryDbPath(opts.homeDir);
    const rows = withReadOnlySqlite(dbPath, (db) => {
      if (!sqliteTableExists(db, "conversation_summaries")) {
        return [] as Record<string, unknown>[];
      }
      return db
        .query<Record<string, unknown>, []>("SELECT * FROM conversation_summaries")
        .all();
    });

    if (!rows || rows.length === 0) {
      return [];
    }

    const records: ConversationRecord[] = [];
    for (const row of rows) {
      const parentId = nonEmptyString(row.parent_conversation_id);
      if (parentId !== "") {
        continue;
      }

      const archived = isTruthyFlag(row.archived ?? row.is_archived);
      if (archived && !opts.includeArchived) {
        continue;
      }

      const id =
        nonEmptyString(row.conversation_id) ||
        nonEmptyString(row.id);
      if (!id) {
        continue;
      }

      const title =
        nonEmptyString(row.title) ||
        nonEmptyString(row.summary) ||
        undefined;
      const preview = nonEmptyString(row.preview) || undefined;
      const cwd =
        parseWorkspaceUrisCwd(row.workspace_uris) ||
        nonEmptyString(row.cwd) ||
        undefined;
      const model = nonEmptyString(row.model) || undefined;

      const createdAtMs = normalizeEpochMs(
        row.created_at_ms ?? row.created_at ?? row.created_time ?? row.createdAt,
      );
      const updatedAtMs =
        normalizeEpochMs(
          row.updated_at_ms ??
            row.updated_at ??
            row.last_modified_time ??
            row.updatedAt,
        ) || createdAtMs;
      const messageCount = nonNegativeInt(
        row.message_count ?? row.step_count ?? row.turn_count,
      );

      records.push({
        id,
        agent: this.spec.id,
        app: this.spec.displayApp,
        ...(opts.profile ? { profile: opts.profile } : {}),
        ...(cwd ? { cwd } : {}),
        ...(title ? { title } : {}),
        ...(preview ? { firstMessage: preview } : {}),
        ...(model ? { model } : {}),
        sourcePath: dbPath,
        resumeTarget: id,
        createdAtMs,
        updatedAtMs,
        messageCount,
        ...(archived ? { archived: true } : {}),
      });
    }

    records.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return records;
  }

  parseLog(sourcePath: string): ParsedLogMessage[] {
    const transcriptPath = resolveAntigravityTranscriptPath(sourcePath);
    if (!transcriptPath) {
      return [];
    }

    let raw: string;
    try {
      raw = readFileSync(transcriptPath, "utf8");
    } catch {
      return [];
    }

    const messages: ParsedLogMessage[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = parseAntigravityLogLine(trimmed);
      if (parsed) {
        messages.push(parsed);
      }
    }
    return messages;
  }

  resolveVendorSession: VendorSessionLookup = (
    _agent: string,
    cwd: string,
    profile: string,
    title: string,
    exclude: ReadonlySet<string>,
  ) => {
    const baseHome = realHomeDir(this.homeDir ?? os.homedir());
    const spacesDir = this.spacesDir ?? defaultSpacesDir(baseHome);

    let targetHome = baseHome;
    if (profile.trim()) {
      const loaded = loadProfileConfig(this.spec.id, profile, {
        homeDir: baseHome,
        spacesDir,
      });
      if (loaded?.shadowHomePath) {
        targetHome = loaded.shadowHomePath;
      } else if (loaded?.homePath) {
        targetHome = loaded.homePath;
      }
    }

    const dbPath = antigravitySummaryDbPath(targetHome);
    if (!existsSync(dbPath)) {
      return { sessionId: "", storeAvailable: false };
    }

    const records = this.listConversations({
      homeDir: targetHome,
      profile: profile.trim() || undefined,
      includeArchived: false,
    });

    const normCwd = cwd.trim() ? path.resolve(cwd) : "";
    const normTitle = title.trim().toLowerCase();

    const matching = records
      .filter((r) => !exclude.has(r.id))
      .filter((r) => !normCwd || !r.cwd || path.resolve(r.cwd) === normCwd)
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);

    if (normTitle) {
      const exact = matching.find(
        (r) => r.title && r.title.trim().toLowerCase() === normTitle,
      );
      if (exact) {
        return { sessionId: exact.id, storeAvailable: true };
      }
    }

    return {
      sessionId: matching[0]?.id ?? "",
      storeAvailable: true,
    };
  };

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    const reqEnv = req.env ?? process.env;
    const baseHome = realHomeDir(req.homeDir ?? this.homeDir ?? os.homedir());
    const spacesDir =
      req.spacesDir ?? this.spacesDir ?? defaultSpacesDir(baseHome, reqEnv);

    const userConfig = loadSpacesConfig({
      homeDir: baseHome,
      spacesDir,
      env: reqEnv,
    });
    const defaultRouter = userConfig.profiles.defaultRouter ?? true;

    const { profile } = loadEffectiveProfileConfig(
      this.spec.id,
      req.profile,
      {
        homeDir: baseHome,
        spacesDir,
        defaultRouter,
      },
    );
    if (profile && !profile.enabled) {
      throw new Error(`profile disabled for ${this.spec.id}: ${req.profile || "default"}`);
    }

    const routerEnabled =
      req.noRouter === true ? false : profile ? profile.router : defaultRouter;

    const effectiveHome = effectiveProfileHomePath(
      this.spec.id,
      profile,
      baseHome,
      reqEnv,
      this.spec.profileLayout?.sharedHomeRel,
    );
    let shadowHome: string | undefined;
    if (profile?.shadowHomePath) {
      shadowHome = profile.shadowHomePath;
    } else if (effectiveHome) {
      shadowHome = effectiveHome;
    } else if (profile && !routerEnabled) {
      // Antigravity profiles without an explicit shadowHomePath still isolate
      // into profiles/antigravity/<name>/home.
      shadowHome = path.join(spacesDir, "profiles", "antigravity", profile.name, "home");
    } else if (routerEnabled) {
      shadowHome = path.join(spacesDir, "profiles", "antigravity", "router", "home");
    }

    const binaryRaw = profile?.binaryPath || DEFAULT_ANTIGRAVITY_BINARY;
    const binary = expandTilde(binaryRaw, baseHome);

    const argv: string[] = [binary];
    if (profile?.prependArgs?.length) {
      argv.push(...profile.prependArgs);
    }

    if (req.accessLevel && ANTIGRAVITY_ACCESS_ARGS[req.accessLevel].length > 0) {
      argv.push(...ANTIGRAVITY_ACCESS_ARGS[req.accessLevel]);
    }

    if (req.model?.trim()) {
      argv.push("--model", req.model.trim());
    }

    if (req.sessionId?.trim()) {
      argv.push(...this.resumeArgs(req.sessionId));
    }

    if (req.extraArgs?.length) {
      argv.push(...req.extraArgs);
    }

    const env: Record<string, string> = {};
    const unsetEnv: string[] = ["HARNESS_AGENT", "HARNESS_PROFILE"];
    const explicitProfile = (req.profile ?? "").trim();
    if (explicitProfile && explicitProfile !== "default") {
      env.HARNESS_PROFILE = explicitProfile;
    }

    if (routerEnabled) {
      const explicitHome = req.homeDir ?? this.homeDir;
      const routerEnvInput =
        explicitHome && !req.env?.HOME ? { ...reqEnv, HOME: baseHome } : reqEnv;
      const xdgConfigHome =
        explicitHome && !req.env?.XDG_CONFIG_HOME
          ? path.join(baseHome, ".config")
          : undefined;
      const router = loadRouterConfig({
        env: routerEnvInput,
        xdgConfigHome,
        ...(userConfig.profiles.routerEnvFile
          ? { routerEnvFile: userConfig.profiles.routerEnvFile }
          : {}),
      });

      env.GOOGLE_GEMINI_BASE_URL = router.url;
      env.GEMINI_API_KEY = router.apiKey;

      if (!hasFlag(argv.slice(1), ["--model"])) {
        const configuredModel = readAntigravitySettingsModel(shadowHome, baseHome);
        argv.push("--model", configuredModel ?? DEFAULT_ROUTER_MODEL);
      }

      if (!hasFlag(argv.slice(1), ["--settings", "-settings"])) {
        argv.push("--settings", DEFAULT_ROUTER_SETTINGS_JSON);
      }
    } else {
      unsetEnv.push("GOOGLE_GEMINI_BASE_URL");
    }

    if (profile?.env) {
      Object.assign(env, profile.env);
    }

    if (shadowHome) {
      const geminiDir = path.join(shadowHome, ".gemini");
      const scopeHash = createHash("sha256")
        .update(shadowHome)
        .digest("hex")
        .slice(0, 6);
      const realXdg = resolveRealXdgPaths(baseHome, reqEnv, spacesDir);
      const realDBus = resolveRealDBusAddress(reqEnv);
      const restoreScriptDir = path.join(geminiDir, "antigravity-cli", "scratch");
      const restoreScript = resolveRestoreEnvScriptPath(restoreScriptDir);

      // Apply the credential-store boundary after profile.env overrides so the
      // profile cannot reconnect to a desktop keyring or another provider's home.
      env.HOME = shadowHome;
      env.XDG_CONFIG_HOME = path.join(shadowHome, ".config");
      env.XDG_DATA_HOME = path.join(shadowHome, ".local", "share");
      env.XDG_STATE_HOME = path.join(shadowHome, ".local", "state");
      env.XDG_CACHE_HOME = path.join(shadowHome, ".cache");
      env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
      env.GEMINI_HOME = geminiDir;
      env.DBUS_SESSION_BUS_ADDRESS = "disabled:";
      env.ANTIGRAVITY_CREDENTIAL_SCOPE = `harness-profile-${scopeHash}`;

      // Record real user HOME, XDG_*, and D-Bus so child bash shells spawned by
      // agy source BASH_ENV and regain access to tools such as gh, git, and ssh.
      env.HARNESS_REAL_HOME = baseHome;
      env.HARNESS_REAL_XDG_CONFIG_HOME = realXdg.configHome;
      env.HARNESS_REAL_XDG_DATA_HOME = realXdg.dataHome;
      env.HARNESS_REAL_XDG_STATE_HOME = realXdg.stateHome;
      env.HARNESS_REAL_XDG_CACHE_HOME = realXdg.cacheHome;
      if (realDBus) {
        env.HARNESS_REAL_DBUS_SESSION_BUS_ADDRESS = realDBus;
      }

      const prevBashEnv = (profile?.env?.BASH_ENV ?? reqEnv.BASH_ENV ?? "").trim();
      if (
        prevBashEnv &&
        prevBashEnv !== restoreScript &&
        path.basename(prevBashEnv) !== RESTORE_ENV_SCRIPT_NAME
      ) {
        env.HARNESS_PREV_BASH_ENV = prevBashEnv;
      } else if (reqEnv.HARNESS_PREV_BASH_ENV?.trim()) {
        env.HARNESS_PREV_BASH_ENV = reqEnv.HARNESS_PREV_BASH_ENV.trim();
      }
      env.BASH_ENV = restoreScript;

      delete env.ANTIGRAVITY_APP_DATA_DIR;
      delete env.ANTIGRAVITY_CONFIG_REL_DIR;
      unsetEnv.push(...SHADOW_UNSET_ENV);
    }

    return {
      argv,
      env,
      unsetEnv: Array.from(new Set(unsetEnv)).filter((k) => !Object.hasOwn(env, k)),
      cwd: req.cwd,
      ...(shadowHome ? { shadowHome } : {}),
      ...(profile?.overlay !== undefined ? { overlay: profile.overlay } : {}),
      ...(profile?.isolationMode ? { isolationMode: profile.isolationMode } : {}),
    };
  }

  prepareProfileHome(ctx: ProfilePrepareContext): void {
    let overlayErr: unknown;
    try {
      prepareStandardProfileHome(this.spec, ctx);
    } catch (err) {
      overlayErr = err;
    }

    const bashEnv = ctx.launch.env.BASH_ENV;
    if (bashEnv && path.basename(bashEnv) === RESTORE_ENV_SCRIPT_NAME) {
      ctx.launch.env.BASH_ENV = ensureRestoreEnvScript(path.dirname(bashEnv));
    }

    if (ctx.launch.shadowHome && ctx.realHome) {
      try {
        ensureAntigravitySandboxToolPaths(ctx.launch.shadowHome, ctx.realHome, {
          pathEnv: ctx.launch.env.PATH ?? ctx.env.PATH,
          spacesDir: ctx.spacesDir,
        });
      } catch {
        // Best-effort sandbox read_file allowance in profile settings.json.
      }
    }

    if (overlayErr !== undefined) {
      throw overlayErr;
    }
  }

  startHeadless(_req: HeadlessStartRequest): HeadlessSession {
    throw new HeadlessUnsupportedError("antigravity");
  }

  readDelta(
    sessionId: string,
    _cwd: string,
    cursor?: DeltaCursor,
    _configDir?: string,
  ): DeltaReadResult {
    return createEmptyDelta(sessionId, cursor);
  }

  stopAndFlush(opts: StopAndFlushOptions): Promise<DeltaReadResult | null> {
    return runStandardStopAndFlush(this, opts);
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
      path.join(home, ".gemini", "antigravity-cli", "brain"),
    ];
    if (opts.isRealHome) {
      const agyHome = (
        opts.env?.ANTIGRAVITY_HOME ??
        process.env.ANTIGRAVITY_HOME ??
        ""
      ).trim();
      if (agyHome) {
        rawRoots.push(path.join(expandTilde(agyHome, home), "brain"));
      }
    }

    const roots = Array.from(new Set(rawRoots.map((r) => path.resolve(r))));
    const seenDedupe = new Set<string>();
    const all: UsageRecordInput[] = [];

    for (const root of roots) {
      if (opts.signal?.aborted) {
        return all;
      }
      let entries;
      try {
        entries = readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (opts.signal?.aborted) {
          return all;
        }
        if (!entry.isDirectory()) {
          continue;
        }
        const sessionId = entry.name;
        const logsDir = path.join(root, sessionId, ".system_generated", "logs");
        let transcriptPath = path.join(logsDir, "transcript.jsonl");
        if (!isSafeRegularFile(transcriptPath)) {
          transcriptPath = path.join(logsDir, "transcript_full.jsonl");
          if (!isSafeRegularFile(transcriptPath)) {
            continue;
          }
        }

        const scanned = scanJsonlFileIncremental<AntigravityUsageScanState>({
          filePath: transcriptPath,
          provider: "antigravity",
          sinceMs: opts.sinceMs,
          cache: opts.cache,
          initialState: () => ({
            currentUserMessage: "",
            currentModel: ANTIGRAVITY_DEFAULT_USAGE_MODEL,
            currentProjectPath: "",
            toolOutputsLen: 0,
          }),
          parseLine: (line, state, emit) => {
            const rec = parseAntigravityUsageLine(
              line,
              transcriptPath,
              sessionId,
              opts.profile,
              state,
            );
            if (rec) {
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
    const homeDir = resolveProfileHome(q);
    if (!homeDir) {
      return antigravityUnavailable(
        q,
        "unsupported",
        "Sign in with Google to see Antigravity limits.",
        nowMs,
      );
    }

    const realHome = q.realHomeDir.trim() || this.homeDir || realHomeDir();
    const binary = resolveAntigravityUsageBinary(q, realHome);
    if (!binary || (path.isAbsolute(binary) && !existsSync(binary))) {
      return antigravityUnavailable(
        q,
        "unsupported",
        "Antigravity CLI not found.",
        nowMs,
      );
    }

    const env = buildAntigravityUsageEnv(q, homeDir, realHome);
    let cliResult: AntigravityUsageCliResult;
    try {
      cliResult = await runAntigravityUsageCli(binary, homeDir, env, q.signal);
    } catch (err) {
      if (isEnoentError(err)) {
        return antigravityUnavailable(
          q,
          "unsupported",
          "Antigravity CLI not found.",
          nowMs,
        );
      }
      return antigravityUnavailable(
        q,
        "probe_failed",
        "Could not read Antigravity limits.",
        nowMs,
      );
    }

    if (cliResult.aborted || cliResult.timedOut) {
      return antigravityUnavailable(
        q,
        "probe_failed",
        "Could not read Antigravity limits.",
        nowMs,
      );
    }

    if (cliResult.exitCode !== 0) {
      if (/please sign in/i.test(cliResult.stderr)) {
        return antigravityUnavailable(
          q,
          "unsupported",
          "Sign in with Google to see Antigravity limits.",
          nowMs,
        );
      }
      if (/unexpected argument ["']?usage["']?/i.test(cliResult.stderr)) {
        return antigravityUnavailable(
          q,
          "unsupported",
          `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to see limits.`,
          nowMs,
        );
      }
      return antigravityUnavailable(
        q,
        "probe_failed",
        "Could not read Antigravity limits.",
        nowMs,
      );
    }

    const parsed = parseAntigravityUsageOutput(cliResult.stdout);
    if ("unavailable" in parsed) {
      return antigravityUnavailable(
        q,
        parsed.unavailable.reason,
        parsed.unavailable.message,
        nowMs,
      );
    }

    const windows = this.normalizeQuotaWindows(parsed.windows);
    const { email, credentialFingerprint } = readAntigravityTokenIdentity(homeDir);

    return {
      provider: "antigravity",
      profile: q.profile,
      ...(q.displayName ? { displayName: q.displayName } : {}),
      ...(email ? { email } : {}),
      source: "cli",
      observedAtMs: nowMs,
      ...(credentialFingerprint ? { credentialFingerprint } : {}),
      windows,
    };
  }

  normalizeQuotaWindows(windows: UsageLimitWindow[]): UsageLimitWindow[] {
    if (windows.length < 2) {
      return windows.slice();
    }
    return windows.slice().sort(compareAntigravityUsageWindows);
  }
}

const ANTIGRAVITY_DEFAULT_USAGE_MODEL = "gemini-3.7-flash";
const ANTIGRAVITY_MIN_INPUT_TOK = 100;
const ANTIGRAVITY_MIN_OUTPUT_TOK = 50;
const ANTIGRAVITY_SESSION_WINDOW_MINS = 300;
const ANTIGRAVITY_WEEKLY_WINDOW_MINS = 10080;
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";
const ANTIGRAVITY_USAGE_TIMEOUT_MS = 30_000;
const ANTIGRAVITY_USAGE_STDOUT_MAX_BYTES = 256 * 1024;
const ANTIGRAVITY_USAGE_STDERR_MAX_BYTES = 16 * 1024;

interface AntigravityUsageScanState {
  currentUserMessage: string;
  currentModel: string;
  currentProjectPath: string;
  toolOutputsLen: number;
}

interface AntigravityToolCallEntry {
  name?: string;
  args?: Record<string, unknown>;
}

interface AntigravityExplicitUsage {
  input_tokens?: number;
  prompt_tokens?: number;
  output_tokens?: number;
  completion_tokens?: number;
  cached_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  reasoning_tokens?: number;
  thinking_tokens?: number;
}

interface AntigravityTranscriptLine {
  source?: string;
  type?: string;
  created_at?: unknown;
  timestamp?: unknown;
  model?: string;
  content?: string;
  thinking?: string;
  tool_calls?: AntigravityToolCallEntry[];
  usage?: AntigravityExplicitUsage;
  cost_usd?: number;
}

function parseAntigravityUsageLine(
  line: string,
  filePath: string,
  sessionId: string,
  profile: string | undefined,
  state: AntigravityUsageScanState,
): UsageRecordInput | null {
  let entry: AntigravityTranscriptLine;
  try {
    entry = JSON.parse(line) as AntigravityTranscriptLine;
  } catch {
    return null;
  }
  if (!entry || typeof entry !== "object") {
    return null;
  }

  if (
    entry.source === "USER_EXPLICIT" ||
    entry.type === "USER_INPUT" ||
    entry.source === "USER"
  ) {
    if (typeof entry.content === "string" && entry.content !== "") {
      const detected = detectAntigravityModel(entry.content);
      if (detected) {
        state.currentModel = detected;
      }
      state.currentUserMessage = extractAntigravityUserRequest(entry.content);
      state.toolOutputsLen = 0;
    }
    return null;
  }

  if (entry.source === "MODEL" && entry.type === "GENERIC") {
    if (typeof entry.content === "string") {
      state.toolOutputsLen += entry.content.length;
    }
    return null;
  }

  const hasToolCalls =
    Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0;
  const hasThinking = typeof entry.thinking === "string" && entry.thinking !== "";
  const hasUsage = entry.usage != null && typeof entry.usage === "object";
  const isModelResponse =
    (entry.source === "MODEL" &&
      (entry.type === "PLANNER_RESPONSE" ||
        hasToolCalls ||
        hasThinking ||
        hasUsage)) ||
    hasUsage;
  if (!isModelResponse) {
    return null;
  }

  const tsMs = normalizeEpochMs(entry.created_at ?? entry.timestamp);
  if (tsMs <= 0) {
    return null;
  }

  const tools: string[] = [];
  if (Array.isArray(entry.tool_calls)) {
    for (const tc of entry.tool_calls) {
      const rawName = typeof tc?.name === "string" ? tc.name.trim() : "";
      if (!rawName) continue;
      tools.push(normalizeAntigravityTool(rawName));
      const cwd = extractAntigravityCwd(tc.args);
      if (cwd) {
        state.currentProjectPath = cwd;
      }
    }
  }

  const model =
    (typeof entry.model === "string" ? entry.model.trim() : "") ||
    state.currentModel ||
    ANTIGRAVITY_DEFAULT_USAGE_MODEL;
  const rateModel = antigravityRateModel(model);

  let uncachedInput = 0;
  let cachedInput = 0;
  let cacheCreation = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;

  if (hasUsage && entry.usage) {
    const u = entry.usage;
    uncachedInput = nonNegativeInt(u.input_tokens) || nonNegativeInt(u.prompt_tokens);
    outputTokens =
      nonNegativeInt(u.output_tokens) || nonNegativeInt(u.completion_tokens);
    cachedInput =
      nonNegativeInt(u.cached_input_tokens) ||
      nonNegativeInt(u.cache_read_input_tokens);
    cacheCreation = nonNegativeInt(u.cache_creation_input_tokens);
    reasoningTokens =
      nonNegativeInt(u.reasoning_tokens) || nonNegativeInt(u.thinking_tokens);
    if (reasoningTokens > outputTokens) {
      outputTokens += reasoningTokens;
    }
  }

  const totalTokens =
    uncachedInput + cachedInput + cacheCreation + outputTokens;
  if (totalTokens === 0) {
    const thinkingStr = typeof entry.thinking === "string" ? entry.thinking : "";
    const contentStr = typeof entry.content === "string" ? entry.content : "";
    reasoningTokens = Math.floor(thinkingStr.length / 4);
    let toolCallsLen = 0;
    if (hasToolCalls) {
      try {
        toolCallsLen = JSON.stringify(entry.tool_calls).length;
      } catch {
        toolCallsLen = 0;
      }
    }
    uncachedInput = Math.max(
      ANTIGRAVITY_MIN_INPUT_TOK,
      Math.floor((state.currentUserMessage.length + state.toolOutputsLen) / 4),
    );
    const contentOut = Math.max(
      ANTIGRAVITY_MIN_OUTPUT_TOK,
      Math.floor((contentStr.length + toolCallsLen) / 4),
    );
    outputTokens = contentOut + reasoningTokens;
  }

  state.toolOutputsLen = 0;

  const reportedCostUsd =
    typeof entry.cost_usd === "number" &&
    Number.isFinite(entry.cost_usd) &&
    entry.cost_usd >= 0
      ? entry.cost_usd
      : undefined;

  return {
    filePath,
    provider: "antigravity",
    ...(profile ? { profile } : {}),
    sessionId,
    ...(state.currentProjectPath ? { cwd: state.currentProjectPath } : {}),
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
    ...(tools.length > 0 ? { tools } : {}),
  };
}

function antigravityRateModel(model: string): string {
  const m = model.trim().toLowerCase();
  if (!m) return "";
  switch (m) {
    case "gemini-3-flash-agent":
    case "gemini-3-flash-agent-a":
    case "gemini-3-flash-agent-b":
    case "gemini-3-flash-a":
    case "gemini-3-flash-b":
      return "gemini-3.5-flash";
    case "gemini-3.7-flash-safety-le":
      return "gemini-3.7-flash";
    case "gemini-pro-orchestrator-neon":
      return "gemini-4-neon";
    case "gemini-pro-orchestrator-g1-pro":
      return "gemini-4-argon";
  }
  let base = m;
  for (const suffix of [
    "-extra-low",
    "-low",
    "-medium",
    "-high",
    "-tiered",
    "-control",
    "-thinking",
    "-agent",
    "-orchestrator",
  ]) {
    if (base.endsWith(suffix)) {
      base = base.slice(0, -suffix.length);
      break;
    }
  }
  if (base === "gemini-3-flash") {
    return "gemini-3-flash-preview";
  }
  return base;
}

function extractAntigravityUserRequest(raw: string): string {
  const startTag = "<USER_REQUEST>";
  const endTag = "</USER_REQUEST>";
  const start = raw.indexOf(startTag);
  if (start >= 0) {
    const after = raw.slice(start + startTag.length);
    const end = after.indexOf(endTag);
    if (end >= 0) {
      return after.slice(0, end).trim();
    }
  }
  return raw.trim();
}

function detectAntigravityModel(raw: string): string {
  const lower = raw.toLowerCase();
  if (
    lower.includes("gemini-3.7-flash") ||
    lower.includes("gemini 3.7 flash") ||
    lower.includes("3.7-flash")
  ) {
    return "gemini-3.7-flash";
  }
  if (
    lower.includes("gemini-2.5-pro") ||
    lower.includes("gemini 2.5 pro") ||
    lower.includes("2.5-pro")
  ) {
    return "gemini-2.5-pro";
  }
  if (
    lower.includes("gemini-2.5-flash") ||
    lower.includes("gemini 2.5 flash") ||
    lower.includes("2.5-flash")
  ) {
    return "gemini-2.5-flash";
  }
  return "";
}

function normalizeAntigravityTool(raw: string): string {
  switch (raw) {
    case "run_command":
      return "Bash";
    case "view_file":
    case "read_url_content":
    case "read_browser_page":
      return "Read";
    case "write_to_file":
    case "replace_file_content":
    case "notebook_edit":
      return "Edit";
    case "list_dir":
    case "find_by_name":
    case "grep_search":
    case "search_web":
      return "Glob";
    case "send_message":
      return "Agent";
    default:
      return raw;
  }
}

function extractAntigravityCwd(args?: Record<string, unknown>): string {
  if (!args || typeof args !== "object") {
    return "";
  }
  for (const key of ["Cwd", "cwd", "directory", "path"]) {
    const v = args[key];
    if (typeof v !== "string") continue;
    let s = v.trim();
    if (
      s.length >= 2 &&
      ((s.startsWith('"') && s.endsWith('"')) ||
        (s.startsWith("'") && s.endsWith("'")))
    ) {
      s = s.slice(1, -1).trim();
    }
    if (s) return s;
  }
  return "";
}

const ANTIGRAVITY_USAGE_REMOVED_ENV_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "GOOGLE_GEMINI_BASE_URL",
  "ANTIGRAVITY_APP_DATA_DIR",
  "ANTIGRAVITY_CONFIG_REL_DIR",
  "ANTIGRAVITY_HOME",
  "ANTIGRAVITY_GEMINI_DIR",
  "GEMINI_HOME",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
  "BASH_ENV",
]);

const ANTIGRAVITY_USAGE_WINDOWS: Record<
  string,
  { kind: "session" | "weekly"; label: string; mins: number }
> = {
  "5h": { kind: "session", label: "5-hour", mins: ANTIGRAVITY_SESSION_WINDOW_MINS },
  weekly: { kind: "weekly", label: "Weekly", mins: ANTIGRAVITY_WEEKLY_WINDOW_MINS },
};

const ANTIGRAVITY_WINDOW_KIND_ORDER: Record<string, number> = {
  session: 0,
  "5h": 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

function antigravityWindowGroup(window: Pick<UsageLimitWindow, "id" | "label">): {
  rank: number;
  key: string;
} {
  const separator = window.label.indexOf(" · ");
  const labelGroup =
    separator > 0 ? window.label.slice(0, separator).trim().toLowerCase() : null;
  const idPrefix = /^(.+)-[^-]+$/.exec(window.id)?.[1]?.toLowerCase() ?? null;
  const key =
    (labelGroup !== "antigravity" ? labelGroup : null) ??
    idPrefix ??
    window.id.toLowerCase();
  if (
    idPrefix === "gemini" ||
    idPrefix?.startsWith("gemini-") ||
    labelGroup?.startsWith("gemini")
  ) {
    return { rank: 0, key };
  }
  if (
    idPrefix === "3p" ||
    idPrefix?.startsWith("3p-") ||
    labelGroup?.includes("claude") ||
    labelGroup?.includes("gpt")
  ) {
    return { rank: 1, key };
  }
  return { rank: 2, key };
}

function compareAntigravityUsageWindows(
  left: Pick<UsageLimitWindow, "id" | "kind" | "label">,
  right: Pick<UsageLimitWindow, "id" | "kind" | "label">,
): number {
  const leftGroup = antigravityWindowGroup(left);
  const rightGroup = antigravityWindowGroup(right);
  const leftKind = ANTIGRAVITY_WINDOW_KIND_ORDER[left.kind.toLowerCase()] ?? 3;
  const rightKind = ANTIGRAVITY_WINDOW_KIND_ORDER[right.kind.toLowerCase()] ?? 3;
  return (
    leftGroup.rank - rightGroup.rank ||
    leftGroup.key.localeCompare(rightGroup.key) ||
    leftKind - rightKind ||
    left.id.localeCompare(right.id)
  );
}

function antigravityUnavailable(
  q: QuotaQuery,
  reason: LimitUnavailableReason,
  message: string,
  observedAtMs: number,
): ProviderUsageLimits {
  return {
    provider: "antigravity",
    profile: q.profile,
    ...(q.displayName ? { displayName: q.displayName } : {}),
    source: "cli",
    observedAtMs,
    windows: [],
    unavailable: { reason, message },
  };
}

function clampFraction(v: number): number {
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

interface AntigravityOAuthTokenFile {
  token?: {
    access_token?: string;
    refresh_token?: string;
    expiry?: string;
  };
  access_token?: string;
  refresh_token?: string;
  expiry?: string;
  client_id?: string;
  client_secret?: string;
  project_id?: string;
  id_token_email?: string;
  email?: string;
}

function readSafeJson<T>(
  filePath: string,
): { exists: boolean; data?: T; parseError?: boolean } {
  if (!isSafeRegularFile(filePath)) {
    return { exists: false };
  }
  try {
    const raw = readFileSync(filePath, "utf8");
    return { exists: true, data: JSON.parse(raw) as T };
  } catch {
    return { exists: true, parseError: true };
  }
}

function readAntigravityTokenIdentity(homeDir: string): {
  email?: string;
  credentialFingerprint?: string;
} {
  const tokenPath = path.join(
    homeDir,
    ".gemini",
    "antigravity-cli",
    "antigravity-oauth-token",
  );
  const res = readSafeJson<AntigravityOAuthTokenFile>(tokenPath);
  if (!res.exists || res.parseError || !res.data) {
    return {};
  }
  const email = (res.data.id_token_email ?? res.data.email ?? "").trim() || undefined;
  const secret = (
    res.data.token?.refresh_token ??
    res.data.refresh_token ??
    res.data.token?.access_token ??
    res.data.access_token ??
    ""
  ).trim();
  const credentialFingerprint = email
    ? sha256Fingerprint("antigravity", email.toLowerCase())
    : secret
      ? sha256Fingerprint("antigravity", secret)
      : undefined;
  return { email, credentialFingerprint };
}

function resolveAntigravityUsageBinary(
  q: QuotaQuery,
  realHome: string,
): string | null {
  if (q.binaryPath?.trim()) {
    return expandTilde(q.binaryPath.trim(), realHome);
  }
  const defaultBin = expandTilde(DEFAULT_ANTIGRAVITY_BINARY, realHome);
  if (existsSync(defaultBin)) {
    return defaultBin;
  }
  return Bun.which("agy") ?? null;
}

function resolveAntigravityCaBundle(
  env: Record<string, string>,
): string | undefined {
  if (process.platform !== "linux") return undefined;
  if (env.SSL_CERT_FILE !== undefined || env.SSL_CERT_DIR !== undefined) {
    return undefined;
  }
  for (const candidate of [
    env.NIX_SSL_CERT_FILE,
    "/etc/ssl/certs/ca-bundle.crt",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
  ]) {
    if (candidate && path.isAbsolute(candidate) && existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function buildAntigravityUsageEnv(
  q: QuotaQuery,
  homeDir: string,
  realHome: string,
): Record<string, string> {
  const mergedInput: Record<string, string | undefined> = {
    ...process.env,
    ...q.env,
  };
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(mergedInput)) {
    if (value === undefined) continue;
    if (ANTIGRAVITY_USAGE_REMOVED_ENV_KEYS.has(key.toUpperCase())) continue;
    env[key] = value;
  }

  // `agy usage` ignores GEMINI_HOME and reads `$HOME/.gemini/antigravity-cli/antigravity-oauth-token`.
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;

  if (!q.isDefault || path.resolve(homeDir) !== path.resolve(realHome)) {
    const scopeHash = createHash("sha256")
      .update(homeDir)
      .digest("hex")
      .slice(0, 6);
    env.XDG_CONFIG_HOME = path.join(homeDir, ".config");
    env.XDG_DATA_HOME = path.join(homeDir, ".local", "share");
    env.XDG_STATE_HOME = path.join(homeDir, ".local", "state");
    env.XDG_CACHE_HOME = path.join(homeDir, ".cache");
    env.DBUS_SESSION_BUS_ADDRESS = "disabled:";
    env.ANTIGRAVITY_CREDENTIAL_SCOPE = `harness-profile-${scopeHash}`;
  }

  env.SSH_CONNECTION = env.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0";
  env.AGY_ACP_FORCE_FILE_STORAGE = "1";
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";

  const caBundlePath = resolveAntigravityCaBundle(env);
  if (caBundlePath !== undefined) {
    env.SSL_CERT_FILE = caBundlePath;
  }

  return env;
}

function isEnoentError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "ENOENT") return true;
  const msg = (err as { message?: unknown }).message;
  return typeof msg === "string" && /\bENOENT\b|no such file/i.test(msg);
}

async function readStreamBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total < maxBytes) {
        const remaining = maxBytes - total;
        const slice =
          value.byteLength <= remaining ? value : value.subarray(0, remaining);
        chunks.push(slice);
        total += slice.byteLength;
      }
      // Continue draining remaining chunks so the child process never blocks on a full pipe.
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder("utf-8").decode(Buffer.concat(chunks, total));
}

interface AntigravityUsageCliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
}

async function runAntigravityUsageCli(
  binary: string,
  cwd: string,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<AntigravityUsageCliResult> {
  if (signal?.aborted) {
    return { stdout: "", stderr: "", exitCode: -1, timedOut: false, aborted: true };
  }

  const spawnCwd = existsSync(cwd) ? cwd : os.tmpdir();
  const proc = Bun.spawn([binary, "usage", "--json"], {
    cwd: spawnCwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  let aborted = false;

  const killChild = () => {
    try {
      proc.kill("SIGTERM");
    } catch {
      // Child may have already exited.
    }
  };

  const timer = setTimeout(() => {
    timedOut = true;
    killChild();
  }, ANTIGRAVITY_USAGE_TIMEOUT_MS);

  const onAbort = () => {
    aborted = true;
    killChild();
  };

  if (signal) {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readStreamBounded(proc.stdout, ANTIGRAVITY_USAGE_STDOUT_MAX_BYTES),
      readStreamBounded(proc.stderr, ANTIGRAVITY_USAGE_STDERR_MAX_BYTES),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode, timedOut, aborted };
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

interface AntigravityCliUsageBucket {
  id?: unknown;
  name?: unknown;
  window?: unknown;
  remaining_fraction?: unknown;
  reset_time?: unknown;
}

interface AntigravityCliUsageGroup {
  name?: unknown;
  buckets?: unknown;
}

interface AntigravityCliUsageOutput {
  status?: unknown;
  command?: {
    name?: unknown;
    data?: {
      groups?: unknown;
    };
  };
}

function parseAntigravityUsageOutput(
  stdout: string,
):
  | { windows: UsageLimitWindow[] }
  | { unavailable: { reason: LimitUnavailableReason; message: string } } {
  let decoded: unknown;
  try {
    decoded = JSON.parse(stdout.trim());
  } catch {
    return {
      unavailable: {
        reason: "probe_failed",
        message: "Could not read Antigravity limits.",
      },
    };
  }

  if (!isPlainObject(decoded)) {
    return {
      unavailable: {
        reason: "probe_failed",
        message: "Could not read Antigravity limits.",
      },
    };
  }

  const output = decoded as AntigravityCliUsageOutput;
  if (
    output.status !== "SUCCESS" ||
    !isPlainObject(output.command) ||
    output.command.name !== "usage" ||
    !isPlainObject(output.command.data) ||
    !Array.isArray(output.command.data.groups)
  ) {
    return {
      unavailable: {
        reason: "probe_failed",
        message: "Could not read Antigravity limits.",
      },
    };
  }

  const byId = new Map<string, UsageLimitWindow>();
  for (const rawGroup of output.command.data.groups) {
    if (!isPlainObject(rawGroup)) continue;
    const group = rawGroup as AntigravityCliUsageGroup;
    const groupName =
      (typeof group.name === "string" ? group.name.trim() : "") || "Antigravity";
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];

    for (const rawBucket of buckets) {
      if (!isPlainObject(rawBucket)) continue;
      const bucket = rawBucket as AntigravityCliUsageBucket;
      const id = typeof bucket.id === "string" ? bucket.id.trim() : "";
      const fraction = bucket.remaining_fraction;
      if (!id || typeof fraction !== "number" || !Number.isFinite(fraction)) {
        continue;
      }

      const windowKey = typeof bucket.window === "string" ? bucket.window : "";
      const mapped = ANTIGRAVITY_USAGE_WINDOWS[windowKey];
      const bucketName =
        (typeof bucket.name === "string" ? bucket.name.trim() : "") || "Quota";
      const label = `${groupName} · ${mapped?.label ?? bucketName}`;
      const resetsAtMs =
        typeof bucket.reset_time === "string"
          ? normalizeEpochMs(bucket.reset_time)
          : 0;

      const win: UsageLimitWindow = {
        id,
        kind: mapped?.kind ?? "other",
        label,
        used_percent: (1 - clampFraction(fraction)) * 100,
        ...(mapped ? { duration_mins: mapped.mins } : {}),
        ...(resetsAtMs > 0 ? { resets_at_ms: resetsAtMs } : {}),
      };

      const prev = byId.get(id);
      if (!prev || win.used_percent > prev.used_percent) {
        byId.set(id, win);
      }
    }
  }

  const windows = Array.from(byId.values());
  if (windows.length === 0) {
    return {
      unavailable: {
        reason: "probe_failed",
        message: "Antigravity did not return usable quota information.",
      },
    };
  }

  return { windows };
}
