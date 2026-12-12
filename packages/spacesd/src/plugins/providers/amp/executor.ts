import type {
  AmpOptions,
  ErrorResultMessage,
  ExecuteOptions,
  Permission,
  ResultMessage,
  StreamMessage,
  Usage,
} from "@ampcode/sdk";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

export type AmpEffortLevel = NonNullable<AmpOptions["effort"]>;

/**
 * Factory creating an `@ampcode/sdk` `execute()` stream (allowing deterministic
 * mock streams in unit tests).
 */
export type AmpExecuteFactory = (
  options: ExecuteOptions,
) => AsyncIterable<StreamMessage> | Promise<AsyncIterable<StreamMessage>>;

/**
 * Options for constructing `AmpHeadlessExecutor` backed by `@ampcode/sdk`.
 */
export interface AmpHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  executeFactory?: AmpExecuteFactory;
}

/**
 * Structured error thrown when an Amp SDK turn fails, cancels, or aborts.
 */
export class AmpHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "AmpHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

const AMP_SDK_PACKAGE = "@ampcode/sdk";
const REPLY_PREVIEW_MAX_LEN = 240;

const VALID_EFFORT_LEVELS = new Set<AmpEffortLevel>([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const READ_ONLY_PERMISSIONS: readonly Permission[] = [
  { tool: "Bash", action: "reject" },
  { tool: "edit_file", action: "reject" },
  { tool: "create_file", action: "reject" },
];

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
  model?: string;
  effort?: AmpEffortLevel;
  mode?: string;
  dangerouslyAllowAll?: boolean;
  sessionId?: string;
  settingsFile?: string;
}

function parseLaunchArgvFlags(argv: readonly string[]): ParsedLaunchFlags {
  let model: string | undefined;
  let effort: AmpEffortLevel | undefined;
  let mode: string | undefined;
  let dangerouslyAllowAll: boolean | undefined;
  let sessionId: string | undefined;
  let settingsFile: string | undefined;

  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (!tok.startsWith("-")) {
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
      const val = argv[++i]!.trim().toLowerCase() as AmpEffortLevel;
      if (VALID_EFFORT_LEVELS.has(val)) effort = val;
      continue;
    }
    if (tok.startsWith("--effort=")) {
      const val = tok.slice("--effort=".length).trim().toLowerCase() as AmpEffortLevel;
      if (VALID_EFFORT_LEVELS.has(val)) effort = val;
      continue;
    }

    if (tok === "--mode" && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) mode = val;
      continue;
    }
    if (tok.startsWith("--mode=")) {
      const val = tok.slice("--mode=".length).trim();
      if (val) mode = val;
      continue;
    }

    if (tok === "--dangerously-allow-all") {
      dangerouslyAllowAll = true;
      continue;
    }

    if ((tok === "--continue" || tok === "--thread") && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) sessionId = val;
      continue;
    }
    if (tok.startsWith("--continue=") || tok.startsWith("--thread=")) {
      const val = tok.slice(tok.indexOf("=") + 1).trim();
      if (val) sessionId = val;
      continue;
    }

    if (tok === "--settings-file" && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) settingsFile = val;
      continue;
    }
    if (tok.startsWith("--settings-file=")) {
      const val = tok.slice("--settings-file=".length).trim();
      if (val) settingsFile = val;
      continue;
    }
  }

  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(mode ? { mode } : {}),
    ...(dangerouslyAllowAll ? { dangerouslyAllowAll } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(settingsFile ? { settingsFile } : {}),
  };
}

/**
 * Translates an `AmpPlugin` `InteractiveLaunchSpec` and Spaces turn options
 * into `@ampcode/sdk` `AmpOptions`.
 */
