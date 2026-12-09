import type {
  AgentMode,
  AgentResult,
  ClineCoreOptions,
  ClineCoreStartInput,
  CoreSessionEvent,
  RuntimeHostSubscribeOptions,
  SendSessionInput,
  SessionUsageSummary,
  StartSessionResult,
} from "@cline/sdk";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

/**
 * Minimal structural interface satisfied by `@cline/sdk`'s `ClineCore` instance
 * (allowing deterministic mock cores in unit tests).
 */
export interface ClineSdkCoreLike {
  start(input: ClineCoreStartInput): Promise<Pick<StartSessionResult, "sessionId" | "result">>;
  send(input: SendSessionInput): Promise<AgentResult | undefined>;
  subscribe(
    listener: (event: CoreSessionEvent) => void,
    options?: RuntimeHostSubscribeOptions,
  ): () => void;
  get?(sessionId: string): Promise<unknown>;
  getAccumulatedUsage?(sessionId: string): Promise<SessionUsageSummary | undefined>;
  abort?(sessionId: string, reason?: unknown): Promise<void>;
  stop?(sessionId: string): Promise<void>;
  dispose?(reason?: string): Promise<void>;
}

/**
 * Factory creating a `ClineCore` instance (defaults to `ClineCore.create()`
 * from `@cline/sdk`).
 */
export type ClineCoreFactory = (
  options: ClineCoreOptions,
) => ClineSdkCoreLike | Promise<ClineSdkCoreLike>;

/**
 * Options for constructing `ClineHeadlessExecutor` backed by `@cline/sdk`.
 */
export interface ClineHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  coreFactory?: ClineCoreFactory;
}

/**
 * Normalized configuration derived from `InteractiveLaunchSpec` and Spaces turn
 * options for `@cline/sdk`.
 */
export interface ClineSdkConfigBundle {
  coreOptions: ClineCoreOptions;
  startInput: ClineCoreStartInput;
  mode: AgentMode;
  env: Record<string, string | undefined>;
}

/**
 * Structured error thrown when a Cline SDK turn fails, cancels, or aborts.
 */
export class ClineHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "ClineHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * Keep the SDK specifier opaque to Bun's AOT `--compile --bytecode` bundler so
 * `@cline/sdk` (and its transitive dependencies) are resolved at runtime rather
 * than inlined into the CJS bytecode bundle.
 */
const CLINE_SDK_PACKAGE = "@cline/sdk";
const DEFAULT_CLINE_PROVIDER = "anthropic";
const DEFAULT_CLINE_MODEL = "claude-sonnet-4-5";
const REPLY_PREVIEW_MAX_LEN = 240;

async function loadClineSdk(): Promise<typeof import("@cline/sdk")> {
  return (await import(CLINE_SDK_PACKAGE)) as typeof import("@cline/sdk");
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRetryableMessage(message: string): boolean {
  return /rate.?limit|429|overloaded|temporarily|timeout|unavailable|529|503/i.test(message);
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
  providerId?: string;
  modelId?: string;
  apiKey?: string;
  baseUrl?: string;
  effort?: string;
  mode?: AgentMode;
  yolo?: boolean;
}

function parseLaunchArgvFlags(argv: readonly string[]): ParsedLaunchFlags {
  let providerId: string | undefined;
  let modelId: string | undefined;
  let apiKey: string | undefined;
  let baseUrl: string | undefined;
  let effort: string | undefined;
  let mode: AgentMode | undefined;
  let yolo: boolean | undefined;

  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (!tok.startsWith("-")) continue;

    if ((tok === "--key" || tok === "--api-key") && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) apiKey = val;
      continue;
    }
    if (tok.startsWith("--key=") || tok.startsWith("--api-key=")) {
      const val = tok.slice(tok.indexOf("=") + 1).trim();
      if (val) apiKey = val;
      continue;
    }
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
    if (tok === "--base-url" && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) baseUrl = val;
      continue;
    }
    if (tok.startsWith("--base-url=")) {
      const val = tok.slice("--base-url=".length).trim();
      if (val) baseUrl = val;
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
    if (tok === "--yolo" || tok === "-y") {
      yolo = true;
      continue;
    }
    if (tok === "--plan") {
      mode = "plan";
      continue;
    }
    if (tok === "--act") {
      mode = "act";
      continue;
    }
    if (tok === "--mode" && i + 1 < argv.length) {
      const val = argv[++i]!.trim().toLowerCase();
      if (val === "plan" || val === "act") mode = val;
      continue;
    }
    if (tok.startsWith("--mode=")) {
      const val = tok.slice("--mode=".length).trim().toLowerCase();
      if (val === "plan" || val === "act") mode = val;
      continue;
    }
  }

  return {
    ...(providerId ? { providerId } : {}),
    ...(modelId ? { modelId } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(effort ? { effort } : {}),
    ...(mode ? { mode } : {}),
    ...(yolo !== undefined ? { yolo } : {}),
  };
}

