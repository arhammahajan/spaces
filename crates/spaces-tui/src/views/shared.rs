use crossterm::event::{KeyCode, KeyEvent};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, List, ListItem, ListState, Paragraph, Tabs, Wrap};
use spaces_types::{SharedMCP, SharedSkill, SharedSnapshot};

use crate::theme;
use crate::widgets::chrome::{self, TextInput};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum SharedTab {
    #[default]
    Skills,
    Mcps,
}

impl SharedTab {
    pub const fn index(self) -> usize {
        match self {
            Self::Skills => 0,
            Self::Mcps => 1,
        }
    }

    pub const fn toggle(self) -> Self {
        match self {
            Self::Skills => Self::Mcps,
            Self::Mcps => Self::Skills,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SharedAction {
    None,
    OpenFile(String),
    Refresh,
    Back,
}

#[derive(Debug, Clone, Default)]
pub struct SharedViewState {
    pub snapshot: Option<SharedSnapshot>,
    pub tab: SharedTab,
    pub search_query: String,
    pub search_active: bool,
    pub selected: usize,
    pub list_state: ListState,
    pub loading: bool,
}

impl SharedViewState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_snapshot(&mut self, snapshot: SharedSnapshot) {
        self.snapshot = Some(snapshot);
        self.loading = false;
        self.clamp_selection();
    }

    pub fn filtered_skills(&self) -> Vec<&SharedSkill> {
        let Some(snap) = &self.snapshot else {
            return Vec::new();
        };
        let q = self.search_query.trim().to_ascii_lowercase();
        snap.skills
            .iter()
            .filter(|skill| {
                if q.is_empty() {
                    return true;
                }
                skill.name.to_ascii_lowercase().contains(&q)
                    || skill.dir_name.to_ascii_lowercase().contains(&q)
                    || skill.description.to_ascii_lowercase().contains(&q)
                    || skill.path.to_ascii_lowercase().contains(&q)
            })
            .collect()
    }

    pub fn filtered_mcps(&self) -> Vec<&SharedMCP> {
        let Some(snap) = &self.snapshot else {
            return Vec::new();
        };
        let q = self.search_query.trim().to_ascii_lowercase();
        snap.mcps
            .iter()
            .filter(|mcp| {
                if q.is_empty() {
                    return true;
                }
                mcp.name.to_ascii_lowercase().contains(&q)
                    || mcp.description.to_ascii_lowercase().contains(&q)
                    || mcp.command_line().to_ascii_lowercase().contains(&q)
                    || mcp.transport.to_ascii_lowercase().contains(&q)
                    || mcp.source_kind.to_ascii_lowercase().contains(&q)
            })
            .collect()
    }

    pub fn visible_len(&self) -> usize {
        match self.tab {
            SharedTab::Skills => self.filtered_skills().len(),
            SharedTab::Mcps => self.filtered_mcps().len(),
        }
    }

    pub fn selected_file_path(&self) -> Option<String> {
        match self.tab {
            SharedTab::Skills => self
                .filtered_skills()
                .get(self.selected)
                .map(|s| s.path.trim().to_owned())
                .filter(|p| !p.is_empty()),
            SharedTab::Mcps => self
                .filtered_mcps()
                .get(self.selected)
                .map(|m| m.source_path.trim().to_owned())
                .filter(|p| !p.is_empty()),
        }
    }

    pub fn clamp_selection(&mut self) {
        let len = self.visible_len();
        if len == 0 {
            self.selected = 0;
            self.list_state.select(None);
        } else {
            if self.selected >= len {
                self.selected = len - 1;
            }
            self.list_state.select(Some(self.selected));
        }
    }

    fn move_selection(&mut self, delta: isize) {
        let len = self.visible_len();
        if len == 0 {
            self.selected = 0;
            self.list_state.select(None);
            return;
        }
        let next = (self.selected as isize + delta).clamp(0, len as isize - 1) as usize;
        self.selected = next;
        self.list_state.select(Some(next));
    }

    fn set_tab(&mut self, tab: SharedTab) {
        if self.tab != tab {
            self.tab = tab;
            self.selected = 0;
        }
        self.clamp_selection();
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> SharedAction {
        if self.search_active {
            return self.handle_search_key(key);
        }

        match key.code {
            KeyCode::Tab | KeyCode::BackTab => {
                self.set_tab(self.tab.toggle());
                SharedAction::None
            }
            KeyCode::Char('h') | KeyCode::Left | KeyCode::Char('1') => {
                self.set_tab(SharedTab::Skills);
                SharedAction::None
            }
            KeyCode::Char('l') | KeyCode::Right | KeyCode::Char('2') => {
                self.set_tab(SharedTab::Mcps);
                SharedAction::None
            }
            KeyCode::Char('/') => {
                self.search_active = true;
                SharedAction::None
            }
            KeyCode::Char('j') | KeyCode::Down => {
                self.move_selection(1);
                SharedAction::None
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.move_selection(-1);
                SharedAction::None
            }
            KeyCode::Enter | KeyCode::Char('e') => {
                if let Some(path) = self.selected_file_path() {
                    SharedAction::OpenFile(path)
                } else {
                    SharedAction::None
                }
            }
            KeyCode::Char('r') => SharedAction::Refresh,
            KeyCode::Esc => {
                if !self.search_query.is_empty() {
                    self.search_query.clear();
                    self.selected = 0;
                    self.clamp_selection();
                    SharedAction::None
                } else {
                    SharedAction::Back
                }
            }
            KeyCode::Char('q') => SharedAction::Back,
            _ => SharedAction::None,
        }
    }

    fn handle_search_key(&mut self, key: KeyEvent) -> SharedAction {
        match key.code {
            KeyCode::Enter => {
                self.search_active = false;
                self.clamp_selection();
                SharedAction::None
            }
            KeyCode::Esc => {
                self.search_active = false;
                self.search_query.clear();
                self.selected = 0;
                self.clamp_selection();
                SharedAction::None
            }
            _ => {
                let mut input = TextInput::new(&self.search_query);
                if input.handle_key(key) {
                    self.search_query = input.value;
                    self.selected = 0;
                    self.clamp_selection();
                }
                SharedAction::None
            }
        }
    }

    pub fn render(&mut self, frame: &mut Frame, area: Rect) {
        render_shared(frame, area, self);
    }
}

pub fn render_shared(frame: &mut Frame, area: Rect, state: &mut SharedViewState) {
    state.clamp_selection();

    let [
        header_area,
        tabs_area,
        search_area,
        top_rule,
        body_area,
        bottom_rule,
        hints_area,
    ] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Fill(1),
        Constraint::Length(1),
        Constraint::Length(1),
    ])
    .areas(area);

    let total_skills = state.snapshot.as_ref().map_or(0, |s| s.skills.len());
    let total_mcps = state.snapshot.as_ref().map_or(0, |s| s.mcps.len());
    let root_label = state
        .snapshot
        .as_ref()
        .map(|s| s.root_dir.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("~/.agents");

    chrome::render_header_bar(
        frame,
        header_area,
        vec![Span::styled(" Shared Skills & MCPs ", theme::accent())],
        vec![Span::styled(format!(" {root_label} "), theme::muted())],
    );

    let tabs = Tabs::new(vec![
        Line::from(format!(" Skills ({total_skills}) ")),
        Line::from(format!(" MCPs ({total_mcps}) ")),
    ])
    .select(state.tab.index())
    .style(theme::inactive_pill())
    .highlight_style(theme::active_pill())
    .divider(Span::styled(" │ ", theme::muted()));
    frame.render_widget(tabs, tabs_area);

    let search_input = TextInput::new(&state.search_query);
    chrome::render_search_bar(
        frame,
        search_area,
        &search_input,
        state.search_active,
        "filter by name, description, or command…",
        vec![Span::styled(
            format!("{} shown ", state.visible_len()),
            theme::muted(),
        )],
    );

    chrome::render_rule(frame, top_rule);

    if state.loading && state.snapshot.is_none() {
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                " Loading shared skills and MCPs…",
                theme::muted(),
            ))),
            body_area,
        );
    } else if body_area.width >= 60 {
        let [list_area, detail_area] =
            Layout::horizontal([Constraint::Percentage(44), Constraint::Percentage(56)])
                .areas(body_area);
        render_list_pane(frame, list_area, state);
        render_detail_pane(frame, detail_area, state);
    } else {
        render_list_pane(frame, body_area, state);
    }

    chrome::render_rule(frame, bottom_rule);

    let hints: &[(&str, &str)] = if state.search_active {
        &[("Enter", "apply"), ("Esc", "clear")]
    } else {
        &[
            ("Tab/1/2", "switch"),
            ("j/k", "move"),
            ("/", "filter"),
            ("Enter/e", "open file"),
            ("r", "refresh"),
            ("Esc/q", "back"),
        ]
    };
    chrome::render_hints_bar(frame, hints_area, hints);
}

