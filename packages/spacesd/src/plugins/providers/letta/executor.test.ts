import { describe, expect, test } from "bun:test";
import type {
  CreateAgentOptions,
  LettaCodeClientSessionOptions,
  SDKMessage,
  SendMessage,
} from "@letta-ai/letta-agent-sdk";
import type { HeadlessSession, HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import {
  buildLettaSdkConfig,
  LettaHeadlessError,
  LettaHeadlessExecutor,
  type LettaClientFactory,
  type LettaResolvedConfig,
  type LettaSdkClientLike,
  type LettaSdkSessionLike,
} from "./executor";
import { LettaPlugin } from "./index";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["letta"],
    env: {},
    unsetEnv: [],
    cwd: "/tmp/letta-sdk-test",
    ...overrides,
  };
}

interface MockLettaClientController {
  client: LettaSdkClientLike;
  createdAgentOptions: Array<CreateAgentOptions | undefined>;
  resumedCalls: Array<{ id: string; options: LettaCodeClientSessionOptions | undefined }>;
  prompts: SendMessage[];
  abortCount: () => number;
  sessionCloseCount: () => number;
  clientCloseCount: () => number;
}

function makeMockClient(opts: {
  agentId?: string;
  conversationId?: string;
  onTurn: (
    prompt: SendMessage,
    hooks: { waitForAbort: Promise<void>; isAborted: () => boolean },
  ) => {
    messages: SDKMessage[];
    waitUntilAborted?: boolean;
  };
}): MockLettaClientController {
  const createdAgentOptions: Array<CreateAgentOptions | undefined> = [];
  const resumedCalls: Array<{ id: string; options: LettaCodeClientSessionOptions | undefined }> = [];
  const prompts: SendMessage[] = [];
  let aborts = 0;
  let sessionCloses = 0;
  let clientCloses = 0;

  const makeSession = (id: string): LettaSdkSessionLike => {
    let lastPrompt: SendMessage = "";
    let aborted = false;
    let resolveAbort!: () => void;
    let waitForAbort = new Promise<void>((resolve) => {
      resolveAbort = resolve;
    });

    return {
      agentId: id.startsWith("agent-") ? id : opts.agentId ?? "agent-1",
      sessionId: id,
      conversationId: opts.conversationId ?? (id.startsWith("conv-") ? id : "conv-1"),
      async send(message) {
        prompts.push(message);
        lastPrompt = message;
        aborted = false;
        waitForAbort = new Promise<void>((resolve) => {
          resolveAbort = resolve;
        });
      },
      stream() {
        const plan = opts.onTurn(lastPrompt, {
          waitForAbort,
          isAborted: () => aborted,
        });
        return {
          async *[Symbol.asyncIterator]() {
            for (const msg of plan.messages) {
              if (aborted) return;
              yield msg;
            }
            if (plan.waitUntilAborted) {
              await waitForAbort;
            }
          },
        };
      },
      async abort() {
        aborts += 1;
        aborted = true;
        resolveAbort();
      },
      close() {
        sessionCloses += 1;
      },
    };
  };

  const client: LettaSdkClientLike = {
    async createAgent(options) {
      createdAgentOptions.push(options);
      return opts.agentId ?? "agent-created-1";
    },
    createSession(agentId) {
      return makeSession(agentId);
    },
    resumeSession(id, options) {
      resumedCalls.push({ id, options });
      return makeSession(id);
    },
    async close() {
      clientCloses += 1;
    },
  };

  return {
    client,
    createdAgentOptions,
    resumedCalls,
    prompts,
    abortCount: () => aborts,
    sessionCloseCount: () => sessionCloses,
    clientCloseCount: () => clientCloses,
  };
}

