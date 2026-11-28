use crossterm::event::{KeyCode, KeyEvent};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, List, ListItem, ListState, Paragraph, Wrap};
use spaces_types::{HarnessEntry, HarnessProfile};

use crate::theme;
use crate::widgets::chrome::{self, TextInput};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentsAction {
    None,
    LaunchAgent {
        agent: String,
        profile: Option<String>,
    },
    Refresh,
    Back,
}

#[derive(Debug, Clone, Default)]
pub struct AgentsViewState {
    pub harnesses: Vec<HarnessEntry>,
    pub selected_agent: usize,
    pub selected_profile: usize,
    pub picking_profile: bool,
    pub search_query: String,
    pub search_active: bool,
    pub list_state: ListState,
    pub loading: bool,
}

impl AgentsViewState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_harnesses(&mut self, harnesses: Vec<HarnessEntry>) {
        self.harnesses = harnesses;
        self.loading = false;
        self.picking_profile = false;
        self.clamp_selection();
    }

    pub fn filtered_harnesses(&self) -> Vec<&HarnessEntry> {
        let q = self.search_query.trim().to_ascii_lowercase();
        self.harnesses
            .iter()
            .filter(|h| {
                if q.is_empty() {
                    return true;
                }
                h.name.to_ascii_lowercase().contains(&q)
                    || h.description.to_ascii_lowercase().contains(&q)
                    || h.binary.to_ascii_lowercase().contains(&q)
                    || h.profiles.iter().any(|p| {
                        p.name.to_ascii_lowercase().contains(&q)
                            || p.display_name.to_ascii_lowercase().contains(&q)
                    })
            })
            .collect()
    }

    pub fn selected_harness(&self) -> Option<&HarnessEntry> {
        self.filtered_harnesses().get(self.selected_agent).copied()
    }

    pub fn clamp_selection(&mut self) {
        let len = self.filtered_harnesses().len();
        if len == 0 {
            self.selected_agent = 0;
            self.selected_profile = 0;
            self.picking_profile = false;
            self.list_state.select(None);
        } else {
            if self.selected_agent >= len {
                self.selected_agent = len - 1;
            }
            self.list_state.select(Some(self.selected_agent));
            let profile_len = self.selected_harness().map_or(0, |h| h.profiles.len());
            if profile_len == 0 {
                self.selected_profile = 0;
                self.picking_profile = false;
            } else if self.selected_profile >= profile_len {
                self.selected_profile = profile_len - 1;
            }
        }
    }

    fn move_agent(&mut self, delta: isize) {
        let len = self.filtered_harnesses().len();
        if len == 0 {
            self.selected_agent = 0;
            self.list_state.select(None);
            return;
        }
        let next = (self.selected_agent as isize + delta).clamp(0, len as isize - 1) as usize;
        if next != self.selected_agent {
            self.selected_agent = next;
            self.selected_profile = 0;
        }
        self.list_state.select(Some(next));
    }

    fn move_profile(&mut self, delta: isize) {
        let len = self.selected_harness().map_or(0, |h| h.profiles.len());
        if len == 0 {
            self.selected_profile = 0;
            return;
        }
        self.selected_profile =
            (self.selected_profile as isize + delta).clamp(0, len as isize - 1) as usize;
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> AgentsAction {
        if self.search_active {
            return self.handle_search_key(key);
        }
        if self.picking_profile {
            return self.handle_profile_key(key);
        }

        match key.code {
            KeyCode::Char('/') => {
                self.search_active = true;
                AgentsAction::None
            }
            KeyCode::Char('j') | KeyCode::Down => {
                self.move_agent(1);
                AgentsAction::None
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.move_agent(-1);
                AgentsAction::None
            }
            KeyCode::Enter => {
                let Some(agent) = self.selected_harness().cloned() else {
                    return AgentsAction::None;
                };
                if !agent.is_launchable() {
                    return AgentsAction::None;
                }
                if agent.profiles.len() > 1 {
                    self.picking_profile = true;
                    self.selected_profile = 0;
                    AgentsAction::None
                } else {
                    let profile = agent.profiles.first().map(|p| p.name.clone());
                    AgentsAction::LaunchAgent {
                        agent: agent.name,
                        profile,
                    }
                }
            }
            KeyCode::Char('r') => AgentsAction::Refresh,
            KeyCode::Esc => {
                if !self.search_query.is_empty() {
                    self.search_query.clear();
                    self.selected_agent = 0;
                    self.selected_profile = 0;
                    self.clamp_selection();
                    AgentsAction::None
                } else {
                    AgentsAction::Back
                }
            }
            KeyCode::Char('q') => AgentsAction::Back,
            _ => AgentsAction::None,
        }
    }

    fn handle_profile_key(&mut self, key: KeyEvent) -> AgentsAction {
        match key.code {
            KeyCode::Char('j') | KeyCode::Down => {
                self.move_profile(1);
                AgentsAction::None
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.move_profile(-1);
                AgentsAction::None
            }
            KeyCode::Enter => {
                let Some(agent) = self.selected_harness().cloned() else {
                    self.picking_profile = false;
                    return AgentsAction::None;
                };
                let profile = agent
                    .profiles
                    .get(self.selected_profile)
                    .map(|p| p.name.clone());
                self.picking_profile = false;
                AgentsAction::LaunchAgent {
                    agent: agent.name,
                    profile,
                }
            }
            KeyCode::Esc | KeyCode::Left | KeyCode::Char('h') | KeyCode::Char('q') => {
                self.picking_profile = false;
                AgentsAction::None
            }
            _ => AgentsAction::None,
        }
    }

    fn handle_search_key(&mut self, key: KeyEvent) -> AgentsAction {
        match key.code {
            KeyCode::Enter => {
                self.search_active = false;
                self.clamp_selection();
                AgentsAction::None
            }
            KeyCode::Esc => {
                self.search_active = false;
                self.search_query.clear();
                self.selected_agent = 0;
                self.selected_profile = 0;
                self.clamp_selection();
                AgentsAction::None
            }
            _ => {
                let mut input = TextInput::new(&self.search_query);
                if input.handle_key(key) {
                    self.search_query = input.value;
                    self.selected_agent = 0;
                    self.selected_profile = 0;
                    self.clamp_selection();
                }
                AgentsAction::None
            }
        }
    }

    pub fn render(&mut self, frame: &mut Frame, area: Rect) {
        render_agents(frame, area, self);
    }
}