fn render_list_pane(frame: &mut Frame, area: Rect, state: &mut SharedViewState) {
    match state.tab {
        SharedTab::Skills => {
            let skills = state.filtered_skills();
            if skills.is_empty() {
                frame.render_widget(
                    Paragraph::new(Line::from(Span::styled(
                        " No shared skills found.",
                        theme::muted(),
                    ))),
                    area,
                );
                return;
            }
            let items: Vec<ListItem<'static>> = skills
                .into_iter()
                .map(|skill| {
                    let glyph = if skill.icon.trim().is_empty() {
                        "✦"
                    } else {
                        skill.icon.trim()
                    };
                    let mut spans = vec![
                        Span::raw(" "),
                        Span::styled(format!("{glyph} "), Style::default().fg(theme::LAVENDER)),
                        Span::styled(skill.name.clone(), theme::text()),
                    ];
                    if skill.disable_model_invocation {
                        spans.push(Span::styled(
                            " [manual]",
                            Style::default().fg(theme::YELLOW),
                        ));
                    }
                    if !skill.paths.is_empty() {
                        spans.push(Span::styled(
                            format!(" ({} paths)", skill.paths.len()),
                            theme::muted(),
                        ));
                    }
                    ListItem::new(Line::from(spans))
                })
                .collect();
            let list = List::new(items).highlight_style(theme::selected_row());
            frame.render_stateful_widget(list, area, &mut state.list_state);
        }
        SharedTab::Mcps => {
            let mcps = state.filtered_mcps();
            if mcps.is_empty() {
                frame.render_widget(
                    Paragraph::new(Line::from(Span::styled(
                        " No shared MCP servers found.",
                        theme::muted(),
                    ))),
                    area,
                );
                return;
            }
            let items: Vec<ListItem<'static>> = mcps
                .into_iter()
                .map(|mcp| {
                    let (dot, dot_color) = if mcp.disabled {
                        ("○", theme::RED)
                    } else {
                        ("●", theme::GREEN)
                    };
                    let mut spans = vec![
                        Span::raw(" "),
                        Span::styled(format!("{dot} "), Style::default().fg(dot_color)),
                        Span::styled(mcp.name.clone(), theme::text()),
                    ];
                    if !mcp.transport.trim().is_empty() {
                        spans.push(Span::styled(
                            format!(" [{}]", mcp.transport.trim()),
                            Style::default().fg(theme::TEAL),
                        ));
                    }
                    if !mcp.source_kind.trim().is_empty() {
                        spans.push(Span::styled(
                            format!(" {}", mcp.source_kind.trim()),
                            theme::muted(),
                        ));
                    }
                    ListItem::new(Line::from(spans))
                })
                .collect();
            let list = List::new(items).highlight_style(theme::selected_row());
            frame.render_stateful_widget(list, area, &mut state.list_state);
        }
    }
}

