import { existsSync } from "node:fs";
import * as path from "node:path";
import type {
  AgentSessionEvent,
  AgentSessionEventListener,
  CreateAgentSessionOptions,
  PromptOptions,
} from "@earendil-works/pi-coding-agent";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

export type PiThinkingLevel = NonNullable<CreateAgentSessionOptions["thinkingLevel"]>;

/**
 * Minimal structural interface satisfied by `@earendil-works/pi-coding-agent`'s
 * `AgentSession` (allowing deterministic mock sessions in unit tests).
 */
export interface PiSdkSessionLike {
  readonly sessionId: string;
  readonly model?: { provider?: string; id?: string } | undefined;
  subscribe(listener: AgentSessionEventListener): () => void;
  prompt(text: string, options?: PromptOptions): Promise<void>;
  abort(): Promise<void>;
  dispose(): void;
  getLastAssistantText?(): string | undefined;
}

/**
 * Normalized configuration derived from `InteractiveLaunchSpec` and Spaces turn
 * options, consumed by `PiSessionFactory` to construct a Pi SDK `AgentSession`.
 */
export interface PiResolvedSessionConfig {
  cwd: string;
  agentDir?: string;
  sessionDir?: string;
  sessionId?: string;
  continueSession?: boolean;
  persistSession: boolean;
  provider?: string;
  model?: string;
  thinkingLevel?: PiThinkingLevel;
  noTools?: "all" | "builtin";
  tools?: string[];
  excludeTools?: string[];
  env: Record<string, string | undefined>;
}

/**
 * Factory creating a Pi SDK `AgentSession` (defaults to `createAgentSession()` from
 * `@earendil-works/pi-coding-agent`).
 */
export type PiSessionFactory = (
  config: PiResolvedSessionConfig,
) => PiSdkSessionLike | Promise<PiSdkSessionLike>;

/**
 * Options for constructing `PiHeadlessExecutor` backed by `@earendil-works/pi-coding-agent`.
 */
export interface PiHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  sessionFactory?: PiSessionFactory;
}

/**
 * Structured error thrown when a Pi SDK turn fails, cancels, or aborts.
 */
export class PiHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "PiHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

const VALID_THINKING_LEVELS = new Set<PiThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"] as const;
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

function formatPiModel(provider?: string, modelId?: string): string | undefined {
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

/**
 * Computes Pi's default per-cwd session directory under a given `agentDir`,
 * matching `@earendil-works/pi-coding-agent`'s `getDefaultSessionDir` encoding.
 */
export function encodePiDefaultSessionDir(cwd: string, agentDir: string): string {
  const resolvedCwd = path.resolve(cwd);
  const resolvedAgentDir = path.resolve(agentDir);
  const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return path.join(resolvedAgentDir, "sessions", safePath);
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
  thinkingLevel?: PiThinkingLevel;
  noTools?: "all" | "builtin";
  tools?: string[];
  excludeTools?: string[];
  sessionId?: string;
  sessionDir?: string;
  continueSession?: boolean;
  persistSession: boolean;
}

function parseLaunchArgvFlags(argv: readonly string[]): ParsedLaunchFlags {
  let provider: string | undefined;
  let model: string | undefined;
  let thinkingLevel: PiThinkingLevel | undefined;
  let noTools: "all" | "builtin" | undefined;
  let tools: string[] | undefined;
  let excludeTools: string[] | undefined;
  let sessionId: string | undefined;
  let sessionDir: string | undefined;
  let continueSession: boolean | undefined;
  let persistSession = true;

  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (!tok.startsWith("-")) {
      continue;
    }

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

    if (tok === "--thinking" && i + 1 < argv.length) {
      const val = argv[++i]!.trim().toLowerCase() as PiThinkingLevel;
      if (VALID_THINKING_LEVELS.has(val)) thinkingLevel = val;
      continue;
    }
    if (tok.startsWith("--thinking=")) {
      const val = tok.slice("--thinking=".length).trim().toLowerCase() as PiThinkingLevel;
      if (VALID_THINKING_LEVELS.has(val)) thinkingLevel = val;
      continue;
    }

    if (tok === "--no-tools") {
      noTools = "all";
      continue;
    }

    if (tok === "--tools" && i + 1 < argv.length) {
      const parsed = parseCsvList(argv[++i]!);
      if (parsed.length > 0) tools = parsed;
      continue;
    }
    if (tok.startsWith("--tools=")) {
      const parsed = parseCsvList(tok.slice("--tools=".length));
      if (parsed.length > 0) tools = parsed;
      continue;
    }

    if (tok === "--exclude-tools" && i + 1 < argv.length) {
      const parsed = parseCsvList(argv[++i]!);
      if (parsed.length > 0) excludeTools = parsed;
      continue;
    }
    if (tok.startsWith("--exclude-tools=")) {
      const parsed = parseCsvList(tok.slice("--exclude-tools=".length));
      if (parsed.length > 0) excludeTools = parsed;
      continue;
    }

    if (tok === "--no-session") {
      persistSession = false;
      continue;
    }

    if ((tok === "--continue" || tok === "-c")) {
      continueSession = true;
      continue;
    }

    if (tok === "--session" && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) sessionId = val;
      continue;
    }
    if (tok.startsWith("--session=")) {
      const val = tok.slice("--session=".length).trim();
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
  }

  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(noTools ? { noTools } : {}),
    ...(tools ? { tools } : {}),
    ...(excludeTools ? { excludeTools } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(sessionDir ? { sessionDir } : {}),
    ...(continueSession ? { continueSession } : {}),
    persistSession,
  };
}

