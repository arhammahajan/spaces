import { describe, expect, test } from "bun:test";
import type { Event as KiloEvent } from "@kilocode/sdk/v2";
import type { HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import { KiloPlugin } from "./index";
import {
  KiloHeadlessError,
  KiloHeadlessExecutor,
  buildKiloSdkConfig,
  type KiloSdkInstanceLike,
} from "./executor";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["/home/user/.kilo/bin/kilo"],
    cwd: "/repo/project",
    env: { XDG_DATA_HOME: "/tmp/kilo-data" },
    unsetEnv: ["REMOVED_VAR"],
    ...overrides,
  };
}

function mockKiloInstance(opts: {
  sessionId?: string;
  turns: KiloEvent[][];
  onCreate?: (params: unknown) => void;
  onGet?: (params: unknown) => void;
  onPrompt?: (params: unknown) => void;
  onAbort?: (params: unknown) => void;
  onClose?: () => void;
}): KiloSdkInstanceLike {
  let turnIdx = 0;
  const sessionId = opts.sessionId ?? "kilo-sess-1";
  return {
    client: {
      session: {
        create: async (params) => {
          opts.onCreate?.(params);
          return { data: { id: sessionId } };
        },
        get: async (params) => {
          opts.onGet?.(params);
          return { data: { id: params.sessionID } };
        },
        promptAsync: async (params) => {
          opts.onPrompt?.(params);
          return {};
        },
        abort: async (params) => {
          opts.onAbort?.(params);
        },
      },
      event: {
        subscribe: async () => {
          const events = opts.turns[turnIdx++] ?? [];
          return {
            stream: {
              async *[Symbol.asyncIterator]() {
                for (const ev of events) {
                  yield ev;
                }
              },
            },
          };
        },
      },
    },
    server: {
      url: "http://127.0.0.1:4096",
      close: () => {
        opts.onClose?.();
      },
    },
  };
}

describe("buildKiloSdkConfig", () => {
  test("translates launch spec, env, accessLevel permissions, model/variant, and agent", () => {
    const readOnly = buildKiloSdkConfig({
      launch: makeLaunch({
        argv: ["kilo", "--model", "anthropic/claude-sonnet-4", "--agent", "code", "--effort", "high"],
      }),
      accessLevel: "read-only",
      sessionId: "kilo-s1",
    });

    expect(readOnly.cwd).toBe("/repo/project");
    expect(readOnly.sessionId).toBe("kilo-s1");
    expect(readOnly.agent).toBe("code");
    expect(readOnly.model).toEqual({
      providerID: "anthropic",
      modelID: "claude-sonnet-4",
      variant: "high",
    });
    expect(readOnly.serverConfig.model).toBe("anthropic/claude-sonnet-4");
    expect(readOnly.serverConfig.default_agent).toBe("code");
    expect(readOnly.permission).toEqual([
      { permission: "write", pattern: "*", action: "deny" },
      { permission: "edit", pattern: "*", action: "deny" },
      { permission: "bash", pattern: "*", action: "deny" },
    ]);
    expect(readOnly.env.XDG_DATA_HOME).toBe("/tmp/kilo-data");

    const autoCfg = buildKiloSdkConfig({
      launch: makeLaunch(),
      accessLevel: "auto",
    });
    expect(autoCfg.permission).toEqual([
      { permission: "edit", pattern: "*", action: "allow" },
      { permission: "write", pattern: "*", action: "allow" },
    ]);

    const fullCfg = buildKiloSdkConfig({
      launch: makeLaunch(),
      accessLevel: "full",
    });
    expect(fullCfg.permission).toEqual([{ permission: "*", pattern: "*", action: "allow" }]);

    const autoApproveFallback = buildKiloSdkConfig({
      launch: makeLaunch({ argv: ["kilo", "--yolo"] }),
    });
    expect(autoApproveFallback.permission).toEqual([
      { permission: "*", pattern: "*", action: "allow" },
    ]);
  });
});

