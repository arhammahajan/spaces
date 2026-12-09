import { describe, expect, test } from "bun:test";
import type { FoldedItem, SendUserTurnOptions, StartSessionOptions, TurnOutcome } from "@muse-code/sdk";
import type { HeadlessSession, HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import {
  buildMuseSdkConfig,
  MuseHeadlessError,
  MuseHeadlessExecutor,
  type MuseClientFactory,
  type MuseItemDeltaLike,
  type MuseResolvedConfig,
  type MuseSdkClientLike,
  type MuseSdkSessionLike,
  type MuseSdkTurnLike,
} from "./executor";
import { MusePlugin } from "./index";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["muse"],
    env: {},
    unsetEnv: [],
    cwd: "/tmp/muse-sdk-test",
    ...overrides,
  };
}

interface MockMuseClientController {
  client: MuseSdkClientLike;
  startedOptions: Array<StartSessionOptions | undefined>;
  resumedIds: string[];
  prompts: string[];
  cancelCount: () => number;
  closeCount: () => number;
}

function makeMockClient(opts: {
  sessionId?: string;
  allowResume?: boolean;
  onTurn: (
    options: SendUserTurnOptions<unknown>,
    hooks: { waitForCancel: Promise<void>; isCancelled: () => boolean },
  ) => {
    deltas?: MuseItemDeltaLike[];
    items?: FoldedItem[];
    outcome: TurnOutcome;
    waitUntilCancelled?: boolean;
  };
}): MockMuseClientController {
  const startedOptions: Array<StartSessionOptions | undefined> = [];
  const resumedIds: string[] = [];
  const prompts: string[] = [];
  let cancels = 0;
  let closes = 0;
  let turnSeq = 0;

  const makeSession = (sessionId: string): MuseSdkSessionLike => ({
    sessionId,
    async sendUserTurn(options) {
      turnSeq += 1;
      const turnId = `turn-${turnSeq}`;
      const text =
        Array.isArray(options.input)
          ? options.input
              .map((p: any) => (p && typeof p.text === "string" ? p.text : ""))
              .join("")
          : String(options.input ?? "");
      prompts.push(text);

      let cancelled = false;
      let resolveCancel!: () => void;
      const waitForCancel = new Promise<void>((resolve) => {
        resolveCancel = resolve;
      });

      const plan = opts.onTurn(options, {
        waitForCancel,
        isCancelled: () => cancelled,
      });

      const completed = (async (): Promise<TurnOutcome> => {
        if (plan.waitUntilCancelled) {
          await waitForCancel;
          return {
            kind: "completed",
            observedStart: true,
            params: {
              sessionId,
              turnId,
              terminal: "cancelled",
              sourceRange: { start: 0, end: 1 } as any,
              viewCursor: "vc-cancel",
            },
          };
        }
        return plan.outcome;
      })();

      const turn: MuseSdkTurnLike = {
        turnId,
        completed,
        async *deltas() {
          for (const d of plan.deltas ?? []) {
            if (cancelled) return;
            yield d;
          }
          if (plan.waitUntilCancelled) {
            await waitForCancel;
          }
        },
        async *items() {
          for (const it of plan.items ?? []) {
            if (cancelled) return;
            yield it;
          }
          if (plan.waitUntilCancelled) {
            await waitForCancel;
          }
        },
        async cancel() {
          cancels += 1;
          cancelled = true;
          resolveCancel();
        },
      };

      return turn;
    },
    async setReasoningEffort() {},
    onApproval() {},
  });

  const client: MuseSdkClientLike = {
    async startSession(options) {
      startedOptions.push(options);
      return makeSession(options?.sessionId || opts.sessionId || "muse-sess-1");
    },
    async resumeSession(options) {
      resumedIds.push(options.sessionId);
      if (opts.allowResume) {
        return makeSession(options.sessionId);
      }
      throw new Error(`Session not found: ${options.sessionId}`);
    },
    async close() {
      closes += 1;
    },
  };

  return {
    client,
    startedOptions,
    resumedIds,
    prompts,
    cancelCount: () => cancels,
    closeCount: () => closes,
  };
}

