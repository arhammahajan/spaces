import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { sha256Fingerprint } from "../../telemetry/helpers";
import { ClaudePlugin, encodeClaudeProjectSlug } from "../claude";
import type {
  CachedFileUsage,
  ProcessInfoLite,
  ProcessSnapshotLike,
  UsageFileCache,
} from "../types";
import { CodexPlugin } from "./codex";
import { CopilotPlugin } from "./copilot";
import { OpenCodePlugin } from "./opencode";
import { PiPlugin } from "./pi";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMemoryCache(): UsageFileCache {
  const store = new Map<string, CachedFileUsage>();
  return {
    get: (p) => store.get(p),
    put: (e) => {
      store.set(e.path, e);
    },
  };
}

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

function mockFetchJson(
  status: number,
  body: unknown,
  onReq?: (url: string, init?: RequestInit) => void,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    onReq?.(url, init);
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe("ClaudePlugin telemetry, usage, and quota", () => {
  test("readUsage scans JSONL incrementally, skips <synthetic>, extracts tools/speed/cost/dedupeKey", () => {
    const home = makeTempDir("spaces-claude-usage-");
    const projDir = path.join(home, ".claude", "projects", "-repo-app");
    mkdirSync(projDir, { recursive: true });

    const ts1 = Date.parse("2026-11-28T10:00:00.000Z");
    const ts2 = Date.parse("2026-11-28T10:01:00.000Z");
    const file = path.join(projDir, "sess-1.jsonl");
    const lines = [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-28T10:00:00.000Z",
        requestId: "req-syn",
        sessionId: "sess-1",
        cwd: "/repo/app",
        message: {
          id: "msg-syn",
          model: "<synthetic>",
          usage: { input_tokens: 100, output_tokens: 20 },
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-28T10:00:00.000Z",
        requestId: "req-1",
        sessionId: "sess-1",
        cwd: "/repo/app",
        costUSD: 0.042,
        message: {
          id: "msg-1",
          model: "claude-opus-4-6",
          usage: {
            input_tokens: 500,
            cache_read_input_tokens: 2000,
            cache_creation_input_tokens: 300,
            output_tokens: 150,
            speed: "fast",
          },
          content: [
            { type: "text", text: "Checking file" },
            { type: "tool_use", name: "Read", input: { file_path: "a.ts" } },
            { type: "tool_use", name: "Bash", input: { command: "bun test" } },
          ],
        },
      }),
      // Duplicate msg-1:req-1 should be deduped
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-28T10:01:00.000Z",
        requestId: "req-1",
        sessionId: "sess-1",
        cwd: "/repo/app",
        message: {
          id: "msg-1",
          model: "claude-opus-4-6",
          usage: { input_tokens: 500, output_tokens: 150 },
        },
      }),
    ];
    writeFileSync(file, `${lines.join("\n")}\n`, "utf8");

    const plugin = new ClaudePlugin({ homeDir: home });
    const cache = makeMemoryCache();
    const recs = plugin.readUsage({
      homeDir: home,
      profile: "work",
      isRealHome: false,
      cache,
    });

    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({
      provider: "claude",
      profile: "work",
      sessionId: "sess-1",
      cwd: "/repo/app",
      model: "claude-opus-4-6",
      speed: "fast",
      tsMs: ts1,
      uncachedInput: 500,
      cachedInput: 2000,
      cacheCreation: 300,
      outputTokens: 150,
      reasoningTokens: 0,
      reportedCostUsd: 0.042,
      dedupeKey: "claude:msg-1:req-1",
      tools: ["Read", "Bash"],
    });

    // Append a new line and verify incremental cache picks it up
    const extraLine = JSON.stringify({
      type: "assistant",
      timestamp: new Date(ts2).toISOString(),
      requestId: "req-2",
      sessionId: "sess-1",
      cwd: "/repo/app",
      message: {
        id: "msg-2",
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 100, output_tokens: 50 },
      },
    });
    writeFileSync(file, `${lines.join("\n")}\n${extraLine}\n`, "utf8");
    const recs2 = plugin.readUsage({
      homeDir: home,
      isRealHome: false,
      cache,
    });
    expect(recs2).toHaveLength(2);
    expect(recs2[1]?.dedupeKey).toBe("claude:msg-2:req-2");
  });

  test("readSessionTelemetry computes usage, compaction heuristic, settings, memory, and ignores subagents/symlinks", () => {
    const home = makeTempDir("spaces-claude-tel-");
    const cwd = path.join(home, "proj");
    mkdirSync(cwd, { recursive: true });
    const slug = encodeClaudeProjectSlug(cwd);
    const projDir = path.join(home, ".claude", "projects", slug);
    mkdirSync(path.join(projDir, "subagents"), { recursive: true });
    mkdirSync(path.join(projDir, "memory"), { recursive: true });

    writeFileSync(path.join(projDir, "memory", "MEMORY.md"), "line1\nline2\nline3\n", "utf8");
    writeFileSync(path.join(projDir, "memory", "notes.md"), "extra\n", "utf8");

    writeFileSync(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({ model: "claude-opus-4-6[1m]", effortLevel: "high" }),
      "utf8",
    );

    const subagentFile = path.join(projDir, "subagents", "sub-1.jsonl");
    writeFileSync(subagentFile, "{}\n", "utf8");

    const mainFile = path.join(projDir, "main-sess.jsonl");
    const lines = [
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "Fix telemetry bug" },
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          model: "claude-opus-4-6",
          usage: {
            input_tokens: 2000,
            cache_read_input_tokens: 50000,
            cache_creation_input_tokens: 1000,
            output_tokens: 400,
          },
          content: [{ type: "tool_use", name: "Read", input: { file_path: "src/app.ts" } }],
        },
      }),
      // Compaction drop: curCtx = 5000 < 52000*0.7, prevCacheRead=50000 > 1000, cr=500 < 50000/5
      JSON.stringify({
        type: "assistant",
        message: {
          model: "claude-opus-4-6",
          usage: {
            input_tokens: 4500,
            cache_read_input_tokens: 500,
            cache_creation_input_tokens: 0,
            output_tokens: 300,
          },
        },
      }),
    ];
    writeFileSync(mainFile, `${lines.join("\n")}\n`, "utf8");

    const symLink = path.join(projDir, "sym.jsonl");
    symlinkSync(mainFile, symLink);

    const plugin = new ClaudePlugin({ homeDir: home });

    // Symlink in openFiles must be rejected; subagent in openFiles must be skipped; mainFile matched
    const metrics = plugin.readSessionTelemetry({
      pid: 100,
      agentPid: 101,
      cwd,
      homeDir: home,
      configRoots: [path.join(home, ".claude")],
      cmdline: ["claude"],
      openFiles: [subagentFile, symLink, mainFile],
      slowTick: false,
    });

    expect(metrics).not.toBeNull();
    expect(metrics?.sessionId).toBe("main-sess");
    expect(metrics?.model).toBe("claude-opus-4-6");
    expect(metrics?.configuredModel).toBe("claude-opus-4-6[1m]");
    expect(metrics?.effort).toBe("high");
    expect(metrics?.contextWindow).toBe(1_000_000);
    expect(metrics?.turnCount).toBe(2);
    expect(metrics?.compactions).toBe(1);
    expect(metrics?.contextTokens).toBe(5000);
    expect(metrics?.usage.input_tokens).toBe(6500);
    expect(metrics?.usage.output_tokens).toBe(700);
    expect(metrics?.usage.cache_read_tokens).toBe(50500);
    expect(metrics?.usage.cache_write_tokens).toBe(1000);
    expect(metrics?.memoryFiles).toBe(2);
    expect(metrics?.memoryLines).toBe(3);
    expect(metrics?.tokenHistory).toEqual([53400, 5300]);
    expect(metrics?.contextHistory).toEqual([52000, 5000]);
  });

  test("readQuota live API, cedar_ember credits, local Tier-2 fallback, profile isolation, and normalizeQuotaWindows", async () => {
    const home = makeTempDir("spaces-claude-quota-");
    const cfgDir = path.join(home, ".claude");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      path.join(cfgDir, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: { accessToken: "tok-claude-secret", subscriptionType: "max" },
      }),
      "utf8",
    );
    writeFileSync(
      path.join(cfgDir, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: "dev@example.com" } }),
      "utf8",
    );

    let capturedHeaders: Headers | undefined;
    const futureIso = new Date(Date.now() + 86_400_000).toISOString();
    const resetsFiveIso = "2026-11-28T15:00:00.000Z";
    const resetsSevenIso = "2026-12-05T00:00:00.000Z";

    const plugin = new ClaudePlugin({ homeDir: home });
    const live = await plugin.readQuota({
      profile: "default",
      homeDir: home,
      realHomeDir: home,
      isDefault: true,
      mode: "live",
      fetchFn: mockFetchJson(
        200,
        {
          five_hour: { utilization: 35, resets_at: resetsFiveIso },
          seven_day: { utilization: 100, resets_at: resetsSevenIso },
          seven_day_sonnet: { utilization: 40, resets_at: resetsSevenIso },
          cedar_ember: {
            eligible: true,
            next_grant_id: "grant_1",
            grants: [
              { id: "grant_1", resets_left: 2, ends_at: futureIso, paused: false, usable_now: true },
            ],
          },
        },
        (_url, init) => {
          capturedHeaders = new Headers(init?.headers);
        },
      ),
    });

    expect(live).not.toBeNull();
    expect(capturedHeaders?.get("anthropic-beta")).toBe("oauth-2025-04-20");
    expect(capturedHeaders?.get("user-agent")).toBe("claude-cli/2.1.0 (external, cli)");
    expect(live?.email).toBe("dev@example.com");
    expect(live?.plan).toBe("max");
    expect(live?.credentialFingerprint).toBe(sha256Fingerprint("claude", "tok-claude-secret"));
    expect(live?.windows.map((w) => w.id)).toEqual(["five_hour", "seven_day", "seven_day_sonnet"]);
    expect(live?.resetCredits?.available_count).toBe(2);
    expect(live?.resetCredits?.next_credit_id).toBe("grant_1");

    // Weekly-exhausted suppression via normalizeQuotaWindows
    const normalized = plugin.normalizeQuotaWindows(live!.windows);
    const sessionWin = normalized.find((w) => w.id === "five_hour");
    expect(sessionWin?.used_percent).toBe(100);
    expect(sessionWin?.resets_at_ms).toBe(Date.parse(resetsSevenIso));

    // Named profile with isolated empty home must NOT inherit default home credentials
    const isolatedHome = makeTempDir("spaces-claude-iso-");
    const isoRes = await plugin.readQuota({
      profile: "work",
      homeDir: isolatedHome,
      realHomeDir: home,
      isDefault: false,
      mode: "live",
    });
    expect(isoRes?.unavailable?.reason).toBe("unsupported");

    // Tier-2 5h local JSONL estimator in localOnly mode
    const projDir = path.join(isolatedHome, ".claude", "projects", "-app");
    mkdirSync(projDir, { recursive: true });
    writeFileSync(
      path.join(projDir, "s1.jsonl"),
      `${JSON.stringify({
        type: "assistant",
        timestamp: new Date(Date.now() - 60_000).toISOString(),
        message: {
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 400_000, output_tokens: 100_000, cache_creation_input_tokens: 0 },
        },
      })}\n`,
      "utf8",
    );
    const est = await plugin.readQuota({
      profile: "work",
      homeDir: isolatedHome,
      realHomeDir: home,
      isDefault: false,
      mode: "localOnly",
      env: { SPACES_CLAUDE_5H_TOKEN_LIMIT: "1000000" },
    });
    expect(est?.source).toBe("estimated_5h");
    expect(est?.windows[0]?.used_percent).toBeCloseTo(50, 1);
  });
});

