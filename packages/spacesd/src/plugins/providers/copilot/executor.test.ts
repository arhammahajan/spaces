import { describe, expect, test } from "bun:test";
import type {
  AssistantMessageEvent,
  CreateSessionOptions,
  MessageOptions,
  SessionEvent,
  SessionEventHandler,
} from "@microsoft/copilot-sdk";
import type { HeadlessSession, HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import {
  buildCopilotSdkConfig,
  CopilotHeadlessError,
  CopilotHeadlessExecutor,
  type CopilotClientFactory,
  type CopilotResolvedConfig,
  type CopilotSdkClientLike,
  type CopilotSdkSessionLike,
} from "./executor";
import { CopilotPlugin } from "./index";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["copilot"],
    env: {},
    unsetEnv: [],
    cwd: "/tmp/copilot-sdk-test",
    ...overrides,
  };
}

interface MockCopilotClientController {
  client: CopilotSdkClientLike;
  createdOptions: Array<CreateSessionOptions | undefined>;
  resumedIds: string[];
  prompts: string[];
  abortCount: () => number;
  disconnectCount: () => number;
  stopCount: () => number;
}

function makeMockClient(opts: {
  sessionId?: string;
  allowResume?: boolean;
  onSend: (
    options: MessageOptions,
    emit: (event: SessionEvent) => void,
    hooks: { waitForAbort: Promise<void>; isAborted: () => boolean },
  ) => Promise<AssistantMessageEvent | undefined> | AssistantMessageEvent | undefined;
}): MockCopilotClientController {
  const createdOptions: Array<CreateSessionOptions | undefined> = [];
  const resumedIds: string[] = [];
  const prompts: string[] = [];
  let aborts = 0;
  let disconnects = 0;
  let stops = 0;

  const makeSession = (sessionId: string): CopilotSdkSessionLike => {
    const handlers = new Set<SessionEventHandler>();
    let aborted = false;
    let resolveAbort!: () => void;
    let waitForAbort = new Promise<void>((resolve) => {
      resolveAbort = resolve;
    });

    const emit = (event: SessionEvent) => {
      for (const h of handlers) {
        h(event);
      }
    };

    return {
      sessionId,
      on(handler) {
        handlers.add(handler);
        return () => {
          handlers.delete(handler);
        };
      },
      async sendAndWait(options) {
        prompts.push(options.prompt);
        aborted = false;
        waitForAbort = new Promise<void>((resolve) => {
          resolveAbort = resolve;
        });
        return await opts.onSend(options, emit, {
          waitForAbort,
          isAborted: () => aborted,
        });
      },
      async abort() {
        aborts += 1;
        aborted = true;
        resolveAbort();
      },
      async disconnect() {
        disconnects += 1;
        handlers.clear();
      },
    };
  };

  const client: CopilotSdkClientLike = {
    async createSession(options) {
      createdOptions.push(options);
      return makeSession(options?.sessionId || opts.sessionId || "copilot-sess-1");
    },
    async resumeSession(sessionId) {
      resumedIds.push(sessionId);
      if (opts.allowResume) {
        return makeSession(sessionId);
      }
      throw new Error(`Session not found: ${sessionId}`);
    },
    async stop() {
      stops += 1;
      return [];
    },
  };

  return {
    client,
    createdOptions,
    resumedIds,
    prompts,
    abortCount: () => aborts,
    disconnectCount: () => disconnects,
    stopCount: () => stops,
  };
}

describe("buildCopilotSdkConfig (@microsoft/copilot-sdk)", () => {
  test("translates launch spec, custom cliPath, env/unsetEnv, model, effort, accessLevel, and CLI flags", () => {
    const prevDrop = process.env.SPACES_COPILOT_DROP_TEST;
    process.env.SPACES_COPILOT_DROP_TEST = "remove-me";
    try {
      const launch = makeLaunch({
        argv: [
          "/usr/local/bin/copilot-dev",
          "--model",
          "gpt-5-mini",
          "--effort",
          "low",
          "--resume",
          "sess-from-argv",
        ],
        env: {
          COPILOT_HOME: "/home/u/.spaces/profiles/copilot/work",
          COPILOT_MODEL: "gpt-6-luna",
        },
        unsetEnv: ["SPACES_COPILOT_DROP_TEST"],
        cwd: "/work/repo",
      });

      const cfg = buildCopilotSdkConfig({
        launch,
        sessionId: "copilot-sess-override",
        accessLevel: "full",
        model: "gpt-5.4",
        effort: "high",
      });

      expect(cfg.cwd).toBe("/work/repo");
      expect(cfg.cliPath).toBe("/usr/local/bin/copilot-dev");
      expect(cfg.sessionId).toBe("copilot-sess-override");
      expect(cfg.model).toBe("gpt-5.4");
      expect(cfg.reasoningEffort).toBe("high");
      expect(cfg.permissionMode).toBe("allow-all");
      expect(cfg.allowAll).toBe(true);
      expect(cfg.hasCustomEnv).toBe(true);
      expect(cfg.env.COPILOT_HOME).toBe("/home/u/.spaces/profiles/copilot/work");
      expect(cfg.env.SPACES_COPILOT_DROP_TEST).toBeUndefined();
    } finally {
      if (prevDrop === undefined) {
        delete process.env.SPACES_COPILOT_DROP_TEST;
      } else {
        process.env.SPACES_COPILOT_DROP_TEST = prevDrop;
      }
    }
  });

  test("maps auto, read-only, --allow-all-tools, and COPILOT_MODEL fallback", () => {
    expect(buildCopilotSdkConfig({ launch: makeLaunch(), accessLevel: "auto" }).permissionMode).toBe(
      "assisted",
    );
    expect(
      buildCopilotSdkConfig({ launch: makeLaunch(), accessLevel: "read-only" }).permissionMode,
    ).toBe("manual");

    const fromArgv = buildCopilotSdkConfig({
      launch: makeLaunch({
        argv: ["copilot", "--allow-all-tools"],
        env: { COPILOT_MODEL: "gpt-6-luna" },
      }),
    });
    expect(fromArgv.permissionMode).toBe("allow-all");
    expect(fromArgv.allowAll).toBe(true);
    expect(fromArgv.model).toBe("gpt-6-luna");
  });
});

