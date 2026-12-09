import { describe, expect, test } from "bun:test";
import type { ExecuteOptions, StreamMessage } from "@ampcode/sdk";
import type { HeadlessSession, HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import {
  AmpHeadlessError,
  AmpHeadlessExecutor,
  buildAmpSdkOptions,
  type AmpExecuteFactory,
} from "./executor";
import { AmpPlugin } from "./index";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["amp"],
    env: {},
    unsetEnv: [],
    cwd: "/tmp/amp-sdk-test",
    ...overrides,
  };
}

function makeStream(
  messages: StreamMessage[],
  opts?: { signal?: AbortSignal; waitForAbort?: boolean },
): AsyncIterable<StreamMessage> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const msg of messages) {
        if (opts?.signal?.aborted) return;
        yield msg;
      }
      if (opts?.waitForAbort && opts.signal) {
        await new Promise<void>((resolve) => {
          if (opts.signal!.aborted) {
            resolve();
            return;
          }
          opts.signal!.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    },
  };
}

describe("buildAmpSdkOptions (@ampcode/sdk)", () => {
  test("translates launch spec, env/unsetEnv, accessLevel, model, effort, mode, and thread continuation", () => {
    const prevDrop = process.env.SPACES_AMP_DROP_TEST;
    process.env.SPACES_AMP_DROP_TEST = "remove-me";
    try {
      const launch = makeLaunch({
        argv: [
          "amp",
          "--model",
          "claude-haiku-4-5",
          "--effort",
          "low",
          "--mode",
          "smart",
          "--settings-file",
          "/tmp/amp-settings.json",
          "--continue",
          "T-from-argv",
        ],
        env: { AMP_API_KEY: "amp-secret-1", CUSTOM_AMP: "1" },
        unsetEnv: ["SPACES_AMP_DROP_TEST"],
        cwd: "/work/repo",
      });

      const opts = buildAmpSdkOptions({
        launch,
        sessionId: "T-override",
        accessLevel: "full",
        model: "claude-sonnet-4-5",
        effort: "high",
      });

      expect(opts.cwd).toBe("/work/repo");
      expect(opts.model).toBe("claude-sonnet-4-5");
      expect(opts.effort).toBe("high");
      expect(opts.mode).toBe("smart");
      expect(opts.settingsFile).toBe("/tmp/amp-settings.json");
      expect(opts.dangerouslyAllowAll).toBe(true);
      expect(opts.continue).toBe("T-override");
      expect(opts.env?.AMP_API_KEY).toBe("amp-secret-1");
      expect(opts.env?.CUSTOM_AMP).toBe("1");
      expect(opts.env?.SPACES_AMP_DROP_TEST).toBeUndefined();
    } finally {
      if (prevDrop === undefined) {
        delete process.env.SPACES_AMP_DROP_TEST;
      } else {
        process.env.SPACES_AMP_DROP_TEST = prevDrop;
      }
    }
  });

  test("maps read-only permissions and --dangerously-allow-all argv fallback", () => {
    const ro = buildAmpSdkOptions({ launch: makeLaunch(), accessLevel: "read-only" });
    expect(ro.dangerouslyAllowAll).toBeUndefined();
    expect(ro.permissions).toEqual([
      { tool: "Bash", action: "reject" },
      { tool: "edit_file", action: "reject" },
      { tool: "create_file", action: "reject" },
    ]);

    const fromArgv = buildAmpSdkOptions({
      launch: makeLaunch({ argv: ["amp", "--dangerously-allow-all"] }),
    });
    expect(fromArgv.dangerouslyAllowAll).toBe(true);
  });
});

describe("AmpPlugin.startHeadless", () => {
  test("returns AmpHeadlessExecutor by default and delegates to headlessFactory when configured", () => {
    const bare = new AmpPlugin();
    const defaultSession = bare.startHeadless({
      threadId: "t-amp-1",
      cwd: "/tmp/repo",
      sessionId: "T-1",
      model: "claude-sonnet-4-5",
      effort: "medium",
    });
    expect(defaultSession).toBeInstanceOf(AmpHeadlessExecutor);
    expect(defaultSession.agent).toBe("amp");
    expect(defaultSession.threadId).toBe("t-amp-1");
    expect(defaultSession.getSessionId()).toBe("T-1");

    const calls: Array<{ threadId: string; cwd: string }> = [];
    const fakeSession: HeadlessSession = {
      agent: "amp",
      threadId: "t-custom",
      getSessionId: () => "T-custom",
      isRunning: () => false,
      sendTurn: async () => ({ sessionId: "T-custom" }),
      cancel: async () => {},
      stopAndFlush: async () => ({ sessionId: "T-custom" }),
    };
    const wired = new AmpPlugin({
      headlessFactory: (req, launch) => {
        calls.push({ threadId: req.threadId, cwd: launch.cwd });
        return fakeSession;
      },
    });
    expect(wired.startHeadless({ threadId: "t-custom", cwd: "/tmp/work" })).toBe(fakeSession);
    expect(calls).toEqual([{ threadId: "t-custom", cwd: "/tmp/work" }]);
  });
});

