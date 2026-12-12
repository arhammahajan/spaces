import { randomUUID } from "node:crypto";
import {
  chmodSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { SPACES_CONFIG_DIR_NAME } from "@spaces/types";
import {
  defaultSpacesDir,
  isRecord,
  isSharedDefaultHomePath,
  nonEmptyString,
  normalizeProfileObject,
  parseQualifiedProfileRef,
  realHomeDir,
  VALID_ISOLATION_MODES,
  VALID_PROFILE_KINDS,
} from "./profiles";
import type {
  HarnessProfileConfig,
  ProfileDiagnostic,
  ProfileIsolationMode,
  ProfileKind,
} from "./types";

const AUTH_FILE_NAMES = new Set(["auth.json", "auth.lock", ".credentials.json"]);

export type KnownAgentsMatcher =
  | ReadonlySet<string>
  | ((agent: string) => string | undefined);

export interface ProfileStoreOptions {
  homeDir?: string;
  spacesDir?: string;
  env?: Record<string, string | undefined>;
  knownAgents?: KnownAgentsMatcher;
  privateFilesForAgent?: (agent: string) => readonly string[] | undefined;
}

export interface ListProfilesOptions {
  agent?: string;
  includeDisabled?: boolean;
  includeDefault?: boolean;
  includeImplicitDirs?: boolean;
}

export interface RemoveProfileOptions {
  purgeHome?: boolean;
}

export interface ValidateProfilesOptions {
  agent?: string;
  name?: string;
}

export interface ResolveEffectiveProfileResult {
  profile: HarnessProfileConfig | null;
  isExplicit: boolean;
}

export interface ProfileStore {
  readonly realHome: string;
  readonly spacesDir: string;
  list(opts?: ListProfilesOptions): HarnessProfileConfig[];
  get(agent: string, name: string): HarnessProfileConfig | null;
  resolveEffective(agent: string, name?: string): ResolveEffectiveProfileResult;
  upsert(profile: HarnessProfileConfig): void;
  remove(agent: string, name: string, opts?: RemoveProfileOptions): boolean;
  validate(opts?: ValidateProfilesOptions): ProfileDiagnostic[];
}

function isSafeSegment(segment: string): boolean {
  if (!segment || segment.startsWith(".")) {
    return false;
  }
  if (
    segment.includes("/") ||
    segment.includes("\\") ||
    segment.includes("..") ||
    segment.includes("\0")
  ) {
    return false;
  }
  return true;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isDirectoryEntry(parentDir: string, dirent: Dirent): boolean {
  if (dirent.isDirectory()) {
    return true;
  }
  if (dirent.isSymbolicLink()) {
    try {
      return statSync(path.join(parentDir, dirent.name)).isDirectory();
    } catch {
      return false;
    }
  }
  return false;
}

function listSubdirs(dir: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith(".") && isDirectoryEntry(dir, entry))
      .map((entry) => entry.name)
      .sort(compareStrings);
  } catch {
    return [];
  }
}