describe("KiloPlugin.startHeadless", () => {
  test("returns KiloHeadlessExecutor by default and honors headlessFactory override", async () => {
    const plugin = new KiloPlugin({ homeDir: "/tmp/home", spacesDir: "/tmp/spaces" });
    const session = plugin.startHeadless({
      threadId: "thread-kilo-1",
      cwd: "/repo/project",
      accessLevel: "auto",
      model: "anthropic/claude-sonnet-4",
    });

    expect(session.agent).toBe("kilo");
    expect(session.threadId).toBe("thread-kilo-1");
    expect(session).toBeInstanceOf(KiloHeadlessExecutor);
    expect(session.isRunning()).toBe(false);
    await session.stopAndFlush();

    let factoryCalled = false;
    const customPlugin = new KiloPlugin({
      homeDir: "/tmp/home",
      spacesDir: "/tmp/spaces",
      headlessFactory: (req, launch) => {
        factoryCalled = true;
        return new KiloHeadlessExecutor({
          threadId: req.threadId,
          launch,
          instanceFactory: () => mockKiloInstance({ turns: [] }),
        });
      },
    });
    const customSession = customPlugin.startHeadless({
      threadId: "thread-kilo-2",
      cwd: "/repo/project",
    });
    expect(factoryCalled).toBe(true);
    await customSession.stopAndFlush();
  });
});

