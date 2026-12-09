import {
  CodexSecurity,
  DiffTarget,
  type CodexSecurityConfig,
  type JsonObject,
  type ScanActivity,
  type ScanAuthMode,
  type ScanCost,
  type ScanLifecycle,
  type ScanMode,
  type ScanOptions,
  type ScanResult,
  type ScanTarget,
  type ScanTokenUsage,
} from "@openai/codex-security";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

export interface CodexSecurityRuntimeConfig {
  readonly repositoryPath: string;
  readonly clientConfig: CodexSecurityConfig;
  readonly scanOptions: ScanOptions;
}

/**
 * Minimal structural interface for `@openai/codex-security`'s `CodexSecurity`
 * client (allowing deterministic mocks in unit tests).
 */
export interface CodexSecurityClientLike {
  run(repository: string, options?: ScanOptions): Promise<Pick<ScanResult, "threadId" | "reportPath" | "cost" | "findings" | "manifest" | "turnResult">>;
  close(): Promise<void>;
}

/**
 * Factory creating a `CodexSecurity` client (defaults to `new CodexSecurity(config.clientConfig)`).
 */
export type CodexSecurityClientFactory = (
  config: CodexSecurityRuntimeConfig,
) => CodexSecurityClientLike | Promise<CodexSecurityClientLike>;

export interface CodexSecurityHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  /** Optional factory override for constructing the SDK client (primarily for tests). */
  clientFactory?: CodexSecurityClientFactory;
}

export class CodexSecurityHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "CodexSecurityHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

const VALID_AUTH_MODES = new Set<ScanAuthMode>(["auto", "chatgpt", "api-key"]);

function zeroUsage(): TurnUsage {
  return {
    input_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_usd: 0,
    cost_priced: false,
  };
}

function addTurnUsage(target: TurnUsage, delta: TurnUsage): void {
  target.input_tokens += delta.input_tokens;
  target.output_tokens += delta.output_tokens;
  target.reasoning_tokens += delta.reasoning_tokens;
  target.cache_read_tokens += delta.cache_read_tokens;
  target.cache_write_tokens += delta.cache_write_tokens;
  target.cost_usd += delta.cost_usd;
  if (delta.cost_priced) target.cost_priced = true;
}

function isRetryableError(code: string, message: string): boolean {
  const combined = `${code} ${message}`.toLowerCase();
  return (
    combined.includes("429") ||
    combined.includes("rate_limit") ||
    combined.includes("rate limit") ||
    combined.includes("timeout") ||
    combined.includes("timed out") ||
    combined.includes("network_error") ||
    combined.includes("econnreset") ||
    combined.includes("502") ||
    combined.includes("503") ||
    combined.includes("504") ||
    combined.includes("temporarily unavailable")
  );
}

interface ParsedArgvFlags {
  mode?: ScanMode;
  targets: string[];
  excludePaths: string[];
  diffBase?: string;
  diffWorkingTree?: boolean;
  auth?: ScanAuthMode;
  outputDir?: string;
  maxCostUsd?: number;
  pythonPath?: string;
  pluginPath?: string;
  model?: string;
  effort?: string;
  mock?: boolean;
  ownerSuggestions?: boolean;
}