function lstatExists(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function validateJsonFields(
  raw: Record<string, unknown>,
  agent: string,
  name: string,
  profileJsonPath: string,
): ProfileDiagnostic[] {
  const diagnostics: ProfileDiagnostic[] = [];
  const pushInvalid = (field: string, detail: string) => {
    diagnostics.push({
      agent,
      name,
      path: profileJsonPath,
      severity: "error",
      code: "invalid_field",
      message: `Invalid "${field}" in profile.json: ${detail}`,
    });
  };

  if (raw.kind !== undefined) {
    if (typeof raw.kind !== "string" || !VALID_PROFILE_KINDS.has(raw.kind as ProfileKind)) {
      pushInvalid(
        "kind",
        `expected one of ${Array.from(VALID_PROFILE_KINDS).join(", ")}`,
      );
    }
  }

  if (raw.isolation_mode !== undefined) {
    if (
      typeof raw.isolation_mode !== "string" ||
      !VALID_ISOLATION_MODES.has(raw.isolation_mode as ProfileIsolationMode)
    ) {
      pushInvalid(
        "isolation_mode",
        `expected one of ${Array.from(VALID_ISOLATION_MODES).join(", ")}`,
      );
    }
  }

  for (const boolField of ["enabled", "router", "overlay"] as const) {
    if (raw[boolField] !== undefined && typeof raw[boolField] !== "boolean") {
      pushInvalid(boolField, "expected a boolean");
    }
  }

  if (raw.prepend_args !== undefined) {
    if (
      !Array.isArray(raw.prepend_args) ||
      raw.prepend_args.some((item) => typeof item !== "string")
    ) {
      pushInvalid("prepend_args", "expected an array of strings");
    }
  }

  if (raw.env !== undefined) {
    if (
      !isRecord(raw.env) ||
      Object.values(raw.env).some((value) => typeof value !== "string")
    ) {
      pushInvalid("env", "expected an object mapping string keys to string values");
    }
  }

  return diagnostics;
}

function normalizePrivateEntry(raw: string): string {
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (!trimmed) {
    return "";
  }
  const normalized = path.posix.normalize(trimmed).replace(/^\/+/, "").replace(/\/+$/, "");
  return normalized === "." ? "" : normalized;
}

function scanHomeSymlinks(
  dir: string,
  rootHome: string,
  agent: string,
  name: string,
  privateFiles: ReadonlySet<string>,
  diagnostics: ProfileDiagnostic[],
): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      compareStrings(a.name, b.name),
    );
  } catch {
    return;
  }

  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const relPosix = normalizePrivateEntry(path.relative(rootHome, entryPath));
      if ((relPosix && privateFiles.has(relPosix)) || privateFiles.has(entry.name)) {
        diagnostics.push({
          agent,
          name,
          path: entryPath,
          severity: "error",
          code: "symlinked_auth_file",
          message: `Auth file "${entry.name}" must not be a symlink`,
        });
      }
      try {
        statSync(entryPath);
      } catch {
        diagnostics.push({
          agent,
          name,
          path: entryPath,
          severity: "warning",
          code: "dangling_symlink",
          message: `Dangling symlink "${entry.name}" inside profile home`,
        });
      }
      continue;
    }

    if (entry.isDirectory()) {
      scanHomeSymlinks(entryPath, rootHome, agent, name, privateFiles, diagnostics);
    }
  }
}

function inspectProfileHomeDir(
  targetHome: string,
  agent: string,
  name: string,
  privateFiles: ReadonlySet<string>,
  diagnostics: ProfileDiagnostic[],
  inspectedHomes: Set<string>,
): void {
  const resolved = path.resolve(targetHome);
  if (inspectedHomes.has(resolved)) {
    return;
  }
  inspectedHomes.add(resolved);

  if (!lstatExists(targetHome)) {
    return;
  }

  if (process.platform !== "win32") {
    try {
      const homeLstat = lstatSync(targetHome);
      if (!homeLstat.isSymbolicLink() && homeLstat.isDirectory()) {
        if ((homeLstat.mode & 0o077) !== 0) {
          diagnostics.push({
            agent,
            name,
            path: targetHome,
            severity: "warning",
            code: "insecure_permissions",
            message: `Profile home directory has overly permissive mode (${(homeLstat.mode & 0o777).toString(8)})`,
          });
        }
      }
    } catch {
      // Ignore stat errors.
    }
  }

  try {
    const homeLstat = lstatSync(targetHome);
    if (homeLstat.isSymbolicLink()) {
      try {
        statSync(targetHome);
      } catch {
        diagnostics.push({
          agent,
          name,
          path: targetHome,
          severity: "warning",
          code: "dangling_symlink",
          message: "Dangling symlink for profile home directory",
        });
      }
    } else if (homeLstat.isDirectory()) {
      scanHomeSymlinks(targetHome, targetHome, agent, name, privateFiles, diagnostics);
    }
  } catch {
    // Ignore lstat errors.
  }
}

/**
 * Infers the effective `ProfileKind` from explicit `kind` or legacy `router` flag.
 */
export function inferProfileKind(
  profile: Pick<HarnessProfileConfig, "kind" | "router"> | null | undefined,
): ProfileKind {
  if (profile?.kind) {
    return profile.kind;
  }
  if (profile?.router === true) {
    return "router";
  }
  return "subscription";
}

