import { describe, expect, test } from "bun:test";
import type { AgentResult, ClineCoreStartInput, CoreSessionEvent } from "@cline/sdk";
import type { HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import { ClinePlugin } from "./index";
import {
  ClineHeadlessError,
  ClineHeadlessExecutor,
  buildClineSdkConfig,
  type ClineSdkCoreLike,
} from "./executor";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["cline", "--key", "sk-router-123"],
    cwd: "/repo/project",
    env: { CLINE_DATA_DIR: "/tmp/cline-data" },
    unsetEnv: ["REMOVED_VAR"],
    ...overrides,
  };
}

function mockClineCore(opts: {
  sessionId?: string;
  existingSession?: boolean;
  turns: Array<{
    events: CoreSessionEvent[];
    result?: Partial<AgentResult>;
  }>;
  onStart?: (input: ClineCoreStartInput) => void;
  onAbort?: (sessionId: string) => void;
  onStop?: (sessionId: string) => void;
  onDispose?: () => void;
}): ClineSdkCoreLike {
  const sessionId = opts.sessionId ?? "cline-sess-1";
  let turnIdx = 0;
  const listeners = new Set<(event: CoreSessionEvent) => void>();

  return {
    start: async (input) => {
      opts.onStart?.(input);
      return { sessionId };
    },
    get: async (id) => (opts.existingSession ? { sessionId: id } : undefined),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    send: async () => {
      const turn = opts.turns[turnIdx++] ?? { events: [] };
      for (const ev of turn.events) {
        for (const listener of listeners) {
          listener(ev);
        }
      }
      return turn.result as AgentResult | undefined;
    },
    abort: async (id) => {
      opts.onAbort?.(id);
    },
    stop: async (id) => {
      opts.onStop?.(id);
    },
    dispose: async () => {
      opts.onDispose?.();
    },
  };
}

describe("buildClineSdkConfig", () => {
  test("translates launch spec, router --key, provider/model, effort, and accessLevel", () => {
    const readOnly = buildClineSdkConfig({
      launch: makeLaunch({
        argv: ["cline", "--key", "sk-test", "--model", "openrouter/claude-sonnet-4", "--effort", "high"],
      }),
      accessLevel: "read-only",
      sessionId: "cline-s1",
    });

    expect(readOnly.coreOptions.backendMode).toBe("local");
    expect(readOnly.mode).toBe("plan");
    expect(readOnly.startInput.config.cwd).toBe("/repo/project");
    expect(readOnly.startInput.config.providerId).toBe("openrouter");
    expect(readOnly.startInput.config.modelId).toBe("claude-sonnet-4");
    expect(readOnly.startInput.config.apiKey).toBe("sk-test");
    expect(readOnly.startInput.config.reasoningEffort).toBe("high");
    expect(readOnly.startInput.config.yolo).toBe(false);
    expect(readOnly.startInput.config.sessionId).toBe("cline-s1");

    const fullCfg = buildClineSdkConfig({
      launch: makeLaunch(),
      accessLevel: "full",
      model: "anthropic/claude-opus-4-1",
    });
    expect(fullCfg.mode).toBe("act");
    expect(fullCfg.startInput.config.yolo).toBe(true);
    expect(fullCfg.startInput.config.providerId).toBe("anthropic");
    expect(fullCfg.startInput.config.modelId).toBe("claude-opus-4-1");
    expect(fullCfg.startInput.config.apiKey).toBe("sk-router-123");
  });
});

describe("ClinePlugin.startHeadless", () => {
  test("returns ClineHeadlessExecutor by default and honors headlessFactory override", async () => {
    const plugin = new ClinePlugin({ homeDir: "/tmp/home", spacesDir: "/tmp/spaces" });
    const session = plugin.startHeadless({
      threadId: "thread-cline-1",
      cwd: "/repo/project",
      accessLevel: "auto",
      model: "anthropic/claude-sonnet-4-5",
    });

    expect(session.agent).toBe("cline");
    expect(session.threadId).toBe("thread-cline-1");
    expect(session).toBeInstanceOf(ClineHeadlessExecutor);
    expect(session.isRunning()).toBe(false);
    await session.stopAndFlush();

    let factoryCalled = false;
    const customPlugin = new ClinePlugin({
      homeDir: "/tmp/home",
      spacesDir: "/tmp/spaces",
      headlessFactory: (req, launch) => {
        factoryCalled = true;
        return new ClineHeadlessExecutor({
          threadId: req.threadId,
          launch,
          coreFactory: () => mockClineCore({ turns: [] }),
        });
      },
    });
    const customSession = customPlugin.startHeadless({
      threadId: "thread-cline-2",
      cwd: "/repo/project",
    });
    expect(factoryCalled).toBe(true);
    await customSession.stopAndFlush();
  });
});

