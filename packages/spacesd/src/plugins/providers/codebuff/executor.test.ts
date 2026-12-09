import { describe, expect, test } from "bun:test";
import type { CodebuffClientOptions, RunOptions, RunState } from "@codebuff/sdk";
import type { HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import { createDefaultPluginRegistry } from "../index";
import {
  CodebuffHeadlessError,
  CodebuffHeadlessExecutor,
  CodebuffPlugin,
  buildCodebuffConfig,
  type CodebuffClientFactory,
  type CodebuffRuntimeConfig,
} from "./index";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["codebuff"],
    cwd: "/repo/app",
    env: {},
    unsetEnv: [],
    ...overrides,
  };
}

describe("buildCodebuffConfig (@codebuff/sdk)", () => {
  test("translates launch spec, apiKey, agent/model, effort->costMode, maxSteps, skillsDir, and read-only tool overrides", async () => {
    const cfg = buildCodebuffConfig({
      launch: makeLaunch({
        cwd: "/repo/work",
        argv: [
          "codebuff",
          "--agent",
          "codebuff/base@0.0.16",
          "--max-steps",
          "15",
          "--skills-dir",
          "/repo/skills",
        ],
        env: { CODEBUFF_API_KEY: "cb-key-1" },
      }),
      accessLevel: "read-only",
      effort: "high",
    });

    expect(cfg.agent).toBe("codebuff/base@0.0.16");
    expect(cfg.costMode).toBe("max");
    expect(cfg.readOnly).toBe(true);
    expect(cfg.clientOptions.apiKey).toBe("cb-key-1");
    expect(cfg.clientOptions.cwd).toBe("/repo/work");
    expect(cfg.clientOptions.maxAgentSteps).toBe(15);
    expect(cfg.clientOptions.skillsDir).toBe("/repo/skills");
    expect(cfg.clientOptions.overrideTools?.write_file).toBeDefined();
    expect(cfg.clientOptions.overrideTools?.run_terminal_command).toBeDefined();

    const blocked = await cfg.clientOptions.overrideTools!.write_file!({} as never);
    expect(blocked).toEqual([
      {
        type: "json",
        value: { errorMessage: "Blocked: read-only mode does not permit file writes." },
      },
    ]);

    const defaultCfg = buildCodebuffConfig({
      launch: makeLaunch({ argv: ["codebuff", "--lite"] }),
      accessLevel: "full",
    });
    expect(defaultCfg.agent).toBe("base");
    expect(defaultCfg.costMode).toBe("lite");
    expect(defaultCfg.readOnly).toBe(false);
    expect(defaultCfg.clientOptions.overrideTools).toBeUndefined();
  });
});

describe("CodebuffPlugin & registry integration", () => {
  test("is registered in createDefaultPluginRegistry and starts CodebuffHeadlessExecutor", () => {
    const registry = createDefaultPluginRegistry();
    const plugin = registry.get("codebuff");
    expect(plugin).toBeInstanceOf(CodebuffPlugin);
    expect(registry.get("cb")?.spec.id).toBe("codebuff");
    expect(registry.get("codebuff-sdk")?.spec.id).toBe("codebuff");

    const session = plugin!.startHeadless({
      threadId: "t-cb",
      cwd: "/repo/app",
      model: "codebuff/base@0.0.16",
      effort: "medium",
    });
    expect(session).toBeInstanceOf(CodebuffHeadlessExecutor);
    expect(session.agent).toBe("codebuff");
  });

  test("honors headlessFactory override", () => {
    let seenCwd = "";
    const fakeSession = {
      agent: "codebuff",
      threadId: "t-cb-custom",
      getSessionId: () => "cb-custom",
      isRunning: () => false,
      sendTurn: async () => ({ replyPreview: "ok" }),
      cancel: async () => {},
      stopAndFlush: async () => ({ sessionId: "cb-custom" }),
    };
    const plugin = new CodebuffPlugin({
      headlessFactory: (_req, launch) => {
        seenCwd = launch.cwd;
        return fakeSession;
      },
    });
    const session = plugin.startHeadless({ threadId: "t-cb-custom", cwd: "/repo/custom" });
    expect(session).toBe(fakeSession);
    expect(seenCwd).toBe("/repo/custom");
  });
});

