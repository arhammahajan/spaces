use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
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

#[derive(Debug, Clone)]
pub struct AgentsViewState {
    pub harnesses: Vec<HarnessEntry>,
    pub selected_agent: usize,
    pub selected_profile: usize,
    pub picking_profile: bool,
    pub search_query: String,
    pub search_cursor: usize,
    /// Search-first view: always true so typing filters immediately.
    pub search_active: bool,
    pub loading: bool,
}

impl Default for AgentsViewState {
    fn default() -> Self {
        Self {
            harnesses: Vec::new(),
            selected_agent: 0,
            selected_profile: 0,
            picking_profile: false,
            search_query: String::new(),
            search_cursor: 0,
            search_active: true,
            loading: false,
        }
    }
}

#[derive(Debug, Clone)]
enum ProfileRow<'a> {
    Default,
    Profile(&'a HarnessProfile),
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

    fn profile_rows<'a>(&'a self, harness: &'a HarnessEntry) -> Vec<ProfileRow<'a>> {
        let q = self.search_query.trim().to_ascii_lowercase();
        let mut rows = Vec::new();
        let has_default = harness
            .profiles
            .iter()
            .any(|p| p.name.trim().eq_ignore_ascii_case("default"));
        if !has_default && (q.is_empty() || "default".contains(&q)) {
            rows.push(ProfileRow::Default);
        }
        for p in &harness.profiles {
            if !q.is_empty()
                && !p.name.to_ascii_lowercase().contains(&q)
                && !p.display_name.to_ascii_lowercase().contains(&q)
                && !p.source.to_ascii_lowercase().contains(&q)
            {
                continue;
            }
            rows.push(ProfileRow::Profile(p));
        }
        rows
    }

    pub fn clamp_selection(&mut self) {
        let len = self.filtered_harnesses().len();
        if len == 0 {
            self.selected_agent = 0;
            self.selected_profile = 0;
            self.picking_profile = false;
            return;
        }
        if self.selected_agent >= len {
            self.selected_agent = len - 1;
        }
        if self.picking_profile {
            let p_len = self
                .selected_harness()
                .map(|h| self.profile_rows(h).len())
                .unwrap_or(0);
            if p_len == 0 {
                self.selected_profile = 0;
            } else if self.selected_profile >= p_len {
                self.selected_profile = p_len - 1;
            }
        }
    }

    fn move_cursor(&mut self, delta: isize) {
        if self.picking_profile {
            let len = self
                .selected_harness()
                .map(|h| self.profile_rows(h).len())
                .unwrap_or(0);
            if len > 0 {
                self.selected_profile =
                    (self.selected_profile as isize + delta).clamp(0, len as isize - 1) as usize;
            }
        } else {
            let len = self.filtered_harnesses().len();
            if len > 0 {
                let next =
                    (self.selected_agent as isize + delta).clamp(0, len as isize - 1) as usize;
                if next != self.selected_agent {
                    self.selected_agent = next;
                    self.selected_profile = 0;
                }
            }
        }
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> AgentsAction {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let alt = key.modifiers.contains(KeyModifiers::ALT);

        match key.code {
            KeyCode::Char('r') if ctrl => AgentsAction::Refresh,
            KeyCode::Up => {
                self.move_cursor(-1);
                AgentsAction::None
            }
            KeyCode::Char('p') if ctrl => {
                self.move_cursor(-1);
                AgentsAction::None
            }
            KeyCode::Down => {
                self.move_cursor(1);
                AgentsAction::None
            }
            KeyCode::Char('n') if ctrl => {
                self.move_cursor(1);
                AgentsAction::None
            }
            KeyCode::Esc => {
                if !self.search_query.is_empty() {
                    self.search_query.clear();
                    self.search_cursor = 0;
                    if self.picking_profile {
                        self.selected_profile = 0;
                    } else {
                        self.selected_agent = 0;
                    }
                    self.clamp_selection();
                    AgentsAction::None
                } else if self.picking_profile {
                    self.picking_profile = false;
                    self.selected_profile = 0;
                    AgentsAction::None
                } else {
                    AgentsAction::Back
                }
            }
            KeyCode::Enter => {
                if self.picking_profile {
                    let Some(harness) = self.selected_harness().cloned() else {
                        self.picking_profile = false;
                        return AgentsAction::None;
                    };
                    let rows = self.profile_rows(&harness);
                    let profile = match rows.get(self.selected_profile) {
                        Some(ProfileRow::Default) => None,
                        Some(ProfileRow::Profile(p)) => Some(p.name.clone()),
                        None => return AgentsAction::None,
                    };
                    self.picking_profile = false;
                    AgentsAction::LaunchAgent {
                        agent: harness.name,
                        profile,
                    }
                } else {
                    let Some(harness) = self.selected_harness().cloned() else {
                        return AgentsAction::None;
                    };
                    if !harness.is_launchable() {
                        return AgentsAction::None;
                    }
                    if !harness.profiles.is_empty() {
                        self.picking_profile = true;
                        self.selected_profile = 0;
                        self.search_query.clear();
                        self.search_cursor = 0;
                        AgentsAction::None
                    } else {
                        AgentsAction::LaunchAgent {
                            agent: harness.name,
                            profile: None,
                        }
                    }
                }
            }
            _ if !alt => {
                let mut input = TextInput {
                    value: self.search_query.clone(),
                    cursor: self.search_cursor.min(self.search_query.chars().count()),
                };
                if input.handle_key(key) {
                    self.search_query = input.value;
                    self.search_cursor = input.cursor;
                    if self.picking_profile {
                        self.selected_profile = 0;
                    } else {
                        self.selected_agent = 0;
                    }
                    self.clamp_selection();
                }
                AgentsAction::None
            }
            _ => AgentsAction::None,
        }
    }

    pub fn render(&mut self, frame: &mut Frame, area: Rect) {
        render_agents(frame, area, self);
    }
}

pub fn render_agents(frame: &mut Frame, area: Rect, state: &mut AgentsViewState) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    chrome::fill_base(frame, area);
    state.clamp_selection();

    let show_dividers = area.height >= 12;
    let show_detail = area.height >= 16;

    let mut constraints = vec![Constraint::Length(1), Constraint::Length(1)];
    if show_dividers {
        constraints.push(Constraint::Length(1));
    }
    constraints.push(Constraint::Fill(1));
    if show_detail {
        if show_dividers {
            constraints.push(Constraint::Length(1));
        }
        constraints.push(Constraint::Length(1));
    }
    constraints.push(Constraint::Length(1));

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
    let detail_area = if show_detail {
        if show_dividers {
            chrome::render_rule(frame, chunks[ci]);
            ci += 1;
        }
        let da = chunks[ci];
        ci += 1;
        Some(da)
    } else {
        None
    };
    let hints_area = chunks[ci];

    // Header
    let bg = theme::MANTLE;
    let (title, count_str) = if state.picking_profile
        && let Some(h) = state.selected_harness()
    {
        let n = h.profiles.len();
        let noun = if n == 1 { "profile" } else { "profiles" };
        (format!(" {} profiles", h.name), format!("{n} {noun}"))
    } else if state.loading && state.harnesses.is_empty() {
        (" Agents".to_owned(), "loading…".to_owned())
    } else {
        let n = state.harnesses.len();
        let noun = if n == 1 { "harness" } else { "harnesses" };
        (" Agents".to_owned(), format!("{n} {noun}"))
    };

    chrome::render_header_bar(
        frame,
        header_area,
        vec![
            Span::styled(
                title,
                Style::default()
                    .fg(theme::TEXT)
                    .bg(bg)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                format!("   {count_str}"),
                Style::default().fg(theme::SUBTEXT0).bg(bg),
            ),
        ],
        Vec::new(),
    );

    // Search
    let input = TextInput {
        value: state.search_query.clone(),
        cursor: state.search_cursor.min(state.search_query.chars().count()),
    };
    let placeholder = if state.picking_profile {
        "Filter profiles…"
    } else {
        "Type to filter harnesses…"
    };
    chrome::render_search_bar(frame, search_area, &input, true, placeholder, Vec::new());

    // Body
    let width = body_area.width as usize;
    let height = body_area.height as usize;

    if state.loading && state.harnesses.is_empty() {
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                "  Loading harnesses…",
                theme::muted(),
            )))
            .style(Style::default().bg(theme::BASE)),
            body_area,
        );
    } else if state.picking_profile
        && let Some(h) = state.selected_harness()
    {
        let rows = state.profile_rows(h);
        if rows.is_empty() {
            frame.render_widget(
                Paragraph::new(Line::from(Span::styled(
                    "  No profiles match this filter.",
                    theme::muted(),
                )))
                .style(Style::default().bg(theme::BASE)),
                body_area,
            );
        } else {
            let start = chrome::window_start(state.selected_profile, rows.len(), height);
            let mut lines = Vec::with_capacity(height);
            for i in 0..height {
                let idx = start + i;
                let Some(row) = rows.get(idx) else {
                    lines.push(Line::default().style(Style::default().bg(theme::BASE)));
                    continue;
                };
                let sel = idx == state.selected_profile;
                let rbg = if sel { theme::SURFACE0 } else { theme::BASE };
                let (name, note) = match row {
                    ProfileRow::Default => {
                        ("Default".to_owned(), format!("plain {} launch", h.name))
                    }
                    ProfileRow::Profile(p) => {
                        let mut parts = Vec::new();
                        if !p.display_name.is_empty() && p.display_name != p.name {
                            parts.push(p.display_name.clone());
                        }
                        if !p.source.is_empty() {
                            parts.push(p.source.clone());
                        }
                        (p.name.clone(), parts.join(" · "))
                    }
                };
                let left = vec![
                    Span::styled("  ", Style::default().bg(rbg)),
                    Span::styled(
                        name,
                        Style::default()
                            .fg(theme::TEXT)
                            .bg(rbg)
                            .add_modifier(if sel {
                                Modifier::BOLD
                            } else {
                                Modifier::empty()
                            }),
                    ),
                    Span::styled(
                        format!("  {note}"),
                        Style::default().fg(theme::SUBTEXT0).bg(rbg),
                    ),
                ];
                lines.push(chrome::compose_split_row(
                    left,
                    Vec::new(),
                    sel,
                    theme::BASE,
                    width,
                ));
            }
            frame.render_widget(
                Paragraph::new(lines).style(Style::default().bg(theme::BASE)),
                body_area,
            );
        }
    } else {
        let harnesses = state.filtered_harnesses();
        if harnesses.is_empty() {
            let msg = if state.search_query.trim().is_empty() {
                "  No working harnesses found."
            } else {
                "  No harnesses match this filter."
            };
            frame.render_widget(
                Paragraph::new(Line::from(Span::styled(msg, theme::muted())))
                    .style(Style::default().bg(theme::BASE)),
                body_area,
            );
        } else {
            let start = chrome::window_start(state.selected_agent, harnesses.len(), height);
            let mut lines = Vec::with_capacity(height);
            for i in 0..height {
                let idx = start + i;
                let Some(h) = harnesses.get(idx) else {
                    lines.push(Line::default().style(Style::default().bg(theme::BASE)));
                    continue;
                };
                let sel = idx == state.selected_agent;
                let rbg = if sel { theme::SURFACE0 } else { theme::BASE };
                let launchable = h.is_launchable();
                let mut label = h.name.clone();
                if !h.profiles.is_empty() {
                    label.push_str(" ›");
                }
                let name_fg = if launchable {
                    theme::TEXT
                } else {
                    theme::OVERLAY0
                };
                let left = vec![
                    Span::styled("  ", Style::default().bg(rbg)),
                    Span::styled(
                        chrome::pad_right(&label, 18),
                        Style::default().fg(name_fg).bg(rbg).add_modifier(if sel {
                            Modifier::BOLD
                        } else {
                            Modifier::empty()
                        }),
                    ),
                    Span::styled("  ", Style::default().bg(rbg)),
                    Span::styled(
                        h.description.clone(),
                        Style::default().fg(theme::SUBTEXT0).bg(rbg),
                    ),
                ];
                let right = if !launchable {
                    vec![Span::styled(
                        "missing",
                        Style::default().fg(theme::RED).bg(rbg),
                    )]
                } else if !h.profiles.is_empty() {
                    vec![Span::styled(
                        format!("{} profiles", h.profiles.len()),
                        Style::default().fg(theme::OVERLAY0).bg(rbg),
                    )]
                } else {
                    Vec::new()
                };
                lines.push(chrome::compose_split_row(
                    left,
                    right,
                    sel,
                    theme::BASE,
                    width,
                ));
            }
            frame.render_widget(
                Paragraph::new(lines).style(Style::default().bg(theme::BASE)),
                body_area,
            );
        }
    }

    // Detail footer
    if let Some(da) = detail_area {
        let dspan = if state.picking_profile
            && let Some(h) = state.selected_harness()
        {
            match state.profile_rows(h).get(state.selected_profile) {
                Some(ProfileRow::Default) => vec![Span::styled(
                    format!("Default  plain {} launch", h.name),
                    Style::default().fg(theme::SUBTEXT0).bg(theme::MANTLE),
                )],
                Some(ProfileRow::Profile(p)) => vec![Span::styled(
                    format!("{}  {}", p.name, p.display_name),
                    Style::default().fg(theme::SUBTEXT0).bg(theme::MANTLE),
                )],
                None => vec![Span::styled(
                    "Type to filter the profile list.",
                    Style::default().fg(theme::OVERLAY0).bg(theme::MANTLE),
                )],
            }
        } else if let Some(h) = state.selected_harness() {
            vec![Span::styled(
                format!("{}  {}", h.name, h.description),
                Style::default().fg(theme::SUBTEXT0).bg(theme::MANTLE),
            )]
        } else {
            vec![Span::styled(
                "Type to filter the harness list.",
                Style::default().fg(theme::OVERLAY0).bg(theme::MANTLE),
            )]
        };
        chrome::render_detail_lines(frame, da, vec![dspan]);
    }

    let back_lbl = if state.picking_profile {
        "back"
    } else {
        "close"
    };
    chrome::render_hints_bar(
        frame,
        hints_area,
        &[
            ("↑↓", "move"),
            ("type", "filter"),
            ("Enter", "open"),
            ("Ctrl-r", "refresh"),
            ("Esc", back_lbl),
        ],
    );
}

