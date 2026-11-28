import type { UsageLimitWindow } from "@spaces/types";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import type { VendorSessionLookup } from "../../resurrect/capture";
import {
  isSafeRegularFile,
  resolveProfileEnv,
  resolveProfileHome,
  safeLimitFetch,
  sha256Fingerprint,
} from "../../telemetry/helpers";
import {
  listJsonStoreConversations,
  parseJsonOrJsonlLog,
  resolveJsonStoreVendorSession,
  type JsonStoreScanSpec,
} from "../helpers/json-store";
import {
  buildStandardInteractiveLaunch,
  buildStandardResumeArgs,
  createEmptyDelta,
  runStandardStopAndFlush,
  unsupportedHeadless,
} from "../helpers/launch";
import { realHomeDir } from "../profiles";
import type {
  ConversationListOptions,
  ConversationRecord,
  DeltaCursor,
  DeltaReadResult,
  HarnessPlugin,
  HarnessPluginSpec,
  InteractiveLaunchRequest,
  InteractiveLaunchSpec,
  LimitUnavailableReason,
  ParsedLogMessage,
  ProviderUsageLimits,
  QuotaQuery,
  StopAndFlushOptions,
} from "../types";

export const CURSOR_AGENT_SPEC: HarnessPluginSpec = {
  id: "cursor-agent",
  aliases: ["cursor", "cursor_agent", "cursor-cli"],
  displayApp: "cursor-agent",
  cliDisplayApp: "cursor-agent",
  binary: "cursor-agent",
  screenManifestId: "cursor",
  oscAuthority: false,
  resumeFlag: "--resume",
  positionalResume: false,
  uniqueExplicitSessions: false,
  titlePrefixes: ["Cursor - ", "Cursor: ", "Cursor Agent - "],
  mcpTargets: [".cursor/mcp.json"],
};

const CURSOR_AGENT_SCAN_SPEC: JsonStoreScanSpec = {
  agent: CURSOR_AGENT_SPEC.id,
  app: CURSOR_AGENT_SPEC.displayApp,
  relDirs: [".cursor/chats", ".cursor/sessions"],
};

export interface CursorAgentPluginOptions {
  homeDir?: string;
  spacesDir?: string;
}

export class CursorAgentPlugin implements HarnessPlugin {
  readonly spec: HarnessPluginSpec = CURSOR_AGENT_SPEC;
  private readonly defaults: CursorAgentPluginOptions;

  constructor(opts: CursorAgentPluginOptions = {}) {
    this.defaults = opts;
  }

  resumeArgs(sessionId: string): string[] {
    return buildStandardResumeArgs(this.spec, sessionId);
  }

  storePaths(homeDir: string): string[] {
    return CURSOR_AGENT_SCAN_SPEC.relDirs.map((rel) => path.join(homeDir, rel));
  }

  listConversations(opts: ConversationListOptions): ConversationRecord[] {
    return listJsonStoreConversations(CURSOR_AGENT_SCAN_SPEC, opts);
  }

  parseLog(sourcePath: string): ParsedLogMessage[] {
    return parseJsonOrJsonlLog(sourcePath);
  }