pub fn render_agents(frame: &mut Frame, area: Rect, state: &mut AgentsViewState) {
    state.clamp_selection();

    let [
        header_area,
        search_area,
        top_rule,
        body_area,
        bottom_rule,
        hints_area,
    ] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Fill(1),
        Constraint::Length(1),
        Constraint::Length(1),
    ])
    .areas(area);

    let launchable_count = state.harnesses.iter().filter(|h| h.is_launchable()).count();
    chrome::render_header_bar(
        frame,
        header_area,
        vec![
            Span::styled(" Launch Agent ", theme::accent()),
            Span::styled(
                format!("({launchable_count}/{})", state.harnesses.len()),
                theme::muted(),
            ),
        ],
        vec![Span::styled(
            if state.picking_profile {
                " choose profile "
            } else {
                " harnesses "
            },
            if state.picking_profile {
                theme::active_pill()
            } else {
                theme::muted()
            },
        )],
    );

    let search_input = TextInput::new(&state.search_query);
    chrome::render_search_bar(
        frame,
        search_area,
        &search_input,
        state.search_active,
        "filter agents or profiles…",
        vec![Span::styled(
            format!("{} shown ", state.filtered_harnesses().len()),
            theme::muted(),
        )],
    );

    chrome::render_rule(frame, top_rule);

    if state.loading && state.harnesses.is_empty() {
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(" Loading agents…", theme::muted()))),
            body_area,
        );
    } else if body_area.width >= 64 {
        let [list_area, right_area] =
            Layout::horizontal([Constraint::Percentage(55), Constraint::Percentage(45)])
                .areas(body_area);
        render_agent_list(frame, list_area, state);
        render_profile_panel(frame, right_area, state);
    } else {
        render_agent_list(frame, body_area, state);
        if state.picking_profile {
            render_profile_modal(frame, area, state);
        }
    }

    chrome::render_rule(frame, bottom_rule);

    let hints: &[(&str, &str)] = if state.search_active {
        &[("Enter", "apply"), ("Esc", "clear")]
    } else if state.picking_profile {
        &[
            ("j/k", "select profile"),
            ("Enter", "launch"),
            ("Esc", "back to agents"),
        ]
    } else {
        &[
            ("j/k", "move"),
            ("/", "filter"),
            ("Enter", "launch / profiles"),
            ("r", "refresh"),
            ("Esc/q", "back"),
        ]
    };
    chrome::render_hints_bar(frame, hints_area, hints);
}

