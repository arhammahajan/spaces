import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Socket, UnixSocketListener } from "bun";
import {
  PROTOCOL_VERSION,
  RPC_METHODS,
  SPACES_CONFIG_DIR_NAME,
  type BackendConversationsListParams,
  type BackendConversationsListResult,
  type BackendConversationsReindexParams,
  type BackendConversationsReindexResult,
  type BackendConversationsSearchParams,
  type BackendConversationsSearchResult,
  type BackendConversationsTitlesParams,
  type BackendConversationsTitlesResult,
  type BackendExecParams,
  type BackendExecResult,
  type BackendExitedListResult,
  type BackendHarnessesListResult,
  type BackendHookDetailParams,
  type BackendHookDetailResult,
  type BackendOutcomesListResult,
  type BackendSharedListParams,
  type BackendSharedListResult,
  type BackendSpacesListResult,
  type BackendStatusBarParams,
  type BackendStatusBarResult,
  type BackendTelemetryGetParams,
  type BackendTelemetryGetResult,
  type BackendUsageGetParams,
  type BackendUsageGetResult,
  type BackendUsageLimitsGetParams,
  type BackendUsageLimitsGetResult,
  type BackendWorktreesListResult,
  type BootId,
  type DaemonPingResult,
  type DaemonStatusResult,
  type EventPayload,
  type EventPushNotification,
  type EventSubscribeParams,
  type EventSubscribeResult,
  type EventTailParams,
  type EventTailResult,
  type EventUnsubscribeParams,
  type ForgePrListParams,
  type ForgePrListResult,
  type ForgeStatusParams,
  type ForgeStatusResult,
  type GitBranchesParams,
  type GitBranchesResult,
  type GitDiffParams,
  type GitDiffResult,
  type GitStatusParams,
  type GitStatusResult,
  type HookEmitParams,
  type HookEmitResult,
  type HookRecordOutcomeParams,
  type HookRemoveOutcomeParams,
  type Lease,
  type LeaseClaimParams,
  type LeaseHandoffParams,
  type LeaseResult,
  type LeaseStatusParams,
  type LeaseTransition,
  type LeaseYieldParams,
  type MailboxAckParams,
  type MailboxListParams,
  type MailboxListResult,
  type MailboxMessage,
  type MailboxSendParams,
  type MailboxSendResult,
  type OscResumeHint,
  type PtyAttachParams,
  type PtyAttachResult,
  type PtyDetachParams,
  type PtyExitNotification,
  type PtyId,
  type PtyInputParams,
  type PtyKillParams,
  type PtyOscNotification,
  type PtyOutputNotification,
  type PtyResizeParams,
  type PtySpawnParams,
  type PtySpawnResult,
  type RpcAuthParams,
  type RpcAuthResult,
  type RpcClientKind,
  type RpcError,
  type RpcErrorCode,
  type RpcId,
  type RpcNotification,
  type RpcRequest,
  type RpcResponse,
  type Thread,
  type ThreadCloseParams,
  type ThreadGetParams,
  type ThreadId,
  type ThreadListParams,
  type ThreadListResult,
  type ThreadSpawnParams,
  type ThreadSpawnResult,
  type Turn,
  type TurnCancelParams,
  type TurnSendParams,
  type TurnSendResult,
  type WorktreeContextParams,
  type WorktreeContextResult,
  type WorktreeCreateParams,
  type WorktreeInspectSafetyParams,
  type WorktreeInspectSafetyResult,
  type WorktreeListParams,
  type WorktreePruneParams,
  type WorktreeRemoveParams,
  type WorktreeResolveParams,
  type WorktreeResolveResult,
  type WorktreeSuggestParams,
} from "@spaces/types";
import { BackendService, type ActivePaneThread } from "../backend/service";
import { ConversationService } from "../conversations/service";
import { ThreadActorRegistry } from "../core/actor";
import { EventBus, type EventStoreAdapter } from "../core/event-bus";
import {
  generatePaneSecret,
  validateResumeCommand,
  verifyOscResumeHint,
} from "../core/hmac";
import { LeaseError, LeaseMachine, type LeaseHooks, type LeaseStoreAdapter } from "../core/lease-fsm";
import {
  commandName,
  defaultDetectionRegistry,
  detectDescendantAgent,
} from "../detection/index";
import { TmuxDriver } from "../drivers/tmux";
import type { MultiplexerDriver } from "../drivers/types";
import { createDefaultForgeRegistry, type ForgeRegistry } from "../forge/registry";
import { aggregateCheckRuns } from "../forge/types";
import { GitCollector } from "../git/collector";
import { parseUnifiedDiff } from "../git/diff-parser";
import { CliGitDriver, type LocalGitDriver } from "../git/driver";
import { canonicalAgent as canonicalHookAgent, HookIngestor } from "../hooks/ingest";
import { OpenCodeSseManager, type OpenCodeWatchTarget } from "../hooks/opencode-sse";
import { computeStatusBar } from "../hooks/statusbar";
import { IssueTrackerRegistry } from "../issues/registry";
import { prepareStandardProfileHome } from "../plugins/helpers/launch";
import { createProfileStore } from "../plugins/profile-store";
import { realHomeDir } from "../plugins/profiles";
import { createDefaultPluginRegistry } from "../plugins/providers/index";
import type { HarnessPluginRegistry } from "../plugins/registry";
import type { DeltaCursor, HeadlessSession } from "../plugins/types";
import { handleProfileRpc } from "./profile-rpc";
import { loadShared } from "../shared/index";
import {
  SpacesStore,
  type HookPaneRecord,
  type VerifiedResumeHintRecord,
} from "../store/db";
import { LimitsCollector } from "../telemetry/limits-collector";
import { LiveTelemetryCollector } from "../telemetry/live-collector";
import { LiteLlmPricingService } from "../telemetry/pricing";
import { UsageCollector } from "../telemetry/usage-collector";
import { WorktreeManager } from "../worktree/manager";

export const SPACESD_VERSION = "0.1.0" as const;
export const MAX_RPC_FRAME_BYTES = 1024 * 1024; // 1 MiB

const RPC_PARSE_ERROR: RpcErrorCode = -32700;
const RPC_INVALID_REQUEST: RpcErrorCode = -32600;
const RPC_METHOD_NOT_FOUND: RpcErrorCode = -32601;
const RPC_INVALID_PARAMS: RpcErrorCode = -32602;
const RPC_INTERNAL_ERROR: RpcErrorCode = -32603;
const RPC_UNAUTHORIZED: RpcErrorCode = -32001;
const RPC_NOT_FOUND: RpcErrorCode = -32003;

export interface DaemonEndpointMetadata {
  version: number;
  protocol: "ndjson-rpc/uds";
  pid: number;
  uid: number;
  socket: string;
  token: string;
  boot_id: BootId;
  started_ms: number;
}

export interface SpacesDaemonOptions {
  /** Override `~/.spaces` runtime/config directory (useful for tests). */
  spacesDir?: string;
  /** Override SQLite DB path (defaults to `<spacesDir>/spaces.db`). */
  dbPath?: string;
  /** Override UDS path (defaults to `<spacesDir>/daemon.sock`). */
  socketPath?: string;
  /** Override daemon auth token (defaults to 32 random hex chars). */
  token?: string;
  /** Override boot ID (defaults to `boot_<uuid>`). */
  bootId?: BootId;
  /** Bounded per-boot event log retention size (defaults to 10_000). */
  maxEvents?: number;
  /** Optional hooks for lease DRAIN / CANCEL / STOP_AND_FLUSH transitions. */
  leaseHooks?: LeaseHooks;
  /** Optional swappable multiplexer driver (defaults to `TmuxDriver`). */
  driver?: MultiplexerDriver;
  /** Optional custom HarnessPluginRegistry (defaults to all 33 built-in provider plugins). */
  plugins?: HarnessPluginRegistry;
  /** Optional custom ConversationService instance. */
  conversations?: ConversationService;
  /** Optional custom LiteLLM pricing service (no static rate table). */
  pricing?: LiteLlmPricingService;
  /** Optional custom LiveTelemetryCollector instance. */
  liveTelemetry?: LiveTelemetryCollector;
  /** Optional custom UsageCollector instance. */
  usageCollector?: UsageCollector;
  /** Optional custom LimitsCollector instance. */
  limitsCollector?: LimitsCollector;
  /** Optional swappable local git driver (defaults to `CliGitDriver`). */
  gitDriver?: LocalGitDriver;
  /** Optional custom ForgeRegistry (defaults to GitHub + GitLab + Forgejo). */
  forge?: ForgeRegistry;
  /** Optional custom IssueTrackerRegistry. */
  issues?: IssueTrackerRegistry;
  /** Optional custom worktree root directory (useful for tests). */
  worktreeRoot?: string;
  /** Optional custom BackendService instance. */
  backend?: BackendService;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Timeout (ms) for server-initiated RPC calls to `__pty-host` (defaults to 10_000). */
  hostRpcTimeoutMs?: number;
  /** Enable background agent-native SSE watchers (e.g. OpenCode SSE, defaults to `false`). */
  enableDaemonWatchers?: boolean;
}

class RpcFailure extends Error {
  readonly code: RpcErrorCode;
  readonly data?: unknown;

  constructor(code: RpcErrorCode, message: string, data?: unknown) {
    super(message);
    this.name = "RpcFailure";
    this.code = code;
    this.data = data;
  }
}

interface ConnectionState {
  id: string;
  authenticated: boolean;
  clientKind?: RpcClientKind;
  clientId?: string;
  buffer: string;
  pendingWrites: Buffer[];
  subscriptions: Set<string>;
  attachedPtys: Set<PtyId>;
}

interface ActivePtyEntry {
  ptyId: PtyId;
  threadId: ThreadId;
  pid: number;
  pgid: number;
  attachments: Set<Socket<ConnectionState>>;
}

interface PendingHostCall {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists even if owned by another user.
    return code === "EPERM";
  }
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function atomicWriteFile(filePath: string, content: string, mode: number): void {
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmpPath, content, { mode });
  chmodSync(tmpPath, mode);
  renameSync(tmpPath, filePath);
}

function defaultSpacesDir(): string {
  const envDir = process.env.SPACES_DIR?.trim();
  if (envDir) {
    return envDir;
  }
  return path.join(os.homedir(), SPACES_CONFIG_DIR_NAME);
}

function splitResumeTargetArgv(target: string): string[] {
  return target
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0);
}

/**
 * Minimal TypeScript `spacesd` control-plane daemon:
 * - Unified SQLite WAL store (`~/.spaces/spaces.db`, mode `0600`)
 * - Per-thread serial actors (`ThreadActorRegistry`)
 * - Fenced ownership lease FSM (`LeaseMachine`)
 * - Verified OSC 7577 resume hints + per-pane HMAC-SHA256 tokens
 * - UDS NDJSON-RPC 2.0 server (`~/.spaces/daemon.sock`, mode `0600`)
 */
export class SpacesDaemon {
  readonly spacesDir: string;
  readonly dbPath: string;
  readonly socketPath: string;
  readonly endpointPath: string;
  readonly bootId: BootId;
  readonly token: string;
  readonly startedAtMs: number;

  private readonly now: () => number;
  private readonly store: SpacesStore;
  private readonly plugins: HarnessPluginRegistry;
  private readonly conversations: ConversationService;
  private readonly pricing: LiteLlmPricingService;
  private readonly liveTelemetry: LiveTelemetryCollector;
  private readonly usageCollector: UsageCollector;
  private readonly limitsCollector: LimitsCollector;
  private readonly gitDriver: LocalGitDriver;
  private readonly gitCollector: GitCollector;
  private readonly worktrees: WorktreeManager;
  private readonly forge: ForgeRegistry;
  private readonly issues: IssueTrackerRegistry;
  private readonly backend: BackendService;
  private readonly actors: ThreadActorRegistry;
  private readonly eventBus: EventBus;
  private readonly hooks: HookIngestor;
  private readonly leaseMachine: LeaseMachine;
  private readonly connections = new Map<Socket<ConnectionState>, ConnectionState>();
  private readonly activePtys = new Map<PtyId, ActivePtyEntry>();
  private readonly headlessSessions = new Map<ThreadId, HeadlessSession>();
  private readonly deltaCursors = new Map<ThreadId, DeltaCursor>();
  private readonly pendingHostCalls = new Map<string, PendingHostCall>();
  private readonly paneOptionQueues = new Map<string, Promise<void>>();
  private readonly hostRpcTimeoutMs: number;
  private readonly opencodeSse: OpenCodeSseManager | null;
  private ptyHostSocket: Socket<ConnectionState> | null = null;
  private nextHostRpcSeq = 1;
  private listener: UnixSocketListener<ConnectionState> | null = null;
  private stopped = false;

  constructor(options: SpacesDaemonOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.hostRpcTimeoutMs = options.hostRpcTimeoutMs ?? 10_000;
    this.spacesDir = options.spacesDir ?? defaultSpacesDir();
    this.dbPath = options.dbPath ?? path.join(this.spacesDir, "spaces.db");
    this.socketPath = options.socketPath ?? path.join(this.spacesDir, "daemon.sock");
    this.endpointPath = path.join(this.spacesDir, "daemon.endpoint.json");
    this.bootId = options.bootId ?? `boot_${randomUUID()}`;
    this.token = options.token ?? randomBytes(16).toString("hex");
    this.startedAtMs = this.now();

    if (this.token.includes("\r") || this.token.includes("\n")) {
      throw new Error("Daemon auth token must not contain newlines");
    }

    mkdirSync(this.spacesDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.spacesDir, 0o700);
    } catch {
      // Best-effort on filesystems that ignore chmod.
    }

