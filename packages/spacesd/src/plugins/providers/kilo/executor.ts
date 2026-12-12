import type {
  AssistantMessage,
  Config as KiloServerConfig,
  Event as KiloEvent,
  PermissionRuleset,
  Session as KiloSession,
} from "@kilocode/sdk/v2";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

export interface KiloModelRef {
  readonly providerID: string;
  readonly modelID: string;
  readonly variant?: string;
}

/**
 * Minimal structural interface satisfied by `@kilocode/sdk/v2`'s `KiloClient`
 * (allowing deterministic mock clients in unit tests).
 */
export interface KiloSdkClientLike {
  readonly session: {
    create(parameters?: {
      directory?: string;
      agent?: string;
      model?: {
        id: string;
        providerID: string;
        variant?: string;
      };
      permission?: PermissionRuleset;
    }): Promise<{ data?: Pick<KiloSession, "id">; error?: unknown }>;
    get?(parameters: {
      sessionID: string;
      directory?: string;
    }): Promise<{ data?: Pick<KiloSession, "id">; error?: unknown }>;
    promptAsync(parameters: {
      sessionID: string;
      directory?: string;
      model?: {
        providerID: string;
        modelID: string;
      };
      agent?: string;
      variant?: string;
      parts: Array<{ type: "text"; text: string }>;
    }): Promise<{ error?: unknown }>;
    abort?(parameters: {
      sessionID: string;
      directory?: string;
    }): Promise<unknown>;
  };
  readonly event: {
    subscribe(
      parameters?: { directory?: string },
      options?: { signal?: AbortSignal },
    ): Promise<{ stream: AsyncIterable<KiloEvent> }>;
  };
}

/**
 * Minimal structural interface satisfied by `createKilo()` from `@kilocode/sdk/v2`.
 */
export interface KiloSdkInstanceLike {
  readonly client: KiloSdkClientLike;
  readonly server: {
    readonly url: string;
    close(): void;
  };
}

/**
 * Normalized configuration derived from `InteractiveLaunchSpec` and Spaces turn
 * options, consumed by `KiloInstanceFactory` to start a Kilo server + client.
 */
export interface KiloResolvedConfig {
  cwd: string;
  sessionId?: string;
  agent?: string;
  model?: KiloModelRef;
  permission?: PermissionRuleset;
  serverConfig: KiloServerConfig;
  env: Record<string, string | undefined>;
}

/**
 * Factory creating a Kilo SDK server+client instance (defaults to `createKilo()`
 * from `@kilocode/sdk/v2`).
 */
export type KiloInstanceFactory = (
  config: KiloResolvedConfig,
) => KiloSdkInstanceLike | Promise<KiloSdkInstanceLike>;

/**
 * Options for constructing `KiloHeadlessExecutor` backed by `@kilocode/sdk/v2`.
 */
export interface KiloHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  instanceFactory?: KiloInstanceFactory;
}

/**
 * Structured error thrown when a Kilo Code SDK turn fails, cancels, or aborts.
 */
export class KiloHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "KiloHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * Keep the SDK specifier opaque to Bun's AOT `--compile --bytecode` bundler so
 * `@kilocode/sdk/v2` is resolved at runtime instead of being inlined into the
 * CJS bytecode bundle.
 */
const KILO_SDK_V2_PACKAGE = "@kilocode/sdk/v2";
const REPLY_PREVIEW_MAX_LEN = 240;

const READ_ONLY_PERMISSIONS: PermissionRuleset = [
  { permission: "write", pattern: "*", action: "deny" },
  { permission: "edit", pattern: "*", action: "deny" },
  { permission: "bash", pattern: "*", action: "deny" },
];

const AUTO_PERMISSIONS: PermissionRuleset = [
  { permission: "edit", pattern: "*", action: "allow" },
  { permission: "write", pattern: "*", action: "allow" },
];

const FULL_PERMISSIONS: PermissionRuleset = [
  { permission: "*", pattern: "*", action: "allow" },
];

