import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TmuxDriver, type TmuxRunResult, type TmuxRunner } from "../drivers/tmux";
import { createDefaultPluginRegistry } from "../plugins/providers/index";
import type { HarnessProfileConfig } from "../plugins/types";
import { SpacesStore } from "../store/db";
import { BackendService, type ActivePaneThread } from "./service";

class RecordingTmuxRunner implements TmuxRunner {
  readonly calls: string[][] = [];
  private readonly responder: (args: string[]) => TmuxRunResult;

  constructor(responder?: (args: string[]) => TmuxRunResult) {
    this.responder =
      responder ??
      ((args) => {
        if (args[0] === "list-clients") {
          return { stdout: "/dev/pts/1\n", stderr: "", exitCode: 0 };
        }
        if (args[0] === "display-message" && args[2] === "#{session_name}") {
          return { stdout: "main\n", stderr: "", exitCode: 0 };
        }
        if (args[0] === "capture-pane") {
          return { stdout: `preview for ${args[args.length - 1]}\n`, stderr: "", exitCode: 0 };
        }
        if (args[0] === "new-session" && args.includes("-P")) {
          return { stdout: "@10\x1f%10\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      });
  }

  async run(args: string[]): Promise<TmuxRunResult> {
    this.calls.push([...args]);
    return this.responder(args);
  }
}

describe("BackendService", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function setup(responder?: (args: string[]) => TmuxRunResult) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "spacesd-backend-"));
    tempDirs.push(dir);
    const runner = new RecordingTmuxRunner(responder);
    const driver = new TmuxDriver({ runner, env: {} });
    const store = new SpacesStore(":memory:");
    const service = new BackendService(driver, store, {
      selfPath: "/usr/local/bin/spaces",
      spacesDir: dir,
      now: () => 1_700_000_000_000,
    });
    return { dir, runner, driver, store, service };
  }

  test("executes OpenSpace, FocusPane, NewWindow, KillWindow, CreateSpace, RenameSpace, KillSpace", async () => {
    const { runner, store, service } = setup();

    expect(await service.execVerb({ verb: "open_space", name: "work" })).toEqual({ kind: "ack" });
    expect(runner.calls.some((c) => c[0] === "switch-client" && c[2] === "work")).toBe(true);

    expect(
      await service.execVerb({
        verb: "focus_pane",
        session: "work",
        window_id: "@2",
        pane_id: "%7",
      }),
    ).toEqual({ kind: "ack" });
    expect(runner.calls.some((c) => c[0] === "select-window" && c[2] === "@2")).toBe(true);
    expect(runner.calls.some((c) => c[0] === "select-pane" && c[2] === "%7")).toBe(true);

    expect(
      await service.execVerb({ verb: "create_space", name: "demo", cwd: "/tmp" }),
    ).toEqual({ kind: "ack" });
    expect(store.getOpenState()?.spaces).toContain("demo");
    expect(store.getOpenState()?.active_session).toBe("demo");

    expect(
      await service.execVerb({ verb: "new_window", session: "demo", cwd: "/tmp", name: "dev" }),
    ).toEqual({ kind: "ack" });
    expect(
      runner.calls.some(
        (c) =>
          c[0] === "new-window" &&
          c.includes("demo:") &&
          c.includes("-n") &&
          c.includes("dev"),
      ),
    ).toBe(true);

    expect(await service.execVerb({ verb: "kill_window", window_id: "@9" })).toEqual({
      kind: "ack",
    });
    expect(runner.calls.some((c) => c[0] === "kill-window" && c[2] === "@9")).toBe(true);

    expect(
      await service.execVerb({ verb: "rename_space", old_name: "demo", new_name: "demo2" }),
    ).toEqual({ kind: "ack" });
    expect(store.getOpenState()?.spaces).toContain("demo2");

    expect(await service.execVerb({ verb: "kill_space", name: "demo2" })).toEqual({
      kind: "ack",
    });
    expect(store.getOpenState()?.spaces).not.toContain("demo2");
  });

  test("LaunchAgent builds spaces spawn --attach argv with and without profile", async () => {
    const { runner, service } = setup();

    // Without profile: uses agent binary name (`cursor-agent` for `cursor`)
    await service.execVerb({
      verb: "launch_agent",
      session: "main",
      cwd: "/repo",
      agent: "cursor",
      profile: "",
    });
    const noProfileCall = runner.calls.find(
      (c) => c[0] === "new-window" && c.includes("cursor-agent"),
    );
    expect(noProfileCall).toBeDefined();
    expect(noProfileCall?.slice(-8)).toEqual([
      "/usr/local/bin/spaces",
      "spawn",
      "cursor-agent",
      "--attach",
      "--space",
      "main",
      "--cwd",
      "/repo",
    ]);

    // With profile: uses `--profile <P>` and labels window with profile
    await service.execVerb({
      verb: "launch_agent",
      session: "main",
      cwd: "/repo",
      agent: "claude",
      profile: "work",
    });
    const profileCall = runner.calls.find((c) => c[0] === "new-window" && c.includes("--profile"));
    expect(profileCall).toBeDefined();
    expect(profileCall).toContain("-n");
    expect(profileCall).toContain("work");
    expect(profileCall?.slice(-10)).toEqual([
      "/usr/local/bin/spaces",
      "spawn",
      "claude",
      "--attach",
      "--profile",
      "work",
      "--space",
      "main",
      "--cwd",
      "/repo",
    ]);
  });

  test("CapturePreviews, RestoreSpace, and LoadHarnesses work via SpacesStore", async () => {
    const { dir, store, service } = setup();

    const previews = await service.execVerb({
      verb: "capture_previews",
      pane_ids: ["%1", "%2"],
      lines: 20,
    });
    expect(previews).toEqual({
      kind: "previews",
      previews: {
        "%1": "preview for %1\n",
        "%2": "preview for %2\n",
      },
    });

    store.saveResurrectSpace({
      version: 1,
      name: "restored",
      saved_at_ms: 1_700_000_000_000,
      cwd: "/tmp",
      worktree_path: "",
      worktree_name: "",
      worktree_base: "",
      main_repo_root: "",
      active_window_index: 0,
      windows: [
        {
          index: 0,
          name: "shell",
          layout: "",
          active: true,
          zoomed: false,
          width: 120,
          height: 40,
          worktree_path: "",
          worktree_name: "",
          worktree_base: "",
          panes: [
            {
              index: 0,
              id: "%1",
              cwd: "/tmp",
              command: "zsh",
              app: "",
              title: "",
              active: true,
              agent: "",
              session_id: "",
              profile: "",
              full_command: [],
            },
          ],
        },
      ],
    });

    expect(await service.execVerb({ verb: "restore_space", name: "restored" })).toEqual({
      kind: "ack",
    });
    expect(store.getOpenState()?.spaces).toContain("restored");

    writeFileSync(
      path.join(dir, "harnesses.json"),
      JSON.stringify({
        version: 1,
        agents: [
          { name: "claude", binary_state: "ok", profiles: [] },
          { name: "missing", binary_state: "missing", profiles: [] },
          { name: "codex", binary_state: "missing", profiles: [{ name: "work" }] },
        ],
      }),
    );
    const harnesses = service.loadHarnesses();
    expect(harnesses.map((h) => h.name)).toEqual(["claude", "codex"]);
  });

  test("LoadHarnesses reads <spacesDir>/harnesses.json and merges disk profiles", () => {
    const fakeHome = mkdtempSync(path.join(os.tmpdir(), "spacesd-harness-home-"));
    tempDirs.push(fakeHome);
    const spacesDir = path.join(fakeHome, ".spaces");
    const profileDir = path.join(spacesDir, "profiles", "claude", "work");
    mkdirSync(profileDir, { recursive: true });

    writeFileSync(
      path.join(spacesDir, "harnesses.json"),
      JSON.stringify({
        version: 1,
        schema_version: 2,
        generated_at_ms: 1795182582000,
        agents: [
          {
            name: "antigravity",
            binary: "/opt/bin/agy",
            binary_state: "ok",
            description: "Antigravity CLI",
            profiles: [
              { name: "saucerf166", display_name: "Saucer", source: "store", agent: "antigravity" },
            ],
          },
          {
            name: "antigravity-acp",
            binary: "",
            binary_state: "missing",
            description: "Unavailable",
            profiles: [],
          },
          {
            name: "claude",
            binary: "claude",
            binary_state: "ok",
            description: "Claude Code",
            profiles: [],
          },
        ],
      }),
    );
    writeFileSync(
      path.join(profileDir, "profile.json"),
      JSON.stringify({
        agent: "claude",
        display_name: "Work Claude",
        enabled: true,
        router: false,
      }),
    );

    const runner = new RecordingTmuxRunner();
    const driver = new TmuxDriver({ runner, env: {} });
    const store = new SpacesStore(":memory:");
    const service = new BackendService(driver, store, {
      spacesDir,
      homeDir: fakeHome,
    });

    const harnesses = service.loadHarnesses();
    expect(harnesses.map((h) => h.name)).toEqual(["antigravity", "claude"]);
    expect(harnesses[0]!.description).toBe("Antigravity CLI");
    expect(harnesses[0]!.binary_state).toBe("ok");
    expect(harnesses[0]!.profiles[0]!.display_name).toBe("Saucer");
    expect(harnesses[1]!.profiles).toEqual([
      { name: "work", display_name: "Work Claude", source: "store", agent: "claude" },
    ]);
  });

  test("loadSpaces ignores stale hooks on returned-to-shell zsh panes and clears stale @spaces_* options", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "spacesd-detect-shell-"));
    tempDirs.push(dir);
    const us = "\x1f";
    const paneLine = [
      "spaces", "@1", "0", "zsh", "%1", "user@host:~/repo", "zsh", "/repo", "600812",
      "1", "1", "0", "0", "0", "0",
      "done", "opencode", "", "turn complete", "1700000000000",
      "0", "", "", "hook", "", "120", "40", "0", "0", "zsh", "0", "",
    ].join(us);

