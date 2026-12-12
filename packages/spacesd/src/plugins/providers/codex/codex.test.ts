import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  CodexHeadlessError,
  CodexHeadlessExecutor,
  buildCodexAppServerLaunchConfig,
  buildCodexThreadOptions,
  type CodexAppServerClientFactory,
  type CodexAppServerClientLike,
  type CodexAppServerLaunchConfig,
  type CodexJsonRpcNotification,
  type CodexJsonRpcServerRequest,
} from "./executor";
import * as profilesModule from "../../profiles";
import { HarnessPluginRegistry } from "../../registry";
import type { HeadlessSession, HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import { CodexPlugin, prepareCodexAuthOverlay } from "./index";

const tempDirs: string[] = [];

function makeTempDir(prefix = "codex-plugin-test-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function baseLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["/home/dev/.local/bin/codex"],
    env: {},
    unsetEnv: [],
    cwd: "/tmp/repo",
    ...overrides,
  };
}

describe("CodexPlugin spec & registry integration", () => {
  test("exposes canonical Codex spec, resumeArgs, storePaths, and uniqueExplicitSessions policy", () => {
    const home = makeTempDir("codex-spec-");
    const plugin = new CodexPlugin({ homeDir: home });

    expect(plugin.spec).toMatchObject({
      id: "codex",
      aliases: ["openai-codex"],
      displayApp: "codex",
      cliDisplayApp: "codex",
      binary: "codex",
      screenManifestId: "codex",
      oscAuthority: true,
      resumeSubcommand: "resume",
      positionalResume: true,
      uniqueExplicitSessions: true,
      titlePrefixes: ["Codex - ", "Codex: "],
      mcpTargets: [".codex/config.toml"],
    });
    expect(plugin.spec.profileLayout?.sharedHomeRel).toEqual({ base: "home", rel: ".codex" });
    expect(plugin.spec.profileLayout?.overlayLinks?.length).toBeGreaterThan(0);

    expect(plugin.resumeArgs("019a-1234")).toEqual(["resume", "019a-1234"]);
    expect(plugin.resumeArgs("   ")).toEqual([]);
    expect(plugin.storePaths(home)).toEqual([
      path.join(home, ".codex", "sessions"),
      path.join(home, ".codex", "archived_sessions"),
    ]);

    const registry = new HarnessPluginRegistry();
    registry.register(plugin);
    expect(registry.get("codex")).toBe(plugin);
    expect(registry.get("openai-codex")).toBe(plugin);

    const policy = registry.asResumePolicy();
    expect(policy.binaryName?.("openai-codex")).toBe("codex");
    expect(policy.resumeArgs?.("codex", "sid-1")).toEqual(["resume", "sid-1"]);
    expect(policy.positionalResume?.("codex")).toBe(true);
    expect(policy.uniqueExplicitSessions?.("codex")).toBe(true);
  });
});

