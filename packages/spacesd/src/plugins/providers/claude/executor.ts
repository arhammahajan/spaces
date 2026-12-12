import type {
  CanUseTool,
  EffortLevel,
  ModelUsage,
  Options as ClaudeSdkOptions,
  PermissionMode,
  SDKMessage,
  SDKResultError,
  SDKResultSuccess,
} from "@anthropic-ai/claude-agent-sdk";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

/**
 * Minimal structural interface satisfied by `@anthropic-ai/claude-agent-sdk`'s
 * `Query` handle (allowing deterministic mock queries in unit tests).
 */
export interface ClaudeSdkQueryLike extends AsyncIterable<SDKMessage> {
  interrupt?(): Promise<unknown>;
  close?(): void;
}

/**
 * Factory creating a Claude Agent SDK query stream (defaults to `query()` from
 * `@anthropic-ai/claude-agent-sdk`).
 */
export type ClaudeQueryFactory = (params: {
  prompt: string;
  options?: ClaudeSdkOptions;
}) => ClaudeSdkQueryLike | Promise<ClaudeSdkQueryLike>;

/**
 * Options for constructing `ClaudeHeadlessExecutor` backed by `@anthropic-ai/claude-agent-sdk`.
 */
export interface ClaudeHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  /**
   * When `sessionId` is supplied on construction, controls whether the first
   * turn resumes an existing Claude session (`true`, default) or creates a new
   * session pinned to `sessionId` (`false`). Subsequent turns always resume.
   */
  resume?: boolean;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  /**
   * Optional permission callback forwarded to the SDK's `canUseTool` hook.
   * When omitted and `permissionPromptsHost` is `false`, sets
   * `permissionPrompts: "none"` so non-interactive sessions fail closed.
   */
  canUseTool?: CanUseTool;
  permissionPromptsHost?: boolean;
  queryFactory?: ClaudeQueryFactory;
}

/**
 * Structured error thrown when a Claude Agent SDK turn fails, cancels, or aborts.
 */
export class ClaudeHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "ClaudeHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

const VALID_EFFORT_LEVELS = new Set<EffortLevel>(["low", "medium", "high", "xhigh", "max"]);
const VALID_PERMISSION_MODES = new Set<PermissionMode>([
  "default",
  "acceptEdits",
  "bypassPermissions",
  "plan",
  "dontAsk",
  "auto",
]);
const REPLY_PREVIEW_MAX_LEN = 240;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRetryableMessage(message: string): boolean {
  return /rate.?limit|429|overloaded|temporarily|timeout|unavailable|529/i.test(message);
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
  permissionMode?: PermissionMode;
  allowDangerouslySkipPermissions?: boolean;
  model?: string;
  effort?: EffortLevel;
  extraArgs: Record<string, string | null>;
}

function parseLaunchArgvFlags(argv: readonly string[]): ParsedLaunchFlags {
  let permissionMode: PermissionMode | undefined;
  let allowDangerouslySkipPermissions: boolean | undefined;
  let model: string | undefined;
  let effort: EffortLevel | undefined;
  const extraArgs: Record<string, string | null> = {};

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
    if (tok === "--dangerously-skip-permissions") {
      permissionMode = "bypassPermissions";
      allowDangerouslySkipPermissions = true;
      continue;
    }
    if (tok === "--permission-mode" && i + 1 < argv.length) {
      const val = argv[++i]!.trim() as PermissionMode;
      if (VALID_PERMISSION_MODES.has(val)) {
        permissionMode = val;
        if (val === "bypassPermissions") {
          allowDangerouslySkipPermissions = true;
        }
      }
      continue;
    }
    if (tok.startsWith("--permission-mode=")) {
      const val = tok.slice("--permission-mode=".length).trim() as PermissionMode;
      if (VALID_PERMISSION_MODES.has(val)) {
        permissionMode = val;
        if (val === "bypassPermissions") {
          allowDangerouslySkipPermissions = true;
        }
      }
      continue;
    }
    if (tok === "--model" && i + 1 < argv.length) {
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
      const val = argv[++i]!.trim().toLowerCase() as EffortLevel;
      if (VALID_EFFORT_LEVELS.has(val)) effort = val;
      continue;
    }
    if (tok.startsWith("--effort=")) {
      const val = tok.slice("--effort=".length).trim().toLowerCase() as EffortLevel;
      if (VALID_EFFORT_LEVELS.has(val)) effort = val;
      continue;
    }

    // Forward remaining CLI flags via SDK `extraArgs` (keys omit leading `--`).
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq > 2) {
        extraArgs[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          extraArgs[key] = next;
          i += 1;
        } else {
          extraArgs[key] = null;
        }
      }
    }
  }

  return {
    ...(permissionMode ? { permissionMode } : {}),
    ...(allowDangerouslySkipPermissions ? { allowDangerouslySkipPermissions } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    extraArgs,
  };
}

