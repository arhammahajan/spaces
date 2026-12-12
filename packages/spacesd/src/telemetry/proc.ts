import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import * as path from "node:path";
import type { OrphanPort } from "@spaces/types";
import type { ProcessInfoLite, ProcessSnapshotLike } from "../plugins/types";

export interface ProcFsReader {
  platform?: NodeJS.Platform;
  pageSizeBytes?: number;
  listProcPids(): number[];
  readText(filePath: string): string | null;
  readBuffer(filePath: string): Uint8Array | null;
  readLink(filePath: string): string | null;
  listDir(dirPath: string): string[];
}

export interface ScannedProcessSnapshot extends ProcessSnapshotLike {
  commByPid: ReadonlyMap<number, string>;
}

export interface DescendantTreeResult {
  pids: number[];
  totalRssKb: number;
  openFiles: string[];
}

export interface ListeningPortRecord {
  port: number;
  pid: number;
  command: string;
  duplicate: boolean;
}

export interface ListeningPortScanResult {
  portsByPid: Map<number, number[]>;
  entries: ListeningPortRecord[];
}

export interface KillOrphanPortsOptions {
  reader?: ProcFsReader;
  killFn?: (pid: number, signal: NodeJS.Signals) => void;
}

export function createLinuxProcFsReader(): ProcFsReader {
  return {
    platform: process.platform,
    pageSizeBytes: 4096,
    listProcPids(): number[] {
      try {
        const entries = readdirSync("/proc", { withFileTypes: true });
        const pids: number[] = [];
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          if (!/^\d+$/u.test(entry.name)) continue;
          const pid = Number.parseInt(entry.name, 10);
          if (pid > 0) pids.push(pid);
        }
        return pids;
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
    readLink(filePath: string): string | null {
      try {
        return readlinkSync(filePath);
      } catch {
        return null;
      }
    },
    listDir(dirPath: string): string[] {
      try {
        return readdirSync(dirPath);
      } catch {
        return [];
      }
    },
  };
}

export function createEmptyProcessSnapshot(): ScannedProcessSnapshot {
  return {
    processes: new Map(),
    childrenByPid: new Map(),
    commByPid: new Map(),
    getOpenFiles: () => [],
  };
}

/**
 * Parses `/proc/<pid>/stat`, handling `comm` names containing spaces or
 * parentheses by splitting on the first `(` and last `)`.
 */
export function parseProcStat(
  raw: string,
): { comm: string; ppid: number; rssPages: number } | null {
  const firstParen = raw.indexOf("(");
  const lastParen = raw.lastIndexOf(")");
  if (firstParen < 0 || lastParen <= firstParen || lastParen + 1 >= raw.length) {
    return null;
  }
  const comm = raw.slice(firstParen + 1, lastParen);
  const rest = raw.slice(lastParen + 1).trim();
  if (!rest) {
    return null;
  }
  const fields = rest.split(/\s+/u);
  // After ")": [0]=state, [1]=ppid, ..., [21]=rss
  if (fields.length < 22) {
    return null;
  }
  const ppid = Number.parseInt(fields[1]!, 10);
  const rssPages = Number.parseInt(fields[21]!, 10);
  if (!Number.isFinite(ppid) || !Number.isFinite(rssPages)) {
    return null;
  }
  return { comm, ppid, rssPages: Math.max(0, rssPages) };
}

/**
 * Parses `VmRSS:` in kilobytes from `/proc/<pid>/status`.
 */
export function parseProcStatusVmRssKb(raw: string): number | null {
  const match = /^VmRSS:\s*(\d+)\s*kB$/mu.exec(raw);
  if (!match) {
    return null;
  }
  const kb = Number.parseInt(match[1]!, 10);
  return Number.isFinite(kb) && kb >= 0 ? kb : null;
}

/**
 * Splits NUL-delimited `/proc/<pid>/cmdline` bytes into non-empty argv strings.
 */
export function parseProcCmdline(raw: Uint8Array): string[] {
  const text = new TextDecoder("utf-8").decode(raw);
  const parts = text.split("\0");
  const args: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed) {
      args.push(trimmed);
    }
  }
  return args;
}

/**
 * Parses `/proc/net/tcp` or `/proc/net/tcp6` and maps socket inodes to local
 * TCP ports for sockets in `LISTEN` state (`0A`).
 */
