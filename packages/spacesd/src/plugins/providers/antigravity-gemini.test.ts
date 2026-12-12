import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildGeminiHeadlessArgv,
  GeminiHeadlessError,
  GeminiHeadlessExecutor,
  type GeminiSpawnedProcess,
} from "./gemini/executor";
import {
  RESTORE_ENV_SCRIPT_NAME,
} from "../profiles";
import {
  HeadlessUnsupportedError,
  type HeadlessTurnEvent,
  type InteractiveLaunchSpec,
} from "../types";
import {
  AntigravityPlugin,
  antigravitySummaryDbPath,
  collectAntigravitySandboxToolDirs,
  ensureAntigravitySandboxToolPaths,
  type AntigravityProcReader,
} from "./antigravity";
import { GeminiPlugin } from "./gemini";

function makeStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

function makeMockProc(opts: {
  stdoutChunks?: string[];
  stderrChunks?: string[];
  exitCode?: number;
  autoExit?: boolean;
}): {
  proc: GeminiSpawnedProcess;
  signals: Array<NodeJS.Signals | number | undefined>;
  resolveExit: (code: number) => void;
} {
  const signals: Array<NodeJS.Signals | number | undefined> = [];
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });

  if (opts.autoExit !== false) {
    queueMicrotask(() => resolveExit(opts.exitCode ?? 0));
  }

  const proc: GeminiSpawnedProcess = {
    stdout: makeStream(opts.stdoutChunks ?? []),
    stderr: makeStream(opts.stderrChunks ?? []),
    exited,
    kill(signal) {
      signals.push(signal);
    },
  };

  return { proc, signals, resolveExit };
}

