import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Models, ModelThinkingLevel, Usage } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import {
  AssistantEntry,
  createRegistry,
  defineExtension,
  Harness,
  MemoryStorage,
  type AgentChange,
  type Conversation,
  type ConversationId,
  type ConversationView,
  type Extension,
  type LiveState,
  type ModelRef,
  type Storage,
  type ToolSlot,
  type UsageState,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { CodingTools, createReadTool } from "@earendil-works/pi-durable/tools";
import type { TurnUsage } from "@spaces/types";
import type {
  AccessLevel,
  HeadlessSession,
  HeadlessTurnEvent,
  HeadlessTurnResult,
  InteractiveLaunchSpec,
} from "../../types";

export interface PiDurableRuntimeConfig {
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly model?: ModelRef;
  readonly thinkingLevel: ModelThinkingLevel;
  readonly accessLevel?: AccessLevel;
  readonly readOnly: boolean;
  readonly storageMode: "jsonl" | "memory";
  readonly storageDir?: string;
  readonly instructions?: string;
  readonly maxTurns?: number;
}

export interface PiDurableHarnessFactoryContext {
  readonly config: PiDurableRuntimeConfig;
  readonly threadId: string;
  readonly sessionId?: string;
}

export interface PiDurableHarnessBundle {
  readonly harness: Harness;
  readonly close?: () => Promise<void>;
}

/**
 * Factory creating a `Harness` instance (defaults to `@earendil-works/pi-durable`
 * `Harness.open` with `builtinModels()`, `NodeExecutionEnv`, and JSONL or memory storage).
 */
export type PiDurableHarnessFactory = (
  ctx: PiDurableHarnessFactoryContext,
) => Promise<PiDurableHarnessBundle> | PiDurableHarnessBundle;

export interface PiDurableHeadlessExecutorOptions {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
  /** Optional custom `Models` collection (defaults to `builtinModels()`). */
  models?: Models;
  /** Optional custom `Storage` backend (overrides JSONL/memory storage). */
  storage?: Storage;
  /** Optional factory override for constructing the Harness (primarily for tests). */
  harnessFactory?: PiDurableHarnessFactory;
}

export class PiDurableHeadlessError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "PiDurableHeadlessError";
    this.code = code;
    this.retryable = retryable;
  }
}

const VALID_THINKING_LEVELS = new Set<ModelThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeThinkingLevel(effort?: string): ModelThinkingLevel {
  if (!effort) return "off";
  const normalized = effort.trim().toLowerCase();
  if (normalized === "none" || normalized === "disabled") return "off";
  if (normalized === "max" || normalized === "ultra" || normalized === "persistent") {
    return "xhigh";
  }
  if (VALID_THINKING_LEVELS.has(normalized as ModelThinkingLevel)) {
    return normalized as ModelThinkingLevel;
  }
  return "off";
}

function inferProviderForModelId(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (lower.startsWith("claude")) return "anthropic";
  if (lower.startsWith("gemini")) return "google";
  if (lower.startsWith("grok")) return "xai";
  if (lower.startsWith("deepseek")) return "deepseek";
  if (lower.startsWith("kimi") || lower.startsWith("moonshot")) return "moonshotai";
  if (lower.startsWith("mistral") || lower.startsWith("codestral") || lower.startsWith("devstral")) {
    return "mistral";
  }
  return "openai";
}

export function parsePiDurableModelRef(
  model?: string,
  explicitProvider?: string,
): ModelRef | undefined {
  const raw = model?.trim();
  if (!raw) return undefined;

  if (explicitProvider?.trim()) {
    return { provider: explicitProvider.trim(), modelId: raw };
  }

  const slashIdx = raw.indexOf("/");
  if (slashIdx > 0 && slashIdx < raw.length - 1) {
    return {
      provider: raw.slice(0, slashIdx).trim(),
      modelId: raw.slice(slashIdx + 1).trim(),
    };
  }

  const colonIdx = raw.indexOf(":");
  if (colonIdx > 0 && colonIdx < raw.length - 1) {
    return {
      provider: raw.slice(0, colonIdx).trim(),
      modelId: raw.slice(colonIdx + 1).trim(),
    };
  }

  return {
    provider: inferProviderForModelId(raw),
    modelId: raw,
  };
}

function buildProcessEnv(launch: InteractiveLaunchSpec): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  for (const key of launch.unsetEnv) {
    delete env[key];
  }
  for (const [key, value] of Object.entries(launch.env)) {
    env[key] = value;
  }
  return env;
}

