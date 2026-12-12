import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { SPACES_CONFIG_DIR_NAME } from "@spaces/types";
import type {
  HarnessProfileConfig,
  ProfileIsolationMode,
  ProfileKind,
  SharedHomeRel,
} from "./types";

const SHADOW_MARKERS = ["/.spaces/"] as const;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_SUBST_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

export const DEFAULT_MODEL_ROUTER_URL = "http://127.0.0.1:4000";
export const DEFAULT_MODEL_ROUTER_API_KEY = "unused";

export interface RouterConfig {
  url: string;
  apiKey: string;
}

export interface LoadRouterConfigOptions {
  env?: Record<string, string | undefined>;
  xdgConfigHome?: string;
  routerEnvFile?: string;
}

export interface LoadProfileConfigOptions {
  homeDir?: string;
  spacesDir?: string;
  env?: Record<string, string | undefined>;
  defaultRouter?: boolean;
}

export const VALID_PROFILE_KINDS: ReadonlySet<ProfileKind> = new Set([
  "subscription",
  "api_key",
  "router",
  "custom",
]);

export const VALID_ISOLATION_MODES: ReadonlySet<ProfileIsolationMode> = new Set([
  "isolated",
  "auth_overlay",
  "credential_only",
]);

export function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

export function nonEmptyString(val: unknown): string | undefined {
  if (typeof val !== "string") {
    return undefined;
  }
  const trimmed = val.trim();
  return trimmed !== "" ? trimmed : undefined;
}

function containsShadowMarker(targetPath: string): boolean {
  const normalized = targetPath.replaceAll("\\", "/");
  return SHADOW_MARKERS.some((marker) => normalized.includes(marker));
}

/**
 * Unwraps `/.spaces/` (or custom `$SPACES_DIR/profiles/...`) shadow-profile
 * home prefixes back to the user's real home directory. Falls back to `$HOME`
 * then `os.homedir()` when `homeDir` is empty.
 */
export function realHomeDir(
  homeDir?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  let home = (homeDir ?? "").trim();
  if (!home) {
    home = (env.HOME ?? "").trim();
  }
  if (!home) {
    home = os.homedir();
  }
  if (!home) {
    return "";
  }

  const normalized = home.replaceAll("\\", "/");
  let earliest = -1;
  for (const marker of SHADOW_MARKERS) {
    const idx = normalized.indexOf(marker);
    if (idx > 0 && (earliest < 0 || idx < earliest)) {
      earliest = idx;
    }
  }
  if (earliest > 0) {
    return home.slice(0, earliest);
  }

  const rawSpacesDir = (env.SPACES_DIR ?? process.env.SPACES_DIR ?? "").trim();
  if (rawSpacesDir) {
    const normSpaces = rawSpacesDir.replaceAll("\\", "/").replace(/\/+$/, "");
    if (
      normSpaces &&
      (normalized === `${normSpaces}/profiles` ||
        normalized.startsWith(`${normSpaces}/profiles/`))
    ) {
      const rawEnvHome = (env.HOME ?? process.env.HOME ?? "").trim();
      if (rawEnvHome) {
        const trimmedEnvHome = rawEnvHome.replace(/[\\/]+$/, "") || rawEnvHome;
        const normEnvHome = trimmedEnvHome.replaceAll("\\", "/");
        if (
          normEnvHome &&
          (normSpaces === normEnvHome ||
            normEnvHome === "/" ||
            normSpaces.startsWith(`${normEnvHome}/`))
        ) {
          return trimmedEnvHome;
        }
      }
      return os.homedir();
    }
  }

  return home;
}

/**
 * Resolves the default spaces configuration directory (`$SPACES_DIR` or
 * `<realHome>/.spaces`).
 */
export function defaultSpacesDir(
  homeDir?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const explicit = (env.SPACES_DIR ?? "").trim();
  if (explicit !== "") {
    return explicit;
  }
  return path.join(realHomeDir(homeDir ?? env.HOME), SPACES_CONFIG_DIR_NAME);
}

/**
 * Expands leading `~`, `~/`, `$HOME`, `$HOME/`, and `${HOME}` references
 * using `home`. Returns `value` unchanged when `home` is empty.
 */
