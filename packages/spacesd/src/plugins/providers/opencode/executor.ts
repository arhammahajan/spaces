import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import type { OpenCodeClient, OpenCodeEvent } from "@opencode/client";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

export interface OpenCodeModelRef {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

export interface OpenCodePermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "deny" | "ask";
}

export interface OpenCodeSessionInfoLike {
  readonly id: string;
  readonly model?: {
    readonly providerID?: string;
    readonly id?: string;
    readonly variant?: string;
  };
  readonly cost?: number;
  readonly tokens?: {
    readonly input?: number;
    readonly output?: number;
    readonly reasoning?: number;
    readonly cache?: {
      readonly read?: number;
      readonly write?: number;
    };
  };
}

/**
 * Minimal structural interface satisfied by `@opencode/client`'s `OpenCodeClient`
 * (allowing deterministic mock clients in unit tests).
 */
export interface OpenCodeClientLike {
  readonly server?: {
    info(requestOptions?: { readonly signal?: AbortSignal }): Promise<{ readonly version: string }>;
  };
  readonly session: {
    create(input?: {
      readonly id?: string;
      readonly agent?: string;
      readonly model?: OpenCodeModelRef;
      readonly location?: { readonly directory: string };
      readonly permissions?: ReadonlyArray<OpenCodePermissionRule>;
    }): Promise<OpenCodeSessionInfoLike>;
    get?(input: { readonly sessionID: string }): Promise<OpenCodeSessionInfoLike>;
    switchModel?(input: {
      readonly sessionID: string;
      readonly model: OpenCodeModelRef;
    }): Promise<void>;
    prompt(input: {
      readonly sessionID: string;
      readonly text: string;
    }): Promise<unknown>;
    interrupt?(input: { readonly sessionID: string }): Promise<unknown>;
  };
  readonly event: {
    subscribe(options?: { readonly signal?: AbortSignal }): AsyncIterable<OpenCodeEvent>;
  };
}

/**
 * Minimal structural host interface used by `OpenCodeHeadlessExecutor`
 * (backed by `@opencode/client` connected to `opencode serve`, or a mock in tests).
 */
export interface OpenCodeSdkHostLike {
  readonly sessions: {
    create(input?: {
      readonly id?: string | null;
      readonly agent?: string | null;
      readonly model?: OpenCodeModelRef | null;
      readonly location?: { readonly directory: string } | null;
      readonly permissions?: ReadonlyArray<OpenCodePermissionRule> | null;
    }): Promise<OpenCodeSessionInfoLike>;
    get?(input: { readonly sessionID: string }): Promise<OpenCodeSessionInfoLike>;
    switchModel?(input: {
      readonly sessionID: string;
      readonly model: OpenCodeModelRef;
    }): Promise<void>;
    prompt(input: {
      readonly sessionID: string;
      readonly text: string;
    }): Promise<unknown>;
    interrupt?(input: { readonly sessionID: string }): Promise<unknown>;
  };
  readonly events: {
    subscribe(options?: { readonly signal?: AbortSignal }): AsyncIterable<OpenCodeEvent>;
  };
  close(): Promise<void>;
}

/**
 * Normalized configuration derived from `InteractiveLaunchSpec` and Spaces turn
 * options, consumed by `OpenCodeHostFactory` to connect an `@opencode/client`
 * instance to a managed `opencode serve` process or an external server URL.
 */
export interface OpenCodeResolvedConfig {
  binaryPath: string;
  cwd: string;
  sessionId?: string;
  agent?: string;
  model?: OpenCodeModelRef;
  permissions?: OpenCodePermissionRule[];
  serverUrl?: string;
  serverPassword?: string;
  env: Record<string, string | undefined>;
}

/**
 * Factory creating an OpenCode client host (defaults to spawning `opencode serve`
 * with an ephemeral password and connecting via `OpenCode.make()` from `@opencode/client`).
 */
export type OpenCodeHostFactory = (
  config: OpenCodeResolvedConfig,
) => OpenCodeSdkHostLike | Promise<OpenCodeSdkHostLike>;

/**
 * Options for constructing `OpenCodeHeadlessExecutor` backed by `@opencode/client`.
 */
