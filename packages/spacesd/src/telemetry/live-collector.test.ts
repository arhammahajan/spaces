import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LiveMCPServer, Pane, Space } from "@spaces/types";
import { HarnessPluginRegistry } from "../plugins/registry";
import type {
  HarnessPlugin,
  ProviderUsageLimits,
  SessionMetrics,
  SessionTelemetryQuery,
} from "../plugins/types";
import {
  classifyContextWarning,
  LiveTelemetryCollector,
} from "./live-collector";
import {
  contextWindowForModel,
  LiteLlmPricingService,
  normalizeModelName,
  PRICING_CACHE_TTL_MS,
} from "./pricing";
import {
  descendantTree,
  killOrphanPorts,
  type ProcFsReader,
  scanListeningPorts,
  scanProcessSnapshot,
} from "./proc";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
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

// ---------------------------------------------------------------------------
// Mock ProcFsReader builder
// ---------------------------------------------------------------------------

interface MockProcSpec {
  pid: number;
  ppid: number;
  comm: string;
  cmdline: string[];
  cwd?: string;
  vmRssKb?: number;
  rssPages?: number;
  fds?: Record<string, string>;
}

function buildMockStat(spec: MockProcSpec): string {
  // Fields after ")": [0]=state, [1]=ppid, ..., [21]=rss
  const fields = new Array<string>(22).fill("0");
  fields[0] = "S";
  fields[1] = String(spec.ppid);
  fields[21] = String(spec.rssPages ?? 0);
  return `${spec.pid} (${spec.comm}) ${fields.join(" ")}`;
}

function createMockProcReader(opts: {
  platform?: NodeJS.Platform;
  procs: MockProcSpec[];
  tcp?: string;
  tcp6?: string;
}): ProcFsReader {
  const procByPid = new Map<number, MockProcSpec>();
  for (const p of opts.procs) {
    procByPid.set(p.pid, p);
  }

  return {
    platform: opts.platform ?? "linux",
    pageSizeBytes: 4096,
    listProcPids(): number[] {
      return Array.from(procByPid.keys());
    },
    readText(filePath: string): string | null {
      if (filePath === "/proc/net/tcp") return opts.tcp ?? null;
      if (filePath === "/proc/net/tcp6") return opts.tcp6 ?? null;
      const statMatch = /^\/proc\/(\d+)\/stat$/u.exec(filePath);
      if (statMatch) {
        const spec = procByPid.get(Number(statMatch[1]));
        return spec ? buildMockStat(spec) : null;
      }
      const statusMatch = /^\/proc\/(\d+)\/status$/u.exec(filePath);
      if (statusMatch) {
        const spec = procByPid.get(Number(statusMatch[1]));
        if (!spec || spec.vmRssKb === undefined) return null;
        return `Name:\t${spec.comm}\nVmRSS:\t${spec.vmRssKb} kB\n`;
      }
      return null;
    },
    readBuffer(filePath: string): Uint8Array | null {
      const cmdMatch = /^\/proc\/(\d+)\/cmdline$/u.exec(filePath);
      if (cmdMatch) {
        const spec = procByPid.get(Number(cmdMatch[1]));
        if (!spec || spec.cmdline.length === 0) return new Uint8Array(0);
        return new TextEncoder().encode(`${spec.cmdline.join("\0")}\0`);
      }
      return null;
    },
    readLink(filePath: string): string | null {
      const cwdMatch = /^\/proc\/(\d+)\/cwd$/u.exec(filePath);
      if (cwdMatch) {
        const spec = procByPid.get(Number(cwdMatch[1]));
        return spec?.cwd ?? null;
      }
      const fdMatch = /^\/proc\/(\d+)\/fd\/(.+)$/u.exec(filePath);
      if (fdMatch) {
        const spec = procByPid.get(Number(fdMatch[1]));
        return spec?.fds?.[fdMatch[2]!] ?? null;
      }
      return null;
    },
    listDir(dirPath: string): string[] {
      const fdDirMatch = /^\/proc\/(\d+)\/fd$/u.exec(dirPath);
      if (fdDirMatch) {
        const spec = procByPid.get(Number(fdDirMatch[1]));
        return spec?.fds ? Object.keys(spec.fds) : [];
      }
      return [];
    },
  };
}

