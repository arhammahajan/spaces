use std::collections::{BTreeMap, HashMap};
use std::path::Path;

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Clear, Paragraph};
use spaces_types::{
    DailyBucket, LimitAccount, LimitsSnapshot, ModelSummary, SessionSummary, UsageReport,
    UsageTokenTotals,
};
use unicode_width::UnicodeWidthStr;

use crate::theme;
use crate::widgets::{charts, chrome};

/// Manual Plan limits force-refresh cooldown (15 seconds).
pub const PLAN_REFRESH_COOLDOWN_MS: i64 = 15_000;

/// Active tab within the Usage view.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum UsageTab {
    #[default]
    Overview,
    Plan,
    Models,
    Sessions,
}

impl UsageTab {
    pub const ALL: [UsageTab; 4] = [
        UsageTab::Overview,
        UsageTab::Plan,
        UsageTab::Models,
        UsageTab::Sessions,
    ];

    pub const fn index(self) -> usize {
        match self {
            Self::Overview => 0,
            Self::Plan => 1,
            Self::Models => 2,
            Self::Sessions => 3,
        }
    }

    pub const fn from_index(idx: usize) -> Option<Self> {
        match idx {
            0 => Some(Self::Overview),
            1 => Some(Self::Plan),
            2 => Some(Self::Models),
            3 => Some(Self::Sessions),
            _ => None,
        }
    }

    pub const fn next(self) -> Self {
        match self {
            Self::Overview => Self::Plan,
            Self::Plan => Self::Models,
            Self::Models => Self::Sessions,
            Self::Sessions => Self::Overview,
        }
    }

    pub const fn prev(self) -> Self {
        match self {
            Self::Overview => Self::Sessions,
            Self::Plan => Self::Overview,
            Self::Models => Self::Plan,
            Self::Sessions => Self::Models,
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::Overview => "Overview",
            Self::Plan => "Plan",
            Self::Models => "Models",
            Self::Sessions => "Sessions",
        }
    }
}

/// Historical window selector cycled with `r`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum UsageRange {
    Days7,
    #[default]
    Days30,
    Days90,
    All,
}

impl UsageRange {
    pub const ALL: [Self; 4] = [Self::Days7, Self::Days30, Self::Days90, Self::All];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Days7 => "7d",
            Self::Days30 => "30d",
            Self::Days90 => "90d",
            Self::All => "all",
        }
    }

    pub const fn days(self) -> u32 {
        match self {
            Self::Days7 => 7,
            Self::Days30 => 30,
            Self::Days90 => 90,
            Self::All => 0,
        }
    }

    pub const fn next(self) -> Self {
        match self {
            Self::Days7 => Self::Days30,
            Self::Days30 => Self::Days90,
            Self::Days90 => Self::All,
            Self::All => Self::Days7,
        }
    }
}

/// Aggregation mode on Overview tab cycled with `g`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum UsageAgg {
    #[default]
    Daily,
    Weekly,
    Cumulative,
}

impl UsageAgg {
    pub const ALL: [Self; 3] = [Self::Daily, Self::Weekly, Self::Cumulative];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Daily => "Daily",
            Self::Weekly => "Weekly",
            Self::Cumulative => "Cumulative",
        }
    }

    pub const fn next(self) -> Self {
        match self {
            Self::Daily => Self::Weekly,
            Self::Weekly => Self::Cumulative,
            Self::Cumulative => Self::Daily,
        }
    }
}

/// Grouping dimension on Overview stacked chart cycled with `b`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum UsageGroupBy {
    #[default]
    Provider,
    TokenType,
}

impl UsageGroupBy {
    pub const ALL: [Self; 2] = [Self::Provider, Self::TokenType];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Provider => "Provider",
            Self::TokenType => "Token type",
        }
    }

    pub const fn next(self) -> Self {
        match self {
            Self::Provider => Self::TokenType,
            Self::TokenType => Self::Provider,
        }
    }
}

/// Sort order for the Models table.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ModelSort {
    #[default]
    Cost,
    Tokens,
    Name,
}

impl ModelSort {
    pub const fn next(self) -> Self {
        match self {
            Self::Cost => Self::Tokens,
            Self::Tokens => Self::Name,
            Self::Name => Self::Cost,
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::Cost => "Cost",
            Self::Tokens => "Tokens",
            Self::Name => "Name",
        }
    }
}

/// Sort order for the Sessions table.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum SessionSort {
    #[default]
    Cost,
    Tokens,
    Recent,
}

impl SessionSort {
    pub const ALL: [Self; 3] = [Self::Cost, Self::Tokens, Self::Recent];

    pub const fn next(self) -> Self {
        match self {
            Self::Cost => Self::Tokens,
            Self::Tokens => Self::Recent,
            Self::Recent => Self::Cost,
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::Cost => "Cost",
            Self::Tokens => "Tokens",
            Self::Recent => "Recent",
        }
    }
}

/// Action emitted by `UsageViewState::handle_key`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UsageAction {
    None,
    FetchUsage { days: u32, force: bool },
    FetchLimits { force: bool },
    Back,
}

/// State for the 4-tab Usage & Plan analytics view (Go Codex 6-zone layout).
#[derive(Debug, Clone)]
pub struct UsageViewState {
    pub report: Option<UsageReport>,
    pub limits: Option<LimitsSnapshot>,
    pub active_tab: UsageTab,
    pub range: UsageRange,
    pub agg: UsageAgg,
    pub group_by: UsageGroupBy,
    pub use_cost: bool,
    pub provider_filter: Option<String>,
    pub dashboard_open: bool,
    pub dash_focus: usize,
    pub help_open: bool,
    pub expanded: bool,
    pub day_idx: usize,
    pub selected_row: usize,
    pub scroll: usize,
    pub loading_usage: bool,
    pub loading_limits: bool,
    pub refreshing_limits: bool,
    pub last_plan_refresh_ms: i64,
    pub status_notice: Option<String>,
    pub model_sort: ModelSort,
    pub session_sort: SessionSort,
}

impl Default for UsageViewState {
    fn default() -> Self {
        Self::new()
    }
}

impl UsageViewState {
    pub fn new() -> Self {
        Self {
            report: None,
            limits: None,
            active_tab: UsageTab::Overview,
            range: UsageRange::Days30,
            agg: UsageAgg::Daily,
            group_by: UsageGroupBy::Provider,
            use_cost: true,
            provider_filter: None,
            dashboard_open: false,
            dash_focus: 0,
            help_open: false,
            expanded: false,
            day_idx: 0,
            selected_row: 0,
            scroll: 0,
            loading_usage: false,
            loading_limits: false,
            refreshing_limits: false,
            last_plan_refresh_ms: 0,
            status_notice: None,
            model_sort: ModelSort::Cost,
            session_sort: SessionSort::Cost,
        }
    }

    pub fn set_report(&mut self, report: UsageReport) {
        self.report = Some(report);
        self.loading_usage = false;
        let buckets = self.chart_buckets();
        if !buckets.is_empty() {
            self.day_idx = buckets.len() - 1;
        } else {
            self.day_idx = 0;
        }
        self.clamp_selection();
    }

    pub fn set_limits(&mut self, limits: LimitsSnapshot) {
        self.limits = Some(limits);
        self.loading_limits = false;
        self.refreshing_limits = false;
        self.clamp_selection();
    }

    pub fn set_limits_from_fetch(&mut self, limits: LimitsSnapshot, force: bool, now_ms: i64) {
        let should_apply = force
            || self
                .limits
                .as_ref()
                .is_none_or(|cur| limits.generated_at_ms.0 >= cur.generated_at_ms.0);
        if should_apply {
            self.limits = Some(limits);
        }
        if force {
            self.refreshing_limits = false;
            self.loading_limits = false;
            self.last_plan_refresh_ms = now_ms;
        } else if !self.refreshing_limits {
            self.loading_limits = false;
        }
        self.clamp_selection();
    }

    /// Starts a background live limits refresh if none is in flight and the
    /// cooldown has elapsed. Returns `true` when the caller should dispatch
    /// `load_usage_limits(true)`.
    pub fn begin_limits_refresh(&mut self, now_ms: i64) -> bool {
        if self.refreshing_limits {
            return false;
        }
        if self.last_plan_refresh_ms > 0
            && now_ms.saturating_sub(self.last_plan_refresh_ms) < PLAN_REFRESH_COOLDOWN_MS
        {
            return false;
        }
        self.last_plan_refresh_ms = now_ms;
        self.loading_limits = true;
        self.refreshing_limits = true;
        true
    }

    fn maybe_refresh_plan_limits(&mut self, now_ms: i64) -> UsageAction {
        if self.active_tab != UsageTab::Plan {
            return UsageAction::None;
        }
        if self.begin_limits_refresh(now_ms) {
            UsageAction::FetchLimits { force: true }
        } else {
            UsageAction::None
        }
    }

    pub fn set_tab(&mut self, tab: UsageTab) {
        self.active_tab = tab;
        self.selected_row = 0;
        self.expanded = false;
        self.scroll = 0;
        self.clamp_selection();
    }

    fn available_providers(&self) -> Vec<String> {
        let mut out = Vec::new();
        let mut push_unique = |p: &str| {
            let trimmed = p.trim();
            if !trimmed.is_empty() && !out.iter().any(|x: &String| x.eq_ignore_ascii_case(trimmed))
            {
                out.push(trimmed.to_owned());
            }
        };
        if let Some(r) = &self.report {
            for p in &r.providers {
                push_unique(&p.provider);
            }
        }
        if let Some(l) = &self.limits {
            for acc in &l.accounts {
                push_unique(&acc.provider);
            }
        }
        out
    }

    fn cycle_provider(&mut self) {
        let provs = self.available_providers();
        if provs.is_empty() {
            self.provider_filter = None;
        } else {
            self.provider_filter = match &self.provider_filter {
                None => Some(provs[0].clone()),
                Some(cur) => provs
                    .iter()
                    .position(|p| p.eq_ignore_ascii_case(cur))
                    .and_then(|pos| provs.get(pos + 1).cloned()),
            };
        }
        self.selected_row = 0;
        self.expanded = false;
        self.scroll = 0;
        self.clamp_selection();
    }

    fn chart_buckets(&self) -> Vec<DailyBucket> {
        let Some(report) = &self.report else {
            return Vec::new();
        };
        aggregate_buckets(&report.daily, self.agg)
    }

    fn current_row_count(&self) -> usize {
        match self.active_tab {
            UsageTab::Overview => self.chart_buckets().len(),
            UsageTab::Plan => self
                .report
                .as_ref()
                .map_or(0, |r| r.burndown.recent_blocks.len()),
            UsageTab::Models => self.filtered_models().len(),
            UsageTab::Sessions => self.filtered_sessions().len(),
        }
    }

    fn clamp_selection(&mut self) {
        let buckets = self.chart_buckets();
        if buckets.is_empty() {
            self.day_idx = 0;
        } else if self.day_idx >= buckets.len() {
            self.day_idx = buckets.len() - 1;
        }

        let count = self.current_row_count();
        if count == 0 {
            self.selected_row = 0;
        } else if self.selected_row >= count {
            self.selected_row = count - 1;
        }
    }

    fn move_up_down(&mut self, delta: isize) {
        if self.dashboard_open {
            self.dash_focus = (self.dash_focus as isize + delta * 2).rem_euclid(4) as usize;
            return;
        }
        match self.active_tab {
            UsageTab::Overview => {
                if delta < 0 {
                    self.scroll = self.scroll.saturating_sub(delta.unsigned_abs());
                } else {
                    self.scroll = self.scroll.saturating_add(delta as usize);
                }
            }
            UsageTab::Plan => {
                if delta < 0 {
                    if self.selected_row > 0 && self.scroll == 0 {
                        self.selected_row = self.selected_row.saturating_sub(delta.unsigned_abs());
                    } else {
                        self.scroll = self.scroll.saturating_sub(delta.unsigned_abs());
                    }
                } else {
                    self.scroll = self.scroll.saturating_add(delta as usize);
                    let count = self.current_row_count();
                    if count > 0 {
                        self.selected_row = (self.selected_row + delta as usize).min(count - 1);
                    }
                }
            }
            UsageTab::Models | UsageTab::Sessions => {
                let count = self.current_row_count();
                if count > 0 {
                    self.selected_row =
                        (self.selected_row as isize + delta).clamp(0, count as isize - 1) as usize;
                }
            }
        }
    }

    fn move_left_right(&mut self, delta: isize) {
        if self.dashboard_open {
            self.dash_focus = (self.dash_focus as isize + delta).rem_euclid(4) as usize;
            return;
        }
        if self.active_tab == UsageTab::Overview {
            let len = self.chart_buckets().len();
            if len > 0 {
                self.day_idx = (self.day_idx as isize + delta).clamp(0, len as isize - 1) as usize;
            }
        }
    }

