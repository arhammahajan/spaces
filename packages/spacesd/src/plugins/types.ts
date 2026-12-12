import type {
  LiveMCPServer,
  ResetCredits,
  TokenUsage,
  TurnUsage,
  UsageLimitWindow,
} from "@spaces/types";
import type {
  SessionTransferRequest,
  SessionTransferResult,
} from "./helpers/transfer";
import type { VendorSessionLookup } from "../resurrect/capture";

export type { SessionTransferRequest, SessionTransferResult };

export type AccessLevel = "read-only" | "default" | "auto" | "full";

export type ProfileKind = "subscription" | "api_key" | "router" | "custom";
export type ProfileIsolationMode = "isolated" | "auth_overlay" | "credential_only";

export interface ProfileDiagnostic {
  agent: string;
  name: string;
  path: string;
  severity: "error" | "warning";
  code:
    | "invalid_json"
    | "unknown_agent"
    | "invalid_field"
    | "disabled"
    | "dangling_symlink"
    | "insecure_permissions"
    | "symlinked_auth_file";
  message: string;
}

export interface HarnessProfileConfig {
  agent: string;
  name: string;
  displayName?: string;
  enabled: boolean;
  binaryPath?: string;
  homePath?: string;
  shadowHomePath?: string;
  env: Record<string, string>;
  prependArgs: string[];
  router: boolean;
  overlay?: boolean;
  kind?: ProfileKind;
  isolationMode?: ProfileIsolationMode;
}

export interface InteractiveLaunchRequest {
  cwd: string;
  profile?: string;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  extraArgs?: string[];
  noRouter?: boolean;
  homeDir?: string;
  spacesDir?: string;
  env?: Record<string, string | undefined>;
}

export interface InteractiveLaunchSpec {
  argv: string[];
  env: Record<string, string>;
  unsetEnv: string[];
  cwd: string;
  shadowHome?: string;
  configDir?: string;
  overlay?: boolean;
  isolationMode?: ProfileIsolationMode;
}

export interface SharedHomeRel {
  base: "home" | "data";
  rel: string;
}

export interface ProfileOverlayLink {
  shadowRel: string;
  homeRel?: string;
  dotfilesRel?: string;
  dirOnly?: boolean;
  base?: boolean;
}

export interface ProfileHomeLayout {
  sharedHomeRel?: SharedHomeRel;
  overlayLinks?: readonly ProfileOverlayLink[];
  privateFiles?: readonly string[];
}

export interface ProfilePrepareContext {
  launch: InteractiveLaunchSpec;
  realHome: string;
  spacesDir: string;
  env: Record<string, string | undefined>;
  profileName?: string;
}

export interface HeadlessStartRequest {
  threadId: string;
  cwd: string;
  profile?: string;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  extraArgs?: string[];
  noRouter?: boolean;
  homeDir?: string;
  spacesDir?: string;
  env?: Record<string, string | undefined>;
}

export type HeadlessTurnEvent =
  | { type: "session_init"; sessionId: string; model?: string }
  | { type: "text_delta"; text: string }
  | { type: "tool_use"; id?: string; name: string; input?: unknown }
  | { type: "tool_result"; id?: string; output?: string; isError?: boolean }
  | { type: "permission_request"; id?: string; tool: string; description?: string }
  | {
      type: "completed";
      sessionId?: string;
      replyPreview?: string;
      model?: string;
      usage?: TurnUsage;
    }
  | { type: "failed"; code: string; message: string; retryable: boolean };

export interface HeadlessTurnResult {
  sessionId?: string;
  replyPreview?: string;
  model?: string;
  usage?: TurnUsage;
}

export interface HeadlessSession {
  readonly agent: string;
  readonly threadId: string;
  getSessionId(): string | undefined;
  isRunning(): boolean;
  sendTurn(
    prompt: string,
    onEvent?: (event: HeadlessTurnEvent) => void,
  ): Promise<HeadlessTurnResult>;
  cancel(reason?: string): Promise<void>;
  stopAndFlush(): Promise<{ sessionId?: string; usage?: TurnUsage }>;
}

export interface DeltaCursor {
  sessionPath: string;
  byteOffset: number;
  partialLine?: string;
}