// ---------------------------------------------------------------------------
// Mock Space / Pane / Plugin builders
// ---------------------------------------------------------------------------

function makePane(overrides: Partial<Pane> = {}): Pane {
  return {
    id: "%1",
    numeric_id: 1,
    pane_index: 0,
    window_id: "@1",
    window_index: 1,
    window_name: "main",
    title: "pane",
    conversation_title: "",
    base_conv_title: "",
    screen_title: "",
    resume_session: "",
    profile: "",
    command: "zsh",
    start_command: "",
    foreground_cmd: "",
    launch_command: [],
    child_process_count: 0,
    app: "",
    status: "idle",
    base_status: "idle",
    text: "",
    base_text: "",
    kind: "",
    source: "",
    hook: null,
    git: null,
    cwd: "/workspace/app",
    age_ms: 0,
    base_age_ms: 0,
    width: 120,
    height: 40,
    is_active: true,
    window_active: true,
    in_mode: false,
    synchronized: false,
    is_dead: false,
    dead_status: 0,
    has_spaces_meta: false,
    returned_to_shell: false,
    pid: 100,
    ...overrides,
  };
}

function makeSpace(panes: Pane[], overrides: Partial<Space> = {}): Space {
  return {
    name: "dev",
    id: "$1",
    is_current: true,
    windows: [],
    panes,
    cwd: "/workspace/app",
    git: null,
    worktree_path: "",
    worktree_name: "",
    worktree_base: "",
    worktree_managed: false,
    counts: {
      needs: 0,
      failed: 0,
      done: 0,
      working: 0,
      quiet: 0,
      new_output: 0,
      idle: panes.length,
    },
    status: "idle",
    connected_clients: 1,
    created_at_ms: 0,
    ...overrides,
  };
}

function makeStubPlugin(
  id: string,
  hooks: {
    readSessionTelemetry?: (q: SessionTelemetryQuery) => SessionMetrics | null;
    readQuota?: () => ProviderUsageLimits | null;
    collectLiveMcp?: () => LiveMCPServer[];
  } = {},
): HarnessPlugin {
  return {
    spec: {
      id,
      aliases: [],
      displayApp: id,
      cliDisplayApp: id,
      binary: id,
      screenManifestId: id,
      oscAuthority: false,
      positionalResume: false,
      uniqueExplicitSessions: false,
      titlePrefixes: [],
      mcpTargets: [],
    },
    resumeArgs: () => [],
    readSessionTelemetry: hooks.readSessionTelemetry,
    readQuota: hooks.readQuota ? () => hooks.readQuota!() : undefined,
    collectLiveMcp: hooks.collectLiveMcp ? () => hooks.collectLiveMcp!() : undefined,
    buildInteractiveLaunch: () => ({ argv: [id], env: {}, unsetEnv: [], cwd: "/" }),
    startHeadless: () => {
      throw new Error("not implemented");
    },
    stopAndFlush: async () => null,
    readDelta: () => ({
      nextCursor: { sessionPath: "", byteOffset: 0 },
      turns: [],
    }),
  };
}

// ---------------------------------------------------------------------------
// 1. pricing.ts tests
// ---------------------------------------------------------------------------