    const runner = new RecordingTmuxRunner((args) => {
      if (args[0] === "list-sessions") {
        return { stdout: `$0${us}spaces${us}1${us}1700000000${us}1${us}${us}${us}${us}0\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "list-windows") {
        return { stdout: `spaces${us}@1${us}0${us}zsh${us}1${us}0${us}0${us}0${us}${us}0${us}0${us}120${us}40${us}0${us}${us}${us}${us}0\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "list-panes") {
        return { stdout: `${paneLine}\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "display-message") {
        return { stdout: `spaces${us}%1\n`, stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const driver = new TmuxDriver({ runner, env: {} });
    const store = new SpacesStore(":memory:");
    store.upsertHookPane({
      session: "spaces",
      pane: "1",
      agent: "opencode",
      app: "opencode",
      source: "hook",
      state: "done",
      kind: null,
      event: "stop",
      ts_ms: 1_700_000_001_000,
      state_since_ms: 1_700_000_001_000,
      turn_started_ms: 1_700_000_000_000,
      text: "turn complete",
      title: "",
      prompt: null,
      tool: null,
      reply: null,
      model: null,
      profile: null,
      session_id: null,
      cwd: "/repo",
      usage: null,
      children: [],
      background_tasks: [],
      waiting_on: null,
      last_event: null,
    });

    const service = new BackendService(driver, store, {
      spacesDir: dir,
      now: () => 1_700_000_002_000,
      procIsLive: () => true,
      detectDescendantAgent: () => "",
      detectDescendantProfile: () => "",
      inspectPaneProcess: () => ({ foregroundCmd: "", childProcessCount: 0 }),
    });

    const spaces = await service.loadSpaces();
    expect(spaces).toHaveLength(1);
    const pane = spaces[0]!.panes[0]!;
    expect(pane.app).toBe("shell");
    expect(pane.returned_to_shell).toBe(true);
    expect(pane.status).toBe("idle");
    expect(pane.hook).toBeNull();
    // Stale @spaces_* options were unset on the returned-to-shell pane.
    expect(
      runner.calls.some(
        (c) =>
          c[0] === "set-option" &&
          c.includes("-p") &&
          c.includes("-u") &&
          c.includes("@spaces_app"),
      ),
    ).toBe(true);
  });

  test("loadSpaces resolves live /proc descendant agents, managed spaces-pty threads, and screen readings", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "spacesd-detect-live-"));
    tempDirs.push(dir);
    const us = "\x1f";
    // Pane %1: versioned Claude binary "2.1.76" with stale @spaces_app="codex"
    const pane1 = [
      "work", "@1", "0", "claude", "%1", "Claude", "2.1.76", "/repo", "1001",
      "1", "1", "0", "0", "0", "0",
      "working", "codex", "", "old codex", "1700000000000",
      "0", "", "", "hook", "", "120", "40", "0", "0", "zsh", "0", "",
    ].join(us);
    // Pane %2: managed `spaces spawn codex --profile personal` running `spaces` client
    const pane2 = [
      "work", "@2", "1", "personal", "%2", "Codex", "spaces", "/repo", "2002",
      "0", "0", "0", "0", "0", "0",
      "", "", "", "", "0",
      "0", "", "", "", "", "120", "40", "0", "0", "spaces", "0", "",
    ].join(us);

    let captureViewport = "⠋ Working on refactor\n───── esc to cancel\n";
    let nowMs = 1_700_000_005_000;

    const runner = new RecordingTmuxRunner((args) => {
      if (args[0] === "list-sessions") {
        return { stdout: `$0${us}work${us}1${us}1700000000${us}2${us}${us}${us}${us}0\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "list-windows") {
        return {
          stdout: [
            `work${us}@1${us}0${us}claude${us}1${us}0${us}0${us}0${us}${us}0${us}0${us}120${us}40${us}0${us}${us}${us}${us}0`,
            `work${us}@2${us}1${us}personal${us}0${us}0${us}0${us}0${us}${us}0${us}0${us}120${us}40${us}0${us}${us}${us}${us}0`,
          ].join("\n") + "\n",
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "list-panes") {
        return { stdout: `${pane1}\n${pane2}\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "display-message") {
        return { stdout: `work${us}%1\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "capture-pane") {
        return { stdout: captureViewport, stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const driver = new TmuxDriver({ runner, env: {} });
    const store = new SpacesStore(":memory:");
    const activeThread: ActivePaneThread = {
      threadId: "thr_codex_1",
      agent: "codex",
      profile: "personal",
      title: "Fix detection",
      ptyId: "pty_codex_1",
      ptyPid: 9001,
      attached: true,
    };

    const service = new BackendService(driver, store, {
      spacesDir: dir,
      now: () => nowMs,
      screenCaptureIntervalMs: 0,
      procIsLive: () => true,
      detectDescendantAgent: (pid) => (pid === 1001 ? "claude" : ""),
      detectDescendantProfile: (pid) => (pid === 1001 ? "work-claude" : ""),
      inspectPaneProcess: (pid) =>
        pid === 1001
          ? { foregroundCmd: "2.1.76 --resume sess1", childProcessCount: 2 }
          : { foregroundCmd: "spaces spawn codex --profile personal", childProcessCount: 1 },
      resolveActivePaneThread: (paneId) => (paneId === "%2" ? activeThread : null),
    });

    const first = await service.loadSpaces();
    const p1 = first[0]!.panes.find((p) => p.id === "%1")!;
    const p2 = first[0]!.panes.find((p) => p.id === "%2")!;

    // %1 resolved to claude via /proc despite stale @spaces_app="codex"
    expect(p1.app).toBe("claude");
    expect(p1.profile).toBe("work-claude");
    expect(p1.foreground_cmd).toBe("2.1.76 --resume sess1");
    expect(p1.child_process_count).toBe(2);

    // %2 resolved to codex + profile via active managed thread
    expect(p2.app).toBe("codex");
    expect(p2.profile).toBe("personal");
    expect(p2.conversation_title).toBe("Fix detection");
    expect(p2.returned_to_shell).toBe(false);
    expect(p2.has_spaces_meta).toBe(true);
    // Screen engine captured %2 viewport and saw working state
    expect(runner.calls.some((c) => c[0] === "capture-pane" && c.includes("%2"))).toBe(true);

    // Verify screen detection runs for %1 (claude) as well:
    expect(runner.calls.some((c) => c[0] === "capture-pane" && c.includes("%1"))).toBe(true);

    // Antigravity screen working -> idle synthesizes done, syncs to tmux, and records outcome.
    const agyPane = [
      "work", "@3", "2", "agy", "%3", "Antigravity", "agy", "/repo", "3003",
      "0", "0", "0", "0", "0", "0",
      "", "", "", "", "0",
      "0", "", "", "", "", "120", "40", "0", "0", "agy", "0", "",
    ].join(us);
    let agyViewport = "⠋ Thinking through patch\n───── esc to cancel\n";
    let agyNow = 1_700_000_010_000;
    const agyRunner = new RecordingTmuxRunner((args) => {
      if (args[0] === "list-sessions") {
        return { stdout: `$0${us}work${us}1${us}1700000000${us}1${us}${us}${us}${us}0\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "list-windows") {
        return { stdout: `work${us}@3${us}2${us}agy${us}1${us}0${us}0${us}0${us}${us}0${us}0${us}120${us}40${us}0${us}${us}${us}${us}0\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "list-panes") {
        return { stdout: `${agyPane}\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "display-message") {
        return { stdout: `work${us}%3\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "capture-pane") {
        return { stdout: agyViewport, stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const agyStore = new SpacesStore(":memory:");
    const agyService = new BackendService(new TmuxDriver({ runner: agyRunner, env: {} }), agyStore, {
      spacesDir: dir,
      now: () => agyNow,
      screenCaptureIntervalMs: 0,
      procIsLive: () => false,
      detectDescendantAgent: () => "",
      detectDescendantProfile: () => "",
      inspectPaneProcess: () => ({ foregroundCmd: "", childProcessCount: 0 }),
    });

    const agyWorking = await agyService.loadSpaces();
    expect(agyWorking[0]!.panes[0]!.app).toBe("antigravity");
    expect(agyWorking[0]!.panes[0]!.status).toBe("working");
    expect(
      agyRunner.calls.some(
        (c) => c[0] === "set-option" && c.includes("@spaces_state") && c.includes("working"),
      ),
    ).toBe(true);

    agyNow += 3_000;
    agyViewport = "> \n? for shortcuts\n";
    const agyDone = await agyService.loadSpaces();
    expect(agyDone[0]!.panes[0]!.status).toBe("done");
    expect(
      agyRunner.calls.some(
        (c) => c[0] === "set-option" && c.includes("@spaces_state") && c.includes("done"),
      ),
    ).toBe(true);
    const outcomes = agyStore.listOutcomes(agyNow);
    expect(outcomes.some((o) => o.pane === "3" && o.agent === "antigravity" && o.outcome === "done")).toBe(true);
  });

  test("loadHarnesses discovers installed runtime plugins in-process when harnesses.json is missing or stale", () => {
    const fakeHome = mkdtempSync(path.join(os.tmpdir(), "spacesd-harness-discover-"));
    tempDirs.push(fakeHome);
    const spacesDir = path.join(fakeHome, ".spaces");
    mkdirSync(spacesDir, { recursive: true });

    const runner = new RecordingTmuxRunner();
    const driver = new TmuxDriver({ runner, env: {} });
    const store = new SpacesStore(":memory:");
    const plugins = createDefaultPluginRegistry({ homeDir: fakeHome, spacesDir });

    const service = new BackendService(driver, store, {
      spacesDir,
      homeDir: fakeHome,
      plugins,
      resolveBinary: (bin) =>
        bin === "claude" || bin === "cursor-agent" ? `/usr/local/bin/${bin}` : null,
    });

    // No harnesses.json at all -> discovers claude & cursor-agent in-process.
    const discovered = service.loadHarnesses();
    expect(discovered.map((h) => h.name)).toEqual(["claude", "cursor-agent"]);
    expect(discovered[0]!.binary_state).toBe("ok");

    // Stale <spacesDir>/harnesses.json missing cursor-agent -> supplements cursor-agent.
    writeFileSync(
      path.join(spacesDir, "harnesses.json"),
      JSON.stringify({
        version: 1,
        agents: [
          {
            name: "claude",
            binary: "claude",
            binary_state: "ok",
            description: "Claude Code",
            profiles: [],
          },
        ],
      }),
    );
    const merged = service.loadHarnesses();
    expect(merged.map((h) => h.name)).toEqual(["claude", "cursor-agent"]);
    expect(merged[0]!.description).toBe("Claude Code");
  });

  test("loadSpaces populates conversation_title from session store and enrichOutcomes updates outcome titles", async () => {
    const us = "\x1f";
    const paneRow = [
      "dev", "@1", "0", "claude", "%1", "user@host", "claude", "/tmp/repo", "4242",
      "1", "1", "0", "0", "0", "0",
      "working", "claude", "", "", "1700000090000",
      "0", "sess-abc", "", "hook", "preliminary prompt", "120", "40", "0", "0", "claude", "0", "",
    ].join(us);
    const runner = new RecordingTmuxRunner((args) => {
      if (args[0] === "list-sessions") {
        return {
          stdout: `$1${us}dev${us}1${us}1700000000${us}1${us}${us}${us}${us}0\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "list-windows") {
        return {
          stdout: `dev${us}@1${us}0${us}claude${us}1${us}0${us}0${us}0${us}${us}0${us}0${us}120${us}40${us}0${us}${us}${us}${us}0\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "list-panes") {
        return { stdout: `${paneRow}\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "display-message") {
        return { stdout: `dev${us}%1\n`, stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const driver = new TmuxDriver({ runner, env: {} });
    const store = new SpacesStore(":memory:");
    let resolveCalls = 0;
    const service = new BackendService(driver, store, {
      enableScreenDetection: false,
      procIsLive: () => true,
      detectDescendantAgent: () => "",
      detectDescendantProfile: () => "",
      inspectPaneProcess: () => ({ foregroundCmd: "claude", childProcessCount: 0 }),
      resolveTitles: async (queries) => {
        resolveCalls += 1;
        const out: Record<string, string> = {};
        for (const q of queries) {
          if (q.session_id === "sess-abc") {
            out[q.key] = "Real conversation title from store";
          }
        }
        return out;
      },
      now: () => 1_700_000_100_000,
    });

    const spaces = await service.loadSpaces();
    expect(spaces[0]!.panes[0]!.conversation_title).toBe("Real conversation title from store");
    expect(resolveCalls).toBe(1);

    // Second call within 15s cache window should reuse cached title.
    const spaces2 = await service.loadSpaces();
    expect(spaces2[0]!.panes[0]!.conversation_title).toBe("Real conversation title from store");
    expect(resolveCalls).toBe(1);

    const enriched = await service.enrichOutcomes([
      {
        session: "dev",
        pane: "1",
        agent: "claude",
        app: "claude",
        profile: "",
        outcome: "done",
        text: "finished",
        title: "",
        model: "",
        session_id: "sess-abc",
        cwd: "/tmp/repo",
        ts_ms: 1_700_000_100_000,
      },
    ]);
    expect(enriched[0]!.title).toBe("Real conversation title from store");
  });

  test("brand-new idle Codex pane does not inherit old chat title from CWD, and prompt title is replaced by generated store title", async () => {
    const us = "\x1f";
    const idleCodexRow = [
      "0", "@1", "0", "codex", "%0", "arhammahajan", "codex", "/home/arhammahajan", "5151",
      "1", "1", "0", "0", "0", "0",
      "idle", "codex", "", "", "1700000100000",
      "0", "", "", "osc7501", "", "120", "40", "0", "0", "codex", "0", "",
    ].join(us);
    const runner = new RecordingTmuxRunner((args) => {
      if (args[0] === "list-sessions") {
        return {
          stdout: `$0${us}0${us}1${us}1700000000${us}1${us}${us}${us}${us}0\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "list-windows") {
        return {
          stdout: `0${us}@1${us}0${us}codex${us}1${us}0${us}0${us}0${us}${us}0${us}0${us}120${us}40${us}0${us}${us}${us}${us}0\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "list-panes") {
        return { stdout: `${idleCodexRow}\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "display-message") {
        return { stdout: `0${us}%0\n`, stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const driver = new TmuxDriver({ runner, env: {} });
    const store = new SpacesStore(":memory:");
    let generatedTitle = "";
    let resolveCalls = 0;
    const service = new BackendService(driver, store, {
      enableScreenDetection: false,
      procIsLive: () => true,
      detectDescendantAgent: () => "",
      detectDescendantProfile: () => "",
      inspectPaneProcess: () => ({ foregroundCmd: "codex", childProcessCount: 0 }),
      resolveTitles: async (queries) => {
        resolveCalls += 1;
        const out: Record<string, string> = {};
        for (const q of queries) {
          if (q.session_id === "codex-new-sid" && generatedTitle) {
            out[q.key] = generatedTitle;
          } else if (!q.session_id) {
            out[q.key] = "Old unrelated chat from yesterday";
          }
        }
        return out;
      },
      now: () => 1_700_000_100_000,
    });

    // 1. Freshly launched idle Codex pane with no session_id must NOT pick up old CWD chat.
    const s1 = await service.loadSpaces();
    expect(s1[0]!.panes[0]!.status).toBe("idle");
    expect(s1[0]!.panes[0]!.conversation_title).toBe("");
    expect(resolveCalls).toBe(0);

    // 2. User sends a prompt -> prompt becomes preliminary title before generated title exists.
    store.upsertHookPane({
      session: "0",
      pane: "0",
      agent: "codex",
      app: "codex",
      source: "hook",
      state: "working",
      kind: null,
      event: "prompt",
      ts_ms: 1_700_000_101_000,
      state_since_ms: 1_700_000_101_000,
      turn_started_ms: 1_700_000_101_000,
      text: "working",
      title: "",
      prompt: "Fix the inbox title fallback logic",
      tool: null,
      reply: null,
      model: null,
      profile: null,
      session_id: "codex-new-sid",
      cwd: "/home/arhammahajan",
      usage: null,
      children: [],
      background_tasks: [],
      waiting_on: null,
      last_event: null,
    });
    const s2 = await service.loadSpaces();
    expect(s2[0]!.panes[0]!.conversation_title).toBe("Fix the inbox title fallback logic");

    // 3. Generated title arrives in session store -> supersedes the prompt fallback.
    generatedTitle = "Inbox title fallback fix";
    const s3 = await service.loadSpaces();
    expect(s3[0]!.panes[0]!.conversation_title).toBe("Inbox title fallback fix");
  });

  test("brand-new Antigravity session stays idle after startup spinner and progresses harness -> prompt -> assigned title via activeThread.ptyPid", async () => {
    const us = "\x1f";
    let paneState = "";
    let paneSource = "";
    let paneTs = "0";
    let viewport = [
      " Welcome to the Antigravity CLI. You are currently not signed in.",
      " ⣻  Signing in...",
    ].join("\n");
    let nowMs = 1_700_000_200_000;

    const makePaneRow = () =>
      [
        "0", "@2", "1", "antigravity", "%4", "fedora", "spaces", "/home/arhammahajan/dev/spaces", "9001",
        "1", "1", "0", "0", "0", "0",
        paneState, "antigravity", "", "", paneTs,
        "0", "", "saucerf166", paneSource, "", "120", "40", "0", "0", "spaces", "0", "",
      ].join(us);

    const runner = new RecordingTmuxRunner((args) => {
      if (args[0] === "list-sessions") {
        return {
          stdout: `$0${us}0${us}1${us}1700000000${us}1${us}${us}${us}${us}0\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "list-windows") {
        return {
          stdout: `0${us}@2${us}1${us}antigravity${us}1${us}0${us}0${us}0${us}${us}0${us}0${us}120${us}40${us}0${us}${us}${us}${us}0\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "list-panes") {
        return { stdout: `${makePaneRow()}\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "display-message") {
        return { stdout: `0${us}%4\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "capture-pane") {
        return { stdout: viewport, stderr: "", exitCode: 0 };
      }
      if (args[0] === "set-option") {
        const optIdx = args.indexOf("@spaces_state");
        if (optIdx >= 0) paneState = args[optIdx + 1] ?? "";
        const srcIdx = args.indexOf("@spaces_source");
        if (srcIdx >= 0) paneSource = args[srcIdx + 1] ?? "";
        const tsIdx = args.indexOf("@spaces_ts");
        if (tsIdx >= 0) paneTs = args[tsIdx + 1] ?? "0";
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const driver = new TmuxDriver({ runner, env: {} });
    const store = new SpacesStore(":memory:");
    let discoveredSid = "";
    const discoveredPids: number[] = [];
    let storeTitle = "";

    const service = new BackendService(driver, store, {
      plugins: createDefaultPluginRegistry(),
      screenCaptureIntervalMs: 0,
      procIsLive: () => true,
      detectDescendantAgent: () => "",
      detectDescendantProfile: () => "",
      inspectPaneProcess: () => ({ foregroundCmd: "spaces", childProcessCount: 0 }),
      resolveActivePaneThread: (paneId) =>
        paneId === "%4"
          ? {
              threadId: "thr-agy-1",
              agent: "antigravity",
              profile: "saucerf166",
              ptyId: "pty-agy-1",
              ptyPid: 42424,
              attached: true,
              createdAtMs: nowMs - 1_000,
            }
          : null,
      resumePolicy: {
        discoverLiveSessionId: (_agent, pid) => {
          discoveredPids.push(pid);
          return pid === 42424 ? discoveredSid : "";
        },
      },
      resolveTitles: async (queries) => {
        const out: Record<string, string> = {};
        for (const q of queries) {
          if (q.session_id === "agy-conv-1" && storeTitle) {
            out[q.key] = storeTitle;
          }
        }
        return out;
      },
      now: () => nowMs,
    });

    // 1. Startup sign-in spinner must NOT enter working or synthesize done.
    const sStartup = await service.loadSpaces();
    expect(sStartup[0]!.panes[0]!.status).toBe("idle");

    // 2. Idle welcome screen stays idle with empty conversation_title & screen_title.
    nowMs += 1_500;
    viewport = [
      "      ▄▀▀▄        Antigravity CLI 1.5.20",
      "     ▀▀▀▀▀▀       Gemini 4 Neon (Medium)",
      "────────────────────────────────────────",
      ">",
      "────────────────────────────────────────",
      "? for shortcuts                                    auto · Gemini 4 Neon · medium",
    ].join("\n");
    const sIdle = await service.loadSpaces();
    expect(sIdle[0]!.panes[0]!.status).toBe("idle");
    expect(sIdle[0]!.panes[0]!.conversation_title).toBe("");
    expect(sIdle[0]!.panes[0]!.screen_title).toBe("");
    expect(store.listOutcomes(nowMs)).toHaveLength(0);

    // 3. Turn starts with user prompt -> working, prompt becomes title, ptyPid discovers live session_id.
    nowMs += 2_000;
    discoveredSid = "agy-conv-1";
    viewport = [
      "────────────────────────────────────────",
      "> fix the inbox antigravity title",
      "",
      "⠋ Thinking...",
      "────────────────────────────────────────",
      ">",
      "──────────────── esc to cancel ────────────────",
    ].join("\n");
    const sWorking = await service.loadSpaces();
    expect(sWorking[0]!.panes[0]!.status).toBe("working");
    expect(sWorking[0]!.panes[0]!.screen_title).toBe("fix the inbox antigravity title");
    expect(sWorking[0]!.panes[0]!.resume_session).toBe("agy-conv-1");
    expect(discoveredPids).toContain(42424);

    // 4. Harness assigns a conversation title -> supersedes prompt fallback.
    nowMs += 2_000;
    storeTitle = "Inbox Antigravity Title Fix";
    service.invalidateTitleCache("%4");
    const sAssigned = await service.loadSpaces();
    expect(sAssigned[0]!.panes[0]!.conversation_title).toBe("Inbox Antigravity Title Fix");
  });

  test("Claude title progression: idle/trust -> first prompt -> generated title immediately supersedes prompt", async () => {
    const us = "\x1f";
    let paneTitle = "fedora";
    let viewport = [
      "────────────────────────────────────────",
      " Accessing workspace:",
      " /tmp",
      " ❯ No, exit",
      "   Yes, I trust this folder",
      "",
      " Enter to confirm · Esc to cancel",
    ].join("\n");

    const buildRow = () =>
      [
        "0", "@1", "0", "claude", "%8", paneTitle, "claude", "/home/arhammahajan/dev/spaces", "7171",
        "1", "1", "0", "0", "0", "0",
        "idle", "claude", "", "", "1700000100000",
        "0", "", "", "hook", "", "120", "40", "0", "0", "claude", "0", "",
      ].join(us);

    const runner = new RecordingTmuxRunner((args) => {
      if (args[0] === "list-sessions") return { stdout: `$0${us}0${us}1${us}1700000000${us}1${us}${us}${us}${us}0\n`, stderr: "", exitCode: 0 };
      if (args[0] === "list-windows") return { stdout: `0${us}@1${us}0${us}claude${us}1${us}0${us}0${us}0${us}${us}0${us}0${us}120${us}40${us}0${us}${us}${us}${us}0\n`, stderr: "", exitCode: 0 };
      if (args[0] === "list-panes") return { stdout: `${buildRow()}\n`, stderr: "", exitCode: 0 };
      if (args[0] === "display-message") return { stdout: `0${us}%8\n`, stderr: "", exitCode: 0 };
      if (args[0] === "capture-pane") return { stdout: viewport, stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const driver = new TmuxDriver({ runner, env: {} });
    const store = new SpacesStore(":memory:");
    const plugins = createDefaultPluginRegistry();
    let nowMs = 1_700_000_100_000;
    let storeTitle = "";
    let resolveCalls = 0;

    // 1. SessionStart hook (completely idle, trust dialog / generic title)
    store.upsertHookPane({
      session: "0",
      pane: "8",
      agent: "claude",
      app: "claude-code",
      source: "startup",
      state: "idle",
      kind: null,
      event: "session_start",
      ts_ms: nowMs,
      state_since_ms: nowMs,
      turn_started_ms: nowMs,
      text: "session started",
      title: "",
      prompt: null,
      tool: null,
      reply: null,
      model: null,
      profile: "default",
      session_id: "claude-sess-1",
      cwd: "/home/arhammahajan/dev/spaces",
      usage: null,
      children: [],
      background_tasks: [],
      waiting_on: null,
      last_event: null,
    });

    const service = new BackendService(driver, store, {
      plugins,
      enableScreenDetection: true,
      screenCaptureIntervalMs: 0,
      procIsLive: () => true,
      detectDescendantAgent: () => "",
      detectDescendantProfile: () => "",
      inspectPaneProcess: () => ({ foregroundCmd: "claude", childProcessCount: 0 }),
      resolveTitles: async (queries) => {
        resolveCalls += 1;
        const out: Record<string, string> = {};
        for (const q of queries) {
          if (q.session_id === "claude-sess-1" && storeTitle) {
            out[q.key] = storeTitle;
          }
        }
        return out;
      },
      now: () => nowMs,
    });

    const sTrust = await service.loadSpaces();
    expect(sTrust[0]!.panes[0]!.conversation_title).toBe("");
    expect(sTrust[0]!.panes[0]!.screen_title).toBe("");

    // Kitty graphics APC probe leaked into tmux pane_title must be stripped to "".
    paneTitle = "Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA";
    nowMs += 250;
    const sApc = await service.loadSpaces();
    expect(sApc[0]!.panes[0]!.title).toBe("");
    expect(sApc[0]!.panes[0]!.conversation_title).toBe("");

    paneTitle = "✳ Claude Code";
    viewport = [
      " ▐▛███▛█   Claude Code v2.1.332",
      "────────────────────────────────────────",
      '❯\u00a0Try "how do I log an error?"',
      "────────────────────────────────────────",
    ].join("\n");
    nowMs += 500;
    const sIdle = await service.loadSpaces();
    expect(sIdle[0]!.panes[0]!.conversation_title).toBe("");
    expect(sIdle[0]!.panes[0]!.screen_title).toBe("");

    // 2. First prompt submitted -> prompt becomes title while OSC is still `✳ Claude Code`.
    nowMs += 1_000;
    const firstPrompt = "explain what 2+2 equals in one sentence";
    store.upsertHookPane({
      session: "0",
      pane: "8",
      agent: "claude",
      app: "claude-code",
      source: "hook",
      state: "working",
      kind: null,
      event: "prompt",
      ts_ms: nowMs,
      state_since_ms: nowMs,
      turn_started_ms: nowMs,
      text: `prompt: ${firstPrompt}`,
      title: firstPrompt,
      prompt: firstPrompt,
      tool: null,
      reply: null,
      model: null,
      profile: "default",
      session_id: "claude-sess-1",
      cwd: "/home/arhammahajan/dev/spaces",
      usage: null,
      children: [],
      background_tasks: [],
      waiting_on: null,
      last_event: null,
    });
    storeTitle = firstPrompt; // JSONL before ai-title only has firstMessage
    viewport = [
      `❯\u00a0${firstPrompt}`,
      "",
      "⠋ Working...",
      "────────────────────────────────────────",
      "❯\u00a0",
      "────────────────────────────────────────",
    ].join("\n");
    const sPrompt = await service.loadSpaces();
    expect(sPrompt[0]!.panes[0]!.conversation_title).toBe(firstPrompt);

    // 3. Claude sets OSC title `✳ 2+2 sum` BEFORE JSONL ai-title is flushed (within cache window!):
    // OSC assigned title must immediately supersede the preliminary prompt fallback.
    nowMs += 500;
    paneTitle = "✳ 2+2 sum";
    const sOscGenerated = await service.loadSpaces();
    expect(sOscGenerated[0]!.panes[0]!.conversation_title).toBe("2+2 sum");
    // Title cache was invalidated because paneTitle changed.
    expect(resolveCalls).toBeGreaterThanOrEqual(2);

    // 4. JSONL ai-title / custom-title updates (e.g. via /rename) -> supersedes immediately.
    nowMs += 500;
    paneTitle = "✳ Renamed Session Title";
    storeTitle = "Renamed Session Title";
    const sRenamed = await service.loadSpaces();
    expect(sRenamed[0]!.panes[0]!.conversation_title).toBe("Renamed Session Title");
  });

  test("pi title progression: harness default OSC title -> typed prompt -> first message -> assigned /name title", async () => {
    const us = "\x1f";
    const rule = "─".repeat(60);
    let oscState = "";
    let oscTitle = "π - spaces";
    let viewport = [
      rule,
      "",
      rule,
      "/home/arhammahajan/dev/spaces",
      "0.0%/131k (auto)                    Qwen4-35B-A3B • low",
    ].join("\n");

    const buildRow = () =>
      [
        "0", "@3", "1", "pi", "%5", oscTitle, "pi", "/home/arhammahajan/dev/spaces", "9101",
        "1", "1", "0", "0", "0", "0",
        oscState, "pi", "", "", "0",
        "0", "", "", "osc7501", "", "120", "40", "0", "0", "pi", "0", "",
      ].join(us);

    const runner = new RecordingTmuxRunner((args) => {
      if (args[0] === "list-sessions") return { stdout: `$0${us}0${us}1${us}1700000000${us}1${us}${us}${us}${us}0\n`, stderr: "", exitCode: 0 };
      if (args[0] === "list-windows") return { stdout: `0${us}@3${us}1${us}pi${us}1${us}0${us}0${us}0${us}${us}0${us}0${us}120${us}40${us}0${us}${us}${us}${us}0\n`, stderr: "", exitCode: 0 };
      if (args[0] === "list-panes") return { stdout: `${buildRow()}\n`, stderr: "", exitCode: 0 };
      if (args[0] === "display-message") return { stdout: `0${us}%5\n`, stderr: "", exitCode: 0 };
      if (args[0] === "capture-pane") return { stdout: viewport, stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const driver = new TmuxDriver({ runner, env: {} });
    const store = new SpacesStore(":memory:");
    const firstMessage = "investigate the pi title progression";
    const service = new BackendService(driver, store, {
      plugins: createDefaultPluginRegistry(),
      enableScreenDetection: true,
      screenCaptureIntervalMs: 0,
      procIsLive: () => true,
      detectDescendantAgent: () => "",
      detectDescendantProfile: () => "",
      inspectPaneProcess: () => ({ foregroundCmd: "pi", childProcessCount: 0 }),
      resolveTitles: async (queries) => {
        const out: Record<string, string> = {};
        for (const q of queries) {
          if (!q.session_id) {
            out[q.key] = firstMessage;
          }
        }
        return out;
      },
      now: () => 1_700_000_300_000,
    });

    // 1. Fresh idle pi: OSC carries only the default `π - <cwd>` title, which
    //    must not become a conversation title (the TUI falls back to `pi`).
    const sStartup = await service.loadSpaces();
    expect(sStartup[0]!.panes[0]!.status).toBe("idle");
    expect(sStartup[0]!.panes[0]!.title).toBe("π - spaces");
    expect(sStartup[0]!.panes[0]!.conversation_title).toBe("");
    expect(sStartup[0]!.panes[0]!.screen_title).toBe("");

    // 2. User types a prompt (still idle): the editor prompt becomes the screen title.
    viewport = [
      rule,
      firstMessage,
      rule,
      "/home/arhammahajan/dev/spaces",
      "0.0%/131k (auto)                    Qwen4-35B-A3B • low",
    ].join("\n");
    const sTyped = await service.loadSpaces();
    expect(sTyped[0]!.panes[0]!.status).toBe("idle");
    expect(sTyped[0]!.panes[0]!.screen_title).toBe(firstMessage);
    expect(sTyped[0]!.panes[0]!.conversation_title).toBe("");

    // 3. Prompt submitted (OSC working): the editor empties and the session
    //    store's first-message fallback becomes the conversation title.
    oscState = "working";
    viewport = [
      rule,
      `── ⠹ Working ${"─".repeat(20)}`,
      "",
      rule,
      "/home/arhammahajan/dev/spaces",
      "12.0%/131k (auto)                   Qwen4-35B-A3B • high",
    ].join("\n");
    const sWorking = await service.loadSpaces();
    expect(sWorking[0]!.panes[0]!.status).toBe("working");
    expect(sWorking[0]!.panes[0]!.screen_title).toBe("");
    expect(sWorking[0]!.panes[0]!.conversation_title).toBe(firstMessage);

    // 4. `/name` assigns a session title -> pi's OSC title carries it, and the
    //    assigned title supersedes the preliminary first-message fallback even
    //    while the pane is still working.
    oscTitle = "π - pi title progression - spaces";
    const sAssigned = await service.loadSpaces();
    expect(sAssigned[0]!.panes[0]!.status).toBe("working");
    expect(sAssigned[0]!.panes[0]!.conversation_title).toBe("pi title progression");
  });

  test("loadHarnesses delegates profile discovery to injected profileStore", () => {
    const fakeHome = mkdtempSync(path.join(os.tmpdir(), "spacesd-profile-store-home-"));
    tempDirs.push(fakeHome);
    const spacesDir = path.join(fakeHome, ".spaces");
    const diskOnlyDir = path.join(spacesDir, "profiles", "claude", "disk-only");
    mkdirSync(diskOnlyDir, { recursive: true });
    writeFileSync(
      path.join(diskOnlyDir, "profile.json"),
      JSON.stringify({ agent: "claude", display_name: "Disk Only", enabled: true }),
    );
    writeFileSync(
      path.join(spacesDir, "harnesses.json"),
      JSON.stringify({
        version: 1,
        agents: [
          { name: "claude", binary: "claude", binary_state: "ok", profiles: [] },
          { name: "codex", binary: "codex", binary_state: "missing", profiles: [] },
        ],
      }),
    );

    const listCalls: Array<unknown> = [];
    const profileStore = {
      list(opts?: {
        agent?: string;
        includeDisabled?: boolean;
        includeDefault?: boolean;
        includeImplicitDirs?: boolean;
      }): HarnessProfileConfig[] {
        listCalls.push(opts);
        return [
          {
            agent: "claude",
            name: "work",
            displayName: "Work Claude",
            enabled: true,
            env: {},
            prependArgs: [],
            router: true,
          },
          {
            agent: "claude",
            name: "Work",
            displayName: "Duplicate Work",
            enabled: true,
            env: {},
            prependArgs: [],
            router: true,
          },
          {
            agent: "Claude",
            name: "personal",
            displayName: "",
            enabled: true,
            env: {},
            prependArgs: [],
            router: true,
          },
          {
            agent: "claude",
            name: "default",
            displayName: "Default",
            enabled: true,
            env: {},
            prependArgs: [],
            router: true,
          },
          {
            agent: "codex",
            name: "alpha",
            enabled: true,
            env: {},
            prependArgs: [],
            router: true,
          },
          {
            agent: "codex",
            name: "disabled-one",
            displayName: "Disabled One",
            enabled: false,
            env: {},
            prependArgs: [],
            router: true,
          },
        ];
      },
    };

    const runner = new RecordingTmuxRunner();
    const driver = new TmuxDriver({ runner, env: {} });
    const store = new SpacesStore(":memory:");
    const service = new BackendService(driver, store, {
      spacesDir,
      homeDir: fakeHome,
      profileStore,
    });

    const harnesses = service.loadHarnesses();
    expect(listCalls).toEqual([
      {
        includeDisabled: false,
        includeDefault: false,
        includeImplicitDirs: false,
      },
    ]);
    expect(harnesses.map((h) => h.name)).toEqual(["claude", "codex"]);
    expect(harnesses[0]!.profiles).toEqual([
      { name: "work", display_name: "Work Claude", source: "store", agent: "claude" },
      { name: "personal", display_name: "personal", source: "store", agent: "claude" },
    ]);
    expect(harnesses[1]!.profiles).toEqual([
      { name: "alpha", display_name: "alpha", source: "store", agent: "codex" },
    ]);
  });
});