function parseArgvFlags(argv: readonly string[]): ParsedArgvFlags {
  const parsed: ParsedArgvFlags = {
    targets: [],
    excludePaths: [],
  };

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    const next = argv[i + 1];

    if (arg === "--mode" && next) {
      if (next === "standard" || next === "deep") parsed.mode = next;
      i += 1;
    } else if (arg.startsWith("--mode=")) {
      const val = arg.slice("--mode=".length);
      if (val === "standard" || val === "deep") parsed.mode = val;
    } else if (arg === "--target" && next) {
      parsed.targets.push(next);
      i += 1;
    } else if (arg.startsWith("--target=")) {
      parsed.targets.push(arg.slice("--target=".length));
    } else if ((arg === "--exclude" || arg === "--exclude-path") && next) {
      parsed.excludePaths.push(next);
      i += 1;
    } else if (arg.startsWith("--exclude=")) {
      parsed.excludePaths.push(arg.slice("--exclude=".length));
    } else if (arg.startsWith("--exclude-path=")) {
      parsed.excludePaths.push(arg.slice("--exclude-path=".length));
    } else if (arg === "--diff" && next) {
      parsed.diffBase = next;
      i += 1;
    } else if (arg.startsWith("--diff=")) {
      parsed.diffBase = arg.slice("--diff=".length);
    } else if (arg === "--diff-working-tree") {
      parsed.diffWorkingTree = true;
    } else if (arg === "--auth" && next) {
      if (VALID_AUTH_MODES.has(next as ScanAuthMode)) parsed.auth = next as ScanAuthMode;
      i += 1;
    } else if (arg.startsWith("--auth=")) {
      const val = arg.slice("--auth=".length);
      if (VALID_AUTH_MODES.has(val as ScanAuthMode)) parsed.auth = val as ScanAuthMode;
    } else if (arg === "--output-dir" && next) {
      parsed.outputDir = next;
      i += 1;
    } else if (arg.startsWith("--output-dir=")) {
      parsed.outputDir = arg.slice("--output-dir=".length);
    } else if ((arg === "--max-cost" || arg === "--max-cost-usd") && next) {
      const n = Number.parseFloat(next);
      if (Number.isFinite(n) && n > 0) parsed.maxCostUsd = n;
      i += 1;
    } else if (arg.startsWith("--max-cost=")) {
      const n = Number.parseFloat(arg.slice("--max-cost=".length));
      if (Number.isFinite(n) && n > 0) parsed.maxCostUsd = n;
    } else if (arg.startsWith("--max-cost-usd=")) {
      const n = Number.parseFloat(arg.slice("--max-cost-usd=".length));
      if (Number.isFinite(n) && n > 0) parsed.maxCostUsd = n;
    } else if ((arg === "--python" || arg === "--python-path") && next) {
      parsed.pythonPath = next;
      i += 1;
    } else if (arg.startsWith("--python=")) {
      parsed.pythonPath = arg.slice("--python=".length);
    } else if (arg.startsWith("--python-path=")) {
      parsed.pythonPath = arg.slice("--python-path=".length);
    } else if (arg === "--plugin-path" && next) {
      parsed.pluginPath = next;
      i += 1;
    } else if (arg.startsWith("--plugin-path=")) {
      parsed.pluginPath = arg.slice("--plugin-path=".length);
    } else if ((arg === "--model" || arg === "-m") && next) {
      parsed.model = next;
      i += 1;
    } else if (arg.startsWith("--model=")) {
      parsed.model = arg.slice("--model=".length);
    } else if ((arg === "--effort" || arg === "--reasoning-effort") && next) {
      parsed.effort = next;
      i += 1;
    } else if (arg.startsWith("--effort=")) {
      parsed.effort = arg.slice("--effort=".length);
    } else if (arg.startsWith("--reasoning-effort=")) {
      parsed.effort = arg.slice("--reasoning-effort=".length);
    } else if (arg === "--mock") {
      parsed.mock = true;
    } else if (arg === "--owner-suggestions") {
      parsed.ownerSuggestions = true;
    }
  }

  return parsed;
}

/**
 * Translates a spacesd `InteractiveLaunchSpec` + headless options into
 * `@openai/codex-security` constructor config (`CodexSecurityConfig`) and
 * scan options (`ScanOptions`).
 */