    pub fn handle_key(&mut self, key: KeyEvent, now_ms: i64) -> UsageAction {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        match key.code {
            KeyCode::Char('?') => {
                self.help_open = !self.help_open;
                return UsageAction::None;
            }
            KeyCode::Char('q') => {
                return UsageAction::Back;
            }
            KeyCode::Esc => {
                if self.help_open {
                    self.help_open = false;
                    return UsageAction::None;
                }
                if self.expanded {
                    self.expanded = false;
                    return UsageAction::None;
                }
                if self.dashboard_open {
                    self.dashboard_open = false;
                    return UsageAction::None;
                }
                return UsageAction::Back;
            }
            _ => {}
        }

        if self.help_open {
            return UsageAction::None;
        }

        match key.code {
            KeyCode::Char('1') => {
                self.dashboard_open = false;
                self.set_tab(UsageTab::Overview);
                UsageAction::None
            }
            KeyCode::Char('2') => {
                self.dashboard_open = false;
                self.set_tab(UsageTab::Plan);
                self.maybe_refresh_plan_limits(now_ms)
            }
            KeyCode::Char('3') => {
                self.dashboard_open = false;
                self.set_tab(UsageTab::Models);
                UsageAction::None
            }
            KeyCode::Char('4') => {
                self.dashboard_open = false;
                self.set_tab(UsageTab::Sessions);
                UsageAction::None
            }
            KeyCode::Tab => {
                if self.dashboard_open {
                    self.dash_focus = (self.dash_focus + 1) % 4;
                    UsageAction::None
                } else {
                    self.set_tab(self.active_tab.next());
                    self.maybe_refresh_plan_limits(now_ms)
                }
            }
            KeyCode::BackTab => {
                if self.dashboard_open {
                    self.dash_focus = (self.dash_focus + 3) % 4;
                    UsageAction::None
                } else {
                    self.set_tab(self.active_tab.prev());
                    self.maybe_refresh_plan_limits(now_ms)
                }
            }
            KeyCode::Enter => {
                if self.dashboard_open {
                    self.dashboard_open = false;
                    if let Some(tab) = UsageTab::from_index(self.dash_focus) {
                        self.set_tab(tab);
                    }
                    self.maybe_refresh_plan_limits(now_ms)
                } else {
                    self.expanded = !self.expanded;
                    UsageAction::None
                }
            }
            KeyCode::Char('z') => {
                if self.dashboard_open {
                    self.dashboard_open = false;
                    if let Some(tab) = UsageTab::from_index(self.dash_focus) {
                        self.set_tab(tab);
                    }
                    self.maybe_refresh_plan_limits(now_ms)
                } else {
                    self.dashboard_open = true;
                    self.dash_focus = self.active_tab.index();
                    self.scroll = 0;
                    UsageAction::None
                }
            }
            KeyCode::Char('r') if !ctrl => {
                self.range = self.range.next();
                self.loading_usage = true;
                self.status_notice = None;
                UsageAction::FetchUsage {
                    days: self.range.days(),
                    force: false,
                }
            }
            KeyCode::Char('R') | KeyCode::Char('r') => {
                if self.active_tab == UsageTab::Plan {
                    let elapsed = now_ms.saturating_sub(self.last_plan_refresh_ms);
                    if self.last_plan_refresh_ms > 0 && elapsed < PLAN_REFRESH_COOLDOWN_MS {
                        let remaining_ms = PLAN_REFRESH_COOLDOWN_MS - elapsed;
                        let remaining_s = ((remaining_ms + 999) / 1000).max(1);
                        self.status_notice = Some(format!(
                            "Plan refresh cooldown: wait {remaining_s}s before refreshing again"
                        ));
                        return UsageAction::None;
                    }
                    self.last_plan_refresh_ms = now_ms;
                    self.loading_limits = true;
                    self.refreshing_limits = true;
                    self.status_notice = None;
                    UsageAction::FetchLimits { force: true }
                } else {
                    self.loading_usage = true;
                    self.status_notice = None;
                    UsageAction::FetchUsage {
                        days: self.range.days(),
                        force: true,
                    }
                }
            }
            KeyCode::Char('p') => {
                self.cycle_provider();
                UsageAction::None
            }
            KeyCode::Char('g') => {
                if self.active_tab == UsageTab::Overview {
                    self.agg = self.agg.next();
                    let len = self.chart_buckets().len();
                    self.day_idx = len.saturating_sub(1);
                }
                UsageAction::None
            }
            KeyCode::Char('b') => {
                if self.active_tab == UsageTab::Overview {
                    self.group_by = self.group_by.next();
                }
                UsageAction::None
            }
            KeyCode::Char('c') => {
                if self.active_tab == UsageTab::Overview {
                    self.use_cost = !self.use_cost;
                }
                UsageAction::None
            }
            KeyCode::Char('s') => {
                match self.active_tab {
                    UsageTab::Models => {
                        self.model_sort = self.model_sort.next();
                        self.selected_row = 0;
                        self.expanded = false;
                    }
                    UsageTab::Sessions => {
                        self.session_sort = self.session_sort.next();
                        self.selected_row = 0;
                        self.expanded = false;
                    }
                    _ => {}
                }
                UsageAction::None
            }
            KeyCode::Char('j') | KeyCode::Down => {
                self.move_up_down(1);
                UsageAction::None
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.move_up_down(-1);
                UsageAction::None
            }
            KeyCode::Char('h') | KeyCode::Left => {
                self.move_left_right(-1);
                UsageAction::None
            }
            KeyCode::Char('l') | KeyCode::Right => {
                self.move_left_right(1);
                UsageAction::None
            }
            KeyCode::PageUp => {
                self.move_up_down(-8);
                UsageAction::None
            }
            KeyCode::PageDown => {
                self.move_up_down(8);
                UsageAction::None
            }
            KeyCode::Home => {
                self.scroll = 0;
                self.selected_row = 0;
                UsageAction::None
            }
            KeyCode::End => {
                let count = self.current_row_count();
                if count > 0 {
                    self.selected_row = count - 1;
                }
                self.scroll = usize::MAX / 2;
                UsageAction::None
            }
            _ => UsageAction::None,
        }
    }

    pub fn render(&mut self, frame: &mut Frame, area: Rect, now_ms: i64) {
        if area.width < 10 || area.height < 6 {
            return;
        }
        chrome::fill_base(frame, area);
        self.clamp_selection();

        let pad: u16 = if area.width > 2 { 1 } else { 0 };
        let inner_w = area.width.saturating_sub(pad * 2) as usize;
        let ctrl_lines = self.build_controls_lines(inner_w);
        let ctrl_h = ctrl_lines.len() as u16;
        let has_notice = self.status_notice.is_some();

        let mut constraints = vec![
            Constraint::Length(1),      // Zone 1: title
            Constraint::Length(1),      // Zone 2: tab bar
            Constraint::Length(ctrl_h), // Zone 3: controls
            Constraint::Length(1),      // Zone 4: top rule
            Constraint::Fill(1),        // Zone 5: body
        ];
        if has_notice {
            constraints.push(Constraint::Length(1));
        }
        constraints.push(Constraint::Length(1)); // bottom rule
        constraints.push(Constraint::Length(1)); // footer 1
        constraints.push(Constraint::Length(1)); // footer 2

        let chunks = Layout::vertical(constraints).split(area);
        let inset = |r: Rect| Rect {
            x: r.x + pad,
            y: r.y,
            width: r.width.saturating_sub(pad * 2),
            height: r.height,
        };

        self.render_title(frame, chunks[0], pad);
        self.render_tab_bar(frame, inset(chunks[1]));
        frame.render_widget(
            Paragraph::new(ctrl_lines).style(Style::default().bg(theme::BASE)),
            inset(chunks[2]),
        );
        chrome::render_rule(frame, inset(chunks[3]));

        let body_area = inset(chunks[4]);
        let body_w = body_area.width as usize;
        let body_h = body_area.height as usize;

        if self.help_open {
            self.render_help_overlay(frame, area);
        } else if self.loading_usage && self.report.is_none() {
            render_centered_message(frame, body_area, "Loading usage data…", theme::LAVENDER);
        } else if self.is_empty() {
            render_centered_message(frame, body_area, "No usage data found.", theme::OVERLAY0);
        } else if self.dashboard_open {
            let lines = self.build_dashboard_lines(body_w, body_h, now_ms);
            frame.render_widget(
                Paragraph::new(lines).style(Style::default().bg(theme::BASE)),
                body_area,
            );
        } else {
            let raw = match self.active_tab {
                UsageTab::Overview => self.build_overview_lines(body_w, body_h, now_ms),
                UsageTab::Plan => self.build_plan_lines(body_w, now_ms),
                UsageTab::Models => self.build_models_lines(body_w),
                UsageTab::Sessions => self.build_sessions_lines(body_w, body_h, now_ms),
            };
            let max_scroll = raw.len().saturating_sub(body_h);
            let scroll = self.scroll.min(max_scroll);
            self.scroll = scroll;
            let visible: Vec<Line<'static>> = raw.into_iter().skip(scroll).take(body_h).collect();
            frame.render_widget(
                Paragraph::new(visible).style(Style::default().bg(theme::BASE)),
                body_area,
            );
        }

        let mut ci = 5;
        if let Some(msg) = &self.status_notice {
            chrome::render_toast(frame, inset(chunks[ci]), msg);
            ci += 1;
        }
        chrome::render_rule(frame, inset(chunks[ci]));
        ci += 1;
        self.render_footer(frame, inset(chunks[ci]), inset(chunks[ci + 1]));
    }

    fn is_empty(&self) -> bool {
        let rep_empty = match &self.report {
            None => true,
            Some(r) => {
                r.total_turns == 0
                    && r.daily.is_empty()
                    && r.models.is_empty()
                    && r.sessions.is_empty()
            }
        };
        let lim_empty = self
            .limits
            .as_ref()
            .is_none_or(|l| l.accounts.is_empty() && l.notices.is_empty());
        rep_empty && lim_empty
    }

    // -----------------------------------------------------------------------
    // Zone 1..3 & 6: Chrome
    // -----------------------------------------------------------------------

    fn render_title(&self, frame: &mut Frame, area: Rect, pad: u16) {
        let bg = theme::MANTLE;
        let pad_s = " ".repeat(pad as usize);
        let (cost_str, prov_n, sess_n) = match &self.report {
            Some(r) => (
                format_usd(r.total_cost_usd),
                r.providers.len(),
                r.total_sessions,
            ),
            None => ("$0.00".to_owned(), 0, 0),
        };
        let left = vec![
            Span::styled(pad_s.clone(), Style::default().bg(bg)),
            Span::styled(
                format!("Usage · {cost_str}"),
                Style::default()
                    .fg(theme::TEXT)
                    .bg(bg)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                format!(" · {prov_n} providers · {sess_n} sessions"),
                Style::default().fg(theme::OVERLAY0).bg(bg),
            ),
        ];

        let right_span = if self.loading_usage && self.report.is_none() {
            Span::styled(
                "Loading…",
                Style::default()
                    .fg(theme::LAVENDER)
                    .bg(bg)
                    .add_modifier(Modifier::BOLD),
            )
        } else if self.loading_usage || self.loading_limits {
            Span::styled(
                "Syncing…",
                Style::default()
                    .fg(theme::LAVENDER)
                    .bg(bg)
                    .add_modifier(Modifier::BOLD),
            )
        } else if let Some(r) = &self.report
            && r.generated_at_ms.0 > 0
        {
            Span::styled(
                format!("Updated · {}", format_hhmm(r.generated_at_ms.0)),
                Style::default().fg(theme::OVERLAY0).bg(bg),
            )
        } else {
            Span::styled("Updated · —", Style::default().fg(theme::OVERLAY0).bg(bg))
        };

        chrome::render_header_bar(
            frame,
            area,
            left,
            vec![right_span, Span::styled(pad_s, Style::default().bg(bg))],
        );
    }

    fn render_tab_bar(&self, frame: &mut Frame, area: Rect) {
        let numbered = area.width >= 80;
        let mut spans: Vec<Span<'static>> = Vec::new();
        for (i, tab) in UsageTab::ALL.iter().enumerate() {
            if i > 0 {
                spans.push(Span::styled(" ", Style::default().bg(theme::BASE)));
            }
            let lbl = if numbered {
                format!(" {} {} ", i + 1, tab.label())
            } else {
                format!(" {} ", tab.label())
            };
            if *tab == self.active_tab {
                spans.push(Span::styled(lbl, theme::active_tab_pill()));
            } else {
                spans.push(Span::styled(
                    lbl,
                    Style::default().fg(theme::OVERLAY0).bg(theme::BASE),
                ));
            }
        }
        frame.render_widget(
            Paragraph::new(Line::from(spans)).style(Style::default().bg(theme::BASE)),
            area,
        );
    }

    fn build_controls_lines(&self, width: usize) -> Vec<Line<'static>> {
        let bg = theme::BASE;
        let key_st = Style::default().fg(theme::SUBTEXT0).bg(bg);
        let muted_st = Style::default().fg(theme::OVERLAY0).bg(bg);
        let acc_st = Style::default()
            .fg(theme::LAVENDER)
            .bg(bg)
            .add_modifier(Modifier::BOLD);

        let mut segs: Vec<Vec<Span<'static>>> = Vec::new();
        if self.dashboard_open {
            segs.push(vec![
                Span::styled("Dashboard", acc_st),
                Span::styled(" · ", muted_st),
                Span::styled("enter focus", muted_st),
            ]);
        }

        // Range selector: r 7d/30d/90d/all
        let mut r_spans = vec![Span::styled("r ", key_st)];
        for (i, &rg) in UsageRange::ALL.iter().enumerate() {
            if i > 0 {
                r_spans.push(Span::styled("/", muted_st));
            }
            r_spans.push(Span::styled(
                rg.label(),
                if rg == self.range { acc_st } else { muted_st },
            ));
        }
        segs.push(r_spans);