describe("pricing.ts (LiteLlmPricingService)", () => {
  const sampleLiteLlmPayload = JSON.stringify({
    sample_spec: { input_cost_per_token: 0.99, output_cost_per_token: 0.99 },
    "anthropic/claude-sonnet-4-5": {
      input_cost_per_token: 0.000003,
      output_cost_per_token: 0.000015,
      cache_read_input_token_cost: 0.0000003,
      cache_creation_input_token_cost: 0.00000375,
      max_input_tokens: 200000,
      input_cost_per_token_priority: 0.000006,
      output_cost_per_token_priority: 0.00003,
      cache_read_input_token_cost_priority: 0.0000006,
      cache_creation_input_token_cost_priority: 0.0000075,
      provider_specific_entry: {
        ultrafast: {
          input_cost_per_token: 0.000012,
          output_cost_per_token: 0.00006,
          cache_read_input_token_cost: 0.0000012,
          cache_creation_input_token_cost: 0.000015,
        },
      },
    },
    "openai/gpt-4o": {
      input_cost_per_token: 0.0000025,
      output_cost_per_token: 0.00001,
      cache_read_input_token_cost: 0.00000125,
      max_input_tokens: 128000,
    },
  });

  test("normalizeModelName strips provider prefixes, [1m], dates, and Claude dots", () => {
    expect(normalizeModelName("anthropic/claude-3.5-sonnet-20241022[1m]")).toBe(
      "claude-3-5-sonnet",
    );
    expect(normalizeModelName("openai/gpt-4o-20240806")).toBe("gpt-4o");
    expect(normalizeModelName("google/gemini-2.5-pro")).toBe("gemini-2.5-pro");
    expect(normalizeModelName("vertex_ai/claude-4.5-sonnet-20250929")).toBe(
      "claude-4-5-sonnet",
    );
  });

  test("returns unpriced with zero static rates before load and for unknown models", async () => {
    const dir = makeTempDir("spaces-pricing-unloaded-");
    const service = new LiteLlmPricingService({
      spacesDir: dir,
      disableRemote: true,
    });

    expect(service.isLoaded()).toBe(false);
    expect(service.lookup("claude-sonnet-4-5")).toBeNull();
    expect(
      service.estimateCost("claude-sonnet-4-5", {
        uncachedInput: 1000,
        cachedInput: 500,
        cacheCreation: 200,
        outputTokens: 300,
      }),
    ).toEqual({ costUsd: 0, cacheSavingsUsd: 0, priced: false });

    const loaded = await service.load();
    expect(loaded).toBe(false);
    expect(service.isLoaded()).toBe(false);
  });

  test("fetches LiteLLM catalog, writes atomic 0600 cache, prices tiers & cache savings", async () => {
    const dir = makeTempDir("spaces-pricing-fetch-");
    let fetchCount = 0;
    const mockFetch = (async () => {
      fetchCount += 1;
      return new Response(sampleLiteLlmPayload, { status: 200 });
    }) as unknown as typeof fetch;

    const service = new LiteLlmPricingService({
      spacesDir: dir,
      fetchFn: mockFetch,
    });

    const loaded = await service.load();
    expect(loaded).toBe(true);
    expect(fetchCount).toBe(1);
    expect(service.isLoaded()).toBe(true);

    // Verify 0600 permissions on disk cache.
    const st = statSync(service.cachePath);
    expect(st.mode & 0o777).toBe(0o600);

    // Lookup via bare alias, date suffix, dot-version, and [1m] suffix.
    expect(service.lookup("claude-sonnet-4.5-20250929[1m]")?.maxInputTokens).toBe(
      200_000,
    );
    expect(service.lookup("<synthetic>")).toBeNull();
    expect(service.lookup("opus")).toBeNull();
    expect(service.lookup("unknown-model-xyz")).toBeNull();

    // Standard tier pricing + cache savings.
    const std = service.estimateCost("claude-sonnet-4-5", {
      uncachedInput: 1_000_000,
      cachedInput: 1_000_000,
      cacheCreation: 1_000_000,
      outputTokens: 1_000_000,
    });
    expect(std.priced).toBe(true);
    expect(std.costUsd).toBeCloseTo(3 + 0.3 + 3.75 + 15, 6);
    expect(std.cacheSavingsUsd).toBeCloseTo(3 - 0.3, 6);

    // Fast & ultrafast tiers.
    const fast = service.estimateCost(
      "claude-sonnet-4-5",
      {
        uncachedInput: 1_000_000,
        cachedInput: 0,
        cacheCreation: 0,
        outputTokens: 1_000_000,
      },
      "fast",
    );
    expect(fast.costUsd).toBeCloseTo(6 + 30, 6);

    const uf = service.estimateCost(
      "claude-sonnet-4-5",
      {
        uncachedInput: 1_000_000,
        cachedInput: 0,
        cacheCreation: 0,
        outputTokens: 1_000_000,
      },
      "ultrafast",
    );
    expect(uf.costUsd).toBeCloseTo(12 + 60, 6);
  });

  test("uses fresh disk cache without fetching and refreshes after 24h TTL expiry", async () => {
    const dir = makeTempDir("spaces-pricing-ttl-");
    const cachePath = path.join(dir, "litellm-pricing-cache.json");
    writeFileSync(cachePath, sampleLiteLlmPayload, { mode: 0o600 });

    const nowMs = Date.now();
    let fetchCount = 0;
    const updatedPayload = JSON.stringify({
      "openai/gpt-4o": {
        input_cost_per_token: 0.000005,
        output_cost_per_token: 0.00002,
        max_input_tokens: 256000,
      },
    });
    const mockFetch = (async () => {
      fetchCount += 1;
      return new Response(updatedPayload, { status: 200 });
    }) as unknown as typeof fetch;

    // 1. Fresh cache hit -> zero network fetches.
    const freshSvc = new LiteLlmPricingService({
      spacesDir: dir,
      fetchFn: mockFetch,
      nowFn: () => nowMs,
    });
    expect(await freshSvc.load()).toBe(true);
    expect(fetchCount).toBe(0);
    expect(freshSvc.lookup("gpt-4o")?.maxInputTokens).toBe(128_000);

    // 2. Expire cache mtime past 24h -> fetches fresh payload.
    const staleDate = new Date(nowMs - PRICING_CACHE_TTL_MS - 60_000);
    utimesSync(cachePath, staleDate, staleDate);

    const expiredSvc = new LiteLlmPricingService({
      spacesDir: dir,
      fetchFn: mockFetch,
      nowFn: () => nowMs,
    });
    expect(await expiredSvc.load()).toBe(true);
    expect(fetchCount).toBe(1);
    expect(expiredSvc.lookup("gpt-4o")?.maxInputTokens).toBe(256_000);
  });

  test("contextWindowForModel prefers LiteLLM maxInputTokens and falls back cleanly", async () => {
    const dir = makeTempDir("spaces-pricing-ctx-");
    const svc = new LiteLlmPricingService({
      spacesDir: dir,
      fetchFn: (async () =>
        new Response(sampleLiteLlmPayload, { status: 200 })) as unknown as typeof fetch,
    });
    await svc.load();

    expect(contextWindowForModel("gpt-4o", undefined, undefined, svc)).toBe(128_000);
    expect(contextWindowForModel("unknown-model[1m]", undefined, undefined, svc)).toBe(
      1_000_000,
    );
    expect(contextWindowForModel("unknown-model", undefined, 250_000, svc)).toBe(
      1_000_000,
    );
    expect(contextWindowForModel("unknown-model", undefined, 50_000, svc)).toBe(
      200_000,
    );
  });
});

