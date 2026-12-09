import type {
  FxAccepted,
  FxEffort,
  FxNodeAgentOptions,
  FxPromptOptions,
  FxSessionOptions,
  FxSessionTurnEvent,
  FxTurnResult,
  FxUsage,
} from "libfx/node";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

/**
 * Minimal structural interface satisfied by `libfx`'s `FxTurn`
 * (allowing deterministic mocks in unit tests).
 */
export interface FxSdkTurnLike extends AsyncIterable<FxSessionTurnEvent> {
  readonly messageId: string;
  readonly accepted: Promise<FxAccepted>;
  readonly result: Promise<FxTurnResult>;
}

/**
 * Minimal structural interface satisfied by `libfx`'s `FxSession`.
 */
export interface FxSdkSessionLike {
  readonly id: string | null;
  prompt(input: string, options?: FxPromptOptions): FxSdkTurnLike;
  cancel(): Promise<void>;
}

/**
 * Minimal structural interface satisfied by `libfx`'s `FxAgent`.
 */
export interface FxSdkAgentLike {
  readonly name: string;
  session(id?: string, options?: FxSessionOptions): FxSdkSessionLike;
  close(): Promise<void>;
}

/**
 * Factory creating a `libfx` `FxAgent` (defaults to `createFxAgent()` from `libfx`).
 */
export type FxAgentFactory = (
  options: FxNodeAgentOptions,
) => FxSdkAgentLike | Promise<FxSdkAgentLike>;

/**
 * Options for constructing `FxHeadlessExecutor` backed by `libfx`.
 */
export interface FxHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  instructions?: string;
  agentFactory?: FxAgentFactory;
}

/**
 * Structured error thrown when a `libfx` turn fails, cancels, or is refused.
 */
export class FxHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "FxHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * Keep the SDK specifier opaque to Bun's AOT `--compile --bytecode` bundler so
 * `libfx` (and its native addon / wasm backend) is resolved at runtime instead
 * of being inlined into the CJS bytecode bundle.
 */
const LIBFX_PACKAGE = "libfx/node";
const REPLY_PREVIEW_MAX_LEN = 240;

async function loadLibfx(): Promise<typeof import("libfx/node")> {
  return (await import(LIBFX_PACKAGE)) as typeof import("libfx/node");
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
  model?: string;
  effort?: FxEffort;
  apiKey?: string;
  instructions?: string;
}

function parseLaunchArgvFlags(argv: readonly string[]): ParsedLaunchFlags {
  let model: string | undefined;
  let effort: FxEffort | undefined;
  let apiKey: string | undefined;
  let instructions: string | undefined;

  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (!tok.startsWith("-")) continue;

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
    if (tok === "--effort" && i + 1 < argv.length) {
      const val = argv[++i]!.trim().toLowerCase();
      if (val) effort = val as FxEffort;
      continue;
    }
    if (tok.startsWith("--effort=")) {
      const val = tok.slice("--effort=".length).trim().toLowerCase();
      if (val) effort = val as FxEffort;
      continue;
    }
    if ((tok === "--api-key" || tok === "--key") && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) apiKey = val;
      continue;
    }
    if (tok.startsWith("--api-key=") || tok.startsWith("--key=")) {
      const val = tok.slice(tok.indexOf("=") + 1).trim();
      if (val) apiKey = val;
      continue;
    }
    if (tok === "--instructions" && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) instructions = val;
      continue;
    }
    if (tok.startsWith("--instructions=")) {
      const val = tok.slice("--instructions=".length).trim();
      if (val) instructions = val;
      continue;
    }
  }

  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(instructions ? { instructions } : {}),
  };
}

/**
 * Translates an `FxPlugin` `InteractiveLaunchSpec` and Spaces turn options
 * into `libfx` `FxNodeAgentOptions`.
 */
