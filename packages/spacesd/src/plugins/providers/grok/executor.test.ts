import { describe, expect, test } from "bun:test";
import type { RunResult, SDKMessage, SendOptions } from "@cursor/sdk";
import type { HeadlessSession, HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import {
  buildGrokSdkConfig,
  GrokHeadlessError,
  GrokHeadlessExecutor,
  type GrokAgentFactory,
  type GrokResolvedAgentConfig,
  type GrokSdkAgentLike,
  type GrokSdkRunLike,
} from "./executor";
import { GrokPlugin } from "./index";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["grok"],
    env: {},
    unsetEnv: [],
    cwd: "/tmp/grok-sdk-test",
    ...overrides,
  };
}

interface MockGrokAgentController {
  agent: GrokSdkAgentLike;
  prompts: string[];
  sendOptions: Array<SendOptions | undefined>;
  cancelCount: () => number;
  closeCount: () => number;
}

function makeMockAgent(opts: {
  agentId?: string;
  model?: { id: string };
  onSend: (
    prompt: string,
    sendOptions: SendOptions | undefined,
    hooks: { waitForCancel: Promise<void>; isCancelled: () => boolean },
  ) => {
    messages: SDKMessage[];
    deltas?: string[];
    result: RunResult;
    waitUntilCancelled?: boolean;
  };
}): MockGrokAgentController {
  const prompts: string[] = [];
  const sendOptions: Array<SendOptions | undefined> = [];
  let cancels = 0;
  let closes = 0;
  let runSeq = 0;

  const agent: GrokSdkAgentLike = {
    agentId: opts.agentId ?? "grok-agent-1",
    model: opts.model,
    async send(message, options) {
      prompts.push(message);
      sendOptions.push(options);
      runSeq += 1;
      const runId = `run-${runSeq}`;

      let cancelled = false;
      let resolveCancel!: () => void;
      const waitForCancel = new Promise<void>((resolve) => {
        resolveCancel = resolve;
      });

      const plan = opts.onSend(message, options, {
        waitForCancel,
        isCancelled: () => cancelled,
      });

      const run: GrokSdkRunLike = {
        id: runId,
        agentId: agent.agentId,
        async *stream() {
          if (plan.deltas && options?.onDelta) {
            for (const text of plan.deltas) {
              if (cancelled) return;
              await options.onDelta({ update: { type: "text-delta", text } as any });
            }
          }
          for (const msg of plan.messages) {
            if (cancelled) return;
            yield msg;
          }
          if (plan.waitUntilCancelled) {
            await waitForCancel;
          }
        },
        async wait() {
          if (plan.waitUntilCancelled) {
            await waitForCancel;
          }
          return cancelled
            ? { id: runId, status: "cancelled" }
            : plan.result;
        },
        async cancel() {
          cancels += 1;
          cancelled = true;
          resolveCancel();
        },
      };

      return run;
    },
    close() {
      closes += 1;
    },
  };

  return {
    agent,
    prompts,
    sendOptions,
    cancelCount: () => cancels,
    closeCount: () => closes,
  };
}

describe("buildGrokSdkConfig (@cursor/sdk / Grok Build Agent SDK)", () => {
  test("translates launch spec, env/unsetEnv, apiKey, model/effort, accessLevel, and CLI flags", () => {
    const prevDrop = process.env.SPACES_GROK_DROP_TEST;
    process.env.SPACES_GROK_DROP_TEST = "remove-me";
    try {
      const launch = makeLaunch({
        argv: [
          "/home/u/.local/bin/grok",
          "--model",
          "grok-code-fast",
          "--effort",
          "low",
          "--disallowed-tools",
          "delete,shell",
          "--resume",
          "sess-from-argv",
        ],
        env: {
          GROK_BUILD_API_KEY: "gb-secret-123",
          CUSTOM_GROK_VAR: "1",
        },
        unsetEnv: ["SPACES_GROK_DROP_TEST"],
        cwd: "/work/repo",
      });

      const cfg = buildGrokSdkConfig({
        launch,
        sessionId: "grok-sess-override",
        accessLevel: "read-only",
        model: "grok-4",
        effort: "high",
      });

      expect(cfg.cwd).toBe("/work/repo");
      expect(cfg.sessionId).toBe("grok-sess-override");
      expect(cfg.apiKey).toBe("gb-secret-123");
      expect(cfg.model).toEqual({
        id: "grok-4",
        params: [{ id: "reasoning_effort", value: "high" }],
      });
      expect(cfg.mode).toBe("plan");
      expect(cfg.tools).toEqual(["read", "grep", "glob", "ls", "readLints", "semSearch"]);
      expect(cfg.disallowedTools).toEqual(["delete", "shell"]);
      expect(cfg.env.CUSTOM_GROK_VAR).toBe("1");
      expect(cfg.env.SPACES_GROK_DROP_TEST).toBeUndefined();
    } finally {
      if (prevDrop === undefined) {
        delete process.env.SPACES_GROK_DROP_TEST;
      } else {
        process.env.SPACES_GROK_DROP_TEST = prevDrop;
      }
    }
  });

  test("maps auto, full, and --yolo access modes", () => {
    const autoCfg = buildGrokSdkConfig({ launch: makeLaunch(), accessLevel: "auto" });
    expect(autoCfg.mode).toBe("agent");
    expect(autoCfg.autoReview).toBe(true);

    const fullCfg = buildGrokSdkConfig({ launch: makeLaunch(), accessLevel: "full" });
    expect(fullCfg.mode).toBe("agent");
    expect(fullCfg.autoReview).toBe(false);

    const yoloCfg = buildGrokSdkConfig({ launch: makeLaunch({ argv: ["grok", "--yolo"] }) });
    expect(yoloCfg.mode).toBe("agent");
    expect(yoloCfg.autoReview).toBe(false);
  });
});