export function parseProcNetTcp(
  data: string,
  inodeToPort: Map<string, number>,
): void {
  const lines = data.split("\n");
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const fields = line.split(/\s+/u);
    if (fields.length < 10) continue;
    if (fields[3]?.toUpperCase() !== "0A") continue;

    const localAddr = fields[1] ?? "";
    const colon = localAddr.lastIndexOf(":");
    if (colon < 0 || colon + 1 >= localAddr.length) continue;
    const port = Number.parseInt(localAddr.slice(colon + 1), 16);
    if (!Number.isFinite(port) || port <= 0 || port > 65535) continue;

    const inode = fields[9] ?? "";
    if (!/^\d+$/u.test(inode) || inode === "0") continue;
    inodeToPort.set(inode, port);
  }
}

/**
 * Extracts the numeric inode string from a `/proc/<pid>/fd` symlink target
 * of the form `socket:[12345]`.
 */
export function parseSocketInode(target: string): string | null {
  if (!target.startsWith("socket:[") || !target.endsWith("]")) {
    return null;
  }
  const inner = target.slice("socket:[".length, -1);
  if (!/^\d+$/u.test(inner) || inner === "0") {
    return null;
  }
  return inner;
}

/**
 * Single-pass Linux `/proc` process scanner returning a `ScannedProcessSnapshot`
 * (implementing `ProcessSnapshotLike`). Gracefully returns an empty snapshot on
 * non-Linux platforms.
 */
export function scanProcessSnapshot(
  reader: ProcFsReader = createLinuxProcFsReader(),
): ScannedProcessSnapshot {
  const platform = reader.platform ?? process.platform;
  if (platform !== "linux") {
    return createEmptyProcessSnapshot();
  }

  const pageSize =
    reader.pageSizeBytes && reader.pageSizeBytes > 0 ? reader.pageSizeBytes : 4096;
  const processes = new Map<number, ProcessInfoLite>();
  const childrenByPid = new Map<number, number[]>();
  const commByPid = new Map<number, string>();

  const pids = reader.listProcPids();
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const base = `/proc/${pid}`;

    const statRaw = reader.readText(`${base}/stat`);
    if (!statRaw) continue;
    const stat = parseProcStat(statRaw);
    if (!stat) continue;

    const cmdRaw = reader.readBuffer(`${base}/cmdline`);
    if (!cmdRaw || cmdRaw.byteLength === 0) continue;
    const cmdline = parseProcCmdline(cmdRaw);
    if (cmdline.length === 0) continue;

    const cwd = reader.readLink(`${base}/cwd`) ?? "";

    const statusRaw = reader.readText(`${base}/status`);
    const statusRssKb = statusRaw ? parseProcStatusVmRssKb(statusRaw) : null;
    const rssKb =
      statusRssKb !== null
        ? statusRssKb
        : Math.max(0, Math.floor((stat.rssPages * pageSize) / 1024));

    processes.set(pid, {
      pid,
      ppid: stat.ppid,
      cmdline,
      cwd,
      rssKb,
    });
    commByPid.set(pid, stat.comm);

    const siblings = childrenByPid.get(stat.ppid);
    if (siblings) {
      siblings.push(pid);
    } else {
      childrenByPid.set(stat.ppid, [pid]);
    }
  }

  const fdCache = new Map<number, string[]>();
  const getOpenFiles = (pid: number): string[] => {
    if (!Number.isInteger(pid) || pid <= 0) {
      return [];
    }
    const cached = fdCache.get(pid);
    if (cached) {
      return cached;
    }
    const fdDir = `/proc/${pid}/fd`;
    const entries = reader.listDir(fdDir);
    const targets: string[] = [];
    for (const name of entries) {
      const target = reader.readLink(path.posix.join(fdDir, name));
      if (target) {
        targets.push(target);
      }
    }
    fdCache.set(pid, targets);
    return targets;
  };

  return {
    processes,
    childrenByPid,
    commByPid,
    getOpenFiles,
  };
}

/**
 * Walks `rootPid` and all its descendants via DFS (with a cycle guard),
 * returning all visited PIDs, summed `totalRssKb`, and deduplicated `openFiles`.
 */
export function descendantTree(
  snapshot: ProcessSnapshotLike,
  rootPid: number,
): DescendantTreeResult {
  const pids: number[] = [];
  let totalRssKb = 0;
  const openFilesSet = new Set<string>();

  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    return { pids, totalRssKb, openFiles: [] };
  }

  const visited = new Set<number>();
  const stack: number[] = [rootPid];

  while (stack.length > 0) {
    const pid = stack.pop()!;
    if (pid <= 0 || visited.has(pid)) {
      continue;
    }
    visited.add(pid);
    pids.push(pid);

    const proc = snapshot.processes.get(pid);
    if (proc) {
      totalRssKb += Math.max(0, proc.rssKb);
    }

    const files = snapshot.getOpenFiles(pid);
    for (const file of files) {
      openFilesSet.add(file);
    }

    const children = snapshot.childrenByPid.get(pid);
    if (children && children.length > 0) {
      for (let i = children.length - 1; i >= 0; i -= 1) {
        const child = children[i]!;
        if (!visited.has(child)) {
          stack.push(child);
        }
      }
    }
  }

  return {
    pids,
    totalRssKb,
    openFiles: Array.from(openFilesSet),
  };
}