/**
 * Filesystem-backed store for `<spacesDir>/profiles/<agent>/<name>` profiles.
 */
export class FsProfileStore implements ProfileStore {
  readonly realHome: string;
  readonly spacesDir: string;
  private readonly knownAgents?: KnownAgentsMatcher;
  private readonly privateFilesForAgent?: (agent: string) => readonly string[] | undefined;

  constructor(opts?: ProfileStoreOptions) {
    const env = opts?.env ?? process.env;
    this.realHome = realHomeDir(opts?.homeDir, env);
    const explicitSpacesDir = (opts?.spacesDir ?? "").trim();
    const envSpacesDir = opts?.env ? (opts.env.SPACES_DIR ?? "").trim() : "";
    this.spacesDir =
      explicitSpacesDir ||
      envSpacesDir ||
      (opts?.homeDir
        ? path.join(this.realHome, SPACES_CONFIG_DIR_NAME)
        : defaultSpacesDir(this.realHome, env));
    this.knownAgents = opts?.knownAgents;
    this.privateFilesForAgent = opts?.privateFilesForAgent;
  }

  private buildPrivateFileSet(agent: string): ReadonlySet<string> {
    const set = new Set<string>(AUTH_FILE_NAMES);
    const pluginFiles = this.privateFilesForAgent?.(agent);
    if (pluginFiles) {
      for (const file of pluginFiles) {
        const normalized = normalizePrivateEntry(file);
        if (normalized) {
          set.add(normalized);
        }
      }
    }
    return set;
  }

  private profilesRoot(): string {
    return path.join(this.spacesDir, "profiles");
  }

  private isAgentKnown(agent: string): boolean {
    if (!this.knownAgents) {
      return true;
    }
    const norm = agent.trim().toLowerCase();
    if (typeof this.knownAgents === "function") {
      return this.knownAgents(norm) !== undefined;
    }
    return this.knownAgents.has(norm) || this.knownAgents.has(agent);
  }

