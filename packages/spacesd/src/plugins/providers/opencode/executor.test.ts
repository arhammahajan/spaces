import { describe, expect, test } from "bun:test";
import type { OpenCodeEvent } from "@opencode/client";
import type { HeadlessSession, HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import {
  buildOpenCodeBasicAuthHeader,
  buildOpenCodeSdkConfig,
  buildOpenCodeServerEnv,
  createOpenCodeClientHost,
  OpenCodeHeadlessError,
  OpenCodeHeadlessExecutor,
  type OpenCodeClientLike,
  type OpenCodeHostFactory,
  type OpenCodeResolvedConfig,
  type OpenCodeSdkHostLike,
  type OpenCodeSessionInfoLike,
} from "./executor";
import { OpenCodePlugin } from "./index";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["opencode"],
    env: {},
    unsetEnv: [],
    cwd: "/tmp/opencode-sdk-test",
    ...overrides,
  };
}

interface MockOpenCodeHostController {
  host: OpenCodeSdkHostLike;
  createdInputs: unknown[];
  resumedIds: string[];
  prompts: Array<{ sessionID: string; text: string }>;
  interruptCount: () => number;
  closeCount: () => number;
}

function makeMockHost(opts: {
  sessionId?: string;
  existingSession?: OpenCodeSessionInfoLike;
  model?: { providerID: string; id: string };
  onPrompt: (
    input: { sessionID: string; text: string },
    pushEvent: (event: OpenCodeEvent) => void,
    signal?: AbortSignal,
  ) => Promise<void> | void;
}): MockOpenCodeHostController {
  const createdInputs: unknown[] = [];
  const resumedIds: string[] = [];
  const prompts: Array<{ sessionID: string; text: string }> = [];
  let interrupts = 0;
  let closes = 0;

  type Subscriber = {
    queue: OpenCodeEvent[];
    notify: (() => void) | null;
    closed: boolean;
    signal?: AbortSignal;
  };
  const subscribers = new Set<Subscriber>();

  const pushEvent = (event: OpenCodeEvent) => {
    for (const sub of subscribers) {
      if (sub.closed) continue;
      sub.queue.push(event);
      if (sub.notify) {
        const fn = sub.notify;
        sub.notify = null;
        fn();
      }
    }
  };

  const host: OpenCodeSdkHostLike = {
    sessions: {
      async create(input) {
        createdInputs.push(input);
        return {
          id: input?.id || opts.sessionId || "oc-sess-1",
          ...(opts.model ? { model: opts.model } : {}),
        };
      },
      async get(input) {
        resumedIds.push(input.sessionID);
        if (opts.existingSession && opts.existingSession.id === input.sessionID) {
          return opts.existingSession;
        }
        throw new Error(`Session not found: ${input.sessionID}`);
      },
      async switchModel() {},
      async prompt(input) {
        prompts.push(input);
        const activeSub = [...subscribers][subscribers.size - 1];
        await opts.onPrompt(input, pushEvent, activeSub?.signal);
      },
      async interrupt() {
        interrupts += 1;
      },
    },
    events: {
      subscribe(subscribeOpts) {
        const sub: Subscriber = {
          queue: [],
          notify: null,
          closed: false,
          signal: subscribeOpts?.signal,
        };
        subscribers.add(sub);

        const closeSub = () => {
          sub.closed = true;
          subscribers.delete(sub);
          if (sub.notify) {
            const fn = sub.notify;
            sub.notify = null;
            fn();
          }
        };

        if (subscribeOpts?.signal) {
          if (subscribeOpts.signal.aborted) {
            closeSub();
          } else {
            subscribeOpts.signal.addEventListener("abort", closeSub, { once: true });
          }
        }

        const iter: AsyncIterator<OpenCodeEvent> = {
          async next() {
            while (sub.queue.length === 0) {
              if (sub.closed) {
                return { value: undefined, done: true };
              }
              await new Promise<void>((resolve) => {
                sub.notify = resolve;
              });
            }
            const value = sub.queue.shift()!;
            return { value, done: false };
          },
          async return() {
            closeSub();
            return { value: undefined, done: true };
          },
        };

        return {
          [Symbol.asyncIterator]: () => iter,
        };
      },
    },
    async close() {
      closes += 1;
      for (const sub of [...subscribers]) {
        sub.closed = true;
        if (sub.notify) {
          const fn = sub.notify;
          sub.notify = null;
          fn();
        }
      }
      subscribers.clear();
    },
  };

  return {
    host,
    createdInputs,
    resumedIds,
    prompts,
    interruptCount: () => interrupts,
    closeCount: () => closes,
  };
}

