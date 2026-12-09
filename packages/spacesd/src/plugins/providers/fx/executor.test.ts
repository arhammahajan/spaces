import { describe, expect, test } from "bun:test";
import type { FxSessionTurnEvent, FxTurnResult } from "libfx/node";
import type { HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import { FxPlugin } from "./index";
import {
  FxHeadlessError,
  FxHeadlessExecutor,
  buildFxAgentOptions,
  type FxSdkAgentLike,
  type FxSdkTurnLike,
} from "./executor";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["fx"],
    cwd: "/repo/project",
    env: { AI_GATEWAY_API_KEY: "gw-test-123" },
    unsetEnv: ["REMOVED_VAR"],
    ...overrides,
  };
}

function mockFxAgent(opts: {
  sessionId?: string;
  turns: Array<{
    events: FxSessionTurnEvent[];
    result?: FxTurnResult;
  }>;
  onSession?: (id?: string) => void;
  onCancel?: () => void;
  onClose?: () => void;
}): FxSdkAgentLike {
  const sessionId = opts.sessionId ?? "fx-sess-1";
  let turnIdx = 0;

  return {
    name: "default",
    session(id) {
      opts.onSession?.(id);
      return {
        id: id ?? null,
        prompt(): FxSdkTurnLike {
          const idx = turnIdx++;
          const turn = opts.turns[idx] ?? {
            events: [],
            result: { messageId: `m-${idx + 1}`, stopReason: "end_turn" },
          };
          const msgId = turn.result?.messageId ?? `m-${idx + 1}`;
          const res: FxTurnResult = turn.result ?? { messageId: msgId, stopReason: "end_turn" };
          return {
            messageId: msgId,
            accepted: Promise.resolve({ messageId: msgId, sessionId }),
            result: Promise.resolve(res),
            async *[Symbol.asyncIterator]() {
              for (const ev of turn.events) {
                yield ev;
              }
            },
          };
        },
        async cancel() {
          opts.onCancel?.();
        },
      };
    },
    async close() {
      opts.onClose?.();
    },
  };
}

describe("buildFxAgentOptions", () => {
  test("maps model, effort, apiKey, and read-only instructions", () => {
    const readOnly = buildFxAgentOptions({
      launch: makeLaunch({
        argv: ["fx", "--model", "anthropic/claude-haiku-4.5", "--effort", "high"],
      }),
      accessLevel: "read-only",
      instructions: "Be concise.",
    });

    expect(readOnly.handOffOnSigterm).toBe(false);
    expect(readOnly.apiKey).toBe("gw-test-123");
    expect(readOnly.model).toEqual({ id: "anthropic/claude-haiku-4.5", effort: "high" });
    expect(readOnly.instructions).toContain("Be concise.");
    expect(readOnly.instructions).toContain("Read-only mode");

    const routerFallback = buildFxAgentOptions({
      launch: makeLaunch({
        env: { FX_MODEL_ROUTER_SESSION: "router-key" },
        unsetEnv: ["AI_GATEWAY_API_KEY"],
      }),
      model: "openai/gpt-5",
    });
    expect(routerFallback.apiKey).toBe("router-key");
    expect(routerFallback.model).toBe("openai/gpt-5");
  });
});

describe("FxPlugin.startHeadless", () => {
  test("returns FxHeadlessExecutor by default and honors headlessFactory override", async () => {
    const plugin = new FxPlugin({ homeDir: "/tmp/home", spacesDir: "/tmp/spaces" });
    const session = plugin.startHeadless({
      threadId: "t-fx-1",
      cwd: "/repo/project",
      accessLevel: "auto",
      model: "anthropic/claude-haiku-4.5",
    });

    expect(session.agent).toBe("fx");
    expect(session.threadId).toBe("t-fx-1");
    expect(session).toBeInstanceOf(FxHeadlessExecutor);
    expect(session.isRunning()).toBe(false);
    await session.stopAndFlush();

    let factoryCalled = false;
    const customPlugin = new FxPlugin({
      homeDir: "/tmp/home",
      spacesDir: "/tmp/spaces",
      headlessFactory: (req, launch) => {
        factoryCalled = true;
        return new FxHeadlessExecutor({
          threadId: req.threadId,
          launch,
          agentFactory: () => mockFxAgent({ turns: [] }),
        });
      },
    });
    const customSession = customPlugin.startHeadless({
      threadId: "t-fx-2",
      cwd: "/repo/project",
    });
    expect(factoryCalled).toBe(true);
    await customSession.stopAndFlush();
  });
});

