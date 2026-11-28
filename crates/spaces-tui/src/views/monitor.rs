use std::time::{SystemTime, UNIX_EPOCH};

use crossterm::event::{KeyCode, KeyEvent};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{
    Block, BorderType, Cell, Gauge, Paragraph, Row, Table, TableState, Tabs, Wrap,
};
use spaces_types::{
    ContextFillWarning, ContextSessionEntry, LaunchSurface, LiveMCPServer, OrphanPort, PortEntry,
    ProjectSummary, QuotaInfo, QuotaWindow, SessionRow, TelemetrySnapshot,
};

use crate::theme;
use crate::widgets::{charts, chrome};

/// The 7 panels of the `abtop`-style telemetry monitor.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum MonitorPanel {
    #[default]
    Overview,
    Sessions,
    Context,
    Ports,
    Mcp,
    Projects,
    Quotas,
}

impl MonitorPanel {
    pub const ALL: [Self; 7] = [
        Self::Overview,
        Self::Sessions,
        Self::Context,
        Self::Ports,
        Self::Mcp,
        Self::Projects,
        Self::Quotas,
    ];

    pub const fn index(self) -> usize {
        match self {
            Self::Overview => 0,
            Self::Sessions => 1,
            Self::Context => 2,
            Self::Ports => 3,
            Self::Mcp => 4,
            Self::Projects => 5,
            Self::Quotas => 6,
        }
    }

    pub const fn from_index(idx: usize) -> Self {
        match idx % 7 {
            0 => Self::Overview,
            1 => Self::Sessions,
            2 => Self::Context,
            3 => Self::Ports,
            4 => Self::Mcp,
            5 => Self::Projects,
            _ => Self::Quotas,
        }
    }

    pub const fn from_digit(ch: char) -> Option<Self> {
        match ch {
            '1' => Some(Self::Overview),
            '2' => Some(Self::Sessions),
            '3' => Some(Self::Context),
            '4' => Some(Self::Ports),
            '5' => Some(Self::Mcp),
            '6' => Some(Self::Projects),
            '7' => Some(Self::Quotas),
            _ => None,
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::Overview => "1:Overview",
            Self::Sessions => "2:Sessions",
            Self::Context => "3:Context",
            Self::Ports => "4:Ports",
            Self::Mcp => "5:MCP",
            Self::Projects => "6:Projects",
            Self::Quotas => "7:Quotas",
        }
    }

    pub const fn next(self) -> Self {
        Self::from_index(self.index() + 1)
    }

    pub const fn prev(self) -> Self {
        Self::from_index(self.index() + 6)
    }
}

/// Action emitted by [`MonitorViewState::handle_key`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MonitorAction {
    None,
    FocusPane {
        session: String,
        window_id: String,
        pane_id: String,
    },
    KillOrphanPorts(Vec<OrphanPort>),
    Refresh,
    Close,
}

/// Interactive state for the 7-panel `abtop`-style telemetry monitor.
#[derive(Debug, Clone, Default)]
pub struct MonitorViewState {
    pub snapshot: Option<TelemetrySnapshot>,
    pub active_panel: MonitorPanel,
    pub selected_row: usize,
    pub table_state: TableState,
    pub loading: bool,
    pub status_message: Option<String>,
}

