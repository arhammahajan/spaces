import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { defaultSpacesDir } from "../plugins/profiles";

export const LITELLM_PRICING_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
export const PRICING_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const PRICING_FETCH_TIMEOUT_MS = 5_000;
export const MAX_PRICING_RESPONSE_BYTES = 32 * 1024 * 1024; // 32 MiB safety cap

export type SpeedTier = "standard" | "fast" | "ultrafast";

export interface TokenRateTier {
  inputPerToken: number;
  outputPerToken: number;
  cacheReadPerToken: number;
  cacheWritePerToken: number;
}

export interface ModelRate extends TokenRateTier {
  maxInputTokens?: number;
  fast?: TokenRateTier;
  ultrafast?: TokenRateTier;
}

export interface TokenCostInput {
  uncachedInput: number;
  cachedInput: number;
  cacheCreation: number;
  outputTokens: number;
}

export interface CostEstimate {
  costUsd: number;
  cacheSavingsUsd: number;
  priced: boolean;
}

export interface RateLookup {
  isLoaded(): boolean;
  lookup(model: string): ModelRate | null;
  estimateCost(
    model: string,
    tokens: TokenCostInput,
    speed?: SpeedTier,
  ): CostEstimate;
}

export interface LiteLlmPricingServiceOptions {
  spacesDir?: string;
  cachePath?: string;
  url?: string;
  ttlMs?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  disableRemote?: boolean;
}

const KNOWN_PROVIDER_PREFIXES = [
  "anthropic/",
  "openai/",
  "google/",
  "vertex_ai/",
] as const;

const UNPRICEABLE_MODELS = new Set([
  "<synthetic>",
  "synthetic",
  "opus",
  "sonnet",
  "haiku",
  "fable",
]);

const UNPRICED_ESTIMATE: CostEstimate = Object.freeze({
  costUsd: 0,
  cacheSavingsUsd: 0,
  priced: false,
});

function stripDateSuffix(value: string): string {
  if (value.length > 9 && value[value.length - 9] === "-") {
    const tail = value.slice(value.length - 8);
    if (/^\d{8}$/u.test(tail)) {
      return value.slice(0, value.length - 9);
    }
  }
  return value;
}

function claudeDotToDash(value: string): string {
  if (value.startsWith("claude-")) {
    return value.replaceAll(".", "-");
  }
  const slashIdx = value.lastIndexOf("/");
  if (slashIdx >= 0 && value.slice(slashIdx + 1).startsWith("claude-")) {
    return `${value.slice(0, slashIdx + 1)}${value.slice(slashIdx + 1).replaceAll(".", "-")}`;
  }
  return value;
}

/**
 * Normalizes a model identifier by lowercasing, stripping provider prefixes
 * (`anthropic/`, `openai/`, `google/`, `vertex_ai/`), removing `[1m]`,
 * stripping trailing `-YYYYMMDD` date stamps, and converting dots to dashes
 * for Claude model version numbers.
 */
export function normalizeModelName(model: string): string {
  let out = model.trim().toLowerCase();
  if (!out) {
    return "";
  }
  out = out.replaceAll("[1m]", "").trim();
  for (const prefix of KNOWN_PROVIDER_PREFIXES) {
    if (out.startsWith(prefix)) {
      out = out.slice(prefix.length).trim();
      break;
    }
  }
  out = stripDateSuffix(out);
  out = claudeDotToDash(out);
  return out;
}

function isUnpriceableModel(model: string): boolean {
  const norm = model.trim().toLowerCase();
  if (!norm) {
    return true;
  }
  if (UNPRICEABLE_MODELS.has(norm)) {
    return true;
  }
  const slashIdx = norm.lastIndexOf("/");
  if (slashIdx >= 0 && slashIdx + 1 < norm.length) {
    if (UNPRICEABLE_MODELS.has(norm.slice(slashIdx + 1))) {
      return true;
    }
  }
  return false;
}

function buildLookupCandidates(rawModel: string): string[] {
  const raw = rawModel.trim().toLowerCase();
  if (!raw) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (candidate: string) => {
    const trimmed = candidate.trim();
    if (!trimmed || seen.has(trimmed)) {
      return;
    }
    seen.add(trimmed);
    out.push(trimmed);
  };

  add(raw);
  const cleaned = raw.replaceAll("[1m]", "").trim();
  add(cleaned);
  add(stripDateSuffix(cleaned));

  const slashIdx = cleaned.lastIndexOf("/");
  if (slashIdx >= 0 && slashIdx + 1 < cleaned.length) {
    const bare = cleaned.slice(slashIdx + 1);
    add(bare);
    add(stripDateSuffix(bare));
  }

  add(normalizeModelName(raw));

  const snapshot = out.slice();
  for (const candidate of snapshot) {
    add(claudeDotToDash(candidate));
  }

  return out;
}

