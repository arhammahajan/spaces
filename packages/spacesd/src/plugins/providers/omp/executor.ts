import { existsSync } from "node:fs";
import type {
  AgentSessionEvent,
  AgentSessionEventListener,
  CreateAgentSessionOptions,
  PromptOptions,
} from "@oh-my-pi/pi-coding-agent";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

export type OmpThinkingLevel = NonNullable<CreateAgentSessionOptions["thinkingLevel"]>;

/**
 * Minimal structural interface satisfied by `@oh-my-pi/pi-coding-agent`'s
 * `AgentSession` (allowing deterministic mock sessions in unit tests).
 */
export interface OmpSdkSessionLike {
  readonly sessionId: string;
  readonly model?: { provider?: string; id?: string } | undefined;
  subscribe(listener: AgentSessionEventListener): () => void;
  prompt(text: string, options?: PromptOptions): Promise<void>;
  abort(): Promise<void>;
  dispose(): Promise<void> | void;
  getLastAssistantText?(): string | undefined;
}

/**
 * Normalized configuration derived from `InteractiveLaunchSpec` and Spaces turn
 * options, consumed by `OmpSessionFactory` to construct an OMP `AgentSession`.
 */
export interface OmpResolvedSessionConfig {
  cwd: string;
  agentDir?: string;
  sessionDir?: string;
  sessionId?: string;
  continueSession?: boolean;
  persistSession: boolean;
  modelPattern?: string;
  thinkingLevel?: OmpThinkingLevel;
  toolNames?: string[];
  restrictToolNames?: boolean;
  lspReadOnly?: boolean;
  env: Record<string, string | undefined>;
}

/**
 * Factory creating an OMP SDK `AgentSession` (defaults to `createAgentSession()`
 * from `@oh-my-pi/pi-coding-agent`).
 */
export type OmpSessionFactory = (
  config: OmpResolvedSessionConfig,
) => OmpSdkSessionLike | Promise<OmpSdkSessionLike>;

/**
 * Options for constructing `OmpHeadlessExecutor` backed by `@oh-my-pi/pi-coding-agent`.
 */
export interface OmpHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  sessionFactory?: OmpSessionFactory;
}

/**
 * Structured error thrown when an OMP SDK turn fails, cancels, or aborts.
 */
export class OmpHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "OmpHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * Keep the SDK specifier opaque to Bun's AOT `--compile --bytecode` bundler so
 * `@oh-my-pi/pi-coding-agent` (and its native/ESM dependencies) are resolved at
 * runtime rather than inlined into the CJS bytecode bundle.
 */
const OMP_SDK_PACKAGE = "@oh-my-pi/pi-coding-agent";

const VALID_THINKING_LEVELS = new Set<string>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const READ_ONLY_TOOLS = ["read", "grep", "glob", "ls"] as const;
const REPLY_PREVIEW_MAX_LEN = 240;

async function loadOmpSdk(): Promise<typeof import("@oh-my-pi/pi-coding-agent")> {
  return (await import(OMP_SDK_PACKAGE)) as typeof import("@oh-my-pi/pi-coding-agent");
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

function formatOmpModel(provider?: string, modelId?: string): string | undefined {
  const p = provider?.trim() || "";
  const m = modelId?.trim() || "";
  if (p && m) {
    return `${p}/${m}`;
  }
  return m || undefined;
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

function parseCsvList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

interface ParsedLaunchFlags {
  provider?: string;
  model?: string;
  thinkingLevel?: OmpThinkingLevel;
  sessionId?: string;
  sessionDir?: string;
  continueSession?: boolean;
  noSession?: boolean;
  tools?: string[];
}

function parseLaunchArgvFlags(argv: readonly string[]): ParsedLaunchFlags {
  let provider: string | undefined;
  let model: string | undefined;
  let thinkingLevel: OmpThinkingLevel | undefined;
  let sessionId: string | undefined;
  let sessionDir: string | undefined;
  let continueSession: boolean | undefined;
  let noSession: boolean | undefined;
  let tools: string[] | undefined;

  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (!tok.startsWith("-")) continue;

    if (tok === "--provider" && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) provider = val;
      continue;
    }
    if (tok.startsWith("--provider=")) {
      const val = tok.slice("--provider=".length).trim();
      if (val) provider = val;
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
    if ((tok === "--thinking" || tok === "--effort") && i + 1 < argv.length) {
      const val = argv[++i]!.trim().toLowerCase();
      if (VALID_THINKING_LEVELS.has(val)) {
        thinkingLevel = val as OmpThinkingLevel;
      }
      continue;
    }
    if (tok.startsWith("--thinking=") || tok.startsWith("--effort=")) {
      const val = tok.slice(tok.indexOf("=") + 1).trim().toLowerCase();
      if (VALID_THINKING_LEVELS.has(val)) {
        thinkingLevel = val as OmpThinkingLevel;
      }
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
    if (tok === "--session-dir" && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) sessionDir = val;
      continue;
    }
    if (tok.startsWith("--session-dir=")) {
      const val = tok.slice("--session-dir=".length).trim();
      if (val) sessionDir = val;
      continue;
    }
    if (tok === "--continue" || tok === "-c") {
      continueSession = true;
      continue;
    }
    if (tok === "--no-session") {
      noSession = true;
      continue;
    }
    if (tok === "--tools" && i + 1 < argv.length) {
      tools = parseCsvList(argv[++i]!);
      continue;
    }
    if (tok.startsWith("--tools=")) {
      tools = parseCsvList(tok.slice("--tools=".length));
      continue;
    }
  }

  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(sessionDir ? { sessionDir } : {}),
    ...(continueSession ? { continueSession } : {}),
    ...(noSession ? { noSession } : {}),
    ...(tools ? { tools } : {}),
  };
}

