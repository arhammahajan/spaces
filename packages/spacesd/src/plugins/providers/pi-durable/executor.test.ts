import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  Harness,
  MemoryStorage,
  createRegistry,
} from "@earendil-works/pi-durable";
import type { HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import { createDefaultPluginRegistry } from "../index";
import {
  PiDurableHeadlessError,
  PiDurableHeadlessExecutor,
  PiDurablePlugin,
  buildPiDurableConfig,
  parsePiDurableModelRef,
} from "./index";

const tempDirs: string[] = [];

function makeTempDir(prefix = "pi-durable-test-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["pi-durable"],
    cwd: "/repo/app",
    env: {},
    unsetEnv: [],
    ...overrides,
  };
}

describe("buildPiDurableConfig (@earendil-works/pi-durable)", () => {
  test("parses provider/model refs, effort, accessLevel, storage mode, and env", () => {
    expect(parsePiDurableModelRef("anthropic/claude-sonnet-4-5")).toEqual({
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
    });
    expect(parsePiDurableModelRef("openai:gpt-5-codex")).toEqual({
      provider: "openai",
      modelId: "gpt-5-codex",
    });
    expect(parsePiDurableModelRef("claude-opus-4-6")).toEqual({
      provider: "anthropic",
      modelId: "claude-opus-4-6",
    });
    expect(parsePiDurableModelRef("gpt-5")).toEqual({
      provider: "openai",
      modelId: "gpt-5",
    });

    const cfg = buildPiDurableConfig({
      threadId: "t-1",
      launch: makeLaunch({
        cwd: "/repo/work",
        argv: [
          "pi-durable",
          "--provider",
          "openai",
          "--model",
          "gpt-5",
          "--thinking",
          "max",
          "--storage-dir",
          "/tmp/pi-durable-store",
          "--max-turns",
          "12",
          "--instructions",
          "Stay concise.",
        ],
        env: { OPENAI_API_KEY: "sk-test" },
        unsetEnv: ["ANTHROPIC_API_KEY"],
      }),
      accessLevel: "read-only",
    });

    expect(cfg.cwd).toBe("/repo/work");
    expect(cfg.model).toEqual({ provider: "openai", modelId: "gpt-5" });
    expect(cfg.thinkingLevel).toBe("xhigh");
    expect(cfg.readOnly).toBe(true);
    expect(cfg.storageMode).toBe("jsonl");
    expect(cfg.storageDir).toBe("/tmp/pi-durable-store");
    expect(cfg.maxTurns).toBe(12);
    expect(cfg.instructions).toContain("read-only mode");
    expect(cfg.instructions).toContain("Stay concise.");
    expect(cfg.env.OPENAI_API_KEY).toBe("sk-test");
    expect(cfg.env.ANTHROPIC_API_KEY).toBeUndefined();

    const memCfg = buildPiDurableConfig({
      threadId: "t-mem",
      launch: makeLaunch({ argv: ["pi-durable", "--memory"] }),
      accessLevel: "full",
      effort: "high",
    });
    expect(memCfg.storageMode).toBe("memory");
    expect(memCfg.storageDir).toBeUndefined();
    expect(memCfg.readOnly).toBe(false);
    expect(memCfg.thinkingLevel).toBe("high");
  });
});

describe("PiDurablePlugin & registry integration", () => {
  test("is registered in createDefaultPluginRegistry and starts PiDurableHeadlessExecutor", () => {
    const registry = createDefaultPluginRegistry();
    const plugin = registry.get("pi-durable");
    expect(plugin).toBeInstanceOf(PiDurablePlugin);
    expect(registry.get("pi_durable")?.spec.id).toBe("pi-durable");
    expect(registry.get("pidurable")?.spec.id).toBe("pi-durable");

    const session = plugin!.startHeadless({
      threadId: "t-pi-durable",
      cwd: "/repo/app",
      model: "openai/gpt-5",
      effort: "medium",
    });
    expect(session).toBeInstanceOf(PiDurableHeadlessExecutor);
    expect(session.agent).toBe("pi-durable");
  });

  test("honors headlessFactory override", () => {
    let seenCwd = "";
    const fakeSession = {
      agent: "pi-durable",
      threadId: "t-custom",
      getSessionId: () => "custom-sess",
      isRunning: () => false,
      sendTurn: async () => ({ replyPreview: "ok" }),
      cancel: async () => {},
      stopAndFlush: async () => ({ sessionId: "custom-sess" }),
    };
    const plugin = new PiDurablePlugin({
      headlessFactory: (_req, launch) => {
        seenCwd = launch.cwd;
        return fakeSession;
      },
    });
    const session = plugin.startHeadless({ threadId: "t-custom", cwd: "/repo/custom" });
    expect(session).toBe(fakeSession);
    expect(seenCwd).toBe("/repo/custom");
  });
});

