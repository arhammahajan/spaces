import { describe, expect, test } from "bun:test";
import type { Options as ClaudeSdkOptions, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import {
  buildClaudeSdkOptions,
  ClaudeHeadlessError,
  ClaudeHeadlessExecutor,
  type ClaudeQueryFactory,
  type ClaudeSdkQueryLike,
} from "./executor";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["claude"],
    env: {},
    unsetEnv: [],
    cwd: "/tmp/claude-sdk-test",
    ...overrides,
  };
}

function makeQuery(
  messages: SDKMessage[],
  hooks?: {
    onInterrupt?: () => void;
    onClose?: () => void;
    delayMs?: number;
    waitForAbort?: boolean;
    signal?: AbortSignal;
    throwError?: Error;
  },
): ClaudeSdkQueryLike {
  async function* gen(): AsyncGenerator<SDKMessage, void> {
    for (const msg of messages) {
      if (hooks?.delayMs) {
        await Bun.sleep(hooks.delayMs);
      }
      if (hooks?.signal?.aborted) {
        return;
      }
      yield msg;
    }
    if (hooks?.waitForAbort && hooks.signal) {
      await new Promise<void>((resolve) => {
        if (hooks.signal!.aborted) {
          resolve();
          return;
        }
        hooks.signal!.addEventListener("abort", () => resolve(), { once: true });
      });
    }
    if (hooks?.throwError) {
      throw hooks.throwError;
    }
  }

  const iter = gen();
  return {
    [Symbol.asyncIterator]: () => iter,
    async interrupt() {
      hooks?.onInterrupt?.();
    },
    close() {
      hooks?.onClose?.();
    },
  };
}

