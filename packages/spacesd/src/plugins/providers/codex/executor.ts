import { spawn, type ChildProcess } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

export type CodexApprovalPolicy = "never" | "on-request" | "on-failure" | "untrusted";
export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";
export type CodexReasoningEffort =
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra"
  | "persistent";

export type CodexSandboxPolicy =
  | { readonly type: "readOnly" }
  | { readonly type: "workspaceWrite" }
  | { readonly type: "dangerFullAccess" };

export interface CodexAppServerLaunchConfig {
  readonly binaryPath: string;
  readonly args: string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly configOverrides: string[];
}

export interface CodexThreadRuntimeOptions {
  readonly cwd: string;
  readonly model?: string;
  readonly effort?: CodexReasoningEffort;
  readonly approvalPolicy?: CodexApprovalPolicy;
  readonly sandbox?: CodexSandboxMode;
  readonly sandboxPolicy?: CodexSandboxPolicy;
}

export interface CodexJsonRpcNotification {
  readonly method: string;
  readonly params?: unknown;
}

export interface CodexJsonRpcServerRequest {
  readonly id: number | string;
  readonly method: string;
  readonly params?: unknown;
}

export type CodexApprovalHandler = (
  request: CodexJsonRpcServerRequest,
) => unknown | Promise<unknown>;

/**
 * Minimal structural interface for a JSON-RPC 2.0 client connected to
 * `codex app-server` over stdio (allowing deterministic mocks in unit tests).
 */
export interface CodexAppServerClientLike {
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
  notify(method: string, params?: unknown): void;
  respond(id: number | string, result: unknown): void;
  respondError(id: number | string, code: number, message: string): void;
  onNotification(listener: (notification: CodexJsonRpcNotification) => void): () => void;
  onServerRequest(listener: (request: CodexJsonRpcServerRequest) => void): () => void;
  onClose(listener: (error: Error) => void): () => void;
  close(): Promise<void>;
}

/**
 * Factory creating a `codex app-server` JSON-RPC client (defaults to spawning
 * `<binary> app-server` over stdio).
 */
export type CodexAppServerClientFactory = (
  config: CodexAppServerLaunchConfig,
) => CodexAppServerClientLike | Promise<CodexAppServerClientLike>;

/**
 * Options for constructing `CodexHeadlessExecutor` backed by JSON-RPC over
 * `codex app-server`.
 */
export interface CodexHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  onApprovalRequest?: CodexApprovalHandler;
  clientFactory?: CodexAppServerClientFactory;
}

/**
 * Structured error thrown when a `codex app-server` turn fails, cancels, or aborts.
 */
export class CodexHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "CodexHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

const VALID_REASONING_EFFORTS = new Set<CodexReasoningEffort>([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
]);

const CODEX_CLIENT_NAME = "spacesd";
const CODEX_CLIENT_VERSION = "1.0.0";
const CODEX_STOP_GRACE_MS = 3_000;
const STDERR_TAIL_LIMIT = 4_096;
const REPLY_PREVIEW_MAX_LEN = 240;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRetryableMessage(message: string): boolean {
  return /rate.?limit|429|overloaded|temporarily|timeout|unavailable|529|503|capacity/i.test(
    message,
  );
}

function expandTildePath(raw: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/")) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

function extractConfigOverrides(argv: readonly string[]): string[] {
  const overrides: string[] = [];
  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if ((tok === "-c" || tok === "--config") && i + 1 < argv.length) {
      overrides.push(argv[i + 1]!);
      i += 1;
    } else if (tok.startsWith("--config=")) {
      overrides.push(tok.slice("--config=".length));
    }
  }
  return overrides;
}

function buildProcessEnv(launch: InteractiveLaunchSpec): Record<string, string> {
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
  // Codex rejects a literal `~` in CODEX_HOME; expand it explicitly.
  if (out.CODEX_HOME) {
    out.CODEX_HOME = expandTildePath(out.CODEX_HOME);
  }
  return out;
}

