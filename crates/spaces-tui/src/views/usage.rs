use std::path::Path;

use crossterm::event::{KeyCode, KeyEvent};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{
    Block, BorderType, Cell, Clear, Paragraph, Row, Table, TableState, Tabs, Wrap,
};
use spaces_types::{
    LimitAccount, LimitsSnapshot, ModelSummary, SessionSummary, UsageReport, UsageTokenTotals,
};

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
    Days14,
    #[default]
    Days30,
    Days90,
    All,
}

impl UsageRange {
    pub const fn label(self) -> &'static str {
        match self {
            Self::Days7 => "7d",
            Self::Days14 => "14d",
            Self::Days30 => "30d",
            Self::Days90 => "90d",
            Self::All => "all",
        }
    }

    pub const fn days(self) -> u32 {
        match self {
            Self::Days7 => 7,
            Self::Days14 => 14,
            Self::Days30 => 30,
            Self::Days90 => 90,
            Self::All => 0,
        }
    }

    pub const fn next(self) -> Self {
        match self {
            Self::Days7 => Self::Days14,
            Self::Days14 => Self::Days30,
            Self::Days30 => Self::Days90,
            Self::Days90 => Self::All,
            Self::All => Self::Days7,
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

/// State for the 4-tab Usage & Plan analytics view.
#[derive(Debug, Clone)]
pub struct UsageViewState {
    pub report: Option<UsageReport>,
    pub limits: Option<LimitsSnapshot>,
    pub active_tab: UsageTab,
    pub range: UsageRange,
    pub dashboard_open: bool,
    pub help_open: bool,
    pub selected_row: usize,
    pub table_state: TableState,
    pub loading_usage: bool,
    pub loading_limits: bool,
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
        let mut table_state = TableState::default();
        table_state.select(Some(0));
        Self {
            report: None,
            limits: None,
            active_tab: UsageTab::Overview,
            range: UsageRange::Days30,
            dashboard_open: false,
            help_open: false,
            selected_row: 0,
            table_state,
            loading_usage: false,
            loading_limits: false,
            last_plan_refresh_ms: 0,
            status_notice: None,
            model_sort: ModelSort::Cost,
            session_sort: SessionSort::Cost,
        }
    }

    pub fn set_report(&mut self, report: UsageReport) {
        self.report = Some(report);
        self.loading_usage = false;
        self.clamp_selection();
    }

    pub fn set_limits(&mut self, limits: LimitsSnapshot) {
        self.limits = Some(limits);
        self.loading_limits = false;
        self.clamp_selection();
    }

    pub fn set_tab(&mut self, tab: UsageTab) {
        self.active_tab = tab;
        self.selected_row = 0;
        self.clamp_selection();
    }

    fn current_row_count(&self) -> usize {
        match self.active_tab {
            UsageTab::Overview => self.report.as_ref().map_or(0, |r| r.daily.len()),
            UsageTab::Plan => self.limits.as_ref().map_or(0, |l| l.accounts.len()),
            UsageTab::Models => self.report.as_ref().map_or(0, |r| r.models.len()),
            UsageTab::Sessions => self.report.as_ref().map_or(0, |r| r.sessions.len()),
        }
    }

    fn clamp_selection(&mut self) {
        let count = self.current_row_count();
        if count == 0 {
            self.selected_row = 0;
            self.table_state.select(None);
        } else {
            if self.selected_row >= count {
                self.selected_row = count - 1;
            }
            self.table_state.select(Some(self.selected_row));
        }
    }

    fn move_selection(&mut self, delta: isize) {
        let count = self.current_row_count();
        if count == 0 {
            self.selected_row = 0;
            self.table_state.select(None);
            return;
        }
        let next = (self.selected_row as isize + delta).clamp(0, (count - 1) as isize) as usize;
        self.selected_row = next;
        self.table_state.select(Some(next));
    }

    pub fn handle_key(&mut self, key: KeyEvent, now_ms: i64) -> UsageAction {
        match key.code {
            KeyCode::Char('?') => {
                self.help_open = !self.help_open;
                return UsageAction::None;
            }
            KeyCode::Esc | KeyCode::Char('q') => {
                if self.help_open {
                    self.help_open = false;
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
                UsageAction::None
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
            KeyCode::Tab | KeyCode::Char('l') => {
                self.set_tab(self.active_tab.next());
                UsageAction::None
            }
            KeyCode::BackTab | KeyCode::Char('h') => {
                self.set_tab(self.active_tab.prev());
                UsageAction::None
            }
            KeyCode::Char('r') => {
                self.range = self.range.next();
                self.loading_usage = true;
                self.status_notice = None;
                UsageAction::FetchUsage {
                    days: self.range.days(),
                    force: false,
                }
            }
            KeyCode::Char('R') => {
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
            KeyCode::Char('z') => {
                self.dashboard_open = !self.dashboard_open;
                UsageAction::None
            }
            KeyCode::Char('j') | KeyCode::Down => {
                self.move_selection(1);
                UsageAction::None
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.move_selection(-1);
                UsageAction::None
            }
            KeyCode::Char('s') => {
                match self.active_tab {
                    UsageTab::Models => {
                        self.model_sort = self.model_sort.next();
                        self.selected_row = 0;
                        self.clamp_selection();
                    }
                    UsageTab::Sessions => {
                        self.session_sort = self.session_sort.next();
                        self.selected_row = 0;
                        self.clamp_selection();
                    }
                    _ => {}
                }
                UsageAction::None
            }
            _ => UsageAction::None,
        }
    }

    pub fn render(&mut self, frame: &mut Frame, area: Rect, now_ms: i64) {
        if area.width < 10 || area.height < 6 {
            return;
        }

        let has_notice = self.status_notice.is_some();
        let chunks = if has_notice {
            Layout::vertical([
                Constraint::Length(1),
                Constraint::Length(1),
                Constraint::Length(1),
                Constraint::Fill(1),
                Constraint::Length(1),
                Constraint::Length(1),
                Constraint::Length(1),
            ])
            .split(area)
        } else {
            Layout::vertical([
                Constraint::Length(1),
                Constraint::Length(1),
                Constraint::Length(1),
                Constraint::Fill(1),
                Constraint::Length(1),
                Constraint::Length(1),
            ])
            .split(area)
        };

        self.render_header(frame, chunks[0]);
        self.render_tabs_bar(frame, chunks[1]);
        chrome::render_rule(frame, chunks[2]);

        let body_area = chunks[3];
        if self.dashboard_open {
            self.render_dashboard_overlay(frame, body_area, now_ms);
        } else {
            match self.active_tab {
                UsageTab::Overview => self.render_overview_tab(frame, body_area),
                UsageTab::Plan => self.render_plan_tab(frame, body_area, now_ms),
                UsageTab::Models => self.render_models_tab(frame, body_area),
                UsageTab::Sessions => self.render_sessions_tab(frame, body_area, now_ms),
            }
        }

        if has_notice {
            if let Some(msg) = &self.status_notice {
                chrome::render_toast(frame, chunks[4], msg);
            }
            chrome::render_rule(frame, chunks[5]);
            self.render_footer(frame, chunks[6]);
        } else {
            chrome::render_rule(frame, chunks[4]);
            self.render_footer(frame, chunks[5]);
        }

        if self.help_open {
            self.render_help_overlay(frame, area);
        }
    }

    fn render_header(&self, frame: &mut Frame, area: Rect) {
        let (cost_str, tok_str, prov_count, sess_count) = match &self.report {
            Some(r) => (
                charts::format_usd(r.total_cost_usd),
                charts::format_tokens(total_tokens(&r.totals)),
                r.providers.len(),
                r.total_sessions,
            ),
            None => ("—".to_owned(), "—".to_owned(), 0, 0),
        };

        let left = vec![
            Span::styled(
                " Usage",
                Style::default()
                    .fg(theme::TEXT)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                format!(" · {cost_str} · {tok_str} tok"),
                Style::default()
                    .fg(theme::GREEN)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                format!(" · {prov_count} providers · {sess_count} sessions"),
                theme::muted(),
            ),
        ];

        let mut right = vec![
            Span::styled(" range ", theme::muted()),
            Span::styled(format!(" {} ", self.range.label()), theme::active_pill()),
            Span::raw(" "),
        ];
        if self.loading_usage || self.loading_limits {
            right.push(Span::styled("Syncing… ", theme::accent()));
        }

        chrome::render_header_bar(frame, area, left, right);
    }

    fn render_tabs_bar(&self, frame: &mut Frame, area: Rect) {
        let titles: Vec<Line<'static>> = UsageTab::ALL
            .iter()
            .enumerate()
            .map(|(i, tab)| Line::from(format!(" {} {} ", i + 1, tab.label())))
            .collect();

        let tabs = Tabs::new(titles)
            .select(self.active_tab.index())
            .style(theme::inactive_pill())
            .highlight_style(theme::active_pill())
            .divider(Span::styled(" ", theme::muted()));

        let [tabs_area, right_area] =
            Layout::horizontal([Constraint::Fill(1), Constraint::Length(28)]).areas(area);
        frame.render_widget(tabs, tabs_area);

        let right_text = if self.dashboard_open {
            Line::from(vec![
                Span::styled("2×2 Dashboard ", theme::accent()),
                Span::styled("(z/Esc)", theme::muted()),
            ])
        } else {
            Line::from(vec![
                Span::styled("r ", theme::subtext()),
                Span::styled(self.range.label(), theme::accent()),
                Span::styled(" · z ", theme::subtext()),
                Span::styled("dashboard ", theme::muted()),
            ])
        };
        frame.render_widget(Paragraph::new(right_text).right_aligned(), right_area);
    }

    fn render_footer(&self, frame: &mut Frame, area: Rect) {
        let hints: &[(&str, &str)] = if self.dashboard_open {
            &[
                ("z/Esc", "exit dashboard"),
                ("1-4", "tab"),
                ("r", "range"),
                ("R", "refresh"),
                ("?", "help"),
            ]
        } else {
            match self.active_tab {
                UsageTab::Overview => &[
                    ("1-4/Tab/h/l", "tabs"),
                    ("r", "range"),
                    ("R", "refresh"),
                    ("z", "dashboard"),
                    ("?", "help"),
                    ("Esc/q", "back"),
                ],
                UsageTab::Plan => &[
                    ("1-4/Tab", "tabs"),
                    ("j/k", "select"),
                    ("R", "refresh limits"),
                    ("z", "dashboard"),
                    ("?", "help"),
                    ("Esc/q", "back"),
                ],
                UsageTab::Models | UsageTab::Sessions => &[
                    ("1-4/Tab", "tabs"),
                    ("j/k", "select"),
                    ("s", "sort"),
                    ("r", "range"),
                    ("R", "refresh"),
                    ("z", "dashboard"),
                    ("?", "help"),
                ],
            }
        };
        chrome::render_hints_bar(frame, area, hints);
    }

    // -----------------------------------------------------------------------
    // Tab 1: Overview
    // -----------------------------------------------------------------------

    fn render_overview_tab(&self, frame: &mut Frame, area: Rect) {
        let Some(report) = &self.report else {
            let msg = if self.loading_usage {
                "Loading usage data…"
            } else {
                "No usage data available. Press R to refresh."
            };
            render_centered_message(frame, area, msg);
            return;
        };

        let [kpi_area, charts_area, bottom_area] = Layout::vertical([
            Constraint::Length(4),
            Constraint::Fill(1),
            Constraint::Length(9),
        ])
        .areas(area);

        // Row 1: KPI cards
        let [k1, k2, k3, k4] = Layout::horizontal([
            Constraint::Ratio(1, 4),
            Constraint::Ratio(1, 4),
            Constraint::Ratio(1, 4),
            Constraint::Ratio(1, 4),
        ])
        .areas(kpi_area);

        render_kpi_card(
            frame,
            k1,
            "Total Cost",
            &charts::format_usd(report.total_cost_usd),
            &format!(
                "saved {}",
                charts::format_usd(report.total_cache_savings_usd)
            ),
            theme::GREEN,
        );
        render_kpi_card(
            frame,
            k2,
            "Total Tokens",
            &charts::format_tokens(total_tokens(&report.totals)),
            &format!(
                "{} sess · {} turns",
                report.total_sessions, report.total_turns
            ),
            theme::BLUE,
        );

        let (burn_title, burn_val, burn_sub) = match &report.burndown.active_block {
            Some(blk) => (
                "Active Block",
                format!("{}/hr", charts::format_usd(blk.burn_rate_cost_per_hr)),
                format!(
                    "{}/hr · {} left",
                    charts::format_tokens(blk.burn_rate_tokens_per_hr.round().max(0.0) as u64),
                    format_duration_ms(blk.remaining_ms.0)
                ),
            ),
            None => (
                "Burn Rate",
                format!(
                    "{}/d",
                    charts::format_usd(report.burndown.avg_daily_cost_usd)
                ),
                format!(
                    "streak {}d (best {}d)",
                    report.burndown.current_streak_days, report.burndown.longest_streak_days
                ),
            ),
        };
        render_kpi_card(frame, k3, burn_title, &burn_val, &burn_sub, theme::YELLOW);

        let hit_pct = cache_hit_pct(&report.totals);
        render_kpi_card(
            frame,
            k4,
            "Cache Hit",
            &format!("{hit_pct:.1}%"),
            &format!(
                "30d proj {}",
                charts::format_usd(report.burndown.projected_30d_cost_usd)
            ),
            theme::TEAL,
        );

        // Row 2: Daily Cost Trend (BrailleAreaGraph) + Provider Breakdown (StackedBarChart)
        let [trend_area, stacked_area] =
            Layout::horizontal([Constraint::Percentage(55), Constraint::Percentage(45)])
                .areas(charts_area);

        render_daily_trend_panel(frame, trend_area, report);
        render_provider_stacked_panel(frame, stacked_area, report, self.selected_row);

        // Row 3: Activity Heatmap + Top Providers summary
        let [heat_area, prov_area] =
            Layout::horizontal([Constraint::Percentage(60), Constraint::Percentage(40)])
                .areas(bottom_area);

        render_heatmap_panel(frame, heat_area, report);
        render_top_providers_panel(frame, prov_area, report);
    }

    // -----------------------------------------------------------------------
    // Tab 2: Plan
    // -----------------------------------------------------------------------

    fn render_plan_tab(&self, frame: &mut Frame, area: Rect, now_ms: i64) {
        let [accounts_area, bottom_area] =
            Layout::vertical([Constraint::Fill(1), Constraint::Length(9)]).areas(area);

        // Upper panel: Per-account LimitAccount cards & notices
        let accounts_block = Block::bordered()
            .border_type(BorderType::Rounded)
            .border_style(Style::default().fg(theme::SURFACE1))
            .title(Span::styled(
                if self.loading_limits {
                    " Plan & Rate Limits (refreshing…) "
                } else {
                    " Plan & Rate Limits "
                },
                theme::accent(),
            ));
        let inner = accounts_block.inner(accounts_area);
        frame.render_widget(accounts_block, accounts_area);

        match &self.limits {
            Some(snapshot) if !snapshot.accounts.is_empty() || !snapshot.notices.is_empty() => {
                let mut lines: Vec<Line<'static>> = Vec::new();
                for (idx, acc) in snapshot.accounts.iter().enumerate() {
                    let selected = idx == self.selected_row;
                    lines.extend(render_limit_account_lines(acc, now_ms, selected));
                    lines.push(Line::default());
                }
                for notice in &snapshot.notices {
                    let src = if notice.profile.is_empty() {
                        notice.provider.clone()
                    } else {
                        format!("{}/{}", notice.provider, notice.profile)
                    };
                    lines.push(Line::from(vec![
                        Span::styled(" ⚠ ", Style::default().fg(theme::YELLOW)),
                        Span::styled(
                            format!("{src} [{}]: ", notice.reason),
                            Style::default().fg(theme::YELLOW),
                        ),
                        Span::styled(notice.message.clone(), theme::subtext()),
                    ]));
                }
                frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), inner);
            }
            _ => {
                let msg = if self.loading_limits {
                    "Refreshing plan limits…"
                } else {
                    "No live rate-limit windows reported. Press R to refresh."
                };
                frame.render_widget(Paragraph::new(Span::styled(msg, theme::muted())), inner);
            }
        }

        // Lower panel: BurndownSummary + PlanProjection table
        let [burn_area, proj_area] =
            Layout::horizontal([Constraint::Percentage(42), Constraint::Percentage(58)])
                .areas(bottom_area);

        self.render_burndown_panel(frame, burn_area);
        self.render_projections_panel(frame, proj_area);
    }

    fn render_burndown_panel(&self, frame: &mut Frame, area: Rect) {
        let block = Block::bordered()
            .border_type(BorderType::Rounded)
            .border_style(Style::default().fg(theme::SURFACE1))
            .title(Span::styled(" Burndown Summary ", theme::accent()));
        let inner = block.inner(area);
        frame.render_widget(block, area);

        let Some(report) = &self.report else {
            frame.render_widget(
                Paragraph::new(Span::styled("No usage report loaded.", theme::muted())),
                inner,
            );
            return;
        };
        let b = &report.burndown;
        let mut lines = vec![
            kv_line(
                "Streak",
                format!(
                    "{}d current · {}d longest",
                    b.current_streak_days, b.longest_streak_days
                ),
                theme::LAVENDER,
            ),
            kv_line(
                "Active days (30d)",
                format!("{}", b.active_days_30d),
                theme::TEXT,
            ),
            kv_line(
                "Avg daily cost",
                charts::format_usd(b.avg_daily_cost_usd),
                theme::GREEN,
            ),
            kv_line(
                "30d projected",
                charts::format_usd(b.projected_30d_cost_usd),
                theme::YELLOW,
            ),
        ];
        if let Some(active) = &b.active_block {
            lines.push(kv_line(
                "5h block burn",
                format!(
                    "{}/hr ({} left)",
                    charts::format_usd(active.burn_rate_cost_per_hr),
                    format_duration_ms(active.remaining_ms.0)
                ),
                theme::TEAL,
            ));
        }
        frame.render_widget(Paragraph::new(lines), inner);
    }

    fn render_projections_panel(&self, frame: &mut Frame, area: Rect) {
        let block = Block::bordered()
            .border_type(BorderType::Rounded)
            .border_style(Style::default().fg(theme::SURFACE1))
            .title(Span::styled(" Plan Projections ", theme::accent()));
        let inner = block.inner(area);
        frame.render_widget(block, area);

        let Some(report) = &self.report else {
            frame.render_widget(
                Paragraph::new(Span::styled("No projections available.", theme::muted())),
                inner,
            );
            return;
        };

        if report.burndown.projections.is_empty() {
            frame.render_widget(
                Paragraph::new(Span::styled(
                    "No plan projections configured.",
                    theme::muted(),
                )),
                inner,
            );
            return;
        }

        let header = Row::new(["Provider", "Plan", "Monthly", "API Eq", "30d Proj", "Value"])
            .style(theme::muted().add_modifier(Modifier::BOLD));

        let rows: Vec<Row<'static>> = report
            .burndown
            .projections
            .iter()
            .map(|p| {
                let mult_color = if p.value_multiplier >= 1.0 {
                    theme::GREEN
                } else {
                    theme::YELLOW
                };
                Row::new(vec![
                    Cell::from(p.provider.clone()).style(theme::text()),
                    Cell::from(p.plan_name.clone()).style(Style::default().fg(theme::TEAL)),
                    Cell::from(charts::format_usd(p.monthly_cost_usd)).style(theme::subtext()),
                    Cell::from(charts::format_usd(p.api_equivalent_usd)).style(theme::text()),
                    Cell::from(charts::format_usd(p.projected_30d_usd))
                        .style(Style::default().fg(theme::YELLOW)),
                    Cell::from(format!("{:.2}×", p.value_multiplier))
                        .style(Style::default().fg(mult_color).add_modifier(Modifier::BOLD)),
                ])
            })
            .collect();

        let table = Table::new(
            rows,
            [
                Constraint::Fill(1),
                Constraint::Fill(1),
                Constraint::Length(9),
                Constraint::Length(9),
                Constraint::Length(9),
                Constraint::Length(7),
            ],
        )
        .header(header);

        frame.render_widget(table, inner);
    }

    // -----------------------------------------------------------------------
    // Tab 3: Models
    // -----------------------------------------------------------------------

    fn sorted_models(&self) -> Vec<ModelSummary> {
        let Some(report) = &self.report else {
            return Vec::new();
        };
        let mut models = report.models.clone();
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

    fn render_models_tab(&mut self, frame: &mut Frame, area: Rect) {
        let models = self.sorted_models();
        if models.is_empty() {
            let msg = if self.loading_usage {
                "Loading models…"
            } else {
                "No model usage recorded."
            };
            render_centered_message(frame, area, msg);
            return;
        }

        let total_cost: f64 = models.iter().map(|m| m.cost_usd).sum();
        let total_toks: u64 = models.iter().map(|m| total_tokens(&m.tokens)).sum();

        let header = Row::new([
            "Model", "Provider", "Input", "Output", "Cache", "Cost", "Share",
        ])
        .style(theme::muted().add_modifier(Modifier::BOLD));

        let rows: Vec<Row<'static>> = models
            .iter()
            .map(|m| {
                let share_pct = if total_cost > 0.0 {
                    (m.cost_usd / total_cost) * 100.0
                } else if total_toks > 0 {
                    (total_tokens(&m.tokens) as f64 / total_toks as f64) * 100.0
                } else {
                    0.0
                };
                let mut share_spans = charts::meter_bar_spans(share_pct, 8);
                share_spans.push(Span::styled(
                    format!(" {:4.1}%", share_pct),
                    theme::subtext(),
                ));
                let cache_toks = m.tokens.cached_input_tokens + m.tokens.cache_creation_tokens;
                Row::new(vec![
                    Cell::from(m.model.clone()).style(theme::text()),
                    Cell::from(m.provider.clone()).style(Style::default().fg(theme::TEAL)),
                    Cell::from(charts::format_tokens(m.tokens.uncached_input_tokens))
                        .style(theme::subtext()),
                    Cell::from(charts::format_tokens(m.tokens.output_tokens))
                        .style(theme::subtext()),
                    Cell::from(charts::format_tokens(cache_toks)).style(theme::subtext()),
                    Cell::from(charts::format_usd(m.cost_usd))
                        .style(Style::default().fg(theme::GREEN)),
                    Cell::from(Line::from(share_spans)),
                ])
            })
            .collect();

        let block = Block::bordered()
            .border_type(BorderType::Rounded)
            .border_style(Style::default().fg(theme::SURFACE1))
            .title(Span::styled(
                format!(
                    " Models ({}) · sort: {} ",
                    models.len(),
                    self.model_sort.label()
                ),
                theme::accent(),
            ));

        let table = Table::new(
            rows,
            [
                Constraint::Fill(2),
                Constraint::Length(12),
                Constraint::Length(9),
                Constraint::Length(9),
                Constraint::Length(9),
                Constraint::Length(9),
                Constraint::Length(15),
            ],
        )
        .header(header)
        .block(block)
        .row_highlight_style(theme::selected_row())
        .highlight_symbol("▸ ");

        self.clamp_selection();
        frame.render_stateful_widget(table, area, &mut self.table_state);
    }

    // -----------------------------------------------------------------------
    // Tab 4: Sessions
    // -----------------------------------------------------------------------

    fn sorted_sessions(&self) -> Vec<SessionSummary> {
        let Some(report) = &self.report else {
            return Vec::new();
        };
        let mut sessions = report.sessions.clone();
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

    fn render_sessions_tab(&mut self, frame: &mut Frame, area: Rect, now_ms: i64) {
        let sessions = self.sorted_sessions();
        if sessions.is_empty() {
            let msg = if self.loading_usage {
                "Loading sessions…"
            } else {
                "No sessions recorded."
            };
            render_centered_message(frame, area, msg);
            return;
        }

        let header = Row::new([
            "Session / Project",
            "Provider",
            "Model",
            "Turns",
            "Tokens",
            "Cost",
            "Last Active",
        ])
        .style(theme::muted().add_modifier(Modifier::BOLD));

        let rows: Vec<Row<'static>> = sessions
            .iter()
            .map(|s| {
                let label = project_label(&s.cwd, &s.session_id);
                Row::new(vec![
                    Cell::from(label).style(theme::text()),
                    Cell::from(s.provider.clone()).style(Style::default().fg(theme::TEAL)),
                    Cell::from(s.model.clone()).style(theme::subtext()),
                    Cell::from(s.turns.to_string()).style(theme::subtext()),
                    Cell::from(charts::format_tokens(total_tokens(&s.tokens)))
                        .style(theme::subtext()),
                    Cell::from(charts::format_usd(s.cost_usd))
                        .style(Style::default().fg(theme::GREEN)),
                    Cell::from(format_relative_ms(s.last_active_ms.0, now_ms))
                        .style(theme::muted()),
                ])
            })
            .collect();

        let block = Block::bordered()
            .border_type(BorderType::Rounded)
            .border_style(Style::default().fg(theme::SURFACE1))
            .title(Span::styled(
                format!(
                    " Sessions ({}) · sort: {} ",
                    sessions.len(),
                    self.session_sort.label()
                ),
                theme::accent(),
            ));

        let table = Table::new(
            rows,
            [
                Constraint::Fill(2),
                Constraint::Length(12),
                Constraint::Fill(1),
                Constraint::Length(6),
                Constraint::Length(9),
                Constraint::Length(9),
                Constraint::Length(12),
            ],
        )
        .header(header)
        .block(block)
        .row_highlight_style(theme::selected_row())
        .highlight_symbol("▸ ");

        self.clamp_selection();
        frame.render_stateful_widget(table, area, &mut self.table_state);
    }

    // -----------------------------------------------------------------------
    // 2x2 Dashboard Overlay (z)
    // -----------------------------------------------------------------------

    fn render_dashboard_overlay(&self, frame: &mut Frame, area: Rect, now_ms: i64) {
        frame.render_widget(Clear, area);

        let [top_row, bot_row] =
            Layout::vertical([Constraint::Percentage(50), Constraint::Percentage(50)]).areas(area);
        let [tl, tr] = Layout::horizontal([Constraint::Percentage(50), Constraint::Percentage(50)])
            .areas(top_row);
        let [bl, br] = Layout::horizontal([Constraint::Percentage(50), Constraint::Percentage(50)])
            .areas(bot_row);

        if let Some(report) = &self.report {
            render_daily_trend_panel(frame, tl, report);
            render_provider_stacked_panel(frame, tr, report, self.selected_row);
            render_heatmap_panel(frame, bl, report);
        } else {
            render_placeholder_panel(frame, tl, "Daily Trend", "No usage data.");
            render_placeholder_panel(frame, tr, "Provider Breakdown", "No usage data.");
            render_placeholder_panel(frame, bl, "Activity Heatmap", "No usage data.");
        }

        self.render_dashboard_summary_panel(frame, br, now_ms);
    }

    fn render_dashboard_summary_panel(&self, frame: &mut Frame, area: Rect, now_ms: i64) {
        let block = charts::notched_block("Plan Limits & Top Models", theme::GREEN);
        let inner = block.inner(area);
        frame.render_widget(block, area);

        let mut lines: Vec<Line<'static>> = Vec::new();
        if let Some(limits) = &self.limits
            && !limits.accounts.is_empty()
        {
            for acc in limits.accounts.iter().take(2) {
                if let Some(win) = acc.windows.first() {
                    let mut spans = vec![
                        Span::styled(
                            format!("{} ", account_title(acc)),
                            Style::default()
                                .fg(theme::LAVENDER)
                                .add_modifier(Modifier::BOLD),
                        ),
                        Span::styled(format!("{} ", win.label), theme::subtext()),
                    ];
                    spans.extend(charts::meter_bar_spans(win.used_percent, 10));
                    spans.push(Span::styled(
                        format!(" {:.0}%", win.used_percent),
                        Style::default().fg(theme::lerp_gradient_pct(win.used_percent)),
                    ));
                    if let Some(resets) = win.resets_at_ms {
                        spans.push(Span::styled(
                            format!(" ({})", format_reset_countdown(resets.0, now_ms)),
                            theme::muted(),
                        ));
                    }
                    lines.push(Line::from(spans));
                }
            }
        }

        if let Some(report) = &self.report
            && !report.models.is_empty()
        {
            if !lines.is_empty() {
                lines.push(Line::default());
            }
            lines.push(Line::from(Span::styled("Top Models", theme::accent())));
            let total_cost: f64 = report.models.iter().map(|m| m.cost_usd).sum();
            for m in report.models.iter().take(4) {
                let share = if total_cost > 0.0 {
                    (m.cost_usd / total_cost) * 100.0
                } else {
                    0.0
                };
                lines.push(Line::from(vec![
                    Span::styled(format!(" {} ", m.model), theme::text()),
                    Span::styled(
                        format!("{} ", charts::format_usd(m.cost_usd)),
                        Style::default().fg(theme::GREEN),
                    ),
                    Span::styled(format!("({share:.0}%)"), theme::muted()),
                ]));
            }
        }

        if lines.is_empty() {
            lines.push(Line::from(Span::styled(
                "No limits or model data.",
                theme::muted(),
            )));
        }

        frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), inner);
    }

    // -----------------------------------------------------------------------
    // Help Overlay (?)
    // -----------------------------------------------------------------------

    fn render_help_overlay(&self, frame: &mut Frame, area: Rect) {
        let popup = chrome::centered_rect(60, 17, area);
        let inner = chrome::render_modal_frame(frame, popup, "Usage Keybindings", theme::LAVENDER);

        let rows = [
            ("1 – 4", "Switch to Overview / Plan / Models / Sessions"),
            ("Tab / Shift-Tab", "Next / previous tab"),
            ("h / l", "Previous / next tab"),
            ("j / k / ↑ / ↓", "Navigate rows in tables"),
            ("s", "Cycle sort order (Models / Sessions)"),
            ("r", "Cycle time range (7d / 14d / 30d / 90d / all)"),
            ("R", "Force refresh (15s cooldown on Plan tab)"),
            ("z", "Toggle 2×2 dashboard overlay"),
            ("?", "Toggle this help overlay"),
            ("Esc / q", "Close overlay or return"),
        ];

        let table_rows: Vec<Row<'static>> = rows
            .iter()
            .map(|(k, desc)| {
                Row::new(vec![
                    Cell::from((*k).to_owned()).style(theme::accent()),
                    Cell::from((*desc).to_owned()).style(theme::text()),
                ])
            })
            .collect();

        let table = Table::new(table_rows, [Constraint::Length(17), Constraint::Fill(1)]);
        frame.render_widget(table, inner);
    }
}

// ---------------------------------------------------------------------------
// Panel & Formatting Helpers
// ---------------------------------------------------------------------------

fn render_centered_message(frame: &mut Frame, area: Rect, msg: &str) {
    let [_, mid, _] = Layout::vertical([
        Constraint::Fill(1),
        Constraint::Length(1),
        Constraint::Fill(1),
    ])
    .areas(area);
    frame.render_widget(
        Paragraph::new(Span::styled(msg.to_owned(), theme::muted())).centered(),
        mid,
    );
}

fn render_kpi_card(
    frame: &mut Frame,
    area: Rect,
    title: &str,
    value: &str,
    subtitle: &str,
    color: ratatui::style::Color,
) {
    let block = Block::bordered()
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(theme::SURFACE1))
        .title(Span::styled(format!(" {title} "), theme::subtext()));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let lines = vec![
        Line::from(Span::styled(
            format!(" {value}"),
            Style::default().fg(color).add_modifier(Modifier::BOLD),
        )),
        Line::from(Span::styled(format!(" {subtitle}"), theme::muted())),
    ];
    frame.render_widget(Paragraph::new(lines), inner);
}

fn render_daily_trend_panel(frame: &mut Frame, area: Rect, report: &UsageReport) {
    let block = charts::notched_block("Daily Cost Trend", theme::LAVENDER);
    let inner = block.inner(area);
    frame.render_widget(block, area);

    if report.daily.is_empty() {
        frame.render_widget(
            Paragraph::new(Span::styled("No daily trend data.", theme::muted())),
            inner,
        );
        return;
    }
    let values: Vec<f64> = report.daily.iter().map(|d| d.cost_usd).collect();
    frame.render_widget(charts::BrailleAreaGraph { values: &values }, inner);
}

fn render_provider_stacked_panel(
    frame: &mut Frame,
    area: Rect,
    report: &UsageReport,
    selected: usize,
) {
    let block = charts::notched_block("Provider Breakdown", theme::TEAL);
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let buckets = build_provider_stacked_buckets(report);
    if buckets.is_empty() {
        frame.render_widget(
            Paragraph::new(Span::styled("No provider breakdown data.", theme::muted())),
            inner,
        );
        return;
    }

    let sel = selected.min(buckets.len().saturating_sub(1));
    frame.render_widget(
        charts::StackedBarChart {
            buckets: &buckets,
            selected: sel,
        },
        inner,
    );
}

fn build_provider_stacked_buckets(report: &UsageReport) -> Vec<charts::StackedBarBucket> {
    if report.daily.is_empty() {
        return Vec::new();
    }

    let total_prov_cost: f64 = report.providers.iter().map(|p| p.cost_usd).sum();
    let provider_shares: Vec<f64> = if total_prov_cost > 0.0 && !report.providers.is_empty() {
        let mut top: Vec<f64> = report
            .providers
            .iter()
            .take(3)
            .map(|p| p.cost_usd / total_prov_cost)
            .collect();
        if report.providers.len() > 3 {
            let other: f64 = report.providers[3..].iter().map(|p| p.cost_usd).sum();
            top.push(other / total_prov_cost);
        }
        top
    } else {
        Vec::new()
    };

    report
        .daily
        .iter()
        .map(|d| {
            let segments = if !provider_shares.is_empty() {
                let base = if d.cost_usd > 0.0 {
                    d.cost_usd
                } else {
                    total_tokens(&d.tokens) as f64
                };
                provider_shares.iter().map(|share| base * share).collect()
            } else {
                vec![
                    d.tokens.uncached_input_tokens as f64,
                    d.tokens.cached_input_tokens as f64,
                    d.tokens.output_tokens as f64,
                    d.tokens.reasoning_tokens as f64,
                ]
            };
            charts::StackedBarBucket {
                label: d.date.clone(),
                segments,
            }
        })
        .collect()
}

fn render_heatmap_panel(frame: &mut Frame, area: Rect, report: &UsageReport) {
    let block = charts::notched_block("Activity Heatmap", theme::YELLOW);
    let inner = block.inner(area);
    frame.render_widget(block, area);

    if report.daily.is_empty() {
        frame.render_widget(
            Paragraph::new(Span::styled("No activity data.", theme::muted())),
            inner,
        );
        return;
    }

    let daily_values: Vec<f64> = report
        .daily
        .iter()
        .map(|d| total_tokens(&d.tokens) as f64)
        .collect();
    frame.render_widget(
        charts::ActivityHeatmap {
            daily_values: &daily_values,
        },
        inner,
    );
}

fn render_top_providers_panel(frame: &mut Frame, area: Rect, report: &UsageReport) {
    let block = charts::notched_block("Top Providers", theme::BLUE);
    let inner = block.inner(area);
    frame.render_widget(block, area);

    if report.providers.is_empty() {
        frame.render_widget(
            Paragraph::new(Span::styled("No providers recorded.", theme::muted())),
            inner,
        );
        return;
    }

    let total_cost: f64 = report.providers.iter().map(|p| p.cost_usd).sum();
    let lines: Vec<Line<'static>> = report
        .providers
        .iter()
        .take(6)
        .enumerate()
        .map(|(i, p)| {
            let color = theme::SERIES_COLORS[i % theme::SERIES_COLORS.len()];
            let share = if total_cost > 0.0 {
                (p.cost_usd / total_cost) * 100.0
            } else {
                0.0
            };
            Line::from(vec![
                Span::styled(" ● ", Style::default().fg(color)),
                Span::styled(format!("{:<12} ", p.provider), theme::text()),
                Span::styled(
                    format!("{:>7} ", charts::format_usd(p.cost_usd)),
                    Style::default().fg(theme::GREEN),
                ),
                Span::styled(
                    format!("{:>6} ", charts::format_tokens(total_tokens(&p.tokens))),
                    theme::subtext(),
                ),
                Span::styled(format!("{share:4.0}%"), theme::muted()),
            ])
        })
        .collect();

    frame.render_widget(Paragraph::new(lines), inner);
}

fn render_placeholder_panel(frame: &mut Frame, area: Rect, title: &str, msg: &str) {
    let block = charts::notched_block(title, theme::SURFACE1);
    let inner = block.inner(area);
    frame.render_widget(block, area);
    frame.render_widget(
        Paragraph::new(Span::styled(msg.to_owned(), theme::muted())),
        inner,
    );
}

fn render_limit_account_lines(
    acc: &LimitAccount,
    now_ms: i64,
    selected: bool,
) -> Vec<Line<'static>> {
    let prefix = if selected { "▸ " } else { "  " };
    let mut header_spans = vec![
        Span::styled(
            prefix.to_owned(),
            if selected {
                theme::accent()
            } else {
                theme::muted()
            },
        ),
        Span::styled(
            account_title(acc),
            Style::default()
                .fg(theme::LAVENDER)
                .add_modifier(Modifier::BOLD),
        ),
    ];
    if let Some(plan) = &acc.plan {
        header_spans.push(Span::styled(" · ", theme::muted()));
        header_spans.push(Span::styled(
            plan.clone(),
            Style::default()
                .fg(theme::TEAL)
                .add_modifier(Modifier::BOLD),
        ));
    }
    if let Some(email) = &acc.email {
        header_spans.push(Span::styled(format!(" ({email})"), theme::muted()));
    }
    if acc.stale {
        header_spans.push(Span::styled(
            " [stale]",
            Style::default()
                .fg(theme::YELLOW)
                .add_modifier(Modifier::BOLD),
        ));
    }

    let mut lines = vec![Line::from(header_spans)];

    if let Some(credits) = &acc.reset_credits
        && credits.available_count > 0
    {
        let noun = if credits.available_count == 1 {
            "reset credit"
        } else {
            "reset credits"
        };
        lines.push(Line::from(Span::styled(
            format!("    ✦ {} {noun} available", credits.available_count),
            Style::default()
                .fg(theme::GREEN)
                .add_modifier(Modifier::BOLD),
        )));
    }

    if acc.windows.is_empty() {
        lines.push(Line::from(Span::styled(
            "    No rate-limit windows reported.",
            theme::muted(),
        )));
    } else {
        for w in &acc.windows {
            let label = if w.label.is_empty() {
                w.kind.as_str()
            } else {
                w.label.as_str()
            };
            let rem_pct = (100.0 - w.used_percent).clamp(0.0, 100.0);
            let mut spans = vec![Span::styled(format!("    {label:<14} "), theme::subtext())];
            spans.extend(charts::meter_bar_spans(w.used_percent, 16));
            spans.push(Span::styled(
                format!(" {:3.0}% used", w.used_percent.clamp(0.0, 100.0)),
                Style::default()
                    .fg(theme::lerp_gradient_pct(w.used_percent))
                    .add_modifier(Modifier::BOLD),
            ));
            spans.push(Span::styled(
                format!(" ({rem_pct:3.0}% left)"),
                theme::muted(),
            ));
            if let Some(resets_at) = w.resets_at_ms {
                spans.push(Span::styled(
                    format!(" · {}", format_reset_countdown(resets_at.0, now_ms)),
                    theme::muted(),
                ));
            }
            lines.push(Line::from(spans));
        }
    }

    lines
}

