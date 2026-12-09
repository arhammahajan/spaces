import type {
  CanUseToolCallback,
  CreateAgentOptions,
  LettaCodeBackend,
  LettaCodeClientOptions,
  LettaCodeClientSessionOptions,
  PermissionMode,
  ReasoningEffort,
  SDKMessage,
  SDKResultMessage,
  SendMessage,
  SendOptions,
} from "@letta-ai/letta-agent-sdk";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

/**
 * Minimal structural interface satisfied by `@letta-ai/letta-agent-sdk`'s
 * `LettaCodeSession` (allowing deterministic mock sessions in unit tests).
 */
export interface LettaSdkSessionLike {
  readonly agentId: string | null;
  readonly sessionId: string | null;
  readonly conversationId: string | null;
  ready?(): Promise<unknown>;
  send(message: SendMessage, options?: SendOptions): Promise<void>;
  stream(): AsyncIterable<SDKMessage>;
  abort(): Promise<void>;
  close(): void;
}

/**
 * Minimal structural interface satisfied by `@letta-ai/letta-agent-sdk`'s
 * `LettaAgentClient` (allowing deterministic mock clients in unit tests).
 */
export interface LettaSdkClientLike {
  createAgent(options?: CreateAgentOptions): Promise<string>;
  createSession(agentId: string, options?: LettaCodeClientSessionOptions): LettaSdkSessionLike;
  resumeSession(id: string, options?: LettaCodeClientSessionOptions): LettaSdkSessionLike;
  close(): Promise<void>;
}

/**
 * Normalized configuration derived from `InteractiveLaunchSpec` and Spaces turn
 * options, consumed by `LettaClientFactory` to construct a `LettaAgentClient`
 * and configure its session.
 */
export interface LettaResolvedConfig {
  backend: LettaCodeBackend;
  remoteUrl?: string;
  apiKey?: string;
  cwd: string;
  sessionId?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  permissionMode?: PermissionMode;
  allowedTools?: string[];
  env: Record<string, string>;
}

/**
 * Factory creating a `LettaAgentClient` (defaults to `new LettaAgentClient(...)`
 * from `@letta-ai/letta-agent-sdk`).
 */
export type LettaClientFactory = (
  config: LettaResolvedConfig,
) => LettaSdkClientLike | Promise<LettaSdkClientLike>;

/**
 * Options for constructing `LettaHeadlessExecutor` backed by `@letta-ai/letta-agent-sdk`.
 */
export interface LettaHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  canUseTool?: CanUseToolCallback;
  clientFactory?: LettaClientFactory;
}

/**
 * Structured error thrown when a Letta Agent SDK turn fails, cancels, or aborts.
 */
export class LettaHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "LettaHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

const LETTA_SDK_PACKAGE = "@letta-ai/letta-agent-sdk";
const REPLY_PREVIEW_MAX_LEN = 240;