interface ParsedArgvFlags {
  provider?: string;
  model?: string;
  effort?: string;
  storageDir?: string;
  memoryMode?: boolean;
  maxTurns?: number;
  instructions?: string;
}

function parseArgvFlags(argv: readonly string[]): ParsedArgvFlags {
  const parsed: ParsedArgvFlags = {};
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    const next = argv[i + 1];

    if ((arg === "--provider" || arg === "-p") && next) {
      parsed.provider = next;
      i += 1;
    } else if (arg.startsWith("--provider=")) {
      parsed.provider = arg.slice("--provider=".length);
    } else if ((arg === "--model" || arg === "-m") && next) {
      parsed.model = next;
      i += 1;
    } else if (arg.startsWith("--model=")) {
      parsed.model = arg.slice("--model=".length);
    } else if ((arg === "--thinking" || arg === "--effort") && next) {
      parsed.effort = next;
      i += 1;
    } else if (arg.startsWith("--thinking=")) {
      parsed.effort = arg.slice("--thinking=".length);
    } else if (arg.startsWith("--effort=")) {
      parsed.effort = arg.slice("--effort=".length);
    } else if ((arg === "--storage-dir" || arg === "--session-dir") && next) {
      parsed.storageDir = next;
      i += 1;
    } else if (arg.startsWith("--storage-dir=")) {
      parsed.storageDir = arg.slice("--storage-dir=".length);
    } else if (arg.startsWith("--session-dir=")) {
      parsed.storageDir = arg.slice("--session-dir=".length);
    } else if (arg === "--memory" || arg === "--no-session") {
      parsed.memoryMode = true;
    } else if (arg === "--max-turns" && next) {
      const n = Number.parseInt(next, 10);
      if (Number.isInteger(n) && n >= 1) parsed.maxTurns = n;
      i += 1;
    } else if (arg.startsWith("--max-turns=")) {
      const n = Number.parseInt(arg.slice("--max-turns=".length), 10);
      if (Number.isInteger(n) && n >= 1) parsed.maxTurns = n;
    } else if ((arg === "--instructions" || arg === "--system-prompt") && next) {
      parsed.instructions = next;
      i += 1;
    } else if (arg.startsWith("--instructions=")) {
      parsed.instructions = arg.slice("--instructions=".length);
    }
  }
  return parsed;
}

function sanitizeStorageKey(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  if (cleaned.length > 0 && cleaned.length <= 64) {
    return cleaned;
  }
  return createHash("sha256").update(raw).digest("hex").slice(0, 24);
}

/**
 * Translates a spacesd `InteractiveLaunchSpec` + headless options into a
 * `@earendil-works/pi-durable` runtime configuration.
 */
export function buildPiDurableConfig(opts: {
  threadId: string;
  launch: InteractiveLaunchSpec;
  sessionId?: string;
  accessLevel?: AccessLevel;
  model?: string;
  effort?: string;
}): PiDurableRuntimeConfig {
  const env = buildProcessEnv(opts.launch);
  const flags = parseArgvFlags(opts.launch.argv);

  const model = parsePiDurableModelRef(opts.model ?? flags.model, flags.provider);
  const thinkingLevel = normalizeThinkingLevel(opts.effort ?? flags.effort);
  const readOnly = opts.accessLevel === "read-only";
  const storageMode = flags.memoryMode ? "memory" : "jsonl";

  let storageDir: string | undefined;
  if (storageMode === "jsonl") {
    const explicitDir = flags.storageDir ?? env.PI_DURABLE_STORAGE_DIR;
    if (explicitDir) {
      storageDir = explicitDir;
    } else {
      const baseHome = env.PI_DURABLE_HOME || path.join(os.homedir(), ".pi-durable");
      const key = sanitizeStorageKey(opts.sessionId || opts.threadId);
      storageDir = path.join(baseHome, "sessions", key);
    }
  }

  const readOnlyNote = readOnly
    ? "Operate in read-only mode: inspect files and answer questions without modifying files or executing state-changing commands."
    : undefined;
  const instructions = [readOnlyNote, flags.instructions].filter(Boolean).join("\n\n") || undefined;

  return {
    cwd: opts.launch.cwd,
    env,
    ...(model ? { model } : {}),
    thinkingLevel,
    ...(opts.accessLevel ? { accessLevel: opts.accessLevel } : {}),
    readOnly,
    storageMode,
    ...(storageDir ? { storageDir } : {}),
    ...(instructions ? { instructions } : {}),
    ...(flags.maxTurns ? { maxTurns: flags.maxTurns } : {}),
  };
}

function createReadOnlyCodingTools(): Extension {
  return defineExtension({
    name: "coding-tools-readonly",
    tools: [createReadTool()],
  });
}

