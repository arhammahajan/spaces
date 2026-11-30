import * as path from "node:path";
import type {
  ActiveBlock,
  BurndownSummary,
  DailyBucket,
  FiveHourBucket,
  HourlyBucket,
  ModelSummary,
  PlanConfig,
  PlanProjection,
  ProviderSummary,
  SessionSummary,
  ToolSummary,
  UsageProjectSummary,
  UsageReport,
  UsageTokenTotals,
} from "@spaces/types";
import type { UsageRecordInput } from "../plugins/types";

const HOUR_MS = 3_600_000;
const FIVE_HOUR_MS = 5 * HOUR_MS;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_WINDOW_DAYS = 30;
const BURNDOWN_LOOKBACK_DAYS = 30;
const RECENT_BLOCKS_LOOKBACK_DAYS = 7;
const MAX_FIVE_HOUR_BUCKETS = 24;
const MAX_TOOL_SUMMARIES = 25;

export interface CostEstimator {
  isLoaded(): boolean;
  estimateCost(
    model: string,
    tokens: {
      uncachedInput: number;
      cachedInput: number;
      cacheCreation: number;
      outputTokens: number;
    },
    speed?: "standard" | "fast" | "ultrafast",
  ): { costUsd: number; cacheSavingsUsd: number; priced: boolean };
}

export interface AggregateUsageOptions {
  nowMs: number;
  windowDays?: number;
  estimator?: CostEstimator;
  plans?: readonly PlanConfig[];
}

function emptyTotals(): UsageTokenTotals {
  return {
    uncached_input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
  };
}

function sanitizeCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.trunc(value);
}

function addTotals(dst: UsageTokenTotals, src: UsageTokenTotals): void {
  dst.uncached_input_tokens += src.uncached_input_tokens;
  dst.cached_input_tokens += src.cached_input_tokens;
  dst.cache_creation_tokens += src.cache_creation_tokens;
  dst.output_tokens += src.output_tokens;
  dst.reasoning_tokens += src.reasoning_tokens;
}

function sumTotals(t: UsageTokenTotals): number {
  return (
    t.uncached_input_tokens +
    t.cached_input_tokens +
    t.cache_creation_tokens +
    t.output_tokens +
    t.reasoning_tokens
  );
}

function formatUtcDate(tsMs: number): string {
  const d = new Date(tsMs);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function parseUtcDateToMs(dateStr: string): number {
  const [y, m, d] = dateStr.split("-").map((part) => Number.parseInt(part, 10));
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) {
    return Number.NaN;
  }
  return Date.UTC(y!, m! - 1, d!);
}

function utcDaysBetween(startDate: string, endDate: string): number {
  const a = parseUtcDateToMs(startDate);
  const b = parseUtcDateToMs(endDate);
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    return 0;
  }
  return Math.round((b - a) / DAY_MS);
}

function projectNameFromCwd(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/u, "");
  if (!trimmed) {
    return cwd;
  }
  return path.basename(trimmed) || trimmed;
}

function priceRecord(
  rec: UsageRecordInput,
  tokens: UsageTokenTotals,
  estimator?: CostEstimator,
): { costUsd: number; cacheSavingsUsd: number; priced: boolean } {
  const estModel = (rec.rateModel?.trim() || rec.model.trim() || "unknown");

  if (
    typeof rec.reportedCostUsd === "number" &&
    Number.isFinite(rec.reportedCostUsd) &&
    rec.reportedCostUsd >= 0
  ) {
    let cacheSavingsUsd = 0;
    if (estimator) {
      const est = estimator.estimateCost(
        estModel,
        {
          uncachedInput: tokens.uncached_input_tokens,
          cachedInput: tokens.cached_input_tokens,
          cacheCreation: tokens.cache_creation_tokens,
          outputTokens: tokens.output_tokens,
        },
        rec.speed,
      );
      if (est.priced && Number.isFinite(est.cacheSavingsUsd) && est.cacheSavingsUsd > 0) {
        cacheSavingsUsd = est.cacheSavingsUsd;
      }
    }
    return {
      costUsd: rec.reportedCostUsd,
      cacheSavingsUsd,
      priced: true,
    };
  }

  if (estimator) {
    const est = estimator.estimateCost(
      estModel,
      {
        uncachedInput: tokens.uncached_input_tokens,
        cachedInput: tokens.cached_input_tokens,
        cacheCreation: tokens.cache_creation_tokens,
        outputTokens: tokens.output_tokens,
      },
      rec.speed,
    );
    if (est.priced) {
      return {
        costUsd: Number.isFinite(est.costUsd) && est.costUsd > 0 ? est.costUsd : 0,
        cacheSavingsUsd:
          Number.isFinite(est.cacheSavingsUsd) && est.cacheSavingsUsd > 0
            ? est.cacheSavingsUsd
            : 0,
        priced: true,
      };
    }
  }

  return { costUsd: 0, cacheSavingsUsd: 0, priced: false };
}