describe("ClineHeadlessExecutor", () => {
  test("starts session once, streams text/tools/usage across turns, and stops+disposes cleanly", async () => {
    let startCalls = 0;
    let stoppedId: string | undefined;
    let disposed = false;

    const core = mockClineCore({
      sessionId: "cline-s-abc",
      onStart: () => {
        startCalls += 1;
      },
      onStop: (id) => {
        stoppedId = id;
      },
      onDispose: () => {
        disposed = true;
      },
      turns: [
        {
          events: [
            {
              type: "agent_event",
              payload: {
                sessionId: "cline-s-abc",
                event: {
                  type: "content_start",
                  contentType: "text",
                  text: "Hello ",
                },
              },
            },
            {
              type: "agent_event",
              payload: {
                sessionId: "cline-s-abc",
                event: {
                  type: "content_start",
                  contentType: "text",
                  text: "Cline!",
                },
              },
            },
            {
              type: "agent_event",
              payload: {
                sessionId: "cline-s-abc",
                event: {
                  type: "content_start",
                  contentType: "tool",
                  toolCallId: "tc-1",
                  toolName: "read_file",
                  input: { path: "README.md" },
                },
              },
            },
            {
              type: "agent_event",
              payload: {
                sessionId: "cline-s-abc",
                event: {
                  type: "content_end",
                  contentType: "tool",
                  toolCallId: "tc-1",
                  toolName: "read_file",
                  output: "# Spaces",
                },
              },
            },
            {
              type: "agent_event",
              payload: {
                sessionId: "cline-s-abc",
                event: {
                  type: "usage",
                  inputTokens: 110,
                  outputTokens: 35,
                  reasoningTokenCount: 12,
                  cacheReadTokens: 20,
                  cacheWriteTokens: 5,
                  cost: 0.015,
                  totalInputTokens: 110,
                  totalOutputTokens: 35,
                },
              },
            },
          ],
          result: {
            text: "Hello Cline!",
            model: { provider: "anthropic", id: "claude-sonnet-4-5" },
          },
        },
        {
          events: [],
          result: {
            text: "Second turn done",
            usage: {
              inputTokens: 40,
              outputTokens: 15,
              cacheReadTokens: 10,
              cacheWriteTokens: 0,
              totalCost: 0.005,
            },
            model: { provider: "anthropic", id: "claude-sonnet-4-5" },
          },
        },
      ],
    });

    const exec = new ClineHeadlessExecutor({
      threadId: "t-1",
      launch: makeLaunch(),
      accessLevel: "auto",
      coreFactory: () => core,
    });

    const events1: HeadlessTurnEvent[] = [];
    const res1 = await exec.sendTurn("First", (ev) => events1.push(ev));

    expect(startCalls).toBe(1);
    expect(res1.sessionId).toBe("cline-s-abc");
    expect(exec.getSessionId()).toBe("cline-s-abc");
    expect(res1.model).toBe("anthropic/claude-sonnet-4-5");
    expect(res1.replyPreview).toBe("Hello Cline!");
    expect(res1.usage).toEqual({
      input_tokens: 110,
      output_tokens: 35,
      reasoning_tokens: 12,
      cache_read_tokens: 20,
      cache_write_tokens: 5,
      cost_usd: 0.015,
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

    const events2: HeadlessTurnEvent[] = [];
    const res2 = await exec.sendTurn("Second", (ev) => events2.push(ev));
    expect(startCalls).toBe(1);
    expect(res2.replyPreview).toBe("Second turn done");
    expect(events2.map((e) => e.type)).toEqual(["text_delta", "completed"]);

    const flushed = await exec.stopAndFlush();
    expect(stoppedId).toBe("cline-s-abc");
    expect(disposed).toBe(true);
    expect(flushed.sessionId).toBe("cline-s-abc");
    expect(flushed.usage?.input_tokens).toBe(150);
    expect(flushed.usage?.output_tokens).toBe(50);
    expect(flushed.usage?.cost_usd).toBeCloseTo(0.02, 6);
  });

  test("resumes existing session and maps unrecoverable agent_event errors", async () => {
    let startCalls = 0;
    const core = mockClineCore({
      sessionId: "cline-existing",
      existingSession: true,
      onStart: () => {
        startCalls += 1;
      },
      turns: [
        {
          events: [
            {
              type: "agent_event",
              payload: {
                sessionId: "cline-existing",
                event: {
                  type: "error",
                  error: new Error("429 rate limit exceeded"),
                  recoverable: false,
                  iteration: 1,
                },
              },
            },
          ],
        },
      ],
    });

    const exec = new ClineHeadlessExecutor({
      threadId: "t-err",
      launch: makeLaunch(),
      sessionId: "cline-existing",
      coreFactory: () => core,
    });

    const events: HeadlessTurnEvent[] = [];
    let caught: unknown;
    try {
      await exec.sendTurn("continue", (ev) => events.push(ev));
    } catch (err) {
      caught = err;
    }

    expect(startCalls).toBe(0);
    expect(caught).toBeInstanceOf(ClineHeadlessError);
    expect((caught as ClineHeadlessError).code).toBe("agent_error");
    expect((caught as ClineHeadlessError).retryable).toBe(true);
    expect(events.some((e) => e.type === "failed" && e.retryable)).toBe(true);
  });

  test("cancel() aborts active turn and stopAndFlush rejects subsequent turns", async () => {
    let aborted = false;
    let releaseSend!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });

    const core: ClineSdkCoreLike = {
      start: async () => ({ sessionId: "cline-cancel" }),
      subscribe: () => () => {},
      send: async () => {
        await gate;
        return undefined;
      },
      abort: async () => {
        aborted = true;
        releaseSend();
      },
      stop: async () => {},
      dispose: async () => {},
    };

    const exec = new ClineHeadlessExecutor({
      threadId: "t-cancel",
      launch: makeLaunch(),
      coreFactory: () => core,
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
