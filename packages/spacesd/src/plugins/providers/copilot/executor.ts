import type {
  AssistantMessageEvent,
  CreateSessionOptions,
  MessageOptions,
  PermissionHandler,
  PermissionMode,
  ResumeSessionOptions,
  SessionEvent,
  SessionEventHandler,
} from "@microsoft/copilot-sdk";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

/**
 * Minimal structural interface satisfied by `@microsoft/copilot-sdk`'s
 * `CopilotSession` (allowing deterministic mock sessions in unit tests).
 */
export interface CopilotSdkSessionLike {
  readonly sessionId: string;
  on(handler: SessionEventHandler): () => void;
  sendAndWait(options: MessageOptions, timeout?: number): Promise<AssistantMessageEvent | undefined>;
  abort(): Promise<void>;
  disconnect(): Promise<void>;
}

/**
 * Minimal structural interface satisfied by `@microsoft/copilot-sdk`'s
 * `CopilotClient` (allowing deterministic mock clients in unit tests).
 */
export interface CopilotSdkClientLike {
  start?(): Promise<void>;
  createSession(options?: CreateSessionOptions): Promise<CopilotSdkSessionLike>;
  resumeSession(sessionId: string, options?: ResumeSessionOptions): Promise<CopilotSdkSessionLike>;
  stop(): Promise<Error[] | void>;
}

/**
 * Normalized configuration derived from `InteractiveLaunchSpec` and Spaces turn
 * options, consumed by `CopilotClientFactory` to construct a `CopilotClient`
 * and configure its session.
 */
export interface CopilotResolvedConfig {
  cwd: string;
  cliPath?: string;
  sessionId?: string;
  model?: string;
  reasoningEffort?: string;
  permissionMode?: PermissionMode;
  allowAll?: boolean;
  env: Record<string, string | undefined>;
  hasCustomEnv: boolean;
}

/**
 * Factory creating a `CopilotClient` (defaults to `new CopilotClient(...)` from
 * `@microsoft/copilot-sdk`).
 */
export type CopilotClientFactory = (
  config: CopilotResolvedConfig,
) => CopilotSdkClientLike | Promise<CopilotSdkClientLike>;

/**
 * Options for constructing `CopilotHeadlessExecutor` backed by `@microsoft/copilot-sdk`.
 */
export interface CopilotHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  permissionHandler?: PermissionHandler;
  turnTimeoutMs?: number;
  clientFactory?: CopilotClientFactory;
}

/**
 * Structured error thrown when a Copilot SDK turn fails, cancels, or aborts.
 */
export class CopilotHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "CopilotHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

const COPILOT_SDK_PACKAGE = "@microsoft/copilot-sdk";
const DEFAULT_TURN_TIMEOUT_MS = 10 * 60 * 1000;
const REPLY_PREVIEW_MAX_LEN = 240;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRetryableMessage(message: string): boolean {
  return /rate.?limit|429|overloaded|temporarily|timeout|unavailable|529|capacity/i.test(message);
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

function buildSdkEnv(launch: InteractiveLaunchSpec): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...process.env };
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
  effort?: string;
  sessionId?: string;
  allowAll?: boolean;
}

function parseLaunchArgvFlags(argv: readonly string[]): ParsedLaunchFlags {
  let model: string | undefined;
  let effort: string | undefined;
  let sessionId: string | undefined;
  let allowAll: boolean | undefined;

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

    if ((tok === "--effort" || tok === "--reasoning-effort") && i + 1 < argv.length) {
      const val = argv[++i]!.trim().toLowerCase();
      if (val) effort = val;
      continue;
    }
    if (tok.startsWith("--effort=") || tok.startsWith("--reasoning-effort=")) {
      const val = tok.slice(tok.indexOf("=") + 1).trim().toLowerCase();
      if (val) effort = val;
      continue;
    }

    if ((tok === "--resume" || tok === "-r" || tok === "--session") && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) sessionId = val;
      continue;
    }
    if (tok.startsWith("--resume=") || tok.startsWith("--session=")) {
      const val = tok.slice(tok.indexOf("=") + 1).trim();
      if (val) sessionId = val;
      continue;
    }

    if (tok === "--allow-all-tools" || tok === "--allow-all" || tok === "--yolo") {
      allowAll = true;
      continue;
    }
  }

  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(allowAll ? { allowAll } : {}),
  };
}

/**
 * Translates a `CopilotPlugin` `InteractiveLaunchSpec` and Spaces turn options
 * into normalized `@microsoft/copilot-sdk` client & session configuration.
 */