describe("buildOpenCodeSdkConfig (@opencode/client)", () => {
  test("builds UTF-8 Basic auth header, server env, and adapts @opencode/client", async () => {
    expect(buildOpenCodeBasicAuthHeader("secret-pw")).toBe(
      `Basic ${Buffer.from("opencode:secret-pw", "utf8").toString("base64")}`,
    );

    const serverEnv = buildOpenCodeServerEnv(
      { OPENCODE_SERVER_PASSWORD: "old-1x-password", OTHER: "1" },
      "fresh-2x-password",
    );
    expect(serverEnv.OPENCODE_PASSWORD).toBe("fresh-2x-password");
    expect(serverEnv.OPENCODE_SERVER_PASSWORD).toBeUndefined();
    expect(serverEnv.OTHER).toBe("1");

    let createdDir: string | undefined;
    let closed = false;
    const mockClient: OpenCodeClientLike = {
      session: {
        create: async (input) => {
          createdDir = input?.location?.directory;
          return { id: "oc-client-1" };
        },
        prompt: async () => {},
      },
      event: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {},
        }),
      },
    };
    const adapted = createOpenCodeClientHost(mockClient, async () => {
      closed = true;
    });
    const info = await adapted.sessions.create({ location: { directory: "/repo" } });
    expect(info.id).toBe("oc-client-1");
    expect(createdDir).toBe("/repo");
    await adapted.close();
    expect(closed).toBe(true);
  });
  test("translates launch spec, env/unsetEnv, accessLevel permissions, model/effort, and CLI flags", () => {
    const prevDrop = process.env.SPACES_OPENCODE_DROP_TEST;
    process.env.SPACES_OPENCODE_DROP_TEST = "remove-me";
    try {
      const launch = makeLaunch({
        argv: [
          "opencode",
          "--standalone",
          "--agent",
          "build",
          "--model",
          "anthropic/claude-haiku-4-5",
          "--session",
          "sess-from-argv",
        ],
        env: { XDG_DATA_HOME: "/home/u/.spaces/profiles/opencode/work", CUSTOM_OC: "1" },
        unsetEnv: ["SPACES_OPENCODE_DROP_TEST"],
        cwd: "/work/repo",
      });

      const cfg = buildOpenCodeSdkConfig({
        launch,
        sessionId: "oc-sess-override",
        accessLevel: "read-only",
        model: "anthropic/claude-sonnet-4-5",
        effort: "high",
      });

      expect(cfg.cwd).toBe("/work/repo");
      expect(cfg.sessionId).toBe("oc-sess-override");
      expect(cfg.agent).toBe("build");
      expect(cfg.model).toEqual({
        providerID: "anthropic",
        id: "claude-sonnet-4-5",
        variant: "high",
      });
      expect(cfg.permissions).toEqual([
        { action: "write", resource: "*", effect: "deny" },
        { action: "edit", resource: "*", effect: "deny" },
        { action: "bash", resource: "*", effect: "deny" },
      ]);
      expect(cfg.env.CUSTOM_OC).toBe("1");
      expect(cfg.env.SPACES_OPENCODE_DROP_TEST).toBeUndefined();
    } finally {
      if (prevDrop === undefined) {
        delete process.env.SPACES_OPENCODE_DROP_TEST;
      } else {
        process.env.SPACES_OPENCODE_DROP_TEST = prevDrop;
      }
    }
  });

  test("maps auto, full, and --auto-approve fallback permissions", () => {
    const fullCfg = buildOpenCodeSdkConfig({
      launch: makeLaunch(),
      accessLevel: "full",
    });
    expect(fullCfg.permissions).toEqual([{ action: "*", resource: "*", effect: "allow" }]);

    const autoFromArgv = buildOpenCodeSdkConfig({
      launch: makeLaunch({ argv: ["opencode", "--auto-approve"] }),
    });
    expect(autoFromArgv.permissions).toEqual([
      { action: "edit", resource: "*", effect: "allow" },
      { action: "write", resource: "*", effect: "allow" },
    ]);
  });
});

