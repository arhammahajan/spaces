import type {
  ApprovalMode,
  CodexOptions,
  ModelReasoningEffort,
  RunStreamedResult,
  SandboxMode,
  ThreadEvent,
  ThreadOptions,
  TurnOptions,
  Usage,
} from "@openai/codex-sdk";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

/**
 * Minimal structural interface satisfied by `@openai/codex-sdk`'s `Thread`
 * (allowing deterministic mock threads in unit tests).
 */
export interface CodexSdkThreadLike {
  readonly id: string | null;
  runStreamed(input: string, turnOptions?: TurnOptions): Promise<RunStreamedResult>;
}

/**
 * Minimal structural interface satisfied by `@openai/codex-sdk`'s `Codex`
 * (allowing deterministic mock clients in unit tests).
 */
export interface CodexSdkClientLike {
  startThread(options?: ThreadOptions): CodexSdkThreadLike;
  resumeThread(id: string, options?: ThreadOptions): CodexSdkThreadLike;
}

/**
 * Factory creating a Codex SDK client (defaults to `new Codex(options)` from `@openai/codex-sdk`).
 */
export type CodexClientFactory = (
  options: CodexOptions,
) => CodexSdkClientLike | Promise<CodexSdkClientLike>;

/**
 * Options for constructing `CodexHeadlessExecutor` backed by `@openai/codex-sdk`.
 */
export interface CodexHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  clientFactory?: CodexClientFactory;
}

/**
 * Structured error thrown when a Codex SDK turn fails, cancels, or aborts.
 */
export class CodexHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "CodexHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

const VALID_REASONING_EFFORTS = new Set<ModelReasoningEffort>([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
]);

function extractConfigOverrides(argv: readonly string[]): string[] {
  const overrides: string[] = [];
  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if ((tok === "-c" || tok === "--config") && i + 1 < argv.length) {
      overrides.push(argv[i + 1]!);
      i += 1;
    } else if (tok.startsWith("--config=")) {
      overrides.push(tok.slice("--config=".length));
    }
  }
  return overrides;
}

function buildSdkEnv(launch: InteractiveLaunchSpec): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) {
      out[k] = v;
    }
  }
  for (const key of launch.unsetEnv) {
    delete out[key];
  }
  for (const [k, v] of Object.entries(launch.env)) {
    out[k] = v;
  }
  return out;
}

/**
 * Translates a `CodexPlugin` `InteractiveLaunchSpec` into `@openai/codex-sdk` `CodexOptions`.
 */
export function buildCodexSdkOptions(launch: InteractiveLaunchSpec): CodexOptions {
  const codexPath = launch.argv[0]?.trim();
  const configOverrides = extractConfigOverrides(launch.argv);
  const env = buildSdkEnv(launch);

  const opts: CodexOptions = {
    env,
    ...(codexPath && codexPath !== "codex" ? { codexPathOverride: codexPath } : {}),
    ...(configOverrides.length > 0 ? { configOverrides } : {}),
  };
  return opts;
}

/**
 * Translates Spaces `AccessLevel`, `cwd`, `model`, and `effort` into `@openai/codex-sdk` `ThreadOptions`.
 */
export function buildCodexThreadOptions(opts: {
  cwd: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
}): ThreadOptions {
  let sandboxMode: SandboxMode | undefined;
  let approvalPolicy: ApprovalMode | undefined;

  switch (opts.accessLevel) {
    case "read-only":
      sandboxMode = "read-only";
      approvalPolicy = "on-request";
      break;
    case "auto":
      sandboxMode = "workspace-write";
      approvalPolicy = "on-request";
      break;
    case "full":
      sandboxMode = "danger-full-access";
      approvalPolicy = "never";
      break;
    default:
      break;
  }

  const normalizedEffort = opts.effort?.trim().toLowerCase() as ModelReasoningEffort | undefined;
  const modelReasoningEffort =
    normalizedEffort && VALID_REASONING_EFFORTS.has(normalizedEffort)
      ? normalizedEffort
      : undefined;

  return {
    workingDirectory: opts.cwd,
    skipGitRepoCheck: true,
    ...(opts.model?.trim() ? { model: opts.model.trim() } : {}),
    ...(sandboxMode ? { sandboxMode } : {}),
    ...(approvalPolicy ? { approvalPolicy } : {}),
    ...(modelReasoningEffort ? { modelReasoningEffort } : {}),
  };
}

function mapSdkUsage(usage: Usage): TurnUsage {
  return {
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    reasoning_tokens: usage.reasoning_output_tokens ?? 0,
    cache_read_tokens: usage.cached_input_tokens ?? 0,
    cache_write_tokens: usage.cache_write_input_tokens ?? 0,
    cost_usd: 0,
    cost_priced: false,
  };
}