describe("buildMuseSdkConfig (@muse-code/sdk)", () => {
  test("translates launch spec, custom binary, env/unsetEnv, model/provider, effort, accessLevel, and CLI flags", () => {
    const prevDrop = process.env.SPACES_MUSE_DROP_TEST;
    process.env.SPACES_MUSE_DROP_TEST = "remove-me";
    try {
      const launch = makeLaunch({
        argv: [
          "/home/u/.local/bin/muse",
          "--model",
          "meta/muse-small",
          "--effort",
          "low",
          "--permission-profile",
          "ci-strict",
          "--resume",
          "sess-from-argv",
        ],
        env: {
          MUSE_AUTH_PATH: "/home/u/.spaces/profiles/muse/work/auth.json",
          META_API_KEY: "meta-key-1",
        },
        unsetEnv: ["SPACES_MUSE_DROP_TEST"],
        cwd: "/work/repo",
      });

      const cfg = buildMuseSdkConfig({
        launch,
        sessionId: "muse-sess-override",
        accessLevel: "full",
        model: "meta/muse-large",
        effort: "high",
      });

      expect(cfg.cwd).toBe("/work/repo");
      expect(cfg.museBin).toBe("/home/u/.local/bin/muse");
      expect(cfg.sessionId).toBe("muse-sess-override");
      expect(cfg.providerId).toBe("meta");
      expect(cfg.modelId).toBe("muse-large");
      expect(cfg.reasoningEffort).toBe("high");
      expect(cfg.approvalMode).toBe("allowAll");
      expect(cfg.permissionProfile).toBe("ci-strict");
      expect(cfg.env.META_API_KEY).toBe("meta-key-1");
      expect(cfg.env.SPACES_MUSE_DROP_TEST).toBeUndefined();
    } finally {
      if (prevDrop === undefined) {
        delete process.env.SPACES_MUSE_DROP_TEST;
      } else {
        process.env.SPACES_MUSE_DROP_TEST = prevDrop;
      }
    }
  });

  test("maps read-only, auto, and default access levels to MSP approvalMode", () => {
    expect(buildMuseSdkConfig({ launch: makeLaunch(), accessLevel: "read-only" }).approvalMode).toBe(
      "denyUnmatched",
    );
    expect(buildMuseSdkConfig({ launch: makeLaunch(), accessLevel: "auto" }).approvalMode).toBe(
      "promptUnmatched",
    );
    expect(buildMuseSdkConfig({ launch: makeLaunch(), accessLevel: "default" }).approvalMode).toBe(
      "onRequest",
    );
  });
});

describe("MusePlugin.startHeadless", () => {
  test("returns MuseHeadlessExecutor by default and delegates to headlessFactory when configured", () => {
    const bare = new MusePlugin();
    const defaultSession = bare.startHeadless({
      threadId: "t-muse-1",
      cwd: "/tmp/repo",
      sessionId: "muse-1",
      model: "meta/muse-large",
      effort: "medium",
    });
    expect(defaultSession).toBeInstanceOf(MuseHeadlessExecutor);
    expect(defaultSession.agent).toBe("muse");
    expect(defaultSession.threadId).toBe("t-muse-1");
    expect(defaultSession.getSessionId()).toBe("muse-1");

    const calls: Array<{ threadId: string; cwd: string }> = [];
    const fakeSession: HeadlessSession = {
      agent: "muse",
      threadId: "t-custom",
      getSessionId: () => "custom-muse",
      isRunning: () => false,
      sendTurn: async () => ({ sessionId: "custom-muse" }),
      cancel: async () => {},
      stopAndFlush: async () => ({ sessionId: "custom-muse" }),
    };
    const wired = new MusePlugin({
      headlessFactory: (req, launch) => {
        calls.push({ threadId: req.threadId, cwd: launch.cwd });
        return fakeSession;
      },
    });
    expect(wired.startHeadless({ threadId: "t-custom", cwd: "/tmp/work" })).toBe(fakeSession);
    expect(calls).toEqual([{ threadId: "t-custom", cwd: "/tmp/work" }]);
  });
});