describe("CodexPlugin telemetry, usage, quota, and live MCP", () => {
  test("readUsage tracks stateful codexUsageScanState, uncachedInput, tools, and fork burst suppression", () => {
    const home = makeTempDir("spaces-codex-usage-");
    const sessDir = path.join(home, ".codex", "sessions", "2026", "11", "28");
    mkdirSync(sessDir, { recursive: true });

    const normalFile = path.join(sessDir, "rollout-2026-11-28-aaaa.jsonl");
    writeFileSync(
      normalFile,
      [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-11-28T10:00:00.000Z",
          payload: { id: "sid-1", cwd: "/repo/codex" },
        }),
        JSON.stringify({
          type: "turn_context",
          timestamp: "2026-11-28T10:00:01.000Z",
          payload: { model: "gpt-5-codex", service_tier: "priority" },
        }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-11-28T10:00:02.000Z",
          payload: { type: "function_call", name: "exec_command" },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-11-28T10:00:03.000Z",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 1000,
                cached_input_tokens: 600,
                cache_write_input_tokens: 100,
                output_tokens: 200,
                reasoning_output_tokens: 80,
              },
              total_token_usage: {
                input_tokens: 1000,
                cached_input_tokens: 600,
                cache_write_input_tokens: 100,
                output_tokens: 200,
                reasoning_output_tokens: 80,
              },
            },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Forked rollout: first burst within 1000ms suppressed, subsequent event emitted
    const forkFile = path.join(sessDir, "rollout-2026-11-28-fork.jsonl");
    writeFileSync(
      forkFile,
      [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-11-28T10:05:00.000Z",
          payload: { id: "sid-fork", cwd: "/repo/codex", forked_from_id: "sid-1", model: "gpt-5-codex" },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-11-28T10:05:00.100Z",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 500, output_tokens: 50 } },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-11-28T10:05:00.500Z",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 600, output_tokens: 60 } },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-11-28T10:05:02.000Z",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 700, output_tokens: 70 } },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const plugin = new CodexPlugin({ homeDir: home });
    const recs = plugin.readUsage({ homeDir: home, isRealHome: false });
    expect(recs).toHaveLength(2);

    const normal = recs.find((r) => r.sessionId === "sid-1")!;
    expect(normal.uncachedInput).toBe(300);
    expect(normal.cachedInput).toBe(600);
    expect(normal.cacheCreation).toBe(100);
    expect(normal.outputTokens).toBe(200);
    expect(normal.reasoningTokens).toBe(80);
    expect(normal.speed).toBe("fast");
    expect(normal.tools).toEqual(["Bash"]);

    const forked = recs.find((r) => r.sessionId === "sid-fork")!;
    expect(forked.uncachedInput).toBe(700);
    expect(forked.outputTokens).toBe(70);
  });

  test("readSessionTelemetry parses rollout metrics and caches rate_limits for localOnly readQuota", async () => {
    const home = makeTempDir("spaces-codex-tel-");
    const sessDir = path.join(home, ".codex", "sessions");
    mkdirSync(sessDir, { recursive: true });
    const rollout = path.join(sessDir, "rollout-2026-11-28-sess9.jsonl");
    writeFileSync(
      rollout,
      [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-11-28T11:00:00.000Z",
          payload: { id: "sess9", cwd: "/repo/c" },
        }),
        JSON.stringify({
          type: "turn_context",
          timestamp: "2026-11-28T11:00:01.000Z",
          payload: { model: "gpt-5-codex", effort: "high", model_context_window: 272000 },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-11-28T11:00:02.000Z",
          payload: { type: "agent_message", message: "Working" },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-11-28T11:00:03.000Z",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { input_tokens: 40000, cached_input_tokens: 30000, output_tokens: 500 },
              last_token_usage: { input_tokens: 40000, cached_input_tokens: 30000, output_tokens: 500 },
            },
            rate_limits: {
              limit_id: "codex",
              primary: { used_percent: 25, window_minutes: 300, resets_at: 1800000000 },
              secondary: { used_percent: 60, window_minutes: 10080, resets_at: 1800500000 },
            },
          },
        }),
        // Compaction drop
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-11-28T11:00:10.000Z",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 8000, cached_input_tokens: 1000, output_tokens: 200 },
            },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const plugin = new CodexPlugin({ homeDir: home });
    const metrics = plugin.readSessionTelemetry({
      pid: 200,
      agentPid: 201,
      cwd: "/repo/c",
      homeDir: home,
      configRoots: [path.join(home, ".codex")],
      cmdline: ["codex"],
      openFiles: [rollout],
      slowTick: false,
    });

    expect(metrics).not.toBeNull();
    expect(metrics?.sessionId).toBe("sess9");
    expect(metrics?.model).toBe("gpt-5-codex");
    expect(metrics?.effort).toBe("high");
    expect(metrics?.contextWindow).toBe(272000);
    expect(metrics?.turnCount).toBe(1);
    expect(metrics?.compactions).toBe(1);
    expect(metrics?.usage.input_tokens).toBe(10000);
    expect(metrics?.usage.cache_read_tokens).toBe(30000);

    // localOnly quota reads the cached rollout rate_limits without HTTP
    let called = false;
    const localQuota = await plugin.readQuota({
      profile: "default",
      homeDir: home,
      realHomeDir: home,
      isDefault: true,
      mode: "localOnly",
      fetchFn: mockFetchJson(200, {}, () => {
        called = true;
      }),
    });
    expect(called).toBe(false);
    expect(localQuota?.source).toBe("rollout");
    expect(localQuota?.windows).toHaveLength(2);
    expect(localQuota?.windows[0]?.used_percent).toBe(25);
  });

  test("readQuota rejects api_key auth_mode, probes live wham/usage with JWT claims, and normalizes weekly exhaustion", async () => {
    const home = makeTempDir("spaces-codex-quota-");
    const codexDir = path.join(home, ".codex");
    mkdirSync(codexDir, { recursive: true });

    const plugin = new CodexPlugin({ homeDir: home });

    // 1. api_key auth_mode -> unsupported
    writeFileSync(
      path.join(codexDir, "auth.json"),
      JSON.stringify({ auth_mode: "api_key", OPENAI_API_KEY: "sk-test" }),
      "utf8",
    );
    const apiKeyRes = await plugin.readQuota({
      profile: "default",
      homeDir: home,
      realHomeDir: home,
      isDefault: true,
      mode: "live",
    });
    expect(apiKeyRes?.unavailable?.reason).toBe("unsupported");

    // 2. OAuth JWT + live wham/usage
    const idToken = makeJwt({
      email: "codex@example.com",
      "https://api.openai.com/auth": {
        chatgpt_plan_type: "pro",
        chatgpt_account_id: "acct-jwt-123",
      },
    });
    writeFileSync(
      path.join(codexDir, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { access_token: "codex-access-tok", id_token: idToken },
      }),
      "utf8",
    );

    let capturedHeaders: Headers | undefined;
    const live = await plugin.readQuota({
      profile: "default",
      homeDir: home,
      realHomeDir: home,
      isDefault: true,
      mode: "live",
      fetchFn: mockFetchJson(
        200,
        {
          plan_type: "pro",
          rate_limit: {
            primary_window: { used_percent: 20, limit_window_seconds: 18000, reset_at: 1800000000 },
            secondary_window: { used_percent: 100, limit_window_seconds: 604800, reset_at: 1800600000 },
          },
          reset_credits: {
            available_count: 3,
            credits: [{ status: "available", expires_at: 1801000000 }],
          },
        },
        (_url, init) => {
          capturedHeaders = new Headers(init?.headers);
        },
      ),
    });

    expect(capturedHeaders?.get("chatgpt-account-id")).toBe("acct-jwt-123");
    expect(capturedHeaders?.get("originator")).toBe("codex_cli_rs");
    expect(live?.email).toBe("codex@example.com");
    expect(live?.plan).toBe("pro");
    expect(live?.credentialFingerprint).toBe(sha256Fingerprint("codex", "codex-access-tok"));
    expect(live?.resetCredits?.available_count).toBe(3);

    const normalized = plugin.normalizeQuotaWindows(live!.windows);
    const sessionWin = normalized.find((w) => w.kind === "session");
    expect(sessionWin?.used_percent).toBe(100);
    expect(sessionWin?.resets_at_ms).toBe(1800600000 * 1000);
  });

  test("collectLiveMcp discovers codex mcp-server processes, sums RSS, resolves parent CLI & active rollout threads", () => {
    const dir = makeTempDir("spaces-codex-mcp-");
    const activeRollout = path.join(dir, "rollout-active.jsonl");
    const staleRollout = path.join(dir, "rollout-stale.jsonl");
    writeFileSync(activeRollout, "{}\n", "utf8");
    writeFileSync(staleRollout, "{}\n", "utf8");
    const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000);
    utimesSync(staleRollout, twoHoursAgo, twoHoursAgo);

    const procs = new Map<number, ProcessInfoLite>([
      [10, { pid: 10, ppid: 1, cmdline: ["/usr/local/bin/claude"], cwd: dir, rssKb: 50000 }],
      [
        20,
        {
          pid: 20,
          ppid: 10,
          cmdline: ["/home/user/.local/bin/codex", "mcp-server", "--profile", "work"],
          cwd: dir,
          rssKb: 30000,
        },
      ],
      [21, { pid: 21, ppid: 20, cmdline: ["node", "helper.js"], cwd: dir, rssKb: 12000 }],
      [30, { pid: 30, ppid: 1, cmdline: ["grep", "codex mcp-server"], cwd: dir, rssKb: 1000 }],
    ]);
    const childrenByPid = new Map<number, readonly number[]>([
      [10, [20]],
      [20, [21]],
    ]);
    const snapshot: ProcessSnapshotLike = {
      processes: procs,
      childrenByPid,
      getOpenFiles: (pid) => (pid === 20 ? [activeRollout, staleRollout, "/tmp/other.log"] : []),
    };

    const plugin = new CodexPlugin();
    const servers = plugin.collectLiveMcp(snapshot);
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({
      agent: "codex",
      pid: 20,
      ppid: 10,
      parent_cli: "claude",
      profile: "work",
      mem_kb: 42000,
      active_threads: 1,
      total_threads: 2,
    });
    expect(servers[0]?.threads.find((t) => t.path === activeRollout)?.active).toBe(true);
    expect(servers[0]?.threads.find((t) => t.path === staleRollout)?.active).toBe(false);
  });
});