/**
 * Translates an `OmpPlugin` `InteractiveLaunchSpec` and Spaces turn options
 * into an `OmpResolvedSessionConfig` for `@oh-my-pi/pi-coding-agent`.
 */
export function buildOmpSessionConfig(opts: {
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
}): OmpResolvedSessionConfig {
  const parsed = parseLaunchArgvFlags(opts.launch.argv);
  const env = buildSdkEnv(opts.launch);

  const rawModel = opts.model?.trim() || parsed.model;
  const modelPattern =
    rawModel && parsed.provider && !rawModel.includes("/")
      ? `${parsed.provider}/${rawModel}`
      : rawModel;

  const rawEffort = (opts.effort ?? parsed.thinkingLevel)?.trim().toLowerCase();
  const thinkingLevel =
    rawEffort && VALID_THINKING_LEVELS.has(rawEffort)
      ? (rawEffort as OmpThinkingLevel)
      : undefined;

  const sessionId = opts.sessionId?.trim() || parsed.sessionId;
  const agentDir =
    env.OMP_AGENT_DIR?.trim() || env.PI_CODING_AGENT_DIR?.trim() || undefined;

  let toolNames = parsed.tools;
  let restrictToolNames: boolean | undefined;
  let lspReadOnly: boolean | undefined;

  if (opts.accessLevel === "read-only") {
    toolNames = [...READ_ONLY_TOOLS];
    restrictToolNames = true;
    lspReadOnly = true;
  }

  return {
    cwd: opts.launch.cwd,
    ...(agentDir ? { agentDir } : {}),
    ...(parsed.sessionDir ? { sessionDir: parsed.sessionDir } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(parsed.continueSession ? { continueSession: true } : {}),
    persistSession: !parsed.noSession,
    ...(modelPattern ? { modelPattern } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(toolNames ? { toolNames } : {}),
    ...(restrictToolNames ? { restrictToolNames } : {}),
    ...(lspReadOnly ? { lspReadOnly } : {}),
    env,
  };
}

function summarizeToolResult(result: unknown): string {
  if (typeof result === "string") return result;
  if (isRecord(result) && Array.isArray(result.content)) {
    const parts: string[] = [];
    for (const block of result.content) {
      if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
        parts.push(block.text);
      }
    }
    if (parts.length > 0) {
      return parts.join("\n");
    }
  }
  if (result === undefined || result === null) return "";
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

function extractTextFromAssistantMessage(message: unknown): string {
  if (!isRecord(message) || !Array.isArray(message.content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of message.content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("");
}

function extractUsageFromAssistantMessage(message: unknown): TurnUsage | undefined {
  if (!isRecord(message) || !isRecord(message.usage)) {
    return undefined;
  }
  const usage = message.usage;
  const input = finiteNumber(usage.input) ?? 0;
  const output = finiteNumber(usage.output) ?? 0;
  const cacheRead = finiteNumber(usage.cacheRead) ?? 0;
  const cacheWrite = finiteNumber(usage.cacheWrite) ?? 0;
  const costObj = isRecord(usage.cost) ? usage.cost : undefined;
  const costUsd = finiteNumber(costObj?.total) ?? 0;

  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0 && costUsd === 0) {
    return undefined;
  }

  return {
    input_tokens: input,
    output_tokens: output,
    reasoning_tokens: 0,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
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

function toHeadlessError(err: unknown, aborted: boolean, cancelReason?: string): OmpHeadlessError {
  if (err instanceof OmpHeadlessError) {
    return err;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (aborted || (err instanceof Error && err.name === "AbortError")) {
    return new OmpHeadlessError("cancelled", cancelReason || msg || "OMP turn cancelled", false);
  }
  return new OmpHeadlessError("sdk_error", msg || "OMP SDK error", isRetryableMessage(msg));
}

async function defaultOmpSessionFactory(
  config: OmpResolvedSessionConfig,
): Promise<OmpSdkSessionLike> {
  const sdk = await loadOmpSdk();

  let sessionManager;
  if (!config.persistSession) {
    sessionManager = sdk.SessionManager.inMemory(
      config.cwd,
      undefined,
      config.sessionId ? { sessionId: config.sessionId } : undefined,
    );
  } else if (config.sessionId && existsSync(config.sessionId)) {
    sessionManager = await sdk.SessionManager.open(config.sessionId, config.sessionDir);
  } else if (config.continueSession) {
    sessionManager = await sdk.SessionManager.continueRecent(config.cwd, config.sessionDir);
  } else {
    sessionManager = sdk.SessionManager.create(
      config.cwd,
      config.sessionDir,
      undefined,
      config.sessionId ? { sessionId: config.sessionId } : undefined,
    );
  }

  const options: CreateAgentSessionOptions = {
    cwd: config.cwd,
    ...(config.agentDir ? { agentDir: config.agentDir } : {}),
    ...(config.modelPattern ? { modelPattern: config.modelPattern } : {}),
    ...(config.thinkingLevel ? { thinkingLevel: config.thinkingLevel } : {}),
    ...(config.toolNames ? { toolNames: config.toolNames } : {}),
    ...(config.restrictToolNames ? { restrictToolNames: true } : {}),
    ...(config.lspReadOnly ? { lspReadOnly: true } : {}),
    sessionManager,
  };

  const prevEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(config.env)) {
    prevEnv[k] = process.env[k];
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  try {
    const { session } = await sdk.createAgentSession(options);
    return session as unknown as OmpSdkSessionLike;
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  }
}

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (error: Error) => void;
}

/**
 * Headless executor backed by `@oh-my-pi/pi-coding-agent` (`createAgentSession()`).
 *
 * Lazily creates an OMP `AgentSession`, subscribes to `AgentSessionEvent`s
 * (`message_update` text deltas, `tool_execution_start`/`end`, `message_end`
 * usage/errors), and supports sequential turns, `cancel()`, and `stopAndFlush()`.
 */
export class OmpHeadlessExecutor implements HeadlessSession {
  readonly agent = "omp";
  readonly threadId: string;

  private readonly launch: InteractiveLaunchSpec;
  private readonly accessLevel?: AccessLevel;
  private readonly model?: string;
  private readonly effort?: string;
  private readonly sessionFactory: OmpSessionFactory;
  private readonly pendingQueue: QueuedTurn[] = [];

  private currentSessionId?: string;
  private session: OmpSdkSessionLike | null = null;
  private emittedSessionInit = false;
  private cumulativeUsage: TurnUsage | undefined;
  private activeAbortController: AbortController | null = null;
  private activeTurnDone: Promise<void> | null = null;
  private activeCancelReason: string | undefined;
  private pumping = false;
  private stopped = false;

  constructor(opts: OmpHeadlessExecutorOptions) {
    this.threadId = opts.threadId;
    this.launch = opts.launch;
    this.currentSessionId = opts.sessionId?.trim() || undefined;
    this.accessLevel = opts.accessLevel;
    this.model = opts.model;
    this.effort = opts.effort;
    this.sessionFactory = opts.sessionFactory ?? defaultOmpSessionFactory;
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
        new OmpHeadlessError("session_stopped", "OMP headless session has been stopped", false),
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
      queued.reject(new OmpHeadlessError("cancelled", msg, false));
    }

    const wasRunning = this.activeAbortController !== null;
    if (this.activeAbortController && !this.activeAbortController.signal.aborted) {
      this.activeAbortController.abort(new OmpHeadlessError("cancelled", msg, false));
    }
    if (this.session && wasRunning) {
      await Promise.resolve(this.session.abort()).catch(() => {});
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
        await session.dispose();
      } catch {
        // Ignore dispose errors.
      }
    }

    return {
      ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}),
      ...(this.cumulativeUsage ? { usage: { ...this.cumulativeUsage } } : {}),
    };
  }

  private async ensureSession(): Promise<OmpSdkSessionLike> {
    if (this.session) {
      return this.session;
    }
    const config = buildOmpSessionConfig({
      launch: this.launch,
      sessionId: this.currentSessionId,
      accessLevel: this.accessLevel,
      model: this.model,
      effort: this.effort,
    });
    const session = await this.sessionFactory(config);
    this.session = session;
    if (session.sessionId?.trim()) {
      this.currentSessionId = session.sessionId.trim();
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
      throw new OmpHeadlessError(
        "session_stopped",
        "OMP headless session was stopped before turn started",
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
    let assistantFallbackText = "";
    let observedModel = this.model;
    let turnUsage: TurnUsage | undefined;
    let terminalError: { code: string; message: string; retryable: boolean } | undefined;
    const seenToolStarts = new Set<string>();
    const seenToolEnds = new Set<string>();
    let unsubscribe: (() => void) | undefined;

    try {
      const session = await this.ensureSession();
      const sessionModel = formatOmpModel(session.model?.provider, session.model?.id);
      if (sessionModel) {
        observedModel = sessionModel;
      }

      if (this.currentSessionId && !this.emittedSessionInit) {
        this.emittedSessionInit = true;
        emit({
          type: "session_init",
          sessionId: this.currentSessionId,
          ...(observedModel ? { model: observedModel } : {}),
        });
      }

      unsubscribe = session.subscribe((event: AgentSessionEvent) => {
        if (event.type === "message_update") {
          const ae = event.assistantMessageEvent;
          if (ae && ae.type === "text_delta" && typeof ae.delta === "string" && ae.delta.length > 0) {
            streamedText += ae.delta;
            emit({ type: "text_delta", text: ae.delta });
          }
          return;
        }

        if (event.type === "tool_execution_start") {
          const callId = event.toolCallId;
          if (callId && !seenToolStarts.has(callId)) {
            seenToolStarts.add(callId);
            emit({
              type: "tool_use",
              id: callId,
              name: event.toolName || "tool",
              input: event.args,
            });
          }
          return;
        }

        if (event.type === "tool_execution_end") {
          const callId = event.toolCallId;
          if (callId && !seenToolEnds.has(callId)) {
            seenToolEnds.add(callId);
            emit({
              type: "tool_result",
              id: callId,
              output: summarizeToolResult(event.result),
              isError: Boolean(event.isError),
            });
          }
          return;
        }

        if (event.type === "message_end") {
          const msg = event.message as unknown;
          if (isRecord(msg) && msg.role === "assistant") {
            const m = formatOmpModel(
              typeof msg.provider === "string" ? msg.provider : undefined,
              typeof msg.model === "string" ? msg.model : undefined,
            );
            if (m) observedModel = m;

            const text = extractTextFromAssistantMessage(msg);
            if (text) assistantFallbackText = text;

            const u = extractUsageFromAssistantMessage(msg);
            if (u) turnUsage = addUsage(turnUsage, u);

            if (msg.stopReason === "error") {
              const errMsg =
                typeof msg.errorMessage === "string" && msg.errorMessage.trim()
                  ? msg.errorMessage.trim()
                  : "OMP assistant turn failed";
              terminalError = {
                code: "assistant_error",
                message: errMsg,
                retryable: isRetryableMessage(errMsg),
              };
            }
          }
          return;
        }

        if (event.type === "auto_retry_end" && !event.success && event.finalError) {
          terminalError = {
            code: "retry_exhausted",
            message: event.finalError,
            retryable: isRetryableMessage(event.finalError),
          };
        }
      });

      await session.prompt(prompt);

      if (abortController.signal.aborted) {
        const err = new OmpHeadlessError(
          "cancelled",
          this.activeCancelReason || "OMP turn cancelled",
          false,
        );
        emit({ type: "failed", code: err.code, message: err.message, retryable: err.retryable });
        throw err;
      }

      if (terminalError) {
        emit({
          type: "failed",
          code: terminalError.code,
          message: terminalError.message,
          retryable: terminalError.retryable,
        });
        throw new OmpHeadlessError(
          terminalError.code,
          terminalError.message,
          terminalError.retryable,
        );
      }

      if (turnUsage) {
        this.cumulativeUsage = addUsage(this.cumulativeUsage, turnUsage);
      }

      const finalText =
        streamedText || assistantFallbackText || session.getLastAssistantText?.() || "";
      if (!streamedText && finalText) {
        emit({ type: "text_delta", text: finalText });
      }
      const replyPreview = formatReplyPreview(finalText);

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
      if (!(err instanceof OmpHeadlessError)) {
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