describe("OpenCodePlugin.startHeadless", () => {
  test("returns OpenCodeHeadlessExecutor by default and delegates to headlessFactory when configured", () => {
    const bare = new OpenCodePlugin();
    const defaultSession = bare.startHeadless({
      threadId: "t-oc-1",
      cwd: "/tmp/repo",
      sessionId: "oc-1",
      model: "anthropic/claude-sonnet-4-5",
      effort: "medium",
    });
    expect(defaultSession).toBeInstanceOf(OpenCodeHeadlessExecutor);
    expect(defaultSession.agent).toBe("opencode");
    expect(defaultSession.threadId).toBe("t-oc-1");
    expect(defaultSession.getSessionId()).toBe("oc-1");

    const calls: Array<{ threadId: string; cwd: string }> = [];
    const fakeSession: HeadlessSession = {
      agent: "opencode",
      threadId: "t-custom",
      getSessionId: () => "custom-oc",
      isRunning: () => false,
      sendTurn: async () => ({ sessionId: "custom-oc" }),
      cancel: async () => {},
      stopAndFlush: async () => ({ sessionId: "custom-oc" }),
    };
    const wired = new OpenCodePlugin({
      headlessFactory: (req, launch) => {
        calls.push({ threadId: req.threadId, cwd: launch.cwd });
        return fakeSession;
      },
    });
    expect(wired.startHeadless({ threadId: "t-custom", cwd: "/tmp/work" })).toBe(fakeSession);
    expect(calls).toEqual([{ threadId: "t-custom", cwd: "/tmp/work" }]);
  });
});