describe("KiloHeadlessExecutor", () => {
  test("streams text deltas, tool calls/results, permissions, usage, and completion across turns", async () => {
    let createdCount = 0;
    let serverClosed = false;
    const prompts: unknown[] = [];

    const instance = mockKiloInstance({
      sessionId: "kilo-s-abc",
      onCreate: () => {
        createdCount += 1;
      },
      onPrompt: (p) => prompts.push(p),
      onClose: () => {
        serverClosed = true;
      },
      turns: [
        [
          {
            id: "ev-1",
            type: "message.part.delta",
            properties: {
              sessionID: "kilo-s-abc",
              messageID: "m-1",
              partID: "p-1",
              field: "text",
              delta: "Hello ",
            },
          },
          {
            id: "ev-2",
            type: "message.part.delta",
            properties: {
              sessionID: "kilo-s-abc",
              messageID: "m-1",
              partID: "p-1",
              field: "text",
              delta: "Kilo!",
            },
          },
          {
            id: "ev-3",
            type: "message.part.updated",
            properties: {
              sessionID: "kilo-s-abc",
              time: 1000,
              part: {
                id: "p-tool",
                sessionID: "kilo-s-abc",
                messageID: "m-1",
                type: "tool",
                callID: "call-1",
                tool: "read",
                state: {
                  status: "running",
                  input: { path: "README.md" },
                  time: { start: 1000 },
                },
              },
            },
          },
          {
            id: "ev-4",
            type: "message.part.updated",
            properties: {
              sessionID: "kilo-s-abc",
              time: 1050,
              part: {
                id: "p-tool",
                sessionID: "kilo-s-abc",
                messageID: "m-1",
                type: "tool",
                callID: "call-1",
                tool: "read",
                state: {
                  status: "completed",
                  input: { path: "README.md" },
                  output: "# Spaces",
                  title: "read",
                  metadata: {},
                  time: { start: 1000, end: 1050 },
                },
              },
            },
          },
          {
            id: "ev-5",
            type: "permission.asked",
            properties: {
              id: "perm-1",
              sessionID: "kilo-s-abc",
              permission: "bash",
              patterns: ["git status"],
              metadata: {},
              always: [],
            },
          },
          {
            id: "ev-6",
            type: "message.updated",
            properties: {
              sessionID: "kilo-s-abc",
              info: {
                id: "m-1",
                sessionID: "kilo-s-abc",
                role: "assistant",
                time: { created: 1000, completed: 1100 },
                parentID: "u-1",
                modelID: "claude-sonnet-4",
                providerID: "anthropic",
                mode: "code",
                agent: "code",
                path: { cwd: "/repo/project", root: "/repo/project" },
                cost: 0.012,
                tokens: {
                  input: 120,
                  output: 40,
                  reasoning: 10,
                  cache: { read: 25, write: 5 },
                },
              },
            },
          },
          {
            id: "ev-7",
            type: "session.idle",
            properties: { sessionID: "kilo-s-abc" },
          },
        ],
        [
          {
            id: "ev-8",
            type: "message.part.updated",
            properties: {
              sessionID: "kilo-s-abc",
              time: 2000,
              part: {
                id: "p-2",
                sessionID: "kilo-s-abc",
                messageID: "m-2",
                type: "text",
                text: "Second reply",
              },
            },
          },
          {
            id: "ev-9",
            type: "session.idle",
            properties: { sessionID: "kilo-s-abc" },
          },
        ],
      ],
    });

    const exec = new KiloHeadlessExecutor({
      threadId: "t-1",
      launch: makeLaunch(),
      accessLevel: "auto",
      model: "anthropic/claude-sonnet-4",
      instanceFactory: () => instance,
    });

    const events1: HeadlessTurnEvent[] = [];
    const res1 = await exec.sendTurn("First", (ev) => events1.push(ev));

    expect(createdCount).toBe(1);
    expect(prompts.length).toBe(1);
    expect(res1.sessionId).toBe("kilo-s-abc");
    expect(exec.getSessionId()).toBe("kilo-s-abc");
    expect(res1.model).toBe("anthropic/claude-sonnet-4");
    expect(res1.replyPreview).toBe("Hello Kilo!");
    expect(res1.usage).toEqual({
      input_tokens: 120,
      output_tokens: 40,
      reasoning_tokens: 10,
      cache_read_tokens: 25,
      cache_write_tokens: 5,
      cost_usd: 0.012,
      cost_priced: true,
    });
    expect(events1.map((e) => e.type)).toEqual([
      "session_init",
      "text_delta",
      "text_delta",
      "tool_use",
      "tool_result",
      "permission_request",
      "completed",
    ]);

    const events2: HeadlessTurnEvent[] = [];
    const res2 = await exec.sendTurn("Second", (ev) => events2.push(ev));
    expect(createdCount).toBe(1);
    expect(res2.replyPreview).toBe("Second reply");
    expect(events2.map((e) => e.type)).toEqual(["text_delta", "completed"]);

    const flushed = await exec.stopAndFlush();
    expect(serverClosed).toBe(true);
    expect(flushed.sessionId).toBe("kilo-s-abc");
    expect(flushed.usage?.input_tokens).toBe(120);
  });

  test("resumes existing session and maps session.error to KiloHeadlessError", async () => {
    let getCalledWith: unknown;
    const instance = mockKiloInstance({
      sessionId: "kilo-existing",
      onGet: (p) => {
        getCalledWith = p;
      },
      turns: [
        [
          {
            id: "ev-err",
            type: "session.error",
            properties: {
              sessionID: "kilo-existing",
              error: {
                name: "APIError",
                data: {
                  message: "429 rate limit exceeded",
                  isRetryable: true,
                },
              },
            },
          },
        ],
      ],
    });

    const exec = new KiloHeadlessExecutor({
      threadId: "t-err",
      launch: makeLaunch(),
      sessionId: "kilo-existing",
      instanceFactory: () => instance,
    });

    const events: HeadlessTurnEvent[] = [];
    let caught: unknown;
    try {
      await exec.sendTurn("continue", (ev) => events.push(ev));
    } catch (err) {
      caught = err;
    }

    expect(getCalledWith).toEqual({ sessionID: "kilo-existing", directory: "/repo/project" });
    expect(caught).toBeInstanceOf(KiloHeadlessError);
    expect((caught as KiloHeadlessError).code).toBe("session_error");
    expect((caught as KiloHeadlessError).retryable).toBe(true);
    expect(events.some((e) => e.type === "failed" && e.retryable)).toBe(true);
  });

  test("cancel() aborts active turn and stopAndFlush rejects subsequent turns", async () => {
    let aborted = false;
    let releaseStream!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });

    const instance: KiloSdkInstanceLike = {
      client: {
        session: {
          create: async () => ({ data: { id: "kilo-cancel" } }),
          promptAsync: async () => ({}),
          abort: async () => {
            aborted = true;
          },
        },
        event: {
          subscribe: async (_params, options) => ({
            stream: {
              async *[Symbol.asyncIterator]() {
                options?.signal?.addEventListener("abort", () => releaseStream());
                await gate;
              },
            },
          }),
        },
      },
      server: {
        url: "http://127.0.0.1:4096",
        close: () => {
          releaseStream();
        },
      },
    };

    const exec = new KiloHeadlessExecutor({
      threadId: "t-cancel",
      launch: makeLaunch(),
      instanceFactory: () => instance,
    });

    const turnPromise = exec.sendTurn("long task");
    await new Promise((r) => setTimeout(r, 10));
    expect(exec.isRunning()).toBe(true);
    await exec.cancel("user cancelled");

    await expect(turnPromise).rejects.toThrow("cancelled");
    expect(aborted).toBe(true);
    expect(exec.isRunning()).toBe(false);

    await exec.stopAndFlush();
    await expect(exec.sendTurn("after close")).rejects.toThrow("stopped");
  });
});