        if !self.dashboard_open {
            match self.active_tab {
                UsageTab::Overview => {
                    let mut g_spans = vec![Span::styled("g ", key_st)];
                    for (i, &ag) in UsageAgg::ALL.iter().enumerate() {
                        if i > 0 {
                            g_spans.push(Span::styled("/", muted_st));
                        }
                        g_spans.push(Span::styled(
                            ag.label(),
                            if ag == self.agg { acc_st } else { muted_st },
                        ));
                    }
                    segs.push(g_spans);

                    let mut b_spans = vec![Span::styled("b ", key_st)];
                    for (i, &gb) in UsageGroupBy::ALL.iter().enumerate() {
                        if i > 0 {
                            b_spans.push(Span::styled("/", muted_st));
                        }
                        b_spans.push(Span::styled(
                            gb.label(),
                            if gb == self.group_by {
                                acc_st
                            } else {
                                muted_st
                            },
                        ));
                    }
                    segs.push(b_spans);

                    segs.push(vec![
                        Span::styled("c ", key_st),
                        Span::styled("Cost", if self.use_cost { acc_st } else { muted_st }),
                        Span::styled("/", muted_st),
                        Span::styled("Tokens", if !self.use_cost { acc_st } else { muted_st }),
                    ]);
                }
                UsageTab::Sessions => {
                    let mut s_spans = vec![Span::styled("s sort: ", key_st)];
                    for (i, &ss) in SessionSort::ALL.iter().enumerate() {
                        if i > 0 {
                            s_spans.push(Span::styled("/", muted_st));
                        }
                        s_spans.push(Span::styled(
                            ss.label(),
                            if ss == self.session_sort {
                                acc_st
                            } else {
                                muted_st
                            },
                        ));
                    }
                    segs.push(s_spans);
                }
                UsageTab::Models => {
                    segs.push(vec![
                        Span::styled("s sort: ", key_st),
                        Span::styled(self.model_sort.label(), acc_st),
                    ]);
                }
                UsageTab::Plan => {}
            }
        }

        // Provider filter
        segs.push(vec![
            Span::styled("p ", key_st),
            match &self.provider_filter {
                Some(p) => Span::styled(p.clone(), acc_st),
                None => Span::styled("All", muted_st),
            },
        ]);