describe("CodexPlugin buildInteractiveLaunch", () => {
  test("injects 9 router -c TOML overrides, CODEX_HOME shadow home, access levels, and --no-router", () => {
    const home = makeTempDir("codex-launch-");
    const spacesDir = path.join(home, ".spaces");

    writeFile(
      path.join(home, ".config", "ai", "model-router.env"),
      "MODEL_ROUTER_URL=http://127.0.0.1:4321/\nMODEL_ROUTER_API_KEY=tok-codex\n",
    );

    writeFile(
      path.join(spacesDir, "profiles", "codex", "work", "profile.json"),
      JSON.stringify({
        agent: "codex",
        display_name: "Work Codex",
        binary_path: "/opt/bin/codex-work",
        prepend_args: ["--profile-arg"],
        env: { EXTRA_CODEX: "1", HOME: "/should-be-ignored" },
        router: true,
      }),
    );

    writeFile(
      path.join(spacesDir, "profiles", "codex", "direct", "profile.json"),
      JSON.stringify({
        agent: "codex",
        display_name: "Direct",
        router: false,
      }),
    );

    writeFile(
      path.join(spacesDir, "profiles", "codex", "disabled", "profile.json"),
      JSON.stringify({ agent: "codex", enabled: false }),
    );

    const plugin = new CodexPlugin({ homeDir: home, spacesDir });

    // Default bare launch with router enabled + read-only access level
    const bare = plugin.buildInteractiveLaunch({
      cwd: "/repo/app",
      accessLevel: "read-only",
      model: "gpt-5-codex",
      effort: "high",
      sessionId: "sess-123",
      extraArgs: ["--search"],
      env: {},
    });

    expect(bare.argv).toEqual([
      path.join(home, ".local", "bin", "codex"),
      "-c",
      'model_provider="model_router"',
      "-c",
      'model="gpt-6-luna"',
      "-c",
      'service_tier="default"',
      "-c",
      'model_providers.model_router.name="model_router"',
      "-c",
      'model_providers.model_router.base_url="http://127.0.0.1:4321/v1"',
      "-c",
      'model_providers.model_router.env_key="MODEL_ROUTER_API_KEY"',
      "-c",
      'model_providers.model_router.wire_api="responses"',
      "-c",
      "model_providers.model_router.requires_openai_auth=false",
      "-c",
      "model_providers.model_router.supports_websockets=false",
      "--sandbox",
      "read-only",
      "--ask-for-approval",
      "on-request",
      "--model",
      "gpt-5-codex",
      "-c",
      'model_reasoning_effort="high"',
      "resume",
      "sess-123",
      "--search",
    ]);
    expect(bare.env).toEqual({
      MODEL_ROUTER_API_KEY: "tok-codex",
    });
    expect(bare.env.HOME).toBeUndefined();
    expect(bare.unsetEnv).toEqual(["HARNESS_AGENT", "HARNESS_PROFILE"]);
    expect(bare.configDir).toBe(path.join(home, ".codex"));

    // Profiled launch with auto access level and CODEX_HOME shadow home
    const expectedShadow = path.join(spacesDir, "profiles", "codex", "work", "home");
    const profiled = plugin.buildInteractiveLaunch({
      cwd: "/repo/app",
      profile: "work",
      accessLevel: "auto",
      env: {},
    });
    expect(profiled.argv[0]).toBe("/opt/bin/codex-work");
    expect(profiled.argv[1]).toBe("--profile-arg");
    expect(profiled.argv).toContain("--full-auto");
    expect(profiled.shadowHome).toBe(expectedShadow);
    expect(profiled.configDir).toBe(expectedShadow);
    expect(profiled.env).toEqual({
      MODEL_ROUTER_API_KEY: "tok-codex",
      CODEX_HOME: expectedShadow,
      HARNESS_PROFILE: "work",
      EXTRA_CODEX: "1",
    });
    expect(profiled.env.HOME).toBeUndefined();
    expect(profiled.unsetEnv).toEqual(["HARNESS_AGENT"]);

    // noRouter=true with full access level unsets OPENAI_API_KEY, CODEX_API_KEY, and OPENAI_BASE_URL
    const noRouter = plugin.buildInteractiveLaunch({
      cwd: "/repo/app",
      profile: "work",
      accessLevel: "full",
      noRouter: true,
      env: {},
    });
    expect(noRouter.argv).toEqual([
      "/opt/bin/codex-work",
      "--profile-arg",
      "--dangerously-bypass-approvals-and-sandbox",
    ]);
    expect(noRouter.env.MODEL_ROUTER_API_KEY).toBeUndefined();
    expect(noRouter.env.CODEX_HOME).toBe(expectedShadow);
    expect(noRouter.unsetEnv).toEqual([
      "HARNESS_AGENT",
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      "OPENAI_BASE_URL",
    ]);

    // profile.router=false with default access level
    const direct = plugin.buildInteractiveLaunch({
      cwd: "/repo/app",
      profile: "direct",
      accessLevel: "default",
      env: {},
    });
    expect(direct.argv).toEqual([path.join(home, ".local", "bin", "codex")]);
    expect(direct.unsetEnv).toEqual([
      "HARNESS_AGENT",
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      "OPENAI_BASE_URL",
    ]);

    // Disabled profile throws
    expect(() =>
      plugin.buildInteractiveLaunch({ cwd: "/repo/app", profile: "disabled" }),
    ).toThrow(/profile disabled: codex\/disabled/);
  });

  test("neutralizes OPENAI_API_KEY and CODEX_API_KEY for router=false and subscription profiles while honoring profile.env overrides", () => {
    const home = makeTempDir("codex-auth-unset-");
    const spacesDir = path.join(home, ".spaces");
    const plugin = new CodexPlugin({ homeDir: home, spacesDir });

    writeFile(
      path.join(spacesDir, "profiles", "codex", "api-override", "profile.json"),
      JSON.stringify({
        agent: "codex",
        router: false,
        env: {
          OPENAI_API_KEY: "sk-explicit-openai",
        },
      }),
    );
    const overrideLaunch = plugin.buildInteractiveLaunch({
      cwd: "/repo/app",
      profile: "api-override",
      env: {},
    });
    expect(overrideLaunch.env.OPENAI_API_KEY).toBe("sk-explicit-openai");
    expect(overrideLaunch.unsetEnv).toEqual([
      "HARNESS_AGENT",
      "CODEX_API_KEY",
      "OPENAI_BASE_URL",
    ]);

    const spy = spyOn(profilesModule, "loadEffectiveProfileConfig");
    try {
      const subShadow = path.join(spacesDir, "profiles", "codex", "sub", "home");
      spy.mockReturnValue({
        profile: {
          agent: "codex",
          name: "sub",
          enabled: true,
          shadowHomePath: subShadow,
          env: { CODEX_API_KEY: "explicit-codex-key" },
          prependArgs: [],
          router: true,
          kind: "subscription",
        } as unknown as NonNullable<ReturnType<typeof profilesModule.loadProfileConfig>>,
        isExplicit: true,
        isExplicitNamed: true,
      });

      const subLaunch = plugin.buildInteractiveLaunch({
        cwd: "/repo/app",
        profile: "sub",
        env: {},
      });
      expect(subLaunch.env.CODEX_API_KEY).toBe("explicit-codex-key");
      expect(subLaunch.unsetEnv).toEqual(["HARNESS_AGENT", "OPENAI_API_KEY"]);
    } finally {
      spy.mockRestore();
    }
  });

  test("honors config.json defaultRouter=false and routerEnvFile in buildInteractiveLaunch", () => {
    const home = makeTempDir("codex-config-json-");
    const spacesDir = path.join(home, ".spaces");
    writeFile(
      path.join(home, "custom-codex-router.env"),
      [
        "MODEL_ROUTER_URL=http://127.0.0.1:4888",
        "MODEL_ROUTER_API_KEY=custom-codex-key",
      ].join("\n"),
    );
    writeFile(
      path.join(spacesDir, "config.json"),
      JSON.stringify({
        profiles: {
          defaultRouter: false,
          routerEnvFile: "~/custom-codex-router.env",
        },
      }),
    );
    writeFile(
      path.join(spacesDir, "profiles", "codex", "omitted", "profile.json"),
      JSON.stringify({ agent: "codex" }),
    );
    writeFile(
      path.join(spacesDir, "profiles", "codex", "routed", "profile.json"),
      JSON.stringify({ agent: "codex", router: true }),
    );

    const plugin = new CodexPlugin({ homeDir: home, spacesDir });
    const bareLaunch = plugin.buildInteractiveLaunch({ cwd: "/repo", env: {} });
    expect(bareLaunch.env.MODEL_ROUTER_API_KEY).toBeUndefined();
    expect(bareLaunch.unsetEnv).toContain("OPENAI_API_KEY");

    const omittedLaunch = plugin.buildInteractiveLaunch({
      cwd: "/repo",
      profile: "omitted",
      env: {},
    });
    expect(omittedLaunch.env.MODEL_ROUTER_API_KEY).toBeUndefined();
    expect(omittedLaunch.argv).not.toContain('model_provider="model_router"');

    const routedLaunch = plugin.buildInteractiveLaunch({
      cwd: "/repo",
      profile: "routed",
      env: {},
    });
    expect(routedLaunch.env.MODEL_ROUTER_API_KEY).toBe("custom-codex-key");
    expect(routedLaunch.argv).toContain('model_providers.model_router.base_url="http://127.0.0.1:4888/v1"');
  });
});