function extractTextFromAssistantMessage(message: unknown): string {
  if (!isRecord(message)) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("");
}

function extractUsageFromAssistantMessage(message: unknown): TurnUsage | null {
  if (!isRecord(message) || !isRecord(message.usage)) return null;
  const u = message.usage as Partial<Usage>;
  const input = typeof u.input === "number" ? u.input : 0;
  const output = typeof u.output === "number" ? u.output : 0;
  const cacheRead = typeof u.cacheRead === "number" ? u.cacheRead : 0;
  const cacheWrite = typeof u.cacheWrite === "number" ? u.cacheWrite : 0;
  const totalCost = isRecord(u.cost) && typeof u.cost.total === "number" ? u.cost.total : 0;
  return {
    input_tokens: input,
    output_tokens: output,
    reasoning_tokens: 0,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    cost_usd: totalCost,
    cost_priced: totalCost > 0,
  };
}

function sumUsageState(state: UsageState | undefined): TurnUsage {
  const total = zeroUsage();
  if (!state) return total;
  const buckets = [...Object.values(state.models ?? {}), ...Object.values(state.tools ?? {})];
  for (const raw of buckets) {
    if (!isRecord(raw)) continue;
    const input = typeof raw.input === "number" ? raw.input : 0;
    const output = typeof raw.output === "number" ? raw.output : 0;
    const cacheRead = typeof raw.cacheRead === "number" ? raw.cacheRead : 0;
    const cacheWrite = typeof raw.cacheWrite === "number" ? raw.cacheWrite : 0;
    const costObj = isRecord(raw.cost) ? raw.cost : undefined;
    const totalCost = typeof costObj?.total === "number" ? costObj.total : 0;
    total.input_tokens += input;
    total.output_tokens += output;
    total.cache_read_tokens += cacheRead;
    total.cache_write_tokens += cacheWrite;
    total.cost_usd += totalCost;
    if (totalCost > 0) total.cost_priced = true;
  }
  return total;
}

function diffTurnUsage(after: TurnUsage, before: TurnUsage): TurnUsage {
  const cost = Math.max(0, after.cost_usd - before.cost_usd);
  return {
    input_tokens: Math.max(0, after.input_tokens - before.input_tokens),
    output_tokens: Math.max(0, after.output_tokens - before.output_tokens),
    reasoning_tokens: Math.max(0, after.reasoning_tokens - before.reasoning_tokens),
    cache_read_tokens: Math.max(0, after.cache_read_tokens - before.cache_read_tokens),
    cache_write_tokens: Math.max(0, after.cache_write_tokens - before.cache_write_tokens),
    cost_usd: cost,
    cost_priced: cost > 0 || (after.cost_priced && !before.cost_priced),
  };
}

function isRetryableFailure(reason: string, detail?: string): boolean {
  if (reason === "interrupted") return true;
  const text = `${reason} ${detail ?? ""}`.toLowerCase();
  return (
    text.includes("429") ||
    text.includes("rate limit") ||
    text.includes("rate_limit") ||
    text.includes("overloaded") ||
    text.includes("timeout") ||
    text.includes("timed out") ||
    text.includes("502") ||
    text.includes("503") ||
    text.includes("504") ||
    text.includes("econnreset") ||
    text.includes("temporarily unavailable")
  );
}

function formatDetail(detail: unknown, fallback: string): string {
  if (typeof detail === "string" && detail.trim()) return detail;
  if (detail !== undefined && detail !== null) {
    try {
      return JSON.stringify(detail);
    } catch {
      return String(detail);
    }
  }
  return fallback;
}

interface QueuedTurn {
  prompt: string;
  onEvent?: (event: HeadlessTurnEvent) => void;
  resolve: (result: HeadlessTurnResult) => void;
  reject: (err: Error) => void;
}

/**
 * Headless executor backed by `@earendil-works/pi-durable` (`Harness`).
 *
 * Drives durable conversations with persistent JSONL (or memory) storage,
 * `NodeExecutionEnv` + `CodingTools` (or read-only `read` tool), live
 * streaming via `Conversation.watch()`, serialized turns, and durable
 * cancellation via `Conversation.abort()`.
 */
export class PiDurableHeadlessExecutor implements HeadlessSession {
  readonly agent = "pi-durable";
  readonly threadId: string;

  private readonly config: PiDurableRuntimeConfig;
  private readonly customModels?: Models;
  private readonly customStorage?: Storage;
  private readonly harnessFactory?: PiDurableHarnessFactory;

