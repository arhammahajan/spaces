import type {
  ApprovalRequestPayload,
  ApprovalResponse,
  RunResult,
  SessionOptions as KimiSessionOptions,
  StreamEvent as KimiStreamEvent,
  TokenUsage,
  ToolReturnValue,
} from "@moonshot-ai/kimi-agent-sdk";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

/**
 * Minimal structural interface satisfied by `@moonshot-ai/kimi-agent-sdk`'s
 * `Turn` handle (allowing deterministic mocks in unit tests).
 */
export interface KimiSdkTurnLike extends AsyncIterable<KimiStreamEvent> {
  readonly result: Promise<RunResult>;
  interrupt(): Promise<void>;
  approve(requestId: string, response: ApprovalResponse): Promise<void>;
}

/**
 * Minimal structural interface satisfied by `@moonshot-ai/kimi-agent-sdk`'s
 * `Session` handle.
 */
export interface KimiSdkSessionLike {
  readonly sessionId: string;
  readonly model?: string | undefined;
  setPlanMode?(enabled: boolean): Promise<boolean>;
  prompt(content: string): KimiSdkTurnLike;
  close(): Promise<void>;
}

/**
 * Factory creating a Kimi SDK `Session` (defaults to `createSession()` from
 * `@moonshot-ai/kimi-agent-sdk`).
 */
export type KimiSessionFactory = (
  options: KimiSessionOptions,
) => KimiSdkSessionLike | Promise<KimiSdkSessionLike>;

/**
 * Optional callback to decide Kimi tool approval requests when not in `yoloMode`.
 */
export type KimiApprovalHandler = (
  request: ApprovalRequestPayload,
) => ApprovalResponse | Promise<ApprovalResponse>;

/**
 * Options for constructing `KimiHeadlessExecutor` backed by `@moonshot-ai/kimi-agent-sdk`.
 */
export interface KimiHeadlessExecutorOptions {
  /** Agent identifier reported on the `HeadlessSession` (defaults to `"kimi"`). */
  agent?: string;
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  onApprovalRequest?: KimiApprovalHandler;
  sessionFactory?: KimiSessionFactory;
}

/**
 * Structured error thrown when a Kimi Agent SDK turn fails, cancels, or hits step limits.
 */
export class KimiHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "KimiHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * Keep the SDK specifier opaque to Bun's AOT `--compile --bytecode` bundler so
 * `@moonshot-ai/kimi-agent-sdk` is resolved at runtime instead of being inlined
 * into the CJS bytecode bundle.
 */
const KIMI_SDK_PACKAGE = "@moonshot-ai/kimi-agent-sdk";
const REPLY_PREVIEW_MAX_LEN = 240;

async function loadKimiSdk(): Promise<typeof import("@moonshot-ai/kimi-agent-sdk")> {
  return (await import(KIMI_SDK_PACKAGE)) as typeof import("@moonshot-ai/kimi-agent-sdk");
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
  model?: string;
  thinking?: boolean;
  yoloMode?: boolean;
  sessionId?: string;
  agentFile?: string;
  skillsDir?: string;
}

