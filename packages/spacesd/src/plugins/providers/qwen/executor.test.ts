import { describe, expect, test } from "bun:test";
import type {
  QueryOptions as QwenSdkOptions,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKResultMessageError,
  SDKResultMessageSuccess,
  SDKSystemMessage,
} from "@qwen-code/sdk";
import type { HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import { QwenPlugin } from "./index";
import {
  QwenHeadlessError,
  QwenHeadlessExecutor,
  buildQwenSdkOptions,
  type QwenQueryFactory,
  type QwenSdkQueryLike,
} from "./executor";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["qwen"],
    cwd: "/repo/project",
    env: { QWEN_HOME: "/tmp/qwen-home" },
    unsetEnv: ["REMOVED_VAR"],
    ...overrides,
  };
}

function mockQueryStream(
  messages: SDKMessage[],
  hooks: {
    onInterrupt?: () => void;
    onClose?: () => void;
  } = {},
): QwenSdkQueryLike {
  return {
    async *[Symbol.asyncIterator]() {
      for (const msg of messages) {
        yield msg;
      }
    },
    async interrupt() {
      hooks.onInterrupt?.();
    },
    async close() {
      hooks.onClose?.();
    },
  };
}

describe("buildQwenSdkOptions", () => {
  test("maps access levels, model, effort, env, custom binary, and extraArgs", () => {
    const readOnly = buildQwenSdkOptions({
      launch: makeLaunch({
        argv: [
          "/opt/bin/qwen-custom",
          "--approval-mode",
          "plan",
          "--model",
          "qwen3-coder-plus",
          "--effort",
          "high",
          "--allowed-tools",
          "read_file",
          "--exclude-tools",
          "run_shell_command",
          "--sandbox",
          "--max-turns",
          "5",
        ],
      }),
      accessLevel: "read-only",
      sessionId: "sess-1",
      resume: false,
    });

    expect(readOnly.cwd).toBe("/repo/project");
    expect(readOnly.pathToQwenExecutable).toBe("/opt/bin/qwen-custom");
    expect(readOnly.permissionMode).toBe("plan");
    expect(readOnly.model).toBe("qwen3-coder-plus");
    expect(readOnly.effort).toBe("high");
    expect(readOnly.allowedTools).toEqual(["read_file"]);
    expect(readOnly.excludeTools).toEqual(["run_shell_command"]);
    expect(readOnly.extraArgs).toEqual(["--sandbox", "--max-turns", "5"]);
    expect(readOnly.includePartialMessages).toBe(true);
    expect(readOnly.sessionId).toBe("sess-1");
    expect(readOnly.resume).toBeUndefined();
    expect(readOnly.env?.QWEN_HOME).toBe("/tmp/qwen-home");

    const autoOpts = buildQwenSdkOptions({
      launch: makeLaunch(),
      accessLevel: "auto",
      sessionId: "sess-1",
      resume: true,
    });
    expect(autoOpts.permissionMode).toBe("auto-edit");
    expect(autoOpts.resume).toBe("sess-1");
    expect(autoOpts.sessionId).toBeUndefined();
    expect(autoOpts.pathToQwenExecutable).toBeUndefined();

    const fullOpts = buildQwenSdkOptions({
      launch: makeLaunch(),
      accessLevel: "full",
    });
    expect(fullOpts.permissionMode).toBe("yolo");

    const defaultOpts = buildQwenSdkOptions({
      launch: makeLaunch({ argv: ["qwen", "--yolo"] }),
      accessLevel: "default",
    });
    expect(defaultOpts.permissionMode).toBe("default");
  });
});