describe("AntigravityPlugin", () => {
  let tmpRoot: string;
  let homeDir: string;
  let spacesDir: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), "spaces-agygem-test-"));
    homeDir = path.join(tmpRoot, "home");
    spacesDir = path.join(tmpRoot, "spaces");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(spacesDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("spec metadata, resumeArgs, and unsupported headless", () => {
    const plugin = new AntigravityPlugin({ homeDir, spacesDir });
    expect(plugin.spec).toMatchObject({
      id: "antigravity",
      aliases: ["agy", "antigravity-cli"],
      displayApp: "antigravity",
      cliDisplayApp: "antigravity",
      binary: "antigravity",
      screenManifestId: "agy",
      oscAuthority: false,
      resumeFlag: "--conversation",
      positionalResume: false,
      uniqueExplicitSessions: false,
      titlePrefixes: [],
      mcpTargets: [
        ".gemini/config/mcp_config.json",
        ".gemini/antigravity-cli/settings.json",
      ],
    });
    expect(plugin.spec.profileLayout?.sharedHomeRel).toEqual({ base: "home", rel: ".gemini" });
    expect(plugin.spec.profileLayout?.overlayLinks?.length).toBeGreaterThan(0);

    expect(plugin.resumeArgs("conv-123")).toEqual(["--conversation", "conv-123"]);
    expect(plugin.resumeArgs("   ")).toEqual([]);
    expect(() =>
      plugin.startHeadless({ threadId: "t1", cwd: "/tmp" }),
    ).toThrow(HeadlessUnsupportedError);
  });

  test("extractViewportTitle and isFreshIdleViewport handle welcome, onboarding, composer drafts, and submitted prompts", () => {
    const plugin = new AntigravityPlugin({ homeDir, spacesDir });

    const welcome = [
      "      ▄▀▀▄        Antigravity CLI 1.5.20",
      "     ▀▀▀▀▀▀       Gemini API key",
      "────────────────────────────────────────",
      ">",
      "────────────────────────────────────────",
      "? for shortcuts                     Gemini 4 Neon · medium",
    ].join("\n");
    expect(plugin.extractViewportTitle(welcome)).toBe("");
    expect(plugin.isFreshIdleViewport(welcome)).toBe(true);

    const colorScheme = [
      "Welcome to Antigravity CLI!",
      "Choose your color scheme:",
      "  > terminal",
      "    dark",
      "  ↑/↓ Navigate · enter Confirm",
    ].join("\n");
    expect(plugin.extractViewportTitle(colorScheme)).toBe("");

    const tos = [
      "Terms of Service & Data Use",
      "  > [x] Yes, I agree to help improve Antigravity CLI",
      "  ↑/↓ Navigate · enter Toggle",
    ].join("\n");
    expect(plugin.extractViewportTitle(tos)).toBe("");

    const multilineDraftInComposer = [
      "      ▄▀▀▄        Antigravity CLI 1.5.20",
      "────────────────────────────────────────",
      "> draft line one",
      "  draft line two",
      "────────────────────────────────────────",
      "? for shortcuts                     Gemini 4 Neon · medium",
    ].join("\n");
    expect(plugin.extractViewportTitle(multilineDraftInComposer)).toBe("");
    expect(plugin.isFreshIdleViewport(multilineDraftInComposer)).toBe(true);

    const submitted = [
      "────────────────────────────────────────",
      "> fix the inbox antigravity title",
      "  with clean plugin boundaries",
      "",
      "⠋ Thinking...",
      "────────────────────────────────────────",
      ">",
      "──────────────── esc to cancel ────────────────",
    ].join("\n");
    expect(plugin.extractViewportTitle(submitted)).toBe(
      "fix the inbox antigravity title with clean plugin boundaries",
    );
    expect(plugin.isFreshIdleViewport(submitted)).toBe(false);
  });

  test("discoverLiveSessionId BFS prefers .db{,-wal,-shm} over .lock up to depth 6", () => {
    const tree: Record<number, { children: number[]; fds: string[] }> = {
      100: {
        children: [101],
        fds: ["/home/u/.gemini/antigravity-cli/presence/lock-root.lock"],
      },
      101: {
        children: [102, 100], // includes cycle back to 100
        fds: ["/dev/pts/1"],
      },
      102: {
        children: [],
        fds: [
          "/home/u/.gemini/antigravity-cli/conversations/conv-db-wal.db-wal (deleted)",
        ],
      },
    };

    const procReader: AntigravityProcReader = {
      listChildren: (pid) => tree[pid]?.children ?? [],
      listFdTargets: (pid) => tree[pid]?.fds ?? [],
    };

    const plugin = new AntigravityPlugin({ homeDir, spacesDir, procReader });
    expect(plugin.discoverLiveSessionId(100)).toBe("conv-db-wal");
    expect(plugin.discoverLiveSessionId(0)).toBe("");
    expect(plugin.discoverLiveSessionId(-5)).toBe("");
  });

  test("discoverLiveSessionId falls back to .lock and respects max BFS depth 6", () => {
    const tree: Record<number, { children: number[]; fds: string[] }> = {
      1: {
        children: [2],
        fds: ["/home/u/.gemini/antigravity-cli/presence/fallback-lock.lock"],
      },
      2: { children: [3], fds: [] },
      3: { children: [4], fds: [] },
      4: { children: [5], fds: [] },
      5: { children: [6], fds: [] },
      6: { children: [7], fds: [] },
      7: { children: [8], fds: [] }, // depth 6
      8: {
        children: [],
        // depth 7: beyond max BFS depth, should not be visited
        fds: ["/home/u/.gemini/antigravity-cli/conversations/too-deep.db"],
      },
    };

    const procReader: AntigravityProcReader = {
      listChildren: (pid) => tree[pid]?.children ?? [],
      listFdTargets: (pid) => tree[pid]?.fds ?? [],
    };

    const plugin = new AntigravityPlugin({ homeDir, spacesDir, procReader });
    expect(plugin.discoverLiveSessionId(1)).toBe("fallback-lock");

    // Put .db at depth 6 (pid 7) -> should be discovered!
    tree[7]!.fds = ["/home/u/.gemini/antigravity-cli/conversations/at-depth-6.db-shm"];
    expect(plugin.discoverLiveSessionId(1)).toBe("at-depth-6");
  });

  test("buildInteractiveLaunch shadow-HOME isolation, D-Bus, credential scope, and router args", () => {
    const profileDir = path.join(spacesDir, "profiles", "antigravity", "work");
    const customShadow = path.join(tmpRoot, "custom-agy-shadow");
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
      path.join(profileDir, "profile.json"),
      JSON.stringify({
        agent: "antigravity",
        name: "work",
        enabled: true,
        shadow_home_path: customShadow,
        router: true,
      }),
    );

    // Put a settings.json in shadow home with a custom model
    const settingsDir = path.join(customShadow, ".gemini", "antigravity-cli");
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(
      path.join(settingsDir, "settings.json"),
      JSON.stringify({ model: "gemini-4-custom" }),
    );

    const plugin = new AntigravityPlugin({ homeDir, spacesDir });
    const launch = plugin.buildInteractiveLaunch({
      cwd: "/repo/app",
      profile: "work",
      accessLevel: "auto",
      sessionId: "sess-99",
      env: {
        HOME: homeDir,
        MODEL_ROUTER_URL: "http://127.0.0.1:4123/",
        MODEL_ROUTER_API_KEY: "router-secret",
      },
    });

    const expectedHash = createHash("sha256")
      .update(customShadow)
      .digest("hex")
      .slice(0, 6);

    expect(launch.argv).toEqual([
      path.join(homeDir, ".local", "libexec", "antigravity", "agy"),
      "--mode",
      "accept-edits",
      "--conversation",
      "sess-99",
      "--model",
      "gemini-4-custom",
      "--settings",
      '{"modelProvider":"gemini"}',
    ]);
    expect(launch.shadowHome).toBe(customShadow);
    expect(launch.env).toEqual({
      HOME: customShadow,
      XDG_CONFIG_HOME: path.join(customShadow, ".config"),
      XDG_DATA_HOME: path.join(customShadow, ".local", "share"),
      XDG_STATE_HOME: path.join(customShadow, ".local", "state"),
      XDG_CACHE_HOME: path.join(customShadow, ".cache"),
      ANTIGRAVITY_GEMINI_DIR: path.join(customShadow, ".gemini"),
      GEMINI_HOME: path.join(customShadow, ".gemini"),
      DBUS_SESSION_BUS_ADDRESS: "disabled:",
      ANTIGRAVITY_CREDENTIAL_SCOPE: `harness-profile-${expectedHash}`,
      HARNESS_REAL_HOME: homeDir,
      HARNESS_REAL_XDG_CONFIG_HOME: path.join(homeDir, ".config"),
      HARNESS_REAL_XDG_DATA_HOME: path.join(homeDir, ".local", "share"),
      HARNESS_REAL_XDG_STATE_HOME: path.join(homeDir, ".local", "state"),
      HARNESS_REAL_XDG_CACHE_HOME: path.join(homeDir, ".cache"),
      BASH_ENV: path.join(
        customShadow,
        ".gemini",
        "antigravity-cli",
        "scratch",
        RESTORE_ENV_SCRIPT_NAME,
      ),
      GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:4123",
      GEMINI_API_KEY: "router-secret",
      HARNESS_PROFILE: "work",
    });
    expect(launch.unsetEnv).toEqual(
      expect.arrayContaining([
        "ANTIGRAVITY_APP_DATA_DIR",
        "ANTIGRAVITY_CONFIG_REL_DIR",
        "GOOGLE_API_KEY",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "GOOGLE_CLOUD_PROJECT",
      ]),
    );
    expect(launch.unsetEnv).not.toContain("GEMINI_API_KEY");
    expect(launch.unsetEnv).not.toContain("HARNESS_PROFILE");
  });

  test("buildInteractiveLaunch BASH_ENV restores real HOME, XDG dirs (for gh auth), D-Bus, and chains prior BASH_ENV", () => {
    const profileDir = path.join(spacesDir, "profiles", "antigravity", "pratham");
    const shadowHome = path.join(profileDir, "home");
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
      path.join(profileDir, "profile.json"),
      JSON.stringify({
        agent: "antigravity",
        name: "pratham",
        enabled: true,
        router: false,
        shadow_home_path: shadowHome,
        env: {
          HOME: "/attempted-escape",
          XDG_CONFIG_HOME: "/attempted-escape/.config",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/attempted-escape/bus",
          ANTIGRAVITY_CONFIG_REL_DIR: "/attempted-escape",
          BROWSER: "my-browser",
        },
      }),
    );

    const plugin = new AntigravityPlugin({ homeDir, spacesDir });

    // Host has no XDG_* set (standard Linux default), real D-Bus set, and no prior BASH_ENV.
    const launch = plugin.buildInteractiveLaunch({
      cwd: "/repo/app",
      profile: "pratham",
      env: {
        HOME: homeDir,
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      },
    });
    plugin.prepareProfileHome({
      launch,
      realHome: homeDir,
      spacesDir,
      env: {},
      profileName: "pratham",
    });

    const scriptPath = path.join(
      shadowHome,
      ".gemini",
      "antigravity-cli",
      "scratch",
      RESTORE_ENV_SCRIPT_NAME,
    );
    expect(existsSync(scriptPath)).toBe(true);

    // Profile env cannot break shadow-HOME credential isolation.
    expect(launch.env.HOME).toBe(shadowHome);
    expect(launch.env.XDG_CONFIG_HOME).toBe(path.join(shadowHome, ".config"));
    expect(launch.env.DBUS_SESSION_BUS_ADDRESS).toBe("disabled:");
    expect(launch.env.ANTIGRAVITY_CONFIG_REL_DIR).toBeUndefined();
    expect(launch.unsetEnv).toContain("ANTIGRAVITY_CONFIG_REL_DIR");
    expect(launch.env.BROWSER).toBe("my-browser");
    expect(launch.env.BASH_ENV).toBe(scriptPath);

    // Real bash spawned by agy restores HOME, all XDG_* dirs, D-Bus, and unsets BASH_ENV.
    const proc1 = Bun.spawnSync(
      [
        "bash",
        "-c",
        `printf '%s|%s|%s|%s|%s|%s|%s\\n' "$HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$XDG_CACHE_HOME" "$DBUS_SESSION_BUS_ADDRESS" "\${BASH_ENV:-}"; HOME=/tmp/custom-nested bash -c 'printf "%s\\n" "$HOME"'`,
      ],
      {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          ...launch.env,
        },
      },
    );
    expect(proc1.exitCode).toBe(0);
    const lines1 = new TextDecoder().decode(proc1.stdout).trim().split("\n");
    expect(lines1).toEqual([
      [
        homeDir,
        path.join(homeDir, ".config"),
        path.join(homeDir, ".local", "share"),
        path.join(homeDir, ".local", "state"),
        path.join(homeDir, ".cache"),
        "unix:path=/run/user/1000/bus",
        "",
      ].join("|"),
      "/tmp/custom-nested",
    ]);

    // Prior BASH_ENV is chained and disabled D-Bus is unset when originally unset.
    const priorScript = path.join(tmpRoot, "prior.sh");
    writeFileSync(priorScript, "export PRIOR_MARKER=ok\n");
    const launchChained = plugin.buildInteractiveLaunch({
      cwd: "/repo/app",
      profile: "pratham",
      env: {
        HOME: path.join(spacesDir, "profiles", "antigravity", "other", "home"),
        XDG_CONFIG_HOME: path.join(spacesDir, "profiles", "antigravity", "other", "home", ".config"),
        DBUS_SESSION_BUS_ADDRESS: "disabled:",
        BASH_ENV: priorScript,
      },
    });
    expect(launchChained.env.HARNESS_REAL_XDG_CONFIG_HOME).toBe(path.join(homeDir, ".config"));
    expect(launchChained.env.HARNESS_REAL_DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
    expect(launchChained.env.HARNESS_PREV_BASH_ENV).toBe(priorScript);

    const proc2 = Bun.spawnSync(
      [
        "bash",
        "-c",
        `printf '%s|%s|%s\\n' "\${DBUS_SESSION_BUS_ADDRESS+set}" "\${PRIOR_MARKER:-}" "\${BASH_ENV:-}"`,
      ],
      {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          ...launchChained.env,
        },
      },
    );
    expect(proc2.exitCode).toBe(0);
    expect(new TextDecoder().decode(proc2.stdout).trim()).toBe(`|ok|${priorScript}`);
  });

  test("prepareProfileHome materializes restore script under shadowHome/.gemini/antigravity-cli/scratch even on overlay failure", () => {
    const profileDir = path.join(spacesDir, "profiles", "antigravity", "broken-overlay");
    const shadowHome = path.join(profileDir, "home");
    mkdirSync(path.join(homeDir, ".gemini", "config"), { recursive: true });
    writeFileSync(path.join(homeDir, ".gemini", "config", "hooks.json"), "{}");
    mkdirSync(path.join(shadowHome, ".gemini"), { recursive: true });
    writeFileSync(
      path.join(profileDir, "profile.json"),
      JSON.stringify({
        agent: "antigravity",
        name: "broken-overlay",
        enabled: true,
        router: false,
        shadow_home_path: shadowHome,
      }),
    );
    // Block `.gemini/config` with a regular file so overlay linking throws ENOTDIR/EEXIST.
    writeFileSync(path.join(shadowHome, ".gemini", "config"), "not-a-dir");

    const plugin = new AntigravityPlugin({ homeDir, spacesDir });
    const launch = plugin.buildInteractiveLaunch({
      cwd: "/repo/app",
      profile: "broken-overlay",
    });

    const expectedScript = path.join(
      shadowHome,
      ".gemini",
      "antigravity-cli",
      "scratch",
      RESTORE_ENV_SCRIPT_NAME,
    );
    expect(launch.env.BASH_ENV).toBe(expectedScript);
    expect(() =>
      plugin.prepareProfileHome({
        launch,
        realHome: homeDir,
        spacesDir,
        env: {},
        profileName: "broken-overlay",
      }),
    ).toThrow();
    expect(existsSync(expectedScript)).toBe(true);
  });

  test("ensureAntigravitySandboxToolPaths merges read_file rules for user toolchains safely", () => {
    const shadowHome = path.join(spacesDir, "profiles", "antigravity", "sandbox-test", "home");
    const bunRoot = path.join(homeDir, ".bun");
    const bunBin = path.join(bunRoot, "bin");
    const cargoRoot = path.join(homeDir, ".cargo");
    const rustupRoot = path.join(homeDir, ".rustup");
    const localBin = path.join(homeDir, ".local", "bin");
    const fnmMultishellBin = path.join(tmpRoot, "fnm_multishells", "123", "bin");
    const customUserBin = path.join(homeDir, "custom-tools", "bin");
    const sshDir = path.join(homeDir, ".ssh");
    const awsDir = path.join(homeDir, ".aws");
    const configDir = path.join(homeDir, ".config");
    for (const dir of [
      bunBin,
      cargoRoot,
      rustupRoot,
      localBin,
      fnmMultishellBin,
      customUserBin,
      sshDir,
      awsDir,
      configDir,
    ]) {
      mkdirSync(dir, { recursive: true });
    }

    const pathEnv = [
      bunBin,
      fnmMultishellBin,
      customUserBin,
      "/usr/bin",
      "/bin",
      homeDir,
      sshDir,
      awsDir,
      configDir,
      shadowHome,
      spacesDir,
    ].join(path.delimiter);

    const collected = collectAntigravitySandboxToolDirs(homeDir, pathEnv, shadowHome, spacesDir);
    // Child `.bun/bin` collapses under `.bun`.
    expect(collected).toContain(bunRoot);
    expect(collected).not.toContain(bunBin);
    expect(collected).toEqual(
      expect.arrayContaining([cargoRoot, rustupRoot, localBin, fnmMultishellBin, customUserBin]),
    );
    // Sensitive, system, realHome, shadowHome, and spacesDir paths are excluded.
    for (const forbidden of [homeDir, sshDir, awsDir, configDir, shadowHome, spacesDir, "/usr/bin"]) {
      expect(collected).not.toContain(forbidden);
    }

    // Preserves existing settings.json keys, existing allow/ask/deny, and honors deny.
    const settingsPath = path.join(shadowHome, ".gemini", "antigravity-cli", "settings.json");
    mkdirSync(path.dirname(settingsPath), { recursive: true });
    writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          model: "gemini-4-pro",
          trustedWorkspaces: ["/repo/app"],
          permissions: {
            allow: ["command(git)", `read_file(${cargoRoot})`],
            ask: ["command(*)"],
            deny: ["command(sudo)", `read_file(${rustupRoot})`],
          },
        },
        null,
        2,
      ),
    );

    const added = ensureAntigravitySandboxToolPaths(shadowHome, homeDir, {
      pathEnv,
      spacesDir,
    });
    expect(added).toContain(`read_file(${bunRoot})`);
    expect(added).toContain(`read_file(${localBin})`);
    expect(added).toContain(`read_file(${fnmMultishellBin})`);
    expect(added).not.toContain(`read_file(${cargoRoot})`);
    expect(added).not.toContain(`read_file(${rustupRoot})`);

    const updated = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      model: string;
      trustedWorkspaces: string[];
      permissions: { allow: string[]; ask: string[]; deny: string[] };
    };
    expect(updated.model).toBe("gemini-4-pro");
    expect(updated.trustedWorkspaces).toEqual(["/repo/app"]);
    expect(updated.permissions.ask).toEqual(["command(*)"]);
    expect(updated.permissions.deny).toEqual(["command(sudo)", `read_file(${rustupRoot})`]);
    expect(updated.permissions.allow).toEqual(
      expect.arrayContaining([
        "command(git)",
        `read_file(${cargoRoot})`,
        `read_file(${bunRoot})`,
        `read_file(${localBin})`,
        `read_file(${fnmMultishellBin})`,
        `read_file(${customUserBin})`,
      ]),
    );
    expect(updated.permissions.allow).not.toContain(`read_file(${rustupRoot})`);

    // Idempotent on subsequent runs.
    expect(
      ensureAntigravitySandboxToolPaths(shadowHome, homeDir, { pathEnv, spacesDir }),
    ).toEqual([]);

    // Malformed settings.json is left untouched.
    writeFileSync(settingsPath, "{not-valid-json");
    expect(
      ensureAntigravitySandboxToolPaths(shadowHome, homeDir, { pathEnv, spacesDir }),
    ).toEqual([]);
    expect(readFileSync(settingsPath, "utf8")).toBe("{not-valid-json");
  });

  test("buildInteractiveLaunch router default model, flag deduplication, access levels, and noRouter", () => {
    const plugin = new AntigravityPlugin({ homeDir, spacesDir });

    // Router enabled with no profile uses router shadow home and default model gemini-4-argon
    const routed = plugin.buildInteractiveLaunch({
      cwd: "/repo/app",
      accessLevel: "read-only",
      env: { HOME: homeDir },
    });
    expect(routed.shadowHome).toBe(
      path.join(spacesDir, "profiles", "antigravity", "router", "home"),
    );
    expect(routed.argv).toContain("--sandbox");
    expect(routed.argv).toContain("--model");
    expect(routed.argv[routed.argv.indexOf("--model") + 1]).toBe("gemini-4-argon");
    expect(routed.argv).toContain("--settings");
    expect(routed.env.DBUS_SESSION_BUS_ADDRESS).toBe("disabled:");

    // Explicit --model and -settings prevent router duplicates
    const deduped = plugin.buildInteractiveLaunch({
      cwd: "/repo/app",
      accessLevel: "full",
      model: "explicit-model",
      extraArgs: ["-settings", '{"custom":true}'],
      env: { HOME: homeDir },
    });
    expect(deduped.argv.filter((a) => a === "--model")).toHaveLength(1);
    expect(deduped.argv).not.toContain("--settings");
    expect(deduped.argv).toContain("--yolo");

    // noRouter without profile disables shadow-HOME and router env
    const direct = plugin.buildInteractiveLaunch({
      cwd: "/repo/app",
      noRouter: true,
      env: { HOME: homeDir },
    });
    expect(direct.shadowHome).toBeUndefined();
    expect(direct.env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
    expect(direct.env.HOME).toBeUndefined();
    expect(direct.unsetEnv).toContain("GOOGLE_GEMINI_BASE_URL");
    expect(direct.argv).not.toContain("--settings");
  });

  test("honors config.json defaultRouter=false and routerEnvFile in buildInteractiveLaunch", () => {
    const customRouterEnv = path.join(homeDir, "custom-agy-router.env");
    mkdirSync(path.dirname(customRouterEnv), { recursive: true });
    writeFileSync(
      customRouterEnv,
      [
        "MODEL_ROUTER_URL=http://127.0.0.1:4777",
        "MODEL_ROUTER_API_KEY=custom-agy-key",
      ].join("\n"),
    );
    mkdirSync(spacesDir, { recursive: true });
    writeFileSync(
      path.join(spacesDir, "config.json"),
      JSON.stringify({
        profiles: {
          defaultRouter: false,
          routerEnvFile: "~/custom-agy-router.env",
        },
      }),
    );
    const omittedDir = path.join(spacesDir, "profiles", "antigravity", "omitted");
    mkdirSync(omittedDir, { recursive: true });
    writeFileSync(
      path.join(omittedDir, "profile.json"),
      JSON.stringify({ agent: "antigravity" }),
    );
    const routedDir = path.join(spacesDir, "profiles", "antigravity", "routed");
    mkdirSync(routedDir, { recursive: true });
    writeFileSync(
      path.join(routedDir, "profile.json"),
      JSON.stringify({ agent: "antigravity", router: true }),
    );

    const plugin = new AntigravityPlugin({ homeDir, spacesDir });
    const bareLaunch = plugin.buildInteractiveLaunch({
      cwd: "/repo/app",
      env: { HOME: homeDir },
    });
    expect(bareLaunch.env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
    expect(bareLaunch.shadowHome).toBeUndefined();

    const omittedLaunch = plugin.buildInteractiveLaunch({
      cwd: "/repo/app",
      profile: "omitted",
      env: { HOME: homeDir },
    });
    expect(omittedLaunch.env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
    expect(omittedLaunch.shadowHome).toBe(
      path.join(spacesDir, "profiles", "antigravity", "omitted", "home"),
    );

    const routedLaunch = plugin.buildInteractiveLaunch({
      cwd: "/repo/app",
      profile: "routed",
      env: { HOME: homeDir },
    });
    expect(routedLaunch.env.GOOGLE_GEMINI_BASE_URL).toBe("http://127.0.0.1:4777");
    expect(routedLaunch.env.GEMINI_API_KEY).toBe("custom-agy-key");
  });

  test("SQLite conversation_summaries.db listing and resolveVendorSession", () => {
    const plugin = new AntigravityPlugin({ homeDir, spacesDir });
    const dbPath = antigravitySummaryDbPath(homeDir);
    expect(plugin.storePaths(homeDir)).toEqual([dbPath]);

    // Missing DB -> storeAvailable: false
    expect(
      plugin.resolveVendorSession("antigravity", "/repo/a", "", "", new Set()),
    ).toEqual({ sessionId: "", storeAvailable: false });

    mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT,
        title TEXT,
        workspace_uris TEXT,
        model TEXT,
        created_at INTEGER,
        updated_at INTEGER,
        message_count INTEGER
      );
    `);

    const insert = db.query(`
      INSERT INTO conversation_summaries
      (conversation_id, parent_conversation_id, title, workspace_uris, model, created_at, updated_at, message_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    insert.run(
      "conv-older",
      "",
      "Fix login bug",
      JSON.stringify(["file:///repo/a"]),
      "gemini-4-argon",
      1700000000,
      1700001000,
      4,
    );
    insert.run(
      "conv-newer",
      null,
      "Refactor plugins",
      JSON.stringify(["file:///repo/a"]),
      "gemini-4-argon",
      1700002000,
      1700003000,
      8,
    );
    insert.run(
      "conv-subagent",
      "conv-newer",
      "Child subagent task",
      JSON.stringify(["file:///repo/a"]),
      "gemini-4-argon",
      1700004000,
      1700005000,
      2,
    );
    insert.run(
      "conv-other-repo",
      "",
      "Other workspace",
      JSON.stringify(["file:///repo/b"]),
      "gemini-4-argon",
      1700006000,
      1700007000,
      3,
    );
    db.close();

    const list = plugin.listConversations({ homeDir });
    expect(list.map((r) => r.id)).toEqual([
      "conv-other-repo",
      "conv-newer",
      "conv-older",
    ]);
    expect(list[1]).toMatchObject({
      id: "conv-newer",
      agent: "antigravity",
      app: "antigravity",
      cwd: "/repo/a",
      title: "Refactor plugins",
      model: "gemini-4-argon",
      sourcePath: dbPath,
      resumeTarget: "conv-newer",
      messageCount: 8,
    });

    // Most recent for /repo/a
    expect(
      plugin.resolveVendorSession("antigravity", "/repo/a", "", "", new Set()),
    ).toEqual({ sessionId: "conv-newer", storeAvailable: true });

    // Title match prefers conv-older
    expect(
      plugin.resolveVendorSession(
        "antigravity",
        "/repo/a",
        "",
        "fix login bug",
        new Set(),
      ),
    ).toEqual({ sessionId: "conv-older", storeAvailable: true });

    // Exclude conv-newer -> falls back to conv-older
    expect(
      plugin.resolveVendorSession(
        "antigravity",
        "/repo/a",
        "",
        "",
        new Set(["conv-newer"]),
      ),
    ).toEqual({ sessionId: "conv-older", storeAvailable: true });
  });

  test("parseLog reads transcript_full.jsonl / transcript.jsonl directly and from conversation dirs", () => {
    const plugin = new AntigravityPlugin({ homeDir, spacesDir });

    const convDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain", "conv-42");
    const logsDir = path.join(convDir, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });

    const transcriptFull = path.join(logsDir, "transcript_full.jsonl");
    const transcriptCompact = path.join(logsDir, "transcript.jsonl");

    writeFileSync(
      transcriptFull,
      [
        JSON.stringify({
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          content: "Internal system prompt",
          created_at: 1700000000,
        }),
        JSON.stringify({
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: "<context>meta</context>\n<USER_REQUEST>Fix the flaky test</USER_REQUEST>",
          created_at: "2026-01-10T10:00:00.000Z",
        }),
        JSON.stringify({
          source: "MODEL",
          type: "GENERIC",
          content: "tool output blob that should be skipped",
          created_at: "2026-01-10T10:00:05.000Z",
        }),
        JSON.stringify({
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          model: "gemini-4-argon",
          content: [
            { type: "thinking", text: "hidden chain of thought" },
            { type: "text", text: "Found the race condition." },
            { text: "Patched the lock." },
          ],
          created_at: "2026-01-10T10:00:10.000Z",
        }),
        JSON.stringify({
          role: "user",
          parts: [{ text: "Run the suite" }],
          timestamp: 1768039220000,
        }),
        JSON.stringify({
          role: "model",
          parts: [{ thought: true, text: "thinking" }, { text: "All tests pass." }],
          model: "gemini-4-argon",
          timestamp: 1768039230000,
        }),
        JSON.stringify({
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "   ",
        }),
        "{malformed json line",
      ].join("\n") + "\n",
    );

    writeFileSync(
      transcriptCompact,
      JSON.stringify({
        source: "USER_EXPLICIT",
        content: "compact only",
        created_at: 1700000001,
      }) + "\n",
    );

    // Passing conversation directory prefers transcript_full.jsonl over transcript.jsonl
    const fromDir = plugin.parseLog(convDir);
    expect(fromDir).toEqual([
      {
        role: "user",
        text: "Fix the flaky test",
        timestampMs: Date.parse("2026-01-10T10:00:00.000Z"),
      },
      {
        role: "assistant",
        text: "Found the race condition.\nPatched the lock.",
        timestampMs: Date.parse("2026-01-10T10:00:10.000Z"),
        model: "gemini-4-argon",
      },
      {
        role: "user",
        text: "Run the suite",
        timestampMs: 1768039220000,
      },
      {
        role: "assistant",
        text: "All tests pass.",
        timestampMs: 1768039230000,
        model: "gemini-4-argon",
      },
    ]);

    // Direct file path also works
    expect(plugin.parseLog(transcriptCompact)).toEqual([
      {
        role: "user",
        text: "compact only",
        timestampMs: 1700000001000,
      },
    ]);

    // .db or missing path returns []
    expect(plugin.parseLog(antigravitySummaryDbPath(homeDir))).toEqual([]);
    expect(plugin.parseLog(path.join(tmpRoot, "does-not-exist.jsonl"))).toEqual([]);
  });
});