describe("prepareCodexAuthOverlay", () => {
  test("creates shadowHome at 0o700, symlinks shared ~/.codex state, keeps auth/cache private, preserves non-empty state, and replaces stale symlinks", () => {
    const root = makeTempDir("codex-overlay-");
    const realHome = path.join(root, "real-home");
    const realCodex = path.join(realHome, ".codex");
    const shadowHome = path.join(root, "shadow-home");

    // Populate shared directories & files in ~/.codex
    for (const dirName of [
      "sessions",
      "archived_sessions",
      "skills",
      "plugins",
      "cache",
      "sqlite",
      "worktrees",
    ]) {
      writeFile(path.join(realCodex, dirName, "marker.txt"), `shared-${dirName}`);
    }
    writeFile(path.join(realCodex, "config.toml"), 'model = "gpt-5-codex"\n');
    writeFile(path.join(realCodex, "hooks.json"), '{"hooks":[]}\n');

    // Populate private files that must NEVER be symlinked
    writeFile(path.join(realCodex, "auth.json"), '{"token":"real-secret"}');
    writeFile(path.join(realCodex, "auth.lock"), "lock");
    writeFile(path.join(realCodex, "models_cache.json"), '{"models":[]}');

    // Pre-create shadowHome with loose permissions, a stale symlink, a non-empty per-profile dir,
    // an empty 0-byte file stub, and a private per-profile auth.json
    mkdirSync(shadowHome, { recursive: true, mode: 0o755 });
    chmodSync(shadowHome, 0o755);
    symlinkSync(path.join(root, "nonexistent-stale-target"), path.join(shadowHome, "skills"));
    writeFile(path.join(shadowHome, "plugins", "local-plugin.txt"), "keep-per-profile");
    writeFile(path.join(shadowHome, "hooks.json"), "");
    writeFile(path.join(shadowHome, "auth.json"), '{"token":"profile-secret"}');

    const res = prepareCodexAuthOverlay({ shadowHome, realHome });

    // Mode is 0o700
    expect(statSync(shadowHome).mode & 0o777).toBe(0o700);

    // Private files are skipped & never symlinked
    expect(res.skippedPrivate).toEqual(["auth.json", "auth.lock", "models_cache.json"]);
    expect(lstatSync(path.join(shadowHome, "auth.json")).isSymbolicLink()).toBe(false);
    expect(readFileSync(path.join(shadowHome, "auth.json"), "utf8")).toBe(
      '{"token":"profile-secret"}',
    );
    expect(existsSync(path.join(shadowHome, "auth.lock"))).toBe(false);
    expect(existsSync(path.join(shadowHome, "models_cache.json"))).toBe(false);

    // Non-empty per-profile plugins dir is preserved (not clobbered)
    expect(lstatSync(path.join(shadowHome, "plugins")).isSymbolicLink()).toBe(false);
    expect(readFileSync(path.join(shadowHome, "plugins", "local-plugin.txt"), "utf8")).toBe(
      "keep-per-profile",
    );

    // Shared dirs & files (including replaced stale symlink & 0-byte stub) are symlinked
    expect(res.linked).toEqual([
      "sessions",
      "archived_sessions",
      "skills",
      "cache",
      "sqlite",
      "worktrees",
      "config.toml",
      "hooks.json",
    ]);
    for (const item of ["sessions", "skills", "config.toml", "hooks.json"]) {
      const dest = path.join(shadowHome, item);
      expect(lstatSync(dest).isSymbolicLink()).toBe(true);
      expect(readlinkSync(dest)).toBe(path.join(realCodex, item));
    }

    // Idempotent second run
    const res2 = prepareCodexAuthOverlay({ shadowHome, realHome });
    expect(res2.linked).toEqual(res.linked);
    expect(res2.skippedPrivate).toEqual(res.skippedPrivate);
  });
});