fn account_title(acc: &LimitAccount) -> String {
    if !acc.profiles.is_empty() {
        format!("{}/{}", acc.provider, acc.profiles.join(","))
    } else if let Some(name) = &acc.display_name {
        format!("{}/{name}", acc.provider)
    } else {
        acc.provider.clone()
    }
}

fn kv_line(label: &str, value: String, color: ratatui::style::Color) -> Line<'static> {
    Line::from(vec![
        Span::styled(format!(" {label:<18} "), theme::muted()),
        Span::styled(value, Style::default().fg(color)),
    ])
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
    let days = secs / 86_400;
    let hours = (secs % 86_400) / 3_600;
    let mins = (secs % 3_600) / 60;
    if days > 0 {
        format!("{days}d {hours}h")
    } else if hours > 0 {
        format!("{hours}h {mins}m")
    } else if mins > 0 {
        format!("{mins}m")
    } else {
        format!("{secs}s")
    }
}

fn format_relative_ms(ts_ms: i64, now_ms: i64) -> String {
    if ts_ms <= 0 {
        return "—".to_owned();
    }
    let age = now_ms.saturating_sub(ts_ms).max(0);
    format!("{} ago", format_duration_ms(age))
}

fn format_reset_countdown(resets_at_ms: i64, now_ms: i64) -> String {
    let rem = resets_at_ms.saturating_sub(now_ms);
    if rem <= 0 {
        "reset".to_owned()
    } else {
        format!("resets in {}", format_duration_ms(rem))
    }
}

