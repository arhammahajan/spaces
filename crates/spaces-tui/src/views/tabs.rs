use std::collections::{HashMap, HashSet};

use crossterm::event::{KeyCode, KeyEvent};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Paragraph, Wrap};
use spaces_types::{AttentionFilter, Counts, OrphanPort, Pane, Space, Status, Window};

use crate::theme;
use crate::views::monitor::{MonitorAction, MonitorViewState};
use crate::views::spaces::pane_score;
use crate::widgets::{chrome, git_badges};

/// Sort mode for tabs in [`TabsViewState`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum TabSortMode {
    #[default]
    Index,
    Attention,
    Activity,
}

impl TabSortMode {
    pub const fn label(self) -> &'static str {
        match self {
            Self::Index => "index",
            Self::Attention => "attention",
            Self::Activity => "activity",
        }
    }

    pub const fn next(self) -> Self {
        match self {
            Self::Index => Self::Attention,
            Self::Attention => Self::Activity,
            Self::Activity => Self::Index,
        }
    }
}

/// Action emitted by [`TabsViewState::handle_key`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TabsAction {
    None,
    FocusPane {
        session: String,
        window_id: String,
        pane_id: String,
    },
    OpenNewTabModal(String),
    OpenRenameWindowModal {
        window_id: String,
        current_name: String,
    },
    KillWindow(String),
    LaunchAgent {
        session: String,
        cwd: String,
    },
    InspectHook {
        pane_id: String,
    },
    OpenWorktrees,
    CapturePreviews(Vec<String>),
    KillOrphanPorts(Vec<OrphanPort>),
    RefreshTelemetry,
    Back,
    Refresh,
}

/// Interactive state for the borderless split Tabs + Pane Inspector view (and embedded abtop monitor).
#[derive(Debug, Clone, Default)]
pub struct TabsViewState {
    pub space: Option<Space>,
    pub selected_window: usize,
    pub selected_pane: usize,
    pub previews: HashMap<String, String>,
    pub monitor_open: bool,
    pub monitor: MonitorViewState,
    pub search_active: bool,
    pub search_query: String,
    pub search_cursor: usize,
    pub filter: AttentionFilter,
    pub sort: TabSortMode,
    pub inspector_scroll: u16,
    init_selected: bool,
}

#[derive(Debug, Clone)]
struct VisibleWindow<'a> {
    window: &'a Window,
    panes: Vec<&'a Pane>,
    status: Status,
    bg_active: usize,
}

enum CardEntry {
    Spacer,
    Primary(usize),
    Meta(usize),
    Action(usize),
}

