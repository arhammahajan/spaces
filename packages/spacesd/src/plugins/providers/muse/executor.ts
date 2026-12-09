import type {
  ApprovalHandler,
  FoldedItem,
  MuseClientSpawnOptions,
  ResumeSessionOptions,
  SendUserTurnOptions,
  StartSessionOptions,
  TurnOutcome,
} from "@muse-code/sdk";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

export type MuseApprovalMode = NonNullable<StartSessionOptions["approvalMode"]>;
export type MuseReasoningEffort = NonNullable<SendUserTurnOptions<unknown>["reasoningEffort"]>;

export interface MuseItemDeltaLike {
  readonly delta: string;
  readonly field?: string;
  readonly itemId: string;
}

/**
 * Minimal structural interface satisfied by `@muse-code/sdk`'s `Turn` handle
 * (allowing deterministic mock turns in unit tests).
 */
export interface MuseSdkTurnLike {
  readonly turnId: string;
  readonly completed: Promise<TurnOutcome>;
  items(): AsyncIterable<FoldedItem>;
  deltas(): AsyncIterable<MuseItemDeltaLike>;
  cancel(): Promise<unknown>;
  interrupt?(): Promise<unknown>;
}

/**
 * Minimal structural interface satisfied by `@muse-code/sdk`'s `Session` handle
 * (allowing deterministic mock sessions in unit tests).
 */
export interface MuseSdkSessionLike {
  readonly sessionId: string;
  sendUserTurn(options: SendUserTurnOptions<unknown>): Promise<MuseSdkTurnLike>;
  setReasoningEffort?(reasoningEffort: MuseReasoningEffort): Promise<unknown>;
  onApproval?(handler: ApprovalHandler): void;
}

/**
 * Minimal structural interface satisfied by `@muse-code/sdk`'s `MuseClient`
 * (allowing deterministic mock clients in unit tests).
 */
export interface MuseSdkClientLike {
  startSession(options?: StartSessionOptions): Promise<MuseSdkSessionLike>;
  resumeSession(options: ResumeSessionOptions): Promise<MuseSdkSessionLike>;
  close(): Promise<void>;
}

/**
 * Normalized configuration derived from `InteractiveLaunchSpec` and Spaces turn
 * options, consumed by `MuseClientFactory` to spawn a `MuseClient` and open or
 * resume a session.
 */
export interface MuseResolvedConfig {
  cwd: string;
  museBin?: string;
  sessionId?: string;
  modelId?: string;
  providerId?: string;
  reasoningEffort?: MuseReasoningEffort;
  approvalMode?: MuseApprovalMode;
  permissionProfile?: string;
  env: NodeJS.ProcessEnv;
}

/**
 * Factory creating a `MuseClient` (defaults to `MuseClient.spawn(...)` from
 * `@muse-code/sdk`).
 */
export type MuseClientFactory = (
  config: MuseResolvedConfig,
) => MuseSdkClientLike | Promise<MuseSdkClientLike>;

/**
 * Options for constructing `MuseHeadlessExecutor` backed by `@muse-code/sdk`.
 */
export interface MuseHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  approvalHandler?: ApprovalHandler;
  clientFactory?: MuseClientFactory;
}

/**
 * Structured error thrown when a Muse Code SDK turn fails, cancels, or aborts.
 */
export class MuseHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "MuseHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

const MUSE_SDK_PACKAGE = "@muse-code/sdk";
const REPLY_PREVIEW_MAX_LEN = 240;

