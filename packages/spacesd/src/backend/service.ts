import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  SPACES_CONFIG_DIR_NAME,
  type BackendVerb,
  type BackendVerbResult,
  type ExitedSpace,
  type HarnessEntry,
  type HarnessProfile,
  type HookSnapshot,
  type HookSummary,
  type Pane,
  type Space,
  type Status,
  type Window,
} from "@spaces/types";
import { realHomeDir } from "../plugins/profiles";
import {
  Arbitrator,
  commandName,
  defaultDetectionRegistry,
  emptyCounts,
  isShellCommand,
  type DetectionRegistry,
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

export interface BackendServiceOptions {
  /** Path to the launcher binary (`tmux-spaces` / `spaces`) used by `__shim` and restore. */
  selfPath?: string;
  /** Config root directory (defaults to `$SPACES_DIR` or `~/.spaces`). */
  spacesDir?: string;
  /** User home directory (defaults to real `$HOME`, used for `~/.harness` fallbacks). */
  homeDir?: string;
  /** Optional override path for `harnesses.json`. */
  harnessesPath?: string;
  /** Optional detection registry (defaults to `defaultDetectionRegistry()`). */
  registry?: DetectionRegistry;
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
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

const DEFAULT_AUTOSAVE_INTERVAL_MS = 30_000;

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
  private readonly arbitrator: Arbitrator;
  private readonly vendorLookup?: VendorSessionLookup;
  private readonly resumePolicy?: HarnessResumePolicy;
  private readonly captureOptions?: CaptureOptions;
  private readonly worktrees?: WorktreeManager;
  private readonly gitCollector?: GitCollector;
  private readonly now: () => number;
  private lastAutosaveMs = 0;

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
    this.arbitrator = new Arbitrator({ registry: this.registry });
    this.vendorLookup = options.vendorLookup;
    this.resumePolicy = options.resumePolicy;
    this.captureOptions = options.captureOptions;
    this.worktrees = options.worktrees;
    this.gitCollector = options.gitCollector;
    this.now = options.now ?? (() => Date.now());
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
        const res = await this.worktrees.prune({
          remove_orphaned_merged: verb.remove_orphaned_merged,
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
        const session = req.session.trim() || (await this.driver.currentSession());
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
   * Builds live `Space[]` from the multiplexer snapshot, attaches hook state from
   * `SpacesStore`, and runs the Step 3 three-layer `Arbitrator`.
   */
  async loadSpaces(readings?: Map<string, ScreenReading>): Promise<Space[]> {
    const snap = await this.driver.snapshot();
    const nowMs = this.now();
    const spaces = this.buildSpacesFromSnapshot(snap, nowMs);
    const hookSnap = this.buildHookSnapshot(nowMs);
    this.arbitrator.apply(spaces, hookSnap, readings ?? null, nowMs);
    return spaces;
  }

  /**
   * Loads launchable harnesses from `$SPACES_HARNESSES_PATH`, `$TMUX_SPACES_HARNESSES_FILE`,
   * `~/.spaces/harnesses.json`, or legacy `~/.harness/harnesses.json`, normalizing both
   * `snake_case` and legacy `camelCase` fields and merging any enabled profile directories
   * found under `<spacesDir>/profiles/` and `~/.harness/profiles/`.
   */
  loadHarnesses(): HarnessEntry[] {
    const candidates = [
      this.harnessesPath,
      process.env.SPACES_HARNESSES_PATH?.trim(),
      process.env.TMUX_SPACES_HARNESSES_FILE?.trim(),
      path.join(this.spacesDir, "harnesses.json"),
      this.homeDir ? path.join(this.homeDir, ".harness", "harnesses.json") : "",
    ].filter((p): p is string => Boolean(p && p.length > 0));

    let rawEntries: HarnessEntry[] = [];
    for (const filePath of candidates) {
      if (!existsSync(filePath)) {
        continue;
      }
      try {
        const raw = readFileSync(filePath, "utf8");
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (!Array.isArray(parsed.agents)) {
          continue;
        }
        rawEntries = parsed.agents
          .map((item) => normalizeHarnessEntry(item))
          .filter((entry): entry is HarnessEntry => entry !== null);
        break;
      } catch {
        continue;
      }
    }

    const diskProfiles = discoverDiskProfiles(this.spacesDir, this.homeDir);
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
        title: rec.title ?? "",
        model: rec.model ?? "",
        session_id: rec.session_id ?? "",
        cwd: rec.cwd ?? "",
        usage: rec.usage ?? null,
        child_count: rec.children.length,
        background: rec.background_tasks.length,
        finite_active: 0,
        service_active: 0,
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

  private toModelPane(p: DriverPane, nowMs: number): Pane {
    const baseStatus = normalizeBaseStatus(p.spacesState);
    const baseAgeMs = p.spacesTsMs > 0 && nowMs >= p.spacesTsMs ? nowMs - p.spacesTsMs : 0;
    const hasSpacesMeta = Boolean(p.spacesApp || p.spacesState || p.spacesSource);
    const cmd = commandName(p.currentCommand);
    const returnedToShell = hasSpacesMeta && isShellCommand(cmd) && !this.registry.isKnownAgent(cmd);
    const app = p.spacesApp || (cmd || "terminal");

    return {
      id: p.id,
      numeric_id: p.numericId,
      pane_index: p.paneIndex,
      window_id: p.windowId,
      window_index: p.windowIndex,
      window_name: p.windowName,
      title: p.title,
      conversation_title: p.spacesTitle,
      base_conv_title: p.spacesTitle,
      screen_title: "",
      resume_session: p.resumeSession,
      profile: p.profile,
      command: p.currentCommand,
      start_command: p.startCommand,
      foreground_cmd: "",
      launch_command: p.launchCommand,
      child_process_count: 0,
      app,
      status: baseStatus,
      base_status: baseStatus,
      text: p.spacesMsg,
      base_text: p.spacesMsg,
      kind: p.spacesKind,
      source: p.spacesSource,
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
  const displayName = asNonEmptyString(obj.display_name) || asNonEmptyString(obj.displayName);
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
  const binaryState = asNonEmptyString(obj.binary_state) || asNonEmptyString(obj.binaryState);
  const description = asNonEmptyString(obj.description) || asNonEmptyString(obj.note);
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

function discoverDiskProfiles(spacesDir: string, homeDir: string): Map<string, HarnessProfile[]> {
  const out = new Map<string, HarnessProfile[]>();
  const roots = [path.join(spacesDir, "profiles")];
  if (homeDir) {
    const harnessProfiles = path.join(homeDir, ".harness", "profiles");
    if (path.resolve(harnessProfiles) !== path.resolve(roots[0]!)) {
      roots.push(harnessProfiles);
    }
  }

  for (const root of roots) {
    if (!existsSync(root)) {
      continue;
    }
    let agentDirs;
    try {
      agentDirs = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const agentEntry of agentDirs) {
      if (!agentEntry.isDirectory()) {
        continue;
      }
      const agent = agentEntry.name.trim().toLowerCase();
      if (!agent) {
        continue;
      }
      let profDirs;
      try {
        profDirs = readdirSync(path.join(root, agentEntry.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const profEntry of profDirs) {
        if (!profEntry.isDirectory()) {
          continue;
        }
        const profName = profEntry.name.trim();
        if (!profName || profName.toLowerCase() === "default") {
          continue;
        }
        const profPath = path.join(root, agentEntry.name, profEntry.name, "profile.json");
        if (!existsSync(profPath)) {
          continue;
        }
        try {
          const parsed = JSON.parse(readFileSync(profPath, "utf8")) as Record<string, unknown>;
          if (parsed.enabled === false) {
            continue;
          }
          const list = out.get(agent) ?? [];
          if (!list.some((existing) => existing.name.toLowerCase() === profName.toLowerCase())) {
            list.push({
              name: profName,
              display_name:
                asNonEmptyString(parsed.display_name) ||
                asNonEmptyString(parsed.displayName) ||
                profName,
              source: "store",
              agent,
            });
            out.set(agent, list);
          }
        } catch {
          // Ignore unreadable profile.json files.
        }
      }
    }
  }

  return out;
}