#[cfg(test)]
mod tests {
    use crossterm::event::KeyModifiers;
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;
    use spaces_types::{
        ActiveBlock, BurndownSummary, DailyBucket, LimitNotice, PlanProjection, ProviderSummary,
        ResetCredits, TimestampMs, UsageLimitWindow,
    };

    use super::*;

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    fn sample_tokens(uncached: u64, cached: u64, output: u64) -> UsageTokenTotals {
        UsageTokenTotals {
            uncached_input_tokens: uncached,
            cached_input_tokens: cached,
            cache_creation_tokens: 1_000,
            output_tokens: output,
            reasoning_tokens: 500,
        }
    }

    fn sample_report() -> UsageReport {
        UsageReport {
            generated_at_ms: TimestampMs(1_700_000_000_000),
            window_days: 30,
            totals: sample_tokens(120_000, 480_000, 60_000),
            total_cost_usd: 42.75,
            total_cache_savings_usd: 11.20,
            total_sessions: 14,
            total_turns: 210,
            rates_loaded: true,
            daily: vec![
                DailyBucket {
                    date: "2026-11-24".into(),
                    tokens: sample_tokens(20_000, 80_000, 10_000),
                    cost_usd: 5.50,
                    cache_savings_usd: 1.50,
                    sessions: 3,
                    turns: 40,
                },
                DailyBucket {
                    date: "2026-11-25".into(),
                    tokens: sample_tokens(40_000, 160_000, 20_000),
                    cost_usd: 12.25,
                    cache_savings_usd: 3.10,
                    sessions: 4,
                    turns: 65,
                },
                DailyBucket {
                    date: "2026-11-26".into(),
                    tokens: sample_tokens(60_000, 240_000, 30_000),
                    cost_usd: 25.00,
                    cache_savings_usd: 6.60,
                    sessions: 7,
                    turns: 105,
                },
            ],
            hourly: Vec::new(),
            providers: vec![
                ProviderSummary {
                    provider: "claude".into(),
                    tokens: sample_tokens(90_000, 360_000, 45_000),
                    cost_usd: 32.00,
                    cache_savings_usd: 9.00,
                    sessions: 10,
                    turns: 150,
                    priced_turns: 150,
                },
                ProviderSummary {
                    provider: "codex".into(),
                    tokens: sample_tokens(30_000, 120_000, 15_000),
                    cost_usd: 10.75,
                    cache_savings_usd: 2.20,
                    sessions: 4,
                    turns: 60,
                    priced_turns: 60,
                },
            ],
            models: vec![
                ModelSummary {
                    provider: "claude".into(),
                    model: "claude-sonnet-4".into(),
                    tokens: sample_tokens(90_000, 360_000, 45_000),
                    cost_usd: 32.00,
                    cache_savings_usd: 9.00,
                    turns: 150,
                    priced: true,
                },
                ModelSummary {
                    provider: "codex".into(),
                    model: "gpt-5-codex".into(),
                    tokens: sample_tokens(30_000, 120_000, 15_000),
                    cost_usd: 10.75,
                    cache_savings_usd: 2.20,
                    turns: 60,
                    priced: true,
                },
            ],
            projects: Vec::new(),
            sessions: vec![
                SessionSummary {
                    provider: "claude".into(),
                    profile: Some("work".into()),
                    session_id: "sess-1".into(),
                    cwd: "/home/dev/spaces".into(),
                    model: "claude-sonnet-4".into(),
                    tokens: sample_tokens(60_000, 240_000, 30_000),
                    cost_usd: 24.50,
                    turns: 80,
                    started_ms: TimestampMs(1_700_000_000_000 - 3_600_000),
                    last_active_ms: TimestampMs(1_700_000_000_000 - 300_000),
                },
                SessionSummary {
                    provider: "codex".into(),
                    profile: None,
                    session_id: "sess-2".into(),
                    cwd: "/home/dev/api".into(),
                    model: "gpt-5-codex".into(),
                    tokens: sample_tokens(30_000, 120_000, 15_000),
                    cost_usd: 10.75,
                    turns: 45,
                    started_ms: TimestampMs(1_700_000_000_000 - 7_200_000),
                    last_active_ms: TimestampMs(1_700_000_000_000 - 60_000),
                },
            ],
            tools: Vec::new(),
            burndown: BurndownSummary {
                current_streak_days: 5,
                longest_streak_days: 12,
                active_days_30d: 18,
                avg_daily_cost_usd: 3.40,
                projected_30d_cost_usd: 102.00,
                active_block: Some(ActiveBlock {
                    start_ms: TimestampMs(1_700_000_000_000 - 3_600_000),
                    end_ms: TimestampMs(1_700_000_000_000 + 14_400_000),
                    elapsed_ms: TimestampMs(3_600_000),
                    remaining_ms: TimestampMs(14_400_000),
                    tokens: sample_tokens(15_000, 50_000, 8_000),
                    cost_usd: 4.50,
                    turns: 20,
                    burn_rate_tokens_per_hr: 74_500.0,
                    burn_rate_cost_per_hr: 4.50,
                    projected_tokens: 372_500.0,
                    projected_cost_usd: 22.50,
                }),
                recent_blocks: Vec::new(),
                projections: vec![PlanProjection {
                    provider: "claude".into(),
                    plan_name: "Max".into(),
                    monthly_cost_usd: 100.0,
                    window_days: 30,
                    api_equivalent_usd: 185.0,
                    projected_30d_usd: 185.0,
                    value_multiplier: 1.85,
                }],
            },
        }
    }