impl TabsViewState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_space(&mut self, space: Space) {
        let prev_win_id = self
            .visible_windows()
            .get(self.selected_window)
            .map(|w| w.window.id.clone());
        self.space = Some(space);
        if !self.init_selected {
            self.init_selected = true;
            if self.search_query.trim().is_empty() {
                let wins = self.visible_windows();
                if let Some(pos) = wins.iter().position(|w| w.window.active) {
                    self.selected_window = pos;
                    self.selected_pane = 0;
                    return;
                }
            }
        } else if let Some(prev) = prev_win_id {
            let wins = self.visible_windows();
            if let Some(pos) = wins.iter().position(|w| w.window.id == prev) {
                self.selected_window = pos;
                self.clamp_selection();
                return;
            }
        }
        self.clamp_selection();
    }

    pub fn set_preview(&mut self, pane_id: impl Into<String>, content: impl Into<String>) {
        self.previews.insert(pane_id.into(), content.into());
    }

    fn visible_windows(&self) -> Vec<VisibleWindow<'_>> {
        let Some(space) = self.space.as_ref() else {
            return Vec::new();
        };
        let query = self.search_query.trim().to_ascii_lowercase();
        let tokens: Vec<&str> = query.split_whitespace().collect();

        let mut scored: Vec<(i32, VisibleWindow<'_>)> = Vec::new();
        for win in &space.windows {
            let mut panes: Vec<&Pane> = space
                .panes
                .iter()
                .filter(|p| {
                    if !win.id.is_empty() && !p.window_id.is_empty() {
                        p.window_id == win.id
                    } else {
                        p.window_index as i32 == win.index
                    }
                })
                .collect();
            panes.sort_by_key(|p| (p.pane_index, p.numeric_id));

            let mut counts = Counts::default();
            let mut bg_active = 0usize;
            for p in &panes {
                counts.add(p.status);
                if let Some(h) = &p.hook {
                    let all_bg = h.children.iter().chain(h.background_tasks.iter());
                    for item in all_bg {
                        if item.is_active() {
                            bg_active += 1;
                        }
                    }
                }
            }
            let status = if panes.is_empty() {
                Status::Idle
            } else {
                counts.rollup()
            };

            if self.filter != AttentionFilter::All
                && !self.filter.matches(status)
                && !panes.iter().any(|p| self.filter.matches(p.status))
            {
                continue;
            }

            let score = if tokens.is_empty() {
                0
            } else {
                let Some(s) = window_search_score(win, &panes, &query, &tokens) else {
                    continue;
                };
                s
            };

            scored.push((
                score,
                VisibleWindow {
                    window: win,
                    panes,
                    status,
                    bg_active,
                },
            ));
        }

        if !tokens.is_empty() {
            scored.sort_by_key(|(score, _)| *score);
        } else {
            match self.sort {
                TabSortMode::Index => {
                    scored.sort_by_key(|(_, w)| (w.window.index, w.window.id.clone()));
                }
                TabSortMode::Attention => {
                    scored.sort_by_key(|(_, w)| {
                        (status_priority(w.status), !w.window.active, w.window.index)
                    });
                }
                TabSortMode::Activity => {
                    scored.sort_by_key(|(_, w)| {
                        let min_age = w
                            .panes
                            .iter()
                            .filter(|p| p.age_ms > 0)
                            .map(|p| p.age_ms)
                            .min()
                            .unwrap_or(i64::MAX);
                        (!w.window.active, min_age, w.window.index)
                    });
                }
            }
        }
        scored.into_iter().map(|(_, w)| w).collect()
    }

    pub fn clamp_selection(&mut self) {
        let (win_len, clamped_win, pane_count) = {
            let windows = self.visible_windows();
            if windows.is_empty() {
                (0, 0, 0)
            } else {
                let win_idx = self.selected_window.min(windows.len() - 1);
                (windows.len(), win_idx, windows[win_idx].panes.len())
            }
        };
        if win_len == 0 {
            self.selected_window = 0;
            self.selected_pane = 0;
            return;
        }
        self.selected_window = clamped_win;
        if pane_count == 0 {
            self.selected_pane = 0;
        } else if self.selected_pane >= pane_count {
            self.selected_pane = pane_count - 1;
        }
    }

    fn move_window(&mut self, delta: isize) {
        let len = self.visible_windows().len();
        if len == 0 {
            self.selected_window = 0;
            self.selected_pane = 0;
            return;
        }
        let prev = self.selected_window;
        let next = if delta < 0 {
            self.selected_window.saturating_sub(delta.unsigned_abs())
        } else {
            (self.selected_window + delta as usize).min(len - 1)
        };
        self.selected_window = next;
        if next != prev {
            self.selected_pane = 0;
            self.inspector_scroll = 0;
        }
        self.clamp_selection();
    }

    fn cycle_pane(&mut self, delta: isize) {
        let windows = self.visible_windows();
        let Some(win) = windows.get(self.selected_window) else {
            return;
        };
        let n = win.panes.len();
        if n <= 1 {
            return;
        }
        self.selected_pane = (self.selected_pane as isize + delta).rem_euclid(n as isize) as usize;
        self.inspector_scroll = 0;
    }

    fn cycle_filter(&mut self, reverse: bool) {
        let all = AttentionFilter::all();
        let idx = all.iter().position(|&f| f == self.filter).unwrap_or(0);
        let next = if reverse {
            (idx + all.len() - 1) % all.len()
        } else {
            (idx + 1) % all.len()
        };
        self.filter = all[next];
        self.selected_window = 0;
        self.selected_pane = 0;
        self.clamp_selection();
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> TabsAction {
        if self.monitor_open {
            if key.code == KeyCode::Char('q') {
                self.monitor_open = false;
                return TabsAction::None;
            }
            return match self.monitor.handle_key(key) {
                MonitorAction::None => TabsAction::None,
                MonitorAction::FocusPane {
                    session,
                    window_id,
                    pane_id,
                } => TabsAction::FocusPane {
                    session,
                    window_id,
                    pane_id,
                },
                MonitorAction::KillOrphanPorts(ports) => TabsAction::KillOrphanPorts(ports),
                MonitorAction::Refresh => TabsAction::Refresh,
                MonitorAction::Close => {
                    self.monitor_open = false;
                    TabsAction::None
                }
            };
        }

        if self.search_active {
            return self.handle_search_key(key);
        }

        match key.code {
            KeyCode::Char('j') | KeyCode::Down => {
                self.move_window(1);
                TabsAction::None
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.move_window(-1);
                TabsAction::None
            }
            KeyCode::Char('J') => {
                self.inspector_scroll = self.inspector_scroll.saturating_add(3);
                TabsAction::None
            }
            KeyCode::Char('K') => {
                self.inspector_scroll = self.inspector_scroll.saturating_sub(3);
                TabsAction::None
            }
            KeyCode::Char('h') | KeyCode::Left => {
                self.cycle_pane(-1);
                TabsAction::None
            }
            KeyCode::Char('l') | KeyCode::Right => {
                self.cycle_pane(1);
                TabsAction::None
            }
            KeyCode::Char('/') => {
                self.search_active = true;
                self.search_cursor = self.search_query.chars().count();
                TabsAction::None
            }
            KeyCode::Tab => {
                self.cycle_filter(false);
                TabsAction::None
            }
            KeyCode::BackTab => {
                self.cycle_filter(true);
                TabsAction::None
            }
            KeyCode::Char('s') => {
                self.sort = self.sort.next();
                self.clamp_selection();
                TabsAction::None
            }
            KeyCode::Char('m') => {
                self.monitor_open = !self.monitor_open;
                if self.monitor_open {
                    self.monitor.clamp_selection();
                    return TabsAction::RefreshTelemetry;
                }
                TabsAction::None
            }
            KeyCode::Enter => self.action_focus_selected(),
            KeyCode::Char('n') => self
                .space
                .as_ref()
                .map(|s| TabsAction::OpenNewTabModal(s.name.clone()))
                .unwrap_or(TabsAction::None),
            KeyCode::Char('r') => {
                let windows = self.visible_windows();
                windows
                    .get(self.selected_window)
                    .map(|w| TabsAction::OpenRenameWindowModal {
                        window_id: w.window.id.clone(),
                        current_name: w.window.name.clone(),
                    })
                    .unwrap_or(TabsAction::None)
            }
            KeyCode::Char('x') | KeyCode::Char('d') => {
                let windows = self.visible_windows();
                windows
                    .get(self.selected_window)
                    .map(|w| TabsAction::KillWindow(w.window.id.clone()))
                    .unwrap_or(TabsAction::None)
            }
            KeyCode::Char('a') => self.action_launch_agent(),
            KeyCode::Char('o') | KeyCode::Char('H') | KeyCode::Char(' ') => {
                self.action_inspect_hook()
            }
            KeyCode::Char('W') => TabsAction::OpenWorktrees,
            KeyCode::Char('p') => self.action_capture_previews(),
            KeyCode::Char('R') => TabsAction::Refresh,
            KeyCode::Char(c @ '0'..='9') => {
                let digit = (c as i32) - ('0' as i32);
                let wins = self.visible_windows();
                if let Some(pos) = wins.iter().position(|w| w.window.index == digit) {
                    self.selected_window = pos;
                    self.selected_pane = 0;
                    self.inspector_scroll = 0;
                } else if digit >= 1 && (digit as usize) <= wins.len() {
                    self.selected_window = (digit - 1) as usize;
                    self.selected_pane = 0;
                    self.inspector_scroll = 0;
                }
                TabsAction::None
            }
            KeyCode::Esc => {
                if !self.search_query.is_empty() {
                    self.search_query.clear();
                    self.search_cursor = 0;
                    self.selected_window = 0;
                    self.selected_pane = 0;
                    self.clamp_selection();
                    TabsAction::None
                } else if self.filter != AttentionFilter::All {
                    self.filter = AttentionFilter::All;
                    self.selected_window = 0;
                    self.selected_pane = 0;
                    self.clamp_selection();
                    TabsAction::None
                } else {
                    TabsAction::Back
                }
            }
            KeyCode::Char('q') => TabsAction::Back,
            _ => TabsAction::None,
        }
    }

    fn handle_search_key(&mut self, key: KeyEvent) -> TabsAction {
        match key.code {
            KeyCode::Esc => {
                self.search_query.clear();
                self.search_cursor = 0;
                self.search_active = false;
                self.selected_window = 0;
                self.selected_pane = 0;
                self.clamp_selection();
                TabsAction::None
            }
            KeyCode::Enter => {
                self.search_active = false;
                self.clamp_selection();
                TabsAction::None
            }
            KeyCode::Up => {
                self.move_window(-1);
                TabsAction::None
            }
            KeyCode::Down => {
                self.move_window(1);
                TabsAction::None
            }
            _ => {
                let mut input = chrome::TextInput {
                    value: self.search_query.clone(),
                    cursor: self.search_cursor.min(self.search_query.chars().count()),
                };
                if input.handle_key(key) {
                    self.search_query = input.value;
                    self.search_cursor = input.cursor;
                    self.selected_window = 0;
                    self.selected_pane = 0;
                    self.clamp_selection();
                }
                TabsAction::None
            }
        }
    }

    fn action_focus_selected(&self) -> TabsAction {
        let Some(space) = self.space.as_ref() else {
            return TabsAction::None;
        };
        let windows = self.visible_windows();
        let Some(win) = windows.get(self.selected_window) else {
            return TabsAction::None;
        };
        let pane_id = win
            .panes
            .get(self.selected_pane)
            .or_else(|| win.panes.first())
            .map(|p| p.id.clone())
            .unwrap_or_default();
        TabsAction::FocusPane {
            session: space.name.clone(),
            window_id: win.window.id.clone(),
            pane_id,
        }
    }

    fn action_launch_agent(&self) -> TabsAction {
        let Some(space) = self.space.as_ref() else {
            return TabsAction::None;
        };
        let windows = self.visible_windows();
        let cwd = windows
            .get(self.selected_window)
            .and_then(|w| {
                w.panes
                    .get(self.selected_pane)
                    .or_else(|| w.panes.first())
                    .map(|p| p.cwd.as_str())
                    .filter(|c| !c.is_empty())
                    .or_else(|| {
                        (!w.window.worktree_path.is_empty())
                            .then_some(w.window.worktree_path.as_str())
                    })
            })
            .unwrap_or(space.cwd.as_str())
            .to_owned();
        TabsAction::LaunchAgent {
            session: space.name.clone(),
            cwd,
        }
    }

    fn action_inspect_hook(&self) -> TabsAction {
        let windows = self.visible_windows();
        let Some(win) = windows.get(self.selected_window) else {
            return TabsAction::None;
        };
        win.panes
            .get(self.selected_pane)
            .or_else(|| win.panes.first())
            .map(|p| TabsAction::InspectHook {
                pane_id: p.id.clone(),
            })
            .unwrap_or(TabsAction::None)
    }

    fn action_capture_previews(&self) -> TabsAction {
        let windows = self.visible_windows();
        let mut ids: Vec<String> = windows
            .get(self.selected_window)
            .map(|w| w.panes.iter().map(|p| p.id.clone()).collect())
            .unwrap_or_default();
        if ids.is_empty()
            && let Some(space) = self.space.as_ref()
        {
            ids = space.panes.iter().map(|p| p.id.clone()).collect();
        }
        if ids.is_empty() {
            TabsAction::None
        } else {
            TabsAction::CapturePreviews(ids)
        }
    }

    pub fn render(&mut self, frame: &mut Frame, area: Rect) {
        if area.width == 0 || area.height == 0 {
            return;
        }
        chrome::fill_base(frame, area);
        self.clamp_selection();

        if self.monitor_open {
            let footer_h = if area.width < 120 { 0 } else { 1 };
            let [header_area, body_area, footer_area] = Layout::vertical([
                Constraint::Length(1),
                Constraint::Fill(1),
                Constraint::Length(footer_h),
            ])
            .areas(area);
            self.render_header(frame, header_area);
            if body_area.width >= 120 {
                let [left, div, right] = Layout::horizontal([
                    Constraint::Percentage(32),
                    Constraint::Length(1),
                    Constraint::Fill(1),
                ])
                .areas(body_area);
                self.render_tabs_list(frame, left);
                render_v_divider(frame, div);
                self.monitor.render(frame, right);
            } else {
                self.monitor.render(frame, body_area);
            }
            if footer_h > 0 {
                self.render_footer(frame, footer_area);
            }
            return;
        }

        let show_dividers = area.height >= 12;
        let split = area.width >= 90;
        let detail_h: u16 = if !split {
            if area.height >= 16 {
                2
            } else if area.height >= 12 {
                1
            } else {
                0
            }
        } else {
            0
        };

        let mut constraints = vec![
            Constraint::Length(1), // header
            Constraint::Length(1), // search bar (always visible like Go)
        ];
        if show_dividers {
            constraints.push(Constraint::Length(1)); // top rule
        }
        constraints.push(Constraint::Fill(1)); // body
        if show_dividers {
            constraints.push(Constraint::Length(1)); // bottom rule
        }
        if detail_h > 0 {
            constraints.push(Constraint::Length(detail_h));
        }
        constraints.push(Constraint::Length(1)); // hints

        let chunks = Layout::vertical(constraints).split(area);
        let mut ci = 0;
        let header_area = chunks[ci];
        ci += 1;
        let search_area = chunks[ci];
        ci += 1;
        if show_dividers {
            chrome::render_rule(frame, chunks[ci]);
            ci += 1;
        }
        let body_area = chunks[ci];
        ci += 1;
        if show_dividers {
            chrome::render_rule(frame, chunks[ci]);
            ci += 1;
        }
        let detail_area = if detail_h > 0 {
            let d = chunks[ci];
            ci += 1;
            Some(d)
        } else {
            None
        };
        let footer_area = chunks[ci];

        self.render_header(frame, header_area);
        self.render_search(frame, search_area);

        if split {
            let left_w = ((body_area.width as usize * 42) / 100).clamp(36, 58) as u16;
            let [left, div, right] = Layout::horizontal([
                Constraint::Length(left_w),
                Constraint::Length(1),
                Constraint::Fill(1),
            ])
            .areas(body_area);
            self.render_tabs_list(frame, left);
            render_v_divider(frame, div);
            self.render_inspector(frame, right);
        } else {
            self.render_tabs_list(frame, body_area);
        }

        if let Some(da) = detail_area {
            let lines = self.build_narrow_detail_lines();
            chrome::render_detail_lines(frame, da, lines);
        }
        self.render_footer(frame, footer_area);
    }

    fn render_header(&self, frame: &mut Frame, area: Rect) {
        let mut counts = Counts::default();
        let mut wt_seen: HashSet<&str> = HashSet::new();
        let (title, win_count, pane_count) = match self.space.as_ref() {
            Some(sp) => {
                for w in &sp.windows {
                    if !w.worktree_path.trim().is_empty() {
                        wt_seen.insert(w.worktree_path.trim());
                    }
                }
                for p in &sp.panes {
                    counts.add(p.status);
                    if let Some(g) = &p.git
                        && g.is_worktree
                        && !g.repo_root.trim().is_empty()
                    {
                        wt_seen.insert(g.repo_root.trim());
                    }
                }
                (
                    format!("Tabs · {}", sp.name),
                    sp.windows.len(),
                    sp.panes.len(),
                )
            }
            None => ("Tabs".to_owned(), 0, 0),
        };

        let tab_noun = if win_count == 1 { "tab" } else { "tabs" };
        let pane_noun = if pane_count == 1 { "pane" } else { "panes" };
        let summary = if pane_count > 0 && pane_count != win_count {
            format!("   {win_count} {tab_noun} · {pane_count} {pane_noun}")
        } else {
            format!("   {win_count} {tab_noun}")
        };

        let mut left = vec![
            Span::styled(
                format!(" {title}"),
                Style::default()
                    .fg(theme::TEXT)
                    .bg(theme::MANTLE)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                summary,
                Style::default().fg(theme::SUBTEXT0).bg(theme::MANTLE),
            ),
        ];

        if !wt_seen.is_empty() {
            let noun = if wt_seen.len() == 1 { "wt" } else { "wts" };
            left.push(Span::styled(
                " · ",
                Style::default().fg(theme::SURFACE1).bg(theme::MANTLE),
            ));
            left.push(Span::styled(
                format!("⎇ {} {noun}", wt_seen.len()),
                Style::default().fg(theme::MAUVE).bg(theme::MANTLE),
            ));
        }
        if counts.needs > 0 {
            left.push(Span::styled(
                " · ",
                Style::default().fg(theme::SURFACE1).bg(theme::MANTLE),
            ));
            left.push(Span::styled(
                format!("● {} needs you", counts.needs),
                Style::default()
                    .fg(theme::BLUE)
                    .bg(theme::MANTLE)
                    .add_modifier(Modifier::BOLD),
            ));
        }
        if counts.failed > 0 {
            left.push(Span::styled(
                " · ",
                Style::default().fg(theme::SURFACE1).bg(theme::MANTLE),
            ));
            left.push(Span::styled(
                format!("✗ {} failed", counts.failed),
                Style::default()
                    .fg(theme::RED)
                    .bg(theme::MANTLE)
                    .add_modifier(Modifier::BOLD),
            ));
        }
        if counts.working > 0 {
            left.push(Span::styled(
                " · ",
                Style::default().fg(theme::SURFACE1).bg(theme::MANTLE),
            ));
            left.push(Span::styled(
                format!("◐ {} working", counts.working),
                Style::default().fg(theme::YELLOW).bg(theme::MANTLE),
            ));
        }
        if counts.done > 0 {
            left.push(Span::styled(
                " · ",
                Style::default().fg(theme::SURFACE1).bg(theme::MANTLE),
            ));
            left.push(Span::styled(
                format!("✓ {} done", counts.done),
                Style::default().fg(theme::GREEN).bg(theme::MANTLE),
            ));
        }

        let mut right = Vec::new();
        if self.monitor_open {
            right.push(Span::styled("[m] Monitor", theme::active_pill()));
        } else {
            for (i, &f) in AttentionFilter::all().iter().enumerate() {
                if i > 0 {
                    right.push(Span::styled(" ", Style::default().bg(theme::MANTLE)));
                }
                if f == self.filter {
                    right.push(Span::styled(
                        format!("[{}]", f.label()),
                        theme::active_pill(),
                    ));
                } else {
                    right.push(Span::styled(f.label(), theme::inactive_pill()));
                }
            }
        }
        right.push(Span::styled(" ", Style::default().bg(theme::MANTLE)));

        chrome::render_header_bar(frame, area, left, right);
    }

    fn render_search(&self, frame: &mut Frame, area: Rect) {
        let input = chrome::TextInput {
            value: self.search_query.clone(),
            cursor: self.search_cursor.min(self.search_query.chars().count()),
        };
        let count = self.visible_windows().len();
        let mut right_parts = Vec::new();
        if !self.search_query.trim().is_empty() || self.filter != AttentionFilter::All {
            let noun = if count == 1 { "tab" } else { "tabs" };
            right_parts.push(format!("{count} {noun}"));
        }
        right_parts.push(format!("sort:{}", self.sort.label()));
        chrome::render_search_bar(
            frame,
            area,
            &input,
            self.search_active,
            "Filter tabs by index, name, agent, title, cmd, branch, worktree, path…",
            vec![Span::styled(
                format!("{} ", right_parts.join(" · ")),
                theme::muted(),
            )],
        );
    }

    fn render_footer(&self, frame: &mut Frame, area: Rect) {
        let hints: &[(&str, &str)] = if self.search_active {
            &[
                ("type", "filter"),
                ("↑↓", "select"),
                ("Enter", "apply"),
                ("Esc", "done"),
            ]
        } else if self.monitor_open {
            &[
                ("1-7", "panel"),
                ("Tab", "cycle"),
                ("Enter", "focus"),
                ("m/Esc", "close monitor"),
            ]
        } else {
            &[
                ("↑↓", "tab"),
                ("←→", "pane"),
                ("J/K", "scroll"),
                ("Enter", "focus"),
                ("m", "monitor"),
                ("/", "filter"),
                ("s", "sort"),
                ("n", "new"),
                ("r", "rename"),
                ("x", "close"),
                ("a", "agent"),
                ("H", "hooks"),
                ("p", "preview"),
                ("Esc", "close"),
            ]
        };
        chrome::render_hints_bar(frame, area, hints);
    }

    fn render_tabs_list(&self, frame: &mut Frame, area: Rect) {
        let width = area.width as usize;
        let height = area.height as usize;
        if width == 0 || height == 0 {
            return;
        }

        let windows = self.visible_windows();
        if windows.is_empty() {
            let msg = if self.space.is_none() {
                "  No active space loaded."
            } else if !self.search_query.is_empty() || self.filter != AttentionFilter::All {
                "  No tabs match this filter."
            } else {
                "  No open tabs in this workspace."
            };
            frame.render_widget(
                Paragraph::new(Span::styled(msg, theme::muted()))
                    .style(Style::default().bg(theme::BASE)),
                area,
            );
            return;
        }

        let mut entries: Vec<CardEntry> = Vec::with_capacity(windows.len() * 4);
        for (i, w) in windows.iter().enumerate() {
            if i > 0 {
                entries.push(CardEntry::Spacer);
            }
            entries.push(CardEntry::Primary(i));
            entries.push(CardEntry::Meta(i));
            if !tab_action_line(w).is_empty() {
                entries.push(CardEntry::Action(i));
            }
        }

        let sel_entry = entries
            .iter()
            .position(|e| matches!(e, CardEntry::Primary(i) if *i == self.selected_window))
            .unwrap_or(0);
        let start = chrome::window_start(sel_entry, entries.len(), height);

        let mut lines: Vec<Line<'static>> = Vec::with_capacity(height);
        for i in 0..height {
            let Some(entry) = entries.get(start + i) else {
                lines.push(Line::default().style(Style::default().bg(theme::BASE)));
                continue;
            };
            let line = match entry {
                CardEntry::Spacer => Line::default().style(Style::default().bg(theme::BASE)),
                CardEntry::Primary(idx) => self.render_tab_card_primary(
                    &windows[*idx],
                    *idx == self.selected_window,
                    width,
                ),
                CardEntry::Meta(idx) => {
                    self.render_tab_card_meta(&windows[*idx], *idx == self.selected_window, width)
                }
                CardEntry::Action(idx) => {
                    render_tab_card_action(&windows[*idx], *idx == self.selected_window, width)
                }
            };
            lines.push(line);
        }

        frame.render_widget(
            Paragraph::new(lines).style(Style::default().bg(theme::BASE)),
            area,
        );
    }

    fn render_tab_card_primary(
        &self,
        w: &VisibleWindow<'_>,
        selected: bool,
        width: usize,
    ) -> Line<'static> {
        let primary = w
            .panes
            .get(if selected { self.selected_pane } else { 0 })
            .copied()
            .or_else(|| w.panes.first().copied());

        let idx_fg = if w.window.active {
            theme::LAVENDER
        } else {
            theme::OVERLAY0
        };
        let mut idx_st = Style::default().fg(idx_fg);
        if w.window.active || selected {
            idx_st = idx_st.add_modifier(Modifier::BOLD);
        }
        let marker = if w.window.active {
            Span::styled(
                "*",
                Style::default()
                    .fg(theme::LAVENDER)
                    .add_modifier(Modifier::BOLD),
            )
        } else if w.window.last {
            Span::styled("-", Style::default().fg(theme::OVERLAY0))
        } else {
            Span::raw(" ")
        };

        let title = tab_primary_title(w.window, primary);
        let title_fg = if !selected && w.status == Status::Idle && !w.window.active {
            theme::SUBTEXT0
        } else {
            theme::TEXT
        };
        let mut title_st = Style::default().fg(title_fg);
        if selected || w.window.active || w.status.is_attention() {
            title_st = title_st.add_modifier(Modifier::BOLD);
        }

        let mut left = vec![
            Span::styled(format!("{}:", w.window.index), idx_st),
            marker,
            Span::raw(" "),
            Span::styled(
                w.status.icon(),
                Style::default()
                    .fg(theme::status_color(w.status))
                    .add_modifier(if w.status != Status::Idle {
                        Modifier::BOLD
                    } else {
                        Modifier::empty()
                    }),
            ),
            Span::raw(" "),
            Span::styled(title, title_st),
        ];

        let flags = tab_inline_flags(w.window);
        if !flags.is_empty() {
            left.push(Span::raw(" "));
            left.push(Span::styled(flags, Style::default().fg(theme::MAUVE)));
        }

        let mut right = Vec::new();
        if w.panes.len() > 1 {
            right.push(Span::styled(
                format!("{}p ", w.panes.len()),
                Style::default().fg(theme::OVERLAY0),
            ));
        }
        if width >= 44 {
            let lbl = if w.status == Status::NeedsYou && width < 52 {
                "needs"
            } else {
                w.status.label()
            };
            let mut st = Style::default().fg(theme::status_color(w.status));
            if w.status.is_attention() {
                st = st.add_modifier(Modifier::BOLD);
            }
            right.push(Span::styled(lbl, st));
        }
        if let Some(p) = primary
            && p.age_ms > 0
        {
            right.push(Span::styled(
                format!(" {}", chrome::format_age_ms(p.age_ms)),
                Style::default().fg(theme::OVERLAY0),
            ));
        }

        chrome::compose_split_row(left, right, selected, theme::BASE, width)
    }

    fn render_tab_card_meta(
        &self,
        w: &VisibleWindow<'_>,
        selected: bool,
        width: usize,
    ) -> Line<'static> {
        let primary = w
            .panes
            .get(if selected { self.selected_pane } else { 0 })
            .copied()
            .or_else(|| w.panes.first().copied());

        let mut groups: Vec<Vec<Span<'static>>> = Vec::new();
        if let Some(p) = primary {
            let app_lbl = format_app_profile(&p.app, &p.profile);
            if !app_lbl.is_empty() {
                groups.push(vec![Span::styled(
                    app_lbl,
                    Style::default().fg(theme::TEAL),
                )]);
            } else if !p.command.trim().is_empty() {
                groups.push(vec![Span::styled(
                    p.command.trim().to_owned(),
                    Style::default().fg(theme::SUBTEXT0),
                )]);
            }
        }
        if w.bg_active > 0 {
            groups.push(vec![Span::styled(
                format!("+{} bg", w.bg_active),
                Style::default()
                    .fg(theme::BLUE)
                    .add_modifier(Modifier::BOLD),
            )]);
        }
        if let Some(git) = primary
            .and_then(|p| p.git.as_ref())
            .or_else(|| self.space.as_ref().and_then(|s| s.git.as_ref()))
        {
            let badges = git_badges::git_badge_spans(git);
            if !badges.is_empty() {
                groups.push(badges);
            }
        }
        let cwd = primary
            .map(|p| p.cwd.as_str())
            .filter(|c| !c.is_empty())
            .or_else(|| {
                (!w.window.worktree_path.is_empty()).then_some(w.window.worktree_path.as_str())
            })
            .unwrap_or_default();
        if !cwd.is_empty() && width >= 44 {
            groups.push(vec![Span::styled(
                chrome::truncate_str(&chrome::shorten_path(cwd), 24),
                Style::default().fg(theme::OVERLAY0),
            )]);
        }

        let row_bg = if selected {
            theme::SURFACE0
        } else {
            theme::BASE
        };
        let mut left = vec![Span::raw("     ")];
        left.extend(chrome::join_span_groups(groups, row_bg));
        chrome::compose_split_row(left, Vec::new(), selected, theme::BASE, width)
    }

    fn render_inspector(&self, frame: &mut Frame, area: Rect) {
        if area.width == 0 || area.height == 0 {
            return;
        }
        let windows = self.visible_windows();
        let Some(win) = windows.get(self.selected_window) else {
            frame.render_widget(
                Paragraph::new(Span::styled(
                    "  Select a tab to inspect pane metadata, hooks, and preview.",
                    theme::muted(),
                ))
                .style(Style::default().bg(theme::BASE)),
                area,
            );
            return;
        };

        let pane = win
            .panes
            .get(self.selected_pane)
            .copied()
            .or_else(|| win.panes.first().copied());

        let Some(pane) = pane else {
            frame.render_widget(
                Paragraph::new(Span::styled("  Window has no panes.", theme::muted()))
                    .style(Style::default().bg(theme::BASE)),
                area,
            );
            return;
        };

        let inner_w = area.width as usize;
        let mut lines: Vec<Line<'static>> = Vec::new();

        // Borderless inspector header line
        let title = tab_primary_title(win.window, Some(pane));
        lines.push(Line::from(vec![
            Span::raw(" "),
            Span::styled(
                format!("{}:{}", win.window.index, win.window.name),
                Style::default()
                    .fg(theme::LAVENDER)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                format!("  ({})  ", pane.id),
                Style::default().fg(theme::OVERLAY0),
            ),
            Span::styled(
                format!("{} {}", pane.status.icon(), pane.status.label()),
                Style::default()
                    .fg(theme::status_color(pane.status))
                    .add_modifier(Modifier::BOLD),
            ),
        ]));

        // Multi-pane selector strip
        if win.panes.len() > 1 {
            let mut pills = vec![Span::styled(
                " Panes  ",
                Style::default().fg(theme::OVERLAY0),
            )];
            for (idx, p) in win.panes.iter().enumerate() {
                if idx > 0 {
                    pills.push(Span::raw(" "));
                }
                let style = if idx == self.selected_pane {
                    theme::active_tab_pill()
                } else {
                    Style::default().fg(theme::SUBTEXT0).bg(theme::MANTLE)
                };
                let label = if !p.app.is_empty() {
                    &p.app
                } else {
                    &p.command
                };
                pills.push(Span::styled(format!(" {} {} ", p.id, label), style));
            }
            lines.push(Line::from(pills));
        }

        // Hairline separator
        lines.push(Line::from(Span::styled(
            format!(" {}", "─".repeat(inner_w.saturating_sub(2))),
            Style::default().fg(theme::SURFACE0),
        )));

        // Metadata rows
        let app_lbl = format_app_profile(&pane.app, &pane.profile);
        let mut meta_spans = vec![
            Span::styled(" App    ", Style::default().fg(theme::OVERLAY0)),
            Span::styled(
                if app_lbl.is_empty() {
                    pane.command.clone()
                } else {
                    app_lbl
                },
                Style::default()
                    .fg(theme::TEAL)
                    .add_modifier(Modifier::BOLD),
            ),
        ];
        if pane.pid > 0 {
            meta_spans.push(Span::styled(
                format!("  pid {}  {}×{}", pane.pid, pane.width, pane.height),
                Style::default().fg(theme::OVERLAY0),
            ));
        }
        lines.push(Line::from(meta_spans));

        if !title.is_empty() {
            lines.push(Line::from(vec![
                Span::styled(" Title  ", Style::default().fg(theme::OVERLAY0)),
                Span::styled(title, Style::default().fg(theme::TEXT)),
            ]));
        }

        if !pane.cwd.is_empty() {
            lines.push(Line::from(vec![
                Span::styled(" Path   ", Style::default().fg(theme::OVERLAY0)),
                Span::styled(
                    chrome::shorten_path(&pane.cwd),
                    Style::default().fg(theme::SUBTEXT0),
                ),
            ]));
        }

        if let Some(git) = pane
            .git
            .as_ref()
            .or_else(|| self.space.as_ref().and_then(|s| s.git.as_ref()))
        {
            let mut git_line = vec![Span::styled(
                " Git    ",
                Style::default().fg(theme::OVERLAY0),
            )];
            git_line.extend(git_badges::git_badge_spans(git));
            lines.push(Line::from(git_line));
        }

        // Hook & background work section
        if let Some(hook) = pane.hook.as_ref() {
            lines.push(Line::from(""));
            let mut hdr_spans = vec![Span::styled(
                " HOOK",
                Style::default()
                    .fg(theme::LAVENDER)
                    .add_modifier(Modifier::BOLD),
            )];
            if !hook.state.is_empty() {
                hdr_spans.push(Span::styled(
                    format!(" · {}", hook.state),
                    Style::default().fg(theme::YELLOW),
                ));
            }
            if !hook.model.is_empty() {
                hdr_spans.push(Span::styled(
                    format!(" · {}", hook.model),
                    Style::default().fg(theme::SUBTEXT0),
                ));
            }
            lines.push(chrome::section_rule_line(hdr_spans, inner_w));

            if !hook.waiting_on.is_empty() {
                lines.push(Line::from(vec![
                    Span::styled("  Waiting  ", Style::default().fg(theme::BLUE)),
                    Span::styled(hook.waiting_on.clone(), Style::default().fg(theme::TEXT)),
                ]));
            }
            if !hook.text.is_empty() {
                lines.push(Line::from(vec![
                    Span::raw("  "),
                    Span::styled(hook.text.clone(), Style::default().fg(theme::SUBTEXT0)),
                ]));
            }

            let all_children: Vec<_> = hook
                .children
                .iter()
                .chain(hook.background_tasks.iter())
                .collect();
            if !all_children.is_empty() {
                lines.push(Line::from(Span::styled(
                    format!("  Background ({}):", all_children.len()),
                    Style::default().fg(theme::BLUE),
                )));
                for child in all_children.iter().take(6) {
                    let (marker, color) = if child.is_active() {
                        ("◐", theme::YELLOW)
                    } else {
                        ("✓", theme::GREEN)
                    };
                    lines.push(Line::from(vec![
                        Span::styled(format!("   {marker} "), Style::default().fg(color)),
                        Span::styled(
                            format!("{} ", child.effective_role()),
                            Style::default().fg(theme::MAUVE),
                        ),
                        Span::styled(child.text.clone(), Style::default().fg(theme::SUBTEXT0)),
                    ]));
                }
            }
        }

        // Terminal preview snippet (ANSI-stripped)
        lines.push(Line::from(""));
        lines.push(chrome::section_rule_line(
            vec![
                Span::styled(
                    " PREVIEW",
                    Style::default()
                        .fg(theme::OVERLAY0)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled("  [p] capture", Style::default().fg(theme::SURFACE1)),
            ],
            inner_w,
        ));

        if let Some(raw_preview) = self.previews.get(&pane.id) {
            let cleaned = strip_ansi(raw_preview);
            let preview_lines: Vec<&str> = cleaned.lines().collect();
            let max_lines = area.height.saturating_sub(lines.len() as u16).max(4) as usize;
            let start = preview_lines.len().saturating_sub(max_lines);
            for pl in &preview_lines[start..] {
                lines.push(Line::from(Span::styled(
                    format!(" {pl}"),
                    Style::default().fg(theme::SUBTEXT0),
                )));
            }
        } else {
            lines.push(Line::from(Span::styled(
                " No preview captured yet. Press p to capture.",
                Style::default().fg(theme::OVERLAY0),
            )));
        }

        frame.render_widget(
            Paragraph::new(lines)
                .style(Style::default().bg(theme::BASE))
                .wrap(Wrap { trim: false })
                .scroll((self.inspector_scroll, 0)),
            area,
        );
    }

    fn build_narrow_detail_lines(&self) -> Vec<Vec<Span<'static>>> {
        let windows = self.visible_windows();
        let Some(win) = windows.get(self.selected_window) else {
            return vec![vec![Span::styled(
                "No tabs available.",
                Style::default().fg(theme::OVERLAY0),
            )]];
        };
        let sep = Span::styled(" · ", Style::default().fg(theme::SURFACE1));
        let pane = win
            .panes
            .get(self.selected_pane)
            .copied()
            .or_else(|| win.panes.first().copied());
        let mut l1 = vec![Span::styled(
            format!("{}: {}", win.window.index, win.window.name),
            Style::default()
                .fg(theme::LAVENDER)
                .add_modifier(Modifier::BOLD),
        )];
        if let Some(p) = pane {
            if !p.cwd.is_empty() {
                l1.push(sep.clone());
                l1.push(Span::styled(
                    chrome::shorten_path(&p.cwd),
                    Style::default().fg(theme::SUBTEXT0),
                ));
            }
            let l2 = vec![Span::styled(
                format!(
                    "{} {} · {} panes · Enter focus · n new · r rename · x close",
                    p.status.icon(),
                    p.status.label(),
                    win.panes.len()
                ),
                Style::default().fg(theme::OVERLAY0),
            )];
            return vec![l1, l2];
        }
        vec![l1]
    }
}