function validNonNegativeRate(val: unknown): number | null {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    return null;
  }
  return val;
}

function validPositiveInt(val: unknown): number | undefined {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
    return undefined;
  }
  return Math.floor(val);
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function buildTierRates(
  inVal: unknown,
  outVal: unknown,
  cacheReadVal: unknown,
  cacheWriteVal: unknown,
): TokenRateTier | null {
  const inputPerToken = validNonNegativeRate(inVal);
  const outputPerToken = validNonNegativeRate(outVal);
  if (inputPerToken === null || outputPerToken === null) {
    return null;
  }
  const cacheReadPerToken = validNonNegativeRate(cacheReadVal) ?? inputPerToken;
  const cacheWritePerToken = validNonNegativeRate(cacheWriteVal) ?? inputPerToken;
  return {
    inputPerToken,
    outputPerToken,
    cacheReadPerToken,
    cacheWritePerToken,
  };
}

function floatEqual(a: number, b: number): boolean {
  const diff = Math.abs(a - b);
  if (diff <= 1e-15) {
    return true;
  }
  const maxVal = Math.max(Math.abs(a), Math.abs(b));
  return diff <= maxVal * 1e-9;
}

function tiersEqual(a: TokenRateTier | undefined, b: TokenRateTier | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    floatEqual(a.inputPerToken, b.inputPerToken) &&
    floatEqual(a.outputPerToken, b.outputPerToken) &&
    floatEqual(a.cacheReadPerToken, b.cacheReadPerToken) &&
    floatEqual(a.cacheWritePerToken, b.cacheWritePerToken)
  );
}

function ratesEqual(a: ModelRate, b: ModelRate): boolean {
  return (
    tiersEqual(a, b) &&
    tiersEqual(a.fast, b.fast) &&
    tiersEqual(a.ultrafast, b.ultrafast) &&
    a.maxInputTokens === b.maxInputTokens
  );
}

interface ParsedRateCatalog {
  entries: Map<string, ModelRate>;
  aliases: Map<string, ModelRate>;
}

/**
 * Parses LiteLLM `model_prices_and_context_window.json` payload into a lookup catalog.
 * Returns `null` if the payload is empty, invalid JSON, or contains no valid model rates.
 */