// ---------------------------------------------------------------------------
// 2. proc.ts tests
// ---------------------------------------------------------------------------

describe("proc.ts (Linux /proc scanner & port safety)", () => {
  test("scans mock /proc tree, parses comm with spaces/parens, sums descendant RSS & openFiles", () => {
    const reader = createMockProcReader({
      procs: [
        {
          pid: 100,
          ppid: 1,
          comm: "zsh",
          cmdline: ["/bin/zsh"],
          cwd: "/workspace/app",
          vmRssKb: 4000,
          fds: { "0": "/dev/pts/1" },
        },
        {
          pid: 101,
          ppid: 100,
          comm: "claude (main)",
          cmdline: ["claude", "--resume", "abc"],
          cwd: "/workspace/app",
          vmRssKb: 120_000,
          fds: { "3": "/home/u/.claude/projects/abc.jsonl", "4": "socket:[11111]" },
        },
        {
          pid: 102,
          ppid: 101,
          comm: "node",
          cmdline: ["node", "server.js"],
          cwd: "/workspace/app",
          rssPages: 2500, // no status VmRSS -> fallback 2500 * 4096 / 1024 = 10000 KB
          fds: { "5": "socket:[22222]", "6": "/home/u/.claude/projects/abc.jsonl" },
        },
        {
          pid: 103,
          ppid: 2,
          comm: "kworker",
          cmdline: [], // kernel thread -> skipped
        },
      ],
    });

    const snap = scanProcessSnapshot(reader);
    expect(snap.processes.size).toBe(3);
    expect(snap.processes.has(103)).toBe(false);
    expect(snap.commByPid.get(101)).toBe("claude (main)");
    expect(snap.processes.get(102)?.rssKb).toBe(10_000);

    const tree = descendantTree(snap, 100);
    expect(tree.pids.sort((a, b) => a - b)).toEqual([100, 101, 102]);
    expect(tree.totalRssKb).toBe(4000 + 120_000 + 10_000);
    expect(tree.openFiles).toContain("/home/u/.claude/projects/abc.jsonl");
    expect(tree.openFiles).toContain("socket:[22222]");
    // Deduplicated openFiles:
    expect(
      tree.openFiles.filter((f) => f === "/home/u/.claude/projects/abc.jsonl").length,
    ).toBe(1);
  });

  test("returns empty snapshot gracefully on non-Linux platforms", () => {
    const reader = createMockProcReader({
      platform: "darwin",
      procs: [
        { pid: 100, ppid: 1, comm: "zsh", cmdline: ["zsh"], vmRssKb: 1000 },
      ],
    });
    const snap = scanProcessSnapshot(reader);
    expect(snap.processes.size).toBe(0);
    const ports = scanListeningPorts(snap, reader);
    expect(ports.entries).toEqual([]);
  });

  test("parses /proc/net/tcp & tcp6 LISTEN sockets and marks duplicate ports", () => {
    // 0BB8 = 3000, 1F90 = 8080, 1388 = 5000 (01 = ESTABLISHED -> ignored)
    const tcp = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 11111 1 0 100 0 0 10 0",
      "   1: 0100007F:1388 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 33333 1 0 100 0 0 10 0",
    ].join("\n");
    const tcp6 = [
      "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 00000000000000000000000000000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 22222 1 0 100 0 0 10 0",
      "   1: 00000000000000000000000000000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 44444 1 0 100 0 0 10 0",
    ].join("\n");

    const reader = createMockProcReader({
      procs: [
        {
          pid: 201,
          ppid: 1,
          comm: "node",
          cmdline: ["node", "vite"],
          vmRssKb: 5000,
          fds: { "3": "socket:[11111]", "4": "socket:[33333]" },
        },
        {
          pid: 202,
          ppid: 1,
          comm: "bun",
          cmdline: ["bun", "dev"],
          vmRssKb: 6000,
          fds: { "3": "socket:[22222]", "4": "socket:[44444]" },
        },
      ],
      tcp,
      tcp6,
    });

    const snap = scanProcessSnapshot(reader);
    const { portsByPid, entries } = scanListeningPorts(snap, reader);

    expect(portsByPid.get(201)).toEqual([3000]);
    expect(portsByPid.get(202)).toEqual([3000, 8080]);
    expect(entries).toEqual([
      { port: 3000, pid: 201, command: "node vite", duplicate: true },
      { port: 3000, pid: 202, command: "bun dev", duplicate: true },
      { port: 8080, pid: 202, command: "bun dev", duplicate: false },
    ]);
  });

  test("killOrphanPorts enforces PID > 1, live listening port, and cmdline PID-reuse guard", () => {
    const tcp = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 55555 1 0 100 0 0 10 0",
      "   1: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 66666 1 0 100 0 0 10 0",
    ].join("\n");

    const reader = createMockProcReader({
      procs: [
        {
          pid: 500,
          ppid: 1,
          comm: "node",
          cmdline: ["node", "dev-server.js"],
          fds: { "3": "socket:[55555]" },
        },
        {
          pid: 501,
          ppid: 1,
          comm: "postgres",
          cmdline: ["postgres", "-D", "/var/lib/pg"], // PID reused by different command!
          fds: { "3": "socket:[66666]" },
        },
      ],
      tcp,
    });

    const killed: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const count = killOrphanPorts(
      [
        { port: 3000, pid: 1, command: "init", project: "sys", session_id: "" },
        { port: 3000, pid: 500, command: "node dev-server.js", project: "app", session_id: "s1" },
        { port: 8080, pid: 501, command: "node old-server.js", project: "app", session_id: "s2" },
        { port: 9999, pid: 500, command: "node dev-server.js", project: "app", session_id: "s3" },
      ],
      {
        reader,
        killFn: (pid, signal) => {
          killed.push({ pid, signal });
        },
      },
    );

    expect(count).toBe(1);
    expect(killed).toEqual([{ pid: 500, signal: "SIGTERM" }]);
  });
});