describe("FxHeadlessExecutor", () => {
  test("streams text deltas, tool calls/results, usage across turns, and closes cleanly", async () => {
    let closed = false;
    const agent = mockFxAgent({
      sessionId: "fx-s-abc",
      onClose: () => {
        closed = true;
      },
      turns: [
        {
          events: [
            { type: "text_delta", delta: "Hello " },
            { type: "text_delta", delta: "libfx!" },
            { type: "tool_start", id: "tc-1", name: "read_file", input: { path: "README.md" } },
            { type: "tool_end", id: "tc-1", name: "read_file", content: "# Spaces", isError: false },
          ],
          result: {
            messageId: "m-1",
            stopReason: "end_turn",
            usage: {
              inputTokens: 100,
              outputTokens: 35,
              reasoningTokens: 10,
              cacheReadTokens: 20,
              cacheWriteTokens: 5,
            },
          },
        },
        {
          events: [{ type: "text_delta", delta: "Second reply" }],
          result: {
            messageId: "m-2",
            stopReason: "end_turn",
            usage: { inputTokens: 40, outputTokens: 15 },
          },
        },
      ],
    });

    const exec = new FxHeadlessExecutor({
      threadId: "t-1",
      launch: makeLaunch(),
      model: "anthropic/claude-haiku-4.5",
      agentFactory: () => agent,
    });

    const events1: HeadlessTurnEvent[] = [];
    const res1 = await exec.sendTurn("First", (ev) => events1.push(ev));

    expect(res1.sessionId).toBe("fx-s-abc");
    expect(exec.getSessionId()).toBe("fx-s-abc");
    expect(res1.model).toBe("anthropic/claude-haiku-4.5");
    expect(res1.replyPreview).toBe("Hello libfx!");
    expect(res1.usage).toEqual({
      input_tokens: 100,
      output_tokens: 35,
      reasoning_tokens: 10,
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
    const res2 = await exec.sendTurn("Second", (ev) => events2.push(ev));
    expect(res2.replyPreview).toBe("Second reply");
    expect(events2.map((e) => e.type)).toEqual(["text_delta", "completed"]);

    const flushed = await exec.stopAndFlush();
    expect(closed).toBe(true);
    expect(flushed.sessionId).toBe("fx-s-abc");
    expect(flushed.usage?.input_tokens).toBe(140);
    expect(flushed.usage?.output_tokens).toBe(50);
  });

  test("maps error stopReason to FxHeadlessError with retryability", async () => {
    const agent = mockFxAgent({
      sessionId: "fx-err",
      turns: [
        {
          events: [],
          result: {
            messageId: "m-err",
            stopReason: "error",
            error: { name: "RateLimitError", message: "429 rate limit exceeded", code: "429" },
          },
        },
      ],
    });

    const exec = new FxHeadlessExecutor({
      threadId: "t-err",
      launch: makeLaunch(),
      agentFactory: () => agent,
    });

    const events: HeadlessTurnEvent[] = [];
    let caught: unknown;
    try {
      await exec.sendTurn("fail", (ev) => events.push(ev));
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(FxHeadlessError);
    expect((caught as FxHeadlessError).code).toBe("429");
    expect((caught as FxHeadlessError).retryable).toBe(true);
    expect(events.some((e) => e.type === "failed" && e.retryable)).toBe(true);
  });

  test("cancel() cancels active session turn and stopAndFlush rejects subsequent turns", async () => {
    let cancelled = false;
    let releaseTurn!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });

    const agent: FxSdkAgentLike = {
      name: "default",
      session() {
        return {
          id: "fx-cancel",
          prompt(_input, options): FxSdkTurnLike {
            options?.signal?.addEventListener("abort", () => releaseTurn());
            return {
              messageId: "m-c",
              accepted: Promise.resolve({ messageId: "m-c", sessionId: "fx-cancel" }),
              result: gate.then(() => ({ messageId: "m-c", stopReason: "cancelled" as const })),
              async *[Symbol.asyncIterator]() {
                await gate;
              },
            };
          },
          async cancel() {
            cancelled = true;
            releaseTurn();
          },
        };
      },
      async close() {
        releaseTurn();
      },
    };

    const exec = new FxHeadlessExecutor({
      threadId: "t-cancel",
      launch: makeLaunch(),
      agentFactory: () => agent,
    });

    const turnPromise = exec.sendTurn("long task");
    await new Promise((r) => setTimeout(r, 10));
    expect(exec.isRunning()).toBe(true);
    await exec.cancel("user cancelled");

    await expect(turnPromise).rejects.toThrow("cancelled");
    expect(cancelled).toBe(true);
    expect(exec.isRunning()).toBe(false);

    await exec.stopAndFlush();
    await expect(exec.sendTurn("after close")).rejects.toThrow("stopped");
  });
});