export interface ParsedDiskTurn {
  role: "user" | "assistant";
  text: string;
  timestampMs?: number;
  model?: string;
  stopReason?: string;
  usage?: TurnUsage;
}

export interface DeltaReadResult {
  nextCursor: DeltaCursor;
  turns: ParsedDiskTurn[];
  title?: string;
  model?: string;
  usage?: TurnUsage;
}

export interface StopAndFlushOptions {
  sessionId?: string;
  cwd: string;
  profile?: string;
  configDir?: string;
  cursor?: DeltaCursor;
  headlessSession?: HeadlessSession | null;
  stopInteractive?: () => Promise<void> | void;
}

export interface ConversationListOptions {
  homeDir: string;
  profile?: string;
  includeArchived?: boolean;
}

export interface ConversationRecord {
  id: string;
  agent: string;
  app?: string;
  profile?: string;
  cwd?: string;
  title?: string;
  firstMessage?: string;
  lastMessage?: string;
  model?: string;
  sourcePath: string;
  resumeTarget?: string;
  createdAtMs: number;
  updatedAtMs: number;
  messageCount: number;
  archived?: boolean;
}

export interface ParsedLogMessage {
  role: "user" | "assistant" | "system" | "tool";
  text: string;
  timestampMs?: number;
  model?: string;
}

export class HeadlessUnsupportedError extends Error {
  readonly agent: string;

  constructor(agent: string, detail?: string) {
    super(
      detail
        ? `Headless execution is not supported for agent "${agent}": ${detail}`
        : `Headless execution is not supported for agent "${agent}"`,
    );
    this.name = "HeadlessUnsupportedError";
    this.agent = agent;
  }
}

export interface HarnessPluginSpec {
  id: string;
  aliases: string[];
  displayApp: string;
  cliDisplayApp: string;
  binary: string;
  screenManifestId: string;
  oscAuthority: boolean;
  resumeFlag?: string;
  resumeSubcommand?: string;
  positionalResume: boolean;
  uniqueExplicitSessions: boolean;
  worktreeOnly?: boolean;
  titlePrefixes: string[];
  mcpTargets: string[];
  profileLayout?: ProfileHomeLayout;
}

export interface UsageRecordInput {
  filePath: string;
  dedupeKey?: string;
  provider: string;
  profile?: string;
  sessionId: string;
  cwd?: string;
  model: string;
  rateModel?: string;
  speed?: "standard" | "fast" | "ultrafast";
  tsMs: number;
  uncachedInput: number;
  cachedInput: number;
  cacheCreation: number;
  outputTokens: number;
  reasoningTokens: number;
  reportedCostUsd?: number;
  tools?: string[];
}

export interface CachedFileUsage {
  path: string;
  provider: string;
  size: number;
  mtimeNs: string;
  resumeOffset: number;
  guardHash: string;
  stateJson?: string;
  records: UsageRecordInput[];
}

export interface UsageFileCache {
  get(filePath: string): CachedFileUsage | undefined;
  put(entry: CachedFileUsage): void;
}

export interface UsageScanOptions {
  homeDir: string;
  profile?: string;
  sinceMs?: number;
  isRealHome: boolean;
  cache?: UsageFileCache;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
}

export interface SessionTelemetryQuery {
  pid: number;
  agentPid: number;
  cwd: string;
  sessionId?: string;
  profile?: string;
  homeDir: string;
  configRoots: string[];
  cmdline: string[];
  openFiles: string[];
  slowTick: boolean;
  signal?: AbortSignal;
}

export interface SessionMetrics {
  sessionId?: string;
  model?: string;
  configuredModel?: string;
  effort?: string;
  summary?: string;
  currentTask?: string;
  usage: TokenUsage;
  contextTokens: number;
  contextWindow: number;
  turnCount: number;
  compactions: number;
  costUsd?: number;
  memoryFiles?: number;
  memoryLines?: number;
  tokenHistory?: number[];
  contextHistory?: number[];
}

export interface QuotaQuery {
  profile: string;
  displayName?: string;
  homeDir: string;
  realHomeDir: string;
  isDefault: boolean;
  env?: Record<string, string | undefined>;
  binaryPath?: string;
  /** `"live"` probes remote APIs; `"localOnly"` reads only local caches/transcripts. */
  mode?: "live" | "localOnly";
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}