function computeStreaks(
  sortedDates: readonly string[],
  nowMs: number,
): { currentStreak: number; longestStreak: number } {
  if (sortedDates.length === 0) {
    return { currentStreak: 0, longestStreak: 0 };
  }

  const dateSet = new Set(sortedDates);
  let longestStreak = 1;
  let run = 1;
  for (let i = 1; i < sortedDates.length; i += 1) {
    if (utcDaysBetween(sortedDates[i - 1]!, sortedDates[i]!) === 1) {
      run += 1;
      if (run > longestStreak) {
        longestStreak = run;
      }
    } else {
      run = 1;
    }
  }

  const todayMs = parseUtcDateToMs(formatUtcDate(nowMs));
  let anchorMs = todayMs;
  if (!dateSet.has(formatUtcDate(anchorMs))) {
    const yesterdayMs = todayMs - DAY_MS;
    if (!dateSet.has(formatUtcDate(yesterdayMs))) {
      return { currentStreak: 0, longestStreak };
    }
    anchorMs = yesterdayMs;
  }

  let currentStreak = 0;
  while (dateSet.has(formatUtcDate(anchorMs))) {
    currentStreak += 1;
    anchorMs -= DAY_MS;
  }

  return { currentStreak, longestStreak };
}

interface DayAcc {
  date: string;
  tokens: UsageTokenTotals;
  costUsd: number;
  cacheSavingsUsd: number;
  sessions: Set<string>;
  turns: number;
}

interface ProviderAcc {
  provider: string;
  tokens: UsageTokenTotals;
  costUsd: number;
  cacheSavingsUsd: number;
  sessions: Set<string>;
  turns: number;
  pricedTurns: number;
}

interface ModelAcc {
  provider: string;
  model: string;
  tokens: UsageTokenTotals;
  costUsd: number;
  cacheSavingsUsd: number;
  turns: number;
  priced: boolean;
}

interface ProjectAcc {
  cwd: string;
  name: string;
  tokens: UsageTokenTotals;
  costUsd: number;
  sessions: Set<string>;
  turns: number;
  lastActiveMs: number;
}

interface SessionAcc {
  provider: string;
  profile?: string;
  sessionId: string;
  cwd: string;
  model: string;
  tokens: UsageTokenTotals;
  costUsd: number;
  turns: number;
  startedMs: number;
  lastActiveMs: number;
}

interface FiveHourAcc {
  startMs: number;
  endMs: number;
  tokens: UsageTokenTotals;
  costUsd: number;
  turns: number;
}

/**
 * Pure, agent-agnostic aggregator that deduplicates, filters, prices, and
 * summarizes raw usage records into a complete `UsageReport`.
 */