describe("GrokPlugin.startHeadless", () => {
  test("returns GrokHeadlessExecutor by default and delegates to headlessFactory when configured", () => {
    const bare = new GrokPlugin();
    const defaultSession = bare.startHeadless({
      threadId: "t-grok-1",
      cwd: "/tmp/repo",
      sessionId: "grok-1",
      model: "grok-4",
      effort: "medium",
    });
    expect(defaultSession).toBeInstanceOf(GrokHeadlessExecutor);
    expect(defaultSession.agent).toBe("grok");
    expect(defaultSession.threadId).toBe("t-grok-1");
    expect(defaultSession.getSessionId()).toBe("grok-1");

    const calls: Array<{ threadId: string; cwd: string }> = [];
    const fakeSession: HeadlessSession = {
      agent: "grok",
      threadId: "t-custom",
      getSessionId: () => "custom-grok",
      isRunning: () => false,
      sendTurn: async () => ({ sessionId: "custom-grok" }),
      cancel: async () => {},
      stopAndFlush: async () => ({ sessionId: "custom-grok" }),
    };
    const wired = new GrokPlugin({
      headlessFactory: (req, launch) => {
        calls.push({ threadId: req.threadId, cwd: launch.cwd });
        return fakeSession;
      },
    });
    expect(wired.startHeadless({ threadId: "t-custom", cwd: "/tmp/work" })).toBe(fakeSession);
    expect(calls).toEqual([{ threadId: "t-custom", cwd: "/tmp/work" }]);
  });
});