impl MonitorViewState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_snapshot(&mut self, snapshot: TelemetrySnapshot) {
        self.snapshot = Some(snapshot);
        self.loading = false;
        self.clamp_selection();
    }

    pub fn set_panel(&mut self, panel: MonitorPanel) {
        if self.active_panel != panel {
            self.active_panel = panel;
            self.selected_row = 0;
        }
        self.clamp_selection();
    }

    fn row_count(&self) -> usize {
        let Some(snap) = self.snapshot.as_ref() else {
            return 0;
        };
        match self.active_panel {
            MonitorPanel::Overview | MonitorPanel::Sessions => snap.sessions.len(),
            MonitorPanel::Context => {
                if !snap.context.sessions.is_empty() {
                    snap.context.sessions.len()
                } else {
                    snap.sessions.len()
                }
            }
            MonitorPanel::Ports => snap.ports.len() + snap.orphan_ports.len(),
            MonitorPanel::Mcp => snap.mcp_servers.len(),
            MonitorPanel::Projects => snap.projects.len(),
            MonitorPanel::Quotas => snap.quotas.len(),
        }
    }

    pub fn clamp_selection(&mut self) {
        let len = self.row_count();
        if len == 0 {
            self.selected_row = 0;
            self.table_state.select(None);
        } else {
            if self.selected_row >= len {
                self.selected_row = len - 1;
            }
            self.table_state.select(Some(self.selected_row));
        }
    }

    fn move_selection(&mut self, delta: isize) {
        let len = self.row_count();
        if len == 0 {
            self.selected_row = 0;
            self.table_state.select(None);
            return;
        }
        let next = if delta < 0 {
            self.selected_row.saturating_sub(delta.unsigned_abs())
        } else {
            (self.selected_row + delta as usize).min(len - 1)
        };
        self.selected_row = next;
        self.table_state.select(Some(next));
    }

    fn focus_selected_session(&mut self) -> MonitorAction {
        let Some(snap) = self.snapshot.as_ref() else {
            return MonitorAction::None;
        };
        match self.active_panel {
            MonitorPanel::Sessions | MonitorPanel::Overview => {
                let Some(row) = snap.sessions.get(self.selected_row) else {
                    return MonitorAction::None;
                };
                if row.space.is_empty() && row.pane_id.is_empty() {
                    self.status_message = Some("Session is not attached to a tmux pane.".into());
                    return MonitorAction::None;
                }
                MonitorAction::FocusPane {
                    session: row.space.clone(),
                    window_id: row.window_id.clone(),
                    pane_id: row.pane_id.clone(),
                }
            }
            MonitorPanel::Context => {
                let entries = effective_context_entries(snap);
                let Some(entry) = entries.get(self.selected_row) else {
                    return MonitorAction::None;
                };
                let matched = snap.sessions.iter().find(|s| {
                    (!entry.pane_id.is_empty() && s.pane_id == entry.pane_id)
                        || (!entry.session_key.is_empty() && s.key == entry.session_key)
                });
                let session = matched.map(|s| s.space.clone()).unwrap_or_default();
                let window_id = if !entry.window_id.is_empty() {
                    entry.window_id.clone()
                } else {
                    matched.map(|s| s.window_id.clone()).unwrap_or_default()
                };
                let pane_id = if !entry.pane_id.is_empty() {
                    entry.pane_id.clone()
                } else {
                    matched.map(|s| s.pane_id.clone()).unwrap_or_default()
                };
                if session.is_empty() && pane_id.is_empty() {
                    self.status_message = Some("Session is not attached to a tmux pane.".into());
                    return MonitorAction::None;
                }
                MonitorAction::FocusPane {
                    session,
                    window_id,
                    pane_id,
                }
            }
            _ => MonitorAction::None,
        }
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> MonitorAction {
        match key.code {
            KeyCode::Char(c @ '1'..='7') => {
                if let Some(panel) = MonitorPanel::from_digit(c) {
                    self.set_panel(panel);
                }
                MonitorAction::None
            }
            KeyCode::Tab | KeyCode::Char('l') | KeyCode::Right => {
                self.set_panel(self.active_panel.next());
                MonitorAction::None
            }
            KeyCode::BackTab | KeyCode::Char('h') | KeyCode::Left => {
                self.set_panel(self.active_panel.prev());
                MonitorAction::None
            }
            KeyCode::Char('j') | KeyCode::Down => {
                self.move_selection(1);
                MonitorAction::None
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.move_selection(-1);
                MonitorAction::None
            }
            KeyCode::Enter => self.focus_selected_session(),
            KeyCode::Char('X') => {
                if let Some(snap) = self.snapshot.as_ref()
                    && !snap.orphan_ports.is_empty()
                {
                    return MonitorAction::KillOrphanPorts(snap.orphan_ports.clone());
                }
                MonitorAction::None
            }
            KeyCode::Char('r') => MonitorAction::Refresh,
            KeyCode::Char('m') | KeyCode::Esc => MonitorAction::Close,
            _ => MonitorAction::None,
        }
    }

    pub fn render(&mut self, frame: &mut Frame, area: Rect) {
        if area.width == 0 || area.height == 0 {
            return;
        }
        self.clamp_selection();

        let [tabs_area, kpi_area, body_area, footer_area] = Layout::vertical([
            Constraint::Length(1),
            Constraint::Length(1),
            Constraint::Fill(1),
            Constraint::Length(1),
        ])
        .areas(area);

        self.render_tabs_bar(frame, tabs_area);
        self.render_kpi_strip(frame, kpi_area);

        if let Some(snap) = self.snapshot.clone() {
            match self.active_panel {
                MonitorPanel::Overview => self.render_overview(frame, body_area, &snap),
                MonitorPanel::Sessions => self.render_sessions(frame, body_area, &snap),
                MonitorPanel::Context => self.render_context(frame, body_area, &snap),
                MonitorPanel::Ports => self.render_ports(frame, body_area, &snap),
                MonitorPanel::Mcp => self.render_mcp(frame, body_area, &snap),
                MonitorPanel::Projects => self.render_projects(frame, body_area, &snap),
                MonitorPanel::Quotas => self.render_quotas(frame, body_area, &snap),
            }
        } else {
            let msg = if self.loading {
                " Loading telemetry snapshot…"
            } else {
                " No telemetry data available. Press r to refresh."
            };
            let block = charts::notched_block("monitor", theme::TEAL);
            frame.render_widget(
                Paragraph::new(msg).style(theme::muted()).block(block),
                body_area,
            );
        }

        self.render_footer(frame, footer_area);
    }

    fn render_tabs_bar(&self, frame: &mut Frame, area: Rect) {
        let titles: Vec<Line<'static>> = MonitorPanel::ALL
            .iter()
            .map(|p| Line::from(Span::raw(p.label())))
            .collect();
        let tabs = Tabs::new(titles)
            .select(self.active_panel.index())
            .style(theme::header_bar())
            .highlight_style(theme::active_pill())
            .divider(Span::styled(" │ ", theme::muted()));
        frame.render_widget(tabs, area);
    }

    fn render_kpi_strip(&self, frame: &mut Frame, area: Rect) {
        let Some(snap) = self.snapshot.as_ref() else {
            let text = if self.loading {
                " Loading telemetry…"
            } else if let Some(msg) = &self.status_message {
                msg.as_str()
            } else {
                " Waiting for telemetry snapshot"
            };
            frame.render_widget(Paragraph::new(text).style(theme::subtext()), area);
            return;
        };

        let active_sessions = if snap.context.active_sessions > 0 {
            snap.context.active_sessions as usize
        } else {
            snap.sessions.len()
        };
        let total_mem_kb = if snap.context.total_mem_kb > 0 {
            snap.context.total_mem_kb
        } else {
            snap.sessions.iter().map(|s| s.mem_kb).sum()
        };
        let total_cost = if snap.context.total_cost_usd > 0.0 {
            snap.context.total_cost_usd
        } else {
            snap.sessions.iter().map(|s| s.usage.cost_usd).sum()
        };

        let mut spans = vec![
            Span::styled(" Sessions ", theme::muted()),
            Span::styled(
                active_sessions.to_string(),
                Style::default()
                    .fg(theme::GREEN)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(" · RSS ", theme::muted()),
            Span::styled(format_mem_mb(total_mem_kb), theme::text()),
            Span::styled(" · Rate ", theme::muted()),
            Span::styled(
                format!(
                    "{}/m",
                    charts::format_tokens(snap.context.tokens_per_min.max(0.0) as u64)
                ),
                Style::default()
                    .fg(theme::TEAL)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(" · Cost ", theme::muted()),
            Span::styled(
                charts::format_usd(total_cost),
                Style::default().fg(theme::YELLOW),
            ),
        ];

        if !snap.orphan_ports.is_empty() {
            let n = snap.orphan_ports.len();
            let noun = if n == 1 {
                "orphan port"
            } else {
                "orphan ports"
            };
            spans.push(Span::raw("  "));
            spans.push(Span::styled(
                format!(" ⚠ {n} {noun} [X] "),
                Style::default()
                    .bg(theme::RED)
                    .fg(theme::CRUST)
                    .add_modifier(Modifier::BOLD),
            ));
        }

        if self.loading {
            spans.push(Span::styled(
                "  [refreshing…]",
                Style::default().fg(theme::YELLOW),
            ));
        } else if let Some(msg) = &self.status_message {
            spans.push(Span::styled(
                format!("  {msg}"),
                Style::default().fg(theme::LAVENDER),
            ));
        }

        frame.render_widget(Paragraph::new(Line::from(spans)), area);
    }

    fn render_footer(&self, frame: &mut Frame, area: Rect) {
        let has_orphans = self
            .snapshot
            .as_ref()
            .is_some_and(|s| !s.orphan_ports.is_empty());
        let mut hints: Vec<(&str, &str)> = vec![
            ("1-7", "panel"),
            ("Tab/hl", "cycle"),
            ("jk", "row"),
            ("Enter", "focus"),
            ("r", "refresh"),
        ];
        if has_orphans {
            hints.push(("X", "kill orphans"));
        }
        hints.push(("m/Esc", "close"));
        chrome::render_hints_bar(frame, area, &hints);
    }

    // -----------------------------------------------------------------------
    // Panel 1: Overview (2x2 grid on wide, stacked on narrow)
    // -----------------------------------------------------------------------

    fn render_overview(&mut self, frame: &mut Frame, area: Rect, snap: &TelemetrySnapshot) {
        if area.width < 80 {
            let [top, mid, bot] = Layout::vertical([
                Constraint::Percentage(34),
                Constraint::Percentage(33),
                Constraint::Percentage(33),
            ])
            .areas(area);
            self.render_overview_kpi_card(frame, top, snap);
            self.render_overview_sessions_card(frame, mid, snap);
            self.render_overview_ports_quotas_card(frame, bot, snap);
            return;
        }

        let [top_row, bot_row] =
            Layout::vertical([Constraint::Percentage(50), Constraint::Percentage(50)]).areas(area);
        let [tl, tr] = Layout::horizontal([Constraint::Percentage(45), Constraint::Percentage(55)])
            .areas(top_row);
        let [bl, br] = Layout::horizontal([Constraint::Percentage(50), Constraint::Percentage(50)])
            .areas(bot_row);

        self.render_overview_kpi_card(frame, tl, snap);
        self.render_overview_sessions_card(frame, tr, snap);
        self.render_overview_context_card(frame, bl, snap);
        self.render_overview_ports_quotas_card(frame, br, snap);
    }

    fn render_overview_kpi_card(&self, frame: &mut Frame, area: Rect, snap: &TelemetrySnapshot) {
        let block = charts::notched_block("¹kpis & token rate", theme::TEAL);
        let inner = block.inner(area);
        frame.render_widget(block, area);
        if inner.width == 0 || inner.height == 0 {
            return;
        }

        let [summary_area, graph_area] =
            Layout::vertical([Constraint::Length(2), Constraint::Fill(1)]).areas(inner);

        let avg_color = theme::lerp_gradient_pct(snap.context.avg_context_pct);
        let lines = vec![
            Line::from(vec![
                Span::styled(" Total ", theme::muted()),
                Span::styled(
                    charts::format_tokens(snap.context.total_tokens.max(0) as u64),
                    theme::accent(),
                ),
                Span::styled("  Rate ", theme::muted()),
                Span::styled(
                    format!(
                        "{}/min",
                        charts::format_tokens(snap.context.tokens_per_min.max(0.0) as u64)
                    ),
                    Style::default().fg(theme::TEAL),
                ),
            ]),
            Line::from(vec![
                Span::styled(" Avg Ctx ", theme::muted()),
                Span::styled(
                    format!("{:.0}%", snap.context.avg_context_pct),
                    Style::default().fg(avg_color).add_modifier(Modifier::BOLD),
                ),
                Span::styled("  MCP ", theme::muted()),
                Span::styled(snap.mcp_servers.len().to_string(), theme::text()),
                Span::styled("  Projects ", theme::muted()),
                Span::styled(snap.projects.len().to_string(), theme::text()),
            ]),
        ];
        frame.render_widget(Paragraph::new(lines), summary_area);

        if graph_area.height > 0 && graph_area.width > 2 {
            frame.render_widget(
                charts::BrailleAreaGraph {
                    values: &snap.context.rate_history,
                },
                graph_area,
            );
        }
    }

    fn render_overview_sessions_card(
        &mut self,
        frame: &mut Frame,
        area: Rect,
        snap: &TelemetrySnapshot,
    ) {
        let block = charts::notched_block("²top sessions", theme::LAVENDER);
        if snap.sessions.is_empty() {
            frame.render_widget(
                Paragraph::new(" No active sessions.")
                    .style(theme::muted())
                    .block(block),
                area,
            );
            return;
        }

        let header = Row::new(["AI", "Project", "Status", "Ctx", "Tokens", "Cost"])
            .style(theme::accent())
            .bottom_margin(0);

        let rows: Vec<Row<'static>> = snap
            .sessions
            .iter()
            .map(|s| {
                let badge = agent_badge(&s.agent, s.launch_surface);
                let status_text = if s.rate_limited {
                    "rate-lim".to_owned()
                } else {
                    theme::status_label(s.status).to_owned()
                };
                let status_color = if s.rate_limited {
                    theme::RED
                } else {
                    theme::status_color(s.status)
                };
                Row::new([
                    Cell::from(badge).style(Style::default().fg(agent_color(&s.agent))),
                    Cell::from(s.project.clone()).style(theme::text()),
                    Cell::from(status_text).style(Style::default().fg(status_color)),
                    Cell::from(format!("{:.0}%", s.context_pct))
                        .style(Style::default().fg(theme::lerp_gradient_pct(s.context_pct))),
                    Cell::from(charts::format_tokens(s.total_tokens.max(0) as u64))
                        .style(theme::subtext()),
                    Cell::from(format_cost(s.usage.cost_usd, s.usage.cost_priced))
                        .style(Style::default().fg(theme::YELLOW)),
                ])
            })
            .collect();

        let widths = [
            Constraint::Length(5),
            Constraint::Fill(1),
            Constraint::Length(9),
            Constraint::Length(5),
            Constraint::Length(7),
            Constraint::Length(7),
        ];

        let table = Table::new(rows, widths)
            .header(header)
            .block(block)
            .row_highlight_style(theme::selected_row())
            .highlight_symbol("► ");

        frame.render_stateful_widget(table, area, &mut self.table_state);
    }

    fn render_overview_context_card(
        &self,
        frame: &mut Frame,
        area: Rect,
        snap: &TelemetrySnapshot,
    ) {
        let block = charts::notched_block("³context fill", theme::TEAL);
        let inner = block.inner(area);
        frame.render_widget(block, area);
        if inner.width == 0 || inner.height == 0 {
            return;
        }

        let entries = effective_context_entries(snap);
        if entries.is_empty() {
            frame.render_widget(
                Paragraph::new(" No context telemetry.").style(theme::muted()),
                inner,
            );
            return;
        }

        let bar_w = (inner.width as usize).saturating_sub(24).clamp(6, 16);
        let lines: Vec<Line<'static>> = entries
            .iter()
            .take(inner.height as usize)
            .map(|e| context_entry_line(e, bar_w))
            .collect();
        frame.render_widget(Paragraph::new(lines), inner);
    }

    fn render_overview_ports_quotas_card(
        &self,
        frame: &mut Frame,
        area: Rect,
        snap: &TelemetrySnapshot,
    ) {
        let border = if snap.orphan_ports.is_empty() {
            theme::MAUVE
        } else {
            theme::RED
        };
        let block = charts::notched_block("⁴ports & quotas", border);
        let inner = block.inner(area);
        frame.render_widget(block, area);
        if inner.width == 0 || inner.height == 0 {
            return;
        }

        let mut lines: Vec<Line<'static>> = Vec::new();
        if !snap.orphan_ports.is_empty() {
            lines.push(Line::from(vec![
                Span::styled(
                    format!(" ⚠ {} orphan port(s) ", snap.orphan_ports.len()),
                    Style::default().fg(theme::RED).add_modifier(Modifier::BOLD),
                ),
                Span::styled("[X] kill", Style::default().fg(theme::YELLOW)),
            ]));
            for op in snap.orphan_ports.iter().take(2) {
                lines.push(Line::from(vec![
                    Span::styled(format!("  :{}", op.port), Style::default().fg(theme::RED)),
                    Span::styled(
                        format!(" pid {} {} ({})", op.pid, op.command, op.project),
                        theme::subtext(),
                    ),
                ]));
            }
        } else {
            lines.push(Line::from(vec![
                Span::styled(" Ports ", theme::muted()),
                Span::styled(
                    format!("{} live · 0 orphans", snap.ports.len()),
                    Style::default().fg(theme::GREEN),
                ),
            ]));
        }

        let now_unix = current_unix_secs();
        for q in snap.quotas.iter().take(3) {
            let mut spans = vec![Span::styled(
                format!(" {:<7}", q.agent.to_uppercase()),
                Style::default()
                    .fg(agent_color(&q.agent))
                    .add_modifier(Modifier::BOLD),
            )];
            if let Some(primary) = q.primary.as_ref() {
                spans.push(Span::raw(" "));
                spans.extend(charts::remaining_bar_spans(primary.used_pct, 8));
                spans.push(Span::styled(
                    format!(" {:.0}% rem", primary.remaining_pct()),
                    Style::default().fg(theme::lerp_gradient_pct(primary.used_pct)),
                ));
                let cd = format_countdown(primary.resets_at, now_unix);
                if !cd.is_empty() {
                    spans.push(Span::styled(format!(" ({cd})"), theme::muted()));
                }
            } else {
                spans.push(Span::styled(" no window", theme::muted()));
            }
            lines.push(Line::from(spans));
        }

        frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), inner);
    }

    // -----------------------------------------------------------------------
    // Panel 2: Sessions
    // -----------------------------------------------------------------------

    fn render_sessions(&mut self, frame: &mut Frame, area: Rect, snap: &TelemetrySnapshot) {
        let block = charts::notched_block("²sessions", theme::LAVENDER);
        if snap.sessions.is_empty() {
            frame.render_widget(
                Paragraph::new(" No monitored agent sessions.")
                    .style(theme::muted())
                    .block(block),
                area,
            );
            return;
        }

        let header = Row::new([
            "Agent",
            "Status",
            "Space/Win",
            "Model",
            "Ctx",
            "Tokens",
            "Tok/t",
            "Cost",
            "RSS",
            "Ports",
        ])
        .style(theme::accent());

        let rows: Vec<Row<'static>> = snap
            .sessions
            .iter()
            .map(|s| {
                let badge = agent_badge(&s.agent, s.launch_surface);
                let status_text = if s.rate_limited {
                    "RateLimit".to_owned()
                } else {
                    format!(
                        "{} {}",
                        theme::status_glyph(s.status),
                        theme::status_label(s.status)
                    )
                };
                let status_color = if s.rate_limited {
                    theme::RED
                } else {
                    theme::status_color(s.status)
                };
                let space_win = if !s.space.is_empty() && !s.window_id.is_empty() {
                    format!("{}/{}", s.space, s.window_id)
                } else if !s.space.is_empty() {
                    s.space.clone()
                } else {
                    s.project.clone()
                };
                let ports_str = if s.ports.is_empty() {
                    "—".to_owned()
                } else {
                    s.ports
                        .iter()
                        .map(|p| format!(":{}", p.port))
                        .collect::<Vec<_>>()
                        .join(",")
                };
                let avg_t = if s.avg_tokens_per_turn > 0 {
                    s.avg_tokens_per_turn
                } else if s.turn_count > 0 {
                    s.total_tokens / i64::from(s.turn_count)
                } else {
                    0
                };
                Row::new([
                    Cell::from(badge).style(Style::default().fg(agent_color(&s.agent))),
                    Cell::from(status_text).style(Style::default().fg(status_color)),
                    Cell::from(space_win).style(theme::text()),
                    Cell::from(shorten_model(&s.model, s.context_window)).style(theme::subtext()),
                    Cell::from(format!("{:.0}%{}", s.context_pct, s.warning.glyph()))
                        .style(Style::default().fg(theme::lerp_gradient_pct(s.context_pct))),
                    Cell::from(charts::format_tokens(s.total_tokens.max(0) as u64))
                        .style(theme::text()),
                    Cell::from(charts::format_tokens(avg_t.max(0) as u64)).style(theme::subtext()),
                    Cell::from(format_cost(s.usage.cost_usd, s.usage.cost_priced))
                        .style(Style::default().fg(theme::YELLOW)),
                    Cell::from(format_mem_mb(s.mem_kb)).style(theme::subtext()),
                    Cell::from(ports_str).style(Style::default().fg(theme::TEAL)),
                ])
            })
            .collect();

        let widths = [
            Constraint::Length(6),
            Constraint::Length(12),
            Constraint::Fill(1),
            Constraint::Length(12),
            Constraint::Length(6),
            Constraint::Length(7),
            Constraint::Length(7),
            Constraint::Length(7),
            Constraint::Length(7),
            Constraint::Length(10),
        ];

        let table = Table::new(rows, widths)
            .header(header)
            .block(block)
            .row_highlight_style(theme::selected_row())
            .highlight_symbol("► ");

        frame.render_stateful_widget(table, area, &mut self.table_state);
    }

    // -----------------------------------------------------------------------
    // Panel 3: Context
    // -----------------------------------------------------------------------

    fn render_context(&mut self, frame: &mut Frame, area: Rect, snap: &TelemetrySnapshot) {
        let [spark_area, table_area] =
            Layout::vertical([Constraint::Length(3), Constraint::Fill(1)]).areas(area);

        // Top rate sparkline bar
        let spark_block = charts::notched_block("³token rate", theme::TEAL);
        let spark_inner = spark_block.inner(spark_area);
        frame.render_widget(spark_block, spark_area);
        if spark_inner.width > 0 && spark_inner.height > 0 {
            let spark_w = (spark_inner.width as usize).saturating_sub(28).clamp(6, 40);
            let mut spans = vec![
                Span::styled(" Rate ", theme::muted()),
                Span::styled(
                    format!(
                        "{}/min ",
                        charts::format_tokens(snap.context.tokens_per_min.max(0.0) as u64)
                    ),
                    Style::default()
                        .fg(theme::TEAL)
                        .add_modifier(Modifier::BOLD),
                ),
            ];
            spans.extend(charts::braille_sparkline_spans(
                &snap.context.rate_history,
                spark_w,
            ));
            spans.push(Span::styled(
                format!("  avg {:.0}%", snap.context.avg_context_pct),
                Style::default().fg(theme::lerp_gradient_pct(snap.context.avg_context_pct)),
            ));
            frame.render_widget(Paragraph::new(Line::from(spans)), spark_inner);
        }

        let entries = effective_context_entries(snap);
        let block = charts::notched_block("³context occupancy", theme::TEAL);
        if entries.is_empty() {
            frame.render_widget(
                Paragraph::new(" No active sessions with context data.")
                    .style(theme::muted())
                    .block(block),
                table_area,
            );
            return;
        }

        let header = Row::new([
            "Project",
            "Agent",
            "Fill Bar",
            "Fill %",
            "Used / Window",
            "Compactions",
        ])
        .style(theme::accent());

        let bar_w = 14usize;
        let rows: Vec<Row<'static>> = entries
            .iter()
            .map(|e| {
                let warn = effective_warning(e.warning, e.context_pct);
                let pct_color = theme::lerp_gradient_pct(e.context_pct);
                let bar_line = Line::from(charts::meter_bar_spans(e.context_pct, bar_w));
                let used_win = if e.context_window > 0 {
                    format!(
                        "{} / {}",
                        charts::format_tokens(e.context_tokens.max(0) as u64),
                        charts::format_tokens(e.context_window.max(0) as u64)
                    )
                } else {
                    charts::format_tokens(e.context_tokens.max(0) as u64)
                };
                Row::new([
                    Cell::from(e.project.clone()).style(theme::text()),
                    Cell::from(e.agent.clone()).style(Style::default().fg(agent_color(&e.agent))),
                    Cell::from(bar_line),
                    Cell::from(format!("{:3.0}%{}", e.context_pct, warn.glyph())).style(
                        Style::default().fg(pct_color).add_modifier(
                            if warn != ContextFillWarning::None {
                                Modifier::BOLD
                            } else {
                                Modifier::empty()
                            },
                        ),
                    ),
                    Cell::from(used_win).style(theme::subtext()),
                    Cell::from(if e.compaction_count > 0 {
                        format!("C{}", e.compaction_count)
                    } else {
                        "—".to_owned()
                    })
                    .style(theme::muted()),
                ])
            })
            .collect();

        let widths = [
            Constraint::Fill(1),
            Constraint::Length(10),
            Constraint::Length(bar_w as u16 + 1),
            Constraint::Length(7),
            Constraint::Length(16),
            Constraint::Length(11),
        ];

        let table = Table::new(rows, widths)
            .header(header)
            .block(block)
            .row_highlight_style(theme::selected_row())
            .highlight_symbol("► ");

        frame.render_stateful_widget(table, table_area, &mut self.table_state);
    }

    // -----------------------------------------------------------------------
    // Panel 4: Ports (live PortEntry + highlighted OrphanPort section)
    // -----------------------------------------------------------------------

    fn render_ports(&mut self, frame: &mut Frame, area: Rect, snap: &TelemetrySnapshot) {
        let has_orphans = !snap.orphan_ports.is_empty();
        let (live_area, orphan_area) = if has_orphans {
            let [top, bot] =
                Layout::vertical([Constraint::Percentage(55), Constraint::Percentage(45)])
                    .areas(area);
            (top, Some(bot))
        } else {
            (area, None)
        };

        // Live ports table
        let live_block = charts::notched_block("⁴listening ports", theme::MAUVE);
        if snap.ports.is_empty() {
            frame.render_widget(
                Paragraph::new(" No active listening ports.")
                    .style(theme::muted())
                    .block(live_block),
                live_area,
            );
        } else {
            let header = Row::new(["Port", "PID", "Command", "Project", "Session", "Note"])
                .style(theme::accent());
            let rows: Vec<Row<'static>> = snap
                .ports
                .iter()
                .map(|p: &PortEntry| {
                    let port_style = if p.duplicate {
                        Style::default().fg(theme::RED).add_modifier(Modifier::BOLD)
                    } else {
                        Style::default().fg(theme::GREEN)
                    };
                    let note = if p.duplicate { "⚠ duplicate" } else { "live" };
                    Row::new([
                        Cell::from(format!(":{}", p.port)).style(port_style),
                        Cell::from(p.pid.to_string()).style(theme::subtext()),
                        Cell::from(p.command.clone()).style(theme::text()),
                        Cell::from(p.project.clone()).style(theme::accent()),
                        Cell::from(short_id(&p.session_id)).style(theme::subtext()),
                        Cell::from(note).style(if p.duplicate {
                            Style::default().fg(theme::RED)
                        } else {
                            theme::muted()
                        }),
                    ])
                })
                .collect();

            let widths = [
                Constraint::Length(7),
                Constraint::Length(8),
                Constraint::Length(14),
                Constraint::Fill(1),
                Constraint::Length(10),
                Constraint::Length(12),
            ];
            let table = Table::new(rows, widths)
                .header(header)
                .block(live_block)
                .row_highlight_style(theme::selected_row())
                .highlight_symbol("► ");
            frame.render_stateful_widget(table, live_area, &mut self.table_state);
        }

        // Highlighted orphan ports section
        if let Some(o_area) = orphan_area {
            let orphan_block = Block::bordered()
                .border_type(BorderType::Rounded)
                .border_style(Style::default().fg(theme::RED))
                .style(Style::default().bg(theme::BASE).fg(theme::TEXT))
                .title(Line::from(vec![
                    Span::styled(
                        " ⚠ Orphan Ports ",
                        Style::default().fg(theme::RED).add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(
                        " [X] Kill orphan ports ",
                        Style::default()
                            .bg(theme::RED)
                            .fg(theme::CRUST)
                            .add_modifier(Modifier::BOLD),
                    ),
                ]));

            let header = Row::new(["Port", "PID", "Command", "Project", "Old Session"])
                .style(Style::default().fg(theme::RED).add_modifier(Modifier::BOLD));
            let rows: Vec<Row<'static>> = snap
                .orphan_ports
                .iter()
                .map(|op| {
                    Row::new([
                        Cell::from(format!(":{}", op.port))
                            .style(Style::default().fg(theme::RED).add_modifier(Modifier::BOLD)),
                        Cell::from(op.pid.to_string()).style(theme::text()),
                        Cell::from(op.command.clone()).style(theme::text()),
                        Cell::from(op.project.clone()).style(theme::subtext()),
                        Cell::from(short_id(&op.session_id)).style(theme::muted()),
                    ])
                })
                .collect();

            let widths = [
                Constraint::Length(7),
                Constraint::Length(8),
                Constraint::Length(16),
                Constraint::Fill(1),
                Constraint::Length(12),
            ];
            let table = Table::new(rows, widths).header(header).block(orphan_block);
            frame.render_widget(table, o_area);
        }
    }

    // -----------------------------------------------------------------------
    // Panel 5: MCP Servers
    // -----------------------------------------------------------------------

    fn render_mcp(&mut self, frame: &mut Frame, area: Rect, snap: &TelemetrySnapshot) {
        let block = charts::notched_block("⁵mcp servers", theme::MAUVE);
        if snap.mcp_servers.is_empty() {
            frame.render_widget(
                Paragraph::new(" No live MCP servers detected.")
                    .style(theme::muted())
                    .block(block),
                area,
            );
            return;
        }

        let header = Row::new([
            "Agent",
            "Status",
            "Parent / Transport",
            "Profile",
            "Threads",
            "PID",
            "RSS",
        ])
        .style(theme::accent());

        let rows: Vec<Row<'static>> = snap
            .mcp_servers
            .iter()
            .map(|srv: &LiveMCPServer| {
                let (status_lbl, status_col) = if srv.active_threads > 0 {
                    ("● active", theme::GREEN)
                } else {
                    ("○ idle", theme::OVERLAY0)
                };
                let transport = if !srv.parent_cli.is_empty() {
                    srv.parent_cli.clone()
                } else if !srv.command.is_empty() {
                    srv.command.clone()
                } else {
                    "stdio".to_owned()
                };
                Row::new([
                    Cell::from(srv.agent.clone())
                        .style(Style::default().fg(agent_color(&srv.agent))),
                    Cell::from(status_lbl).style(Style::default().fg(status_col)),
                    Cell::from(transport).style(theme::text()),
                    Cell::from(if srv.profile.is_empty() {
                        "default".to_owned()
                    } else {
                        srv.profile.clone()
                    })
                    .style(theme::subtext()),
                    Cell::from(format!("{}/{}", srv.active_threads, srv.total_threads))
                        .style(theme::text()),
                    Cell::from(srv.pid.to_string()).style(theme::subtext()),
                    Cell::from(format_mem_mb(srv.mem_kb)).style(theme::muted()),
                ])
            })
            .collect();

        let widths = [
            Constraint::Length(10),
            Constraint::Length(10),
            Constraint::Fill(1),
            Constraint::Length(12),
            Constraint::Length(9),
            Constraint::Length(8),
            Constraint::Length(8),
        ];

        let table = Table::new(rows, widths)
            .header(header)
            .block(block)
            .row_highlight_style(theme::selected_row())
            .highlight_symbol("► ");

        frame.render_stateful_widget(table, area, &mut self.table_state);
    }

    // -----------------------------------------------------------------------
    // Panel 6: Projects
    // -----------------------------------------------------------------------

    fn render_projects(&mut self, frame: &mut Frame, area: Rect, snap: &TelemetrySnapshot) {
        let block = charts::notched_block("⁶projects", theme::BLUE);
        if snap.projects.is_empty() {
            frame.render_widget(
                Paragraph::new(" No active projects.")
                    .style(theme::muted())
                    .block(block),
                area,
            );
            return;
        }

        let header = Row::new([
            "Project",
            "Sessions",
            "Tokens",
            "Cost",
            "Git Branch",
            "Status",
        ])
        .style(theme::accent());

        let rows: Vec<Row<'static>> = snap
            .projects
            .iter()
            .map(|proj: &ProjectSummary| {
                let (tok_sum, cost_sum) = project_session_totals(&snap.sessions, &proj.name);
                let branch = if proj.has_git && !proj.branch.is_empty() {
                    format!("⎇ {}", proj.branch)
                } else {
                    "no git".to_owned()
                };
                let git_stat = if !proj.has_git {
                    "—".to_owned()
                } else if proj.files_added > 0 || proj.files_modified > 0 {
                    format!("+{} ~{}", proj.files_added, proj.files_modified)
                } else if proj.is_clean {
                    "clean".to_owned()
                } else {
                    "—".to_owned()
                };
                let stat_color = if proj.files_added > 0 || proj.files_modified > 0 {
                    theme::YELLOW
                } else if proj.is_clean {
                    theme::GREEN
                } else {
                    theme::OVERLAY0
                };
                let sess_label = if proj.worktree_count > 1 {
                    format!(
                        "{}/{} (⎇{})",
                        proj.active_count, proj.session_count, proj.worktree_count
                    )
                } else {
                    format!("{}/{}", proj.active_count, proj.session_count)
                };
                Row::new([
                    Cell::from(proj.name.clone()).style(theme::accent()),
                    Cell::from(sess_label).style(theme::text()),
                    Cell::from(charts::format_tokens(tok_sum.max(0) as u64)).style(theme::text()),
                    Cell::from(format_cost(cost_sum, cost_sum > 0.0))
                        .style(Style::default().fg(theme::YELLOW)),
                    Cell::from(branch).style(Style::default().fg(theme::TEAL)),
                    Cell::from(git_stat).style(Style::default().fg(stat_color)),
                ])
            })
            .collect();

        let widths = [
            Constraint::Fill(1),
            Constraint::Length(12),
            Constraint::Length(8),
            Constraint::Length(8),
            Constraint::Length(20),
            Constraint::Length(10),
        ];

        let table = Table::new(rows, widths)
            .header(header)
            .block(block)
            .row_highlight_style(theme::selected_row())
            .highlight_symbol("► ");

        frame.render_stateful_widget(table, area, &mut self.table_state);
    }

    // -----------------------------------------------------------------------
    // Panel 7: Quotas (per-provider utilization gauges + reset countdowns)
    // -----------------------------------------------------------------------

    fn render_quotas(&self, frame: &mut Frame, area: Rect, snap: &TelemetrySnapshot) {
        let block = charts::notched_block("⁷quotas", theme::LAVENDER);
        let inner = block.inner(area);
        frame.render_widget(block, area);
        if inner.width == 0 || inner.height == 0 {
            return;
        }

        if snap.quotas.is_empty() {
            frame.render_widget(
                Paragraph::new(" No provider quota data available.").style(theme::muted()),
                inner,
            );
            return;
        }

        let now_unix = current_unix_secs();
        let card_constraints: Vec<Constraint> = snap
            .quotas
            .iter()
            .map(|_| Constraint::Length(5))
            .chain(std::iter::once(Constraint::Fill(1)))
            .collect();
        let chunks = Layout::vertical(card_constraints).split(inner);

        for (idx, quota) in snap.quotas.iter().enumerate() {
            if idx >= chunks.len().saturating_sub(1) {
                break;
            }
            render_quota_card(
                frame,
                chunks[idx],
                quota,
                idx == self.selected_row,
                now_unix,
            );
        }
    }
}

fn render_quota_card(
    frame: &mut Frame,
    area: Rect,
    quota: &QuotaInfo,
    selected: bool,
    now_unix: i64,
) {
    if area.height < 2 || area.width < 10 {
        return;
    }
    let border_color = if selected {
        theme::LAVENDER
    } else {
        theme::SURFACE1
    };
    let mut title = format!(" {} ", quota.agent.to_uppercase());
    if !quota.plan_type.is_empty() {
        title.push_str(&format!("({}) ", quota.plan_type));
    }
    if quota.estimated {
        title.push_str("~est ");
    }

    let block = Block::bordered()
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(border_color))
        .title(Span::styled(
            title,
            Style::default()
                .fg(agent_color(&quota.agent))
                .add_modifier(Modifier::BOLD),
        ));
    let inner = block.inner(area);
    frame.render_widget(block, area);
    if inner.height == 0 || inner.width == 0 {
        return;
    }

    let [row1, row2] =
        Layout::vertical([Constraint::Length(1), Constraint::Length(1)]).areas(inner);
    if let Some(primary) = quota.primary.as_ref() {
        render_quota_window_gauge(frame, row1, primary, "5h", now_unix);
    } else {
        frame.render_widget(
            Paragraph::new(" No primary window").style(theme::muted()),
            row1,
        );
    }
    if inner.height >= 2
        && let Some(secondary) = quota.secondary.as_ref()
    {
        render_quota_window_gauge(frame, row2, secondary, "7d", now_unix);
    }
}