const VALID_REASONING_EFFORTS = new Set<MuseReasoningEffort>([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

const TERMINAL_ITEM_STATUSES = new Set(["completed", "failed", "rejected", "cancelled", "timedOut"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRetryableMessage(message: string): boolean {
  return /rate.?limit|429|overloaded|temporarily|timeout|unavailable|529/i.test(message);
}

function formatMuseModel(providerId?: string, modelId?: string): string | undefined {
  const p = providerId?.trim() || "";
  const m = modelId?.trim() || "";
  if (p && m) {
    return `${p}/${m}`;
  }
  return m || undefined;
}

function parseModelSpec(raw?: string): { providerId?: string; modelId?: string } {
  const trimmed = raw?.trim();
  if (!trimmed) return {};
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    return {
      providerId: trimmed.slice(0, slash).trim(),
      modelId: trimmed.slice(slash + 1).trim(),
    };
  }
  return { modelId: trimmed };
}

function formatReplyPreview(raw: string): string | undefined {
  const collapsed = raw.trim().replace(/\s+/g, " ");
  if (!collapsed) {
    return undefined;
  }
  if (collapsed.length <= REPLY_PREVIEW_MAX_LEN) {
    return collapsed;
  }
  return `${collapsed.slice(0, REPLY_PREVIEW_MAX_LEN - 1)}…`;
}

function buildSdkEnv(launch: InteractiveLaunchSpec): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env };
  for (const key of launch.unsetEnv) {
    delete out[key];
  }
  for (const [k, v] of Object.entries(launch.env)) {
    out[k] = v;
  }
  return out;
}

interface ParsedLaunchFlags {
  model?: string;
  providerId?: string;
  reasoningEffort?: MuseReasoningEffort;
  sessionId?: string;
  permissionProfile?: string;
}

function parseLaunchArgvFlags(argv: readonly string[]): ParsedLaunchFlags {
  let model: string | undefined;
  let providerId: string | undefined;
  let reasoningEffort: MuseReasoningEffort | undefined;
  let sessionId: string | undefined;
  let permissionProfile: string | undefined;

  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (!tok.startsWith("-")) {
      continue;
    }

    if ((tok === "--model" || tok === "-m") && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) model = val;
      continue;
    }
    if (tok.startsWith("--model=")) {
      const val = tok.slice("--model=".length).trim();
      if (val) model = val;
      continue;
    }

    if (tok === "--provider" && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) providerId = val;
      continue;
    }
    if (tok.startsWith("--provider=")) {
      const val = tok.slice("--provider=".length).trim();
      if (val) providerId = val;
      continue;
    }

    if ((tok === "--effort" || tok === "--reasoning-effort") && i + 1 < argv.length) {
      const val = argv[++i]!.trim().toLowerCase() as MuseReasoningEffort;
      if (VALID_REASONING_EFFORTS.has(val)) reasoningEffort = val;
      continue;
    }
    if (tok.startsWith("--effort=") || tok.startsWith("--reasoning-effort=")) {
      const val = tok.slice(tok.indexOf("=") + 1).trim().toLowerCase() as MuseReasoningEffort;
      if (VALID_REASONING_EFFORTS.has(val)) reasoningEffort = val;
      continue;
    }

    if ((tok === "--session" || tok === "--resume" || tok === "-r") && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) sessionId = val;
      continue;
    }
    if (tok.startsWith("--session=") || tok.startsWith("--resume=")) {
      const val = tok.slice(tok.indexOf("=") + 1).trim();
      if (val) sessionId = val;
      continue;
    }

    if (tok === "--permission-profile" && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) permissionProfile = val;
      continue;
    }
    if (tok.startsWith("--permission-profile=")) {
      const val = tok.slice("--permission-profile=".length).trim();
      if (val) permissionProfile = val;
      continue;
    }
  }

  return {
    ...(model ? { model } : {}),
    ...(providerId ? { providerId } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(permissionProfile ? { permissionProfile } : {}),
  };
}

/**
 * Translates a `MusePlugin` `InteractiveLaunchSpec` and Spaces turn options
 * into normalized `@muse-code/sdk` spawn & session configuration.
 */
