import { describe, expect, test } from "bun:test";
import type {
  ApprovalResponse,
  RunResult,
  StreamEvent as KimiStreamEvent,
} from "@moonshot-ai/kimi-agent-sdk";
import type { HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import { KimiCliPlugin } from "../kimi-cli";
import { KimiPlugin } from "./index";
import {
  KimiHeadlessError,
  KimiHeadlessExecutor,
  buildKimiSessionOptions,
  type KimiSdkSessionLike,
  type KimiSdkTurnLike,
} from "./executor";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["kimi"],
    cwd: "/repo/project",
    env: { KIMI_CODE_HOME: "/tmp/kimi-home" },
    unsetEnv: ["REMOVED_VAR"],
    ...overrides,
  };
}

function mockKimiSession(opts: {
  sessionId?: string;
  model?: string;
  turns: Array<{
    events: KimiStreamEvent[];
    result?: RunResult;
  }>;
  onPlanMode?: (enabled: boolean) => void;
  onApprove?: (requestId: string, response: ApprovalResponse) => void;
  onInterrupt?: () => void;
  onClose?: () => void;
}): KimiSdkSessionLike {
  let turnIdx = 0;

  return {
    sessionId: opts.sessionId ?? "kimi-sess-1",
    model: opts.model,
    async setPlanMode(enabled) {
      opts.onPlanMode?.(enabled);
      return enabled;
    },
    prompt(): KimiSdkTurnLike {
      const turn = opts.turns[turnIdx++] ?? {
        events: [],
        result: { status: "finished", steps: 1 },
      };
      const result: RunResult = turn.result ?? { status: "finished", steps: 1 };
      return {
        result: Promise.resolve(result),
        async *[Symbol.asyncIterator]() {
          for (const ev of turn.events) {
            yield ev;
          }
        },
        async interrupt() {
          opts.onInterrupt?.();
        },
        async approve(requestId, response) {
          opts.onApprove?.(requestId, response);
        },
      };
    },
    async close() {
      opts.onClose?.();
    },
  };
}

describe("buildKimiSessionOptions", () => {
  test("maps launch spec, access levels, model, effort/thinking, executable, and shareDir", () => {
    const readOnly = buildKimiSessionOptions({
      launch: makeLaunch({
        argv: ["/opt/bin/kimi-cli", "--model", "kimi-k2-thinking", "--agent-file", "/tmp/a.yaml"],
        env: { KIMI_SHARE_DIR: "/tmp/kimi-share" },
      }),
      accessLevel: "read-only",
      effort: "high",
      sessionId: "kimi-s1",
    });

    expect(readOnly.workDir).toBe("/repo/project");
    expect(readOnly.executable).toBe("/opt/bin/kimi-cli");
    expect(readOnly.model).toBe("kimi-k2-thinking");
    expect(readOnly.thinking).toBe(true);
    expect(readOnly.yoloMode).toBe(false);
    expect(readOnly.sessionId).toBe("kimi-s1");
    expect(readOnly.agentFile).toBe("/tmp/a.yaml");
    expect(readOnly.shareDir).toBe("/tmp/kimi-share");

    const autoOpts = buildKimiSessionOptions({
      launch: makeLaunch(),
      accessLevel: "auto",
      effort: "off",
    });
    expect(autoOpts.executable).toBeUndefined();
    expect(autoOpts.yoloMode).toBe(true);
    expect(autoOpts.thinking).toBe(false);
    expect(autoOpts.shareDir).toBe("/tmp/kimi-home");

    const fullOpts = buildKimiSessionOptions({
      launch: makeLaunch(),
      accessLevel: "full",
    });
    expect(fullOpts.yoloMode).toBe(true);
  });
});

describe("KimiPlugin & KimiCliPlugin startHeadless", () => {
  test("returns KimiHeadlessExecutor with matching agent ids", async () => {
    const kimi = new KimiPlugin({ homeDir: "/tmp/home", spacesDir: "/tmp/spaces" });
    const s1 = kimi.startHeadless({
      threadId: "t-kimi",
      cwd: "/repo/project",
      accessLevel: "auto",
    });
    expect(s1.agent).toBe("kimi");
    expect(s1).toBeInstanceOf(KimiHeadlessExecutor);
    await s1.stopAndFlush();

    const kimiCli = new KimiCliPlugin({ homeDir: "/tmp/home", spacesDir: "/tmp/spaces" });
    const s2 = kimiCli.startHeadless({
      threadId: "t-kimi-cli",
      cwd: "/repo/project",
      accessLevel: "full",
    });
    expect(s2.agent).toBe("kimi-cli");
    expect(s2).toBeInstanceOf(KimiHeadlessExecutor);
    await s2.stopAndFlush();
  });
});