describe("CodexPlugin rollout JSONL store (listConversations, resolveVendorSession, parseLog, readDelta)", () => {
  test("listConversations includes active & archived sessions and merges session_index.jsonl titles", () => {
    const home = makeTempDir("codex-list-");
    const codexDir = path.join(home, ".codex");

    const activePath = path.join(
      codexDir,
      "sessions",
      "2026",
      "11",
      "28",
      "rollout-2026-11-28T10-00-00-019a0000-0000-7000-8000-000000000001.jsonl",
    );
    const archivedPath = path.join(
      codexDir,
      "archived_sessions",
      "2026",
      "11",
      "20",
      "rollout-2026-11-20T09-00-00-019a0000-0000-7000-8000-000000000002.jsonl",
    );
    const deletedPath = path.join(
      codexDir,
      "sessions",
      "2026",
      "11",
      "21",
      "rollout-2026-11-21T09-00-00-019a0000-0000-7000-8000-000000000003.jsonl",
    );

    writeFile(
      activePath,
      [
        JSON.stringify({
          timestamp: "2026-11-28T10:00:00Z",
          type: "session_meta",
          payload: {
            id: "019a0000-0000-7000-8000-000000000001",
            cwd: "/repo/spaces",
          },
        }),
        JSON.stringify({
          timestamp: "2026-11-28T10:00:01Z",
          type: "turn_context",
          payload: { cwd: "/repo/spaces", model: "gpt-5-codex" },
        }),
        JSON.stringify({
          timestamp: "2026-11-28T10:00:02Z",
          type: "event_msg",
          payload: { type: "user_message", message: "Implement Codex plugin" },
        }),
        // Duplicate response_item for same user message should be deduplicated
        JSON.stringify({
          timestamp: "2026-11-28T10:00:02Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Implement Codex plugin" }],
          },
        }),
        JSON.stringify({
          timestamp: "2026-11-28T10:00:05Z",
          type: "event_msg",
          payload: { type: "agent_message", message: "Codex plugin implemented." },
        }),
      ].join("\n") + "\n",
    );

    writeFile(
      archivedPath,
      [
        JSON.stringify({
          timestamp: "2026-11-20T09:00:00Z",
          type: "session_meta",
          payload: {
            id: "019a0000-0000-7000-8000-000000000002",
            cwd: "/repo/legacy",
          },
        }),
        JSON.stringify({
          timestamp: "2026-11-20T09:00:05Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Archive me" }],
          },
        }),
      ].join("\n") + "\n",
    );

    writeFile(
      deletedPath,
      JSON.stringify({
        timestamp: "2026-11-21T09:00:00Z",
        type: "session_meta",
        payload: { id: "019a0000-0000-7000-8000-000000000003", cwd: "/repo/spaces" },
      }) + "\n",
    );

    writeFile(
      path.join(codexDir, "session_index.jsonl"),
      [
        JSON.stringify({
          id: "019a0000-0000-7000-8000-000000000001",
          thread_name: "Codex Plugin Track B",
          updated_at: "2026-11-28T10:00:06Z",
        }),
        JSON.stringify({
          id: "019a0000-0000-7000-8000-000000000002",
          thread_name: "Old Archived Thread",
        }),
        JSON.stringify({
          id: "019a0000-0000-7000-8000-000000000003",
          deleted: true,
        }),
      ].join("\n") + "\n",
    );

    const plugin = new CodexPlugin({ homeDir: home });

    const activeOnly = plugin.listConversations({ homeDir: home });
    expect(activeOnly).toHaveLength(1);
    expect(activeOnly[0]).toMatchObject({
      id: "019a0000-0000-7000-8000-000000000001",
      agent: "codex",
      app: "codex",
      cwd: "/repo/spaces",
      title: "Codex Plugin Track B",
      firstMessage: "Implement Codex plugin",
      lastMessage: "Codex plugin implemented.",
      model: "gpt-5-codex",
      resumeTarget: "019a0000-0000-7000-8000-000000000001",
      messageCount: 2,
    });
    expect(activeOnly[0]!.archived).toBeUndefined();

    const withArchived = plugin.listConversations({ homeDir: home, includeArchived: true });
    expect(withArchived).toHaveLength(2);
    const archivedRec = withArchived.find(
      (r) => r.id === "019a0000-0000-7000-8000-000000000002",
    );
    expect(archivedRec).toMatchObject({
      title: "Old Archived Thread",
      cwd: "/repo/legacy",
      firstMessage: "Archive me",
      archived: true,
      messageCount: 1,
    });
  });

  test("parseLog extracts user and assistant messages from event_msg and response_item records", () => {
    const home = makeTempDir("codex-parse-");
    const rolloutPath = path.join(home, "rollout-sample.jsonl");

    writeFile(
      rolloutPath,
      [
        JSON.stringify({
          timestamp: "2026-11-28T11:00:00Z",
          type: "turn_context",
          payload: { model: "gpt-5-codex" },
        }),
        JSON.stringify({
          timestamp: "2026-11-28T11:00:01Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: "System instructions" }],
          },
        }),
        JSON.stringify({
          timestamp: "2026-11-28T11:00:02Z",
          type: "event_msg",
          payload: { type: "user_message", message: "Hello Codex" },
        }),
        JSON.stringify({
          timestamp: "2026-11-28T11:00:03Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [
              { type: "reasoning", text: "hidden thought" },
              { type: "output_text", text: "Hello back!" },
            ],
          },
        }),
        JSON.stringify({
          timestamp: "2026-11-28T11:00:04Z",
          type: "event_msg",
          payload: { type: "agent_message", message: "Hello back!" },
        }),
        "not-json-line",
      ].join("\n") + "\n",
    );

    const plugin = new CodexPlugin({ homeDir: home });
    const parsed = plugin.parseLog(rolloutPath);
    expect(parsed).toEqual([
      {
        role: "user",
        text: "Hello Codex",
        timestampMs: Date.parse("2026-11-28T11:00:02Z"),
      },
      {
        role: "assistant",
        text: "Hello back!",
        timestampMs: Date.parse("2026-11-28T11:00:03Z"),
        model: "gpt-5-codex",
      },
    ]);
  });

  test("resolveVendorSession matches CWD + title/first-message, honors exclude & profile isolation", () => {
    const home = makeTempDir("codex-vendor-");
    const spacesDir = path.join(home, ".spaces");
    const cwd = "/work/spaces";
    const codexDir = path.join(home, ".codex");

    const sOlder = path.join(codexDir, "sessions", "2026", "11", "24", "rollout-older.jsonl");
    const sNewest = path.join(codexDir, "sessions", "2026", "11", "25", "rollout-newest.jsonl");
    const sOtherCwd = path.join(codexDir, "sessions", "2026", "11", "26", "rollout-other.jsonl");

    writeFile(
      sOlder,
      [
        JSON.stringify({ type: "session_meta", payload: { id: "sid-older", cwd } }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "user_message", message: "Fix auth middleware" },
        }),
      ].join("\n") + "\n",
    );
    writeFile(
      sNewest,
      [
        JSON.stringify({ type: "session_meta", payload: { id: "sid-newest", cwd } }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "user_message", message: "Refactor daemon" },
        }),
      ].join("\n") + "\n",
    );
    writeFile(
      sOtherCwd,
      [
        JSON.stringify({ type: "session_meta", payload: { id: "sid-other", cwd: "/work/other" } }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "user_message", message: "Fix auth middleware" },
        }),
      ].join("\n") + "\n",
    );
    writeFile(
      path.join(codexDir, "session_index.jsonl"),
      JSON.stringify({ id: "sid-older", thread_name: "Auth Middleware Title" }) + "\n",
    );

    const t1 = new Date("2026-11-24T10:00:00Z");
    const t2 = new Date("2026-11-25T10:00:00Z");
    const t3 = new Date("2026-11-26T10:00:00Z");
    utimesSync(sOlder, t1, t1);
    utimesSync(sNewest, t2, t2);
    utimesSync(sOtherCwd, t3, t3);

    // Profiled isolated store
    writeFile(
      path.join(spacesDir, "profiles", "codex", "work", "profile.json"),
      JSON.stringify({ agent: "codex", display_name: "Work" }),
    );
    const profRollout = path.join(
      spacesDir,
      "profiles",
      "codex",
      "work",
      "home",
      "sessions",
      "rollout-prof-1.jsonl",
    );
    writeFile(
      profRollout,
      JSON.stringify({ type: "session_meta", payload: { id: "sid-prof-1", cwd } }) + "\n",
    );

    const plugin = new CodexPlugin({ homeDir: home, spacesDir });

    // Match by session_index title beats newer session
    expect(
      plugin.resolveVendorSession("codex", cwd, "", "auth middleware title", new Set()),
    ).toEqual({ sessionId: "sid-older", storeAvailable: true });

    // Match by first user message
    expect(
      plugin.resolveVendorSession("codex", cwd, "", "fix auth middleware", new Set()),
    ).toEqual({ sessionId: "sid-older", storeAvailable: true });

    // Empty title returns newest unclaimed matching CWD (ignoring other CWD)
    expect(plugin.resolveVendorSession("codex", cwd, "", "", new Set())).toEqual({
      sessionId: "sid-newest",
      storeAvailable: true,
    });

    // Exclude skips sid-newest and returns sid-older
    expect(
      plugin.resolveVendorSession("codex", cwd, "", "", new Set(["sid-newest"])),
    ).toEqual({ sessionId: "sid-older", storeAvailable: true });

    // Profiled lookup resolves inside shadow home
    expect(plugin.resolveVendorSession("codex", cwd, "work", "", new Set())).toEqual({
      sessionId: "sid-prof-1",
      storeAvailable: true,
    });

    // Missing store returns storeAvailable: false
    const emptyHome = makeTempDir("codex-empty-");
    const emptyPlugin = new CodexPlugin({ homeDir: emptyHome });
    expect(emptyPlugin.resolveVendorSession("codex", cwd, "", "", new Set())).toEqual({
      sessionId: "",
      storeAvailable: false,
    });
  });

  test("readDelta tails rollout JSONL incrementally with partial lines, usage, and truncation reset", () => {
    const home = makeTempDir("codex-delta-");
    const codexDir = path.join(home, ".codex");
    const sid = "019a0000-0000-7000-8000-000000000099";
    const rolloutPath = path.join(
      codexDir,
      "sessions",
      "2026",
      "11",
      "28",
      `rollout-2026-11-28T12-00-00-${sid}.jsonl`,
    );

    writeFile(
      path.join(codexDir, "session_index.jsonl"),
      JSON.stringify({ id: sid, thread_name: "Incremental Tail Test" }) + "\n",
    );

    const line1 =
      JSON.stringify({
        timestamp: "2026-11-28T12:00:00Z",
        type: "session_meta",
        payload: { id: sid, cwd: "/repo/app" },
      }) + "\n";
    const line2 =
      JSON.stringify({
        timestamp: "2026-11-28T12:00:01Z",
        type: "turn_context",
        payload: { model: "gpt-5-codex" },
      }) + "\n";
    const line3 =
      JSON.stringify({
        timestamp: "2026-11-28T12:00:02Z",
        type: "event_msg",
        payload: { type: "user_message", message: "Stream UTF-8 — 日本語" },
      }) + "\n";
    const line4Full =
      JSON.stringify({
        timestamp: "2026-11-28T12:00:05Z",
        type: "event_msg",
        payload: { type: "agent_message", message: "Completed response." },
      }) + "\n";
    const line5 =
      JSON.stringify({
        timestamp: "2026-11-28T12:00:06Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 200,
              cached_input_tokens: 50,
              output_tokens: 40,
              reasoning_output_tokens: 10,
            },
          },
        },
      }) + "\n";

    const splitAt = Math.floor(line4Full.length / 2);
    const partA = line4Full.slice(0, splitAt);
    writeFile(rolloutPath, line1 + line2 + line3 + partA);

    const plugin = new CodexPlugin({ homeDir: home });
    const d1 = plugin.readDelta(sid, "/repo/app", undefined, codexDir);
    expect(d1.title).toBe("Incremental Tail Test");
    expect(d1.model).toBe("gpt-5-codex");
    expect(d1.turns).toEqual([
      {
        role: "user",
        text: "Stream UTF-8 — 日本語",
        timestampMs: Date.parse("2026-11-28T12:00:02Z"),
      },
    ]);
    expect(d1.nextCursor.partialLine).toBe(partA);
    expect(d1.nextCursor.byteOffset).toBe(Buffer.byteLength(line1 + line2 + line3 + partA, "utf8"));

    // Append remainder of line 4 and token_count line 5
    writeFile(rolloutPath, line1 + line2 + line3 + line4Full + line5);
    const d2 = plugin.readDelta(sid, "/repo/app", d1.nextCursor, codexDir);
    expect(d2.nextCursor.partialLine).toBeUndefined();
    expect(d2.turns).toEqual([
      {
        role: "assistant",
        text: "Completed response.",
        timestampMs: Date.parse("2026-11-28T12:00:05Z"),
      },
    ]);
    expect(d2.usage).toEqual({
      input_tokens: 200,
      output_tokens: 40,
      reasoning_tokens: 10,
      cache_read_tokens: 50,
      cache_write_tokens: 0,
      cost_usd: 0,
      cost_priced: false,
    });

    // No new bytes -> empty delta
    const d3 = plugin.readDelta(sid, "/repo/app", d2.nextCursor, codexDir);
    expect(d3.turns).toEqual([]);
    expect(d3.nextCursor.byteOffset).toBe(d2.nextCursor.byteOffset);

    // Truncation resets offset to 0
    const truncated =
      JSON.stringify({
        type: "event_msg",
        payload: { type: "user_message", message: "After truncation" },
      }) + "\n";
    writeFile(rolloutPath, truncated);
    const d4 = plugin.readDelta(sid, "/repo/app", d3.nextCursor, codexDir);
    expect(d4.turns).toEqual([{ role: "user", text: "After truncation" }]);
    expect(d4.nextCursor.byteOffset).toBe(Buffer.byteLength(truncated, "utf8"));
  });

  test("startHeadless and stopAndFlush wire CodexHeadlessExecutor and flush final delta", async () => {
    const home = makeTempDir("codex-stop-");
    const codexDir = path.join(home, ".codex");
    const sid = "sess-codex-stop-1";
    const rolloutPath = path.join(codexDir, "sessions", `rollout-${sid}.jsonl`);

    const line1 =
      JSON.stringify({
        type: "event_msg",
        payload: { type: "user_message", message: "Initial question" },
      }) + "\n";
    writeFile(rolloutPath, line1);

    const plugin = new CodexPlugin({ homeDir: home });
    const defaultSession = plugin.startHeadless({
      threadId: "t1",
      cwd: "/repo",
      sessionId: sid,
    });
    expect(defaultSession.agent).toBe("codex");
    expect(defaultSession.threadId).toBe("t1");
    expect(defaultSession.getSessionId()).toBe(sid);
    expect(defaultSession.isRunning()).toBe(false);

    const first = plugin.readDelta(sid, "/repo", undefined, codexDir);
    expect(first.turns).toHaveLength(1);

    let headlessStopped = false;
    let interactiveStopped = false;
    const fakeHeadless: HeadlessSession = {
      agent: "codex",
      threadId: "t1",
      getSessionId: () => sid,
      isRunning: () => true,
      async sendTurn() {
        return {};
      },
      async cancel() {},
      async stopAndFlush() {
        headlessStopped = true;
        writeFile(
          rolloutPath,
          line1 +
            JSON.stringify({
              type: "event_msg",
              payload: { type: "agent_message", message: "Flushed answer." },
            }) +
            "\n",
        );
        return { sessionId: sid };
      },
    };

    const flushed = await plugin.stopAndFlush({
      cwd: "/repo",
      configDir: codexDir,
      cursor: first.nextCursor,
      headlessSession: fakeHeadless,
      stopInteractive: () => {
        interactiveStopped = true;
      },
    });
    expect(headlessStopped).toBe(true);
    expect(interactiveStopped).toBe(true);
    expect(flushed?.turns).toEqual([{ role: "assistant", text: "Flushed answer." }]);
    expect(await plugin.stopAndFlush({ cwd: "/repo" })).toBeNull();
  });
});