export function aggregateUsageReport(
  records: readonly UsageRecordInput[],
  opts: AggregateUsageOptions,
): UsageReport {
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const windowDays = Math.max(
    1,
    Math.floor(
      opts.windowDays !== undefined && Number.isFinite(opts.windowDays)
        ? opts.windowDays
        : DEFAULT_WINDOW_DAYS,
    ),
  );
  const windowStartMs = nowMs - windowDays * DAY_MS;
  const blocksCutoffMs = nowMs - RECENT_BLOCKS_LOOKBACK_DAYS * DAY_MS;
  const currentFiveHourSlot = Math.floor(nowMs / FIVE_HOUR_MS);

  const totals = emptyTotals();
  let totalCostUsd = 0;
  let totalCacheSavingsUsd = 0;
  let totalTurns = 0;

  const hourly: HourlyBucket[] = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    tokens: emptyTotals(),
    cost_usd: 0,
    turns: 0,
  }));

  const dailyMap = new Map<string, DayAcc>();
  const providerMap = new Map<string, ProviderAcc>();
  const modelMap = new Map<string, ModelAcc>();
  const projectMap = new Map<string, ProjectAcc>();
  const sessionMap = new Map<string, SessionAcc>();
  const toolCounts = new Map<string, number>();
  const fiveHourMap = new Map<number, FiveHourAcc>();
  const seenDedupe = new Set<string>();

  for (const rec of records) {
    const dedupeKey = rec.dedupeKey?.trim();
    if (dedupeKey) {
      if (seenDedupe.has(dedupeKey)) {
        continue;
      }
      seenDedupe.add(dedupeKey);
    }

    if (!Number.isFinite(rec.tsMs) || rec.tsMs <= 0) {
      continue;
    }
    if (rec.tsMs < windowStartMs) {
      continue;
    }

    const recTokens: UsageTokenTotals = {
      uncached_input_tokens: sanitizeCount(rec.uncachedInput),
      cached_input_tokens: sanitizeCount(rec.cachedInput),
      cache_creation_tokens: sanitizeCount(rec.cacheCreation),
      output_tokens: sanitizeCount(rec.outputTokens),
      reasoning_tokens: sanitizeCount(rec.reasoningTokens),
    };
    const hasReportedCost =
      typeof rec.reportedCostUsd === "number" &&
      Number.isFinite(rec.reportedCostUsd) &&
      rec.reportedCostUsd >= 0;
    if (sumTotals(recTokens) === 0 && !hasReportedCost) {
      continue;
    }

    const priced = priceRecord(rec, recTokens, opts.estimator);
    const provider = rec.provider.trim() || "unknown";
    const model = rec.model.trim() || "unknown";
    const profile = rec.profile?.trim() || undefined;
    const cwd = rec.cwd?.trim() || "";
    const sessionId = rec.sessionId.trim();
    const sessionKey = sessionId ? `${provider}\0${sessionId}` : "";

    // Grand totals
    addTotals(totals, recTokens);
    totalCostUsd += priced.costUsd;
    totalCacheSavingsUsd += priced.cacheSavingsUsd;
    totalTurns += 1;

    // Daily bucket (YYYY-MM-DD UTC)
    const dateKey = formatUtcDate(rec.tsMs);
    let day = dailyMap.get(dateKey);
    if (!day) {
      day = {
        date: dateKey,
        tokens: emptyTotals(),
        costUsd: 0,
        cacheSavingsUsd: 0,
        sessions: new Set<string>(),
        turns: 0,
      };
      dailyMap.set(dateKey, day);
    }
    addTotals(day.tokens, recTokens);
    day.costUsd += priced.costUsd;
    day.cacheSavingsUsd += priced.cacheSavingsUsd;
    day.turns += 1;
    if (sessionKey) {
      day.sessions.add(sessionKey);
    }

    // Hourly bucket (0..23 UTC)
    const utcHour = new Date(rec.tsMs).getUTCHours();
    const hBucket = hourly[utcHour]!;
    addTotals(hBucket.tokens, recTokens);
    hBucket.cost_usd += priced.costUsd;
    hBucket.turns += 1;

    // Provider summary
    let provAcc = providerMap.get(provider);
    if (!provAcc) {
      provAcc = {
        provider,
        tokens: emptyTotals(),
        costUsd: 0,
        cacheSavingsUsd: 0,
        sessions: new Set<string>(),
        turns: 0,
        pricedTurns: 0,
      };
      providerMap.set(provider, provAcc);
    }
    addTotals(provAcc.tokens, recTokens);
    provAcc.costUsd += priced.costUsd;
    provAcc.cacheSavingsUsd += priced.cacheSavingsUsd;
    provAcc.turns += 1;
    if (priced.priced) {
      provAcc.pricedTurns += 1;
    }
    if (sessionKey) {
      provAcc.sessions.add(sessionKey);
    }

    // Model summary
    const modelKey = `${provider}\0${model}`;
    let modAcc = modelMap.get(modelKey);
    if (!modAcc) {
      modAcc = {
        provider,
        model,
        tokens: emptyTotals(),
        costUsd: 0,
        cacheSavingsUsd: 0,
        turns: 0,
        priced: false,
      };
      modelMap.set(modelKey, modAcc);
    }
    addTotals(modAcc.tokens, recTokens);
    modAcc.costUsd += priced.costUsd;
    modAcc.cacheSavingsUsd += priced.cacheSavingsUsd;
    modAcc.turns += 1;
    if (priced.priced) {
      modAcc.priced = true;
    }

    // Project summary
    if (cwd) {
      let projAcc = projectMap.get(cwd);
      if (!projAcc) {
        projAcc = {
          cwd,
          name: projectNameFromCwd(cwd),
          tokens: emptyTotals(),
          costUsd: 0,
          sessions: new Set<string>(),
          turns: 0,
          lastActiveMs: rec.tsMs,
        };
        projectMap.set(cwd, projAcc);
      }
      addTotals(projAcc.tokens, recTokens);
      projAcc.costUsd += priced.costUsd;
      projAcc.turns += 1;
      if (rec.tsMs > projAcc.lastActiveMs) {
        projAcc.lastActiveMs = rec.tsMs;
      }
      if (sessionKey) {
        projAcc.sessions.add(sessionKey);
      }
    }

    // Session summary
    if (sessionKey) {
      let sessAcc = sessionMap.get(sessionKey);
      if (!sessAcc) {
        sessAcc = {
          provider,
          ...(profile ? { profile } : {}),
          sessionId,
          cwd,
          model,
          tokens: emptyTotals(),
          costUsd: 0,
          turns: 0,
          startedMs: rec.tsMs,
          lastActiveMs: rec.tsMs,
        };
        sessionMap.set(sessionKey, sessAcc);
      } else {
        if (!sessAcc.profile && profile) {
          sessAcc.profile = profile;
        }
        if (!sessAcc.cwd && cwd) {
          sessAcc.cwd = cwd;
        }
        if (rec.tsMs < sessAcc.startedMs) {
          sessAcc.startedMs = rec.tsMs;
        }
        if (rec.tsMs >= sessAcc.lastActiveMs) {
          sessAcc.lastActiveMs = rec.tsMs;
          if (model !== "unknown") {
            sessAcc.model = model;
          }
        }
      }
      addTotals(sessAcc.tokens, recTokens);
      sessAcc.costUsd += priced.costUsd;
      sessAcc.turns += 1;
    }

    // Tools
    if (rec.tools && rec.tools.length > 0) {
      for (const tool of rec.tools) {
        const name = tool.trim();
        if (name) {
          toolCounts.set(name, (toolCounts.get(name) ?? 0) + 1);
        }
      }
    }

    // 5-hour UTC blocks (last 7 days or current block)
    const slot = Math.floor(rec.tsMs / FIVE_HOUR_MS);
    if (rec.tsMs >= blocksCutoffMs || slot === currentFiveHourSlot) {
      let block = fiveHourMap.get(slot);
      if (!block) {
        const startMs = slot * FIVE_HOUR_MS;
        block = {
          startMs,
          endMs: startMs + FIVE_HOUR_MS,
          tokens: emptyTotals(),
          costUsd: 0,
          turns: 0,
        };
        fiveHourMap.set(slot, block);
      }
      addTotals(block.tokens, recTokens);
      block.costUsd += priced.costUsd;
      block.turns += 1;
    }
  }

  // Finalize daily (sorted asc)
  const daily: DailyBucket[] = Array.from(dailyMap.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({
      date: d.date,
      tokens: d.tokens,
      cost_usd: d.costUsd,
      cache_savings_usd: d.cacheSavingsUsd,
      sessions: d.sessions.size,
      turns: d.turns,
    }));

  // Finalize providers (sorted by cost_usd desc, tie-break tokens desc, provider asc)
  const providers: ProviderSummary[] = Array.from(providerMap.values())
    .sort((a, b) => {
      if (b.costUsd !== a.costUsd) return b.costUsd - a.costUsd;
      const tb = sumTotals(b.tokens);
      const ta = sumTotals(a.tokens);
      if (tb !== ta) return tb - ta;
      return a.provider.localeCompare(b.provider);
    })
    .map((p) => ({
      provider: p.provider,
      tokens: p.tokens,
      cost_usd: p.costUsd,
      cache_savings_usd: p.cacheSavingsUsd,
      sessions: p.sessions.size,
      turns: p.turns,
      priced_turns: p.pricedTurns,
    }));

  // Finalize models (sorted by cost_usd desc, tie-break tokens desc, model asc)
  const models: ModelSummary[] = Array.from(modelMap.values())
    .sort((a, b) => {
      if (b.costUsd !== a.costUsd) return b.costUsd - a.costUsd;
      const tb = sumTotals(b.tokens);
      const ta = sumTotals(a.tokens);
      if (tb !== ta) return tb - ta;
      const mc = a.model.localeCompare(b.model);
      if (mc !== 0) return mc;
      return a.provider.localeCompare(b.provider);
    })
    .map((m) => ({
      provider: m.provider,
      model: m.model,
      tokens: m.tokens,
      cost_usd: m.costUsd,
      cache_savings_usd: m.cacheSavingsUsd,
      turns: m.turns,
      priced: m.priced,
    }));

  // Finalize projects (sorted by cost_usd desc, tie-break tokens desc, last_active_ms desc)
  const projects: UsageProjectSummary[] = Array.from(projectMap.values())
    .sort((a, b) => {
      if (b.costUsd !== a.costUsd) return b.costUsd - a.costUsd;
      const tb = sumTotals(b.tokens);
      const ta = sumTotals(a.tokens);
      if (tb !== ta) return tb - ta;
      if (b.lastActiveMs !== a.lastActiveMs) return b.lastActiveMs - a.lastActiveMs;
      return a.cwd.localeCompare(b.cwd);
    })
    .map((p) => ({
      cwd: p.cwd,
      name: p.name,
      tokens: p.tokens,
      cost_usd: p.costUsd,
      sessions: p.sessions.size,
      turns: p.turns,
      last_active_ms: p.lastActiveMs,
    }));

  // Finalize sessions (sorted by last_active_ms desc, tie-break cost_usd desc)
  const sessions: SessionSummary[] = Array.from(sessionMap.values())
    .sort((a, b) => {
      if (b.lastActiveMs !== a.lastActiveMs) return b.lastActiveMs - a.lastActiveMs;
      if (b.costUsd !== a.costUsd) return b.costUsd - a.costUsd;
      return a.sessionId.localeCompare(b.sessionId);
    })
    .map((s) => ({
      provider: s.provider,
      ...(s.profile ? { profile: s.profile } : {}),
      session_id: s.sessionId,
      cwd: s.cwd,
      model: s.model,
      tokens: s.tokens,
      cost_usd: s.costUsd,
      turns: s.turns,
      started_ms: s.startedMs,
      last_active_ms: s.lastActiveMs,
    }));

  // Finalize tools (sorted by calls desc, tie-break name asc, top 25)
  const tools: ToolSummary[] = Array.from(toolCounts.entries())
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0].localeCompare(b[0]);
    })
    .slice(0, MAX_TOOL_SUMMARIES)
    .map(([name, calls]) => ({ name, calls }));

  // Finalize burndown
  const dailyDates = daily.map((d) => d.date);
  const { currentStreak, longestStreak } = computeStreaks(dailyDates, nowMs);

  const todayDateStr = formatUtcDate(nowMs);
  const cutoff30DateStr = formatUtcDate(nowMs - (BURNDOWN_LOOKBACK_DAYS - 1) * DAY_MS);
  const daily30 = daily.filter(
    (d) => d.date >= cutoff30DateStr && d.date <= todayDateStr,
  );
  const activeDays30d = daily30.length;
  let cost30d = 0;
  for (const d of daily30) {
    cost30d += d.cost_usd;
  }

  let avgDailyCostUsd = 0;
  let projected30dCostUsd = 0;
  if (daily30.length > 0) {
    const earliest30Date = daily30[0]!.date;
    const spanDays = Math.max(
      1,
      Math.min(BURNDOWN_LOOKBACK_DAYS, utcDaysBetween(earliest30Date, todayDateStr) + 1),
    );
    avgDailyCostUsd = cost30d / spanDays;
    projected30dCostUsd = avgDailyCostUsd * 30;
  }

  // Active 5h UTC block
  let activeBlock: ActiveBlock | undefined;
  const currentBlockAcc = fiveHourMap.get(currentFiveHourSlot);
  if (currentBlockAcc && currentBlockAcc.turns > 0) {
    const elapsedMs = Math.max(0, Math.min(FIVE_HOUR_MS, nowMs - currentBlockAcc.startMs));
    const remainingMs = Math.max(0, currentBlockAcc.endMs - nowMs);
    const blockTokens = sumTotals(currentBlockAcc.tokens);
    const elapsedHours = elapsedMs / HOUR_MS;
    const burnRateTokensPerHr = elapsedHours > 0 ? blockTokens / elapsedHours : 0;
    const burnRateCostPerHr = elapsedHours > 0 ? currentBlockAcc.costUsd / elapsedHours : 0;
    const projectedTokens =
      elapsedHours > 0 ? Math.round(burnRateTokensPerHr * 5) : blockTokens;
    const projectedCostUsd =
      elapsedHours > 0 ? burnRateCostPerHr * 5 : currentBlockAcc.costUsd;

    activeBlock = {
      start_ms: currentBlockAcc.startMs,
      end_ms: currentBlockAcc.endMs,
      elapsed_ms: elapsedMs,
      remaining_ms: remainingMs,
      tokens: currentBlockAcc.tokens,
      cost_usd: currentBlockAcc.costUsd,
      turns: currentBlockAcc.turns,
      burn_rate_tokens_per_hr: burnRateTokensPerHr,
      burn_rate_cost_per_hr: burnRateCostPerHr,
      projected_tokens: projectedTokens,
      projected_cost_usd: projectedCostUsd,
    };
  }

  // Recent 5h blocks (newest first, max 24)
  const recentBlocks: FiveHourBucket[] = Array.from(fiveHourMap.values())
    .sort((a, b) => b.startMs - a.startMs)
    .slice(0, MAX_FIVE_HOUR_BUCKETS)
    .map((b) => ({
      start_ms: b.startMs,
      end_ms: b.endMs,
      tokens: b.tokens,
      cost_usd: b.costUsd,
      turns: b.turns,
    }));

  // Plan projections
  const providerCostByLower = new Map<string, number>();
  for (const p of providers) {
    const key = p.provider.toLowerCase();
    providerCostByLower.set(key, (providerCostByLower.get(key) ?? 0) + p.cost_usd);
  }

  const projections: PlanProjection[] = (opts.plans ?? []).map((plan) => {
    const prov = plan.provider.trim();
    const provLower = prov.toLowerCase();
    const monthlyCost =
      Number.isFinite(plan.monthly_cost_usd) && plan.monthly_cost_usd > 0
        ? plan.monthly_cost_usd
        : 0;
    const apiEquivalentUsd =
      !provLower || provLower === "all"
        ? totalCostUsd
        : (providerCostByLower.get(provLower) ?? 0);
    const projected30dUsd = apiEquivalentUsd * (30 / windowDays);
    const valueMultiplier = monthlyCost > 0 ? projected30dUsd / monthlyCost : 0;

    return {
      provider: prov,
      plan_name: plan.name.trim(),
      monthly_cost_usd: monthlyCost,
      window_days: windowDays,
      api_equivalent_usd: apiEquivalentUsd,
      projected_30d_usd: projected30dUsd,
      value_multiplier: valueMultiplier,
    };
  });

  const burndown: BurndownSummary = {
    current_streak_days: currentStreak,
    longest_streak_days: longestStreak,
    active_days_30d: activeDays30d,
    avg_daily_cost_usd: avgDailyCostUsd,
    projected_30d_cost_usd: projected30dCostUsd,
    ...(activeBlock ? { active_block: activeBlock } : {}),
    recent_blocks: recentBlocks,
    projections,
  };

  return {
    generated_at_ms: nowMs,
    window_days: windowDays,
    totals,
    total_cost_usd: totalCostUsd,
    total_cache_savings_usd: totalCacheSavingsUsd,
    total_sessions: sessionMap.size,
    total_turns: totalTurns,
    rates_loaded: opts.estimator?.isLoaded() ?? false,
    daily,
    hourly,
    providers,
    models,
    projects,
    sessions,
    tools,
    burndown,
  };
}
