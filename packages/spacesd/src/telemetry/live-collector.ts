import * as path from "node:path";
import type {
  ContextFillWarning,
  ContextSessionEntry,
  LaunchSurface,
  LiveMCPServer,
  OrphanPort,
  Pane,
  PortEntry,
  ProjectSummary,
  QuotaInfo,
  QuotaWindow,
  SessionRow,
  Space,
  TelemetrySnapshot,
  TokenUsage,
  UsageLimitWindow,
} from "@spaces/types";
import { isShellApp, normalizeCommand } from "../detection/policies";
import { realHomeDir } from "../plugins/profiles";
import type { HarnessPluginRegistry } from "../plugins/registry";
import type {
  HarnessPlugin,
  ProviderUsageLimits,
  SessionMetrics,
} from "../plugins/types";
import { sanitizeAndRedact } from "./helpers";
import { contextWindowForModel, type RateLookup } from "./pricing";
import {
  createLinuxProcFsReader,
  descendantTree,
  killOrphanPorts as killOrphanPortsOs,
  type ProcFsReader,
  type ScannedProcessSnapshot,
  scanListeningPorts,
  scanProcessSnapshot,
} from "./proc";

const DEFAULT_SLOW_POLL_INTERVAL = 5;
const MAX_RATE_HISTORY_LEN = 200;
const MAX_SESSION_HISTORY_LEN = 64;
const RATE_WINDOW_MS = 60_000;
const CONTEXT_WARN_HIGH_PCT = 75;
const CONTEXT_WARN_CRIT_PCT = 90;
const RATE_LIMITED_QUOTA_PCT = 90;

export interface LiveTelemetryCollectorOptions {
  registry: HarnessPluginRegistry;
  rateLookup?: RateLookup;
  procReader?: ProcFsReader;
  nowFn?: () => number;
  slowPollInterval?: number;
  killFn?: (pid: number, signal: NodeJS.Signals) => void;
  resolvePanePid?: (paneId: string) => number | null;
}

export interface CollectTelemetryOptions {
  homeDir?: string;
  force?: boolean;
  signal?: AbortSignal;
}

interface RateSample {
  tsMs: number;
  delta: number;
}

interface TrackedPortChild {
  pid: number;
  port: number;
  command: string;
  project: string;
  sessionId: string;
}

interface WorktreeStats {
  filesAdded: number;
  filesModified: number;
  isDirty: boolean;
}

interface ProjectAccum {
  name: string;
  hasRepoName: boolean;
  repoRoot: string;
  cwd: string;
  branch: string;
  hasGit: boolean;
  sessionCount: number;
  activeCount: number;
  worktrees: Map<string, WorktreeStats>;
}