describe("CopilotPlugin.startHeadless", () => {
  test("returns CopilotHeadlessExecutor by default and delegates to headlessFactory when configured", () => {
    const bare = new CopilotPlugin();
    const defaultSession = bare.startHeadless({
      threadId: "t-cop-1",
      cwd: "/tmp/repo",
      sessionId: "cop-1",
      model: "gpt-5.4",
      effort: "medium",
    });
    expect(defaultSession).toBeInstanceOf(CopilotHeadlessExecutor);
    expect(defaultSession.agent).toBe("copilot");
    expect(defaultSession.threadId).toBe("t-cop-1");
    expect(defaultSession.getSessionId()).toBe("cop-1");

    const calls: Array<{ threadId: string; cwd: string }> = [];
    const fakeSession: HeadlessSession = {
      agent: "copilot",
      threadId: "t-custom",
      getSessionId: () => "custom-cop",
      isRunning: () => false,
      sendTurn: async () => ({ sessionId: "custom-cop" }),
      cancel: async () => {},
      stopAndFlush: async () => ({ sessionId: "custom-cop" }),
    };
    const wired = new CopilotPlugin({
      headlessFactory: (req, launch) => {
        calls.push({ threadId: req.threadId, cwd: launch.cwd });
        return fakeSession;
      },
    });
    expect(wired.startHeadless({ threadId: "t-custom", cwd: "/tmp/work" })).toBe(fakeSession);
    expect(calls).toEqual([{ threadId: "t-custom", cwd: "/tmp/work" }]);
  });
});