export function buildCodexSecurityConfig(opts: {
  launch: InteractiveLaunchSpec;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
}): CodexSecurityRuntimeConfig {
  const flags = parseArgvFlags(opts.launch.argv);
  const effectiveModel = opts.model ?? flags.model;
  const effectiveEffort = opts.effort ?? flags.effort;

  const codexOverrides: JsonObject = {};
  if (effectiveModel) {
    codexOverrides.model = effectiveModel;
  }
  if (effectiveEffort) {
    codexOverrides.model_reasoning_effort = effectiveEffort;
  }
  if (opts.accessLevel === "full") {
    codexOverrides.approval_policy = "never";
  } else if (opts.accessLevel === "read-only" || opts.accessLevel === "auto") {
    codexOverrides.approval_policy = "on-request";
  }

  const pythonPath = flags.pythonPath ?? opts.launch.env.PYTHON;
  const clientConfig: CodexSecurityConfig = {
    ...(Object.keys(codexOverrides).length > 0 ? { codexOverrides } : {}),
    ...(pythonPath ? { pythonPath } : {}),
    ...(flags.pluginPath ? { pluginPath: flags.pluginPath } : {}),
  };

  let target: ScanTarget | undefined;
  if (flags.diffWorkingTree) {
    target = DiffTarget.workingTree();
  } else if (flags.diffBase) {
    target = DiffTarget.refs({ base: flags.diffBase });
  } else if (flags.targets.length > 0) {
    target = flags.targets;
  }

  const scanOptions: ScanOptions = {
    ...(flags.mode ? { mode: flags.mode } : {}),
    ...(target ? { target } : {}),
    ...(flags.excludePaths.length > 0 ? { excludePaths: flags.excludePaths } : {}),
    ...(flags.auth ? { auth: flags.auth } : {}),
    ...(flags.outputDir ? { outputDir: flags.outputDir } : {}),
    ...(flags.maxCostUsd !== undefined ? { maxCostUsd: flags.maxCostUsd } : {}),
    ...(flags.mock ? { mock: true } : {}),
    ...(flags.ownerSuggestions ? { ownerSuggestions: true } : {}),
  };

  return {
    repositoryPath: opts.launch.cwd,
    clientConfig,
    scanOptions,
  };
}

function summarizeScanResult(
  result: Pick<ScanResult, "reportPath" | "findings" | "turnResult">,
): string {
  const finalResponse = result.turnResult?.finalResponse;
  if (typeof finalResponse === "string" && finalResponse.trim()) {
    return finalResponse.trim().slice(0, 400);
  }

  const findings = Array.isArray(result.findings?.findings) ? result.findings.findings : [];
  const counts = new Map<string, number>();
  for (const f of findings) {
    const rawSev: unknown = (f as { severity?: unknown }).severity;
    const sev =
      typeof rawSev === "string"
        ? rawSev.toLowerCase()
        : rawSev && typeof rawSev === "object" && "level" in rawSev && typeof (rawSev as { level?: unknown }).level === "string"
          ? (rawSev as { level: string }).level.toLowerCase()
          : "unknown";
    counts.set(sev, (counts.get(sev) ?? 0) + 1);
  }

  const breakdown = [...counts.entries()]
    .map(([sev, n]) => `${n} ${sev}`)
    .join(", ");
  const header =
    findings.length === 0
      ? "Codex Security scan completed with 0 findings."
      : `Codex Security scan completed with ${findings.length} finding(s) (${breakdown}).`;
  const reportLine = result.reportPath ? ` Report: ${result.reportPath}` : "";
  return `${header}${reportLine}`.slice(0, 400);
}

function buildTurnUsage(
  observedUsage: Readonly<ScanTokenUsage> | undefined,
  observedCost: Readonly<ScanCost> | null | undefined,
): TurnUsage {
  const costUsd = observedCost?.estimatedUsd ?? 0;
  const costPriced = observedCost !== null && observedCost !== undefined && costUsd > 0;

  if (observedUsage) {
    return {
      input_tokens: observedUsage.input_tokens ?? 0,
      output_tokens: observedUsage.output_tokens ?? 0,
      reasoning_tokens: observedUsage.reasoning_output_tokens ?? 0,
      cache_read_tokens: observedUsage.cached_input_tokens ?? 0,
      cache_write_tokens: observedUsage.cache_write_input_tokens ?? 0,
      cost_usd: costUsd,
      cost_priced: costPriced,
    };
  }

  if (observedCost) {
    return {
      input_tokens: observedCost.inputTokens ?? 0,
      output_tokens: observedCost.outputTokens ?? 0,
      reasoning_tokens: 0,
      cache_read_tokens: observedCost.cachedInputTokens ?? 0,
      cache_write_tokens: observedCost.cacheWriteInputTokens ?? 0,
      cost_usd: costUsd,
      cost_priced: costPriced,
    };
  }

  return zeroUsage();
}

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (err: Error) => void;
}