        let single = join_controls(&segs);
        let single_w = chrome::spans_width(&single) as usize;
        if single_w <= width || segs.len() <= 1 {
            vec![Line::from(single)]
        } else {
            let mid = segs.len().div_ceil(2);
            vec![
                Line::from(join_controls(&segs[..mid])),
                Line::from(join_controls(&segs[mid..])),
            ]
        }
    }

    fn render_footer(&self, frame: &mut Frame, row1: Rect, row2: Rect) {
        let ctx: &[(&str, &str)] = if self.dashboard_open {
            &[
                ("tab/arrows", "focus card"),
                ("enter/z", "zoom tab"),
                ("r", "range"),
                ("esc", "exit dashboard"),
            ]
        } else {
            match self.active_tab {
                UsageTab::Overview => &[
                    ("↑/↓", "scroll"),
                    ("←/→", "day"),
                    ("enter", "details"),
                    ("r", "range"),
                    ("g", "mode"),
                    ("b", "group"),
                    ("c", "cost/tokens"),
                    ("esc", "close"),
                ],
                UsageTab::Plan => &[
                    ("↑/↓", "scroll"),
                    ("enter", "details"),
                    ("p", "provider"),
                    ("esc", "back"),
                ],
                UsageTab::Models => &[
                    ("↑/↓", "select"),
                    ("enter", "breakdown"),
                    ("s", "sort"),
                    ("p", "provider"),
                    ("esc", "back"),
                ],
                UsageTab::Sessions => &[
                    ("↑/↓", "select"),
                    ("enter", "details"),
                    ("s", "sort"),
                    ("p", "provider"),
                    ("esc", "back"),
                ],
            }
        };
        let global: &[(&str, &str)] = &[
            ("tab/1-4", "report"),
            ("z", "dashboard"),
            ("p", "provider"),
            ("?", "help"),
            ("R", "refresh"),
            ("q", "close"),
        ];
        chrome::render_hints_bar(frame, row1, ctx);
        chrome::render_hints_bar(frame, row2, global);
    }

    // -----------------------------------------------------------------------
    // Tab 0: Overview
    // -----------------------------------------------------------------------

    fn build_overview_lines(&self, width: usize, body_h: usize, now_ms: i64) -> Vec<Line<'static>> {
        let Some(r) = &self.report else {
            return vec![Line::from(Span::styled("No usage data.", theme::muted()))];
        };

        let mut lines: Vec<Line<'static>> = Vec::new();
        let total_tok = total_tokens(&r.totals);
        let hit_pct = cache_hit_pct(&r.totals);

        // 1. 5-stat KPI strip separated by │ hairlines (NO boxes!)
        let kpis = vec![
            ("Total spend", format_usd(r.total_cost_usd), theme::GREEN),
            (
                "Total tokens",
                charts::format_tokens(total_tok),
                theme::BLUE,
            ),
            ("Cache hit", format!("{hit_pct:.1}%"), theme::TEAL),
            (
                "Current streak",
                format!("{}d", r.burndown.current_streak_days),
                theme::LAVENDER,
            ),
            (
                "30d projected",
                format_usd(r.burndown.projected_30d_cost_usd),
                theme::YELLOW,
            ),
        ];
        lines.extend(render_kpi_strip(&kpis, width));
        lines.push(Line::default());

        // 2. Stacked bar chart + selected-day breakdown
        if !r.daily.is_empty() {
            lines.extend(self.build_daily_section(r, width, body_h));
            lines.push(Line::default());
        }

        // 3. 52-week Token activity heatmap matrix
        lines.push(section_rule_titled(
            "Token activity",
            vec![Span::styled("Last 12 months", theme::muted())],
            width,
        ));
        lines.extend(build_activity_heatmap(&r.daily, width, now_ms));
        lines.push(Line::default());

        // 4. 2-column summary: Activity insights │ Top providers & tools
        if width >= 76 {
            let left_w = (width - 3) / 2;
            let right_w = width - left_w - 3;
            let left_col = build_overview_insights(r, left_w);
            let right_col = build_overview_top_providers_tools(r, right_w);
            lines.extend(merge_two_columns(left_col, right_col, left_w, right_w));
        } else {
            lines.extend(build_overview_insights(r, width));
            lines.push(Line::default());
            lines.extend(build_overview_top_providers_tools(r, width));
        }

        lines
    }

    fn build_daily_section(
        &self,
        report: &UsageReport,
        width: usize,
        body_h: usize,
    ) -> Vec<Line<'static>> {
        let buckets = aggregate_buckets(&report.daily, self.agg);
        if buckets.is_empty() {
            return Vec::new();
        }
        let sel_idx = self.day_idx.min(buckets.len() - 1);

        let range_cost: f64 = report.daily.iter().map(|d| d.cost_usd).sum();
        let range_tok: u64 = report.daily.iter().map(|d| total_tokens(&d.tokens)).sum();
        let date_range = if report.daily.len() > 1 {
            format!(
                "{} – {}",
                short_date_label(&report.daily[0].date),
                short_date_label(&report.daily[report.daily.len() - 1].date)
            )
        } else {
            short_date_label(&report.daily[0].date)
        };

        let headline = section_rule_titled(
            &format!(
                "{} usage · {} · {} tokens",
                self.agg.label(),
                format_usd(range_cost),
                charts::format_tokens(range_tok)
            ),
            vec![Span::styled(date_range, theme::muted())],
            width,
        );

        let side_by_side = width >= 104;
        let panel_w = if width >= 130 { 42 } else { 38 };
        let chart_w = if side_by_side {
            width.saturating_sub(panel_w + 3)
        } else {
            width
        };
        let mut chart_h = if side_by_side { 11 } else { 10 };
        if body_h > 0 && chart_h > body_h.saturating_sub(5) {
            chart_h = body_h.saturating_sub(5);
        }
        chart_h = chart_h.max(6);

        let (chart_lines, series) = build_stacked_bar_chart(
            &buckets,
            report,
            sel_idx,
            self.group_by,
            self.use_cost,
            chart_w,
            chart_h,
        );
        let breakdown_w = if side_by_side { panel_w } else { width };
        let breakdown_lines = self.build_day_breakdown(&buckets[sel_idx], &series, breakdown_w);

        let mut lines = vec![headline, Line::default()];
        if side_by_side {
            lines.extend(merge_two_columns(
                chart_lines,
                breakdown_lines,
                chart_w,
                panel_w,
            ));
        } else {
            lines.extend(chart_lines);
            lines.push(Line::default());
            lines.extend(breakdown_lines);
        }
        lines
    }

    fn build_day_breakdown(
        &self,
        day: &DailyBucket,
        series: &[SeriesItem],
        width: usize,
    ) -> Vec<Line<'static>> {
        let meta = format!(
            "{} · {}",
            format_usd(day.cost_usd),
            charts::format_tokens(total_tokens(&day.tokens))
        );
        let mut lines = vec![section_rule_titled(
            &short_date_label(&day.date),
            vec![Span::styled(meta, theme::muted())],
            width,
        )];

        let max_lbl = width.saturating_sub(18).max(10);
        for s in series {
            let val = if self.use_cost {
                format_usd(s.cost_usd)
            } else {
                charts::format_tokens(s.tokens)
            };
            let left = vec![
                Span::raw(" "),
                Span::styled("●", Style::default().fg(s.color)),
                Span::styled(
                    format!(" {}", chrome::truncate_str(&s.label, max_lbl)),
                    theme::text(),
                ),
            ];
            let right = vec![
                Span::styled(format!("{:3.0}%  ", s.share), theme::muted()),
                Span::styled(format!("{val} "), theme::text()),
            ];
            lines.push(align_left_right(left, right, width));
        }

        if self.expanded {
            lines.push(Line::from(Span::styled(
                "─".repeat(width),
                Style::default().fg(theme::SURFACE0),
            )));
            lines.push(Line::from(Span::styled(
                format!(
                    " Input: {} · Cache Read: {}",
                    charts::format_tokens(day.tokens.uncached_input_tokens),
                    charts::format_tokens(day.tokens.cached_input_tokens),
                ),
                theme::muted(),
            )));
            lines.push(Line::from(Span::styled(
                format!(
                    " Cache Write: {} · Output: {}",
                    charts::format_tokens(day.tokens.cache_creation_tokens),
                    charts::format_tokens(day.tokens.output_tokens),
                ),
                theme::muted(),
            )));
            lines.push(Line::from(Span::styled(
                format!(
                    " Turns: {} · Sessions: {} · Saved: {}",
                    day.turns,
                    day.sessions,
                    format_usd(day.cache_savings_usd),
                ),
                theme::muted(),
            )));
        }
        lines
    }

    // -----------------------------------------------------------------------
    // Tab 1: Plan & Rate Limits
    // -----------------------------------------------------------------------

    fn filtered_limit_accounts(&self) -> Vec<&LimitAccount> {
        let Some(lim) = &self.limits else {
            return Vec::new();
        };
        lim.accounts
            .iter()
            .filter(|a| {
                self.provider_filter
                    .as_deref()
                    .is_none_or(|f| a.provider.eq_ignore_ascii_case(f))
            })
            .collect()
    }

    fn build_plan_lines(&self, width: usize, now_ms: i64) -> Vec<Line<'static>> {
        let accounts = self.filtered_limit_accounts();
        let notices: Vec<_> = self
            .limits
            .as_ref()
            .map(|l| {
                l.notices
                    .iter()
                    .filter(|n| {
                        self.provider_filter
                            .as_deref()
                            .is_none_or(|f| n.provider.eq_ignore_ascii_case(f))
                    })
                    .collect()
            })
            .unwrap_or_default();

        let status_right = if self.loading_limits {
            vec![Span::styled("Refreshing…", theme::accent())]
        } else if let Some(l) = &self.limits
            && l.generated_at_ms.0 > 0
        {
            vec![Span::styled(
                format!("Updated {}", format_hhmm(l.generated_at_ms.0)),
                theme::muted(),
            )]
        } else {
            Vec::new()
        };

        let mut lines: Vec<Line<'static>> = Vec::new();
        lines.push(section_rule_titled(
            "Plan & Rate Limits",
            status_right,
            width,
        ));

        if !accounts.is_empty() {
            const ORDER: [&str; 7] = [
                "claude",
                "codex",
                "antigravity",
                "opencode",
                "cursor-agent",
                "grok",
                "muse",
            ];
            let mut by_prov: BTreeMap<String, Vec<&LimitAccount>> = BTreeMap::new();
            for acc in accounts {
                let k = acc.provider.trim().to_ascii_lowercase();
                let key = if k.is_empty() { "other".to_owned() } else { k };
                by_prov.entry(key).or_default().push(acc);
            }
            let mut prov_order: Vec<String> = Vec::new();
            for p in ORDER {
                if by_prov.contains_key(p) {
                    prov_order.push(p.to_owned());
                }
            }
            for k in by_prov.keys() {
                if !prov_order.contains(k) {
                    prov_order.push(k.clone());
                }
            }

            for prov in prov_order {
                let group = &by_prov[&prov];
                let unit = if group.len() == 1 {
                    "account"
                } else {
                    "accounts"
                };
                lines.push(Line::from(vec![
                    Span::raw(" "),
                    Span::styled("▸ ", theme::accent()),
                    Span::styled(
                        provider_display_name(&prov),
                        Style::default()
                            .fg(theme::SUBTEXT0)
                            .add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(format!(" ({} {unit})", group.len()), theme::muted()),
                ]));

                let min_card_w = 66usize;
                let sep_w = 3usize;
                let mut cols = ((width + sep_w) / (min_card_w + sep_w))
                    .max(1)
                    .min(group.len());
                if cols > 1 && group.len() > cols {
                    let rows = group.len().div_ceil(cols);
                    cols = group.len().div_ceil(rows);
                }

                if cols >= 2 {
                    let total_sep = (cols - 1) * sep_w;
                    let base_w = (width.saturating_sub(total_sep)) / cols;
                    for chunk in group.chunks(cols) {
                        let mut cards: Vec<Vec<Line<'static>>> = Vec::with_capacity(chunk.len());
                        let mut col_ws: Vec<usize> = Vec::with_capacity(chunk.len());
                        for (c, acc) in chunk.iter().enumerate() {
                            let cw = if c + 1 == cols {
                                width.saturating_sub(total_sep + base_w * (cols - 1))
                            } else {
                                base_w
                            };
                            col_ws.push(cw);
                            cards.push(build_limit_account_card(acc, now_ms, cw, true));
                        }
                        lines.extend(merge_multi_columns(&cards, &col_ws));
                        lines.push(Line::default());
                    }
                } else {
                    for acc in group {
                        lines.extend(build_limit_account_card(acc, now_ms, width, false));
                        lines.push(Line::default());
                    }
                }
            }
        } else {
            let msg = if self.loading_limits {
                "  Refreshing plan limits…"
            } else {
                "  No live rate-limit windows reported."
            };
            lines.push(Line::from(Span::styled(msg, theme::muted())));
            lines.push(Line::default());
        }

        if !notices.is_empty() {
            for n in notices {
                let src = if n.profile.is_empty() {
                    n.provider.clone()
                } else {
                    format!("{}/{}", n.provider, n.profile)
                };
                lines.push(Line::from(vec![
                    Span::styled("  ⚠ ", Style::default().fg(theme::YELLOW)),
                    Span::styled(format!("{src}: {}", n.message), theme::muted()),
                ]));
            }
            lines.push(Line::default());
        }

        // 2. Monthly Burndown & Projection
        lines.push(section_rule_titled(
            "Monthly Burndown & Projection",
            vec![Span::styled("Current period", theme::muted())],
            width,
        ));
        if let Some(r) = &self.report {
            let b = &r.burndown;
            let kpis = vec![
                ("Spent", format_usd(r.total_cost_usd), theme::GREEN),
                (
                    "Avg daily burn",
                    format!("{}/day", format_usd(b.avg_daily_cost_usd)),
                    theme::BLUE,
                ),
                (
                    "30d projected",
                    format_usd(b.projected_30d_cost_usd),
                    theme::YELLOW,
                ),
                (
                    "Cache savings",
                    format_usd(r.total_cache_savings_usd),
                    theme::TEAL,
                ),
            ];
            lines.extend(render_kpi_strip(&kpis, width));
            if !b.projections.is_empty() {
                lines.push(Line::default());
                for p in &b.projections {
                    let mult_col = if p.value_multiplier >= 1.0 {
                        theme::GREEN
                    } else {
                        theme::YELLOW
                    };
                    let pct_used = if p.monthly_cost_usd > 0.0 {
                        (p.projected_30d_usd / p.monthly_cost_usd * 100.0).min(100.0)
                    } else {
                        0.0
                    };
                    let mut row = vec![
                        Span::raw("  "),
                        Span::styled(
                            format!("{:<14} ", chrome::truncate_str(&p.plan_name, 14)),
                            Style::default().fg(theme::TEAL),
                        ),
                    ];
                    row.extend(charts::codex_quota_bar_spans(pct_used, 16));
                    row.push(Span::styled(
                        format!(
                            "  {} / {}  ",
                            format_usd(p.projected_30d_usd),
                            format_usd(p.monthly_cost_usd)
                        ),
                        theme::subtext(),
                    ));
                    row.push(Span::styled(
                        format!("{:.1}×", p.value_multiplier),
                        Style::default().fg(mult_col).add_modifier(Modifier::BOLD),
                    ));
                    lines.push(Line::from(row));
                }
            }
        }
        lines.push(Line::default());

        // 3. Recent 5-hour Periods
        lines.push(section_rule_titled(
            "Recent 5-hour Periods",
            Vec::new(),
            width,
        ));
        let blocks = self
            .report
            .as_ref()
            .map(|r| r.burndown.recent_blocks.as_slice())
            .unwrap_or(&[]);
        if blocks.is_empty() {
            lines.push(Line::from(Span::styled(
                "  No 5-hour history recorded.",
                theme::muted(),
            )));
        } else {
            for (i, blk) in blocks.iter().enumerate() {
                let sel = i == self.selected_row;
                let bg = if sel { theme::SURFACE0 } else { theme::BASE };
                let label = format!(
                    "{}–{}",
                    format_hhmm(blk.start_ms.0),
                    format_hhmm(blk.end_ms.0)
                );
                let marker = if sel { "› " } else { "  " };
                let row = vec![
                    Span::styled(
                        marker,
                        Style::default()
                            .fg(if sel {
                                theme::LAVENDER
                            } else {
                                theme::OVERLAY0
                            })
                            .bg(bg)
                            .add_modifier(if sel {
                                Modifier::BOLD
                            } else {
                                Modifier::empty()
                            }),
                    ),
                    Span::styled(
                        format!("{label:<18} "),
                        Style::default().fg(theme::TEXT).bg(bg),
                    ),
                    Span::styled(
                        format!("{:>10}  ", charts::format_tokens(total_tokens(&blk.tokens))),
                        Style::default().fg(theme::SUBTEXT0).bg(bg),
                    ),
                    Span::styled(
                        format!("{:>10}  ", format_usd(blk.cost_usd)),
                        Style::default().fg(theme::GREEN).bg(bg),
                    ),
                    Span::styled(
                        format!("{} turns", blk.turns),
                        Style::default().fg(theme::OVERLAY0).bg(bg),
                    ),
                ];
                lines.push(fill_row_bg(row, width, bg));
            }
        }

        lines
    }

    // -----------------------------------------------------------------------
    // Tab 2: Models (Borderless table matching Go)
    // -----------------------------------------------------------------------

    fn filtered_models(&self) -> Vec<ModelSummary> {
        let Some(report) = &self.report else {
            return Vec::new();
        };
        let mut models: Vec<ModelSummary> = report
            .models
            .iter()
            .filter(|m| {
                self.provider_filter
                    .as_deref()
                    .is_none_or(|f| m.provider.eq_ignore_ascii_case(f))
            })
            .cloned()
            .collect();
        match self.model_sort {
            ModelSort::Cost => models.sort_by(|a, b| {
                b.cost_usd
                    .total_cmp(&a.cost_usd)
                    .then_with(|| a.model.cmp(&b.model))
            }),
            ModelSort::Tokens => models.sort_by(|a, b| {
                total_tokens(&b.tokens)
                    .cmp(&total_tokens(&a.tokens))
                    .then_with(|| a.model.cmp(&b.model))
            }),
            ModelSort::Name => models.sort_by(|a, b| a.model.cmp(&b.model)),
        }
        models
    }

    fn build_models_lines(&self, width: usize) -> Vec<Line<'static>> {
        let models = self.filtered_models();
        if models.is_empty() {
            return vec![Line::from(Span::styled(
                "  No model usage recorded.",
                theme::muted(),
            ))];
        }
        let total_cost: f64 = models.iter().map(|m| m.cost_usd).sum();
        let prov_w = 12usize;
        let model_w = width.saturating_sub(60).clamp(16, 80);

        let hdr = format!(
            "  {:<model_w$} {:<prov_w$} {:>8} {:>8} {:>8} {:>9} {:>6}",
            "Model", "Provider", "Tokens", "CacheHit", "$/1M", "Cost", "Share"
        );
        let mut lines = vec![
            Line::from(Span::styled(hdr, theme::muted())),
            Line::from(Span::styled(
                "─".repeat(width),
                Style::default().fg(theme::SURFACE0),
            )),
        ];

        for (i, ms) in models.iter().enumerate() {
            let sel = i == self.selected_row;
            let bg = if sel { theme::SURFACE0 } else { theme::BASE };
            let tok = total_tokens(&ms.tokens);
            let hit = cache_hit_pct(&ms.tokens);
            let per_m = if tok > 0 {
                ms.cost_usd / (tok as f64 / 1_000_000.0)
            } else {
                0.0
            };
            let share = if total_cost > 0.0 {
                (ms.cost_usd / total_cost) * 100.0
            } else {
                0.0
            };
            let row = vec![
                Span::styled(
                    format!("  {} ", chrome::pad_right(&ms.model, model_w)),
                    Style::default().fg(theme::TEXT).bg(bg),
                ),
                Span::styled(
                    format!("{} ", chrome::pad_right(&ms.provider, prov_w)),
                    Style::default().fg(theme::TEAL).bg(bg),
                ),
                Span::styled(
                    format!("{:>8} ", charts::format_tokens(tok)),
                    Style::default().fg(theme::SUBTEXT0).bg(bg),
                ),
                Span::styled(
                    format!("{:>7.1}% ", hit),
                    Style::default().fg(theme::SUBTEXT0).bg(bg),
                ),
                Span::styled(
                    format!("{:>8} ", format_usd(per_m)),
                    Style::default().fg(theme::SUBTEXT0).bg(bg),
                ),
                Span::styled(
                    format!("{:>9} ", format_usd(ms.cost_usd)),
                    Style::default().fg(theme::GREEN).bg(bg),
                ),
                Span::styled(
                    format!("{:>5.1}%", share),
                    Style::default().fg(theme::OVERLAY0).bg(bg),
                ),
            ];
            lines.push(fill_row_bg(row, width, bg));

            if sel && self.expanded {
                let detail = format!(
                    "    Input {} · Cache Read {} · Cache Write {} · Output {} · Savings {}",
                    charts::format_tokens(ms.tokens.uncached_input_tokens),
                    charts::format_tokens(ms.tokens.cached_input_tokens),
                    charts::format_tokens(ms.tokens.cache_creation_tokens),
                    charts::format_tokens(ms.tokens.output_tokens),
                    format_usd(ms.cache_savings_usd),
                );
                lines.push(Line::from(Span::styled(detail, theme::muted())));
            }
        }

        lines
    }

    // -----------------------------------------------------------------------
    // Tab 3: Sessions (Borderless table matching Go)
    // -----------------------------------------------------------------------

    fn filtered_sessions(&self) -> Vec<SessionSummary> {
        let Some(report) = &self.report else {
            return Vec::new();
        };
        let mut sessions: Vec<SessionSummary> = report
            .sessions
            .iter()
            .filter(|s| {
                self.provider_filter
                    .as_deref()
                    .is_none_or(|f| s.provider.eq_ignore_ascii_case(f))
            })
            .cloned()
            .collect();
        match self.session_sort {
            SessionSort::Cost => sessions.sort_by(|a, b| {
                b.cost_usd
                    .total_cmp(&a.cost_usd)
                    .then_with(|| a.session_id.cmp(&b.session_id))
            }),
            SessionSort::Tokens => sessions.sort_by(|a, b| {
                total_tokens(&b.tokens)
                    .cmp(&total_tokens(&a.tokens))
                    .then_with(|| a.session_id.cmp(&b.session_id))
            }),
            SessionSort::Recent => sessions.sort_by(|a, b| {
                b.last_active_ms
                    .cmp(&a.last_active_ms)
                    .then_with(|| a.session_id.cmp(&b.session_id))
            }),
        }
        sessions
    }

    fn build_sessions_lines(&self, width: usize, body_h: usize, now_ms: i64) -> Vec<Line<'static>> {
        let sessions = self.filtered_sessions();
        if sessions.is_empty() {
            return vec![Line::from(Span::styled(
                "  No sessions recorded.",
                theme::muted(),
            ))];
        }
        let prov_w = 12usize;
        let name_w = width.saturating_sub(46).clamp(18, 96);
        let hdr = format!(
            "  {:<name_w$} {:<prov_w$} {:>8} {:>9} {:>10}",
            "Session / Project", "Provider", "Tokens", "Cost", "When"
        );
        let mut lines = vec![
            Line::from(Span::styled(hdr, theme::muted())),
            Line::from(Span::styled(
                "─".repeat(width),
                Style::default().fg(theme::SURFACE0),
            )),
        ];

        let vis_rows = body_h.saturating_sub(4).max(2);
        let start = chrome::window_start(self.selected_row, sessions.len(), vis_rows);
        let end = (start + vis_rows).min(sessions.len());

        for (i, s) in sessions.iter().enumerate().take(end).skip(start) {
            let sel = i == self.selected_row;
            let bg = if sel { theme::SURFACE0 } else { theme::BASE };
            let label = project_label(&s.cwd, &s.session_id);
            let when = if s.last_active_ms.0 > 0 {
                format!(
                    "{} ago",
                    format_duration_ms(now_ms.saturating_sub(s.last_active_ms.0))
                )
            } else {
                "—".to_owned()
            };
            let row = vec![
                Span::styled(
                    format!("  {} ", chrome::pad_right(&label, name_w)),
                    Style::default().fg(theme::TEXT).bg(bg),
                ),
                Span::styled(
                    format!("{} ", chrome::pad_right(&s.provider, prov_w)),
                    Style::default().fg(theme::TEAL).bg(bg),
                ),
                Span::styled(
                    format!("{:>8} ", charts::format_tokens(total_tokens(&s.tokens))),
                    Style::default().fg(theme::SUBTEXT0).bg(bg),
                ),
                Span::styled(
                    format!("{:>9} ", format_usd(s.cost_usd)),
                    Style::default().fg(theme::GREEN).bg(bg),
                ),
                Span::styled(
                    format!("{when:>10}"),
                    Style::default().fg(theme::OVERLAY0).bg(bg),
                ),
            ];
            lines.push(fill_row_bg(row, width, bg));

            if sel && self.expanded {
                let dur = format_duration_ms(s.last_active_ms.0.saturating_sub(s.started_ms.0));
                let detail = format!(
                    "    Model: {} · In {} / Cache {} / Out {} · Turns {} · Dur {}",
                    if s.model.is_empty() { "—" } else { &s.model },
                    charts::format_tokens(s.tokens.uncached_input_tokens),
                    charts::format_tokens(s.tokens.cached_input_tokens),
                    charts::format_tokens(s.tokens.output_tokens),
                    s.turns,
                    dur,
                );
                lines.push(Line::from(Span::styled(detail, theme::muted())));
            }
        }

        lines.push(Line::from(Span::styled(
            "─".repeat(width),
            Style::default().fg(theme::SURFACE0),
        )));
        lines.push(Line::from(Span::styled(
            format!(
                "  Showing {}–{} of {} sessions",
                start + 1,
                end,
                sessions.len()
            ),
            theme::muted(),
        )));
        lines
    }

    // -----------------------------------------------------------------------
    // 2×2 Dashboard Grid (z toggle) matching Go
    // -----------------------------------------------------------------------

    fn build_dashboard_lines(
        &self,
        width: usize,
        body_h: usize,
        now_ms: i64,
    ) -> Vec<Line<'static>> {
        let two_col = width >= 104;
        let card_titles = ["1 Overview", "2 Plan", "3 Models", "4 Sessions"];
        let card_w = if two_col {
            width.saturating_sub(2) / 2
        } else {
            width
        };
        let card_h = if two_col {
            (body_h / 2).max(5)
        } else {
            (body_h / 4).max(5)
        };
        let inner_w = card_w.saturating_sub(4).max(10);
        let inner_h = card_h.saturating_sub(2).max(2);

        let build_card = |idx: usize, content: Vec<Line<'static>>| -> Vec<Line<'static>> {
            let focused = self.dash_focus == idx;
            let b_col = if focused {
                theme::LAVENDER
            } else {
                theme::SURFACE1
            };
            let b_st = Style::default().fg(b_col).bg(theme::BASE);
            let title_str = format!("{}{}", if focused { "▸ " } else { "  " }, card_titles[idx]);
            let t_st = if focused {
                theme::accent()
            } else {
                theme::muted()
            };
            let top_fill = card_w
                .saturating_sub(4 + UnicodeWidthStr::width(title_str.as_str()))
                .max(1);
            let top = Line::from(vec![
                Span::styled("╭─ ", b_st),
                Span::styled(title_str, t_st),
                Span::styled(format!(" {}╮", "─".repeat(top_fill)), b_st),
            ]);
            let bot = Line::from(Span::styled(
                format!("╰{}╯", "─".repeat(card_w.saturating_sub(2).max(1))),
                b_st,
            ));

            let mut out = Vec::with_capacity(card_h);
            out.push(top);
            for r in 0..inner_h {
                let mut row_spans = vec![Span::styled("│ ", b_st)];
                let body_spans = content.get(r).map(|l| l.spans.clone()).unwrap_or_default();
                let clipped = chrome::truncate_spans(body_spans, inner_w);
                let used = chrome::spans_width(&clipped) as usize;
                row_spans.extend(clipped);
                if used < inner_w {
                    row_spans.push(Span::styled(
                        " ".repeat(inner_w - used),
                        Style::default().bg(theme::BASE),
                    ));
                }
                row_spans.push(Span::styled(" │", b_st));
                out.push(Line::from(row_spans));
            }
            out.push(bot);
            out
        };

        let c0 = build_card(0, self.build_overview_lines(inner_w, inner_h, now_ms));
        let c1 = build_card(1, self.build_plan_dashboard_card(inner_w));
        let c2 = build_card(2, self.build_models_lines(inner_w));
        let c3 = build_card(3, self.build_sessions_lines(inner_w, inner_h, now_ms));

        let mut out = Vec::new();
        if two_col {
            for r in 0..c0.len().max(c1.len()) {
                let mut spans = c0.get(r).map(|l| l.spans.clone()).unwrap_or_default();
                spans.push(Span::styled("  ", Style::default().bg(theme::BASE)));
                spans.extend(c1.get(r).map(|l| l.spans.clone()).unwrap_or_default());
                out.push(Line::from(spans));
            }
            for r in 0..c2.len().max(c3.len()) {
                let mut spans = c2.get(r).map(|l| l.spans.clone()).unwrap_or_default();
                spans.push(Span::styled("  ", Style::default().bg(theme::BASE)));
                spans.extend(c3.get(r).map(|l| l.spans.clone()).unwrap_or_default());
                out.push(Line::from(spans));
            }
        } else {
            out.extend(c0);
            out.extend(c1);
            out.extend(c2);
            out.extend(c3);
        }
        out.truncate(body_h);
        out
    }

    fn build_plan_dashboard_card(&self, _width: usize) -> Vec<Line<'static>> {
        let accounts = self.filtered_limit_accounts();
        let mut lines = Vec::new();
        let mut total_credits = 0u32;
        for acc in accounts.iter().take(4) {
            if let Some(c) = &acc.reset_credits {
                total_credits += c.available_count;
            }
            if let Some(w) = acc.windows.first() {
                let rem = (100.0 - w.used_percent).clamp(0.0, 100.0);
                let prof = if let Some(p) = acc.profiles.first() {
                    format!("{}/{p}", acc.provider)
                } else {
                    acc.provider.clone()
                };
                let mut spans = vec![Span::styled(
                    format!("{} ", chrome::pad_right(&prof, 18)),
                    theme::accent(),
                )];
                spans.extend(charts::codex_quota_bar_spans(w.used_percent, 10));
                spans.push(Span::styled(format!(" {:3.0}% left", rem), theme::text()));
                if let Some(plan) = &acc.plan {
                    spans.push(Span::styled(
                        format!(" {plan}"),
                        Style::default().fg(theme::TEAL),
                    ));
                }
                lines.push(Line::from(spans));
            }
        }
        if total_credits > 0 {
            let noun = if total_credits == 1 {
                "reset credit"
            } else {
                "reset credits"
            };
            lines.push(Line::from(Span::styled(
                format!("✦ {total_credits} {noun} available"),
                Style::default()
                    .fg(theme::GREEN)
                    .add_modifier(Modifier::BOLD),
            )));
        }
        if let Some(r) = &self.report {
            lines.push(Line::from(Span::styled(
                format!(
                    "30d proj: {} · spent: {}",
                    format_usd(r.burndown.projected_30d_cost_usd),
                    format_usd(r.total_cost_usd)
                ),
                theme::muted(),
            )));
        }
        lines
    }

    // -----------------------------------------------------------------------
    // Help Overlay (?)
    // -----------------------------------------------------------------------

    fn render_help_overlay(&self, frame: &mut Frame, area: Rect) {
        let popup = chrome::centered_rect(64, 19, area);
        let inner = chrome::render_modal_frame(frame, popup, "Usage Shortcuts", theme::LAVENDER);
        let rows = [
            ("1–4 / Tab", "Switch report tab"),
            ("z", "Toggle 2×2 dashboard grid"),
            ("r", "Cycle range (7d / 30d / 90d / all)"),
            ("p", "Filter by provider"),
            ("g", "Cycle activity mode (Daily / Weekly / Cum)"),
            ("b", "Cycle daily breakdown grouping (Overview)"),
            ("c", "Toggle Cost / Tokens (Overview)"),
            ("s", "Cycle sort order (Models / Sessions)"),
            ("← / →", "Select day on daily usage chart (Overview)"),
            ("↑ / ↓", "Move selection or scroll"),
            ("Enter", "Expand details / zoom dashboard card"),
            ("R / Ctrl-r", "Force refresh usage data"),
            ("?", "Toggle this help dialog"),
            ("Esc / q", "Back / close popup"),
        ];
        let mut lines: Vec<Line<'static>> = rows
            .iter()
            .map(|(k, d)| {
                Line::from(vec![
                    Span::styled(format!(" {k:<13} "), theme::accent()),
                    Span::styled((*d).to_owned(), theme::subtext()),
                ])
            })
            .collect();
        lines.push(Line::default());
        lines.push(Line::from(Span::styled(
            " Press ? or Esc to close",
            theme::muted(),
        )));
        frame.render_widget(Clear, inner);
        frame.render_widget(
            Paragraph::new(lines).style(Style::default().bg(theme::BASE)),
            inner,
        );
    }
}