  private readProfileJson(
    filePath: string,
  ): { ok: true; doc: Record<string, unknown> } | { ok: false; reason: string } {
    try {
      const raw = readFileSync(filePath, "utf8").trim();
      if (!raw) {
        return { ok: false, reason: "profile.json is empty" };
      }
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) {
        return { ok: false, reason: "profile.json root must be a JSON object" };
      }
      return { ok: true, doc: parsed };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `Malformed JSON in profile.json: ${msg}` };
    }
  }

  list(opts?: ListProfilesOptions): HarnessProfileConfig[] {
    const root = this.profilesRoot();
    const filterAgent = opts?.agent?.trim().toLowerCase() || undefined;
    const includeDisabled = opts?.includeDisabled === true;
    const includeDefault = opts?.includeDefault === true;
    const includeImplicitDirs = opts?.includeImplicitDirs === true;

    const results: HarnessProfileConfig[] = [];
    for (const agentDir of listSubdirs(root)) {
      const normAgent = agentDir.toLowerCase();
      if (filterAgent && normAgent !== filterAgent) {
        continue;
      }

      const agentRoot = path.join(root, agentDir);
      for (const profileName of listSubdirs(agentRoot)) {
        if (!includeDefault && profileName.toLowerCase() === "default") {
          continue;
        }

        const profileDir = path.join(agentRoot, profileName);
        const profileJsonPath = path.join(profileDir, "profile.json");
        if (existsSync(profileJsonPath)) {
          const read = this.readProfileJson(profileJsonPath);
          if (!read.ok) {
            continue;
          }
          const profile = normalizeProfileObject(
            read.doc,
            normAgent,
            profileName,
            this.realHome,
            this.spacesDir,
          );
          if (!includeDisabled && !profile.enabled) {
            continue;
          }
          results.push(profile);
        } else if (includeImplicitDirs) {
          const homeDir = path.join(profileDir, "home");
          const shadowHomePath = existsSync(homeDir) ? homeDir : profileDir;
          results.push({
            agent: normAgent,
            name: profileName,
            enabled: true,
            shadowHomePath,
            env: {},
            prependArgs: [],
            router: true,
          });
        }
      }
    }

    results.sort(
      (a, b) => compareStrings(a.agent, b.agent) || compareStrings(a.name, b.name),
    );
    return results;
  }

  get(agent: string, name: string): HarnessProfileConfig | null {
    const ref = parseQualifiedProfileRef(agent, name);
    if (!ref || !isSafeSegment(ref.agent) || !isSafeSegment(ref.name)) {
      return null;
    }

    const profileJsonPath = path.join(
      this.profilesRoot(),
      ref.agent,
      ref.name,
      "profile.json",
    );
    if (!existsSync(profileJsonPath)) {
      return null;
    }
    const read = this.readProfileJson(profileJsonPath);
    if (!read.ok) {
      return null;
    }
    return normalizeProfileObject(
      read.doc,
      ref.agent,
      ref.name,
      this.realHome,
      this.spacesDir,
    );
  }

  resolveEffective(agent: string, name?: string): ResolveEffectiveProfileResult {
    const trimmed = (name ?? "").trim();
    if (trimmed) {
      return {
        profile: this.get(agent, trimmed),
        isExplicit: true,
      };
    }
    return {
      profile: this.get(agent, "default"),
      isExplicit: false,
    };
  }

  upsert(profile: HarnessProfileConfig): void {
    const agent = profile.agent.trim().toLowerCase();
    const name = profile.name.trim();
    if (!isSafeSegment(agent)) {
      throw new Error(`Invalid profile agent name: "${profile.agent}"`);
    }
    if (!isSafeSegment(name)) {
      throw new Error(`Invalid profile name: "${profile.name}"`);
    }

    const profileDir = path.join(this.profilesRoot(), agent, name);
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    chmodSync(profileDir, 0o700);

    const doc: Record<string, unknown> = {
      agent,
      name,
      enabled: Boolean(profile.enabled),
      router: Boolean(profile.router),
      prepend_args: Array.isArray(profile.prependArgs) ? [...profile.prependArgs] : [],
      env: isRecord(profile.env) ? { ...profile.env } : {},
    };
    if (profile.displayName !== undefined) doc.display_name = profile.displayName;
    if (profile.binaryPath !== undefined) doc.binary_path = profile.binaryPath;
    if (profile.homePath !== undefined) doc.home_path = profile.homePath;
    if (profile.shadowHomePath !== undefined) doc.shadow_home_path = profile.shadowHomePath;
    if (profile.overlay !== undefined) doc.overlay = profile.overlay;
    if (profile.kind !== undefined) doc.kind = profile.kind;
    if (profile.isolationMode !== undefined) doc.isolation_mode = profile.isolationMode;

    const payload = `${JSON.stringify(doc, null, 2)}\n`;
    const targetPath = path.join(profileDir, "profile.json");
    const tmpPath = path.join(profileDir, `.profile.json.${randomUUID()}.tmp`);

    try {
      writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, targetPath);
    } catch (err) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup error.
      }
      throw err;
    }
  }

  remove(agent: string, name: string, opts?: RemoveProfileOptions): boolean {
    const ref = parseQualifiedProfileRef(agent, name);
    if (!ref || !isSafeSegment(ref.agent) || !isSafeSegment(ref.name)) {
      return false;
    }

    const profileDir = path.join(this.profilesRoot(), ref.agent, ref.name);
    const profileJsonPath = path.join(profileDir, "profile.json");
    const purgeHome = opts?.purgeHome === true;

    if (purgeHome) {
      if (!lstatExists(profileDir)) {
        return false;
      }
      rmSync(profileDir, { recursive: true, force: true });
      return true;
    }

    if (!lstatExists(profileJsonPath)) {
      return false;
    }
    unlinkSync(profileJsonPath);

    const homeDir = path.join(profileDir, "home");
    if (!lstatExists(homeDir)) {
      rmSync(profileDir, { recursive: true, force: true });
    }
    return true;
  }

  validate(opts?: ValidateProfilesOptions): ProfileDiagnostic[] {
    const root = this.profilesRoot();
    if (!existsSync(root)) {
      return [];
    }

    const filterAgent = opts?.agent?.trim().toLowerCase() || undefined;
    let filterName = opts?.name?.trim() || undefined;
    if (filterName && filterAgent) {
      const ref = parseQualifiedProfileRef(filterAgent, filterName);
      if (!ref) {
        return [];
      }
      filterName = ref.name;
    }

    const diagnostics: ProfileDiagnostic[] = [];
    for (const agentDir of listSubdirs(root)) {
      const normAgent = agentDir.toLowerCase();
      if (filterAgent && normAgent !== filterAgent) {
        continue;
      }

      const agentRoot = path.join(root, agentDir);
      for (const profileName of listSubdirs(agentRoot)) {
        if (filterName && profileName !== filterName) {
          continue;
        }

        const profileDir = path.join(agentRoot, profileName);
        const profileJsonPath = path.join(profileDir, "profile.json");
        const hasProfileJson = lstatExists(profileJsonPath);

        let parsedDoc: Record<string, unknown> | null = null;
        if (hasProfileJson) {
          const read = this.readProfileJson(profileJsonPath);
          if (!read.ok) {
            diagnostics.push({
              agent: normAgent,
              name: profileName,
              path: profileJsonPath,
              severity: "error",
              code: "invalid_json",
              message: read.reason,
            });
          } else {
            parsedDoc = read.doc;
            diagnostics.push(
              ...validateJsonFields(parsedDoc, normAgent, profileName, profileJsonPath),
            );
            if (parsedDoc.enabled === false) {
              diagnostics.push({
                agent: normAgent,
                name: profileName,
                path: profileJsonPath,
                severity: "warning",
                code: "disabled",
                message: `Profile "${normAgent}/${profileName}" is disabled`,
              });
            }
          }
        }

        if (this.knownAgents) {
          const declaredAgent = parsedDoc
            ? nonEmptyString(parsedDoc.agent)?.toLowerCase()
            : undefined;
          const agentToCheck = declaredAgent ?? normAgent;
          if (!this.isAgentKnown(agentToCheck)) {
            diagnostics.push({
              agent: normAgent,
              name: profileName,
              path: hasProfileJson ? profileJsonPath : profileDir,
              severity: "warning",
              code: "unknown_agent",
              message: `Unknown agent "${agentToCheck}"`,
            });
          }
        }

        if (process.platform !== "win32") {
          try {
            const dirStat = statSync(profileDir);
            if ((dirStat.mode & 0o077) !== 0) {
              diagnostics.push({
                agent: normAgent,
                name: profileName,
                path: profileDir,
                severity: "warning",
                code: "insecure_permissions",
                message: `Profile directory has overly permissive mode (${(dirStat.mode & 0o777).toString(8)})`,
              });
            }
          } catch {
            // Ignore stat errors on transient paths.
          }
        }

        const privateFiles = this.buildPrivateFileSet(normAgent);
        const inspectedHomes = new Set<string>([path.resolve(profileDir)]);
        const homeDir = path.join(profileDir, "home");
        inspectProfileHomeDir(
          homeDir,
          normAgent,
          profileName,
          privateFiles,
          diagnostics,
          inspectedHomes,
        );

        if (parsedDoc) {
          const normalized = normalizeProfileObject(
            parsedDoc,
            normAgent,
            profileName,
            this.realHome,
            this.spacesDir,
          );
          if (normalized.shadowHomePath) {
            inspectProfileHomeDir(
              normalized.shadowHomePath,
              normAgent,
              profileName,
              privateFiles,
              diagnostics,
              inspectedHomes,
            );
          }
          if (
            normalized.homePath &&
            !isSharedDefaultHomePath(normAgent, normalized.homePath, this.realHome)
          ) {
            inspectProfileHomeDir(
              normalized.homePath,
              normAgent,
              profileName,
              privateFiles,
              diagnostics,
              inspectedHomes,
            );
          }
        }
      }
    }

    return diagnostics;
  }
}

export function createProfileStore(opts?: ProfileStoreOptions): FsProfileStore {
  return new FsProfileStore(opts);
}
