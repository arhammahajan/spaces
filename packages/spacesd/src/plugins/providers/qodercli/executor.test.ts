import { describe, expect, test } from "bun:test";
import type { Options as QoderSdkOptions, SDKMessage } from "@qoder-ai/qoder-agent-sdk";
import type { HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import { QoderCliPlugin } from "./index";
import {
  QoderHeadlessError,
  QoderHeadlessExecutor,
  buildQoderSdkOptions,
  type QoderQueryFactory,
  type QoderSdkQueryLike,
} from "./executor";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["qodercli"],
    cwd: "/repo/project",
    env: {},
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
): QoderSdkQueryLike {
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

describe("buildQoderSdkOptions", () => {
  test("maps access levels, auth, model, proxy, custom binary, and extraArgs", () => {
    const readOnly = buildQoderSdkOptions({
      launch: makeLaunch({
        argv: [
          "/opt/bin/qodercli-custom",
          "--model",
          "performance",
          "--proxy",
          "http://127.0.0.1:8080",
          "--max-turns",
          "10",
        ],
        env: { QODER_PERSONAL_ACCESS_TOKEN: "pat-123" },
      }),
      accessLevel: "read-only",
      sessionId: "qoder-s1",
      resume: false,
    });

    expect(readOnly.cwd).toBe("/repo/project");
    expect(readOnly.pathToQoderCLIExecutable).toBe("/opt/bin/qodercli-custom");
    expect(readOnly.permissionMode).toBe("plan");
    expect(readOnly.planMode).toBe(true);
    expect(readOnly.model).toBe("performance");
    expect(readOnly.proxy).toBe("http://127.0.0.1:8080");
    expect(readOnly.extraArgs).toEqual({ "max-turns": "10" });
    expect(readOnly.auth).toEqual({
      type: "accessToken",
      accessToken: { envVar: "QODER_PERSONAL_ACCESS_TOKEN" },
    });
    expect(readOnly.sessionId).toBe("qoder-s1");
    expect(readOnly.resume).toBeUndefined();

    const fullOpts = buildQoderSdkOptions({
      launch: makeLaunch({ unsetEnv: ["QODER_PERSONAL_ACCESS_TOKEN"] }),
      accessLevel: "full",
      sessionId: "qoder-s1",
      resume: true,
    });
    expect(fullOpts.pathToQoderCLIExecutable).toBeUndefined();
    expect(fullOpts.permissionMode).toBe("bypassPermissions");
    expect(fullOpts.allowDangerouslySkipPermissions).toBe(true);
    expect(fullOpts.auth).toEqual({ type: "qodercli" });
    expect(fullOpts.resume).toBe("qoder-s1");
    expect(fullOpts.sessionId).toBeUndefined();
  });
});

describe("QoderCliPlugin.startHeadless", () => {
  test("returns QoderHeadlessExecutor by default and honors headlessFactory override", async () => {
    const plugin = new QoderCliPlugin({ homeDir: "/tmp/home", spacesDir: "/tmp/spaces" });
    const session = plugin.startHeadless({
      threadId: "t-qoder-1",
      cwd: "/repo/project",
      accessLevel: "auto",
      model: "performance",
    });

    expect(session.agent).toBe("qodercli");
    expect(session.threadId).toBe("t-qoder-1");
    expect(session).toBeInstanceOf(QoderHeadlessExecutor);
    expect(session.isRunning()).toBe(false);
    await session.stopAndFlush();

    let factoryCalled = false;
    const customPlugin = new QoderCliPlugin({
      homeDir: "/tmp/home",
      spacesDir: "/tmp/spaces",
      headlessFactory: (req, launch) => {
        factoryCalled = true;
        return new QoderHeadlessExecutor({
          threadId: req.threadId,
          launch,
          queryFactory: () => mockQueryStream([]),
        });
      },
    });
    const customSession = customPlugin.startHeadless({
      threadId: "t-qoder-2",
      cwd: "/repo/project",
    });
    expect(factoryCalled).toBe(true);
    await customSession.stopAndFlush();
  });
});

describe("QoderHeadlessExecutor", () => {
  test("streams deltas, tool calls/results, usage, and resumes session_id across turns", async () => {
    const calls: Array<{ prompt: string; options?: QoderSdkOptions }> = [];
    let closedCount = 0;

    const queryFactory: QoderQueryFactory = (params) => {
      calls.push(params);
      if (calls.length === 1) {
        return mockQueryStream(
          [
            {
              type: "system",
              subtype: "init",
              session_id: "qoder-sess-abc",
              model: "qoder-pro",
              permissionMode: "acceptEdits",
            } as unknown as SDKMessage,
            {
              type: "stream_event",
              session_id: "qoder-sess-abc",
              event: {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: "Hello " },
              },
            } as unknown as SDKMessage,
            {
              type: "stream_event",
              session_id: "qoder-sess-abc",
              event: {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: "Qoder!" },
              },
            } as unknown as SDKMessage,
            {
              type: "assistant",
              session_id: "qoder-sess-abc",
              message: {
                model: "qoder-pro",
                content: [
                  { type: "tool_use", id: "call-1", name: "Read", input: { path: "README.md" } },
                ],
              },
            } as unknown as SDKMessage,
            {
              type: "user",
              session_id: "qoder-sess-abc",
              parent_tool_use_id: null,
              message: {
                role: "user",
                content: [
                  { type: "tool_result", tool_use_id: "call-1", content: "# Spaces", is_error: false },
                ],
              },
            } as unknown as SDKMessage,
            {
              type: "result",
              subtype: "success",
              session_id: "qoder-sess-abc",
              is_error: false,
              result: "Hello Qoder!",
              total_cost_usd: 0.014,
              usage: {
                input_tokens: 100,
                output_tokens: 35,
                cache_read_input_tokens: 20,
                cache_creation_input_tokens: 5,
              },
              modelUsage: {},
              permission_denials: [],
            } as unknown as SDKMessage,
          ],
          { onClose: () => (closedCount += 1) },
        );
      }

      return mockQueryStream(
        [
          {
            type: "result",
            subtype: "success",
            session_id: "qoder-sess-abc",
            is_error: false,
            result: "Follow-up reply",
            total_cost_usd: 0.006,
            usage: { input_tokens: 50, output_tokens: 15 },
            modelUsage: {},
            permission_denials: [],
          } as unknown as SDKMessage,
        ],
        { onClose: () => (closedCount += 1) },
      );
    };

    const exec = new QoderHeadlessExecutor({
      threadId: "t-1",
      launch: makeLaunch(),
      accessLevel: "auto",
      queryFactory,
    });

    const events1: HeadlessTurnEvent[] = [];
    const res1 = await exec.sendTurn("First", (ev) => events1.push(ev));

    expect(res1.sessionId).toBe("qoder-sess-abc");
    expect(exec.getSessionId()).toBe("qoder-sess-abc");
    expect(res1.model).toBe("qoder-pro");
    expect(res1.replyPreview).toBe("Hello Qoder!");
    expect(res1.usage).toEqual({
      input_tokens: 100,
      output_tokens: 35,
      reasoning_tokens: 0,
      cache_read_tokens: 20,
      cache_write_tokens: 5,
      cost_usd: 0.014,
      cost_priced: true,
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
    const res2 = await exec.sendTurn("Second", (ev) => events2.push(ev));
    expect(calls[1]?.options?.resume).toBe("qoder-sess-abc");
    expect(res2.replyPreview).toBe("Follow-up reply");
    expect(events2.map((e) => e.type)).toEqual(["text_delta", "completed"]);
    expect(closedCount).toBe(2);

    const flushed = await exec.stopAndFlush();
    expect(flushed.sessionId).toBe("qoder-sess-abc");
    expect(flushed.usage?.input_tokens).toBe(150);
    expect(flushed.usage?.cost_usd).toBeCloseTo(0.02, 6);
  });

  test("maps SDKResultError to QoderHeadlessError with retryability", async () => {
    const events: HeadlessTurnEvent[] = [];
    const exec = new QoderHeadlessExecutor({
      threadId: "t-err",
      launch: makeLaunch(),
      queryFactory: () =>
        mockQueryStream([
          {
            type: "result",
            subtype: "error_during_execution",
            session_id: "qoder-err",
            is_error: true,
            errors: ["429 rate limit exceeded"],
            total_cost_usd: 0,
            usage: { input_tokens: 10, output_tokens: 0 },
            modelUsage: {},
            permission_denials: [],
          } as unknown as SDKMessage,
        ]),
    });

    let caught: unknown;
    try {
      await exec.sendTurn("fail", (ev) => events.push(ev));
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(QoderHeadlessError);
    expect((caught as QoderHeadlessError).code).toBe("error_during_execution");
    expect((caught as QoderHeadlessError).retryable).toBe(true);
    expect(events.some((e) => e.type === "failed" && e.retryable)).toBe(true);
  });

  test("cancel() aborts active turn and interrupts query, and stopAndFlush rejects subsequent turns", async () => {
    let interrupted = false;
    let releaseStream!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });

    const exec = new QoderHeadlessExecutor({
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
    await exec.cancel("user cancelled");

    await expect(turnPromise).rejects.toThrow("cancelled");
    expect(interrupted).toBe(true);
    expect(exec.isRunning()).toBe(false);

    await exec.stopAndFlush();
    await expect(exec.sendTurn("after close")).rejects.toThrow("stopped");
  });
});