export function parseLiteLlmCatalog(rawJson: string): ParsedRateCatalog | null {
  if (!rawJson || !rawJson.trim()) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }

  const entries = new Map<string, ModelRate>();

  for (const [rawKey, rawVal] of Object.entries(parsed)) {
    const key = rawKey.trim().toLowerCase();
    if (!key || key === "sample_spec" || !isRecord(rawVal)) {
      continue;
    }

    const standard = buildTierRates(
      rawVal.input_cost_per_token,
      rawVal.output_cost_per_token,
      rawVal.cache_read_input_token_cost,
      rawVal.cache_creation_input_token_cost,
    );
    if (!standard) {
      continue;
    }

    const rate: ModelRate = {
      ...standard,
    };

    const maxInputTokens = validPositiveInt(rawVal.max_input_tokens);
    if (maxInputTokens !== undefined) {
      rate.maxInputTokens = maxInputTokens;
    }

    const providerSpecific = isRecord(rawVal.provider_specific_entry)
      ? rawVal.provider_specific_entry
      : null;

    const fastPriority = buildTierRates(
      rawVal.input_cost_per_token_priority,
      rawVal.output_cost_per_token_priority,
      rawVal.cache_read_input_token_cost_priority,
      rawVal.cache_creation_input_token_cost_priority,
    );
    if (fastPriority) {
      rate.fast = fastPriority;
    } else if (providerSpecific && isRecord(providerSpecific.fast)) {
      const fastOverride = buildTierRates(
        providerSpecific.fast.input_cost_per_token,
        providerSpecific.fast.output_cost_per_token,
        providerSpecific.fast.cache_read_input_token_cost,
        providerSpecific.fast.cache_creation_input_token_cost,
      );
      if (fastOverride) {
        rate.fast = fastOverride;
      }
    }

    const ultrafastDirect = buildTierRates(
      rawVal.input_cost_per_token_ultrafast,
      rawVal.output_cost_per_token_ultrafast,
      rawVal.cache_read_input_token_cost_ultrafast,
      rawVal.cache_creation_input_token_cost_ultrafast,
    );
    if (ultrafastDirect) {
      rate.ultrafast = ultrafastDirect;
    } else if (providerSpecific && isRecord(providerSpecific.ultrafast)) {
      const ufOverride = buildTierRates(
        providerSpecific.ultrafast.input_cost_per_token,
        providerSpecific.ultrafast.output_cost_per_token,
        providerSpecific.ultrafast.cache_read_input_token_cost,
        providerSpecific.ultrafast.cache_creation_input_token_cost,
      );
      if (ufOverride) {
        rate.ultrafast = ufOverride;
      }
    }

    entries.set(key, rate);
  }

  if (entries.size === 0) {
    return null;
  }

  // Build unambiguous bare-model aliases from provider/model entries.
  const aliasCandidates = new Map<string, { rate: ModelRate; ambiguous: boolean }>();
  for (const [key, rate] of entries.entries()) {
    const slashIdx = key.lastIndexOf("/");
    if (slashIdx < 0 || slashIdx + 1 >= key.length) {
      continue;
    }
    const bare = key.slice(slashIdx + 1);
    if (entries.has(bare)) {
      continue;
    }
    const existing = aliasCandidates.get(bare);
    if (!existing) {
      aliasCandidates.set(bare, { rate, ambiguous: false });
    } else if (!existing.ambiguous && !ratesEqual(existing.rate, rate)) {
      existing.ambiguous = true;
    }
  }

  const aliases = new Map<string, ModelRate>();
  for (const [bare, cand] of aliasCandidates.entries()) {
    if (!cand.ambiguous) {
      aliases.set(bare, cand.rate);
    }
  }

  return { entries, aliases };
}

function writeFileAtomic0600(filePath: string, data: string): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.tmp-litellm-pricing-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  try {
    writeFileSync(tmpPath, data, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failures.
    }
    throw err;
  }
}

/**
 * Dynamic LiteLLM pricing service with atomic `0600` disk caching and zero
 * hardcoded static model USD rates.
 */
export class LiteLlmPricingService implements RateLookup {
  readonly cachePath: string;
  private readonly url: string;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;
  private readonly disableRemote: boolean;
  private catalog: ParsedRateCatalog | null = null;

  constructor(opts: LiteLlmPricingServiceOptions = {}) {
    const baseDir = opts.spacesDir?.trim() || defaultSpacesDir();
    this.cachePath =
      opts.cachePath?.trim() || path.join(baseDir, "litellm-pricing-cache.json");
    this.url = opts.url?.trim() || LITELLM_PRICING_URL;
    this.ttlMs = opts.ttlMs ?? PRICING_CACHE_TTL_MS;
    this.timeoutMs = opts.timeoutMs ?? PRICING_FETCH_TIMEOUT_MS;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.nowFn = opts.nowFn ?? Date.now;
    this.disableRemote = opts.disableRemote ?? false;
  }

  isLoaded(): boolean {
    return this.catalog !== null && this.catalog.entries.size > 0;
  }

  /**
   * Synchronously reads and parses any existing disk cache (fresh or stale)
   * without performing network I/O. Returns `{ loaded, fresh }`.
   */
  readDiskCache(): { catalog: ParsedRateCatalog | null; fresh: boolean } {
    try {
      const st = lstatSync(this.cachePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { catalog: null, fresh: false };
      }
      const raw = readFileSync(this.cachePath, "utf8");
      const parsed = parseLiteLlmCatalog(raw);
      if (!parsed) {
        return { catalog: null, fresh: false };
      }
      const ageMs = this.nowFn() - st.mtimeMs;
      const fresh = ageMs < this.ttlMs;
      return { catalog: parsed, fresh };
    } catch {
      return { catalog: null, fresh: false };
    }
  }