describe("CodexHeadlessExecutor (codex app-server JSON-RPC)", () => {
  interface MockRpcCall {
    method: string;
    params?: unknown;
  }

  function createMockAppServerClient(
    onRequest: (
      method: string,
      params: unknown,
      helpers: {
        emitNotification: (notification: CodexJsonRpcNotification) => void;
        emitServerRequest: (request: CodexJsonRpcServerRequest) => void;
        emitClose: (error: Error) => void;
      },
    ) => Promise<unknown> | unknown,
  ) {
    const requests: MockRpcCall[] = [];
    const notifications: MockRpcCall[] = [];
    const responses: Array<{ id: number | string; result: unknown }> = [];
    const errorResponses: Array<{ id: number | string; code: number; message: string }> = [];
    let closed = false;

    const notificationListeners = new Set<(notification: CodexJsonRpcNotification) => void>();
    const serverRequestListeners = new Set<(request: CodexJsonRpcServerRequest) => void>();
    const closeListeners = new Set<(error: Error) => void>();

    const helpers = {
      emitNotification(notification: CodexJsonRpcNotification) {
        for (const listener of notificationListeners) listener(notification);
      },
      emitServerRequest(request: CodexJsonRpcServerRequest) {
        for (const listener of serverRequestListeners) listener(request);
      },
      emitClose(error: Error) {
        for (const listener of closeListeners) listener(error);
      },
    };

    const client: CodexAppServerClientLike = {
      async request<T = unknown>(method: string, params?: unknown): Promise<T> {
        requests.push({ method, params });
        return (await onRequest(method, params, helpers)) as T;
      },
      notify(method: string, params?: unknown) {
        notifications.push({ method, params });
      },
      respond(id: number | string, result: unknown) {
        responses.push({ id, result });
      },
      respondError(id: number | string, code: number, message: string) {
        errorResponses.push({ id, code, message });
      },
      onNotification(listener) {
        notificationListeners.add(listener);
        return () => notificationListeners.delete(listener);
      },
      onServerRequest(listener) {
        serverRequestListeners.add(listener);
        return () => serverRequestListeners.delete(listener);
      },
      onClose(listener) {
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
      async close() {
        closed = true;
      },
    };

    return {
      client,
      requests,
      notifications,
      responses,
      errorResponses,
      isClosed: () => closed,
      ...helpers,
    };
  }

  test("buildCodexAppServerLaunchConfig and buildCodexThreadOptions translate launch spec & access levels", () => {
    const config = buildCodexAppServerLaunchConfig(
      baseLaunch({
        argv: ["/usr/local/bin/codex", "-c", 'model="gpt-6-luna"', "-c", 'service_tier="default"'],
        env: { CODEX_HOME: "~/codex-shadow", MODEL_ROUTER_API_KEY: "tok-1" },
        unsetEnv: ["OPENAI_API_KEY"],
      }),
    );
    expect(config.binaryPath).toBe("/usr/local/bin/codex");
    expect(config.configOverrides).toEqual(['model="gpt-6-luna"', 'service_tier="default"']);
    expect(config.args).toEqual([
      "-c",
      'model="gpt-6-luna"',
      "-c",
      'service_tier="default"',
      "app-server",
    ]);
    expect(config.env.CODEX_HOME).toBe(path.join(os.homedir(), "codex-shadow"));
    expect(config.env.MODEL_ROUTER_API_KEY).toBe("tok-1");
    expect(config.env.OPENAI_API_KEY).toBeUndefined();

    expect(
      buildCodexThreadOptions({
        cwd: "/repo/app",
        accessLevel: "read-only",
        model: "gpt-5-codex",
        effort: "high",
      }),
    ).toEqual({
      cwd: "/repo/app",
      model: "gpt-5-codex",
      effort: "high",
      sandbox: "read-only",
      sandboxPolicy: { type: "readOnly" },
      approvalPolicy: "on-request",
    });

    expect(
      buildCodexThreadOptions({
        cwd: "/repo/app",
        accessLevel: "full",
      }),
    ).toEqual({
      cwd: "/repo/app",
      sandbox: "danger-full-access",
      sandboxPolicy: { type: "dangerFullAccess" },
      approvalPolicy: "never",
    });
  });

  test("performs initialize/thread/start/turn/start JSON-RPC handshake, streams events, and serializes turns", async () => {
    let seenLaunchConfig: CodexAppServerLaunchConfig | undefined;
    const promptsSeen: string[] = [];
    let turnCounter = 0;

    const mock = createMockAppServerClient((method, params, { emitNotification }) => {
      if (method === "initialize") {
        return { userAgent: "codex-app-server/test" };
      }
      if (method === "thread/start") {
        return { thread: { id: "thread-rpc-123" } };
      }
      if (method === "turn/start") {
        turnCounter += 1;
        const idx = turnCounter;
        const p = params as { threadId: string; input: Array<{ type: string; text: string }> };
        promptsSeen.push(p.input[0]?.text ?? "");
        const turnId = `turn-${idx}`;

        queueMicrotask(() => {
          emitNotification({
            method: "turn/started",
            params: { threadId: p.threadId, turn: { id: turnId } },
          });
          if (idx === 1) {
            emitNotification({
              method: "item/started",
              params: {
                threadId: p.threadId,
                item: {
                  id: "cmd_1",
                  type: "commandExecution",
                  command: "bun test",
                  status: "inProgress",
                },
              },
            });
            emitNotification({
              method: "item/completed",
              params: {
                threadId: p.threadId,
                item: {
                  id: "cmd_1",
                  type: "commandExecution",
                  command: "bun test",
                  aggregatedOutput: "all passed",
                  exitCode: 0,
                  status: "completed",
                },
              },
            });
            emitNotification({
              method: "item/agentMessage/delta",
              params: {
                threadId: p.threadId,
                itemId: "msg_1",
                delta: "First ",
              },
            });
            emitNotification({
              method: "item/agentMessage/delta",
              params: {
                threadId: p.threadId,
                itemId: "msg_1",
                delta: "RPC reply.",
              },
            });
            emitNotification({
              method: "item/completed",
              params: {
                threadId: p.threadId,
                item: {
                  id: "msg_1",
                  type: "agentMessage",
                  text: "First RPC reply.",
                },
              },
            });
            emitNotification({
              method: "thread/tokenUsage/updated",
              params: {
                threadId: p.threadId,
                tokenUsage: {
                  last: {
                    inputTokens: 100,
                    cachedInputTokens: 25,
                    outputTokens: 30,
                    reasoningOutputTokens: 0,
                  },
                },
              },
            });
          } else {
            emitNotification({
              method: "item/completed",
              params: {
                threadId: p.threadId,
                item: {
                  id: "msg_2",
                  type: "agentMessage",
                  text: "Second RPC reply.",
                },
              },
            });
            emitNotification({
              method: "thread/tokenUsage/updated",
              params: {
                threadId: p.threadId,
                tokenUsage: {
                  last: {
                    inputTokens: 50,
                    cachedInputTokens: 15,
                    outputTokens: 20,
                    reasoningOutputTokens: 0,
                  },
                },
              },
            });
          }
          emitNotification({
            method: "turn/completed",
            params: {
              threadId: p.threadId,
              turn: { id: turnId, status: "completed" },
            },
          });
        });

        return { turn: { id: turnId } };
      }
      throw new Error(`Unexpected RPC method: ${method}`);
    });

    const clientFactory: CodexAppServerClientFactory = (config) => {
      seenLaunchConfig = config;
      return mock.client;
    };

    const exec = new CodexHeadlessExecutor({
      threadId: "t-codex",
      launch: baseLaunch({ argv: ["/bin/codex"] }),
      accessLevel: "auto",
      clientFactory,
    });

    const events1: HeadlessTurnEvent[] = [];
    const events2: HeadlessTurnEvent[] = [];

    const [res1, res2] = await Promise.all([
      exec.sendTurn("Prompt one", (ev) => events1.push(ev)),
      exec.sendTurn("Prompt two", (ev) => events2.push(ev)),
    ]);

    expect(seenLaunchConfig?.binaryPath).toBe("/bin/codex");
    expect(seenLaunchConfig?.args).toEqual(["app-server"]);
    expect(mock.requests.map((r) => r.method)).toEqual([
      "initialize",
      "thread/start",
      "turn/start",
      "turn/start",
    ]);
    expect(mock.notifications).toEqual([{ method: "initialized", params: undefined }]);
    expect(mock.requests[1]?.params).toMatchObject({
      sandbox: "workspace-write",
      approvalPolicy: "on-request",
    });
    expect(promptsSeen).toEqual(["Prompt one", "Prompt two"]);
    expect(exec.getSessionId()).toBe("thread-rpc-123");
    expect(res1.replyPreview).toBe("First RPC reply.");
    expect(res1.usage).toEqual({
      input_tokens: 100,
      output_tokens: 30,
      reasoning_tokens: 0,
      cache_read_tokens: 25,
      cache_write_tokens: 0,
      cost_usd: 0,
      cost_priced: false,
    });
    expect(events1.map((e) => e.type)).toEqual([
      "session_init",
      "tool_use",
      "tool_result",
      "text_delta",
      "text_delta",
      "completed",
    ]);
    expect(res2.replyPreview).toBe("Second RPC reply.");

    const flushed = await exec.stopAndFlush();
    expect(mock.isClosed()).toBe(true);
    expect(flushed).toEqual({
      sessionId: "thread-rpc-123",
      usage: {
        input_tokens: 150,
        output_tokens: 50,
        reasoning_tokens: 0,
        cache_read_tokens: 40,
        cache_write_tokens: 0,
        cost_usd: 0,
        cost_priced: false,
      },
    });

    await expect(exec.sendTurn("After stop")).rejects.toMatchObject({
      name: "CodexHeadlessError",
      code: "session_stopped",
    });
  });

  test("uses thread/resume when sessionId is provided, handles approval requests, and maps failed turns", async () => {
    let resumedThreadId: string | undefined;
    let turnIdx = 0;

    const mock = createMockAppServerClient(
      (method, params, { emitNotification, emitServerRequest }) => {
        if (method === "initialize") return {};
        if (method === "thread/start") {
          throw new Error("should have called thread/resume");
        }
        if (method === "thread/resume") {
          resumedThreadId = (params as { threadId: string }).threadId;
          return { thread: { id: resumedThreadId } };
        }
        if (method === "turn/start") {
          turnIdx += 1;
          const idx = turnIdx;
          const threadId = (params as { threadId: string }).threadId;
          const turnId = `turn-fail-${idx}`;
          queueMicrotask(() => {
            if (idx === 1) {
              emitServerRequest({
                id: 99,
                method: "item/commandExecution/requestApproval",
                params: { threadId, itemId: "cmd_approval", command: "rm -rf /tmp/foo" },
              });
              emitNotification({
                method: "turn/completed",
                params: {
                  threadId,
                  turn: {
                    id: turnId,
                    status: "failed",
                    error: {
                      message: "Rate limit exceeded (429)",
                      codexErrorInfo: "usageLimitExceeded",
                    },
                  },
                },
              });
            } else {
              emitNotification({
                method: "turn/completed",
                params: {
                  threadId,
                  turn: {
                    id: turnId,
                    status: "failed",
                    error: { message: "Authentication failed" },
                  },
                },
              });
            }
          });
          return { turn: { id: turnId } };
        }
        throw new Error(`Unexpected RPC method: ${method}`);
      },
    );

    const exec = new CodexHeadlessExecutor({
      threadId: "t-fail",
      launch: baseLaunch(),
      sessionId: "existing-codex-thread",
      clientFactory: () => mock.client,
    });

    const events: HeadlessTurnEvent[] = [];
    await expect(exec.sendTurn("Fail 1", (e) => events.push(e))).rejects.toThrow(
      CodexHeadlessError,
    );
    expect(resumedThreadId).toBe("existing-codex-thread");
    expect(mock.responses).toEqual([{ id: 99, result: { decision: "decline" } }]);
    expect(events).toEqual([
      {
        type: "session_init",
        sessionId: "existing-codex-thread",
      },
      {
        type: "permission_request",
        id: "99",
        tool: "command_execution",
        description: "rm -rf /tmp/foo",
      },
      {
        type: "failed",
        code: "usageLimitExceeded",
        message: "Rate limit exceeded (429)",
        retryable: true,
      },
    ]);

    await expect(exec.sendTurn("Fail 2")).rejects.toMatchObject({
      code: "turn_failed",
      message: "Authentication failed",
      retryable: false,
    });
  });

  test("cancel sends turn/interrupt for active turn and rejects both active and queued turns", async () => {
    const interruptCalls: Array<{ threadId: string; turnId: string }> = [];

    const mock = createMockAppServerClient((method, params, { emitNotification }) => {
      if (method === "initialize") return {};
      if (method === "thread/start") return { thread: { id: "thread-cancel" } };
      if (method === "turn/start") {
        queueMicrotask(() => {
          emitNotification({
            method: "turn/started",
            params: { threadId: "thread-cancel", turn: { id: "turn-active-1" } },
          });
        });
        return { turn: { id: "turn-active-1" } };
      }
      if (method === "turn/interrupt") {
        const p = params as { threadId: string; turnId: string };
        interruptCalls.push(p);
        return {};
      }
      throw new Error(`Unexpected RPC method: ${method}`);
    });

    const exec = new CodexHeadlessExecutor({
      threadId: "t-cancel",
      launch: baseLaunch(),
      clientFactory: () => mock.client,
    });

    const p1 = exec.sendTurn("Long running turn").catch((e: unknown) => e);
    const p2 = exec.sendTurn("Queued turn").catch((e: unknown) => e);

    await new Promise((r) => setTimeout(r, 15));
    expect(exec.isRunning()).toBe(true);

    await exec.cancel("user requested");

    const [err1, err2] = await Promise.all([p1, p2]);
    expect(err1).toMatchObject({
      code: "cancelled",
      message: "Turn cancelled: user requested",
    });
    expect(err2).toMatchObject({
      code: "cancelled",
      message: "Turn cancelled: user requested",
    });
    expect(interruptCalls).toEqual([{ threadId: "thread-cancel", turnId: "turn-active-1" }]);
    expect(exec.isRunning()).toBe(false);
  });
});