fn render_quota_window_gauge(
    frame: &mut Frame,
    area: Rect,
    win: &QuotaWindow,
    fallback_label: &str,
    now_unix: i64,
) {
    let lbl = if !win.label.trim().is_empty() {
        win.label.trim()
    } else {
        fallback_label
    };
    let used = win.used_pct.clamp(0.0, 100.0);
    let rem = win.remaining_pct();
    let cd = format_countdown(win.resets_at, now_unix);
    let text = if cd.is_empty() {
        format!("{lbl}: {used:.0}% used ({rem:.0}% rem)")
    } else {
        format!("{lbl}: {used:.0}% used ({rem:.0}% rem) · resets {cd}")
    };
    let gauge = Gauge::default()
        .ratio(used / 100.0)
        .gauge_style(
            Style::default()
                .fg(theme::lerp_gradient_pct(used))
                .bg(theme::SURFACE0),
        )
        .label(Span::styled(text, theme::text()));
    frame.render_widget(gauge, area);
}

fn effective_context_entries(snap: &TelemetrySnapshot) -> Vec<ContextSessionEntry> {
    if !snap.context.sessions.is_empty() {
        return snap.context.sessions.clone();
    }
    snap.sessions
        .iter()
        .map(|s| ContextSessionEntry {
            session_key: s.key.clone(),
            pane_id: s.pane_id.clone(),
            window_id: s.window_id.clone(),
            project: s.project.clone(),
            agent: s.agent.clone(),
            context_tokens: s.context_tokens,
            context_window: s.context_window,
            context_pct: s.context_pct,
            warning: s.warning,
            compaction_count: s.compaction_count,
        })
        .collect()
}

