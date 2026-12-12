import type {
  CanUseTool,
  ContentBlock,
  EffortTier,
  ModelUsage,
  PermissionMode,
  QueryOptions as QwenSdkOptions,
  SDKAssistantMessage,
  SDKMessage,
  SDKResultMessage,
  SDKResultMessageError,
  SDKResultMessageSuccess,
} from "@qwen-code/sdk";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

/**
 * Minimal structural interface satisfied by `@qwen-code/sdk`'s `Query` handle
 * (allowing deterministic mock queries in unit tests).
 */
export interface QwenSdkQueryLike extends AsyncIterable<SDKMessage> {
  interrupt?(): Promise<unknown>;
  close?(): Promise<unknown> | void;
}

/**
 * Factory creating a Qwen Code SDK query stream (defaults to `query()` from
 * `@qwen-code/sdk`).
 */
export type QwenQueryFactory = (params: {
  prompt: string;
  options?: QwenSdkOptions;
}) => QwenSdkQueryLike | Promise<QwenSdkQueryLike>;

/**
 * Options for constructing `QwenHeadlessExecutor` backed by `@qwen-code/sdk`.
 */
export interface QwenHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  /**
   * When `sessionId` is supplied on construction, controls whether the first
   * turn resumes an existing Qwen session (`true`, default) or starts a new
   * session pinned to `sessionId` (`false`). Subsequent turns always resume.
   */
  resume?: boolean;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  /**
   * Optional permission callback forwarded to the SDK's `canUseTool` hook.
   */
  canUseTool?: CanUseTool;
  queryFactory?: QwenQueryFactory;
}

/**
 * Structured error thrown when a Qwen Code SDK turn fails, cancels, or aborts.
 */
export class QwenHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "QwenHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

const VALID_EFFORT_TIERS = new Set<EffortTier>(["low", "medium", "high", "xhigh", "max"]);
const VALID_PERMISSION_MODES = new Set<PermissionMode>([
  "plan",
  "default",
  "auto-edit",
  "auto",
  "yolo",
]);
const REPLY_PREVIEW_MAX_LEN = 240;

/**
 * Keep the SDK specifier opaque to Bun's AOT `--compile --bytecode` bundler so
 * `@qwen-code/sdk` (and its bundled CLI / transitive ESM modules) are resolved
 * at runtime instead of being inlined into the CJS bytecode bundle.
 */
const QWEN_SDK_PACKAGE = "@qwen-code/sdk";