  resolveVendorSession: VendorSessionLookup = (_agent, cwd, profile, title, exclude) => {
    const home = realHomeDir(this.defaults.homeDir);
    return resolveJsonStoreVendorSession(CURSOR_AGENT_SCAN_SPEC, home, cwd, profile, title, exclude);
  };

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    return buildStandardInteractiveLaunch(this.spec, req, {}, this.defaults);
  }

  startHeadless = unsupportedHeadless(CURSOR_AGENT_SPEC.id);

  stopAndFlush(opts: StopAndFlushOptions): Promise<DeltaReadResult | null> {
    return runStandardStopAndFlush(this, opts);
  }

  readDelta(sessionId: string, _cwd: string, cursor?: DeltaCursor): DeltaReadResult {
    return createEmptyDelta(sessionId, cursor);
  }

  async readQuota(q: QuotaQuery): Promise<ProviderUsageLimits | null> {
    if (q.mode === "localOnly") {
      return null;
    }

    const nowMs = Date.now();
    let token = resolveProfileEnv(q, "CURSOR_AUTH_TOKEN");
    if (!token && resolveProfileEnv(q, "CURSOR_API_KEY") !== "") {
      return cursorUnavailable(
        q,
        "unsupported",
        "Cursor usage limits require a CLI login or CURSOR_AUTH_TOKEN.",
        nowMs,
      );
    }

    let email = "";
    if (!token) {
      const homeDir = resolveProfileHome(q);
      const xdg = resolveProfileEnv(q, "XDG_CONFIG_HOME");
      const candidates: string[] = [];
      if (xdg) {
        candidates.push(path.join(xdg, "cursor", "auth.json"));
      } else if (homeDir) {
        candidates.push(path.join(homeDir, ".config", "cursor", "auth.json"));
      }
      if (homeDir) {
        candidates.push(path.join(homeDir, ".cursor", "auth.json"));
      }

      for (const candidate of candidates) {
        if (!isSafeRegularFile(candidate)) continue;
        try {
          const parsed = JSON.parse(readFileSync(candidate, "utf8")) as {
            accessToken?: string;
            email?: string;
          };
          const t =
            typeof parsed.accessToken === "string"
              ? parsed.accessToken.trim()
              : "";
          if (t) {
            token = t;
            email =
              typeof parsed.email === "string" ? parsed.email.trim() : "";
            break;
          }
        } catch {
          // Ignore malformed auth file and check remaining candidates.
        }
      }
    }

    if (!token) {
      return cursorUnavailable(
        q,
        "unsupported",
        "Cursor credentials not found.",
        nowMs,
      );
    }

    const endpoint = (
      resolveProfileEnv(q, "CURSOR_API_ENDPOINT") || CURSOR_DEFAULT_API_ENDPOINT
    ).replace(/\/+$/u, "");

    let resp;
    try {
      resp = await safeLimitFetch(
        `${endpoint}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "connect-protocol-version": "1",
            "x-cursor-client-type": "cli",
            "Content-Type": "application/json",
          },
          body: "{}",
          fetchFn: q.fetchFn,
          signal: q.signal,
        },
      );
    } catch {
      return cursorUnavailable(
        q,
        "probe_failed",
        "Cursor could not read usage limits.",
        nowMs,
      );
    }

    if (!resp.ok) {
      return cursorUnavailable(
        q,
        "probe_failed",
        "Cursor could not read usage limits.",
        nowMs,
      );
    }

    let payload: CursorUsageResponse;
    try {
      payload = JSON.parse(resp.bodyText) as CursorUsageResponse;
    } catch {
      return cursorUnavailable(
        q,
        "probe_failed",
        "Cursor returned invalid usage payload.",
        nowMs,
      );
    }

    const resetsAtMs = parseCursorBillingCycleEndMs(payload.billingCycleEnd);
    const windows: UsageLimitWindow[] = [];

    if (payload.planUsage && typeof payload.planUsage === "object") {
      const defs: Array<{ id: string; label: string; val?: number }> = [
        {
          id: "totalPercentUsed",
          label: "Overall",
          val: payload.planUsage.totalPercentUsed,
        },
        {
          id: "autoPercentUsed",
          label: "Cursor Models",
          val: payload.planUsage.autoPercentUsed,
        },
        {
          id: "apiPercentUsed",
          label: "Other Models",
          val: payload.planUsage.apiPercentUsed,
        },
      ];
      for (const d of defs) {
        if (typeof d.val !== "number" || !Number.isFinite(d.val)) {
          continue;
        }
        windows.push({
          id: d.id,
          kind: "monthly",
          label: d.label,
          used_percent: clampCursorPercent(d.val),
          ...(resetsAtMs !== undefined ? { resets_at_ms: resetsAtMs } : {}),
        });
      }
    }

    if (windows.length === 0) {
      return cursorUnavailable(
        q,
        "unsupported",
        "Cursor returned no plan usage windows.",
        nowMs,
      );
    }

    return {
      provider: "cursor-agent",
      profile: q.profile,
      ...(q.displayName ? { displayName: q.displayName } : {}),
      ...(email ? { email } : {}),
      source: "api",
      observedAtMs: nowMs,
      credentialFingerprint: sha256Fingerprint("cursor", token),
      windows,
    };
  }

  normalizeQuotaWindows(windows: UsageLimitWindow[]): UsageLimitWindow[] {
    const hasAuto = windows.some((w) => w.id === "autoPercentUsed");
    const hasApi = windows.some((w) => w.id === "apiPercentUsed");
    if (hasAuto && hasApi) {
      return windows.filter((w) => w.id !== "totalPercentUsed");
    }
    return windows.slice();
  }
}

const CURSOR_DEFAULT_API_ENDPOINT = "https://api2.cursor.sh";

interface CursorUsageResponse {
  billingCycleEnd?: unknown;
  planUsage?: {
    totalPercentUsed?: number;
    autoPercentUsed?: number;
    apiPercentUsed?: number;
  };
}

function clampCursorPercent(v: number): number {
  if (v < 0) return 0;
  if (v > 100) return 100;
  return v;
}

function parseCursorBillingCycleEndMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.trunc(raw * 1000) : Math.trunc(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0) {
      return num < 1e12 ? Math.trunc(num * 1000) : Math.trunc(num);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.trunc(parsed);
    }
  }
  return undefined;
}

function cursorUnavailable(
  q: QuotaQuery,
  reason: LimitUnavailableReason,
  message: string,
  observedAtMs: number,
): ProviderUsageLimits {
  return {
    provider: "cursor-agent",
    profile: q.profile,
    ...(q.displayName ? { displayName: q.displayName } : {}),
    source: "api",
    observedAtMs,
    windows: [],
    unavailable: { reason, message },
  };
}