describe("QwenPlugin.startHeadless", () => {
  test("returns a QwenHeadlessExecutor configured with launch spec", async () => {
    const plugin = new QwenPlugin({ homeDir: "/tmp/home", spacesDir: "/tmp/spaces" });
    const session = plugin.startHeadless({
      threadId: "thread-qwen-1",
      cwd: "/repo/project",
      accessLevel: "auto",
      model: "qwen3-coder-plus",
    });

    expect(session.agent).toBe("qwen");
    expect(session.threadId).toBe("thread-qwen-1");
    expect(session).toBeInstanceOf(QwenHeadlessExecutor);
    expect(session.isRunning()).toBe(false);
    await session.stopAndFlush();
  });

  test("honors custom headlessFactory override", async () => {
    const observed: { argv?: string[]; cwd?: string } = {};
    const plugin = new QwenPlugin({
      homeDir: "/tmp/home",
      spacesDir: "/tmp/spaces",
      headlessFactory: (req, launch) => {
        observed.argv = launch.argv;
        observed.cwd = launch.cwd;
        return new QwenHeadlessExecutor({
          threadId: req.threadId,
          launch,
          queryFactory: () => mockQueryStream([]),
        });
      },
    });

    const session = plugin.startHeadless({
      threadId: "thread-qwen-2",
      cwd: "/repo/project",
      accessLevel: "full",
    });
    expect(observed.argv).toEqual(["qwen", "--yolo"]);
    expect(observed.cwd).toBe("/repo/project");
    await session.stopAndFlush();
  });
});