describe("MuseHeadlessExecutor (@muse-code/sdk)", () => {
  test("streams text deltas, tool calls/results, usage, and completion across multiple turns", async () => {
    const seenConfigs: MuseResolvedConfig[] = [];
    let turnNum = 0;

    const mock = makeMockClient({
      sessionId: "muse-sess-42",
      onTurn: () => {
        turnNum += 1;
        if (turnNum === 1) {
          return {
            deltas: [
              { itemId: "msg-1", delta: "Inspecting " },
              { itemId: "msg-1", field: "text", delta: "workspace..." },
            ],
            items: [
              {
                itemId: "tc-item-1",
                callId: "call-1",
                kind: "toolCall",
                status: "inProgress",
                tool: "read_file",
                args: '{"path":"README.md"}',
              } as any,
              {
                itemId: "tc-item-1",
                callId: "call-1",
                kind: "toolCall",
                status: "completed",
                tool: "read_file",
                visibleOutput: "# Spaces",
              } as any,
              {
                itemId: "msg-1",
                kind: "agentMessage",
                status: "completed",
                text: "Inspecting workspace...",
              } as any,
            ],
            outcome: {
              kind: "completed",
              observedStart: true,
              params: {
                sessionId: "muse-sess-42",
                turnId: "turn-1",
                terminal: "completed",
                sourceRange: { start: 0, end: 2 } as any,
                viewCursor: "vc-1",
                usage: {
                  inputTokens: 140,
                  outputTokens: 55,
                  reasoningTokens: 15,
                  cachedTokens: 30,
                  cacheReadTokens: 30,
                  cacheWriteTokens: 10,
                },
              },
            },
          };
        }

        return {
          items: [
            {
              itemId: "msg-2",
              kind: "agentMessage",
              status: "completed",
              text: "Second reply.",
            } as any,
          ],
          outcome: {
            kind: "completed",
            observedStart: true,
            params: {
              sessionId: "muse-sess-42",
              turnId: "turn-2",
              terminal: "completed",
              sourceRange: { start: 3, end: 4 } as any,
              viewCursor: "vc-2",
              usage: {
                inputTokens: 60,
                outputTokens: 20,
                reasoningTokens: 0,
                cachedTokens: 10,
              },
            },
          },
        };
      },
    });

    const factory: MuseClientFactory = (cfg) => {
      seenConfigs.push(cfg);
      return mock.client;
    };

    const exec = new MuseHeadlessExecutor({
      threadId: "t-muse-stream",
      launch: makeLaunch({ cwd: "/work/app" }),
      accessLevel: "auto",
      model: "meta/muse-large",
      effort: "high",
      clientFactory: factory,
    });

    const events1: HeadlessTurnEvent[] = [];
    const events2: HeadlessTurnEvent[] = [];

    const [res1, res2] = await Promise.all([
      exec.sendTurn("Inspect workspace", (ev) => events1.push(ev)),
      exec.sendTurn("Follow up", (ev) => events2.push(ev)),
    ]);

    expect(seenConfigs).toHaveLength(1);
    expect(mock.startedOptions).toHaveLength(1);
    expect(mock.prompts).toEqual(["Inspect workspace", "Follow up"]);

    expect(res1).toEqual({
      sessionId: "muse-sess-42",
      replyPreview: "Inspecting workspace...",
      model: "meta/muse-large",
      usage: {
        input_tokens: 140,
        output_tokens: 55,
        reasoning_tokens: 15,
        cache_read_tokens: 30,
        cache_write_tokens: 10,
        cost_usd: 0,
        cost_priced: false,
      },
    });

    expect(events1[0]).toEqual({
      type: "session_init",
      sessionId: "muse-sess-42",
      model: "meta/muse-large",
    });
    expect(events1.filter((e) => e.type === "text_delta")).toEqual([
      { type: "text_delta", text: "Inspecting " },
      { type: "text_delta", text: "workspace..." },
    ]);
    expect(events1.filter((e) => e.type === "tool_use" || e.type === "tool_result")).toEqual([
      { type: "tool_use", id: "call-1", name: "read_file", input: { path: "README.md" } },
      { type: "tool_result", id: "call-1", output: "# Spaces", isError: false },
    ]);
    expect(events1[events1.length - 1]).toEqual({ type: "completed", ...res1 });

    expect(res2.replyPreview).toBe("Second reply.");
    expect(events2.some((e) => e.type === "session_init")).toBe(false);

    const flushed = await exec.stopAndFlush();
    expect(mock.closeCount()).toBe(1);
    expect(flushed).toEqual({
      sessionId: "muse-sess-42",
      usage: {
        input_tokens: 200,
        output_tokens: 75,
        reasoning_tokens: 15,
        cache_read_tokens: 40,
        cache_write_tokens: 10,
        cost_usd: 0,
        cost_priced: false,
      },
    });

    await expect(exec.sendTurn("After stop")).rejects.toMatchObject({
      name: "MuseHeadlessError",
      code: "session_stopped",
    });
  });

  test("resumes an existing session and maps failed TurnOutcome errors", async () => {
    const mock = makeMockClient({
      allowResume: true,
      onTurn: () => ({
        outcome: {
          kind: "completed",
          observedStart: true,
          params: {
            sessionId: "muse-existing-9",
            turnId: "turn-1",
            terminal: "failed",
            sourceRange: { start: 0, end: 1 } as any,
            viewCursor: "vc-err",
            error: {
              kind: "modelError",
              message: "429 rate limit exceeded",
              retryable: true,
            },
          },
        },
      }),
    });

    const exec = new MuseHeadlessExecutor({
      threadId: "t-muse-err",
      launch: makeLaunch(),
      sessionId: "muse-existing-9",
      clientFactory: () => mock.client,
    });

    const events: HeadlessTurnEvent[] = [];
    let caught: unknown;
    try {
      await exec.sendTurn("Trigger failure", (ev) => events.push(ev));
    } catch (err) {
      caught = err;
    }

    expect(mock.resumedIds).toEqual(["muse-existing-9"]);
    expect(mock.startedOptions).toHaveLength(0);
    expect(caught).toBeInstanceOf(MuseHeadlessError);
    expect((caught as MuseHeadlessError).code).toBe("modelError");
    expect((caught as MuseHeadlessError).retryable).toBe(true);
    expect(events.filter((e) => e.type === "failed")).toEqual([
      {
        type: "failed",
        code: "modelError",
        message: "429 rate limit exceeded",
        retryable: true,
      },
    ]);
  });

  test("cancel() cancels active turn and rejects queued turns", async () => {
    const mock = makeMockClient({
      sessionId: "muse-cancel-1",
      onTurn: () => ({
        outcome: { kind: "terminalUnknown" },
        waitUntilCancelled: true,
      }),
    });

    const exec = new MuseHeadlessExecutor({
      threadId: "t-muse-cancel",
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
      name: "MuseHeadlessError",
      code: "cancelled",
      retryable: false,
    });
    await expect(p2).rejects.toMatchObject({
      name: "MuseHeadlessError",
      code: "cancelled",
      retryable: false,
    });
    expect(mock.cancelCount()).toBe(1);
    expect(exec.isRunning()).toBe(false);
    expect(events1.some((e) => e.type === "failed" && e.code === "cancelled")).toBe(true);
  });
});