  private sessionId?: string;
  private bundle?: PiDurableHarnessBundle;
  private conversation?: Conversation;
  private initPromise?: Promise<Conversation>;
  private readonly cumulativeUsage: TurnUsage = zeroUsage();

  private readonly queue: QueuedTurn[] = [];
  private draining = false;
  private stopped = false;

  private activeCancelled = false;
  private activeCancelReason = "";

  constructor(opts: PiDurableHeadlessExecutorOptions) {
    this.threadId = opts.threadId;
    this.sessionId = opts.sessionId;
    this.customModels = opts.models;
    this.customStorage = opts.storage;
    this.harnessFactory = opts.harnessFactory;
    this.config = buildPiDurableConfig({
      threadId: opts.threadId,
      launch: opts.launch,
      sessionId: opts.sessionId,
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
        new PiDurableHeadlessError("session_stopped", "Pi Durable headless session has been stopped"),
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
    this.activeCancelled = true;
    this.activeCancelReason = cancelMsg;

    while (this.queue.length > 0) {
      const queued = this.queue.shift()!;
      queued.reject(new PiDurableHeadlessError("cancelled", cancelMsg, false));
    }

    if (this.conversation) {
      try {
        await this.conversation.abort(BACKGROUND_CONTEXT);
      } catch {
        // Ignore abort errors on already-idle or closed conversations.
      }
    }
  }

  async stopAndFlush(): Promise<{ sessionId?: string; usage?: TurnUsage }> {
    this.stopped = true;
    await this.cancel("session stopped");

    const bundle = this.bundle;
    this.bundle = undefined;
    this.conversation = undefined;
    this.initPromise = undefined;

    if (bundle) {
      try {
        await bundle.harness.close(BACKGROUND_CONTEXT);
      } catch {
        // Ignore close errors during shutdown.
      }
      if (bundle.close) {
        try {
          await bundle.close();
        } catch {
          // Ignore secondary cleanup errors.
        }
      }
    }

    return {
      sessionId: this.sessionId,
      usage: { ...this.cumulativeUsage },
    };
  }

  private async ensureConversation(
    emit?: (event: HeadlessTurnEvent) => void,
  ): Promise<Conversation> {
    if (this.conversation) return this.conversation;
    if (!this.initPromise) {
      this.initPromise = this.openConversation(emit).catch((err) => {
        this.initPromise = undefined;
        throw err;
      });
    }
    return this.initPromise;
  }

  private async openConversation(
    emit?: (event: HeadlessTurnEvent) => void,
  ): Promise<Conversation> {
    const bundle = this.harnessFactory
      ? await this.harnessFactory({
          config: this.config,
          threadId: this.threadId,
          sessionId: this.sessionId,
        })
      : await this.openDefaultHarness();

    this.bundle = bundle;

    const agentChange: AgentChange = {
      ...(this.config.model ? { model: this.config.model } : {}),
      thinkingLevel: this.config.thinkingLevel,
      cwd: this.config.cwd,
      ...(this.config.instructions ? { instructions: this.config.instructions } : {}),
      ...(this.config.maxTurns ? { maxTurns: this.config.maxTurns } : {}),
    };

    let conv: Conversation | undefined;
    if (this.sessionId) {
      const numericId = Number(this.sessionId);
      if (Number.isInteger(numericId) && numericId > 0) {
        conv = await bundle.harness.conversation(
          numericId as ConversationId,
          BACKGROUND_CONTEXT,
        );
        if (conv) {
          await conv.configure(agentChange, BACKGROUND_CONTEXT);
        }
      }
    }

    if (!conv) {
      conv = await bundle.harness.root(BACKGROUND_CONTEXT, { agent: agentChange });
    }

    this.conversation = conv;
    this.sessionId = String(conv.id);
    emit?.({ type: "session_init", sessionId: this.sessionId });
    return conv;
  }

  private async openDefaultHarness(): Promise<PiDurableHarnessBundle> {
    const registry = createRegistry();
    registry.install(this.config.readOnly ? createReadOnlyCodingTools() : CodingTools);

    const models = this.customModels ?? builtinModels();

    let storage: Storage;
    if (this.customStorage) {
      storage = this.customStorage;
    } else if (this.config.storageMode === "memory" || !this.config.storageDir) {
      storage = new MemoryStorage();
    } else {
      mkdirSync(this.config.storageDir, { recursive: true });
      storage = await openNodeJsonlStorage(this.config.storageDir, BACKGROUND_CONTEXT);
    }

    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        env: (target) =>
          new NodeExecutionEnv({
            cwd: target.cwd || this.config.cwd,
            shellEnv: this.config.env,
          }),
      },
      BACKGROUND_CONTEXT,
    );

    return { harness };
  }