/**
 * Translates a `ClaudePlugin` `InteractiveLaunchSpec` and Spaces turn options
 * into `@anthropic-ai/claude-agent-sdk` `Options`.
 */
export function buildClaudeSdkOptions(opts: {
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  resume?: boolean;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  canUseTool?: CanUseTool;
  permissionPromptsHost?: boolean;
  abortController?: AbortController;
}): ClaudeSdkOptions {
  const parsed = parseLaunchArgvFlags(opts.launch.argv);
  const env = buildSdkEnv(opts.launch);
  const binary = opts.launch.argv[0]?.trim();

  let permissionMode: PermissionMode | undefined = parsed.permissionMode;
  let allowDangerouslySkipPermissions = parsed.allowDangerouslySkipPermissions;

  switch (opts.accessLevel) {
    case "read-only":
      permissionMode = "plan";
      allowDangerouslySkipPermissions = undefined;
      break;
    case "auto":
      permissionMode = "acceptEdits";
      allowDangerouslySkipPermissions = undefined;
      break;
    case "full":
      permissionMode = "bypassPermissions";
      allowDangerouslySkipPermissions = true;
      break;
    case "default":
      permissionMode = "default";
      allowDangerouslySkipPermissions = undefined;
      break;
    default:
      break;
  }

  const explicitModel = opts.model?.trim() || parsed.model;
  const rawEffort = opts.effort?.trim().toLowerCase() as EffortLevel | undefined;
  const explicitEffort =
    rawEffort && VALID_EFFORT_LEVELS.has(rawEffort) ? rawEffort : parsed.effort;
  const sid = opts.sessionId?.trim();

  const sdkOptions: ClaudeSdkOptions = {
    cwd: opts.launch.cwd,
    env,
    includePartialMessages: true,
    persistSession: true,
    ...(binary && binary !== "claude" ? { pathToClaudeCodeExecutable: binary } : {}),
    ...(explicitModel ? { model: explicitModel } : {}),
    ...(explicitEffort ? { effort: explicitEffort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(allowDangerouslySkipPermissions ? { allowDangerouslySkipPermissions: true } : {}),
    ...(sid ? (opts.resume === false ? { sessionId: sid } : { resume: sid }) : {}),
    ...(Object.keys(parsed.extraArgs).length > 0 ? { extraArgs: parsed.extraArgs } : {}),
    ...(opts.canUseTool ? { canUseTool: opts.canUseTool } : {}),
    ...(opts.permissionPromptsHost === false && !opts.canUseTool
      ? { permissionPrompts: "none" }
      : {}),
    ...(opts.abortController ? { abortController: opts.abortController } : {}),
  };

  return sdkOptions;
}

function extractResultUsage(msg: SDKResultSuccess | SDKResultError): TurnUsage | undefined {
  const u = isRecord(msg.usage) ? msg.usage : undefined;
  const modelUsage = isRecord(msg.modelUsage)
    ? (msg.modelUsage as Record<string, ModelUsage>)
    : undefined;

  let inputTokens = finiteNumber(u?.input_tokens) ?? 0;
  let outputTokens = finiteNumber(u?.output_tokens) ?? 0;
  let cacheReadTokens = finiteNumber(u?.cache_read_input_tokens) ?? 0;
  let cacheWriteTokens = finiteNumber(u?.cache_creation_input_tokens) ?? 0;
  let reasoningTokens = 0;
  let costUsd = finiteNumber(msg.total_cost_usd) ?? 0;

  if (modelUsage) {
    let mInput = 0;
    let mOutput = 0;
    let mCacheRead = 0;
    let mCacheWrite = 0;
    let mThinking = 0;
    let mCost = 0;
    for (const entry of Object.values(modelUsage)) {
      if (!isRecord(entry)) continue;
      mInput += finiteNumber(entry.inputTokens) ?? 0;
      mOutput += finiteNumber(entry.outputTokens) ?? 0;
      mCacheRead += finiteNumber(entry.cacheReadInputTokens) ?? 0;
      mCacheWrite += finiteNumber(entry.cacheCreationInputTokens) ?? 0;
      mThinking += finiteNumber(entry.thinkingTokens) ?? 0;
      mCost += finiteNumber(entry.costUSD) ?? 0;
    }
    if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) {
      inputTokens = mInput;
      outputTokens = mOutput;
      cacheReadTokens = mCacheRead;
      cacheWriteTokens = mCacheWrite;
    }
    reasoningTokens = mThinking;
    if (costUsd === 0 && mCost > 0) {
      costUsd = mCost;
    }
  }

  if (
    !u &&
    !modelUsage &&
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

function stringifyToolResultContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        parts.push(block);
      } else if (isRecord(block) && typeof block.text === "string") {
        parts.push(block.text);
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

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (error: Error) => void;
}

/**
 * Headless Claude executor backed by the official `@anthropic-ai/claude-agent-sdk`
 * (`query()`), normalizing `SDKMessage` streams into Spaces `HeadlessSession` turns.
 */
export class ClaudeHeadlessExecutor implements HeadlessSession {
  readonly agent = "claude";
  readonly threadId: string;

  private readonly launch: InteractiveLaunchSpec;
  private readonly accessLevel?: AccessLevel;
  private readonly model?: string;
  private readonly effort?: string;
  private readonly canUseTool?: CanUseTool;
  private readonly permissionPromptsHost?: boolean;
  private readonly queryFactory: ClaudeQueryFactory;
  private readonly pendingQueue: QueuedTurn[] = [];

  private sessionId: string | undefined;
  private resumeNextTurn: boolean;
  private cumulativeUsage: TurnUsage | undefined;
  private activeAbort: AbortController | null = null;
  private activeQuery: ClaudeSdkQueryLike | null = null;
  private activeTurnDone: Promise<void> | null = null;
  private activeCancelReason: string | undefined;
  private pumping = false;
  private stopped = false;

  constructor(options: ClaudeHeadlessExecutorOptions) {
    this.threadId = options.threadId;
    this.launch = options.launch;
    this.sessionId = options.sessionId?.trim() || undefined;
    this.resumeNextTurn = options.resume !== false;
    this.accessLevel = options.accessLevel;
    this.model = options.model;
    this.effort = options.effort;
    this.canUseTool = options.canUseTool;
    this.permissionPromptsHost = options.permissionPromptsHost;
    this.queryFactory =
      options.queryFactory ??
      (async (params) => {
        const { query } = await import("@anthropic-ai/claude-agent-sdk");
        return query(params);
      });
  }

  getSessionId(): string | undefined {
    return this.sessionId;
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
        new ClaudeHeadlessError("session_stopped", "Claude headless session has been stopped"),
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
      queued.reject(new ClaudeHeadlessError("cancelled", msg, false));
    }

    if (this.activeQuery?.interrupt) {
      await Promise.resolve(this.activeQuery.interrupt()).catch(() => {});
    }
    if (this.activeAbort && !this.activeAbort.signal.aborted) {
      this.activeAbort.abort(new ClaudeHeadlessError("cancelled", msg, false));
    }
    try {
      this.activeQuery?.close?.();
    } catch {
      // Ignore close errors during cancellation.
    }
    if (this.activeTurnDone) {
      await this.activeTurnDone.catch(() => {});
    }
  }

  async stopAndFlush(): Promise<{ sessionId?: string; usage?: TurnUsage }> {
    this.stopped = true;
    await this.cancel("session stopped");
    return {
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      ...(this.cumulativeUsage ? { usage: { ...this.cumulativeUsage } } : {}),
    };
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

    const abortController = new AbortController();
    this.activeAbort = abortController;
    this.activeCancelReason = undefined;

    let markTurnDone!: () => void;
    this.activeTurnDone = new Promise<void>((resolve) => {
      markTurnDone = resolve;
    });

    const wrappedCanUseTool: CanUseTool | undefined = this.canUseTool
      ? async (toolName, input, opts) => {
          emit({
            type: "permission_request",
            ...(opts.toolUseID ? { id: opts.toolUseID } : {}),
            tool: toolName,
            ...(opts.title || opts.decisionReason
              ? { description: opts.title ?? opts.decisionReason }
              : {}),
          });
          return this.canUseTool!(toolName, input, opts);
        }
      : undefined;

    const sdkOptions = buildClaudeSdkOptions({
      launch: this.launch,
      sessionId: this.sessionId,
      resume: this.resumeNextTurn,
      accessLevel: this.accessLevel,
      model: this.model,
      effort: this.effort,
      canUseTool: wrappedCanUseTool,
      permissionPromptsHost: this.permissionPromptsHost,
      abortController,
    });

    let streamedText = "";
    const assistantTexts: string[] = [];
    const emittedToolUseIds = new Set<string>();
    let turnModel: string | undefined;
    let resultMessage: SDKResultSuccess | SDKResultError | undefined;

    try {
      const sdkQuery = await this.queryFactory({ prompt, options: sdkOptions });
      this.activeQuery = sdkQuery;

      for await (const msg of sdkQuery) {
        if (abortController.signal.aborted) {
          const reason = this.activeCancelReason ?? "Turn cancelled";
          emit({ type: "failed", code: "cancelled", message: reason, retryable: false });
          throw new ClaudeHeadlessError("cancelled", reason, false);
        }

        if ("session_id" in msg && typeof msg.session_id === "string" && msg.session_id.trim()) {
          this.sessionId = msg.session_id.trim();
          this.resumeNextTurn = true;
        }

        switch (msg.type) {
          case "system": {
            if (msg.subtype === "init") {
              if (typeof msg.model === "string" && msg.model.trim()) {
                turnModel = msg.model.trim();
              }
              if (this.sessionId) {
                emit({
                  type: "session_init",
                  sessionId: this.sessionId,
                  ...(turnModel ? { model: turnModel } : {}),
                });
              }
            } else if (msg.subtype === "permission_denied") {
              emit({
                type: "permission_request",
                ...(msg.tool_use_id ? { id: msg.tool_use_id } : {}),
                tool: msg.tool_name,
              });
            }
            break;
          }

          case "stream_event": {
            const ev = msg.event;
            if (isRecord(ev)) {
              if (
                ev.type === "content_block_delta" &&
                isRecord(ev.delta) &&
                ev.delta.type === "text_delta" &&
                typeof ev.delta.text === "string" &&
                ev.delta.text.length > 0
              ) {
                streamedText += ev.delta.text;
                emit({ type: "text_delta", text: ev.delta.text });
              } else if (
                ev.type === "message_start" &&
                isRecord(ev.message) &&
                typeof ev.message.model === "string" &&
                ev.message.model.trim()
              ) {
                turnModel = ev.message.model.trim();
              }
            }
            break;
          }

          case "assistant": {
            const message = msg.message;
            if (isRecord(message)) {
              if (typeof message.model === "string" && message.model.trim()) {
                turnModel = message.model.trim();
              }
              if (Array.isArray(message.content)) {
                for (const block of message.content) {
                  if (!isRecord(block)) continue;
                  if (block.type === "text" && typeof block.text === "string" && block.text) {
                    assistantTexts.push(block.text);
                  } else if (block.type === "tool_use" && typeof block.name === "string") {
                    const id = typeof block.id === "string" ? block.id : undefined;
                    if (id && emittedToolUseIds.has(id)) {
                      continue;
                    }
                    if (id) emittedToolUseIds.add(id);
                    emit({
                      type: "tool_use",
                      ...(id ? { id } : {}),
                      name: block.name,
                      ...(block.input !== undefined ? { input: block.input } : {}),
                    });
                  }
                }
              }
            }
            break;
          }

          case "user": {
            const message = msg.message;
            if (isRecord(message) && Array.isArray(message.content)) {
              for (const block of message.content) {
                if (!isRecord(block) || block.type !== "tool_result") continue;
                const id = typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
                const output = stringifyToolResultContent(block.content);
                emit({
                  type: "tool_result",
                  ...(id ? { id } : {}),
                  ...(output ? { output } : {}),
                  ...(typeof block.is_error === "boolean" ? { isError: block.is_error } : {}),
                });
              }
            }
            break;
          }

          case "result": {
            resultMessage = msg;
            break;
          }

          default:
            break;
        }
      }

      if (abortController.signal.aborted) {
        const reason = this.activeCancelReason ?? "Turn cancelled";
        emit({ type: "failed", code: "cancelled", message: reason, retryable: false });
        throw new ClaudeHeadlessError("cancelled", reason, false);
      }

      if (resultMessage) {
        const usage = extractResultUsage(resultMessage);
        if (usage) {
          this.cumulativeUsage = addUsage(this.cumulativeUsage, usage);
        }

        if (resultMessage.is_error || resultMessage.subtype !== "success") {
          const errMsg =
            ("errors" in resultMessage && Array.isArray(resultMessage.errors) && resultMessage.errors.length > 0
              ? resultMessage.errors.join("; ")
              : undefined) ||
            ("result" in resultMessage && typeof resultMessage.result === "string" && resultMessage.result.trim()
              ? resultMessage.result.trim()
              : undefined) ||
            `Claude Agent SDK turn failed (${resultMessage.subtype})`;
          const code = resultMessage.subtype !== "success" ? resultMessage.subtype : "claude_error";
          const retryable = isRetryableMessage(errMsg);
          emit({ type: "failed", code, message: errMsg, retryable });
          throw new ClaudeHeadlessError(code, errMsg, retryable);
        }

        const rawReply =
          (typeof resultMessage.result === "string" && resultMessage.result) ||
          streamedText ||
          assistantTexts.join("\n");
        const replyPreview = formatReplyPreview(rawReply);

        const turnResult: HeadlessTurnResult = {
          ...(this.sessionId ? { sessionId: this.sessionId } : {}),
          ...(replyPreview ? { replyPreview } : {}),
          ...(turnModel ? { model: turnModel } : {}),
          ...(usage ? { usage } : {}),
        };
        emit({ type: "completed", ...turnResult });
        return turnResult;
      }

      // Stream ended cleanly without an explicit result frame; synthesize completion from buffered text.
      const fallbackReply = formatReplyPreview(streamedText || assistantTexts.join("\n"));
      const turnResult: HeadlessTurnResult = {
        ...(this.sessionId ? { sessionId: this.sessionId } : {}),
        ...(fallbackReply ? { replyPreview: fallbackReply } : {}),
        ...(turnModel ? { model: turnModel } : {}),
      };
      emit({ type: "completed", ...turnResult });
      return turnResult;
    } catch (err) {
      if (err instanceof ClaudeHeadlessError) {
        throw err;
      }
      if (abortController.signal.aborted) {
        const reason = this.activeCancelReason ?? "Turn cancelled";
        emit({ type: "failed", code: "cancelled", message: reason, retryable: false });
        throw new ClaudeHeadlessError("cancelled", reason, false);
      }
      const message = err instanceof Error ? err.message : String(err);
      const retryable = isRetryableMessage(message);
      emit({ type: "failed", code: "sdk_error", message, retryable });
      throw new ClaudeHeadlessError("sdk_error", message, retryable);
    } finally {
      this.activeQuery = null;
      this.activeAbort = null;
      this.activeCancelReason = undefined;
      markTurnDone();
      this.activeTurnDone = null;
    }
  }
}