export function buildFxAgentOptions(opts: {
  launch: InteractiveLaunchSpec;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  instructions?: string;
}): FxNodeAgentOptions {
  const parsed = parseLaunchArgvFlags(opts.launch.argv);
  const env = buildSdkEnv(opts.launch);

  const modelId = opts.model?.trim() || parsed.model;
  const effort = (opts.effort?.trim().toLowerCase() || parsed.effort) as FxEffort | undefined;
  const apiKey =
    parsed.apiKey ||
    env.AI_GATEWAY_API_KEY?.trim() ||
    env.FX_MODEL_ROUTER_SESSION?.trim() ||
    undefined;

  const baseInstructions = opts.instructions?.trim() || parsed.instructions;
  const instructions =
    opts.accessLevel === "read-only"
      ? [
          baseInstructions,
          "Read-only mode: do not modify files or run mutating commands.",
        ]
          .filter(Boolean)
          .join("\n\n")
      : baseInstructions;

  const modelChoice: Partial<FxNodeAgentOptions> =
    modelId && effort
      ? { model: { id: modelId, effort } }
      : modelId
        ? { model: modelId }
        : effort
          ? { effort }
          : {};

  return {
    handOffOnSigterm: false,
    ...(apiKey ? { apiKey } : {}),
    ...(instructions ? { instructions } : {}),
    ...modelChoice,
  } as FxNodeAgentOptions;
}