function splitProviderAndModel(
  rawModel: string | undefined,
  explicitProvider: string | undefined,
  env: Record<string, string | undefined>,
): { providerId: string; modelId: string } {
  const trimmed = rawModel?.trim();
  if (trimmed) {
    const slash = trimmed.indexOf("/");
    if (slash > 0 && slash < trimmed.length - 1) {
      return {
        providerId: explicitProvider || trimmed.slice(0, slash),
        modelId: trimmed.slice(slash + 1),
      };
    }
    return {
      providerId: explicitProvider || env.CLINE_PROVIDER?.trim() || DEFAULT_CLINE_PROVIDER,
      modelId: trimmed,
    };
  }
  return {
    providerId: explicitProvider || env.CLINE_PROVIDER?.trim() || DEFAULT_CLINE_PROVIDER,
    modelId: env.CLINE_MODEL?.trim() || DEFAULT_CLINE_MODEL,
  };
}

/**
 * Translates a `ClinePlugin` `InteractiveLaunchSpec` and Spaces turn options
 * into `@cline/sdk` (`ClineCore`) initialization and session-start options.
 */
export function buildClineSdkConfig(opts: {
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
}): ClineSdkConfigBundle {
  const parsed = parseLaunchArgvFlags(opts.launch.argv);
  const env = buildSdkEnv(opts.launch);
  const { providerId, modelId } = splitProviderAndModel(
    opts.model?.trim() || parsed.modelId,
    parsed.providerId,
    env,
  );

  let mode: AgentMode = parsed.mode ?? "act";
  let yolo = parsed.yolo ?? false;

  switch (opts.accessLevel) {
    case "read-only":
      mode = "plan";
      yolo = false;
      break;
    case "auto":
      mode = "act";
      yolo = true;
      break;
    case "full":
      mode = "act";
      yolo = true;
      break;
    case "default":
      mode = "act";
      yolo = false;
      break;
    default:
      break;
  }

  const apiKey =
    parsed.apiKey ||
    env.CLINE_API_KEY?.trim() ||
    env.ANTHROPIC_API_KEY?.trim() ||
    env.OPENAI_API_KEY?.trim() ||
    undefined;
  const baseUrl = parsed.baseUrl || env.CLINE_BASE_URL?.trim() || undefined;
  const reasoningEffort = (opts.effort?.trim() || parsed.effort)?.toLowerCase();

  const coreOptions: ClineCoreOptions = {
    clientName: "spacesd",
    backendMode: "local",
  };

  const startInput: ClineCoreStartInput = {
    source: "cli",
    mode,
    config: {
      cwd: opts.launch.cwd,
      providerId,
      modelId,
      systemPrompt: "",
      enableTools: true,
      enableSpawnAgent: false,
      enableAgentTeams: false,
      yolo,
      ...(opts.sessionId?.trim() ? { sessionId: opts.sessionId.trim() } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(reasoningEffort
        ? {
            reasoningEffort: reasoningEffort as NonNullable<
              ClineCoreStartInput["config"]["reasoningEffort"]
            >,
          }
        : {}),
    },
  };

  return {
    coreOptions,
    startInput,
    mode,
    env,
  };
}

function summarizeToolValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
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

function toHeadlessError(err: unknown, aborted: boolean, cancelReason?: string): ClineHeadlessError {
  if (err instanceof ClineHeadlessError) {
    return err;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (aborted || (err instanceof Error && err.name === "AbortError")) {
    return new ClineHeadlessError(
      "cancelled",
      cancelReason || msg || "Cline turn cancelled",
      false,
    );
  }
  return new ClineHeadlessError("sdk_error", msg || "Cline SDK error", isRetryableMessage(msg));
}

async function defaultClineCoreFactory(options: ClineCoreOptions): Promise<ClineSdkCoreLike> {
  const sdk = await loadClineSdk();
  return sdk.ClineCore.create(options);
}

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (error: Error) => void;
}

/**
 * Headless executor backed by `@cline/sdk` (`ClineCore`).
 *
 * Lazily initializes a local `ClineCore`, starts or resumes a session, streams
 * `CoreSessionEvent`s (`agent_event` text/tool/usage/error frames) into
 * normalized `HeadlessTurnEvent`s, and cleanly aborts/stops/disposes on teardown.
 */
export class ClineHeadlessExecutor implements HeadlessSession {
  readonly agent = "cline";
  readonly threadId: string;

  private readonly launch: InteractiveLaunchSpec;
  private readonly accessLevel?: AccessLevel;
  private readonly model?: string;
  private readonly effort?: string;
  private readonly coreFactory: ClineCoreFactory;
  private readonly pendingQueue: QueuedTurn[] = [];

  private currentSessionId?: string;
  private configBundle: ClineSdkConfigBundle | null = null;
  private core: ClineSdkCoreLike | null = null;
  private sessionStarted = false;
  private emittedSessionInit = false;
  private cumulativeUsage: TurnUsage | undefined;
  private activeAbortController: AbortController | null = null;
  private activeTurnDone: Promise<void> | null = null;
  private activeCancelReason: string | undefined;
  private pumping = false;
  private stopped = false;

  constructor(opts: ClineHeadlessExecutorOptions) {
    this.threadId = opts.threadId;
    this.launch = opts.launch;
    this.currentSessionId = opts.sessionId?.trim() || undefined;
    this.accessLevel = opts.accessLevel;
    this.model = opts.model;
    this.effort = opts.effort;
    this.coreFactory = opts.coreFactory ?? defaultClineCoreFactory;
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
        new ClineHeadlessError("session_stopped", "Cline headless session has been stopped", false),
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
      queued.reject(new ClineHeadlessError("cancelled", msg, false));
    }

    const wasRunning = this.activeAbortController !== null;
    if (this.activeAbortController && !this.activeAbortController.signal.aborted) {
      this.activeAbortController.abort(new ClineHeadlessError("cancelled", msg, false));
    }
    if (this.core && this.currentSessionId && wasRunning) {
      await Promise.resolve(this.core.abort?.(this.currentSessionId, msg)).catch(() => {});
    }
    if (this.activeTurnDone) {
      await this.activeTurnDone.catch(() => {});
    }
  }

  async stopAndFlush(): Promise<{ sessionId?: string; usage?: TurnUsage }> {
    this.stopped = true;
    await this.cancel("session stopped");

    const core = this.core;
    this.core = null;
    if (core) {
      if (this.currentSessionId && this.sessionStarted) {
        await Promise.resolve(core.stop?.(this.currentSessionId)).catch(() => {});
      }
      await Promise.resolve(core.dispose?.("session stopped")).catch(() => {});
    }

    return {
      ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}),
      ...(this.cumulativeUsage ? { usage: { ...this.cumulativeUsage } } : {}),
    };
  }

  private async ensureSession(): Promise<{
    core: ClineSdkCoreLike;
    sessionId: string;
    bundle: ClineSdkConfigBundle;
  }> {
    if (!this.configBundle) {
      this.configBundle = buildClineSdkConfig({
        launch: this.launch,
        sessionId: this.currentSessionId,
        accessLevel: this.accessLevel,
        model: this.model,
        effort: this.effort,
      });
    }
    const bundle = this.configBundle;

    if (!this.core) {
      this.core = await this.coreFactory(bundle.coreOptions);
    }

    if (!this.sessionStarted) {
      if (this.currentSessionId && this.core.get) {
        const existing = await this.core.get(this.currentSessionId);
        if (existing) {
          this.sessionStarted = true;
          return { core: this.core, sessionId: this.currentSessionId, bundle };
        }
      }

      const started = await this.core.start(bundle.startInput);
      if (started.sessionId?.trim()) {
        this.currentSessionId = started.sessionId.trim();
      }
      if (!this.currentSessionId) {
        throw new ClineHeadlessError(
          "session_start_failed",
          "ClineCore.start() did not return a sessionId",
          false,
        );
      }
      this.sessionStarted = true;
    }

    return { core: this.core, sessionId: this.currentSessionId!, bundle };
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
      throw new ClineHeadlessError(
        "session_stopped",
        "Cline headless session was stopped before turn started",
        false,
      );
    }

    const emit = (event: HeadlessTurnEvent): void => {
      onEvent?.(event);
    };

    const abortController = new AbortController();
    this.activeAbortController = abortController;
    this.activeCancelReason = undefined;

    let streamedText = "";
    let fallbackText = "";
    let observedModel = this.model;
    let turnUsage: TurnUsage | undefined;
    let unrecoverableError: { message: string; retryable: boolean } | undefined;
    const seenToolStarts = new Set<string>();
    const seenToolEnds = new Set<string>();
    let unsubscribe: (() => void) | undefined;

    try {
      const { core, sessionId, bundle } = await this.ensureSession();

      if (!observedModel && bundle.startInput.config.modelId) {
        observedModel = `${bundle.startInput.config.providerId}/${bundle.startInput.config.modelId}`;
      }

      if (!this.emittedSessionInit) {
        this.emittedSessionInit = true;
        emit({
          type: "session_init",
          sessionId,
          ...(observedModel ? { model: observedModel } : {}),
        });
      }

      unsubscribe = core.subscribe(
        (event) => {
          if (event.type !== "agent_event") {
            return;
          }
          if (event.payload.sessionId !== sessionId) {
            return;
          }
          const ev = event.payload.event;

          if (ev.type === "content_start") {
            if (ev.contentType === "text" && typeof ev.text === "string" && ev.text.length > 0) {
              streamedText += ev.text;
              emit({ type: "text_delta", text: ev.text });
            } else if (ev.contentType === "tool") {
              const callId = ev.toolCallId || `tool-${seenToolStarts.size + 1}`;
              if (!seenToolStarts.has(callId)) {
                seenToolStarts.add(callId);
                emit({
                  type: "tool_use",
                  id: callId,
                  name: ev.toolName || "tool",
                  input: ev.input,
                });
              }
            }
            return;
          }

          if (ev.type === "content_end") {
            if (ev.contentType === "text" && typeof ev.text === "string" && ev.text.length > 0) {
              fallbackText = ev.text;
            } else if (ev.contentType === "tool") {
              const callId = ev.toolCallId || `tool-${seenToolEnds.size + 1}`;
              if (!seenToolEnds.has(callId)) {
                seenToolEnds.add(callId);
                emit({
                  type: "tool_result",
                  id: callId,
                  output: ev.error ? ev.error : summarizeToolValue(ev.output),
                  isError: Boolean(ev.error),
                });
              }
            }
            return;
          }

          if (ev.type === "usage") {
            const cost = finiteNumber(ev.cost) ?? 0;
            turnUsage = addUsage(turnUsage, {
              input_tokens: finiteNumber(ev.inputTokens) ?? 0,
              output_tokens: finiteNumber(ev.outputTokens) ?? 0,
              reasoning_tokens: finiteNumber(ev.reasoningTokenCount) ?? 0,
              cache_read_tokens: finiteNumber(ev.cacheReadTokens) ?? 0,
              cache_write_tokens: finiteNumber(ev.cacheWriteTokens) ?? 0,
              cost_usd: cost,
              cost_priced: cost > 0,
            });
            return;
          }

          if (ev.type === "done" && typeof ev.text === "string" && ev.text.length > 0) {
            fallbackText = ev.text;
            return;
          }

          if (ev.type === "error" && !ev.recoverable) {
            const msg = ev.error?.message || "Cline agent error";
            unrecoverableError = {
              message: msg,
              retryable: isRetryableMessage(msg),
            };
          }
        },
        { sessionId },
      );

      const result = await core.send({
        sessionId,
        prompt,
        mode: bundle.mode,
      });

      if (abortController.signal.aborted) {
        const err = new ClineHeadlessError(
          "cancelled",
          this.activeCancelReason || "Cline turn cancelled",
          false,
        );
        emit({ type: "failed", code: err.code, message: err.message, retryable: err.retryable });
        throw err;
      }

      if (unrecoverableError) {
        emit({
          type: "failed",
          code: "agent_error",
          message: unrecoverableError.message,
          retryable: unrecoverableError.retryable,
        });
        throw new ClineHeadlessError(
          "agent_error",
          unrecoverableError.message,
          unrecoverableError.retryable,
        );
      }

      if (result?.model?.id) {
        observedModel = result.model.provider
          ? `${result.model.provider}/${result.model.id}`
          : result.model.id;
      }

      if (!turnUsage && result?.usage) {
        const cost = finiteNumber(result.usage.totalCost) ?? 0;
        turnUsage = {
          input_tokens: finiteNumber(result.usage.inputTokens) ?? 0,
          output_tokens: finiteNumber(result.usage.outputTokens) ?? 0,
          reasoning_tokens: 0,
          cache_read_tokens: finiteNumber(result.usage.cacheReadTokens) ?? 0,
          cache_write_tokens: finiteNumber(result.usage.cacheWriteTokens) ?? 0,
          cost_usd: cost,
          cost_priced: cost > 0,
        };
      }

      if (turnUsage) {
        this.cumulativeUsage = addUsage(this.cumulativeUsage, turnUsage);
      }

      const finalText = result?.text || streamedText || fallbackText;
      if (!streamedText && finalText) {
        emit({ type: "text_delta", text: finalText });
      }
      const replyPreview = buildReplyPreview(finalText);

      emit({
        type: "completed",
        sessionId,
        ...(replyPreview ? { replyPreview } : {}),
        ...(observedModel ? { model: observedModel } : {}),
        ...(turnUsage ? { usage: turnUsage } : {}),
      });

      return {
        sessionId,
        ...(replyPreview ? { replyPreview } : {}),
        ...(observedModel ? { model: observedModel } : {}),
        ...(turnUsage ? { usage: turnUsage } : {}),
      };
    } catch (err) {
      const normalized = toHeadlessError(
        err,
        abortController.signal.aborted,
        this.activeCancelReason,
      );
      if (!(err instanceof ClineHeadlessError)) {
        emit({
          type: "failed",
          code: normalized.code,
          message: normalized.message,
          retryable: normalized.retryable,
        });
      }
      throw normalized;
    } finally {
      unsubscribe?.();
      if (this.activeAbortController === abortController) {
        this.activeAbortController = null;
      }
    }
  }
}