    fn sample_limits() -> LimitsSnapshot {
        LimitsSnapshot {
            generated_at_ms: TimestampMs(1_700_000_000_000),
            accounts: vec![LimitAccount {
                provider: "claude".into(),
                identity_key: "acct-1".into(),
                profiles: vec!["work".into()],
                display_name: Some("Work".into()),
                email: Some("dev@example.com".into()),
                plan: Some("Max".into()),
                source: "oauth".into(),
                observed_at_ms: TimestampMs(1_700_000_000_000),
                stale: false,
                windows: vec![
                    UsageLimitWindow {
                        id: "5h".into(),
                        label: "5h window".into(),
                        kind: "session".into(),
                        used_percent: 42.0,
                        duration_mins: Some(300),
                        resets_at_ms: Some(TimestampMs(1_700_000_000_000 + 7_200_000)),
                    },
                    UsageLimitWindow {
                        id: "7d".into(),
                        label: "7d window".into(),
                        kind: "weekly".into(),
                        used_percent: 78.0,
                        duration_mins: Some(10_080),
                        resets_at_ms: Some(TimestampMs(1_700_000_000_000 + 172_800_000)),
                    },
                ],
                reset_credits: Some(ResetCredits {
                    available_count: 2,
                    next_expires_at_ms: None,
                    next_credit_id: None,
                }),
            }],
            notices: vec![LimitNotice {
                provider: "codex".into(),
                profile: "personal".into(),
                reason: "rate_limited".into(),
                message: "retry later".into(),
            }],
        }
    }

