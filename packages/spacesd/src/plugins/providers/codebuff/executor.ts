import {
  CodebuffClient,
  type CodebuffClientOptions,
  type PrintModeEvent,
  type RunOptions,
  type RunState,
} from "@codebuff/sdk";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

export interface CodebuffRuntimeConfig {
  readonly clientOptions: CodebuffClientOptions;
  readonly agent: string;
  readonly costMode?: string;
  readonly readOnly: boolean;
}

/**
 * Minimal structural interface for `@codebuff/sdk`'s `CodebuffClient`
 * (allowing deterministic mocks in unit tests).
 */
export interface CodebuffClientLike {
  run(options: RunOptions & CodebuffClientOptions): Promise<RunState>;
}

/**
 * Factory creating a `CodebuffClient` (defaults to `new CodebuffClient(config.clientOptions)`).
 */
export type CodebuffClientFactory = (
  config: CodebuffRuntimeConfig,
) => CodebuffClientLike | Promise<CodebuffClientLike>;

export interface CodebuffHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  /** Optional factory override for constructing the SDK client (primarily for tests). */
  clientFactory?: CodebuffClientFactory;
}

export class CodebuffHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "CodebuffHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

function zeroUsage(): TurnUsage {
  return {
    input_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_usd: 0,
    cost_priced: false,
  };
}

function addTurnUsage(target: TurnUsage, delta: TurnUsage): void {
  target.input_tokens += delta.input_tokens;
  target.output_tokens += delta.output_tokens;
  target.reasoning_tokens += delta.reasoning_tokens;
  target.cache_read_tokens += delta.cache_read_tokens;
  target.cache_write_tokens += delta.cache_write_tokens;
  target.cost_usd += delta.cost_usd;
  if (delta.cost_priced) target.cost_priced = true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function summarizeValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (isRecord(item) && item.type === "json" && "value" in item) {
        parts.push(summarizeValue(item.value));
      } else if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
        parts.push(item.text);
      } else {
        parts.push(summarizeValue(item));
      }
    }
    return parts.filter(Boolean).join("\n");
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function mapEffortToCostMode(effort?: string): string | undefined {
  if (!effort) return undefined;
  const lower = effort.trim().toLowerCase();
  if (lower === "minimal" || lower === "low" || lower === "lite") return "lite";
  if (lower === "medium" || lower === "normal" || lower === "default") return "normal";
  if (lower === "high" || lower === "xhigh" || lower === "max" || lower === "ultra") return "max";
  return undefined;
}

function isRetryableError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("429") ||
    lower.includes("rate limit") ||
    lower.includes("rate_limit") ||
    lower.includes("overloaded") ||
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("502") ||
    lower.includes("503") ||
    lower.includes("504") ||
    lower.includes("econnreset") ||
    lower.includes("temporarily unavailable")
  );
}

function buildProcessEnv(launch: InteractiveLaunchSpec): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(launch.env)) {
    env[k] = v;
  }
  for (const k of launch.unsetEnv) {
    delete env[k];
  }
  return env;
}

/**
 * Translates a spacesd `InteractiveLaunchSpec` + headless options into
 * `@codebuff/sdk`'s `CodebuffClientOptions` and default run settings.
 */
