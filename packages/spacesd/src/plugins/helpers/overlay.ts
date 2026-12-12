import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import * as path from "node:path";
import { expandHomePath } from "../profiles";

export const SHARED_SKILLS_DOTFILES_REL = path.join("agents", ".agents", "skills");

export const DEFAULT_PRIVATE_AUTH_FILES = ["auth.json", "auth.lock", ".credentials.json"] as const;

const MAX_PRUNE_DEPTH = 4;

export interface SharedConfigLink {
  /** Destination path relative to `<shadowHome>`. */
  shadowRel: string;
  /** Preferred path relative to `<realHome>` (typically stowed from `~/dev/dots`). */
  homeRel?: string;
  /** Fallback path relative to the dotfiles root (e.g. `~/dev/dots`). */
  dotfilesRel?: string;
  /** When true, target must be a directory (e.g. shared skills). */
  dirOnly?: boolean;
  /** Base links (such as lifecycle hooks) stay active even when `overlay: false`. */
  base?: boolean;
}

export interface MaterializeProfileOverlayOptions {
  /** Isolated profile shadow home under `~/.spaces/profiles/...`. */
  shadowHome: string;
  /** User's real home directory (`$HOME`). */
  realHome: string;
  /** Declarative shared config/skill links to materialize for this harness. */
  links: readonly SharedConfigLink[];
  /** Process environment (used to honor `$DOTFILES_DIR` / `$HARNESS_DOTFILES`). */
  env?: Record<string, string | undefined>;
  /**
   * When false, only base links (such as lifecycle hooks) are materialized;
   * defaults to true.
   */
  overlay?: boolean;
  /**
   * Filenames or normalized relative paths under `shadowHome` that MUST NEVER
   * be symlinked; defaults to `DEFAULT_PRIVATE_AUTH_FILES`.
   */
  privateFiles?: readonly string[];
  /**
   * When true (default), prune broken symlinks inside `shadowHome` whose
   * resolved target lies under `realHome` or any resolved dotfiles root.
   */
  pruneDangling?: boolean;
  /**
   * When true (default), enforce `0o700` permissions on `shadowHome` (and its
   * parent profile directory when `path.basename(shadowHome) === "home"`).
   */
  enforcePermissions?: boolean;
  /** Optional explicit dotfiles root override; otherwise uses `resolveDotfilesRoots`. */
  dotfilesRoots?: readonly string[];
  /** Canonical agent ID used to look up per-agent keys in `extraOverlaySources`. */
  agent?: string;
  /** Optional extra overlay source overrides keyed by `<agent>/<shadowRel>` or `<shadowRel>`. */
  extraOverlaySources?: Record<string, string>;
}

export interface MaterializeProfileOverlayResult {
  linked: string[];
  pruned: string[];
  skippedPrivate: string[];
}

/**
 * Resolves candidate dotfiles checkout roots from `$DOTFILES_DIR`,
 * `$HARNESS_DOTFILES`, and standard locations under `realHome`.
 */
export function resolveDotfilesRoots(
  realHome: string,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const roots: string[] = [];
  const add = (raw?: string) => {
    const trimmed = (raw ?? "").trim();
    if (!trimmed) return;
    const expanded = path.resolve(expandHomePath(trimmed, realHome));
    if (!roots.includes(expanded)) {
      roots.push(expanded);
    }
  };
  add(env.DOTFILES_DIR);
  add(env.HARNESS_DOTFILES);
  if (realHome) {
    add(path.join(realHome, "dev", "dots"));
    add(path.join(realHome, "dots"));
    add(path.join(realHome, ".dotfiles"));
  }
  return roots;
}

function normalizeExplicitRoots(roots: readonly string[], realHome: string): string[] {
  const out: string[] = [];
  for (const raw of roots) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const expanded = path.resolve(expandHomePath(trimmed, realHome));
    if (!out.includes(expanded)) {
      out.push(expanded);
    }
  }
  return out;
}

function tryRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/**
 * Resolves symlinks along the deepest existing ancestor of a broken target path
 * so `/tmp/...` vs `/private/tmp/...` comparisons remain accurate on macOS.
 */