/**
 * Headless executor backed by `@openai/codex-security` (`CodexSecurity`).
 *
 * Translates each headless turn into a `CodexSecurity.run()` scan over the
 * target repository with `scanPrompt`, streaming `onActivity`, `onLifecycle`,
 * `onUsage`, and `onCost` callbacks into `HeadlessTurnEvent`s.
 */
export class CodexSecurityHeadlessExecutor implements HeadlessSession {
  readonly agent = "codex-security";
  readonly threadId: string;

  private readonly config: CodexSecurityRuntimeConfig;
  private readonly clientFactory?: CodexSecurityClientFactory;

  private client?: CodexSecurityClientLike;
  private sessionId?: string;
  private readonly cumulativeUsage: TurnUsage = zeroUsage();

  private readonly queue: QueuedTurn[] = [];
  private draining = false;
  private stopped = false;

  private activeAbort?: AbortController;
  private activeCancelReason = "";

  constructor(opts: CodexSecurityHeadlessExecutorOptions) {
    this.threadId = opts.threadId;
    this.sessionId = opts.sessionId;
    this.clientFactory = opts.clientFactory;
    this.config = buildCodexSecurityConfig({
      launch: opts.launch,
      accessLevel: opts.accessLevel,
      model: opts.model,
      effort: opts.effort,
    });
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  isRunning(): boolean {
    return this.draining;
  }

  sendTurn(
    prompt: string,
    onEvent?: (event: HeadlessTurnEvent) => void,
  ): Promise<HeadlessTurnResult> {
    if (this.stopped) {
      return Promise.reject(
        new CodexSecurityHeadlessError(
          "session_stopped",
          "Codex Security headless session has been stopped",
        ),
      );
    }

    return new Promise<HeadlessTurnResult>((resolve, reject) => {
      this.queue.push({ prompt, onEvent, resolve, reject });
      if (!this.draining) {
        void this.drainQueue();
      }
    });
  }

  async cancel(reason?: string): Promise<void> {
    const cancelMsg = reason ? `Turn cancelled: ${reason}` : "Turn cancelled";
    this.activeCancelReason = cancelMsg;

    while (this.queue.length > 0) {
      const queued = this.queue.shift()!;
      queued.reject(new CodexSecurityHeadlessError("cancelled", cancelMsg, false));
    }

    if (this.activeAbort && !this.activeAbort.signal.aborted) {
      this.activeAbort.abort(new CodexSecurityHeadlessError("cancelled", cancelMsg, false));
    }
  }

  async stopAndFlush(): Promise<{ sessionId?: string; usage?: TurnUsage }> {
    this.stopped = true;
    await this.cancel("session stopped");

    const client = this.client;
    this.client = undefined;
    if (client) {
      try {
        await client.close();
      } catch {
        // Ignore close errors during shutdown.
      }
    }

    return {
      sessionId: this.sessionId,
      usage: { ...this.cumulativeUsage },
    };
  }

  private async ensureClient(): Promise<CodexSecurityClientLike> {
    if (this.client) return this.client;
    this.client = this.clientFactory
      ? await this.clientFactory(this.config)
      : new CodexSecurity(this.config.clientConfig);
    return this.client;
  }

  private async drainQueue(): Promise<void> {
    if (this.draining) return;
    this.draining = true;

    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        if (this.stopped) {
          next.reject(
            new CodexSecurityHeadlessError(
              "session_stopped",
              "Codex Security headless session has been stopped",
            ),
          );
          continue;
        }
        try {
          const result = await this.executeTurn(next.prompt, next.onEvent);
          next.resolve(result);
        } catch (err) {
          next.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private async executeTurn(
    prompt: string,
    onEvent?: (event: HeadlessTurnEvent) => void,
  ): Promise<HeadlessTurnResult> {
    const emit = (event: HeadlessTurnEvent): void => {
      try {
        onEvent?.(event);
      } catch {
        // Never allow observer errors to break scan execution.
      }
    };

    const client = await this.ensureClient();
    const abortController = new AbortController();
    this.activeAbort = abortController;
    this.activeCancelReason = "";

    let emittedSessionInit = false;
    let streamedMessage = false;
    let observedUsage: Readonly<ScanTokenUsage> | undefined;
    let observedCost: Readonly<ScanCost> | undefined;
    const startedTools = new Set<string>();
    const finishedTools = new Set<string>();

    const onLifecycle = (scan: ScanLifecycle): void => {
      if (scan.scanId && !this.sessionId) {
        this.sessionId = scan.scanId;
      }
      if (!emittedSessionInit && scan.scanId) {
        emittedSessionInit = true;
        emit({ type: "session_init", sessionId: scan.scanId });
      }
    };

    const onActivity = (activity: ScanActivity): void => {
      if (activity.kind === "message" && activity.description) {
        streamedMessage = true;
        emit({ type: "text_delta", text: activity.description });
        return;
      }
      if (activity.kind === "command" || activity.kind === "tool") {
        if (!startedTools.has(activity.id)) {
          startedTools.add(activity.id);
          emit({
            type: "tool_use",
            id: activity.id,
            name: activity.kind,
            input: {
              description: activity.description,
              ...(activity.paths.length > 0 ? { paths: activity.paths } : {}),
            },
          });
        }
        if (
          (activity.status === "completed" || activity.status === "failed") &&
          !finishedTools.has(activity.id)
        ) {
          finishedTools.add(activity.id);
          emit({
            type: "tool_result",
            id: activity.id,
            output: activity.description,
            isError: activity.status === "failed",
          });
        }
      }
    };

    try {
      const scanOptions: ScanOptions = {
        ...this.config.scanOptions,
        ...(prompt.trim() ? { scanPrompt: prompt } : {}),
        ...(this.sessionId ? { parentScanId: this.sessionId } : {}),
        signal: abortController.signal,
        onLifecycle,
        onActivity,
        onUsage: (usage) => {
          observedUsage = usage;
        },
        onCost: (cost) => {
          observedCost = cost;
        },
      };

      const result = await client.run(this.config.repositoryPath, scanOptions);

      const resolvedId = result.threadId || result.manifest?.scan?.id || this.sessionId;
      if (resolvedId) {
        this.sessionId = resolvedId;
        if (!emittedSessionInit) {
          emittedSessionInit = true;
          emit({ type: "session_init", sessionId: resolvedId });
        }
      }

      const turnUsage = buildTurnUsage(observedUsage, result.cost ?? observedCost);
      addTurnUsage(this.cumulativeUsage, turnUsage);

      const replyPreview = summarizeScanResult(result);
      if (!streamedMessage && replyPreview) {
        emit({ type: "text_delta", text: replyPreview });
      }

      emit({
        type: "completed",
        sessionId: this.sessionId,
        usage: turnUsage,
        replyPreview,
      });

      return {
        sessionId: this.sessionId,
        usage: turnUsage,
        replyPreview,
      };
    } catch (err) {
      if (abortController.signal.aborted) {
        const msg = this.activeCancelReason || "Codex Security scan cancelled";
        emit({ type: "failed", code: "cancelled", message: msg, retryable: false });
        throw new CodexSecurityHeadlessError("cancelled", msg, false);
      }

      if (err instanceof CodexSecurityHeadlessError) {
        emit({
          type: "failed",
          code: err.code,
          message: err.message,
          retryable: err.retryable,
        });
        throw err;
      }

      const errName = err instanceof Error ? err.name : "CodexSecurityError";
      const errMsg = err instanceof Error ? err.message : String(err);
      const code =
        errName === "AuthenticationRequiredError"
          ? "auth_required"
          : errName === "ScanCostLimitExceededError"
            ? "cost_limit_exceeded"
            : errName === "ScanInterruptedError"
              ? "interrupted"
              : "scan_failed";
      const retryable = isRetryableError(code, errMsg);
      emit({ type: "failed", code, message: errMsg, retryable });
      throw new CodexSecurityHeadlessError(code, errMsg, retryable);
    } finally {
      if (this.activeAbort === abortController) {
        this.activeAbort = undefined;
      }
    }
  }
}