describe("OpenCodeHeadlessExecutor (@opencode/sdk)", () => {
  test("streams text deltas, tool calls/results, permissions, usage deltas, and completion across turns", async () => {
    const seenConfigs: OpenCodeResolvedConfig[] = [];
    let turnNum = 0;

    const mock = makeMockHost({
      sessionId: "oc-sess-42",
      model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
      onPrompt: (input, push) => {
        turnNum += 1;
        const sid = input.sessionID;
        queueMicrotask(() => {
          if (turnNum === 1) {
            push({ type: "session.execution.started", data: { sessionID: sid } } as any);
            push({
              type: "session.text.delta",
              data: { sessionID: sid, assistantMessageID: "m1", ordinal: 0, delta: "Reviewing " },
            } as any);
            push({
              type: "session.text.delta",
              data: { sessionID: sid, assistantMessageID: "m1", ordinal: 0, delta: "diff..." },
            } as any);
            push({
              type: "session.tool.input.started",
              data: { sessionID: sid, assistantMessageID: "m1", id: "tool-1", name: "read" },
            } as any);
            push({
              type: "session.tool.called",
              data: {
                sessionID: sid,
                assistantMessageID: "m1",
                id: "tool-1",
                input: { path: "src/index.ts" },
                executed: true,
              },
            } as any);
            push({
              type: "permission.asked",
              data: {
                id: "perm-1",
                sessionID: sid,
                action: "bash",
                resources: ["git status"],
                message: "Run git status",
              },
            } as any);
            push({
              type: "session.tool.success",
              data: {
                sessionID: sid,
                assistantMessageID: "m1",
                id: "tool-1",
                content: [{ type: "text", text: "export * from './app'" }],
              },
            } as any);
            push({
              type: "session.usage.updated",
              data: {
                sessionID: sid,
                cost: 0.004,
                tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 25, write: 5 } },
              },
            } as any);
            push({ type: "session.execution.succeeded", data: { sessionID: sid } } as any);
          } else {
            push({ type: "session.execution.started", data: { sessionID: sid } } as any);
            push({
              type: "session.text.ended",
              data: { sessionID: sid, assistantMessageID: "m2", ordinal: 0, text: "All clear." },
            } as any);
            push({
              type: "session.usage.updated",
              data: {
                sessionID: sid,
                cost: 0.007,
                tokens: { input: 160, output: 65, reasoning: 15, cache: { read: 35, write: 5 } },
              },
            } as any);
            push({ type: "session.execution.succeeded", data: { sessionID: sid } } as any);
          }
        });
      },
    });

    const factory: OpenCodeHostFactory = (cfg) => {
      seenConfigs.push(cfg);
      return mock.host;
    };

    const exec = new OpenCodeHeadlessExecutor({
      threadId: "t-oc-stream",
      launch: makeLaunch({ cwd: "/work/app" }),
      accessLevel: "auto",
      hostFactory: factory,
    });

    const events1: HeadlessTurnEvent[] = [];
    const events2: HeadlessTurnEvent[] = [];

    const [res1, res2] = await Promise.all([
      exec.sendTurn("Review diff", (ev) => events1.push(ev)),
      exec.sendTurn("Follow up", (ev) => events2.push(ev)),
    ]);

    expect(seenConfigs).toHaveLength(1);
    expect(mock.createdInputs).toHaveLength(1);
    expect(mock.prompts).toEqual([
      { sessionID: "oc-sess-42", text: "Review diff" },
      { sessionID: "oc-sess-42", text: "Follow up" },
    ]);

    expect(res1).toEqual({
      sessionId: "oc-sess-42",
      replyPreview: "Reviewing diff...",
      model: "anthropic/claude-sonnet-4-5",
      usage: {
        input_tokens: 100,
        output_tokens: 40,
        reasoning_tokens: 10,
        cache_read_tokens: 25,
        cache_write_tokens: 5,
        cost_usd: 0.004,
        cost_priced: true,
      },
    });

    expect(events1).toEqual([
      { type: "session_init", sessionId: "oc-sess-42", model: "anthropic/claude-sonnet-4-5" },
      { type: "text_delta", text: "Reviewing " },
      { type: "text_delta", text: "diff..." },
      { type: "tool_use", id: "tool-1", name: "read", input: { path: "src/index.ts" } },
      { type: "permission_request", id: "perm-1", tool: "bash", description: "Run git status" },
      { type: "tool_result", id: "tool-1", output: "export * from './app'", isError: false },
      { type: "completed", ...res1 },
    ]);

    expect(res2.replyPreview).toBe("All clear.");
    expect(res2.usage).toEqual({
      input_tokens: 60,
      output_tokens: 25,
      reasoning_tokens: 5,
      cache_read_tokens: 10,
      cache_write_tokens: 0,
      cost_usd: expect.closeTo(0.003, 6),
      cost_priced: true,
    });
    expect(events2.some((e) => e.type === "session_init")).toBe(false);

    const flushed = await exec.stopAndFlush();
    expect(mock.closeCount()).toBe(1);
    expect(flushed).toEqual({
      sessionId: "oc-sess-42",
      usage: {
        input_tokens: 160,
        output_tokens: 65,
        reasoning_tokens: 15,
        cache_read_tokens: 35,
        cache_write_tokens: 5,
        cost_usd: 0.007,
        cost_priced: true,
      },
    });

    await expect(exec.sendTurn("After stop")).rejects.toMatchObject({
      name: "OpenCodeHeadlessError",
      code: "session_stopped",
    });
  });

  test("resumes an existing session and maps session.execution.failed errors", async () => {
    const mock = makeMockHost({
      existingSession: {
        id: "oc-existing-9",
        model: { providerID: "openai", id: "gpt-5" },
      },
      onPrompt: (input, push) => {
        queueMicrotask(() => {
          push({
            type: "session.execution.failed",
            data: {
              sessionID: input.sessionID,
              error: {
                type: "rate_limit",
                message: "429 too many requests",
                status: 429,
                retryAfterMs: 1000,
              },
            },
          } as any);
        });
      },
    });

    const exec = new OpenCodeHeadlessExecutor({
      threadId: "t-oc-err",
      launch: makeLaunch(),
      sessionId: "oc-existing-9",
      hostFactory: () => mock.host,
    });

    const events: HeadlessTurnEvent[] = [];
    let caught: unknown;
    try {
      await exec.sendTurn("Fail turn", (ev) => events.push(ev));
    } catch (err) {
      caught = err;
    }

    expect(mock.resumedIds).toEqual(["oc-existing-9"]);
    expect(mock.createdInputs).toHaveLength(0);
    expect(caught).toBeInstanceOf(OpenCodeHeadlessError);
    expect((caught as OpenCodeHeadlessError).code).toBe("rate_limit");
    expect((caught as OpenCodeHeadlessError).retryable).toBe(true);
    expect(events.filter((e) => e.type === "failed")).toEqual([
      {
        type: "failed",
        code: "rate_limit",
        message: "429 too many requests",
        retryable: true,
      },
    ]);
  });

  test("cancel() interrupts active turn and rejects queued turns", async () => {
    const mock = makeMockHost({
      sessionId: "oc-cancel-1",
      onPrompt: () => {
        // Leave execution open until cancelled.
      },
    });

    const exec = new OpenCodeHeadlessExecutor({
      threadId: "t-oc-cancel",
      launch: makeLaunch(),
      hostFactory: () => mock.host,
    });

    const events1: HeadlessTurnEvent[] = [];
    const p1 = exec.sendTurn("Long task", (ev) => events1.push(ev));
    const p2 = exec.sendTurn("Queued task");

    await Bun.sleep(10);
    expect(exec.isRunning()).toBe(true);

    await exec.cancel("user interrupted");

    await expect(p1).rejects.toMatchObject({
      name: "OpenCodeHeadlessError",
      code: "cancelled",
      retryable: false,
    });
    await expect(p2).rejects.toMatchObject({
      name: "OpenCodeHeadlessError",
      code: "cancelled",
      retryable: false,
    });
    expect(mock.interruptCount()).toBe(1);
    expect(exec.isRunning()).toBe(false);
    expect(events1.some((e) => e.type === "failed" && e.code === "cancelled")).toBe(true);
  });
});