  /**
   * Loads rates from disk cache when fresh (< 24h), otherwise fetches from
   * LiteLLM (5s timeout) and atomically persists the `0600` cache. Falls back
   * to any stale disk cache on network failure; never uses hardcoded rates.
   */
  async load(force = false): Promise<boolean> {
    const { catalog: cached, fresh } = this.readDiskCache();
    if (cached) {
      this.catalog = cached;
    }

    if ((fresh && !force) || this.disableRemote) {
      return this.isLoaded();
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`LiteLLM pricing fetch timeout (${this.timeoutMs}ms)`));
    }, this.timeoutMs);

    try {
      const resp = await this.fetchFn(this.url, {
        method: "GET",
        signal: controller.signal,
      });
      if (!resp.ok) {
        return this.isLoaded();
      }
      const buf = new Uint8Array(await resp.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > MAX_PRICING_RESPONSE_BYTES) {
        return this.isLoaded();
      }
      const text = new TextDecoder("utf-8").decode(buf);
      const parsed = parseLiteLlmCatalog(text);
      if (!parsed) {
        return this.isLoaded();
      }

      this.catalog = parsed;
      try {
        writeFileAtomic0600(this.cachePath, text);
      } catch {
        // Non-fatal: in-memory catalog is still usable.
      }
      return true;
    } catch {
      return this.isLoaded();
    } finally {
      clearTimeout(timer);
    }
  }

  lookup(model: string): ModelRate | null {
    if (!this.catalog || isUnpriceableModel(model)) {
      return null;
    }
    const candidates = buildLookupCandidates(model);
    for (const candidate of candidates) {
      const direct = this.catalog.entries.get(candidate);
      if (direct) {
        return direct;
      }
    }
    for (const candidate of candidates) {
      const alias = this.catalog.aliases.get(candidate);
      if (alias) {
        return alias;
      }
    }
    return null;
  }

  estimateCost(
    model: string,
    tokens: TokenCostInput,
    speed: SpeedTier = "standard",
  ): CostEstimate {
    if (!this.isLoaded()) {
      return { ...UNPRICED_ESTIMATE };
    }
    const rate = this.lookup(model);
    if (!rate) {
      return { ...UNPRICED_ESTIMATE };
    }

    let tier: TokenRateTier = rate;
    if (speed === "fast" && rate.fast) {
      tier = rate.fast;
    } else if (speed === "ultrafast" && rate.ultrafast) {
      tier = rate.ultrafast;
    }

    const uncachedInput = Math.max(0, tokens.uncachedInput || 0);
    const cachedInput = Math.max(0, tokens.cachedInput || 0);
    const cacheCreation = Math.max(0, tokens.cacheCreation || 0);
    const outputTokens = Math.max(0, tokens.outputTokens || 0);

    const rawCost =
      uncachedInput * tier.inputPerToken +
      cachedInput * tier.cacheReadPerToken +
      cacheCreation * tier.cacheWritePerToken +
      outputTokens * tier.outputPerToken;
    const costUsd = Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : 0;

    let cacheSavingsUsd = 0;
    if (cachedInput > 0 && tier.inputPerToken > tier.cacheReadPerToken) {
      const rawSavings = cachedInput * (tier.inputPerToken - tier.cacheReadPerToken);
      if (Number.isFinite(rawSavings) && rawSavings > 0) {
        cacheSavingsUsd = rawSavings;
      }
    }

    return {
      costUsd,
      cacheSavingsUsd,
      priced: true,
    };
  }
}

/**
 * Resolves the context window size for a model:
 * 1. LiteLLM `maxInputTokens` when `rateLookup` is loaded and matches `model` (or `configuredModel`)
 * 2. `1_000_000` when `[1m]` is present in `model`/`configuredModel` or `(maxCtx ?? 0) > 200_000`
 * 3. `200_000` otherwise
 */
export function contextWindowForModel(
  model: string,
  configuredModel?: string,
  maxCtx?: number,
  rateLookup?: RateLookup,
): number {
  if (rateLookup?.isLoaded()) {
    const primary = model.trim() ? rateLookup.lookup(model) : null;
    if (primary?.maxInputTokens && primary.maxInputTokens > 0) {
      return primary.maxInputTokens;
    }
    if (configuredModel?.trim()) {
      const configured = rateLookup.lookup(configuredModel);
      if (configured?.maxInputTokens && configured.maxInputTokens > 0) {
        return configured.maxInputTokens;
      }
    }
  }

  const lowerModel = model.toLowerCase();
  const lowerConfigured = (configuredModel ?? "").toLowerCase();
  if (
    lowerModel.includes("[1m]") ||
    lowerConfigured.includes("[1m]") ||
    (maxCtx ?? 0) > 200_000
  ) {
    return 1_000_000;
  }

  return 200_000;
}
