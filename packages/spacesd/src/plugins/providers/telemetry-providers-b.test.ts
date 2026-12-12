import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { UsageLimitWindow } from "@spaces/types";
import { sha256Fingerprint } from "../../telemetry/helpers";
import type { CachedFileUsage, UsageFileCache } from "../types";
import { AntigravityPlugin } from "./antigravity";
import { CursorAgentPlugin } from "./cursor-agent";
import { GrokPlugin } from "./grok";
import { MusePlugin } from "./muse";

function makeMemoryCache(): UsageFileCache {
  const map = new Map<string, CachedFileUsage>();
  return {
    get: (p) => map.get(p),
    put: (e) => map.set(e.path, e),
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeFakeAgy(dir: string, script: string): string {
  mkdirSync(dir, { recursive: true });
  const binPath = path.join(dir, "agy");
  writeFileSync(binPath, `#!/bin/sh\n${script}\n`);
  chmodSync(binPath, 0o755);
  return binPath;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const ANTIGRAVITY_CLI_USAGE_OUTPUT = {
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.4327886402606964,
              reset_time: "2026-12-08T06:54:52Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2026-12-02T20:37:12Z",
            },
          ],
        },
      ],
    },
  },
};

describe("Track D Telemetry Providers (Antigravity, Cursor, Grok, Muse)", () => {
  let tmpRoot: string;
  let homeDir: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), "spaces-t9d-test-"));
    homeDir = path.join(tmpRoot, "home");
    mkdirSync(homeDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe("AntigravityPlugin", () => {
    test("readUsage parses explicit usage, estimates tokens, normalizes tools, and falls back to transcript_full.jsonl & ANTIGRAVITY_HOME", () => {
      const plugin = new AntigravityPlugin({ homeDir });

      // Session 1: transcript.jsonl with explicit usage + estimated usage
      const logs1 = path.join(
        homeDir,
        ".gemini",
        "antigravity-cli",
        "brain",
        "sid-1",
        ".system_generated",
        "logs",
      );
      mkdirSync(logs1, { recursive: true });
      const userPrompt = "a".repeat(800); // 800 chars -> 200 tokens
      const toolOutput = "b".repeat(400); // 400 chars -> 100 tokens -> total in = 300
      const thinkingText = "t".repeat(160); // 160 chars -> 40 reasoning tokens
      const lines1 = [
        JSON.stringify({
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: `Prefix <USER_REQUEST>${userPrompt}</USER_REQUEST> suffix using gemini-2.5-pro`,
        }),
        JSON.stringify({
          source: "MODEL",
          type: "GENERIC",
          content: toolOutput,
        }),
        // Estimated response (no explicit usage)
        JSON.stringify({
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: 1700000000000,
          content: "short reply",
          thinking: thinkingText,
          tool_calls: [
            { name: "run_command", args: { Cwd: '"/repo/app"' } },
            { name: "view_file", args: {} },
            { name: "write_to_file", args: {} },
            { name: "grep_search", args: {} },
            { name: "send_message", args: {} },
          ],
        }),
        // Explicit usage response
        JSON.stringify({
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: 1700000010000,
          model: "gemini-3-flash-agent",
          usage: {
            input_tokens: 1200,
            output_tokens: 300,
            cached_input_tokens: 400,
            cache_creation_input_tokens: 50,
            reasoning_tokens: 80,
          },
          cost_usd: 0.015,
        }),
      ];
      writeFileSync(path.join(logs1, "transcript.jsonl"), `${lines1.join("\n")}\n`);

      // Session 2 in ANTIGRAVITY_HOME with transcript_full.jsonl fallback
      const altAgyHome = path.join(tmpRoot, "alt-agy");
      const logs2 = path.join(
        altAgyHome,
        "brain",
        "sid-2",
        ".system_generated",
        "logs",
      );
      mkdirSync(logs2, { recursive: true });
      writeFileSync(
        path.join(logs2, "transcript_full.jsonl"),
        `${JSON.stringify({
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          timestamp: 1700000020000,
          content: "ok",
        })}\n`,
      );

      // When isRealHome is false, ANTIGRAVITY_HOME is NOT scanned
      const cache = makeMemoryCache();
      const profileRecs = plugin.readUsage({
        homeDir,
        profile: "work",
        isRealHome: false,
        cache,
        env: { ANTIGRAVITY_HOME: altAgyHome },
      });
      expect(profileRecs).toHaveLength(2);
      expect(profileRecs[0]).toMatchObject({
        provider: "antigravity",
        profile: "work",
        sessionId: "sid-1",
        cwd: "/repo/app",
        model: "gemini-2.5-pro",
        rateModel: "gemini-2.5-pro",
        uncachedInput: 300,
        reasoningTokens: 40,
        tools: ["Bash", "Read", "Edit", "Glob", "Agent"],
      });
      expect(profileRecs[0]!.outputTokens).toBeGreaterThanOrEqual(90); // min 50 + 40 reasoning

      expect(profileRecs[1]).toMatchObject({
        provider: "antigravity",
        sessionId: "sid-1",
        cwd: "/repo/app",
        model: "gemini-3-flash-agent",
        rateModel: "gemini-3.5-flash",
        uncachedInput: 1200,
        cachedInput: 400,
        cacheCreation: 50,
        outputTokens: 300,
        reasoningTokens: 80,
        reportedCostUsd: 0.015,
      });

      // When isRealHome is true, ANTIGRAVITY_HOME IS scanned and hits min floors (100 in / 50 out)
      const realRecs = plugin.readUsage({
        homeDir,
        isRealHome: true,
        env: { ANTIGRAVITY_HOME: altAgyHome },
      });
      expect(realRecs).toHaveLength(3);
      const s2 = realRecs.find((r) => r.sessionId === "sid-2");
      expect(s2).toMatchObject({
        uncachedInput: 100,
        outputTokens: 50,
        model: "gemini-3.7-flash",
      });
    });

    test("readQuota returns null in localOnly mode and runs `agy usage --json` in live mode with isolated env", async () => {
      const plugin = new AntigravityPlugin({ homeDir });
      const profileHome = path.join(tmpRoot, "profile-home");
      const tokenPath = path.join(
        profileHome,
        ".gemini",
        "antigravity-cli",
        "antigravity-oauth-token",
      );
      mkdirSync(path.dirname(tokenPath), { recursive: true });
      writeFileSync(
        tokenPath,
        JSON.stringify({
          token: {
            access_token: "agy-access-123",
            expiry: new Date(Date.now() + 3600_000).toISOString(),
          },
          id_token_email: "dev@example.com",
        }),
      );

      const fakeAgy = makeFakeAgy(
        tmpRoot,
        [
          `[ "$1 $2" = "usage --json" ] || exit 9`,
          `[ "$HOME" = ${shellQuote(profileHome)} ] || exit 8`,
          `[ "$AGY_ACP_FORCE_FILE_STORAGE" = "1" ] || exit 7`,
          `[ "$AGY_CLI_DISABLE_AUTO_UPDATE" = "true" ] || exit 6`,
          `[ "$DBUS_SESSION_BUS_ADDRESS" = "disabled:" ] || exit 5`,
          `printf '%s' ${shellQuote(JSON.stringify(ANTIGRAVITY_CLI_USAGE_OUTPUT))}`,
        ].join("\n"),
      );

      // localOnly -> null
      const localRes = await plugin.readQuota({
        profile: "work",
        homeDir: profileHome,
        realHomeDir: homeDir,
        isDefault: false,
        binaryPath: fakeAgy,
        mode: "localOnly",
      });
      expect(localRes).toBeNull();

      const liveRes = await plugin.readQuota({
        profile: "work",
        displayName: "Work",
        homeDir: profileHome,
        realHomeDir: homeDir,
        isDefault: false,
        binaryPath: fakeAgy,
        mode: "live",
      });

      expect(liveRes).not.toBeNull();
      expect(liveRes!.unavailable).toBeUndefined();
      expect(liveRes!.source).toBe("cli");
      expect(liveRes!.email).toBe("dev@example.com");
      expect(liveRes!.credentialFingerprint).toBe(
        sha256Fingerprint("antigravity", "dev@example.com"),
      );
      // Gemini windows sorted ahead of Claude/GPT, 5-hour before weekly, epoch reset omitted
      expect(liveRes!.windows).toEqual([
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini Models · 5-hour",
          used_percent: 100,
          duration_mins: 300,
          resets_at_ms: Date.parse("2026-12-02T20:37:12Z"),
        },
        {
          id: "gemini-weekly",
          kind: "weekly",
          label: "Gemini Models · Weekly",
          used_percent: expect.closeTo(56.721136, 4),
          duration_mins: 10080,
          resets_at_ms: Date.parse("2026-12-08T06:54:52Z"),
        },
        {
          id: "3p-5h",
          kind: "session",
          label: "Claude and GPT models · 5-hour",
          used_percent: 0,
          duration_mins: 300,
        },
      ]);
    });

    test("readQuota reports unavailable states for signed-out, outdated, missing, and failing CLI runs", async () => {
      const plugin = new AntigravityPlugin({ homeDir });

      const signedOutBin = makeFakeAgy(
        path.join(tmpRoot, "signed-out"),
        "echo 'Error: Please sign in to view account usage.' >&2; exit 1",
      );
      const outdatedBin = makeFakeAgy(
        path.join(tmpRoot, "outdated"),
        `echo 'Error: unexpected argument "usage".' >&2; exit 1`,
      );
      const failedBin = makeFakeAgy(
        path.join(tmpRoot, "failed"),
        "echo 'Error: network unreachable' >&2; exit 1",
      );
      const badJsonBin = makeFakeAgy(
        path.join(tmpRoot, "bad-json"),
        `printf '%s' '{"status":"SUCCESS","command":{"name":"usage","data":{}}}'`,
      );

      const queryBase = {
        profile: "default",
        homeDir,
        realHomeDir: homeDir,
        isDefault: true,
        mode: "live" as const,
      };

      const signedOutRes = await plugin.readQuota({
        ...queryBase,
        binaryPath: signedOutBin,
      });
      expect(signedOutRes!.windows).toEqual([]);
      expect(signedOutRes!.source).toBe("cli");
      expect(signedOutRes!.unavailable).toEqual({
        reason: "unsupported",
        message: "Sign in with Google to see Antigravity limits.",
      });

      const outdatedRes = await plugin.readQuota({
        ...queryBase,
        binaryPath: outdatedBin,
      });
      expect(outdatedRes!.windows).toEqual([]);
      expect(outdatedRes!.unavailable?.reason).toBe("unsupported");
      expect(outdatedRes!.unavailable?.message).toContain("1.5.22");

      const failedRes = await plugin.readQuota({
        ...queryBase,
        binaryPath: failedBin,
      });
      expect(failedRes!.windows).toEqual([]);
      expect(failedRes!.unavailable?.reason).toBe("probe_failed");

      const badJsonRes = await plugin.readQuota({
        ...queryBase,
        binaryPath: badJsonBin,
      });
      expect(badJsonRes!.windows).toEqual([]);
      expect(badJsonRes!.unavailable?.reason).toBe("probe_failed");

      const missingRes = await plugin.readQuota({
        ...queryBase,
        binaryPath: path.join(tmpRoot, "does-not-exist", "agy"),
      });
      expect(missingRes!.windows).toEqual([]);
      expect(missingRes!.unavailable?.reason).toBe("unsupported");
    });

    test("normalizeQuotaWindows groups Gemini ahead of Claude/GPT and other pools, with 5h before weekly", () => {
      const plugin = new AntigravityPlugin();
      const input: UsageLimitWindow[] = [
        { id: "other-w", kind: "weekly", label: "Zeta · Weekly", used_percent: 10 },
        { id: "3p-weekly", kind: "weekly", label: "Claude and GPT models · Weekly", used_percent: 20 },
        { id: "3p-5h", kind: "session", label: "Claude and GPT models · 5-hour", used_percent: 40 },
        { id: "gemini-weekly", kind: "weekly", label: "Gemini Models · Weekly", used_percent: 15 },
        { id: "gemini-5h", kind: "session", label: "Gemini Models · 5-hour", used_percent: 30 },
      ];
      expect(plugin.normalizeQuotaWindows(input).map((w) => w.id)).toEqual([
        "gemini-5h",
        "gemini-weekly",
        "3p-5h",
        "3p-weekly",
        "other-w",
      ]);
    });
  });

  describe("CursorAgentPlugin", () => {
    test("readQuota rejects CURSOR_API_KEY as unsupported and enforces profile isolation", async () => {
      const plugin = new CursorAgentPlugin({ homeDir });
      const res = await plugin.readQuota({
        profile: "api",
        homeDir,
        realHomeDir: homeDir,
        isDefault: false,
        env: { CURSOR_API_KEY: "key_123" },
        mode: "live",
      });
      expect(res!.unavailable?.reason).toBe("unsupported");

      const localRes = await plugin.readQuota({
        profile: "api",
        homeDir,
        realHomeDir: homeDir,
        isDefault: false,
        mode: "localOnly",
      });
      expect(localRes).toBeNull();
    });

    test("readQuota reads auth.json, sends Connect headers, parses 3 monthly windows, and normalizeQuotaWindows drops totalPercentUsed", async () => {
      const plugin = new CursorAgentPlugin({ homeDir });
      const xdg = path.join(tmpRoot, "xdg");
      const authPath = path.join(xdg, "cursor", "auth.json");
      mkdirSync(path.dirname(authPath), { recursive: true });
      writeFileSync(
        authPath,
        JSON.stringify({ accessToken: "cursor-tok-99", email: "c@example.com" }),
      );

      let capturedHeaders: Headers | null = null;
      let capturedBody = "";
      let capturedUrl = "";

      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        capturedUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        capturedHeaders = new Headers(init?.headers);
        capturedBody = String(init?.body ?? "");
        return jsonResponse({
          billingCycleEnd: 1750000000000,
          planUsage: {
            totalPercentUsed: 55.5,
            autoPercentUsed: 40,
            apiPercentUsed: 70,
          },
        });
      }) as typeof fetch;

      const res = await plugin.readQuota({
        profile: "work",
        homeDir,
        realHomeDir: homeDir,
        isDefault: false,
        env: {
          XDG_CONFIG_HOME: xdg,
          CURSOR_API_ENDPOINT: "https://custom.cursor.test/",
        },
        mode: "live",
        fetchFn: mockFetch,
      });

      expect(capturedUrl).toBe(
        "https://custom.cursor.test/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
      );
      expect(capturedHeaders!.get("authorization")).toBe("Bearer cursor-tok-99");
      expect(capturedHeaders!.get("connect-protocol-version")).toBe("1");
      expect(capturedHeaders!.get("x-cursor-client-type")).toBe("cli");
      expect(capturedBody).toBe("{}");

      expect(res!.unavailable).toBeUndefined();
      expect(res!.email).toBe("c@example.com");
      expect(res!.credentialFingerprint).toBe(
        sha256Fingerprint("cursor", "cursor-tok-99"),
      );
      expect(res!.windows).toEqual([
        {
          id: "totalPercentUsed",
          kind: "monthly",
          label: "Overall",
          used_percent: 55.5,
          resets_at_ms: 1750000000000,
        },
        {
          id: "autoPercentUsed",
          kind: "monthly",
          label: "Cursor Models",
          used_percent: 40,
          resets_at_ms: 1750000000000,
        },
        {
          id: "apiPercentUsed",
          kind: "monthly",
          label: "Other Models",
          used_percent: 70,
          resets_at_ms: 1750000000000,
        },
      ]);

      // normalizeQuotaWindows drops totalPercentUsed when both auto + api present
      const normalized = plugin.normalizeQuotaWindows(res!.windows);
      expect(normalized.map((w) => w.id)).toEqual([
        "autoPercentUsed",
        "apiPercentUsed",
      ]);

      // keeps totalPercentUsed when only one of auto/api is present
      const partial = plugin.normalizeQuotaWindows([
        res!.windows[0]!,
        res!.windows[1]!,
      ]);
      expect(partial.map((w) => w.id)).toEqual([
        "totalPercentUsed",
        "autoPercentUsed",
      ]);
    });
  });

  describe("GrokPlugin", () => {
    test("readUsage scans updates.jsonl, filters turn_completed, allocates proportional cost, and dedupes", () => {
      const plugin = new GrokPlugin({ homeDir });
      const sessDir = path.join(homeDir, ".grok", "sessions", "2026", "sess-grok-1");
      mkdirSync(sessDir, { recursive: true });

      const turnWithModels = JSON.stringify({
        timestamp: 1700000050000,
        params: {
          sessionId: "sess-grok-1",
          _meta: { agentTimestampMs: 1700000050123 },
          update: {
            sessionUpdate: "turn_completed",
            prompt_id: "p-1",
            usage: {
              costUsdTicks: 1_000_000_000, // $0.10 total
              modelUsage: {
                "grok-4": {
                  inputTokens: 1000,
                  cachedReadTokens: 200,
                  outputTokens: 200,
                  reasoningTokens: 50,
                  costUsdTicks: 400_000_000, // $0.04 explicit -> $0.06 remaining
                },
                "grok-3-mini": {
                  inputTokens: 300,
                  outputTokens: 100, // 400 tokens (1/3 of 1200 unticked -> $0.02)
                },
                "grok-3-fast": {
                  inputTokens: 600,
                  outputTokens: 200, // 800 tokens (2/3 of 1200 unticked -> $0.04)
                },
              },
            },
          },
        },
      });

      const turnTopLevel = JSON.stringify({
        timestamp: 1700000060000,
        params: {
          update: {
            sessionUpdate: "turn_completed",
            prompt_id: "p-2",
            usage: {
              inputTokens: 500,
              cachedReadTokens: 100,
              cacheCreationTokens: 50,
              outputTokens: 150,
              costUsdTicks: 250_000_000, // $0.025
            },
          },
        },
      });

      const ignoredLine = JSON.stringify({
        params: { update: { sessionUpdate: "agent_message_chunk" } },
      });

      writeFileSync(
        path.join(sessDir, "updates.jsonl"),
        `${ignoredLine}\n${turnWithModels}\n${turnWithModels}\n${turnTopLevel}\n`,
      );

      const recs = plugin.readUsage({
        homeDir,
        profile: "default",
        isRealHome: true,
      });

      // Duplicate turnWithModels deduped via dedupeKey -> 3 model recs + 1 top-level = 4
      expect(recs).toHaveLength(4);

      const g4 = recs.find((r) => r.model === "grok-4")!;
      expect(g4.dedupeKey).toBe("grok:sess-grok-1:p-1:1700000050123:grok-4");
      expect(g4.uncachedInput).toBe(800);
      expect(g4.cachedInput).toBe(200);
      expect(g4.outputTokens).toBe(200);
      expect(g4.reasoningTokens).toBe(50);
      expect(g4.reportedCostUsd).toBeCloseTo(0.04, 6);

      const gMini = recs.find((r) => r.model === "grok-3-mini")!;
      expect(gMini.reportedCostUsd).toBeCloseTo(0.02, 6);

      const gFast = recs.find((r) => r.model === "grok-3-fast")!;
      expect(gFast.reportedCostUsd).toBeCloseTo(0.04, 6);

      const gTop = recs.find((r) => r.model === "grok")!;
      expect(gTop.dedupeKey).toBe("grok:sess-grok-1:p-2:1700000060000:grok");
      expect(gTop.uncachedInput).toBe(350);
      expect(gTop.reportedCostUsd).toBeCloseTo(0.025, 6);
    });

    test("readQuota rejects XAI_API_KEY and api_key auth_mode, and fetches billing credits", async () => {
      const plugin = new GrokPlugin({ homeDir });

      // XAI_API_KEY -> unsupported
      const apiKeyRes = await plugin.readQuota({
        profile: "api",
        homeDir,
        realHomeDir: homeDir,
        isDefault: false,
        env: { XAI_API_KEY: "xai-secret" },
        mode: "live",
      });
      expect(apiKeyRes!.unavailable?.reason).toBe("unsupported");

      // auth.json with auth_mode: "api_key" -> unsupported
      const grokDir = path.join(homeDir, ".grok");
      mkdirSync(grokDir, { recursive: true });
      writeFileSync(
        path.join(grokDir, "auth.json"),
        JSON.stringify({
          "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828": {
            key: "k1",
            auth_mode: "api_key",
          },
        }),
      );
      const apiModeRes = await plugin.readQuota({
        profile: "p1",
        homeDir,
        realHomeDir: homeDir,
        isDefault: false,
        mode: "live",
      });
      expect(apiModeRes!.unavailable?.reason).toBe("unsupported");

      // GROK_AUTH env with subscription key -> live billing fetch
      const endIso = "2026-12-01T00:00:00.000Z";
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        expect(url).toBe("https://cli-chat-proxy.grok.com/v1/billing?format=credits");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sub-key-7");
        return jsonResponse({
          config: {
            creditUsagePercent: 42.5,
            currentPeriod: {
              type: "USAGE_PERIOD_TYPE_MONTHLY",
              end: endIso,
            },
          },
        });
      }) as typeof fetch;

      const subRes = await plugin.readQuota({
        profile: "sub",
        homeDir,
        realHomeDir: homeDir,
        isDefault: false,
        env: {
          GROK_AUTH: JSON.stringify({
            "https://accounts.x.ai/sign-in": {
              key: "sub-key-7",
              auth_mode: "oauth",
              email: "grok@example.com",
            },
          }),
        },
        mode: "live",
        fetchFn: mockFetch,
      });

      expect(subRes!.unavailable).toBeUndefined();
      expect(subRes!.email).toBe("grok@example.com");
      expect(subRes!.credentialFingerprint).toBe(
        sha256Fingerprint("grok", "sub-key-7"),
      );
      expect(subRes!.windows).toEqual([
        {
          id: "subscription",
          kind: "monthly",
          label: "Monthly",
          used_percent: 42.5,
          resets_at_ms: Date.parse(endIso),
        },
      ]);
    });
  });

  describe("MusePlugin", () => {
    test("readQuota performs local-only recursive scan and picks newest observedAtMs (with mtime fallback)", async () => {
      const plugin = new MusePlugin({ homeDir });

      // Empty home -> unsupported
      const emptyRes = await plugin.readQuota({
        profile: "default",
        homeDir,
        realHomeDir: homeDir,
        isDefault: true,
        mode: "localOnly",
      });
      expect(emptyRes!.unavailable?.reason).toBe("unsupported");
      expect(emptyRes!.source).toBe("local-state");

      // Older state in .config/muse/state.json (no observedAtMs -> uses mtime)
      const cfgDir = path.join(homeDir, ".config", "muse");
      mkdirSync(cfgDir, { recursive: true });
      const oldJsonPath = path.join(cfgDir, "state.json");
      writeFileSync(
        oldJsonPath,
        JSON.stringify({
          subscriptionUsage: {
            tier: "Free",
            window: { usedPercent: 10, windowDurationMins: 300 },
          },
        }),
      );
      const pastDate = new Date(1700000000000);
      utimesSync(oldJsonPath, pastDate, pastDate);

      // Newer events in .local/share/muse/nested/events.jsonl
      const dataDir = path.join(homeDir, ".local", "share", "muse", "nested");
      mkdirSync(dataDir, { recursive: true });
      const eventsPath = path.join(dataDir, "events.jsonl");
      writeFileSync(
        eventsPath,
        [
          JSON.stringify({ method: "other/event", params: { foo: 1 } }),
          JSON.stringify({
            method: "usage/changed",
            params: {
              observedAtMs: 1700005000000,
              tier: "Pro",
              window: {
                usedPercent: 35,
                windowDurationMins: 300,
                resetsAtMs: 1700020000000,
              },
              weekly: {
                usedPercent: 62,
                resetsAtMs: 1700500000000,
              },
            },
          }),
          JSON.stringify({
            event: "usage/changed",
            data: {
              observedAtMs: 1700001000000,
              tier: "Stale",
              window: { usedPercent: 99 },
            },
          }),
        ].join("\n") + "\n",
      );

      const res = await plugin.readQuota({
        profile: "default",
        homeDir,
        realHomeDir: homeDir,
        isDefault: true,
        mode: "localOnly",
      });

      expect(res!.unavailable).toBeUndefined();
      expect(res!.source).toBe("local-state");
      expect(res!.plan).toBe("Pro");
      expect(res!.windows).toEqual([
        {
          id: "window",
          kind: "session",
          label: "Session",
          used_percent: 35,
          duration_mins: 300,
          resets_at_ms: 1700020000000,
        },
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          used_percent: 62,
          duration_mins: 10080,
          resets_at_ms: 1700500000000,
        },
      ]);
    });
  });
});