    fn buffer_text(terminal: &Terminal<TestBackend>) -> String {
        let buf = terminal.backend().buffer();
        let mut out = String::new();
        for y in 0..buf.area.height {
            for x in 0..buf.area.width {
                out.push_str(buf[(x, y)].symbol());
            }
            out.push('\n');
        }
        out
    }

    #[test]
    fn range_cycles_through_all_five_options() {
        let mut r = UsageRange::Days7;
        assert_eq!((r.label(), r.days()), ("7d", 7));
        r = r.next();
        assert_eq!((r.label(), r.days()), ("14d", 14));
        r = r.next();
        assert_eq!((r.label(), r.days()), ("30d", 30));
        r = r.next();
        assert_eq!((r.label(), r.days()), ("90d", 90));
        r = r.next();
        assert_eq!((r.label(), r.days()), ("all", 0));
        r = r.next();
        assert_eq!((r.label(), r.days()), ("7d", 7));
    }

    #[test]
    fn tab_switching_and_range_keybindings() {
        let mut state = UsageViewState::new();
        assert_eq!(state.active_tab, UsageTab::Overview);

        state.handle_key(key(KeyCode::Tab), 1_000);
        assert_eq!(state.active_tab, UsageTab::Plan);

        state.handle_key(key(KeyCode::Char('l')), 1_000);
        assert_eq!(state.active_tab, UsageTab::Models);

        state.handle_key(key(KeyCode::Char('4')), 1_000);
        assert_eq!(state.active_tab, UsageTab::Sessions);

        state.handle_key(key(KeyCode::BackTab), 1_000);
        assert_eq!(state.active_tab, UsageTab::Models);

        state.handle_key(key(KeyCode::Char('h')), 1_000);
        assert_eq!(state.active_tab, UsageTab::Plan);

        state.handle_key(key(KeyCode::Char('1')), 1_000);
        assert_eq!(state.active_tab, UsageTab::Overview);

        // Range cycling emits FetchUsage with updated days
        state.range = UsageRange::Days7;
        let act = state.handle_key(key(KeyCode::Char('r')), 1_000);
        assert_eq!(state.range, UsageRange::Days14);
        assert_eq!(
            act,
            UsageAction::FetchUsage {
                days: 14,
                force: false
            }
        );
        assert!(state.loading_usage);
    }