describe("AmpHeadlessExecutor (@ampcode/sdk)", () => {
  test("streams init, text, tool_use, tool_result, permission denials, and usage across multi-turn resume", async () => {
    const seenCalls: ExecuteOptions[] = [];
    let callIdx = 0;

    const factory: AmpExecuteFactory = (execOpts) => {
      seenCalls.push(execOpts);
      callIdx += 1;
      if (callIdx === 1) {
        return makeStream([
          {
            type: "system",
            subtype: "init",
            session_id: "T-amp-42",
            cwd: "/work/app",
            tools: ["Read", "Bash"],
            mcp_servers: [],
          },
          {
            type: "assistant",
            session_id: "T-amp-42",
            parent_tool_use_id: null,
            message: {
              id: "msg-1",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-4-5",
              content: [
                { type: "text", text: "Reading README..." },
                { type: "tool_use", id: "tu-1", name: "Read", input: { path: "README.md" } },
              ],
              stop_reason: "tool_use",
              stop_sequence: null,
            },
          },
          {
            type: "user",
            session_id: "T-amp-42",
            parent_tool_use_id: null,
            message: {
              role: "user",
              content: [
                { type: "tool_result", tool_use_id: "tu-1", content: "# Spaces", is_error: false },
              ],
            },
          },
          {
            type: "result",
            subtype: "success",
            session_id: "T-amp-42",
            duration_ms: 420,
            num_turns: 1,
            is_error: false,
            result: "Reading README...",
            permission_denials: ["Bash"],
            usage: {
              input_tokens: 130,
              output_tokens: 45,
              cache_read_input_tokens: 25,
              cache_creation_input_tokens: 10,
            },
          },
        ]);
      }

      return makeStream([
        {
          type: "result",
          subtype: "success",
          session_id: "T-amp-42",
          duration_ms: 210,
          num_turns: 1,
          is_error: false,
          result: "Second turn done.",
          usage: {
            input_tokens: 70,
            output_tokens: 20,
            cache_read_input_tokens: 15,
            cache_creation_input_tokens: 0,
          },
        },
      ]);
    };

    const exec = new AmpHeadlessExecutor({
      threadId: "t-amp-stream",
      launch: makeLaunch({ cwd: "/work/app" }),
      accessLevel: "auto",
      executeFactory: factory,
    });

    const events1: HeadlessTurnEvent[] = [];
    const events2: HeadlessTurnEvent[] = [];

    const [res1, res2] = await Promise.all([
      exec.sendTurn("Read README", (ev) => events1.push(ev)),
      exec.sendTurn("Follow up", (ev) => events2.push(ev)),
    ]);

    expect(seenCalls).toHaveLength(2);
    expect(seenCalls[0]!.options?.continue).toBeUndefined();
    expect(seenCalls[1]!.options?.continue).toBe("T-amp-42");

    expect(res1).toEqual({
      sessionId: "T-amp-42",
      replyPreview: "Reading README...",
      model: "claude-sonnet-4-5",
      usage: {
        input_tokens: 130,
        output_tokens: 45,
        reasoning_tokens: 0,
        cache_read_tokens: 25,
        cache_write_tokens: 10,
        cost_usd: 0,
        cost_priced: false,
      },
    });

    expect(events1).toEqual([
      { type: "session_init", sessionId: "T-amp-42" },
      { type: "text_delta", text: "Reading README..." },
      { type: "tool_use", id: "tu-1", name: "Read", input: { path: "README.md" } },
      { type: "tool_result", id: "tu-1", output: "# Spaces", isError: false },
      { type: "permission_request", tool: "Bash" },
      { type: "completed", ...res1 },
    ]);

    expect(res2.replyPreview).toBe("Second turn done.");

    const flushed = await exec.stopAndFlush();
    expect(flushed).toEqual({
      sessionId: "T-amp-42",
      usage: {
        input_tokens: 200,
        output_tokens: 65,
        reasoning_tokens: 0,
        cache_read_tokens: 40,
        cache_write_tokens: 10,
        cost_usd: 0,
        cost_priced: false,
      },
    });

    await expect(exec.sendTurn("After stop")).rejects.toMatchObject({
      name: "AmpHeadlessError",
      code: "session_stopped",
    });
  });

  test("maps ErrorResultMessage and classifies retryable failures", async () => {
    const exec = new AmpHeadlessExecutor({
      threadId: "t-amp-err",
      launch: makeLaunch(),
      executeFactory: () =>
        makeStream([
          {
            type: "result",
            subtype: "error_during_execution",
            session_id: "T-err-1",
            duration_ms: 100,
            num_turns: 1,
            is_error: true,
            error: "429 rate limit exceeded",
          },
        ]),
    });

    const events: HeadlessTurnEvent[] = [];
    let caught: unknown;
    try {
      await exec.sendTurn("Trigger error", (ev) => events.push(ev));
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AmpHeadlessError);
    expect((caught as AmpHeadlessError).code).toBe("error_during_execution");
    expect((caught as AmpHeadlessError).retryable).toBe(true);
    expect(events.filter((e) => e.type === "failed")).toEqual([
      {
        type: "failed",
        code: "error_during_execution",
        message: "429 rate limit exceeded",
        retryable: true,
      },
    ]);
  });

  test("cancel() aborts active turn via AbortSignal and rejects queued turns", async () => {
    const exec = new AmpHeadlessExecutor({
      threadId: "t-amp-cancel",
      launch: makeLaunch(),
      executeFactory: (execOpts) =>
        makeStream([], { signal: execOpts.signal, waitForAbort: true }),
    });

    const events1: HeadlessTurnEvent[] = [];
    const p1 = exec.sendTurn("Long task", (ev) => events1.push(ev));
    const p2 = exec.sendTurn("Queued task");

    await Bun.sleep(10);
    expect(exec.isRunning()).toBe(true);

    await exec.cancel("user interrupted");

    await expect(p1).rejects.toMatchObject({
      name: "AmpHeadlessError",
      code: "cancelled",
      retryable: false,
    });
    await expect(p2).rejects.toMatchObject({
      name: "AmpHeadlessError",
      code: "cancelled",
      retryable: false,
    });
    expect(exec.isRunning()).toBe(false);
    expect(events1.some((e) => e.type === "failed" && e.code === "cancelled")).toBe(true);
  });
});