describe("KimiHeadlessExecutor", () => {
  test("streams text, tools, approvals, usage across turns, enables planMode for read-only, and closes cleanly", async () => {
    let planModeSet: boolean | undefined;
    let closed = false;
    const approvals: Array<{ id: string; decision: ApprovalResponse }> = [];

    const session = mockKimiSession({
      sessionId: "kimi-s-abc",
      model: "kimi-k2-thinking",
      onPlanMode: (enabled) => {
        planModeSet = enabled;
      },
      onApprove: (id, decision) => {
        approvals.push({ id, decision });
      },
      onClose: () => {
        closed = true;
      },
      turns: [
        {
          events: [
            { type: "ContentPart", payload: { type: "text", text: "Hello " } },
            { type: "ContentPart", payload: { type: "text", text: "Kimi!" } },
            {
              type: "ToolCall",
              payload: {
                type: "function",
                id: "tc-1",
                function: { name: "read_file", arguments: JSON.stringify({ path: "README.md" }) },
              },
            },
            {
              type: "ApprovalRequest",
              payload: {
                id: "apr-1",
                tool_call_id: "tc-1",
                sender: "shell",
                action: "run_command",
                description: "Run git status",
              },
            },
            {
              type: "ToolResult",
              payload: {
                tool_call_id: "tc-1",
                return_value: {
                  is_error: false,
                  output: "# Spaces",
                  message: "ok",
                  display: [],
                },
              },
            },
            {
              type: "StatusUpdate",
              payload: {
                token_usage: {
                  input_other: 120,
                  output: 45,
                  input_cache_read: 30,
                  input_cache_creation: 5,
                },
              },
            },
          ],
          result: { status: "finished", steps: 1 },
        },
        {
          events: [{ type: "ContentPart", payload: { type: "text", text: "Second reply" } }],
          result: { status: "finished", steps: 1 },
        },
      ],
    });

    const exec = new KimiHeadlessExecutor({
      threadId: "t-1",
      launch: makeLaunch(),
      accessLevel: "read-only",
      onApprovalRequest: () => "approve",
      sessionFactory: () => session,
    });

    const events1: HeadlessTurnEvent[] = [];
    const res1 = await exec.sendTurn("First", (ev) => events1.push(ev));

    expect(planModeSet).toBe(true);
    expect(approvals).toEqual([{ id: "apr-1", decision: "approve" }]);
    expect(res1.sessionId).toBe("kimi-s-abc");
    expect(exec.getSessionId()).toBe("kimi-s-abc");
    expect(res1.model).toBe("kimi-k2-thinking");
    expect(res1.replyPreview).toBe("Hello Kimi!");
    expect(res1.usage).toEqual({
      input_tokens: 120,
      output_tokens: 45,
      reasoning_tokens: 0,
      cache_read_tokens: 30,
      cache_write_tokens: 5,
      cost_usd: 0,
      cost_priced: false,
    });
    expect(events1.map((e) => e.type)).toEqual([
      "session_init",
      "text_delta",
      "text_delta",
      "tool_use",
      "permission_request",
      "tool_result",
      "completed",
    ]);

    const events2: HeadlessTurnEvent[] = [];
    const res2 = await exec.sendTurn("Second", (ev) => events2.push(ev));
    expect(res2.replyPreview).toBe("Second reply");
    expect(events2.map((e) => e.type)).toEqual(["text_delta", "completed"]);

    const flushed = await exec.stopAndFlush();
    expect(closed).toBe(true);
    expect(flushed.sessionId).toBe("kimi-s-abc");
    expect(flushed.usage?.input_tokens).toBe(120);
  });

  test("maps max_steps_reached result to KimiHeadlessError", async () => {
    const session = mockKimiSession({
      sessionId: "kimi-steps",
      turns: [{ events: [], result: { status: "max_steps_reached", steps: 25 } }],
    });

    const exec = new KimiHeadlessExecutor({
      threadId: "t-steps",
      launch: makeLaunch(),
      sessionFactory: () => session,
    });

    const events: HeadlessTurnEvent[] = [];
    let caught: unknown;
    try {
      await exec.sendTurn("loop", (ev) => events.push(ev));
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(KimiHeadlessError);
    expect((caught as KimiHeadlessError).code).toBe("max_steps_reached");
    expect(events.some((e) => e.type === "failed" && e.code === "max_steps_reached")).toBe(true);
  });

  test("cancel() interrupts active turn and stopAndFlush rejects subsequent turns", async () => {
    let interrupted = false;
    let releaseStream!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });

    const session: KimiSdkSessionLike = {
      sessionId: "kimi-cancel",
      prompt(): KimiSdkTurnLike {
        return {
          result: gate.then(() => ({ status: "cancelled" as const })),
          async *[Symbol.asyncIterator]() {
            await gate;
          },
          async interrupt() {
            interrupted = true;
            releaseStream();
          },
          async approve() {},
        };
      },
      async close() {
        releaseStream();
      },
    };

    const exec = new KimiHeadlessExecutor({
      threadId: "t-cancel",
      launch: makeLaunch(),
      sessionFactory: () => session,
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