fn context_entry_line(e: &ContextSessionEntry, bar_w: usize) -> Line<'static> {
    let warn = effective_warning(e.warning, e.context_pct);
    let pct_color = theme::lerp_gradient_pct(e.context_pct);
    let mut spans = vec![Span::styled(
        format!(" {:<10} ", truncate_str(&e.project, 10)),
        theme::accent(),
    )];
    spans.extend(charts::meter_bar_spans(e.context_pct, bar_w));
    spans.push(Span::styled(
        format!(" {:3.0}%{}", e.context_pct, warn.glyph()),
        Style::default().fg(pct_color).add_modifier(Modifier::BOLD),
    ));
    Line::from(spans)
}

fn effective_warning(warning: ContextFillWarning, pct: f64) -> ContextFillWarning {
    if warning != ContextFillWarning::None {
        return warning;
    }
    if pct >= 90.0 {
        ContextFillWarning::Crit
    } else if pct >= 75.0 {
        ContextFillWarning::High
    } else {
        ContextFillWarning::None
    }
}

fn project_session_totals(sessions: &[SessionRow], project: &str) -> (i64, f64) {
    let mut tokens = 0i64;
    let mut cost = 0.0f64;
    for s in sessions {
        if s.project == project {
            tokens = tokens.saturating_add(s.total_tokens);
            cost += s.usage.cost_usd;
        }
    }
    (tokens, cost)
}