export function buildMuseSdkConfig(opts: {
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
}): MuseResolvedConfig {
  const parsed = parseLaunchArgvFlags(opts.launch.argv);
  const env = buildSdkEnv(opts.launch);
  const binary = opts.launch.argv[0]?.trim();

  const parsedModel = parseModelSpec(opts.model?.trim() || parsed.model);
  const providerId = parsedModel.providerId || parsed.providerId;
  const modelId = parsedModel.modelId;

  const rawEffort = opts.effort?.trim().toLowerCase() as MuseReasoningEffort | undefined;
  const reasoningEffort =
    rawEffort && VALID_REASONING_EFFORTS.has(rawEffort) ? rawEffort : parsed.reasoningEffort;

  const sessionId = opts.sessionId?.trim() || parsed.sessionId;

  let approvalMode: MuseApprovalMode | undefined;
  switch (opts.accessLevel) {
    case "read-only":
      approvalMode = "denyUnmatched";
      break;
    case "auto":
      approvalMode = "promptUnmatched";
      break;
    case "full":
      approvalMode = "allowAll";
      break;
    case "default":
      approvalMode = "onRequest";
      break;
    default:
      break;
  }

  return {
    cwd: opts.launch.cwd,
    ...(binary && binary !== "muse" ? { museBin: binary } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(modelId ? { modelId } : {}),
    ...(providerId ? { providerId } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(approvalMode ? { approvalMode } : {}),
    ...(parsed.permissionProfile ? { permissionProfile: parsed.permissionProfile } : {}),
    env,
  };
}

async function loadMuseSdk(): Promise<typeof import("@muse-code/sdk")> {
  // Keep the module specifier opaque to Bun's AOT CJS bytecode bundler for
  // consistent lazy loading alongside the other headless SDKs.
  return (await import(MUSE_SDK_PACKAGE)) as typeof import("@muse-code/sdk");
}

async function createDefaultMuseClient(config: MuseResolvedConfig): Promise<MuseSdkClientLike> {
  const { MuseClient } = await loadMuseSdk();
  const spawnOptions: MuseClientSpawnOptions = {
    ...(config.museBin ? { museBin: config.museBin } : {}),
    cwd: config.cwd,
    env: config.env,
    clientInfo: { name: "spacesd", version: "0.1.0" },
  };
  return (await MuseClient.spawn(spawnOptions)) as unknown as MuseSdkClientLike;
}

function mapMuseUsage(rawUsage: unknown): TurnUsage | undefined {
  if (!isRecord(rawUsage)) {
    return undefined;
  }
  const inputTokens = finiteNumber(rawUsage.inputTokens) ?? 0;
  const outputTokens = finiteNumber(rawUsage.outputTokens) ?? 0;
  const reasoningTokens = Math.min(finiteNumber(rawUsage.reasoningTokens) ?? 0, outputTokens);
  const cacheReadTokens =
    finiteNumber(rawUsage.cacheReadTokens) ?? finiteNumber(rawUsage.cachedTokens) ?? 0;
  const cacheWriteTokens = finiteNumber(rawUsage.cacheWriteTokens) ?? 0;

  if (
    inputTokens === 0 &&
    outputTokens === 0 &&
    reasoningTokens === 0 &&
    cacheReadTokens === 0 &&
    cacheWriteTokens === 0
  ) {
    return undefined;
  }

  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    reasoning_tokens: reasoningTokens,
    cache_read_tokens: cacheReadTokens,
    cache_write_tokens: cacheWriteTokens,
    cost_usd: 0,
    cost_priced: false,
  };
}

function addUsage(base: TurnUsage | undefined, delta: TurnUsage): TurnUsage {
  if (!base) {
    return { ...delta };
  }
  const costUsd = base.cost_usd + delta.cost_usd;
  return {
    input_tokens: base.input_tokens + delta.input_tokens,
    output_tokens: base.output_tokens + delta.output_tokens,
    reasoning_tokens: base.reasoning_tokens + delta.reasoning_tokens,
    cache_read_tokens: base.cache_read_tokens + delta.cache_read_tokens,
    cache_write_tokens: base.cache_write_tokens + delta.cache_write_tokens,
    cost_usd: costUsd,
    cost_priced: base.cost_priced || delta.cost_priced || costUsd > 0,
  };
}

function parseToolArgs(raw?: string): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (error: Error) => void;
}

/**
 * Headless Muse Code executor backed by `@muse-code/sdk`
 * (`MuseClient.spawn()` + `startSession()` / `resumeSession()` + `sendUserTurn()`),
 * normalizing MSP turn deltas, items, approvals, and outcomes into Spaces
 * `HeadlessSession` turns.
 */
export class MuseHeadlessExecutor implements HeadlessSession {
  readonly agent = "muse";
  readonly threadId: string;

  private readonly config: MuseResolvedConfig;
  private readonly approvalHandler?: ApprovalHandler;
  private readonly clientFactory: MuseClientFactory;
  private readonly pendingQueue: QueuedTurn[] = [];

