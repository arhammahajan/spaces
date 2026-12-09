import { describe, expect, test } from "bun:test";
import {
  AuthenticationRequiredError,
  DiffTarget,
  type ScanOptions,
} from "@openai/codex-security";
import type { HeadlessTurnEvent, InteractiveLaunchSpec } from "../../types";
import { createDefaultPluginRegistry } from "../index";
import {
  CodexSecurityHeadlessError,
  CodexSecurityHeadlessExecutor,
  CodexSecurityPlugin,
  buildCodexSecurityConfig,
  type CodexSecurityClientFactory,
  type CodexSecurityRuntimeConfig,
} from "./index";

function makeLaunch(overrides: Partial<InteractiveLaunchSpec> = {}): InteractiveLaunchSpec {
  return {
    argv: ["codex-security"],
    cwd: "/repo/app",
    env: {},
    unsetEnv: [],
    ...overrides,
  };
}

describe("buildCodexSecurityConfig (@openai/codex-security)", () => {
  test("translates launch spec, model/effort, accessLevel, targets, exclusions, diff, and scan options", () => {
    const cfg = buildCodexSecurityConfig({
      launch: makeLaunch({
        cwd: "/repo/sec",
        argv: [
          "codex-security",
          "--mode",
          "deep",
          "--target",
          "src",
          "--target=packages/api",
          "--exclude",
          "src/fixtures",
          "--auth",
          "api-key",
          "--output-dir",
          "/tmp/sec-out",
          "--max-cost-usd",
          "2.5",
          "--python-path",
          "/usr/bin/python3.12",
          "--plugin-path",
          "/opt/sec-plugin",
          "--owner-suggestions",
        ],
      }),
      accessLevel: "full",
      model: "gpt-5.4",
      effort: "high",
    });

    expect(cfg.repositoryPath).toBe("/repo/sec");
    expect(cfg.clientConfig).toEqual({
      codexOverrides: {
        model: "gpt-5.4",
        model_reasoning_effort: "high",
        approval_policy: "never",
      },
      pythonPath: "/usr/bin/python3.12",
      pluginPath: "/opt/sec-plugin",
    });
    expect(cfg.scanOptions).toEqual({
      mode: "deep",
      target: ["src", "packages/api"],
      excludePaths: ["src/fixtures"],
      auth: "api-key",
      outputDir: "/tmp/sec-out",
      maxCostUsd: 2.5,
      ownerSuggestions: true,
    });

    const diffCfg = buildCodexSecurityConfig({
      launch: makeLaunch({
        argv: ["codex-security", "--diff", "origin/main", "--mock"],
        env: { PYTHON: "/usr/local/bin/python3" },
      }),
      accessLevel: "read-only",
    });
    expect(diffCfg.clientConfig).toEqual({
      codexOverrides: { approval_policy: "on-request" },
      pythonPath: "/usr/local/bin/python3",
    });
    expect(diffCfg.scanOptions.target).toEqual(DiffTarget.refs({ base: "origin/main" }));
    expect(diffCfg.scanOptions.mock).toBe(true);

    const wtCfg = buildCodexSecurityConfig({
      launch: makeLaunch({ argv: ["codex-security", "--diff-working-tree"] }),
    });
    expect(wtCfg.scanOptions.target).toEqual(DiffTarget.workingTree());
  });
});

describe("CodexSecurityPlugin & registry integration", () => {
  test("is registered in createDefaultPluginRegistry and starts CodexSecurityHeadlessExecutor", () => {
    const registry = createDefaultPluginRegistry();
    const plugin = registry.get("codex-security");
    expect(plugin).toBeInstanceOf(CodexSecurityPlugin);
    expect(registry.get("codex_security")?.spec.id).toBe("codex-security");
    expect(registry.get("cs")?.spec.id).toBe("codex-security");

    const session = plugin!.startHeadless({
      threadId: "t-sec",
      cwd: "/repo/app",
      model: "gpt-5.4",
      effort: "high",
    });
    expect(session).toBeInstanceOf(CodexSecurityHeadlessExecutor);
    expect(session.agent).toBe("codex-security");
  });

  test("honors headlessFactory override", () => {
    let seenCwd = "";
    const fakeSession = {
      agent: "codex-security",
      threadId: "t-sec-custom",
      getSessionId: () => "scan-custom",
      isRunning: () => false,
      sendTurn: async () => ({ replyPreview: "ok" }),
      cancel: async () => {},
      stopAndFlush: async () => ({ sessionId: "scan-custom" }),
    };
    const plugin = new CodexSecurityPlugin({
      headlessFactory: (_req, launch) => {
        seenCwd = launch.cwd;
        return fakeSession;
      },
    });
    const session = plugin.startHeadless({ threadId: "t-sec-custom", cwd: "/repo/custom" });
    expect(session).toBe(fakeSession);
    expect(seenCwd).toBe("/repo/custom");
  });
});