fn format_mem_mb(kb: i64) -> String {
    if kb <= 0 {
        return "—".to_owned();
    }
    if kb >= 1_048_576 {
        format!("{:.1}GB", kb as f64 / 1_048_576.0)
    } else {
        format!("{}MB", (kb + 512) / 1024)
    }
}

fn format_cost(cost: f64, priced: bool) -> String {
    if !priced && cost <= 0.0 {
        "—".to_owned()
    } else {
        charts::format_usd(cost.max(0.0))
    }
}

fn short_id(id: &str) -> String {
    if id.is_empty() {
        "—".to_owned()
    } else {
        id.chars().take(8).collect()
    }
}

fn truncate_str(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        s.to_owned()
    } else if max_chars <= 1 {
        "…".to_owned()
    } else {
        let mut out: String = s.chars().take(max_chars - 1).collect();
        out.push('…');
        out
    }
}

fn shorten_model(model_name: &str, ctx_window: i64) -> String {
    let trimmed = model_name.trim();
    if trimmed.is_empty() {
        return "—".to_owned();
    }
    let lower = trimmed.to_ascii_lowercase();
    let is_1m = ctx_window >= 1_000_000 || lower.contains("[1m]");
    let mut s = if lower.starts_with("claude-") {
        &trimmed["claude-".len()..]
    } else {
        trimmed
    };
    if s.len() >= 4 && s[s.len() - 4..].eq_ignore_ascii_case("[1m]") {
        s = &s[..s.len() - 4];
    }
    let base = if let Some(pos) = s.find(|c: char| c.is_ascii_digit()) {
        let name = s[..pos].trim_end_matches('-');
        let ver = s[pos..].replace('-', ".");
        format!("{name}{ver}")
    } else {
        s.to_owned()
    };
    if is_1m { format!("{base}[1m]") } else { base }
}

