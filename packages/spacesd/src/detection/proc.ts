import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { harnessProfileFromArgv } from "../resurrect/capture";
import {
  defaultDetectionRegistry,
  isShellCommand,
  normalizeCommand,
  type DetectionRegistry,
} from "./policies";

export interface PaneProcReader {
  platform?: NodeJS.Platform;
  exists(filePath: string): boolean;
  listDir(dirPath: string): string[];
  readText(filePath: string): string | null;
  readBuffer(filePath: string): Uint8Array | null;
}

export interface PaneProcessInspection {
  foregroundCmd: string;
  childProcessCount: number;
}

export interface ProcStatPgrp {
  pgrp: number;
  tpgid: number;
}

function createLinuxPaneProcReader(): PaneProcReader {
  return {
    platform: process.platform,
    exists(filePath: string): boolean {
      try {
        return existsSync(filePath);
      } catch {
        return false;
      }
    },
    listDir(dirPath: string): string[] {
      try {
        return readdirSync(dirPath);
      } catch {
        return [];
      }
    },
    readText(filePath: string): string | null {
      try {
        return readFileSync(filePath, "utf8");
      } catch {
        return null;
      }
    },
    readBuffer(filePath: string): Uint8Array | null {
      try {
        return readFileSync(filePath);
      } catch {
        return null;
      }
    },
  };
}

const DEFAULT_READER = createLinuxPaneProcReader();