    #[test]
    fn plan_force_refresh_enforces_15s_cooldown() {
        let mut state = UsageViewState::new();
        state.set_tab(UsageTab::Plan);

        // First force refresh succeeds
        let act1 = state.handle_key(key(KeyCode::Char('R')), 100_000);
        assert_eq!(act1, UsageAction::FetchLimits { force: true });
        assert_eq!(state.last_plan_refresh_ms, 100_000);
        assert!(state.status_notice.is_none());

        // 5 seconds later -> blocked with 10s remaining
        let act2 = state.handle_key(key(KeyCode::Char('R')), 105_000);
        assert_eq!(act2, UsageAction::None);
        let notice = state.status_notice.as_deref().unwrap_or("");
        assert!(
            notice.contains("10s"),
            "expected 10s cooldown notice, got: {notice}"
        );

        // 15 seconds later -> allowed again
        let act3 = state.handle_key(key(KeyCode::Char('R')), 115_000);
        assert_eq!(act3, UsageAction::FetchLimits { force: true });
        assert_eq!(state.last_plan_refresh_ms, 115_000);
        assert!(state.status_notice.is_none());
    }

    #[test]
    fn non_plan_force_refresh_emits_fetch_usage() {
        let mut state = UsageViewState::new();
        state.range = UsageRange::Days30;
        let act = state.handle_key(key(KeyCode::Char('R')), 50_000);
        assert_eq!(
            act,
            UsageAction::FetchUsage {
                days: 30,
                force: true
            }
        );
    }