fn agent_badge(agent_id: &str, surface: LaunchSurface) -> String {
    let base = match agent_id.trim().to_ascii_lowercase().as_str() {
        "claude" | "claude-code" => "*CC".to_owned(),
        "codex" => ">CD".to_owned(),
        "opencode" => "#OC".to_owned(),
        "gemini" | "gemini-cli" => "✦GM".to_owned(),
        "cursor" | "cursor-agent" => "▸CR".to_owned(),
        other => {
            let up: String = other.to_ascii_uppercase().chars().take(3).collect();
            if up.is_empty() { "???".to_owned() } else { up }
        }
    };
    format!("{base}{}", surface.short_suffix())
}

fn agent_color(agent_id: &str) -> Color {
    match agent_id.trim().to_ascii_lowercase().as_str() {
        "claude" | "claude-code" => Color::Rgb(0xd9, 0x77, 0x57),
        "codex" => theme::BLUE,
        "opencode" => theme::GREEN,
        "gemini" | "gemini-cli" => theme::MAUVE,
        "cursor" | "cursor-agent" => theme::TEAL,
        _ => theme::OVERLAY0,
    }
}

fn current_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub(crate) fn format_countdown(reset_unix: i64, now_unix: i64) -> String {
    if reset_unix <= now_unix {
        return String::new();
    }
    let diff = reset_unix - now_unix;
    if diff < 60 {
        format!("in {diff}s")
    } else if diff < 3600 {
        format!("in {}m", diff / 60)
    } else if diff < 86_400 {
        format!("in {}h {}m", diff / 3600, (diff % 3600) / 60)
    } else {
        format!("in {}d {}h", diff / 86_400, (diff % 86_400) / 3600)
    }
}