export function expandHomePath(value: string, home: string): string {
  if (!value || !home) {
    return value;
  }
  let out = value;
  if (out.includes("${HOME}")) {
    out = out.replaceAll("${HOME}", home);
  }
  if (out === "$HOME") {
    return home;
  }
  if (out.startsWith("$HOME/") || out.startsWith(`$HOME${path.sep}`)) {
    out = path.join(home, out.slice("$HOME".length + 1));
  }
  if (out === "~") {
    return home;
  }
  if (out.startsWith("~/") || out.startsWith(`~${path.sep}`)) {
    out = path.join(home, out.slice(2));
  }
  return out;
}

function expandSubstitutions(
  value: string,
  lookup: (name: string) => string | undefined,
): string {
  return value.replace(ENV_SUBST_RE, (_match, name: string, fallback?: string) => {
    const resolved = lookup(name);
    if (resolved !== undefined && resolved !== "") {
      return resolved;
    }
    return fallback ?? "";
  });
}

function evaluateEnvValue(
  rawValue: string,
  lookup: (name: string) => string | undefined,
): string {
  if (!rawValue) {
    return "";
  }
  if (rawValue.startsWith("'") && rawValue.endsWith("'") && rawValue.length >= 2) {
    return rawValue.slice(1, -1);
  }
  let body = rawValue;
  if (body.startsWith('"') && body.endsWith('"') && body.length >= 2) {
    body = body.slice(1, -1);
  }
  return expandSubstitutions(body, lookup);
}

/**
 * Parses `ai/model-router.env` lines (`export NAME=VAL`, single/double-quoted or
 * bare values, `${VAR}` / `${VAR:-default}` expansions, `#` comments).
 */
export function parseEnvFile(
  data: string,
  lookup?: (name: string) => string | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of data.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    if (line.startsWith("export ")) {
      line = line.slice("export ".length).trimStart();
    }
    const eq = line.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const name = line.slice(0, eq).trim();
    if (!ENV_NAME_RE.test(name)) {
      continue;
    }
    const rawVal = line.slice(eq + 1).trim();
    out[name] = evaluateEnvValue(rawVal, (varName) => {
      if (Object.hasOwn(out, varName)) {
        return out[varName];
      }
      return lookup?.(varName);
    });
  }
  return out;
}

function resolveXdgConfigHome(
  opts: LoadRouterConfigOptions | undefined,
  env: Record<string, string | undefined>,
  realHome: string,
): string {
  const explicit = (opts?.xdgConfigHome ?? "").trim();
  if (explicit !== "") {
    return explicit;
  }
  const envXdg = (env.XDG_CONFIG_HOME ?? "").trim();
  if (envXdg !== "" && path.isAbsolute(envXdg) && !containsShadowMarker(envXdg)) {
    return envXdg;
  }
  return path.join(realHome, ".config");
}

/**
 * Loads model-router endpoint settings using precedence:
 * process/provided `env` -> `$XDG_CONFIG_HOME/ai/model-router.env` -> defaults.
 */
export function loadRouterConfig(opts?: LoadRouterConfigOptions): RouterConfig {
  const env = opts?.env ?? process.env;
  const realHome = realHomeDir(env.HOME, env);
  const explicitEnvFile = (opts?.routerEnvFile ?? "").trim();
  const envFilePath = explicitEnvFile
    ? expandHomePath(explicitEnvFile, realHome)
    : path.join(resolveXdgConfigHome(opts, env, realHome), "ai", "model-router.env");

  let fileEnv: Record<string, string> = {};
  if (existsSync(envFilePath)) {
    try {
      const raw = readFileSync(envFilePath, "utf8");
      fileEnv = parseEnvFile(raw, (name) => env[name]);
    } catch {
      fileEnv = {};
    }
  }

  let url = (env.MODEL_ROUTER_URL ?? "").trim();
  if (!url) {
    url = (fileEnv.MODEL_ROUTER_URL ?? "").trim();
  }
  url = url.replace(/\/+$/, "");
  if (!url) {
    url = DEFAULT_MODEL_ROUTER_URL;
  }

  let apiKey = (env.MODEL_ROUTER_API_KEY ?? "").trim();
  if (!apiKey) {
    apiKey = (fileEnv.MODEL_ROUTER_API_KEY ?? "").trim();
  }
  if (!apiKey) {
    apiKey = DEFAULT_MODEL_ROUTER_API_KEY;
  }

  return { url, apiKey };
}