function addUsage(base: TurnUsage | undefined, delta: TurnUsage): TurnUsage {
  if (!base) {
    return { ...delta };
  }
  return {
    input_tokens: base.input_tokens + delta.input_tokens,
    output_tokens: base.output_tokens + delta.output_tokens,
    reasoning_tokens: base.reasoning_tokens + delta.reasoning_tokens,
    cache_read_tokens: base.cache_read_tokens + delta.cache_read_tokens,
    cache_write_tokens: base.cache_write_tokens + delta.cache_write_tokens,
    cost_usd: base.cost_usd + delta.cost_usd,
    cost_priced: base.cost_priced || delta.cost_priced,
  };
}

function isRetryableMessage(message: string): boolean {
  return /rate.?limit|429|overloaded|temporarily|timeout|unavailable/i.test(message);
}

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (error: Error) => void;
}

/**
 * Headless Codex executor backed by the official `@openai/codex-sdk`
 * (`Codex.startThread` / `Codex.resumeThread` + `thread.runStreamed`),
 * normalizing SDK `ThreadEvent`s into Spaces `HeadlessSession` turns.
 */
export class CodexHeadlessExecutor implements HeadlessSession {
  readonly agent = "codex";
  readonly threadId: string;

  private readonly launch: InteractiveLaunchSpec;
  private readonly threadOptions: ThreadOptions;
  private readonly clientFactory: CodexClientFactory;
  private readonly pendingQueue: QueuedTurn[] = [];

  private sdkClient: CodexSdkClientLike | null = null;
  private sdkThread: CodexSdkThreadLike | null = null;
  private sessionId: string | undefined;
  private cumulativeUsage: TurnUsage | undefined;
  private activeAbort: AbortController | null = null;
  private activeTurnDone: Promise<void> | null = null;
  private activeCancelReason: string | undefined;
  private pumping = false;
  private stopped = false;

  constructor(options: CodexHeadlessExecutorOptions) {
    this.threadId = options.threadId;
    this.launch = options.launch;
    this.sessionId = options.sessionId?.trim() || undefined;
    this.threadOptions = buildCodexThreadOptions({
      cwd: options.launch.cwd,
      accessLevel: options.accessLevel,
      model: options.model,
      effort: options.effort,
    });
    this.clientFactory =
      options.clientFactory ??
      (async (sdkOpts) => {
        const { Codex } = await import("@openai/codex-sdk");
        return new Codex(sdkOpts);
      });
  }

  getSessionId(): string | undefined {
    return this.sdkThread?.id ?? this.sessionId;
  }

  isRunning(): boolean {
    return this.activeAbort !== null;
  }

  sendTurn(
    prompt: string,
    onEvent?: (event: HeadlessTurnEvent) => void,
  ): Promise<HeadlessTurnResult> {
    if (this.stopped) {
      return Promise.reject(
        new CodexHeadlessError("session_stopped", "Codex headless session has been stopped"),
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
      queued.reject(new CodexHeadlessError("cancelled", msg, false));
    }

    if (this.activeAbort && !this.activeAbort.signal.aborted) {
      this.activeAbort.abort(new CodexHeadlessError("cancelled", msg, false));
    }
    if (this.activeTurnDone) {
      await this.activeTurnDone.catch(() => {});
    }
  }

  async stopAndFlush(): Promise<{ sessionId?: string; usage?: TurnUsage }> {
    this.stopped = true;
    await this.cancel("session stopped");
    return {
      ...(this.getSessionId() ? { sessionId: this.getSessionId() } : {}),
      ...(this.cumulativeUsage ? { usage: { ...this.cumulativeUsage } } : {}),
    };
  }

  private async ensureThread(): Promise<CodexSdkThreadLike> {
    if (!this.sdkClient) {
      this.sdkClient = await this.clientFactory(buildCodexSdkOptions(this.launch));
    }
    if (!this.sdkThread) {
      this.sdkThread = this.sessionId
        ? this.sdkClient.resumeThread(this.sessionId, this.threadOptions)
        : this.sdkClient.startThread(this.threadOptions);
    }
    return this.sdkThread;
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
    const thread = await this.ensureThread();
    const abortController = new AbortController();
    this.activeAbort = abortController;
    this.activeCancelReason = undefined;
    let markDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      markDone = resolve;
    });
    this.activeTurnDone = donePromise;

    let replyPreview: string | undefined;
    let turnUsage: TurnUsage | undefined;
    let terminalError: CodexHeadlessError | null = null;
    const emittedTextByItem = new Map<string, string>();