export function buildAmpSdkOptions(opts: {
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
}): AmpOptions {
  const parsed = parseLaunchArgvFlags(opts.launch.argv);
  const env = buildSdkEnv(opts.launch);

  const model = opts.model?.trim() || parsed.model;
  const rawEffort = opts.effort?.trim().toLowerCase() as AmpEffortLevel | undefined;
  const effort = rawEffort && VALID_EFFORT_LEVELS.has(rawEffort) ? rawEffort : parsed.effort;
  const sessionId = opts.sessionId?.trim() || parsed.sessionId;

  let dangerouslyAllowAll = parsed.dangerouslyAllowAll;
  let permissions: Permission[] | undefined;

  switch (opts.accessLevel) {
    case "full":
      dangerouslyAllowAll = true;
      break;
    case "read-only":
      dangerouslyAllowAll = false;
      permissions = [...READ_ONLY_PERMISSIONS];
      break;
    case "auto":
    case "default":
      dangerouslyAllowAll = false;
      break;
    default:
      break;
  }

  return {
    cwd: opts.launch.cwd,
    env,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(parsed.mode ? { mode: parsed.mode } : {}),
    ...(parsed.settingsFile ? { settingsFile: parsed.settingsFile } : {}),
    ...(dangerouslyAllowAll ? { dangerouslyAllowAll: true } : {}),
    ...(permissions ? { permissions } : {}),
    ...(sessionId ? { continue: sessionId } : {}),
  };
}

async function loadAmpSdk(): Promise<typeof import("@ampcode/sdk")> {
  // Keep the module specifier opaque to Bun's AOT CJS bytecode bundler for
  // consistent lazy loading alongside the other headless SDKs.
  return (await import(AMP_SDK_PACKAGE)) as typeof import("@ampcode/sdk");
}

function mapAmpUsage(usage: Usage | undefined): TurnUsage | undefined {
  if (!usage) {
    return undefined;
  }
  const inputTokens = finiteNumber(usage.input_tokens) ?? 0;
  const outputTokens = finiteNumber(usage.output_tokens) ?? 0;
  const cacheReadTokens = finiteNumber(usage.cache_read_input_tokens) ?? 0;
  const cacheWriteTokens = finiteNumber(usage.cache_creation_input_tokens) ?? 0;

  if (
    inputTokens === 0 &&
    outputTokens === 0 &&
    cacheReadTokens === 0 &&
    cacheWriteTokens === 0
  ) {
    return undefined;
  }

  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    reasoning_tokens: 0,
    cache_read_tokens: cacheReadTokens,
    cache_write_tokens: cacheWriteTokens,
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

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (error: Error) => void;
}

/**
 * Headless Amp executor backed by `@ampcode/sdk` (`execute()`),
 * normalizing `StreamMessage` frames into Spaces `HeadlessSession` turns.
 */
export class AmpHeadlessExecutor implements HeadlessSession {
  readonly agent = "amp";
  readonly threadId: string;

  private readonly launch: InteractiveLaunchSpec;
  private readonly accessLevel?: AccessLevel;
  private readonly model?: string;
  private readonly effort?: string;
  private readonly executeFactory: AmpExecuteFactory;
  private readonly pendingQueue: QueuedTurn[] = [];

  private sessionId: string | undefined;
  private cumulativeUsage: TurnUsage | undefined;
  private activeAbort: AbortController | null = null;
  private activeTurnDone: Promise<void> | null = null;
  private activeCancelReason: string | undefined;
  private pumping = false;
  private stopped = false;

