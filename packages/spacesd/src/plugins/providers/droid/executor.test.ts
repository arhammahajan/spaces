import { describe, expect, test } from "bun:test";
import type {
  CreateSessionOptions,
  DroidConfig,
  DroidErrorType,
  DroidStreamEvent,
  ResumeSessionOptions,
} from "@factory/droid-sdk/node";
import type { HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import { DroidPlugin } from "./index";
import {
  DroidHeadlessError,
  DroidHeadlessExecutor,
  buildDroidSdkConfig,
  type DroidConnectedDaemonLike,
  type DroidSdkSessionLike,
} from "./executor";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["droid"],
    cwd: "/repo/project",
    env: { FACTORY_API_KEY: "fk-test-123" },
    unsetEnv: ["REMOVED_VAR"],
    ...overrides,
  };
}

function mockDroidSession(
  id: string,
  turns: DroidStreamEvent[][],
  hooks: {
    modelId?: string;
    onInterrupt?: () => void;
    onClose?: () => void;
  } = {},
): DroidSdkSessionLike {
  let turnIdx = 0;
  return {
    id,
    settings: hooks.modelId ? { modelId: hooks.modelId } : {},
    stream(_prompt, _options) {
      const events = turns[turnIdx++] ?? [];
      return {
        async *[Symbol.asyncIterator]() {
          for (const ev of events) {
            yield ev;
          }
        },
      };
    },
    async interrupt() {
      hooks.onInterrupt?.();
    },
    async close() {
      hooks.onClose?.();
    },
  };
}

describe("buildDroidSdkConfig", () => {
  test("maps access levels, model, effort, env, and custom binary path", () => {
    const readOnly = buildDroidSdkConfig({
      launch: makeLaunch({
        argv: ["/opt/bin/droid-custom", "--model", "claude-sonnet-4-5", "--effort", "high"],
      }),
      accessLevel: "read-only",
      autoRejectPermissionRequests: true,
    });

    expect(readOnly.daemonConfig.execPath).toBe("/opt/bin/droid-custom");
    expect(readOnly.daemonConfig.env?.FACTORY_API_KEY).toBe("fk-test-123");
    expect(readOnly.createOptions.cwd).toBe("/repo/project");
    expect(readOnly.createOptions.modelId).toBe("claude-sonnet-4-5");
    expect(String(readOnly.createOptions.reasoningEffort)).toBe("high");
    expect(String(readOnly.createOptions.interactionMode)).toBe("spec");
    expect(String(readOnly.createOptions.autonomyLevel)).toBe("off");
    expect(readOnly.createOptions.autoRejectPermissionRequests).toBe(true);

    const autoCfg = buildDroidSdkConfig({
      launch: makeLaunch(),
      accessLevel: "auto",
    });
    expect(autoCfg.daemonConfig.execPath).toBeUndefined();
    expect(String(autoCfg.createOptions.interactionMode)).toBe("auto");
    expect(String(autoCfg.createOptions.autonomyLevel)).toBe("medium");

    const fullCfg = buildDroidSdkConfig({
      launch: makeLaunch(),
      accessLevel: "full",
    });
    expect(String(fullCfg.createOptions.interactionMode)).toBe("auto");
    expect(String(fullCfg.createOptions.autonomyLevel)).toBe("high");

    const defaultCfg = buildDroidSdkConfig({
      launch: makeLaunch({ argv: ["droid", "--auto", "high"] }),
      accessLevel: "default",
    });
    expect(String(defaultCfg.createOptions.interactionMode)).toBe("auto");
    expect(String(defaultCfg.createOptions.autonomyLevel)).toBe("off");
  });
});

