import {
  Auggie,
  type AuggieModel,
  type PredefinedToolType,
  type ToolIdentifier,
} from "@augmentcode/auggie-sdk";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

export type AuggieCreateOptions = NonNullable<Parameters<typeof Auggie.create>[0]>;

/**
 * Minimal structural interface for `@augmentcode/auggie-sdk`'s `Auggie`
 * ACP client (allowing deterministic mocks in unit tests).
 */
export interface AuggieClientLike {
  prompt(
    message: string,
    options?: { isAnswerOnly?: boolean },
  ): Promise<string>;
  onSessionUpdate(callback: (notification: AuggieSessionNotificationLike) => void): void;
  cancel(): Promise<void>;
  close(): Promise<void>;
}

export interface AuggieSessionNotificationLike {
  readonly sessionId?: string;
  readonly update: Record<string, unknown>;
}

/**
 * Factory creating an `Auggie` ACP client (defaults to `Auggie.create(options)`).
 */
export type AuggieClientFactory = (
  options: AuggieCreateOptions,
) => AuggieClientLike | Promise<AuggieClientLike>;

export interface AuggieHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  /** Optional factory override for constructing the Auggie client (primarily for tests). */
  clientFactory?: AuggieClientFactory;
}

export class AuggieHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "AuggieHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

const READ_ONLY_EXCLUDED_TOOLS: readonly PredefinedToolType[] = [
  "remove-files",
  "save-file",
  "str-replace-editor",
  "launch-process",
  "kill-process",
  "write-process",
];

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function summarizeValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) {
    const texts: string[] = [];
    for (const item of value) {
      if (isRecord(item) && item.type === "content" && isRecord(item.content)) {
        if (typeof item.content.text === "string") texts.push(item.content.text);
      } else if (isRecord(item) && typeof item.text === "string") {
        texts.push(item.text);
      } else {
        texts.push(summarizeValue(item));
      }
    }
    return texts.filter(Boolean).join("\n");
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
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

/**
 * Translates a spacesd `InteractiveLaunchSpec` + headless options into
 * `@augmentcode/auggie-sdk`'s `Auggie.create()` options.
 */
export function buildAuggieOptions(opts: {
  launch: InteractiveLaunchSpec;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
}): AuggieCreateOptions {
  const argv = opts.launch.argv;
  const auggiePath = argv[0]?.trim() || "auggie";

  let argvModel: string | undefined;
  let apiKey = opts.launch.env.AUGMENT_API_TOKEN || opts.launch.env.AUGMENT_API_KEY;
  let apiUrl = opts.launch.env.AUGMENT_API_URL;
  let allowIndexing: boolean | undefined;
  let strictModel: boolean | undefined;
  const rules: string[] = [];
  const excludedTools = new Set<ToolIdentifier>();
  const cliArgs: string[] = [];

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    const next = argv[i + 1];

    if ((arg === "--model" || arg === "-m") && next) {
      argvModel = next;
      i += 1;
    } else if (arg.startsWith("--model=")) {
      argvModel = arg.slice("--model=".length);
    } else if (arg === "--api-key" && next) {
      apiKey = next;
      i += 1;
    } else if (arg.startsWith("--api-key=")) {
      apiKey = arg.slice("--api-key=".length);
    } else if (arg === "--api-url" && next) {
      apiUrl = next;
      i += 1;
    } else if (arg.startsWith("--api-url=")) {
      apiUrl = arg.slice("--api-url=".length);
    } else if (arg === "--allow-indexing") {
      allowIndexing = true;
    } else if (arg === "--no-indexing") {
      allowIndexing = false;
    } else if (arg === "--strict-model") {
      strictModel = true;
    } else if ((arg === "--rules" || arg === "--rule") && next) {
      rules.push(next);
      i += 1;
    } else if (arg.startsWith("--rules=")) {
      rules.push(arg.slice("--rules=".length));
    } else if ((arg === "--exclude-tool" || arg === "--excluded-tools") && next) {
      for (const tool of next.split(",").map((s) => s.trim()).filter(Boolean)) {
        excludedTools.add(tool);
      }
      i += 1;
    } else if (arg.startsWith("--excluded-tools=")) {
      for (const tool of arg.slice("--excluded-tools=".length).split(",").map((s) => s.trim()).filter(Boolean)) {
        excludedTools.add(tool);
      }
    } else if (arg) {
      cliArgs.push(arg);
    }
  }

  if (opts.accessLevel === "read-only") {
    for (const tool of READ_ONLY_EXCLUDED_TOOLS) {
      excludedTools.add(tool);
    }
  }

  const effectiveModel = (opts.model ?? argvModel) as AuggieModel | undefined;

  return {
    auggiePath,
    workspaceRoot: opts.launch.cwd,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(apiUrl ? { apiUrl } : {}),
    ...(allowIndexing !== undefined ? { allowIndexing } : {}),
    ...(strictModel !== undefined ? { strictModel } : {}),
    ...(rules.length > 0 ? { rules } : {}),
    ...(excludedTools.size > 0 ? { excludedTools: [...excludedTools] } : {}),
    ...(cliArgs.length > 0 ? { cliArgs } : {}),
  };
}

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (err: Error) => void;
}