// ---------------------------------------------------------------------------
// Chart & Layout Helpers (faithful to Go `usage.go` + `usage_charts.go`)
// ---------------------------------------------------------------------------

struct SeriesItem {
    label: String,
    color: Color,
    tokens: u64,
    cost_usd: f64,
    share: f64,
}

fn join_controls(segs: &[Vec<Span<'static>>]) -> Vec<Span<'static>> {
    let sep = Span::styled(" · ", theme::muted());
    let mut out = Vec::new();
    for (i, seg) in segs.iter().enumerate() {
        if i > 0 {
            out.push(sep.clone());
        }
        out.extend(seg.iter().cloned());
    }
    out
}

fn section_rule_titled(title: &str, right: Vec<Span<'static>>, width: usize) -> Line<'static> {
    let title_span = Span::styled(
        title.to_owned(),
        Style::default()
            .fg(theme::TEXT)
            .bg(theme::BASE)
            .add_modifier(Modifier::BOLD),
    );
    let lw = UnicodeWidthStr::width(title);
    let rw = chrome::spans_width(&right) as usize;
    let rule_st = Style::default().fg(theme::SURFACE0).bg(theme::BASE);

    if rw == 0 {
        if width > lw + 4 {
            let rem = width - lw - 2;
            return Line::from(vec![
                title_span,
                Span::styled("  ", Style::default().bg(theme::BASE)),
                Span::styled("─".repeat(rem), rule_st),
            ]);
        }
        return Line::from(title_span);
    }

    if width > lw + rw + 6 {
        let rem = width - lw - rw - 4;
        let mut spans = vec![
            title_span,
            Span::styled("  ", Style::default().bg(theme::BASE)),
            Span::styled("─".repeat(rem), rule_st),
            Span::styled("  ", Style::default().bg(theme::BASE)),
        ];
        spans.extend(right);
        return Line::from(spans);
    }
    align_left_right(vec![title_span], right, width)
}

fn align_left_right(
    left: Vec<Span<'static>>,
    right: Vec<Span<'static>>,
    width: usize,
) -> Line<'static> {
    let lw = chrome::spans_width(&left) as usize;
    let rw = chrome::spans_width(&right) as usize;
    if rw > 0 && lw + rw + 2 <= width {
        let mut out = left;
        out.push(Span::styled(
            " ".repeat(width - lw - rw),
            Style::default().bg(theme::BASE),
        ));
        out.extend(right);
        Line::from(out)
    } else {
        Line::from(chrome::truncate_spans(left, width))
    }
}

fn fill_row_bg(spans: Vec<Span<'static>>, width: usize, bg: Color) -> Line<'static> {
    let w = chrome::spans_width(&spans) as usize;
    let mut out = spans;
    if w < width {
        out.push(Span::styled(" ".repeat(width - w), Style::default().bg(bg)));
    }
    Line::from(out).style(Style::default().bg(bg))
}

fn render_kpi_strip(items: &[(&str, String, Color)], width: usize) -> Vec<Line<'static>> {
    if items.is_empty() {
        return Vec::new();
    }
    let cols = if items.len() >= 5 && width >= 88 {
        5
    } else if items.len() == 4 && width >= 68 {
        4
    } else if width >= 54 {
        items.len().min(3)
    } else if width >= 36 {
        items.len().min(2)
    } else {
        1
    };

    let v_sep = Span::styled(" │ ", Style::default().fg(theme::SURFACE0).bg(theme::BASE));
    let mut lines = Vec::new();
    for (ci, chunk) in items.chunks(cols).enumerate() {
        if ci > 0 {
            lines.push(Line::default());
        }
        let n = chunk.len();
        let sep_total = (n - 1) * 3;
        let avail = width.saturating_sub(sep_total).max(n * 10);
        let col_w = avail / n;

        let mut val_spans = Vec::new();
        let mut lbl_spans = Vec::new();
        for (i, (lbl, val, color)) in chunk.iter().enumerate() {
            if i > 0 {
                val_spans.push(v_sep.clone());
                lbl_spans.push(v_sep.clone());
            }
            let cw = if i + 1 == n {
                avail.saturating_sub(col_w * (n - 1))
            } else {
                col_w
            };
            val_spans.push(Span::styled(
                chrome::pad_right(&format!(" {val}"), cw),
                Style::default()
                    .fg(*color)
                    .bg(theme::BASE)
                    .add_modifier(Modifier::BOLD),
            ));
            lbl_spans.push(Span::styled(
                chrome::pad_right(&format!(" {lbl}"), cw),
                Style::default().fg(theme::OVERLAY0).bg(theme::BASE),
            ));
        }
        lines.push(Line::from(val_spans));
        lines.push(Line::from(lbl_spans));
    }
    lines
}

fn merge_two_columns(
    left: Vec<Line<'static>>,
    right: Vec<Line<'static>>,
    left_w: usize,
    right_w: usize,
) -> Vec<Line<'static>> {
    let max_rows = left.len().max(right.len());
    let sep = Span::styled(" │ ", Style::default().fg(theme::SURFACE0).bg(theme::BASE));
    let mut out = Vec::with_capacity(max_rows);
    for i in 0..max_rows {
        let l_spans = left.get(i).map(|l| l.spans.clone()).unwrap_or_default();
        let r_spans = right.get(i).map(|l| l.spans.clone()).unwrap_or_default();
        let l_clip = chrome::truncate_spans(l_spans, left_w);
        let l_used = chrome::spans_width(&l_clip) as usize;
        let r_clip = chrome::truncate_spans(r_spans, right_w);

        let mut row = l_clip;
        if l_used < left_w {
            row.push(Span::styled(
                " ".repeat(left_w - l_used),
                Style::default().bg(theme::BASE),
            ));
        }
        row.push(sep.clone());
        row.extend(r_clip);
        out.push(Line::from(row));
    }
    out
}

fn merge_multi_columns(cards: &[Vec<Line<'static>>], col_ws: &[usize]) -> Vec<Line<'static>> {
    let max_rows = cards.iter().map(Vec::len).max().unwrap_or(0);
    let sep = Span::styled(" │ ", Style::default().fg(theme::SURFACE0).bg(theme::BASE));
    let mut out = Vec::with_capacity(max_rows);
    for r in 0..max_rows {
        let mut row = Vec::new();
        for (c, card) in cards.iter().enumerate() {
            if c > 0 {
                row.push(sep.clone());
            }
            let cw = col_ws[c];
            let spans = card.get(r).map(|l| l.spans.clone()).unwrap_or_default();
            let clip = chrome::truncate_spans(spans, cw);
            let used = chrome::spans_width(&clip) as usize;
            row.extend(clip);
            if used < cw {
                row.push(Span::styled(
                    " ".repeat(cw - used),
                    Style::default().bg(theme::BASE),
                ));
            }
        }
        out.push(Line::from(row));
    }
    out
}

fn build_overview_insights(r: &UsageReport, width: usize) -> Vec<Line<'static>> {
    let peak = r.daily.iter().max_by_key(|d| total_tokens(&d.tokens));
    let peak_desc = match peak {
        Some(d) => format!(
            "{} ({})",
            short_date_label(&d.date),
            charts::format_tokens(total_tokens(&d.tokens))
        ),
        None => "—".to_owned(),
    };
    let tot_tok = total_tokens(&r.totals);
    let cost_per_m = if tot_tok > 0 {
        r.total_cost_usd / (tot_tok as f64 / 1_000_000.0)
    } else {
        0.0
    };
    let rows = [
        ("Cache savings", format_usd(r.total_cache_savings_usd)),
        ("Cost / 1M tokens", format_usd(cost_per_m)),
        (
            "Avg daily burn",
            format!("{}/day", format_usd(r.burndown.avg_daily_cost_usd)),
        ),
        ("Peak day", peak_desc),
        (
            "Longest streak",
            format!("{}d", r.burndown.longest_streak_days),
        ),
        ("Active days", format!("{}", r.burndown.active_days_30d)),
        ("Sessions", format!("{}", r.total_sessions)),
    ];
    let mut out = vec![section_rule_titled("Activity insights", Vec::new(), width)];
    for (k, v) in rows {
        out.push(align_left_right(
            vec![Span::styled(format!(" {k}"), theme::muted())],
            vec![Span::styled(format!("{v} "), theme::text())],
            width,
        ));
    }
    out
}

fn build_overview_top_providers_tools(r: &UsageReport, width: usize) -> Vec<Line<'static>> {
    let mut out = vec![section_rule_titled(
        "Top providers & tools",
        Vec::new(),
        width,
    )];
    let total_cost: f64 = r.providers.iter().map(|p| p.cost_usd).sum();
    for (i, p) in r.providers.iter().take(4).enumerate() {
        let col = theme::SERIES_COLORS[i % theme::SERIES_COLORS.len()];
        let share = if total_cost > 0.0 {
            (p.cost_usd / total_cost) * 100.0
        } else {
            0.0
        };
        let left = vec![
            Span::raw(" "),
            Span::styled("●", Style::default().fg(col)),
            Span::styled(
                format!(
                    " {}",
                    chrome::truncate_str(&p.provider, width.saturating_sub(20).max(10))
                ),
                theme::text(),
            ),
        ];
        let right = vec![
            Span::styled(format!("{} ", format_usd(p.cost_usd)), theme::text()),
            Span::styled(format!("{:3.0}% ", share), theme::muted()),
        ];
        out.push(align_left_right(left, right, width));
    }
    if !r.tools.is_empty() {
        out.push(Line::from(Span::styled(" Top tools", theme::subtext())));
        for t in r.tools.iter().take(4) {
            let left = vec![Span::styled(
                format!(
                    "   {}",
                    chrome::truncate_str(&t.name, width.saturating_sub(16).max(10))
                ),
                theme::text(),
            )];
            let right = vec![Span::styled(format!("{} runs ", t.calls), theme::muted())];
            out.push(align_left_right(left, right, width));
        }
    }
    out
}

fn aggregate_buckets(daily: &[DailyBucket], agg: UsageAgg) -> Vec<DailyBucket> {
    if daily.is_empty() || agg == UsageAgg::Daily {
        return daily.to_vec();
    }
    match agg {
        UsageAgg::Daily => daily.to_vec(),
        UsageAgg::Weekly => {
            let mut out: Vec<DailyBucket> = Vec::new();
            let mut by_week: HashMap<String, usize> = HashMap::new();
            for d in daily {
                let wk = week_start_iso(&d.date);
                if let Some(&idx) = by_week.get(&wk) {
                    add_bucket(&mut out[idx], d);
                } else {
                    let idx = out.len();
                    by_week.insert(wk.clone(), idx);
                    let mut b = d.clone();
                    b.date = wk;
                    out.push(b);
                }
            }
            out
        }
        UsageAgg::Cumulative => {
            let mut out = Vec::with_capacity(daily.len());
            let mut running = DailyBucket {
                date: String::new(),
                tokens: UsageTokenTotals::default(),
                cost_usd: 0.0,
                cache_savings_usd: 0.0,
                sessions: 0,
                turns: 0,
            };
            for d in daily {
                running.date = d.date.clone();
                add_bucket(&mut running, d);
                out.push(running.clone());
            }
            out
        }
    }
}

fn add_bucket(dst: &mut DailyBucket, src: &DailyBucket) {
    dst.tokens.uncached_input_tokens += src.tokens.uncached_input_tokens;
    dst.tokens.cached_input_tokens += src.tokens.cached_input_tokens;
    dst.tokens.cache_creation_tokens += src.tokens.cache_creation_tokens;
    dst.tokens.output_tokens += src.tokens.output_tokens;
    dst.tokens.reasoning_tokens += src.tokens.reasoning_tokens;
    dst.cost_usd += src.cost_usd;
    dst.cache_savings_usd += src.cache_savings_usd;
    dst.sessions += src.sessions;
    dst.turns += src.turns;
}

fn build_stacked_bar_chart(
    buckets: &[DailyBucket],
    report: &UsageReport,
    selected_idx: usize,
    group_by: UsageGroupBy,
    use_cost: bool,
    width: usize,
    height: usize,
) -> (Vec<Line<'static>>, Vec<SeriesItem>) {
    let width = width.max(24);
    let height = height.max(6);
    if buckets.is_empty() {
        return (
            vec![Line::from(Span::styled(
                "No daily usage data in range.",
                theme::muted(),
            ))],
            Vec::new(),
        );
    }

    let sel_idx = selected_idx.min(buckets.len() - 1);
    let (slot_labels, slot_weights): (Vec<String>, Vec<f64>) = match group_by {
        UsageGroupBy::Provider if !report.providers.is_empty() => {
            let total: f64 = report.providers.iter().map(|p| p.cost_usd).sum();
            let mut labels = Vec::new();
            let mut weights = Vec::new();
            for p in report.providers.iter().take(3) {
                labels.push(p.provider.clone());
                weights.push(if total > 0.0 {
                    p.cost_usd / total
                } else {
                    1.0 / report.providers.len().min(3) as f64
                });
            }
            if report.providers.len() > 3 {
                let other: f64 = report.providers[3..].iter().map(|p| p.cost_usd).sum();
                labels.push("Other".to_owned());
                weights.push(if total > 0.0 { other / total } else { 0.0 });
            }
            (labels, weights)
        }
        _ => (
            vec![
                "Input".into(),
                "Cache Read".into(),
                "Cache Write".into(),
                "Output".into(),
            ],
            Vec::new(),
        ),
    };

    let bucket_slots = |d: &DailyBucket| -> [f64; 4] {
        let mut s = [0.0; 4];
        if !slot_weights.is_empty() {
            let total = if use_cost {
                d.cost_usd
            } else {
                total_tokens(&d.tokens) as f64
            };
            for (i, &w) in slot_weights.iter().take(4).enumerate() {
                s[i] = total * w;
            }
        } else {
            let vals = [
                d.tokens.uncached_input_tokens as f64,
                d.tokens.cached_input_tokens as f64,
                d.tokens.cache_creation_tokens as f64,
                (d.tokens.output_tokens + d.tokens.reasoning_tokens) as f64,
            ];
            if use_cost {
                let sum: f64 = vals.iter().sum();
                if sum > 0.0 {
                    for i in 0..4 {
                        s[i] = d.cost_usd * (vals[i] / sum);
                    }
                }
            } else {
                s = vals;
            }
        }
        s
    };

    // Build selected-day breakdown series
    let sel_day = &buckets[sel_idx];
    let sel_slots = bucket_slots(sel_day);
    let sel_total: f64 = sel_slots.iter().sum();
    let sel_tok_total = total_tokens(&sel_day.tokens) as f64;
    let mut series = Vec::new();
    for (i, lbl) in slot_labels.iter().enumerate() {
        let val = sel_slots[i];
        let share = if sel_total > 0.0 {
            (val / sel_total) * 100.0
        } else {
            0.0
        };
        let (cost_usd, tokens) = if use_cost {
            (val, ((share / 100.0) * sel_tok_total).round() as u64)
        } else {
            (
                (share / 100.0) * sel_day.cost_usd,
                val.round().max(0.0) as u64,
            )
        };
        series.push(SeriesItem {
            label: lbl.clone(),
            color: theme::SERIES_COLORS[i % theme::SERIES_COLORS.len()],
            tokens,
            cost_usd,
            share,
        });
    }

    let gutter_w = 8usize;
    let plot_w = width.saturating_sub(gutter_w).max(10);
    let (vis_days, vis_sel) = if buckets.len() > plot_w {
        let start = chrome::window_start(sel_idx, buckets.len(), plot_w);
        (&buckets[start..start + plot_w], sel_idx - start)
    } else {
        (buckets, sel_idx)
    };
    let n = vis_days.len();

    let mut bar_w = 1usize;
    let mut bar_starts = vec![0usize; n];
    let mut bar_gaps = vec![0usize; n];
    if n == 1 {
        bar_w = plot_w.min(12);
    } else if n > 1 {
        let mut base_gap = if plot_w >= n * 7 {
            2
        } else if plot_w >= n * 2 {
            1
        } else {
            0
        };
        bar_w = (plot_w.saturating_sub(base_gap * (n - 1))) / n;
        if bar_w < 1 {
            bar_w = 1;
            base_gap = 0;
        }
        let rem = plot_w.saturating_sub(bar_w * n + base_gap * (n - 1));
        let mut pos = 0usize;
        for i in 0..n {
            bar_starts[i] = pos;
            pos += bar_w;
            if i + 1 < n {
                let mut g = base_gap;
                if rem > 0 {
                    let prev = (i * rem) / (n - 1);
                    let next = ((i + 1) * rem) / (n - 1);
                    g += next - prev;
                }
                bar_gaps[i] = g;
                pos += g;
            }
        }
    }

    let mut day_slots: Vec<[f64; 4]> = Vec::with_capacity(n);
    let mut day_totals: Vec<f64> = Vec::with_capacity(n);
    let mut peak = 0.0_f64;
    for d in vis_days {
        let slots = bucket_slots(d);
        let tot: f64 = slots.iter().sum();
        peak = peak.max(tot);
        day_slots.push(slots);
        day_totals.push(tot);
    }

    let plot_h = height.saturating_sub(4).max(3);
    let fmt_axis = |v: f64| -> String {
        if use_cost {
            format_usd(v)
        } else {
            charts::format_tokens(v.round().max(0.0) as u64)
        }
    };

    let mut lines: Vec<Line<'static>> = Vec::with_capacity(plot_h + 4);

    // Top callout above selected bar
    let mut callout = vec![' '; plot_w];
    if vis_sel < n && day_totals[vis_sel] > 0.0 {
        let txt = fmt_axis(day_totals[vis_sel]);
        let rs: Vec<char> = txt.chars().collect();
        let center = bar_starts[vis_sel] + bar_w / 2;
        let start = center
            .saturating_sub(rs.len() / 2)
            .min(plot_w.saturating_sub(rs.len()));
        for (k, ch) in rs.into_iter().enumerate() {
            if start + k < callout.len() {
                callout[start + k] = ch;
            }
        }
    }
    lines.push(Line::from(Span::styled(
        format!(
            "{}{}",
            " ".repeat(gutter_w),
            callout.into_iter().collect::<String>()
        ),
        theme::accent(),
    )));

    const LOWER_BLOCKS: [char; 9] = [' ', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
    for r in (0..plot_h).rev() {
        let gutter = if r == plot_h - 1 {
            format!("{:>w$} ", fmt_axis(peak), w = gutter_w - 1)
        } else if r == plot_h / 2 {
            format!("{:>w$} ", fmt_axis(peak / 2.0), w = gutter_w - 1)
        } else {
            " ".repeat(gutter_w)
        };
        let mut row = vec![Span::styled(gutter, theme::muted())];

        for i in 0..n {
            let tot = day_totals[i];
            if peak <= 0.0 || tot <= 0.0 {
                row.push(Span::raw(" ".repeat(bar_w)));
            } else {
                let total_h = (tot / peak) * plot_h as f64;
                let cell_fill = total_h - r as f64;
                if cell_fill <= 0.0 {
                    row.push(Span::raw(" ".repeat(bar_w)));
                } else {
                    let row_mid = ((r as f64 + 0.5) / plot_h as f64 * peak).min(tot);
                    let mut chosen = 0usize;
                    let mut cum = 0.0;
                    for (s, &slot_val) in day_slots[i].iter().enumerate() {
                        cum += slot_val;
                        if row_mid <= cum || s == 3 {
                            chosen = s;
                            break;
                        }
                    }
                    let ch = if cell_fill < 1.0 {
                        let idx = ((cell_fill * 8.0).round() as usize).clamp(1, 8);
                        LOWER_BLOCKS[idx]
                    } else {
                        '█'
                    };
                    let mut st = Style::default().fg(theme::SERIES_COLORS[chosen]);
                    if i == vis_sel {
                        st = st.add_modifier(Modifier::BOLD);
                    }
                    row.push(Span::styled(ch.to_string().repeat(bar_w), st));
                }
            }
            if bar_gaps[i] > 0 {
                row.push(Span::raw(" ".repeat(bar_gaps[i])));
            }
        }
        lines.push(Line::from(row));
    }

    // Baseline
    lines.push(Line::from(vec![
        Span::styled(format!("{:>w$} ", "0", w = gutter_w - 1), theme::muted()),
        Span::styled("─".repeat(plot_w), Style::default().fg(theme::SURFACE0)),
    ]));

    // Date axis
    let mut axis = vec![' '; plot_w];
    let mut place_date = |idx: usize| {
        if idx >= n {
            return;
        }
        let lbl = short_date_label(&vis_days[idx].date);
        let rs: Vec<char> = lbl.chars().collect();
        let pos = bar_starts[idx].min(plot_w.saturating_sub(rs.len()));
        for (k, ch) in rs.into_iter().enumerate() {
            if pos + k < axis.len() {
                axis[pos + k] = ch;
            }
        }
    };
    place_date(0);
    if n >= 5 {
        place_date(n / 2);
    }
    if n > 1 {
        place_date(n - 1);
    }
    lines.push(Line::from(Span::styled(
        format!(
            "{}{}",
            " ".repeat(gutter_w),
            axis.into_iter().collect::<String>()
        ),
        theme::muted(),
    )));

    // Selection cursor
    let cursor_pos = if vis_sel < n {
        bar_starts[vis_sel] + bar_w / 2
    } else {
        0
    };
    lines.push(Line::from(vec![
        Span::raw(" ".repeat(gutter_w + cursor_pos)),
        Span::styled("▲", theme::accent()),
    ]));

    (lines, series)
}

fn build_activity_heatmap(daily: &[DailyBucket], width: usize, now_ms: i64) -> Vec<Line<'static>> {
    let width = width.max(20);
    let mut by_date: HashMap<&str, f64> = HashMap::with_capacity(daily.len());
    for d in daily {
        *by_date.entry(d.date.as_str()).or_insert(0.0) += total_tokens(&d.tokens) as f64;
    }

    let today_days = (now_ms / 86_400_000).max(0);
    // Unix epoch 1970-01-01 was Thursday (dow = 4 where Sun=0..Sat=6).
    let today_dow = ((today_days + 4).rem_euclid(7)) as usize;
    let end_sat = today_days + (6 - today_dow) as i64;

    let gutter_w = 4usize;
    let avail = width.saturating_sub(gutter_w).max(12);
    let weeks = if avail >= 106 {
        53
    } else if avail >= 40 {
        (avail / 2).clamp(12, 53)
    } else {
        avail.clamp(12, 53)
    };
    let start_sun = end_sat - (weeks as i64 * 7 - 1);

    // Spread week columns evenly across the full available width [0..avail-1] so the
    // heatmap extends edge-to-edge on wide and ultrawide terminals.
    let col_starts: Vec<usize> = if weeks <= 1 {
        vec![0]
    } else {
        let span = avail.saturating_sub(1);
        (0..weeks)
            .map(|w| (w * span + (weeks - 1) / 2) / (weeks - 1))
            .collect()
    };

    let mut grid = vec![[0.0_f64; 7]; weeks];
    let mut max_daily = 0.0_f64;
    for (w, col) in grid.iter_mut().enumerate() {
        for (dow, slot) in col.iter_mut().enumerate() {
            let day_num = start_sun + w as i64 * 7 + dow as i64;
            if day_num > today_days {
                continue;
            }
            let iso = epoch_days_to_iso(day_num);
            let val = by_date.get(iso.as_str()).copied().unwrap_or(0.0);
            *slot = val;
            max_daily = max_daily.max(val);
        }
    }

    let mut lines = Vec::with_capacity(9);

    // Month header aligned to exact week column starts
    let mut hdr = vec![' '; avail];
    let mut last_month = 0u32;
    let mut last_end: isize = -1;
    for (w, &pos) in col_starts.iter().enumerate() {
        let (_, m, _) = civil_from_days(start_sun + w as i64 * 7);
        if w == 0 || m != last_month {
            if pos as isize > last_end && pos + 3 <= hdr.len() {
                for (k, ch) in month_abbr(m).chars().enumerate() {
                    hdr[pos + k] = ch;
                }
                last_end = (pos + 3) as isize;
            }
            last_month = m;
        }
    }
    lines.push(Line::from(Span::styled(
        format!(
            "{}{}",
            " ".repeat(gutter_w),
            hdr.into_iter().collect::<String>()
        ),
        theme::muted(),
    )));

    let day_labels = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

    for (dow, lbl) in day_labels.iter().enumerate() {
        let mut row = vec![Span::styled(format!("{lbl}  "), theme::muted())];
        let mut cursor = 0usize;
        for (w, col) in grid.iter().enumerate() {
            let x = col_starts[w];
            if x > cursor {
                row.push(Span::raw(" ".repeat(x - cursor)));
            }
            let day_num = start_sun + w as i64 * 7 + dow as i64;
            if day_num > today_days {
                row.push(Span::raw(" "));
                cursor = x + 1;
                continue;
            }
            let val = col[dow];
            let lvl = if val <= 0.0 || max_daily <= 0.0 {
                0
            } else {
                let ratio = val / max_daily;
                if ratio <= 0.15 {
                    1
                } else if ratio <= 0.40 {
                    2
                } else if ratio <= 0.70 {
                    3
                } else {
                    4
                }
            };
            const EMPTY_GLYPH: &str = "\u{F0763}"; // 󰝣 (empty rounded square, matches Go)
            const FILL_GLYPH: &str = "\u{F0764}"; // 󰝤 (filled rounded square, matches Go)
            let glyph = if lvl == 0 { EMPTY_GLYPH } else { FILL_GLYPH };
            row.push(Span::styled(
                glyph,
                Style::default().fg(theme::HEATMAP_RAMP[lvl]),
            ));
            cursor = x + 1;
        }
        if cursor < avail {
            row.push(Span::raw(" ".repeat(avail - cursor)));
        }
        lines.push(Line::from(row));
    }

    lines
}

fn build_limit_account_card(
    acc: &LimitAccount,
    now_ms: i64,
    card_w: usize,
    in_grid: bool,
) -> Vec<Line<'static>> {
    let profile_label = if !acc.profiles.is_empty() {
        acc.profiles.join(", ")
    } else if let Some(name) = &acc.display_name {
        name.clone()
    } else {
        "default".to_owned()
    };

    let head_prefix: Vec<Span<'static>> = if in_grid {
        vec![Span::raw(" ")]
    } else {
        vec![
            Span::raw("  "),
            Span::styled("▎ ", Style::default().fg(theme::SURFACE1)),
        ]
    };
    let body_prefix: Vec<Span<'static>> = if in_grid {
        vec![Span::raw(" ")]
    } else {
        vec![
            Span::raw("  "),
            Span::styled("▎ ", Style::default().fg(theme::SURFACE0)),
        ]
    };
    let prefix_w = if in_grid { 1usize } else { 4usize };

    let mut hdr_left = head_prefix;
    hdr_left.push(Span::styled(profile_label, theme::accent()));
    if let Some(plan) = &acc.plan {
        hdr_left.push(Span::styled(" · ", theme::muted()));
        hdr_left.push(Span::styled(
            plan.clone(),
            Style::default()
                .fg(theme::TEAL)
                .add_modifier(Modifier::BOLD),
        ));
    }
    if acc.stale {
        hdr_left.push(Span::styled(" · ", theme::muted()));
        hdr_left.push(Span::styled(
            "stale",
            Style::default()
                .fg(theme::YELLOW)
                .add_modifier(Modifier::BOLD),
        ));
    }

    let hdr_line = if let Some(email) = &acc.email {
        let lw = chrome::spans_width(&hdr_left) as usize;
        let rem_w = card_w.saturating_sub(lw + 3);
        if rem_w >= 8 {
            let right = vec![Span::styled(
                format!("{} ", chrome::truncate_str(email, rem_w)),
                theme::muted(),
            )];
            if in_grid {
                align_left_right(hdr_left, right, card_w)
            } else {
                hdr_left.push(Span::raw("  "));
                hdr_left.extend(right);
                Line::from(hdr_left)
            }
        } else {
            Line::from(hdr_left)
        }
    } else {
        Line::from(hdr_left)
    };

    let mut out = vec![hdr_line];

    if let Some(credits) = &acc.reset_credits
        && credits.available_count > 0
    {
        let noun = if credits.available_count == 1 {
            "reset credit"
        } else {
            "reset credits"
        };
        let mut row = body_prefix.clone();
        row.push(Span::styled(
            format!("✦ {} {noun} available", credits.available_count),
            Style::default()
                .fg(theme::GREEN)
                .add_modifier(Modifier::BOLD),
        ));
        out.push(Line::from(row));
    }

    if acc.windows.is_empty() {
        let mut row = body_prefix;
        row.push(Span::styled("No windows reported", theme::muted()));
        out.push(Line::from(row));
        return out;
    }

    let compact = card_w < 92;
    let col_sep = if compact { " " } else { "  " };
    let reset_reserve = if compact { 9usize } else { 16usize };
    let max_lbl = acc
        .windows
        .iter()
        .map(|w| {
            let l = if w.label.trim().is_empty() {
                w.kind.as_str()
            } else {
                w.label.trim()
            };
            l.chars().count()
        })
        .max()
        .unwrap_or(14)
        .clamp(14, 26);

    let fixed_other = prefix_w + 1 + 2 + 10 + col_sep.len() + 7 + col_sep.len() + reset_reserve + 1;
    let avail = card_w.saturating_sub(fixed_other).max(22);
    let mut bar_segs = if avail >= 42 {
        20
    } else if avail >= 36 {
        16
    } else if avail >= 28 {
        12
    } else {
        10
    };
    let label_w = max_lbl.min(avail.saturating_sub(bar_segs)).max(12);
    if avail > label_w + bar_segs {
        bar_segs = (avail - label_w).min(20);
    }

    for w in &acc.windows {
        let lbl = if w.label.trim().is_empty() {
            w.kind.as_str()
        } else {
            w.label.trim()
        };
        let rem = (100.0 - w.used_percent).clamp(0.0, 100.0);

        let mut row = body_prefix.clone();
        row.push(Span::styled(
            format!("{} ", chrome::pad_right(lbl, label_w)),
            theme::subtext(),
        ));
        row.extend(charts::codex_quota_bar_spans(w.used_percent, bar_segs));
        row.push(Span::styled(format!(" {:3.0}% left", rem), theme::text()));

        if let Some(resets) = w.resets_at_ms {
            if let Some(dur_mins) = w.duration_mins
                && dur_mins > 0
            {
                let window_ms = i64::from(dur_mins) * 60_000;
                let start_ms = resets.0 - window_ms;
                let elapsed_pct =
                    ((now_ms - start_ms) as f64 / window_ms as f64 * 100.0).clamp(0.0, 100.0);
                let diff = w.used_percent - elapsed_pct;
                row.push(Span::raw(col_sep));
                if diff > 5.0 {
                    let c = if w.used_percent >= 80.0 {
                        theme::RED
                    } else {
                        theme::YELLOW
                    };
                    row.push(Span::styled("▲ ahead", Style::default().fg(c)));
                } else if diff < -5.0 {
                    row.push(Span::styled("▼ under", Style::default().fg(theme::GREEN)));
                } else {
                    row.push(Span::styled("● on   ", Style::default().fg(theme::TEAL)));
                }
            }
            let reset_str = format_reset_countdown(resets.0, now_ms, compact);
            if !reset_str.is_empty() {
                row.push(Span::raw(col_sep));
                row.push(Span::styled(reset_str, theme::muted()));
            }
        }
        out.push(Line::from(row));
    }
    out
}

