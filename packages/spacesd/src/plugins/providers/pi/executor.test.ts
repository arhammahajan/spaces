import { describe, expect, test } from "bun:test";
import type { AgentSessionEvent, AgentSessionEventListener } from "@earendil-works/pi-coding-agent";
import type { HeadlessSession, HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import {
  buildPiSdkConfig,
  encodePiDefaultSessionDir,
  PiHeadlessError,
  PiHeadlessExecutor,
  type PiResolvedSessionConfig,
  type PiSdkSessionLike,
  type PiSessionFactory,
} from "./executor";
import { PiPlugin } from "./index";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["pi"],
    env: {},
    unsetEnv: [],
    cwd: "/tmp/pi-sdk-test",
    ...overrides,
  };
}

interface MockPiSessionController {
  session: PiSdkSessionLike;
  prompts: string[];
  abortCount: () => number;
  disposeCount: () => number;
}

function makeMockSession(opts: {
  sessionId?: string;
  model?: { provider?: string; id?: string };
  lastAssistantText?: string;
  onPrompt: (
    prompt: string,
    emit: (event: AgentSessionEvent) => void,
    signal: { isAborted: () => boolean; waitForAbort: Promise<void> },
  ) => Promise<void>;
}): MockPiSessionController {
  const listeners = new Set<AgentSessionEventListener>();
  const prompts: string[] = [];
  let aborted = false;
  let aborts = 0;
  let disposes = 0;
  let resolveAbort!: () => void;
  let waitForAbort = new Promise<void>((resolve) => {
    resolveAbort = resolve;
  });

  const emit = (event: AgentSessionEvent) => {
    for (const listener of listeners) {
      listener(event);
    }
  };

  const session: PiSdkSessionLike = {
    sessionId: opts.sessionId ?? "pi-sess-1",
    model: opts.model,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async prompt(text) {
      prompts.push(text);
      aborted = false;
      waitForAbort = new Promise<void>((resolve) => {
        resolveAbort = resolve;
      });
      await opts.onPrompt(text, emit, {
        isAborted: () => aborted,
        waitForAbort,
      });
    },
    async abort() {
      aborts += 1;
      aborted = true;
      resolveAbort();
    },
    dispose() {
      disposes += 1;
      listeners.clear();
    },
    getLastAssistantText() {
      return opts.lastAssistantText;
    },
  };

  return {
    session,
    prompts,
    abortCount: () => aborts,
    disposeCount: () => disposes,
  };
}

describe("buildPiSdkConfig (@earendil-works/pi-coding-agent)", () => {
  test("translates launch spec, env/unsetEnv, agentDir, derived sessionDir, model, effort, and CLI flags", () => {
    const prevDrop = process.env.SPACES_PI_DROP_TEST;
    process.env.SPACES_PI_DROP_TEST = "remove-me";
    try {
      const launch = makeLaunch({
        argv: [
          "pi",
          "--provider",
          "anthropic",
          "--model",
          "claude-haiku-4-5",
          "--thinking",
          "low",
          "--exclude-tools",
          "bash,write",
          "--continue",
        ],
        env: {
          PI_CODING_AGENT_DIR: "/home/u/.spaces/profiles/pi/work",
          CUSTOM_PI_VAR: "1",
        },
        unsetEnv: ["SPACES_PI_DROP_TEST"],
        cwd: "/work/repo",
      });

      const cfg = buildPiSdkConfig({
        launch,
        sessionId: "pi-sess-abc",
        accessLevel: "read-only",
        model: "anthropic/claude-sonnet-4-5",
        effort: "high",
      });

      expect(cfg.cwd).toBe("/work/repo");
      expect(cfg.agentDir).toBe("/home/u/.spaces/profiles/pi/work");
      expect(cfg.sessionDir).toBe(
        encodePiDefaultSessionDir("/work/repo", "/home/u/.spaces/profiles/pi/work"),
      );
      expect(cfg.sessionId).toBe("pi-sess-abc");
      expect(cfg.continueSession).toBe(true);
      expect(cfg.persistSession).toBe(true);
      expect(cfg.provider).toBe("anthropic");
      expect(cfg.model).toBe("anthropic/claude-sonnet-4-5");
      expect(cfg.thinkingLevel).toBe("high");
      expect(cfg.tools).toEqual(["read", "grep", "find", "ls"]);
      expect(cfg.excludeTools).toEqual(["bash", "write"]);
      expect(cfg.env.CUSTOM_PI_VAR).toBe("1");
      expect(cfg.env.SPACES_PI_DROP_TEST).toBeUndefined();
    } finally {
      if (prevDrop === undefined) {
        delete process.env.SPACES_PI_DROP_TEST;
      } else {
        process.env.SPACES_PI_DROP_TEST = prevDrop;
      }
    }
  });

  test("honors --no-tools, --no-session, explicit --tools, and explicit --session-dir", () => {
    const noToolsCfg = buildPiSdkConfig({
      launch: makeLaunch({
        argv: ["pi", "--no-tools", "--no-session", "--session-dir=/tmp/custom-sessions"],
      }),
      accessLevel: "read-only",
    });
    expect(noToolsCfg.noTools).toBe("all");
    expect(noToolsCfg.tools).toBeUndefined();
    expect(noToolsCfg.persistSession).toBe(false);
    expect(noToolsCfg.sessionDir).toBe("/tmp/custom-sessions");

    const explicitToolsCfg = buildPiSdkConfig({
      launch: makeLaunch({
        argv: ["pi", "--tools=read,bash", "-m", "openai/gpt-5", "--session=sess-from-argv"],
      }),
      accessLevel: "read-only",
    });
    expect(explicitToolsCfg.tools).toEqual(["read", "bash"]);
    expect(explicitToolsCfg.model).toBe("openai/gpt-5");
    expect(explicitToolsCfg.sessionId).toBe("sess-from-argv");
  });
});

