import type {
  AutonomyLevel,
  ClientPermissionHandler,
  CreateSessionOptions,
  DroidConfig,
  DroidInteractionMode,
  DroidResultMessage,
  DroidStreamEvent,
  MessageOptions,
  ReasoningEffort,
  ResumeSessionOptions,
  TokenUsage,
} from "@factory/droid-sdk/node";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

/**
 * Minimal structural interface satisfied by `@factory/droid-sdk/node`'s
 * `DroidSession` handle (allowing deterministic mocks in unit tests).
 */
export interface DroidSdkSessionLike {
  readonly id: string;
  readonly settings?: Readonly<{ modelId?: string }>;
  stream(
    prompt: string,
    options: MessageOptions & { includePartialMessages: true },
  ): AsyncIterable<DroidStreamEvent>;
  interrupt?(): Promise<unknown>;
  detach?(): Promise<unknown>;
  close?(): Promise<unknown>;
}

/**
 * Minimal structural interface satisfied by `@factory/droid-sdk/node`'s
 * `ConnectedDroid` handle.
 */
export interface DroidConnectedDaemonLike {
  readonly sessions: {
    create(options: CreateSessionOptions): Promise<DroidSdkSessionLike>;
    resume(sessionId: string, options?: ResumeSessionOptions): Promise<DroidSdkSessionLike>;
  };
  disconnect?(): void;
}

/**
 * Factory starting/connecting a Droid daemon (defaults to `startDaemon()` from
 * `@factory/droid-sdk/node`).
 */
export type DroidDaemonFactory = (
  config: DroidConfig,
) => DroidConnectedDaemonLike | Promise<DroidConnectedDaemonLike>;

/**
 * Options for constructing `DroidHeadlessExecutor` backed by `@factory/droid-sdk/node`.
 */
export interface DroidHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  /**
   * When `sessionId` is supplied on construction, controls whether the executor
   * resumes that existing Droid session (`true`, default) or creates a new one.
   */
  resume?: boolean;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  /**
   * Optional permission callback forwarded to Droid's `permissionHandler`.
   */
  permissionHandler?: ClientPermissionHandler;
  /**
   * When true, asks Droid to auto-reject permission prompts instead of waiting.
   */
  autoRejectPermissionRequests?: boolean;
  daemonFactory?: DroidDaemonFactory;
}

/**
 * Bundle of SDK configuration objects derived from a Spaces `InteractiveLaunchSpec`.
 */
export interface DroidSdkConfigBundle {
  daemonConfig: DroidConfig;
  createOptions: CreateSessionOptions;
  resumeOptions: ResumeSessionOptions;
}

/**
 * Structured error thrown when a Factory Droid SDK turn fails, cancels, or aborts.
 */
export class DroidHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "DroidHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