    #[test]
    fn overlays_and_escape_behavior() {
        let mut state = UsageViewState::new();

        // Toggle dashboard overlay
        assert_eq!(
            state.handle_key(key(KeyCode::Char('z')), 0),
            UsageAction::None
        );
        assert!(state.dashboard_open);

        // Toggle help overlay on top of dashboard
        assert_eq!(
            state.handle_key(key(KeyCode::Char('?')), 0),
            UsageAction::None
        );
        assert!(state.help_open);

        // Esc closes help first, leaving dashboard open
        assert_eq!(state.handle_key(key(KeyCode::Esc), 0), UsageAction::None);
        assert!(!state.help_open);
        assert!(state.dashboard_open);

        // Esc next closes dashboard
        assert_eq!(state.handle_key(key(KeyCode::Esc), 0), UsageAction::None);
        assert!(!state.dashboard_open);

        // Esc with no overlays emits Back
        assert_eq!(state.handle_key(key(KeyCode::Esc), 0), UsageAction::Back);
    }

    #[test]
    fn row_navigation_and_sorting_in_tables() {
        let mut state = UsageViewState::new();
        state.set_report(sample_report());
        state.set_tab(UsageTab::Models);
        assert_eq!(state.selected_row, 0);

        state.handle_key(key(KeyCode::Char('j')), 0);
        assert_eq!(state.selected_row, 1);
        state.handle_key(key(KeyCode::Down), 0);
        assert_eq!(state.selected_row, 1); // clamped

        state.handle_key(key(KeyCode::Char('k')), 0);
        assert_eq!(state.selected_row, 0);

        state.handle_key(key(KeyCode::Char('s')), 0);
        assert_eq!(state.model_sort, ModelSort::Tokens);

        state.set_tab(UsageTab::Sessions);
        state.handle_key(key(KeyCode::Char('s')), 0);
        assert_eq!(state.session_sort, SessionSort::Tokens);
    }