export interface OpenCodeHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  serverUrl?: string;
  serverPassword?: string;
  hostFactory?: OpenCodeHostFactory;
}

/**
 * Structured error thrown when an OpenCode SDK turn fails, cancels, or aborts.
 */
export class OpenCodeHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "OpenCodeHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

const OPENCODE_CLIENT_PACKAGE = "@opencode/client";
const OPENCODE_USERNAME = "opencode";
const OPENCODE_SERVER_HOSTNAME = "127.0.0.1";
const OPENCODE_SERVER_READY_TIMEOUT_MS = 15_000;
const OPENCODE_SERVER_POLL_INTERVAL_MS = 100;
const OPENCODE_SERVER_STOP_GRACE_MS = 3_000;
const REPLY_PREVIEW_MAX_LEN = 240;

const READ_ONLY_PERMISSIONS: readonly OpenCodePermissionRule[] = [
  { action: "write", resource: "*", effect: "deny" },
  { action: "edit", resource: "*", effect: "deny" },
  { action: "bash", resource: "*", effect: "deny" },
];

const AUTO_PERMISSIONS: readonly OpenCodePermissionRule[] = [
  { action: "edit", resource: "*", effect: "allow" },
  { action: "write", resource: "*", effect: "allow" },
];

const FULL_PERMISSIONS: readonly OpenCodePermissionRule[] = [
  { action: "*", resource: "*", effect: "allow" },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRetryableMessage(message: string): boolean {
  return /rate.?limit|429|overloaded|temporarily|timeout|unavailable|529/i.test(message);
}

function formatOpenCodeModel(providerID?: string, modelId?: string): string | undefined {
  const p = providerID?.trim() || "";
  const m = modelId?.trim() || "";
  if (p && m) {
    return `${p}/${m}`;
  }
  return m || undefined;
}

function parseOpenCodeModelRef(raw?: string, variant?: string): OpenCodeModelRef | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    return undefined;
  }
  const providerID = trimmed.slice(0, slash).trim();
  const id = trimmed.slice(slash + 1).trim();
  if (!providerID || !id) {
    return undefined;
  }
  const v = variant?.trim();
  return {
    providerID,
    id,
    ...(v ? { variant: v } : {}),
  };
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

interface ParsedLaunchFlags {
  model?: string;
  agent?: string;
  sessionId?: string;
  autoApprove?: boolean;
}

function parseLaunchArgvFlags(argv: readonly string[]): ParsedLaunchFlags {
  let model: string | undefined;
  let agent: string | undefined;
  let sessionId: string | undefined;
  let autoApprove: boolean | undefined;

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

    if (tok === "--agent" && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) agent = val;
      continue;
    }
    if (tok.startsWith("--agent=")) {
      const val = tok.slice("--agent=".length).trim();
      if (val) agent = val;
      continue;
    }

    if ((tok === "--session" || tok === "-s") && i + 1 < argv.length) {
      const val = argv[++i]!.trim();
      if (val) sessionId = val;
      continue;
    }
    if (tok.startsWith("--session=")) {
      const val = tok.slice("--session=".length).trim();
      if (val) sessionId = val;
      continue;
    }

    if (tok === "--auto-approve") {
      autoApprove = true;
      continue;
    }
  }

  return {
    ...(model ? { model } : {}),
    ...(agent ? { agent } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(autoApprove ? { autoApprove } : {}),
  };
}

/**
 * Builds the UTF-8 HTTP Basic Authorization header OpenCode 2 requires
 * (`opencode:<password>`).
 */
export function buildOpenCodeBasicAuthHeader(password: string): string {
  return `Basic ${Buffer.from(`${OPENCODE_USERNAME}:${password}`, "utf8").toString("base64")}`;
}

/**
 * Builds the child process environment for `opencode serve`, setting
 * `OPENCODE_PASSWORD` and dropping any inherited 1.x `OPENCODE_SERVER_PASSWORD`.
 */
export function buildOpenCodeServerEnv(
  env: Record<string, string | undefined>,
  password: string,
): Record<string, string | undefined> {
  const { OPENCODE_SERVER_PASSWORD: _inherited, ...rest } = env;
  return { ...rest, OPENCODE_PASSWORD: password };
}