fn render_v_divider(frame: &mut Frame, area: Rect) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    let lines: Vec<Line<'static>> = (0..area.height)
        .map(|_| {
            Line::from(Span::styled(
                "│",
                Style::default().fg(theme::SURFACE0).bg(theme::BASE),
            ))
        })
        .collect();
    frame.render_widget(Paragraph::new(lines), area);
}

fn render_tab_card_action(w: &VisibleWindow<'_>, selected: bool, width: usize) -> Line<'static> {
    let text = tab_action_line(w);
    let color: Color = match w.status {
        Status::NeedsYou => theme::BLUE,
        Status::Failed => theme::RED,
        _ => theme::SUBTEXT0,
    };
    let left = vec![
        Span::raw("     "),
        Span::styled("↳ ", Style::default().fg(theme::SURFACE1)),
        Span::styled(
            text,
            Style::default()
                .fg(color)
                .add_modifier(if w.status.is_attention() {
                    Modifier::BOLD
                } else {
                    Modifier::empty()
                }),
        ),
    ];
    chrome::compose_split_row(left, Vec::new(), selected, theme::BASE, width)
}

fn tab_action_line(w: &VisibleWindow<'_>) -> String {
    let Some(p) = w.panes.first().copied() else {
        return String::new();
    };
    if let Some(h) = &p.hook {
        if !h.waiting_on.trim().is_empty() {
            return h.waiting_on.trim().to_owned();
        }
        if !h.text.trim().is_empty() {
            return h.text.trim().to_owned();
        }
    }
    if !p.text.trim().is_empty() {
        return p.text.trim().to_owned();
    }
    if !p.foreground_cmd.trim().is_empty()
        && !p.foreground_cmd.trim().eq_ignore_ascii_case(&p.app)
        && !p.foreground_cmd.trim().eq_ignore_ascii_case(&w.window.name)
    {
        return p.foreground_cmd.trim().to_owned();
    }
    String::new()
}

fn status_priority(s: Status) -> u8 {
    match s {
        Status::NeedsYou => 0,
        Status::Failed => 1,
        Status::Working => 2,
        Status::Done => 3,
        Status::Quiet => 4,
        Status::NewOutput => 5,
        Status::Idle => 6,
    }
}

fn format_app_profile(app: &str, profile: &str) -> String {
    let a = app.trim();
    let p = profile.trim();
    if a.is_empty() {
        String::new()
    } else if p.is_empty() || p.eq_ignore_ascii_case("default") {
        a.to_owned()
    } else {
        format!("{a} — {p}")
    }
}

fn primary_conversation_title(pane: &Pane) -> String {
    if !pane.conversation_title.trim().is_empty() {
        pane.conversation_title.trim().to_owned()
    } else if let Some(hook) = pane.hook.as_ref()
        && !hook.title.trim().is_empty()
    {
        hook.title.trim().to_owned()
    } else if !pane.title.trim().is_empty() {
        pane.title.trim().to_owned()
    } else {
        String::new()
    }
}

fn tab_primary_title(win: &Window, p: Option<&Pane>) -> String {
    let win_name = win.name.trim();
    let conv = p.map(primary_conversation_title).unwrap_or_default();
    if !win_name.is_empty() && !conv.is_empty() && !win_name.eq_ignore_ascii_case(&conv) {
        if let Some(pane) = p
            && (win_name.eq_ignore_ascii_case(&pane.app)
                || win_name.eq_ignore_ascii_case(&pane.profile)
                || matches!(win_name, "zsh" | "bash" | "fish" | "sh"))
        {
            return conv;
        }
        return format!("{win_name} — {conv}");
    }
    if !conv.is_empty() {
        conv
    } else if !win_name.is_empty() {
        win_name.to_owned()
    } else if let Some(pane) = p
        && !pane.app.is_empty()
    {
        pane.app.clone()
    } else {
        win.id.clone()
    }
}

fn tab_inline_flags(w: &Window) -> String {
    let mut flags = String::new();
    if w.zoomed {
        flags.push('Z');
    }
    if w.bell {
        flags.push('!');
    }
    if w.activity && !w.active {
        flags.push('#');
    }
    if w.silence {
        flags.push('~');
    }
    if flags.is_empty() {
        String::new()
    } else {
        format!("[{flags}]")
    }
}

fn window_search_score(win: &Window, panes: &[&Pane], query: &str, tokens: &[&str]) -> Option<i32> {
    let win_name = win.name.to_ascii_lowercase();
    let win_score = if win_name == query {
        Some(30)
    } else if !win_name.is_empty() && win_name.starts_with(query) {
        Some(35)
    } else if !win_name.is_empty() && win_name.contains(query) {
        Some(50)
    } else {
        None
    };

    let best_pane = panes.iter().filter_map(|p| pane_score(p, query)).min();
    match (win_score, best_pane) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => window_matches_query(win, panes, tokens).then_some(100),
    }
}