describe("DroidPlugin.startHeadless", () => {
  test("returns a DroidHeadlessExecutor by default", async () => {
    const plugin = new DroidPlugin({ homeDir: "/tmp/home", spacesDir: "/tmp/spaces" });
    const session = plugin.startHeadless({
      threadId: "thread-droid-1",
      cwd: "/repo/project",
      accessLevel: "auto",
      model: "claude-sonnet-4-5",
    });

    expect(session.agent).toBe("droid");
    expect(session.threadId).toBe("thread-droid-1");
    expect(session).toBeInstanceOf(DroidHeadlessExecutor);
    expect(session.isRunning()).toBe(false);
    await session.stopAndFlush();
  });

  test("honors custom headlessFactory override", async () => {
    const observed: { cwd?: string } = {};
    const plugin = new DroidPlugin({
      homeDir: "/tmp/home",
      spacesDir: "/tmp/spaces",
      headlessFactory: (req, launch) => {
        observed.cwd = launch.cwd;
        return new DroidHeadlessExecutor({
          threadId: req.threadId,
          launch,
          daemonFactory: () => ({
            sessions: {
              create: async () => mockDroidSession("ds-1", []),
              resume: async () => mockDroidSession("ds-1", []),
            },
          }),
        });
      },
    });

    const session = plugin.startHeadless({
      threadId: "thread-droid-2",
      cwd: "/repo/project",
    });
    expect(observed.cwd).toBe("/repo/project");
    await session.stopAndFlush();
  });
});