const VALID_REASONING_EFFORTS = new Set<ReasoningEffort>([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

const VALID_BACKENDS = new Set<LettaCodeBackend>(["local", "cloud", "remote"]);
const READ_ONLY_TOOLS = ["Read", "Grep", "Glob", "LS"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRetryableMessage(message: string): boolean {
  return /rate.?limit|429|overloaded|temporarily|timeout|unavailable|529/i.test(message);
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

function parseCsvList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function extractStreamDeltaText(event: unknown): string | undefined {
  if (!isRecord(event)) return undefined;
  if (isRecord(event.delta) && typeof event.delta.text === "string" && event.delta.text.length > 0) {
    if (!event.delta.type || event.delta.type === "text_delta") {
      return event.delta.text;
    }
  }
  return undefined;
}

interface ParsedLaunchFlags {
  backend?: LettaCodeBackend;
  remoteUrl?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  sessionId?: string;
  allowedTools?: string[];
}

function parseLaunchArgvFlags(argv: readonly string[]): ParsedLaunchFlags {
  let backend: LettaCodeBackend | undefined;
  let remoteUrl: string | undefined;
  let model: string | undefined;
  let reasoningEffort: ReasoningEffort | undefined;
  let sessionId: string | undefined;
  let allowedTools: string[] | undefined;

  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (!tok.startsWith("-")) {
      continue;
    }

    if (tok === "--backend" && i + 1 < argv.length) {
      const val = argv[++i]!.trim().toLowerCase() as LettaCodeBackend;
      if (VALID_BACKENDS.has(val)) backend = val;
      continue;
    }
    if (tok.startsWith("--backend=")) {
      const val = tok.slice("--backend=".length).trim().toLowerCase() as LettaCodeBackend;
      if (VALID_BACKENDS.has(val)) backend = val;
      continue;
    }

    if (tok === "--remote-url" && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) remoteUrl = val;
      continue;
    }
    if (tok.startsWith("--remote-url=")) {
      const val = tok.slice("--remote-url=".length).trim();
      if (val) remoteUrl = val;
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
      const val = argv[++i]!.trim().toLowerCase() as ReasoningEffort;
      if (VALID_REASONING_EFFORTS.has(val)) reasoningEffort = val;
      continue;
    }
    if (tok.startsWith("--effort=") || tok.startsWith("--reasoning-effort=")) {
      const val = tok.slice(tok.indexOf("=") + 1).trim().toLowerCase() as ReasoningEffort;
      if (VALID_REASONING_EFFORTS.has(val)) reasoningEffort = val;
      continue;
    }

    if (
      (tok === "--agent" || tok === "--conversation" || tok === "--resume" || tok === "-r") &&
      i + 1 < argv.length
    ) {
      const val = argv[++i]!.trim();
      if (val) sessionId = val;
      continue;
    }
    if (
      tok.startsWith("--agent=") ||
      tok.startsWith("--conversation=") ||
      tok.startsWith("--resume=")
    ) {
      const val = tok.slice(tok.indexOf("=") + 1).trim();
      if (val) sessionId = val;
      continue;
    }

    if (tok === "--allowed-tools" && i + 1 < argv.length) {
      const parsed = parseCsvList(argv[++i]!);
      if (parsed.length > 0) allowedTools = parsed;
      continue;
    }
    if (tok.startsWith("--allowed-tools=")) {
      const parsed = parseCsvList(tok.slice("--allowed-tools=".length));
      if (parsed.length > 0) allowedTools = parsed;
      continue;
    }
  }

  return {
    ...(backend ? { backend } : {}),
    ...(remoteUrl ? { remoteUrl } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(allowedTools ? { allowedTools } : {}),
  };
}

/**
 * Translates a `LettaPlugin` `InteractiveLaunchSpec` and Spaces turn options
 * into normalized `@letta-ai/letta-agent-sdk` client & session configuration.
 */
export function buildLettaSdkConfig(opts: {
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
}): LettaResolvedConfig {
  const parsed = parseLaunchArgvFlags(opts.launch.argv);
  const env: Record<string, string> = { ...opts.launch.env };

  const remoteUrl = parsed.remoteUrl || env.LETTA_APP_SERVER_URL?.trim() || undefined;
  const envBackend = env.LETTA_BACKEND?.trim().toLowerCase() as LettaCodeBackend | undefined;
  const backend: LettaCodeBackend =
    parsed.backend ??
    (envBackend && VALID_BACKENDS.has(envBackend) ? envBackend : undefined) ??
    (remoteUrl ? "remote" : "local");

  const apiKey = env.LETTA_API_KEY?.trim() || undefined;
  const model = opts.model?.trim() || parsed.model;
  const rawEffort = opts.effort?.trim().toLowerCase() as ReasoningEffort | undefined;
  const reasoningEffort =
    rawEffort && VALID_REASONING_EFFORTS.has(rawEffort) ? rawEffort : parsed.reasoningEffort;
  const sessionId = opts.sessionId?.trim() || parsed.sessionId;

  let permissionMode: PermissionMode | undefined;
  let allowedTools = parsed.allowedTools;

  switch (opts.accessLevel) {
    case "read-only":
      permissionMode = "strict";
      if (!allowedTools) {
        allowedTools = [...READ_ONLY_TOOLS];
      }
      break;
    case "auto":
      permissionMode = "acceptEdits";
      break;
    case "full":
      permissionMode = "unrestricted";
      break;
    case "default":
      permissionMode = "standard";
      break;
    default:
      break;
  }

  return {
    backend,
    ...(remoteUrl ? { remoteUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    cwd: opts.launch.cwd,
    ...(sessionId ? { sessionId } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(allowedTools ? { allowedTools } : {}),
    env,
  };
}

async function loadLettaSdk(): Promise<typeof import("@letta-ai/letta-agent-sdk")> {
  // Keep the module specifier opaque to Bun's AOT CJS bytecode bundler so
  // `@letta-ai/letta-agent-sdk` (and its CLI/UI transitive deps) load lazily
  // without breaking CJS bytecode compilation.
  return (await import(LETTA_SDK_PACKAGE)) as typeof import("@letta-ai/letta-agent-sdk");
}

async function createDefaultLettaClient(config: LettaResolvedConfig): Promise<LettaSdkClientLike> {
  const { LettaAgentClient } = await loadLettaSdk();

  let clientOptions: LettaCodeClientOptions;
  if (config.backend === "remote" && config.remoteUrl) {
    clientOptions = {
      backend: "remote",
      url: config.remoteUrl,
      ...(config.apiKey ? { authToken: config.apiKey } : {}),
    };
  } else if (config.backend === "cloud") {
    clientOptions = {
      backend: "cloud",
      ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    };
  } else {
    clientOptions = {
      backend: "local",
    };
  }

  return new LettaAgentClient(clientOptions) as unknown as LettaSdkClientLike;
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

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (error: Error) => void;
}

/**
 * Headless Letta Code executor backed by `@letta-ai/letta-agent-sdk`
 * (`LettaAgentClient` + `createAgent()` / `resumeSession()` + `session.send()` + `session.stream()`),
 * normalizing `SDKMessage` streams into Spaces `HeadlessSession` turns.
 */
export class LettaHeadlessExecutor implements HeadlessSession {
  readonly agent = "letta";
  readonly threadId: string;

  private readonly config: LettaResolvedConfig;
  private readonly canUseTool?: CanUseToolCallback;
  private readonly clientFactory: LettaClientFactory;
  private readonly pendingQueue: QueuedTurn[] = [];

  private sdkClient: LettaSdkClientLike | null = null;
  private sdkSession: LettaSdkSessionLike | null = null;
  private sessionId: string | undefined;
  private sessionInitEmitted = false;
  private cumulativeUsage: TurnUsage | undefined;
  private activeRunning = false;
  private activeAborted = false;
  private activeTurnDone: Promise<void> | null = null;
  private activeCancelReason: string | undefined;
  private activeOnEvent: ((event: HeadlessTurnEvent) => void) | undefined;
  private pumping = false;
  private stopped = false;

  constructor(options: LettaHeadlessExecutorOptions) {
    this.threadId = options.threadId;
    this.config = buildLettaSdkConfig({
      launch: options.launch,
      sessionId: options.sessionId,
      accessLevel: options.accessLevel,
      model: options.model,
      effort: options.effort,
    });
    this.sessionId = this.config.sessionId;
    this.canUseTool = options.canUseTool;
    this.clientFactory = options.clientFactory ?? createDefaultLettaClient;
  }

  getSessionId(): string | undefined {
    return (
      this.sdkSession?.conversationId ||
      this.sdkSession?.sessionId ||
      this.sdkSession?.agentId ||
      this.sessionId
    );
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
        new LettaHeadlessError("session_stopped", "Letta headless session has been stopped"),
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
      queued.reject(new LettaHeadlessError("cancelled", msg, false));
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
      try {
        this.sdkSession.close();
      } catch {
        // Ignore close errors during shutdown.
      }
      this.sdkSession = null;
    }
    if (this.sdkClient) {
      await Promise.resolve(this.sdkClient.close()).catch(() => {});
      this.sdkClient = null;
    }
    return {
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(this.cumulativeUsage ? { usage: { ...this.cumulativeUsage } } : {}),
    };
  }

  private buildWrappedCanUseTool(): CanUseToolCallback | undefined {
    if (!this.canUseTool) {
      return undefined;
    }
    const inner = this.canUseTool;
    return async (toolName, toolInput, context) => {
      try {
        this.activeOnEvent?.({
          type: "permission_request",
          ...(context?.toolCallId ? { id: context.toolCallId } : {}),
          tool: toolName,
        });
      } catch {
        // Isolate listener exceptions.
      }
      return inner(toolName, toolInput, context);
    };
  }

  private async ensureSession(): Promise<LettaSdkSessionLike> {
    if (!this.sdkClient) {
      this.sdkClient = await this.clientFactory(this.config);
    }
    if (!this.sdkSession) {
      const wrappedCanUseTool = this.buildWrappedCanUseTool();
      const sessionOptions: LettaCodeClientSessionOptions = {
        cwd: this.config.cwd,
        ...(this.config.model ? { model: this.config.model } : {}),
        ...(this.config.reasoningEffort ? { reasoningEffort: this.config.reasoningEffort } : {}),
        ...(this.config.permissionMode ? { permissionMode: this.config.permissionMode } : {}),
        ...(this.config.allowedTools ? { allowedTools: this.config.allowedTools } : {}),
        ...(wrappedCanUseTool ? { canUseTool: wrappedCanUseTool } : {}),
        ...(Object.keys(this.config.env).length > 0 ? { env: this.config.env } : {}),
      };

      const targetId =
        this.sessionId ||
        (await this.sdkClient.createAgent({
          ...(this.config.model ? { model: this.config.model } : {}),
        }));
      this.sessionId = targetId;
      this.sdkSession = this.sdkClient.resumeSession(targetId, sessionOptions);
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
    const assistantTexts: string[] = [];
    const emittedToolCallIds = new Set<string>();
    let turnModel = this.config.model;
    let lastError: { code?: string; message: string; recoverable?: boolean } | undefined;
    let resultMessage: SDKResultMessage | undefined;

    try {
      const session = await this.ensureSession();

      if (this.activeAborted) {
        const reason = this.activeCancelReason ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new LettaHeadlessError("cancelled", reason, false);
      }

      await session.send(prompt);

      for await (const msg of session.stream()) {
        if (this.activeAborted) {
          const reason = this.activeCancelReason ?? "Turn cancelled";
          emitFailedOnce("cancelled", reason, false);
          throw new LettaHeadlessError("cancelled", reason, false);
        }

        switch (msg.type) {
          case "init": {
            const resolvedId = msg.conversationId || msg.sessionId || msg.agentId || undefined;
            if (resolvedId) {
              this.sessionId = resolvedId;
            }
            if (msg.model?.trim()) {
              turnModel = msg.model.trim();
            }
            if (!this.sessionInitEmitted && this.sessionId) {
              this.sessionInitEmitted = true;
              emit({
                type: "session_init",
                sessionId: this.sessionId,
                ...(turnModel ? { model: turnModel } : {}),
              });
            }
            break;
          }

          case "stream_event": {
            const delta = extractStreamDeltaText(msg.event);
            if (delta) {
              streamedText += delta;
              emit({ type: "text_delta", text: delta });
            }
            break;
          }

          case "assistant": {
            if (msg.content) {
              assistantTexts.push(msg.content);
              if (!streamedText) {
                emit({ type: "text_delta", text: msg.content });
              }
            }
            break;
          }

          case "tool_call": {
            if (!emittedToolCallIds.has(msg.toolCallId)) {
              emittedToolCallIds.add(msg.toolCallId);
              emit({
                type: "tool_use",
                id: msg.toolCallId,
                name: msg.toolName,
                ...(msg.toolInput !== undefined ? { input: msg.toolInput } : {}),
              });
            }
            break;
          }

          case "tool_result": {
            emit({
              type: "tool_result",
              id: msg.toolCallId,
              ...(msg.content ? { output: msg.content } : {}),
              isError: msg.isError,
            });
            break;
          }

          case "error": {
            lastError = {
              ...(msg.errorCode ? { code: msg.errorCode } : {}),
              message: msg.errorDetail || msg.message,
              ...(typeof msg.recoverable === "boolean" ? { recoverable: msg.recoverable } : {}),
            };
            break;
          }

          case "result": {
            // Skip background/system-originated turns; only our own turn's result ends the turn.
            if (msg.origin) {
              break;
            }
            resultMessage = msg;
            if (msg.conversationId) {
              this.sessionId = msg.conversationId;
            }
            break;
          }

          default:
            break;
        }
      }

      if (this.activeAborted) {
        const reason = this.activeCancelReason ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new LettaHeadlessError("cancelled", reason, false);
      }

      let turnUsage: TurnUsage | undefined;
      const costUsd = finiteNumber(resultMessage?.totalCostUsd);
      if (costUsd !== undefined && costUsd > 0) {
        turnUsage = {
          input_tokens: 0,
          output_tokens: 0,
          reasoning_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          cost_usd: costUsd,
          cost_priced: true,
        };
        this.cumulativeUsage = addUsage(this.cumulativeUsage, turnUsage);
      }

      if (resultMessage && !resultMessage.success) {
        if (resultMessage.errorCode === "interrupted") {
          const reason =
            this.activeCancelReason ?? resultMessage.errorDetail ?? "Turn interrupted";
          emitFailedOnce("cancelled", reason, false);
          throw new LettaHeadlessError("cancelled", reason, false);
        }
        const code = resultMessage.errorCode || lastError?.code || "letta_error";
        const message =
          resultMessage.errorDetail ||
          lastError?.message ||
          resultMessage.error ||
          "Letta Agent SDK turn failed";
        const retryable =
          resultMessage.recoverable ??
          lastError?.recoverable ??
          isRetryableMessage(message);
        emitFailedOnce(code, message, retryable);
        throw new LettaHeadlessError(code, message, retryable);
      }

      const resolvedSessionId = this.getSessionId();
      if (!this.sessionInitEmitted && resolvedSessionId) {
        this.sessionInitEmitted = true;
        emit({
          type: "session_init",
          sessionId: resolvedSessionId,
          ...(turnModel ? { model: turnModel } : {}),
        });
      }

      const rawReply =
        resultMessage?.result || streamedText || assistantTexts.join("\n");
      const replyPreview = formatReplyPreview(rawReply);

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
        throw new LettaHeadlessError("cancelled", reason, false);
      }
      if (err instanceof LettaHeadlessError) {
        emitFailedOnce(err.code, err.message, err.retryable);
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const retryable = isRetryableMessage(message);
      emitFailedOnce("letta_sdk_error", message, retryable);
      throw new LettaHeadlessError("letta_sdk_error", message, retryable);
    } finally {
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