function parseLaunchArgvFlags(argv: readonly string[]): ParsedLaunchFlags {
  let model: string | undefined;
  let thinking: boolean | undefined;
  let yoloMode: boolean | undefined;
  let sessionId: string | undefined;
  let agentFile: string | undefined;
  let skillsDir: string | undefined;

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
    if ((tok === "--session" || tok === "--resume" || tok === "-r") && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) sessionId = val;
      continue;
    }
    if (tok.startsWith("--session=") || tok.startsWith("--resume=")) {
      const val = tok.slice(tok.indexOf("=") + 1).trim();
      if (val) sessionId = val;
      continue;
    }
    if (tok === "--yolo" || tok === "-y" || tok === "--auto") {
      yoloMode = true;
      continue;
    }
    if (tok === "--thinking") {
      thinking = true;
      continue;
    }
    if (tok === "--no-thinking") {
      thinking = false;
      continue;
    }
    if (tok === "--agent-file" && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) agentFile = val;
      continue;
    }
    if (tok.startsWith("--agent-file=")) {
      const val = tok.slice("--agent-file=".length).trim();
      if (val) agentFile = val;
      continue;
    }
    if (tok === "--skills-dir" && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) skillsDir = val;
      continue;
    }
    if (tok.startsWith("--skills-dir=")) {
      const val = tok.slice("--skills-dir=".length).trim();
      if (val) skillsDir = val;
      continue;
    }
  }

  return {
    ...(model ? { model } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(yoloMode !== undefined ? { yoloMode } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(agentFile ? { agentFile } : {}),
    ...(skillsDir ? { skillsDir } : {}),
  };
}

/**
 * Translates a `KimiPlugin` / `KimiCliPlugin` `InteractiveLaunchSpec` and Spaces
 * turn options into `@moonshot-ai/kimi-agent-sdk` `SessionOptions`.
 */
export function buildKimiSessionOptions(opts: {
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
}): KimiSessionOptions {
  const parsed = parseLaunchArgvFlags(opts.launch.argv);
  const env = buildSdkEnv(opts.launch);
  const binary = opts.launch.argv[0]?.trim();

  let yoloMode = parsed.yoloMode;
  switch (opts.accessLevel) {
    case "read-only":
      yoloMode = false;
      break;
    case "auto":
    case "full":
      yoloMode = true;
      break;
    case "default":
      yoloMode = false;
      break;
    default:
      break;
  }

  let thinking = parsed.thinking;
  const normalizedEffort = opts.effort?.trim().toLowerCase();
  if (normalizedEffort) {
    thinking = normalizedEffort !== "off" && normalizedEffort !== "none";
  }

  const model = opts.model?.trim() || parsed.model;
  const sessionId = opts.sessionId?.trim() || parsed.sessionId;
  const shareDir = env.KIMI_SHARE_DIR?.trim() || env.KIMI_CODE_HOME?.trim() || undefined;

  return {
    workDir: opts.launch.cwd,
    env,
    ...(sessionId ? { sessionId } : {}),
    ...(model ? { model } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(yoloMode !== undefined ? { yoloMode } : {}),
    ...(binary && binary !== "kimi" ? { executable: binary } : {}),
    ...(parsed.agentFile ? { agentFile: parsed.agentFile } : {}),
    ...(parsed.skillsDir ? { skillsDir: parsed.skillsDir } : {}),
    ...(shareDir ? { shareDir } : {}),
    clientInfo: { name: "spacesd", version: "1.0.0" },
  };
}

function parseToolArgs(raw: string | null | undefined): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function summarizeToolReturnValue(ret: ToolReturnValue): string {
  if (typeof ret.output === "string" && ret.output.length > 0) {
    return ret.output;
  }
  if (Array.isArray(ret.output)) {
    const parts: string[] = [];
    for (const part of ret.output) {
      if (part.type === "text" && typeof part.text === "string") {
        parts.push(part.text);
      }
    }
    if (parts.length > 0) {
      return parts.join("\n");
    }
  }
  return ret.message || "";
}

function mapTokenUsage(usage: TokenUsage | null | undefined): TurnUsage | undefined {
  if (!usage) return undefined;
  const input = finiteNumber(usage.input_other) ?? 0;
  const output = finiteNumber(usage.output) ?? 0;
  const cacheRead = finiteNumber(usage.input_cache_read) ?? 0;
  const cacheWrite = finiteNumber(usage.input_cache_creation) ?? 0;
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) {
    return undefined;
  }
  return {
    input_tokens: input,
    output_tokens: output,
    reasoning_tokens: 0,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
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

function toHeadlessError(err: unknown, aborted: boolean, cancelReason?: string): KimiHeadlessError {
  if (err instanceof KimiHeadlessError) {
    return err;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (aborted || (err instanceof Error && err.name === "AbortError")) {
    return new KimiHeadlessError("cancelled", cancelReason || msg || "Kimi turn cancelled", false);
  }
  return new KimiHeadlessError("sdk_error", msg || "Kimi SDK error", isRetryableMessage(msg));
}

async function defaultKimiSessionFactory(
  options: KimiSessionOptions,
): Promise<KimiSdkSessionLike> {
  const sdk = await loadKimiSdk();
  return sdk.createSession(options);
}

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (error: Error) => void;
}

/**
 * Headless executor backed by `@moonshot-ai/kimi-agent-sdk` (`createSession()`).
 *
 * Lazily opens a persistent Kimi Code CLI wire session, streams `StreamEvent`
 * frames (`ContentPart`, `ToolCall`, `ToolResult`, `StatusUpdate`,
 * `ApprovalRequest`) into normalized `HeadlessTurnEvent`s, and supports
 * `cancel()` (`turn.interrupt()`) and `stopAndFlush()` (`session.close()`).
 */
export class KimiHeadlessExecutor implements HeadlessSession {
  readonly agent: string;
  readonly threadId: string;

  private readonly launch: InteractiveLaunchSpec;
  private readonly accessLevel?: AccessLevel;
  private readonly model?: string;
  private readonly effort?: string;
  private readonly onApprovalRequest?: KimiApprovalHandler;
  private readonly sessionFactory: KimiSessionFactory;
  private readonly pendingQueue: QueuedTurn[] = [];

  private currentSessionId?: string;
  private session: KimiSdkSessionLike | null = null;
  private emittedSessionInit = false;
  private cumulativeUsage: TurnUsage | undefined;
  private activeAbortController: AbortController | null = null;
  private activeTurn: KimiSdkTurnLike | null = null;
  private activeTurnDone: Promise<void> | null = null;
  private activeCancelReason: string | undefined;
  private pumping = false;
  private stopped = false;

  constructor(opts: KimiHeadlessExecutorOptions) {
    this.agent = opts.agent ?? "kimi";
    this.threadId = opts.threadId;
    this.launch = opts.launch;
    this.currentSessionId = opts.sessionId?.trim() || undefined;
    this.accessLevel = opts.accessLevel;
    this.model = opts.model;
    this.effort = opts.effort;
    this.onApprovalRequest = opts.onApprovalRequest;
    this.sessionFactory = opts.sessionFactory ?? defaultKimiSessionFactory;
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
        new KimiHeadlessError("session_stopped", "Kimi headless session has been stopped", false),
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
      queued.reject(new KimiHeadlessError("cancelled", msg, false));
    }

    if (this.activeAbortController && !this.activeAbortController.signal.aborted) {
      this.activeAbortController.abort(new KimiHeadlessError("cancelled", msg, false));
    }
    if (this.activeTurn) {
      await Promise.resolve(this.activeTurn.interrupt()).catch(() => {});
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
        await session.close();
      } catch {
        // Ignore close errors.
      }
    }

    return {
      ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}),
      ...(this.cumulativeUsage ? { usage: { ...this.cumulativeUsage } } : {}),
    };
  }

  private async ensureSession(): Promise<KimiSdkSessionLike> {
    if (this.session) {
      return this.session;
    }

    const options = buildKimiSessionOptions({
      launch: this.launch,
      sessionId: this.currentSessionId,
      accessLevel: this.accessLevel,
      model: this.model,
      effort: this.effort,
    });
    const session = await this.sessionFactory(options);
    this.session = session;
    if (session.sessionId?.trim()) {
      this.currentSessionId = session.sessionId.trim();
    }
    if (this.accessLevel === "read-only" && session.setPlanMode) {
      await session.setPlanMode(true).catch(() => {});
    }
    return session;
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
      throw new KimiHeadlessError(
        "session_stopped",
        "Kimi headless session was stopped before turn started",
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
    let turnUsage: TurnUsage | undefined;
    const seenToolStarts = new Set<string>();
    const seenToolEnds = new Set<string>();

    try {
      const session = await this.ensureSession();
      const observedModel = session.model || this.model;

      if (this.currentSessionId && !this.emittedSessionInit) {
        this.emittedSessionInit = true;
        emit({
          type: "session_init",
          sessionId: this.currentSessionId,
          ...(observedModel ? { model: observedModel } : {}),
        });
      }

      const turn = session.prompt(prompt);
      this.activeTurn = turn;

      for await (const event of turn) {
        if (event.type === "ContentPart") {
          const part = event.payload as { type?: string; text?: string } | null | undefined;
          if (part?.type === "text" && typeof part.text === "string" && part.text.length > 0) {
            streamedText += part.text;
            emit({ type: "text_delta", text: part.text });
          }
          continue;
        }

        if (event.type === "ToolCall") {
          const callId = event.payload.id;
          if (callId && !seenToolStarts.has(callId)) {
            seenToolStarts.add(callId);
            emit({
              type: "tool_use",
              id: callId,
              name: event.payload.function.name || "tool",
              input: parseToolArgs(event.payload.function.arguments),
            });
          }
          continue;
        }

        if (event.type === "ToolResult") {
          const callId = event.payload.tool_call_id;
          if (callId && !seenToolEnds.has(callId)) {
            seenToolEnds.add(callId);
            emit({
              type: "tool_result",
              id: callId,
              output: summarizeToolReturnValue(event.payload.return_value),
              isError: Boolean(event.payload.return_value.is_error),
            });
          }
          continue;
        }

        if (event.type === "StatusUpdate") {
          const u = mapTokenUsage(event.payload.token_usage);
          if (u) {
            turnUsage = addUsage(turnUsage, u);
          }
          continue;
        }

        if (event.type === "ApprovalRequest") {
          emit({
            type: "permission_request",
            id: event.payload.id,
            tool: event.payload.action || event.payload.sender || "tool",
            description: event.payload.description,
          });
          const decision: ApprovalResponse = this.onApprovalRequest
            ? await this.onApprovalRequest(event.payload)
            : "reject";
          await turn.approve(event.payload.id, decision);
          continue;
        }
      }

      const runResult = await turn.result;

      if (abortController.signal.aborted || runResult.status === "cancelled") {
        const err = new KimiHeadlessError(
          "cancelled",
          this.activeCancelReason || "Kimi turn cancelled",
          false,
        );
        emit({ type: "failed", code: err.code, message: err.message, retryable: err.retryable });
        throw err;
      }

      if (runResult.status === "max_steps_reached") {
        const err = new KimiHeadlessError(
          "max_steps_reached",
          `Kimi turn reached maximum steps (${runResult.steps ?? "limit"})`,
          false,
        );
        emit({ type: "failed", code: err.code, message: err.message, retryable: err.retryable });
        throw err;
      }

      if (turnUsage) {
        this.cumulativeUsage = addUsage(this.cumulativeUsage, turnUsage);
      }

      const replyPreview = buildReplyPreview(streamedText);
      emit({
        type: "completed",
        ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}),
        ...(replyPreview ? { replyPreview } : {}),
        ...(observedModel ? { model: observedModel } : {}),
        ...(turnUsage ? { usage: turnUsage } : {}),
      });

      return {
        ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}),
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
      if (!(err instanceof KimiHeadlessError)) {
        emit({
          type: "failed",
          code: normalized.code,
          message: normalized.message,
          retryable: normalized.retryable,
        });
      }
      throw normalized;
    } finally {
      this.activeTurn = null;
      if (this.activeAbortController === abortController) {
        this.activeAbortController = null;
      }
    }
  }
}