describe("GrokHeadlessExecutor (@cursor/sdk)", () => {
  test("streams text deltas, tool calls/results, usage, and completion across multiple turns", async () => {
    const seenConfigs: GrokResolvedAgentConfig[] = [];
    let turnNum = 0;

    const mock = makeMockAgent({
      agentId: "grok-agent-42",
      model: { id: "grok-4" },
      onSend: () => {
        turnNum += 1;
        if (turnNum === 1) {
          return {
            deltas: ["Analyzing ", "repo..."],
            messages: [
              {
                type: "system",
                subtype: "init",
                agent_id: "grok-agent-42",
                run_id: "run-1",
                model: { id: "grok-4" },
              },
              {
                type: "tool_call",
                agent_id: "grok-agent-42",
                run_id: "run-1",
                call_id: "tc-1",
                name: "read",
                status: "running",
                args: { path: "package.json" },
              },
              {
                type: "tool_call",
                agent_id: "grok-agent-42",
                run_id: "run-1",
                call_id: "tc-1",
                name: "read",
                status: "completed",
                result: '{"name":"spaces"}',
              },
              {
                type: "assistant",
                agent_id: "grok-agent-42",
                run_id: "run-1",
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: "Analyzing repo..." }],
                },
              },
            ],
            result: {
              id: "run-1",
              status: "finished",
              result: "Analyzing repo...",
              model: { id: "grok-4" },
              usage: {
                inputTokens: 150,
                outputTokens: 60,
                reasoningTokens: 20,
                cacheReadTokens: 40,
                cacheWriteTokens: 10,
                totalTokens: 260,
              },
            },
          };
        }

        return {
          messages: [
            {
              type: "assistant",
              agent_id: "grok-agent-42",
              run_id: "run-2",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
              },
            },
          ],
          result: {
            id: "run-2",
            status: "finished",
            result: "Done.",
            model: { id: "grok-4" },
            usage: {
              inputTokens: 50,
              outputTokens: 15,
              cacheReadTokens: 10,
              cacheWriteTokens: 0,
              totalTokens: 75,
            },
          },
        };
      },
    });

    const factory: GrokAgentFactory = (cfg) => {
      seenConfigs.push(cfg);
      return mock.agent;
    };

    const exec = new GrokHeadlessExecutor({
      threadId: "t-grok-stream",
      launch: makeLaunch({ cwd: "/work/app" }),
      accessLevel: "auto",
      agentFactory: factory,
    });

    const events1: HeadlessTurnEvent[] = [];
    const events2: HeadlessTurnEvent[] = [];

    const [res1, res2] = await Promise.all([
      exec.sendTurn("Inspect package.json", (ev) => events1.push(ev)),
      exec.sendTurn("Wrap up", (ev) => events2.push(ev)),
    ]);

    expect(seenConfigs).toHaveLength(1);
    expect(mock.prompts).toEqual(["Inspect package.json", "Wrap up"]);

    expect(res1).toEqual({
      sessionId: "grok-agent-42",
      replyPreview: "Analyzing repo...",
      model: "grok-4",
      usage: {
        input_tokens: 150,
        output_tokens: 60,
        reasoning_tokens: 20,
        cache_read_tokens: 40,
        cache_write_tokens: 10,
        cost_usd: 0,
        cost_priced: false,
      },
    });

    expect(events1).toEqual([
      { type: "session_init", sessionId: "grok-agent-42", model: "grok-4" },
      { type: "text_delta", text: "Analyzing " },
      { type: "text_delta", text: "repo..." },
      { type: "tool_use", id: "tc-1", name: "read", input: { path: "package.json" } },
      { type: "tool_result", id: "tc-1", output: '{"name":"spaces"}', isError: false },
      { type: "completed", ...res1 },
    ]);

    expect(res2.replyPreview).toBe("Done.");
    expect(events2.some((e) => e.type === "session_init")).toBe(false);

    const flushed = await exec.stopAndFlush();
    expect(mock.closeCount()).toBe(1);
    expect(flushed).toEqual({
      sessionId: "grok-agent-42",
      usage: {
        input_tokens: 200,
        output_tokens: 75,
        reasoning_tokens: 20,
        cache_read_tokens: 50,
        cache_write_tokens: 10,
        cost_usd: 0,
        cost_priced: false,
      },
    });

    await expect(exec.sendTurn("After stop")).rejects.toMatchObject({
      name: "GrokHeadlessError",
      code: "session_stopped",
    });
  });

  test("maps error RunResult and classifies retryable failures", async () => {
    const mock = makeMockAgent({
      agentId: "grok-err-1",
      onSend: () => ({
        messages: [],
        result: {
          id: "run-1",
          status: "error",
          error: {
            code: "rate_limit",
            message: "429 rate limit exceeded",
          },
        },
      }),
    });

    const exec = new GrokHeadlessExecutor({
      threadId: "t-grok-err",
      launch: makeLaunch(),
      agentFactory: () => mock.agent,
    });

    const events: HeadlessTurnEvent[] = [];
    let caught: unknown;
    try {
      await exec.sendTurn("Trigger error", (ev) => events.push(ev));
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GrokHeadlessError);
    expect((caught as GrokHeadlessError).code).toBe("rate_limit");
    expect((caught as GrokHeadlessError).retryable).toBe(true);
    expect(events.filter((e) => e.type === "failed")).toEqual([
      {
        type: "failed",
        code: "rate_limit",
        message: "429 rate limit exceeded",
        retryable: true,
      },
    ]);
  });

  test("cancel() cancels active run and rejects queued turns", async () => {
    const mock = makeMockAgent({
      agentId: "grok-cancel-1",
      onSend: () => ({
        messages: [],
        result: { id: "run-1", status: "finished" },
        waitUntilCancelled: true,
      }),
    });

    const exec = new GrokHeadlessExecutor({
      threadId: "t-grok-cancel",
      launch: makeLaunch(),
      agentFactory: () => mock.agent,
    });

    const events1: HeadlessTurnEvent[] = [];
    const p1 = exec.sendTurn("Long task", (ev) => events1.push(ev));
    const p2 = exec.sendTurn("Queued task");

    await Bun.sleep(10);
    expect(exec.isRunning()).toBe(true);

    await exec.cancel("user interrupted");

    await expect(p1).rejects.toMatchObject({
      name: "GrokHeadlessError",
      code: "cancelled",
      retryable: false,
    });
    await expect(p2).rejects.toMatchObject({
      name: "GrokHeadlessError",
      code: "cancelled",
      retryable: false,
    });
    expect(mock.cancelCount()).toBe(1);
    expect(exec.isRunning()).toBe(false);
    expect(events1.some((e) => e.type === "failed" && e.code === "cancelled")).toBe(true);
  });
});