fn render_centered_message(frame: &mut Frame, area: Rect, msg: &str, color: Color) {
    let [_, mid, _] = Layout::vertical([
        Constraint::Fill(1),
        Constraint::Length(1),
        Constraint::Fill(1),
    ])
    .areas(area);
    frame.render_widget(
        Paragraph::new(Span::styled(msg.to_owned(), Style::default().fg(color)))
            .style(Style::default().bg(theme::BASE))
            .centered(),
        mid,
    );
}

pub fn total_tokens(t: &UsageTokenTotals) -> u64 {
    t.uncached_input_tokens
        .saturating_add(t.cached_input_tokens)
        .saturating_add(t.cache_creation_tokens)
        .saturating_add(t.output_tokens)
        .saturating_add(t.reasoning_tokens)
}

pub fn cache_hit_pct(t: &UsageTokenTotals) -> f64 {
    let denom = t
        .uncached_input_tokens
        .saturating_add(t.cached_input_tokens)
        .saturating_add(t.cache_creation_tokens);
    if denom == 0 {
        0.0
    } else {
        (t.cached_input_tokens as f64 / denom as f64) * 100.0
    }
}

fn format_usd(v: f64) -> String {
    if v < 0.0 {
        return format!("-{}", format_usd(-v));
    }
    if v > 0.0 && v < 0.01 {
        format!("${v:.4}")
    } else {
        format!("${v:.2}")
    }
}