    try {
      const { events } = await thread.runStreamed(prompt, {
        signal: abortController.signal,
      });

      for await (const event of events) {
        if (abortController.signal.aborted) {
          throw new CodexHeadlessError(
            "cancelled",
            this.activeCancelReason ?? "Turn cancelled",
            false,
          );
        }
        const handled = this.handleSdkEvent(event, onEvent, emittedTextByItem);
        if (handled.replyPreview !== undefined) {
          replyPreview = handled.replyPreview;
        }
        if (handled.usage !== undefined) {
          turnUsage = handled.usage;
        }
        if (handled.error) {
          terminalError = handled.error;
        }
      }

      if (abortController.signal.aborted) {
        throw new CodexHeadlessError(
          "cancelled",
          this.activeCancelReason ?? "Turn cancelled",
          false,
        );
      }

      if (terminalError) {
        throw terminalError;
      }

      const resolvedSessionId = this.getSessionId();
      const result: HeadlessTurnResult = {
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        ...(replyPreview !== undefined ? { replyPreview } : {}),
        ...(turnUsage ? { usage: turnUsage } : {}),
      };

      onEvent?.({
        type: "completed",
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
        ...(result.replyPreview !== undefined ? { replyPreview: result.replyPreview } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
      });

      return result;
    } catch (err) {
      if (abortController.signal.aborted) {
        throw new CodexHeadlessError(
          "cancelled",
          this.activeCancelReason ?? "Turn cancelled",
          false,
        );
      }
      if (err instanceof CodexHeadlessError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const retryable = isRetryableMessage(message);
      const wrapped = new CodexHeadlessError("codex_sdk_error", message, retryable);
      onEvent?.({
        type: "failed",
        code: wrapped.code,
        message: wrapped.message,
        retryable: wrapped.retryable,
      });
      throw wrapped;
    } finally {
      if (this.activeAbort === abortController) {
        this.activeAbort = null;
      }
      if (this.activeTurnDone === donePromise) {
        this.activeTurnDone = null;
      }
      markDone();
    }
  }

  private handleSdkEvent(
    event: ThreadEvent,
    onEvent: ((event: HeadlessTurnEvent) => void) | undefined,
    emittedTextByItem: Map<string, string>,
  ): {
    replyPreview?: string;
    usage?: TurnUsage;
    error?: CodexHeadlessError;
  } {
    switch (event.type) {
      case "thread.started": {
        if (event.thread_id) {
          this.sessionId = event.thread_id;
          onEvent?.({ type: "session_init", sessionId: event.thread_id });
        }
        return {};
      }

      case "item.started": {
        const item = event.item;
        if (item.type === "command_execution") {
          onEvent?.({
            type: "tool_use",
            id: item.id,
            name: "command_execution",
            input: { command: item.command },
          });
        } else if (item.type === "mcp_tool_call") {
          onEvent?.({
            type: "tool_use",
            id: item.id,
            name: `${item.server}/${item.tool}`,
            input: item.arguments,
          });
        } else if (item.type === "file_change") {
          onEvent?.({
            type: "tool_use",
            id: item.id,
            name: "file_change",
            input: { changes: item.changes },
          });
        }
        return {};
      }

      case "item.updated":
      case "item.completed": {
        const item = event.item;
        if (item.type === "agent_message") {
          const prev = emittedTextByItem.get(item.id) ?? "";
          if (item.text.length > prev.length && item.text.startsWith(prev)) {
            const delta = item.text.slice(prev.length);
            if (delta.length > 0) {
              emittedTextByItem.set(item.id, item.text);
              onEvent?.({ type: "text_delta", text: delta });
            }
          } else if (item.text !== prev && item.text.length > 0) {
            emittedTextByItem.set(item.id, item.text);
            onEvent?.({ type: "text_delta", text: item.text });
          }
          return { replyPreview: item.text };
        }

        if (event.type === "item.completed") {
          if (item.type === "command_execution") {
            onEvent?.({
              type: "tool_result",
              id: item.id,
              output: item.aggregated_output,
              isError: item.status === "failed",
            });
          } else if (item.type === "mcp_tool_call") {
            onEvent?.({
              type: "tool_result",
              id: item.id,
              output: item.error?.message ?? JSON.stringify(item.result ?? null),
              isError: item.status === "failed",
            });
          } else if (item.type === "file_change") {
            onEvent?.({
              type: "tool_result",
              id: item.id,
              output: JSON.stringify(item.changes),
              isError: item.status === "failed",
            });
          } else if (item.type === "error") {
            const err = new CodexHeadlessError(
              "codex_item_error",
              item.message,
              isRetryableMessage(item.message),
            );
            onEvent?.({
              type: "failed",
              code: err.code,
              message: err.message,
              retryable: err.retryable,
            });
            return { error: err };
          }
        }
        return {};
      }

      case "turn.completed": {
        const usage = mapSdkUsage(event.usage);
        this.cumulativeUsage = addUsage(this.cumulativeUsage, usage);
        return { usage };
      }

      case "turn.failed": {
        const message = event.error?.message || "Codex turn failed";
        const err = new CodexHeadlessError(
          "turn_failed",
          message,
          isRetryableMessage(message),
        );
        onEvent?.({
          type: "failed",
          code: err.code,
          message: err.message,
          retryable: err.retryable,
        });
        return { error: err };
      }

      case "error": {
        const message = event.message || "Codex SDK stream error";
        const err = new CodexHeadlessError(
          "codex_error",
          message,
          isRetryableMessage(message),
        );
        onEvent?.({
          type: "failed",
          code: err.code,
          message: err.message,
          retryable: err.retryable,
        });
        return { error: err };
      }

      default:
        return {};
    }
  }
}