function splitNulStrings(raw: Uint8Array | null): string[] {
  if (!raw || raw.byteLength === 0) {
    return [];
  }
  const text = new TextDecoder("utf-8").decode(raw);
  const parts = text.split("\0");
  const out: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed !== "") {
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Reports whether `/proc/<rootPid>` exists on Linux. Returns `false` on
 * non-Linux platforms or for synthetic/invalid PIDs (`<= 1`).
 */
export function procIsLive(rootPid: number, reader: PaneProcReader = DEFAULT_READER): boolean {
  if ((reader.platform ?? process.platform) !== "linux") {
    return false;
  }
  if (!Number.isInteger(rootPid) || rootPid <= 1) {
    return false;
  }
  return reader.exists(`/proc/${rootPid}`);
}

/**
 * Reads direct child PIDs of `pid` from `/proc/<pid>/task/*\/children`.
 */
export function procChildren(pid: number, reader: PaneProcReader = DEFAULT_READER): number[] {
  if ((reader.platform ?? process.platform) !== "linux" || !Number.isInteger(pid) || pid <= 1) {
    return [];
  }
  const taskDir = `/proc/${pid}/task`;
  const tids = reader.listDir(taskDir);
  if (tids.length === 0) {
    return [];
  }
  const seen = new Set<number>();
  const out: number[] = [];
  for (const tid of tids) {
    const raw = reader.readText(`${taskDir}/${tid}/children`);
    if (!raw) {
      continue;
    }
    for (const token of raw.trim().split(/\s+/)) {
      if (!token) {
        continue;
      }
      const child = Number.parseInt(token, 10);
      if (Number.isInteger(child) && child > 1 && !seen.has(child)) {
        seen.add(child);
        out.push(child);
      }
    }
  }
  return out;
}

function agentFromProc(
  pid: number,
  registry: DetectionRegistry,
  reader: PaneProcReader,
): string {
  const base = `/proc/${pid}`;
  const comm = reader.readText(`${base}/comm`);
  if (comm) {
    const norm = normalizeCommand(comm);
    if (norm !== "" && registry.isKnownAgent(norm)) {
      return registry.canonicalOrNormalized(norm);
    }
  }

  const parts = splitNulStrings(reader.readBuffer(`${base}/cmdline`));
  if (parts.length === 0) {
    return "";
  }

  // Inspect argv[0], then script/entrypoint arguments (e.g. `node /path/to/claude`,
  // `harness muse`, `python -m kimi_cli`). Skip flags starting with '-'.
  let checked = 0;
  for (const arg of parts) {
    if (arg.startsWith("-")) {
      continue;
    }
    const norm = normalizeCommand(arg);
    if (norm !== "" && registry.isKnownAgent(norm)) {
      return registry.canonicalOrNormalized(norm);
    }
    // Check path segments for versioned binaries like `~/.local/share/claude/versions/2.1.76`.
    if (arg.includes("/")) {
      for (const seg of arg.split("/")) {
        if (!seg) {
          continue;
        }
        const segNorm = normalizeCommand(seg);
        if (segNorm !== "" && registry.isKnownAgent(segNorm)) {
          return registry.canonicalOrNormalized(segNorm);
        }
      }
    }
    checked += 1;
    if (checked >= 4) {
      break;
    }
  }
  return "";
}

/**
 * Inspects `rootPid` and its descendant processes (via `/proc/<pid>/task/*\/children`,
 * up to 4 levels deep) and returns the canonical ID of the first known coding
 * agent found in `comm` or `cmdline` argv.
 */
export function detectDescendantAgent(
  rootPid: number,
  registry: DetectionRegistry = defaultDetectionRegistry(),
  reader: PaneProcReader = DEFAULT_READER,
): string {
  if ((reader.platform ?? process.platform) !== "linux" || !Number.isInteger(rootPid) || rootPid <= 1) {
    return "";
  }
  const direct = agentFromProc(rootPid, registry, reader);
  if (direct !== "") {
    return direct;
  }

  const visited = new Set<number>([rootPid]);
  let frontier: number[] = [rootPid];
  for (let depth = 0; depth < 4 && frontier.length > 0; depth += 1) {
    const next: number[] = [];
    for (const pid of frontier) {
      for (const child of procChildren(pid, reader)) {
        if (visited.has(child)) {
          continue;
        }
        visited.add(child);
        const agent = agentFromProc(child, registry, reader);
        if (agent !== "") {
          return agent;
        }
        next.push(child);
      }
    }
    frontier = next;
  }
  return "";
}

/**
 * Extracts a harness profile name from NUL-delimited `/proc/<pid>/cmdline` and
 * `/proc/<pid>/environ` buffers, preferring argv flags first and then
 * `HARNESS_PROFILE=<name>`.
 */
export function extractProfileFromProcData(
  cmdline: Uint8Array | null,
  environ: Uint8Array | null,
): string {
  const argv = splitNulStrings(cmdline);
  if (argv.length > 0) {
    const prof = harnessProfileFromArgv(argv).trim();
    if (prof !== "") {
      return prof;
    }
  }
  if (environ && environ.byteLength > 0) {
    const entries = new TextDecoder("utf-8").decode(environ).split("\0");
    for (const entry of entries) {
      if (entry.startsWith("HARNESS_PROFILE=")) {
        const prof = entry.slice("HARNESS_PROFILE=".length).trim();
        if (prof !== "") {
          return prof;
        }
      }
    }
  }
  return "";
}

function profileFromProc(pid: number, reader: PaneProcReader): string {
  const base = `/proc/${pid}`;
  return extractProfileFromProcData(
    reader.readBuffer(`${base}/cmdline`),
    reader.readBuffer(`${base}/environ`),
  );
}

/**
 * Walks `rootPid` and its descendants (up to depth 4, max 64 nodes) via `/proc`
 * to recover the active harness profile when `@spaces_profile` is unset.
 */
export function detectDescendantProfile(
  rootPid: number,
  reader: PaneProcReader = DEFAULT_READER,
): string {
  if ((reader.platform ?? process.platform) !== "linux" || !Number.isInteger(rootPid) || rootPid <= 1) {
    return "";
  }
  const direct = profileFromProc(rootPid, reader);
  if (direct !== "") {
    return direct;
  }
  const visited = new Set<number>([rootPid]);
  let frontier: number[] = [rootPid];
  const maxNodes = 64;
  let seen = 1;

  for (let depth = 0; depth < 4 && frontier.length > 0 && seen < maxNodes; depth += 1) {
    const next: number[] = [];
    for (const pid of frontier) {
      for (const child of procChildren(pid, reader)) {
        if (child <= 1 || visited.has(child)) {
          continue;
        }
        visited.add(child);
        seen += 1;
        const prof = profileFromProc(child, reader);
        if (prof !== "") {
          return prof;
        }
        if (seen >= maxNodes) {
          break;
        }
        next.push(child);
      }
      if (seen >= maxNodes) {
        break;
      }
    }
    frontier = next;
  }
  return "";
}

/**
 * Extracts `pgrp` (field 5) and `tpgid` (field 8) from `/proc/<pid>/stat`,
 * handling `comm` names containing spaces or parentheses by splitting after
 * the last `)`.
 */
export function parseProcStatPgrp(raw: string): ProcStatPgrp | null {
  const idx = raw.lastIndexOf(")");
  if (idx < 0 || idx + 1 >= raw.length) {
    return null;
  }
  // Fields after ")": [0]=state, [1]=ppid, [2]=pgrp, [3]=session, [4]=tty_nr, [5]=tpgid
  const fields = raw.slice(idx + 1).trim().split(/\s+/);
  if (fields.length <= 5) {
    return null;
  }
  const pgrp = Number.parseInt(fields[2]!, 10);
  const tpgid = Number.parseInt(fields[5]!, 10);
  if (!Number.isFinite(pgrp) || !Number.isFinite(tpgid)) {
    return null;
  }
  return { pgrp, tpgid };
}

function readProcStatPgrp(pid: number, reader: PaneProcReader): ProcStatPgrp | null {
  const raw = reader.readText(`/proc/${pid}/stat`);
  if (!raw) {
    return null;
  }
  return parseProcStatPgrp(raw);
}

function isForegroundProc(st: ProcStatPgrp, paneTpgid: number, inFgSubtree: boolean): boolean {
  if (st.pgrp <= 0 || st.tpgid <= 0 || st.pgrp !== st.tpgid) {
    return false;
  }
  if (paneTpgid <= 0) {
    return true;
  }
  return st.tpgid === paneTpgid || inFgSubtree;
}

function isInternalHelperCmd(cmd: string): boolean {
  const lower = cmd.trim().toLowerCase();
  return lower.includes("__osc-watch") || lower.includes("__shim");
}

function readableProcCmdline(pid: number, reader: PaneProcReader): string {
  const parts = splitNulStrings(reader.readBuffer(`/proc/${pid}/cmdline`));
  if (parts.length === 0) {
    return "";
  }
  const args: string[] = [];
  for (const part of parts) {
    let s = part;
    if (args.length === 0 && s.includes("/")) {
      s = path.posix.basename(s);
    }
    args.push(s);
    if (args.length >= 8) {
      break;
    }
  }
  const joined = args.join(" ");
  const chars = Array.from(joined);
  if (chars.length > 160) {
    return `${chars.slice(0, 159).join("")}…`;
  }
  return joined;
}

interface ProcCandidate {
  pid: number;
  cmd: string;
  foreground: boolean;
  isLeaf: boolean;
  depth: number;
}

interface ProcWalkNode {
  pid: number;
  depth: number;
  ancestorCandIdx: number;
  inFgSubtree: boolean;
}

function candidateBetter(a: ProcCandidate, b: ProcCandidate): boolean {
  if (a.foreground !== b.foreground) {
    return a.foreground;
  }
  if (a.isLeaf !== b.isLeaf) {
    return a.isLeaf;
  }
  if (a.depth !== b.depth) {
    return a.depth > b.depth;
  }
  return a.pid > b.pid;
}

/**
 * Inspects live descendant processes of `rootPid` via `/proc` and returns a
 * compact readable foreground command line plus the count of live descendant
 * processes. Mirrors Go `inspectPaneProcess`.
 */
export function inspectPaneProcess(
  rootPid: number,
  reader: PaneProcReader = DEFAULT_READER,
): PaneProcessInspection {
  if (!procIsLive(rootPid, reader)) {
    return { foregroundCmd: "", childProcessCount: 0 };
  }

  let paneTpgid = 0;
  const rootStat = readProcStatPgrp(rootPid, reader);
  if (rootStat && rootStat.tpgid > 0) {
    paneTpgid = rootStat.tpgid;
  }

  const visited = new Set<number>([rootPid]);
  let frontier: ProcWalkNode[] = [
    { pid: rootPid, depth: 0, ancestorCandIdx: -1, inFgSubtree: false },
  ];
  const candidates: ProcCandidate[] = [];
  let count = 0;
  const maxDepth = 4;
  const maxNodes = 32;

  while (frontier.length > 0 && count < maxNodes) {
    const next: ProcWalkNode[] = [];
    for (const parent of frontier) {
      if (parent.depth >= maxDepth) {
        continue;
      }
      for (const child of procChildren(parent.pid, reader)) {
        if (child <= 1 || visited.has(child)) {
          continue;
        }
        visited.add(child);
        count += 1;

        const st = readProcStatPgrp(child, reader);
        const fg = st ? isForegroundProc(st, paneTpgid, parent.inFgSubtree) : false;

        const childDepth = parent.depth + 1;
        let nextAncestorIdx = parent.ancestorCandIdx;
        const cmd = readableProcCmdline(child, reader);
        if (cmd !== "" && !isInternalHelperCmd(cmd)) {
          if (parent.ancestorCandIdx >= 0) {
            candidates[parent.ancestorCandIdx]!.isLeaf = false;
          }
          nextAncestorIdx = candidates.length;
          candidates.push({
            pid: child,
            cmd,
            foreground: fg,
            isLeaf: true,
            depth: childDepth,
          });
        }

        if (count >= maxNodes) {
          break;
        }
        if (childDepth < maxDepth) {
          next.push({
            pid: child,
            depth: childDepth,
            ancestorCandIdx: nextAncestorIdx,
            inFgSubtree: parent.inFgSubtree || fg,
          });
        }
      }
      if (count >= maxNodes) {
        break;
      }
    }
    frontier = next;
  }

  if (candidates.length > 0) {
    let best = candidates[0]!;
    for (let i = 1; i < candidates.length; i += 1) {
      if (candidateBetter(candidates[i]!, best)) {
        best = candidates[i]!;
      }
    }
    return { foregroundCmd: best.cmd, childProcessCount: count };
  }

  const rootCmd = readableProcCmdline(rootPid, reader);
  if (rootCmd !== "" && !isInternalHelperCmd(rootCmd)) {
    const fields = rootCmd.split(/\s+/).filter(Boolean);
    const firstExe = (fields[0] ?? "").replace(/^-+/, "");
    if (fields.length > 1 || (fields.length === 1 && !isShellCommand(firstExe))) {
      return { foregroundCmd: rootCmd, childProcessCount: count };
    }
  }
  return { foregroundCmd: "", childProcessCount: count };
}