fn render_detail_pane(frame: &mut Frame, area: Rect, state: &SharedViewState) {
    let block = Block::bordered()
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(theme::SURFACE1))
        .title(Span::styled(" Detail ", theme::accent()));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let lines: Vec<Line<'static>> = match state.tab {
        SharedTab::Skills => match state.filtered_skills().get(state.selected) {
            Some(skill) => skill_detail_lines(skill),
            None => vec![Line::from(Span::styled(
                "No skill selected.",
                theme::muted(),
            ))],
        },
        SharedTab::Mcps => match state.filtered_mcps().get(state.selected) {
            Some(mcp) => mcp_detail_lines(mcp),
            None => vec![Line::from(Span::styled("No MCP selected.", theme::muted()))],
        },
    };

    frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), inner);
}

fn skill_detail_lines(skill: &SharedSkill) -> Vec<Line<'static>> {
    let mut lines = vec![Line::from(vec![
        Span::styled(
            skill.name.clone(),
            Style::default()
                .fg(theme::LAVENDER)
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled(
            if skill.disable_model_invocation {
                "  (manual only)"
            } else {
                "  (auto-invocable)"
            },
            theme::muted(),
        ),
    ])];

    if !skill.description.trim().is_empty() {
        lines.push(Line::raw(""));
        lines.push(Line::from(Span::styled(
            skill.description.trim().to_owned(),
            theme::text(),
        )));
    }

    lines.push(Line::raw(""));
    let scope = if skill.paths.is_empty() {
        "global".to_owned()
    } else {
        skill.paths.join(", ")
    };
    lines.push(kv_line("Scope", &scope, theme::TEAL));
    lines.push(kv_line("Path", &skill.path, theme::subtext()));

    let mut extras = Vec::new();
    if skill.has_references {
        extras.push("references");
    }
    if skill.has_scripts {
        extras.push("scripts");
    }
    if !extras.is_empty() || skill.extra_files > 0 {
        let extra_desc = if extras.is_empty() {
            format!("{} extra files", skill.extra_files)
        } else {
            format!("{} (+{} files)", extras.join(", "), skill.extra_files)
        };
        lines.push(kv_line("Assets", &extra_desc, theme::subtext()));
    }

    if !skill.body.trim().is_empty() {
        lines.push(Line::raw(""));
        lines.push(Line::from(Span::styled(
            skill.body.trim().to_owned(),
            theme::subtext(),
        )));
    }
    lines
}

