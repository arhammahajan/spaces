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
import type { HarnessProfileConfig } from "./types";

const SHADOW_MARKERS = ["/.spaces/", "/.harness/"] as const;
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
}

export interface LoadProfileConfigOptions {
  homeDir?: string;
  spacesDir?: string;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function nonEmptyString(val: unknown): string | undefined {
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
 * Unwraps `/.spaces/` and `/.harness/` shadow-profile home prefixes back to the
 * user's real home directory. Falls back to `$HOME` then `os.homedir()` when
 * `homeDir` is empty.
 */
export function realHomeDir(homeDir?: string): string {
  let home = (homeDir ?? "").trim();
  if (!home) {
    home = (process.env.HOME ?? "").trim();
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
  const realHome = realHomeDir(env.HOME);
  const configHome = resolveXdgConfigHome(opts, env, realHome);
  const envFilePath = path.join(configHome, "ai", "model-router.env");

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

function expandShadowTemplate(
  template: string,
  agent: string,
  name: string,
  realHome: string,
): string {
  const replaced = template
    .replaceAll("{home}", realHome)
    .replaceAll("{data_home}", path.join(realHome, ".local", "share"))
    .replaceAll("{config_home}", path.join(realHome, ".config"))
    .replaceAll("{state_home}", path.join(realHome, ".local", "state"))
    .replaceAll("{cache_home}", path.join(realHome, ".cache"))
    .replaceAll("{agent}", agent)
    .replaceAll("{name}", name);
  return path.resolve(expandHomePath(replaced, realHome));
}

function normalizeProfileObject(
  raw: Record<string, unknown>,
  agent: string,
  name: string,
  realHome: string,
  defaultShadowBase: string,
  shadowHomeTemplate?: string,
): HarnessProfileConfig {
  const resolvedAgent = nonEmptyString(raw.agent)?.toLowerCase() ?? agent;
  const resolvedName = nonEmptyString(raw.name) ?? name;
  const displayName = nonEmptyString(raw.displayName) ?? nonEmptyString(raw.display_name);
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : true;

  const rawBinary = nonEmptyString(raw.binaryPath) ?? nonEmptyString(raw.binary_path);
  const binaryPath = rawBinary ? expandHomePath(rawBinary, realHome) : undefined;

  const rawHome = nonEmptyString(raw.homePath) ?? nonEmptyString(raw.home_path);
  const homePath = rawHome ? expandHomePath(rawHome, realHome) : undefined;

  const rawShadow = nonEmptyString(raw.shadowHomePath) ?? nonEmptyString(raw.shadow_home_path);
  let shadowHomePath = rawShadow ? expandHomePath(rawShadow, realHome) : undefined;
  if (!shadowHomePath && resolvedName !== "default") {
    if (shadowHomeTemplate) {
      shadowHomePath = expandShadowTemplate(
        shadowHomeTemplate,
        resolvedAgent,
        resolvedName,
        realHome,
      );
    } else {
      shadowHomePath = path.join(
        defaultShadowBase,
        "profiles",
        resolvedAgent,
        resolvedName,
        "home",
      );
    }
  }

  const env = normalizeStringMap(raw.env);
  const prependArgs = normalizeStringArray(raw.prependArgs ?? raw.prepend_args);
  const router = typeof raw.router === "boolean" ? raw.router : true;
  const overlay = typeof raw.overlay === "boolean" ? raw.overlay : undefined;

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

function parseQualifiedProfileRef(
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
 * Loads a profile configuration for `(agent, profileName)`:
 * 1. `<spacesDir>/profiles/<agent>/<profileName>/profile.json`
 * 2. `<realHome>/.harness/profiles/<agent>/<profileName>/profile.json`
 * 3. `<realHome>/.harness/profiles.json`
 *
 * Normalizes both `snake_case` and legacy `camelCase` fields and resolves the
 * default `shadowHomePath` under `<spacesDir>` (or `.harness` when loaded from
 * `.harness`).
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

  const realHome = realHomeDir(opts?.homeDir);
  const explicitSpacesDir = (opts?.spacesDir ?? "").trim();
  const spacesDir =
    explicitSpacesDir ||
    (opts?.homeDir ? path.join(realHome, SPACES_CONFIG_DIR_NAME) : defaultSpacesDir(realHome));
  const harnessDir = path.join(realHome, ".harness");

  const spacesProfilePath = path.join(
    spacesDir,
    "profiles",
    ref.agent,
    ref.name,
    "profile.json",
  );
  const spacesDoc = readJsonRecord(spacesProfilePath);
  if (spacesDoc) {
    return normalizeProfileObject(spacesDoc, ref.agent, ref.name, realHome, spacesDir);
  }

  const harnessProfilePath = path.join(
    harnessDir,
    "profiles",
    ref.agent,
    ref.name,
    "profile.json",
  );
  const harnessDoc = readJsonRecord(harnessProfilePath);
  if (harnessDoc) {
    return normalizeProfileObject(harnessDoc, ref.agent, ref.name, realHome, harnessDir);
  }

  const legacyStorePath = path.join(harnessDir, "profiles.json");
  const storeDoc = readJsonRecord(legacyStorePath);
  if (!storeDoc) {
    return null;
  }

  const shadowHomeTemplate =
    nonEmptyString(storeDoc.shadowHomeTemplate) ??
    nonEmptyString(storeDoc.shadow_home_template);

  if (ref.name === "default") {
    const defaults = isRecord(storeDoc.defaults) ? storeDoc.defaults : null;
    if (!defaults) {
      return null;
    }
    const directDefault = defaults[ref.agent];
    if (isRecord(directDefault)) {
      return normalizeProfileObject(
        directDefault,
        ref.agent,
        ref.name,
        realHome,
        harnessDir,
        shadowHomeTemplate,
      );
    }
    for (const [k, v] of Object.entries(defaults)) {
      if (k.trim().toLowerCase() === ref.agent && isRecord(v)) {
        return normalizeProfileObject(
          v,
          ref.agent,
          ref.name,
          realHome,
          harnessDir,
          shadowHomeTemplate,
        );
      }
    }
    return null;
  }

  const profilesMap = isRecord(storeDoc.profiles) ? storeDoc.profiles : null;
  if (!profilesMap) {
    return null;
  }

  const qualifiedKey = `${ref.agent}/${ref.name}`;
  const candidates = [profilesMap[qualifiedKey], profilesMap[ref.name]];
  for (const cand of candidates) {
    if (!isRecord(cand)) {
      continue;
    }
    const candAgent = nonEmptyString(cand.agent)?.toLowerCase();
    if (candAgent && candAgent !== ref.agent) {
      continue;
    }
    return normalizeProfileObject(
      cand,
      ref.agent,
      ref.name,
      realHome,
      harnessDir,
      shadowHomeTemplate,
    );
  }

  return null;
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
 * Reports whether `candidateHomePath` points at the agent's shared dotfiles
 * package (e.g. `~/dev/dots/<agent>`) or its default unisolated home
 * (e.g. `~/.claude`, `~/.codex`), matching legacy Go `LaunchSpecFromPaths`.
 * Such paths must not be injected as isolated `shadowHome` / `CLAUDE_CONFIG_DIR` /
 * `CODEX_HOME` / `HOME` overrides.
 */
export function isSharedDefaultHomePath(
  agent: string,
  candidateHomePath: string,
  realHome: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const trimmed = candidateHomePath.trim();
  if (!trimmed || !realHome) {
    return false;
  }
  const normAgent = agent.trim().toLowerCase();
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
  for (const root of dotsRoots) {
    if (resolved === path.resolve(path.join(root, normAgent))) {
      return true;
    }
  }

  const sharedSpec = DEFAULT_SHARED_HOME_RELS[normAgent];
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
): string | undefined {
  const raw = profile?.homePath?.trim();
  if (!raw) {
    return undefined;
  }
  if (isSharedDefaultHomePath(agent, raw, realHome, env)) {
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
 * ignoring shadow-home paths (`/.spaces/`, `/.harness/`) and relative paths so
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
 * Atomically writes `<spacesDir>/harness-restore-env.sh` (mode `0644`) when
 * missing or stale and returns its path.
 */
export function ensureRestoreEnvScript(spacesDir: string): string {
  const target = path.join(spacesDir, RESTORE_ENV_SCRIPT_NAME);
  try {
    if (existsSync(target) && readFileSync(target, "utf8") === RESTORE_ENV_SCRIPT_BODY) {
      return target;
    }
  } catch {
    // Fall through and rewrite atomically.
  }

  mkdirSync(spacesDir, { recursive: true });
  const tmpPath = path.join(spacesDir, `.${RESTORE_ENV_SCRIPT_NAME}.${randomUUID()}.tmp`);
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
 * shadow-HOME agents (e.g. Antigravity), checking `<spacesDir>` first and
 * falling back to `<realHome>/.harness` when present on disk.
 */
export function resolveRestoreEnvScriptPath(spacesDir: string, realHome: string): string {
  const spacesScript = path.join(spacesDir, RESTORE_ENV_SCRIPT_NAME);
  if (existsSync(spacesScript)) {
    return spacesScript;
  }
  if (realHome) {
    const harnessScript = path.join(realHome, ".harness", RESTORE_ENV_SCRIPT_NAME);
    if (existsSync(harnessScript)) {
      return harnessScript;
    }
  }
  return spacesScript;
}