  private async drainQueue(): Promise<void> {
    if (this.draining) return;
    this.draining = true;

    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        if (this.stopped) {
          next.reject(
            new PiDurableHeadlessError(
              "session_stopped",
              "Pi Durable headless session has been stopped",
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
        // Never allow observer callback errors to break execution.
      }
    };

    this.activeCancelled = false;
    this.activeCancelReason = "";

    const conversation = await this.ensureConversation(emit);

    const watch = await conversation.watch(BACKGROUND_CONTEXT);
    const initialUsageState = watch.value.docs["pi.usage"] as UsageState | undefined;
    const usageBefore = sumUsageState(initialUsageState);

    let streamedText = "";
    const startedTools = new Set<string>();
    const finishedTools = new Set<string>();

    const handleView = (view: ConversationView): void => {
      const live = view.docs["pi.live"] as LiveState | undefined;
      if (!live) return;

      const partialText = extractTextFromAssistantMessage(live.generation?.message);
      if (partialText.length > streamedText.length && partialText.startsWith(streamedText)) {
        const delta = partialText.slice(streamedText.length);
        streamedText = partialText;
        if (delta) {
          emit({ type: "text_delta", text: delta });
        }
      }

      if (Array.isArray(live.tools)) {
        for (const slot of live.tools as ToolSlot[]) {
          if (
            (slot.status === "running" || slot.status === "done") &&
            !startedTools.has(slot.callId)
          ) {
            startedTools.add(slot.callId);
            emit({
              type: "tool_use",
              id: slot.callId,
              name: slot.name,
            });
          }
          if (slot.status === "done" && !finishedTools.has(slot.callId)) {
            finishedTools.add(slot.callId);
            emit({
              type: "tool_result",
              id: slot.callId,
              ...(slot.output !== undefined ? { output: slot.output } : {}),
            });
          }
        }
      }
    };

    watch.start(async (call) => {
      if (call.kind === "value") {
        handleView(call.value);
      }
    });

    try {
      const submission = await conversation.submit(
        { type: "input", content: prompt },
        BACKGROUND_CONTEXT,
      );
      const settled = await submission.wait(BACKGROUND_CONTEXT);

      // Process any final view revision before stopping the watch.
      handleView(watch.value);
      const usageAfter = sumUsageState(watch.value.docs["pi.usage"] as UsageState | undefined);

      if (settled.status === "done" && settled.type === "input") {
        const answerEntry = await conversation.commit(
          (tx) => tx.entry(AssistantEntry, settled.answer),
          BACKGROUND_CONTEXT,
        );
        const assistantMessage = answerEntry?.model?.[0] as AssistantMessage | undefined;
        const finalText = extractTextFromAssistantMessage(assistantMessage);

        if (finalText.length > streamedText.length) {
          const tail = finalText.startsWith(streamedText)
            ? finalText.slice(streamedText.length)
            : finalText;
          if (tail) {
            emit({ type: "text_delta", text: tail });
          }
          streamedText = finalText;
        }

        const usageDelta = diffTurnUsage(usageAfter, usageBefore);
        const fallbackUsage = extractUsageFromAssistantMessage(assistantMessage);
        const turnUsage =
          usageDelta.input_tokens > 0 ||
          usageDelta.output_tokens > 0 ||
          usageDelta.cache_read_tokens > 0 ||
          usageDelta.cost_usd > 0
            ? usageDelta
            : (fallbackUsage ?? zeroUsage());

        addTurnUsage(this.cumulativeUsage, turnUsage);

        const replyPreview = streamedText.trim().slice(0, 400);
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
      }

      // Unanswered / failed / aborted
      const reason =
        settled.status === "unanswered" ? settled.reason : "unknown_settlement";
      const detail =
        settled.status === "unanswered"
          ? formatDetail(settled.detail, `Pi Durable turn ended: ${reason}`)
          : `Pi Durable turn ended unexpectedly`;

      if (this.activeCancelled || reason === "aborted") {
        const msg = this.activeCancelReason || "Pi Durable turn cancelled";
        emit({ type: "failed", code: "cancelled", message: msg, retryable: false });
        throw new PiDurableHeadlessError("cancelled", msg, false);
      }

      const retryable = isRetryableFailure(reason, detail);
      emit({ type: "failed", code: reason, message: detail, retryable });
      throw new PiDurableHeadlessError(reason, detail, retryable);
    } finally {
      try {
        await watch.stop();
      } catch {
        // Ignore watch stop errors.
      }
    }
  }
}
