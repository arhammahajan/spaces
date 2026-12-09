import type {
  AuthOptions,
  CanUseTool,
  ModelUsage,
  Options as QoderSdkOptions,
  PermissionMode,
  SDKAssistantMessage,
  SDKMessage,
  SDKResultError,
  SDKResultMessage,
  SDKResultSuccess,
} from "@qoder-ai/qoder-agent-sdk";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

/**
 * Minimal structural interface satisfied by `@qoder-ai/qoder-agent-sdk`'s
 * `Query` handle (allowing deterministic mock queries in unit tests).
 */
export interface QoderSdkQueryLike extends AsyncIterable<SDKMessage> {
  interrupt?(): Promise<unknown>;
  close?(): Promise<unknown> | void;
}

/**
 * Factory creating a Qoder Agent SDK query stream (defaults to `query()` from
 * `@qoder-ai/qoder-agent-sdk`).
 */
export type QoderQueryFactory = (params: {
  prompt: string;
  options?: QoderSdkOptions;
}) => QoderSdkQueryLike | Promise<QoderSdkQueryLike>;

/**
 * Options for constructing `QoderHeadlessExecutor` backed by `@qoder-ai/qoder-agent-sdk`.
 */
export interface QoderHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  /**
   * When `sessionId` is supplied on construction, controls whether the first
   * turn resumes an existing Qoder session (`true`, default) or creates a new
   * session pinned to `sessionId` (`false`). Subsequent turns always resume.
   */
  resume?: boolean;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  auth?: AuthOptions;
  canUseTool?: CanUseTool;
  queryFactory?: QoderQueryFactory;
}

/**
 * Structured error thrown when a Qoder Agent SDK turn fails, cancels, or aborts.
 */
export class QoderHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "QoderHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * Keep the SDK specifier opaque to Bun's AOT `--compile --bytecode` bundler so
 * `@qoder-ai/qoder-agent-sdk` is resolved at runtime instead of being inlined
 * into the CJS bytecode bundle.
 */
const QODER_SDK_PACKAGE = "@qoder-ai/qoder-agent-sdk";

const VALID_PERMISSION_MODES = new Set<PermissionMode>([
  "default",
  "acceptEdits",
  "bypassPermissions",
  "yolo",
  "plan",
  "dontAsk",
  "auto",
]);

const REPLY_PREVIEW_MAX_LEN = 240;

async function loadQoderSdk(): Promise<typeof import("@qoder-ai/qoder-agent-sdk")> {
  return (await import(QODER_SDK_PACKAGE)) as typeof import("@qoder-ai/qoder-agent-sdk");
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
  proxy?: string;
  extraArgs: Record<string, string | null>;
}

function parseLaunchArgvFlags(argv: readonly string[]): ParsedLaunchFlags {
  let permissionMode: PermissionMode | undefined;
  let allowDangerouslySkipPermissions: boolean | undefined;
  let model: string | undefined;
  let proxy: string | undefined;
  const extraArgs: Record<string, string | null> = {};

  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (!tok.startsWith("-")) continue;

    if (tok === "--resume" || tok === "-r" || tok === "--session-id") {
      i += 1;
      continue;
    }
    if (tok.startsWith("--resume=") || tok.startsWith("--session-id=")) {
      continue;
    }
    if (tok === "--dangerously-skip-permissions" || tok === "--yolo" || tok === "-y") {
      permissionMode = "bypassPermissions";
      allowDangerouslySkipPermissions = true;
      continue;
    }
    if (tok === "--permission-mode" && i + 1 < argv.length) {
      const val = argv[++i]!.trim() as PermissionMode;
      if (VALID_PERMISSION_MODES.has(val)) {
        permissionMode = val;
        if (val === "bypassPermissions" || val === "yolo") {
          allowDangerouslySkipPermissions = true;
        }
      }
      continue;
    }
    if (tok.startsWith("--permission-mode=")) {
      const val = tok.slice("--permission-mode=".length).trim() as PermissionMode;
      if (VALID_PERMISSION_MODES.has(val)) {
        permissionMode = val;
        if (val === "bypassPermissions" || val === "yolo") {
          allowDangerouslySkipPermissions = true;
        }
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
    if (tok === "--proxy" && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) proxy = val;
      continue;
    }
    if (tok.startsWith("--proxy=")) {
      const val = tok.slice("--proxy=".length).trim();
      if (val) proxy = val;
      continue;
    }

    // Forward remaining long flags via SDK `extraArgs` (keys omit leading `--`).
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
    ...(proxy ? { proxy } : {}),
    extraArgs,
  };
}