async function loadKiloSdkV2(): Promise<typeof import("@kilocode/sdk/v2")> {
  return (await import(KILO_SDK_V2_PACKAGE)) as typeof import("@kilocode/sdk/v2");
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

function formatKiloModel(providerID?: string, modelID?: string): string | undefined {
  const p = providerID?.trim() || "";
  const m = modelID?.trim() || "";
  if (p && m) return `${p}/${m}`;
  return m || undefined;
}

function parseKiloModelRef(raw?: string, variant?: string): KiloModelRef | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    return {
      providerID: trimmed.slice(0, slash),
      modelID: trimmed.slice(slash + 1),
      ...(variant?.trim() ? { variant: variant.trim() } : {}),
    };
  }
  return undefined;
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
  model?: string;
  agent?: string;
  variant?: string;
  autoApprove?: boolean;
}

function parseLaunchArgvFlags(argv: readonly string[]): ParsedLaunchFlags {
  let model: string | undefined;
  let agent: string | undefined;
  let variant: string | undefined;
  let autoApprove = false;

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
    if ((tok === "--agent" || tok === "--mode") && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) agent = val;
      continue;
    }
    if (tok.startsWith("--agent=") || tok.startsWith("--mode=")) {
      const val = tok.slice(tok.indexOf("=") + 1).trim();
      if (val) agent = val;
      continue;
    }
    if ((tok === "--variant" || tok === "--effort") && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) variant = val;
      continue;
    }
    if (tok.startsWith("--variant=") || tok.startsWith("--effort=")) {
      const val = tok.slice(tok.indexOf("=") + 1).trim();
      if (val) variant = val;
      continue;
    }
    if (tok === "--auto" || tok === "--yolo" || tok === "--auto-approve") {
      autoApprove = true;
    }
  }

  return {
    ...(model ? { model } : {}),
    ...(agent ? { agent } : {}),
    ...(variant ? { variant } : {}),
    ...(autoApprove ? { autoApprove } : {}),
  };
}

/**
 * Translates a `KiloPlugin` `InteractiveLaunchSpec` and Spaces turn options
 * into a `KiloResolvedConfig` for `@kilocode/sdk/v2`.
 */
export function buildKiloSdkConfig(opts: {
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
}): KiloResolvedConfig {
  const parsed = parseLaunchArgvFlags(opts.launch.argv);
  const env = buildSdkEnv(opts.launch);
  const rawModel = opts.model?.trim() || parsed.model;
  const variant = opts.effort?.trim() || parsed.variant;
  const model = parseKiloModelRef(rawModel, variant);

  let permission: PermissionRuleset | undefined;
  switch (opts.accessLevel) {
    case "read-only":
      permission = [...READ_ONLY_PERMISSIONS];
      break;
    case "auto":
      permission = [...AUTO_PERMISSIONS];
      break;
    case "full":
      permission = [...FULL_PERMISSIONS];
      break;
    case "default":
      permission = undefined;
      break;
    default:
      if (parsed.autoApprove) {
        permission = [...FULL_PERMISSIONS];
      }
      break;
  }

  const serverConfig: KiloServerConfig = {
    ...(rawModel ? { model: rawModel } : {}),
    ...(parsed.agent ? { default_agent: parsed.agent } : {}),
  };

  return {
    cwd: opts.launch.cwd,
    ...(opts.sessionId?.trim() ? { sessionId: opts.sessionId.trim() } : {}),
    ...(parsed.agent ? { agent: parsed.agent } : {}),
    ...(model ? { model } : {}),
    ...(permission ? { permission } : {}),
    serverConfig,
    env,
  };
}