describe("CodexSecurityHeadlessExecutor (@openai/codex-security)", () => {
  test("streams lifecycle, activity, usage/cost across serialized scans and closes on stopAndFlush", async () => {
    let seenConfig: CodexSecurityRuntimeConfig | undefined;
    const seenPrompts: Array<string | undefined> = [];
    const seenParentScanIds: Array<string | undefined> = [];
    let closed = false;
    let callCount = 0;

    const clientFactory: CodexSecurityClientFactory = (cfg) => {
      seenConfig = cfg;
      return {
        async run(_repo: string, options?: ScanOptions) {
          callCount += 1;
          const idx = callCount;
          seenPrompts.push(options?.scanPrompt);
          seenParentScanIds.push(options?.parentScanId);

          options?.onLifecycle?.({
            scanId: `scan-${idx}`,
            mode: "standard",
            startedAt: "2026-12-09T00:00:00Z",
            status: "running",
            finishedAt: null,
            hasReportableFindings: null,
            surface: "sdk",
            packageVersion: "0.12.1",
            pluginVersion: "1.0.0",
            mock: false,
          });

          if (idx === 1) {
            options?.onActivity?.({
              id: "act-1",
              kind: "command",
              status: "running",
              description: "git diff origin/main",
              paths: ["src/auth.ts"],
            });
            options?.onActivity?.({
              id: "act-1",
              kind: "command",
              status: "completed",
              description: "git diff origin/main",
              paths: ["src/auth.ts"],
            });
            options?.onActivity?.({
              id: "act-2",
              kind: "message",
              status: "completed",
              description: "Found 1 high severity SQL injection in src/auth.ts.",
              paths: [],
            });
            options?.onUsage?.({
              input_tokens: 1200,
              cached_input_tokens: 300,
              cache_write_input_tokens: 0,
              output_tokens: 250,
              reasoning_output_tokens: 80,
              total_tokens: 1450,
            });
            const cost = {
              model: "gpt-5.4",
              inputTokens: 1200,
              cachedInputTokens: 300,
              cacheWriteInputTokens: 0,
              outputTokens: 250,
              estimatedUsd: 0.042,
            };
            options?.onCost?.(cost);

            return {
              threadId: "scan-thread-1",
              reportPath: "/tmp/scan-1/report.md",
              cost,
              findings: {
                findings: [{ severity: "high" }],
              } as never,
              manifest: { scan: { id: "scan-1" } } as never,
              turnResult: {
                finalResponse: "Found 1 high severity SQL injection in src/auth.ts.",
              },
            };
          }

          return {
            threadId: "scan-thread-1",
            reportPath: "/tmp/scan-2/report.md",
            cost: {
              model: "gpt-5.4",
              inputTokens: 400,
              cachedInputTokens: 100,
              cacheWriteInputTokens: 0,
              outputTokens: 90,
              estimatedUsd: 0.015,
            },
            findings: { findings: [] } as never,
            manifest: { scan: { id: "scan-2" } } as never,
            turnResult: {},
          };
        },
        async close() {
          closed = true;
        },
      };
    };

    const exec = new CodexSecurityHeadlessExecutor({
      threadId: "t-sec-1",
      launch: makeLaunch({ cwd: "/repo/sec" }),
      model: "gpt-5.4",
      clientFactory,
    });

    const events1: HeadlessTurnEvent[] = [];
    const events2: HeadlessTurnEvent[] = [];

    const [res1, res2] = await Promise.all([
      exec.sendTurn("Focus on authentication", (ev) => events1.push(ev)),
      exec.sendTurn("Verify remediation", (ev) => events2.push(ev)),
    ]);

    expect(seenConfig?.repositoryPath).toBe("/repo/sec");
    expect(seenPrompts).toEqual(["Focus on authentication", "Verify remediation"]);
    expect(seenParentScanIds).toEqual([undefined, "scan-thread-1"]);
    expect(exec.getSessionId()).toBe("scan-thread-1");
    expect(res1.replyPreview).toBe("Found 1 high severity SQL injection in src/auth.ts.");
    expect(res1.usage).toEqual({
      input_tokens: 1200,
      output_tokens: 250,
      reasoning_tokens: 80,
      cache_read_tokens: 300,
      cache_write_tokens: 0,
      cost_usd: 0.042,
      cost_priced: true,
    });
    expect(events1.map((e) => e.type)).toEqual([
      "session_init",
      "tool_use",
      "tool_result",
      "text_delta",
      "completed",
    ]);
    expect(res2.replyPreview).toContain("0 findings");
    expect(res2.replyPreview).toContain("/tmp/scan-2/report.md");

    const flushed = await exec.stopAndFlush();
    expect(closed).toBe(true);
    expect(flushed).toEqual({
      sessionId: "scan-thread-1",
      usage: {
        input_tokens: 1600,
        output_tokens: 340,
        reasoning_tokens: 80,
        cache_read_tokens: 400,
        cache_write_tokens: 0,
        cost_usd: 0.057,
        cost_priced: true,
      },
    });

    await expect(exec.sendTurn("After stop")).rejects.toMatchObject({
      name: "CodexSecurityHeadlessError",
      code: "session_stopped",
    });
  });

  test("maps SDK errors with retryability", async () => {
    let idx = 0;
    const exec = new CodexSecurityHeadlessExecutor({
      threadId: "t-sec-err",
      launch: makeLaunch(),
      clientFactory: () => ({
        async run() {
          idx += 1;
          if (idx === 1) {
            throw new Error("HTTP 429 rate limit exceeded");
          }
          throw new AuthenticationRequiredError("Please run cs login");
        },
        async close() {},
      }),
    });

    const events: HeadlessTurnEvent[] = [];
    await expect(exec.sendTurn("Scan 1", (e) => events.push(e))).rejects.toMatchObject({
      name: "CodexSecurityHeadlessError",
      code: "scan_failed",
      retryable: true,
    });
    expect(events).toEqual([
      {
        type: "failed",
        code: "scan_failed",
        message: "HTTP 429 rate limit exceeded",
        retryable: true,
      },
    ]);

    await expect(exec.sendTurn("Scan 2")).rejects.toMatchObject({
      name: "CodexSecurityHeadlessError",
      code: "auth_required",
      retryable: false,
    });
  });

  test("cancel() aborts active scan via AbortSignal and rejects queued scans", async () => {
    let seenSignal: AbortSignal | undefined;

    const exec = new CodexSecurityHeadlessExecutor({
      threadId: "t-sec-cancel",
      launch: makeLaunch(),
      clientFactory: () => ({
        async run(_repo, options) {
          seenSignal = options?.signal;
          await new Promise<void>((_, reject) => {
            if (options?.signal?.aborted) {
              reject(new Error("aborted"));
              return;
            }
            options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          });
          throw new Error("unreachable");
        },
        async close() {},
      }),
    });

    const p1 = exec.sendTurn("Long scan").catch((e: unknown) => e);
    const p2 = exec.sendTurn("Queued scan").catch((e: unknown) => e);

    await new Promise((r) => setTimeout(r, 15));
    expect(exec.isRunning()).toBe(true);

    await exec.cancel("user requested");

    const [err1, err2] = await Promise.all([p1, p2]);
    expect(seenSignal?.aborted).toBe(true);
    expect(err1).toBeInstanceOf(CodexSecurityHeadlessError);
    expect(err1).toMatchObject({
      code: "cancelled",
      message: "Turn cancelled: user requested",
    });
    expect(err2).toBeInstanceOf(CodexSecurityHeadlessError);
    expect(err2).toMatchObject({
      code: "cancelled",
      message: "Turn cancelled: user requested",
    });
    expect(exec.isRunning()).toBe(false);
  });
});