fn render_agent_list(frame: &mut Frame, area: Rect, state: &mut AgentsViewState) {
    let harnesses = state.filtered_harnesses();
    if harnesses.is_empty() {
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                " No matching agents configured.",
                theme::muted(),
            ))),
            area,
        );
        return;
    }

    let items: Vec<ListItem<'static>> = harnesses
        .into_iter()
        .map(|harness| {
            let launchable = harness.is_launchable();
            let (indicator, indicator_color) = if launchable {
                ("●", theme::GREEN)
            } else {
                ("○", theme::RED)
            };
            let state_badge = if !harness.binary_state.trim().is_empty() {
                harness.binary_state.trim().to_owned()
            } else if launchable {
                "ready".to_owned()
            } else {
                "missing".to_owned()
            };

            let mut line1 = vec![
                Span::raw(" "),
                Span::styled(
                    format!("{indicator} "),
                    Style::default().fg(indicator_color),
                ),
                Span::styled(
                    harness.name.clone(),
                    if launchable {
                        Style::default()
                            .fg(theme::TEXT)
                            .add_modifier(Modifier::BOLD)
                    } else {
                        theme::muted()
                    },
                ),
                Span::styled(
                    format!(" [{state_badge}]"),
                    Style::default().fg(if launchable { theme::TEAL } else { theme::RED }),
                ),
            ];

            if !harness.profiles.is_empty() {
                let n = harness.profiles.len();
                let label = if n == 1 {
                    "1 profile".to_owned()
                } else {
                    format!("{n} profiles")
                };
                line1.push(Span::styled(
                    format!("  {label}"),
                    Style::default().fg(theme::LAVENDER),
                ));
            }

            let desc = if !harness.description.trim().is_empty() {
                harness.description.trim().to_owned()
            } else {
                harness.binary.clone()
            };
            let line2 = Line::from(vec![Span::raw("   "), Span::styled(desc, theme::subtext())]);
            ListItem::new(vec![Line::from(line1), line2])
        })
        .collect();

    let list = List::new(items).highlight_style(theme::selected_row());
    frame.render_stateful_widget(list, area, &mut state.list_state);
}

fn render_profile_panel(frame: &mut Frame, area: Rect, state: &AgentsViewState) {
    let border_color = if state.picking_profile {
        theme::LAVENDER
    } else {
        theme::SURFACE1
    };
    let title = if state.picking_profile {
        " Select Profile "
    } else {
        " Agent Details "
    };
    let block = Block::bordered()
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(border_color))
        .title(Span::styled(
            title,
            Style::default()
                .fg(border_color)
                .add_modifier(Modifier::BOLD),
        ));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let Some(harness) = state.selected_harness() else {
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                "No agent selected.",
                theme::muted(),
            ))),
            inner,
        );
        return;
    };

    let [meta_area, profiles_area] =
        Layout::vertical([Constraint::Length(4), Constraint::Fill(1)]).areas(inner);

    let mut meta = vec![Line::from(vec![
        Span::styled(
            harness.name.clone(),
            Style::default()
                .fg(theme::LAVENDER)
                .add_modifier(Modifier::BOLD),
        ),
        Span::raw("  "),
        Span::styled(
            if harness.is_launchable() {
                "available"
            } else {
                "unavailable"
            },
            Style::default().fg(if harness.is_launchable() {
                theme::GREEN
            } else {
                theme::RED
            }),
        ),
    ])];
    if !harness.binary.trim().is_empty() {
        meta.push(Line::from(vec![
            Span::styled("Binary: ", theme::muted()),
            Span::styled(harness.binary.trim().to_owned(), theme::subtext()),
        ]));
    }
    if !harness.description.trim().is_empty() {
        meta.push(Line::from(Span::styled(
            harness.description.trim().to_owned(),
            theme::text(),
        )));
    }
    frame.render_widget(Paragraph::new(meta).wrap(Wrap { trim: false }), meta_area);

    if harness.profiles.is_empty() {
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                "Default launch (no extra profiles).",
                theme::muted(),
            ))),
            profiles_area,
        );
    } else {
        render_profile_list(
            frame,
            profiles_area,
            &harness.profiles,
            state.selected_profile,
            state.picking_profile,
        );
    }
}

fn render_profile_modal(frame: &mut Frame, area: Rect, state: &AgentsViewState) {
    let Some(harness) = state.selected_harness() else {
        return;
    };
    let modal_height = (harness.profiles.len() as u16 + 4).clamp(6, 16);
    let modal_area = chrome::centered_rect(44, modal_height, area);
    let title = format!("{} profiles", harness.name);
    let inner = chrome::render_modal_frame(frame, modal_area, &title, theme::LAVENDER);
    render_profile_list(
        frame,
        inner,
        &harness.profiles,
        state.selected_profile,
        true,
    );
}