/**
 * Translates a `CodexPlugin` `InteractiveLaunchSpec` into spawn arguments and
 * environment for `codex app-server`.
 */
export function buildCodexAppServerLaunchConfig(
  launch: InteractiveLaunchSpec,
): CodexAppServerLaunchConfig {
  const binaryPath = launch.argv[0]?.trim() || "codex";
  const configOverrides = extractConfigOverrides(launch.argv);
  const env = buildProcessEnv(launch);
  const args: string[] = [];
  for (const override of configOverrides) {
    args.push("-c", override);
  }
  args.push("app-server");

  return {
    binaryPath,
    args,
    cwd: launch.cwd,
    env,
    configOverrides,
  };
}

/**
 * Translates Spaces `AccessLevel`, `cwd`, `model`, and `effort` into
 * `codex app-server` `thread/start` + `turn/start` options.
 */
export function buildCodexThreadOptions(opts: {
  cwd: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
}): CodexThreadRuntimeOptions {
  let sandbox: CodexSandboxMode | undefined;
  let sandboxPolicy: CodexSandboxPolicy | undefined;
  let approvalPolicy: CodexApprovalPolicy | undefined;

  switch (opts.accessLevel) {
    case "read-only":
      sandbox = "read-only";
      sandboxPolicy = { type: "readOnly" };
      approvalPolicy = "on-request";
      break;
    case "auto":
      sandbox = "workspace-write";
      sandboxPolicy = { type: "workspaceWrite" };
      approvalPolicy = "on-request";
      break;
    case "full":
      sandbox = "danger-full-access";
      sandboxPolicy = { type: "dangerFullAccess" };
      approvalPolicy = "never";
      break;
    default:
      break;
  }

  const normalizedEffort = opts.effort?.trim().toLowerCase() as CodexReasoningEffort | undefined;
  const effort =
    normalizedEffort && VALID_REASONING_EFFORTS.has(normalizedEffort)
      ? normalizedEffort
      : undefined;

  return {
    cwd: opts.cwd,
    ...(opts.model?.trim() ? { model: opts.model.trim() } : {}),
    ...(effort ? { effort } : {}),
    ...(approvalPolicy ? { approvalPolicy } : {}),
    ...(sandbox ? { sandbox } : {}),
    ...(sandboxPolicy ? { sandboxPolicy } : {}),
  };
}

function formatReplyPreview(raw: string): string | undefined {
  const collapsed = raw.trim().replace(/\s+/g, " ");
  if (!collapsed) return undefined;
  if (collapsed.length <= REPLY_PREVIEW_MAX_LEN) return collapsed;
  return `${collapsed.slice(0, REPLY_PREVIEW_MAX_LEN - 1)}…`;
}

function summarizeValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function mapTokenUsageNotification(raw: unknown): TurnUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const tokenUsage = isRecord(raw.tokenUsage) ? raw.tokenUsage : raw;
  const last = isRecord(tokenUsage.last) ? tokenUsage.last : tokenUsage;

  const input = finiteNumber(last.inputTokens);
  const output = finiteNumber(last.outputTokens);
  const reasoning = finiteNumber(last.reasoningOutputTokens);
  const cached = finiteNumber(last.cachedInputTokens);

  if (
    input === undefined &&
    output === undefined &&
    reasoning === undefined &&
    cached === undefined
  ) {
    return undefined;
  }

  return {
    input_tokens: Math.max(0, input ?? 0),
    output_tokens: Math.max(0, output ?? 0),
    reasoning_tokens: Math.max(0, reasoning ?? 0),
    cache_read_tokens: Math.max(0, cached ?? 0),
    cache_write_tokens: 0,
    cost_usd: 0,
    cost_priced: false,
  };
}