describe("DroidHeadlessExecutor", () => {
  test("creates session once, streams deltas/tools/usage across turns, and disconnects on stopAndFlush", async () => {
    let createCalls = 0;
    let sessionClosed = false;
    let daemonDisconnected = false;
    let capturedCreateOpts: CreateSessionOptions | undefined;
    let capturedDaemonCfg: DroidConfig | undefined;

    const session = mockDroidSession(
      "droid-sess-1",
      [
        [
          {
            type: "assistant_text_delta",
            messageId: "m-1",
            blockIndex: 0,
            text: "Hello ",
          },
          {
            type: "assistant_text_delta",
            messageId: "m-1",
            blockIndex: 0,
            text: "Droid!",
          },
          {
            type: "tool_call",
            name: "Read",
            toolUseId: "tu-1",
            input: { file_path: "README.md" },
          },
          {
            type: "tool_result",
            toolUseId: "tu-1",
            toolName: "Read",
            content: "# Spaces",
            isError: false,
          },
          {
            type: "result",
            subtype: "success",
            success: true,
            interrupted: false,
            error: null,
            sessionId: "droid-sess-1",
            durationMs: 140,
            text: "Hello Droid!",
            turnCount: 1,
            messages: [],
            tokenUsage: {
              inputTokens: 100,
              outputTokens: 40,
              thinkingTokens: 15,
              cacheReadTokens: 20,
              cacheCreationTokens: 5,
            },
          },
        ],
        [
          {
            type: "result",
            subtype: "success",
            success: true,
            interrupted: false,
            error: null,
            sessionId: "droid-sess-1",
            durationMs: 70,
            text: "Second turn reply",
            turnCount: 2,
            messages: [],
            tokenUsage: {
              inputTokens: 50,
              outputTokens: 25,
              thinkingTokens: 0,
              cacheReadTokens: 10,
              cacheCreationTokens: 0,
            },
          },
        ],
      ],
      {
        modelId: "claude-sonnet-4-5",
        onClose: () => {
          sessionClosed = true;
        },
      },
    );

    const daemon: DroidConnectedDaemonLike = {
      sessions: {
        create: async (opts) => {
          createCalls += 1;
          capturedCreateOpts = opts;
          return session;
        },
        resume: async () => {
          throw new Error("should not resume");
        },
      },
      disconnect: () => {
        daemonDisconnected = true;
      },
    };

    const exec = new DroidHeadlessExecutor({
      threadId: "t-1",
      launch: makeLaunch(),
      accessLevel: "auto",
      daemonFactory: (cfg) => {
        capturedDaemonCfg = cfg;
        return daemon;
      },
    });

    const events1: HeadlessTurnEvent[] = [];
    const res1 = await exec.sendTurn("First prompt", (ev) => events1.push(ev));

    expect(createCalls).toBe(1);
    expect(capturedDaemonCfg?.env?.FACTORY_API_KEY).toBe("fk-test-123");
    expect(capturedCreateOpts?.cwd).toBe("/repo/project");
    expect(res1.sessionId).toBe("droid-sess-1");
    expect(exec.getSessionId()).toBe("droid-sess-1");
    expect(res1.model).toBe("claude-sonnet-4-5");
    expect(res1.replyPreview).toBe("Hello Droid!");
    expect(res1.usage).toEqual({
      input_tokens: 100,
      output_tokens: 40,
      reasoning_tokens: 15,
      cache_read_tokens: 20,
      cache_write_tokens: 5,
      cost_usd: 0,
      cost_priced: false,
    });
    expect(events1.map((e) => e.type)).toEqual([
      "session_init",
      "text_delta",
      "text_delta",
      "tool_use",
      "tool_result",
      "completed",
    ]);

    const events2: HeadlessTurnEvent[] = [];
    const res2 = await exec.sendTurn("Second prompt", (ev) => events2.push(ev));
    expect(createCalls).toBe(1);
    expect(res2.replyPreview).toBe("Second turn reply");
    expect(events2.map((e) => e.type)).toEqual(["text_delta", "completed"]);

    const flushed = await exec.stopAndFlush();
    expect(sessionClosed).toBe(true);
    expect(daemonDisconnected).toBe(true);
    expect(flushed.sessionId).toBe("droid-sess-1");
    expect(flushed.usage?.input_tokens).toBe(150);
    expect(flushed.usage?.output_tokens).toBe(65);
    expect(flushed.usage?.reasoning_tokens).toBe(15);
  });

  test("resumes existing session and maps error_during_execution results", async () => {
    let resumedId: string | undefined;
    let resumedOpts: ResumeSessionOptions | undefined;

    const session = mockDroidSession("droid-existing", [
      [
        {
          type: "result",
          subtype: "error_during_execution",
          success: false,
          interrupted: false,
          sessionId: "droid-existing",
          durationMs: 30,
          text: "",
          turnCount: 1,
          messages: [],
          tokenUsage: null,
          error: {
            type: "error",
            message: "429 rate limit exceeded",
            errorType: "rate_limit" as DroidErrorType,
            timestamp: new Date().toISOString(),
          },
        },
      ],
    ]);

    const exec = new DroidHeadlessExecutor({
      threadId: "t-resume",
      launch: makeLaunch(),
      sessionId: "droid-existing",
      daemonFactory: () => ({
        sessions: {
          create: async () => {
            throw new Error("should not create");
          },
          resume: async (id, opts) => {
            resumedId = id;
            resumedOpts = opts;
            return session;
          },
        },
      }),
    });

    const events: HeadlessTurnEvent[] = [];
    let caught: unknown;
    try {
      await exec.sendTurn("continue", (ev) => events.push(ev));
    } catch (err) {
      caught = err;
    }

    expect(resumedId).toBe("droid-existing");
    expect(resumedOpts).toBeDefined();
    expect(caught).toBeInstanceOf(DroidHeadlessError);
    expect((caught as DroidHeadlessError).code).toBe("error_during_execution");
    expect((caught as DroidHeadlessError).retryable).toBe(true);
    expect(events.some((e) => e.type === "failed" && e.retryable)).toBe(true);
  });

  test("cancel() interrupts active turn and stopAndFlush rejects subsequent turns", async () => {
    let interrupted = false;
    let releaseStream!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });

    const session: DroidSdkSessionLike = {
      id: "droid-cancel",
      stream(_prompt, options) {
        return {
          async *[Symbol.asyncIterator]() {
            options.abortSignal?.addEventListener("abort", () => releaseStream());
            await gate;
          },
        };
      },
      async interrupt() {
        interrupted = true;
      },
      async close() {
        releaseStream();
      },
    };

    const exec = new DroidHeadlessExecutor({
      threadId: "t-cancel",
      launch: makeLaunch(),
      daemonFactory: () => ({
        sessions: {
          create: async () => session,
          resume: async () => session,
        },
      }),
    });

    const turnPromise = exec.sendTurn("long work");
    await new Promise((r) => setTimeout(r, 10));
    expect(exec.isRunning()).toBe(true);
    await exec.cancel("user aborted");

    await expect(turnPromise).rejects.toThrow("cancelled");
    expect(interrupted).toBe(true);
    expect(exec.isRunning()).toBe(false);

    await exec.stopAndFlush();
    await expect(exec.sendTurn("after close")).rejects.toThrow("stopped");
  });
});