const VALID_REASONING_EFFORTS = new Set<string>([
  "none",
  "dynamic",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const VALID_AUTONOMY_LEVELS = new Set<string>(["off", "low", "medium", "high"]);
const VALID_INTERACTION_MODES = new Set<string>(["auto", "spec", "agi", "mission"]);
const REPLY_PREVIEW_MAX_LEN = 240;

/**
 * Keep the SDK specifier opaque to Bun's AOT `--compile --bytecode` bundler so
 * `@factory/droid-sdk/node` (and its transitive dependencies) are resolved at
 * runtime rather than inlined into the CJS bytecode bundle.
 */
const DROID_SDK_NODE_PACKAGE = "@factory/droid-sdk/node";

async function loadDroidNodeSdk(): Promise<typeof import("@factory/droid-sdk/node")> {
  return (await import(DROID_SDK_NODE_PACKAGE)) as typeof import("@factory/droid-sdk/node");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRetryableMessage(message: string): boolean {
  return /rate.?limit|429|overloaded|temporarily|timeout|unavailable|529|503|connection/i.test(
    message,
  );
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
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  autonomyLevel?: string;
  interactionMode?: string;
}

function parseLaunchArgvFlags(argv: readonly string[]): ParsedLaunchFlags {
  let modelId: string | undefined;
  let reasoningEffort: ReasoningEffort | undefined;
  let autonomyLevel: string | undefined;
  let interactionMode: string | undefined;

  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (!tok.startsWith("-")) continue;

    if ((tok === "--model" || tok === "-m") && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) modelId = val;
      continue;
    }
    if (tok.startsWith("--model=")) {
      const val = tok.slice("--model=".length).trim();
      if (val) modelId = val;
      continue;
    }
    if ((tok === "--reasoning-effort" || tok === "--effort") && i + 1 < argv.length) {
      const val = argv[++i]!.trim().toLowerCase();
      if (VALID_REASONING_EFFORTS.has(val)) {
        reasoningEffort = val as ReasoningEffort;
      }
      continue;
    }
    if (tok.startsWith("--reasoning-effort=") || tok.startsWith("--effort=")) {
      const val = tok.slice(tok.indexOf("=") + 1).trim().toLowerCase();
      if (VALID_REASONING_EFFORTS.has(val)) {
        reasoningEffort = val as ReasoningEffort;
      }
      continue;
    }
    if ((tok === "--auto" || tok === "--autonomy") && i + 1 < argv.length) {
      const val = argv[++i]!.trim().toLowerCase();
      if (VALID_AUTONOMY_LEVELS.has(val)) {
        autonomyLevel = val;
      }
      continue;
    }
    if (tok.startsWith("--auto=") || tok.startsWith("--autonomy=")) {
      const val = tok.slice(tok.indexOf("=") + 1).trim().toLowerCase();
      if (VALID_AUTONOMY_LEVELS.has(val)) {
        autonomyLevel = val;
      }
      continue;
    }
    if (tok === "--interaction-mode" && i + 1 < argv.length) {
      const val = argv[++i]!.trim().toLowerCase();
      if (VALID_INTERACTION_MODES.has(val)) {
        interactionMode = val;
      }
      continue;
    }
    if (tok.startsWith("--interaction-mode=")) {
      const val = tok.slice("--interaction-mode=".length).trim().toLowerCase();
      if (VALID_INTERACTION_MODES.has(val)) {
        interactionMode = val;
      }
      continue;
    }
  }

  return {
    ...(modelId ? { modelId } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(autonomyLevel ? { autonomyLevel } : {}),
    ...(interactionMode ? { interactionMode } : {}),
  };
}

/**
 * Translates a `DroidPlugin` `InteractiveLaunchSpec` and Spaces turn options
 * into `@factory/droid-sdk/node` daemon, create-session, and resume-session options.
 */
export function buildDroidSdkConfig(opts: {
  launch: InteractiveLaunchSpec;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  permissionHandler?: ClientPermissionHandler;
  autoRejectPermissionRequests?: boolean;
}): DroidSdkConfigBundle {
  const parsed = parseLaunchArgvFlags(opts.launch.argv);
  const env = buildSdkEnv(opts.launch);
  const binary = opts.launch.argv[0]?.trim();

  let interactionMode: string | undefined = parsed.interactionMode;
  let autonomyLevel: string | undefined = parsed.autonomyLevel;

  switch (opts.accessLevel) {
    case "read-only":
      interactionMode = "spec";
      autonomyLevel = "off";
      break;
    case "auto":
      interactionMode = "auto";
      autonomyLevel = "medium";
      break;
    case "full":
      interactionMode = "auto";
      autonomyLevel = "high";
      break;
    case "default":
      interactionMode = "auto";
      autonomyLevel = "off";
      break;
    default:
      break;
  }

  const rawEffort = (opts.effort ?? parsed.reasoningEffort)?.trim().toLowerCase();
  const reasoningEffort =
    rawEffort && VALID_REASONING_EFFORTS.has(rawEffort)
      ? (rawEffort as ReasoningEffort)
      : undefined;
  const modelId = opts.model?.trim() || parsed.modelId;

  const daemonConfig: DroidConfig = {
    env,
    ...(binary && binary !== "droid" ? { execPath: binary } : {}),
  };

  const sharedSessionOpts = {
    ...(modelId ? { modelId } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(interactionMode ? { interactionMode: interactionMode as DroidInteractionMode } : {}),
    ...(autonomyLevel ? { autonomyLevel: autonomyLevel as AutonomyLevel } : {}),
    ...(opts.permissionHandler ? { permissionHandler: opts.permissionHandler } : {}),
    ...(opts.autoRejectPermissionRequests !== undefined
      ? { autoRejectPermissionRequests: opts.autoRejectPermissionRequests }
      : {}),
  };

  const createOptions: CreateSessionOptions = {
    cwd: opts.launch.cwd,
    ...sharedSessionOpts,
  };

  const resumeOptions: ResumeSessionOptions = {
    ...sharedSessionOpts,
  };

  return {
    daemonConfig,
    createOptions,
    resumeOptions,
  };
}

function summarizeToolContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (isRecord(item) && typeof item.text === "string") {
        parts.push(item.text);
      }
    }
    if (parts.length > 0) {
      return parts.join("\n");
    }
  }
  if (content === undefined || content === null) {
    return "";
  }
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

function mapTokenUsage(usage: TokenUsage | null | undefined): TurnUsage | undefined {
  if (!usage) return undefined;
  const inputTokens = finiteNumber(usage.inputTokens);
  const outputTokens = finiteNumber(usage.outputTokens);
  const thinkingTokens = finiteNumber(usage.thinkingTokens);
  const cacheReadTokens = finiteNumber(usage.cacheReadTokens);
  const cacheCreationTokens = finiteNumber(usage.cacheCreationTokens);

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    thinkingTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheCreationTokens === undefined
  ) {
    return undefined;
  }

  return {
    input_tokens: inputTokens ?? 0,
    output_tokens: outputTokens ?? 0,
    reasoning_tokens: thinkingTokens ?? 0,
    cache_read_tokens: cacheReadTokens ?? 0,
    cache_write_tokens: cacheCreationTokens ?? 0,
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

function buildReplyPreview(text: string): string | undefined {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.length > REPLY_PREVIEW_MAX_LEN
    ? `${collapsed.slice(0, REPLY_PREVIEW_MAX_LEN - 1)}…`
    : collapsed;
}

function toHeadlessError(err: unknown, aborted: boolean, cancelReason?: string): DroidHeadlessError {
  if (err instanceof DroidHeadlessError) {
    return err;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (aborted || (err instanceof Error && err.name === "AbortError")) {
    return new DroidHeadlessError(
      "cancelled",
      cancelReason || msg || "Droid turn cancelled",
      false,
    );
  }
  return new DroidHeadlessError("sdk_error", msg || "Droid SDK error", isRetryableMessage(msg));
}

async function defaultDroidDaemonFactory(config: DroidConfig): Promise<DroidConnectedDaemonLike> {
  const sdk = await loadDroidNodeSdk();
  return sdk.startDaemon(config);
}

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (error: Error) => void;
}

/**
 * Headless executor backed by `@factory/droid-sdk/node`.
 *
 * Starts a scoped Droid daemon connection lazily on the first turn, creates or
 * resumes a persistent `DroidSession`, streams partial `DroidStreamEvent`s into
 * normalized `HeadlessTurnEvent`s, and cleanly interrupts/closes on teardown.
 */
export class DroidHeadlessExecutor implements HeadlessSession {
  readonly agent = "droid";
  readonly threadId: string;

  private readonly launch: InteractiveLaunchSpec;
  private readonly accessLevel?: AccessLevel;
  private readonly model?: string;
  private readonly effort?: string;
  private readonly permissionHandler?: ClientPermissionHandler;
  private readonly autoRejectPermissionRequests?: boolean;
  private readonly daemonFactory: DroidDaemonFactory;
  private readonly pendingQueue: QueuedTurn[] = [];

  private currentSessionId?: string;
  private resumeInitialSession: boolean;
  private daemon: DroidConnectedDaemonLike | null = null;
  private session: DroidSdkSessionLike | null = null;
  private emittedSessionInit = false;
  private cumulativeUsage: TurnUsage | undefined;
  private activeAbortController: AbortController | null = null;
  private activeTurnDone: Promise<void> | null = null;
  private activeCancelReason: string | undefined;
  private currentEmit: ((event: HeadlessTurnEvent) => void) | null = null;
  private pumping = false;
  private stopped = false;

  constructor(opts: DroidHeadlessExecutorOptions) {
    this.threadId = opts.threadId;
    this.launch = opts.launch;
    this.currentSessionId = opts.sessionId?.trim() || undefined;
    this.resumeInitialSession = opts.resume !== false;
    this.accessLevel = opts.accessLevel;
    this.model = opts.model;
    this.effort = opts.effort;
    this.permissionHandler = opts.permissionHandler;
    this.autoRejectPermissionRequests = opts.autoRejectPermissionRequests;
    this.daemonFactory = opts.daemonFactory ?? defaultDroidDaemonFactory;
  }

  getSessionId(): string | undefined {
    return this.currentSessionId;
  }

  isRunning(): boolean {
    return this.activeAbortController !== null;
  }

  sendTurn(
    prompt: string,
    onEvent?: (event: HeadlessTurnEvent) => void,
  ): Promise<HeadlessTurnResult> {
    if (this.stopped) {
      return Promise.reject(
        new DroidHeadlessError("session_stopped", "Droid headless session has been stopped", false),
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

    while (this.pendingQueue.length > 0) {
      const queued = this.pendingQueue.shift()!;
      queued.reject(new DroidHeadlessError("cancelled", msg, false));
    }

    if (this.session?.interrupt && this.activeAbortController) {
      await Promise.resolve(this.session.interrupt()).catch(() => {});
    }
    if (this.activeAbortController && !this.activeAbortController.signal.aborted) {
      this.activeAbortController.abort(new DroidHeadlessError("cancelled", msg, false));
    }
    if (this.activeTurnDone) {
      await this.activeTurnDone.catch(() => {});
    }
  }

  async stopAndFlush(): Promise<{ sessionId?: string; usage?: TurnUsage }> {
    this.stopped = true;
    await this.cancel("session stopped");

    const session = this.session;
    this.session = null;
    if (session) {
      try {
        if (session.close) {
          await session.close();
        } else if (session.detach) {
          await session.detach();
        }
      } catch {
        // Ignore teardown errors.
      }
    }

    const daemon = this.daemon;
    this.daemon = null;
    if (daemon) {
      try {
        daemon.disconnect?.();
      } catch {
        // Ignore disconnect errors.
      }
    }

    return {
      ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}),
      ...(this.cumulativeUsage ? { usage: { ...this.cumulativeUsage } } : {}),
    };
  }

  private async ensureSession(): Promise<DroidSdkSessionLike> {
    if (this.session) {
      return this.session;
    }

    const wrappedPermissionHandler: ClientPermissionHandler | undefined = this.permissionHandler
      ? async (params) => {
          const toolUse = params.toolUses[0]?.toolUse;
          this.currentEmit?.({
            type: "permission_request",
            ...(toolUse?.id ? { id: toolUse.id } : {}),
            tool: toolUse?.name || "permission",
            description: summarizeToolContent(toolUse?.input),
          });
          return this.permissionHandler!(params);
        }
      : undefined;

    const config = buildDroidSdkConfig({
      launch: this.launch,
      accessLevel: this.accessLevel,
      model: this.model,
      effort: this.effort,
      permissionHandler: wrappedPermissionHandler,
      autoRejectPermissionRequests: this.autoRejectPermissionRequests,
    });

    if (!this.daemon) {
      this.daemon = await this.daemonFactory(config.daemonConfig);
    }

    if (this.currentSessionId && this.resumeInitialSession) {
      this.session = await this.daemon.sessions.resume(this.currentSessionId, config.resumeOptions);
    } else {
      this.session = await this.daemon.sessions.create(config.createOptions);
    }

    if (this.session.id?.trim()) {
      this.currentSessionId = this.session.id.trim();
    }
    this.resumeInitialSession = true;
    return this.session;
  }

  private async pumpQueue(): Promise<void> {
    this.pumping = true;
    try {
      while (this.pendingQueue.length > 0) {
        const next = this.pendingQueue.shift()!;
        let resolveDone!: () => void;
        this.activeTurnDone = new Promise<void>((resolve) => {
          resolveDone = resolve;
        });
        try {
          const result = await this.executeTurn(next.prompt, next.onEvent);
          next.resolve(result);
        } catch (err) {
          next.reject(err instanceof Error ? err : new Error(String(err)));
        } finally {
          resolveDone();
          this.activeTurnDone = null;
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  private async executeTurn(
    prompt: string,
    onEvent?: (event: HeadlessTurnEvent) => void,
  ): Promise<HeadlessTurnResult> {
    if (this.stopped) {
      throw new DroidHeadlessError(
        "session_stopped",
        "Droid headless session was stopped before turn started",
        false,
      );
    }

    const emit = (event: HeadlessTurnEvent): void => {
      onEvent?.(event);
    };

    const abortController = new AbortController();
    this.activeAbortController = abortController;
    this.activeCancelReason = undefined;
    this.currentEmit = emit;

    let streamedText = "";
    let assistantFallbackText = "";
    let lastErrorMessage: string | undefined;
    let resultMessage: DroidResultMessage | undefined;
    const seenToolCalls = new Set<string>();
    const seenToolResults = new Set<string>();

    try {
      const session = await this.ensureSession();
      const observedModel = session.settings?.modelId || this.model;

      if (this.currentSessionId && !this.emittedSessionInit) {
        this.emittedSessionInit = true;
        emit({
          type: "session_init",
          sessionId: this.currentSessionId,
          ...(observedModel ? { model: observedModel } : {}),
        });
      }

      const stream = session.stream(prompt, {
        includePartialMessages: true,
        abortSignal: abortController.signal,
      });

      for await (const event of stream) {
        if (event.type === "assistant_text_delta") {
          if (event.text.length > 0) {
            streamedText += event.text;
            emit({ type: "text_delta", text: event.text });
          }
          continue;
        }

        if (event.type === "assistant") {
          if (typeof event.text === "string" && event.text.length > 0) {
            assistantFallbackText = event.text;
          }
          continue;
        }

        if (event.type === "tool_call") {
          if (!seenToolCalls.has(event.toolUseId)) {
            seenToolCalls.add(event.toolUseId);
            emit({
              type: "tool_use",
              id: event.toolUseId,
              name: event.name || "tool",
              input: event.input,
            });
          }
          continue;
        }

        if (event.type === "tool_result") {
          if (!seenToolResults.has(event.toolUseId)) {
            seenToolResults.add(event.toolUseId);
            emit({
              type: "tool_result",
              id: event.toolUseId,
              output: summarizeToolContent(event.content),
              isError: Boolean(event.isError),
            });
          }
          continue;
        }

        if (event.type === "error") {
          if (typeof event.message === "string" && event.message.trim()) {
            lastErrorMessage = event.message.trim();
          }
          continue;
        }

        if (event.type === "result") {
          if (event.sessionId?.trim()) {
            this.currentSessionId = event.sessionId.trim();
          }
          resultMessage = event;
        }
      }

      if (abortController.signal.aborted) {
        const err = new DroidHeadlessError(
          "cancelled",
          this.activeCancelReason || "Droid turn cancelled",
          false,
        );
        emit({ type: "failed", code: err.code, message: err.message, retryable: err.retryable });
        throw err;
      }

      if (resultMessage) {
        const usage = mapTokenUsage(resultMessage.tokenUsage);
        if (usage) {
          this.cumulativeUsage = addUsage(this.cumulativeUsage, usage);
        }

        if (resultMessage.subtype === "interrupted") {
          const err = new DroidHeadlessError(
            "cancelled",
            this.activeCancelReason || "Droid turn interrupted",
            false,
          );
          emit({ type: "failed", code: err.code, message: err.message, retryable: err.retryable });
          throw err;
        }

        if (!resultMessage.success) {
          const msg =
            resultMessage.error?.message?.trim() ||
            lastErrorMessage ||
            `Droid turn failed (${resultMessage.subtype})`;
          const retryable = isRetryableMessage(msg);
          emit({
            type: "failed",
            code: resultMessage.subtype,
            message: msg,
            retryable,
          });
          throw new DroidHeadlessError(resultMessage.subtype, msg, retryable);
        }

        const finalText = resultMessage.text || streamedText || assistantFallbackText;
        if (!streamedText && finalText) {
          emit({ type: "text_delta", text: finalText });
        }

        const replyPreview = buildReplyPreview(finalText);
        emit({
          type: "completed",
          ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}),
          ...(replyPreview ? { replyPreview } : {}),
          ...(observedModel ? { model: observedModel } : {}),
          ...(usage ? { usage } : {}),
        });

        return {
          ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}),
          ...(replyPreview ? { replyPreview } : {}),
          ...(observedModel ? { model: observedModel } : {}),
          ...(usage ? { usage } : {}),
        };
      }

      const finalText = streamedText || assistantFallbackText;
      if (!streamedText && finalText) {
        emit({ type: "text_delta", text: finalText });
      }
      const replyPreview = buildReplyPreview(finalText);
      emit({
        type: "completed",
        ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}),
        ...(replyPreview ? { replyPreview } : {}),
        ...(observedModel ? { model: observedModel } : {}),
      });
      return {
        ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}),
        ...(replyPreview ? { replyPreview } : {}),
        ...(observedModel ? { model: observedModel } : {}),
      };
    } catch (err) {
      const normalized = toHeadlessError(
        err,
        abortController.signal.aborted,
        this.activeCancelReason,
      );
      if (!(err instanceof DroidHeadlessError)) {
        emit({
          type: "failed",
          code: normalized.code,
          message: normalized.message,
          retryable: normalized.retryable,
        });
      }
      throw normalized;
    } finally {
      this.currentEmit = null;
      if (this.activeAbortController === abortController) {
        this.activeAbortController = null;
      }
    }
  }
}
