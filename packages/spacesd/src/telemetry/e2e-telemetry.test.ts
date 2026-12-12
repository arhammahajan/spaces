import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  PROTOCOL_VERSION,
  RPC_METHODS,
  type BackendExecResult,
  type BackendTelemetryGetResult,
  type BackendUsageGetResult,
  type BackendUsageLimitsGetResult,
  type RpcResponse,
} from "@spaces/types";
import type { DriverSnapshot, MultiplexerDriver } from "../drivers/types";
import { ClaudePlugin, encodeClaudeProjectSlug } from "../plugins/providers/claude";
import { MusePlugin } from "../plugins/providers/muse";
import { HarnessPluginRegistry } from "../plugins/registry";
import { SpacesDaemon } from "../server/daemon";
import { LimitsCollector } from "./limits-collector";
import { LiveTelemetryCollector } from "./live-collector";
import { LiteLlmPricingService } from "./pricing";
import type { ProcFsReader } from "./proc";
import { UsageCollector } from "./usage-collector";

interface UdsClient {
  request<T = unknown>(method: string, params?: unknown): Promise<RpcResponse & { result?: T }>;
  close(): void;
}

async function connectUds(socketPath: string): Promise<UdsClient> {
  let nextId = 1;
  let buffer = "";
  const pending = new Map<number, (resp: RpcResponse) => void>();

  const socket = await Bun.connect({
    unix: socketPath,
    socket: {
      data(_socket, chunk) {
        buffer += Buffer.from(chunk).toString("utf8");
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line.length > 0) {
            const msg = JSON.parse(line) as RpcResponse;
            if (msg.id !== undefined) {
              const resolver = pending.get(Number(msg.id));
              if (resolver) {
                pending.delete(Number(msg.id));
                resolver(msg);
              }
            }
          }
          idx = buffer.indexOf("\n");
        }
      },
      open() {},
      close() {},
      error() {},
    },
  });

  return {
    request<T = unknown>(method: string, params?: unknown) {
      const id = nextId++;
      return new Promise<RpcResponse & { result?: T }>((resolve) => {
        pending.set(id, resolve as (resp: RpcResponse) => void);
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    },
    close() {
      socket.end();
    },
  };
}

describe("Step 9 E2E: backend.telemetry.get, backend.usage.get, backend.usage_limits.get & kill_orphan_ports", () => {
  const tempDirs: string[] = [];
  const daemons: SpacesDaemon[] = [];

  afterEach(async () => {
    while (daemons.length > 0) {
      await daemons.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  test("serves live telemetry, LiteLLM-priced historical usage, per-profile limits, and kill_orphan_ports over UDS", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "spaces-step9-e2e-"));
    tempDirs.push(root);
    const homeDir = path.join(root, "home");
    const spacesDir = path.join(root, "spaces");
    const repoDir = path.join(root, "repo");
    mkdirSync(repoDir, { recursive: true });

    const nowMs = Date.now();

    // Seed Claude usage JSONL + Muse local-state limits
    const claudeProj = path.join(homeDir, ".claude", "projects", encodeClaudeProjectSlug(repoDir));
    mkdirSync(claudeProj, { recursive: true });
    writeFileSync(
      path.join(claudeProj, "sess_t9.jsonl"),
      JSON.stringify({
        type: "assistant",
        sessionId: "sess_t9",
        cwd: repoDir,
        timestamp: new Date(nowMs - 60_000).toISOString(),
        requestId: "req_1",
        message: {
          id: "msg_1",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "Done" }],
          usage: {
            input_tokens: 1000,
            cache_read_input_tokens: 500,
            cache_creation_input_tokens: 200,
            output_tokens: 400,
          },
        },
      }) + "\n",
    );

    const museDir = path.join(homeDir, ".config", "muse");
    mkdirSync(museDir, { recursive: true });
    writeFileSync(
      path.join(museDir, "usage.json"),
      JSON.stringify({
        subscriptionUsage: {
          observedAtMs: nowMs,
          tier: "pro",
          window: { usedPercent: 42, windowDurationMins: 300 },
          weekly: { usedPercent: 18 },
        },
      }),
    );

    const pricing = new LiteLlmPricingService({
      spacesDir,
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            "claude-sonnet-4-5": {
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

    const registry = new HarnessPluginRegistry();
    registry.register(new ClaudePlugin({ homeDir, spacesDir }));
    registry.register(new MusePlugin({ homeDir, spacesDir }));

    const emptyProcReader: ProcFsReader = {
      listProcPids: () => [],
      readText: () => null,
      readBuffer: () => null,
      readLink: () => null,
      listDir: () => [],
    };
    const snapshot: DriverSnapshot = {
      sessions: [
        {
          id: "$1",
          name: "dev",
          createdAtSec: Math.floor(nowMs / 1000),
          attached: 1,
          windowCount: 1,
          worktreePath: "",
          worktreeName: "",
          worktreeBase: "",
          worktreeManaged: false,
        },
      ],
      windows: [
        {
          sessionName: "dev",
          id: "@1",
          index: 0,
          name: "claude",
          active: true,
          last: false,
          zoomed: false,
          bell: false,
          activity: false,
          silence: false,
          width: 120,
          height: 40,
          activityAtSec: Math.floor(nowMs / 1000),
          layout: "",
          worktreePath: "",
          worktreeName: "",
          worktreeBase: "",
          worktreeManaged: false,
        },
      ],
      panes: [
        {
          sessionName: "dev",
          windowId: "@1",
          windowIndex: 0,
          windowName: "claude",
          paneIndex: 0,
          id: "%1",
          numericId: 1,
          title: "claude",
          currentCommand: "claude",
          startCommand: "claude",
          currentPath: repoDir,
          pid: 999999,
          width: 120,
          height: 40,
          active: true,
          windowActive: true,
          inMode: false,
          synchronized: false,
          dead: false,
          deadStatus: 0,
          bell: false,
          activity: false,
          silence: false,
          spacesState: "working",
          spacesApp: "claude",
          spacesKind: "",
          spacesMsg: "analyzing",
          spacesTsMs: nowMs,
          spacesSource: "hook",
          spacesTitle: "",
          resumeSession: "sess_t9",
          profile: "",
          launchCommand: ["claude"],
        },
      ],
      currentSession: "dev",
      currentPaneId: "%1",
    };

    const fakeDriver = {
      kind: "tmux",
      serverRunning: async () => true,
      currentSession: async () => "dev",
      listSessions: async () => snapshot.sessions,
      snapshot: async () => snapshot,
    } as unknown as MultiplexerDriver;

    const daemon = new SpacesDaemon({
      spacesDir,
      plugins: registry,
      driver: fakeDriver,
      pricing,
      liveTelemetry: new LiveTelemetryCollector({
        registry,
        rateLookup: pricing,
        procReader: emptyProcReader,
      }),
      limitsCollector: new LimitsCollector({
        registry,
        homeDir,
        spacesDir,
        fetchFn: (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch,
      }),
    });
    // Wire usageCollector with isolated homeDir
    const usageCollector = new UsageCollector({
      registry,
      store: daemon.getStore(),
      estimator: pricing,
      ensureRates: async () => {
        await pricing.load();
      },
      homeDir,
      spacesDir,
    });
    const daemon2 = new SpacesDaemon({
      spacesDir: path.join(root, "spaces2"),
      plugins: registry,
      driver: fakeDriver,
      pricing,
      liveTelemetry: new LiveTelemetryCollector({
        registry,
        rateLookup: pricing,
        procReader: emptyProcReader,
      }),
      usageCollector,
      limitsCollector: new LimitsCollector({
        registry,
        homeDir,
        spacesDir: path.join(root, "spaces2"),
        fetchFn: (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch,
      }),
    });
    daemons.push(daemon, daemon2);
    const endpoint = daemon2.start();

    const client = await connectUds(endpoint.socket);
    try {
      await client.request(RPC_METHODS.AUTH, {
        token: endpoint.token,
        client_kind: "cli",
        client_id: "step9-e2e",
        protocol_version: PROTOCOL_VERSION,
      });

      // 1. backend.telemetry.get
      const tel = await client.request<BackendTelemetryGetResult>(
        RPC_METHODS.BACKEND_TELEMETRY_GET,
        { force: true },
      );
      expect(tel.error).toBeUndefined();
      expect(tel.result?.snapshot.sessions.length).toBe(1);
      expect(tel.result?.snapshot.sessions[0]?.agent).toBe("claude");

      // 2. backend.usage.get (LiteLLM-only dynamic pricing, zero static table)
      const usage = await client.request<BackendUsageGetResult>(RPC_METHODS.BACKEND_USAGE_GET, {
        force: true,
        window_days: 30,
      });
      expect(usage.error).toBeUndefined();
      expect(usage.result?.report.rates_loaded).toBe(true);
      expect(usage.result?.report.total_turns).toBe(1);
      expect(usage.result?.report.total_cost_usd).toBeGreaterThan(0);
      expect(usage.result?.report.providers[0]?.provider).toBe("claude");

      // 3. backend.usage_limits.get (picks up Muse local-state without network)
      const limits = await client.request<BackendUsageLimitsGetResult>(
        RPC_METHODS.BACKEND_USAGE_LIMITS_GET,
        { force: true },
      );
      expect(limits.error).toBeUndefined();
      const museAcct = limits.result?.snapshot.accounts.find((a) => a.provider === "muse");
      expect(museAcct).toBeDefined();
      expect(museAcct?.plan).toBe("pro");
      expect(museAcct?.windows.length).toBe(2);

      // 4. BackendVerb::KillOrphanPorts (PID-reuse guard returns 0 for nonexistent PID)
      const killed = await client.request<BackendExecResult>(RPC_METHODS.BACKEND_EXEC, {
        verb: {
          verb: "kill_orphan_ports",
          orphans: [{ port: 65432, pid: 999999, command: "nonexistent-server", last_space: "dev" }],
        },
      });
      expect(killed.error).toBeUndefined();
      expect(killed.result?.result).toEqual({ kind: "killed_ports", count: 0 });
    } finally {
      client.close();
    }
  });
});