describe("QwenHeadlessExecutor", () => {
  test("streams deltas, tool events, usage, and persists session_id across turns", async () => {
    const calls: Array<{ prompt: string; options?: QwenSdkOptions }> = [];
    let closedCount = 0;

    const queryFactory: QwenQueryFactory = (params) => {
      calls.push(params);
      const turnIdx = calls.length;

      if (turnIdx === 1) {
        const initMsg: SDKSystemMessage = {
          type: "system",
          subtype: "init",
          uuid: "u-init",
          session_id: "qwen-sess-abc",
          model: "qwen3-coder-plus",
        };
        const delta1: SDKPartialAssistantMessage = {
          type: "stream_event",
          uuid: "u-d1",
          session_id: "qwen-sess-abc",
          parent_tool_use_id: null,
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Hello " },
          },
        };
        const delta2: SDKPartialAssistantMessage = {
          type: "stream_event",
          uuid: "u-d2",
          session_id: "qwen-sess-abc",
          parent_tool_use_id: null,
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Qwen!" },
          },
        };
        const assistantTool: SDKMessage = {
          type: "assistant",
          uuid: "u-a1",
          session_id: "qwen-sess-abc",
          parent_tool_use_id: null,
          message: {
            id: "msg-1",
            type: "message",
            role: "assistant",
            model: "qwen3-coder-plus",
            content: [
              { type: "tool_use", id: "call-1", name: "read_file", input: { path: "README.md" } },
            ],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        };
        const userToolResult: SDKMessage = {
          type: "user",
          uuid: "u-u1",
          session_id: "qwen-sess-abc",
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "call-1", content: "# README", is_error: false },
            ],
          },
        };
        const resultMsg: SDKResultMessageSuccess = {
          type: "result",
          subtype: "success",
          uuid: "u-res",
          session_id: "qwen-sess-abc",
          is_error: false,
          duration_ms: 120,
          duration_api_ms: 100,
          num_turns: 1,
          result: "Hello Qwen!",
          usage: {
            input_tokens: 120,
            output_tokens: 45,
            cache_read_input_tokens: 30,
          },
          permission_denials: [],
        };

        return mockQueryStream(
          [initMsg, delta1, delta2, assistantTool, userToolResult, resultMsg],
          { onClose: () => (closedCount += 1) },
        );
      }

      const resultMsg2: SDKResultMessageSuccess = {
        type: "result",
        subtype: "success",
        uuid: "u-res-2",
        session_id: "qwen-sess-abc",
        is_error: false,
        duration_ms: 80,
        duration_api_ms: 60,
        num_turns: 2,
        result: "Follow-up done",
        usage: { input_tokens: 50, output_tokens: 20 },
        permission_denials: [],
      };
      return mockQueryStream([resultMsg2], { onClose: () => (closedCount += 1) });
    };

    const exec = new QwenHeadlessExecutor({
      threadId: "t-1",
      launch: makeLaunch(),
      accessLevel: "auto",
      queryFactory,
    });

    const events1: HeadlessTurnEvent[] = [];
    const res1 = await exec.sendTurn("Hi", (ev) => events1.push(ev));

    expect(res1.sessionId).toBe("qwen-sess-abc");
    expect(exec.getSessionId()).toBe("qwen-sess-abc");
    expect(res1.model).toBe("qwen3-coder-plus");
    expect(res1.replyPreview).toBe("Hello Qwen!");
    expect(res1.usage).toEqual({
      input_tokens: 120,
      output_tokens: 45,
      reasoning_tokens: 0,
      cache_read_tokens: 30,
      cache_write_tokens: 0,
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
    expect(calls[0]?.options?.resume).toBeUndefined();

    const events2: HeadlessTurnEvent[] = [];
    const res2 = await exec.sendTurn("Next", (ev) => events2.push(ev));
    expect(calls[1]?.options?.resume).toBe("qwen-sess-abc");
    expect(res2.replyPreview).toBe("Follow-up done");
    expect(events2.map((e) => e.type)).toEqual(["text_delta", "completed"]);
    expect(closedCount).toBe(2);

    const flushed = await exec.stopAndFlush();
    expect(flushed.sessionId).toBe("qwen-sess-abc");
    expect(flushed.usage?.input_tokens).toBe(170);
    expect(flushed.usage?.output_tokens).toBe(65);
  });

  test("wraps canUseTool to emit permission_request events", async () => {
    const events: HeadlessTurnEvent[] = [];
    let callbackInvoked = false;

    const exec = new QwenHeadlessExecutor({
      threadId: "t-perm",
      launch: makeLaunch(),
      canUseTool: async (_toolName, input) => {
        callbackInvoked = true;
        return { behavior: "allow", updatedInput: input };
      },
      queryFactory: async ({ options }) => {
        const decision = await options?.canUseTool?.(
          "run_shell_command",
          { command: "ls" },
          { signal: new AbortController().signal },
        );
        expect(decision?.behavior).toBe("allow");
        return mockQueryStream([
          {
            type: "result",
            subtype: "success",
            uuid: "u-r",
            session_id: "s-perm",
            is_error: false,
            duration_ms: 10,
            duration_api_ms: 10,
            num_turns: 1,
            result: "ok",
            usage: { input_tokens: 1, output_tokens: 1 },
            permission_denials: [],
          },
        ]);
      },
    });

    await exec.sendTurn("list files", (ev) => events.push(ev));
    expect(callbackInvoked).toBe(true);
    expect(
      events.some((e) => e.type === "permission_request" && e.tool === "run_shell_command"),
    ).toBe(true);
  });

  test("maps SDKResultMessageError to QwenHeadlessError with retryability", async () => {
    const events: HeadlessTurnEvent[] = [];
    const errResult: SDKResultMessageError = {
      type: "result",
      subtype: "error_during_execution",
      uuid: "u-err",
      session_id: "s-err",
      is_error: true,
      duration_ms: 50,
      duration_api_ms: 40,
      num_turns: 1,
      usage: { input_tokens: 10, output_tokens: 0 },
      permission_denials: [],
      error: { message: "429 rate limit exceeded" },
    };

    const exec = new QwenHeadlessExecutor({
      threadId: "t-err",
      launch: makeLaunch(),
      queryFactory: () => mockQueryStream([errResult]),
    });

    let caught: unknown;
    try {
      await exec.sendTurn("fail", (ev) => events.push(ev));
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(QwenHeadlessError);
    expect((caught as QwenHeadlessError).code).toBe("error_during_execution");
    expect((caught as QwenHeadlessError).retryable).toBe(true);
    expect(events.some((e) => e.type === "failed" && e.retryable)).toBe(true);
  });

  test("cancel() aborts active turn and interrupts query, and stopAndFlush rejects subsequent turns", async () => {
    let interrupted = false;
    let releaseStream!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });

    const exec = new QwenHeadlessExecutor({
      threadId: "t-cancel",
      launch: makeLaunch(),
      queryFactory: ({ options }) => ({
        async *[Symbol.asyncIterator]() {
          options?.abortController?.signal.addEventListener("abort", () => releaseStream());
          await gate;
        },
        async interrupt() {
          interrupted = true;
        },
        async close() {
          releaseStream();
        },
      }),
    });

    const turnPromise = exec.sendTurn("long task");
    await new Promise((r) => setTimeout(r, 10));
    expect(exec.isRunning()).toBe(true);
    await exec.cancel();

    await expect(turnPromise).rejects.toThrow("cancelled");
    expect(interrupted).toBe(true);
    expect(exec.isRunning()).toBe(false);

    await exec.stopAndFlush();
    await expect(exec.sendTurn("after close")).rejects.toThrow("stopped");
  });
});