#[cfg(test)]
mod tests {
    use crossterm::event::KeyModifiers;
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;
    use spaces_types::{Status, TelemetryContext, TokenUsage};

    use super::*;

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    fn sample_snapshot() -> TelemetrySnapshot {
        let now = current_unix_secs();
        TelemetrySnapshot {
            context: TelemetryContext {
                tokens_per_min: 2_400.0,
                rate_history: vec![400.0, 900.0, 1_500.0, 2_400.0, 1_800.0],
                total_tokens: 185_000,
                total_cost_usd: 1.42,
                total_mem_kb: 524_288,
                avg_context_pct: 68.0,
                active_sessions: 2,
                sessions: vec![
                    ContextSessionEntry {
                        session_key: "%1".into(),
                        pane_id: "%1".into(),
                        window_id: "@1".into(),
                        project: "spaces".into(),
                        agent: "claude".into(),
                        context_tokens: 165_000,
                        context_window: 200_000,
                        context_pct: 82.5,
                        warning: ContextFillWarning::High,
                        compaction_count: 1,
                    },
                    ContextSessionEntry {
                        session_key: "%2".into(),
                        pane_id: "%2".into(),
                        window_id: "@2".into(),
                        project: "api".into(),
                        agent: "codex".into(),
                        context_tokens: 92_000,
                        context_window: 200_000,
                        context_pct: 46.0,
                        warning: ContextFillWarning::None,
                        compaction_count: 0,
                    },
                ],
            },
            quotas: vec![
                QuotaInfo {
                    agent: "claude".into(),
                    source: "api".into(),
                    plan_type: "max".into(),
                    estimated: false,
                    primary: Some(QuotaWindow {
                        label: "5h".into(),
                        window_minutes: 300,
                        used_pct: 42.0,
                        resets_at: now + 7_200,
                    }),
                    secondary: Some(QuotaWindow {
                        label: "7d".into(),
                        window_minutes: 10_080,
                        used_pct: 65.0,
                        resets_at: now + 172_800,
                    }),
                    updated_at: now,
                },
                QuotaInfo {
                    agent: "codex".into(),
                    source: "local".into(),
                    plan_type: "pro".into(),
                    estimated: true,
                    primary: Some(QuotaWindow {
                        label: "5h".into(),
                        window_minutes: 300,
                        used_pct: 20.0,
                        resets_at: now + 3_600,
                    }),
                    secondary: None,
                    updated_at: now,
                },
            ],
            projects: vec![ProjectSummary {
                name: "spaces".into(),
                repo_root: "/home/dev/spaces".into(),
                cwd: "/home/dev/spaces".into(),
                branch: "feat/tui".into(),
                has_git: true,
                files_added: 3,
                files_modified: 5,
                is_clean: false,
                session_count: 2,
                active_count: 1,
                worktree_count: 2,
            }],
            ports: vec![PortEntry {
                port: 3000,
                pid: 4100,
                command: "node".into(),
                project: "spaces".into(),
                session_id: "sess-123456".into(),
                pane_id: "%1".into(),
                window_id: "@1".into(),
                duplicate: false,
            }],
            orphan_ports: vec![OrphanPort {
                port: 8080,
                pid: 9999,
                command: "python".into(),
                project: "spaces".into(),
                session_id: "old-sess".into(),
            }],
            sessions: vec![
                SessionRow {
                    key: "%1".into(),
                    space: "work".into(),
                    window_id: "@1".into(),
                    window_index: 0,
                    pane_id: "%1".into(),
                    agent: "claude".into(),
                    launch_surface: LaunchSurface::Cli,
                    pid: 1001,
                    project: "spaces".into(),
                    model: "claude-opus-4-6".into(),
                    status: Status::Working,
                    usage: TokenUsage {
                        cost_usd: 1.12,
                        cost_priced: true,
                        ..TokenUsage::default()
                    },
                    total_tokens: 140_000,
                    context_tokens: 165_000,
                    context_window: 200_000,
                    context_pct: 82.5,
                    warning: ContextFillWarning::High,
                    mem_kb: 300_000,
                    turn_count: 8,
                    avg_tokens_per_turn: 17_500,
                    ..SessionRow::default()
                },
                SessionRow {
                    key: "%2".into(),
                    space: "work".into(),
                    window_id: "@2".into(),
                    window_index: 1,
                    pane_id: "%2".into(),
                    agent: "codex".into(),
                    launch_surface: LaunchSurface::Ide,
                    pid: 1002,
                    project: "api".into(),
                    model: "gpt-5".into(),
                    status: Status::NeedsYou,
                    usage: TokenUsage {
                        cost_usd: 0.30,
                        cost_priced: true,
                        ..TokenUsage::default()
                    },
                    total_tokens: 45_000,
                    context_tokens: 92_000,
                    context_window: 200_000,
                    context_pct: 46.0,
                    mem_kb: 224_288,
                    turn_count: 3,
                    avg_tokens_per_turn: 15_000,
                    ..SessionRow::default()
                },
            ],
            mcp_servers: vec![LiveMCPServer {
                agent: "codex".into(),
                pid: 2020,
                parent_cli: "codex".into(),
                profile: "default".into(),
                command: "codex mcp-server".into(),
                mem_kb: 65_536,
                active_threads: 2,
                total_threads: 4,
                ..LiveMCPServer::default()
            }],
            updated_at: now,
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
    fn panel_navigation_and_orphan_kill_keybindings() {
        let mut state = MonitorViewState::new();
        state.set_snapshot(sample_snapshot());

        assert_eq!(state.active_panel, MonitorPanel::Overview);
        assert_eq!(
            state.handle_key(key(KeyCode::Char('4'))),
            MonitorAction::None
        );
        assert_eq!(state.active_panel, MonitorPanel::Ports);

        // Tab cycles forward, BackTab cycles backward
        state.handle_key(key(KeyCode::Tab));
        assert_eq!(state.active_panel, MonitorPanel::Mcp);
        state.handle_key(key(KeyCode::BackTab));
        assert_eq!(state.active_panel, MonitorPanel::Ports);

        // Capital X emits KillOrphanPorts when orphan_ports non-empty
        let action = state.handle_key(key(KeyCode::Char('X')));
        match action {
            MonitorAction::KillOrphanPorts(orphans) => {
                assert_eq!(orphans.len(), 1);
                assert_eq!(orphans[0].port, 8080);
            }
            other => panic!("expected KillOrphanPorts, got {other:?}"),
        }

        // Focus session in Sessions panel
        state.handle_key(key(KeyCode::Char('2')));
        state.handle_key(key(KeyCode::Char('j')));
        assert_eq!(state.selected_row, 1);
        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            MonitorAction::FocusPane {
                session: "work".into(),
                window_id: "@2".into(),
                pane_id: "%2".into(),
            }
        );

        // Focus session in Context panel
        state.handle_key(key(KeyCode::Char('3')));
        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            MonitorAction::FocusPane {
                session: "work".into(),
                window_id: "@1".into(),
                pane_id: "%1".into(),
            }
        );

        // Refresh and close
        assert_eq!(
            state.handle_key(key(KeyCode::Char('r'))),
            MonitorAction::Refresh
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Char('m'))),
            MonitorAction::Close
        );
        assert_eq!(state.handle_key(key(KeyCode::Esc)), MonitorAction::Close);
    }

    #[test]
    fn orphan_kill_noop_when_no_orphans() {
        let mut state = MonitorViewState::new();
        let mut snap = sample_snapshot();
        snap.orphan_ports.clear();
        state.set_snapshot(snap);
        assert_eq!(
            state.handle_key(key(KeyCode::Char('X'))),
            MonitorAction::None
        );
    }

    #[test]
    fn all_seven_panels_render_on_wide_and_narrow_backends() {
        let mut state = MonitorViewState::new();
        state.set_snapshot(sample_snapshot());

        for (w, h) in [(120, 32), (64, 20)] {
            let mut terminal = Terminal::new(TestBackend::new(w, h)).unwrap();
            for panel in MonitorPanel::ALL {
                state.set_panel(panel);
                terminal.draw(|f| state.render(f, f.area())).unwrap();
                let rendered = buffer_text(&terminal);
                assert!(
                    rendered.contains("1:Overview"),
                    "tabs header missing for {panel:?} at {w}x{h}"
                );
                match panel {
                    MonitorPanel::Ports => {
                        assert!(
                            rendered.contains("8080"),
                            "orphan port missing in Ports panel"
                        );
                        assert!(
                            rendered.contains("Kill orphan"),
                            "kill hint missing in Ports panel"
                        );
                    }
                    MonitorPanel::Mcp => {
                        assert!(
                            rendered.contains("codex"),
                            "mcp server missing in Mcp panel"
                        );
                    }
                    MonitorPanel::Projects => {
                        assert!(
                            rendered.contains("feat/tui"),
                            "branch missing in Projects panel"
                        );
                    }
                    MonitorPanel::Quotas => {
                        assert!(
                            rendered.contains("CLAUDE"),
                            "claude quota missing in Quotas panel"
                        );
                    }
                    _ => {}
                }
            }
        }
    }
}