export function buildCodebuffConfig(opts: {
  launch: InteractiveLaunchSpec;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
}): CodebuffRuntimeConfig {
  const argv = opts.launch.argv;
  const env = buildProcessEnv(opts.launch);

  let apiKey = env.CODEBUFF_API_KEY;
  let argvAgent: string | undefined;
  let costMode: string | undefined;
  let maxAgentSteps: number | undefined;
  let skillsDir: string | undefined;

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    const next = argv[i + 1];

    if ((arg === "--agent" || arg === "--model" || arg === "-m") && next) {
      argvAgent = next;
      i += 1;
    } else if (arg.startsWith("--agent=")) {
      argvAgent = arg.slice("--agent=".length);
    } else if (arg.startsWith("--model=")) {
      argvAgent = arg.slice("--model=".length);
    } else if (arg === "--api-key" && next) {
      apiKey = next;
      i += 1;
    } else if (arg.startsWith("--api-key=")) {
      apiKey = arg.slice("--api-key=".length);
    } else if ((arg === "--cost-mode" || arg === "--mode") && next) {
      costMode = next;
      i += 1;
    } else if (arg.startsWith("--cost-mode=")) {
      costMode = arg.slice("--cost-mode=".length);
    } else if (arg === "--max-steps" && next) {
      const n = Number.parseInt(next, 10);
      if (Number.isInteger(n) && n >= 1) maxAgentSteps = n;
      i += 1;
    } else if (arg.startsWith("--max-steps=")) {
      const n = Number.parseInt(arg.slice("--max-steps=".length), 10);
      if (Number.isInteger(n) && n >= 1) maxAgentSteps = n;
    } else if (arg === "--skills-dir" && next) {
      skillsDir = next;
      i += 1;
    } else if (arg.startsWith("--skills-dir=")) {
      skillsDir = arg.slice("--skills-dir=".length);
    } else if (arg === "--lite") {
      costMode = "lite";
    } else if (arg === "--max") {
      costMode = "max";
    }
  }

  const readOnly = opts.accessLevel === "read-only";
  const effectiveCostMode = costMode ?? mapEffortToCostMode(opts.effort);
  const agent = opts.model ?? argvAgent ?? "base";

  const overrideTools: CodebuffClientOptions["overrideTools"] = readOnly
    ? {
        write_file: async () => [
          {
            type: "json",
            value: { errorMessage: "Blocked: read-only mode does not permit file writes." },
          },
        ],
        str_replace: async () => [
          {
            type: "json",
            value: { errorMessage: "Blocked: read-only mode does not permit file edits." },
          },
        ],
        run_terminal_command: async () => [
          {
            type: "json",
            value: { errorMessage: "Blocked: read-only mode does not permit terminal commands." },
          },
        ],
      }
    : undefined;

  const clientOptions: CodebuffClientOptions = {
    ...(apiKey ? { apiKey } : {}),
    cwd: opts.launch.cwd,
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(maxAgentSteps !== undefined ? { maxAgentSteps } : {}),
    ...(skillsDir ? { skillsDir } : {}),
    ...(overrideTools ? { overrideTools } : {}),
  };

  return {
    clientOptions,
    agent,
    ...(effectiveCostMode ? { costMode: effectiveCostMode } : {}),
    readOnly,
  };
}

function extractOutputText(output: RunState["output"]): string {
  if (!output || !isRecord(output)) return "";
  if (output.type === "lastMessage" && "value" in output) {
    return summarizeValue(output.value);
  }
  if (output.type === "structuredOutput" && "value" in output) {
    return summarizeValue(output.value);
  }
  if (output.type === "allMessages" && Array.isArray(output.value)) {
    for (let i = output.value.length - 1; i >= 0; i -= 1) {
      const msg = output.value[i];
      if (isRecord(msg) && msg.role === "assistant") {
        const txt = summarizeValue(msg.content);
        if (txt) return txt;
      }
    }
  }
  return "";
}

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (err: Error) => void;
}

/**
 * Headless executor backed by `@codebuff/sdk` (`CodebuffClient`).
 *
 * Chains multi-turn conversations via `previousRun: RunState`, streams
 * `handleStreamChunk` and `handleEvent` (`PrintModeEvent`) into
 * `HeadlessTurnEvent`s, supports `AbortSignal` cancellation, and enforces
 * `read-only` via `overrideTools`.
 */
export class CodebuffHeadlessExecutor implements HeadlessSession {
  readonly agent = "codebuff";
  readonly threadId: string;