describe("buildLettaSdkConfig (@letta-ai/letta-agent-sdk)", () => {
  test("translates launch spec, backend, env, accessLevel, model, effort, and CLI flags", () => {
    const launch = makeLaunch({
      argv: [
        "letta",
        "--backend",
        "cloud",
        "--model",
        "anthropic/claude-haiku-4-5",
        "--effort",
        "low",
        "--conversation",
        "conv-from-argv",
      ],
      env: { LETTA_API_KEY: "letta-key-123" },
      cwd: "/work/repo",
    });

    const cfg = buildLettaSdkConfig({
      launch,
      sessionId: "conv-override",
      accessLevel: "read-only",
      model: "anthropic/claude-sonnet-4-5",
      effort: "high",
    });

    expect(cfg.backend).toBe("cloud");
    expect(cfg.apiKey).toBe("letta-key-123");
    expect(cfg.cwd).toBe("/work/repo");
    expect(cfg.sessionId).toBe("conv-override");
    expect(cfg.model).toBe("anthropic/claude-sonnet-4-5");
    expect(cfg.reasoningEffort).toBe("high");
    expect(cfg.permissionMode).toBe("strict");
    expect(cfg.allowedTools).toEqual(["Read", "Grep", "Glob", "LS"]);
  });

  test("maps auto, full, default access levels and remote URL detection", () => {
    expect(buildLettaSdkConfig({ launch: makeLaunch(), accessLevel: "auto" }).permissionMode).toBe(
      "acceptEdits",
    );
    expect(buildLettaSdkConfig({ launch: makeLaunch(), accessLevel: "full" }).permissionMode).toBe(
      "unrestricted",
    );
    expect(buildLettaSdkConfig({ launch: makeLaunch(), accessLevel: "default" }).permissionMode).toBe(
      "standard",
    );

    const remoteCfg = buildLettaSdkConfig({
      launch: makeLaunch({ env: { LETTA_APP_SERVER_URL: "ws://127.0.0.1:8283" } }),
    });
    expect(remoteCfg.backend).toBe("remote");
    expect(remoteCfg.remoteUrl).toBe("ws://127.0.0.1:8283");
  });
});

describe("LettaPlugin.startHeadless", () => {
  test("returns LettaHeadlessExecutor by default and delegates to headlessFactory when configured", () => {
    const bare = new LettaPlugin();
    const defaultSession = bare.startHeadless({
      threadId: "t-letta-1",
      cwd: "/tmp/repo",
      sessionId: "conv-1",
      model: "anthropic/claude-sonnet-4-5",
      effort: "medium",
    });
    expect(defaultSession).toBeInstanceOf(LettaHeadlessExecutor);
    expect(defaultSession.agent).toBe("letta");
    expect(defaultSession.threadId).toBe("t-letta-1");
    expect(defaultSession.getSessionId()).toBe("conv-1");

    const calls: Array<{ threadId: string; cwd: string }> = [];
    const fakeSession: HeadlessSession = {
      agent: "letta",
      threadId: "t-custom",
      getSessionId: () => "conv-custom",
      isRunning: () => false,
      sendTurn: async () => ({ sessionId: "conv-custom" }),
      cancel: async () => {},
      stopAndFlush: async () => ({ sessionId: "conv-custom" }),
    };
    const wired = new LettaPlugin({
      headlessFactory: (req, launch) => {
        calls.push({ threadId: req.threadId, cwd: launch.cwd });
        return fakeSession;
      },
    });
    expect(wired.startHeadless({ threadId: "t-custom", cwd: "/tmp/work" })).toBe(fakeSession);
    expect(calls).toEqual([{ threadId: "t-custom", cwd: "/tmp/work" }]);
  });
});