function resolveDefaultAuth(
  explicitAuth: AuthOptions | undefined,
  env: Record<string, string | undefined>,
): AuthOptions {
  if (explicitAuth) {
    return explicitAuth;
  }
  if (env.QODER_PERSONAL_ACCESS_TOKEN?.trim()) {
    return {
      type: "accessToken",
      accessToken: { envVar: "QODER_PERSONAL_ACCESS_TOKEN" },
    };
  }
  return { type: "qodercli" };
}

/**
 * Translates a `QoderCliPlugin` `InteractiveLaunchSpec` and Spaces turn options
 * into `@qoder-ai/qoder-agent-sdk` `Options`.
 */
export function buildQoderSdkOptions(opts: {
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  resume?: boolean;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  auth?: AuthOptions;
  canUseTool?: CanUseTool;
  abortController?: AbortController;
}): QoderSdkOptions {
  const parsed = parseLaunchArgvFlags(opts.launch.argv);
  const env = buildSdkEnv(opts.launch);
  const binary = opts.launch.argv[0]?.trim();

  let permissionMode: PermissionMode | undefined = parsed.permissionMode;
  let allowDangerouslySkipPermissions = parsed.allowDangerouslySkipPermissions;
  let planMode: boolean | undefined;

  switch (opts.accessLevel) {
    case "read-only":
      permissionMode = "plan";
      planMode = true;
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

  const model = opts.model?.trim() || parsed.model;
  const trimmedSession = opts.sessionId?.trim();
  const auth = resolveDefaultAuth(opts.auth, env);

  const sdkOpts: QoderSdkOptions = {
    cwd: opts.launch.cwd,
    env,
    auth,
    includePartialMessages: true,
    ...(opts.abortController ? { abortController: opts.abortController } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(planMode ? { planMode } : {}),
    ...(allowDangerouslySkipPermissions ? { allowDangerouslySkipPermissions: true } : {}),
    ...(model ? { model } : {}),
    ...(parsed.proxy ? { proxy: parsed.proxy } : {}),
    ...(Object.keys(parsed.extraArgs).length > 0 ? { extraArgs: parsed.extraArgs } : {}),
    ...(opts.canUseTool ? { canUseTool: opts.canUseTool } : {}),
  };

  if (binary && binary !== "qodercli") {
    sdkOpts.pathToQoderCLIExecutable = binary;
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

function summarizeToolValue(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
        parts.push(item.text);
      } else if (typeof item === "string") {
        parts.push(item);
      }
    }
    if (parts.length > 0) return parts.join("\n");
  }
  if (content === undefined || content === null) return "";
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

function extractTextFromBlocks(blocks: unknown[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string" && block.text) {
      parts.push(block.text);
    }
  }
  return parts.join("");
}

function extractTurnUsageAndModel(
  result: SDKResultMessage,
  fallbackModel?: string,
): { usage?: TurnUsage; model?: string } {
  const usage = result.usage as Record<string, unknown> | undefined;
  const modelUsage = result.modelUsage as Record<string, ModelUsage> | undefined;

  let inputTokens = finiteNumber(usage?.input_tokens);
  let outputTokens = finiteNumber(usage?.output_tokens);
  let cacheWriteTokens = finiteNumber(usage?.cache_creation_input_tokens);
  let cacheReadTokens = finiteNumber(usage?.cache_read_input_tokens);
  let costUsd = finiteNumber(result.total_cost_usd) ?? 0;
  let model = fallbackModel;

  if (modelUsage && isRecord(modelUsage)) {
    const entries = Object.entries(modelUsage);
    if (!model && entries.length > 0) {
      model = entries[0]![0];
    }
    if (entries.length > 0) {
      let sumIn = 0;
      let sumOut = 0;
      let sumCacheRead = 0;
      let sumCacheCreate = 0;
      let sumCost = 0;
      for (const [, m] of entries) {
        if (!isRecord(m)) continue;
        sumIn += finiteNumber(m.inputTokens) ?? 0;
        sumOut += finiteNumber(m.outputTokens) ?? 0;
        sumCacheRead += finiteNumber(m.cacheReadInputTokens) ?? 0;
        sumCacheCreate += finiteNumber(m.cacheCreationInputTokens) ?? 0;
        sumCost += finiteNumber(m.costUSD) ?? 0;
      }
      if (inputTokens === undefined && sumIn > 0) inputTokens = sumIn;
      if (outputTokens === undefined && sumOut > 0) outputTokens = sumOut;
      if (cacheReadTokens === undefined && sumCacheRead > 0) cacheReadTokens = sumCacheRead;
      if (cacheWriteTokens === undefined && sumCacheCreate > 0) cacheWriteTokens = sumCacheCreate;
      if (costUsd === 0 && sumCost > 0) costUsd = sumCost;
    }
  }

  const hasAny =
    inputTokens !== undefined ||
    outputTokens !== undefined ||
    cacheReadTokens !== undefined ||
    cacheWriteTokens !== undefined ||
    costUsd > 0;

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
      cost_usd: costUsd,
      cost_priced: costUsd > 0,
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

function formatErrorResult(result: SDKResultError): {
  code: string;
  message: string;
  retryable: boolean;
} {
  const joined =
    result.error_message?.trim() ||
    (Array.isArray(result.errors) && result.errors.length > 0 ? result.errors.join("; ") : "");
  const message = joined || `Qoder SDK query failed (${result.subtype})`;
  return {
    code: result.subtype,
    message,
    retryable: isRetryableMessage(message),
  };
}

function toHeadlessError(err: unknown, aborted: boolean, cancelReason?: string): QoderHeadlessError {
  if (err instanceof QoderHeadlessError) {
    return err;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (aborted || (err instanceof Error && err.name === "AbortError")) {
    return new QoderHeadlessError(
      "cancelled",
      cancelReason || msg || "Qoder turn cancelled",
      false,
    );
  }
  return new QoderHeadlessError("sdk_error", msg || "Qoder SDK error", isRetryableMessage(msg));
}

async function defaultQoderQueryFactory(params: {
  prompt: string;
  options?: QoderSdkOptions;
}): Promise<QoderSdkQueryLike> {
  const sdk = await loadQoderSdk();
  return sdk.query(params);
}

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (error: Error) => void;
}

/**
 * Headless executor backed by `@qoder-ai/qoder-agent-sdk` (`query()`).
 *
 * Manages sequential turns, persists `session_id` across turns via `resume`,
 * translates `SDKMessage` frames into normalized `HeadlessTurnEvent`s, and
 * supports cancellation via `AbortController` + `Query.interrupt()`/`close()`.
 */
export class QoderHeadlessExecutor implements HeadlessSession {
  readonly agent = "qodercli";
  readonly threadId: string;

  private readonly launch: InteractiveLaunchSpec;
  private readonly accessLevel?: AccessLevel;
  private readonly model?: string;
  private readonly effort?: string;
  private readonly auth?: AuthOptions;
  private readonly canUseTool?: CanUseTool;
  private readonly queryFactory: QoderQueryFactory;
  private readonly pendingQueue: QueuedTurn[] = [];

  private currentSessionId?: string;
  private resumeNextTurn: boolean;
  private cumulativeUsage: TurnUsage | undefined;
  private activeAbortController: AbortController | null = null;
  private activeQuery: QoderSdkQueryLike | null = null;
  private activeTurnDone: Promise<void> | null = null;
  private activeCancelReason: string | undefined;
  private pumping = false;
  private stopped = false;

  constructor(opts: QoderHeadlessExecutorOptions) {
    this.threadId = opts.threadId;
    this.launch = opts.launch;
    this.currentSessionId = opts.sessionId?.trim() || undefined;
    this.resumeNextTurn = opts.resume !== false;
    this.accessLevel = opts.accessLevel;
    this.model = opts.model;
    this.effort = opts.effort;
    this.auth = opts.auth;
    this.canUseTool = opts.canUseTool;
    this.queryFactory = opts.queryFactory ?? defaultQoderQueryFactory;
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
        new QoderHeadlessError("session_stopped", "Qoder headless session has been stopped", false),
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
      queued.reject(new QoderHeadlessError("cancelled", msg, false));
    }

    const active = this.activeQuery;
    const controller = this.activeAbortController;
    if (controller && !controller.signal.aborted) {
      controller.abort(new QoderHeadlessError("cancelled", msg, false));
    }
    if (active?.interrupt) {
      await Promise.resolve(active.interrupt()).catch(() => {});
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
      throw new QoderHeadlessError(
        "session_stopped",
        "Qoder headless session was stopped before turn started",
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
            id: options.toolUseID,
            tool: toolName,
            description: options.description || summarizeToolValue(input),
          });
          return this.canUseTool!(toolName, input, options);
        }
      : undefined;

    const sdkOptions = buildQoderSdkOptions({
      launch: this.launch,
      sessionId: this.currentSessionId,
      resume: shouldResume,
      accessLevel: this.accessLevel,
      model: this.model,
      effort: this.effort,
      auth: this.auth,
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
          if (message.subtype === "init") {
            const initModel = (message as { model?: string }).model;
            if (typeof initModel === "string" && initModel.trim()) {
              observedModel = initModel.trim();
            }
            if (this.currentSessionId && !emittedSessionInit) {
              emittedSessionInit = true;
              emit({
                type: "session_init",
                sessionId: this.currentSessionId,
                ...(observedModel ? { model: observedModel } : {}),
              });
            }
          } else if (message.subtype === "permission_denied") {
            emit({
              type: "permission_request",
              id: message.tool_use_id,
              tool: message.tool_name,
              description: message.message,
            });
          }
          continue;
        }

        if (message.type === "stream_event") {
          const ev = message.event as unknown;
          if (isRecord(ev)) {
            if (
              ev.type === "message_start" &&
              isRecord(ev.message) &&
              typeof ev.message.model === "string" &&
              ev.message.model
            ) {
              observedModel = ev.message.model;
            } else if (
              ev.type === "content_block_delta" &&
              isRecord(ev.delta) &&
              ev.delta.type === "text_delta" &&
              typeof ev.delta.text === "string" &&
              ev.delta.text.length > 0
            ) {
              streamedText += ev.delta.text;
              emit({ type: "text_delta", text: ev.delta.text });
            }
          }
          continue;
        }

        if (message.type === "assistant") {
          const assistantMsg = message as SDKAssistantMessage;
          const inner = assistantMsg.message as unknown;
          if (isRecord(inner)) {
            if (typeof inner.model === "string" && inner.model) {
              observedModel = inner.model;
            }
            if (Array.isArray(inner.content)) {
              const blockText = extractTextFromBlocks(inner.content);
              if (blockText) assistantFallbackText = blockText;
              for (const block of inner.content) {
                if (
                  isRecord(block) &&
                  block.type === "tool_use" &&
                  typeof block.id === "string" &&
                  block.id
                ) {
                  if (!seenToolStarts.has(block.id)) {
                    seenToolStarts.add(block.id);
                    emit({
                      type: "tool_use",
                      id: block.id,
                      name: typeof block.name === "string" && block.name ? block.name : "tool",
                      input: block.input,
                    });
                  }
                }
              }
            }
          }
          continue;
        }

        if (message.type === "user") {
          const inner = message.message as unknown;
          if (isRecord(inner) && Array.isArray(inner.content)) {
            for (const block of inner.content) {
              if (
                isRecord(block) &&
                block.type === "tool_result" &&
                typeof block.tool_use_id === "string" &&
                block.tool_use_id
              ) {
                if (!seenToolResults.has(block.tool_use_id)) {
                  seenToolResults.add(block.tool_use_id);
                  emit({
                    type: "tool_result",
                    id: block.tool_use_id,
                    output: summarizeToolValue(block.content),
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
        const err = new QoderHeadlessError(
          "cancelled",
          this.activeCancelReason || "Qoder turn cancelled",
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
              description: summarizeToolValue(denial.tool_input),
            });
          }
        }

        const { usage, model } = extractTurnUsageAndModel(resultMessage, observedModel);
        if (usage) {
          this.cumulativeUsage = addUsage(this.cumulativeUsage, usage);
        }

        if (resultMessage.subtype !== "success" || resultMessage.is_error) {
          const info =
            resultMessage.subtype !== "success"
              ? formatErrorResult(resultMessage)
              : {
                  code: "error_during_execution",
                  message: resultMessage.result || "Qoder SDK query failed",
                  retryable: isRetryableMessage(resultMessage.result || ""),
                };
          emit({
            type: "failed",
            code: info.code,
            message: info.message,
            retryable: info.retryable,
          });
          throw new QoderHeadlessError(info.code, info.message, info.retryable);
        }

        const success: SDKResultSuccess = resultMessage;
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
      if (!(err instanceof QoderHeadlessError)) {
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
    const sid = (message as { session_id?: string }).session_id;
    if (typeof sid === "string" && sid.trim()) {
      this.currentSessionId = sid.trim();
    }
  }
}
