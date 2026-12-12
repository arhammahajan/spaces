use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::ids::TimestampMs;

// ---------------------------------------------------------------------------
// Historical Usage & Burndown Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct UsageTokenTotals {
    #[ts(type = "number")]
    pub uncached_input_tokens: u64,
    #[ts(type = "number")]
    pub cached_input_tokens: u64,
    #[ts(type = "number")]
    pub cache_creation_tokens: u64,
    #[ts(type = "number")]
    pub output_tokens: u64,
    #[ts(type = "number")]
    pub reasoning_tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct DailyBucket {
    pub date: String,
    pub tokens: UsageTokenTotals,
    pub cost_usd: f64,
    pub cache_savings_usd: f64,
    pub sessions: u32,
    pub turns: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct HourlyBucket {
    pub hour: u8,
    pub tokens: UsageTokenTotals,
    pub cost_usd: f64,
    pub turns: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct FiveHourBucket {
    pub start_ms: TimestampMs,
    pub end_ms: TimestampMs,
    pub tokens: UsageTokenTotals,
    pub cost_usd: f64,
    pub turns: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct ActiveBlock {
    pub start_ms: TimestampMs,
    pub end_ms: TimestampMs,
    pub elapsed_ms: TimestampMs,
    pub remaining_ms: TimestampMs,
    pub tokens: UsageTokenTotals,
    pub cost_usd: f64,
    pub turns: u32,
    pub burn_rate_tokens_per_hr: f64,
    pub burn_rate_cost_per_hr: f64,
    pub projected_tokens: f64,
    pub projected_cost_usd: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct ProviderSummary {
    pub provider: String,
    pub tokens: UsageTokenTotals,
    pub cost_usd: f64,
    pub cache_savings_usd: f64,
    pub sessions: u32,
    pub turns: u32,
    pub priced_turns: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct ModelSummary {
    pub provider: String,
    pub model: String,
    pub tokens: UsageTokenTotals,
    pub cost_usd: f64,
    pub cache_savings_usd: f64,
    pub turns: u32,
    pub priced: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct UsageProjectSummary {
    pub cwd: String,
    pub name: String,
    pub tokens: UsageTokenTotals,
    pub cost_usd: f64,
    pub sessions: u32,
    pub turns: u32,
    pub last_active_ms: TimestampMs,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct SessionSummary {
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub profile: Option<String>,
    pub session_id: String,
    pub cwd: String,
    pub model: String,
    pub tokens: UsageTokenTotals,
    pub cost_usd: f64,
    pub turns: u32,
    pub started_ms: TimestampMs,
    pub last_active_ms: TimestampMs,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct ToolSummary {
    pub name: String,
    pub calls: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct PlanConfig {
    pub provider: String,
    pub name: String,
    pub monthly_cost_usd: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct PlanProjection {
    pub provider: String,
    pub plan_name: String,
    pub monthly_cost_usd: f64,
    pub window_days: u32,
    pub api_equivalent_usd: f64,
    pub projected_30d_usd: f64,
    pub value_multiplier: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct BurndownSummary {
    pub current_streak_days: u32,
    pub longest_streak_days: u32,
    pub active_days_30d: u32,
    pub avg_daily_cost_usd: f64,
    pub projected_30d_cost_usd: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub active_block: Option<ActiveBlock>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recent_blocks: Vec<FiveHourBucket>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub projections: Vec<PlanProjection>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct UsageReport {
    pub generated_at_ms: TimestampMs,
    pub window_days: u32,
    pub totals: UsageTokenTotals,
    pub total_cost_usd: f64,
    pub total_cache_savings_usd: f64,
    pub total_sessions: u32,
    pub total_turns: u32,
    pub rates_loaded: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub daily: Vec<DailyBucket>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hourly: Vec<HourlyBucket>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub providers: Vec<ProviderSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<ModelSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub projects: Vec<UsageProjectSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sessions: Vec<SessionSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tools: Vec<ToolSummary>,
    pub burndown: BurndownSummary,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct BackendUsageGetParams {
    #[serde(default)]
    pub force: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub window_days: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct BackendUsageGetResult {
    pub report: UsageReport,
}

// ---------------------------------------------------------------------------
// Per-Profile Live Usage Limits Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct UsageLimitWindow {
    pub id: String,
    pub label: String,
    /// `"session" | "weekly" | "monthly" | "other"`
    pub kind: String,
    pub used_percent: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub duration_mins: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub resets_at_ms: Option<TimestampMs>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct ResetCredits {
    pub available_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_expires_at_ms: Option<TimestampMs>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_credit_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct LimitAccount {
    pub provider: String,
    pub identity_key: String,
    pub profiles: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub plan: Option<String>,
    pub source: String,
    pub observed_at_ms: TimestampMs,
    #[serde(default)]
    pub stale: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub windows: Vec<UsageLimitWindow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reset_credits: Option<ResetCredits>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub recommended: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "\"most_room\" | \"ready\"")]
    pub headroom_hint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct LimitNotice {
    pub provider: String,
    pub profile: String,
    /// `"probe_failed" | "missing_credentials" | "rate_limited"`
    pub reason: String,
    pub message: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct LimitsSnapshot {
    pub generated_at_ms: TimestampMs,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub accounts: Vec<LimitAccount>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notices: Vec<LimitNotice>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct BackendUsageLimitsGetParams {
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub struct BackendUsageLimitsGetResult {
    pub snapshot: LimitsSnapshot,
}
