use std::collections::HashMap;

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, List, ListItem, ListState, Paragraph, Wrap};
use spaces_types::{Counts, OrphanPort, Pane, Space, Status, Window};

use crate::theme;
use crate::views::monitor::{MonitorAction, MonitorViewState};
use crate::views::spaces::pane_score;
use crate::widgets::{chrome, git_badges};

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
    CapturePreviews(Vec<String>),
    KillOrphanPorts(Vec<OrphanPort>),
    Back,
    Refresh,
}

/// Interactive state for the split Tabs + Pane Inspector view (and embedded abtop monitor).
#[derive(Debug, Clone, Default)]
pub struct TabsViewState {
    pub space: Option<Space>,
    pub selected_window: usize,
    pub selected_pane: usize,
    pub list_state: ListState,
    pub previews: HashMap<String, String>,
    pub monitor_open: bool,
    pub monitor: MonitorViewState,
    pub search_active: bool,
    pub search_query: String,
}

#[derive(Debug, Clone)]
struct VisibleWindow<'a> {
    window: &'a Window,
    panes: Vec<&'a Pane>,
    status: Status,
}

impl TabsViewState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_space(&mut self, space: Space) {
        self.space = Some(space);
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

            let score = if tokens.is_empty() {
                0
            } else {
                let Some(s) = window_search_score(win, &panes, &query, &tokens) else {
                    continue;
                };
                s
            };

            let mut counts = Counts::default();
            for p in &panes {
                counts.add(p.status);
            }
            let status = if panes.is_empty() {
                Status::Idle
            } else {
                counts.rollup()
            };