describe("CodebuffHeadlessExecutor (@codebuff/sdk)", () => {
  test("streams chunks & events, chains previousRun across turns, tracks cost, and handles stopAndFlush", async () => {
    let seenConfig: CodebuffRuntimeConfig | undefined;
    const seenPrompts: string[] = [];
    const seenPreviousRuns: Array<RunState | undefined> = [];

    const clientFactory: CodebuffClientFactory = (cfg) => {
      seenConfig = cfg;
      return {
        async run(options: RunOptions & CodebuffClientOptions): Promise<RunState> {
          seenPrompts.push(options.prompt);
          seenPreviousRuns.push(options.previousRun);
          const idx = seenPrompts.length;

          if (idx === 1) {
            await options.handleEvent?.({
              type: "start",
              agentId: "cb-agent-1",
              messageHistoryLength: 0,
            });
            await options.handleEvent?.({
              type: "tool_call",
              toolCallId: "tc-1",
              toolName: "read_files",
              input: { paths: ["src/index.ts"] },
            });
            await options.handleEvent?.({
              type: "tool_result",
              toolCallId: "tc-1",
              toolName: "read_files",
              output: [{ type: "json", value: { content: "export {}" } }],
            });
            await options.handleStreamChunk?.("First ");
            await options.handleStreamChunk?.("Codebuff reply.");
            await options.handleEvent?.({
              type: "finish",
              agentId: "cb-agent-1",
              totalCost: 0.012,
            });
            return {
              output: { type: "lastMessage", value: "First Codebuff reply." },
            };
          }

          await options.handleEvent?.({
            type: "finish",
            agentId: "cb-agent-1",
            totalCost: 0.008,
          });
          return {
            output: { type: "lastMessage", value: "Second Codebuff reply." },
          };
        },
      };
    };

    const exec = new CodebuffHeadlessExecutor({
      threadId: "t-cb-1",
      launch: makeLaunch({ cwd: "/repo/app", env: { CODEBUFF_API_KEY: "cb-test" } }),
      model: "codebuff/base@0.0.16",
      clientFactory,
    });

    const events1: HeadlessTurnEvent[] = [];
    const events2: HeadlessTurnEvent[] = [];

    const [res1, res2] = await Promise.all([
      exec.sendTurn("Turn one", (ev) => events1.push(ev)),
      exec.sendTurn("Turn two", (ev) => events2.push(ev)),
    ]);

    expect(seenConfig?.agent).toBe("codebuff/base@0.0.16");
    expect(seenPrompts).toEqual(["Turn one", "Turn two"]);
    expect(seenPreviousRuns[0]).toBeUndefined();
    expect(seenPreviousRuns[1]).toEqual({
      output: { type: "lastMessage", value: "First Codebuff reply." },
    });
    expect(exec.getSessionId()).toBe("cb-agent-1");
    expect(res1.replyPreview).toBe("First Codebuff reply.");
    expect(res2.replyPreview).toBe("Second Codebuff reply.");
    expect(events1.map((e) => e.type)).toEqual([
      "session_init",
      "tool_use",
      "tool_result",
      "text_delta",
      "text_delta",
      "completed",
    ]);
    expect(events2.map((e) => e.type)).toEqual(["text_delta", "completed"]);

    const flushed = await exec.stopAndFlush();
    expect(flushed.sessionId).toBe("cb-agent-1");
    expect(flushed.usage?.cost_usd).toBeCloseTo(0.02, 6);
    expect(flushed.usage?.cost_priced).toBe(true);

    await expect(exec.sendTurn("After stop")).rejects.toMatchObject({
      name: "CodebuffHeadlessError",
      code: "session_stopped",
    });
  });

  test("maps output.type === 'error' and thrown errors with retryability", async () => {
    let idx = 0;
    const exec = new CodebuffHeadlessExecutor({
      threadId: "t-cb-err",
      launch: makeLaunch(),
      clientFactory: () => ({
        async run(): Promise<RunState> {
          idx += 1;
          if (idx === 1) {
            return {
              output: { type: "error", message: "429 rate limit exceeded" },
            };
          }
          throw new Error("Invalid CODEBUFF_API_KEY");
        },
      }),
    });

    const events: HeadlessTurnEvent[] = [];
    await expect(exec.sendTurn("Fail 1", (e) => events.push(e))).rejects.toMatchObject({
      name: "CodebuffHeadlessError",
      code: "codebuff_error",
      retryable: true,
    });
    expect(events).toEqual([
      {
        type: "failed",
        code: "codebuff_error",
        message: "429 rate limit exceeded",
        retryable: true,
      },
    ]);

    await expect(exec.sendTurn("Fail 2")).rejects.toMatchObject({
      name: "CodebuffHeadlessError",
      code: "codebuff_error",
      retryable: false,
    });
  });

  test("cancel() aborts active run via AbortSignal and rejects queued turns", async () => {
    let seenSignal: AbortSignal | undefined;

    const exec = new CodebuffHeadlessExecutor({
      threadId: "t-cb-cancel",
      launch: makeLaunch(),
      clientFactory: () => ({
        async run(options): Promise<RunState> {
          seenSignal = options.signal;
          await new Promise<void>((_, reject) => {
            if (options.signal?.aborted) {
              reject(new Error("aborted"));
              return;
            }
            options.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          });
          return { output: { type: "lastMessage", value: "" } };
        },
      }),
    });

    const p1 = exec.sendTurn("Long turn").catch((e: unknown) => e);
    const p2 = exec.sendTurn("Queued turn").catch((e: unknown) => e);

    await new Promise((r) => setTimeout(r, 15));
    expect(exec.isRunning()).toBe(true);

    await exec.cancel("user requested");

    const [err1, err2] = await Promise.all([p1, p2]);
    expect(seenSignal?.aborted).toBe(true);
    expect(err1).toBeInstanceOf(CodebuffHeadlessError);
    expect(err1).toMatchObject({
      code: "cancelled",
      message: "Turn cancelled: user requested",
    });
    expect(err2).toBeInstanceOf(CodebuffHeadlessError);
    expect(err2).toMatchObject({
      code: "cancelled",
      message: "Turn cancelled: user requested",
    });
    expect(exec.isRunning()).toBe(false);
  });
});