#[cfg(test)]
mod tests {
    use super::*;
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
        ]
    }

    #[test]
    fn search_first_profile_drilldown_and_launch() {
        let mut state = AgentsViewState::new();
        state.set_harnesses(sample_harnesses());

        assert_eq!(state.handle_key(key(KeyCode::Enter)), AgentsAction::None);
        assert!(state.picking_profile);
        state.handle_key(key(KeyCode::Down));
        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            AgentsAction::LaunchAgent {
                agent: "claude".into(),
                profile: Some("work".into()),
            }
        );

        // Search-first typing filters immediately
        for ch in "codex".chars() {
            state.handle_key(key(KeyCode::Char(ch)));
        }
        assert_eq!(state.filtered_harnesses().len(), 1);
        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            AgentsAction::LaunchAgent {
                agent: "codex".into(),
                profile: None,
            }
        );
    }

    #[test]
    fn renders_clean_single_column_list() {
        let mut state = AgentsViewState::new();
        state.set_harnesses(sample_harnesses());

        let mut term = Terminal::new(TestBackend::new(90, 20)).unwrap();
        term.draw(|f| state.render(f, f.area())).unwrap();
        let buf = term.backend().buffer();
        let text: String = (0..20)
            .map(|y| (0..90).map(|x| buf[(x, y)].symbol()).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("Agents"));
        assert!(text.contains("claude ›"));
        assert!(text.contains("Anthropic Claude Code"));
    }
}