            scored.push((
                score,
                VisibleWindow {
                    window: win,
                    panes,
                    status,
                },
            ));
        }
        if !tokens.is_empty() {
            scored.sort_by_key(|(score, _)| *score);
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
            self.list_state.select(None);
            return;
        }
        self.selected_window = clamped_win;
        if pane_count == 0 {
            self.selected_pane = 0;
        } else if self.selected_pane >= pane_count {
            self.selected_pane = pane_count - 1;
        }
        self.list_state.select(Some(self.selected_window));
    }

    fn move_window(&mut self, delta: isize) {
        let len = self.visible_windows().len();
        if len == 0 {
            self.selected_window = 0;
            self.selected_pane = 0;
            self.list_state.select(None);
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
        let next = (self.selected_pane as isize + delta).rem_euclid(n as isize) as usize;
        self.selected_pane = next;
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
                TabsAction::None
            }
            KeyCode::Char('m') => {
                self.monitor_open = !self.monitor_open;
                if self.monitor_open {
                    self.monitor.clamp_selection();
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
            KeyCode::Char('o') | KeyCode::Char(' ') => self.action_inspect_hook(),
            KeyCode::Char('p') => self.action_capture_previews(),
            KeyCode::Char('R') => TabsAction::Refresh,
            KeyCode::Esc => {
                if !self.search_query.is_empty() {
                    self.search_query.clear();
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
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let alt = key.modifiers.contains(KeyModifiers::ALT);
        match key.code {
            KeyCode::Esc => {
                self.search_query.clear();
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
            KeyCode::Backspace => {
                self.search_query.pop();
                self.selected_window = 0;
                self.selected_pane = 0;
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
            KeyCode::Char(c) if !ctrl && !alt => {
                self.search_query.push(c);
                self.selected_window = 0;
                self.selected_pane = 0;
                self.clamp_selection();
                TabsAction::None
            }
            _ => TabsAction::None,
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
        self.clamp_selection();

        let show_search =
            !self.monitor_open && (self.search_active || !self.search_query.is_empty());
        let search_h = if show_search { 1 } else { 0 };
        let footer_h = if self.monitor_open && area.width < 120 {
            0
        } else {
            1
        };

        let [header_area, search_area, body_area, footer_area] = Layout::vertical([
            Constraint::Length(1),
            Constraint::Length(search_h),
            Constraint::Fill(1),
            Constraint::Length(footer_h),
        ])
        .areas(area);

        self.render_header(frame, header_area);

        if show_search {
            let input = chrome::TextInput::new(self.search_query.clone());
            let count = self.visible_windows().len();
            chrome::render_search_bar(
                frame,
                search_area,
                &input,
                self.search_active,
                "filter tabs…",
                vec![Span::styled(format!("{count} tabs "), theme::muted())],
            );
        }

        if self.monitor_open {
            if body_area.width >= 120 {
                let [left, right] =
                    Layout::horizontal([Constraint::Percentage(32), Constraint::Percentage(68)])
                        .areas(body_area);
                self.render_tabs_list(frame, left);
                self.monitor.render(frame, right);
            } else {
                self.monitor.render(frame, body_area);
            }
        } else if body_area.width >= 72 {
            let [left, right] =
                Layout::horizontal([Constraint::Percentage(40), Constraint::Percentage(60)])
                    .areas(body_area);
            self.render_tabs_list(frame, left);
            self.render_inspector(frame, right);
        } else {
            self.render_tabs_list(frame, body_area);
        }

        if footer_h > 0 {
            self.render_footer(frame, footer_area);
        }
    }

    fn render_header(&self, frame: &mut Frame, area: Rect) {
        let (title, win_count, pane_count) = match self.space.as_ref() {
            Some(sp) => (sp.name.clone(), sp.windows.len(), sp.panes.len()),
            None => ("no space".to_owned(), 0, 0),
        };
        let left = vec![
            Span::styled(" ❖ ", theme::accent()),
            Span::styled(
                title,
                Style::default()
                    .fg(theme::TEXT)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                format!("  {win_count} tabs · {pane_count} panes"),
                theme::subtext(),
            ),
        ];
        let monitor_pill = if self.monitor_open {
            Span::styled(" [m] Monitor ON ", theme::active_pill())
        } else {
            Span::styled(" [m] Monitor ", theme::inactive_pill())
        };
        chrome::render_header_bar(frame, area, left, vec![monitor_pill]);
    }

    fn render_footer(&self, frame: &mut Frame, area: Rect) {
        let hints: &[(&str, &str)] = if self.search_active {
            &[("Enter", "apply"), ("Esc", "clear"), ("↑↓", "select")]
        } else if self.monitor_open {
            &[
                ("1-7", "panel"),
                ("Tab", "cycle"),
                ("Enter", "focus"),
                ("m/Esc", "close monitor"),
            ]
        } else {
            &[
                ("jk", "tab"),
                ("hl", "pane"),
                ("Enter", "focus"),
                ("m", "monitor"),
                ("n", "new"),
                ("r", "rename"),
                ("x/d", "kill"),
                ("a", "agent"),
                ("o/Space", "hook"),
                ("p", "preview"),
                ("Esc/q", "back"),
            ]
        };
        chrome::render_hints_bar(frame, area, hints);
    }

    fn render_tabs_list(&mut self, frame: &mut Frame, area: Rect) {
        let block = Block::bordered()
            .border_type(BorderType::Rounded)
            .border_style(Style::default().fg(theme::SURFACE1))
            .title(Span::styled(" Tabs ", theme::accent()));

        let windows = self.visible_windows();
        if windows.is_empty() {
            let msg = if self.space.is_none() {
                " No active space loaded."
            } else if !self.search_query.is_empty() {
                " No tabs match current filter."
            } else {
                " No windows in this space."
            };
            frame.render_widget(Paragraph::new(msg).style(theme::muted()).block(block), area);
            return;
        }

        let items: Vec<ListItem<'static>> = windows
            .iter()
            .map(|w| {
                let status_dot = Span::styled(
                    format!("{} ", theme::status_glyph(w.status)),
                    Style::default()
                        .fg(theme::status_color(w.status))
                        .add_modifier(Modifier::BOLD),
                );
                let idx_span = Span::styled(format!("{}:", w.window.index), theme::muted());
                let name_span = Span::styled(
                    w.window.name.clone(),
                    Style::default()
                        .fg(theme::TEXT)
                        .add_modifier(Modifier::BOLD),
                );
                let mut line1 = vec![status_dot, idx_span, name_span];
                if w.panes.len() > 1 {
                    line1.push(Span::styled(
                        format!(" [{} panes]", w.panes.len()),
                        theme::subtext(),
                    ));
                }
                if w.window.active {
                    line1.push(Span::styled(" ●", Style::default().fg(theme::GREEN)));
                }

                let mut lines = vec![Line::from(line1)];

                if let Some(primary) = w.panes.first() {
                    let mut meta = vec![Span::raw("  ")];
                    let app_lbl = format_app_profile(&primary.app, &primary.profile);
                    if !app_lbl.is_empty() {
                        meta.push(Span::styled(app_lbl, Style::default().fg(theme::TEAL)));
                    }
                    let conv = primary_conversation_title(primary);
                    if !conv.is_empty() {
                        if meta.len() > 1 {
                            meta.push(Span::styled(" · ", theme::muted()));
                        }
                        meta.push(Span::styled(conv, theme::subtext()));
                    }
                    if let Some(git) = primary
                        .git
                        .as_ref()
                        .or_else(|| self.space.as_ref().and_then(|s| s.git.as_ref()))
                    {
                        if meta.len() > 1 {
                            meta.push(Span::raw(" "));
                        }
                        meta.extend(git_badges::git_badge_spans(git));
                    }
                    if meta.len() > 1 {
                        lines.push(Line::from(meta));
                    }
                }

                ListItem::new(lines)
            })
            .collect();

        let list = List::new(items)
            .block(block)
            .highlight_style(theme::selected_row())
            .highlight_symbol("▌ ");

        frame.render_stateful_widget(list, area, &mut self.list_state);
    }

    fn render_inspector(&self, frame: &mut Frame, area: Rect) {
        let windows = self.visible_windows();
        let Some(win) = windows.get(self.selected_window) else {
            let block = Block::bordered()
                .border_type(BorderType::Rounded)
                .border_style(Style::default().fg(theme::SURFACE1))
                .title(Span::styled(" Inspector ", theme::accent()));
            frame.render_widget(
                Paragraph::new(" Select a tab to inspect pane metadata, hooks, and preview.")
                    .style(theme::muted())
                    .block(block),
                area,
            );
            return;
        };

        let pane = win
            .panes
            .get(self.selected_pane)
            .copied()
            .or_else(|| win.panes.first().copied());
        let title = match pane {
            Some(p) => format!(
                " Inspector · {}:{} ({}) ",
                win.window.index, win.window.name, p.id
            ),
            None => format!(" Inspector · {}:{} ", win.window.index, win.window.name),
        };
        let block = Block::bordered()
            .border_type(BorderType::Rounded)
            .border_style(Style::default().fg(theme::SURFACE1))
            .title(Span::styled(title, theme::accent()));
        let inner = block.inner(area);
        frame.render_widget(block, area);
        if inner.width == 0 || inner.height == 0 {
            return;
        }

        let Some(pane) = pane else {
            frame.render_widget(
                Paragraph::new(" Window has no panes.").style(theme::muted()),
                inner,
            );
            return;
        };

        let mut lines: Vec<Line<'static>> = Vec::new();

        // Multi-pane selector strip
        if win.panes.len() > 1 {
            let mut pills = vec![Span::styled(" Panes: ", theme::muted())];
            for (idx, p) in win.panes.iter().enumerate() {
                if idx > 0 {
                    pills.push(Span::raw(" "));
                }
                let style = if idx == self.selected_pane {
                    theme::active_pill()
                } else {
                    theme::inactive_pill()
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

        // Metadata
        let app_lbl = format_app_profile(&pane.app, &pane.profile);
        lines.push(Line::from(vec![
            Span::styled(
                format!(
                    " {} {} ",
                    theme::status_glyph(pane.status),
                    theme::status_label(pane.status)
                ),
                Style::default()
                    .bg(theme::SURFACE0)
                    .fg(theme::status_color(pane.status))
                    .add_modifier(Modifier::BOLD),
            ),
            Span::raw("  "),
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
            Span::styled(
                format!("  pid {}  {}×{}", pane.pid, pane.width, pane.height),
                theme::muted(),
            ),
        ]));

        let conv = primary_conversation_title(pane);
        if !conv.is_empty() {
            lines.push(Line::from(vec![
                Span::styled(" Title: ", theme::muted()),
                Span::styled(conv, theme::text()),
            ]));
        }

        if !pane.cwd.is_empty() {
            lines.push(Line::from(vec![
                Span::styled(" CWD:   ", theme::muted()),
                Span::styled(pane.cwd.clone(), theme::subtext()),
            ]));
        }

        if let Some(git) = pane
            .git
            .as_ref()
            .or_else(|| self.space.as_ref().and_then(|s| s.git.as_ref()))
        {
            let mut git_line = vec![Span::styled(" Git:   ", theme::muted())];
            git_line.extend(git_badges::git_badge_spans(git));
            lines.push(Line::from(git_line));
        }

        // Hook status & children
        if let Some(hook) = pane.hook.as_ref() {
            lines.push(Line::from(""));
            let mut hook_hdr = vec![
                Span::styled(" HOOK ", theme::accent()),
                Span::styled(hook.state.clone(), Style::default().fg(theme::YELLOW)),
            ];
            if !hook.model.is_empty() {
                hook_hdr.push(Span::styled(format!(" · {}", hook.model), theme::subtext()));
            }
            lines.push(Line::from(hook_hdr));

            if !hook.waiting_on.is_empty() {
                lines.push(Line::from(vec![
                    Span::styled("  Waiting on: ", Style::default().fg(theme::BLUE)),
                    Span::styled(hook.waiting_on.clone(), theme::text()),
                ]));
            }
            if !hook.text.is_empty() {
                lines.push(Line::from(vec![
                    Span::raw("  "),
                    Span::styled(hook.text.clone(), theme::subtext()),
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
                for child in all_children.iter().take(4) {
                    let marker = if child.is_active() { "●" } else { "✓" };
                    let color = if child.is_active() {
                        theme::YELLOW
                    } else {
                        theme::GREEN
                    };
                    lines.push(Line::from(vec![
                        Span::styled(format!("   {marker} "), Style::default().fg(color)),
                        Span::styled(
                            format!("[{}] ", child.effective_role()),
                            Style::default().fg(theme::MAUVE),
                        ),
                        Span::styled(child.text.clone(), theme::subtext()),
                    ]));
                }
            }
        }

        // Terminal preview snippet (ANSI-stripped)
        lines.push(Line::from(""));
        lines.push(Line::from(vec![
            Span::styled(" PREVIEW ", theme::accent()),
            Span::styled("[p] capture", theme::muted()),
        ]));
        if let Some(raw_preview) = self.previews.get(&pane.id) {
            let cleaned = strip_ansi(raw_preview);
            let preview_lines: Vec<&str> = cleaned.lines().collect();
            let max_lines = inner.height.saturating_sub(lines.len() as u16).max(4) as usize;
            let start = preview_lines.len().saturating_sub(max_lines);
            for pl in &preview_lines[start..] {
                lines.push(Line::from(Span::styled(format!(" {pl}"), theme::subtext())));
            }
        } else {
            lines.push(Line::from(Span::styled(
                " No preview captured yet. Press p to capture.",
                theme::muted(),
            )));
        }

        frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), inner);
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
        format!("{a}:{p}")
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
                    // CSI sequence ends at final byte 0x40..=0x7E
                    for ch in chars.by_ref() {
                        if ('@'..='~').contains(&ch) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    // OSC sequence ends at BEL (\x07) or ST (ESC \)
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

        // Focus initial window/pane
        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            TabsAction::FocusPane {
                session: "spaces-dev".into(),
                window_id: "@1".into(),
                pane_id: "%1".into(),
            }
        );

        // Cycle pane within window 0
        state.handle_key(key(KeyCode::Char('l')));
        assert_eq!(state.selected_pane, 1);
        assert_eq!(
            state.handle_key(key(KeyCode::Char('a'))),
            TabsAction::LaunchAgent {
                session: "spaces-dev".into(),
                cwd: "/home/dev/spaces/crates".into(),
            }
        );

        // Inspect hook on selected pane
        assert_eq!(
            state.handle_key(key(KeyCode::Char('o'))),
            TabsAction::InspectHook {
                pane_id: "%2".into(),
            }
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Char(' '))),
            TabsAction::InspectHook {
                pane_id: "%2".into(),
            }
        );

        // Capture previews for selected window
        assert_eq!(
            state.handle_key(key(KeyCode::Char('p'))),
            TabsAction::CapturePreviews(vec!["%1".into(), "%2".into()])
        );

        // Navigate down to window 1
        state.handle_key(key(KeyCode::Char('j')));
        assert_eq!(state.selected_window, 1);
        assert_eq!(state.selected_pane, 0);

        // New tab, rename, kill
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
        assert_eq!(
            state.handle_key(key(KeyCode::Char('d'))),
            TabsAction::KillWindow("@2".into())
        );

        // Toggle monitor on, then close with Esc
        state.handle_key(key(KeyCode::Char('m')));
        assert!(state.monitor_open);
        assert_eq!(state.handle_key(key(KeyCode::Esc)), TabsAction::None);
        assert!(!state.monitor_open);

        // Esc / q returns Back when monitor is closed
        assert_eq!(state.handle_key(key(KeyCode::Esc)), TabsAction::Back);
        assert_eq!(state.handle_key(key(KeyCode::Char('q'))), TabsAction::Back);
    }

    #[test]
    fn tabs_search_filters_windows() {
        let mut state = TabsViewState::new();
        state.set_space(sample_space());

        state.handle_key(key(KeyCode::Char('/')));
        assert!(state.search_active);
        for c in "server".chars() {
            state.handle_key(key(KeyCode::Char(c)));
        }
        state.handle_key(key(KeyCode::Enter));
        assert!(!state.search_active);
        assert_eq!(state.visible_windows().len(), 1);
        assert_eq!(state.visible_windows()[0].window.id, "@2");

        // Esc clears search query before returning Back
        assert_eq!(state.handle_key(key(KeyCode::Esc)), TabsAction::None);
        assert!(state.search_query.is_empty());
        assert_eq!(state.visible_windows().len(), 2);
    }

    #[test]
    fn tabs_and_monitor_render_wide_and_narrow() {
        let mut state = TabsViewState::new();
        state.set_space(sample_space());
        state.set_preview("%1", "\x1b[32mtest ok\x1b[0m\nready>");

        // Split tabs + inspector on wide terminal
        let mut wide = Terminal::new(TestBackend::new(130, 32)).unwrap();
        wide.draw(|f| state.render(f, f.area())).unwrap();
        let txt = buffer_text(&wide);
        assert!(txt.contains("spaces-dev"));
        assert!(txt.contains("Implement Ratatui monitor"));
        assert!(txt.contains("test ok"));
        assert!(txt.contains("Reviewing views"));

        // Monitor open on wide (split) and narrow (full pane)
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

        // Capital X while monitor is open bubbles up KillOrphanPorts
        let action = state.handle_key(key(KeyCode::Char('X')));
        assert!(matches!(action, TabsAction::KillOrphanPorts(ref v) if v.len() == 1));
    }
}