describe("LettaHeadlessExecutor (@letta-ai/letta-agent-sdk)", () => {
  test("creates agent on first turn, streams deltas, tools, cost, and reuses session across turns", async () => {
    const seenConfigs: LettaResolvedConfig[] = [];
    let turnNum = 0;

    const mock = makeMockClient({
      agentId: "agent-42",
      conversationId: "conv-42",
      onTurn: () => {
        turnNum += 1;
        if (turnNum === 1) {
          return {
            messages: [
              {
                type: "init",
                agentId: "agent-42",
                sessionId: "sess-42",
                conversationId: "conv-42",
                model: "anthropic/claude-sonnet-4-5",
              },
              {
                type: "stream_event",
                uuid: "se-1",
                event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } },
              },
              {
                type: "stream_event",
                uuid: "se-2",
                event: { type: "content_block_delta", delta: { type: "text_delta", text: "world!" } },
              },
              {
                type: "tool_call",
                uuid: "tc-u1",
                toolCallId: "tc-1",
                toolName: "Read",
                toolInput: { path: "README.md" },
              },
              {
                type: "tool_result",
                uuid: "tr-u1",
                toolCallId: "tc-1",
                content: "# Spaces",
                isError: false,
              },
              // Background turn result should be ignored in favor of our turn's result.
              {
                type: "result",
                success: true,
                result: "Background cron finished",
                durationMs: 10,
                conversationId: "conv-42",
                origin: "cron",
              },
              {
                type: "result",
                success: true,
                result: "Hello world!",
                durationMs: 320,
                totalCostUsd: 0.004,
                conversationId: "conv-42",
              },
            ],
          };
        }

        return {
          messages: [
            {
              type: "assistant",
              uuid: "asst-2",
              content: "Second reply.",
            },
            {
              type: "result",
              success: true,
              result: "Second reply.",
              durationMs: 150,
              totalCostUsd: 0.002,
              conversationId: "conv-42",
            },
          ],
        };
      },
    });

    const factory: LettaClientFactory = (cfg) => {
      seenConfigs.push(cfg);
      return mock.client;
    };

    const exec = new LettaHeadlessExecutor({
      threadId: "t-letta-stream",
      launch: makeLaunch({ cwd: "/work/app" }),
      accessLevel: "auto",
      clientFactory: factory,
    });

    const events1: HeadlessTurnEvent[] = [];
    const events2: HeadlessTurnEvent[] = [];

    const [res1, res2] = await Promise.all([
      exec.sendTurn("Say hello", (ev) => events1.push(ev)),
      exec.sendTurn("Follow up", (ev) => events2.push(ev)),
    ]);

    expect(seenConfigs).toHaveLength(1);
    expect(mock.createdAgentOptions).toHaveLength(1);
    expect(mock.resumedCalls).toHaveLength(1);
    expect(mock.resumedCalls[0]!.id).toBe("agent-42");
    expect(mock.prompts).toEqual(["Say hello", "Follow up"]);

    expect(res1).toEqual({
      sessionId: "conv-42",
      replyPreview: "Hello world!",
      model: "anthropic/claude-sonnet-4-5",
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        reasoning_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cost_usd: 0.004,
        cost_priced: true,
      },
    });

    expect(events1).toEqual([
      { type: "session_init", sessionId: "conv-42", model: "anthropic/claude-sonnet-4-5" },
      { type: "text_delta", text: "Hello " },
      { type: "text_delta", text: "world!" },
      { type: "tool_use", id: "tc-1", name: "Read", input: { path: "README.md" } },
      { type: "tool_result", id: "tc-1", output: "# Spaces", isError: false },
      { type: "completed", ...res1 },
    ]);

    expect(res2.replyPreview).toBe("Second reply.");
    expect(events2.some((e) => e.type === "session_init")).toBe(false);

    const flushed = await exec.stopAndFlush();
    expect(mock.sessionCloseCount()).toBe(1);
    expect(mock.clientCloseCount()).toBe(1);
    expect(flushed).toEqual({
      sessionId: "conv-42",
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        reasoning_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cost_usd: 0.006,
        cost_priced: true,
      },
    });

    await expect(exec.sendTurn("After stop")).rejects.toMatchObject({
      name: "LettaHeadlessError",
      code: "session_stopped",
    });
  });

  test("resumes existing conversationId and maps failed SDKResultMessage", async () => {
    const mock = makeMockClient({
      conversationId: "conv-existing-9",
      onTurn: () => ({
        messages: [
          {
            type: "error",
            message: "429 rate limit exceeded",
            errorCode: "llm_api_error",
            recoverable: true,
            stopReason: "llm_api_error",
          },
          {
            type: "result",
            success: false,
            error: "error",
            errorCode: "llm_api_error",
            recoverable: true,
            durationMs: 120,
            conversationId: "conv-existing-9",
          },
        ],
      }),
    });

    const exec = new LettaHeadlessExecutor({
      threadId: "t-letta-err",
      launch: makeLaunch(),
      sessionId: "conv-existing-9",
      clientFactory: () => mock.client,
    });

    const events: HeadlessTurnEvent[] = [];
    let caught: unknown;
    try {
      await exec.sendTurn("Trigger error", (ev) => events.push(ev));
    } catch (err) {
      caught = err;
    }

    expect(mock.createdAgentOptions).toHaveLength(0);
    expect(mock.resumedCalls[0]!.id).toBe("conv-existing-9");
    expect(caught).toBeInstanceOf(LettaHeadlessError);
    expect((caught as LettaHeadlessError).code).toBe("llm_api_error");
    expect((caught as LettaHeadlessError).retryable).toBe(true);
    expect(events.filter((e) => e.type === "failed")).toEqual([
      {
        type: "failed",
        code: "llm_api_error",
        message: "429 rate limit exceeded",
        retryable: true,
      },
    ]);
  });

  test("cancel() aborts active turn and rejects queued turns", async () => {
    const mock = makeMockClient({
      conversationId: "conv-cancel-1",
      onTurn: () => ({
        messages: [],
        waitUntilAborted: true,
      }),
    });

    const exec = new LettaHeadlessExecutor({
      threadId: "t-letta-cancel",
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
      name: "LettaHeadlessError",
      code: "cancelled",
      retryable: false,
    });
    await expect(p2).rejects.toMatchObject({
      name: "LettaHeadlessError",
      code: "cancelled",
      retryable: false,
    });
    expect(mock.abortCount()).toBe(1);
    expect(exec.isRunning()).toBe(false);
    expect(events1.some((e) => e.type === "failed" && e.code === "cancelled")).toBe(true);
  });
});