    this.store = new SpacesStore(this.dbPath, { now: this.now });
    this.plugins =
      options.plugins ?? createDefaultPluginRegistry({ spacesDir: this.spacesDir });
    this.conversations =
      options.conversations ??
      new ConversationService({
        registry: this.plugins,
        store: this.store,
        spacesDir: this.spacesDir,
        now: this.now,
      });
    this.pricing =
      options.pricing ??
      new LiteLlmPricingService({
        spacesDir: this.spacesDir,
        nowFn: this.now,
      });
    this.liveTelemetry =
      options.liveTelemetry ??
      new LiveTelemetryCollector({
        registry: this.plugins,
        rateLookup: this.pricing,
        resolvePanePid: (paneId) => this.resolveActivePaneThread(paneId)?.ptyPid ?? null,
        nowFn: this.now,
      });
    this.usageCollector =
      options.usageCollector ??
      new UsageCollector({
        registry: this.plugins,
        store: this.store,
        estimator: this.pricing,
        ensureRates: async () => {
          await this.pricing.load().catch(() => {});
        },
        spacesDir: this.spacesDir,
        now: this.now,
      });
    this.limitsCollector =
      options.limitsCollector ??
      new LimitsCollector({
        registry: this.plugins,
        spacesDir: this.spacesDir,
        now: this.now,
      });
    this.gitDriver = options.gitDriver ?? new CliGitDriver();
    this.forge = options.forge ?? createDefaultForgeRegistry();
    this.issues = options.issues ?? new IssueTrackerRegistry();
    this.gitCollector = new GitCollector({
      driver: this.gitDriver,
      now: this.now,
      forgeLookup: async (cwd, branch) => {
        const remoteUrl = await this.gitDriver.getRemoteUrl(cwd);
        if (!remoteUrl) {
          return null;
        }
        const repo = await this.forge.resolveRepo(cwd, remoteUrl);
        if (!repo) {
          return null;
        }
        const provider = this.forge.get(repo.kind);
        if (!provider) {
          return null;
        }
        const cr = await provider.getChangeRequestForBranch({
          cwd,
          repo,
          branch,
        });
        if (!cr) {
          return null;
        }
        return {
          pr: {
            number: cr.number,
            title: cr.title,
            state: cr.state,
            is_draft: cr.is_draft,
            url: cr.url,
          },
          checks: aggregateCheckRuns(cr.checks) ?? null,
        };
      },
    });
    this.worktrees = new WorktreeManager({
      store: this.store,
      driver: this.gitDriver,
      worktreeRoot: options.worktreeRoot,
      now: this.now,
    });
    this.backend =
      options.backend ??
      new BackendService(options.driver ?? new TmuxDriver(), this.store, {
        selfPath: process.env.SPACES_BIN?.trim() || undefined,
        spacesDir: this.spacesDir,
        plugins: this.plugins,
        resumePolicy: this.plugins.asResumePolicy(),
        worktrees: this.worktrees,
        gitCollector: this.gitCollector,
        resolveActivePaneThread: (paneId) => this.resolveActivePaneThread(paneId),
        resolveTitles: (queries, opts) => this.conversations.resolveTitles(queries, opts),
        now: this.now,
      });
    this.actors = new ThreadActorRegistry();

    const eventAdapter: EventStoreAdapter = {
      nextSeq: (bootId) => this.store.nextSeq(bootId),
      appendEvent: (envelope) => this.store.appendEvent(envelope),
      getEventBounds: (bootId) => {
        const bounds = this.store.getEventBounds(bootId);
        if (bounds.earliestSeq === null || bounds.latestSeq === null) {
          return null;
        }
        return { earliestSeq: bounds.earliestSeq, latestSeq: bounds.latestSeq };
      },
      listEventsAfter: (bootId, afterSeq, limit, filter) =>
        this.store.listEventsAfter(bootId, afterSeq, limit, filter),
      trimEvents: (bootId, maxRows) => {
        this.store.trimEvents(bootId, maxRows);
      },
    };

    this.eventBus = new EventBus(eventAdapter, {
      bootId: this.bootId,
      maxEvents: options.maxEvents,
      now: this.now,
    });
    this.hooks = new HookIngestor(this.store, this.eventBus, { now: this.now });

    const leaseAdapter: LeaseStoreAdapter = {
      getLease: (threadId) => this.store.getLease(threadId),
      commitLeaseTransition: (lease: Lease, transition: LeaseTransition) => {
        this.store.applyLeaseTransition(lease, transition);
        this.eventBus.publish({
          threadId: lease.thread_id,
          epoch: lease.epoch,
          tsMs: transition.ts_ms,
          payload: {
            type: "lease_changed",
            lease,
            transition,
          },
        });
      },
      refreshLease: (lease: Lease) => {
        this.store.upsertLease(lease);
      },
    };

    const combinedLeaseHooks: LeaseHooks = {
      onDrain: async (lease, reason) => {
        await options.leaseHooks?.onDrain?.(lease, reason);
      },
      onCancel: async (lease, reason) => {
        const hs = this.headlessSessions.get(lease.thread_id);
        if (hs && hs.isRunning()) {
          await hs.cancel(reason).catch(() => {});
        }
        await options.leaseHooks?.onCancel?.(lease, reason);
      },
      onStopAndFlush: async (lease, reason) => {
        await this.handleStopAndFlush(lease.thread_id);
        await options.leaseHooks?.onStopAndFlush?.(lease, reason);
      },
    };

    this.leaseMachine = new LeaseMachine(leaseAdapter, {
      hooks: combinedLeaseHooks,
      now: this.now,
    });