/**
 * Adapts an `@opencode/client` `OpenCodeClient` instance into `OpenCodeSdkHostLike`.
 */
export function createOpenCodeClientHost(
  client: OpenCodeClientLike,
  close: () => Promise<void> = async () => {},
): OpenCodeSdkHostLike {
  return {
    sessions: {
      create: (input) =>
        client.session.create({
          ...(input?.id ? { id: input.id } : {}),
          ...(input?.agent ? { agent: input.agent } : {}),
          ...(input?.model ? { model: input.model } : {}),
          ...(input?.location ? { location: input.location } : {}),
          ...(input?.permissions ? { permissions: input.permissions } : {}),
        }),
      ...(client.session.get ? { get: (input) => client.session.get!(input) } : {}),
      ...(client.session.switchModel
        ? { switchModel: (input) => client.session.switchModel!(input) }
        : {}),
      prompt: (input) => client.session.prompt(input),
      ...(client.session.interrupt
        ? { interrupt: (input) => client.session.interrupt!(input) }
        : {}),
    },
    events: {
      subscribe: (options) => client.event.subscribe(options),
    },
    close,
  };
}

/**
 * Translates an `OpenCodePlugin` `InteractiveLaunchSpec` and Spaces turn options
 * into normalized OpenCode client & server configuration.
 */
export function buildOpenCodeSdkConfig(opts: {
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  serverUrl?: string;
  serverPassword?: string;
}): OpenCodeResolvedConfig {
  const parsed = parseLaunchArgvFlags(opts.launch.argv);
  const env = buildSdkEnv(opts.launch);
  const binaryPath = opts.launch.argv[0]?.trim() || "opencode";
  const modelRef = parseOpenCodeModelRef(opts.model?.trim() || parsed.model, opts.effort);
  const sessionId = opts.sessionId?.trim() || parsed.sessionId;
  const serverUrl = opts.serverUrl?.trim() || env.OPENCODE_SERVER_URL?.trim() || undefined;
  const serverPassword =
    opts.serverPassword ??
    env.OPENCODE_PASSWORD ??
    env.OPENCODE_SERVER_PASSWORD ??
    undefined;

  let permissions: OpenCodePermissionRule[] | undefined;
  switch (opts.accessLevel) {
    case "read-only":
      permissions = [...READ_ONLY_PERMISSIONS];
      break;
    case "auto":
      permissions = [...AUTO_PERMISSIONS];
      break;
    case "full":
      permissions = [...FULL_PERMISSIONS];
      break;
    case "default":
      permissions = undefined;
      break;
    default:
      if (parsed.autoApprove) {
        permissions = [...AUTO_PERMISSIONS];
      }
      break;
  }

  return {
    binaryPath,
    cwd: opts.launch.cwd,
    ...(sessionId ? { sessionId } : {}),
    ...(parsed.agent ? { agent: parsed.agent } : {}),
    ...(modelRef ? { model: modelRef } : {}),
    ...(permissions ? { permissions } : {}),
    ...(serverUrl ? { serverUrl } : {}),
    ...(serverPassword !== undefined ? { serverPassword } : {}),
    env,
  };
}

async function loadOpenCodeClient(): Promise<typeof import("@opencode/client")> {
  // Keep the module specifier opaque to Bun's AOT CJS bytecode bundler so
  // `@opencode/client` is resolved at runtime rather than statically inlined.
  return (await import(OPENCODE_CLIENT_PACKAGE)) as typeof import("@opencode/client");
}

function findAvailablePort(hostname: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, hostname, () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
        } else if (port > 0) {
          resolve(port);
        } else {
          reject(new Error("Failed to allocate an ephemeral loopback port for opencode serve"));
        }
      });
    });
  });
}