function normalizeStringMap(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((item): item is string => typeof item === "string");
}

export function normalizeProfileObject(
  raw: Record<string, unknown>,
  agent: string,
  name: string,
  realHome: string,
  defaultShadowBase: string,
  defaultRouter = true,
): HarnessProfileConfig {
  const resolvedAgent = nonEmptyString(raw.agent)?.toLowerCase() ?? agent;
  const resolvedName = nonEmptyString(raw.name) ?? name;
  const displayName = nonEmptyString(raw.display_name);
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : true;

  const rawBinary = nonEmptyString(raw.binary_path);
  const binaryPath = rawBinary ? expandHomePath(rawBinary, realHome) : undefined;

  const rawHome = nonEmptyString(raw.home_path);
  let homePath = rawHome ? expandHomePath(rawHome, realHome) : undefined;
  if (homePath && isDotfilesPath(homePath, realHome)) {
    homePath = undefined;
  }

  const rawShadow = nonEmptyString(raw.shadow_home_path);
  let shadowHomePath = rawShadow ? expandHomePath(rawShadow, realHome) : undefined;
  if (shadowHomePath && isDotfilesPath(shadowHomePath, realHome)) {
    shadowHomePath = undefined;
  }
  if (!shadowHomePath && resolvedName !== "default") {
    shadowHomePath = path.join(
      defaultShadowBase,
      "profiles",
      resolvedAgent,
      resolvedName,
      "home",
    );
  }

  const env = normalizeStringMap(raw.env);
  const prependArgs = normalizeStringArray(raw.prepend_args);
  const router = typeof raw.router === "boolean" ? raw.router : defaultRouter;
  const overlay = typeof raw.overlay === "boolean" ? raw.overlay : undefined;

  const rawKind = nonEmptyString(raw.kind);
  const kind =
    rawKind && VALID_PROFILE_KINDS.has(rawKind as ProfileKind)
      ? (rawKind as ProfileKind)
      : undefined;

  const rawIsolationMode = nonEmptyString(raw.isolation_mode);
  const isolationMode =
    rawIsolationMode && VALID_ISOLATION_MODES.has(rawIsolationMode as ProfileIsolationMode)
      ? (rawIsolationMode as ProfileIsolationMode)
      : undefined;

  const config: HarnessProfileConfig = {
    agent: resolvedAgent,
    name: resolvedName,
    enabled,
    env,
    prependArgs,
    router,
  };
  if (displayName !== undefined) config.displayName = displayName;
  if (binaryPath !== undefined) config.binaryPath = binaryPath;
  if (homePath !== undefined) config.homePath = homePath;
  if (shadowHomePath !== undefined) config.shadowHomePath = shadowHomePath;
  if (overlay !== undefined) config.overlay = overlay;
  if (kind !== undefined) config.kind = kind;
  if (isolationMode !== undefined) config.isolationMode = isolationMode;
  return config;
}

