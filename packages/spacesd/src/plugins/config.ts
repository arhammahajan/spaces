import { existsSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { SPACES_CONFIG_DIR_NAME } from "@spaces/types";
import { defaultSpacesDir, expandHomePath, realHomeDir } from "./profiles";

export interface SpacesProfileUserConfig {
  /** Optional global default for profile `router` when a profile.json omits `router`. */
  defaultRouter?: boolean;
  /** Optional custom path to model-router.env (tilde/$HOME expanded). */
  routerEnvFile?: string;
  /** Optional explicit dotfiles root directories (tilde/$HOME expanded). */
  dotfilesRoots?: string[];
  /** Optional extra overlay source overrides keyed by agent or relative path. */
  extraOverlaySources?: Record<string, string>;
}

export interface SpacesUserConfig {
  profiles: SpacesProfileUserConfig;
}

export interface LoadSpacesConfigOptions {
  homeDir?: string;
  spacesDir?: string;
  env?: Record<string, string | undefined>;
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

function pickBoolean(
  raw: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
): boolean | undefined {
  if (typeof raw[camelKey] === "boolean") {
    return raw[camelKey];
  }
  if (typeof raw[snakeKey] === "boolean") {
    return raw[snakeKey];
  }
  return undefined;
}

function pickString(
  raw: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
): string | undefined {
  return nonEmptyString(raw[camelKey]) ?? nonEmptyString(raw[snakeKey]);
}

function resolveSpacesDir(
  opts: LoadSpacesConfigOptions | undefined,
  realHome: string,
  env: Record<string, string | undefined>,
): string {
  const explicitSpaces = nonEmptyString(opts?.spacesDir);
  if (explicitSpaces !== undefined) {
    return expandHomePath(explicitSpaces, realHome);
  }
  const envSpaces = nonEmptyString(opts?.env?.SPACES_DIR);
  if (envSpaces !== undefined) {
    return expandHomePath(envSpaces, realHome);
  }
  if (nonEmptyString(opts?.homeDir) !== undefined) {
    return path.join(realHome, SPACES_CONFIG_DIR_NAME);
  }
  return defaultSpacesDir(realHome, env);
}

function readConfigRecord(configPath: string): Record<string, unknown> | null {
  if (!existsSync(configPath)) {
    return null;
  }
  try {
    if (!statSync(configPath).isFile()) {
      return null;
    }
    const raw = readFileSync(configPath, "utf8").trim();
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseProfilesConfig(
  rawProfiles: unknown,
  realHome: string,
): SpacesProfileUserConfig {
  if (!isRecord(rawProfiles)) {
    return {};
  }

  const out: SpacesProfileUserConfig = {};

  const defaultRouter = pickBoolean(rawProfiles, "defaultRouter", "default_router");
  if (defaultRouter !== undefined) {
    out.defaultRouter = defaultRouter;
  }

  const routerEnvFile = pickString(rawProfiles, "routerEnvFile", "router_env_file");
  if (routerEnvFile !== undefined) {
    out.routerEnvFile = expandHomePath(routerEnvFile, realHome);
  }

  const rawRoots = Array.isArray(rawProfiles.dotfilesRoots)
    ? rawProfiles.dotfilesRoots
    : Array.isArray(rawProfiles.dotfiles_roots)
      ? rawProfiles.dotfiles_roots
      : undefined;
  if (rawRoots !== undefined) {
    const roots: string[] = [];
    for (const item of rawRoots) {
      const trimmed = nonEmptyString(item);
      if (trimmed !== undefined) {
        roots.push(expandHomePath(trimmed, realHome));
      }
    }
    out.dotfilesRoots = roots;
  }

  const rawExtra = isRecord(rawProfiles.extraOverlaySources)
    ? rawProfiles.extraOverlaySources
    : isRecord(rawProfiles.extra_overlay_sources)
      ? rawProfiles.extra_overlay_sources
      : undefined;
  if (rawExtra !== undefined) {
    const extra: Record<string, string> = {};
    for (const [rawKey, rawVal] of Object.entries(rawExtra)) {
      const key = rawKey.trim();
      const val = nonEmptyString(rawVal);
      if (key !== "" && val !== undefined) {
        extra[key] = expandHomePath(val, realHome);
      }
    }
    out.extraOverlaySources = extra;
  }

  return out;
}

/**
 * Loads global user configuration from `<spacesDir>/config.json`.
 * Returns `{ profiles: {} }` when the file is missing, empty, or malformed.
 */
export function loadSpacesConfig(opts?: LoadSpacesConfigOptions): SpacesUserConfig {
  const env = opts?.env ?? process.env;
  const realHome = realHomeDir(opts?.homeDir ?? env.HOME);
  const spacesDir = resolveSpacesDir(opts, realHome, env);
  const doc = readConfigRecord(path.join(spacesDir, "config.json"));
  if (!doc) {
    return { profiles: {} };
  }
  return {
    profiles: parseProfilesConfig(doc.profiles, realHome),
  };
}

/**
 * Resolves dotfiles root directories from `env.DOTFILES_DIR`,
 * `env.HARNESS_DOTFILES`, and `userConfig.profiles.dotfilesRoots`.
 * Falls back to `~/dev/dots`, `~/dots`, and `~/.dotfiles` only when
 * `dotfilesRoots` is not explicitly configured.
 */
export function resolveConfiguredDotfilesRoots(
  realHome: string,
  env: Record<string, string | undefined> = process.env,
  userConfig?: SpacesUserConfig,
): string[] {
  const roots: string[] = [];
  const add = (raw?: string) => {
    const trimmed = (raw ?? "").trim();
    if (!trimmed) {
      return;
    }
    const expanded = path.resolve(expandHomePath(trimmed, realHome));
    if (!roots.includes(expanded)) {
      roots.push(expanded);
    }
  };

  add(env.DOTFILES_DIR);
  add(env.HARNESS_DOTFILES);

  const configuredRoots = userConfig?.profiles.dotfilesRoots;
  if (configuredRoots !== undefined) {
    for (const root of configuredRoots) {
      add(root);
    }
    return roots;
  }

  if (realHome) {
    add(path.join(realHome, "dev", "dots"));
    add(path.join(realHome, "dots"));
    add(path.join(realHome, ".dotfiles"));
  }

  return roots;
}