describe("PiPlugin.startHeadless", () => {
  test("returns PiHeadlessExecutor by default and delegates to headlessFactory when configured", () => {
    const bare = new PiPlugin();
    const defaultSession = bare.startHeadless({
      threadId: "t-pi-1",
      cwd: "/tmp/repo",
      sessionId: "sess-1",
      model: "anthropic/claude-sonnet-4-5",
      effort: "medium",
    });
    expect(defaultSession).toBeInstanceOf(PiHeadlessExecutor);
    expect(defaultSession.agent).toBe("pi");
    expect(defaultSession.threadId).toBe("t-pi-1");
    expect(defaultSession.getSessionId()).toBe("sess-1");

    const calls: Array<{ threadId: string; cwd: string }> = [];
    const fakeSession: HeadlessSession = {
      agent: "pi",
      threadId: "t-custom",
      getSessionId: () => "custom-sess",
      isRunning: () => false,
      sendTurn: async () => ({ sessionId: "custom-sess" }),
      cancel: async () => {},
      stopAndFlush: async () => ({ sessionId: "custom-sess" }),
    };
    const wired = new PiPlugin({
      headlessFactory: (req, launch) => {
        calls.push({ threadId: req.threadId, cwd: launch.cwd });
        return fakeSession;
      },
    });
    const delegated = wired.startHeadless({ threadId: "t-custom", cwd: "/tmp/work" });
    expect(delegated).toBe(fakeSession);
    expect(calls).toEqual([{ threadId: "t-custom", cwd: "/tmp/work" }]);
  });
});