function readJsonRecord(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    const raw = readFileSync(filePath, "utf8").trim();
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function parseQualifiedProfileRef(
  agent: string,
  profileName: string,
): { agent: string; name: string } | null {
  const normAgent = agent.trim().toLowerCase();
  const rawName = profileName.trim();
  if (!normAgent || !rawName) {
    return null;
  }
  const slashIdx = rawName.indexOf("/");
  if (slashIdx >= 0) {
    const prefix = rawName.slice(0, slashIdx).trim().toLowerCase();
    const rest = rawName.slice(slashIdx + 1).trim();
    if (prefix !== normAgent || !rest) {
      return null;
    }
    return { agent: normAgent, name: rest };
  }
  return { agent: normAgent, name: rawName };
}

/**
 * Loads a profile configuration for `(agent, profileName)` from
 * `<spacesDir>/profiles/<agent>/<profileName>/profile.json` using canonical
 * `snake_case` fields, and resolves the default `shadowHomePath` under `<spacesDir>`.
 */
export function loadProfileConfig(
  agent: string,
  profileName: string,
  opts?: LoadProfileConfigOptions,
): HarnessProfileConfig | null {
  const ref = parseQualifiedProfileRef(agent, profileName);
  if (!ref) {
    return null;
  }

  const env = opts?.env ?? process.env;
  const realHome = realHomeDir(opts?.homeDir, env);
  const explicitSpacesDir = (opts?.spacesDir ?? "").trim();
  const envSpacesDir = opts?.env ? (opts.env.SPACES_DIR ?? "").trim() : "";
  const spacesDir =
    explicitSpacesDir ||
    envSpacesDir ||
    (opts?.homeDir
      ? path.join(realHome, SPACES_CONFIG_DIR_NAME)
      : defaultSpacesDir(realHome, env));

  const spacesProfilePath = path.join(
    spacesDir,
    "profiles",
    ref.agent,
    ref.name,
    "profile.json",
  );
  const spacesDoc = readJsonRecord(spacesProfilePath);
  if (!spacesDoc) {
    return null;
  }
  return normalizeProfileObject(
    spacesDoc,
    ref.agent,
    ref.name,
    realHome,
    spacesDir,
    opts?.defaultRouter ?? true,
  );
}

const DEFAULT_SHARED_HOME_RELS: Record<string, { base: "home" | "data"; rel: string }> = {
  claude: { base: "home", rel: ".claude" },
  codex: { base: "home", rel: ".codex" },
  gemini: { base: "home", rel: ".gemini" },
  antigravity: { base: "home", rel: ".gemini" },
  grok: { base: "home", rel: ".grok" },
  copilot: { base: "home", rel: ".copilot" },
  deepseek: { base: "home", rel: ".dsh" },
  cline: { base: "home", rel: ".cline" },
  opencode: { base: "data", rel: "opencode" },
  kilo: { base: "data", rel: "kilo" },
  pi: { base: "home", rel: path.join(".pi", "agent") },
  qwen: { base: "home", rel: ".qwen" },
  kimi: { base: "home", rel: ".kimi" },
  "kimi-cli": { base: "home", rel: ".kimi" },
  mcode: { base: "home", rel: ".mcode" },
  fx: { base: "home", rel: ".fx" },
  vibe: { base: "home", rel: ".vibe" },
};

/**
 * Reports whether `candidatePath` points at or inside a dotfiles repository
 * (`~/dev/dots`, `~/dots`, `~/.dotfiles`, or `$DOTFILES_DIR`) so runtime data
 * never leaks into tracked dotfiles checkouts.
 */
export function isDotfilesPath(
  candidatePath: string,
  realHome: string,
  env: Record<string, string | undefined> = process.env,
  extraRoots?: readonly string[],
): boolean {
  const trimmed = candidatePath.trim();
  if (!trimmed || !realHome) {
    return false;
  }
  const resolved = path.resolve(expandHomePath(trimmed, realHome));

  const dotsRoots = new Set<string>([
    path.join(realHome, "dev", "dots"),
    path.join(realHome, "dots"),
    path.join(realHome, ".dotfiles"),
  ]);
  const envDots = (env.DOTFILES_DIR ?? "").trim();
  if (envDots) {
    dotsRoots.add(path.resolve(expandHomePath(envDots, realHome)));
  }
  if (extraRoots) {
    for (const root of extraRoots) {
      const trimmedRoot = root.trim();
      if (trimmedRoot) {
        dotsRoots.add(path.resolve(expandHomePath(trimmedRoot, realHome)));
      }
    }
  }
  for (const root of dotsRoots) {
    const normRoot = path.resolve(root);
    if (resolved === normRoot || resolved.startsWith(`${normRoot}${path.sep}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Reports whether `candidateHomePath` points inside a dotfiles repository
 * (e.g. `~/dev/dots/<agent>`) or at the agent's default unisolated home
 * (e.g. `~/.claude`, `~/.codex`), matching legacy Go `LaunchSpecFromPaths`.
 * Such paths must not be injected as isolated `shadowHome` / `CLAUDE_CONFIG_DIR` /
 * `CODEX_HOME` / `HOME` overrides.
 */
export function isSharedDefaultHomePath(
  agent: string,
  candidateHomePath: string,
  realHome: string,
  env: Record<string, string | undefined> = process.env,
  sharedHomeRel?: SharedHomeRel,
): boolean {
  const trimmed = candidateHomePath.trim();
  if (!trimmed || !realHome) {
    return false;
  }
  if (isDotfilesPath(trimmed, realHome, env)) {
    return true;
  }

  const normAgent = agent.trim().toLowerCase();
  const resolved = path.resolve(expandHomePath(trimmed, realHome));
  const sharedSpec = sharedHomeRel ?? DEFAULT_SHARED_HOME_RELS[normAgent];
  if (sharedSpec) {
    const base =
      sharedSpec.base === "data" ? path.join(realHome, ".local", "share") : realHome;
    if (resolved === path.resolve(path.join(base, sharedSpec.rel))) {
      return true;
    }
  }
  return false;
}

/**
 * Returns `profile.homePath` only when it designates an actual isolated home
 * rather than the agent's shared dotfiles or default home directory.
 */
export function effectiveProfileHomePath(
  agent: string,
  profile: HarnessProfileConfig | null,
  realHome: string,
  env: Record<string, string | undefined> = process.env,
  sharedHomeRel?: SharedHomeRel,
): string | undefined {
  const raw = profile?.homePath?.trim();
  if (!raw) {
    return undefined;
  }
  if (isSharedDefaultHomePath(agent, raw, realHome, env, sharedHomeRel)) {
    return undefined;
  }
  return raw;
}

/**
 * Loads the effective profile config for an interactive launch.
 * When `requestedProfile` is omitted/empty, falls back to loading the stored
 * `"default"` profile (if one exists) so user defaults such as `router: false`
 * and custom `binaryPath` are honored without breaking bare launches on hosts
 * that have no `default/profile.json`.
 */
export function loadEffectiveProfileConfig(
  agent: string,
  requestedProfile: string | undefined,
  opts?: LoadProfileConfigOptions,
): { profile: HarnessProfileConfig | null; isExplicit: boolean; isExplicitNamed: boolean } {
  const trimmed = (requestedProfile ?? "").trim();
  if (trimmed) {
    const profile = loadProfileConfig(agent, trimmed, opts);
    const isDefault = trimmed.toLowerCase() === "default";
    return {
      profile,
      isExplicit: true,
      isExplicitNamed: Boolean(profile && !isDefault),
    };
  }
  const profile = loadProfileConfig(agent, "default", opts);
  return {
    profile,
    isExplicit: false,
    isExplicitNamed: false,
  };
}

export const RESTORE_ENV_SCRIPT_NAME = "harness-restore-env.sh";

export const RESTORE_ENV_SCRIPT_BODY = `# Managed by harness: restore real user HOME, XDG, and D-Bus for child
# bash shells spawned by shadow-HOME agents (e.g. antigravity CLI).
if [ -n "\${HARNESS_REAL_HOME:-}" ]; then
    export HOME="$HARNESS_REAL_HOME"
fi
if [ -n "\${HARNESS_REAL_XDG_CONFIG_HOME:-}" ]; then
    export XDG_CONFIG_HOME="$HARNESS_REAL_XDG_CONFIG_HOME"
fi
if [ -n "\${HARNESS_REAL_XDG_DATA_HOME:-}" ]; then
    export XDG_DATA_HOME="$HARNESS_REAL_XDG_DATA_HOME"
fi
if [ -n "\${HARNESS_REAL_XDG_STATE_HOME:-}" ]; then
    export XDG_STATE_HOME="$HARNESS_REAL_XDG_STATE_HOME"
fi
if [ -n "\${HARNESS_REAL_XDG_CACHE_HOME:-}" ]; then
    export XDG_CACHE_HOME="$HARNESS_REAL_XDG_CACHE_HOME"
fi
if [ -n "\${HARNESS_REAL_DBUS_SESSION_BUS_ADDRESS:-}" ]; then
    export DBUS_SESSION_BUS_ADDRESS="$HARNESS_REAL_DBUS_SESSION_BUS_ADDRESS"
elif [ "\${DBUS_SESSION_BUS_ADDRESS:-}" = "disabled:" ]; then
    unset DBUS_SESSION_BUS_ADDRESS
fi
if [ -n "\${HARNESS_PREV_BASH_ENV:-}" ]; then
    export BASH_ENV="$HARNESS_PREV_BASH_ENV"
    unset HARNESS_PREV_BASH_ENV
    if [ -r "$BASH_ENV" ]; then
        . "$BASH_ENV"
    fi
else
    unset BASH_ENV
fi
`;

export interface RealXdgPaths {
  configHome: string;
  dataHome: string;
  stateHome: string;
  cacheHome: string;
}

/**
 * Resolves the user's real XDG base directories (matching Go `harnessenv.DefaultPaths`),
 * ignoring shadow-home paths (`/.spaces/`) and relative paths so
 * child shells spawned by shadow-HOME agents always restore real XDG defaults
 * (such as `~/.config` for `gh` auth).
 */
export function resolveRealXdgPaths(
  realHome: string,
  env: Record<string, string | undefined> = process.env,
  spacesDir?: string,
): RealXdgPaths {
  const normSpacesDir = spacesDir?.trim()
    ? path.resolve(spacesDir.trim()).replaceAll("\\", "/")
    : "";
  const isShadowPath = (candidate: string): boolean => {
    if (containsShadowMarker(candidate)) {
      return true;
    }
    if (normSpacesDir) {
      const resolved = path.resolve(candidate).replaceAll("\\", "/");
      if (resolved === normSpacesDir || resolved.startsWith(`${normSpacesDir}/`)) {
        return true;
      }
    }
    return false;
  };
  const pick = (envKey: string, realEnvKey: string, fallback: string): string => {
    for (const key of [envKey, realEnvKey]) {
      const val = (env[key] ?? "").trim();
      if (val !== "" && path.isAbsolute(val) && !isShadowPath(val)) {
        return val;
      }
    }
    return fallback;
  };
  return {
    configHome: pick(
      "XDG_CONFIG_HOME",
      "HARNESS_REAL_XDG_CONFIG_HOME",
      path.join(realHome, ".config"),
    ),
    dataHome: pick(
      "XDG_DATA_HOME",
      "HARNESS_REAL_XDG_DATA_HOME",
      path.join(realHome, ".local", "share"),
    ),
    stateHome: pick(
      "XDG_STATE_HOME",
      "HARNESS_REAL_XDG_STATE_HOME",
      path.join(realHome, ".local", "state"),
    ),
    cacheHome: pick(
      "XDG_CACHE_HOME",
      "HARNESS_REAL_XDG_CACHE_HOME",
      path.join(realHome, ".cache"),
    ),
  };
}

/**
 * Resolves the real user D-Bus session bus address, skipping `"disabled:"`
 * set by shadow-HOME isolation and falling back to `HARNESS_REAL_DBUS_SESSION_BUS_ADDRESS`.
 */
export function resolveRealDBusAddress(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  for (const key of ["DBUS_SESSION_BUS_ADDRESS", "HARNESS_REAL_DBUS_SESSION_BUS_ADDRESS"]) {
    const val = (env[key] ?? "").trim();
    if (val !== "" && val !== "disabled:") {
      return val;
    }
  }
  return undefined;
}

/**
 * Atomically writes `<targetDir>/harness-restore-env.sh` (mode `0644`) when
 * missing or stale and returns its path.
 */
export function ensureRestoreEnvScript(targetDir: string): string {
  const target = path.join(targetDir, RESTORE_ENV_SCRIPT_NAME);
  try {
    if (existsSync(target) && readFileSync(target, "utf8") === RESTORE_ENV_SCRIPT_BODY) {
      return target;
    }
  } catch {
    // Fall through and rewrite atomically.
  }

  mkdirSync(targetDir, { recursive: true });
  const tmpPath = path.join(targetDir, `.${RESTORE_ENV_SCRIPT_NAME}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, RESTORE_ENV_SCRIPT_BODY, { encoding: "utf8", mode: 0o644 });
    chmodSync(tmpPath, 0o644);
    renameSync(tmpPath, target);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
  return target;
}

/**
 * Resolves the `harness-restore-env.sh` helper script used as `BASH_ENV` by
 * shadow-HOME agents (e.g. Antigravity) under `<targetDir>`.
 */
export function resolveRestoreEnvScriptPath(targetDir: string, _realHome?: string): string {
  return path.join(targetDir, RESTORE_ENV_SCRIPT_NAME);
}
