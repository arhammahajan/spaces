import { describe, expect, test } from "bun:test";
import type { AgentSessionEvent, AgentSessionEventListener } from "@oh-my-pi/pi-coding-agent";
import type { HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import { OmpPlugin } from "./index";
import {
  OmpHeadlessError,
  OmpHeadlessExecutor,
  buildOmpSessionConfig,
  type OmpSdkSessionLike,
} from "./executor";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["omp"],
    cwd: "/repo/project",
    env: { OMP_AGENT_DIR: "/tmp/omp-agent" },
    unsetEnv: ["REMOVED_VAR"],
    ...overrides,
  };
}

function mockOmpSession(opts: {
  sessionId?: string;
  model?: { provider?: string; id?: string };
  turns: Array<{ events: AgentSessionEvent[] }>;
  onAbort?: () => void;
  onDispose?: () => void;
}): OmpSdkSessionLike {
  const listeners = new Set<AgentSessionEventListener>();
  let turnIdx = 0;

  return {
    sessionId: opts.sessionId ?? "omp-sess-1",
    model: opts.model,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async prompt() {
      const turn = opts.turns[turnIdx++] ?? { events: [] };
      for (const ev of turn.events) {
        for (const listener of listeners) {
          listener(ev);
        }
      }
    },
    async abort() {
      opts.onAbort?.();
    },
    async dispose() {
      opts.onDispose?.();
    },
  };
}

describe("buildOmpSessionConfig", () => {
  test("maps launch spec, model/provider, thinkingLevel, read-only tools, and env", () => {
    const readOnly = buildOmpSessionConfig({
      launch: makeLaunch({
        argv: ["omp", "--provider", "anthropic", "--model", "claude-opus-4-5", "--thinking", "high"],
      }),
      accessLevel: "read-only",
      sessionId: "omp-s1",
    });

    expect(readOnly.cwd).toBe("/repo/project");
    expect(readOnly.agentDir).toBe("/tmp/omp-agent");
    expect(readOnly.modelPattern).toBe("anthropic/claude-opus-4-5");
    expect(String(readOnly.thinkingLevel)).toBe("high");
    expect(readOnly.sessionId).toBe("omp-s1");
    expect(readOnly.toolNames).toEqual(["read", "grep", "glob", "ls"]);
    expect(readOnly.restrictToolNames).toBe(true);
    expect(readOnly.lspReadOnly).toBe(true);
    expect(readOnly.persistSession).toBe(true);

    const noSession = buildOmpSessionConfig({
      launch: makeLaunch({ argv: ["omp", "--no-session", "--tools", "read,bash"] }),
      accessLevel: "full",
    });
    expect(noSession.persistSession).toBe(false);
    expect(noSession.toolNames).toEqual(["read", "bash"]);
    expect(noSession.restrictToolNames).toBeUndefined();
  });
});

describe("OmpPlugin.startHeadless", () => {
  test("returns OmpHeadlessExecutor by default and honors headlessFactory override", async () => {
    const plugin = new OmpPlugin({ homeDir: "/tmp/home", spacesDir: "/tmp/spaces" });
    const session = plugin.startHeadless({
      threadId: "thread-omp-1",
      cwd: "/repo/project",
      accessLevel: "auto",
      model: "anthropic/claude-opus-4-5",
    });

    expect(session.agent).toBe("omp");
    expect(session.threadId).toBe("thread-omp-1");
    expect(session).toBeInstanceOf(OmpHeadlessExecutor);
    expect(session.isRunning()).toBe(false);
    await session.stopAndFlush();

    let factoryCalled = false;
    const customPlugin = new OmpPlugin({
      homeDir: "/tmp/home",
      spacesDir: "/tmp/spaces",
      headlessFactory: (req, launch) => {
        factoryCalled = true;
        return new OmpHeadlessExecutor({
          threadId: req.threadId,
          launch,
          sessionFactory: () => mockOmpSession({ turns: [] }),
        });
      },
    });
    const customSession = customPlugin.startHeadless({
      threadId: "thread-omp-2",
      cwd: "/repo/project",
    });
    expect(factoryCalled).toBe(true);
    await customSession.stopAndFlush();
  });
});

