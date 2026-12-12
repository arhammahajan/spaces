import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";

export interface SessionTransferRequest {
  sessionId: string;
  fromConfigDir: string;
  toConfigDir: string;
  cwd?: string;
  overwrite?: boolean;
}

export interface SessionTransferResult {
  sessionId: string;
  rootPath: string;
  copiedFiles: string[];
  skippedExisting: boolean;
}

interface ValidatedTransferRequest {
  sessionId: string;
  fromConfigDir: string;
  toConfigDir: string;
  cwd?: string;
  overwrite: boolean;
}

function validateTransferRequest(req: SessionTransferRequest): ValidatedTransferRequest {
  const sessionId = typeof req.sessionId === "string" ? req.sessionId.trim() : "";
  if (!sessionId) {
    throw new Error("sessionId must be a non-empty string");
  }
  if (
    sessionId.includes("/") ||
    sessionId.includes("\\") ||
    sessionId.includes("..") ||
    sessionId.includes("\0")
  ) {
    throw new Error(`Invalid sessionId "${req.sessionId}": path separators and ".." are not allowed`);
  }

  const fromConfigDir = typeof req.fromConfigDir === "string" ? req.fromConfigDir.trim() : "";
  if (!fromConfigDir) {
    throw new Error("fromConfigDir must be a non-empty string");
  }

  const toConfigDir = typeof req.toConfigDir === "string" ? req.toConfigDir.trim() : "";
  if (!toConfigDir) {
    throw new Error("toConfigDir must be a non-empty string");
  }

  return {
    sessionId,
    fromConfigDir,
    toConfigDir,
    cwd: req.cwd,
    overwrite: Boolean(req.overwrite),
  };
}

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function encodeClaudeSlug(cwd: string): string[] {
  const trimmed = cwd.trim();
  if (!trimmed) {
    return [];
  }
  const normalized = trimmed.length > 1 ? trimmed.replace(/[\\/]+$/, "") : trimmed;
  const primary = normalized.replaceAll(/[^A-Za-z0-9]/g, "-");
  const raw = cwd.replaceAll(/[^A-Za-z0-9]/g, "-");
  return primary === raw ? [primary] : [primary, raw];
}

function collectFilesRecursive(dirPath: string): string[] {
  if (!isDirectory(dirPath)) {
    return [];
  }
  const out: string[] = [];
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (isDirectory(fullPath)) {
      out.push(...collectFilesRecursive(fullPath));
    } else if (isRegularFile(fullPath)) {
      out.push(fullPath);
    }
  }
  return out;
}

function copyDirectoryTreeAtomic(
  srcDir: string,
  destDir: string,
  copiedFiles: string[],
): void {
  const files = collectFilesRecursive(srcDir);
  for (const srcFile of files) {
    const rel = path.relative(srcDir, srcFile);
    const destFile = path.join(destDir, rel);
    copyFileAtomic(srcFile, destFile);
    copiedFiles.push(destFile);
  }
}

/**
 * Atomically copies `src` to `dest` by writing to a sibling temp file with
 * mode `0o600` and renaming into place.
 */
export function copyFileAtomic(src: string, dest: string): void {
  mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const data = readFileSync(src);
  const tmpPath = `${dest}.tmp-${randomUUID()}`;
  try {
    writeFileSync(tmpPath, data, { mode: 0o600 });
    renameSync(tmpPath, dest);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Preserve the original failure rather than masking it with cleanup errors.
    }
    throw err;
  }
}

function findClaudeSessionSource(
  fromConfigDir: string,
  sessionId: string,
  cwd?: string,
): { slug: string; rootPath: string } {
  const projectsRoot = path.join(fromConfigDir, "projects");
  const fileName = `${sessionId}.jsonl`;

  if (cwd) {
    for (const slug of encodeClaudeSlug(cwd)) {
      const candidate = path.join(projectsRoot, slug, fileName);
      if (isRegularFile(candidate)) {
        return { slug, rootPath: candidate };
      }
    }
  }

  if (isDirectory(projectsRoot)) {
    const entries = readdirSync(projectsRoot, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const projDir = path.join(projectsRoot, entry.name);
      if (!isDirectory(projDir)) {
        continue;
      }
      const candidate = path.join(projDir, fileName);
      if (isRegularFile(candidate)) {
        return { slug: entry.name, rootPath: candidate };
      }
    }
  }

  throw new Error(`Claude session "${sessionId}" not found under ${projectsRoot}`);
}