  private readonly config: CodebuffRuntimeConfig;
  private readonly clientFactory?: CodebuffClientFactory;

  private client?: CodebuffClientLike;
  private sessionId?: string;
  private lastRunState?: RunState;
  private readonly cumulativeUsage: TurnUsage = zeroUsage();

  private readonly queue: QueuedTurn[] = [];
  private draining = false;
  private stopped = false;

  private activeAbort?: AbortController;
  private activeCancelReason = "";

  constructor(opts: CodebuffHeadlessExecutorOptions) {
    this.threadId = opts.threadId;
    this.sessionId = opts.sessionId;
    this.clientFactory = opts.clientFactory;
    this.config = buildCodebuffConfig({
      launch: opts.launch,
      accessLevel: opts.accessLevel,
      model: opts.model,
      effort: opts.effort,
    });
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  isRunning(): boolean {
    return this.draining;
  }

  sendTurn(
    prompt: string,
    onEvent?: (event: HeadlessTurnEvent) => void,
  ): Promise<HeadlessTurnResult> {
    if (this.stopped) {
      return Promise.reject(
        new CodebuffHeadlessError("session_stopped", "Codebuff headless session has been stopped"),
      );
    }

    return new Promise<HeadlessTurnResult>((resolve, reject) => {
      this.queue.push({ prompt, onEvent, resolve, reject });
      if (!this.draining) {
        void this.drainQueue();
      }
    });
  }

  async cancel(reason?: string): Promise<void> {
    const cancelMsg = reason ? `Turn cancelled: ${reason}` : "Turn cancelled";
    this.activeCancelReason = cancelMsg;

    while (this.queue.length > 0) {
      const queued = this.queue.shift()!;
      queued.reject(new CodebuffHeadlessError("cancelled", cancelMsg, false));
    }

    if (this.activeAbort && !this.activeAbort.signal.aborted) {
      this.activeAbort.abort(new CodebuffHeadlessError("cancelled", cancelMsg, false));
    }
  }

  async stopAndFlush(): Promise<{ sessionId?: string; usage?: TurnUsage }> {
    this.stopped = true;
    await this.cancel("session stopped");
    this.client = undefined;
    this.lastRunState = undefined;

    return {
      sessionId: this.sessionId,
      usage: { ...this.cumulativeUsage },
    };
  }

  private async ensureClient(): Promise<CodebuffClientLike> {
    if (this.client) return this.client;
    this.client = this.clientFactory
      ? await this.clientFactory(this.config)
      : new CodebuffClient(this.config.clientOptions);
    return this.client;
  }

  private async drainQueue(): Promise<void> {
    if (this.draining) return;
    this.draining = true;

    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        if (this.stopped) {
          next.reject(
            new CodebuffHeadlessError(
              "session_stopped",
              "Codebuff headless session has been stopped",
            ),
          );
          continue;
        }
        try {
          const result = await this.executeTurn(next.prompt, next.onEvent);
          next.resolve(result);
        } catch (err) {
          next.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private async executeTurn(
    prompt: string,
    onEvent?: (event: HeadlessTurnEvent) => void,
  ): Promise<HeadlessTurnResult> {
    const emit = (event: HeadlessTurnEvent): void => {
      try {
        onEvent?.(event);
      } catch {
        // Never allow observer errors to break execution.
      }
    };

    const client = await this.ensureClient();
    const abortController = new AbortController();
    this.activeAbort = abortController;
    this.activeCancelReason = "";

    let emittedSessionInit = Boolean(this.sessionId);
    let streamedFromChunks = "";
    let streamedFromEvents = "";
    let observedTotalCost = 0;

    const handleStreamChunk: NonNullable<CodebuffClientOptions["handleStreamChunk"]> = (chunk) => {
      if (typeof chunk === "string" && chunk) {
        streamedFromChunks += chunk;
        emit({ type: "text_delta", text: chunk });
      }
    };

    const handleEvent = (event: PrintModeEvent): void => {
      switch (event.type) {
        case "start": {
          const resolvedId = this.sessionId || event.agentId || this.threadId;
          this.sessionId = resolvedId;
          if (!emittedSessionInit) {
            emittedSessionInit = true;
            emit({ type: "session_init", sessionId: resolvedId });
          }
          return;
        }
        case "text": {
          if (event.text) {
            streamedFromEvents += event.text;
            if (!streamedFromChunks) {
              emit({ type: "text_delta", text: event.text });
            }
          }
          return;
        }
        case "tool_call": {
          emit({
            type: "tool_use",
            id: event.toolCallId,
            name: event.toolName,
            input: event.input,
          });
          return;
        }
        case "tool_result": {
          emit({
            type: "tool_result",
            id: event.toolCallId,
            output: summarizeValue(event.output),
          });
          return;
        }
        case "finish": {
          if (typeof event.totalCost === "number" && Number.isFinite(event.totalCost)) {
            observedTotalCost = event.totalCost;
          }
          return;
        }
        default:
          return;
      }
    };

    try {
      const runState = await client.run({
        ...this.config.clientOptions,
        agent: this.config.agent,
        prompt,
        ...(this.lastRunState ? { previousRun: this.lastRunState } : {}),
        ...(this.config.costMode ? { costMode: this.config.costMode } : {}),
        signal: abortController.signal,
        handleEvent,
        handleStreamChunk,
      });

      if (abortController.signal.aborted) {
        const msg = this.activeCancelReason || "Codebuff turn cancelled";
        emit({ type: "failed", code: "cancelled", message: msg, retryable: false });
        throw new CodebuffHeadlessError("cancelled", msg, false);
      }

      this.lastRunState = runState;

      if (runState.output?.type === "error") {
        const errMsg = runState.output.message || "Codebuff run failed";
        const retryable = isRetryableError(errMsg);
        emit({ type: "failed", code: "codebuff_error", message: errMsg, retryable });
        throw new CodebuffHeadlessError("codebuff_error", errMsg, retryable);
      }

      if (!this.sessionId) {
        this.sessionId = this.threadId;
      }
      if (!emittedSessionInit) {
        emittedSessionInit = true;
        emit({ type: "session_init", sessionId: this.sessionId });
      }

      const finalText =
        streamedFromChunks || streamedFromEvents || extractOutputText(runState.output);
      if (!streamedFromChunks && !streamedFromEvents && finalText) {
        emit({ type: "text_delta", text: finalText });
      }

      const turnUsage: TurnUsage = {
        ...zeroUsage(),
        cost_usd: observedTotalCost,
        cost_priced: observedTotalCost > 0,
      };
      addTurnUsage(this.cumulativeUsage, turnUsage);

      const replyPreview = finalText.trim().slice(0, 400);
      emit({
        type: "completed",
        sessionId: this.sessionId,
        usage: turnUsage,
        replyPreview,
      });

      return {
        sessionId: this.sessionId,
        usage: turnUsage,
        replyPreview,
      };
    } catch (err) {
      if (abortController.signal.aborted) {
        const msg = this.activeCancelReason || "Codebuff turn cancelled";
        if (!(err instanceof CodebuffHeadlessError && err.code === "cancelled")) {
          emit({ type: "failed", code: "cancelled", message: msg, retryable: false });
        }
        throw new CodebuffHeadlessError("cancelled", msg, false);
      }

      if (err instanceof CodebuffHeadlessError) {
        throw err;
      }

      const message = err instanceof Error ? err.message : String(err);
      const retryable = isRetryableError(message);
      emit({ type: "failed", code: "codebuff_error", message, retryable });
      throw new CodebuffHeadlessError("codebuff_error", message, retryable);
    } finally {
      if (this.activeAbort === abortController) {
        this.activeAbort = undefined;
      }
    }
  }
}