describe("buildClaudeSdkOptions (@anthropic-ai/claude-agent-sdk)", () => {
  test("translates launch spec, env/unsetEnv, custom binary, accessLevel, model, effort, and extraArgs", () => {
    const prevDrop = process.env.SPACES_CLAUDE_DROP_TEST;
    process.env.SPACES_CLAUDE_DROP_TEST = "should-be-removed";
    try {
      const launch = makeLaunch({
        argv: [
          "/custom/bin/claude-dev",
          "--verbose",
          "--max-turns",
          "8",
          "--append-system-prompt=Be concise",
          "--permission-mode",
          "plan",
          "--model",
          "claude-haiku-4-5",
          "--effort",
          "low",
          "--resume",
          "ignored-cli-resume",
        ],
        env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:4000", CUSTOM_FLAG: "1" },
        unsetEnv: ["SPACES_CLAUDE_DROP_TEST"],
        cwd: "/work/repo",
      });

      const opts = buildClaudeSdkOptions({
        launch,
        sessionId: "sess-abc",
        resume: true,
        accessLevel: "full",
        model: "claude-sonnet-4-5",
        effort: "high",
      });

      expect(opts.cwd).toBe("/work/repo");
      expect(opts.pathToClaudeCodeExecutable).toBe("/custom/bin/claude-dev");
      expect(opts.includePartialMessages).toBe(true);
      expect(opts.persistSession).toBe(true);
      expect(opts.permissionMode).toBe("bypassPermissions");
      expect(opts.allowDangerouslySkipPermissions).toBe(true);
      expect(opts.model).toBe("claude-sonnet-4-5");
      expect(opts.effort).toBe("high");
      expect(opts.resume).toBe("sess-abc");
      expect(opts.sessionId).toBeUndefined();
      expect(opts.extraArgs).toEqual({
        verbose: null,
        "max-turns": "8",
        "append-system-prompt": "Be concise",
      });
      expect(opts.env?.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:4000");
      expect(opts.env?.CUSTOM_FLAG).toBe("1");
      expect(opts.env?.SPACES_CLAUDE_DROP_TEST).toBeUndefined();
    } finally {
      if (prevDrop === undefined) {
        delete process.env.SPACES_CLAUDE_DROP_TEST;
      } else {
        process.env.SPACES_CLAUDE_DROP_TEST = prevDrop;
      }
    }
  });

  test("uses sessionId when resume=false and maps accessLevel modes + argv fallback flags", () => {
    const readOnly = buildClaudeSdkOptions({
      launch: makeLaunch(),
      sessionId: "11111111-1111-4111-8111-111111111111",
      resume: false,
      accessLevel: "read-only",
      permissionPromptsHost: false,
    });
    expect(readOnly.pathToClaudeCodeExecutable).toBeUndefined();
    expect(readOnly.sessionId).toBe("11111111-1111-4111-8111-111111111111");
    expect(readOnly.resume).toBeUndefined();
    expect(readOnly.permissionMode).toBe("plan");
    expect(readOnly.allowDangerouslySkipPermissions).toBeUndefined();
    expect(readOnly.permissionPrompts).toBe("none");

    const autoMode = buildClaudeSdkOptions({
      launch: makeLaunch({ argv: ["claude", "--dangerously-skip-permissions"] }),
      accessLevel: "auto",
    });
    expect(autoMode.permissionMode).toBe("acceptEdits");
    expect(autoMode.allowDangerouslySkipPermissions).toBeUndefined();

    const fromArgv = buildClaudeSdkOptions({
      launch: makeLaunch({
        argv: ["claude", "--dangerously-skip-permissions", "--model=claude-opus-4-6", "--effort=xhigh"],
      }),
    });
    expect(fromArgv.permissionMode).toBe("bypassPermissions");
    expect(fromArgv.allowDangerouslySkipPermissions).toBe(true);
    expect(fromArgv.model).toBe("claude-opus-4-6");
    expect(fromArgv.effort).toBe("xhigh");
  });
});

describe("ClaudeHeadlessExecutor (@anthropic-ai/claude-agent-sdk)", () => {
  test("streams init, text_delta, tool_use, tool_result, permission_denied, and result usage across multi-turn resume", async () => {
    const calls: Array<{ prompt: string; options?: ClaudeSdkOptions }> = [];
    let turnNum = 0;

    const queryFactory: ClaudeQueryFactory = (params) => {
      calls.push(params);
      turnNum += 1;

      if (turnNum === 1) {
        const msgs = [
          {
            type: "system",
            subtype: "init",
            session_id: "sess-sdk-1",
            model: "claude-sonnet-4-5",
            cwd: "/tmp/claude-sdk-test",
            tools: ["Read"],
            mcp_servers: [],
            permissionMode: "default",
            slash_commands: [],
            output_style: "default",
            skills: [],
            plugins: [],
            apiKeySource: "none",
            claude_code_version: "2.1.0",
            uuid: "00000000-0000-4000-8000-000000000001",
          },
          {
            type: "stream_event",
            session_id: "sess-sdk-1",
            parent_tool_use_id: null,
            uuid: "00000000-0000-4000-8000-000000000002",
            event: {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "Hello " },
            },
          },
          {
            type: "stream_event",
            session_id: "sess-sdk-1",
            parent_tool_use_id: null,
            uuid: "00000000-0000-4000-8000-000000000003",
            event: {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "world!" },
            },
          },
          {
            type: "assistant",
            session_id: "sess-sdk-1",
            parent_tool_use_id: null,
            uuid: "00000000-0000-4000-8000-000000000004",
            message: {
              id: "msg_1",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-4-5",
              content: [
                { type: "text", text: "Hello world!" },
                { type: "tool_use", id: "tu_1", name: "Read", input: { file_path: "README.md" } },
              ],
            },
          },
          {
            type: "user",
            session_id: "sess-sdk-1",
            parent_tool_use_id: null,
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tu_1", content: "# Spaces", is_error: false }],
            },
          },
          {
            type: "system",
            subtype: "permission_denied",
            session_id: "sess-sdk-1",
            tool_name: "Bash",
            tool_use_id: "tu_2",
            tool_input: { command: "rm -rf /tmp/x" },
            uuid: "00000000-0000-4000-8000-000000000005",
          },
          {
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: "sess-sdk-1",
            result: "Hello world!",
            duration_ms: 420,
            duration_api_ms: 300,
            num_turns: 1,
            stop_reason: "end_turn",
            total_cost_usd: 0.0125,
            usage: {
              input_tokens: 100,
              output_tokens: 25,
              cache_read_input_tokens: 50,
              cache_creation_input_tokens: 10,
            },
            modelUsage: {
              "claude-sonnet-4-5": {
                inputTokens: 100,
                outputTokens: 25,
                thinkingTokens: 8,
                cacheReadInputTokens: 50,
                cacheCreationInputTokens: 10,
                webSearchRequests: 0,
                costUSD: 0.0125,
                contextWindow: 200000,
                maxOutputTokens: 16384,
              },
            },
            permission_denials: [],
            uuid: "00000000-0000-4000-8000-000000000006",
          },
        ] as unknown as SDKMessage[];
        return makeQuery(msgs);
      }

      // Turn 2: modelUsage fallback when main `usage` is zeroed
      const msgs2 = [
        {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "sess-sdk-1",
          result: "Second turn reply",
          duration_ms: 210,
          duration_api_ms: 180,
          num_turns: 1,
          stop_reason: "end_turn",
          total_cost_usd: 0,
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          modelUsage: {
            "claude-sonnet-4-5": {
              inputTokens: 40,
              outputTokens: 15,
              cacheReadInputTokens: 20,
              cacheCreationInputTokens: 0,
              webSearchRequests: 0,
              costUSD: 0.005,
              contextWindow: 200000,
              maxOutputTokens: 16384,
            },
          },
          permission_denials: [],
          uuid: "00000000-0000-4000-8000-000000000007",
        },
      ] as unknown as SDKMessage[];
      return makeQuery(msgs2);
    };

    const exec = new ClaudeHeadlessExecutor({
      threadId: "thr_claude_1",
      launch: makeLaunch(),
      queryFactory,
    });

    const events1: HeadlessTurnEvent[] = [];
    const res1 = await exec.sendTurn("First prompt", (e) => events1.push(e));

    expect(calls[0]?.prompt).toBe("First prompt");
    expect(calls[0]?.options?.resume).toBeUndefined();
    expect(exec.getSessionId()).toBe("sess-sdk-1");
    expect(res1).toEqual({
      sessionId: "sess-sdk-1",
      replyPreview: "Hello world!",
      model: "claude-sonnet-4-5",
      usage: {
        input_tokens: 100,
        output_tokens: 25,
        reasoning_tokens: 8,
        cache_read_tokens: 50,
        cache_write_tokens: 10,
        cost_usd: 0.0125,
        cost_priced: true,
      },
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

    const res2 = await exec.sendTurn("Follow-up");
    expect(calls[1]?.prompt).toBe("Follow-up");
    expect(calls[1]?.options?.resume).toBe("sess-sdk-1");
    expect(res2.replyPreview).toBe("Second turn reply");
    expect(res2.usage).toEqual({
      input_tokens: 40,
      output_tokens: 15,
      reasoning_tokens: 0,
      cache_read_tokens: 20,
      cache_write_tokens: 0,
      cost_usd: 0.005,
      cost_priced: true,
    });

    const flushed = await exec.stopAndFlush();
    expect(flushed.sessionId).toBe("sess-sdk-1");
    expect(flushed.usage).toEqual({
      input_tokens: 140,
      output_tokens: 40,
      reasoning_tokens: 8,
      cache_read_tokens: 70,
      cache_write_tokens: 10,
      cost_usd: 0.0175,
      cost_priced: true,
    });
    await expect(exec.sendTurn("After stop")).rejects.toThrow(/stopped/i);
  });

  test("serializes concurrent sendTurn calls without interleaving", async () => {
    const order: string[] = [];
    const queryFactory: ClaudeQueryFactory = ({ prompt }) => {
      order.push(`start:${prompt}`);
      return makeQuery(
        [
          {
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: "sess-serial",
            result: `done:${prompt}`,
            duration_ms: 10,
            duration_api_ms: 5,
            num_turns: 1,
            stop_reason: "end_turn",
            total_cost_usd: 0,
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
            modelUsage: {},
            permission_denials: [],
            uuid: "00000000-0000-4000-8000-000000000010",
          },
        ] as unknown as SDKMessage[],
        { delayMs: 15 },
      );
    };

    const exec = new ClaudeHeadlessExecutor({
      threadId: "thr_serial",
      launch: makeLaunch(),
      queryFactory,
    });

    const p1 = exec.sendTurn("turn-1", (ev) => {
      if (ev.type === "completed") order.push(`end:${ev.replyPreview}`);
    });
    const p2 = exec.sendTurn("turn-2", (ev) => {
      if (ev.type === "completed") order.push(`end:${ev.replyPreview}`);
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.replyPreview).toBe("done:turn-1");
    expect(r2.replyPreview).toBe("done:turn-2");
    expect(order).toEqual(["start:turn-1", "end:done:turn-1", "start:turn-2", "end:done:turn-2"]);
  });

  test("error results emit failed event and reject with ClaudeHeadlessError while keeping session usable", async () => {
    let call = 0;
    const queryFactory: ClaudeQueryFactory = () => {
      call += 1;
      if (call === 1) {
        return makeQuery([
          {
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            session_id: "sess-err",
            errors: ["429 rate limit exceeded"],
            duration_ms: 50,
            duration_api_ms: 40,
            num_turns: 1,
            stop_reason: null,
            total_cost_usd: 0,
            usage: {
              input_tokens: 5,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
            modelUsage: {},
            permission_denials: [],
            uuid: "00000000-0000-4000-8000-000000000020",
          },
        ] as unknown as SDKMessage[]);
      }
      return makeQuery([
        {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "sess-err",
          result: "Recovered cleanly",
          duration_ms: 20,
          duration_api_ms: 15,
          num_turns: 1,
          stop_reason: "end_turn",
          total_cost_usd: 0,
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          modelUsage: {},
          permission_denials: [],
          uuid: "00000000-0000-4000-8000-000000000021",
        },
      ] as unknown as SDKMessage[]);
    };

    const exec = new ClaudeHeadlessExecutor({
      threadId: "thr_err",
      launch: makeLaunch(),
      queryFactory,
    });

    const events: HeadlessTurnEvent[] = [];
    let caught: unknown;
    try {
      await exec.sendTurn("fail once", (e) => events.push(e));
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ClaudeHeadlessError);
    expect((caught as ClaudeHeadlessError).code).toBe("error_during_execution");
    expect((caught as ClaudeHeadlessError).retryable).toBe(true);
    expect(events).toEqual([
      {
        type: "failed",
        code: "error_during_execution",
        message: "429 rate limit exceeded",
        retryable: true,
      },
    ]);

    const recovered = await exec.sendTurn("retry");
    expect(recovered.replyPreview).toBe("Recovered cleanly");
  });

  test("cancel() calls interrupt + abortController.abort + close and rejects queued turns", async () => {
    let interrupted = false;
    let closed = false;
    let seenSignal: AbortSignal | undefined;

    const queryFactory: ClaudeQueryFactory = ({ options }) => {
      seenSignal = options?.abortController?.signal;
      return makeQuery([], {
        waitForAbort: true,
        signal: seenSignal,
        onInterrupt: () => {
          interrupted = true;
        },
        onClose: () => {
          closed = true;
        },
      });
    };

    const exec = new ClaudeHeadlessExecutor({
      threadId: "thr_cancel",
      launch: makeLaunch(),
      queryFactory,
    });

    const events: HeadlessTurnEvent[] = [];
    const activeTurn = exec.sendTurn("long turn", (e) => events.push(e));
    const queuedTurn = exec.sendTurn("queued turn");

    await Bun.sleep(10);
    expect(exec.isRunning()).toBe(true);

    await exec.cancel("user interrupted");

    await expect(activeTurn).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    await expect(queuedTurn).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });

    expect(interrupted).toBe(true);
    expect(closed).toBe(true);
    expect(seenSignal?.aborted).toBe(true);
    expect(exec.isRunning()).toBe(false);
    expect(events).toContainEqual({
      type: "failed",
      code: "cancelled",
      message: "Turn cancelled: user interrupted",
      retryable: false,
    });
  });

  test("wraps canUseTool to emit permission_request events", async () => {
    const queryFactory: ClaudeQueryFactory = ({ options }) => {
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        if (options?.canUseTool) {
          await options.canUseTool(
            "Bash",
            { command: "echo hi" },
            {
              signal: options.abortController!.signal,
              requestId: "req_perm_1",
              toolUseID: "tu_perm_1",
              title: "Claude wants to run echo hi",
            },
          );
        }
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "sess-perm",
          result: "Ran echo hi",
          duration_ms: 10,
          duration_api_ms: 5,
          num_turns: 1,
          stop_reason: "end_turn",
          total_cost_usd: 0,
          usage: {
            input_tokens: 5,
            output_tokens: 3,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          modelUsage: {},
          permission_denials: [],
          uuid: "00000000-0000-4000-8000-000000000030",
        } as unknown as SDKMessage;
      }
      return { [Symbol.asyncIterator]: () => gen() };
    };

    const exec = new ClaudeHeadlessExecutor({
      threadId: "thr_perm",
      launch: makeLaunch(),
      canUseTool: async () => ({ behavior: "allow" }),
      queryFactory,
    });

    const events: HeadlessTurnEvent[] = [];
    const res = await exec.sendTurn("run echo", (e) => events.push(e));
    expect(res.replyPreview).toBe("Ran echo hi");
    expect(events).toContainEqual({
      type: "permission_request",
      id: "tu_perm_1",
      tool: "Bash",
      description: "Claude wants to run echo hi",
    });
  });
});