/**
 * Translates a `PiPlugin` `InteractiveLaunchSpec` and Spaces turn options
 * into normalized Pi SDK session configuration.
 */
export function buildPiSdkConfig(opts: {
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
}): PiResolvedSessionConfig {
  const parsed = parseLaunchArgvFlags(opts.launch.argv);
  const env = buildSdkEnv(opts.launch);

  const agentDir =
    opts.launch.env.PI_CODING_AGENT_DIR?.trim() ||
    opts.launch.shadowHome?.trim() ||
    opts.launch.configDir?.trim() ||
    undefined;

  const explicitSessionDir =
    parsed.sessionDir || opts.launch.env.PI_CODING_AGENT_SESSION_DIR?.trim() || undefined;
  const sessionDir =
    explicitSessionDir ||
    (agentDir ? encodePiDefaultSessionDir(opts.launch.cwd, agentDir) : undefined);

  const explicitModel = opts.model?.trim() || parsed.model;
  const rawEffort = opts.effort?.trim().toLowerCase() as PiThinkingLevel | undefined;
  const thinkingLevel =
    rawEffort && VALID_THINKING_LEVELS.has(rawEffort) ? rawEffort : parsed.thinkingLevel;

  const sessionId = opts.sessionId?.trim() || parsed.sessionId;

  let tools = parsed.tools;
  const noTools = parsed.noTools;
  if (opts.accessLevel === "read-only" && !tools && !noTools) {
    tools = [...READ_ONLY_TOOLS];
  }

  return {
    cwd: opts.launch.cwd,
    ...(agentDir ? { agentDir } : {}),
    ...(sessionDir ? { sessionDir } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(parsed.continueSession ? { continueSession: true } : {}),
    persistSession: parsed.persistSession,
    ...(parsed.provider ? { provider: parsed.provider } : {}),
    ...(explicitModel ? { model: explicitModel } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(noTools ? { noTools } : {}),
    ...(tools ? { tools } : {}),
    ...(parsed.excludeTools ? { excludeTools: parsed.excludeTools } : {}),
    env,
  };
}

const PI_SDK_PACKAGE = "@earendil-works/pi-coding-agent";

async function loadPiSdk(): Promise<typeof import("@earendil-works/pi-coding-agent")> {
  // Keep the module specifier opaque to Bun's AOT CJS bytecode bundler:
  // `@earendil-works/pi-coding-agent` pulls in ESM-only `import.meta.resolve`
  // dependencies that break CJS bytecode compilation if statically inlined.
  return (await import(PI_SDK_PACKAGE)) as typeof import("@earendil-works/pi-coding-agent");
}

async function createDefaultPiSession(config: PiResolvedSessionConfig): Promise<PiSdkSessionLike> {
  const { createAgentSession, ModelRuntime, resolveCliModel, SessionManager } = await loadPiSdk();

  let sessionManager;
  if (!config.persistSession) {
    sessionManager = SessionManager.inMemory(
      config.cwd,
      config.sessionId ? { id: config.sessionId } : undefined,
    );
  } else if (config.sessionId) {
    if (config.sessionId.toLowerCase().endsWith(".jsonl") && existsSync(config.sessionId)) {
      sessionManager = SessionManager.open(config.sessionId, config.sessionDir, config.cwd);
    } else {
      const existingPath = SessionManager.findById(config.cwd, config.sessionId, config.sessionDir);
      sessionManager = existingPath
        ? SessionManager.open(existingPath, config.sessionDir, config.cwd)
        : SessionManager.create(config.cwd, config.sessionDir, { id: config.sessionId });
    }
  } else if (config.continueSession) {
    sessionManager = SessionManager.continueRecent(config.cwd, config.sessionDir);
  } else {
    sessionManager = SessionManager.create(config.cwd, config.sessionDir);
  }

  const sdkOptions: CreateAgentSessionOptions = {
    cwd: config.cwd,
    ...(config.agentDir ? { agentDir: config.agentDir } : {}),
    sessionManager,
    ...(config.thinkingLevel ? { thinkingLevel: config.thinkingLevel } : {}),
    ...(config.noTools ? { noTools: config.noTools } : {}),
    ...(config.tools ? { tools: config.tools } : {}),
    ...(config.excludeTools ? { excludeTools: config.excludeTools } : {}),
  };

  if (config.model || config.provider) {
    const authPath = config.agentDir ? path.join(config.agentDir, "auth.json") : undefined;
    const modelsPath = config.agentDir ? path.join(config.agentDir, "models.json") : undefined;
    const modelRuntime = await ModelRuntime.create({
      ...(authPath ? { authPath } : {}),
      ...(modelsPath ? { modelsPath } : {}),
    });
    const resolved = resolveCliModel({
      ...(config.provider ? { cliProvider: config.provider } : {}),
      ...(config.model ? { cliModel: config.model } : {}),
      ...(config.thinkingLevel ? { cliThinking: config.thinkingLevel } : {}),
      modelRuntime,
    });
    if (resolved.error) {
      throw new PiHeadlessError("model_resolution_failed", resolved.error, false);
    }
    sdkOptions.modelRuntime = modelRuntime;
    if (resolved.model) {
      sdkOptions.model = resolved.model;
    }
    if (resolved.thinkingLevel) {
      sdkOptions.thinkingLevel = resolved.thinkingLevel;
    }
  }

  const { session } = await createAgentSession(sdkOptions);
  return session;
}

function extractPiUsage(rawUsage: unknown): TurnUsage | undefined {
  if (!isRecord(rawUsage)) {
    return undefined;
  }
  const inputTokens = finiteNumber(rawUsage.input) ?? 0;
  const outputTokens = finiteNumber(rawUsage.output) ?? 0;
  const cacheReadTokens = finiteNumber(rawUsage.cacheRead) ?? 0;
  const cacheWriteTokens = finiteNumber(rawUsage.cacheWrite) ?? 0;
  const reasoningTokens = Math.min(finiteNumber(rawUsage.reasoning) ?? 0, outputTokens);
  const costObj = isRecord(rawUsage.cost) ? rawUsage.cost : undefined;
  const costUsd = finiteNumber(costObj?.total) ?? 0;

  if (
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

function extractTextBlocks(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      if (block) parts.push(block);
    } else if (isRecord(block) && block.type === "text" && typeof block.text === "string" && block.text) {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function stringifyToolResult(result: unknown): string {
  if (result === undefined || result === null) {
    return "";
  }
  if (typeof result === "string") {
    return result;
  }
  if (isRecord(result) && Array.isArray(result.content)) {
    const text = extractTextBlocks(result.content);
    if (text) {
      return text;
    }
  }
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (error: Error) => void;
}

/**
 * Headless Pi executor backed by the official `@earendil-works/pi-coding-agent` SDK
 * (`createAgentSession()` + `session.subscribe()` + `session.prompt()`),
 * normalizing `AgentSessionEvent` streams into Spaces `HeadlessSession` turns.
 */
export class PiHeadlessExecutor implements HeadlessSession {
  readonly agent = "pi";
  readonly threadId: string;

  private readonly config: PiResolvedSessionConfig;
  private readonly sessionFactory: PiSessionFactory;
  private readonly pendingQueue: QueuedTurn[] = [];

  private sdkSession: PiSdkSessionLike | null = null;
  private sessionId: string | undefined;
  private sessionInitEmitted = false;
  private cumulativeUsage: TurnUsage | undefined;
  private activeRunning = false;
  private activeAborted = false;
  private activeTurnDone: Promise<void> | null = null;
  private activeCancelReason: string | undefined;
  private pumping = false;
  private stopped = false;

  constructor(options: PiHeadlessExecutorOptions) {
    this.threadId = options.threadId;
    this.config = buildPiSdkConfig({
      launch: options.launch,
      sessionId: options.sessionId,
      accessLevel: options.accessLevel,
      model: options.model,
      effort: options.effort,
    });
    this.sessionId = this.config.sessionId;
    this.sessionFactory = options.sessionFactory ?? createDefaultPiSession;
  }

  getSessionId(): string | undefined {
    return this.sdkSession?.sessionId || this.sessionId;
  }

  isRunning(): boolean {
    return this.activeRunning;
  }

  sendTurn(
    prompt: string,
    onEvent?: (event: HeadlessTurnEvent) => void,
  ): Promise<HeadlessTurnResult> {
    if (this.stopped) {
      return Promise.reject(
        new PiHeadlessError("session_stopped", "Pi headless session has been stopped"),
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
    this.activeAborted = true;

    while (this.pendingQueue.length > 0) {
      const queued = this.pendingQueue.shift()!;
      queued.reject(new PiHeadlessError("cancelled", msg, false));
    }

    if (this.sdkSession && this.activeRunning) {
      await Promise.resolve(this.sdkSession.abort()).catch(() => {});
    }
    if (this.activeTurnDone) {
      await this.activeTurnDone.catch(() => {});
    }
  }

  async stopAndFlush(): Promise<{ sessionId?: string; usage?: TurnUsage }> {
    this.stopped = true;
    await this.cancel("session stopped");
    const resolvedSessionId = this.getSessionId();
    if (this.sdkSession) {
      try {
        this.sdkSession.dispose();
      } catch {
        // Ignore dispose errors during shutdown.
      }
      this.sdkSession = null;
    }
    return {
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(this.cumulativeUsage ? { usage: { ...this.cumulativeUsage } } : {}),
    };
  }

  private async ensureSession(): Promise<PiSdkSessionLike> {
    if (!this.sdkSession) {
      this.sdkSession = await this.sessionFactory(this.config);
      if (this.sdkSession.sessionId) {
        this.sessionId = this.sdkSession.sessionId;
      }
    }
    return this.sdkSession;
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

    this.activeRunning = true;
    this.activeAborted = false;
    this.activeCancelReason = undefined;

    let markTurnDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      markTurnDone = resolve;
    });
    this.activeTurnDone = donePromise;

    let unsubscribe: (() => void) | null = null;
    let streamedText = "";
    const assistantTexts: string[] = [];
    let turnModel: string | undefined;
    let turnUsage: TurnUsage | undefined;
    let lastAssistantError: string | undefined;
    let lastAssistantAborted = false;
    let lastRetryError: string | undefined;
    let failedEventEmitted = false;

    const emitFailedOnce = (code: string, message: string, retryable: boolean): void => {
      if (failedEventEmitted) return;
      failedEventEmitted = true;
      emit({ type: "failed", code, message, retryable });
    };

    try {
      const session = await this.ensureSession();

      if (this.activeAborted) {
        const reason = this.activeCancelReason ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new PiHeadlessError("cancelled", reason, false);
      }

      if (session.sessionId) {
        this.sessionId = session.sessionId;
      }
      if (session.model) {
        turnModel = formatPiModel(session.model.provider, session.model.id);
      }

      if (!this.sessionInitEmitted && this.sessionId) {
        this.sessionInitEmitted = true;
        emit({
          type: "session_init",
          sessionId: this.sessionId,
          ...(turnModel ? { model: turnModel } : {}),
        });
      }

      unsubscribe = session.subscribe((event: AgentSessionEvent) => {
        if (this.activeAborted) {
          return;
        }
        switch (event.type) {
          case "message_update": {
            const inner = event.assistantMessageEvent;
            if (inner.type === "text_delta" && inner.delta.length > 0) {
              streamedText += inner.delta;
              emit({ type: "text_delta", text: inner.delta });
            } else if (inner.type === "start" && isRecord(inner.partial)) {
              const m = formatPiModel(
                typeof inner.partial.provider === "string" ? inner.partial.provider : undefined,
                typeof inner.partial.responseModel === "string"
                  ? inner.partial.responseModel
                  : typeof inner.partial.model === "string"
                    ? inner.partial.model
                    : undefined,
              );
              if (m) turnModel = m;
            }
            break;
          }

          case "message_end": {
            const msg: unknown = event.message;
            if (!isRecord(msg) || msg.role !== "assistant") {
              break;
            }
            const m = formatPiModel(
              typeof msg.provider === "string" ? msg.provider : undefined,
              typeof msg.responseModel === "string"
                ? msg.responseModel
                : typeof msg.model === "string"
                  ? msg.model
                  : undefined,
            );
            if (m) turnModel = m;

            const text = extractTextBlocks(msg.content);
            if (text) {
              assistantTexts.push(text);
            }

            const usage = extractPiUsage(msg.usage);
            if (usage) {
              turnUsage = addUsage(turnUsage, usage);
              this.cumulativeUsage = addUsage(this.cumulativeUsage, usage);
            }

            const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : undefined;
            if (stopReason === "error") {
              lastAssistantError =
                typeof msg.errorMessage === "string" && msg.errorMessage.trim()
                  ? msg.errorMessage.trim()
                  : "Pi assistant turn failed";
            } else if (stopReason === "aborted") {
              lastAssistantAborted = true;
              if (typeof msg.errorMessage === "string" && msg.errorMessage.trim()) {
                lastAssistantError = msg.errorMessage.trim();
              }
            } else if (stopReason === "stop" || stopReason === "length" || stopReason === "toolUse") {
              lastAssistantError = undefined;
              lastAssistantAborted = false;
            }
            break;
          }

          case "tool_execution_start": {
            emit({
              type: "tool_use",
              id: event.toolCallId,
              name: event.toolName,
              ...(event.args !== undefined ? { input: event.args } : {}),
            });
            break;
          }

          case "tool_execution_end": {
            const output = stringifyToolResult(event.result);
            emit({
              type: "tool_result",
              id: event.toolCallId,
              ...(output ? { output } : {}),
              isError: event.isError,
            });
            break;
          }

          case "auto_retry_end": {
            if (!event.success && event.finalError) {
              lastRetryError = event.finalError;
            } else if (event.success) {
              lastRetryError = undefined;
              lastAssistantError = undefined;
            }
            break;
          }

          default:
            break;
        }
      });

      await session.prompt(prompt);

      if (this.activeAborted || lastAssistantAborted) {
        const reason = this.activeCancelReason ?? lastAssistantError ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new PiHeadlessError("cancelled", reason, false);
      }

      const terminalErr = lastRetryError || lastAssistantError;
      if (terminalErr) {
        const retryable = isRetryableMessage(terminalErr);
        emitFailedOnce("pi_error", terminalErr, retryable);
        throw new PiHeadlessError("pi_error", terminalErr, retryable);
      }

      const resolvedSessionId = this.getSessionId();
      const rawReply =
        streamedText ||
        assistantTexts.join("\n") ||
        session.getLastAssistantText?.() ||
        "";
      const replyPreview = formatReplyPreview(rawReply);

      const turnResult: HeadlessTurnResult = {
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        ...(replyPreview ? { replyPreview } : {}),
        ...(turnModel ? { model: turnModel } : {}),
        ...(turnUsage ? { usage: turnUsage } : {}),
      };
      emit({ type: "completed", ...turnResult });
      return turnResult;
    } catch (err) {
      if (this.activeAborted) {
        const reason = this.activeCancelReason ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new PiHeadlessError("cancelled", reason, false);
      }
      if (err instanceof PiHeadlessError) {
        emitFailedOnce(err.code, err.message, err.retryable);
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const retryable = isRetryableMessage(message);
      emitFailedOnce("pi_sdk_error", message, retryable);
      throw new PiHeadlessError("pi_sdk_error", message, retryable);
    } finally {
      try {
        unsubscribe?.();
      } catch {
        // Ignore unsubscribe errors.
      }
      this.activeRunning = false;
      this.activeAborted = false;
      this.activeCancelReason = undefined;
      if (this.activeTurnDone === donePromise) {
        this.activeTurnDone = null;
      }
      markTurnDone();
    }
  }
}