describe("OpenCodePlugin telemetry, usage, and quota", () => {
  test("readUsage reads opencode.db and legacy JSON with deduping; readSessionTelemetry sums assistant tokens", () => {
    const home = makeTempDir("spaces-oc-usage-");
    const ocDir = path.join(home, ".local", "share", "opencode");
    mkdirSync(path.join(ocDir, "storage", "message", "s1"), { recursive: true });

    const dbPath = path.join(ocDir, "opencode.db");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    const ts1 = Date.parse("2026-11-28T12:00:00.000Z");
    const ts2 = Date.parse("2026-11-28T12:05:00.000Z");
    db.query("INSERT INTO session VALUES (?, ?, ?, ?, ?)").run(
      "oc-sess-1",
      "/repo/oc",
      "Refactor auth",
      ts1,
      ts2,
    );
    db.query("INSERT INTO message VALUES (?, ?, ?, ?)").run(
      "m1",
      "oc-sess-1",
      ts1,
      JSON.stringify({
        role: "assistant",
        providerID: "anthropic",
        modelID: "claude-sonnet-4-6",
        time: { created: ts1 },
        tokens: { input: 1000, output: 200, reasoning: 50, cache: { read: 400, write: 100 } },
        cost: 0.015,
      }),
    );
    db.close();

    // Duplicate of m1 in legacy storage (should be skipped) + distinct m2 (should be included)
    writeFileSync(
      path.join(ocDir, "storage", "message", "s1", "m1.json"),
      JSON.stringify({
        id: "m1",
        role: "assistant",
        modelID: "claude-sonnet-4-6",
        time: { created: ts1 },
        tokens: { input: 1000, output: 200 },
      }),
      "utf8",
    );
    writeFileSync(
      path.join(ocDir, "storage", "message", "s1", "m2.json"),
      JSON.stringify({
        id: "m2",
        sessionID: "oc-sess-legacy",
        role: "assistant",
        modelID: "gpt-5",
        cwd: "/repo/legacy",
        time: { created: ts2 },
        tokens: { input: 300, output: 80, reasoning: 20 },
      }),
      "utf8",
    );

    const plugin = new OpenCodePlugin({ homeDir: home });
    const recs = plugin.readUsage({ homeDir: home, isRealHome: false });
    expect(recs).toHaveLength(2);

    const r1 = recs.find((r) => r.dedupeKey === "opencode:m1")!;
    expect(r1.outputTokens).toBe(250); // output (200) + reasoning (50)
    expect(r1.reasoningTokens).toBe(50);
    expect(r1.cwd).toBe("/repo/oc");
    expect(r1.reportedCostUsd).toBe(0.015);

    const r2 = recs.find((r) => r.dedupeKey === "opencode:m2")!;
    expect(r2.outputTokens).toBe(100);
    expect(r2.cwd).toBe("/repo/legacy");

    const metrics = plugin.readSessionTelemetry({
      pid: 300,
      agentPid: 301,
      cwd: "/repo/oc",
      homeDir: home,
      configRoots: [],
      cmdline: ["opencode"],
      openFiles: [],
      slowTick: false,
    });
    expect(metrics).not.toBeNull();
    expect(metrics?.sessionId).toBe("oc-sess-1");
    expect(metrics?.model).toBe("anthropic/claude-sonnet-4-6");
    expect(metrics?.usage.input_tokens).toBe(1000);
    expect(metrics?.usage.output_tokens).toBe(200);
    expect(metrics?.usage.reasoning_tokens).toBe(50);
    expect(metrics?.contextTokens).toBe(1400);
    expect(metrics?.tokenHistory).toEqual([1750]);
  });

  test("readQuota maps go_rolling/go_weekly/go_monthly and maps HTTP 403 to unsupported", async () => {
    const home = makeTempDir("spaces-oc-quota-");
    const plugin = new OpenCodePlugin({ homeDir: home });

    const ok = await plugin.readQuota({
      profile: "default",
      homeDir: home,
      realHomeDir: home,
      isDefault: true,
      env: {
        OPENCODE_AUTH_CONTENT: JSON.stringify({
          "opencode-go": { type: "api", key: "oc-go-key-1" },
        }),
      },
      fetchFn: mockFetchJson(200, {
        usage: {
          rolling: { percent: 12, resetsAt: "2026-11-28T16:00:00.000Z" },
          weekly: { percent: 45, resetsAt: "2026-12-05T00:00:00.000Z" },
          monthly: { percent: 60, resetsAt: "2026-12-31T00:00:00.000Z" },
        },
      }),
    });
    expect(ok?.windows.map((w) => w.id)).toEqual(["go_rolling", "go_weekly", "go_monthly"]);
    expect(ok?.credentialFingerprint).toBe(sha256Fingerprint("opencode-go", "oc-go-key-1"));

    const forbidden = await plugin.readQuota({
      profile: "default",
      homeDir: home,
      realHomeDir: home,
      isDefault: true,
      env: { OPENCODE_API_KEY: "zen-only-key" },
      fetchFn: mockFetchJson(403, { error: "no go plan" }),
    });
    expect(forbidden?.unavailable?.reason).toBe("unsupported");
  });
});