    this.opencodeSse = options.enableDaemonWatchers
      ? new OpenCodeSseManager({
          listTargets: () => this.listOpenCodeWatchTargets(),
          onEmit: async (hookParams) => {
            await this.ingestHookAndProject(hookParams);
          },
          now: this.now,
        })
      : null;
  }

  getStore(): SpacesStore {
    return this.store;
  }

  getPlugins(): HarnessPluginRegistry {
    return this.plugins;
  }

  getConversations(): ConversationService {
    return this.conversations;
  }

  getPricing(): LiteLlmPricingService {
    return this.pricing;
  }

  getLiveTelemetry(): LiveTelemetryCollector {
    return this.liveTelemetry;
  }

  getUsageCollector(): UsageCollector {
    return this.usageCollector;
  }

  getLimitsCollector(): LimitsCollector {
    return this.limitsCollector;
  }

  getGitDriver(): LocalGitDriver {
    return this.gitDriver;
  }

  getGitCollector(): GitCollector {
    return this.gitCollector;
  }

  getWorktrees(): WorktreeManager {
    return this.worktrees;
  }

  getForgeRegistry(): ForgeRegistry {
    return this.forge;
  }

  getIssueTrackerRegistry(): IssueTrackerRegistry {
    return this.issues;
  }

  getHookIngestor(): HookIngestor {
    return this.hooks;
  }

  getBackend(): BackendService {
    return this.backend;
  }

  getActors(): ThreadActorRegistry {
    return this.actors;
  }

  getEventBus(): EventBus {
    return this.eventBus;
  }

  getLeaseMachine(): LeaseMachine {
    return this.leaseMachine;
  }

  /**
   * Issues and persists a fresh 256-bit HMAC-SHA256 secret for a pane/PTY.
   */
  issuePaneHmacToken(paneId: string, threadId?: string): string {
    const secret = generatePaneSecret();
    this.store.upsertPaneToken(paneId, secret, threadId, this.now());
    return secret;
  }

  /**
   * Verifies an OSC 7577 resume hint's per-pane HMAC-SHA256 signature and
   * validates its resume command before persisting it into `verified_resume_hints`.
   */
  verifyAndStoreOscResumeHint(
    paneId: string,
    hint: OscResumeHint,
  ): { ok: true; record: VerifiedResumeHintRecord } | { ok: false; reason: string } {
    const tokenRecord = this.store.getPaneToken(paneId);
    if (!tokenRecord || tokenRecord.revoked_at_ms !== undefined) {
      return { ok: false, reason: "missing or revoked pane HMAC token" };
    }
    if (!verifyOscResumeHint(tokenRecord.secret_hex, paneId, hint)) {
      return { ok: false, reason: "invalid OSC 7577 HMAC signature" };
    }

    let validatedArgv: string[] | undefined;
    if (hint.resume_target && hint.resume_target.trim().length > 0) {
      const argv = splitResumeTargetArgv(hint.resume_target);
      const checked = validateResumeCommand({
        agent: hint.agent || undefined,
        argv,
      });
      if (!checked.ok) {
        return { ok: false, reason: `unsafe resume command: ${checked.reason}` };
      }
      validatedArgv = checked.argv;
    }

    const nowMs = this.now();
    const resolvedThreadId =
      hint.thread_id ?? tokenRecord.thread_id ?? this.activePtys.get(paneId)?.threadId;
    const thread = resolvedThreadId ? this.store.getThread(resolvedThreadId) : null;
    const tmuxPaneId = (thread?.pane_id ?? "").trim();
    const primaryPaneId = tmuxPaneId !== "" ? tmuxPaneId : paneId;

    const record = this.store.upsertVerifiedResumeHint({
      pane_id: primaryPaneId,
      thread_id: resolvedThreadId,
      agent: hint.agent,
      session_id: hint.session_id,
      profile: hint.profile,
      cwd: hint.cwd,
      resume_target: hint.resume_target,
      resume_cmd: validatedArgv,
      signature_hex: hint.signature!,
      verified_at_ms: nowMs,
      updated_at_ms: nowMs,
    });
    if (tmuxPaneId !== "" && tmuxPaneId !== paneId) {
      this.store.upsertVerifiedResumeHint({
        pane_id: paneId,
        thread_id: resolvedThreadId,
        agent: hint.agent,
        session_id: hint.session_id,
        profile: hint.profile,
        cwd: hint.cwd,
        resume_target: hint.resume_target,
        resume_cmd: validatedArgv,
        signature_hex: hint.signature!,
        verified_at_ms: nowMs,
        updated_at_ms: nowMs,
      });
    }

    this.eventBus.publish({
      threadId: record.thread_id,
      tsMs: nowMs,
      payload: {
        type: "osc_resume_hint_received",
        pane_id: paneId,
        pty_id: paneId,
        hint,
      },
    });

    if (record.thread_id) {
      const existingThread = this.store.getThread(record.thread_id);
      if (existingThread) {
        const updatedThread = this.store.updateThread(record.thread_id, {
          ...(record.session_id ? { vendor_session_id: record.session_id } : {}),
          ...(record.profile ? { profile: record.profile } : {}),
          updated_at_ms: nowMs,
        });
        if (updatedThread) {
          this.eventBus.publish({
            threadId: updatedThread.id,
            epoch: updatedThread.epoch,
            tsMs: nowMs,
            payload: { type: "thread_updated", thread: updatedThread },
          });
        }
      }
    }

    return { ok: true, record };
  }

  /**
   * Starts listening on the Unix domain socket (`daemon.sock`, mode `0600`) and
   * atomically publishes `daemon.endpoint.json` (`0600`).
   *
   * Refuses to unlink an existing socket if the recorded endpoint PID is still alive.
   */
  start(): DaemonEndpointMetadata {
    if (this.listener) {
      return this.endpointMetadata();
    }
    this.stopped = false;
    this.checkAndCleanStaleSocket();

    const daemon = this;
    this.listener = Bun.listen<ConnectionState>({
      unix: this.socketPath,
      socket: {
        open(socket) {
          const state: ConnectionState = {
            id: `conn_${randomUUID()}`,
            authenticated: false,
            buffer: "",
            pendingWrites: [],
            subscriptions: new Set(),
            attachedPtys: new Set(),
          };
          socket.data = state;
          daemon.connections.set(socket, state);
        },
        data(socket, chunk) {
          daemon.onSocketData(socket, chunk);
        },
        drain(socket) {
          daemon.flushWrites(socket);
        },
        close(socket) {
          daemon.onSocketClose(socket);
        },
        error(socket) {
          daemon.onSocketClose(socket);
        },
      },
    });

    try {
      chmodSync(this.socketPath, 0o600);
    } catch {
      // Best-effort on filesystems that ignore socket chmod.
    }

    const endpoint = this.endpointMetadata();
    atomicWriteFile(this.endpointPath, JSON.stringify(endpoint, null, 2) + "\n", 0o600);
    this.opencodeSse?.start();
    return endpoint;
  }

  /**
   * Gracefully shuts down the UDS listener, drains all per-thread actors,
   * checkpoints SQLite WAL (`TRUNCATE`), closes the DB, and removes socket/endpoint files.
   */
  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.opencodeSse?.stop();

    this.ptyHostSocket = null;
    this.rejectPendingHostCalls("spacesd stopping");
    this.activePtys.clear();

    const activeHeadless = Array.from(this.headlessSessions.values());
    this.headlessSessions.clear();
    this.deltaCursors.clear();
    await Promise.allSettled(activeHeadless.map((session) => session.stopAndFlush()));

    for (const [socket, state] of this.connections.entries()) {
      for (const subId of state.subscriptions) {
        this.eventBus.unsubscribe(subId);
      }
      state.subscriptions.clear();
      state.attachedPtys.clear();
      try {
        socket.end();
      } catch {
        // Ignore already-closed sockets.
      }
    }
    this.connections.clear();

    if (this.listener) {
      this.listener.stop(true);
      this.listener = null;
    }

    await this.actors.drainAll();
    this.store.close(true);

    safeUnlink(this.socketPath);
    safeUnlink(this.endpointPath);
  }

  private endpointMetadata(): DaemonEndpointMetadata {
    return {
      version: PROTOCOL_VERSION,
      protocol: "ndjson-rpc/uds",
      pid: process.pid,
      uid: typeof process.getuid === "function" ? process.getuid() : 0,
      socket: this.socketPath,
      token: this.token,
      boot_id: this.bootId,
      started_ms: this.startedAtMs,
    };
  }

  private checkAndCleanStaleSocket(): void {
    if (existsSync(this.endpointPath)) {
      try {
        const raw = readFileSync(this.endpointPath, "utf8");
        const parsed = JSON.parse(raw) as Partial<DaemonEndpointMetadata>;
        if (typeof parsed.pid === "number" && parsed.pid !== process.pid && isProcessAlive(parsed.pid)) {
          throw new Error(
            `spacesd is already running with pid ${parsed.pid} on ${parsed.socket ?? this.socketPath}`,
          );
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("spacesd is already running")) {
          throw err;
        }
        // Malformed stale endpoint file; safe to replace.
      }
    }

    safeUnlink(this.socketPath);
    safeUnlink(this.endpointPath);
  }

  private onSocketClose(socket: Socket<ConnectionState>): void {
    const state = this.connections.get(socket);
    if (!state) {
      return;
    }
    if (this.ptyHostSocket === socket) {
      this.ptyHostSocket = null;
      this.rejectPendingHostCalls("pty_host disconnected");
    }
    for (const ptyId of state.attachedPtys) {
      const entry = this.activePtys.get(ptyId);
      if (!entry) {
        continue;
      }
      entry.attachments.delete(socket);
      if (entry.attachments.size === 0 && this.ptyHostSocket) {
        void this.callPtyHost(RPC_METHODS.PTY_DETACH, {
          pty_id: ptyId,
        } satisfies PtyDetachParams).catch(() => {
          // Best-effort detach when the last attached client disconnects.
        });
      }
    }
    state.attachedPtys.clear();
    for (const subId of state.subscriptions) {
      this.eventBus.unsubscribe(subId);
    }
    state.subscriptions.clear();
    this.connections.delete(socket);
  }

  private onSocketData(socket: Socket<ConnectionState>, chunk: Buffer | Uint8Array): void {
    const state = this.connections.get(socket);
    if (!state) {
      return;
    }
    state.buffer += Buffer.from(chunk).toString("utf8");

    if (Buffer.byteLength(state.buffer, "utf8") > MAX_RPC_FRAME_BYTES) {
      this.sendError(socket, 0, RPC_INVALID_REQUEST, "RPC frame exceeds 1 MiB limit");
      state.buffer = "";
      socket.end();
      return;
    }

    let newlineIdx = state.buffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const line = state.buffer.slice(0, newlineIdx).trim();
      state.buffer = state.buffer.slice(newlineIdx + 1);
      if (line.length > 0) {
        void this.handleLine(socket, state, line);
      }
      newlineIdx = state.buffer.indexOf("\n");
    }
  }

  private async handleLine(
    socket: Socket<ConnectionState>,
    state: ConnectionState,
    line: string,
  ): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.sendError(socket, 0, RPC_PARSE_ERROR, "Invalid JSON");
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.sendError(socket, 0, RPC_INVALID_REQUEST, "JSON-RPC frame must be an object");
      return;
    }

    const raw = parsed as Record<string, unknown>;
    if (raw.jsonrpc === "2.0" && !("method" in raw) && "id" in raw && raw.id !== undefined) {
      this.handleResponseFrame(socket, raw as Partial<RpcResponse>);
      return;
    }

    const frame = parsed as Partial<RpcRequest & RpcNotification>;
    if (frame.jsonrpc !== "2.0" || typeof frame.method !== "string") {
      this.sendError(
        socket,
        frame.id ?? 0,
        RPC_INVALID_REQUEST,
        "Expected JSON-RPC 2.0 request or notification",
      );
      return;
    }

    const isNotification = frame.id === undefined;

    try {
      const result = await this.dispatch(socket, state, frame.method, frame.params);
      if (!isNotification) {
        this.sendResult(socket, frame.id as RpcId, result);
      }
    } catch (err) {
      if (isNotification) {
        return;
      }
      if (err instanceof RpcFailure || err instanceof LeaseError) {
        this.sendError(socket, frame.id as RpcId, err.code, err.message, err.data);
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.sendError(socket, frame.id as RpcId, RPC_INTERNAL_ERROR, message);
    }
  }

  private async dispatch(
    socket: Socket<ConnectionState>,
    state: ConnectionState,
    method: string,
    params: unknown,
  ): Promise<unknown> {
    if (method === RPC_METHODS.DAEMON_PING) {
      const res: DaemonPingResult = {
        ok: true,
        boot_id: this.bootId,
        ts_ms: this.now(),
      };
      return res;
    }

    if (method === RPC_METHODS.AUTH) {
      const p = requireObject<RpcAuthParams>(params, "rpc.auth params required");
      if (
        typeof p.token !== "string" ||
        p.token.includes("\r") ||
        p.token.includes("\n") ||
        !constantTimeEquals(p.token, this.token)
      ) {
        throw new RpcFailure(RPC_UNAUTHORIZED, "Invalid authentication token");
      }
      if (p.protocol_version !== PROTOCOL_VERSION) {
        throw new RpcFailure(
          RPC_INVALID_PARAMS,
          `Unsupported protocol_version ${String(p.protocol_version)}; expected ${PROTOCOL_VERSION}`,
        );
      }
      const clientId = p.client_id ?? state.id;
      state.authenticated = true;
      state.clientKind = p.client_kind;
      state.clientId = clientId;
      if (p.client_kind === "pty_host") {
        if (this.ptyHostSocket && this.ptyHostSocket !== socket) {
          this.rejectPendingHostCalls("pty_host connection replaced");
        }
        this.ptyHostSocket = socket;
      } else if (this.ptyHostSocket === socket) {
        this.ptyHostSocket = null;
        this.rejectPendingHostCalls("pty_host connection changed kind");
      }
      const bounds = this.store.getEventBounds(this.bootId);
      const res: RpcAuthResult = {
        ok: true,
        boot_id: this.bootId,
        protocol_version: PROTOCOL_VERSION,
        client_id: clientId,
        current_seq: bounds.latestSeq ?? 0,
      };
      return res;
    }

    if (!state.authenticated) {
      throw new RpcFailure(RPC_UNAUTHORIZED, "Connection is not authenticated; call rpc.auth first");
    }

    switch (method) {
      case RPC_METHODS.DAEMON_STATUS: {
        const nowMs = this.now();
        const bounds = this.store.getEventBounds(this.bootId);
        const activeThreads = this.store
          .listThreads()
          .filter((t) => t.state !== "closed" && t.state !== "failed").length;
        const res: DaemonStatusResult = {
          boot_id: this.bootId,
          protocol_version: PROTOCOL_VERSION,
          pid: process.pid,
          started_at_ms: this.startedAtMs,
          uptime_ms: Math.max(0, nowMs - this.startedAtMs),
          current_seq: bounds.latestSeq ?? 0,
          active_threads: activeThreads,
          active_ptys: this.activePtys.size,
          connected_clients: this.connections.size,
        };
        return res;
      }

      case RPC_METHODS.THREAD_SPAWN: {
        const p = requireObject<ThreadSpawnParams>(params, "thread.spawn params required");
        if (!p.agent || !p.cwd) {
          throw new RpcFailure(RPC_INVALID_PARAMS, "thread.spawn requires agent and cwd");
        }
        const nowMs = this.now();
        const threadId = `thr_${randomUUID()}`;
        const thread: Thread = {
          id: threadId,
          ...(p.space ? { space: p.space } : {}),
          ...(p.window_id ? { window_id: p.window_id } : {}),
          ...(p.pane_id ? { pane_id: p.pane_id } : {}),
          agent: p.agent,
          ...(p.profile ? { profile: p.profile } : {}),
          driver: p.driver ?? "native_pty",
          kind: p.kind ?? "interactive",
          state: "created",
          cwd: p.cwd,
          canonical_cwd: path.resolve(p.cwd),
          ...(p.worktree_path ? { worktree_path: p.worktree_path } : {}),
          ...(p.vendor_session_id ? { vendor_session_id: p.vendor_session_id } : {}),
          ...(p.title ? { title: p.title } : {}),
          ...(p.model ? { model: p.model } : {}),
          epoch: 0,
          created_at_ms: nowMs,
          updated_at_ms: nowMs,
        };
        const initialLease: Lease = {
          id: `lease_${randomUUID()}`,
          thread_id: threadId,
          epoch: 0,
          state: "unowned",
          updated_at_ms: nowMs,
        };
        this.store.transaction(() => {
          this.store.createThread(thread);
          this.store.upsertLease(initialLease);
        });
        this.eventBus.publish({
          threadId,
          epoch: 0,
          tsMs: nowMs,
          payload: { type: "thread_updated", thread },
        });
        const res: ThreadSpawnResult = { thread };
        return res;
      }

      case RPC_METHODS.THREAD_LIST: {
        const p = (params ?? {}) as ThreadListParams;
        const threads = this.store.listThreads(p);
        const res: ThreadListResult = { threads };
        return res;
      }

      case RPC_METHODS.THREAD_GET: {
        const p = requireObject<ThreadGetParams>(params, "thread.get params required");
        const thread = this.store.getThread(p.thread_id);
        if (!thread) {
          throw new RpcFailure(RPC_NOT_FOUND, `Thread not found: ${p.thread_id}`);
        }
        return { thread };
      }

      case RPC_METHODS.THREAD_CLOSE: {
        const p = requireObject<ThreadCloseParams>(params, "thread.close params required");
        return this.actors.enqueue(p.thread_id, async () => {
          const thread = this.store.getThread(p.thread_id);
          if (!thread) {
            throw new RpcFailure(RPC_NOT_FOUND, `Thread not found: ${p.thread_id}`);
          }
          const lease = this.store.getLease(p.thread_id);
          if (lease && lease.state !== "unowned") {
            await this.leaseMachine.cancel({
              threadId: p.thread_id,
              expectedEpoch: p.epoch,
              reason: "cancel",
            });
          }
          if (thread.pty_id && this.activePtys.has(thread.pty_id) && this.ptyHostSocket) {
            void this.callPtyHost(RPC_METHODS.PTY_KILL, {
              pty_id: thread.pty_id,
            } satisfies PtyKillParams).catch(() => {
              // Best-effort kill on thread close.
            });
          }
          const updated = this.store.updateThread(p.thread_id, {
            state: "closed",
            active_turn_id: null,
            updated_at_ms: this.now(),
          });
          if (updated) {
            this.eventBus.publish({
              threadId: updated.id,
              epoch: updated.epoch,
              tsMs: updated.updated_at_ms,
              payload: { type: "thread_updated", thread: updated },
            });
          }
          return { ok: true, thread: updated };
        });
      }

      case RPC_METHODS.TURN_SEND: {
        const p = requireObject<TurnSendParams>(params, "turn.send params required");
        if (!p.thread_id || typeof p.epoch !== "number" || typeof p.prompt !== "string") {
          throw new RpcFailure(RPC_INVALID_PARAMS, "turn.send requires thread_id, epoch, and prompt");
        }
        return this.actors.enqueue(p.thread_id, () => {
          const thread = this.store.getThread(p.thread_id);
          if (!thread) {
            throw new RpcFailure(RPC_NOT_FOUND, `Thread not found: ${p.thread_id}`);
          }
          this.leaseMachine.assertFenced(p.thread_id, p.epoch);
          const nowMs = this.now();
          const turn: Turn = {
            id: `turn_${randomUUID()}`,
            thread_id: p.thread_id,
            epoch: p.epoch,
            origin: p.origin,
            state: "running",
            prompt: p.prompt,
            ...(p.model ? { model: p.model } : {}),
            started_at_ms: nowMs,
          };
          this.store.transaction(() => {
            this.store.createTurn(turn);
            this.store.updateThread(p.thread_id, {
              state: "active",
              active_turn_id: turn.id,
              updated_at_ms: nowMs,
            });
          });
          this.eventBus.publish({
            threadId: p.thread_id,
            epoch: p.epoch,
            tsMs: nowMs,
            payload: { type: "turn_updated", turn },
          });

          if (thread.driver !== "native_pty") {
            const plugin = this.plugins.get(thread.agent);
            if (plugin) {
              this.dispatchHeadlessTurn(thread, turn, plugin);
            }
          }

          const res: TurnSendResult = { turn };
          return res;
        });
      }

      case RPC_METHODS.TURN_CANCEL: {
        const p = requireObject<TurnCancelParams>(params, "turn.cancel params required");
        return this.actors.enqueue(p.thread_id, async () => {
          const turn = this.store.getTurn(p.turn_id);
          if (!turn || turn.thread_id !== p.thread_id) {
            throw new RpcFailure(RPC_NOT_FOUND, `Turn not found: ${p.turn_id}`);
          }
          if (p.epoch !== undefined) {
            this.leaseMachine.assertFenced(p.thread_id, p.epoch);
          }
          const hs = this.headlessSessions.get(p.thread_id);
          if (hs && hs.isRunning()) {
            await hs.cancel("turn.cancel").catch(() => {});
          }
          const nowMs = this.now();
          const updated = this.store.updateTurn(p.turn_id, {
            state: "cancelled",
            ended_at_ms: nowMs,
          });
          this.store.updateThread(p.thread_id, {
            active_turn_id: null,
            state: "idle",
            updated_at_ms: nowMs,
          });
          if (updated) {
            this.eventBus.publish({
              threadId: p.thread_id,
              epoch: updated.epoch,
              tsMs: nowMs,
              payload: { type: "turn_updated", turn: updated },
            });
          }
          return { turn: updated };
        });
      }

      case RPC_METHODS.LEASE_CLAIM: {
        const p = requireObject<LeaseClaimParams>(params, "lease.claim params required");
        return this.actors.enqueue(p.thread_id, async () => {
          this.requireThread(p.thread_id);
          const result = await this.leaseMachine.claim({
            threadId: p.thread_id,
            owner: p.owner,
            expectedEpoch: p.expected_epoch,
            ttlMs: p.ttl_ms,
            reason: p.reason,
          });
          const res: LeaseResult = {
            lease: result.lease,
            ...(result.transitions.length > 0
              ? { transition: result.transitions[result.transitions.length - 1] }
              : {}),
          };
          return res;
        });
      }

      case RPC_METHODS.LEASE_YIELD: {
        const p = requireObject<LeaseYieldParams>(params, "lease.yield params required");
        return this.actors.enqueue(p.thread_id, async () => {
          this.requireThread(p.thread_id);
          const result = await this.leaseMachine.yield({
            threadId: p.thread_id,
            owner: p.owner,
            epoch: p.epoch,
            reason: p.reason,
          });
          const res: LeaseResult = {
            lease: result.lease,
            ...(result.transitions.length > 0
              ? { transition: result.transitions[result.transitions.length - 1] }
              : {}),
          };
          return res;
        });
      }

      case RPC_METHODS.LEASE_HANDOFF: {
        const p = requireObject<LeaseHandoffParams>(params, "lease.handoff params required");
        return this.actors.enqueue(p.thread_id, async () => {
          this.requireThread(p.thread_id);
          const result = await this.leaseMachine.handoff({
            threadId: p.thread_id,
            targetOwner: p.to_owner,
            expectedEpoch: p.from_epoch,
            force: p.cancel_active_turn ?? false,
            reason: p.reason,
            ttlMs: p.ttl_ms,
          });
          const res: LeaseResult = {
            lease: result.lease,
            ...(result.transitions.length > 0
              ? { transition: result.transitions[result.transitions.length - 1] }
              : {}),
          };
          return res;
        });
      }

      case RPC_METHODS.LEASE_STATUS: {
        const p = requireObject<LeaseStatusParams>(params, "lease.status params required");
        const lease = this.store.getLease(p.thread_id);
        if (!lease) {
          throw new RpcFailure(RPC_NOT_FOUND, `Lease not found for thread: ${p.thread_id}`);
        }
        const res: LeaseResult = { lease };
        return res;
      }

      case RPC_METHODS.MAILBOX_SEND: {
        const p = requireObject<MailboxSendParams>(params, "mailbox.send params required");
        return this.actors.enqueue(p.thread_id, () => {
          this.requireThread(p.thread_id);
          const nowMs = this.now();
          const msg: MailboxMessage = {
            id: `msg_${randomUUID()}`,
            thread_id: p.thread_id,
            from: p.from,
            kind: p.kind,
            priority: p.priority,
            status: "pending",
            ...(p.dedup_key ? { dedup_key: p.dedup_key } : {}),
            ...(p.correlation_id ? { correlation_id: p.correlation_id } : {}),
            payload: p.payload,
            created_at_ms: nowMs,
            ...(p.expires_at_ms !== undefined ? { expires_at_ms: p.expires_at_ms } : {}),
          };
          const stored = this.store.enqueueMailbox(msg);
          const deduplicated = stored.id !== msg.id;
          if (!deduplicated) {
            this.eventBus.publish({
              threadId: stored.thread_id,
              tsMs: nowMs,
              payload: { type: "mailbox_enqueued", message: stored },
            });
          }
          const res: MailboxSendResult = { message: stored, deduplicated };
          return res;
        });
      }

      case RPC_METHODS.MAILBOX_LIST: {
        const p = requireObject<MailboxListParams>(params, "mailbox.list params required");
        const messages = this.store.listMailbox(p.thread_id, p.status, p.limit);
        const res: MailboxListResult = { messages };
        return res;
      }

      case RPC_METHODS.MAILBOX_ACK: {
        const p = requireObject<MailboxAckParams>(params, "mailbox.ack params required");
        return this.actors.enqueue(p.thread_id, () => {
          const status = p.status ?? "acknowledged";
          const updated = this.store.ackMailbox(p.message_id, status, this.now());
          if (!updated) {
            throw new RpcFailure(RPC_NOT_FOUND, `Mailbox message not found: ${p.message_id}`);
          }
          this.eventBus.publish({
            threadId: updated.thread_id,
            tsMs: this.now(),
            payload: {
              type: "mailbox_updated",
              message_id: updated.id,
              status: updated.status,
            },
          });
          return { message: updated };
        });
      }

      case RPC_METHODS.EVENT_SUBSCRIBE: {
        const p = requireObject<EventSubscribeParams>(params, "event.subscribe params required");
        const sub = this.eventBus.subscribe(p.filter, (notification: EventPushNotification) => {
          this.sendNotification(socket, RPC_METHODS.EVENT_PUSH, notification);
        });
        state.subscriptions.add(sub.subscriptionId);

        // Schedule replay / gap-reload notifications right after the subscribe response.
        queueMicrotask(() => {
          if (!this.connections.has(socket) || !state.subscriptions.has(sub.subscriptionId)) {
            return;
          }
          if (sub.gapReload) {
            this.sendNotification(socket, RPC_METHODS.EVENT_PUSH, {
              subscription_id: sub.subscriptionId,
              event: sub.gapReload,
            } satisfies EventPushNotification);
          }
          for (const ev of sub.replay) {
            this.sendNotification(socket, RPC_METHODS.EVENT_PUSH, {
              subscription_id: sub.subscriptionId,
              event: ev,
            } satisfies EventPushNotification);
          }
        });

        const res: EventSubscribeResult = {
          subscription_id: sub.subscriptionId,
          cursor: sub.cursor,
        };
        return res;
      }

      case RPC_METHODS.EVENT_UNSUBSCRIBE: {
        const p = requireObject<EventUnsubscribeParams>(
          params,
          "event.unsubscribe params required",
        );
        state.subscriptions.delete(p.subscription_id);
        const ok = this.eventBus.unsubscribe(p.subscription_id);
        return { ok };
      }

      case RPC_METHODS.EVENT_TAIL: {
        const p = requireObject<EventTailParams>(params, "event.tail params required");
        const tailed = this.eventBus.tail(p.filter, p.limit);
        const res: EventTailResult = {
          events: tailed.events,
          cursor: tailed.cursor,
          has_more: tailed.hasMore,
        };
        return res;
      }

      case RPC_METHODS.BACKEND_EXEC: {
        const p = requireObject<BackendExecParams>(params, "backend.exec params required");
        if (!p.verb || typeof p.verb !== "object") {
          throw new RpcFailure(RPC_INVALID_PARAMS, "backend.exec requires verb");
        }
        const result = await this.backend.execVerb(p.verb);
        const res: BackendExecResult = { result };
        return res;
      }

      case RPC_METHODS.BACKEND_SPACES_LIST: {
        const spaces = await this.backend.loadSpaces();
        const res: BackendSpacesListResult = { spaces };
        return res;
      }

      case RPC_METHODS.BACKEND_EXITED_LIST: {
        const exited = await this.backend.loadExited();
        const res: BackendExitedListResult = { exited };
        return res;
      }

      case RPC_METHODS.BACKEND_OUTCOMES_LIST: {
        const rawOutcomes = this.store.listOutcomes(this.now());
        const outcomes = await this.backend.enrichOutcomes(rawOutcomes);
        const res: BackendOutcomesListResult = { outcomes };
        return res;
      }

      case RPC_METHODS.BACKEND_HARNESSES_LIST: {
        const harnesses = this.backend.loadHarnesses();
        const res: BackendHarnessesListResult = { harnesses };
        return res;
      }

      case RPC_METHODS.BACKEND_SHARED_LIST: {
        const p = (params ?? {}) as BackendSharedListParams;
        const snapshot = loadShared({ dir: p.dir, mcpTargets: this.plugins.allMcpTargets() });
        const res: BackendSharedListResult = { snapshot };
        return res;
      }

      case RPC_METHODS.BACKEND_CONVERSATIONS_LIST: {
        const p = (params ?? {}) as BackendConversationsListParams;
        const snapshot = await this.conversations.list({
          refresh: Boolean(p.refresh),
          includeArchived: Boolean(p.include_archived),
        });
        const res: BackendConversationsListResult = { snapshot };
        return res;
      }

      case RPC_METHODS.BACKEND_CONVERSATIONS_SEARCH: {
        const p = requireObject<BackendConversationsSearchParams>(
          params,
          "backend.conversations.search params required",
        );
        const hits = await this.conversations.search(p.request);
        const res: BackendConversationsSearchResult = { hits };
        return res;
      }

      case RPC_METHODS.BACKEND_CONVERSATIONS_TITLES: {
        const p = (params ?? {}) as Partial<BackendConversationsTitlesParams>;
        const queries = Array.isArray(p.queries) ? p.queries : [];
        const titles = await this.conversations.resolveTitles(queries);
        const res: BackendConversationsTitlesResult = { titles };
        return res;
      }

      case RPC_METHODS.BACKEND_CONVERSATIONS_REINDEX: {
        const p = (params ?? {}) as Partial<BackendConversationsReindexParams>;
        const res: BackendConversationsReindexResult = await this.conversations.reindex({
          force: Boolean(p.force),
        });
        return res;
      }

      case RPC_METHODS.BACKEND_TELEMETRY_GET: {
        const p = (params ?? {}) as BackendTelemetryGetParams;
        await this.pricing.load().catch(() => {});
        const spaces = await this.backend.loadSpaces();
        const snapshot = await this.liveTelemetry.collect(spaces, { force: Boolean(p.force) });
        const res: BackendTelemetryGetResult = { snapshot };
        return res;
      }

      case RPC_METHODS.BACKEND_USAGE_GET: {
        const p = (params ?? {}) as BackendUsageGetParams;
        const report = await this.usageCollector.getReport({
          force: Boolean(p.force),
          ...(p.window_days !== undefined ? { windowDays: p.window_days } : {}),
        });
        const res: BackendUsageGetResult = { report };
        return res;
      }

      case RPC_METHODS.BACKEND_USAGE_LIMITS_GET: {
        const p = (params ?? {}) as BackendUsageLimitsGetParams;
        const snapshot = await this.limitsCollector.getLimits({ force: Boolean(p.force) });
        const res: BackendUsageLimitsGetResult = { snapshot };
        return res;
      }

      case RPC_METHODS.BACKEND_WORKTREES_LIST: {
        const p = (params ?? {}) as WorktreeListParams;
        const { worktrees } = await this.worktrees.list(p.dir ?? process.cwd());
        const res: BackendWorktreesListResult = { worktrees };
        return res;
      }

      case RPC_METHODS.BACKEND_STATUS_BAR_GET: {
        const p = (params ?? {}) as BackendStatusBarParams;
        const spaces = await this.backend.loadSpaces();
        if (!p.skip_autosave) {
          void this.backend.autosaveSpaces(false).catch(() => {});
        }
        const res: BackendStatusBarResult = computeStatusBar(spaces);
        return res;
      }

      case RPC_METHODS.BACKEND_HOOK_DETAIL_GET: {
        const p = requireObject<BackendHookDetailParams>(
          params,
          "backend.hook_detail.get params required",
        );
        const detail = this.hooks.getDetail(p.session, p.pane_num);
        const res: BackendHookDetailResult = detail ? { detail } : {};
        return res;
      }

      case RPC_METHODS.WORKTREE_LIST: {
        const p = (params ?? {}) as WorktreeListParams;
        const { worktrees } = await this.worktrees.list(p.dir ?? process.cwd());
        const res: BackendWorktreesListResult = { worktrees };
        return res;
      }

      case RPC_METHODS.WORKTREE_CONTEXT: {
        const p = requireObject<WorktreeContextParams>(params, "worktree.context params required");
        const context = await this.worktrees.getContext(p.dir);
        const res: WorktreeContextResult = context ? { context } : {};
        return res;
      }

      case RPC_METHODS.WORKTREE_SUGGEST_NAME: {
        const p = requireObject<WorktreeSuggestParams>(
          params,
          "worktree.suggest_name params required",
        );
        return this.worktrees.suggestForDir(p.dir, {
          explicit_name: p.naming.explicit_name,
          target_name: p.naming.target_name,
          target_kind: p.naming.target_kind,
          harness_app: p.naming.harness_app,
          harness_title: p.naming.harness_title,
          harness_prompt: p.naming.harness_prompt,
          seed: p.naming.seed,
        });
      }

      case RPC_METHODS.WORKTREE_CREATE: {
        const p = requireObject<WorktreeCreateParams>(params, "worktree.create params required");
        const req = p.request;
        return this.worktrees.create({
          repo_dir: req.folder,
          branch: req.branch_name || undefined,
          base_ref: req.base_branch || undefined,
          naming: {
            explicit_name: req.branch_name || undefined,
            target_name: req.tab_name || req.space_name || undefined,
            target_kind: req.tab_name ? "tab" : "space",
            harness_app: req.harness_app || undefined,
            harness_title: req.harness_title || undefined,
            harness_prompt: req.harness_prompt || undefined,
            seed: req.auto_seed || 0,
          },
          origin_space: req.session || req.space_name || undefined,
        });
      }

      case RPC_METHODS.WORKTREE_INSPECT_SAFETY: {
        const p = requireObject<WorktreeInspectSafetyParams>(
          params,
          "worktree.inspect_safety params required",
        );
        const safety = await this.worktrees.inspectSafety(p.path);
        const res: WorktreeInspectSafetyResult = { safety };
        return res;
      }

      case RPC_METHODS.WORKTREE_REMOVE: {
        const p = requireObject<WorktreeRemoveParams>(params, "worktree.remove params required");
        await this.worktrees.remove(p.path, {
          force: p.force,
          delete_branch: p.delete_branch,
          force_branch: p.force_branch,
        });
        return { ok: true };
      }

      case RPC_METHODS.WORKTREE_PRUNE: {
        const p = (params ?? {}) as WorktreePruneParams;
        return this.worktrees.prune({
          repo_dirs: p.repo_dirs,
          remove_orphaned_merged: p.remove_orphaned_merged,
          active_paths: p.active_paths,
        });
      }

      case RPC_METHODS.WORKTREE_RESOLVE: {
        const p = requireObject<WorktreeResolveParams>(params, "worktree.resolve params required");
        const resolved = await this.worktrees.resolveWorktreePath(p.dir, p.name_or_path);
        const res: WorktreeResolveResult = resolved ? { path: resolved } : {};
        return res;
      }

      case RPC_METHODS.GIT_STATUS: {
        const p = requireObject<GitStatusParams>(params, "git.status params required");
        const map = await this.gitCollector.fetchGit([p.cwd], p.force);
        const git = map.get(p.cwd) ?? this.gitCollector.getCached(p.cwd) ?? undefined;
        const res: GitStatusResult = git ? { git } : {};
        return res;
      }

      case RPC_METHODS.GIT_DIFF: {
        const p = requireObject<GitDiffParams>(params, "git.diff params required");
        const rawRes = await this.gitDriver.getDiffRaw(p.cwd, {
          scope: p.scope,
          baseRef: p.base_ref,
          headRef: p.head_ref,
          paths: p.paths,
          contextLines: p.context_lines,
        });
        const diff = parseUnifiedDiff(rawRes.raw, {
          scope: p.scope,
          baseRef: rawRes.baseRef ?? p.base_ref,
          headRef: rawRes.headRef ?? p.head_ref,
          maxBytes: p.max_bytes,
        });
        const res: GitDiffResult = { diff };
        return res;
      }

      case RPC_METHODS.GIT_BRANCHES: {
        const p = requireObject<GitBranchesParams>(params, "git.branches params required");
        const branches = await this.gitDriver.listBranches(p.cwd);
        const res: GitBranchesResult = { branches };
        return res;
      }

      case RPC_METHODS.FORGE_STATUS: {
        const p = requireObject<ForgeStatusParams>(params, "forge.status params required");
        const remoteUrl = await this.gitDriver.getRemoteUrl(p.cwd);
        if (!remoteUrl) {
          const res: ForgeStatusResult = {};
          return res;
        }
        const repo = await this.forge.resolveRepo(p.cwd, remoteUrl);
        if (!repo) {
          const res: ForgeStatusResult = {};
          return res;
        }
        const provider = this.forge.get(repo.kind);
        let branch = p.branch;
        if (!branch) {
          const status = await this.gitDriver.getStatus(p.cwd);
          branch = status?.branch;
        }
        const changeRequest =
          provider && branch
            ? await provider.getChangeRequestForBranch({
                cwd: p.cwd,
                repo,
                branch,
              })
            : null;
        const res: ForgeStatusResult = {
          repo,
          ...(changeRequest ? { change_request: changeRequest } : {}),
        };
        return res;
      }

      case RPC_METHODS.FORGE_PR_LIST: {
        const p = requireObject<ForgePrListParams>(params, "forge.pr_list params required");
        const remoteUrl = await this.gitDriver.getRemoteUrl(p.cwd);
        if (!remoteUrl) {
          const res: ForgePrListResult = { items: [] };
          return res;
        }
        const repo = await this.forge.resolveRepo(p.cwd, remoteUrl);
        if (!repo) {
          const res: ForgePrListResult = { items: [] };
          return res;
        }
        const provider = this.forge.get(repo.kind);
        const stateFilter =
          p.state === "open" || p.state === "closed" || p.state === "all" ? p.state : "open";
        const items = provider
          ? await provider.listChangeRequests({
              cwd: p.cwd,
              repo,
              state: stateFilter,
              limit: p.limit,
            })
          : [];
        const res: ForgePrListResult = { repo, items };
        return res;
      }

      case RPC_METHODS.HOOK_EMIT: {
        const p = requireObject<HookEmitParams>(params, "hook.emit params required");
        const res: HookEmitResult = await this.ingestHookAndProject(p);
        return res;
      }

      case RPC_METHODS.HOOK_RECORD_OUTCOME: {
        const p = requireObject<HookRecordOutcomeParams>(
          params,
          "hook.record_outcome params required",
        );
        return this.hooks.recordOutcome(p);
      }

      case RPC_METHODS.HOOK_REMOVE_OUTCOME: {
        const p = requireObject<HookRemoveOutcomeParams>(
          params,
          "hook.remove_outcome params required",
        );
        return this.hooks.removeOutcome(p);
      }

      case "resurrect.autosave": {
        const force = Boolean(
          params && typeof params === "object" && (params as { force?: boolean }).force,
        );
        return this.backend.autosaveSpaces(force);
      }

      case "resurrect.auto_restore": {
        return this.backend.autoRestoreSpaces();
      }

      case "profile.list":
      case "profile.get":
      case "profile.upsert":
      case "profile.remove":
      case "profile.doctor": {
        const profileStore = createProfileStore({
          spacesDir: this.spacesDir,
          knownAgents: (agent) => this.plugins.get(agent)?.spec.id,
          privateFilesForAgent: (agent) =>
            this.plugins.get(agent)?.spec.profileLayout?.privateFiles,
        });
        try {
          return handleProfileRpc(method, params, profileStore, {
            normalizeAgent: (agent) =>
              this.plugins.get(agent)?.spec.id ?? agent.trim().toLowerCase(),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new RpcFailure(RPC_INVALID_PARAMS, msg);
        }
      }

      case "profile.transfer_session": {
        const p = requireObject<{
          thread_id?: string;
          target_profile?: string;
          overwrite?: boolean;
          force?: boolean;
        }>(params, "profile.transfer_session params required");
        const threadId = requireNonEmptyString(
          p.thread_id,
          "profile.transfer_session requires thread_id",
        );
        const targetProfile = requireNonEmptyString(
          p.target_profile,
          "profile.transfer_session requires target_profile",
        );
        const overwrite = Boolean(p.overwrite);
        const force = Boolean(p.force);
        const thread = this.requireThread(threadId);
        if (thread.pty_id && this.activePtys.has(thread.pty_id) && !force) {
          throw new RpcFailure(
            RPC_INVALID_PARAMS,
            `thread ${threadId} has a live running session; stop it before transferring profiles or pass force=true`,
          );
        }
        const plugin = this.plugins.get(thread.agent);
        if (!plugin || !plugin.transferSession) {
          throw new RpcFailure(
            RPC_INVALID_PARAMS,
            `session transfer is not supported for agent "${thread.agent}"`,
          );
        }
        const sessionId = (thread.vendor_session_id ?? "").trim();
        if (!sessionId) {
          throw new RpcFailure(
            RPC_INVALID_PARAMS,
            `thread ${threadId} has no vendor_session_id to transfer`,
          );
        }
        const baseHome = realHomeDir();
        const fromProfile = (thread.profile ?? "").trim() || "default";
        const fromLaunch = plugin.buildInteractiveLaunch({
          cwd: thread.cwd,
          ...(fromProfile !== "default" ? { profile: fromProfile } : {}),
          homeDir: baseHome,
          spacesDir: this.spacesDir,
        });
        const toLaunch = plugin.buildInteractiveLaunch({
          cwd: thread.cwd,
          ...(targetProfile !== "default" ? { profile: targetProfile } : {}),
          homeDir: baseHome,
          spacesDir: this.spacesDir,
        });
        const prepareCtx = {
          launch: toLaunch,
          realHome: baseHome,
          spacesDir: this.spacesDir,
          env: process.env,
          ...(targetProfile !== "default" ? { profileName: targetProfile } : {}),
        };
        if (plugin.prepareProfileHome) {
          plugin.prepareProfileHome(prepareCtx);
        } else {
          prepareStandardProfileHome(plugin.spec, prepareCtx);
        }
        const fromConfigDir = fromLaunch.configDir ?? fromLaunch.shadowHome ?? baseHome;
        const toConfigDir = toLaunch.configDir ?? toLaunch.shadowHome ?? baseHome;
        try {
          const result = plugin.transferSession({
            sessionId,
            fromConfigDir,
            toConfigDir,
            cwd: thread.cwd,
            overwrite,
          });
          this.store.updateThread(thread.id, {
            profile: targetProfile === "default" ? null : targetProfile,
          });
          return {
            thread_id: thread.id,
            agent: plugin.spec.id,
            session_id: sessionId,
            from_profile: fromProfile,
            target_profile: targetProfile,
            root_path: result.rootPath,
            copied_files: result.copiedFiles,
            skipped_existing: result.skippedExisting,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new RpcFailure(RPC_INVALID_PARAMS, msg);
        }
      }

      case RPC_METHODS.PTY_SPAWN: {
        const p = requireObject<PtySpawnParams>(params, "pty.spawn params required");
        const threadId = requireNonEmptyString(p.thread_id, "pty.spawn requires thread_id");
        if (!Array.isArray(p.argv) || typeof p.cwd !== "string" || !p.size || typeof p.size !== "object") {
          throw new RpcFailure(RPC_INVALID_PARAMS, "pty.spawn requires argv, cwd, and size");
        }
        return this.actors.enqueue(threadId, async () => {
          const thread = this.requireThread(threadId);
          this.requirePtyHost();

          const ptyId: PtyId = `pty_${randomUUID()}`;
          const secret = this.issuePaneHmacToken(ptyId, threadId);
          const resolved = await this.resolveInteractivePtyLaunch(thread, p);
          const callerEnv = p.env && typeof p.env === "object" ? p.env : {};
          const paneId = (thread.pane_id ?? "").trim();
          const threadProfile = (thread.profile ?? "").trim();
          const mergedEnv: Record<string, string> = {
            ...callerEnv,
            ...resolved.env,
            SPACES_PTY_ID: ptyId,
            SPACES_THREAD_ID: threadId,
            SPACES_PTY_HMAC_TOKEN: secret,
          };
          if (paneId !== "" && !Object.hasOwn(mergedEnv, "TMUX_PANE")) {
            mergedEnv.TMUX_PANE = paneId;
          }
          if (
            threadProfile !== "" &&
            threadProfile !== "default" &&
            !Object.hasOwn(mergedEnv, "HARNESS_PROFILE")
          ) {
            mergedEnv.HARNESS_PROFILE = threadProfile;
          }
          const extraUnset =
            paneId === "" && !Object.hasOwn(callerEnv, "TMUX_PANE") ? ["TMUX_PANE"] : [];
          const rawUnset = Array.from(
            new Set([
              ...resolved.unsetEnv,
              ...(Array.isArray(p.unset_env) ? p.unset_env : []),
              ...extraUnset,
            ]),
          );
          const protectedKeys = new Set([
            "SPACES_PTY_ID",
            "SPACES_THREAD_ID",
            "SPACES_PTY_HMAC_TOKEN",
            ...(paneId !== "" ? ["TMUX_PANE"] : []),
            ...(threadProfile !== "" && threadProfile !== "default" ? ["HARNESS_PROFILE"] : []),
          ]);
          const mergedUnsetEnv: string[] = [];
          for (const key of rawUnset) {
            if (Object.hasOwn(resolved.env, key) || protectedKeys.has(key)) {
              continue;
            }
            delete mergedEnv[key];
            mergedUnsetEnv.push(key);
          }

          const forwardedParams: PtySpawnParams = {
            thread_id: threadId,
            argv: resolved.argv,
            cwd: p.cwd,
            env: mergedEnv,
            ...(mergedUnsetEnv.length > 0 ? { unset_env: mergedUnsetEnv } : {}),
            size: p.size,
          };

          let res: PtySpawnResult;
          try {
            res = await this.callPtyHost<PtySpawnResult>(RPC_METHODS.PTY_SPAWN, forwardedParams);
          } catch (err) {
            this.store.revokePaneToken(ptyId, this.now());
            throw err;
          }

          const resolvedPtyId = res.pty_id ?? ptyId;
          if (resolvedPtyId !== ptyId) {
            this.store.upsertPaneToken(resolvedPtyId, secret, threadId, this.now());
          }
          this.activePtys.set(resolvedPtyId, {
            ptyId: resolvedPtyId,
            threadId,
            pid: res.pid,
            pgid: res.pgid,
            attachments: new Set(),
          });

          const nowMs = this.now();
          const updated = this.store.updateThread(threadId, {
            pty_id: resolvedPtyId,
            state: "active",
            updated_at_ms: nowMs,
          });
          if (paneId !== "") {
            this.backend.resetPaneState(paneId);
            this.clearPaneHooksByPaneId(paneId, thread.space);
            const displayApp = this.backend.displayApp(thread.agent);
            const driver = this.backend.driver;
            void this.enqueuePaneOptionUpdate(paneId, async () => {
              if (typeof driver.unsetPaneOption === "function") {
                for (const opt of [
                  "@spaces_state",
                  "@spaces_kind",
                  "@spaces_msg",
                  "@spaces_ts",
                  "@spaces_source",
                  "@spaces_title",
                  "@spaces_resume_session",
                  "@spaces_resume_agent",
                  "@spaces_prior_outcome",
                ]) {
                  await driver.unsetPaneOption(paneId, opt).catch(() => {});
                }
              }
              if (displayApp !== "" && typeof driver.setPaneOption === "function") {
                await driver.setPaneOption(paneId, "@spaces_app", displayApp).catch(() => {});
              }
              if (threadProfile !== "" && threadProfile !== "default") {
                if (typeof driver.setPaneOption === "function") {
                  await driver
                    .setPaneOption(paneId, "@spaces_profile", threadProfile)
                    .catch(() => {});
                }
              } else if (typeof driver.unsetPaneOption === "function") {
                await driver.unsetPaneOption(paneId, "@spaces_profile").catch(() => {});
              }
            });
          }
          if (canonicalHookAgent(thread.agent) === "opencode" && this.opencodeSse) {
            void this.opencodeSse.reconcile().catch(() => {});
          }
          if (updated) {
            this.eventBus.publish({
              threadId: updated.id,
              epoch: updated.epoch,
              tsMs: nowMs,
              payload: { type: "thread_updated", thread: updated },
            });
          }
          return res;
        });
      }

      case RPC_METHODS.PTY_ATTACH: {
        const p = requireObject<PtyAttachParams>(params, "pty.attach params required");
        const ptyId = requireNonEmptyString(p.pty_id, "pty.attach requires pty_id");
        const entry = this.requirePtyEntry(ptyId);
        this.requirePtyHost();

        const alreadyAttached = entry.attachments.has(socket);
        entry.attachments.add(socket);
        state.attachedPtys.add(ptyId);

        const forwarded: PtyAttachParams = {
          pty_id: ptyId,
          request_replay: Boolean(p.request_replay),
          ...(p.after_offset !== undefined ? { after_offset: p.after_offset } : {}),
        };

        try {
          return await this.callPtyHost<PtyAttachResult>(RPC_METHODS.PTY_ATTACH, forwarded);
        } catch (err) {
          if (!alreadyAttached) {
            entry.attachments.delete(socket);
            state.attachedPtys.delete(ptyId);
          }
          throw err;
        }
      }

      case RPC_METHODS.PTY_DETACH: {
        const p = requireObject<PtyDetachParams>(params, "pty.detach params required");
        const ptyId = requireNonEmptyString(p.pty_id, "pty.detach requires pty_id");
        state.attachedPtys.delete(ptyId);
        const entry = this.activePtys.get(ptyId);
        if (entry) {
          entry.attachments.delete(socket);
          if (entry.attachments.size === 0 && this.ptyHostSocket) {
            await this.callPtyHost(RPC_METHODS.PTY_DETACH, {
              pty_id: ptyId,
            } satisfies PtyDetachParams);
          }
        }
        return { ok: true };
      }

      case RPC_METHODS.PTY_INPUT: {
        const p = requireObject<PtyInputParams>(params, "pty.input params required");
        const ptyId = requireNonEmptyString(p.pty_id, "pty.input requires pty_id");
        if (typeof p.data_b64 !== "string") {
          throw new RpcFailure(RPC_INVALID_PARAMS, "pty.input requires data_b64");
        }
        const entry = this.requirePtyEntry(ptyId);
        if (p.epoch !== undefined) {
          if (typeof p.epoch !== "number") {
            throw new RpcFailure(RPC_INVALID_PARAMS, "pty.input epoch must be a number");
          }
          this.leaseMachine.assertFenced(entry.threadId, p.epoch);
        }
        await this.callPtyHost(RPC_METHODS.PTY_INPUT, {
          pty_id: ptyId,
          ...(p.epoch !== undefined ? { epoch: p.epoch } : {}),
          encoding: p.encoding ?? "base64",
          data_b64: p.data_b64,
        } satisfies PtyInputParams);
        return { ok: true };
      }

      case RPC_METHODS.PTY_OUTPUT: {
        const p = requireObject<PtyOutputNotification>(params, "pty.output params required");
        const ptyId = requireNonEmptyString(p.pty_id, "pty.output requires pty_id");
        let entry = this.activePtys.get(ptyId);
        if (!entry) {
          await Promise.resolve();
          entry = this.activePtys.get(ptyId);
        }
        if (entry) {
          for (const clientSocket of Array.from(entry.attachments)) {
            if (this.connections.has(clientSocket)) {
              this.sendNotification(clientSocket, RPC_METHODS.PTY_OUTPUT, p);
            } else {
              entry.attachments.delete(clientSocket);
            }
          }
        }
        return { ok: true };
      }

      case RPC_METHODS.PTY_RESIZE: {
        const p = requireObject<PtyResizeParams>(params, "pty.resize params required");
        const ptyId = requireNonEmptyString(p.pty_id, "pty.resize requires pty_id");
        if (!p.size || typeof p.size !== "object") {
          throw new RpcFailure(RPC_INVALID_PARAMS, "pty.resize requires size");
        }
        this.requirePtyEntry(ptyId);
        await this.callPtyHost(RPC_METHODS.PTY_RESIZE, p);
        return { ok: true };
      }

      case RPC_METHODS.PTY_KILL: {
        const p = requireObject<PtyKillParams>(params, "pty.kill params required");
        const ptyId = requireNonEmptyString(p.pty_id, "pty.kill requires pty_id");
        this.requirePtyEntry(ptyId);
        await this.callPtyHost(RPC_METHODS.PTY_KILL, p);
        return { ok: true };
      }

      case RPC_METHODS.PTY_EXIT: {
        const p = requireObject<PtyExitNotification>(params, "pty.exit params required");
        const ptyId = requireNonEmptyString(p.pty_id, "pty.exit requires pty_id");
        let entry = this.activePtys.get(ptyId);
        if (!entry) {
          await Promise.resolve();
          entry = this.activePtys.get(ptyId);
        }
        if (!entry) {
          return { ok: true };
        }

        const attachedSockets = Array.from(entry.attachments);
        for (const clientSocket of attachedSockets) {
          this.connections.get(clientSocket)?.attachedPtys.delete(ptyId);
        }
        entry.attachments.clear();
        this.activePtys.delete(ptyId);

        const tsMs = typeof p.ts_ms === "number" ? p.ts_ms : this.now();
        await this.actors.enqueue(entry.threadId, () => {
          const existingThread = this.store.getThread(entry.threadId);
          let updated: Thread | null = null;
          if (existingThread) {
            const exitedPaneId = (existingThread.pane_id ?? "").trim();
            if (exitedPaneId !== "") {
              this.backend.resetPaneState(exitedPaneId);
              this.clearPaneHooksByPaneId(exitedPaneId, existingThread.space);
            }
            updated = this.store.updateThread(entry.threadId, {
              pty_id: null,
              ...(existingThread.state !== "closed"
                ? { state: p.exit_code === 0 ? "idle" : "failed" }
                : {}),
              updated_at_ms: tsMs,
            });
          }

          const exitPayload: EventPayload = {
            type: "pty_exited",
            pty_id: ptyId,
            ...(p.exit_code !== undefined ? { exit_code: p.exit_code } : {}),
            ...(p.signal !== undefined ? { signal: p.signal } : {}),
          };
          this.eventBus.publish({
            threadId: entry.threadId,
            ...(updated
              ? { epoch: updated.epoch }
              : existingThread
                ? { epoch: existingThread.epoch }
                : {}),
            tsMs,
            payload: exitPayload,
          });
          if (updated) {
            this.eventBus.publish({
              threadId: updated.id,
              epoch: updated.epoch,
              tsMs,
              payload: { type: "thread_updated", thread: updated },
            });
          }

          for (const clientSocket of attachedSockets) {
            if (this.connections.has(clientSocket)) {
              this.sendNotification(clientSocket, RPC_METHODS.PTY_EXIT, p);
            }
          }
        });

        return { ok: true };
      }

      case RPC_METHODS.PTY_OSC: {
        const p = requireObject<PtyOscNotification>(params, "pty.osc params required");
        const ptyId = requireNonEmptyString(p.pty_id, "pty.osc requires pty_id");
        if (p.status) {
          const threadId =
            this.activePtys.get(ptyId)?.threadId ?? this.store.getPaneToken(ptyId)?.thread_id;
          const thread = threadId ? this.store.getThread(threadId) : null;
          const paneId = (thread?.pane_id ?? "").trim();
          if (paneId !== "") {
            const driver = this.backend.driver;
            const oscState = p.status.state.trim().toLowerCase();
            if (oscState === "clear") {
              this.backend.resetPaneState(paneId);
              this.clearPaneHooksByPaneId(paneId, thread?.space);
              await this.enqueuePaneOptionUpdate(paneId, async () => {
                if (typeof driver.unsetPaneOption === "function") {
                  for (const opt of [
                    "@spaces_state",
                    "@spaces_app",
                    "@spaces_profile",
                    "@spaces_kind",
                    "@spaces_msg",
                    "@spaces_ts",
                    "@spaces_source",
                    "@spaces_title",
                    "@spaces_resume_session",
                    "@spaces_resume_agent",
                    "@spaces_prior_outcome",
                    "@spaces_launch_cmd",
                  ]) {
                    await driver.unsetPaneOption(paneId, opt).catch(() => {});
                  }
                }
              });
            } else {
              const app =
                (p.status.app ?? "").trim() ||
                (thread ? this.backend.displayApp(thread.agent) : "");
              const tsMs = typeof p.ts_ms === "number" && p.ts_ms > 0 ? p.ts_ms : this.now();
              if (oscState === "idle") {
                // Explicit OSC 7501 `idle` (e.g. Codex startup init finishing)
                // clears screen working/done memory so the next loadSpaces tick
                // does not synthesize a false `done` transition.
                this.backend.resetPaneState(paneId);
              } else {
                this.backend.invalidateScreenCache(paneId);
              }
              await this.enqueuePaneOptionUpdate(paneId, async () => {
                if (typeof driver.setSpacesStatus === "function") {
                  await driver
                    .setSpacesStatus(
                      paneId,
                      p.status!.state,
                      app,
                      p.status!.kind ?? "",
                      p.status!.msg ?? "",
                      tsMs,
                    )
                    .catch(() => {});
                  if (typeof driver.setPaneOption === "function") {
                    await driver
                      .setPaneOption(paneId, "@spaces_source", "osc7501")
                      .catch(() => {});
                  }
                }
              });
            }
          }
          this.eventBus.publish({
            ...(threadId !== undefined ? { threadId } : {}),
            tsMs: p.ts_ms,
            payload: {
              type: "osc_status_received",
              pty_id: ptyId,
              status: p.status,
            },
          });
        }
        if (p.resume_hint) {
          const verified = this.verifyAndStoreOscResumeHint(ptyId, p.resume_hint);
          if (!verified.ok) {
            throw new RpcFailure(RPC_UNAUTHORIZED, verified.reason);
          }
          return { ok: true, verified: true };
        }
        return { ok: true };
      }

      default:
        throw new RpcFailure(RPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  private resolveActivePaneThread(paneId: string): ActivePaneThread | null {
    const target = paneId.trim();
    if (!target) {
      return null;
    }
    let best: { result: ActivePaneThread; updatedAtMs: number } | null = null;
    for (const entry of this.activePtys.values()) {
      const thread = this.store.getThread(entry.threadId);
      if (!thread || (thread.pane_id ?? "").trim() !== target) {
        continue;
      }
      const attached = entry.attachments.size > 0;
      const candidate: ActivePaneThread = {
        threadId: thread.id,
        agent: thread.agent,
        ...(thread.profile ? { profile: thread.profile } : {}),
        ...(thread.title ? { title: thread.title } : {}),
        ...(thread.vendor_session_id ? { vendorSessionId: thread.vendor_session_id } : {}),
        ptyId: entry.ptyId,
        ptyPid: entry.pid,
        attached,
        createdAtMs: thread.created_at_ms,
      };
      if (
        !best ||
        (attached && !best.result.attached) ||
        (attached === best.result.attached && thread.updated_at_ms > best.updatedAtMs)
      ) {
        best = { result: candidate, updatedAtMs: thread.updated_at_ms };
      }
    }
    return best ? best.result : null;
  }

  private clearPaneHooksByPaneId(paneId: string, knownSession?: string): void {
    const paneNum = paneId.trim().replace(/^%/, "");
    if (!paneNum) {
      return;
    }
    const session = (knownSession ?? "").trim();
    if (session) {
      this.store.clearHookPane(session, paneNum);
    }
    for (const rec of this.store.listHookPanes(this.now())) {
      if (rec.pane === paneNum) {
        this.store.clearHookPane(rec.session, rec.pane);
      }
    }
  }

  private async ingestHookAndProject(params: HookEmitParams): Promise<HookEmitResult> {
    let resolvedParams = params;
    const hasSession = Boolean((params.session ?? "").trim());
    const hasPane = Boolean((params.pane ?? "").trim() || (params.pane_ref ?? "").trim());
    if (!hasSession || !hasPane) {
      const target = await this.resolveHookTarget(params);
      if (target) {
        resolvedParams = {
          ...params,
          session: target.session,
          pane: target.paneNum,
          pane_ref: target.paneRef,
        };
      }
    }

    const detailed = this.hooks.emitDetailed(resolvedParams);
    if (detailed.record && !detailed.isChild) {
      await this.projectHookRecordToTmux(detailed.record);
    }
    return detailed.result;
  }

  private async resolveHookTarget(
    params: HookEmitParams,
  ): Promise<{ session: string; paneNum: string; paneRef: string } | null> {
    const rawPane = (params.pane ?? "").trim() || (params.pane_ref ?? "").trim();
    const canonAgent = canonicalHookAgent(params.agent, {});

    if (rawPane !== "") {
      const paneRef = rawPane.startsWith("%") ? rawPane : `%${rawPane}`;
      const paneNum = paneRef.slice(1);
      const existingSession = (params.session ?? "").trim();
      if (existingSession) {
        return { session: existingSession, paneNum, paneRef };
      }
      const snap = await this.backend.driver.snapshot().catch(() => null);
      const found = snap?.panes.find((p) => p.id === paneRef || String(p.numericId) === paneNum);
      if (found) {
        return { session: found.sessionName, paneNum: String(found.numericId), paneRef: found.id };
      }
      return null;
    }

    if (canonAgent === "codex") {
      return this.resolveCodexHookTarget(params);
    }

    return null;
  }

  /**
   * Mirrors `cd8fdba:internal/hooks/client/tmux.go:resolveCodexDaemonTmuxTarget`
   * for hooks invoked from Codex's shared detached `codex app-server` daemon
   * (which has no per-pane `$TMUX_PANE` or carries a stale one).
   */
  private async resolveCodexHookTarget(
    params: HookEmitParams,
  ): Promise<{ session: string; paneNum: string; paneRef: string } | null> {
    const snap = await this.backend.driver.snapshot().catch(() => null);
    if (!snap || snap.panes.length === 0) {
      return null;
    }
    const attachedSessions = new Set(
      snap.sessions.filter((s) => s.attached > 0).map((s) => s.name),
    );
    const reg = defaultDetectionRegistry();
    const hookRecords = this.store.listHookPanes(this.now());
    const hookSidByKey = new Map<string, string>();
    for (const rec of hookRecords) {
      if (rec.session_id) {
        hookSidByKey.set(`${rec.session}\x1f${rec.pane}`, rec.session_id.trim());
      }
    }

    interface CodexCandidate {
      session: string;
      paneRef: string;
      paneNum: string;
      cwd: string;
      resumeSid: string;
      hookSid: string;
      tsMs: number;
      paneActive: boolean;
      winActive: boolean;
      attached: boolean;
    }

    const candidates: CodexCandidate[] = [];
    for (const p of snap.panes) {
      if (p.dead || p.numericId < 0) {
        continue;
      }
      const activeThread = this.resolveActivePaneThread(p.id);
      const cmd = commandName(p.currentCommand);
      const isManagedCodex =
        activeThread !== null &&
        reg.canonicalOrNormalized(activeThread.agent) === "codex" &&
        (cmd.toLowerCase() === "spaces" ||
          cmd.toLowerCase() === "tmux-spaces" ||
          activeThread.attached);
      const isDirectCodex =
        reg.canonicalOrNormalized(cmd) === "codex" ||
        reg.canonicalOrNormalized(p.spacesApp) === "codex" ||
        (p.pid > 0 && detectDescendantAgent(p.pid, reg) === "codex");
      if (!isManagedCodex && !isDirectCodex) {
        continue;
      }
      const paneNum = String(p.numericId);
      const resumeSid = (p.resumeSession || activeThread?.vendorSessionId || "").trim();
      const hookSid = hookSidByKey.get(`${p.sessionName}\x1f${paneNum}`) ?? "";
      candidates.push({
        session: p.sessionName,
        paneRef: p.id,
        paneNum,
        cwd: p.currentPath ? path.resolve(p.currentPath) : "",
        resumeSid,
        hookSid,
        tsMs: p.spacesTsMs,
        paneActive: p.active,
        winActive: p.windowActive,
        attached: attachedSessions.has(p.sessionName),
      });
    }

    if (candidates.length === 0) {
      return null;
    }

    const payload =
      params.payload && typeof params.payload === "object" && !Array.isArray(params.payload)
        ? (params.payload as Record<string, unknown>)
        : {};
    const extractStr = (...keys: string[]): string => {
      for (const k of keys) {
        const v = payload[k];
        if (typeof v === "string" && v.trim() !== "") {
          return v.trim();
        }
      }
      return "";
    };

    const sid =
      (params.session_id ?? "").trim() ||
      extractStr("session_id", "sessionId", "sessionID", "thread_id", "threadId", "conversation_id", "conversationId");
    const rawCwd =
      extractStr("cwd", "working_directory", "workingDirectory", "workspaceRoot") ||
      (params.cwd ?? "").trim();
    const cwd = rawCwd ? path.resolve(rawCwd) : "";

    // Priority 1: Exact session_id match via @spaces_resume_session, active thread, or hook_panes.
    if (sid !== "") {
      for (const c of candidates) {
        if (c.resumeSid === sid || c.hookSid === sid) {
          return { session: c.session, paneNum: c.paneNum, paneRef: c.paneRef };
        }
      }
    }

    const isUnbound = (c: CodexCandidate): boolean => {
      if (sid === "") {
        return true;
      }
      if (c.resumeSid !== "" && c.resumeSid !== sid) {
        return false;
      }
      return true;
    };

    const pickBest = (list: CodexCandidate[]): CodexCandidate => {
      let best = list[0]!;
      const score = (c: CodexCandidate): [number, number] => {
        const act =
          c.attached && c.winActive && c.paneActive
            ? 3
            : c.winActive && c.paneActive
              ? 2
              : c.paneActive
                ? 1
                : 0;
        return [c.tsMs, act];
      };
      let [bestTs, bestAct] = score(best);
      for (let i = 1; i < list.length; i += 1) {
        const cand = list[i]!;
        const [ts, act] = score(cand);
        if (ts > bestTs || (ts === bestTs && act > bestAct)) {
          best = cand;
          bestTs = ts;
          bestAct = act;
        }
      }
      return best;
    };

    // Priority 2: Unbound live Codex panes matching payload CWD.
    if (cwd !== "") {
      const cwdMatches = candidates.filter((c) => isUnbound(c) && c.cwd === cwd);
      if (cwdMatches.length > 0) {
        const best = pickBest(cwdMatches);
        return { session: best.session, paneNum: best.paneNum, paneRef: best.paneRef };
      }
    }

    // Priority 3: Single unbound live Codex pane (when payload lacks CWD or no CWD matched).
    const unbound = candidates.filter(isUnbound);
    if (unbound.length === 1) {
      const only = unbound[0]!;
      return { session: only.session, paneNum: only.paneNum, paneRef: only.paneRef };
    }

    return null;
  }

  private enqueuePaneOptionUpdate(paneId: string, fn: () => Promise<void>): Promise<void> {
    const key = paneId.trim();
    if (!key) {
      return Promise.resolve();
    }
    const prev = this.paneOptionQueues.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(fn)
      .catch(() => {});
    this.paneOptionQueues.set(key, next);
    void next.finally(() => {
      if (this.paneOptionQueues.get(key) === next) {
        this.paneOptionQueues.delete(key);
      }
    });
    return next;
  }

  private async projectHookRecordToTmux(record: HookPaneRecord): Promise<void> {
    const paneRef = record.pane.startsWith("%") ? record.pane : `%${record.pane}`;
    if (record.event === "session_start" || record.event === "session_end") {
      this.backend.resetPaneState(paneRef);
    } else {
      this.backend.invalidateScreenCache(paneRef);
      if (record.event === "stop" || record.event === "response") {
        this.backend.invalidateTitleCache(paneRef);
      }
    }

    await this.enqueuePaneOptionUpdate(paneRef, async () => {
      const driver = this.backend.driver;
      const setOpt = (opt: string, val: string): Promise<void> =>
        typeof driver.setPaneOption === "function"
          ? driver.setPaneOption(paneRef, opt, val).catch(() => {})
          : Promise.resolve();
      const unsetOpt = (opt: string): Promise<void> =>
        typeof driver.unsetPaneOption === "function"
          ? driver.unsetPaneOption(paneRef, opt).catch(() => {})
          : Promise.resolve();

      const ops: Promise<void>[] = [
        setOpt("@spaces_state", record.state),
        setOpt("@spaces_app", record.app || record.agent),
        setOpt("@spaces_ts", String(record.ts_ms)),
        setOpt("@spaces_source", record.source || "hook"),
      ];
      if (record.kind) {
        ops.push(setOpt("@spaces_kind", record.kind));
      } else {
        ops.push(unsetOpt("@spaces_kind"));
      }
      if (record.text) {
        ops.push(setOpt("@spaces_msg", record.text));
      } else {
        ops.push(unsetOpt("@spaces_msg"));
      }
      if (record.profile && record.profile !== "default") {
        ops.push(setOpt("@spaces_profile", record.profile));
      }
      if (record.title) {
        ops.push(setOpt("@spaces_title", record.title));
      } else if (record.event === "session_start" || record.event === "session_end") {
        ops.push(unsetOpt("@spaces_title"));
      }
      if (record.session_id) {
        ops.push(setOpt("@spaces_resume_session", record.session_id));
        ops.push(setOpt("@spaces_resume_agent", record.agent));
      }
      if (record.event === "stop" && record.state === "done") {
        ops.push(unsetOpt("@spaces_prior_outcome"));
      }
      await Promise.all(ops);
    });
  }

  private async listOpenCodeWatchTargets(): Promise<OpenCodeWatchTarget[]> {
    const snap = await this.backend.driver.snapshot().catch(() => null);
    if (!snap) {
      return [];
    }
    const reg = defaultDetectionRegistry();
    const out: OpenCodeWatchTarget[] = [];
    for (const p of snap.panes) {
      if (p.dead || p.numericId < 0) {
        continue;
      }
      const activeThread = this.resolveActivePaneThread(p.id);
      const cmd = commandName(p.currentCommand);
      const isManagedOc =
        activeThread !== null &&
        reg.canonicalOrNormalized(activeThread.agent) === "opencode" &&
        (cmd.toLowerCase() === "spaces" ||
          cmd.toLowerCase() === "tmux-spaces" ||
          activeThread.attached);
      if (isManagedOc && activeThread.ptyPid > 1) {
        out.push({
          session: p.sessionName,
          paneId: p.id,
          paneNum: String(p.numericId),
          rootPid: activeThread.ptyPid,
          cwd: p.currentPath,
          profile: (activeThread.profile ?? p.profile ?? "").trim(),
        });
        continue;
      }
      const isDirectOc =
        reg.canonicalOrNormalized(cmd) === "opencode" ||
        reg.canonicalOrNormalized(p.spacesApp) === "opencode" ||
        (p.pid > 1 && detectDescendantAgent(p.pid, reg) === "opencode");
      if (isDirectOc && p.pid > 1) {
        out.push({
          session: p.sessionName,
          paneId: p.id,
          paneNum: String(p.numericId),
          rootPid: p.pid,
          cwd: p.currentPath,
          profile: p.profile.trim(),
        });
      }
    }
    return out;
  }

  private dispatchHeadlessTurn(
    thread: Thread,
    turn: Turn,
    plugin: NonNullable<ReturnType<HarnessPluginRegistry["get"]>>,
  ): void {
    let session = this.headlessSessions.get(thread.id);
    if (!session || !session.isRunning()) {
      session = plugin.startHeadless({
        threadId: thread.id,
        cwd: thread.cwd,
        profile: thread.profile,
        sessionId: thread.vendor_session_id,
        model: turn.model ?? thread.model,
        spacesDir: this.spacesDir,
      });
      this.headlessSessions.set(thread.id, session);
    }

    const activeSession = session;
    void activeSession
      .sendTurn(turn.prompt ?? "")
      .then((result) => {
        if (this.stopped) {
          return;
        }
        const endedAt = this.now();
        const updatedTurn = this.store.updateTurn(turn.id, {
          state: "completed",
          ...(result.replyPreview !== undefined ? { reply_preview: result.replyPreview } : {}),
          ...(result.model !== undefined ? { model: result.model } : {}),
          ...(result.usage !== undefined ? { usage: result.usage } : {}),
          ended_at_ms: endedAt,
        });
        const resolvedSessionId = result.sessionId ?? activeSession.getSessionId();
        const updatedThread = this.store.updateThread(thread.id, {
          active_turn_id: null,
          state: "idle",
          ...(resolvedSessionId ? { vendor_session_id: resolvedSessionId } : {}),
          ...(result.model ? { model: result.model } : {}),
          updated_at_ms: endedAt,
        });
        if (updatedTurn) {
          this.eventBus.publish({
            threadId: thread.id,
            epoch: updatedTurn.epoch,
            tsMs: endedAt,
            payload: { type: "turn_updated", turn: updatedTurn },
          });
        }
        if (updatedThread) {
          this.eventBus.publish({
            threadId: thread.id,
            epoch: updatedThread.epoch,
            tsMs: endedAt,
            payload: { type: "thread_updated", thread: updatedThread },
          });
        }
      })
      .catch((err: unknown) => {
        if (this.stopped) {
          return;
        }
        const endedAt = this.now();
        const message = err instanceof Error ? err.message : String(err);
        const updatedTurn = this.store.updateTurn(turn.id, {
          state: "failed",
          error: { code: "HEADLESS_ERROR", message, retryable: false },
          ended_at_ms: endedAt,
        });
        const updatedThread = this.store.updateThread(thread.id, {
          active_turn_id: null,
          state: "idle",
          updated_at_ms: endedAt,
        });
        if (updatedTurn) {
          this.eventBus.publish({
            threadId: thread.id,
            epoch: updatedTurn.epoch,
            tsMs: endedAt,
            payload: { type: "turn_updated", turn: updatedTurn },
          });
        }
        if (updatedThread) {
          this.eventBus.publish({
            threadId: thread.id,
            epoch: updatedThread.epoch,
            tsMs: endedAt,
            payload: { type: "thread_updated", thread: updatedThread },
          });
        }
      });
  }

  private async resolveInteractivePtyLaunch(
    thread: Thread,
    p: PtySpawnParams,
  ): Promise<{ argv: string[]; env: Record<string, string>; unsetEnv: string[] }> {
    if (p.argv.length === 0) {
      return { argv: p.argv, env: {}, unsetEnv: [] };
    }
    const plugin = this.plugins.get(thread.agent);
    if (!plugin) {
      return { argv: p.argv, env: {}, unsetEnv: [] };
    }
    const cmdPlugin = this.plugins.get(p.argv[0]!);
    if (cmdPlugin !== plugin) {
      return { argv: p.argv, env: {}, unsetEnv: [] };
    }

    const extraArgs = p.argv.slice(1);
    const callerEnv = p.env && typeof p.env === "object" ? p.env : undefined;
    const launchEnv =
      callerEnv && Object.keys(callerEnv).length > 0
        ? { ...process.env, ...callerEnv }
        : process.env;
    const launchReq = {
      cwd: p.cwd || thread.cwd,
      ...(thread.profile ? { profile: thread.profile } : {}),
      ...(thread.model ? { model: thread.model } : {}),
      ...(extraArgs.length > 0 ? { extraArgs } : {}),
      env: launchEnv,
      spacesDir: this.spacesDir,
    };
    if (plugin.prepareLaunchAsync) {
      await plugin.prepareLaunchAsync(launchReq).catch(() => {
        // Best-effort async pre-launch refresh (e.g., router model catalog cache).
      });
    }
    const launch = plugin.buildInteractiveLaunch(launchReq);

    const baseHome = realHomeDir();
    const prepareCtx = {
      launch,
      realHome: baseHome,
      spacesDir: this.spacesDir,
      env: launchEnv,
      ...(thread.profile ? { profileName: thread.profile } : {}),
    };
    try {
      if (plugin.prepareProfileHome) {
        plugin.prepareProfileHome(prepareCtx);
      } else {
        prepareStandardProfileHome(plugin.spec, prepareCtx);
      }
    } catch {
      // Best-effort shadow home directory and shared config overlay preparation.
    }

    const env: Record<string, string> = { ...launch.env };
    if (baseHome) {
      const dataHome = path.join(baseHome, ".local", "share");
      const extraPathDirs = [
        path.join(baseHome, ".local", "bin"),
        path.join(baseHome, ".bun", "bin"),
        path.join(baseHome, ".cargo", "bin"),
        path.join(baseHome, "go", "bin"),
        "/usr/local/go/bin",
        path.join(dataHome, "fnm"),
        path.join(dataHome, "fnm", "aliases", "default", "bin"),
        path.join(dataHome, "mise", "shims"),
        path.join(baseHome, ".asdf", "shims"),
        path.join(baseHome, ".volta", "bin"),
        path.join(dataHome, "deepseek-harness", "bin"),
        path.join(dataHome, "pnpm", "bin"),
        path.join(baseHome, ".npm-global", "bin"),
        "/opt/homebrew/bin",
        "/opt/homebrew/sbin",
      ].filter((dir) => existsSync(dir));
      if (extraPathDirs.length > 0) {
        const callerPath = (p.env?.PATH ?? "").trim();
        const curPath = env.PATH ?? (callerPath || process.env.PATH || "");
        const existing = new Set(curPath.split(path.delimiter).filter(Boolean));
        const toAdd = extraPathDirs.filter((dir) => !existing.has(dir));
        if (toAdd.length > 0) {
          if (callerPath && !Object.hasOwn(env, "PATH")) {
            env.PATH = curPath
              ? `${curPath}${path.delimiter}${toAdd.join(path.delimiter)}`
              : toAdd.join(path.delimiter);
          } else {
            env.PATH = curPath
              ? `${toAdd.join(path.delimiter)}${path.delimiter}${curPath}`
              : toAdd.join(path.delimiter);
          }
        }
      }
    }

    return {
      argv: launch.argv,
      env,
      unsetEnv: launch.unsetEnv,
    };
  }

  private async handleStopAndFlush(threadId: ThreadId): Promise<void> {
    const thread = this.store.getThread(threadId);
    const headlessSession = this.headlessSessions.get(threadId) ?? null;
    if (headlessSession) {
      this.headlessSessions.delete(threadId);
    }

    if (!thread) {
      if (headlessSession) {
        await headlessSession.stopAndFlush().catch(() => {});
      }
      return;
    }

    const stopInteractive =
      thread.pty_id && this.activePtys.has(thread.pty_id) && this.ptyHostSocket
        ? async () => {
            await this.callPtyHost(RPC_METHODS.PTY_KILL, {
              pty_id: thread.pty_id!,
            } satisfies PtyKillParams).catch(() => {});
          }
        : undefined;

    const plugin = this.plugins.get(thread.agent);
    if (!plugin) {
      if (headlessSession) {
        await headlessSession.stopAndFlush().catch(() => {});
      }
      if (stopInteractive) {
        await stopInteractive();
      }
      return;
    }

    const delta = await plugin.stopAndFlush({
      sessionId: thread.vendor_session_id ?? headlessSession?.getSessionId(),
      cwd: thread.cwd,
      profile: thread.profile,
      cursor: this.deltaCursors.get(threadId),
      headlessSession,
      stopInteractive,
    });

    const nowMs = this.now();
    const resolvedSessionId = thread.vendor_session_id ?? headlessSession?.getSessionId();
    if (delta) {
      this.deltaCursors.set(threadId, delta.nextCursor);
    }

    const patch: Parameters<SpacesStore["updateThread"]>[1] = {
      updated_at_ms: nowMs,
      ...(resolvedSessionId && resolvedSessionId !== thread.vendor_session_id
        ? { vendor_session_id: resolvedSessionId }
        : {}),
      ...(delta?.title ? { title: delta.title } : {}),
      ...(delta?.model ? { model: delta.model } : {}),
    };

    const updated = this.store.updateThread(threadId, patch);
    if (updated) {
      this.eventBus.publish({
        threadId: updated.id,
        epoch: updated.epoch,
        tsMs: nowMs,
        payload: { type: "thread_updated", thread: updated },
      });
    }
  }

  private requireThread(threadId: string): Thread {
    const thread = this.store.getThread(threadId);
    if (!thread) {
      throw new RpcFailure(RPC_NOT_FOUND, `Thread not found: ${threadId}`);
    }
    return thread;
  }

  private requirePtyEntry(ptyId: PtyId): ActivePtyEntry {
    const entry = this.activePtys.get(ptyId);
    if (!entry) {
      throw new RpcFailure(RPC_NOT_FOUND, `PTY not found: ${ptyId}`);
    }
    return entry;
  }

  private requirePtyHost(): Socket<ConnectionState> {
    if (!this.ptyHostSocket || !this.connections.has(this.ptyHostSocket)) {
      throw new RpcFailure(RPC_INTERNAL_ERROR, "no __pty-host connected");
    }
    return this.ptyHostSocket;
  }

  private handleResponseFrame(
    socket: Socket<ConnectionState>,
    frame: Partial<RpcResponse>,
  ): void {
    if (frame.id === undefined || frame.id === null) {
      return;
    }
    if (socket !== this.ptyHostSocket) {
      return;
    }
    const idKey = String(frame.id);
    const pending = this.pendingHostCalls.get(idKey);
    if (!pending) {
      return;
    }
    this.pendingHostCalls.delete(idKey);
    clearTimeout(pending.timer);
    if (frame.error) {
      const code =
        typeof frame.error.code === "number" ? (frame.error.code as RpcErrorCode) : RPC_INTERNAL_ERROR;
      const message =
        typeof frame.error.message === "string" ? frame.error.message : "pty_host RPC error";
      pending.reject(new RpcFailure(code, message, frame.error.data));
      return;
    }
    pending.resolve(frame.result);
  }

  private rejectPendingHostCalls(reason: string): void {
    for (const [id, pending] of this.pendingHostCalls.entries()) {
      this.pendingHostCalls.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new RpcFailure(RPC_INTERNAL_ERROR, reason));
    }
  }

  private callPtyHost<T = unknown>(method: string, params: unknown): Promise<T> {
    const hostSocket = this.requirePtyHost();
    const id = `srv_${this.nextHostRpcSeq++}`;
    const req: RpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      params,
    };

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingHostCalls.delete(id)) {
          reject(
            new RpcFailure(
              RPC_INTERNAL_ERROR,
              `__pty-host RPC timeout (${this.hostRpcTimeoutMs}ms) calling ${method}`,
            ),
          );
        }
      }, this.hostRpcTimeoutMs);

      this.pendingHostCalls.set(id, {
        resolve: resolve as (result: unknown) => void,
        reject,
        timer,
      });

      try {
        this.writeJsonLine(hostSocket, req);
      } catch (err) {
        this.pendingHostCalls.delete(id);
        clearTimeout(timer);
        reject(
          new RpcFailure(
            RPC_INTERNAL_ERROR,
            `Failed to write to __pty-host: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });
  }

  private sendResult(socket: Socket<ConnectionState>, id: RpcId, result: unknown): void {
    const resp: RpcResponse = { jsonrpc: "2.0", id, result };
    this.writeJsonLine(socket, resp);
  }

  private sendError(
    socket: Socket<ConnectionState>,
    id: RpcId,
    code: RpcErrorCode,
    message: string,
    data?: unknown,
  ): void {
    const error: RpcError = data !== undefined ? { code, message, data } : { code, message };
    const resp: RpcResponse = { jsonrpc: "2.0", id, error };
    this.writeJsonLine(socket, resp);
  }

  private sendNotification(
    socket: Socket<ConnectionState>,
    method: string,
    params: unknown,
  ): void {
    const notif: RpcNotification = { jsonrpc: "2.0", method, params };
    this.writeJsonLine(socket, notif);
  }

  private writeJsonLine(socket: Socket<ConnectionState>, payload: unknown): void {
    const pending = this.connections.get(socket)?.pendingWrites;
    if (!pending) return;
    pending.push(Buffer.from(`${JSON.stringify(payload)}\n`));
    if (pending.length === 1) this.flushWrites(socket);
  }

  private flushWrites(socket: Socket<ConnectionState>): void {
    const pending = this.connections.get(socket)?.pendingWrites;
    if (!pending) return;
    try {
      for (let frame = pending[0]; frame; frame = pending[0]) {
        const written = socket.write(frame);
        if (written < 0) {
          pending.length = 0;
          return;
        }
        if (written < frame.length) {
          pending[0] = frame.subarray(written);
          return;
        }
        pending.shift();
      }
    } catch {
      // Socket closed concurrently.
      pending.length = 0;
    }
  }
}

function requireNonEmptyString(value: unknown, message: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new RpcFailure(RPC_INVALID_PARAMS, message);
  }
  return value;
}

function requireObject<T>(value: unknown, message: string): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RpcFailure(RPC_INVALID_PARAMS, message);
  }
  return value as T;
}

function safeUnlink(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      // Ignore cleanup errors during shutdown.
    }
  }
}