fn project_label(cwd: &str, session_id: &str) -> String {
    if !cwd.is_empty()
        && let Some(name) = Path::new(cwd).file_name().and_then(|s| s.to_str())
        && !name.is_empty()
    {
        return name.to_owned();
    }
    session_id.to_owned()
}

fn format_duration_ms(ms: i64) -> String {
    if ms <= 0 {
        return "0s".to_owned();
    }
    let secs = ms / 1000;
    if secs < 60 {
        format!("{secs}s")
    } else if secs < 3600 {
        format!("{}m", secs / 60)
    } else if secs < 86_400 {
        let h = secs / 3600;
        let m = (secs % 3600) / 60;
        if m == 0 {
            format!("{h}h")
        } else {
            format!("{h}h{m}m")
        }
    } else {
        let d = secs / 86_400;
        let h = (secs % 86_400) / 3600;
        if h == 0 {
            format!("{d}d")
        } else {
            format!("{d}d{h}h")
        }
    }
}

fn format_reset_countdown(resets_at_ms: i64, now_ms: i64, compact: bool) -> String {
    let rem = resets_at_ms - now_ms;
    if rem <= 0 {
        return if compact {
            "soon".to_owned()
        } else {
            "resets soon".to_owned()
        };
    }
    let dur = format_duration_ms(rem);
    if compact {
        format!("in {dur}")
    } else {
        format!("resets in {dur}")
    }
}