describe("CopilotPlugin and PiPlugin usage", () => {
  test("CopilotPlugin readUsage emits 1 record per model on session.shutdown with reportedCostUsd undefined", () => {
    const home = makeTempDir("spaces-copilot-usage-");
    const sessDir = path.join(home, ".copilot", "session-state", "uuid-42");
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(
      path.join(sessDir, "events.jsonl"),
      [
        JSON.stringify({
          type: "session.start",
          timestamp: "2026-11-28T09:00:00.000Z",
          data: { context: { cwd: "/repo/copilot" } },
        }),
        JSON.stringify({
          type: "tool.execution_start",
          timestamp: "2026-11-28T09:01:00.000Z",
          data: { toolName: "bash" },
        }),
        JSON.stringify({
          type: "session.shutdown",
          timestamp: "2026-11-28T09:05:00.000Z",
          data: {
            modelMetrics: {
              "claude-sonnet-4.5": {
                usage: {
                  inputTokens: 1200,
                  outputTokens: 300,
                  cacheReadTokens: 400,
                  cacheWriteTokens: 50,
                },
              },
              "gpt-5": {
                usage: {
                  inputTokens: 800,
                  outputTokens: 150,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                },
              },
            },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const plugin = new CopilotPlugin({ homeDir: home });
    const recs = plugin.readUsage({ homeDir: home, isRealHome: false });
    expect(recs).toHaveLength(2);
    expect(recs[0]).toMatchObject({
      provider: "copilot",
      sessionId: "uuid-42",
      cwd: "/repo/copilot",
      model: "claude-sonnet-4.5",
      dedupeKey: "copilot:uuid-42:claude-sonnet-4.5",
      uncachedInput: 1200,
      cachedInput: 400,
      cacheCreation: 50,
      outputTokens: 300,
      reportedCostUsd: undefined,
      tools: ["bash"],
    });
    expect(recs[1]).toMatchObject({
      model: "gpt-5",
      dedupeKey: "copilot:uuid-42:gpt-5",
      reportedCostUsd: undefined,
    });
  });

  test("PiPlugin readUsage extracts sessionId/cwd, assistant & toolResult usage, provider/model, cost, and dedupeKey", () => {
    const home = makeTempDir("spaces-pi-usage-");
    const sessDir = path.join(home, ".pi", "agent", "sessions", "proj");
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(
      path.join(sessDir, "session-1.jsonl"),
      [
        JSON.stringify({
          type: "session",
          id: "pi-sess-1",
          cwd: "/repo/pi",
          timestamp: "2026-11-28T08:00:00.000Z",
        }),
        JSON.stringify({
          type: "message",
          id: "entry-1",
          timestamp: "2026-11-28T08:01:00.000Z",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            usage: {
              input: 900,
              output: 250,
              cacheRead: 300,
              cacheWrite: 100,
              reasoning: 50,
              cost: { total: 0.021 },
            },
          },
        }),
        JSON.stringify({
          type: "message",
          id: "entry-2",
          timestamp: "2026-11-28T08:02:00.000Z",
          message: {
            role: "toolResult",
            usage: { input: 200, output: 40, cost: { total: 0.002 } },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const plugin = new PiPlugin({ homeDir: home });
    const recs = plugin.readUsage({ homeDir: home, isRealHome: false });
    expect(recs).toHaveLength(2);
    expect(recs[0]).toMatchObject({
      provider: "pi",
      sessionId: "pi-sess-1",
      cwd: "/repo/pi",
      model: "anthropic/claude-sonnet-4-6",
      rateModel: "claude-sonnet-4-6",
      dedupeKey: "pi:entry-1:2026-11-28T08:01:00.000Z:anthropic/claude-sonnet-4-6",
      uncachedInput: 900,
      cachedInput: 300,
      cacheCreation: 100,
      outputTokens: 250,
      reasoningTokens: 50,
      reportedCostUsd: 0.021,
    });
    expect(recs[1]).toMatchObject({
      provider: "pi",
      sessionId: "pi-sess-1",
      model: "Tools/summaries",
      dedupeKey: "pi:entry-2:2026-11-28T08:02:00.000Z:Tools/summaries",
      uncachedInput: 200,
      outputTokens: 40,
      reportedCostUsd: 0.002,
    });
  });
});