async function loadQwenSdk(): Promise<typeof import("@qwen-code/sdk")> {
  return (await import(QWEN_SDK_PACKAGE)) as typeof import("@qwen-code/sdk");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRetryableMessage(message: string): boolean {
  return /rate.?limit|429|overloaded|temporarily|timeout|unavailable|529|503/i.test(message);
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

interface ParsedLaunchFlags {
  permissionMode?: PermissionMode;
  model?: string;
  effort?: EffortTier;
  allowedTools: string[];
  excludeTools: string[];
  extraArgs: string[];
}

function parseLaunchArgvFlags(argv: readonly string[]): ParsedLaunchFlags {
  let permissionMode: PermissionMode | undefined;
  let model: string | undefined;
  let effort: EffortTier | undefined;
  const allowedTools: string[] = [];
  const excludeTools: string[] = [];
  const extraArgs: string[] = [];

  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (!tok.startsWith("-")) {
      continue;
    }

    // Flags managed directly via first-class SDK options (skip from extraArgs).
    if (tok === "--resume" || tok === "-r" || tok === "--session-id") {
      i += 1;
      continue;
    }
    if (tok.startsWith("--resume=") || tok.startsWith("--session-id=")) {
      continue;
    }
    if (tok === "--yolo" || tok === "-y" || tok === "--dangerously-skip-permissions") {
      permissionMode = "yolo";
      continue;
    }
    if (tok === "--approval-mode" && i + 1 < argv.length) {
      const val = argv[++i]!.trim() as PermissionMode;
      if (VALID_PERMISSION_MODES.has(val)) {
        permissionMode = val;
      }
      continue;
    }
    if (tok.startsWith("--approval-mode=")) {
      const val = tok.slice("--approval-mode=".length).trim() as PermissionMode;
      if (VALID_PERMISSION_MODES.has(val)) {
        permissionMode = val;
      }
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
    if (tok === "--effort" && i + 1 < argv.length) {
      const val = argv[++i]!.trim().toLowerCase() as EffortTier;
      if (VALID_EFFORT_TIERS.has(val)) effort = val;
      continue;
    }
    if (tok.startsWith("--effort=")) {
      const val = tok.slice("--effort=".length).trim().toLowerCase() as EffortTier;
      if (VALID_EFFORT_TIERS.has(val)) effort = val;
      continue;
    }
    if (tok === "--allowed-tools" && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) allowedTools.push(val);
      continue;
    }
    if (tok.startsWith("--allowed-tools=")) {
      const val = tok.slice("--allowed-tools=".length).trim();
      if (val) allowedTools.push(val);
      continue;
    }
    if (tok === "--exclude-tools" && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) excludeTools.push(val);
      continue;
    }
    if (tok.startsWith("--exclude-tools=")) {
      const val = tok.slice("--exclude-tools=".length).trim();
      if (val) excludeTools.push(val);
      continue;
    }

    // Forward remaining flags via SDK `extraArgs`.
    extraArgs.push(tok);
    const next = argv[i + 1];
    if (!tok.includes("=") && next !== undefined && !next.startsWith("-")) {
      extraArgs.push(next);
      i += 1;
    }
  }

  return {
    ...(permissionMode ? { permissionMode } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    allowedTools,
    excludeTools,
    extraArgs,
  };
}

/**
 * Translates a `QwenPlugin` `InteractiveLaunchSpec` and Spaces turn options
 * into `@qwen-code/sdk` `QueryOptions`.
 */
export function buildQwenSdkOptions(opts: {
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  resume?: boolean;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  canUseTool?: CanUseTool;
  abortController?: AbortController;
}): QwenSdkOptions {
  const parsed = parseLaunchArgvFlags(opts.launch.argv);
  const env = buildSdkEnv(opts.launch);
  const binary = opts.launch.argv[0]?.trim();

  let permissionMode: PermissionMode | undefined = parsed.permissionMode;

  switch (opts.accessLevel) {
    case "read-only":
      permissionMode = "plan";
      break;
    case "auto":
      permissionMode = "auto-edit";
      break;
    case "full":
      permissionMode = "yolo";
      break;
    case "default":
      permissionMode = "default";
      break;
    default:
      break;
  }

  const rawEffort = (opts.effort ?? parsed.effort)?.trim().toLowerCase() as EffortTier | undefined;
  const effort = rawEffort && VALID_EFFORT_TIERS.has(rawEffort) ? rawEffort : undefined;
  const model = opts.model?.trim() || parsed.model;
  const trimmedSession = opts.sessionId?.trim();

  const sdkOpts: QwenSdkOptions = {
    cwd: opts.launch.cwd,
    env,
    includePartialMessages: true,
    ...(opts.abortController ? { abortController: opts.abortController } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(parsed.allowedTools.length > 0 ? { allowedTools: parsed.allowedTools } : {}),
    ...(parsed.excludeTools.length > 0 ? { excludeTools: parsed.excludeTools } : {}),
    ...(parsed.extraArgs.length > 0 ? { extraArgs: parsed.extraArgs } : {}),
    ...(opts.canUseTool ? { canUseTool: opts.canUseTool } : {}),
  };

  // Honor explicit non-default binary path (e.g. wrapper or custom qwen binary).
  if (binary && binary !== "qwen") {
    sdkOpts.pathToQwenExecutable = binary;
  }

  if (trimmedSession) {
    if (opts.resume === false) {
      sdkOpts.sessionId = trimmedSession;
    } else {
      sdkOpts.resume = trimmedSession;
    }
  }

  return sdkOpts;
}

function extractTextFromContentBlocks(blocks: readonly ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
      parts.push(block.text);
    }
  }
  return parts.join("");
}

function summarizeToolResultContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
        parts.push(item.text);
      } else if (typeof item === "string") {
        parts.push(item);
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

function extractTurnUsageAndModel(
  result: SDKResultMessage,
  fallbackModel?: string,
): { usage?: TurnUsage; model?: string } {
  const usage = result.usage;
  const modelUsage = result.modelUsage;

  let inputTokens = finiteNumber(usage?.input_tokens);
  let outputTokens = finiteNumber(usage?.output_tokens);
  let cacheWriteTokens = finiteNumber(usage?.cache_creation_input_tokens);
  let cacheReadTokens = finiteNumber(usage?.cache_read_input_tokens);
  let model = fallbackModel;

  if (modelUsage && isRecord(modelUsage)) {
    const entries = Object.entries(modelUsage) as Array<[string, ModelUsage]>;
    if (!model && entries.length > 0) {
      model = entries[0]![0];
    }
    if (entries.length > 0) {
      let sumIn = 0;
      let sumOut = 0;
      let sumCacheRead = 0;
      let sumCacheCreate = 0;
      for (const [, m] of entries) {
        if (!isRecord(m)) continue;
        sumIn += finiteNumber(m.inputTokens) ?? 0;
        sumOut += finiteNumber(m.outputTokens) ?? 0;
        sumCacheRead += finiteNumber(m.cacheReadInputTokens) ?? 0;
        sumCacheCreate += finiteNumber(m.cacheCreationInputTokens) ?? 0;
      }
      if (inputTokens === undefined && sumIn > 0) inputTokens = sumIn;
      if (outputTokens === undefined && sumOut > 0) outputTokens = sumOut;
      if (cacheReadTokens === undefined && sumCacheRead > 0) {
        cacheReadTokens = sumCacheRead;
      }
      if (cacheWriteTokens === undefined && sumCacheCreate > 0) {
        cacheWriteTokens = sumCacheCreate;
      }
    }
  }

  const hasAny =
    inputTokens !== undefined ||
    outputTokens !== undefined ||
    cacheReadTokens !== undefined ||
    cacheWriteTokens !== undefined;

  if (!hasAny) {
    return { ...(model ? { model } : {}) };
  }

  return {
    ...(model ? { model } : {}),
    usage: {
      input_tokens: inputTokens ?? 0,
      output_tokens: outputTokens ?? 0,
      reasoning_tokens: 0,
      cache_read_tokens: cacheReadTokens ?? 0,
      cache_write_tokens: cacheWriteTokens ?? 0,
      cost_usd: 0,
      cost_priced: false,
    },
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

function formatErrorResult(result: SDKResultMessageError): {
  code: string;
  message: string;
  retryable: boolean;
} {
  const errMsg = result.error?.message?.trim();
  const message = errMsg || `Qwen SDK query failed (${result.subtype})`;
  return {
    code: result.subtype,
    message,
    retryable: isRetryableMessage(message),
  };
}

function toHeadlessError(err: unknown, aborted: boolean, cancelReason?: string): QwenHeadlessError {
  if (err instanceof QwenHeadlessError) {
    return err;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (aborted || (err instanceof Error && err.name === "AbortError")) {
    return new QwenHeadlessError("cancelled", cancelReason || msg || "Qwen turn cancelled", false);
  }
  return new QwenHeadlessError("sdk_error", msg || "Qwen SDK error", isRetryableMessage(msg));
}

async function defaultQwenQueryFactory(params: {
  prompt: string;
  options?: QwenSdkOptions;
}): Promise<QwenSdkQueryLike> {
  const sdk = await loadQwenSdk();
  return sdk.query(params);
}

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (error: Error) => void;
}

/**
 * Headless executor backed by `@qwen-code/sdk`.
 *
 * Manages sequential turns, persists the Qwen `session_id` across turns via
 * `resume`, translates `SDKMessage` frames into normalized `HeadlessTurnEvent`s,
 * and supports cancellation via `AbortController` + `Query.interrupt()`/`close()`.
 */
export class QwenHeadlessExecutor implements HeadlessSession {
  readonly agent = "qwen";
  readonly threadId: string;

  private readonly launch: InteractiveLaunchSpec;
  private readonly accessLevel?: AccessLevel;
  private readonly model?: string;
  private readonly effort?: string;
  private readonly canUseTool?: CanUseTool;
  private readonly queryFactory: QwenQueryFactory;
  private readonly pendingQueue: QueuedTurn[] = [];

  private currentSessionId?: string;
  private resumeNextTurn: boolean;
  private cumulativeUsage: TurnUsage | undefined;
  private activeAbortController: AbortController | null = null;
  private activeQuery: QwenSdkQueryLike | null = null;
  private activeTurnDone: Promise<void> | null = null;
  private activeCancelReason: string | undefined;
  private pumping = false;
  private stopped = false;

  constructor(opts: QwenHeadlessExecutorOptions) {
    this.threadId = opts.threadId;
    this.launch = opts.launch;
    this.currentSessionId = opts.sessionId?.trim() || undefined;
    this.resumeNextTurn = opts.resume !== false;
    this.accessLevel = opts.accessLevel;
    this.model = opts.model;
    this.effort = opts.effort;
    this.canUseTool = opts.canUseTool;
    this.queryFactory = opts.queryFactory ?? defaultQwenQueryFactory;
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
        new QwenHeadlessError("session_stopped", "Qwen headless session has been stopped", false),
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
      queued.reject(new QwenHeadlessError("cancelled", msg, false));
    }

    const active = this.activeQuery;
    const controller = this.activeAbortController;
    if (active?.interrupt) {
      await Promise.resolve(active.interrupt()).catch(() => {});
    }
    if (controller && !controller.signal.aborted) {
      controller.abort(new QwenHeadlessError("cancelled", msg, false));
    }
    if (active?.close) {
      await Promise.resolve(active.close()).catch(() => {});
    }
    if (this.activeTurnDone) {
      await this.activeTurnDone.catch(() => {});
    }
  }

  async stopAndFlush(): Promise<{ sessionId?: string; usage?: TurnUsage }> {
    this.stopped = true;
    await this.cancel("session stopped");
    return {
      ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}),
      ...(this.cumulativeUsage ? { usage: { ...this.cumulativeUsage } } : {}),
    };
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
      throw new QwenHeadlessError(
        "session_stopped",
        "Qwen headless session was stopped before turn started",
        false,
      );
    }

    const emit = (event: HeadlessTurnEvent): void => {
      onEvent?.(event);
    };

    const abortController = new AbortController();
    this.activeAbortController = abortController;
    this.activeCancelReason = undefined;

    const shouldResume = this.resumeNextTurn;

    const wrappedCanUseTool: CanUseTool | undefined = this.canUseTool
      ? async (toolName, input, options) => {
          emit({
            type: "permission_request",
            tool: toolName,
            description: summarizeToolResultContent(input),
          });
          return this.canUseTool!(toolName, input, options);
        }
      : undefined;

    const sdkOptions = buildQwenSdkOptions({
      launch: this.launch,
      sessionId: this.currentSessionId,
      resume: shouldResume,
      accessLevel: this.accessLevel,
      model: this.model,
      effort: this.effort,
      canUseTool: wrappedCanUseTool,
      abortController,
    });

    let streamedText = "";
    let assistantFallbackText = "";
    let observedModel = this.model;
    let emittedSessionInit = false;
    let resultMessage: SDKResultMessage | undefined;
    const seenToolStarts = new Set<string>();
    const seenToolResults = new Set<string>();

    try {
      const q = await this.queryFactory({ prompt, options: sdkOptions });
      this.activeQuery = q;
      this.resumeNextTurn = true;

      for await (const message of q) {
        this.captureSessionId(message);

        if (message.type === "system") {
          if (typeof message.model === "string" && message.model.trim()) {
            observedModel = message.model.trim();
          }
          if (message.subtype === "init" && this.currentSessionId && !emittedSessionInit) {
            emittedSessionInit = true;
            emit({
              type: "session_init",
              sessionId: this.currentSessionId,
              ...(observedModel ? { model: observedModel } : {}),
            });
          }
          continue;
        }

        if (message.type === "stream_event") {
          const ev = message.event;
          if (
            ev.type === "message_start" &&
            typeof ev.message.model === "string" &&
            ev.message.model
          ) {
            observedModel = ev.message.model;
          } else if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
            const text = ev.delta.text;
            if (text.length > 0) {
              streamedText += text;
              emit({ type: "text_delta", text });
            }
          }
          continue;
        }

        if (message.type === "assistant") {
          const assistantMsg: SDKAssistantMessage = message;
          if (typeof assistantMsg.message.model === "string" && assistantMsg.message.model) {
            observedModel = assistantMsg.message.model;
          }
          const blocks = assistantMsg.message.content;
          if (Array.isArray(blocks)) {
            const blockText = extractTextFromContentBlocks(blocks);
            if (blockText) {
              assistantFallbackText = blockText;
            }
            for (const block of blocks) {
              if (block.type === "tool_use" && typeof block.id === "string" && block.id) {
                if (!seenToolStarts.has(block.id)) {
                  seenToolStarts.add(block.id);
                  emit({
                    type: "tool_use",
                    id: block.id,
                    name: block.name || "tool",
                    input: block.input,
                  });
                }
              }
            }
          }
          continue;
        }

        if (message.type === "user") {
          const content = message.message.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (
                block.type === "tool_result" &&
                typeof block.tool_use_id === "string" &&
                block.tool_use_id
              ) {
                if (!seenToolResults.has(block.tool_use_id)) {
                  seenToolResults.add(block.tool_use_id);
                  emit({
                    type: "tool_result",
                    id: block.tool_use_id,
                    output: summarizeToolResultContent(block.content),
                    isError: Boolean(block.is_error),
                  });
                }
              }
            }
          }
          continue;
        }

        if (message.type === "result") {
          resultMessage = message;
        }
      }

      if (abortController.signal.aborted) {
        const err = new QwenHeadlessError(
          "cancelled",
          this.activeCancelReason || "Qwen turn cancelled",
          false,
        );
        emit({ type: "failed", code: err.code, message: err.message, retryable: err.retryable });
        throw err;
      }

      if (resultMessage) {
        if (Array.isArray(resultMessage.permission_denials)) {
          for (const denial of resultMessage.permission_denials) {
            emit({
              type: "permission_request",
              id: denial.tool_use_id,
              tool: denial.tool_name,
              description: summarizeToolResultContent(denial.tool_input),
            });
          }
        }

        const { usage, model } = extractTurnUsageAndModel(resultMessage, observedModel);
        if (usage) {
          this.cumulativeUsage = addUsage(this.cumulativeUsage, usage);
        }

        if (resultMessage.is_error) {
          const info = formatErrorResult(resultMessage);
          emit({
            type: "failed",
            code: info.code,
            message: info.message,
            retryable: info.retryable,
          });
          throw new QwenHeadlessError(info.code, info.message, info.retryable);
        }

        const success: SDKResultMessageSuccess = resultMessage;
        const finalText = success.result || streamedText || assistantFallbackText;
        if (!streamedText && finalText) {
          emit({ type: "text_delta", text: finalText });
        }

        const replyPreview = buildReplyPreview(finalText);
        emit({
          type: "completed",
          ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}),
          ...(replyPreview ? { replyPreview } : {}),
          ...(model ? { model } : {}),
          ...(usage ? { usage } : {}),
        });

        return {
          ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}),
          ...(replyPreview ? { replyPreview } : {}),
          ...(model ? { model } : {}),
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
      if (!(err instanceof QwenHeadlessError)) {
        emit({
          type: "failed",
          code: normalized.code,
          message: normalized.message,
          retryable: normalized.retryable,
        });
      }
      throw normalized;
    } finally {
      if (this.activeQuery) {
        try {
          await this.activeQuery.close?.();
        } catch {
          // Ignore teardown errors.
        }
        this.activeQuery = null;
      }
      if (this.activeAbortController === abortController) {
        this.activeAbortController = null;
      }
    }
  }

  private captureSessionId(message: SDKMessage): void {
    const sid = message.session_id;
    if (typeof sid === "string" && sid.trim()) {
      this.currentSessionId = sid.trim();
    }
  }
}