function tryRealpathClosestAncestor(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  let cursor = resolved;
  const tail: string[] = [];
  while (true) {
    if (existsSync(cursor)) {
      const base = tryRealpath(cursor);
      return tail.length > 0 ? path.join(base, ...tail) : base;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
}

function isPathInside(targetPath: string, rootPath: string): boolean {
  const rel = path.relative(rootPath, targetPath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isPathUnderAnyRoot(targetPath: string, roots: readonly string[]): boolean {
  const resolvedTarget = path.resolve(targetPath);
  for (const root of roots) {
    if (resolvedTarget === root || isPathInside(resolvedTarget, root)) {
      return true;
    }
  }
  return false;
}

function collectAllowedRoots(realHome: string, dotfilesRoots: readonly string[]): string[] {
  const roots: string[] = [];
  const addRoot = (raw: string) => {
    if (!raw) return;
    const resolved = path.resolve(raw);
    if (!roots.includes(resolved)) {
      roots.push(resolved);
    }
    const real = tryRealpath(resolved);
    if (!roots.includes(real)) {
      roots.push(real);
    }
  };
  if (realHome) {
    addRoot(realHome);
  }
  for (const root of dotfilesRoots) {
    addRoot(root);
  }
  return roots;
}

function normalizeRelPath(relPath: string): string {
  const trimmed = relPath.trim().replaceAll("\\", "/");
  if (!trimmed) return "";
  const normalized = path.posix.normalize(trimmed).replace(/^\/+/, "").replace(/\/+$/, "");
  return normalized === "." ? "" : normalized;
}

function isPrivatePath(
  shadowRel: string,
  dest: string,
  privateSet: ReadonlySet<string>,
): boolean {
  if (privateSet.size === 0) return false;
  const normShadowRel = normalizeRelPath(shadowRel);
  const baseName = path.basename(dest);
  return privateSet.has(normShadowRel) || privateSet.has(baseName);
}

function enforceShadowPermissions(shadowHome: string): void {
  if (process.platform === "win32") {
    return;
  }
  const resolvedShadow = path.resolve(shadowHome);
  try {
    chmodSync(resolvedShadow, 0o700);
  } catch {
    // Best-effort on filesystems/platforms that ignore POSIX mode bits.
  }
  if (path.basename(resolvedShadow) === "home") {
    try {
      chmodSync(path.dirname(resolvedShadow), 0o700);
    } catch {
      // Best-effort on parent profile directory.
    }
  }
}

function walkAndPruneDangling(
  dir: string,
  depth: number,
  allowedRoots: readonly string[],
  pruned: string[],
): void {
  if (depth >= MAX_PRUNE_DEPTH) {
    return;
  }
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    let isSymlink = entry.isSymbolicLink();
    let isDir = entry.isDirectory();
    if (!isSymlink && !isDir) {
      try {
        const st = lstatSync(entryPath);
        isSymlink = st.isSymbolicLink();
        isDir = st.isDirectory();
      } catch {
        continue;
      }
    }
    if (isSymlink) {
      let broken = false;
      try {
        statSync(entryPath);
      } catch {
        broken = true;
      }
      if (!broken) {
        continue;
      }
      try {
        const rawTarget = readlinkSync(entryPath);
        const resolvedTarget = path.isAbsolute(rawTarget)
          ? path.resolve(rawTarget)
          : path.resolve(path.dirname(entryPath), rawTarget);
        const canonicalTarget = tryRealpathClosestAncestor(resolvedTarget);
        if (
          isPathUnderAnyRoot(resolvedTarget, allowedRoots) ||
          isPathUnderAnyRoot(canonicalTarget, allowedRoots)
        ) {
          unlinkSync(entryPath);
          pruned.push(entryPath);
        }
      } catch {
        // Ignore unreadable or unremovable symlinks.
      }
    } else if (isDir) {
      walkAndPruneDangling(entryPath, depth + 1, allowedRoots, pruned);
    }
  }
}

function resolveExtraOverlaySource(
  shadowRel: string,
  realHome: string,
  agent?: string,
  extraOverlaySources?: Record<string, string>,
): string | undefined {
  if (!extraOverlaySources) {
    return undefined;
  }
  const normShadowRel = normalizeRelPath(shadowRel);
  const normAgent = agent?.trim().toLowerCase();
  const lookupKeys: string[] = [];
  if (normAgent) {
    if (normShadowRel) {
      lookupKeys.push(`${normAgent}/${normShadowRel}`);
    }
    lookupKeys.push(`${normAgent}/${shadowRel}`);
  }
  if (normShadowRel) {
    lookupKeys.push(normShadowRel);
  }
  lookupKeys.push(shadowRel);

  for (const key of lookupKeys) {
    const raw = extraOverlaySources[key];
    if (typeof raw !== "string") {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const expanded = expandHomePath(trimmed, realHome);
    return path.isAbsolute(expanded) || !realHome
      ? path.resolve(expanded)
      : path.resolve(realHome, expanded);
  }
  return undefined;
}

function resolveSharedTarget(
  link: SharedConfigLink,
  realHome: string,
  dotfilesRoots: readonly string[],
  destPath: string,
  agent?: string,
  extraOverlaySources?: Record<string, string>,
): { target: string; isDir: boolean } | null {
  const candidates: string[] = [];
  const extraSource = resolveExtraOverlaySource(
    link.shadowRel,
    realHome,
    agent,
    extraOverlaySources,
  );
  if (extraSource) {
    candidates.push(extraSource);
  }
  if (link.homeRel && realHome) {
    candidates.push(path.join(realHome, link.homeRel));
  }
  if (link.dotfilesRel) {
    for (const root of dotfilesRoots) {
      candidates.push(path.join(root, link.dotfilesRel));
    }
  }

  const resolvedDest = path.resolve(destPath);
  const realDest = path.join(tryRealpath(path.dirname(resolvedDest)), path.basename(resolvedDest));
  for (const cand of candidates) {
    if (!existsSync(cand)) {
      continue;
    }
    let st;
    try {
      st = statSync(cand);
    } catch {
      continue;
    }
    if (link.dirOnly && !st.isDirectory()) {
      continue;
    }
    if (!link.dirOnly && st.isDirectory()) {
      continue;
    }
    const target = tryRealpath(cand);
    if (target === resolvedDest || target === realDest) {
      continue;
    }
    return { target, isDir: st.isDirectory() };
  }
  return null;
}

function isEmptyDir(dirPath: string): boolean {
  try {
    return readdirSync(dirPath).length === 0;
  } catch {
    return false;
  }
}

/**
 * Hardened, agent-agnostic overlay helper that symlinks shared static configs
 * and skills into an isolated profile shadow home while enforcing strict `0700`
 * permissions, protecting private credential files, pruning dangling overlay
 * symlinks, and preserving non-empty per-profile files and directories.
 */
export function materializeProfileOverlay(
  opts: MaterializeProfileOverlayOptions,
): MaterializeProfileOverlayResult {
  const shadowHome = opts.shadowHome.trim();
  const realHome = opts.realHome.trim();
  if (!shadowHome) {
    return { linked: [], pruned: [], skippedPrivate: [] };
  }

  const enforcePermissions = opts.enforcePermissions !== false;
  mkdirSync(shadowHome, { recursive: true, mode: 0o700 });
  if (enforcePermissions) {
    enforceShadowPermissions(shadowHome);
  }

  const env = opts.env ?? process.env;
  const dotfilesRoots = opts.dotfilesRoots
    ? normalizeExplicitRoots(opts.dotfilesRoots, realHome)
    : resolveDotfilesRoots(realHome, env);

  const linked: string[] = [];
  const pruned: string[] = [];
  const skippedPrivate: string[] = [];

  if (opts.pruneDangling !== false) {
    const allowedRoots = collectAllowedRoots(realHome, dotfilesRoots);
    if (allowedRoots.length > 0) {
      walkAndPruneDangling(shadowHome, 0, allowedRoots, pruned);
    }
  }

  const includeAll = opts.overlay !== false;
  const privateSet = new Set(
    (opts.privateFiles ?? DEFAULT_PRIVATE_AUTH_FILES)
      .map(normalizeRelPath)
      .filter(Boolean),
  );
  const resolvedShadowHome = path.resolve(shadowHome);

  for (const link of opts.links) {
    if (!includeAll && !link.base) {
      continue;
    }
    const dest = path.join(shadowHome, link.shadowRel);
    if (!isPathInside(path.resolve(dest), resolvedShadowHome)) {
      continue;
    }
    if (isPrivatePath(link.shadowRel, dest, privateSet)) {
      skippedPrivate.push(dest);
      continue;
    }

    const resolved = resolveSharedTarget(
      link,
      realHome,
      dotfilesRoots,
      dest,
      opts.agent,
      opts.extraOverlaySources,
    );
    if (!resolved) {
      continue;
    }

    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });

    let existingStat;
    try {
      existingStat = lstatSync(dest);
    } catch {
      existingStat = null;
    }

    if (existingStat) {
      if (existingStat.isSymbolicLink()) {
        try {
          const rawLink = readlinkSync(dest);
          const curTarget = path.isAbsolute(rawLink)
            ? path.resolve(rawLink)
            : path.resolve(path.dirname(dest), rawLink);
          if (curTarget === resolved.target) {
            linked.push(dest);
            continue;
          }
        } catch {
          // Replace unreadable symlink below.
        }
        unlinkSync(dest);
      } else if (resolved.isDir && existingStat.isDirectory() && isEmptyDir(dest)) {
        rmdirSync(dest);
      } else if (!resolved.isDir && existingStat.isFile() && existingStat.size === 0) {
        unlinkSync(dest);
      } else {
        // Preserve non-empty per-profile config rather than overwriting it.
        continue;
      }
    }

    symlinkSync(resolved.target, dest);
    linked.push(dest);
  }

  return { linked, pruned, skippedPrivate };
}