export function buildCopilotSdkConfig(opts: {
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
}): CopilotResolvedConfig {
  const parsed = parseLaunchArgvFlags(opts.launch.argv);
  const env = buildSdkEnv(opts.launch);
  const binary = opts.launch.argv[0]?.trim();

  const model =
    opts.model?.trim() || parsed.model || opts.launch.env.COPILOT_MODEL?.trim() || undefined;
  const reasoningEffort = opts.effort?.trim().toLowerCase() || parsed.effort;
  const sessionId = opts.sessionId?.trim() || parsed.sessionId;

  let permissionMode: PermissionMode | undefined;
  let allowAll = false;
  switch (opts.accessLevel) {
    case "full":
      permissionMode = "allow-all";
      allowAll = true;
      break;
    case "auto":
      permissionMode = "assisted";
      break;
    case "read-only":
    case "default":
      permissionMode = "manual";
      break;
    default:
      if (parsed.allowAll) {
        permissionMode = "allow-all";
        allowAll = true;
      }
      break;
  }

  const hasCustomEnv =
    Object.keys(opts.launch.env).length > 0 || opts.launch.unsetEnv.length > 0;

  return {
    cwd: opts.launch.cwd,
    ...(binary && binary !== "copilot" ? { cliPath: binary } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(allowAll ? { allowAll: true } : {}),
    env,
    hasCustomEnv,
  };
}

async function loadCopilotSdk(): Promise<typeof import("@microsoft/copilot-sdk")> {
  // Keep the module specifier opaque to Bun's AOT CJS bytecode bundler so
  // `@microsoft/copilot-sdk` (and its native `koffi` bindings) load lazily at
  // runtime without breaking CJS bytecode compilation.
  return (await import(COPILOT_SDK_PACKAGE)) as typeof import("@microsoft/copilot-sdk");
}

async function createDefaultCopilotClient(
  config: CopilotResolvedConfig,
): Promise<CopilotSdkClientLike> {
  const { CopilotClient, RuntimeConnection } = await loadCopilotSdk();
  const runtime =
    config.cliPath || config.hasCustomEnv
      ? RuntimeConnection.forSpawnedStdio({
          ...(config.cliPath ? { path: config.cliPath } : {}),
          workingDirectory: config.cwd,
          env: config.env,
        })
      : RuntimeConnection.forDefault();

  const client = new CopilotClient({
    mode: "coding-agent",
    runtime,
  });
  await client.start();
  return client as unknown as CopilotSdkClientLike;
}

function extractCopilotUsage(raw: Record<string, unknown>): TurnUsage | undefined {
  const inputTokens = finiteNumber(raw.inputTokens) ?? 0;
  const outputTokens = finiteNumber(raw.outputTokens) ?? 0;
  const cacheReadTokens = finiteNumber(raw.cacheReadTokens) ?? 0;
  const cacheWriteTokens = finiteNumber(raw.cacheWriteTokens) ?? 0;
  const reasoningTokens = Math.min(finiteNumber(raw.reasoningTokens) ?? 0, outputTokens);
  const costUsd = finiteNumber(raw.cost) ?? 0;

  if (
    inputTokens === 0 &&
    outputTokens === 0 &&
    reasoningTokens === 0 &&
    cacheReadTokens === 0 &&
    cacheWriteTokens === 0 &&
    costUsd === 0
  ) {
    return undefined;
  }

  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    reasoning_tokens: reasoningTokens,
    cache_read_tokens: cacheReadTokens,
    cache_write_tokens: cacheWriteTokens,
    cost_usd: costUsd,
    cost_priced: costUsd > 0,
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

function stringifyToolResult(result: unknown): string {
  if (result === undefined || result === null) {
    return "";
  }
  if (typeof result === "string") {
    return result;
  }
  if (isRecord(result)) {
    if (typeof result.content === "string" && result.content) {
      return result.content;
    }
    if (typeof result.detailedContent === "string" && result.detailedContent) {
      return result.detailedContent;
    }
  }
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (error: Error) => void;
}

/**
 * Headless GitHub Copilot executor backed by `@microsoft/copilot-sdk`
 * (`CopilotClient` + `createSession()` / `resumeSession()` + `session.on()` + `sendAndWait()`),
 * normalizing `SessionEvent` streams into Spaces `HeadlessSession` turns.
 */
export class CopilotHeadlessExecutor implements HeadlessSession {
  readonly agent = "copilot";
  readonly threadId: string;

  private readonly config: CopilotResolvedConfig;
  private readonly permissionHandler?: PermissionHandler;
  private readonly turnTimeoutMs: number;
  private readonly clientFactory: CopilotClientFactory;
  private readonly pendingQueue: QueuedTurn[] = [];

  private sdkClient: CopilotSdkClientLike | null = null;
  private sdkSession: CopilotSdkSessionLike | null = null;
  private sessionId: string | undefined;
  private sessionInitEmitted = false;
  private cumulativeUsage: TurnUsage | undefined;
  private activeRunning = false;
  private activeAborted = false;
  private activeTurnDone: Promise<void> | null = null;
  private activeCancelReason: string | undefined;
  private pumping = false;
  private stopped = false;

  constructor(options: CopilotHeadlessExecutorOptions) {
    this.threadId = options.threadId;
    this.config = buildCopilotSdkConfig({
      launch: options.launch,
      sessionId: options.sessionId,
      accessLevel: options.accessLevel,
      model: options.model,
      effort: options.effort,
    });
    this.sessionId = this.config.sessionId;
    this.permissionHandler = options.permissionHandler;
    this.turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    this.clientFactory = options.clientFactory ?? createDefaultCopilotClient;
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
        new CopilotHeadlessError("session_stopped", "Copilot headless session has been stopped"),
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
      queued.reject(new CopilotHeadlessError("cancelled", msg, false));
    }

    if (this.sdkSession && this.activeRunning) {
      await Promise.resolve(this.sdkSession.abort()).catch(() => {});
    }
    if (this.activeTurnDone) {
      await this.activeTurnDone.catch(() => {});
    }
  }

  async stopAndFlush(): Promise<{ sessionId?: string; usage?: TurnUsage }> {
    this.stopped = true;
    await this.cancel("session stopped");
    const resolvedSessionId = this.getSessionId();
    if (this.sdkSession) {
      await Promise.resolve(this.sdkSession.disconnect()).catch(() => {});
      this.sdkSession = null;
    }
    if (this.sdkClient) {
      await Promise.resolve(this.sdkClient.stop()).catch(() => {});
      this.sdkClient = null;
    }
    return {
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(this.cumulativeUsage ? { usage: { ...this.cumulativeUsage } } : {}),
    };
  }

  private async buildSessionBaseOptions(): Promise<CreateSessionOptions> {
    let onRequest = this.permissionHandler;
    if (!onRequest && this.config.allowAll) {
      try {
        const { approveAll } = await loadCopilotSdk();
        onRequest = approveAll;
      } catch {
        // Fallback when running under unit tests without loading the SDK runtime.
      }
    }

    return {
      clientName: "spacesd",
      workingDirectory: this.config.cwd,
      ...(this.config.model ? { model: this.config.model } : {}),
      ...(this.config.reasoningEffort
        ? { inference: { reasoningEffort: this.config.reasoningEffort } }
        : {}),
      ...(this.config.permissionMode || onRequest
        ? {
            permissions: {
              ...(this.config.permissionMode ? { mode: this.config.permissionMode } : {}),
              ...(onRequest ? { onRequest } : {}),
            },
          }
        : {}),
    };
  }

  private async ensureSession(): Promise<CopilotSdkSessionLike> {
    if (!this.sdkClient) {
      this.sdkClient = await this.clientFactory(this.config);
    }
    if (!this.sdkSession) {
      const baseOptions = await this.buildSessionBaseOptions();
      if (this.sessionId) {
        try {
          this.sdkSession = await this.sdkClient.resumeSession(this.sessionId, baseOptions);
        } catch {
          this.sdkSession = await this.sdkClient.createSession({
            ...baseOptions,
            sessionId: this.sessionId,
          });
        }
      } else {
        this.sdkSession = await this.sdkClient.createSession(baseOptions);
      }

      if (this.sdkSession.sessionId) {
        this.sessionId = this.sdkSession.sessionId;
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

    let unsubscribe: (() => void) | null = null;
    let streamedText = "";
    const assistantTexts: string[] = [];
    let turnModel = this.config.model;
    let turnUsage: TurnUsage | undefined;
    let sessionError: { code: string; message: string; retryable: boolean } | undefined;

    try {
      const session = await this.ensureSession();

      if (this.activeAborted) {
        const reason = this.activeCancelReason ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new CopilotHeadlessError("cancelled", reason, false);
      }

      if (session.sessionId) {
        this.sessionId = session.sessionId;
      }

      if (!this.sessionInitEmitted && this.sessionId) {
        this.sessionInitEmitted = true;
        emit({
          type: "session_init",
          sessionId: this.sessionId,
          ...(turnModel ? { model: turnModel } : {}),
        });
      }

      unsubscribe = session.on((event: SessionEvent) => {
        if (this.activeAborted) return;
        const raw: unknown = event;
        if (!isRecord(raw) || typeof raw.type !== "string") return;
        const data = isRecord(raw.data) ? raw.data : undefined;
        if (!data) return;

        switch (raw.type) {
          case "assistant.message_delta": {
            if (typeof data.deltaContent === "string" && data.deltaContent.length > 0) {
              streamedText += data.deltaContent;
              emit({ type: "text_delta", text: data.deltaContent });
            }
            break;
          }

          case "assistant.message": {
            if (typeof data.content === "string" && data.content.length > 0) {
              assistantTexts.push(data.content);
            }
            break;
          }

          case "assistant.usage": {
            if (typeof data.model === "string" && data.model.trim()) {
              turnModel = data.model.trim();
            }
            const u = extractCopilotUsage(data);
            if (u) {
              turnUsage = addUsage(turnUsage, u);
              this.cumulativeUsage = addUsage(this.cumulativeUsage, u);
            }
            break;
          }

          case "tool.execution_start": {
            const id = typeof data.toolCallId === "string" ? data.toolCallId : undefined;
            const name =
              (typeof data.toolName === "string" && data.toolName) ||
              (typeof data.mcpToolName === "string" && data.mcpToolName) ||
              "tool";
            emit({
              type: "tool_use",
              ...(id ? { id } : {}),
              name,
              ...(data.arguments !== undefined ? { input: data.arguments } : {}),
            });
            break;
          }

          case "tool.execution_complete": {
            const id = typeof data.toolCallId === "string" ? data.toolCallId : undefined;
            const success = data.success !== false;
            const errObj = isRecord(data.error) ? data.error : undefined;
            const output =
              (!success && typeof errObj?.message === "string" && errObj.message.trim()) ||
              stringifyToolResult(data.result);
            emit({
              type: "tool_result",
              ...(id ? { id } : {}),
              ...(output ? { output } : {}),
              isError: !success,
            });
            break;
          }

          case "permission.requested": {
            const id = typeof data.requestId === "string" ? data.requestId : undefined;
            const reqObj = isRecord(data.permissionRequest) ? data.permissionRequest : undefined;
            const tool =
              (typeof reqObj?.kind === "string" && reqObj.kind) ||
              (typeof reqObj?.toolName === "string" && reqObj.toolName) ||
              "permission";
            const description =
              (typeof reqObj?.intention === "string" && reqObj.intention) ||
              (typeof reqObj?.fullCommandText === "string" && reqObj.fullCommandText) ||
              undefined;
            emit({
              type: "permission_request",
              ...(id ? { id } : {}),
              tool,
              ...(description ? { description } : {}),
            });
            break;
          }

          case "session.error": {
            const code =
              (typeof data.errorCode === "string" && data.errorCode.trim()) ||
              (typeof data.errorType === "string" && data.errorType.trim()) ||
              "copilot_error";
            const message =
              (typeof data.message === "string" && data.message.trim()) ||
              "Copilot session error";
            const retryable =
              code === "rate_limited" ||
              data.errorType === "rate_limit" ||
              data.errorType === "capacity" ||
              isRetryableMessage(message);
            sessionError = { code, message, retryable };
            break;
          }

          default:
            break;
        }
      });

      const finalMsg = await session.sendAndWait({ prompt }, this.turnTimeoutMs);

      if (this.activeAborted) {
        const reason = this.activeCancelReason ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new CopilotHeadlessError("cancelled", reason, false);
      }

      if (sessionError) {
        emitFailedOnce(sessionError.code, sessionError.message, sessionError.retryable);
        throw new CopilotHeadlessError(
          sessionError.code,
          sessionError.message,
          sessionError.retryable,
        );
      }

      const finalContent =
        finalMsg && isRecord(finalMsg.data) && typeof finalMsg.data.content === "string"
          ? finalMsg.data.content
          : "";
      const rawReply = finalContent || streamedText || assistantTexts.join("\n");
      const replyPreview = formatReplyPreview(rawReply);

      const resolvedSessionId = this.getSessionId();
      const turnResult: HeadlessTurnResult = {
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        ...(replyPreview ? { replyPreview } : {}),
        ...(turnModel ? { model: turnModel } : {}),
        ...(turnUsage ? { usage: turnUsage } : {}),
      };
      emit({ type: "completed", ...turnResult });
      return turnResult;
    } catch (err) {
      if (this.activeAborted) {
        const reason = this.activeCancelReason ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new CopilotHeadlessError("cancelled", reason, false);
      }
      if (err instanceof CopilotHeadlessError) {
        emitFailedOnce(err.code, err.message, err.retryable);
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const retryable = isRetryableMessage(message);
      emitFailedOnce("copilot_sdk_error", message, retryable);
      throw new CopilotHeadlessError("copilot_sdk_error", message, retryable);
    } finally {
      try {
        unsubscribe?.();
      } catch {
        // Ignore unsubscribe errors.
      }
      this.activeRunning = false;
      this.activeAborted = false;
      this.activeCancelReason = undefined;
      if (this.activeTurnDone === donePromise) {
        this.activeTurnDone = null;
      }
      markTurnDone();
    }
  }
}