/**
 * Headless executor backed by `@augmentcode/auggie-sdk` (`Auggie` ACP client).
 *
 * Launches Auggie in ACP mode via `Auggie.create()`, streams `SessionNotification`
 * updates (`agent_message_chunk`, `tool_call`, `tool_call_update`) into
 * `HeadlessTurnEvent`s, serializes concurrent turns, and supports `cancel()` and
 * `stopAndFlush()`.
 */
export class AuggieHeadlessExecutor implements HeadlessSession {
  readonly agent = "auggie";
  readonly threadId: string;

  private readonly options: AuggieCreateOptions;
  private readonly clientFactory?: AuggieClientFactory;

  private client?: AuggieClientLike;
  private initPromise?: Promise<AuggieClientLike>;
  private sessionId?: string;
  private readonly cumulativeUsage: TurnUsage = zeroUsage();

  private readonly queue: QueuedTurn[] = [];
  private draining = false;
  private stopped = false;

  private activeCancelled = false;
  private activeCancelReason = "";
  private activeUpdateHandler?: (notification: AuggieSessionNotificationLike) => void;

  constructor(opts: AuggieHeadlessExecutorOptions) {
    this.threadId = opts.threadId;
    this.sessionId = opts.sessionId;
    this.clientFactory = opts.clientFactory;
    this.options = buildAuggieOptions({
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
        new AuggieHeadlessError("session_stopped", "Auggie headless session has been stopped"),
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
    this.activeCancelled = true;
    this.activeCancelReason = cancelMsg;

    while (this.queue.length > 0) {
      const queued = this.queue.shift()!;
      queued.reject(new AuggieHeadlessError("cancelled", cancelMsg, false));
    }

    if (this.client) {
      try {
        await this.client.cancel();
      } catch {
        // Ignore cancel errors if already idle or closed.
      }
    }
  }

  async stopAndFlush(): Promise<{ sessionId?: string; usage?: TurnUsage }> {
    this.stopped = true;
    await this.cancel("session stopped");

    const client = this.client;
    this.client = undefined;
    this.initPromise = undefined;
    this.activeUpdateHandler = undefined;

    if (client) {
      try {
        await client.close();
      } catch {
        // Ignore close errors during shutdown.
      }
    }

    return {
      sessionId: this.sessionId,
      usage: { ...this.cumulativeUsage },
    };
  }

  private async ensureClient(): Promise<AuggieClientLike> {
    if (this.client) return this.client;
    if (!this.initPromise) {
      this.initPromise = this.createClient().catch((err) => {
        this.initPromise = undefined;
        throw err;
      });
    }
    return this.initPromise;
  }

  private async createClient(): Promise<AuggieClientLike> {
    const client = this.clientFactory
      ? await this.clientFactory(this.options)
      : ((await Auggie.create(this.options)) as unknown as AuggieClientLike);

    client.onSessionUpdate((notification) => {
      this.activeUpdateHandler?.(notification);
    });

    this.client = client;
    return client;
  }

  private async drainQueue(): Promise<void> {
    if (this.draining) return;
    this.draining = true;

    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        if (this.stopped) {
          next.reject(
            new AuggieHeadlessError("session_stopped", "Auggie headless session has been stopped"),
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

    this.activeCancelled = false;
    this.activeCancelReason = "";

    const client = await this.ensureClient();

    let emittedSessionInit = Boolean(this.sessionId);
    let streamedText = "";
    const startedTools = new Set<string>();
    const finishedTools = new Set<string>();

    this.activeUpdateHandler = (notification) => {
      if (notification.sessionId && !this.sessionId) {
        this.sessionId = notification.sessionId;
      }
      if (!emittedSessionInit && notification.sessionId) {
        emittedSessionInit = true;
        emit({ type: "session_init", sessionId: notification.sessionId });
      }

      const update = notification.update;
      if (!isRecord(update)) return;
      const kind = update.sessionUpdate;

      if (kind === "agent_message_chunk") {
        const content = update.content;
        if (isRecord(content) && content.type === "text" && typeof content.text === "string" && content.text) {
          streamedText += content.text;
          emit({ type: "text_delta", text: content.text });
        }
        return;
      }

      if (kind === "tool_call") {
        const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
        const name =
          (typeof update.title === "string" && update.title) ||
          (typeof update.kind === "string" && update.kind) ||
          "tool";
        if (!id || !startedTools.has(id)) {
          if (id) startedTools.add(id);
          emit({
            type: "tool_use",
            ...(id ? { id } : {}),
            name,
            ...(update.rawInput !== undefined ? { input: update.rawInput } : {}),
          });
        }
        return;
      }

      if (kind === "tool_call_update") {
        const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
        const status = typeof update.status === "string" ? update.status : undefined;
        if (status === "completed" || status === "failed") {
          if (!id || !finishedTools.has(id)) {
            if (id) finishedTools.add(id);
            const output =
              update.rawOutput !== undefined
                ? summarizeValue(update.rawOutput)
                : update.content !== undefined
                  ? summarizeValue(update.content)
                  : undefined;
            emit({
              type: "tool_result",
              ...(id ? { id } : {}),
              ...(output !== undefined ? { output } : {}),
              isError: status === "failed",
            });
          }
        }
      }
    };

    try {
      const responseText = await client.prompt(prompt);

      if (this.activeCancelled) {
        const msg = this.activeCancelReason || "Auggie turn cancelled";
        emit({ type: "failed", code: "cancelled", message: msg, retryable: false });
        throw new AuggieHeadlessError("cancelled", msg, false);
      }

      const finalText = responseText || streamedText;
      if (!streamedText && finalText) {
        emit({ type: "text_delta", text: finalText });
      }

      const turnUsage = zeroUsage();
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
      if (this.activeCancelled) {
        const msg = this.activeCancelReason || "Auggie turn cancelled";
        if (!(err instanceof AuggieHeadlessError && err.code === "cancelled")) {
          emit({ type: "failed", code: "cancelled", message: msg, retryable: false });
        }
        throw new AuggieHeadlessError("cancelled", msg, false);
      }

      if (err instanceof AuggieHeadlessError) {
        throw err;
      }

      const message = err instanceof Error ? err.message : String(err);
      const retryable = isRetryableError(message);
      emit({ type: "failed", code: "auggie_error", message, retryable });
      throw new AuggieHeadlessError("auggie_error", message, retryable);
    } finally {
      this.activeUpdateHandler = undefined;
    }
  }
}