function firstNonEmpty(...values: Array<string | undefined | null>): string {
  for (const v of values) {
    const trimmed = (v ?? "").trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return "";
}

function zeroTokenUsage(): TokenUsage {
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

function hasTokenData(u: TokenUsage): boolean {
  return (
    u.input_tokens > 0 ||
    u.output_tokens > 0 ||
    u.reasoning_tokens > 0 ||
    u.cache_read_tokens > 0 ||
    u.cache_write_tokens > 0 ||
    u.cost_usd > 0
  );
}

function activeTokenCount(u: TokenUsage): number {
  return (
    Math.max(0, u.input_tokens) +
    Math.max(0, u.output_tokens) +
    Math.max(0, u.cache_write_tokens)
  );
}

function totalTokenCount(u: TokenUsage): number {
  return (
    Math.max(0, u.input_tokens) +
    Math.max(0, u.output_tokens) +
    Math.max(0, u.cache_read_tokens) +
    Math.max(0, u.cache_write_tokens)
  );
}

export function classifyContextWarning(pct: number): ContextFillWarning {
  if (pct >= CONTEXT_WARN_CRIT_PCT) {
    return "crit";
  }
  if (pct >= CONTEXT_WARN_HIGH_PCT) {
    return "high";
  }
  return "none";
}

function tailNumbers(values: readonly number[] | undefined, maxLen: number): number[] {
  if (!values || values.length === 0 || maxLen <= 0) {
    return [];
  }
  if (values.length <= maxLen) {
    return values.slice();
  }
  return values.slice(values.length - maxLen);
}

function arraysEqual(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function clonePortsMap(src: ReadonlyMap<number, readonly number[]>): Map<number, number[]> {
  const out = new Map<number, number[]>();
  for (const [pid, ports] of src.entries()) {
    out.set(pid, ports.slice());
  }
  return out;
}

function cloneQuotas(src: readonly QuotaInfo[]): QuotaInfo[] {
  return src.map((q) => ({
    ...q,
    primary: q.primary ? { ...q.primary } : null,
    secondary: q.secondary ? { ...q.secondary } : null,
  }));
}

function cloneMcpServers(src: readonly LiveMCPServer[]): LiveMCPServer[] {
  return src.map((s) => ({
    ...s,
    threads: s.threads.map((t) => ({ ...t })),
  }));
}

function detectLaunchSurface(cmdline: readonly string[]): LaunchSurface {
  const joined = cmdline.join(" ").toLowerCase();
  if (
    joined.includes("vscode") ||
    joined.includes("cursor") ||
    joined.includes("windsurf") ||
    joined.includes("jetbrains")
  ) {
    return "ide";
  }
  if (joined.includes(".app/") || joined.includes("electron")) {
    return "app";
  }
  return "cli";
}

function deriveProjectName(pane: Pane, cwd: string, spaceName: string): string {
  const repoName = pane.git?.repo_name?.trim();
  if (repoName) return repoName;

  const mainRoot = pane.git?.main_repo_root?.trim();
  if (mainRoot) {
    const base = path.basename(mainRoot);
    if (base && base !== "." && base !== "/") return base;
  }

  const repoRoot = pane.git?.repo_root?.trim();
  if (repoRoot) {
    const base = path.basename(repoRoot);
    if (base && base !== "." && base !== "/") return base;
  }

  if (cwd) {
    const base = path.basename(cwd);
    if (base && base !== "." && base !== "/") return base;
  }

  return spaceName.trim();
}

function sessionRowKey(agentName: string, sessionId: string, pane: Pane): string {
  if (sessionId) {
    return agentName ? `${agentName}:${sessionId}` : sessionId;
  }
  if (pane.id) {
    return pane.id;
  }
  return `${agentName}:${pane.pid}`;
}

function matchPluginForProcess(
  registry: HarnessPluginRegistry,
  cmdline: readonly string[],
  comm: string,
): HarnessPlugin | null {
  if (cmdline.length > 0) {
    const first = registry.get(cmdline[0]!);
    if (first) return first;
    // Handle `node /path/to/agent` or `bun /path/to/agent` wrappers.
    if (cmdline.length > 1) {
      const second = registry.get(cmdline[1]!);
      if (second) return second;
    }
  }
  if (comm) {
    const byComm = registry.get(comm);
    if (byComm) return byComm;
  }
  return null;
}

function findAgentInDescendants(
  rootPid: number,
  descPids: readonly number[],
  snap: ScannedProcessSnapshot,
  registry: HarnessPluginRegistry,
): { agentPid: number; agentCmdline: string[]; plugin: HarnessPlugin | null } {
  let agentPid = 0;
  let agentCmdline: string[] = [];
  let matchedPlugin: HarnessPlugin | null = null;

  for (const pid of descPids) {
    const proc = snap.processes.get(pid);
    if (!proc) continue;
    const comm = snap.commByPid.get(pid) ?? "";
    const plugin = matchPluginForProcess(registry, proc.cmdline, comm);
    if (plugin) {
      if (agentPid === 0 || (agentPid === rootPid && pid !== rootPid)) {
        agentPid = pid;
        agentCmdline = proc.cmdline.slice();
        matchedPlugin = plugin;
      }
    }
  }

  if (agentPid === 0) {
    const rootProc = snap.processes.get(rootPid);
    if (rootProc) {
      agentPid = rootPid;
      agentCmdline = rootProc.cmdline.slice();
    } else {
      agentPid = rootPid;
    }
  }

  return { agentPid, agentCmdline, plugin: matchedPlugin };
}

function isAgentPane(pane: Pane, registry: HarnessPluginRegistry): boolean {
  if (pane.is_dead && pane.status !== "failed") {
    return false;
  }
  const app = pane.app.trim();
  if (app && !isShellApp(app) && app.toLowerCase() !== "terminal") {
    if (pane.has_spaces_meta || registry.get(app)) {
      return true;
    }
  }
  if (pane.resume_session.trim()) {
    return true;
  }
  if (pane.hook && (pane.hook.agent.trim() || pane.hook.app.trim())) {
    return true;
  }
  if (pane.command.trim() && registry.get(pane.command)) {
    return true;
  }
  if (pane.foreground_cmd.trim() && registry.get(pane.foreground_cmd)) {
    return true;
  }
  return false;
}

function toQuotaWindow(w: UsageLimitWindow): QuotaWindow {
  return {
    label: w.label,
    window_minutes: w.duration_mins ?? 0,
    used_pct: w.used_percent,
    resets_at: w.resets_at_ms ? Math.floor(w.resets_at_ms / 1000) : 0,
  };
}

function mapProviderLimitsToQuotaInfo(
  plugin: HarnessPlugin,
  limits: ProviderUsageLimits,
  nowMs: number,
): QuotaInfo | null {
  const normalizedWindows = plugin.normalizeQuotaWindows
    ? plugin.normalizeQuotaWindows(limits.windows)
    : limits.windows;

  if (normalizedWindows.length === 0 && limits.unavailable) {
    return null;
  }

  const primary = normalizedWindows[0] ? toQuotaWindow(normalizedWindows[0]) : null;
  const secondary = normalizedWindows[1] ? toQuotaWindow(normalizedWindows[1]) : null;
  const source = limits.source.trim();
  const lowerSource = source.toLowerCase();

  return {
    agent: limits.provider.trim() || plugin.spec.id,
    source,
    plan_type: (limits.plan ?? "").trim(),
    estimated: lowerSource.includes("estimated") || lowerSource.includes("local"),
    primary,
    secondary,
    updated_at: Math.floor((limits.observedAtMs || nowMs) / 1000),
  };
}

function maxQuotaUsedPct(quota: QuotaInfo): number {
  let maxPct = 0;
  if (quota.primary && quota.primary.used_pct > maxPct) {
    maxPct = quota.primary.used_pct;
  }
  if (quota.secondary && quota.secondary.used_pct > maxPct) {
    maxPct = quota.secondary.used_pct;
  }
  return maxPct;
}

function promoteRateLimitedSessions(
  sessions: SessionRow[],
  quotas: readonly QuotaInfo[],
): void {
  if (sessions.length === 0 || quotas.length === 0) {
    return;
  }
  const saturated = new Set<string>();
  for (const q of quotas) {
    if (maxQuotaUsedPct(q) >= RATE_LIMITED_QUOTA_PCT) {
      saturated.add(q.agent.trim().toLowerCase());
    }
  }
  if (saturated.size === 0) {
    return;
  }
  for (const row of sessions) {
    if (row.status === "working" || row.status === "failed") {
      continue;
    }
    if (saturated.has(row.agent.trim().toLowerCase())) {
      row.rate_limited = true;
    }
  }
}

function addProjectPane(
  byKey: Map<string, ProjectAccum>,
  order: string[],
  space: Space,
  pane: Pane,
  isSession: boolean,
  isActive: boolean,
): void {
  const rawCwd = firstNonEmpty(pane.cwd, pane.hook?.cwd, space.cwd);
  const cwd = rawCwd ? path.normalize(rawCwd) : "";
  const repoKey = (pane.git?.repo_key ?? "").trim();
  const mainRepoRoot = pane.git?.main_repo_root?.trim()
    ? path.normalize(pane.git.main_repo_root.trim())
    : "";
  const repoRoot = pane.git?.repo_root?.trim()
    ? path.normalize(pane.git.repo_root.trim())
    : "";
  const repoName = (pane.git?.repo_name ?? "").trim();

  const name = deriveProjectName(pane, cwd, space.name);
  const key = firstNonEmpty(repoKey, mainRepoRoot, repoRoot, cwd, name);
  if (!key) {
    return;
  }

  const canonicalRoot = firstNonEmpty(mainRepoRoot, repoRoot);
  let acc = byKey.get(key);
  if (!acc) {
    acc = {
      name,
      hasRepoName: repoName !== "",
      repoRoot: canonicalRoot,
      cwd,
      branch: "",
      hasGit: false,
      sessionCount: 0,
      activeCount: 0,
      worktrees: new Map(),
    };
    byKey.set(key, acc);
    order.push(key);
  }

  if (repoName && !acc.hasRepoName) {
    acc.name = repoName;
    acc.hasRepoName = true;
  } else if (!acc.name) {
    acc.name = name;
  }

  if (mainRepoRoot) {
    acc.repoRoot = mainRepoRoot;
  } else if (!acc.repoRoot && repoRoot) {
    acc.repoRoot = repoRoot;
  }
  if (!acc.cwd && cwd) {
    acc.cwd = cwd;
  }

  const wtKey = firstNonEmpty(repoRoot, cwd, key);
  let wt = acc.worktrees.get(wtKey);
  if (!wt) {
    wt = { filesAdded: 0, filesModified: 0, isDirty: false };
    acc.worktrees.set(wtKey, wt);
  }

  if (pane.git) {
    acc.hasGit = true;
    if (pane.git.branch && (!acc.branch || !pane.git.is_worktree)) {
      acc.branch = pane.git.branch;
    }
    if (pane.git.is_dirty) {
      wt.isDirty = true;
    }
    if (pane.git.files_added > wt.filesAdded) {
      wt.filesAdded = pane.git.files_added;
    }
    if (pane.git.files_modified > wt.filesModified) {
      wt.filesModified = pane.git.files_modified;
    }
  }

  if (isSession) {
    acc.sessionCount += 1;
    if (isActive) {
      acc.activeCount += 1;
    }
  }
}

/**
 * 100% agent-agnostic live telemetry collector producing `@spaces/types`
 * `TelemetrySnapshot`. Delegates all provider-specific metrics, quota, and
 * MCP discovery to registered `HarnessPlugin` implementations.
 */
export class LiveTelemetryCollector {
  private readonly registry: HarnessPluginRegistry;
  private readonly rateLookup?: RateLookup;
  private readonly procReader: ProcFsReader;
  private readonly nowFn: () => number;
  private readonly slowPollInterval: number;
  private readonly killFn?: (pid: number, signal: NodeJS.Signals) => void;
  private readonly resolvePanePid?: (paneId: string) => number | null;

  private tickCount: number;
  private cachedPortsByPid = new Map<number, number[]>();
  private cachedPortPids: number[] = [];
  private cachedQuotas: QuotaInfo[] = [];
  private cachedMcpServers: LiveMCPServer[] = [];
  private prevActiveTokens = new Map<string, number>();
  private rateSamples: RateSample[] = [];
  private trackedPortChildren = new Map<string, TrackedPortChild>();

  constructor(opts: LiveTelemetryCollectorOptions) {
    this.registry = opts.registry;
    this.rateLookup = opts.rateLookup;
    this.procReader = opts.procReader ?? createLinuxProcFsReader();
    this.nowFn = opts.nowFn ?? Date.now;
    this.slowPollInterval = Math.max(
      1,
      opts.slowPollInterval ?? DEFAULT_SLOW_POLL_INTERVAL,
    );
    this.killFn = opts.killFn;
    this.resolvePanePid = opts.resolvePanePid;
    // Run a slow tick on the very first collect() call.
    this.tickCount = this.slowPollInterval;
  }

  async collect(
    spaces: readonly Space[],
    opts: CollectTelemetryOptions = {},
  ): Promise<TelemetrySnapshot> {
    const nowMs = this.nowFn();
    const force = opts.force ?? false;
    const scheduledSlow = force || this.tickCount >= this.slowPollInterval;
    if (scheduledSlow) {
      this.tickCount = 1;
    } else {
      this.tickCount += 1;
    }

    const procSnap = scanProcessSnapshot(this.procReader);

    const currentPids = this.collectLivePidSet(spaces, procSnap);
    const pidsChanged = !arraysEqual(currentPids, this.cachedPortPids);
    const slowTick = scheduledSlow || pidsChanged;

    let portsByPid: Map<number, number[]>;
    if (slowTick) {
      if (!scheduledSlow) {
        this.tickCount = 1;
      }
      const scannedPorts = scanListeningPorts(procSnap, this.procReader);
      this.cachedPortsByPid = clonePortsMap(scannedPorts.portsByPid);
      this.cachedPortPids = currentPids;
      portsByPid = scannedPorts.portsByPid;
    } else {
      portsByPid = clonePortsMap(this.cachedPortsByPid);
    }

    const homeDir = realHomeDir(opts.homeDir);

    const sessions: SessionRow[] = [];
    const allPorts: PortEntry[] = [];
    const liveChildPids = new Set<number>();
    const projectOrder: string[] = [];
    const projectsByKey = new Map<string, ProjectAccum>();

    for (const space of spaces) {
      for (const pane of space.panes) {
        if (!isAgentPane(pane, this.registry)) {
          if (pane.git) {
            addProjectPane(projectsByKey, projectOrder, space, pane, false, false);
          }
          continue;
        }

        const managedPid = this.resolvePanePid?.(pane.id) ?? null;
        const rootPid = managedPid && managedPid > 0 ? managedPid : pane.pid;
        const desc = descendantTree(procSnap, rootPid);
        for (const pid of desc.pids) {
          liveChildPids.add(pid);
        }

        const detected = findAgentInDescendants(
          rootPid,
          desc.pids,
          procSnap,
          this.registry,
        );
        const { plugin, canonicalAgent } = this.resolvePanePlugin(
          pane,
          detected.plugin,
        );
        const effectiveCwd = firstNonEmpty(pane.cwd, pane.hook?.cwd, space.cwd);
        const initialSessionId = firstNonEmpty(
          pane.hook?.session_id,
          pane.resume_session,
        );
        const agentPid = detected.agentPid > 0 ? detected.agentPid : rootPid;

        let metrics: SessionMetrics | null = null;
        if (plugin?.readSessionTelemetry) {
          try {
            const openFiles = agentPid > 0 ? procSnap.getOpenFiles(agentPid) : [];
            metrics = await plugin.readSessionTelemetry({
              pid: pane.pid,
              agentPid,
              cwd: effectiveCwd,
              sessionId: initialSessionId || undefined,
              profile: pane.profile.trim() || undefined,
              homeDir,
              configRoots: homeDir ? [homeDir] : [],
              cmdline: detected.agentCmdline,
              openFiles,
              slowTick,
              signal: opts.signal,
            });
          } catch {
            metrics = null;
          }
        }

        const row = this.buildSessionRow(
          space,
          pane,
          canonicalAgent,
          agentPid,
          effectiveCwd,
          initialSessionId,
          desc,
          detected.agentCmdline,
          portsByPid,
          procSnap,
          metrics,
        );
        sessions.push(row);

        for (const pe of row.ports) {
          allPorts.push(pe);
          this.trackedPortChildren.set(`${pe.pid}:${pe.port}`, {
            pid: pe.pid,
            port: pe.port,
            command: pe.command,
            project: row.project,
            sessionId: row.session_id,
          });
        }

        addProjectPane(
          projectsByKey,
          projectOrder,
          space,
          pane,
          true,
          row.status === "working",
        );
      }
    }

    // 2. Ports sorting, duplicate port detection, and orphan port tracking.
    allPorts.sort((a, b) => {
      if (a.port !== b.port) return a.port - b.port;
      if (a.pid !== b.pid) return a.pid - b.pid;
      return a.pane_id.localeCompare(b.pane_id);
    });

    const portCounts = new Map<number, number>();
    for (const pe of allPorts) {
      portCounts.set(pe.port, (portCounts.get(pe.port) ?? 0) + 1);
    }
    for (const pe of allPorts) {
      if ((portCounts.get(pe.port) ?? 0) > 1) {
        pe.duplicate = true;
      }
    }
    for (const row of sessions) {
      for (const pe of row.ports) {
        if ((portCounts.get(pe.port) ?? 0) > 1) {
          pe.duplicate = true;
        }
      }
    }

    const orphanPorts: OrphanPort[] = [];
    for (const [key, tracked] of this.trackedPortChildren.entries()) {
      if (liveChildPids.has(tracked.pid)) {
        continue;
      }
      const stillAlive = procSnap.processes.has(tracked.pid);
      const stillListening =
        portsByPid.get(tracked.pid)?.includes(tracked.port) ?? false;
      if (stillAlive && stillListening) {
        orphanPorts.push({
          port: tracked.port,
          pid: tracked.pid,
          command: tracked.command,
          project: tracked.project,
          session_id: tracked.sessionId,
        });
      } else {
        this.trackedPortChildren.delete(key);
      }
    }
    orphanPorts.sort((a, b) =>
      a.port !== b.port ? a.port - b.port : a.pid - b.pid,
    );

    // 3. Quotas & rate-limit promotion (slow tick).
    if (slowTick) {
      this.cachedQuotas = await this.collectQuotas(homeDir, nowMs, opts.signal);
    }
    const quotas = cloneQuotas(this.cachedQuotas);
    promoteRateLimitedSessions(sessions, quotas);

    // 4. Rolling 60s tokens_per_min & bounded rate_history.
    let tickDelta = 0;
    for (const row of sessions) {
      const cur = activeTokenCount(row.usage);
      const prev = this.prevActiveTokens.get(row.key);
      if (prev !== undefined && cur > prev) {
        tickDelta += cur - prev;
      }
      this.prevActiveTokens.set(row.key, cur);
    }

    this.rateSamples.push({ tsMs: nowMs, delta: tickDelta });
    if (this.rateSamples.length > MAX_RATE_HISTORY_LEN) {
      this.rateSamples = this.rateSamples.slice(
        this.rateSamples.length - MAX_RATE_HISTORY_LEN,
      );
    }

    const rateHistory: number[] = [];
    let tokensPerMin = 0;
    for (const sample of this.rateSamples) {
      rateHistory.push(sample.delta);
      if (nowMs - sample.tsMs <= RATE_WINDOW_MS) {
        tokensPerMin += sample.delta;
      }
    }

    let totalTokens = 0;
    let totalCostUsd = 0;
    let totalMemKb = 0;
    let contextPctSum = 0;
    let contextPctCount = 0;

    const contextSessions: ContextSessionEntry[] = [];
    for (const row of sessions) {
      totalTokens += row.total_tokens;
      totalCostUsd += row.usage.cost_usd;
      totalMemKb += row.mem_kb;
      if (row.context_window > 0) {
        contextPctSum += row.context_pct;
        contextPctCount += 1;
      }
      contextSessions.push({
        session_key: row.key,
        pane_id: row.pane_id,
        window_id: row.window_id,
        project: row.project,
        agent: row.agent,
        context_tokens: row.context_tokens,
        context_window: row.context_window,
        context_pct: row.context_pct,
        warning: row.warning,
        compaction_count: row.compaction_count,
      });
    }

    const avgContextPct =
      contextPctCount > 0 ? contextPctSum / contextPctCount : 0;

    // 5. Project summaries.
    const projects: ProjectSummary[] = [];
    for (const key of projectOrder) {
      const acc = projectsByKey.get(key)!;
      let filesAdded = 0;
      let filesModified = 0;
      let anyDirty = false;
      for (const wt of acc.worktrees.values()) {
        filesAdded += wt.filesAdded;
        filesModified += wt.filesModified;
        if (wt.isDirty) {
          anyDirty = true;
        }
      }
      const isClean =
        acc.hasGit && !anyDirty && filesAdded === 0 && filesModified === 0;
      projects.push({
        name: acc.name,
        repo_root: acc.repoRoot,
        cwd: acc.cwd,
        branch: acc.branch,
        has_git: acc.hasGit,
        files_added: filesAdded,
        files_modified: filesModified,
        is_clean: isClean,
        session_count: acc.sessionCount,
        active_count: acc.activeCount,
        worktree_count: acc.worktrees.size,
      });
    }

    // 6. Live MCP servers (slow tick).
    if (slowTick) {
      this.cachedMcpServers = this.collectMcpServers(procSnap);
    }
    const mcpServers = cloneMcpServers(this.cachedMcpServers);

    return {
      context: {
        tokens_per_min: tokensPerMin,
        rate_history: rateHistory,
        total_tokens: totalTokens,
        total_cost_usd: totalCostUsd,
        total_mem_kb: totalMemKb,
        avg_context_pct: avgContextPct,
        active_sessions: sessions.length,
        sessions: contextSessions,
      },
      quotas,
      projects,
      ports: allPorts,
      orphan_ports: orphanPorts,
      sessions,
      mcp_servers: mcpServers,
      updated_at: Math.floor(nowMs / 1000),
    };
  }

  /**
   * Safely terminates orphaned listening ports (fresh scan + PID-reuse guard)
   * and prunes killed/exited entries from internal tracking.
   */
  killOrphanPorts(orphans: readonly OrphanPort[]): number {
    const killed = killOrphanPortsOs(orphans, {
      reader: this.procReader,
      killFn: this.killFn,
    });
    if (killed > 0) {
      for (const orphan of orphans) {
        this.trackedPortChildren.delete(`${orphan.pid}:${orphan.port}`);
      }
    }
    return killed;
  }

  private collectLivePidSet(
    spaces: readonly Space[],
    snap: ScannedProcessSnapshot,
  ): number[] {
    const seen = new Set<number>();
    for (const space of spaces) {
      for (const pane of space.panes) {
        const managedPid = this.resolvePanePid?.(pane.id) ?? null;
        const rootPid = managedPid && managedPid > 0 ? managedPid : pane.pid;
        if (rootPid <= 0) continue;
        seen.add(rootPid);
        const desc = descendantTree(snap, rootPid);
        const detected = findAgentInDescendants(
          rootPid,
          desc.pids,
          snap,
          this.registry,
        );
        if (detected.agentPid > 0) {
          seen.add(detected.agentPid);
        }
      }
    }
    return Array.from(seen).sort((a, b) => a - b);
  }

  private resolvePanePlugin(
    pane: Pane,
    detectedPlugin: HarnessPlugin | null,
  ): { plugin: HarnessPlugin | null; canonicalAgent: string } {
    const candidates = [
      pane.app,
      pane.hook?.agent,
      pane.hook?.app,
      pane.command,
      pane.foreground_cmd,
    ];
    for (const cand of candidates) {
      const trimmed = (cand ?? "").trim();
      if (!trimmed) continue;
      const plugin = this.registry.get(trimmed);
      if (plugin) {
        return { plugin, canonicalAgent: plugin.spec.id };
      }
    }
    if (detectedPlugin) {
      return { plugin: detectedPlugin, canonicalAgent: detectedPlugin.spec.id };
    }
    const fallback = firstNonEmpty(
      pane.app,
      pane.hook?.agent,
      pane.command,
      pane.foreground_cmd,
    );
    return {
      plugin: null,
      canonicalAgent: normalizeCommand(fallback) || fallback,
    };
  }

  private buildSessionRow(
    space: Space,
    pane: Pane,
    canonicalAgent: string,
    agentPid: number,
    effectiveCwd: string,
    initialSessionId: string,
    desc: { pids: number[]; totalRssKb: number },
    agentCmdline: readonly string[],
    portsByPid: ReadonlyMap<number, readonly number[]>,
    procSnap: ScannedProcessSnapshot,
    metrics: SessionMetrics | null,
  ): SessionRow {
    const sessionId = firstNonEmpty(metrics?.sessionId, initialSessionId);
    const project = deriveProjectName(pane, effectiveCwd, space.name);
    const key = sessionRowKey(canonicalAgent, sessionId, pane);

    let usage: TokenUsage = zeroTokenUsage();
    if (metrics?.usage && hasTokenData(metrics.usage)) {
      usage = { ...metrics.usage };
    } else if (pane.hook?.usage) {
      const hu = pane.hook.usage;
      const hookUsage: TokenUsage = {
        input_tokens: hu.input_tokens,
        output_tokens: hu.output_tokens,
        reasoning_tokens: hu.reasoning_tokens,
        cache_read_tokens: hu.cache_read_tokens,
        cache_write_tokens: hu.cache_write_tokens,
        cost_usd: hu.cost_usd,
        cost_priced: hu.cost_usd > 0,
      };
      if (hasTokenData(hookUsage)) {
        usage = hookUsage;
      }
    }

    const modelName = firstNonEmpty(metrics?.model, pane.hook?.model);

    if (!usage.cost_priced) {
      if (metrics?.costUsd !== undefined && metrics.costUsd > 0) {
        usage.cost_usd = metrics.costUsd;
        usage.cost_priced = true;
      } else if (usage.cost_usd > 0) {
        usage.cost_priced = true;
      } else if (this.rateLookup && modelName && hasTokenData(usage)) {
        const est = this.rateLookup.estimateCost(modelName, {
          uncachedInput: usage.input_tokens,
          cachedInput: usage.cache_read_tokens,
          cacheCreation: usage.cache_write_tokens,
          outputTokens: usage.output_tokens,
        });
        if (est.priced) {
          usage.cost_usd = est.costUsd;
          usage.cost_priced = true;
        }
      }
    }

    const rawSummary = firstNonEmpty(
      metrics?.summary,
      pane.conversation_title,
      pane.hook?.title,
      pane.screen_title,
      pane.title,
    );
    const rawTask = firstNonEmpty(
      metrics?.currentTask,
      pane.text,
      pane.hook?.text,
    );
    const summary = rawSummary ? sanitizeAndRedact(rawSummary) : "";
    const currentTask = rawTask ? sanitizeAndRedact(rawTask) : "";

    const contextTokens = Math.max(0, metrics?.contextTokens ?? 0);
    let contextWindow = Math.max(0, metrics?.contextWindow ?? 0);
    if (contextWindow <= 0 && (contextTokens > 0 || modelName !== "")) {
      contextWindow = contextWindowForModel(
        modelName,
        metrics?.configuredModel,
        contextTokens,
        this.rateLookup,
      );
    }

    const contextPct =
      contextWindow > 0 && contextTokens > 0
        ? (contextTokens * 100) / contextWindow
        : 0;
    const warning = classifyContextWarning(contextPct);

    const totalTokens = totalTokenCount(usage);
    const turnCount = Math.max(0, metrics?.turnCount ?? 0);
    const avgTokensPerTurn =
      turnCount > 0 ? Math.floor(totalTokens / turnCount) : 0;

    const rowPorts: PortEntry[] = [];
    const seenPortKeys = new Set<string>();
    for (const pid of desc.pids) {
      const pidPorts = portsByPid.get(pid);
      if (!pidPorts || pidPorts.length === 0) continue;
      const proc = procSnap.processes.get(pid);
      const command = proc
        ? proc.cmdline.join(" ")
        : (procSnap.commByPid.get(pid) ?? "");
      for (const port of pidPorts) {
        const pk = `${pid}:${port}`;
        if (seenPortKeys.has(pk)) continue;
        seenPortKeys.add(pk);
        rowPorts.push({
          port,
          pid,
          command,
          project,
          session_id: sessionId,
          pane_id: pane.id,
          window_id: pane.window_id,
          duplicate: false,
        });
      }
    }
    rowPorts.sort((a, b) =>
      a.port !== b.port ? a.port - b.port : a.pid - b.pid,
    );

    return {
      key,
      space: space.name,
      window_id: pane.window_id,
      window_index: pane.window_index,
      pane_id: pane.id,
      agent: canonicalAgent,
      launch_surface: detectLaunchSurface(agentCmdline),
      pid: pane.pid,
      agent_pid: agentPid,
      project,
      cwd: effectiveCwd,
      session_id: sessionId,
      profile: pane.profile.trim(),
      config_root: "",
      summary,
      current_task: currentTask,
      status: pane.status,
      rate_limited: false,
      model: modelName,
      effort: (metrics?.effort ?? "").trim(),
      version: "",
      usage,
      total_tokens: totalTokens,
      context_tokens: contextTokens,
      context_window: contextWindow,
      context_pct: contextPct,
      warning,
      compaction_count: Math.max(0, metrics?.compactions ?? 0),
      mem_kb: desc.totalRssKb,
      turn_count: turnCount,
      avg_tokens_per_turn: avgTokensPerTurn,
      token_history: tailNumbers(metrics?.tokenHistory, MAX_SESSION_HISTORY_LEN),
      context_history: tailNumbers(
        metrics?.contextHistory,
        MAX_SESSION_HISTORY_LEN,
      ),
      memory_files: Math.max(0, metrics?.memoryFiles ?? 0),
      memory_lines: Math.max(0, metrics?.memoryLines ?? 0),
      ports: rowPorts,
      started_at_ms: pane.hook?.turn_started_ms ?? 0,
      updated_at_ms: pane.hook?.ts_ms ?? 0,
    };
  }

  private async collectQuotas(
    homeDir: string,
    nowMs: number,
    signal?: AbortSignal,
  ): Promise<QuotaInfo[]> {
    const out: QuotaInfo[] = [];
    for (const plugin of this.registry.runtimePlugins()) {
      if (!plugin.readQuota) continue;
      try {
        const limits = await plugin.readQuota({
          profile: "default",
          homeDir,
          realHomeDir: homeDir,
          isDefault: true,
          mode: "localOnly",
          signal,
        });
        if (!limits) continue;
        const quota = mapProviderLimitsToQuotaInfo(plugin, limits, nowMs);
        if (quota) {
          out.push(quota);
        }
      } catch {
        // Ignore individual provider quota failures.
      }
    }
    out.sort((a, b) => a.agent.localeCompare(b.agent));
    return out;
  }

  private collectMcpServers(snap: ScannedProcessSnapshot): LiveMCPServer[] {
    const out: LiveMCPServer[] = [];
    for (const plugin of this.registry.runtimePlugins()) {
      if (!plugin.collectLiveMcp) continue;
      try {
        const servers = plugin.collectLiveMcp(snap);
        if (servers && servers.length > 0) {
          out.push(...servers);
        }
      } catch {
        // Ignore individual provider MCP failures.
      }
    }
    out.sort((a, b) => {
      if (a.last_activity_at !== b.last_activity_at) {
        return b.last_activity_at - a.last_activity_at;
      }
      return a.pid - b.pid;
    });
    return out;
  }
}