// ---------------------------------------------------------------------------
// 3. live-collector.ts tests
// ---------------------------------------------------------------------------

describe("live-collector.ts (LiveTelemetryCollector)", () => {
  test("gates fast vs slow ticks, computes 60s TPM (excluding cache_read), context warnings & quota rate_limited", async () => {
    let nowMs = 1_700_000_000_000;
    let quotaCalls = 0;
    let mcpCalls = 0;
    let currentInput = 1000;
    let currentOutput = 500;
    let currentCacheRead = 10_000;
    let currentCacheWrite = 200;
    let currentContextTokens = 152_000; // 76% of 200_000 -> "high"
    let quotaPct = 92;

    const tcp = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 90001 1 0 100 0 0 10 0",
    ].join("\n");

    let procs: MockProcSpec[] = [
      {
        pid: 100,
        ppid: 1,
        comm: "zsh",
        cmdline: ["/bin/zsh"],
        vmRssKb: 3000,
      },
      {
        pid: 101,
        ppid: 100,
        comm: "claude",
        cmdline: ["claude"],
        vmRssKb: 50_000,
        fds: { "3": "/tmp/session.jsonl" },
      },
      {
        pid: 102,
        ppid: 101,
        comm: "node",
        cmdline: ["node", "preview.js"],
        vmRssKb: 20_000,
        fds: { "4": "socket:[90001]" },
      },
    ];

    const dynamicReader: ProcFsReader = {
      platform: "linux",
      pageSizeBytes: 4096,
      listProcPids: () => createMockProcReader({ procs, tcp }).listProcPids(),
      readText: (p) => createMockProcReader({ procs, tcp }).readText(p),
      readBuffer: (p) => createMockProcReader({ procs, tcp }).readBuffer(p),
      readLink: (p) => createMockProcReader({ procs, tcp }).readLink(p),
      listDir: (p) => createMockProcReader({ procs, tcp }).listDir(p),
    };

    const registry = new HarnessPluginRegistry();
    registry.register(
      makeStubPlugin("claude", {
        readSessionTelemetry: () => ({
          sessionId: "sess-1",
          model: "claude-sonnet-4-5",
          summary: "Working with sk-ant-secretkey1234567890",
          currentTask: "\x1b[31mFix bug\x1b[0m",
          usage: {
            input_tokens: currentInput,
            output_tokens: currentOutput,
            reasoning_tokens: 0,
            cache_read_tokens: currentCacheRead,
            cache_write_tokens: currentCacheWrite,
            cost_usd: 0,
            cost_priced: false,
          },
          contextTokens: currentContextTokens,
          contextWindow: 200_000,
          turnCount: 4,
          compactions: 1,
          tokenHistory: Array.from({ length: 80 }, (_, i) => i + 1),
          contextHistory: Array.from({ length: 70 }, (_, i) => (i + 1) * 1000),
        }),
        readQuota: () => {
          quotaCalls += 1;
          return {
            provider: "claude",
            profile: "default",
            plan: "max",
            source: "local_cache",
            observedAtMs: nowMs,
            windows: [
              {
                id: "5h",
                label: "5h",
                kind: "session",
                used_percent: quotaPct,
                duration_mins: 300,
                resets_at_ms: nowMs + 3_600_000,
              },
            ],
          };
        },
        collectLiveMcp: () => {
          mcpCalls += 1;
          return [
            {
              agent: "claude",
              pid: 101,
              ppid: 100,
              parent_cli: "claude",
              profile: "default",
              command: "claude mcp",
              mem_kb: 50_000,
              active_threads: 1,
              total_threads: 2,
              last_activity_at: Math.floor(nowMs / 1000),
              threads: [],
            },
          ];
        },
      }),
    );

    const dir = makeTempDir("spaces-collector-pricing-");
    const pricing = new LiteLlmPricingService({
      spacesDir: dir,
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            "anthropic/claude-sonnet-4-5": {
              input_cost_per_token: 0.000003,
              output_cost_per_token: 0.000015,
              cache_read_input_token_cost: 0.0000003,
              cache_creation_input_token_cost: 0.00000375,
              max_input_tokens: 200000,
            },
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    await pricing.load();

    const collector = new LiveTelemetryCollector({
      registry,
      rateLookup: pricing,
      procReader: dynamicReader,
      nowFn: () => nowMs,
    });

    const pane = makePane({
      id: "%1",
      pid: 100,
      app: "claude",
      status: "idle",
      git: {
        repo_key: "repo-1",
        repo_root: "/workspace/app",
        main_repo_root: "/workspace/app",
        repo_name: "app",
        is_worktree: false,
        worktree_name: "",
        managed: false,
        branch: "main",
        base_branch: "main",
        ahead: 0,
        behind: 0,
        is_dirty: true,
        is_rebasing: false,
        has_conflict: false,
        lines_added: 10,
        lines_removed: 2,
        uncommitted_added: 10,
        uncommitted_removed: 2,
        files_added: 1,
        files_modified: 2,
        pr: null,
        checks: null,
      },
    });
    const space = makeSpace([pane]);

    // Tick 1: slow tick
    const snap1 = await collector.collect([space]);
    expect(quotaCalls).toBe(1);
    expect(mcpCalls).toBe(1);
    expect(snap1.sessions.length).toBe(1);

    const s1 = snap1.sessions[0]!;
    expect(s1.mem_kb).toBe(73_000);
    expect(s1.warning).toBe("high");
    expect(s1.rate_limited).toBe(true); // quotaPct 92 >= 90 and status is "idle"
    expect(s1.usage.cost_priced).toBe(true);
    expect(s1.usage.cost_usd).toBeGreaterThan(0);
    expect(s1.summary).toBe("Working with [REDACTED]");
    expect(s1.current_task).toBe("Fix bug");
    expect(s1.token_history.length).toBe(64);
    expect(s1.context_history.length).toBe(64);
    expect(s1.ports.length).toBe(1);
    expect(s1.ports[0]?.port).toBe(3000);
    expect(snap1.projects.length).toBe(1);
    expect(snap1.projects[0]?.is_clean).toBe(false);
    expect(snap1.projects[0]?.files_added).toBe(1);
    expect(snap1.projects[0]?.files_modified).toBe(2);
    expect(snap1.context.tokens_per_min).toBe(0); // first tick has no prior baseline

    // Tick 2 (+10s): fast tick -> quotaCalls & mcpCalls stay 1
    // Increase active tokens by +300 input, +200 output, +100 cache_write = +600;
    // cache_read increases by +50000 but MUST be excluded from TPM!
    nowMs += 10_000;
    currentInput += 300;
    currentOutput += 200;
    currentCacheWrite += 100;
    currentCacheRead += 50_000;
    currentContextTokens = 184_000; // 92% -> "crit"

    const snap2 = await collector.collect([space]);
    expect(quotaCalls).toBe(1);
    expect(mcpCalls).toBe(1);
    expect(snap2.context.tokens_per_min).toBe(600);
    expect(snap2.sessions[0]?.warning).toBe("crit");

    // Tick 3 (+65s from tick 2): tick 2 sample is > 60s old, so TPM drops to 0.
    nowMs += 65_000;
    const snap3 = await collector.collect([space]);
    expect(quotaCalls).toBe(1);
    expect(snap3.context.tokens_per_min).toBe(0);

    // Tick 4 with force=true triggers slow tick.
    quotaPct = 50;
    nowMs += 1_000;
    const snap4 = await collector.collect([space], { force: true });
    expect(quotaCalls).toBe(2);
    expect(mcpCalls).toBe(2);
    expect(snap4.sessions[0]?.rate_limited).toBe(false);

    // Orphan port detection: agent pane exits, but child pid 102 is still alive & listening on 3000.
    procs = [
      {
        pid: 102,
        ppid: 1,
        comm: "node",
        cmdline: ["node", "preview.js"],
        vmRssKb: 20_000,
        fds: { "4": "socket:[90001]" },
      },
    ];
    nowMs += 1_000;
    const snap5 = await collector.collect([makeSpace([])]);
    // Live PID set changed -> automatically triggers slow tick!
    expect(quotaCalls).toBe(3);
    expect(snap5.sessions.length).toBe(0);
    expect(snap5.orphan_ports).toEqual([
      {
        port: 3000,
        pid: 102,
        command: "node preview.js",
        project: "app",
        session_id: "sess-1",
      },
    ]);
  });

  test("classifyContextWarning thresholds match <75, >=75, >=90", () => {
    expect(classifyContextWarning(0)).toBe("none");
    expect(classifyContextWarning(74.9)).toBe("none");
    expect(classifyContextWarning(75)).toBe("high");
    expect(classifyContextWarning(89.9)).toBe("high");
    expect(classifyContextWarning(90)).toBe("crit");
  });
});