fn render_profile_list(
    frame: &mut Frame,
    area: Rect,
    profiles: &[HarnessProfile],
    selected: usize,
    active: bool,
) {
    let items: Vec<ListItem<'static>> = profiles
        .iter()
        .map(|profile| {
            let label = if !profile.display_name.trim().is_empty() {
                profile.display_name.trim().to_owned()
            } else {
                profile.name.clone()
            };
            let mut spans = vec![Span::raw(" "), Span::styled(label, theme::text())];
            if !profile.display_name.trim().is_empty() && profile.display_name != profile.name {
                spans.push(Span::styled(format!(" ({})", profile.name), theme::muted()));
            }
            if !profile.source.trim().is_empty() {
                spans.push(Span::styled(
                    format!(" · {}", profile.source.trim()),
                    theme::subtext(),
                ));
            }
            ListItem::new(Line::from(spans))
        })
        .collect();

    let mut list_state = ListState::default();
    if active && !profiles.is_empty() {
        list_state.select(Some(selected.min(profiles.len() - 1)));
    }
    let list = List::new(items).highlight_style(theme::selected_row());
    frame.render_stateful_widget(list, area, &mut list_state);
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

    fn sample_harnesses() -> Vec<HarnessEntry> {
        vec![
            HarnessEntry {
                name: "claude".into(),
                binary: "/usr/local/bin/claude".into(),
                binary_state: "ok".into(),
                description: "Anthropic Claude Code".into(),
                profiles: vec![
                    HarnessProfile {
                        name: "default".into(),
                        display_name: "Claude Default".into(),
                        source: "spaces".into(),
                        agent: "claude".into(),
                    },
                    HarnessProfile {
                        name: "work".into(),
                        display_name: "Claude Work".into(),
                        source: "spaces".into(),
                        agent: "claude".into(),
                    },
                ],
            },
            HarnessEntry {
                name: "codex".into(),
                binary: "/usr/local/bin/codex".into(),
                binary_state: "ok".into(),
                description: "OpenAI Codex CLI".into(),
                profiles: vec![],
            },
            HarnessEntry {
                name: "missing-agent".into(),
                binary: "missing-agent".into(),
                binary_state: "missing".into(),
                description: "Not installed".into(),
                profiles: vec![],
            },
        ]
    }

    #[test]
    fn profile_picker_and_direct_launch_flows() {
        let mut state = AgentsViewState::new();
        state.set_harnesses(sample_harnesses());

        // claude has 2 profiles: Enter opens profile picker
        assert_eq!(state.handle_key(key(KeyCode::Enter)), AgentsAction::None);
        assert!(state.picking_profile);
        assert_eq!(state.selected_profile, 0);

        // Move down to second profile ("work") and launch
        state.handle_key(key(KeyCode::Char('j')));
        assert_eq!(state.selected_profile, 1);
        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            AgentsAction::LaunchAgent {
                agent: "claude".into(),
                profile: Some("work".into()),
            }
        );
        assert!(!state.picking_profile);

        // Re-open picker and Esc returns to agent list
        state.handle_key(key(KeyCode::Enter));
        assert!(state.picking_profile);
        assert_eq!(state.handle_key(key(KeyCode::Esc)), AgentsAction::None);
        assert!(!state.picking_profile);

        // Move to codex (0 profiles): Enter launches directly
        state.handle_key(key(KeyCode::Char('j')));
        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            AgentsAction::LaunchAgent {
                agent: "codex".into(),
                profile: None,
            }
        );

        // Move to missing-agent: not launchable
        state.handle_key(key(KeyCode::Char('j')));
        assert_eq!(state.handle_key(key(KeyCode::Enter)), AgentsAction::None);

        // Filter and back
        state.handle_key(key(KeyCode::Char('/')));
        for ch in "codex".chars() {
            state.handle_key(key(KeyCode::Char(ch)));
        }
        state.handle_key(key(KeyCode::Enter));
        assert_eq!(state.filtered_harnesses().len(), 1);
        assert_eq!(state.filtered_harnesses()[0].name, "codex");
        assert_eq!(state.handle_key(key(KeyCode::Esc)), AgentsAction::None);
        assert_eq!(state.handle_key(key(KeyCode::Esc)), AgentsAction::Back);
    }

    #[test]
    fn renders_wide_split_and_narrow_modal_on_test_backend() {
        let mut state = AgentsViewState::new();
        state.set_harnesses(sample_harnesses());

        // Wide layout with right-side profile panel
        let backend = TestBackend::new(100, 20);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal
            .draw(|frame| state.render(frame, frame.area()))
            .unwrap();
        let buf = terminal.backend().buffer();
        let text: String = (0..20)
            .map(|y| (0..100).map(|x| buf[(x, y)].symbol()).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("Launch Agent"));
        assert!(text.contains("claude"));
        assert!(text.contains("2 profiles"));
        assert!(text.contains("Claude Work"));

        // Narrow layout with profile picker modal overlay
        state.handle_key(key(KeyCode::Enter));
        assert!(state.picking_profile);
        let narrow_backend = TestBackend::new(50, 16);
        let mut narrow_term = Terminal::new(narrow_backend).unwrap();
        narrow_term
            .draw(|frame| state.render(frame, frame.area()))
            .unwrap();
        let nbuf = narrow_term.backend().buffer();
        let ntext: String = (0..16)
            .map(|y| (0..50).map(|x| nbuf[(x, y)].symbol()).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(ntext.contains("claude profiles"));
        assert!(ntext.contains("Claude Default"));
    }
}