  constructor(options: AmpHeadlessExecutorOptions) {
    this.threadId = options.threadId;
    this.launch = options.launch;
    this.sessionId = options.sessionId?.trim() || undefined;
    this.accessLevel = options.accessLevel;
    this.model = options.model;
    this.effort = options.effort;
    this.executeFactory =
      options.executeFactory ??
      (async (execOpts) => {
        const { execute } = await loadAmpSdk();
        return execute(execOpts);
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
        new AmpHeadlessError("session_stopped", "Amp headless session has been stopped"),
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
      queued.reject(new AmpHeadlessError("cancelled", msg, false));
    }

    if (this.activeAbort && !this.activeAbort.signal.aborted) {
      this.activeAbort.abort(new AmpHeadlessError("cancelled", msg, false));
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

    const sdkOptions = buildAmpSdkOptions({
      launch: this.launch,
      sessionId: this.sessionId,
      accessLevel: this.accessLevel,
      model: this.model,
      effort: this.effort,
    });

    const assistantTexts: string[] = [];
    const emittedToolUseIds = new Set<string>();
    let turnModel = sdkOptions.model;
    let assistantUsage: TurnUsage | undefined;
    let resultMessage: ResultMessage | ErrorResultMessage | undefined;

    try {
      const stream = await this.executeFactory({
        prompt,
        options: sdkOptions,
        signal: abortController.signal,
      });

      for await (const msg of stream) {
        if (abortController.signal.aborted) {
          const reason = this.activeCancelReason ?? "Turn cancelled";
          emitFailedOnce("cancelled", reason, false);
          throw new AmpHeadlessError("cancelled", reason, false);
        }

        if (typeof msg.session_id === "string" && msg.session_id.trim()) {
          this.sessionId = msg.session_id.trim();
        }

        switch (msg.type) {
          case "system": {
            if (msg.subtype === "init" && this.sessionId) {
              emit({
                type: "session_init",
                sessionId: this.sessionId,
                ...(turnModel ? { model: turnModel } : {}),
              });
            }
            break;
          }

          case "assistant": {
            if (msg.message.model?.trim()) {
              turnModel = msg.message.model.trim();
            }
            const u = mapAmpUsage(msg.message.usage);
            if (u) {
              assistantUsage = addUsage(assistantUsage, u);
            }
            for (const block of msg.message.content) {
              if (block.type === "text" && block.text) {
                assistantTexts.push(block.text);
                emit({ type: "text_delta", text: block.text });
              } else if (block.type === "tool_use") {
                if (block.id && emittedToolUseIds.has(block.id)) {
                  continue;
                }
                if (block.id) emittedToolUseIds.add(block.id);
                emit({
                  type: "tool_use",
                  ...(block.id ? { id: block.id } : {}),
                  name: block.name,
                  ...(block.input !== undefined ? { input: block.input } : {}),
                });
              }
            }
            break;
          }

          case "user": {
            for (const block of msg.message.content) {
              if (block.type !== "tool_result") continue;
              emit({
                type: "tool_result",
                ...(block.tool_use_id ? { id: block.tool_use_id } : {}),
                ...(block.content ? { output: block.content } : {}),
                isError: block.is_error,
              });
            }
            break;
          }

          case "result": {
            resultMessage = msg;
            if (Array.isArray(msg.permission_denials)) {
              for (const tool of msg.permission_denials) {
                if (typeof tool === "string" && tool.trim()) {
                  emit({ type: "permission_request", tool: tool.trim() });
                }
              }
            }
            break;
          }

          default:
            break;
        }
      }

      if (abortController.signal.aborted) {
        const reason = this.activeCancelReason ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new AmpHeadlessError("cancelled", reason, false);
      }

      const turnUsage = mapAmpUsage(resultMessage?.usage) ?? assistantUsage;
      if (turnUsage) {
        this.cumulativeUsage = addUsage(this.cumulativeUsage, turnUsage);
      }

      if (resultMessage && resultMessage.is_error) {
        const errMsg =
          resultMessage.error?.trim() ||
          `Amp SDK turn failed (${resultMessage.subtype})`;
        const code = resultMessage.subtype || "amp_error";
        const retryable = isRetryableMessage(errMsg);
        emitFailedOnce(code, errMsg, retryable);
        throw new AmpHeadlessError(code, errMsg, retryable);
      }

      const rawReply =
        (resultMessage && !resultMessage.is_error ? resultMessage.result : "") ||
        assistantTexts.join("\n");
      const replyPreview = formatReplyPreview(rawReply);

      const turnResult: HeadlessTurnResult = {
        ...(this.sessionId ? { sessionId: this.sessionId } : {}),
        ...(replyPreview ? { replyPreview } : {}),
        ...(turnModel ? { model: turnModel } : {}),
        ...(turnUsage ? { usage: turnUsage } : {}),
      };
      emit({ type: "completed", ...turnResult });
      return turnResult;
    } catch (err) {
      if (abortController.signal.aborted) {
        const reason = this.activeCancelReason ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new AmpHeadlessError("cancelled", reason, false);
      }
      if (err instanceof AmpHeadlessError) {
        emitFailedOnce(err.code, err.message, err.retryable);
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const retryable = isRetryableMessage(message);
      emitFailedOnce("amp_sdk_error", message, retryable);
      throw new AmpHeadlessError("amp_sdk_error", message, retryable);
    } finally {
      if (this.activeAbort === abortController) {
        this.activeAbort = null;
      }
      this.activeCancelReason = undefined;
      if (this.activeTurnDone === donePromise) {
        this.activeTurnDone = null;
      }
      markTurnDone();
    }
  }
}