  private sdkClient: MuseSdkClientLike | null = null;
  private sdkSession: MuseSdkSessionLike | null = null;
  private sessionId: string | undefined;
  private sessionInitEmitted = false;
  private cumulativeUsage: TurnUsage | undefined;
  private activeTurn: MuseSdkTurnLike | null = null;
  private activeRunning = false;
  private activeAborted = false;
  private activeTurnDone: Promise<void> | null = null;
  private activeCancelReason: string | undefined;
  private activeOnEvent: ((event: HeadlessTurnEvent) => void) | undefined;
  private pumping = false;
  private stopped = false;

  constructor(options: MuseHeadlessExecutorOptions) {
    this.threadId = options.threadId;
    this.config = buildMuseSdkConfig({
      launch: options.launch,
      sessionId: options.sessionId,
      accessLevel: options.accessLevel,
      model: options.model,
      effort: options.effort,
    });
    this.sessionId = this.config.sessionId;
    this.approvalHandler = options.approvalHandler;
    this.clientFactory = options.clientFactory ?? createDefaultMuseClient;
  }

  getSessionId(): string | undefined {
    return this.sdkSession?.sessionId || this.sessionId;
  }

  isRunning(): boolean {
    return this.activeRunning;
  }

  sendTurn(
    prompt: string,
    onEvent?: (event: HeadlessTurnEvent) => void,
  ): Promise<HeadlessTurnResult> {
    if (this.stopped) {
      return Promise.reject(
        new MuseHeadlessError("session_stopped", "Muse headless session has been stopped"),
      );
    }

    return new Promise<HeadlessTurnResult>((resolve, reject) => {
      this.pendingQueue.push({ prompt, onEvent, resolve, reject });
      if (!this.pumping) {
        void this.pumpQueue();
      }
    });
  }

  async cancel(reason?: string): Promise<void> {
    const msg = reason ? `Turn cancelled: ${reason}` : "Turn cancelled";
    this.activeCancelReason = msg;
    this.activeAborted = true;

    while (this.pendingQueue.length > 0) {
      const queued = this.pendingQueue.shift()!;
      queued.reject(new MuseHeadlessError("cancelled", msg, false));
    }

    if (this.activeTurn) {
      await Promise.resolve(this.activeTurn.cancel()).catch(() => {});
    }
    if (this.activeTurnDone) {
      await this.activeTurnDone.catch(() => {});
    }
  }

  async stopAndFlush(): Promise<{ sessionId?: string; usage?: TurnUsage }> {
    this.stopped = true;
    await this.cancel("session stopped");
    const resolvedSessionId = this.getSessionId();
    if (this.sdkClient) {
      await Promise.resolve(this.sdkClient.close()).catch(() => {});
      this.sdkClient = null;
      this.sdkSession = null;
    }
    return {
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(this.cumulativeUsage ? { usage: { ...this.cumulativeUsage } } : {}),
    };
  }

  private buildWrappedApprovalHandler(): ApprovalHandler | undefined {
    if (!this.approvalHandler) {
      return undefined;
    }
    const inner = this.approvalHandler;
    return async (request) => {
      const reqObj = request as unknown as Record<string, unknown>;
      const id = typeof reqObj.approvalId === "string" ? reqObj.approvalId : undefined;
      const tool =
        (typeof reqObj.tool === "string" && reqObj.tool) ||
        (typeof reqObj.action === "string" && reqObj.action) ||
        "approval";
      const description =
        typeof reqObj.summary === "string"
          ? reqObj.summary
          : typeof reqObj.reason === "string"
            ? reqObj.reason
            : undefined;
      try {
        this.activeOnEvent?.({
          type: "permission_request",
          ...(id ? { id } : {}),
          tool,
          ...(description ? { description } : {}),
        });
      } catch {
        // Isolate listener exceptions.
      }
      return inner(request);
    };
  }