function mapFxUsage(usage: FxUsage | undefined): TurnUsage | undefined {
  if (!usage) return undefined;
  const input = finiteNumber(usage.inputTokens);
  const output = finiteNumber(usage.outputTokens);
  const reasoning = finiteNumber(usage.reasoningTokens);
  const cacheRead = finiteNumber(usage.cacheReadTokens);
  const cacheWrite = finiteNumber(usage.cacheWriteTokens);

  if (
    input === undefined &&
    output === undefined &&
    reasoning === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined
  ) {
    return undefined;
  }

  return {
    input_tokens: input ?? 0,
    output_tokens: output ?? 0,
    reasoning_tokens: reasoning ?? 0,
    cache_read_tokens: cacheRead ?? 0,
    cache_write_tokens: cacheWrite ?? 0,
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

function toHeadlessError(err: unknown, aborted: boolean, cancelReason?: string): FxHeadlessError {
  if (err instanceof FxHeadlessError) {
    return err;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (aborted || (err instanceof Error && err.name === "AbortError")) {
    return new FxHeadlessError("cancelled", cancelReason || msg || "FX turn cancelled", false);
  }
  return new FxHeadlessError("sdk_error", msg || "libfx error", isRetryableMessage(msg));
}

async function defaultFxAgentFactory(options: FxNodeAgentOptions): Promise<FxSdkAgentLike> {
  const sdk = await loadLibfx();
  return sdk.createFxAgent(options);
}

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (error: Error) => void;
}

/**
 * Headless executor backed by `libfx` (`createFxAgent()`).
 *
 * Lazily creates an `FxAgent` and durable `FxSession`, streams `FxTurn` events
 * (`text_delta`, `tool_start`, `tool_end`) into normalized `HeadlessTurnEvent`s,
 * captures `sessionId` from `turn.accepted`, and cleanly cancels/closes on teardown.
 */
export class FxHeadlessExecutor implements HeadlessSession {
  readonly agent = "fx";
  readonly threadId: string;

  private readonly launch: InteractiveLaunchSpec;
  private readonly accessLevel?: AccessLevel;
  private readonly model?: string;
  private readonly effort?: string;
  private readonly instructions?: string;
  private readonly agentFactory: FxAgentFactory;
  private readonly pendingQueue: QueuedTurn[] = [];

  private currentSessionId?: string;
  private fxAgent: FxSdkAgentLike | null = null;
  private fxSession: FxSdkSessionLike | null = null;
  private emittedSessionInit = false;
  private cumulativeUsage: TurnUsage | undefined;
  private activeAbortController: AbortController | null = null;
  private activeTurnDone: Promise<void> | null = null;
  private activeCancelReason: string | undefined;
  private pumping = false;
  private stopped = false;

  constructor(opts: FxHeadlessExecutorOptions) {
    this.threadId = opts.threadId;
    this.launch = opts.launch;
    this.currentSessionId = opts.sessionId?.trim() || undefined;
    this.accessLevel = opts.accessLevel;
    this.model = opts.model;
    this.effort = opts.effort;
    this.instructions = opts.instructions;
    this.agentFactory = opts.agentFactory ?? defaultFxAgentFactory;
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
        new FxHeadlessError("session_stopped", "FX headless session has been stopped", false),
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
      queued.reject(new FxHeadlessError("cancelled", msg, false));
    }

    const wasRunning = this.activeAbortController !== null;
    if (this.activeAbortController && !this.activeAbortController.signal.aborted) {
      this.activeAbortController.abort(new FxHeadlessError("cancelled", msg, false));
    }
    if (this.fxSession && wasRunning) {
      await Promise.resolve(this.fxSession.cancel()).catch(() => {});
    }
    if (this.activeTurnDone) {
      await this.activeTurnDone.catch(() => {});
    }
  }

  async stopAndFlush(): Promise<{ sessionId?: string; usage?: TurnUsage }> {
    this.stopped = true;
    await this.cancel("session stopped");

    this.fxSession = null;
    const agent = this.fxAgent;
    this.fxAgent = null;
    if (agent) {
      try {
        await agent.close();
      } catch {
        // Ignore close errors.
      }
    }

    return {
      ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}),
      ...(this.cumulativeUsage ? { usage: { ...this.cumulativeUsage } } : {}),
    };
  }

  private async ensureSession(): Promise<FxSdkSessionLike> {
    if (this.fxSession) {
      return this.fxSession;
    }
    if (!this.fxAgent) {
      const options = buildFxAgentOptions({
        launch: this.launch,
        accessLevel: this.accessLevel,
        model: this.model,
        effort: this.effort,
        instructions: this.instructions,
      });
      this.fxAgent = await this.agentFactory(options);
    }
    this.fxSession = this.fxAgent.session(this.currentSessionId);
    if (this.fxSession.id?.trim()) {
      this.currentSessionId = this.fxSession.id.trim();
    }
    return this.fxSession;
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
      throw new FxHeadlessError(
        "session_stopped",
        "FX headless session was stopped before turn started",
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
    const observedModel = this.model;
    const seenToolStarts = new Set<string>();
    const seenToolEnds = new Set<string>();

    try {
      const session = await this.ensureSession();
      const turn = session.prompt(prompt, { signal: abortController.signal });

      const accepted = await turn.accepted;
      if (accepted.sessionId?.trim()) {
        this.currentSessionId = accepted.sessionId.trim();
      }
      if (this.currentSessionId && !this.emittedSessionInit) {
        this.emittedSessionInit = true;
        emit({
          type: "session_init",
          sessionId: this.currentSessionId,
          ...(observedModel ? { model: observedModel } : {}),
        });
      }

      for await (const event of turn) {
        if (event.type === "text_delta") {
          if (event.delta.length > 0) {
            streamedText += event.delta;
            emit({ type: "text_delta", text: event.delta });
          }
          continue;
        }

        if (event.type === "tool_start") {
          if (!seenToolStarts.has(event.id)) {
            seenToolStarts.add(event.id);
            emit({
              type: "tool_use",
              id: event.id,
              name: event.name || "tool",
              input: event.inputTruncated ? event.inputPreview : event.input,
            });
          }
          continue;
        }

        if (event.type === "tool_end") {
          if (!seenToolEnds.has(event.id)) {
            seenToolEnds.add(event.id);
            emit({
              type: "tool_result",
              id: event.id,
              output: event.content ?? "",
              isError: Boolean(event.isError),
            });
          }
          continue;
        }
      }

      const result = await turn.result;

      if (abortController.signal.aborted || result.stopReason === "cancelled") {
        const err = new FxHeadlessError(
          "cancelled",
          this.activeCancelReason || "FX turn cancelled",
          false,
        );
        emit({ type: "failed", code: err.code, message: err.message, retryable: err.retryable });
        throw err;
      }

      const usage = mapFxUsage(result.usage);
      if (usage) {
        this.cumulativeUsage = addUsage(this.cumulativeUsage, usage);
      }

      if (
        result.stopReason === "error" ||
        result.stopReason === "refused" ||
        result.stopReason === "unknown"
      ) {
        const code =
          typeof result.error?.code === "string" || typeof result.error?.code === "number"
            ? String(result.error.code)
            : result.stopReason;
        const message = result.error?.message?.trim() || `FX turn failed (${result.stopReason})`;
        const retryable = isRetryableMessage(message);
        emit({ type: "failed", code, message, retryable });
        throw new FxHeadlessError(code, message, retryable);
      }

      const replyPreview = buildReplyPreview(streamedText);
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
    } catch (err) {
      const normalized = toHeadlessError(
        err,
        abortController.signal.aborted,
        this.activeCancelReason,
      );
      if (!(err instanceof FxHeadlessError)) {
        emit({
          type: "failed",
          code: normalized.code,
          message: normalized.message,
          retryable: normalized.retryable,
        });
      }
      throw normalized;
    } finally {
      if (this.activeAbortController === abortController) {
        this.activeAbortController = null;
      }
    }
  }
}