/**
 * Scans `/proc/net/tcp` and `/proc/net/tcp6` (`0A` = `LISTEN`) and joins with
 * socket inodes from `/proc/<pid>/fd`. Marks `duplicate: true` on shared ports.
 */
export function scanListeningPorts(
  snapshot: ProcessSnapshotLike,
  reader: ProcFsReader = createLinuxProcFsReader(),
): ListeningPortScanResult {
  const portsByPid = new Map<number, number[]>();
  const entries: ListeningPortRecord[] = [];

  const platform = reader.platform ?? process.platform;
  if (platform !== "linux") {
    return { portsByPid, entries };
  }

  const inodeToPort = new Map<string, number>();
  for (const netPath of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    const raw = reader.readText(netPath);
    if (raw) {
      parseProcNetTcp(raw, inodeToPort);
    }
  }

  if (inodeToPort.size === 0) {
    return { portsByPid, entries };
  }

  const portCount = new Map<number, number>();

  for (const [pid, proc] of snapshot.processes.entries()) {
    const openFiles = snapshot.getOpenFiles(pid);
    const seenForPid = new Set<number>();
    const pidPorts: number[] = [];

    for (const target of openFiles) {
      const inode = parseSocketInode(target);
      if (!inode) continue;
      const port = inodeToPort.get(inode);
      if (port === undefined || seenForPid.has(port)) continue;
      seenForPid.add(port);
      pidPorts.push(port);
      portCount.set(port, (portCount.get(port) ?? 0) + 1);
    }

    if (pidPorts.length > 0) {
      pidPorts.sort((a, b) => a - b);
      portsByPid.set(pid, pidPorts);
      const command = proc.cmdline.join(" ");
      for (const port of pidPorts) {
        entries.push({
          port,
          pid,
          command,
          duplicate: false,
        });
      }
    }
  }

  for (const entry of entries) {
    if ((portCount.get(entry.port) ?? 0) > 1) {
      entry.duplicate = true;
    }
  }

  entries.sort((a, b) => (a.port !== b.port ? a.port - b.port : a.pid - b.pid));

  return { portsByPid, entries };
}

/**
 * Safely terminates orphaned listening processes after a fresh scan verifying:
 * 1. `pid > 1`
 * 2. process is still alive
 * 3. process is still listening on `orphan.port`
 * 4. `/proc/<pid>/cmdline` still matches `orphan.command` (PID-reuse guard)
 *
 * Returns the number of orphans sent `SIGTERM`.
 */
export function killOrphanPorts(
  orphans: readonly OrphanPort[],
  opts: KillOrphanPortsOptions = {},
): number {
  if (orphans.length === 0) {
    return 0;
  }

  const reader = opts.reader ?? createLinuxProcFsReader();
  const killFn =
    opts.killFn ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));

  const freshSnapshot = scanProcessSnapshot(reader);
  const { portsByPid } = scanListeningPorts(freshSnapshot, reader);

  let killed = 0;

  for (const orphan of orphans) {
    if (!Number.isInteger(orphan.pid) || orphan.pid <= 1) {
      continue;
    }
    const expectedCmd = orphan.command.trim();
    if (!expectedCmd) {
      continue;
    }
    if (!freshSnapshot.processes.has(orphan.pid)) {
      continue;
    }
    const listeningPorts = portsByPid.get(orphan.pid);
    if (!listeningPorts || !listeningPorts.includes(orphan.port)) {
      continue;
    }

    // Re-read /proc/<pid>/cmdline directly for the PID-reuse guard.
    const cmdRaw = reader.readBuffer(`/proc/${orphan.pid}/cmdline`);
    if (!cmdRaw || cmdRaw.byteLength === 0) {
      continue;
    }
    const actualCmd = parseProcCmdline(cmdRaw).join(" ");
    if (actualCmd !== expectedCmd) {
      continue;
    }

    try {
      killFn(orphan.pid, "SIGTERM");
      killed += 1;
    } catch {
      // Process may have exited or denied signal; continue with remaining orphans.
    }
  }

  return killed;
}
