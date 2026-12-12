import type {
  AgentModeOption,
  AgentOptions,
  ModelSelection,
  RunResult,
  SDKMessage,
  SendOptions,
  TokenUsage,
  ToolName,
} from "@cursor/sdk";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

/**
 * Minimal structural interface satisfied by `@cursor/sdk`'s `Run` handle
 * (allowing deterministic mock runs in unit tests).
 */
export interface GrokSdkRunLike {
  readonly id: string;
  readonly agentId: string;
  stream(): AsyncIterable<SDKMessage>;
  wait(): Promise<RunResult>;
  cancel(): Promise<void>;
}

/**
 * Minimal structural interface satisfied by `@cursor/sdk`'s `SDKAgent` handle
 * (allowing deterministic mock agents in unit tests).
 */
export interface GrokSdkAgentLike {
  readonly agentId: string;
  readonly model?: ModelSelection | undefined;
  send(message: string, options?: SendOptions): Promise<GrokSdkRunLike>;
  close(): void;
}

/**
 * Normalized configuration derived from `InteractiveLaunchSpec` and Spaces turn
 * options, consumed by `GrokAgentFactory` to create or resume a Grok Build /
 * Cursor Agent SDK instance.
 */
export interface GrokResolvedAgentConfig {
  cwd: string;
  sessionId?: string;
  apiKey?: string;
  model?: ModelSelection;
  mode?: AgentModeOption;
  autoReview?: boolean;
  tools?: ToolName[];
  disallowedTools?: ToolName[];
  env: Record<string, string | undefined>;
}

/**
 * Factory creating or resuming a Grok Build / Cursor SDK `SDKAgent`
 * (defaults to `Agent.resume` / `Agent.create` from `@cursor/sdk`).
 */
export type GrokAgentFactory = (
  config: GrokResolvedAgentConfig,
) => GrokSdkAgentLike | Promise<GrokSdkAgentLike>;

/**
 * Options for constructing `GrokHeadlessExecutor` backed by `@cursor/sdk`
 * (the Grok Build Agent SDK execution harness).
 */
export interface GrokHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  agentFactory?: GrokAgentFactory;
}

/**
 * Structured error thrown when a Grok Agent SDK turn fails, cancels, or aborts.
 */
export class GrokHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "GrokHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

const GROK_SDK_PACKAGE = "@cursor/sdk";
const REPLY_PREVIEW_MAX_LEN = 240;

const READ_ONLY_TOOLS: readonly ToolName[] = [
  "read",
  "grep",
  "glob",
  "ls",
  "readLints",
  "semSearch",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRetryableMessage(message: string): boolean {
  return /rate.?limit|429|overloaded|temporarily|timeout|unavailable|529|agent_busy/i.test(message);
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

function parseCsvTools(raw: string): ToolName[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

interface ParsedLaunchFlags {
  model?: string;
  effort?: string;
  mode?: AgentModeOption;
  yolo?: boolean;
  sessionId?: string;
  tools?: ToolName[];
  disallowedTools?: ToolName[];
}

function parseLaunchArgvFlags(argv: readonly string[]): ParsedLaunchFlags {
  let model: string | undefined;
  let effort: string | undefined;
  let mode: AgentModeOption | undefined;
  let yolo: boolean | undefined;
  let sessionId: string | undefined;
  let tools: ToolName[] | undefined;
  let disallowedTools: ToolName[] | undefined;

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
      const val = argv[++i]!.trim().toLowerCase();
      if (val) effort = val;
      continue;
    }
    if (tok.startsWith("--effort=")) {
      const val = tok.slice("--effort=".length).trim().toLowerCase();
      if (val) effort = val;
      continue;
    }

    if (tok === "--mode" && i + 1 < argv.length) {
      const val = argv[++i]!.trim().toLowerCase();
      if (val === "agent" || val === "plan") mode = val;
      continue;
    }
    if (tok.startsWith("--mode=")) {
      const val = tok.slice("--mode=".length).trim().toLowerCase();
      if (val === "agent" || val === "plan") mode = val;
      continue;
    }

    if (tok === "--yolo" || tok === "--force") {
      yolo = true;
      continue;
    }

    if ((tok === "--resume" || tok === "-r" || tok === "--session") && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) sessionId = val;
      continue;
    }
    if (tok.startsWith("--resume=") || tok.startsWith("--session=")) {
      const val = tok.slice(tok.indexOf("=") + 1).trim();
      if (val) sessionId = val;
      continue;
    }

    if (tok === "--tools" && i + 1 < argv.length) {
      const parsed = parseCsvTools(argv[++i]!);
      if (parsed.length > 0) tools = parsed;
      continue;
    }
    if (tok.startsWith("--tools=")) {
      const parsed = parseCsvTools(tok.slice("--tools=".length));
      if (parsed.length > 0) tools = parsed;
      continue;
    }

    if (tok === "--disallowed-tools" && i + 1 < argv.length) {
      const parsed = parseCsvTools(argv[++i]!);
      if (parsed.length > 0) disallowedTools = parsed;
      continue;
    }
    if (tok.startsWith("--disallowed-tools=")) {
      const parsed = parseCsvTools(tok.slice("--disallowed-tools=".length));
      if (parsed.length > 0) disallowedTools = parsed;
      continue;
    }
  }

  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(mode ? { mode } : {}),
    ...(yolo ? { yolo } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(tools ? { tools } : {}),
    ...(disallowedTools ? { disallowedTools } : {}),
  };
}