async function stopChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already exited child.
      }
      resolve();
    }, OPENCODE_SERVER_STOP_GRACE_MS);
    timer.unref?.();

    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function waitForServerInfo(
  client: OpenCodeClient,
  child?: ChildProcess,
  timeoutMs = OPENCODE_SERVER_READY_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      throw new OpenCodeHeadlessError(
        "server_exited",
        `OpenCode server exited before becoming ready (code=${child.exitCode ?? "null"}, signal=${child.signalCode ?? "null"})`,
        false,
      );
    }
    try {
      const controller = new AbortController();
      const probeTimer = setTimeout(() => controller.abort(), 1_500);
      probeTimer.unref?.();
      try {
        await client.server.info({ signal: controller.signal });
        return;
      } finally {
        clearTimeout(probeTimer);
      }
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, OPENCODE_SERVER_POLL_INTERVAL_MS));
    }
  }

  const detail = lastError instanceof Error ? lastError.message : String(lastError ?? "timeout");
  throw new OpenCodeHeadlessError(
    "server_timeout",
    `Timed out waiting for OpenCode server to become ready: ${detail}`,
    true,
  );
}

async function createDefaultOpenCodeHost(
  config: OpenCodeResolvedConfig,
): Promise<OpenCodeSdkHostLike> {
  const { OpenCode } = await loadOpenCodeClient();

  if (config.serverUrl) {
    const headers: Record<string, string> = {};
    if (config.serverPassword !== undefined && config.serverPassword.length > 0) {
      headers.Authorization = buildOpenCodeBasicAuthHeader(config.serverPassword);
    }
    const client = OpenCode.make({
      baseUrl: config.serverUrl,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    });
    await waitForServerInfo(client);
    return createOpenCodeClientHost(client as unknown as OpenCodeClientLike);
  }

  const port = await findAvailablePort(OPENCODE_SERVER_HOSTNAME);
  const password = randomBytes(32).toString("base64url");
  const baseUrl = `http://${OPENCODE_SERVER_HOSTNAME}:${port}`;
  const child = spawn(
    config.binaryPath,
    ["serve", `--hostname=${OPENCODE_SERVER_HOSTNAME}`, `--port=${port}`],
    {
      cwd: config.cwd,
      env: buildOpenCodeServerEnv(config.env, password),
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  // Drain stdout/stderr so the server never blocks on a full pipe buffer.
  child.stdout?.resume();
  child.stderr?.resume();

  const client = OpenCode.make({
    baseUrl,
    headers: {
      Authorization: buildOpenCodeBasicAuthHeader(password),
    },
  });

  try {
    await waitForServerInfo(client, child);
  } catch (err) {
    await stopChildProcess(child);
    throw err;
  }

  return createOpenCodeClientHost(client as unknown as OpenCodeClientLike, () =>
    stopChildProcess(child),
  );
}

function extractUsageSnapshot(rawTokens: unknown, rawCost: unknown): TurnUsage | undefined {
  if (!isRecord(rawTokens) && finiteNumber(rawCost) === undefined) {
    return undefined;
  }
  const tokens = isRecord(rawTokens) ? rawTokens : undefined;
  const cache = tokens && isRecord(tokens.cache) ? tokens.cache : undefined;

  const inputTokens = finiteNumber(tokens?.input) ?? 0;
  const outputTokens = finiteNumber(tokens?.output) ?? 0;
  const reasoningTokens = finiteNumber(tokens?.reasoning) ?? 0;
  const cacheReadTokens = finiteNumber(cache?.read) ?? 0;
  const cacheWriteTokens = finiteNumber(cache?.write) ?? 0;
  const costUsd = finiteNumber(rawCost) ?? 0;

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

function diffUsage(prev: TurnUsage | undefined, next: TurnUsage): TurnUsage {
  if (!prev) {
    return { ...next };
  }
  const input = Math.max(0, next.input_tokens - prev.input_tokens);
  const output = Math.max(0, next.output_tokens - prev.output_tokens);
  const reasoning = Math.max(0, next.reasoning_tokens - prev.reasoning_tokens);
  const cacheRead = Math.max(0, next.cache_read_tokens - prev.cache_read_tokens);
  const cacheWrite = Math.max(0, next.cache_write_tokens - prev.cache_write_tokens);
  const costUsd = Math.max(0, next.cost_usd - prev.cost_usd);
  return {
    input_tokens: input,
    output_tokens: output,
    reasoning_tokens: reasoning,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    cost_usd: costUsd,
    cost_priced: costUsd > 0 || next.cost_priced,
  };
}

function stringifyToolContent(content: unknown): string {
  if (content === undefined || content === null) {
    return "";
  }
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        if (block) parts.push(block);
      } else if (isRecord(block)) {
        if (block.type === "text" && typeof block.text === "string" && block.text) {
          parts.push(block.text);
        } else if (block.type === "file" && typeof block.uri === "string") {
          parts.push(block.name && typeof block.name === "string" ? `${block.name} (${block.uri})` : block.uri);
        }
      }
    }
    if (parts.length > 0) {
      return parts.join("\n");
    }
  }
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (error: Error) => void;
}