describe("CopilotHeadlessExecutor (@microsoft/copilot-sdk)", () => {
  test("streams text deltas, tool calls/results, permissions, usage, and completion across turns", async () => {
    const seenConfigs: CopilotResolvedConfig[] = [];
    let turnNum = 0;

    const mock = makeMockClient({
      sessionId: "copilot-sess-42",
      onSend: (_opts, emit) => {
        turnNum += 1;
        if (turnNum === 1) {
          emit({
            type: "assistant.message_delta",
            data: { messageId: "m1", deltaContent: "Inspecting " },
          } as any);
          emit({
            type: "assistant.message_delta",
            data: { messageId: "m1", deltaContent: "repo..." },
          } as any);
          emit({
            type: "tool.execution_start",
            data: {
              toolCallId: "tc-1",
              toolName: "read_file",
              arguments: { path: "README.md" },
            },
          } as any);
          emit({
            type: "permission.requested",
            data: {
              requestId: "perm-1",
              permissionRequest: {
                kind: "shell",
                intention: "Run git status",
              },
            },
          } as any);
          emit({
            type: "tool.execution_complete",
            data: {
              toolCallId: "tc-1",
              success: true,
              result: { content: "# Spaces" },
            },
          } as any);
          emit({
            type: "assistant.usage",
            data: {
              model: "gpt-5.4",
              inputTokens: 120,
              outputTokens: 40,
              cacheReadTokens: 20,
              cacheWriteTokens: 10,
              cost: 0.004,
            },
          } as any);
          return {
            type: "assistant.message",
            data: { content: "Inspecting repo..." },
          } as any;
        }

        emit({
          type: "assistant.usage",
          data: {
            model: "gpt-5.4",
            inputTokens: 80,
            outputTokens: 25,
            cacheReadTokens: 10,
            cacheWriteTokens: 0,
            cost: 0.002,
          },
        } as any);
        return {
          type: "assistant.message",
          data: { content: "All done." },
        } as any;
      },
    });

    const factory: CopilotClientFactory = (cfg) => {
      seenConfigs.push(cfg);
      return mock.client;
    };

    const exec = new CopilotHeadlessExecutor({
      threadId: "t-cop-stream",
      launch: makeLaunch({ cwd: "/work/app" }),
      accessLevel: "auto",
      model: "gpt-5.4",
      clientFactory: factory,
    });

    const events1: HeadlessTurnEvent[] = [];
    const events2: HeadlessTurnEvent[] = [];

    const [res1, res2] = await Promise.all([
      exec.sendTurn("Inspect repo", (ev) => events1.push(ev)),
      exec.sendTurn("Finish up", (ev) => events2.push(ev)),
    ]);

    expect(seenConfigs).toHaveLength(1);
    expect(mock.createdOptions).toHaveLength(1);
    expect(mock.prompts).toEqual(["Inspect repo", "Finish up"]);

    expect(res1).toEqual({
      sessionId: "copilot-sess-42",
      replyPreview: "Inspecting repo...",
      model: "gpt-5.4",
      usage: {
        input_tokens: 120,
        output_tokens: 40,
        reasoning_tokens: 0,
        cache_read_tokens: 20,
        cache_write_tokens: 10,
        cost_usd: 0.004,
        cost_priced: true,
      },
    });

    expect(events1).toEqual([
      { type: "session_init", sessionId: "copilot-sess-42", model: "gpt-5.4" },
      { type: "text_delta", text: "Inspecting " },
      { type: "text_delta", text: "repo..." },
      { type: "tool_use", id: "tc-1", name: "read_file", input: { path: "README.md" } },
      { type: "permission_request", id: "perm-1", tool: "shell", description: "Run git status" },
      { type: "tool_result", id: "tc-1", output: "# Spaces", isError: false },
      { type: "completed", ...res1 },
    ]);

    expect(res2.replyPreview).toBe("All done.");
    expect(events2.some((e) => e.type === "session_init")).toBe(false);

    const flushed = await exec.stopAndFlush();
    expect(mock.disconnectCount()).toBe(1);
    expect(mock.stopCount()).toBe(1);
    expect(flushed).toEqual({
      sessionId: "copilot-sess-42",
      usage: {
        input_tokens: 200,
        output_tokens: 65,
        reasoning_tokens: 0,
        cache_read_tokens: 30,
        cache_write_tokens: 10,
        cost_usd: 0.006,
        cost_priced: true,
      },
    });

    await expect(exec.sendTurn("After stop")).rejects.toMatchObject({
      name: "CopilotHeadlessError",
      code: "session_stopped",
    });
  });

  test("resumes an existing session and maps session.error failures", async () => {
    const mock = makeMockClient({
      allowResume: true,
      onSend: (_opts, emit) => {
        emit({
          type: "session.error",
          data: {
            errorType: "rate_limit",
            errorCode: "rate_limited",
            message: "429 rate limit exceeded",
          },
        } as any);
        return undefined;
      },
    });

    const exec = new CopilotHeadlessExecutor({
      threadId: "t-cop-err",
      launch: makeLaunch(),
      sessionId: "copilot-existing-9",
      clientFactory: () => mock.client,
    });

    const events: HeadlessTurnEvent[] = [];
    let caught: unknown;
    try {
      await exec.sendTurn("Trigger error", (ev) => events.push(ev));
    } catch (err) {
      caught = err;
    }

    expect(mock.resumedIds).toEqual(["copilot-existing-9"]);
    expect(mock.createdOptions).toHaveLength(0);
    expect(caught).toBeInstanceOf(CopilotHeadlessError);
    expect((caught as CopilotHeadlessError).code).toBe("rate_limited");
    expect((caught as CopilotHeadlessError).retryable).toBe(true);
    expect(events.filter((e) => e.type === "failed")).toEqual([
      {
        type: "failed",
        code: "rate_limited",
        message: "429 rate limit exceeded",
        retryable: true,
      },
    ]);
  });

  test("cancel() aborts active turn and rejects queued turns", async () => {
    const mock = makeMockClient({
      sessionId: "copilot-cancel-1",
      onSend: async (_opts, _emit, hooks) => {
        await hooks.waitForAbort;
        return undefined;
      },
    });

    const exec = new CopilotHeadlessExecutor({
      threadId: "t-cop-cancel",
      launch: makeLaunch(),
      clientFactory: () => mock.client,
    });

    const events1: HeadlessTurnEvent[] = [];
    const p1 = exec.sendTurn("Long task", (ev) => events1.push(ev));
    const p2 = exec.sendTurn("Queued task");

    await Bun.sleep(10);
    expect(exec.isRunning()).toBe(true);

    await exec.cancel("user interrupted");

    await expect(p1).rejects.toMatchObject({
      name: "CopilotHeadlessError",
      code: "cancelled",
      retryable: false,
    });
    await expect(p2).rejects.toMatchObject({
      name: "CopilotHeadlessError",
      code: "cancelled",
      retryable: false,
    });
    expect(mock.abortCount()).toBe(1);
    expect(exec.isRunning()).toBe(false);
    expect(events1.some((e) => e.type === "failed" && e.code === "cancelled")).toBe(true);
  });
});