fn mcp_detail_lines(mcp: &SharedMCP) -> Vec<Line<'static>> {
    let (status_label, status_color) = if mcp.disabled {
        ("disabled", theme::RED)
    } else {
        ("enabled", theme::GREEN)
    };

    let mut lines = vec![Line::from(vec![
        Span::styled(
            mcp.name.clone(),
            Style::default()
                .fg(theme::TEAL)
                .add_modifier(Modifier::BOLD),
        ),
        Span::raw("  "),
        Span::styled(
            format!("[{status_label}]"),
            Style::default()
                .fg(status_color)
                .add_modifier(Modifier::BOLD),
        ),
    ])];

    if !mcp.description.trim().is_empty() {
        lines.push(Line::raw(""));
        lines.push(Line::from(Span::styled(
            mcp.description.trim().to_owned(),
            theme::text(),
        )));
    }

    lines.push(Line::raw(""));
    if !mcp.transport.trim().is_empty() {
        lines.push(kv_line("Transport", mcp.transport.trim(), theme::LAVENDER));
    }
    let cmd_line = mcp.command_line();
    if !cmd_line.is_empty() {
        let label = if !mcp.command.trim().is_empty() {
            "Command"
        } else {
            "URL"
        };
        lines.push(kv_line(label, &cmd_line, theme::text()));
    }
    if !mcp.args.is_empty() {
        lines.push(kv_line("Args", &mcp.args.join(" "), theme::subtext()));
    }
    let scope = if !mcp.exposure.trim().is_empty() {
        mcp.exposure.trim()
    } else if !mcp.source_kind.trim().is_empty() {
        mcp.source_kind.trim()
    } else {
        "shared"
    };
    lines.push(kv_line("Scope", scope, theme::TEAL));
    if !mcp.harnesses.is_empty() {
        lines.push(kv_line(
            "Harnesses",
            &mcp.harnesses.join(", "),
            theme::subtext(),
        ));
    }
    if !mcp.source_path.trim().is_empty() {
        lines.push(kv_line("Source", mcp.source_path.trim(), theme::subtext()));
    }
    if !mcp.env.is_empty() {
        let keys: Vec<&str> = mcp.env.keys().map(String::as_str).collect();
        lines.push(kv_line("Env Keys", &keys.join(", "), theme::muted()));
    }
    lines
}