/**
 * Headless OpenCode executor backed by the embedded `@opencode/sdk`
 * (`OpenCode.create()` + `sessions.create()` / `sessions.prompt()` + `events.subscribe()`),
 * normalizing `OpenCodeEvent` streams into Spaces `HeadlessSession` turns.
 */
export class OpenCodeHeadlessExecutor implements HeadlessSession {
  readonly agent = "opencode";
  readonly threadId: string;

  private readonly config: OpenCodeResolvedConfig;
  private readonly hostFactory: OpenCodeHostFactory;
  private readonly pendingQueue: QueuedTurn[] = [];

  private sdkHost: OpenCodeSdkHostLike | null = null;
  private sessionId: string | undefined;
  private sessionReady = false;
  private sessionInitEmitted = false;
  private lastKnownModel: string | undefined;
  private lastSessionUsage: TurnUsage | undefined;
  private activeAbort: AbortController | null = null;
  private activeTurnDone: Promise<void> | null = null;
  private activeCancelReason: string | undefined;
  private pumping = false;
  private stopped = false;

  constructor(options: OpenCodeHeadlessExecutorOptions) {
    this.threadId = options.threadId;
    this.config = buildOpenCodeSdkConfig({
      launch: options.launch,
      sessionId: options.sessionId,
      accessLevel: options.accessLevel,
      model: options.model,
      effort: options.effort,
      serverUrl: options.serverUrl,
      serverPassword: options.serverPassword,
    });
    this.sessionId = this.config.sessionId;
    this.hostFactory = options.hostFactory ?? createDefaultOpenCodeHost;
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
        new OpenCodeHeadlessError("session_stopped", "OpenCode headless session has been stopped"),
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
      queued.reject(new OpenCodeHeadlessError("cancelled", msg, false));
    }