describe("PiDurableHeadlessExecutor (@earendil-works/pi-durable)", () => {
  test("executes multi-turn durable conversation with real coding tools, streaming deltas, usage, and stopAndFlush", async () => {
    const workDir = makeTempDir("pi-durable-work-");
    const sampleFile = path.join(workDir, "hello.txt");
    writeFileSync(sampleFile, "Hello from durable workspace!\n", "utf8");

    const faux = fauxProvider({
      provider: "faux",
      models: [{ id: "faux-1" }],
      tokensPerSecond: 100_000,
    });
    const models = createModels();
    models.setProvider(faux.provider);

    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("read", { path: "hello.txt" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Read completed: Hello from durable workspace!"),
      fauxAssistantMessage("Second turn durable reply."),
    ]);

    const exec = new PiDurableHeadlessExecutor({
      threadId: "t-durable-e2e",
      launch: makeLaunch({ cwd: workDir, argv: ["pi-durable", "--memory"] }),
      model: "faux/faux-1",
      accessLevel: "read-only",
      models,
      storage: new MemoryStorage(),
    });

    const events1: HeadlessTurnEvent[] = [];
    const events2: HeadlessTurnEvent[] = [];

    const [res1, res2] = await Promise.all([
      exec.sendTurn("Read hello.txt", (ev) => events1.push(ev)),
      exec.sendTurn("Follow up", (ev) => events2.push(ev)),
    ]);

    expect(exec.getSessionId()).toBeTruthy();
    expect(res1.replyPreview).toBe("Read completed: Hello from durable workspace!");
    expect(res2.replyPreview).toBe("Second turn durable reply.");
    expect(events1.some((e) => e.type === "session_init")).toBe(true);
    expect(events1.some((e) => e.type === "text_delta")).toBe(true);
    expect(events1.at(-1)?.type).toBe("completed");
    expect(faux.state.callCount).toBe(3);

    const flushed = await exec.stopAndFlush();
    expect(flushed.sessionId).toBe(exec.getSessionId());
    expect(flushed.usage).toBeDefined();

    await expect(exec.sendTurn("After stop")).rejects.toMatchObject({
      name: "PiDurableHeadlessError",
      code: "session_stopped",
    });
  });

  test("persists durable JSONL storage and resumes conversation across executor instances", async () => {
    const workDir = makeTempDir("pi-durable-persist-work-");
    const storageDir = makeTempDir("pi-durable-jsonl-");

    const faux1 = fauxProvider({
      provider: "faux",
      models: [{ id: "faux-1" }],
      tokensPerSecond: 100_000,
    });
    const models1 = createModels();
    models1.setProvider(faux1.provider);
    faux1.setResponses([fauxAssistantMessage("Persisted turn 1.")]);

    const exec1 = new PiDurableHeadlessExecutor({
      threadId: "t-persist",
      launch: makeLaunch({
        cwd: workDir,
        argv: ["pi-durable", "--storage-dir", storageDir],
      }),
      model: "faux/faux-1",
      models: models1,
    });

    const res1 = await exec1.sendTurn("Remember alpha-42");
    const sessionId = res1.sessionId;
    expect(sessionId).toBeTruthy();
    expect(res1.replyPreview).toBe("Persisted turn 1.");
    await exec1.stopAndFlush();

    let seenUserTexts: string[] = [];
    const faux2 = fauxProvider({
      provider: "faux",
      models: [{ id: "faux-1" }],
      tokensPerSecond: 100_000,
    });
    const models2 = createModels();
    models2.setProvider(faux2.provider);
    faux2.setResponses([
      (ctx) => {
        seenUserTexts = ctx.messages
          .filter((m) => m.role === "user")
          .map((m) => (typeof m.content === "string" ? m.content : ""));
        return fauxAssistantMessage("Resumed turn 2.");
      },
    ]);

    const exec2 = new PiDurableHeadlessExecutor({
      threadId: "t-persist",
      sessionId,
      launch: makeLaunch({
        cwd: workDir,
        argv: ["pi-durable", "--storage-dir", storageDir],
      }),
      model: "faux/faux-1",
      models: models2,
    });

    const res2 = await exec2.sendTurn("What did I say?");
    expect(res2.sessionId).toBe(sessionId);
    expect(res2.replyPreview).toBe("Resumed turn 2.");
    // Both the persisted turn 1 prompt and the new turn 2 prompt are present in resumed context.
    expect(seenUserTexts).toEqual(["Remember alpha-42", "What did I say?"]);
    await exec2.stopAndFlush();
  });

  test("maps model errors to PiDurableHeadlessError with retryability", async () => {
    const faux = fauxProvider({
      provider: "faux",
      models: [{ id: "faux-1" }],
      tokensPerSecond: 100_000,
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "429 Rate limit exceeded",
      }),
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "Invalid API key",
      }),
    ]);

    const exec = new PiDurableHeadlessExecutor({
      threadId: "t-error",
      launch: makeLaunch({ argv: ["pi-durable", "--memory"] }),
      model: "faux/faux-1",
      harnessFactory: async () => ({
        harness: await Harness.open(
          new MemoryStorage(),
          {
            models,
            registry: createRegistry(),
            settings: {
              retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
            },
          },
          (await import("@earendil-works/chord/context")).BACKGROUND_CONTEXT,
        ),
      }),
    });

    const events: HeadlessTurnEvent[] = [];
    await expect(exec.sendTurn("Trigger 429", (ev) => events.push(ev))).rejects.toMatchObject({
      name: "PiDurableHeadlessError",
      code: "model_error",
      retryable: true,
    });
    expect(events.some((e) => e.type === "failed" && e.retryable)).toBe(true);

    await expect(exec.sendTurn("Trigger auth error")).rejects.toMatchObject({
      name: "PiDurableHeadlessError",
      code: "model_error",
      retryable: false,
    });

    await exec.stopAndFlush();
  });

  test("cancel() aborts an in-flight turn and rejects queued turns", async () => {
    let releaseModel: (() => void) | undefined;
    const faux = fauxProvider({
      provider: "faux",
      models: [{ id: "faux-1" }],
      tokensPerSecond: 100_000,
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      async (_ctx, opts) => {
        await new Promise<void>((resolve) => {
          releaseModel = resolve;
          if (opts?.signal?.aborted) {
            resolve();
            return;
          }
          opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return fauxAssistantMessage("aborted", { stopReason: "aborted" });
      },
    ]);

    const exec = new PiDurableHeadlessExecutor({
      threadId: "t-cancel",
      launch: makeLaunch({ argv: ["pi-durable", "--memory"] }),
      model: "faux/faux-1",
      models,
      storage: new MemoryStorage(),
    });

    const p1 = exec.sendTurn("Long running turn").catch((e: unknown) => e);
    const p2 = exec.sendTurn("Queued turn").catch((e: unknown) => e);

    await new Promise((r) => setTimeout(r, 25));
    expect(exec.isRunning()).toBe(true);

    await exec.cancel("user requested");
    releaseModel?.();

    const [err1, err2] = await Promise.all([p1, p2]);
    expect(err1).toBeInstanceOf(PiDurableHeadlessError);
    expect(err1).toMatchObject({
      code: "cancelled",
      message: "Turn cancelled: user requested",
    });
    expect(err2).toBeInstanceOf(PiDurableHeadlessError);
    expect(err2).toMatchObject({
      code: "cancelled",
      message: "Turn cancelled: user requested",
    });
    expect(exec.isRunning()).toBe(false);

    await exec.stopAndFlush();
  });
});