fn window_matches_query(win: &Window, panes: &[&Pane], tokens: &[&str]) -> bool {
    tokens.iter().all(|tok| {
        win.name.to_ascii_lowercase().contains(tok)
            || win.id.to_ascii_lowercase().contains(tok)
            || panes.iter().any(|p| {
                p.app.to_ascii_lowercase().contains(tok)
                    || p.profile.to_ascii_lowercase().contains(tok)
                    || p.conversation_title.to_ascii_lowercase().contains(tok)
                    || p.title.to_ascii_lowercase().contains(tok)
                    || p.command.to_ascii_lowercase().contains(tok)
                    || p.cwd.to_ascii_lowercase().contains(tok)
                    || p.git
                        .as_ref()
                        .is_some_and(|g| g.branch.to_ascii_lowercase().contains(tok))
            })
    })
}

/// Strips ANSI CSI (`ESC [ ...`) and OSC (`ESC ] ... BEL/ST`) escape sequences cleanly.
pub fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for ch in chars.by_ref() {
                        if ('@'..='~').contains(&ch) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(ch) = chars.next() {
                        if ch == '\x07' {
                            break;
                        }
                        if ch == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            }
        } else if c != '\r' {
            out.push(c);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use crossterm::event::KeyModifiers;
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;
    use spaces_types::{GitInfo, HookChild, HookSummary, TelemetrySnapshot};

    use super::*;

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    fn sample_space() -> Space {
        Space {
            name: "spaces-dev".into(),
            id: "$1".into(),
            is_current: true,
            cwd: "/home/dev/spaces".into(),
            windows: vec![
                Window {
                    id: "@1".into(),
                    index: 0,
                    name: "agent".into(),
                    active: true,
                    ..Window::default()
                },
                Window {
                    id: "@2".into(),
                    index: 1,
                    name: "server".into(),
                    ..Window::default()
                },
            ],
            panes: vec![
                Pane {
                    id: "%1".into(),
                    numeric_id: 1,
                    pane_index: 0,
                    window_id: "@1".into(),
                    window_index: 0,
                    window_name: "agent".into(),
                    app: "claude".into(),
                    profile: "work".into(),
                    conversation_title: "Implement Ratatui monitor".into(),
                    status: Status::Working,
                    cwd: "/home/dev/spaces".into(),
                    pid: 4242,
                    width: 120,
                    height: 40,
                    git: Some(GitInfo {
                        branch: "feat/step10".into(),
                        is_dirty: true,
                        uncommitted_added: 12,
                        uncommitted_removed: 3,
                        ..GitInfo::default()
                    }),
                    hook: Some(HookSummary {
                        agent: "claude".into(),
                        app: "claude".into(),
                        state: "working".into(),
                        model: "claude-opus-4-6".into(),
                        text: "Running cargo test".into(),
                        waiting_on: "subagent".into(),
                        children: vec![HookChild {
                            id: "c1".into(),
                            kind: "subagent".into(),
                            state: "running".into(),
                            text: "Reviewing views".into(),
                            ..HookChild::default()
                        }],
                        ..HookSummary::default()
                    }),
                    ..Pane::default()
                },
                Pane {
                    id: "%2".into(),
                    numeric_id: 2,
                    pane_index: 1,
                    window_id: "@1".into(),
                    window_index: 0,
                    window_name: "agent".into(),
                    command: "zsh".into(),
                    status: Status::Idle,
                    cwd: "/home/dev/spaces/crates".into(),
                    ..Pane::default()
                },
                Pane {
                    id: "%3".into(),
                    numeric_id: 3,
                    pane_index: 0,
                    window_id: "@2".into(),
                    window_index: 1,
                    window_name: "server".into(),
                    command: "cargo watch".into(),
                    status: Status::Done,
                    cwd: "/home/dev/spaces".into(),
                    ..Pane::default()
                },
            ],
            ..Space::default()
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
    fn strip_ansi_cleans_csi_and_osc_sequences() {
        let raw = "\x1b[32mhello\x1b[0m \x1b]0;window title\x07world\r\nline2";
        assert_eq!(strip_ansi(raw), "hello world\nline2");
    }

    #[test]
    fn tabs_keybindings_emit_expected_actions() {
        let mut state = TabsViewState::new();
        state.set_space(sample_space());

        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            TabsAction::FocusPane {
                session: "spaces-dev".into(),
                window_id: "@1".into(),
                pane_id: "%1".into(),
            }
        );

        state.handle_key(key(KeyCode::Char('l')));
        assert_eq!(state.selected_pane, 1);
        assert_eq!(
            state.handle_key(key(KeyCode::Char('a'))),
            TabsAction::LaunchAgent {
                session: "spaces-dev".into(),
                cwd: "/home/dev/spaces/crates".into(),
            }
        );

        assert_eq!(
            state.handle_key(key(KeyCode::Char('o'))),
            TabsAction::InspectHook {
                pane_id: "%2".into(),
            }
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Char('p'))),
            TabsAction::CapturePreviews(vec!["%1".into(), "%2".into()])
        );

        state.handle_key(key(KeyCode::Char('j')));
        assert_eq!(state.selected_window, 1);

        assert_eq!(
            state.handle_key(key(KeyCode::Char('n'))),
            TabsAction::OpenNewTabModal("spaces-dev".into())
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Char('r'))),
            TabsAction::OpenRenameWindowModal {
                window_id: "@2".into(),
                current_name: "server".into(),
            }
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Char('x'))),
            TabsAction::KillWindow("@2".into())
        );

        state.handle_key(key(KeyCode::Char('m')));
        assert!(state.monitor_open);
        assert_eq!(state.handle_key(key(KeyCode::Esc)), TabsAction::None);
        assert!(!state.monitor_open);

        assert_eq!(state.handle_key(key(KeyCode::Esc)), TabsAction::Back);
        assert_eq!(state.handle_key(key(KeyCode::Char('q'))), TabsAction::Back);
    }

    #[test]
    fn tabs_and_monitor_render_wide_and_narrow() {
        let mut state = TabsViewState::new();
        state.set_space(sample_space());
        state.set_preview("%1", "\x1b[32mtest ok\x1b[0m\nready>");

        let mut wide = Terminal::new(TestBackend::new(130, 32)).unwrap();
        wide.draw(|f| state.render(f, f.area())).unwrap();
        let txt = buffer_text(&wide);
        assert!(txt.contains("Tabs · spaces-dev"));
        assert!(txt.contains("Implement Ratatui monitor"));
        assert!(txt.contains("test ok"));
        assert!(txt.contains("Reviewing views"));

        state.monitor.set_snapshot(TelemetrySnapshot {
            orphan_ports: vec![OrphanPort {
                port: 9000,
                pid: 555,
                command: "node".into(),
                project: "spaces".into(),
                session_id: "old".into(),
            }],
            ..TelemetrySnapshot::default()
        });
        state.monitor_open = true;

        wide.draw(|f| state.render(f, f.area())).unwrap();
        let wide_mon = buffer_text(&wide);
        assert!(wide_mon.contains("1:Overview"));
        assert!(wide_mon.contains("9000"));

        let mut narrow = Terminal::new(TestBackend::new(68, 22)).unwrap();
        narrow.draw(|f| state.render(f, f.area())).unwrap();
        let narrow_mon = buffer_text(&narrow);
        assert!(narrow_mon.contains("1:Overview"));
    }
}