    #[test]
    fn renders_all_four_tabs_dashboard_and_help_on_test_backend() {
        let now = 1_700_000_000_000;
        let mut state = UsageViewState::new();
        state.set_report(sample_report());
        state.set_limits(sample_limits());

        let backend = TestBackend::new(120, 32);
        let mut terminal = Terminal::new(backend).unwrap();

        // 1. Overview tab
        state.set_tab(UsageTab::Overview);
        terminal.draw(|f| state.render(f, f.area(), now)).unwrap();
        let ov = buffer_text(&terminal);
        assert!(ov.contains("Total Cost"));
        assert!(ov.contains("Daily Cost Trend"));
        assert!(ov.contains("Provider Breakdown"));
        assert!(ov.contains("Activity Heatmap"));

        // 2. Plan tab
        state.set_tab(UsageTab::Plan);
        terminal.draw(|f| state.render(f, f.area(), now)).unwrap();
        let pl = buffer_text(&terminal);
        assert!(pl.contains("Plan & Rate Limits"));
        assert!(pl.contains("claude/work"));
        assert!(pl.contains("5h window"));
        assert!(pl.contains("Burndown Summary"));
        assert!(pl.contains("Plan Projections"));
        assert!(pl.contains("retry later"));

        // 3. Models tab
        state.set_tab(UsageTab::Models);
        terminal.draw(|f| state.render(f, f.area(), now)).unwrap();
        let mo = buffer_text(&terminal);
        assert!(mo.contains("claude-sonnet-4"));
        assert!(mo.contains("gpt-5-codex"));

        // 4. Sessions tab
        state.set_tab(UsageTab::Sessions);
        terminal.draw(|f| state.render(f, f.area(), now)).unwrap();
        let se = buffer_text(&terminal);
        assert!(se.contains("spaces"));
        assert!(se.contains("api"));

        // 5. 2x2 Dashboard overlay (z)
        state.dashboard_open = true;
        terminal.draw(|f| state.render(f, f.area(), now)).unwrap();
        let dash = buffer_text(&terminal);
        assert!(dash.contains("Daily Cost Trend"));
        assert!(dash.contains("Provider Breakdown"));
        assert!(dash.contains("Activity Heatmap"));
        assert!(dash.contains("Plan Limits & Top Models"));

        // 6. Help overlay (?)
        state.help_open = true;
        terminal.draw(|f| state.render(f, f.area(), now)).unwrap();
        let help = buffer_text(&terminal);
        assert!(help.contains("Usage Keybindings"));
        assert!(help.contains("Toggle 2×2 dashboard overlay"));
    }
}