  private async ensureSession(): Promise<MuseSdkSessionLike> {
    if (!this.sdkClient) {
      this.sdkClient = await this.clientFactory(this.config);
    }
    if (!this.sdkSession) {
      const wrappedApproval = this.buildWrappedApprovalHandler();
      if (this.sessionId) {
        try {
          this.sdkSession = await this.sdkClient.resumeSession({
            sessionId: this.sessionId,
            ...(wrappedApproval ? { onApproval: wrappedApproval } : {}),
          });
        } catch {
          this.sdkSession = await this.sdkClient.startSession({
            sessionId: this.sessionId,
            workspaceRoot: this.config.cwd,
            ...(this.config.modelId ? { modelId: this.config.modelId } : {}),
            ...(this.config.providerId ? { providerId: this.config.providerId } : {}),
            ...(this.config.approvalMode ? { approvalMode: this.config.approvalMode } : {}),
            ...(this.config.permissionProfile
              ? { permissionProfile: this.config.permissionProfile }
              : {}),
          });
          if (wrappedApproval && this.sdkSession.onApproval) {
            this.sdkSession.onApproval(wrappedApproval);
          }
        }
      } else {
        this.sdkSession = await this.sdkClient.startSession({
          workspaceRoot: this.config.cwd,
          ...(this.config.modelId ? { modelId: this.config.modelId } : {}),
          ...(this.config.providerId ? { providerId: this.config.providerId } : {}),
          ...(this.config.approvalMode ? { approvalMode: this.config.approvalMode } : {}),
          ...(this.config.permissionProfile
            ? { permissionProfile: this.config.permissionProfile }
            : {}),
        });
        if (wrappedApproval && this.sdkSession.onApproval) {
          this.sdkSession.onApproval(wrappedApproval);
        }
      }

      if (this.sdkSession.sessionId) {
        this.sessionId = this.sdkSession.sessionId;
      }
      if (this.config.reasoningEffort && this.sdkSession.setReasoningEffort) {
        await Promise.resolve(
          this.sdkSession.setReasoningEffort(this.config.reasoningEffort),
        ).catch(() => {});
      }
    }

    return this.sdkSession;
  }

