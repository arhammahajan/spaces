import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  SPACES_CONFIG_DIR_NAME,
  type BackendVerb,
  type BackendVerbResult,
  type ConversationTitleQuery,
  type ExitedSpace,
  type HarnessEntry,
  type HarnessProfile,
  type HookChild,
  type HookSnapshot,
  type HookSummary,
  type OutcomeEntry,
  type Pane,
  type Space,
  type Status,
  type Window,
} from "@spaces/types";
import { createProfileStore } from "../plugins/profile-store";
import { realHomeDir } from "../plugins/profiles";
import type { HarnessPluginRegistry } from "../plugins/registry";
import type { HarnessProfileConfig } from "../plugins/types";
import {
  Arbitrator,
  commandName,
  defaultDetectionRegistry,
  detectDescendantAgent,
  detectDescendantProfile,
  detectScreenReading,
  DONE_TTL_MS,
  emptyCounts,
  HOOK_AUTH_TTL_MS,
  HOOK_BLOCK_TTL_MS,
  HOOK_DONE_TTL_MS,
  HOOK_FAILED_TTL_MS,
  HOOK_WORKING_STALE_MS,
  inspectPaneProcess,
  isAgentPane,
  isRuntimeOrVersionCommand,
  isShellApp,
  isShellCommand,
  loadBundledScreenEngine,
  normalizeCommand,
  procIsLive,
  seedAppsFromHooks,
  type DetectionRegistry,
  type PaneProcessInspection,
  type ScreenEngine,
  type ScreenReading,
} from "../detection/index";
import type { DriverPane, DriverSnapshot, MultiplexerDriver } from "../drivers/types";
import {
  captureOpenState,
  captureSpaces,
  type CaptureOptions,
  type HarnessResumePolicy,
} from "../resurrect/capture";
import {
  agentBinaryName,
  autoRestore,
  buildSpawnAttachCommand,
  restoreSpace,
  type AutoRestoreResult,
  type VendorSessionLookup,
} from "../resurrect/restore";
import type { SpacesStore } from "../store/db";
import type { GitCollector } from "../git/collector";
import { killOrphanPorts } from "../telemetry/proc";
import type { WorktreeManager } from "../worktree/manager";

export interface ActivePaneThread {
  threadId: string;
  agent: string;
  profile?: string;
  title?: string;
  vendorSessionId?: string;
  ptyId: string;
  ptyPid: number;
  attached: boolean;
  createdAtMs?: number;
}

export interface BackendServiceOptions {
  /** Path to the launcher binary (`tmux-spaces` / `spaces`) used by `__shim` and restore. */
  selfPath?: string;
  /** Config root directory (defaults to `$SPACES_DIR` or `~/.spaces`). */
  spacesDir?: string;
  /** User home directory (defaults to real `$HOME`, used for binary lookup paths). */
  homeDir?: string;
  /** Optional override path for `harnesses.json`. */
  harnessesPath?: string;
  /** Optional detection registry (defaults to `defaultDetectionRegistry()`). */
  registry?: DetectionRegistry;
  /** Optional plugin registry for live in-process harness discovery. */
  plugins?: HarnessPluginRegistry;
  /** Optional vendor store lookup for Tier 6 restore resolution. */
  vendorLookup?: VendorSessionLookup;
  /** Optional agent-specific resume policy supplied by HarnessPlugins. */
  resumePolicy?: HarnessResumePolicy;
  /** Optional capture overrides (for deterministic tests). */
  captureOptions?: CaptureOptions;
  /** Optional worktree manager for worktree backend verbs. */
  worktrees?: WorktreeManager;
  /** Optional git collector for attaching cached git info to spaces. */
  gitCollector?: GitCollector;
  /** Optional override for Linux `/proc` liveness checks (for deterministic tests). */
  procIsLive?: (pid: number) => boolean;
  /** Optional override for `/proc` descendant agent detection (for deterministic tests). */
  detectDescendantAgent?: (pid: number) => string;
  /** Optional override for `/proc` descendant profile detection (for deterministic tests). */
  detectDescendantProfile?: (pid: number) => string;
  /** Optional override for `/proc` pane process inspection (for deterministic tests). */
  inspectPaneProcess?: (pid: number) => PaneProcessInspection;
  /** Optional callback resolving an active managed PTY thread attached to a tmux pane. */
  resolveActivePaneThread?: (paneId: string) => ActivePaneThread | null;
  /** Optional screen detection engine (defaults to bundled Herdr manifests). */
  screenEngine?: ScreenEngine;
  /** Enable automatic screen capture & sync in `loadSpaces()` (defaults to `true`). */
  enableScreenDetection?: boolean;
  /** Minimum interval (ms) between screen capture sweeps (defaults to `1000`). */
  screenCaptureIntervalMs?: number;
  /** Optional callback resolving conversation titles from native agent session stores. */
  resolveTitles?: (
    queries: readonly ConversationTitleQuery[],
    opts?: { minUpdatedAtMs?: Readonly<Record<string, number>> },
  ) => Promise<Record<string, string>>;
  /** Minimum interval (ms) between conversation-store title refreshes (defaults to `15_000`). */
  titleRefreshIntervalMs?: number;
  /** Optional binary lookup override for in-process harness discovery tests. */
  resolveBinary?: (binaryName: string) => string | null;
  /** Optional unified profile store for profile discovery. */
  profileStore?: {
    list(opts?: {
      agent?: string;
      includeDisabled?: boolean;
      includeDefault?: boolean;
      includeImplicitDirs?: boolean;
    }): HarnessProfileConfig[];
  };
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

const DEFAULT_AUTOSAVE_INTERVAL_MS = 30_000;
const DEFAULT_SCREEN_CAPTURE_INTERVAL_MS = 1_000;
const KITTY_GRAPHICS_APC_TITLE_RE =
  /^G[A-Za-z0-9_]+=[A-Za-z0-9_-]+(?:,[A-Za-z0-9_]+=[A-Za-z0-9_-]+)*(?:;[A-Za-z0-9+/=]*)?$/;

function sanitizeTmuxPaneTitle(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || KITTY_GRAPHICS_APC_TITLE_RE.test(trimmed)) {
    return "";
  }
  return raw;
}

const DEFAULT_TITLE_REFRESH_INTERVAL_MS = 2_000;
const DEFAULT_CAPTURE_LINES = 80;
const MAX_CAPTURE_PANES = 24;
const MAX_CAPTURE_CONCURRENCY = 8;
const SCREEN_WORKING_HEARTBEAT_MS = 30_000;

const RETURNED_SHELL_STALE_OPTIONS = [
  "@spaces_state",
  "@spaces_app",
  "@spaces_profile",
  "@spaces_kind",
  "@spaces_msg",
  "@spaces_ts",
  "@spaces_source",
  "@spaces_title",
  "@spaces_resume_session",
  "@spaces_resume_agent",
  "@spaces_prior_outcome",
  "@spaces_launch_cmd",
] as const;

const ACTIVE_BG_STATES = new Set(["working", "running", "pending", "active", "starting"]);

function normalizeBaseStatus(raw: string): Status {
  switch (raw.trim().toLowerCase()) {
    case "blocked":
    case "needs_you":
    case "waiting":
      return "needs_you";
    case "failed":
    case "error":
      return "failed";
    case "done":
      return "done";
    case "working":
    case "busy":
    case "running":
      return "working";
    case "quiet":
      return "quiet";
    case "new_output":
      return "new_output";
    default:
      return "idle";
  }
}

function nativeFallbackStatus(p: DriverPane): Status {
  if (p.bell && !p.active) {
    return "needs_you";
  }
  if (p.activity && !p.active) {
    return "new_output";
  }
  if (p.silence) {
    return "quiet";
  }
  return "idle";
}

function isStaleBaseStatus(status: Status, kind: string, source: string, ageMs: number): boolean {
  if (ageMs <= 0) {
    return false;
  }
  switch (status) {
    case "working":
      return ageMs > HOOK_WORKING_STALE_MS;
    case "done":
      if (source.trim().toLowerCase() === "screen") {
        return ageMs > DONE_TTL_MS;
      }
      return ageMs > HOOK_DONE_TTL_MS;
    case "failed":
      return ageMs > HOOK_FAILED_TTL_MS;
    case "needs_you":
      if (kind.trim().toLowerCase() === "auth") {
        return ageMs > HOOK_AUTH_TTL_MS;
      }
      return ageMs > HOOK_BLOCK_TTL_MS;
    default:
      return false;
  }
}

function countActiveHookBackground(
  children: readonly HookChild[],
  backgroundTasks: readonly HookChild[],
): { finiteActive: number; serviceActive: number; background: number } {
  const seen = new Set<string>();
  let finiteActive = 0;
  let serviceActive = 0;

  const consider = (item: HookChild, defaultCategory: string): void => {
    const id = item.id.trim();
    if (id) {
      if (seen.has(id)) {
        return;
      }
      seen.add(id);
    }
    if (!ACTIVE_BG_STATES.has(item.state.trim().toLowerCase())) {
      return;
    }
    const category = item.category.trim() || defaultCategory;
    if (category === "finite") {
      finiteActive += 1;
    } else {
      serviceActive += 1;
    }
  };

  for (const task of backgroundTasks) {
    consider(task, "finite");
  }
  for (const child of children) {
    consider(child, "finite");
  }

  let background = 0;
  for (const task of backgroundTasks) {
    if (ACTIVE_BG_STATES.has(task.state.trim().toLowerCase())) {
      background += 1;
    }
  }
  return { finiteActive, serviceActive, background };
}