fn format_hhmm(epoch_ms: i64) -> String {
    if epoch_ms <= 0 {
        return "—".to_owned();
    }
    let secs_in_day = (epoch_ms / 1000).rem_euclid(86_400);
    let h = secs_in_day / 3600;
    let m = (secs_in_day % 3600) / 60;
    format!("{h:02}:{m:02}")
}

fn provider_display_name(provider: &str) -> String {
    match provider.trim().to_ascii_lowercase().as_str() {
        "claude" => "Claude".to_owned(),
        "codex" => "Codex".to_owned(),
        "antigravity" => "Antigravity".to_owned(),
        "opencode" => "OpenCode".to_owned(),
        "cursor-agent" | "cursor" => "Cursor".to_owned(),
        "grok" => "Grok".to_owned(),
        "muse" => "Muse".to_owned(),
        other if !other.is_empty() => {
            let mut chars = other.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
                None => "Other".to_owned(),
            }
        }
        _ => "Other".to_owned(),
    }
}

fn short_date_label(iso: &str) -> String {
    let parts: Vec<&str> = iso.split('-').collect();
    if parts.len() == 3
        && let (Ok(m), Ok(d)) = (parts[1].parse::<u32>(), parts[2].parse::<u32>())
    {
        return format!("{} {d}", month_abbr(m));
    }
    iso.to_owned()
}

fn week_start_iso(iso: &str) -> String {
    let parts: Vec<&str> = iso.split('-').collect();
    if parts.len() == 3
        && let (Ok(y), Ok(m), Ok(d)) = (
            parts[0].parse::<i64>(),
            parts[1].parse::<u32>(),
            parts[2].parse::<u32>(),
        )
    {
        let days = days_from_civil(y, m, d);
        let dow = (days + 4).rem_euclid(7);
        return epoch_days_to_iso(days - dow);
    }
    iso.to_owned()
}

fn month_abbr(m: u32) -> &'static str {
    match m {
        1 => "Jan",
        2 => "Feb",
        3 => "Mar",
        4 => "Apr",
        5 => "May",
        6 => "Jun",
        7 => "Jul",
        8 => "Aug",
        9 => "Sep",
        10 => "Oct",
        11 => "Nov",
        12 => "Dec",
        _ => "???",
    }
}

/// Howard Hinnant's civil-from-days algorithm (days since 1970-01-01 -> (year, month, day)).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m as u32, d as u32)
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = m as u64;
    let d = d as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

fn epoch_days_to_iso(days: i64) -> String {
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}")
}

#[cfg(test)]
mod tests {
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;
    use spaces_types::{
        ActiveBlock, BurndownSummary, DailyBucket, FiveHourBucket, LimitNotice, PlanProjection,
        ProviderSummary, ResetCredits, TimestampMs, UsageLimitWindow,
    };

    use super::*;

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    fn sample_report() -> UsageReport {
        let tok = UsageTokenTotals {
            uncached_input_tokens: 120_000,
            cached_input_tokens: 800_000,
            cache_creation_tokens: 40_000,
            output_tokens: 90_000,
            reasoning_tokens: 10_000,
        };
        UsageReport {
            generated_at_ms: TimestampMs(1_700_000_000_000),
            window_days: 30,
            totals: tok.clone(),
            total_cost_usd: 14.75,
            total_cache_savings_usd: 6.20,
            total_sessions: 12,
            total_turns: 84,
            rates_loaded: true,
            daily: vec![
                DailyBucket {
                    date: "2026-04-10".into(),
                    tokens: tok.clone(),
                    cost_usd: 4.5,
                    cache_savings_usd: 2.0,
                    sessions: 3,
                    turns: 20,
                },
                DailyBucket {
                    date: "2026-04-11".into(),
                    tokens: tok.clone(),
                    cost_usd: 10.25,
                    cache_savings_usd: 4.2,
                    sessions: 9,
                    turns: 64,
                },
            ],
            hourly: vec![],
            providers: vec![
                ProviderSummary {
                    provider: "claude".into(),
                    tokens: tok.clone(),
                    cost_usd: 11.0,
                    cache_savings_usd: 5.0,
                    sessions: 8,
                    turns: 60,
                    priced_turns: 60,
                },
                ProviderSummary {
                    provider: "codex".into(),
                    tokens: tok.clone(),
                    cost_usd: 3.75,
                    cache_savings_usd: 1.2,
                    sessions: 4,
                    turns: 24,
                    priced_turns: 24,
                },
            ],
            models: vec![ModelSummary {
                provider: "claude".into(),
                model: "claude-opus-4-6".into(),
                tokens: tok.clone(),
                cost_usd: 11.0,
                cache_savings_usd: 5.0,
                turns: 60,
                priced: true,
            }],
            projects: vec![],
            sessions: vec![SessionSummary {
                provider: "claude".into(),
                profile: Some("work".into()),
                session_id: "sess_1".into(),
                cwd: "/home/dev/spaces".into(),
                model: "claude-opus-4-6".into(),
                tokens: tok.clone(),
                cost_usd: 8.5,
                turns: 40,
                started_ms: TimestampMs(1_699_990_000_000),
                last_active_ms: TimestampMs(1_699_999_000_000),
            }],
            tools: vec![],
            burndown: BurndownSummary {
                current_streak_days: 5,
                longest_streak_days: 14,
                active_days_30d: 18,
                avg_daily_cost_usd: 2.4,
                projected_30d_cost_usd: 72.0,
                active_block: Some(ActiveBlock {
                    start_ms: TimestampMs(1_699_990_000_000),
                    end_ms: TimestampMs(1_700_008_000_000),
                    elapsed_ms: TimestampMs(10_000_000),
                    remaining_ms: TimestampMs(8_000_000),
                    tokens: tok.clone(),
                    cost_usd: 3.2,
                    turns: 15,
                    burn_rate_tokens_per_hr: 120_000.0,
                    burn_rate_cost_per_hr: 1.15,
                    projected_tokens: 600_000.0,
                    projected_cost_usd: 5.75,
                }),
                recent_blocks: vec![FiveHourBucket {
                    start_ms: TimestampMs(1_699_990_000_000),
                    end_ms: TimestampMs(1_700_008_000_000),
                    tokens: tok,
                    cost_usd: 3.2,
                    turns: 15,
                }],
                projections: vec![PlanProjection {
                    provider: "claude".into(),
                    plan_name: "Max 5x".into(),
                    monthly_cost_usd: 100.0,
                    window_days: 30,
                    api_equivalent_usd: 240.0,
                    projected_30d_usd: 240.0,
                    value_multiplier: 2.4,
                }],
            },
        }
    }

    fn sample_limits() -> LimitsSnapshot {
        LimitsSnapshot {
            generated_at_ms: TimestampMs(1_700_000_000_000),
            accounts: vec![LimitAccount {
                provider: "claude".into(),
                identity_key: "id1".into(),
                profiles: vec!["work".into()],
                display_name: Some("Work".into()),
                email: Some("dev@example.com".into()),
                plan: Some("Max".into()),
                source: "oauth".into(),
                observed_at_ms: TimestampMs(1_700_000_000_000),
                stale: false,
                windows: vec![UsageLimitWindow {
                    id: "5h".into(),
                    label: "5h session".into(),
                    kind: "session".into(),
                    used_percent: 42.0,
                    duration_mins: Some(300),
                    resets_at_ms: Some(TimestampMs(1_700_005_400_000)),
                }],
                reset_credits: Some(ResetCredits {
                    available_count: 2,
                    next_expires_at_ms: None,
                    next_credit_id: None,
                }),
                recommended: None,
                headroom_hint: None,
            }],
            notices: vec![LimitNotice {
                provider: "codex".into(),
                profile: "personal".into(),
                reason: "rate_limited".into(),
                message: "HTTP 429 retry later".into(),
            }],
        }
    }

    #[test]
    fn tab_switching_range_and_cooldown() {
        let mut state = UsageViewState::new();
        state.set_report(sample_report());
        state.set_limits(sample_limits());

        assert_eq!(state.active_tab, UsageTab::Overview);
        let tab_act = state.handle_key(key(KeyCode::Char('2')), 10_000);
        assert_eq!(state.active_tab, UsageTab::Plan);
        assert_eq!(tab_act, UsageAction::FetchLimits { force: true });

        // Complete the initial auto-refresh before testing manual refresh + cooldown.
        state.set_limits_from_fetch(sample_limits(), true, 11_000);
        assert!(!state.loading_limits);
        assert!(!state.refreshing_limits);

        // Switching back to Plan within cooldown does not trigger a duplicate probe.
        state.handle_key(key(KeyCode::Char('1')), 12_000);
        assert_eq!(
            state.handle_key(key(KeyCode::Char('2')), 20_000),
            UsageAction::None
        );

        let a1 = state.handle_key(key(KeyCode::Char('R')), 100_000);
        assert_eq!(a1, UsageAction::FetchLimits { force: true });
        let a2 = state.handle_key(key(KeyCode::Char('R')), 105_000);
        assert_eq!(a2, UsageAction::None);
        assert!(state.status_notice.is_some());

        // Stale cached response arriving after a newer live response must not overwrite it.
        let mut fresher = sample_limits();
        fresher.generated_at_ms = TimestampMs(1_800_000_000_000);
        state.set_limits_from_fetch(fresher, true, 101_000);
        state.set_limits_from_fetch(sample_limits(), false, 101_500);
        assert_eq!(
            state.limits.as_ref().unwrap().generated_at_ms,
            TimestampMs(1_800_000_000_000)
        );

        let r_act = state.handle_key(key(KeyCode::Char('r')), 120_000);
        assert_eq!(
            r_act,
            UsageAction::FetchUsage {
                days: 90,
                force: false
            }
        );
    }

    #[test]
    fn renders_all_four_tabs_dashboard_and_help() {
        let mut state = UsageViewState::new();
        state.set_report(sample_report());
        state.set_limits(sample_limits());
        let now = 1_700_000_000_000;

        let mut term = Terminal::new(TestBackend::new(120, 36)).unwrap();
        for tab in UsageTab::ALL {
            state.set_tab(tab);
            term.draw(|f| state.render(f, f.area(), now)).unwrap();
        }
        state.dashboard_open = true;
        term.draw(|f| state.render(f, f.area(), now)).unwrap();
        state.dashboard_open = false;
        state.help_open = true;
        term.draw(|f| state.render(f, f.area(), now)).unwrap();
    }

    #[test]
    fn activity_heatmap_spans_full_width_on_wide_terminals() {
        let report = sample_report();
        // 2026-11-29 is a Sunday, so the Su row has a cell in the final (53rd) week.
        let now_ms = 1_795_910_400_000_i64;
        for width in [120usize, 160, 210, 260] {
            let lines = build_activity_heatmap(&report.daily, width, now_ms);
            assert_eq!(lines.len(), 8);
            // Sunday row (index 1) should end with a heatmap glyph right at column `width - 1`.
            let su_text: String = lines[1].spans.iter().map(|s| s.content.as_ref()).collect();
            let su_chars: Vec<char> = su_text.chars().collect();
            assert_eq!(su_chars.len(), width, "width={width}");
            assert!(
                matches!(su_chars[width - 1], '\u{F0763}' | '\u{F0764}'),
                "expected glyph at rightmost column for width={width}, got {:?}",
                su_chars[width - 1]
            );
        }
    }
}