function extractUsageFromAssistantMessage(info: AssistantMessage): TurnUsage | undefined {
  const tokens = info.tokens;
  const cost = finiteNumber(info.cost) ?? 0;
  if (!tokens && cost === 0) {
    return undefined;
  }
  return {
    input_tokens: finiteNumber(tokens?.input) ?? 0,
    output_tokens: finiteNumber(tokens?.output) ?? 0,
    reasoning_tokens: finiteNumber(tokens?.reasoning) ?? 0,
    cache_read_tokens: finiteNumber(tokens?.cache?.read) ?? 0,
    cache_write_tokens: finiteNumber(tokens?.cache?.write) ?? 0,
    cost_usd: cost,
    cost_priced: cost > 0,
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

function formatErrorObject(err: unknown): string {
  if (!err) return "Kilo session error";
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  if (isRecord(err)) {
    if (isRecord(err.data) && typeof err.data.message === "string" && err.data.message.trim()) {
      return err.data.message.trim();
    }
    if (typeof err.message === "string" && err.message.trim()) {
      return err.message.trim();
    }
    if (typeof err.name === "string" && err.name.trim()) {
      return err.name.trim();
    }
  }
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function buildReplyPreview(text: string): string | undefined {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.length > REPLY_PREVIEW_MAX_LEN
    ? `${collapsed.slice(0, REPLY_PREVIEW_MAX_LEN - 1)}…`
    : collapsed;
}

function toHeadlessError(err: unknown, aborted: boolean, cancelReason?: string): KiloHeadlessError {
  if (err instanceof KiloHeadlessError) {
    return err;
  }
  const msg = formatErrorObject(err);
  if (aborted || (err instanceof Error && err.name === "AbortError")) {
    return new KiloHeadlessError("cancelled", cancelReason || msg || "Kilo turn cancelled", false);
  }
  return new KiloHeadlessError("sdk_error", msg || "Kilo SDK error", isRetryableMessage(msg));
}

async function defaultKiloInstanceFactory(
  config: KiloResolvedConfig,
): Promise<KiloSdkInstanceLike> {
  const sdk = await loadKiloSdkV2();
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
    return await sdk.createKilo({
      config: config.serverConfig,
    });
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
 * Headless executor backed by `@kilocode/sdk/v2` (`createKilo()`).
 *
 * Lazily boots a Kilo server + `KiloClient`, creates or attaches to a session,
 * subscribes to SSE events (`message.part.delta`, `message.part.updated`,
 * `message.updated`, `permission.asked`, `session.error`, `session.idle`), and
 * tears down cleanly on `cancel()` / `stopAndFlush()`.
 */
export class KiloHeadlessExecutor implements HeadlessSession {
  readonly agent = "kilo";
  readonly threadId: string;

  private readonly launch: InteractiveLaunchSpec;
  private readonly accessLevel?: AccessLevel;
  private readonly model?: string;
  private readonly effort?: string;
  private readonly instanceFactory: KiloInstanceFactory;
  private readonly pendingQueue: QueuedTurn[] = [];

  private currentSessionId?: string;
  private resolvedConfig: KiloResolvedConfig | null = null;
  private instance: KiloSdkInstanceLike | null = null;
  private emittedSessionInit = false;
  private cumulativeUsage: TurnUsage | undefined;
  private activeAbortController: AbortController | null = null;
  private activeTurnDone: Promise<void> | null = null;
  private activeCancelReason: string | undefined;
  private pumping = false;
  private stopped = false;

  constructor(opts: KiloHeadlessExecutorOptions) {
    this.threadId = opts.threadId;
    this.launch = opts.launch;
    this.currentSessionId = opts.sessionId?.trim() || undefined;
    this.accessLevel = opts.accessLevel;
    this.model = opts.model;
    this.effort = opts.effort;
    this.instanceFactory = opts.instanceFactory ?? defaultKiloInstanceFactory;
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
        new KiloHeadlessError("session_stopped", "Kilo headless session has been stopped", false),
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
      queued.reject(new KiloHeadlessError("cancelled", msg, false));
    }

    if (this.instance && this.currentSessionId && this.activeAbortController) {
      await Promise.resolve(
        this.instance.client.session.abort?.({
          sessionID: this.currentSessionId,
          directory: this.launch.cwd,
        }),
      ).catch(() => {});
    }
    if (this.activeAbortController && !this.activeAbortController.signal.aborted) {
      this.activeAbortController.abort(new KiloHeadlessError("cancelled", msg, false));
    }
    if (this.activeTurnDone) {
      await this.activeTurnDone.catch(() => {});
    }
  }

  async stopAndFlush(): Promise<{ sessionId?: string; usage?: TurnUsage }> {
    this.stopped = true;
    await this.cancel("session stopped");

    const instance = this.instance;
    this.instance = null;
    if (instance) {
      try {
        instance.server.close();
      } catch {
        // Ignore server teardown errors.
      }
    }

    return {
      ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}),
      ...(this.cumulativeUsage ? { usage: { ...this.cumulativeUsage } } : {}),
    };
  }

  private async ensureSession(): Promise<{
    instance: KiloSdkInstanceLike;
    sessionId: string;
    config: KiloResolvedConfig;
  }> {
    if (!this.resolvedConfig) {
      this.resolvedConfig = buildKiloSdkConfig({
        launch: this.launch,
        sessionId: this.currentSessionId,
        accessLevel: this.accessLevel,
        model: this.model,
        effort: this.effort,
      });
    }
    const config = this.resolvedConfig;

    if (!this.instance) {
      this.instance = await this.instanceFactory(config);
    }

    if (this.currentSessionId) {
      if (this.instance.client.session.get) {
        const res = await this.instance.client.session.get({
          sessionID: this.currentSessionId,
          directory: config.cwd,
        });
        if (res.data?.id) {
          this.currentSessionId = res.data.id;
        }
      }
      return { instance: this.instance, sessionId: this.currentSessionId, config };
    }

    const created = await this.instance.client.session.create({
      directory: config.cwd,
      ...(config.agent ? { agent: config.agent } : {}),
      ...(config.model
        ? {
            model: {
              id: config.model.modelID,
              providerID: config.model.providerID,
              ...(config.model.variant ? { variant: config.model.variant } : {}),
            },
          }
        : {}),
      ...(config.permission ? { permission: config.permission } : {}),
    });
    if (created.error || !created.data?.id) {
      throw new KiloHeadlessError(
        "session_create_failed",
        formatErrorObject(created.error ?? "Failed to create Kilo session"),
        false,
      );
    }
    this.currentSessionId = created.data.id;
    return { instance: this.instance, sessionId: this.currentSessionId, config };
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
      throw new KiloHeadlessError(
        "session_stopped",
        "Kilo headless session was stopped before turn started",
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
    let fallbackText = "";
    let observedModel = this.model;
    let turnUsage: TurnUsage | undefined;
    const messageUsageById = new Map<string, TurnUsage>();
    const seenToolStarts = new Set<string>();
    const seenToolEnds = new Set<string>();

    try {
      const { instance, sessionId, config } = await this.ensureSession();

      if (!this.emittedSessionInit) {
        this.emittedSessionInit = true;
        emit({
          type: "session_init",
          sessionId,
          ...(observedModel ? { model: observedModel } : {}),
        });
      }

      const sub = await instance.client.event.subscribe(
        { directory: config.cwd },
        { signal: abortController.signal },
      );

      const promptRes = await instance.client.session.promptAsync({
        sessionID: sessionId,
        directory: config.cwd,
        ...(config.model
          ? {
              model: {
                providerID: config.model.providerID,
                modelID: config.model.modelID,
              },
            }
          : {}),
        ...(config.agent ? { agent: config.agent } : {}),
        ...(config.model?.variant ? { variant: config.model.variant } : {}),
        parts: [{ type: "text", text: prompt }],
      });
      if (promptRes?.error) {
        throw new KiloHeadlessError(
          "prompt_failed",
          formatErrorObject(promptRes.error),
          isRetryableMessage(formatErrorObject(promptRes.error)),
        );
      }

      for await (const event of sub.stream) {
        const props = event.properties as Record<string, unknown> | undefined;
        const eventSessionId = typeof props?.sessionID === "string" ? props.sessionID : undefined;
        if (eventSessionId && eventSessionId !== sessionId) {
          continue;
        }

        if (event.type === "message.part.delta") {
          const field = event.properties.field;
          const delta = event.properties.delta;
          if (field === "text" && typeof delta === "string" && delta.length > 0) {
            streamedText += delta;
            emit({ type: "text_delta", text: delta });
          }
          continue;
        }

        if (event.type === "message.part.updated") {
          const part = event.properties.part;
          if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
            fallbackText = part.text;
          } else if (part.type === "tool") {
            const callId = part.callID || part.id;
            if (part.state.status === "pending" || part.state.status === "running") {
              if (!seenToolStarts.has(callId)) {
                seenToolStarts.add(callId);
                emit({
                  type: "tool_use",
                  id: callId,
                  name: part.tool || "tool",
                  input: part.state.input,
                });
              }
            } else if (part.state.status === "completed") {
              if (!seenToolStarts.has(callId)) {
                seenToolStarts.add(callId);
                emit({
                  type: "tool_use",
                  id: callId,
                  name: part.tool || "tool",
                  input: part.state.input,
                });
              }
              if (!seenToolEnds.has(callId)) {
                seenToolEnds.add(callId);
                emit({
                  type: "tool_result",
                  id: callId,
                  output: part.state.output,
                  isError: false,
                });
              }
            } else if (part.state.status === "error") {
              if (!seenToolStarts.has(callId)) {
                seenToolStarts.add(callId);
                emit({
                  type: "tool_use",
                  id: callId,
                  name: part.tool || "tool",
                  input: part.state.input,
                });
              }
              if (!seenToolEnds.has(callId)) {
                seenToolEnds.add(callId);
                emit({
                  type: "tool_result",
                  id: callId,
                  output: part.state.error,
                  isError: true,
                });
              }
            }
          }
          continue;
        }

        if (event.type === "message.updated") {
          const info = event.properties.info;
          if (info.role === "assistant") {
            const m = formatKiloModel(info.providerID, info.modelID);
            if (m) observedModel = m;
            const msgUsage = extractUsageFromAssistantMessage(info);
            if (msgUsage) {
              messageUsageById.set(info.id, msgUsage);
            }
            if (info.error) {
              const msg = formatErrorObject(info.error);
              const retryable = isRetryableMessage(msg);
              emit({ type: "failed", code: "assistant_error", message: msg, retryable });
              throw new KiloHeadlessError("assistant_error", msg, retryable);
            }
          }
          continue;
        }

        if (event.type === "permission.asked") {
          emit({
            type: "permission_request",
            id: event.properties.id,
            tool: event.properties.permission,
            description: event.properties.patterns.join(", "),
          });
          continue;
        }

        if (event.type === "session.error") {
          const msg = formatErrorObject(event.properties.error);
          const retryable = isRetryableMessage(msg);
          emit({ type: "failed", code: "session_error", message: msg, retryable });
          throw new KiloHeadlessError("session_error", msg, retryable);
        }

        if (event.type === "session.idle") {
          break;
        }
      }

      if (abortController.signal.aborted) {
        const err = new KiloHeadlessError(
          "cancelled",
          this.activeCancelReason || "Kilo turn cancelled",
          false,
        );
        emit({ type: "failed", code: err.code, message: err.message, retryable: err.retryable });
        throw err;
      }

      for (const u of messageUsageById.values()) {
        turnUsage = addUsage(turnUsage, u);
      }
      if (turnUsage) {
        this.cumulativeUsage = addUsage(this.cumulativeUsage, turnUsage);
      }

      const finalText = streamedText || fallbackText;
      if (!streamedText && finalText) {
        emit({ type: "text_delta", text: finalText });
      }
      const replyPreview = buildReplyPreview(finalText);

      emit({
        type: "completed",
        sessionId,
        ...(replyPreview ? { replyPreview } : {}),
        ...(observedModel ? { model: observedModel } : {}),
        ...(turnUsage ? { usage: turnUsage } : {}),
      });

      return {
        sessionId,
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
      if (!(err instanceof KiloHeadlessError)) {
        emit({
          type: "failed",
          code: normalized.code,
          message: normalized.message,
          retryable: normalized.retryable,
        });
      }
      throw normalized;
    } finally {
      if (this.activeAbortController === abortController) {
        this.activeAbortController = null;
      }
    }
  }
}