export type LimitUnavailableReason =
  | "unsupported"
  | "missing_credentials"
  | "probe_failed"
  | "rate_limited";

export interface ProviderUsageLimits {
  provider: string;
  profile: string;
  displayName?: string;
  email?: string;
  plan?: string;
  source: string;
  observedAtMs: number;
  /** SHA-256 fingerprint for cross-profile dedup (never raw tokens). */
  credentialFingerprint?: string;
  windows: UsageLimitWindow[];
  resetCredits?: ResetCredits;
  unavailable?: {
    reason: LimitUnavailableReason;
    message: string;
  };
}

export interface ProcessInfoLite {
  pid: number;
  ppid: number;
  cmdline: string[];
  cwd: string;
  rssKb: number;
}

export interface ProcessSnapshotLike {
  processes: ReadonlyMap<number, ProcessInfoLite>;
  childrenByPid: ReadonlyMap<number, readonly number[]>;
  getOpenFiles(pid: number): string[];
}

/**
 * Overarching TypeScript HarnessPlugin contract. Every provider implements
 * this single interface and normalizes its launch, resume, discovery,
 * conversation-store, telemetry/usage/quota, and headless-execution quirks
 * to these types.
 */
export interface HarnessPlugin {
  readonly spec: HarnessPluginSpec;

  resumeArgs(sessionId: string): string[];
  discoverLiveSessionId?(pid: number): string;
  resolveVendorSession?: VendorSessionLookup;

  storePaths?(homeDir: string): string[];
  listConversations?(
    opts: ConversationListOptions,
  ): Promise<ConversationRecord[]> | ConversationRecord[];
  parseLog?(sourcePath: string): Promise<ParsedLogMessage[]> | ParsedLogMessage[];

  /** Historical token & cost usage scanner (feeds SQLite usage store & burndown). */
  readUsage?(opts: UsageScanOptions): Promise<UsageRecordInput[]> | UsageRecordInput[];
  /** Live per-pane session metrics (context window fill, compaction count, active tokens). */
  readSessionTelemetry?(
    q: SessionTelemetryQuery,
  ): Promise<SessionMetrics | null> | SessionMetrics | null;
  /** Account/profile rate-limit windows & reset credits (monitor + limits panels). */
  readQuota?(
    q: QuotaQuery,
  ): Promise<ProviderUsageLimits | null> | ProviderUsageLimits | null;
  /** Provider-specific quota window normalization/suppression hints. */
  normalizeQuotaWindows?(windows: UsageLimitWindow[]): UsageLimitWindow[];
  /** Live MCP server/thread discovery from the shared OS process snapshot. */
  collectLiveMcp?(snapshot: ProcessSnapshotLike): LiveMCPServer[];

  /** Optional provider-specific viewport title extractor (overrides generic prompt extraction). */
  extractViewportTitle?(viewport: string): string;
  /**
   * Optional provider-specific OSC pane title extractor returning a non-empty
   * title only when the harness has emitted an assigned conversation title
   * (never generic app self-names or shell/host titles). `cwd` helps parsers
   * whose default title embeds the working-directory basename.
   */
  extractAssignedOscTitle?(oscTitle: string, cwd?: string): string;
  /**
   * Optional predicate reporting whether a visibly-idle viewport represents a
   * brand-new or cleared welcome screen with no submitted prompt yet, preventing
   * startup spinners from synthesizing a false `done` transition.
   */
  isFreshIdleViewport?(viewport: string): boolean;

  prepareLaunchAsync?(req: InteractiveLaunchRequest): Promise<void>;
  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec;
  prepareProfileHome?(ctx: ProfilePrepareContext): void;
  transferSession?(req: SessionTransferRequest): SessionTransferResult;
  startHeadless(req: HeadlessStartRequest): HeadlessSession;
  stopAndFlush(opts: StopAndFlushOptions): Promise<DeltaReadResult | null>;
  readDelta(
    sessionId: string,
    cwd: string,
    cursor?: DeltaCursor,
    configDir?: string,
  ): DeltaReadResult;
}