/**
 * Translates a `GrokPlugin` `InteractiveLaunchSpec` and Spaces turn options
 * into normalized Grok Build / Cursor Agent SDK options.
 */
export function buildGrokSdkConfig(opts: {
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
}): GrokResolvedAgentConfig {
  const parsed = parseLaunchArgvFlags(opts.launch.argv);
  const env = buildSdkEnv(opts.launch);

  const apiKey =
    opts.launch.env.GROK_BUILD_API_KEY?.trim() ||
    opts.launch.env.CURSOR_API_KEY?.trim() ||
    opts.launch.env.XAI_API_KEY?.trim() ||
    undefined;

  const modelId = opts.model?.trim() || parsed.model;
  const effortVal = opts.effort?.trim().toLowerCase() || parsed.effort;
  const model: ModelSelection | undefined = modelId
    ? {
        id: modelId,
        ...(effortVal ? { params: [{ id: "reasoning_effort", value: effortVal }] } : {}),
      }
    : undefined;

  const sessionId = opts.sessionId?.trim() || parsed.sessionId;

  let mode: AgentModeOption | undefined = parsed.mode;
  let autoReview: boolean | undefined;
  let tools = parsed.tools;

  switch (opts.accessLevel) {
    case "read-only":
      mode = "plan";
      if (!tools) {
        tools = [...READ_ONLY_TOOLS];
      }
      break;
    case "auto":
      mode = "agent";
      autoReview = true;
      break;
    case "full":
      mode = "agent";
      autoReview = false;
      break;
    case "default":
      mode = "agent";
      break;
    default:
      if (parsed.yolo) {
        mode = "agent";
        autoReview = false;
      }
      break;
  }

  return {
    cwd: opts.launch.cwd,
    ...(sessionId ? { sessionId } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(model ? { model } : {}),
    ...(mode ? { mode } : {}),
    ...(autoReview !== undefined ? { autoReview } : {}),
    ...(tools ? { tools } : {}),
    ...(parsed.disallowedTools ? { disallowedTools: parsed.disallowedTools } : {}),
    env,
  };
}

async function loadGrokSdk(): Promise<typeof import("@cursor/sdk")> {
  // Keep the module specifier opaque to Bun's AOT CJS bytecode bundler so the
  // native/bundled SDK runtime is loaded lazily without breaking CJS bytecode.
  return (await import(GROK_SDK_PACKAGE)) as typeof import("@cursor/sdk");
}

async function createDefaultGrokAgent(config: GrokResolvedAgentConfig): Promise<GrokSdkAgentLike> {
  const { Agent } = await loadGrokSdk();

  const agentOptions: AgentOptions = {
    ...(config.model ? { model: config.model } : {}),
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    ...(config.mode ? { mode: config.mode } : {}),
    ...(config.tools ? { tools: config.tools } : {}),
    ...(config.disallowedTools ? { disallowedTools: config.disallowedTools } : {}),
    local: {
      cwd: config.cwd,
      ...(config.autoReview !== undefined ? { autoReview: config.autoReview } : {}),
    },
  };

  if (config.sessionId) {
    try {
      return (await Agent.resume(config.sessionId, agentOptions)) as unknown as GrokSdkAgentLike;
    } catch {
      return (await Agent.create({
        ...agentOptions,
        agentId: config.sessionId,
      })) as unknown as GrokSdkAgentLike;
    }
  }

  return (await Agent.create(agentOptions)) as unknown as GrokSdkAgentLike;
}

function mapSdkUsage(usage: TokenUsage | undefined): TurnUsage | undefined {
  if (!usage) {
    return undefined;
  }
  const inputTokens = finiteNumber(usage.inputTokens) ?? 0;
  const outputTokens = finiteNumber(usage.outputTokens) ?? 0;
  const cacheReadTokens = finiteNumber(usage.cacheReadTokens) ?? 0;
  const cacheWriteTokens = finiteNumber(usage.cacheWriteTokens) ?? 0;
  const reasoningTokens = Math.min(finiteNumber(usage.reasoningTokens) ?? 0, outputTokens);

  if (
    inputTokens === 0 &&
    outputTokens === 0 &&
    reasoningTokens === 0 &&
    cacheReadTokens === 0 &&
    cacheWriteTokens === 0
  ) {
    return undefined;
  }

  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    reasoning_tokens: reasoningTokens,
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

function stringifyToolResult(result: unknown): string {
  if (result === undefined || result === null) {
    return "";
  }
  if (typeof result === "string") {
    return result;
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
 * Headless Grok Build executor backed by `@cursor/sdk` (the execution harness
 * behind `@grok/agent-sdk` / Grok Build Agent SDK), normalizing `SDKMessage`
 * streams and `onDelta` updates into Spaces `HeadlessSession` turns.
 */
export class GrokHeadlessExecutor implements HeadlessSession {
  readonly agent = "grok";
  readonly threadId: string;

  private readonly config: GrokResolvedAgentConfig;
  private readonly agentFactory: GrokAgentFactory;
  private readonly pendingQueue: QueuedTurn[] = [];

  private sdkAgent: GrokSdkAgentLike | null = null;
  private sessionId: string | undefined;
  private sessionInitEmitted = false;
  private cumulativeUsage: TurnUsage | undefined;
  private activeRun: GrokSdkRunLike | null = null;
  private activeRunning = false;
  private activeAborted = false;
  private activeTurnDone: Promise<void> | null = null;
  private activeCancelReason: string | undefined;
  private pumping = false;
  private stopped = false;

  constructor(options: GrokHeadlessExecutorOptions) {
    this.threadId = options.threadId;
    this.config = buildGrokSdkConfig({
      launch: options.launch,
      sessionId: options.sessionId,
      accessLevel: options.accessLevel,
      model: options.model,
      effort: options.effort,
    });
    this.sessionId = this.config.sessionId;
    this.agentFactory = options.agentFactory ?? createDefaultGrokAgent;
  }

  getSessionId(): string | undefined {
    return this.sdkAgent?.agentId || this.sessionId;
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
        new GrokHeadlessError("session_stopped", "Grok headless session has been stopped"),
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
      queued.reject(new GrokHeadlessError("cancelled", msg, false));
    }

    if (this.activeRun) {
      await Promise.resolve(this.activeRun.cancel()).catch(() => {});
    }
    if (this.activeTurnDone) {
      await this.activeTurnDone.catch(() => {});
    }
  }

  async stopAndFlush(): Promise<{ sessionId?: string; usage?: TurnUsage }> {
    this.stopped = true;
    await this.cancel("session stopped");
    const resolvedSessionId = this.getSessionId();
    if (this.sdkAgent) {
      try {
        this.sdkAgent.close();
      } catch {
        // Ignore close errors during shutdown.
      }
      this.sdkAgent = null;
    }
    return {
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(this.cumulativeUsage ? { usage: { ...this.cumulativeUsage } } : {}),
    };
  }

  private async ensureAgent(): Promise<GrokSdkAgentLike> {
    if (!this.sdkAgent) {
      this.sdkAgent = await this.agentFactory(this.config);
      if (this.sdkAgent.agentId) {
        this.sessionId = this.sdkAgent.agentId;
      }
    }
    return this.sdkAgent;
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

    let failedEventEmitted = false;
    const emitFailedOnce = (code: string, message: string, retryable: boolean): void => {
      if (failedEventEmitted) return;
      failedEventEmitted = true;
      emit({ type: "failed", code, message, retryable });
    };

    let streamedText = "";
    const assistantTexts: string[] = [];
    const emittedToolCallIds = new Set<string>();
    let turnModel: string | undefined;
    let turnUsage: TurnUsage | undefined;

    try {
      const sdkAgent = await this.ensureAgent();

      if (this.activeAborted) {
        const reason = this.activeCancelReason ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new GrokHeadlessError("cancelled", reason, false);
      }

      if (sdkAgent.agentId) {
        this.sessionId = sdkAgent.agentId;
      }
      if (sdkAgent.model?.id) {
        turnModel = sdkAgent.model.id;
      }

      const sendOptions: SendOptions = {
        ...(this.config.model ? { model: this.config.model } : {}),
        ...(this.config.mode ? { mode: this.config.mode } : {}),
        onDelta: ({ update }) => {
          if (this.activeAborted) return;
          if (
            isRecord(update) &&
            update.type === "text-delta" &&
            typeof update.text === "string" &&
            update.text.length > 0
          ) {
            streamedText += update.text;
            emit({ type: "text_delta", text: update.text });
          }
        },
      };

      const run = await sdkAgent.send(prompt, sendOptions);
      this.activeRun = run;

      if (run.agentId) {
        this.sessionId = run.agentId;
      }

      if (!this.sessionInitEmitted && this.sessionId) {
        this.sessionInitEmitted = true;
        emit({
          type: "session_init",
          sessionId: this.sessionId,
          ...(turnModel ? { model: turnModel } : {}),
        });
      }

      for await (const msg of run.stream()) {
        if (this.activeAborted) {
          break;
        }

        if (msg.agent_id) {
          this.sessionId = msg.agent_id;
        }

        switch (msg.type) {
          case "system": {
            if (msg.model?.id) {
              turnModel = msg.model.id;
            }
            if (!this.sessionInitEmitted && this.sessionId) {
              this.sessionInitEmitted = true;
              emit({
                type: "session_init",
                sessionId: this.sessionId,
                ...(turnModel ? { model: turnModel } : {}),
              });
            }
            break;
          }

          case "assistant": {
            if (Array.isArray(msg.message?.content)) {
              for (const block of msg.message.content) {
                if (block.type === "text" && block.text) {
                  assistantTexts.push(block.text);
                } else if (block.type === "tool_use") {
                  if (block.id && emittedToolCallIds.has(block.id)) {
                    continue;
                  }
                  if (block.id) emittedToolCallIds.add(block.id);
                  emit({
                    type: "tool_use",
                    ...(block.id ? { id: block.id } : {}),
                    name: block.name,
                    ...(block.input !== undefined ? { input: block.input } : {}),
                  });
                }
              }
            }
            break;
          }

          case "tool_call": {
            if (msg.status === "running") {
              if (!emittedToolCallIds.has(msg.call_id)) {
                emittedToolCallIds.add(msg.call_id);
                emit({
                  type: "tool_use",
                  id: msg.call_id,
                  name: msg.name,
                  ...(msg.args !== undefined ? { input: msg.args } : {}),
                });
              }
            } else if (msg.status === "completed" || msg.status === "error") {
              const output = stringifyToolResult(msg.result);
              emit({
                type: "tool_result",
                id: msg.call_id,
                ...(output ? { output } : {}),
                isError: msg.status === "error",
              });
            }
            break;
          }

          case "usage": {
            const u = mapSdkUsage(msg.usage);
            if (u) {
              turnUsage = addUsage(turnUsage, u);
            }
            break;
          }

          default:
            break;
        }
      }

      if (this.activeAborted) {
        const reason = this.activeCancelReason ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new GrokHeadlessError("cancelled", reason, false);
      }

      const runResult = await run.wait();

      if (runResult.model?.id) {
        turnModel = runResult.model.id;
      }

      const finalUsage = mapSdkUsage(runResult.usage) ?? turnUsage;
      if (finalUsage) {
        this.cumulativeUsage = addUsage(this.cumulativeUsage, finalUsage);
      }

      if (runResult.status === "cancelled" || this.activeAborted) {
        const reason = this.activeCancelReason ?? runResult.error?.message ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new GrokHeadlessError("cancelled", reason, false);
      }

      if (runResult.status === "error") {
        const code = runResult.error?.code || "grok_error";
        const message = runResult.error?.message || "Grok Agent SDK run failed";
        const retryable = isRetryableMessage(message) || code === "agent_busy";
        emitFailedOnce(code, message, retryable);
        throw new GrokHeadlessError(code, message, retryable);
      }

      const resolvedSessionId = this.getSessionId();
      const rawReply = runResult.result || streamedText || assistantTexts.join("\n");
      const replyPreview = formatReplyPreview(rawReply);

      const turnResult: HeadlessTurnResult = {
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        ...(replyPreview ? { replyPreview } : {}),
        ...(turnModel ? { model: turnModel } : {}),
        ...(finalUsage ? { usage: finalUsage } : {}),
      };
      emit({ type: "completed", ...turnResult });
      return turnResult;
    } catch (err) {
      if (this.activeAborted) {
        const reason = this.activeCancelReason ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new GrokHeadlessError("cancelled", reason, false);
      }
      if (err instanceof GrokHeadlessError) {
        emitFailedOnce(err.code, err.message, err.retryable);
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const retryable = isRetryableMessage(message);
      emitFailedOnce("grok_sdk_error", message, retryable);
      throw new GrokHeadlessError("grok_sdk_error", message, retryable);
    } finally {
      this.activeRun = null;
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