describe("PiHeadlessExecutor (@earendil-works/pi-coding-agent)", () => {
  test("streams text deltas, tool use/result, usage, and completion across multiple turns", async () => {
    const seenConfigs: PiResolvedSessionConfig[] = [];
    let turnIndex = 0;

    const mock = makeMockSession({
      sessionId: "pi-sess-42",
      model: { provider: "anthropic", id: "claude-sonnet-4-5" },
      onPrompt: async (_prompt, emit) => {
        turnIndex += 1;
        if (turnIndex === 1) {
          emit({
            type: "message_update",
            message: {} as any,
            assistantMessageEvent: {
              type: "text_delta",
              contentIndex: 0,
              delta: "Checking ",
              partial: {} as any,
            },
          });
          emit({
            type: "message_update",
            message: {} as any,
            assistantMessageEvent: {
              type: "text_delta",
              contentIndex: 0,
              delta: "files...",
              partial: {} as any,
            },
          });
          emit({
            type: "tool_execution_start",
            toolCallId: "tc-1",
            toolName: "read",
            args: { path: "README.md" },
          });
          emit({
            type: "tool_execution_end",
            toolCallId: "tc-1",
            toolName: "read",
            result: { content: [{ type: "text", text: "# Spaces" }], details: {} },
            isError: false,
          });
          emit({
            type: "message_end",
            message: {
              role: "assistant",
              provider: "anthropic",
              model: "claude-sonnet-4-5",
              content: [{ type: "text", text: "Checking files..." }],
              usage: {
                input: 120,
                output: 45,
                reasoning: 10,
                cacheRead: 30,
                cacheWrite: 15,
                totalTokens: 210,
                cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
              },
              stopReason: "stop",
              timestamp: Date.now(),
            } as any,
          });
        } else {
          emit({
            type: "message_end",
            message: {
              role: "assistant",
              provider: "anthropic",
              model: "claude-sonnet-4-5",
              content: [{ type: "text", text: "Second turn reply" }],
              usage: {
                input: 80,
                output: 20,
                cacheRead: 10,
                cacheWrite: 0,
                totalTokens: 110,
                cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
              },
              stopReason: "stop",
              timestamp: Date.now(),
            } as any,
          });
        }
      },
    });

    const factory: PiSessionFactory = (cfg) => {
      seenConfigs.push(cfg);
      return mock.session;
    };

    const exec = new PiHeadlessExecutor({
      threadId: "t-pi-stream",
      launch: makeLaunch({ cwd: "/work/app" }),
      accessLevel: "auto",
      sessionFactory: factory,
    });

    const events1: HeadlessTurnEvent[] = [];
    const events2: HeadlessTurnEvent[] = [];

    // Enqueue two turns concurrently to verify sequential pumping and session reuse.
    const [res1, res2] = await Promise.all([
      exec.sendTurn("Inspect README", (ev) => events1.push(ev)),
      exec.sendTurn("Follow up", (ev) => events2.push(ev)),
    ]);

    expect(seenConfigs).toHaveLength(1);
    expect(mock.prompts).toEqual(["Inspect README", "Follow up"]);

    expect(res1).toEqual({
      sessionId: "pi-sess-42",
      replyPreview: "Checking files...",
      model: "anthropic/claude-sonnet-4-5",
      usage: {
        input_tokens: 120,
        output_tokens: 45,
        reasoning_tokens: 10,
        cache_read_tokens: 30,
        cache_write_tokens: 15,
        cost_usd: 0.003,
        cost_priced: true,
      },
    });

    expect(events1).toEqual([
      { type: "session_init", sessionId: "pi-sess-42", model: "anthropic/claude-sonnet-4-5" },
      { type: "text_delta", text: "Checking " },
      { type: "text_delta", text: "files..." },
      { type: "tool_use", id: "tc-1", name: "read", input: { path: "README.md" } },
      { type: "tool_result", id: "tc-1", output: "# Spaces", isError: false },
      { type: "completed", ...res1 },
    ]);

    expect(res2).toEqual({
      sessionId: "pi-sess-42",
      replyPreview: "Second turn reply",
      model: "anthropic/claude-sonnet-4-5",
      usage: {
        input_tokens: 80,
        output_tokens: 20,
        reasoning_tokens: 0,
        cache_read_tokens: 10,
        cache_write_tokens: 0,
        cost_usd: 0.002,
        cost_priced: true,
      },
    });
    // session_init is emitted once when the AgentSession starts.
    expect(events2.some((e) => e.type === "session_init")).toBe(false);

    const flushed = await exec.stopAndFlush();
    expect(mock.disposeCount()).toBe(1);
    expect(flushed).toEqual({
      sessionId: "pi-sess-42",
      usage: {
        input_tokens: 200,
        output_tokens: 65,
        reasoning_tokens: 10,
        cache_read_tokens: 40,
        cache_write_tokens: 15,
        cost_usd: 0.005,
        cost_priced: true,
      },
    });

    await expect(exec.sendTurn("After stop")).rejects.toMatchObject({
      name: "PiHeadlessError",
      code: "session_stopped",
    });
  });

  test("maps assistant error stopReason and classifies retryable rate-limit failures", async () => {
    const mock = makeMockSession({
      sessionId: "pi-sess-err",
      onPrompt: async (_prompt, emit) => {
        emit({
          type: "message_end",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            content: [],
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "error",
            errorMessage: "429 rate limit exceeded",
            timestamp: Date.now(),
          } as any,
        });
      },
    });

    const exec = new PiHeadlessExecutor({
      threadId: "t-pi-err",
      launch: makeLaunch(),
      sessionFactory: () => mock.session,
    });

    const events: HeadlessTurnEvent[] = [];
    let caught: unknown;
    try {
      await exec.sendTurn("Trigger error", (ev) => events.push(ev));
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PiHeadlessError);
    expect((caught as PiHeadlessError).code).toBe("pi_error");
    expect((caught as PiHeadlessError).retryable).toBe(true);
    expect(events.filter((e) => e.type === "failed")).toEqual([
      {
        type: "failed",
        code: "pi_error",
        message: "429 rate limit exceeded",
        retryable: true,
      },
    ]);
  });

  test("cancel() aborts active turn and rejects queued turns", async () => {
    const mock = makeMockSession({
      sessionId: "pi-sess-cancel",
      onPrompt: async (_prompt, _emit, signal) => {
        await signal.waitForAbort;
      },
    });

    const exec = new PiHeadlessExecutor({
      threadId: "t-pi-cancel",
      launch: makeLaunch(),
      sessionFactory: () => mock.session,
    });

    const events1: HeadlessTurnEvent[] = [];
    const p1 = exec.sendTurn("Long running", (ev) => events1.push(ev));
    const p2 = exec.sendTurn("Queued turn");

    await Bun.sleep(10);
    expect(exec.isRunning()).toBe(true);

    await exec.cancel("user interrupted");

    await expect(p1).rejects.toMatchObject({
      name: "PiHeadlessError",
      code: "cancelled",
      retryable: false,
    });
    await expect(p2).rejects.toMatchObject({
      name: "PiHeadlessError",
      code: "cancelled",
      retryable: false,
    });
    expect(mock.abortCount()).toBe(1);
    expect(exec.isRunning()).toBe(false);
    expect(events1.some((e) => e.type === "failed" && e.code === "cancelled")).toBe(true);
  });
});