  private async pumpQueue(): Promise<void> {
    this.pumping = true;
    try {
      while (this.pendingQueue.length > 0) {
        const next = this.pendingQueue.shift()!;
        try {
          const result = await this.executeSingleTurn(next.prompt, next.onEvent);
          next.resolve(result);
        } catch (err) {
          next.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  private async executeSingleTurn(
    prompt: string,
    onEvent?: (event: HeadlessTurnEvent) => void,
  ): Promise<HeadlessTurnResult> {
    const emit = (ev: HeadlessTurnEvent): void => {
      if (!onEvent) return;
      try {
        onEvent(ev);
      } catch {
        // Isolate listener exceptions from SDK stream processing.
      }
    };

    this.activeRunning = true;
    this.activeAborted = false;
    this.activeCancelReason = undefined;
    this.activeOnEvent = emit;

    let markTurnDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      markTurnDone = resolve;
    });
    this.activeTurnDone = donePromise;

    let failedEventEmitted = false;
    const emitFailedOnce = (code: string, message: string, retryable: boolean): void => {
      if (failedEventEmitted) return;
      failedEventEmitted = true;
      emit({ type: "failed", code, message, retryable });
    };

    let streamedText = "";
    const assistantTexts = new Map<string, string>();
    const emittedToolUseIds = new Set<string>();
    const emittedToolResultIds = new Set<string>();
    const configuredModel = formatMuseModel(this.config.providerId, this.config.modelId);

    try {
      const session = await this.ensureSession();

      if (this.activeAborted) {
        const reason = this.activeCancelReason ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new MuseHeadlessError("cancelled", reason, false);
      }

      if (session.sessionId) {
        this.sessionId = session.sessionId;
      }

      if (!this.sessionInitEmitted && this.sessionId) {
        this.sessionInitEmitted = true;
        emit({
          type: "session_init",
          sessionId: this.sessionId,
          ...(configuredModel ? { model: configuredModel } : {}),
        });
      }

      const turn = await session.sendUserTurn({
        input: [{ type: "text", text: prompt }],
        ...(this.config.reasoningEffort ? { reasoningEffort: this.config.reasoningEffort } : {}),
      });
      this.activeTurn = turn;

      const deltaPump = (async () => {
        for await (const delta of turn.deltas()) {
          if (this.activeAborted) break;
          if ((!delta.field || delta.field === "text") && delta.delta.length > 0) {
            streamedText += delta.delta;
            emit({ type: "text_delta", text: delta.delta });
          }
        }
      })();

      const itemPump = (async () => {
        for await (const item of turn.items()) {
          if (this.activeAborted) break;
          if (item.kind === "agentMessage") {
            if (typeof item.text === "string" && item.text.length > 0) {
              assistantTexts.set(item.itemId, item.text);
            }
          } else if (item.kind === "toolCall") {
            const id = item.callId || item.itemId;
            if (!emittedToolUseIds.has(id)) {
              emittedToolUseIds.add(id);
              const parsedArgs = parseToolArgs(item.args);
              emit({
                type: "tool_use",
                id,
                name: item.tool || "tool",
                ...(parsedArgs !== undefined ? { input: parsedArgs } : {}),
              });
            }
            const itemStatus = String(item.status);
            if (TERMINAL_ITEM_STATUSES.has(itemStatus) && !emittedToolResultIds.has(id)) {
              emittedToolResultIds.add(id);
              const isError =
                itemStatus === "failed" ||
                itemStatus === "rejected" ||
                itemStatus === "cancelled" ||
                itemStatus === "timedOut";
              const output =
                (isError && item.failureReason) ||
                item.visibleOutput ||
                item.failureReason ||
                "";
              emit({
                type: "tool_result",
                id,
                ...(output ? { output } : {}),
                isError,
              });
            }
          }
        }
      })();

      const [outcome] = await Promise.all([
        turn.completed,
        deltaPump.catch(() => {}),
        itemPump.catch(() => {}),
      ]);

      if (this.activeAborted) {
        const reason = this.activeCancelReason ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new MuseHeadlessError("cancelled", reason, false);
      }

      if (outcome.kind === "terminalUnknown") {
        const msg = "Muse host exited before turn completed";
        emitFailedOnce("host_died", msg, true);
        throw new MuseHeadlessError("host_died", msg, true);
      }

      if (outcome.kind === "unqueued") {
        const reason = this.activeCancelReason ?? "Turn unqueued before starting";
        emitFailedOnce("cancelled", reason, false);
        throw new MuseHeadlessError("cancelled", reason, false);
      }

      const usage = mapMuseUsage(outcome.params.usage);
      if (usage) {
        this.cumulativeUsage = addUsage(this.cumulativeUsage, usage);
      }

      if (outcome.params.terminal === "cancelled") {
        const reason = this.activeCancelReason ?? outcome.params.reason ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new MuseHeadlessError("cancelled", reason, false);
      }

      if (outcome.params.terminal === "failed") {
        const code = outcome.params.error?.kind || "muse_error";
        const message =
          outcome.params.error?.message ||
          outcome.params.reason ||
          "Muse Code turn failed";
        const retryable =
          typeof outcome.params.error?.retryable === "boolean"
            ? outcome.params.error.retryable
            : isRetryableMessage(message);
        emitFailedOnce(code, message, retryable);
        throw new MuseHeadlessError(code, message, retryable);
      }

      const resolvedSessionId = this.getSessionId();
      const rawReply = streamedText || Array.from(assistantTexts.values()).join("\n");
      const replyPreview = formatReplyPreview(rawReply);

      const turnResult: HeadlessTurnResult = {
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        ...(replyPreview ? { replyPreview } : {}),
        ...(configuredModel ? { model: configuredModel } : {}),
        ...(usage ? { usage } : {}),
      };
      emit({ type: "completed", ...turnResult });
      return turnResult;
    } catch (err) {
      if (this.activeAborted) {
        const reason = this.activeCancelReason ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new MuseHeadlessError("cancelled", reason, false);
      }
      if (err instanceof MuseHeadlessError) {
        emitFailedOnce(err.code, err.message, err.retryable);
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const retryable = isRetryableMessage(message);
      emitFailedOnce("muse_sdk_error", message, retryable);
      throw new MuseHeadlessError("muse_sdk_error", message, retryable);
    } finally {
      this.activeTurn = null;
      this.activeRunning = false;
      this.activeAborted = false;
      this.activeCancelReason = undefined;
      this.activeOnEvent = undefined;
      if (this.activeTurnDone === donePromise) {
        this.activeTurnDone = null;
      }
      markTurnDone();
    }
  }
}
