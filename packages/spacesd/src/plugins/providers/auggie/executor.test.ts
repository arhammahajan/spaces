import { describe, expect, test } from "bun:test";
import type { HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import { createDefaultPluginRegistry } from "../index";
import {
  AuggieHeadlessError,
  AuggieHeadlessExecutor,
  AuggiePlugin,
  buildAuggieOptions,
  type AuggieClientFactory,
  type AuggieCreateOptions,
  type AuggieSessionNotificationLike,
} from "./index";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["auggie"],
    cwd: "/repo/app",
    env: {},
    unsetEnv: [],
    ...overrides,
  };
}

describe("buildAuggieOptions (@augmentcode/auggie-sdk)", () => {
  test("translates launch spec, model, auth env, indexing, rules, read-only tool exclusions, and extra cliArgs", () => {
    const opts = buildAuggieOptions({
      launch: makeLaunch({
        cwd: "/repo/work",
        argv: [
          "/usr/local/bin/auggie",
          "--model",
          "sonnet4.5",
          "--allow-indexing",
          "--strict-model",
          "--rules",
          ".augment/rules.md",
          "--excluded-tools",
          "web-search,linear",
          "--timeout=60",
        ],
        env: {
          AUGMENT_API_TOKEN: "aug-tok-1",
          AUGMENT_API_URL: "https://api.augmentcode.com",
        },
      }),
      accessLevel: "read-only",
    });

    expect(opts.auggiePath).toBe("/usr/local/bin/auggie");
    expect(opts.workspaceRoot).toBe("/repo/work");
    expect(opts.model).toBe("sonnet4.5");
    expect(opts.apiKey).toBe("aug-tok-1");
    expect(opts.apiUrl).toBe("https://api.augmentcode.com");
    expect(opts.allowIndexing).toBe(true);
    expect(opts.strictModel).toBe(true);
    expect(opts.rules).toEqual([".augment/rules.md"]);
    expect(opts.excludedTools).toContain("web-search");
    expect(opts.excludedTools).toContain("linear");
    expect(opts.excludedTools).toContain("save-file");
    expect(opts.excludedTools).toContain("launch-process");
    expect(opts.cliArgs).toEqual(["--timeout=60"]);
  });
});

describe("AuggiePlugin & registry integration", () => {
  test("is registered in createDefaultPluginRegistry and starts AuggieHeadlessExecutor", () => {
    const registry = createDefaultPluginRegistry();
    const plugin = registry.get("auggie");
    expect(plugin).toBeInstanceOf(AuggiePlugin);
    expect(registry.get("augment")?.spec.id).toBe("auggie");
    expect(registry.get("augmentcode")?.spec.id).toBe("auggie");

    const session = plugin!.startHeadless({
      threadId: "t-auggie",
      cwd: "/repo/app",
      model: "sonnet4.5",
    });
    expect(session).toBeInstanceOf(AuggieHeadlessExecutor);
    expect(session.agent).toBe("auggie");
  });

  test("honors headlessFactory override", () => {
    let seenCwd = "";
    const fakeSession = {
      agent: "auggie",
      threadId: "t-auggie-custom",
      getSessionId: () => "aug-custom",
      isRunning: () => false,
      sendTurn: async () => ({ replyPreview: "ok" }),
      cancel: async () => {},
      stopAndFlush: async () => ({ sessionId: "aug-custom" }),
    };
    const plugin = new AuggiePlugin({
      headlessFactory: (_req, launch) => {
        seenCwd = launch.cwd;
        return fakeSession;
      },
    });
    const session = plugin.startHeadless({ threadId: "t-auggie-custom", cwd: "/repo/custom" });
    expect(session).toBe(fakeSession);
    expect(seenCwd).toBe("/repo/custom");
  });
});