    if (this.sdkHost && this.sessionId && this.activeAbort) {
      await Promise.resolve(
        this.sdkHost.sessions.interrupt?.({ sessionID: this.sessionId }),
      ).catch(() => {});
    }
    if (this.activeAbort && !this.activeAbort.signal.aborted) {
      this.activeAbort.abort(new OpenCodeHeadlessError("cancelled", msg, false));
    }
    if (this.activeTurnDone) {
      await this.activeTurnDone.catch(() => {});
    }
  }

  async stopAndFlush(): Promise<{ sessionId?: string; usage?: TurnUsage }> {
    this.stopped = true;
    await this.cancel("session stopped");
    const resolvedSessionId = this.getSessionId();
    if (this.sdkHost) {
      await Promise.resolve(this.sdkHost.close()).catch(() => {});
      this.sdkHost = null;
      this.sessionReady = false;
    }
    return {
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(this.lastSessionUsage ? { usage: { ...this.lastSessionUsage } } : {}),
    };
  }

  private async ensureSession(): Promise<{ host: OpenCodeSdkHostLike; sessionId: string }> {
    if (!this.sdkHost) {
      this.sdkHost = await this.hostFactory(this.config);
    }
    if (!this.sessionReady) {
      let info: OpenCodeSessionInfoLike | undefined;
      if (this.sessionId && this.sdkHost.sessions.get) {
        try {
          info = await this.sdkHost.sessions.get({ sessionID: this.sessionId });
          if (this.config.model && this.sdkHost.sessions.switchModel) {
            await this.sdkHost.sessions.switchModel({
              sessionID: info.id,
              model: this.config.model,
            });
          }
        } catch {
          info = undefined;
        }
      }

      if (!info) {
        info = await this.sdkHost.sessions.create({
          ...(this.sessionId ? { id: this.sessionId } : {}),
          ...(this.config.agent ? { agent: this.config.agent } : {}),
          ...(this.config.model ? { model: this.config.model } : {}),
          location: { directory: this.config.cwd },
          ...(this.config.permissions ? { permissions: this.config.permissions } : {}),
        });
      }

      this.sessionId = info.id;
      this.sessionReady = true;
      const modelStr = formatOpenCodeModel(info.model?.providerID, info.model?.id);
      if (modelStr) {
        this.lastKnownModel = modelStr;
      }
      const initialUsage = extractUsageSnapshot(info.tokens, info.cost);
      if (initialUsage && !this.lastSessionUsage) {
        this.lastSessionUsage = initialUsage;
      }
    }

    return { host: this.sdkHost, sessionId: this.sessionId! };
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

    const baselineUsage = this.lastSessionUsage ? { ...this.lastSessionUsage } : undefined;
    let turnUsage: TurnUsage | undefined;
    let turnModel = this.lastKnownModel;
    let streamedText = "";
    const endedTexts: string[] = [];
    const toolNameById = new Map<string, string>();
    let executionStarted = false;

    try {
      const { host, sessionId } = await this.ensureSession();
      if (!turnModel && this.lastKnownModel) {
        turnModel = this.lastKnownModel;
      }

      if (abortController.signal.aborted) {
        const reason = this.activeCancelReason ?? "Turn cancelled";
        emitFailedOnce("cancelled", reason, false);
        throw new OpenCodeHeadlessError("cancelled", reason, false);
      }

      if (!this.sessionInitEmitted) {
        this.sessionInitEmitted = true;
        emit({
          type: "session_init",
          sessionId,
          ...(turnModel ? { model: turnModel } : {}),
        });
      }

      const eventStream = host.events.subscribe({ signal: abortController.signal });
      const iterator = eventStream[Symbol.asyncIterator]();

      // Send prompt after subscribing so no early events are missed.
      const promptPromise = host.sessions.prompt({ sessionID: sessionId, text: prompt });
      let promptSettledError: unknown;
      let promptDone = false;
      void promptPromise
        .then(() => {
          promptDone = true;
        })
        .catch((err) => {
          promptDone = true;
          promptSettledError = err;
          if (!abortController.signal.aborted) {
            abortController.abort(err);
          }
        });

      try {
        while (true) {
          const step = await iterator.next();
          if (step.done) {
            break;
          }
          if (abortController.signal.aborted) {
            break;
          }

          const rawEvent: unknown = step.value;
          if (!isRecord(rawEvent) || typeof rawEvent.type !== "string") {
            continue;
          }
          const data = isRecord(rawEvent.data) ? rawEvent.data : undefined;
          const eventSessionId =
            data && typeof data.sessionID === "string" ? data.sessionID : undefined;
          if (eventSessionId && eventSessionId !== sessionId) {
            continue;
          }

          switch (rawEvent.type) {
            case "session.model.selected": {
              const modelObj = data && isRecord(data.model) ? data.model : undefined;
              const formatted = formatOpenCodeModel(
                typeof modelObj?.providerID === "string" ? modelObj.providerID : undefined,
                typeof modelObj?.id === "string" ? modelObj.id : undefined,
              );
              if (formatted) {
                turnModel = formatted;
                this.lastKnownModel = formatted;
              }
              break;
            }

            case "session.execution.started": {
              executionStarted = true;
              break;
            }

            case "session.text.delta": {
              if (data && typeof data.delta === "string" && data.delta.length > 0) {
                streamedText += data.delta;
                emit({ type: "text_delta", text: data.delta });
              }
              break;
            }

            case "session.text.ended": {
              if (data && typeof data.text === "string" && data.text.length > 0) {
                endedTexts.push(data.text);
              }
              break;
            }

            case "session.tool.input.started": {
              if (data && typeof data.id === "string" && typeof data.name === "string") {
                toolNameById.set(data.id, data.name);
              }
              break;
            }

            case "session.tool.called": {
              if (data && typeof data.id === "string") {
                const name = toolNameById.get(data.id) ?? "tool";
                emit({
                  type: "tool_use",
                  id: data.id,
                  name,
                  ...(data.input !== undefined ? { input: data.input } : {}),
                });
              }
              break;
            }

            case "session.tool.success": {
              if (data && typeof data.id === "string") {
                const output = stringifyToolContent(data.content);
                emit({
                  type: "tool_result",
                  id: data.id,
                  ...(output ? { output } : {}),
                  isError: false,
                });
              }
              break;
            }

            case "session.tool.failed": {
              if (data && typeof data.id === "string") {
                const errObj = isRecord(data.error) ? data.error : undefined;
                const errMsg =
                  typeof errObj?.message === "string" && errObj.message.trim()
                    ? errObj.message.trim()
                    : stringifyToolContent(data.content);
                emit({
                  type: "tool_result",
                  id: data.id,
                  ...(errMsg ? { output: errMsg } : {}),
                  isError: true,
                });
              }
              break;
            }

            case "permission.asked": {
              if (data && typeof data.action === "string") {
                const id = typeof data.id === "string" ? data.id : undefined;
                const resources = Array.isArray(data.resources)
                  ? data.resources.filter((r): r is string => typeof r === "string")
                  : [];
                const description =
                  (typeof data.message === "string" && data.message.trim()) ||
                  (resources.length > 0 ? resources.join(", ") : undefined);
                emit({
                  type: "permission_request",
                  ...(id ? { id } : {}),
                  tool: data.action,
                  ...(description ? { description } : {}),
                });
              }
              break;
            }

            case "session.usage.updated": {
              if (data) {
                const snapshot = extractUsageSnapshot(data.tokens, data.cost);
                if (snapshot) {
                  this.lastSessionUsage = snapshot;
                  turnUsage = diffUsage(baselineUsage, snapshot);
                }
              }
              break;
            }

            case "session.execution.succeeded": {
              abortController.abort();
              break;
            }

            case "session.execution.failed": {
              const errObj = data && isRecord(data.error) ? data.error : undefined;
              const code =
                typeof errObj?.type === "string" && errObj.type.trim()
                  ? errObj.type.trim()
                  : "opencode_error";
              const message =
                typeof errObj?.message === "string" && errObj.message.trim()
                  ? errObj.message.trim()
                  : "OpenCode session execution failed";
              const status = finiteNumber(errObj?.status);
              const retryable =
                finiteNumber(errObj?.retryAfterMs) !== undefined ||
                status === 429 ||
                status === 503 ||
                status === 529 ||
                isRetryableMessage(message);
              emitFailedOnce(code, message, retryable);
              throw new OpenCodeHeadlessError(code, message, retryable);
            }

            case "session.execution.interrupted": {
              const reason =
                this.activeCancelReason ??
                (data && typeof data.reason === "string"
                  ? `Turn interrupted (${data.reason})`
                  : "Turn interrupted");
              emitFailedOnce("cancelled", reason, false);
              throw new OpenCodeHeadlessError("cancelled", reason, false);
            }

            case "session.idle": {
              if (executionStarted) {
                abortController.abort();
              }
              break;
            }

            default:
              break;
          }
        }
      } finally {
        if (typeof iterator.return === "function") {
          await Promise.resolve(iterator.return()).catch(() => {});
        }
      }

      if (!promptDone) {
        await promptPromise;
      } else if (promptSettledError !== undefined) {
        throw promptSettledError;
      }

      if (this.activeCancelReason) {
        emitFailedOnce("cancelled", this.activeCancelReason, false);
        throw new OpenCodeHeadlessError("cancelled", this.activeCancelReason, false);
      }

      const replyPreview = formatReplyPreview(streamedText || endedTexts.join("\n"));
      const turnResult: HeadlessTurnResult = {
        sessionId,
        ...(replyPreview ? { replyPreview } : {}),
        ...(turnModel ? { model: turnModel } : {}),
        ...(turnUsage ? { usage: turnUsage } : {}),
      };
      emit({ type: "completed", ...turnResult });
      return turnResult;
    } catch (err) {
      if (this.activeCancelReason) {
        emitFailedOnce("cancelled", this.activeCancelReason, false);
        throw new OpenCodeHeadlessError("cancelled", this.activeCancelReason, false);
      }
      if (err instanceof OpenCodeHeadlessError) {
        emitFailedOnce(err.code, err.message, err.retryable);
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const retryable = isRetryableMessage(message);
      emitFailedOnce("opencode_sdk_error", message, retryable);
      throw new OpenCodeHeadlessError("opencode_sdk_error", message, retryable);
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