describe("GeminiPlugin & GeminiHeadlessExecutor", () => {
  let tmpRoot: string;
  let homeDir: string;
  let spacesDir: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), "spaces-gemini-test-"));
    homeDir = path.join(tmpRoot, "home");
    spacesDir = path.join(tmpRoot, "spaces");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(spacesDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("GeminiPlugin spec, shadow var, router env, local dist resolution, and 4 access levels", () => {
    const plugin = new GeminiPlugin({ homeDir, spacesDir });
    expect(plugin.spec).toMatchObject({
      id: "gemini",
      aliases: ["gemini-cli"],
      displayApp: "gemini",
      cliDisplayApp: "gemini",
      binary: "gemini",
      screenManifestId: "gemini",
      oscAuthority: false,
      resumeFlag: "--resume",
      positionalResume: false,
      uniqueExplicitSessions: false,
      titlePrefixes: [],
      mcpTargets: [".gemini/settings.json"],
    });
    expect(plugin.spec.profileLayout?.sharedHomeRel).toEqual({ base: "home", rel: ".gemini" });
    expect(plugin.spec.profileLayout?.overlayLinks?.length).toBeGreaterThan(0);

    // Create a profile with shadowHomePath
    const profileDir = path.join(spacesDir, "profiles", "gemini", "alt");
    const shadowHome = path.join(tmpRoot, "gemini-shadow");
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
      path.join(profileDir, "profile.json"),
      JSON.stringify({
        agent: "gemini",
        name: "alt",
        enabled: true,
        shadow_home_path: shadowHome,
        router: true,
      }),
    );

    // Without local dist -> falls back to `gemini`
    const fallbackLaunch = plugin.buildInteractiveLaunch({
      cwd: "/repo/x",
      profile: "alt",
      accessLevel: "read-only",
      env: {
        HOME: homeDir,
        MODEL_ROUTER_URL: "http://127.0.0.1:4555",
        MODEL_ROUTER_API_KEY: "gem-key",
      },
    });
    expect(fallbackLaunch.argv).toEqual(["gemini", "--approval-mode", "plan"]);
    expect(fallbackLaunch.env).toEqual({
      GEMINI_CLI_HOME: shadowHome,
      GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:4555",
      GEMINI_MODEL_ROUTER: "1",
      GEMINI_API_KEY: "gem-key",
      HARNESS_PROFILE: "alt",
    });

    // With GEMINI_CLI_REPO dist/index.js present -> resolves `node <dist>`
    const customRepo = path.join(tmpRoot, "my-gemini-cli");
    const distIndex = path.join(customRepo, "packages", "cli", "dist", "index.js");
    mkdirSync(path.dirname(distIndex), { recursive: true });
    writeFileSync(distIndex, "// entry");

    const localLaunch = plugin.buildInteractiveLaunch({
      cwd: "/repo/x",
      accessLevel: "auto",
      env: { HOME: homeDir, GEMINI_CLI_REPO: customRepo },
    });
    expect(localLaunch.argv).toEqual([
      "node",
      distIndex,
      "--approval-mode",
      "auto_edit",
    ]);

    const fullLaunch = plugin.buildInteractiveLaunch({
      cwd: "/repo/x",
      accessLevel: "full",
      noRouter: true,
      env: { HOME: homeDir },
    });
    expect(fullLaunch.argv).toEqual(["gemini", "--yolo"]);
    expect(fullLaunch.env.GEMINI_MODEL_ROUTER).toBeUndefined();
    expect(fullLaunch.unsetEnv).toEqual(
      expect.arrayContaining([
        "GOOGLE_GEMINI_BASE_URL",
        "GEMINI_MODEL_ROUTER",
        "GEMINI_API_KEY",
      ]),
    );

    // Default startHeadless returns GeminiHeadlessExecutor
    const session = plugin.startHeadless({
      threadId: "thr-1",
      cwd: "/repo/x",
      env: { HOME: homeDir },
    });
    expect(session).toBeInstanceOf(GeminiHeadlessExecutor);
    expect(session.agent).toBe("gemini");
    expect(session.threadId).toBe("thr-1");
  });

  test("GeminiHeadlessExecutor parses stream-json events, usage, resume, and stopAndFlush", async () => {
    const spawnedArgvs: string[][] = [];
    let callCount = 0;

    const launch: InteractiveLaunchSpec = {
      argv: ["node", "/opt/gemini-cli/packages/cli/dist/index.js", "--yolo"],
      env: { GEMINI_MODEL_ROUTER: "1" },
      unsetEnv: ["UNUSED_VAR"],
      cwd: "/repo/x",
    };

    const exec = new GeminiHeadlessExecutor({
      threadId: "thr-gem",
      launch,
      spawn: (argv) => {
        spawnedArgvs.push(argv);
        callCount += 1;
        if (callCount === 1) {
          return makeMockProc({
            stdoutChunks: [
              '{"type":"init","session_id":"gem-sess-1","model":"gemini-2.5-pro"}\n{"type":"mess',
              'age","role":"assistant","content":"Hello "}\n',
              '{"type":"message","role":"model","content":"world!"}\n',
              '{"type":"tool_use","tool_id":"t1","tool_name":"read_file","parameters":{"path":"a.ts"}}\n',
              '{"type":"tool_result","tool_id":"t1","output":"ok"}\n',
              '{"type":"result","status":"success","stats":{"input_tokens":120,"output_tokens":45,"cached":30,"cost_usd":0.012}}\n',
            ],
          }).proc;
        }
        return makeMockProc({
          stdoutChunks: [
            '{"type":"message","role":"assistant","content":"Follow up"}\n',
            '{"type":"result","status":"success","usage":{"input_tokens":50,"output_tokens":10}}\n',
          ],
        }).proc;
      },
    });

    const events: HeadlessTurnEvent[] = [];
    const res1 = await exec.sendTurn("Hi Gemini", (e) => events.push(e));

    expect(spawnedArgvs[0]).toEqual([
      "node",
      "/opt/gemini-cli/packages/cli/dist/index.js",
      "--yolo",
      "-p",
      "Hi Gemini",
      "--output-format",
      "stream-json",
    ]);
    expect(exec.getSessionId()).toBe("gem-sess-1");
    expect(res1).toEqual({
      sessionId: "gem-sess-1",
      replyPreview: "Hello world!",
      model: "gemini-2.5-pro",
      usage: {
        input_tokens: 120,
        output_tokens: 45,
        reasoning_tokens: 0,
        cache_read_tokens: 30,
        cache_write_tokens: 0,
        cost_usd: 0.012,
        cost_priced: true,
      },
    });
    expect(events.map((e) => e.type)).toEqual([
      "session_init",
      "text_delta",
      "text_delta",
      "tool_use",
      "tool_result",
      "completed",
    ]);

    // Second turn automatically passes --resume gem-sess-1
    const res2 = await exec.sendTurn("Next");
    expect(spawnedArgvs[1]).toEqual([
      "node",
      "/opt/gemini-cli/packages/cli/dist/index.js",
      "--yolo",
      "--resume",
      "gem-sess-1",
      "-p",
      "Next",
      "--output-format",
      "stream-json",
    ]);
    expect(res2.replyPreview).toBe("Follow up");

    const flushed = await exec.stopAndFlush();
    expect(flushed).toEqual({
      sessionId: "gem-sess-1",
      usage: {
        input_tokens: 50,
        output_tokens: 10,
        reasoning_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cost_usd: 0,
        cost_priced: false,
      },
    });
  });

  test("GeminiHeadlessExecutor handles error result, non-zero exit, and cancel escalation", async () => {
    const launch: InteractiveLaunchSpec = {
      argv: ["gemini", "-p", "old", "--output-format", "text"],
      env: {},
      unsetEnv: [],
      cwd: "/repo/x",
    };

    // Argv deduplication check
    expect(buildGeminiHeadlessArgv(launch.argv, "fresh", "s-1")).toEqual([
      "gemini",
      "--resume",
      "s-1",
      "-p",
      "fresh",
      "--output-format",
      "stream-json",
    ]);

    // Result error event
    const errExec = new GeminiHeadlessExecutor({
      threadId: "thr-err",
      launch,
      spawn: () =>
        makeMockProc({
          stdoutChunks: [
            '{"type":"result","status":"error","error":{"code":"quota","message":"Rate limit"}}\n',
          ],
        }).proc,
    });
    await expect(errExec.sendTurn("go")).rejects.toThrow(GeminiHeadlessError);

    // Non-zero exit with stderr
    const exitExec = new GeminiHeadlessExecutor({
      threadId: "thr-exit",
      launch,
      spawn: () =>
        makeMockProc({
          stdoutChunks: [],
          stderrChunks: ["fatal auth error"],
          exitCode: 2,
        }).proc,
    });
    await expect(exitExec.sendTurn("go")).rejects.toThrow("fatal auth error");

    // Cancel escalates SIGTERM -> SIGKILL when process ignores SIGTERM
    const signals: Array<NodeJS.Signals | number | undefined> = [];
    let closeStdout!: () => void;
    let resolveExit!: (code: number) => void;
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        closeStdout = () => controller.close();
      },
    });
    const exited = new Promise<number>((resolve) => {
      resolveExit = resolve;
    });

    const cancelExec = new GeminiHeadlessExecutor({
      threadId: "thr-cancel",
      launch,
      cancelGraceMs: 20,
      spawn: () => ({
        stdout,
        exited,
        kill(sig) {
          signals.push(sig);
          if (sig === "SIGKILL") {
            closeStdout();
            resolveExit(137);
          }
        },
      }),
    });

    const turnPromise = cancelExec.sendTurn("hang");
    expect(cancelExec.isRunning()).toBe(true);
    await cancelExec.cancel("user_abort");
    await expect(turnPromise).rejects.toThrow("user_abort");
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(cancelExec.isRunning()).toBe(false);
  });

  test("GeminiPlugin storePaths, listConversations, shadow GEMINI_CLI_HOME, and parseLog", () => {
    const plugin = new GeminiPlugin({ homeDir, spacesDir });
    expect(plugin.storePaths(homeDir)).toEqual([
      path.join(homeDir, ".gemini", "tmp"),
    ]);

    // Project 1: cwd via .project_root
    const proj1Dir = path.join(homeDir, ".gemini", "tmp", "hash-proj-1");
    const proj1Chats = path.join(proj1Dir, "chats");
    mkdirSync(proj1Chats, { recursive: true });
    writeFileSync(path.join(proj1Dir, ".project_root"), "/workspace/alpha\n");

    const sess1Path = path.join(proj1Chats, "session-2026-01-15T10-00-aaaa.json");
    writeFileSync(
      sess1Path,
      JSON.stringify({
        sessionId: "gem-sess-1",
        summary: "Audit auth middleware",
        startTime: "2026-01-15T10:00:00.000Z",
        lastUpdated: "2026-01-15T10:05:00.000Z",
        messages: [
          {
            type: "info",
            content: "Session started",
            timestamp: "2026-01-15T10:00:00.000Z",
          },
          {
            type: "user",
            content: "Check token validation",
            timestamp: "2026-01-15T10:00:01.000Z",
          },
          {
            type: "gemini",
            content: [{ text: "Token validation looks good." }, { text: "Added expiry test." }],
            model: "gemini-2.5-pro",
            timestamp: "2026-01-15T10:02:00.000Z",
          },
          {
            type: "model",
            content: "Anything else?",
            model: "gemini-2.5-pro",
            timestamp: "2026-01-15T10:05:00.000Z",
          },
        ],
      }),
    );

    // Non-session file should be ignored
    writeFileSync(path.join(proj1Chats, "checkpoint.json"), JSON.stringify({ messages: [] }));

    // Project 2: cwd via session JSON projectRoot, fallback id from filename stem
    const proj2Chats = path.join(homeDir, ".gemini", "tmp", "hash-proj-2", "chats");
    mkdirSync(proj2Chats, { recursive: true });
    const sess2Path = path.join(proj2Chats, "session-2026-01-16T12-00-bbbb.json");
    writeFileSync(
      sess2Path,
      JSON.stringify({
        projectRoot: "/workspace/beta",
        startTime: "2026-01-16T12:00:00.000Z",
        lastUpdated: "2026-01-16T12:10:00.000Z",
        messages: [
          { type: "user", content: "Deploy service", timestamp: "2026-01-16T12:00:05.000Z" },
          { type: "gemini", content: "Deployed.", model: "gemini-2.5-flash", timestamp: "2026-01-16T12:10:00.000Z" },
        ],
      }),
    );

    const convos = plugin.listConversations({ homeDir });
    expect(convos.map((c) => c.id)).toEqual([
      "session-2026-01-16T12-00-bbbb",
      "gem-sess-1",
    ]);

    expect(convos[0]).toMatchObject({
      id: "session-2026-01-16T12-00-bbbb",
      agent: "gemini",
      app: "gemini",
      cwd: "/workspace/beta",
      firstMessage: "Deploy service",
      lastMessage: "Deployed.",
      model: "gemini-2.5-flash",
      sourcePath: sess2Path,
      resumeTarget: "session-2026-01-16T12-00-bbbb",
      createdAtMs: Date.parse("2026-01-16T12:00:00.000Z"),
      updatedAtMs: Date.parse("2026-01-16T12:10:00.000Z"),
      messageCount: 2,
    });

    expect(convos[1]).toMatchObject({
      id: "gem-sess-1",
      agent: "gemini",
      app: "gemini",
      cwd: "/workspace/alpha",
      title: "Audit auth middleware",
      firstMessage: "Check token validation",
      lastMessage: "Anything else?",
      model: "gemini-2.5-pro",
      sourcePath: sess1Path,
      messageCount: 3,
    });

    // parseLog verifies gemini/model -> assistant, part arrays, skips info
    expect(plugin.parseLog(sess1Path)).toEqual([
      {
        role: "user",
        text: "Check token validation",
        timestampMs: Date.parse("2026-01-15T10:00:01.000Z"),
      },
      {
        role: "assistant",
        text: "Token validation looks good.\nAdded expiry test.",
        timestampMs: Date.parse("2026-01-15T10:02:00.000Z"),
        model: "gemini-2.5-pro",
      },
      {
        role: "assistant",
        text: "Anything else?",
        timestampMs: Date.parse("2026-01-15T10:05:00.000Z"),
        model: "gemini-2.5-pro",
      },
    ]);

    // Profile with GEMINI_CLI_HOME shadow override
    const shadowHome = path.join(tmpRoot, "gem-shadow-cli");
    const shadowChats = path.join(shadowHome, ".gemini", "tmp", "hash-shadow", "chats");
    mkdirSync(shadowChats, { recursive: true });
    writeFileSync(
      path.join(shadowChats, "session-shadow-1.json"),
      JSON.stringify({
        sessionId: "shadow-sess-1",
        cwd: "/workspace/shadow",
        startTime: "2026-01-17T08:00:00.000Z",
        lastUpdated: "2026-01-17T08:01:00.000Z",
        messages: [{ type: "user", content: "Shadow hello" }],
      }),
    );

    const profileDir = path.join(spacesDir, "profiles", "gemini", "work");
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
      path.join(profileDir, "profile.json"),
      JSON.stringify({
        agent: "gemini",
        name: "work",
        enabled: true,
        env: { GEMINI_CLI_HOME: shadowHome },
      }),
    );

    const profileConvos = plugin.listConversations({ homeDir, profile: "work" });
    expect(profileConvos.some((c) => c.id === "shadow-sess-1" && c.profile === "work")).toBe(true);
  });
});