function isExecutableFile(filePath: string): boolean {
  if (!filePath) {
    return false;
  }
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultSpacesDir(): string {
  const env = process.env.SPACES_DIR?.trim();
  if (env) {
    return env;
  }
  return path.join(os.homedir(), SPACES_CONFIG_DIR_NAME);
}

/**
 * Executes multiplexer-agnostic `BackendVerb`s and space/harness/resurrect operations
 * over any `MultiplexerDriver` (`tmux` now, `kitty` / `zellij` later) backed by `SpacesStore`.
 */
export class BackendService {
  readonly driver: MultiplexerDriver;
  readonly store: SpacesStore;

  private readonly selfPath: string;
  private readonly spacesDir: string;
  private readonly homeDir: string;
  private readonly harnessesPath?: string;
  private readonly registry: DetectionRegistry;
  private readonly plugins?: HarnessPluginRegistry;
  private readonly arbitrator: Arbitrator;
  private readonly vendorLookup?: VendorSessionLookup;
  private readonly resumePolicy?: HarnessResumePolicy;
  private readonly captureOptions?: CaptureOptions;
  private readonly worktrees?: WorktreeManager;
  private readonly gitCollector?: GitCollector;
  private readonly procIsLiveFn: (pid: number) => boolean;
  private readonly detectDescendantAgentFn: (pid: number) => string;
  private readonly detectDescendantProfileFn: (pid: number) => string;
  private readonly inspectPaneProcessFn: (pid: number) => PaneProcessInspection;
  private readonly resolveActivePaneThread?: (paneId: string) => ActivePaneThread | null;
  private readonly screenEngine: ScreenEngine;
  private readonly enableScreenDetection: boolean;
  private readonly screenCaptureIntervalMs: number;
  private readonly resolveTitlesFn?: (
    queries: readonly ConversationTitleQuery[],
    opts?: { minUpdatedAtMs?: Readonly<Record<string, number>> },
  ) => Promise<Record<string, string>>;
  private readonly titleRefreshIntervalMs: number;
  private readonly resolveBinaryFn: (binaryName: string) => string | null;
  private readonly profileStore?: {
    list(opts?: {
      agent?: string;
      includeDisabled?: boolean;
      includeDefault?: boolean;
      includeImplicitDirs?: boolean;
    }): HarnessProfileConfig[];
  };
  private readonly now: () => number;
  private lastAutosaveMs = 0;
  private lastScreenCaptureMs = 0;
  private cachedScreenReadings = new Map<string, ScreenReading>();
  private lastTitlesAtMs = 0;
  private cachedTitles = new Map<string, string>();
  private cachedTitleQueries = new Map<string, ConversationTitleQuery>();
  private cachedTitleSignatures = new Map<string, string>();
  /**
   * Titles applied from the CWD-only session-store fallback, per pane. OSC
   * assigned titles may supersede these preliminary fallbacks (but never
   * exact-session store titles or hook titles).
   */
  private cwdFallbackTitles = new Map<string, string>();
  private recordedLiveProfiles = new Map<string, string>();
  private gitRefreshInFlight = false;

  constructor(
    driver: MultiplexerDriver,
    store: SpacesStore,
    options: BackendServiceOptions = {},
  ) {
    this.driver = driver;
    this.store = store;
    this.selfPath = options.selfPath ?? "spaces";
    this.spacesDir = options.spacesDir ?? defaultSpacesDir();
    this.homeDir = realHomeDir(options.homeDir);
    this.harnessesPath = options.harnessesPath;
    this.registry = options.registry ?? defaultDetectionRegistry();
    this.plugins = options.plugins;
    this.procIsLiveFn = options.procIsLive ?? procIsLive;
    this.detectDescendantAgentFn =
      options.detectDescendantAgent ?? ((pid) => detectDescendantAgent(pid, this.registry));
    this.detectDescendantProfileFn = options.detectDescendantProfile ?? detectDescendantProfile;
    this.inspectPaneProcessFn = options.inspectPaneProcess ?? inspectPaneProcess;
    this.resolveActivePaneThread = options.resolveActivePaneThread;
    this.screenEngine = options.screenEngine ?? loadBundledScreenEngine();
    this.enableScreenDetection = options.enableScreenDetection ?? true;
    this.screenCaptureIntervalMs =
      options.screenCaptureIntervalMs ?? DEFAULT_SCREEN_CAPTURE_INTERVAL_MS;
    this.resolveTitlesFn = options.resolveTitles;
    this.titleRefreshIntervalMs =
      options.titleRefreshIntervalMs ?? DEFAULT_TITLE_REFRESH_INTERVAL_MS;
    this.resolveBinaryFn = options.resolveBinary ?? ((bin) => this.defaultResolveBinary(bin));
    this.profileStore = options.profileStore;
    this.arbitrator = new Arbitrator({
      registry: this.registry,
      procIsLive: this.procIsLiveFn,
      detectDescendantAgent: this.detectDescendantAgentFn,
    });
    this.vendorLookup = options.vendorLookup;
    this.resumePolicy = options.resumePolicy;
    this.captureOptions = options.captureOptions;
    this.worktrees = options.worktrees;
    this.gitCollector = options.gitCollector;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Returns the canonical display app label for an agent identifier (e.g. `"agy"` -> `"antigravity"`).
   */
  displayApp(name: string): string {
    return this.registry.displayApp(name);
  }

  /**
   * Clears remembered arbitration (`done`/`prev`) and cached screen state for a
   * pane (called on PTY spawn/exit, `session_start`, or `clear`).
   */
  resetPaneState(paneId: string): void {
    const id = paneId.trim();
    if (!id) {
      return;
    }
    this.arbitrator.clearPane(id);
    this.cachedScreenReadings.delete(id);
    this.cachedTitles.delete(id);
    this.cachedTitleQueries.delete(id);
    this.recordedLiveProfiles.delete(id);
    this.lastScreenCaptureMs = 0;
    this.lastTitlesAtMs = 0;
  }

  /**
   * Invalidates cached screen readings so the next `loadSpaces()` captures fresh
   * viewports immediately after a hook or OSC 7501 event.
   */
  invalidateScreenCache(paneId?: string): void {
    if (paneId) {
      this.cachedScreenReadings.delete(paneId);
    } else {
      this.cachedScreenReadings.clear();
    }
    this.lastScreenCaptureMs = 0;
  }

  /**
   * Invalidates cached session-store conversation titles so the next `loadSpaces()`
   * immediately picks up harness-generated titles (e.g. after a turn finishes).
   */
  invalidateTitleCache(paneId?: string): void {
    if (paneId) {
      this.cachedTitles.delete(paneId);
      this.cachedTitleQueries.delete(paneId);
      this.cwdFallbackTitles.delete(paneId);
    } else {
      this.cachedTitles.clear();
      this.cachedTitleQueries.clear();
      this.cwdFallbackTitles.clear();
    }
    this.lastTitlesAtMs = 0;
  }

  /**
   * Lists persisted space snapshots whose sessions are not currently running.
   */
  async loadExited(): Promise<ExitedSpace[]> {
    let running: string[] = [];
    try {
      const snap = await this.driver.snapshot();
      running = snap.sessions.map((s) => s.name);
    } catch {
      running = [];
    }
    return this.store.listExitedSpaces(running);
  }

  /**
   * Executes one `BackendVerb` from `backend.exec` RPC.
   */
  async execVerb(verb: BackendVerb): Promise<BackendVerbResult> {
    switch (verb.verb) {
      case "open_space": {
        await this.driver.switchToSpace(verb.name);
        return { kind: "ack" };
      }

      case "focus_pane": {
        await this.driver.focusPane(verb.session, verb.window_id, verb.pane_id);
        return { kind: "ack" };
      }

      case "create_space": {
        await this.driver.newSession(verb.name, verb.cwd);
        try {
          this.store.addOpenSpace(verb.name, true);
        } catch {
          // Best-effort persistence matching cmd/tmux-spaces/main.go.
        }
        return { kind: "ack" };
      }

      case "rename_space": {
        await this.driver.renameSession(verb.old_name, verb.new_name);
        try {
          const existing = this.store.getResurrectSpace(verb.old_name);
          if (existing) {
            this.store.saveResurrectSpace({ ...existing, name: verb.new_name });
            this.store.deleteResurrectSpace(verb.old_name);
          }
          this.store.renameOpenSpace(verb.old_name, verb.new_name);
        } catch {
          // Best-effort persistence.
        }
        return { kind: "ack" };
      }

      case "kill_space": {
        await this.driver.killSession(verb.name);
        try {
          // Explicit close deletes both snapshot and open-space entry atomically.
          this.store.deleteResurrectSpace(verb.name);
        } catch {
          // Best-effort persistence.
        }
        return { kind: "ack" };
      }

      case "new_window": {
        await this.driver.newWindow(verb.session, verb.cwd, verb.name ?? "");
        return { kind: "ack" };
      }

      case "rename_window": {
        await this.driver.renameWindow(verb.window_id, verb.new_name);
        return { kind: "ack" };
      }

      case "kill_window": {
        await this.driver.killWindow(verb.window_id);
        return { kind: "ack" };
      }

      case "launch_agent": {
        let session = verb.session.trim();
        if (session === "") {
          session = await this.driver.currentSession();
          if (!session) {
            throw new Error("could not determine current space");
          }
        }
        const profile = (verb.profile ?? "").trim();
        const extraArgs = verb.args ?? [];
        const label = profile !== "" && profile !== "default" ? profile : verb.agent;
        const bin = agentBinaryName(verb.agent, this.resumePolicy) || verb.agent;
        const cmd = buildSpawnAttachCommand(this.selfPath, bin, {
          profile,
          space: session,
          cwd: verb.cwd,
          args: extraArgs,
        });

        await this.driver.newWindow(session, verb.cwd, label, cmd);
        return { kind: "ack" };
      }

      case "restore_space": {
        const snap = this.store.getResurrectSpace(verb.name);
        if (!snap) {
          throw new Error(`resurrect snapshot not found: ${verb.name}`);
        }
        await restoreSpace(this.driver, snap, {
          selfPath: this.selfPath,
          switch: true,
          resolveSession: this.vendorLookup,
          resumePolicy: this.resumePolicy,
        });
        try {
          this.store.addOpenSpace(verb.name, true);
        } catch {
          // Best-effort persistence.
        }
        return { kind: "ack" };
      }

      case "delete_exited_space": {
        this.store.deleteResurrectSpace(verb.name);
        return { kind: "ack" };
      }

      case "capture_previews": {
        const previews: Record<string, string> = {};
        for (const paneId of verb.pane_ids) {
          if (!paneId) {
            continue;
          }
          try {
            previews[paneId] = await this.driver.capturePaneStyled(paneId);
          } catch {
            // Ignore per-pane capture errors matching cmd/tmux-spaces/main.go.
          }
        }
        return { kind: "previews", previews };
      }

      case "remove_worktree": {
        if (!this.worktrees) {
          throw new Error("worktree manager is not configured in BackendService");
        }
        for (const wid of verb.close_windows ?? []) {
          const id = wid.trim();
          if (id) {
            await this.driver.killWindow(id).catch(() => {});
          }
        }
        await this.worktrees.remove(verb.path, {
          force: verb.force,
          delete_branch: verb.delete_branch,
        });
        return { kind: "ack" };
      }

      case "prune_worktrees": {
        if (!this.worktrees) {
          throw new Error("worktree manager is not configured in BackendService");
        }
        const activePaths: string[] = [];
        const repoDirs: string[] = [];
        const addDir = (dir: string | undefined): void => {
          const trimmed = (dir ?? "").trim();
          if (trimmed) {
            activePaths.push(trimmed);
            repoDirs.push(trimmed);
          }
        };
        if (verb.spaces && verb.spaces.length > 0) {
          for (const sp of verb.spaces) {
            addDir(sp.cwd);
            for (const pane of sp.panes ?? []) {
              addDir(pane.cwd);
            }
          }
        } else {
          // Fall back to live multiplexer snapshot so open worktrees are never pruned.
          const snap = await this.driver.snapshot().catch(() => null);
          if (snap) {
            for (const pane of snap.panes) {
              addDir(pane.currentPath);
            }
          }
        }
        const res = await this.worktrees.prune({
          remove_orphaned_merged: verb.remove_orphaned_merged,
          active_paths: activePaths,
          repo_dirs: repoDirs,
        });
        return {
          kind: "pruned",
          summary: `pruned ${res.pruned_git} git, ${res.pruned_records} records, ${res.removed_paths.length} dirs`,
        };
      }

      case "open_shared_file": {
        const target = verb.path.trim();
        if (!target) {
          throw new Error("open_shared_file requires a non-empty path");
        }
        const session = await this.driver.currentSession();
        if (!session) {
          throw new Error("could not determine current space");
        }
        const editor = process.env.VISUAL?.trim() || process.env.EDITOR?.trim() || "vi";
        await this.driver.newWindow(session, path.dirname(target), path.basename(target), [
          editor,
          target,
        ]);
        return { kind: "ack" };
      }

      case "open_conversation": {
        const conv = verb.conversation;
        const agent = (conv.agent || conv.app || "").trim();
        const sessionId = (conv.resume_target || conv.id || "").trim();
        const profile = (conv.profile || "").trim();
        const cwd = conv.cwd?.trim() || process.cwd();

        // Focus an already-open live pane running this conversation unless force_new_tab is set.
        if (!verb.force_new_tab && sessionId) {
          const liveSpaces = await this.loadSpaces().catch(() => []);
          const wantAgent = this.registry.canonicalOrNormalized(agent);
          for (const sp of liveSpaces) {
            for (const pane of sp.panes) {
              if (pane.is_dead) continue;
              const paneSid =
                (pane.hook?.session_id ?? "").trim() || pane.resume_session.trim();
              if (paneSid !== sessionId) continue;
              const paneAgent = this.registry.canonicalOrNormalized(pane.app);
              if (wantAgent && paneAgent && paneAgent !== wantAgent) continue;
              await this.driver.focusPane(sp.name, pane.window_id, pane.id);
              return { kind: "ack" };
            }
          }
        }

        const targetSession = await this.resolveTargetSession(conv.space);
        const cmd = this.buildResumeLaunchCommand(agent, sessionId, profile, conv.launch_cmd);
        const label = conv.title?.trim() || profile || agent || "chat";

        await this.driver.newWindow(targetSession, cwd, label, cmd);
        try {
          const current = await this.driver.currentSession();
          if (current && current !== targetSession) {
            await this.driver.switchToSpace(targetSession);
          }
        } catch {
          // Best-effort switch.
        }

        if (agent && sessionId) {
          const nowMs = this.now();
          this.store.upsertConversationOverlay({
            agent,
            session_id: sessionId,
            space: targetSession,
            last_opened_ms: nowMs,
            last_outcome: conv.last_outcome || "",
            profile,
            cwd,
            title: conv.title || "",
            updated_at_ms: nowMs,
          });
        }
        return { kind: "ack" };
      }

      case "open_outcome": {
        const out = verb.outcome;
        const agent = (out.agent || out.app || "").trim();
        const sessionId = (out.session_id || "").trim();
        const profile = (out.profile || "").trim();
        const cwd = out.cwd?.trim() || process.cwd();

        const targetSession = await this.resolveTargetSession(out.session);
        const storedCmd =
          agent && sessionId ? this.store.getConversationLaunchCmd(agent, sessionId) : null;
        const cmd = this.buildResumeLaunchCommand(
          agent,
          sessionId,
          profile,
          storedCmd ?? undefined,
        );
        const label = out.title?.trim() || profile || agent || "chat";

        await this.driver.newWindow(targetSession, cwd, label, cmd);
        this.store.removeOutcome({
          agent: out.agent,
          app: out.app,
          session_id: out.session_id,
          session: out.session,
          pane: out.pane,
          ts_ms: out.ts_ms,
        });
        try {
          const current = await this.driver.currentSession();
          if (current && current !== targetSession) {
            await this.driver.switchToSpace(targetSession);
          }
        } catch {
          // Best-effort switch.
        }
        return { kind: "ack" };
      }

      case "create_tab": {
        const req = verb.request;
        let targetCwd = req.folder.trim() || process.cwd();
        if (req.use_worktree) {
          if (req.create_new && this.worktrees) {
            const created = await this.worktrees.create({
              repo_dir: targetCwd,
              branch: req.branch_name || undefined,
              base_ref: req.base_branch || undefined,
              naming: {
                explicit_name: req.branch_name || undefined,
                target_name: req.tab_name || undefined,
                target_kind: "tab",
                harness_app: req.harness_app || undefined,
                harness_title: req.harness_title || undefined,
                harness_prompt: req.harness_prompt || undefined,
                seed: req.auto_seed || 0,
              },
              origin_space: req.session || undefined,
            });
            targetCwd = created.worktree.path;
          } else if (req.existing_path.trim()) {
            targetCwd = req.existing_path.trim();
          }
        }
        const session =
          req.session.trim() || req.space_name.trim() || (await this.driver.currentSession());
        await this.driver.newWindow(session, targetCwd, req.tab_name.trim());
        return { kind: "ack" };
      }

      case "create_space_with_worktree": {
        const req = verb.request;
        let targetCwd = req.folder.trim() || process.cwd();
        if (req.use_worktree) {
          if (req.create_new && this.worktrees) {
            const created = await this.worktrees.create({
              repo_dir: targetCwd,
              branch: req.branch_name || undefined,
              base_ref: req.base_branch || undefined,
              naming: {
                explicit_name: req.branch_name || undefined,
                target_name: req.space_name || undefined,
                target_kind: "space",
                harness_app: req.harness_app || undefined,
                harness_title: req.harness_title || undefined,
                harness_prompt: req.harness_prompt || undefined,
                seed: req.auto_seed || 0,
              },
              origin_space: req.space_name || undefined,
            });
            targetCwd = created.worktree.path;
          } else if (req.existing_path.trim()) {
            targetCwd = req.existing_path.trim();
          }
        }
        const spaceName = req.space_name.trim() || path.basename(targetCwd) || "space";
        await this.driver.newSession(spaceName, targetCwd);
        try {
          this.store.addOpenSpace(spaceName, true);
        } catch {
          // Best-effort persistence.
        }
        return { kind: "ack" };
      }

      case "kill_orphan_ports": {
        const count = killOrphanPorts(verb.orphans);
        return { kind: "killed_ports", count };
      }

      case "send_keys": {
        if (!this.driver.sendKeys) {
          throw new Error(`driver ${this.driver.kind} does not support send_keys`);
        }
        await this.driver.sendKeys(verb.target, verb.text);
        return { kind: "ack" };
      }

      case "capture_pane": {
        const text = await this.driver.capturePane(verb.target, verb.lines || 200);
        return { kind: "captured", text };
      }

      case "set_pane_status": {
        const pane = verb.pane_id.trim();
        if (!pane) {
          throw new Error("set_pane_status requires a non-empty pane_id");
        }
        const rawState = verb.state.trim().toLowerCase();
        if (rawState === "clear") {
          for (const opt of [
            "@spaces_state",
            "@spaces_app",
            "@spaces_profile",
            "@spaces_kind",
            "@spaces_msg",
            "@spaces_ts",
            "@spaces_source",
            "@spaces_title",
            "@spaces_resume_session",
            "@spaces_resume_agent",
            "@spaces_prior_outcome",
            "@spaces_launch_cmd",
          ]) {
            await this.driver.unsetPaneOption(pane, opt);
          }
          return { kind: "ack" };
        }
        const state = rawState === "failed" ? "error" : rawState;
        await this.driver.setPaneOption(pane, "@spaces_state", state);
        if (verb.app !== undefined) {
          await this.driver.setPaneOption(pane, "@spaces_app", verb.app);
        }
        if (verb.profile !== undefined) {
          if (verb.profile === "") {
            await this.driver.unsetPaneOption(pane, "@spaces_profile");
          } else {
            await this.driver.setPaneOption(pane, "@spaces_profile", verb.profile);
          }
        }
        if (verb.kind !== undefined) {
          if (verb.kind === "") {
            await this.driver.unsetPaneOption(pane, "@spaces_kind");
          } else {
            await this.driver.setPaneOption(pane, "@spaces_kind", verb.kind);
          }
        }
        if (verb.msg !== undefined) {
          if (verb.msg === "") {
            await this.driver.unsetPaneOption(pane, "@spaces_msg");
          } else {
            await this.driver.setPaneOption(pane, "@spaces_msg", verb.msg);
          }
        }
        await this.driver.setPaneOption(pane, "@spaces_ts", String(this.now()));
        return { kind: "ack" };
      }

      default: {
        const exhaustive: never = verb;
        throw new Error(`unknown backend verb: ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  private async resolveTargetSession(preferred?: string): Promise<string> {
    const pref = (preferred ?? "").trim();
    const sessions = await this.driver.listSessions().catch(() => []);
    if (pref && sessions.some((s) => s.name === pref)) {
      return pref;
    }
    const current = await this.driver.currentSession().catch(() => "");
    if (current) {
      return current;
    }
    if (sessions.length > 0) {
      return sessions[0]!.name;
    }
    throw new Error("could not determine target space");
  }

  private buildResumeLaunchCommand(
    agent: string,
    sessionId: string,
    profile: string,
    storedLaunchCmd?: string[],
  ): string[] {
    if (storedLaunchCmd && storedLaunchCmd.length > 0) {
      return [...storedLaunchCmd];
    }
    const resumeArgs =
      agent && sessionId && this.resumePolicy?.resumeArgs
        ? this.resumePolicy.resumeArgs(agent, sessionId)
        : [];
    const bin = agentBinaryName(agent, this.resumePolicy) || agent;
    return buildSpawnAttachCommand(this.selfPath, bin, {
      profile,
      args: resumeArgs,
    });
  }

  /**
   * Builds live `Space[]` from the multiplexer snapshot, seeds apps from hooks,
   * evaluates Herdr screen manifests for candidate agent panes, runs the
   * three-layer `Arbitrator`, and syncs screen transitions / stale shell cleanup
   * back to the multiplexer.
   */
  async loadSpaces(readings?: Map<string, ScreenReading>): Promise<Space[]> {
    const snap = await this.driver.snapshot();
    const nowMs = this.now();
    const spaces = this.buildSpacesFromSnapshot(snap, nowMs);
    const hookSnap = this.buildHookSnapshot(nowMs);

    // Seed unresolved pane apps from hooks before screen capture so Layer 3
    // can evaluate panes whose process command is generic (e.g. node/2.1.76).
    seedAppsFromHooks(spaces, hookSnap, this.registry);

    const effectiveReadings =
      readings !== undefined
        ? readings
        : this.enableScreenDetection
          ? await this.captureScreenReadings(spaces, nowMs)
          : null;

    this.arbitrator.apply(spaces, hookSnap, effectiveReadings, nowMs);
    this.stripPluginAliasTitles(spaces);

    if (this.gitCollector) {
      this.gitCollector.attachCached(spaces);
      this.scheduleGitRefresh(spaces);
    }

    await this.populateSessionStoreTitles(spaces, nowMs);
    this.applyPluginAssignedOscTitles(spaces);

    const newlyDone = this.arbitrator.takeNewlyDone();
    if (readings === undefined && this.enableScreenDetection) {
      await this.syncScreenStateToTmux(spaces, effectiveReadings, newlyDone, nowMs);
      if (newlyDone.length > 0) {
        this.recordScreenOutcomes(spaces, newlyDone, nowMs);
      }
    }

    return spaces;
  }

  private stripPluginAliasTitles(spaces: Space[]): void {
    if (!this.plugins) {
      return;
    }
    for (const sp of spaces) {
      for (const pane of sp.panes) {
        const rawTitle = pane.title.trim();
        if (!rawTitle || !pane.app.trim()) {
          continue;
        }
        const plugin = this.plugins.get(pane.app);
        if (!plugin) {
          continue;
        }
        const lowerTitle = rawTitle.toLowerCase();
        if (
          plugin.spec.aliases.some((alias) => alias.trim().toLowerCase() === lowerTitle) ||
          plugin.spec.binary.trim().toLowerCase() === lowerTitle
        ) {
          pane.title = "";
        }
      }
    }
  }

  private applyPluginAssignedOscTitles(spaces: Space[]): void {
    if (!this.plugins) {
      return;
    }
    const norm = (s: string | null | undefined): string =>
      (s ?? "").replace(/\s+/g, " ").trim();
    for (const sp of spaces) {
      for (const pane of sp.panes) {
        if (pane.is_dead || !pane.app.trim() || !pane.title.trim()) {
          continue;
        }
        const plugin = this.plugins.get(pane.app);
        if (!plugin?.extractAssignedOscTitle) {
          continue;
        }
        const assigned = plugin.extractAssignedOscTitle(pane.title, pane.cwd).trim();
        if (!assigned) {
          continue;
        }
        const current = norm(pane.conversation_title);
        const screenPrompt = norm(pane.screen_title);
        const hookTitle = norm(pane.hook?.title);
        const cwdFallback = norm(this.cwdFallbackTitles.get(pane.id));
        const isPreliminaryPrompt =
          current === "" ||
          (screenPrompt !== "" && current === screenPrompt) ||
          (hookTitle !== "" && current === hookTitle) ||
          (cwdFallback !== "" && current === cwdFallback);
        if (isPreliminaryPrompt) {
          pane.conversation_title = assigned;
        }
      }
    }
  }

  private scheduleGitRefresh(spaces: readonly Space[]): void {
    const collector = this.gitCollector;
    if (!collector || this.gitRefreshInFlight) {
      return;
    }
    const cwds: string[] = [];
    for (const sp of spaces) {
      if (sp.cwd.trim()) {
        cwds.push(sp.cwd);
      }
      for (const pane of sp.panes) {
        if (pane.cwd.trim()) {
          cwds.push(pane.cwd);
        }
      }
    }
    if (cwds.length === 0) {
      return;
    }
    this.gitRefreshInFlight = true;
    void collector
      .fetchGit(cwds)
      .then((gitMap) => (gitMap.size > 0 ? collector.fetchForge(gitMap) : undefined))
      .catch(() => {})
      .finally(() => {
        this.gitRefreshInFlight = false;
      });
  }

  /**
   * Enriches persisted outcomes with up-to-date conversation titles from native
   * agent session stores (porting Go's `enrichOutcomeTitles`).
   */
  async enrichOutcomes(outcomes: readonly OutcomeEntry[]): Promise<OutcomeEntry[]> {
    if (!this.resolveTitlesFn || outcomes.length === 0) {
      return outcomes.map((o) => ({ ...o }));
    }

    const queries: ConversationTitleQuery[] = [];
    for (let i = 0; i < outcomes.length; i += 1) {
      const o = outcomes[i]!;
      const sid = (o.session_id ?? "").trim();
      if (!sid) {
        continue;
      }
      const agentName = (o.agent ?? "").trim() || (o.app ?? "").trim();
      if (!agentName) {
        continue;
      }
      queries.push({
        key: String(i),
        agent: agentName,
        cwd: o.cwd ?? "",
        session_id: sid,
      });
    }

    if (queries.length === 0) {
      return outcomes.map((o) => ({ ...o }));
    }

    let titles: Record<string, string> = {};
    try {
      titles = (await this.resolveTitlesFn(queries)) ?? {};
    } catch {
      return outcomes.map((o) => ({ ...o }));
    }

    return outcomes.map((o, i) => {
      const resolved = (titles[String(i)] ?? "").trim();
      if (!resolved) {
        return { ...o };
      }
      return { ...o, title: resolved };
    });
  }

  private async populateSessionStoreTitles(spaces: Space[], nowMs: number): Promise<void> {
    if (!this.resolveTitlesFn) {
      return;
    }

    const multiPaneCounts = new Map<string, number>();
    for (const sp of spaces) {
      for (const pane of sp.panes) {
        if (pane.is_dead || !isAgentPane(pane, this.registry)) {
          continue;
        }
        const canonAgent = this.registry.canonicalOrNormalized(pane.app);
        if (!canonAgent) {
          continue;
        }
        const plugin = this.plugins?.get(canonAgent);
        if (plugin?.spec.worktreeOnly) {
          continue;
        }
        const key = `${canonAgent}\0${pane.cwd}`;
        multiPaneCounts.set(key, (multiPaneCounts.get(key) ?? 0) + 1);
      }
    }

    const queries: ConversationTitleQuery[] = [];
    const querySignatures = new Map<string, string>();
    const skipped: string[] = [];
    const exactSidPanes = new Set<string>();
    const minUpdatedAtMs: Record<string, number> = {};

    for (const sp of spaces) {
      for (const pane of sp.panes) {
        if (pane.is_dead || !isAgentPane(pane, this.registry)) {
          continue;
        }
        const canonAgent = this.registry.canonicalOrNormalized(pane.app);
        const plugin = canonAgent ? this.plugins?.get(canonAgent) : undefined;
        const activeThread = this.resolveActivePaneThread?.(pane.id) ?? null;
        let sid = pane.resume_session.trim();
        const hookSid = (pane.hook?.session_id ?? "").trim();
        if (hookSid) {
          sid = hookSid;
        } else if (this.resumePolicy?.discoverLiveSessionId) {
          // Prefer the live open conversation FD over @spaces_resume_session.
          // Managed PTY panes run the agent under `activeThread.ptyPid` inside the PTY host,
          // whereas unmanaged panes run it directly under `pane.pid`.
          const candidatePids: number[] = [];
          if (activeThread && activeThread.ptyPid > 0) {
            candidatePids.push(activeThread.ptyPid);
          }
          if (pane.pid > 0 && !candidatePids.includes(pane.pid)) {
            candidatePids.push(pane.pid);
          }
          for (const candidatePid of candidatePids) {
            const liveSid = this.resumePolicy.discoverLiveSessionId(pane.app, candidatePid).trim();
            if (liveSid) {
              sid = liveSid;
              pane.resume_session = liveSid;
              break;
            }
          }
        }

        if (sid) {
          const prof = pane.profile.trim();
          const launchCmd = pane.launch_command ?? [];
          if (prof || launchCmd.length > 0) {
            const recordKey = `${sid}\x1f${prof}\x1f${launchCmd.join("\0")}`;
            if (this.recordedLiveProfiles.get(pane.id) !== recordKey) {
              this.recordedLiveProfiles.set(pane.id, recordKey);
              try {
                this.store.upsertConversationOverlay({
                  agent: pane.app,
                  session_id: sid,
                  space: sp.name,
                  profile: prof,
                  cwd: pane.cwd,
                  title: pane.conversation_title,
                  launch_cmd: launchCmd.length > 0 ? [...launchCmd] : undefined,
                  updated_at_ms: nowMs,
                });
              } catch {
                // Best-effort overlay persistence.
              }
            }
          }
        }

        // When we have an exact session ID, always query the native conversation store
        // so generated/updated titles supersede preliminary prompt fallbacks.
        // Without a session ID, only do CWD-based lookup if no title is set yet.
        if (!sid && pane.conversation_title.trim() !== "") {
          continue;
        }

        // Suppress CWD-only fallback for freshly launched idle panes with no
        // session ID or user prompt yet (e.g. brand-new Codex/Claude in ~),
        // so an empty new session never inherits an old conversation's title.
        if (
          !sid &&
          pane.status === "idle" &&
          (!pane.hook ||
            (pane.hook.title.trim() === "" &&
              (pane.hook.event === "session_start" || pane.hook.state === "idle")))
        ) {
          skipped.push(pane.id);
          continue;
        }

        // Suppress ambiguous CWD fallback when multiple panes of the same agent share a CWD.
        const multiKey = `${canonAgent}\0${pane.cwd}`;
        if (!plugin?.spec.worktreeOnly && !sid && (multiPaneCounts.get(multiKey) ?? 0) > 1) {
          skipped.push(pane.id);
          continue;
        }

        if (sid) {
          exactSidPanes.add(pane.id);
        } else {
          // For CWD-only fallback, ignore conversations older than when this
          // pane's agent session started (5s grace for clock/write skew).
          let startedAtMs = activeThread?.createdAtMs ?? 0;
          if (startedAtMs <= 0 && pane.hook?.turn_started_ms && pane.hook.turn_started_ms > 0) {
            startedAtMs = pane.hook.turn_started_ms;
          }
          if (startedAtMs <= 0 && pane.pid > 0 && process.platform === "linux") {
            try {
              const st = statSync(`/proc/${pane.pid}`);
              if (st.ctimeMs > 0) {
                startedAtMs = Math.trunc(st.ctimeMs);
              }
            } catch {
              // Process may have vanished or non-procfs test PID.
            }
          }
          if (startedAtMs > 0) {
            minUpdatedAtMs[pane.id] = Math.max(0, startedAtMs - 5_000);
          }
        }
        queries.push({
          key: pane.id,
          agent: pane.app,
          cwd: pane.cwd,
          session_id: sid,
        });
        querySignatures.set(
          pane.id,
          `${pane.status}\0${pane.title.trim()}\0${pane.hook?.event ?? ""}`,
        );
      }
    }

    for (const id of skipped) {
      this.cachedTitles.delete(id);
      this.cachedTitleQueries.delete(id);
      this.cachedTitleSignatures.delete(id);
      this.cwdFallbackTitles.delete(id);
    }

    if (queries.length === 0) {
      return;
    }

    let useCache =
      this.lastTitlesAtMs > 0 &&
      nowMs >= this.lastTitlesAtMs &&
      nowMs - this.lastTitlesAtMs < this.titleRefreshIntervalMs;
    if (useCache) {
      for (const q of queries) {
        const prev = this.cachedTitleQueries.get(q.key);
        if (
          !prev ||
          prev.agent !== q.agent ||
          prev.cwd !== q.cwd ||
          prev.session_id !== q.session_id
        ) {
          useCache = false;
          break;
        }
        if (this.cachedTitleSignatures.get(q.key) !== querySignatures.get(q.key)) {
          useCache = false;
          break;
        }
        const cached = this.cachedTitles.get(q.key);
        if (!cached || cached.trim() === "") {
          useCache = false;
          break;
        }
      }
    }

    if (!useCache) {
      try {
        const hasMinBounds = Object.keys(minUpdatedAtMs).length > 0;
        const fetched = await this.resolveTitlesFn(
          queries,
          hasMinBounds ? { minUpdatedAtMs } : undefined,
        );
        if (fetched) {
          for (const q of queries) {
            this.cachedTitles.set(q.key, fetched[q.key] ?? "");
            this.cachedTitleQueries.set(q.key, q);
            this.cachedTitleSignatures.set(q.key, querySignatures.get(q.key) ?? "");
          }
        }
      } catch {
        // Best-effort title lookup; keep any previously cached titles.
      }
      this.lastTitlesAtMs = nowMs;
    }

    for (const sp of spaces) {
      for (const pane of sp.panes) {
        const title = (this.cachedTitles.get(pane.id) ?? "").trim();
        if (title && (exactSidPanes.has(pane.id) || pane.conversation_title.trim() === "")) {
          pane.conversation_title = title;
          if (exactSidPanes.has(pane.id)) {
            this.cwdFallbackTitles.delete(pane.id);
          } else {
            this.cwdFallbackTitles.set(pane.id, title);
          }
        }
      }
    }
  }

  /**
   * Loads launchable harnesses from `$SPACES_HARNESSES_PATH`, `$TMUX_SPACES_HARNESSES_FILE`,
   * or `<spacesDir>/harnesses.json` (canonical `snake_case` schema), merging any enabled
   * profile directories found under `<spacesDir>/profiles/`, and (when no explicit override
   * file is configured and `plugins` is wired) supplementing live-detected binaries in-process.
   */
  loadHarnesses(): HarnessEntry[] {
    const explicitCandidates = [
      this.harnessesPath,
      process.env.SPACES_HARNESSES_PATH?.trim(),
      process.env.TMUX_SPACES_HARNESSES_FILE?.trim(),
    ].filter((p): p is string => Boolean(p && p.length > 0));

    let rawEntries: HarnessEntry[] = [];
    let usedExplicitFile = false;

    for (const filePath of explicitCandidates) {
      const loaded = readHarnessesFile(filePath);
      if (loaded !== null) {
        rawEntries = loaded;
        usedExplicitFile = true;
        break;
      }
    }

    if (!usedExplicitFile) {
      const defaultPath = path.join(this.spacesDir, "harnesses.json");
      const loaded = readHarnessesFile(defaultPath);
      if (loaded !== null) {
        rawEntries = loaded;
      }
    }

    const diskProfiles = discoverDiskProfiles(this.spacesDir, this.profileStore);

    if (!usedExplicitFile && this.plugins) {
      rawEntries = this.mergeDiscoveredPluginHarnesses(rawEntries, diskProfiles);
    }

    if (rawEntries.length > 0) {
      const merged = rawEntries.map((entry) => {
        const extra = diskProfiles.get(entry.name.toLowerCase());
        if (!extra || extra.length === 0) {
          return entry;
        }
        const seen = new Set(entry.profiles.map((p) => p.name.toLowerCase()));
        const profiles = [...entry.profiles];
        for (const p of extra) {
          if (!seen.has(p.name.toLowerCase())) {
            seen.add(p.name.toLowerCase());
            profiles.push(p);
          }
        }
        return { ...entry, profiles };
      });
      return merged.filter((entry) => {
        if (entry.profiles && entry.profiles.length > 0) {
          return true;
        }
        const state = (entry.binary_state ?? "").trim().toLowerCase();
        return state === "" || state === "ok";
      });
    }

    return [];
  }

  private mergeDiscoveredPluginHarnesses(
    existing: HarnessEntry[],
    diskProfiles: Map<string, HarnessProfile[]>,
  ): HarnessEntry[] {
    if (!this.plugins) {
      return existing;
    }
    const out = existing.map((e) => ({ ...e, profiles: [...e.profiles] }));
    const byKey = new Map<string, number>();
    for (let i = 0; i < out.length; i += 1) {
      const name = out[i]!.name.trim().toLowerCase();
      if (name) {
        byKey.set(name, i);
      }
      const canon = this.registry.canonicalId(name);
      if (canon && !byKey.has(canon)) {
        byKey.set(canon, i);
      }
    }

    const extraDiscovered: HarnessEntry[] = [];
    for (const plugin of this.plugins.runtimePlugins()) {
      const id = plugin.spec.id.trim();
      const idLower = id.toLowerCase();
      if (!idLower) {
        continue;
      }
      const binName = (plugin.spec.binary || id).trim();
      const resolvedBin = this.resolveBinaryFn(binName);
      const profs = diskProfiles.get(idLower) ?? [];

      const existingIdx = byKey.get(idLower);
      if (existingIdx !== undefined) {
        const cur = out[existingIdx]!;
        const state = (cur.binary_state ?? "").trim().toLowerCase();
        if (state === "missing" && resolvedBin) {
          out[existingIdx] = {
            ...cur,
            binary: resolvedBin,
            binary_state: "ok",
          };
        }
        continue;
      }

      if (!resolvedBin && profs.length === 0) {
        continue;
      }

      extraDiscovered.push({
        name: id,
        binary: resolvedBin ?? binName,
        binary_state: resolvedBin ? "ok" : "missing",
        description: "",
        profiles: [...profs],
      });
    }

    extraDiscovered.sort((a, b) => a.name.localeCompare(b.name));
    return [...out, ...extraDiscovered];
  }

  private defaultResolveBinary(binaryName: string): string | null {
    const trimmed = binaryName.trim();
    if (!trimmed) {
      return null;
    }
    if (trimmed.includes("/")) {
      return isExecutableFile(trimmed) ? trimmed : null;
    }
    const fromPath = Bun.which(trimmed);
    if (fromPath) {
      return fromPath;
    }
    if (this.homeDir) {
      const knownLocations = [
        path.join(this.homeDir, ".local", "bin", trimmed),
        path.join(this.homeDir, ".local", "libexec", "antigravity", trimmed),
        path.join(this.homeDir, ".local", "share", "fnm", "aliases", "default", "bin", trimmed),
        path.join(this.homeDir, ".local", "share", "deepseek-harness", "bin", trimmed),
        path.join(this.homeDir, ".local", "share", "kimi-cli", "bin", trimmed),
        path.join(this.homeDir, ".opencode", "bin", trimmed),
        path.join(this.homeDir, ".kimi-code", "bin", trimmed),
        path.join(this.homeDir, ".kilo", "bin", trimmed),
        path.join(this.homeDir, ".grok", "bin", trimmed),
        path.join(this.homeDir, ".minimax-code", "bin", trimmed),
      ];
      for (const candidate of knownLocations) {
        if (isExecutableFile(candidate)) {
          return candidate;
        }
      }
    }
    return null;
  }

  private async captureScreenReadings(
    spaces: Space[],
    nowMs: number,
  ): Promise<Map<string, ScreenReading>> {
    if (
      this.lastScreenCaptureMs > 0 &&
      nowMs >= this.lastScreenCaptureMs &&
      nowMs - this.lastScreenCaptureMs < this.screenCaptureIntervalMs
    ) {
      return new Map(this.cachedScreenReadings);
    }

    const targets: Pane[] = [];
    for (const sp of spaces) {
      for (const pane of sp.panes) {
        if (targets.length >= MAX_CAPTURE_PANES) {
          break;
        }
        if (pane.is_dead) {
          continue;
        }
        const manifestId = this.registry.screenManifestId(pane.app);
        if (!manifestId || !this.screenEngine.manifest(manifestId)) {
          continue;
        }
        targets.push(pane);
      }
      if (targets.length >= MAX_CAPTURE_PANES) {
        break;
      }
    }

    const readings = new Map<string, ScreenReading>();
    if (targets.length > 0) {
      let nextIdx = 0;
      const workerCount = Math.min(MAX_CAPTURE_CONCURRENCY, targets.length);
      const workers: Promise<void>[] = [];
      for (let w = 0; w < workerCount; w += 1) {
        workers.push(
          (async () => {
            while (nextIdx < targets.length) {
              const idx = nextIdx;
              nextIdx += 1;
              const pane = targets[idx]!;
              try {
                const viewport = await this.driver.capturePane(pane.id, DEFAULT_CAPTURE_LINES);
                const plugin = this.plugins?.get(pane.app) ?? null;
                const pluginHooks = plugin
                  ? {
                      ...(plugin.extractViewportTitle
                        ? { extractViewportTitle: (v: string) => plugin.extractViewportTitle!(v) }
                        : {}),
                      ...(plugin.isFreshIdleViewport
                        ? { isFreshIdleViewport: (v: string) => plugin.isFreshIdleViewport!(v) }
                        : {}),
                    }
                  : undefined;
                const reading = detectScreenReading(
                  pane.app,
                  viewport,
                  pane.title,
                  this.registry,
                  this.screenEngine,
                  pluginHooks,
                );
                readings.set(pane.id, reading);
              } catch {
                // Skip unreadable/vanished panes silently.
              }
            }
          })(),
        );
      }
      await Promise.all(workers);
    }

    this.lastScreenCaptureMs = nowMs;
    this.cachedScreenReadings = new Map(readings);
    return readings;
  }

  private async syncScreenStateToTmux(
    spaces: Space[],
    readings: Map<string, ScreenReading> | null,
    newlyDone: string[],
    nowMs: number,
  ): Promise<void> {
    const doneSet = new Set(newlyDone);
    const tsStr = String(nowMs);
    const writeScreenState = async (paneId: string, state: string): Promise<void> => {
      await this.driver.setPaneOption(paneId, "@spaces_state", state).catch(() => {});
      await this.driver.setPaneOption(paneId, "@spaces_ts", tsStr).catch(() => {});
      await this.driver.setPaneOption(paneId, "@spaces_source", "screen").catch(() => {});
    };

    for (const sp of spaces) {
      for (const pane of sp.panes) {
        if (pane.is_dead) {
          continue;
        }
        if (pane.returned_to_shell) {
          for (const opt of RETURNED_SHELL_STALE_OPTIONS) {
            await this.driver.unsetPaneOption(pane.id, opt).catch(() => {});
          }
          this.store.clearHookPane(sp.name, String(pane.numeric_id));
          this.arbitrator.clearPane(pane.id);
          this.cachedScreenReadings.delete(pane.id);
          continue;
        }
        if (!isAgentPane(pane, this.registry)) {
          continue;
        }
        if (doneSet.has(pane.id)) {
          await writeScreenState(pane.id, "done");
          continue;
        }
        const reading = readings?.get(pane.id);
        if (
          !reading ||
          reading.skip_state_update ||
          reading.osc_authority ||
          this.registry.isOscAuthority(pane.app)
        ) {
          continue;
        }
        if (
          pane.status === "working" &&
          reading.visible_working &&
          (pane.base_status !== "working" ||
            pane.base_age_ms <= 0 ||
            pane.base_age_ms >= SCREEN_WORKING_HEARTBEAT_MS)
        ) {
          await writeScreenState(pane.id, "working");
        } else if (
          pane.status === "idle" &&
          reading.fresh_idle &&
          pane.base_status !== "idle" &&
          pane.source.trim().toLowerCase() === "screen"
        ) {
          await writeScreenState(pane.id, "idle");
        }
      }
    }
  }

  private recordScreenOutcomes(spaces: Space[], paneIds: string[], nowMs: number): void {
    const want = new Set(paneIds);
    for (const sp of spaces) {
      for (const pane of sp.panes) {
        if (!want.has(pane.id) || !isAgentPane(pane, this.registry)) {
          continue;
        }
        const sid =
          (pane.hook?.session_id ?? "").trim() || pane.resume_session.trim();
        const text = pane.text.trim() || "turn complete";
        try {
          this.store.recordOutcome(
            {
              session: sp.name,
              pane: pane.id.replace(/^%/, ""),
              agent: this.registry.canonicalOrNormalized(pane.app),
              app: pane.app,
              profile: pane.profile,
              outcome: "done",
              text,
              title: pane.conversation_title.trim() || pane.screen_title.trim(),
              model: pane.hook?.model ?? "",
              session_id: sid,
              cwd: pane.cwd,
              ts_ms: nowMs,
            },
            nowMs,
          );
        } catch {
          // Best-effort screen outcome persistence.
        }
      }
    }
  }

  /**
   * Captures all running spaces and open state into `SpacesStore`, honoring the
   * `@spaces_restored == "pending"` startup guard and 30s autosave throttle.
   */
  async autosaveSpaces(force = false): Promise<{ saved: number; skipped: boolean }> {
    const nowMs = this.now();
    if (!force && this.lastAutosaveMs > 0 && nowMs - this.lastAutosaveMs < DEFAULT_AUTOSAVE_INTERVAL_MS) {
      return { saved: 0, skipped: true };
    }

    const restoredState = await this.driver.getGlobalOption("@spaces_restored").catch(() => "");
    if (restoredState.trim() === "pending") {
      return { saved: 0, skipped: true };
    }

    const snap = await this.driver.snapshot();
    if (snap.sessions.length === 0) {
      return { saved: 0, skipped: false };
    }

    const hookSnap = this.buildHookSnapshot(nowMs);
    const spaceSnaps = captureSpaces(snap, hookSnap, this.store, {
      ...this.captureOptions,
      resumePolicy: this.captureOptions?.resumePolicy ?? this.resumePolicy,
      nowMs,
    });
    const openState = captureOpenState(snap, nowMs);

    this.store.transaction(() => {
      for (const sp of spaceSnaps) {
        this.store.saveResurrectSpace(sp);
      }
      this.store.saveOpenState(openState);
    });

    this.lastAutosaveMs = nowMs;
    return { saved: spaceSnaps.length, skipped: false };
  }

  /**
   * Runs startup `autoRestore` using `MultiplexerDriver` and `SpacesStore`.
   */
  async autoRestoreSpaces(): Promise<AutoRestoreResult> {
    return autoRestore(this.driver, this.store, {
      selfPath: this.selfPath,
      resolveSession: this.vendorLookup,
      resumePolicy: this.resumePolicy,
    });
  }

  private buildHookSnapshot(nowMs: number): HookSnapshot {
    const records = this.store.listHookPanes(nowMs);
    const panes: Record<string, Record<string, HookSummary>> = {};
    for (const rec of records) {
      let sessionMap = panes[rec.session];
      if (!sessionMap) {
        sessionMap = {};
        panes[rec.session] = sessionMap;
      }
      const { finiteActive, serviceActive, background } = countActiveHookBackground(
        rec.children,
        rec.background_tasks,
      );
      sessionMap[rec.pane] = {
        agent: rec.agent,
        app: rec.app,
        state: rec.state,
        kind: rec.kind ?? "",
        event: rec.event,
        source: rec.source,
        ts_ms: rec.ts_ms,
        state_since_ms: rec.state_since_ms,
        turn_started_ms: rec.turn_started_ms,
        text: rec.text,
        title:
          (rec.title ?? "").trim() ||
          (rec.prompt ?? "").trim().replace(/\s+/g, " ").slice(0, 120),
        model: rec.model ?? "",
        session_id: rec.session_id ?? "",
        cwd: rec.cwd ?? "",
        usage: rec.usage ?? null,
        child_count: rec.children.length,
        background,
        finite_active: finiteActive,
        service_active: serviceActive,
        waiting_on: rec.waiting_on ?? "",
        children: rec.children,
        background_tasks: rec.background_tasks,
        has_detail: Boolean(rec.prompt || rec.tool || rec.reply || rec.usage),
      };
    }

    return {
      ok: true,
      version: 1,
      now_ms: nowMs,
      spool_pending: 0,
      panes,
      outcomes: this.store.listOutcomes(nowMs),
    };
  }

  private buildSpacesFromSnapshot(snap: DriverSnapshot, nowMs: number): Space[] {
    const windowsBySession = new Map<string, Window[]>();
    for (const w of snap.windows) {
      const list = windowsBySession.get(w.sessionName) ?? [];
      list.push({
        id: w.id,
        index: w.index,
        name: w.name,
        active: w.active,
        last: w.last,
        zoomed: w.zoomed,
        bell: w.bell,
        activity: w.activity,
        silence: w.silence,
        width: w.width,
        height: w.height,
        activity_at_ms: w.activityAtSec > 0 ? w.activityAtSec * 1000 : 0,
        layout: w.layout,
        worktree_path: w.worktreePath,
        worktree_name: w.worktreeName,
        worktree_base: w.worktreeBase,
        worktree_managed: w.worktreeManaged,
      });
      windowsBySession.set(w.sessionName, list);
    }

    const panesBySession = new Map<string, Pane[]>();
    for (const p of snap.panes) {
      const list = panesBySession.get(p.sessionName) ?? [];
      list.push(this.toModelPane(p, nowMs));
      panesBySession.set(p.sessionName, list);
    }

    return snap.sessions.map((s) => {
      const windows = windowsBySession.get(s.name) ?? [];
      const panes = panesBySession.get(s.name) ?? [];
      const activePane = panes.find((p) => p.is_active && p.window_active) ?? panes[0];
      return {
        name: s.name,
        id: s.id,
        is_current: s.name === snap.currentSession,
        windows,
        panes,
        cwd: activePane?.cwd ?? "",
        git: null,
        worktree_path: s.worktreePath,
        worktree_name: s.worktreeName,
        worktree_base: s.worktreeBase,
        worktree_managed: s.worktreeManaged,
        counts: emptyCounts(),
        status: "idle",
        connected_clients: s.attached,
        created_at_ms: s.createdAtSec > 0 ? s.createdAtSec * 1000 : 0,
      };
    });
  }

  private matchActivePaneThread(
    p: DriverPane,
    cmd: string,
    fgCmd: string,
  ): ActivePaneThread | null {
    if (p.dead || !this.resolveActivePaneThread) {
      return null;
    }
    const thread = this.resolveActivePaneThread(p.id);
    if (!thread) {
      return null;
    }
    const cmdLower = cmd.toLowerCase();
    const fgExe = commandName(fgCmd).toLowerCase();
    const runningSpacesClient =
      cmdLower === "spaces" ||
      cmdLower === "tmux-spaces" ||
      fgExe === "spaces" ||
      fgExe === "tmux-spaces";
    if (runningSpacesClient) {
      return thread;
    }
    if (thread.attached && !isShellCommand(cmd)) {
      return thread;
    }
    return null;
  }

  private shellReturnedFromAgent(
    p: DriverPane,
    cmd: string,
    activeThread: ActivePaneThread | null,
  ): boolean {
    if (activeThread) {
      return false;
    }
    const app = p.spacesApp.trim();
    if (app === "" || isShellApp(app)) {
      return false;
    }
    const hasLiveDescendantAgent = (): boolean =>
      p.pid > 0 && this.detectDescendantAgentFn(p.pid) !== "";

    if (isShellCommand(cmd)) {
      const src = p.spacesSource.trim().toLowerCase();
      if (src === "osc7501" || src === "hook") {
        return !hasLiveDescendantAgent();
      }
      if (p.pid > 0 && this.registry.isKnownAgent(app)) {
        return !hasLiveDescendantAgent();
      }
      return false;
    }

    if (
      isRuntimeOrVersionCommand(cmd) &&
      !this.registry.isKnownAgent(cmd) &&
      p.pid > 0 &&
      this.procIsLiveFn(p.pid)
    ) {
      return !hasLiveDescendantAgent();
    }

    return false;
  }

  private resolveApp(p: DriverPane, shellReturned: boolean, descAgent: string): string {
    const cmd = commandName(p.currentCommand);
    if (!shellReturned && descAgent !== "") {
      const app = p.spacesApp.trim();
      if (
        app !== "" &&
        this.registry.canonicalOrNormalized(app) === this.registry.canonicalOrNormalized(descAgent)
      ) {
        if (app.toLowerCase() === normalizeCommand(app)) {
          return app;
        }
      }
      return this.registry.displayApp(descAgent);
    }

    if (!shellReturned) {
      const app = p.spacesApp.trim();
      if (app !== "") {
        if (isShellCommand(app)) {
          return "shell";
        }
        const norm = normalizeCommand(app);
        if (this.registry.isKnownAgent(norm)) {
          if (app.toLowerCase() === norm) {
            return app;
          }
          return norm;
        }
        return app;
      }
    }

    if (cmd !== "") {
      if (isShellCommand(cmd)) {
        return "shell";
      }
      const norm = normalizeCommand(cmd);
      if (this.registry.isKnownAgent(norm)) {
        return this.registry.displayApp(norm);
      }
      if (descAgent !== "") {
        return this.registry.displayApp(descAgent);
      }
      return cmd;
    }

    return "terminal";
  }

  private toModelPane(p: DriverPane, nowMs: number): Pane {
    const cmd = commandName(p.currentCommand);
    const procInfo =
      !p.dead && p.pid > 0
        ? this.inspectPaneProcessFn(p.pid)
        : { foregroundCmd: "", childProcessCount: 0 };
    const activeThread = this.matchActivePaneThread(p, cmd, procInfo.foregroundCmd);
    const returnedToShell = this.shellReturnedFromAgent(p, cmd, activeThread);

    let descAgent = "";
    if (activeThread) {
      const threadAgent = activeThread.agent.trim();
      if (threadAgent !== "") {
        descAgent = this.registry.canonicalOrNormalized(threadAgent);
      }
    } else if (
      !returnedToShell &&
      p.pid > 0 &&
      (isRuntimeOrVersionCommand(cmd) || isShellCommand(cmd))
    ) {
      descAgent = this.detectDescendantAgentFn(p.pid);
    }

    const staleOtherAgentMeta =
      descAgent !== "" &&
      p.spacesApp.trim() !== "" &&
      this.registry.canonicalOrNormalized(p.spacesApp) !==
        this.registry.canonicalOrNormalized(descAgent);

    let baseStatus: Status;
    let baseAgeMs = 0;
    let baseText = "";
    let kind = "";
    let source = "";
    let convTitle = "";
    let resumeSession = "";
    let profile = "";
    let hasSpacesMeta = false;

    if (returnedToShell || staleOtherAgentMeta) {
      baseStatus = nativeFallbackStatus(p);
    } else {
      baseStatus =
        p.spacesState.trim() === "" ? nativeFallbackStatus(p) : normalizeBaseStatus(p.spacesState);
      if (p.spacesTsMs > 0 && nowMs >= p.spacesTsMs) {
        baseAgeMs = nowMs - p.spacesTsMs;
      }
      baseText = p.spacesMsg;
      kind = p.spacesKind;
      source = p.spacesSource;
      convTitle = p.spacesTitle.trim();
      resumeSession = p.resumeSession.trim();
      profile = p.profile.trim();
      hasSpacesMeta = Boolean(p.spacesApp.trim() || p.spacesState.trim() || p.spacesSource.trim());
      if (
        p.spacesState.trim() !== "" &&
        isStaleBaseStatus(baseStatus, kind, source, baseAgeMs)
      ) {
        baseStatus = nativeFallbackStatus(p);
        baseText = "";
        kind = "";
        source = "";
        baseAgeMs = 0;
      }
    }

    if (activeThread) {
      hasSpacesMeta = true;
      const threadProfile = (activeThread.profile ?? "").trim();
      if (profile === "" && threadProfile !== "" && threadProfile !== "default") {
        profile = threadProfile;
      }
      const threadTitle = (activeThread.title ?? "").trim();
      if (convTitle === "" && threadTitle !== "") {
        convTitle = threadTitle;
      }
      const threadSid = (activeThread.vendorSessionId ?? "").trim();
      if (resumeSession === "" && threadSid !== "") {
        resumeSession = threadSid;
      }
    }

    const app = this.resolveApp(p, returnedToShell, descAgent);
    if (
      !p.dead &&
      !returnedToShell &&
      profile === "" &&
      p.pid > 0 &&
      this.registry.isKnownAgent(app)
    ) {
      profile = this.detectDescendantProfileFn(p.pid).trim();
    }

    return {
      id: p.id,
      numeric_id: p.numericId,
      pane_index: p.paneIndex,
      window_id: p.windowId,
      window_index: p.windowIndex,
      window_name: p.windowName,
      title: sanitizeTmuxPaneTitle(p.title),
      conversation_title: convTitle,
      base_conv_title: convTitle,
      screen_title: "",
      resume_session: resumeSession,
      profile,
      command: p.currentCommand,
      start_command: p.startCommand,
      foreground_cmd: procInfo.foregroundCmd,
      launch_command: p.launchCommand,
      child_process_count: procInfo.childProcessCount,
      app,
      status: baseStatus,
      base_status: baseStatus,
      text: baseText,
      base_text: baseText,
      kind,
      source,
      hook: null,
      git: null,
      cwd: p.currentPath,
      age_ms: baseAgeMs,
      base_age_ms: baseAgeMs,
      width: p.width,
      height: p.height,
      is_active: p.active,
      window_active: p.windowActive,
      in_mode: p.inMode,
      synchronized: p.synchronized,
      is_dead: p.dead,
      dead_status: p.deadStatus,
      has_spaces_meta: hasSpacesMeta,
      returned_to_shell: returnedToShell,
      pid: p.pid,
    };
  }
}

function readHarnessesFile(filePath: string): HarnessEntry[] | null {
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!Array.isArray(parsed.agents)) {
      return null;
    }
    return parsed.agents
      .map((item) => normalizeHarnessEntry(item))
      .filter((entry): entry is HarnessEntry => entry !== null);
  } catch {
    return null;
  }
}

function asNonEmptyString(val: unknown): string {
  return typeof val === "string" ? val.trim() : "";
}

function normalizeHarnessProfile(raw: unknown, fallbackAgent: string): HarnessProfile | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const name = asNonEmptyString(obj.name);
  if (!name) {
    return null;
  }
  const displayName = asNonEmptyString(obj.display_name);
  const source = asNonEmptyString(obj.source);
  const agent = asNonEmptyString(obj.agent) || fallbackAgent;
  return {
    name,
    display_name: displayName,
    source,
    agent,
  };
}

function normalizeHarnessEntry(raw: unknown): HarnessEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const name = asNonEmptyString(obj.name);
  if (!name) {
    return null;
  }
  const binary = asNonEmptyString(obj.binary);
  const binaryState = asNonEmptyString(obj.binary_state);
  const description = asNonEmptyString(obj.description);
  const profiles: HarnessProfile[] = Array.isArray(obj.profiles)
    ? obj.profiles
        .map((p) => normalizeHarnessProfile(p, name))
        .filter((p): p is HarnessProfile => p !== null)
    : [];
  return {
    name,
    binary,
    binary_state: binaryState,
    description,
    profiles,
  };
}

function pushDiscoveredProfile(
  out: Map<string, HarnessProfile[]>,
  agent: string,
  name: string,
  displayName: string,
): void {
  const list = out.get(agent) ?? [];
  if (!list.some((existing) => existing.name.toLowerCase() === name.toLowerCase())) {
    list.push({
      name,
      display_name: displayName || name,
      source: "store",
      agent,
    });
    out.set(agent, list);
  }
}

function discoverDiskProfiles(
  spacesDir: string,
  profileStore?: {
    list(opts?: {
      agent?: string;
      includeDisabled?: boolean;
      includeDefault?: boolean;
      includeImplicitDirs?: boolean;
    }): HarnessProfileConfig[];
  },
): Map<string, HarnessProfile[]> {
  const out = new Map<string, HarnessProfile[]>();
  const store = profileStore ?? createProfileStore({ spacesDir });
  const configs = store.list({
    includeDisabled: false,
    includeDefault: false,
    includeImplicitDirs: false,
  });
  for (const cfg of configs) {
    if (!cfg.enabled) {
      continue;
    }
    const agent = asNonEmptyString(cfg.agent).toLowerCase();
    const profName = asNonEmptyString(cfg.name);
    if (!agent || !profName || profName.toLowerCase() === "default") {
      continue;
    }
    pushDiscoveredProfile(
      out,
      agent,
      profName,
      asNonEmptyString(cfg.displayName) || profName,
    );
  }
  return out;
}