function addUsage(base: TurnUsage | undefined, delta: TurnUsage): TurnUsage {
  if (!base) return { ...delta };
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

function mapStartedToolItem(item: Record<string, unknown>): {
  id: string;
  name: string;
  input?: unknown;
} | null {
  const id = typeof item.id === "string" && item.id ? item.id : undefined;
  const type = typeof item.type === "string" ? item.type : "";
  if (!id) return null;

  switch (type) {
    case "commandExecution":
    case "command_execution":
      return {
        id,
        name: "command_execution",
        input: { command: item.command, ...(item.cwd ? { cwd: item.cwd } : {}) },
      };
    case "fileChange":
    case "file_change":
      return {
        id,
        name: "file_change",
        input: { changes: item.changes },
      };
    case "mcpToolCall":
    case "mcp_tool_call": {
      const server = typeof item.server === "string" ? item.server : "";
      const tool = typeof item.tool === "string" ? item.tool : "mcp_tool";
      return {
        id,
        name: server ? `${server}:${tool}` : tool,
        input: item.arguments,
      };
    }
    case "dynamicToolCall":
    case "dynamic_tool_call":
      return {
        id,
        name: typeof item.tool === "string" && item.tool ? item.tool : "tool",
        input: item.arguments,
      };
    case "webSearch":
    case "web_search":
      return {
        id,
        name: "web_search",
        input: { query: item.query },
      };
    default:
      return null;
  }
}

function mapCompletedToolItem(item: Record<string, unknown>): {
  id: string;
  output: string;
  isError: boolean;
} | null {
  const id = typeof item.id === "string" && item.id ? item.id : undefined;
  const type = typeof item.type === "string" ? item.type : "";
  if (!id) return null;

  const status = typeof item.status === "string" ? item.status : "";
  switch (type) {
    case "commandExecution":
    case "command_execution": {
      const output =
        typeof item.aggregatedOutput === "string"
          ? item.aggregatedOutput
          : typeof item.aggregated_output === "string"
            ? item.aggregated_output
            : "";
      const exitCode = finiteNumber(item.exitCode ?? item.exit_code);
      const isError =
        status === "failed" ||
        status === "declined" ||
        (exitCode !== undefined && exitCode !== 0);
      return { id, output, isError };
    }
    case "fileChange":
    case "file_change": {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const summary = changes
        .map((c) => {
          if (!isRecord(c)) return "";
          const kind = typeof c.kind === "string" ? c.kind : isRecord(c.kind) ? String(c.kind.type ?? "update") : "update";
          const filePath = typeof c.path === "string" ? c.path : "";
          return filePath ? `${kind} ${filePath}` : "";
        })
        .filter(Boolean)
        .join("\n");
      return { id, output: summary, isError: status === "failed" || status === "declined" };
    }
    case "mcpToolCall":
    case "mcp_tool_call":
    case "dynamicToolCall":
    case "dynamic_tool_call": {
      const errObj = item.error;
      const errMsg = isRecord(errObj) && typeof errObj.message === "string"
        ? errObj.message
        : typeof errObj === "string"
          ? errObj
          : undefined;
      const isError = status === "failed" || Boolean(errMsg);
      return {
        id,
        output: errMsg ?? summarizeValue(item.result ?? item.contentItems),
        isError,
      };
    }
    case "webSearch":
    case "web_search":
      return {
        id,
        output: typeof item.query === "string" ? item.query : "",
        isError: status === "failed",
      };
    default:
      return null;
  }
}

/**
 * Lightweight newline-delimited JSON-RPC 2.0 client over `codex app-server` stdio.
 */
export class StdioCodexAppServerClient implements CodexAppServerClientLike {
  private readonly child: ChildProcess;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly notificationListeners = new Set<(n: CodexJsonRpcNotification) => void>();
  private readonly serverRequestListeners = new Set<(r: CodexJsonRpcServerRequest) => void>();
  private readonly closeListeners = new Set<(error: Error) => void>();

  private nextId = 1;
  private stdoutRemainder = "";
  private stderrTail = "";
  private closed = false;

  constructor(config: CodexAppServerLaunchConfig) {
    this.child = spawn(config.binaryPath, config.args, {
      cwd: config.cwd,
      env: config.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stdout?.setEncoding("utf8");
    this.child.stdout?.on("data", (chunk: string) => this.handleStdoutChunk(chunk));

    this.child.stderr?.setEncoding("utf8");
    this.child.stderr?.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
    });

    this.child.once("error", (err) => {
      this.handleTermination(
        new CodexHeadlessError(
          "process_error",
          `Codex app-server failed to start: ${err.message}`,
          false,
        ),
      );
    });

    this.child.once("exit", (code, signal) => {
      const detail = this.stderrTail.trim();
      const suffix = detail ? `: ${detail}` : "";
      this.handleTermination(
        new CodexHeadlessError(
          "process_exited",
          `Codex app-server exited (code=${code ?? "null"}, signal=${signal ?? "null"})${suffix}`,
          false,
        ),
      );
    });
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.closed) {
      return Promise.reject(
        new CodexHeadlessError("client_closed", `Codex app-server is closed (${method})`, false),
      );
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.writeFrame({
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    this.writeFrame({
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  respond(id: number | string, result: unknown): void {
    if (this.closed) return;
    this.writeFrame({ id, result });
  }

  respondError(id: number | string, code: number, message: string): void {
    if (this.closed) return;
    this.writeFrame({ id, error: { code, message } });
  }

  onNotification(listener: (notification: CodexJsonRpcNotification) => void): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  onServerRequest(listener: (request: CodexJsonRpcServerRequest) => void): () => void {
    this.serverRequestListeners.add(listener);
    return () => {
      this.serverRequestListeners.delete(listener);
    };
  }

  onClose(listener: (error: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.child.stdin?.end();
    } catch {
      // Ignore stdin close errors.
    }
    if (this.child.exitCode === null && this.child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            this.child.kill("SIGKILL");
          } catch {
            // Ignore already exited child.
          }
          resolve();
        }, CODEX_STOP_GRACE_MS);
        timer.unref?.();

        this.child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          this.child.kill("SIGTERM");
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
    this.handleTermination(
      new CodexHeadlessError("client_closed", "Codex app-server closed", false),
    );
  }

  private writeFrame(frame: unknown): void {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      return;
    }
    stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private handleStdoutChunk(chunk: string): void {
    this.stdoutRemainder += chunk;
    const lines = this.stdoutRemainder.split("\n");
    this.stdoutRemainder = lines.pop() ?? "";

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(msg)) continue;

      const hasMethod = typeof msg.method === "string";
      const hasId = typeof msg.id === "number" || typeof msg.id === "string";

      if (hasMethod && hasId) {
        const req: CodexJsonRpcServerRequest = {
          id: msg.id as number | string,
          method: msg.method as string,
          ...(msg.params !== undefined ? { params: msg.params } : {}),
        };
        for (const listener of this.serverRequestListeners) {
          listener(req);
        }
      } else if (hasMethod) {
        const notif: CodexJsonRpcNotification = {
          method: msg.method as string,
          ...(msg.params !== undefined ? { params: msg.params } : {}),
        };
        for (const listener of this.notificationListeners) {
          listener(notif);
        }
      } else if (hasId && typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) continue;
        this.pending.delete(msg.id);
        if ("error" in msg && msg.error !== undefined) {
          const errObj = isRecord(msg.error) ? msg.error : {};
          const code =
            typeof errObj.code === "number" || typeof errObj.code === "string"
              ? String(errObj.code)
              : "rpc_error";
          const message =
            typeof errObj.message === "string" && errObj.message.trim()
              ? errObj.message.trim()
              : "Codex app-server JSON-RPC error";
          entry.reject(new CodexHeadlessError(code, message, isRetryableMessage(message)));
        } else {
          entry.resolve(msg.result);
        }
      }
    }
  }

  private handleTermination(error: Error): void {
    this.closed = true;
    for (const [, entry] of this.pending) {
      entry.reject(error);
    }
    this.pending.clear();
    for (const listener of this.closeListeners) {
      listener(error);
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
 * Headless Codex executor backed by JSON-RPC 2.0 over `codex app-server` stdio
 * (`initialize` → `thread/start` or `thread/resume` → `turn/start` / `turn/interrupt`),
 * normalizing `item/*`, `thread/tokenUsage/updated`, and `turn/completed` notifications
 * into Spaces `HeadlessSession` turns.
 */
export class CodexHeadlessExecutor implements HeadlessSession {
  readonly agent = "codex";
  readonly threadId: string;

  private readonly launchConfig: CodexAppServerLaunchConfig;
  private readonly threadOptions: CodexThreadRuntimeOptions;
  private readonly onApprovalRequest?: CodexApprovalHandler;
  private readonly clientFactory: CodexAppServerClientFactory;
  private readonly pendingQueue: QueuedTurn[] = [];

  private client: CodexAppServerClientLike | null = null;
  private initialized = false;
  private sessionId: string | undefined;
  private threadReady = false;
  private sessionInitEmitted = false;
  private cumulativeUsage: TurnUsage | undefined;
  private activeAbort: AbortController | null = null;
  private activeNativeTurnId: string | null = null;
  private activeTurnDone: Promise<void> | null = null;
  private activeCancelReason: string | undefined;
  private pumping = false;
  private stopped = false;

  constructor(options: CodexHeadlessExecutorOptions) {
    this.threadId = options.threadId;
    this.launchConfig = buildCodexAppServerLaunchConfig(options.launch);
    this.threadOptions = buildCodexThreadOptions({
      cwd: options.launch.cwd,
      accessLevel: options.accessLevel,
      model: options.model,
      effort: options.effort,
    });
    this.sessionId = options.sessionId?.trim() || undefined;
    this.onApprovalRequest = options.onApprovalRequest;
    this.clientFactory =
      options.clientFactory ?? ((cfg) => new StdioCodexAppServerClient(cfg));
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
        new CodexHeadlessError("session_stopped", "Codex headless session has been stopped", false),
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
      queued.reject(new CodexHeadlessError("cancelled", msg, false));
    }

    const wasRunning = this.activeAbort !== null;
    if (this.activeAbort && !this.activeAbort.signal.aborted) {
      this.activeAbort.abort(new CodexHeadlessError("cancelled", msg, false));
    }
    if (wasRunning && this.client && this.sessionId && this.activeNativeTurnId) {
      await this.client
        .request("turn/interrupt", {
          threadId: this.sessionId,
          turnId: this.activeNativeTurnId,
        })
        .catch(() => {});
    }
    if (this.activeTurnDone) {
      await this.activeTurnDone.catch(() => {});
    }
  }

  async stopAndFlush(): Promise<{ sessionId?: string; usage?: TurnUsage }> {
    this.stopped = true;
    await this.cancel("session stopped");

    const client = this.client;
    this.client = null;
    this.initialized = false;
    this.threadReady = false;
    if (client) {
      await client.close().catch(() => {});
    }

    return {
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      ...(this.cumulativeUsage ? { usage: { ...this.cumulativeUsage } } : {}),
    };
  }

  private async ensureThread(): Promise<{
    client: CodexAppServerClientLike;
    nativeThreadId: string;
  }> {
    if (!this.client) {
      this.client = await this.clientFactory(this.launchConfig);
      this.initialized = false;
      this.threadReady = false;
    }

    if (!this.initialized) {
      try {
        await this.client.request("initialize", {
          clientInfo: {
            name: CODEX_CLIENT_NAME,
            title: CODEX_CLIENT_NAME,
            version: CODEX_CLIENT_VERSION,
          },
          capabilities: {
            experimentalApi: true,
          },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/Already initialized/i.test(msg)) {
          throw err;
        }
      }
      this.client.notify("initialized");
      this.initialized = true;
    }

    if (!this.threadReady) {
      const runtimeParams = {
        cwd: this.threadOptions.cwd,
        ...(this.threadOptions.model ? { model: this.threadOptions.model } : {}),
        ...(this.threadOptions.approvalPolicy
          ? { approvalPolicy: this.threadOptions.approvalPolicy }
          : {}),
        ...(this.threadOptions.sandbox ? { sandbox: this.threadOptions.sandbox } : {}),
      };

      let resolvedThreadId: string | undefined;

      if (this.sessionId) {
        try {
          const resumed = await this.client.request<{ thread?: { id?: string } }>("thread/resume", {
            threadId: this.sessionId,
            excludeTurns: true,
            ...runtimeParams,
          });
          if (resumed?.thread?.id?.trim()) {
            resolvedThreadId = resumed.thread.id.trim();
          } else {
            resolvedThreadId = this.sessionId;
          }
        } catch {
          resolvedThreadId = undefined;
        }
      }

      if (!resolvedThreadId) {
        const started = await this.client.request<{ thread?: { id?: string } }>(
          "thread/start",
          runtimeParams,
        );
        resolvedThreadId = started?.thread?.id?.trim();
      }

      if (!resolvedThreadId) {
        throw new CodexHeadlessError(
          "thread_start_failed",
          "Codex app-server did not return a thread id",
          false,
        );
      }

      this.sessionId = resolvedThreadId;
      this.threadReady = true;
    }

    return { client: this.client, nativeThreadId: this.sessionId! };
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
          const result = await this.executeSingleTurn(next.prompt, next.onEvent);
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

  private async executeSingleTurn(
    prompt: string,
    onEvent?: (event: HeadlessTurnEvent) => void,
  ): Promise<HeadlessTurnResult> {
    const emit = (ev: HeadlessTurnEvent): void => {
      if (!onEvent) return;
      try {
        onEvent(ev);
      } catch {
        // Isolate listener exceptions from RPC stream processing.
      }
    };

    const abortController = new AbortController();
    this.activeAbort = abortController;
    this.activeNativeTurnId = null;
    this.activeCancelReason = undefined;

    let failedEmitted = false;
    const emitFailedOnce = (code: string, message: string, retryable: boolean): void => {
      if (failedEmitted) return;
      failedEmitted = true;
      emit({ type: "failed", code, message, retryable });
    };

    let streamedText = "";
    let fallbackText = "";
    let turnUsage: TurnUsage | undefined;
    const seenToolStarts = new Set<string>();
    const seenToolEnds = new Set<string>();

    let unsubNotif: (() => void) | undefined;
    let unsubReq: (() => void) | undefined;
    let unsubClose: (() => void) | undefined;

    try {
      const { client, nativeThreadId } = await this.ensureThread();

      if (!this.sessionInitEmitted) {
        this.sessionInitEmitted = true;
        emit({
          type: "session_init",
          sessionId: nativeThreadId,
          ...(this.threadOptions.model ? { model: this.threadOptions.model } : {}),
        });
      }

      let settled = false;
      let resolveTurn!: (res: {
        status: string;
        errorMessage?: string;
        errorCode?: string;
      }) => void;
      let rejectTurn!: (err: Error) => void;

      const turnCompletedPromise = new Promise<{
        status: string;
        errorMessage?: string;
        errorCode?: string;
      }>((resolve, reject) => {
        resolveTurn = (val) => {
          if (settled) return;
          settled = true;
          resolve(val);
        };
        rejectTurn = (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
      });

      const onAbort = () => {
        rejectTurn(
          new CodexHeadlessError(
            "cancelled",
            this.activeCancelReason || "Codex turn cancelled",
            false,
          ),
        );
      };
      abortController.signal.addEventListener("abort", onAbort, { once: true });

      unsubClose = client.onClose((err) => {
        rejectTurn(err);
      });

      unsubReq = client.onServerRequest((req) => {
        const params = isRecord(req.params) ? req.params : {};
        const reqThreadId = typeof params.threadId === "string" ? params.threadId : undefined;
        if (reqThreadId && reqThreadId !== nativeThreadId) {
          return;
        }

        if (
          req.method === "item/commandExecution/requestApproval" ||
          req.method === "item/fileChange/requestApproval" ||
          req.method === "item/permissions/requestApproval"
        ) {
          const tool =
            req.method === "item/commandExecution/requestApproval"
              ? "command_execution"
              : req.method === "item/fileChange/requestApproval"
                ? "file_change"
                : "permissions";
          const description =
            typeof params.reason === "string"
              ? params.reason
              : typeof params.command === "string"
                ? params.command
                : summarizeValue(params);
          emit({
            type: "permission_request",
            id: String(req.id),
            tool,
            description,
          });
          void Promise.resolve(
            this.onApprovalRequest ? this.onApprovalRequest(req) : { decision: "decline" },
          )
            .then((decision) => client.respond(req.id, decision))
            .catch((err) =>
              client.respondError(
                req.id,
                -32000,
                err instanceof Error ? err.message : String(err),
              ),
            );
          return;
        }

        client.respondError(req.id, -32601, `Unsupported server request: ${req.method}`);
      });

      unsubNotif = client.onNotification((notif) => {
        const params = isRecord(notif.params) ? notif.params : {};
        const notifThreadId = typeof params.threadId === "string" ? params.threadId : undefined;
        if (notifThreadId && notifThreadId !== nativeThreadId) {
          return;
        }

        switch (notif.method) {
          case "turn/started": {
            const turn = isRecord(params.turn) ? params.turn : undefined;
            if (typeof turn?.id === "string" && turn.id) {
              this.activeNativeTurnId = turn.id;
            }
            return;
          }

          case "item/agentMessage/delta": {
            const delta = typeof params.delta === "string" ? params.delta : "";
            if (delta.length > 0) {
              streamedText += delta;
              emit({ type: "text_delta", text: delta });
            }
            return;
          }

          case "item/started": {
            const item = isRecord(params.item) ? params.item : undefined;
            if (!item) return;
            const mapped = mapStartedToolItem(item);
            if (mapped && !seenToolStarts.has(mapped.id)) {
              seenToolStarts.add(mapped.id);
              emit({
                type: "tool_use",
                id: mapped.id,
                name: mapped.name,
                ...(mapped.input !== undefined ? { input: mapped.input } : {}),
              });
            }
            return;
          }

          case "item/completed": {
            const item = isRecord(params.item) ? params.item : undefined;
            if (!item) return;
            if (item.type === "agentMessage" || item.type === "agent_message") {
              if (typeof item.text === "string" && item.text.length > 0) {
                fallbackText = item.text;
              }
              return;
            }
            const started = mapStartedToolItem(item);
            if (started && !seenToolStarts.has(started.id)) {
              seenToolStarts.add(started.id);
              emit({
                type: "tool_use",
                id: started.id,
                name: started.name,
                ...(started.input !== undefined ? { input: started.input } : {}),
              });
            }
            const completed = mapCompletedToolItem(item);
            if (completed && !seenToolEnds.has(completed.id)) {
              seenToolEnds.add(completed.id);
              emit({
                type: "tool_result",
                id: completed.id,
                output: completed.output,
                isError: completed.isError,
              });
            }
            return;
          }

          case "thread/tokenUsage/updated": {
            const usage = mapTokenUsageNotification(params);
            if (usage) {
              turnUsage = usage;
            }
            return;
          }

          case "turn/completed": {
            const turn = isRecord(params.turn) ? params.turn : {};
            const turnId = typeof turn.id === "string" ? turn.id : undefined;
            if (this.activeNativeTurnId && turnId && turnId !== this.activeNativeTurnId) {
              return;
            }
            const status = typeof turn.status === "string" ? turn.status : "completed";
            const errObj = isRecord(turn.error) ? turn.error : undefined;
            const errorMessage =
              typeof errObj?.message === "string" ? errObj.message : undefined;
            const errorCode =
              typeof errObj?.codexErrorInfo === "string" ? errObj.codexErrorInfo : undefined;
            resolveTurn({ status, errorMessage, errorCode });
            return;
          }

          default:
            return;
        }
      });

      const startResponse = await client.request<{ turn?: { id?: string } }>("turn/start", {
        threadId: nativeThreadId,
        input: [{ type: "text", text: prompt }],
        cwd: this.threadOptions.cwd,
        ...(this.threadOptions.model ? { model: this.threadOptions.model } : {}),
        ...(this.threadOptions.effort ? { effort: this.threadOptions.effort } : {}),
        ...(this.threadOptions.approvalPolicy
          ? { approvalPolicy: this.threadOptions.approvalPolicy }
          : {}),
        ...(this.threadOptions.sandboxPolicy
          ? { sandboxPolicy: this.threadOptions.sandboxPolicy }
          : {}),
      });

      if (startResponse?.turn?.id) {
        this.activeNativeTurnId = startResponse.turn.id;
      }

      const terminal = await turnCompletedPromise;

      if (abortController.signal.aborted || terminal.status === "interrupted") {
        const err = new CodexHeadlessError(
          "cancelled",
          this.activeCancelReason || "Codex turn cancelled",
          false,
        );
        emitFailedOnce(err.code, err.message, false);
        throw err;
      }

      if (terminal.status === "failed") {
        const msg = terminal.errorMessage?.trim() || "Codex turn failed";
        const code = terminal.errorCode || "turn_failed";
        const retryable = isRetryableMessage(msg);
        emitFailedOnce(code, msg, retryable);
        throw new CodexHeadlessError(code, msg, retryable);
      }

      if (turnUsage) {
        this.cumulativeUsage = addUsage(this.cumulativeUsage, turnUsage);
      }

      const finalText = streamedText || fallbackText;
      if (!streamedText && finalText) {
        emit({ type: "text_delta", text: finalText });
      }
      const replyPreview = formatReplyPreview(finalText);

      emit({
        type: "completed",
        sessionId: nativeThreadId,
        ...(replyPreview ? { replyPreview } : {}),
        ...(this.threadOptions.model ? { model: this.threadOptions.model } : {}),
        ...(turnUsage ? { usage: turnUsage } : {}),
      });

      return {
        sessionId: nativeThreadId,
        ...(replyPreview ? { replyPreview } : {}),
        ...(this.threadOptions.model ? { model: this.threadOptions.model } : {}),
        ...(turnUsage ? { usage: turnUsage } : {}),
      };
    } catch (err) {
      if (err instanceof CodexHeadlessError) {
        emitFailedOnce(err.code, err.message, err.retryable);
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const isCancelled =
        abortController.signal.aborted || (err instanceof Error && err.name === "AbortError");
      const normalized = isCancelled
        ? new CodexHeadlessError(
            "cancelled",
            this.activeCancelReason || msg || "Codex turn cancelled",
            false,
          )
        : new CodexHeadlessError("rpc_error", msg || "Codex app-server error", isRetryableMessage(msg));
      emitFailedOnce(normalized.code, normalized.message, normalized.retryable);
      throw normalized;
    } finally {
      unsubNotif?.();
      unsubReq?.();
      unsubClose?.();
      this.activeNativeTurnId = null;
      if (this.activeAbort === abortController) {
        this.activeAbort = null;
      }
    }
  }
}