describe("AuggieHeadlessExecutor (@augmentcode/auggie-sdk)", () => {
  test("streams ACP session updates (text_delta, tool_use, tool_result) across serialized turns and closes cleanly", async () => {
    let seenOptions: AuggieCreateOptions | undefined;
    const promptsSeen: string[] = [];
    let closed = false;
    let updateListener: ((n: AuggieSessionNotificationLike) => void) | undefined;

    const clientFactory: AuggieClientFactory = (opts) => {
      seenOptions = opts;
      return {
        onSessionUpdate(cb) {
          updateListener = cb;
        },
        async prompt(message: string) {
          promptsSeen.push(message);
          const idx = promptsSeen.length;
          if (idx === 1) {
            updateListener?.({
              sessionId: "auggie-sess-1",
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "tc-1",
                title: "view",
                rawInput: { path: "README.md" },
              },
            });
            updateListener?.({
              sessionId: "auggie-sess-1",
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "tc-1",
                status: "completed",
                rawOutput: "# Spaces",
              },
            });
            updateListener?.({
              sessionId: "auggie-sess-1",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "First " },
              },
            });
            updateListener?.({
              sessionId: "auggie-sess-1",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Auggie reply." },
              },
            });
            return "First Auggie reply.";
          }
          return "Second Auggie reply.";
        },
        async cancel() {},
        async close() {
          closed = true;
        },
      };
    };

    const exec = new AuggieHeadlessExecutor({
      threadId: "t-aug-1",
      launch: makeLaunch({ cwd: "/repo/app" }),
      model: "sonnet4.5",
      clientFactory,
    });

    const events1: HeadlessTurnEvent[] = [];
    const events2: HeadlessTurnEvent[] = [];

    const [res1, res2] = await Promise.all([
      exec.sendTurn("Inspect README", (ev) => events1.push(ev)),
      exec.sendTurn("Summarize", (ev) => events2.push(ev)),
    ]);

    expect(seenOptions?.model).toBe("sonnet4.5");
    expect(promptsSeen).toEqual(["Inspect README", "Summarize"]);
    expect(exec.getSessionId()).toBe("auggie-sess-1");
    expect(res1.replyPreview).toBe("First Auggie reply.");
    expect(res2.replyPreview).toBe("Second Auggie reply.");
    expect(events1.map((e) => e.type)).toEqual([
      "session_init",
      "tool_use",
      "tool_result",
      "text_delta",
      "text_delta",
      "completed",
    ]);
    expect(events2.map((e) => e.type)).toEqual(["text_delta", "completed"]);

    const flushed = await exec.stopAndFlush();
    expect(closed).toBe(true);
    expect(flushed.sessionId).toBe("auggie-sess-1");

    await expect(exec.sendTurn("After stop")).rejects.toMatchObject({
      name: "AuggieHeadlessError",
      code: "session_stopped",
    });
  });

  test("maps prompt errors with retryability", async () => {
    let idx = 0;
    const exec = new AuggieHeadlessExecutor({
      threadId: "t-aug-err",
      launch: makeLaunch(),
      clientFactory: () => ({
        onSessionUpdate() {},
        async prompt() {
          idx += 1;
          if (idx === 1) throw new Error("429 Too Many Requests");
          throw new Error("Invalid session credentials");
        },
        async cancel() {},
        async close() {},
      }),
    });

    const events: HeadlessTurnEvent[] = [];
    await expect(exec.sendTurn("Fail 1", (e) => events.push(e))).rejects.toMatchObject({
      name: "AuggieHeadlessError",
      code: "auggie_error",
      retryable: true,
    });
    expect(events).toEqual([
      {
        type: "failed",
        code: "auggie_error",
        message: "429 Too Many Requests",
        retryable: true,
      },
    ]);

    await expect(exec.sendTurn("Fail 2")).rejects.toMatchObject({
      name: "AuggieHeadlessError",
      code: "auggie_error",
      retryable: false,
    });
  });

  test("cancel() calls client.cancel() and rejects active and queued turns", async () => {
    let cancelCalled = false;
    let releasePrompt: (() => void) | undefined;

    const exec = new AuggieHeadlessExecutor({
      threadId: "t-aug-cancel",
      launch: makeLaunch(),
      clientFactory: () => ({
        onSessionUpdate() {},
        async prompt() {
          await new Promise<void>((resolve) => {
            releasePrompt = resolve;
          });
          return "";
        },
        async cancel() {
          cancelCalled = true;
          releasePrompt?.();
        },
        async close() {},
      }),
    });

    const p1 = exec.sendTurn("Long turn").catch((e: unknown) => e);
    const p2 = exec.sendTurn("Queued turn").catch((e: unknown) => e);

    await new Promise((r) => setTimeout(r, 15));
    expect(exec.isRunning()).toBe(true);

    await exec.cancel("user requested");

    const [err1, err2] = await Promise.all([p1, p2]);
    expect(cancelCalled).toBe(true);
    expect(err1).toBeInstanceOf(AuggieHeadlessError);
    expect(err1).toMatchObject({
      code: "cancelled",
      message: "Turn cancelled: user requested",
    });
    expect(err2).toBeInstanceOf(AuggieHeadlessError);
    expect(err2).toMatchObject({
      code: "cancelled",
      message: "Turn cancelled: user requested",
    });
    expect(exec.isRunning()).toBe(false);
  });
});