describe("OmpHeadlessExecutor", () => {
  test("creates session once, streams text/tools/usage across turns, and disposes on stopAndFlush", async () => {
    let factoryCalls = 0;
    let disposed = false;

    const session = mockOmpSession({
      sessionId: "omp-s-abc",
      model: { provider: "anthropic", id: "claude-opus-4-5" },
      onDispose: () => {
        disposed = true;
      },
      turns: [
        {
          events: [
            {
              type: "message_update",
              message: { role: "assistant", content: [] },
              assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hello " },
            } as unknown as AgentSessionEvent,
            {
              type: "message_update",
              message: { role: "assistant", content: [] },
              assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "OMP!" },
            } as unknown as AgentSessionEvent,
            {
              type: "tool_execution_start",
              toolCallId: "tc-1",
              toolName: "read",
              args: { path: "README.md" },
            } as unknown as AgentSessionEvent,
            {
              type: "tool_execution_end",
              toolCallId: "tc-1",
              toolName: "read",
              result: { content: [{ type: "text", text: "# Spaces" }] },
              isError: false,
            } as unknown as AgentSessionEvent,
            {
              type: "message_end",
              message: {
                role: "assistant",
                provider: "anthropic",
                model: "claude-opus-4-5",
                content: [{ type: "text", text: "Hello OMP!" }],
                usage: {
                  input: 130,
                  output: 42,
                  cacheRead: 25,
                  cacheWrite: 10,
                  cost: { total: 0.018 },
                },
                stopReason: "stop",
              },
            } as unknown as AgentSessionEvent,
          ],
        },
        {
          events: [
            {
              type: "message_end",
              message: {
                role: "assistant",
                provider: "anthropic",
                model: "claude-opus-4-5",
                content: [{ type: "text", text: "Second reply" }],
                usage: {
                  input: 50,
                  output: 20,
                  cacheRead: 0,
                  cacheWrite: 0,
                  cost: { total: 0.004 },
                },
                stopReason: "stop",
              },
            } as unknown as AgentSessionEvent,
          ],
        },
      ],
    });

    const exec = new OmpHeadlessExecutor({
      threadId: "t-1",
      launch: makeLaunch(),
      accessLevel: "auto",
      sessionFactory: () => {
        factoryCalls += 1;
        return session;
      },
    });

    const events1: HeadlessTurnEvent[] = [];
    const res1 = await exec.sendTurn("First", (ev) => events1.push(ev));

    expect(factoryCalls).toBe(1);
    expect(res1.sessionId).toBe("omp-s-abc");
    expect(exec.getSessionId()).toBe("omp-s-abc");
    expect(res1.model).toBe("anthropic/claude-opus-4-5");
    expect(res1.replyPreview).toBe("Hello OMP!");
    expect(res1.usage).toEqual({
      input_tokens: 130,
      output_tokens: 42,
      reasoning_tokens: 0,
      cache_read_tokens: 25,
      cache_write_tokens: 10,
      cost_usd: 0.018,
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
    expect(factoryCalls).toBe(1);
    expect(res2.replyPreview).toBe("Second reply");
    expect(events2.map((e) => e.type)).toEqual(["text_delta", "completed"]);

    const flushed = await exec.stopAndFlush();
    expect(disposed).toBe(true);
    expect(flushed.sessionId).toBe("omp-s-abc");
    expect(flushed.usage?.input_tokens).toBe(180);
    expect(flushed.usage?.output_tokens).toBe(62);
    expect(flushed.usage?.cost_usd).toBeCloseTo(0.022, 6);
  });

  test("maps assistant stopReason=error to OmpHeadlessError with retryability", async () => {
    const session = mockOmpSession({
      sessionId: "omp-err",
      turns: [
        {
          events: [
            {
              type: "message_end",
              message: {
                role: "assistant",
                content: [],
                stopReason: "error",
                errorMessage: "429 rate limit exceeded",
              },
            } as unknown as AgentSessionEvent,
          ],
        },
      ],
    });

    const exec = new OmpHeadlessExecutor({
      threadId: "t-err",
      launch: makeLaunch(),
      sessionFactory: () => session,
    });

    const events: HeadlessTurnEvent[] = [];
    let caught: unknown;
    try {
      await exec.sendTurn("fail", (ev) => events.push(ev));
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OmpHeadlessError);
    expect((caught as OmpHeadlessError).code).toBe("assistant_error");
    expect((caught as OmpHeadlessError).retryable).toBe(true);
    expect(events.some((e) => e.type === "failed" && e.retryable)).toBe(true);
  });

  test("cancel() aborts active turn and stopAndFlush rejects subsequent turns", async () => {
    let aborted = false;
    let releasePrompt!: () => void;
    const gate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });

    const session: OmpSdkSessionLike = {
      sessionId: "omp-cancel",
      subscribe: () => () => {},
      async prompt() {
        await gate;
      },
      async abort() {
        aborted = true;
        releasePrompt();
      },
      async dispose() {
        releasePrompt();
      },
    };

    const exec = new OmpHeadlessExecutor({
      threadId: "t-cancel",
      launch: makeLaunch(),
      sessionFactory: () => session,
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