/**
 * Transfers a Claude Code session transcript and its companion directories
 * (`projects/<slug>/<sessionId>/` and `file-history/<sessionId>/`) between
 * profile config directories, writing companion files before the root `.jsonl`.
 */
export function transferClaudeSession(req: SessionTransferRequest): SessionTransferResult {
  const { sessionId, fromConfigDir, toConfigDir, cwd, overwrite } = validateTransferRequest(req);
  const { slug, rootPath: srcRoot } = findClaudeSessionSource(fromConfigDir, sessionId, cwd);

  const destRoot = path.join(toConfigDir, "projects", slug, `${sessionId}.jsonl`);
  if (existsSync(destRoot) && !overwrite) {
    return {
      sessionId,
      rootPath: destRoot,
      copiedFiles: [],
      skippedExisting: true,
    };
  }

  const copiedFiles: string[] = [];

  // Copy companion directories before the root transcript so readers never observe
  // a root session without its subagents or file-history metadata.
  const srcSubagentsDir = path.join(fromConfigDir, "projects", slug, sessionId);
  const destSubagentsDir = path.join(toConfigDir, "projects", slug, sessionId);
  copyDirectoryTreeAtomic(srcSubagentsDir, destSubagentsDir, copiedFiles);

  const srcFileHistoryDir = path.join(fromConfigDir, "file-history", sessionId);
  const destFileHistoryDir = path.join(toConfigDir, "file-history", sessionId);
  copyDirectoryTreeAtomic(srcFileHistoryDir, destFileHistoryDir, copiedFiles);

  copyFileAtomic(srcRoot, destRoot);
  copiedFiles.push(destRoot);

  return {
    sessionId,
    rootPath: destRoot,
    copiedFiles,
    skippedExisting: false,
  };
}

function findCodexSessionSource(fromConfigDir: string, sessionId: string): string {
  const searchRoots = [
    path.join(fromConfigDir, "sessions"),
    path.join(fromConfigDir, "archived_sessions"),
  ];

  const allJsonlFiles: string[] = [];
  for (const root of searchRoots) {
    for (const filePath of collectFilesRecursive(root)) {
      if (path.basename(filePath).endsWith(".jsonl")) {
        allJsonlFiles.push(filePath);
      }
    }
  }

  // Prefer exact `<sessionId>.jsonl` or `rollout-...-<sessionId>.jsonl` before
  // broader substring matches to avoid prefix collisions (e.g. `id-1` vs `id-10`).
  const exactSuffixMatch = allJsonlFiles.find((filePath) => {
    const base = path.basename(filePath);
    return base === `${sessionId}.jsonl` || base.endsWith(`-${sessionId}.jsonl`);
  });
  if (exactSuffixMatch) {
    return exactSuffixMatch;
  }

  const substringMatch = allJsonlFiles.find((filePath) => {
    const base = path.basename(filePath);
    return (
      base === `${sessionId}.jsonl` ||
      (base.startsWith("rollout-") && base.includes(sessionId)) ||
      base.includes(sessionId)
    );
  });
  if (substringMatch) {
    return substringMatch;
  }

  throw new Error(`Codex session "${sessionId}" not found under ${fromConfigDir}`);
}

/**
 * Transfers a Codex rollout transcript from `<fromConfigDir>/sessions` or
 * `<fromConfigDir>/archived_sessions` to `<toConfigDir>`, preserving its relative layout.
 */
export function transferCodexSession(req: SessionTransferRequest): SessionTransferResult {
  const { sessionId, fromConfigDir, toConfigDir, overwrite } = validateTransferRequest(req);
  const srcRoot = findCodexSessionSource(fromConfigDir, sessionId);
  const relPath = path.relative(fromConfigDir, srcRoot);
  const destRoot = path.join(toConfigDir, relPath);

  if (existsSync(destRoot) && !overwrite) {
    return {
      sessionId,
      rootPath: destRoot,
      copiedFiles: [],
      skippedExisting: true,
    };
  }

  copyFileAtomic(srcRoot, destRoot);
  return {
    sessionId,
    rootPath: destRoot,
    copiedFiles: [destRoot],
    skippedExisting: false,
  };
}

/**
 * Dispatches a cross-profile session transcript transfer for the given agent.
 */
export function transferAgentSession(
  agent: string,
  req: SessionTransferRequest,
): SessionTransferResult {
  const normalized = agent.trim().toLowerCase();
  switch (normalized) {
    case "claude":
      return transferClaudeSession(req);
    case "codex":
      return transferCodexSession(req);
    default:
      throw new Error(`Unsupported agent for session transfer: "${agent}"`);
  }
}