fn kv_line(label: &str, value: &str, value_style: impl Into<Style>) -> Line<'static> {
    Line::from(vec![
        Span::styled(format!("{label}: "), theme::muted()),
        Span::styled(value.to_owned(), value_style.into()),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossterm::event::KeyModifiers;
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    fn sample_snapshot() -> SharedSnapshot {
        SharedSnapshot {
            root_dir: "/home/dev/.agents".into(),
            skills_dir: "/home/dev/.agents/skills".into(),
            skills: vec![
                SharedSkill {
                    name: "rust-review".into(),
                    dir_name: "rust-review".into(),
                    description: "Review Rust crates carefully".into(),
                    path: "/home/dev/.agents/skills/rust-review/SKILL.md".into(),
                    dir_path: "/home/dev/.agents/skills/rust-review".into(),
                    paths: vec!["crates/**/*.rs".into()],
                    has_references: true,
                    body: "Check error handling.".into(),
                    ..SharedSkill::default()
                },
                SharedSkill {
                    name: "deploy".into(),
                    dir_name: "deploy".into(),
                    description: "Manual deployment checklist".into(),
                    path: "/home/dev/.agents/skills/deploy/SKILL.md".into(),
                    disable_model_invocation: true,
                    ..SharedSkill::default()
                },
            ],
            mcps: vec![
                SharedMCP {
                    name: "filesystem".into(),
                    transport: "stdio".into(),
                    command: "npx".into(),
                    args: vec!["-y".into(), "@mcp/fs".into()],
                    description: "Local filesystem access".into(),
                    exposure: "shared".into(),
                    disabled: false,
                    source_path: "/home/dev/.agents/mcp.json".into(),
                    source_kind: "shared".into(),
                    harnesses: vec!["claude".into(), "codex".into()],
                    ..SharedMCP::default()
                },
                SharedMCP {
                    name: "sentry".into(),
                    transport: "sse".into(),
                    url: "https://mcp.sentry.io/sse".into(),
                    disabled: true,
                    source_path: "/home/dev/.agents/sentry.json".into(),
                    ..SharedMCP::default()
                },
            ],
            root_exists: true,
            ..SharedSnapshot::default()
        }
    }

    #[test]
    fn tabs_filtering_and_open_file_actions() {
        let mut state = SharedViewState::new();
        state.set_snapshot(sample_snapshot());

        assert_eq!(state.tab, SharedTab::Skills);
        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            SharedAction::OpenFile("/home/dev/.agents/skills/rust-review/SKILL.md".into())
        );

        // Switch to MCPs tab
        state.handle_key(key(KeyCode::Tab));
        assert_eq!(state.tab, SharedTab::Mcps);
        state.handle_key(key(KeyCode::Char('j')));
        assert_eq!(state.selected, 1);
        assert_eq!(
            state.handle_key(key(KeyCode::Char('e'))),
            SharedAction::OpenFile("/home/dev/.agents/sentry.json".into())
        );

        // Filter within MCPs
        state.handle_key(key(KeyCode::Char('/')));
        for ch in "file".chars() {
            state.handle_key(key(KeyCode::Char(ch)));
        }
        state.handle_key(key(KeyCode::Enter));
        assert_eq!(state.filtered_mcps().len(), 1);
        assert_eq!(state.filtered_mcps()[0].name, "filesystem");

        // Switch back with '1'
        state.handle_key(key(KeyCode::Char('1')));
        assert_eq!(state.tab, SharedTab::Skills);

        // Esc clears search, second Esc goes Back
        assert_eq!(state.handle_key(key(KeyCode::Esc)), SharedAction::None);
        assert!(state.search_query.is_empty());
        assert_eq!(state.handle_key(key(KeyCode::Esc)), SharedAction::Back);
    }

    #[test]
    fn renders_split_list_and_detail_preview() {
        let mut state = SharedViewState::new();
        state.set_snapshot(sample_snapshot());

        let backend = TestBackend::new(100, 22);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal
            .draw(|frame| state.render(frame, frame.area()))
            .unwrap();

        let buf = terminal.backend().buffer();
        let text: String = (0..22)
            .map(|y| (0..100).map(|x| buf[(x, y)].symbol()).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("Skills (2)"));
        assert!(text.contains("MCPs (2)"));
        assert!(text.contains("rust-review"));
        assert!(text.contains("crates/**/*.rs"));

        // Switch to MCPs and re-render
        state.handle_key(key(KeyCode::Char('2')));
        terminal
            .draw(|frame| state.render(frame, frame.area()))
            .unwrap();
        let buf = terminal.backend().buffer();
        let mcp_text: String = (0..22)
            .map(|y| (0..100).map(|x| buf[(x, y)].symbol()).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(mcp_text.contains("filesystem"));
        assert!(mcp_text.contains("[enabled]"));
        assert!(mcp_text.contains("npx -y @mcp/fs"));
    }
}
