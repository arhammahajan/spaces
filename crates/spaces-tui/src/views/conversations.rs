use std::collections::BTreeSet;
use std::time::{SystemTime, UNIX_EPOCH};

use crossterm::event::{KeyCode, KeyEvent};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{List, ListItem, ListState, Paragraph};
use spaces_types::{ConversationEntry, ConversationSearchHit, SnippetSpan};

use crate::theme;
use crate::widgets::chrome::{self, TextInput};
use crate::widgets::kitty_icons::{self, HarnessIconId};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum SearchScope {
    #[default]
    All,
    User,
    Titles,
}

impl SearchScope {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::User => "user",
            Self::Titles => "titles",
        }
    }

    pub const fn label(self) -> &'static str {
        self.as_str()
    }

    pub const fn next(self) -> Self {
        match self {
            Self::All => Self::User,
            Self::User => Self::Titles,
            Self::Titles => Self::All,
        }
    }
}

#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConversationsAction {
    None,
    OpenConversation(ConversationEntry),
    RunSearch {
        query: String,
        agent: Option<String>,
        scope: SearchScope,
    },
    Reindex {
        force: bool,
    },
    Refresh,
    Back,
}

#[derive(Debug, Clone, Default)]
pub struct ConversationsViewState {
    pub entries: Vec<ConversationEntry>,
    pub search_hits: Vec<ConversationSearchHit>,
    pub search_query: String,
    pub search_active: bool,
    pub agent_filter: Option<String>,
    pub scope: SearchScope,
    pub indexed_messages: u32,
    pub pending_sources: u32,
    pub reindexing: bool,
    pub selected: usize,
    pub list_state: ListState,
    pub loading: bool,
    pub searching: bool,
    /// When true, render embedded PNG brand icons via Kitty Unicode placeholders (`U+10EEEE`).
    pub kitty_icons: bool,
}

impl ConversationsViewState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_entries(&mut self, entries: Vec<ConversationEntry>) {
        self.entries = entries;
        self.loading = false;
        if let Some(filter) = &self.agent_filter
            && !self.available_agents().iter().any(|a| a == filter)
        {
            self.agent_filter = None;
        }
        self.clamp_selection();
    }

    pub fn set_search_hits(&mut self, hits: Vec<ConversationSearchHit>) {
        self.search_hits = hits;
        self.searching = false;
        self.selected = 0;
        self.clamp_selection();
    }

    pub fn set_index_stats(&mut self, indexed_messages: u32, pending_sources: u32) {
        self.indexed_messages = indexed_messages;
        self.pending_sources = pending_sources;
        self.reindexing = false;
    }

    pub fn showing_search_results(&self) -> bool {
        !self.search_hits.is_empty()
    }

    pub fn available_agents(&self) -> Vec<String> {
        let mut set = BTreeSet::new();
        for entry in &self.entries {
            let agent = canonical_agent(entry);
            if !agent.is_empty() {
                set.insert(agent);
            }
        }
        set.into_iter().collect()
    }

    /// Returns every distinct canonical agent present in loaded entries or search hits.
    pub fn active_agents(&self) -> Vec<String> {
        let mut set = BTreeSet::new();
        for entry in &self.entries {
            let agent = canonical_agent(entry);
            if !agent.is_empty() {
                set.insert(agent);
            }
        }
        for hit in &self.search_hits {
            let agent = canonical_agent(&hit.conversation);
            if !agent.is_empty() {
                set.insert(agent);
            }
        }
        set.into_iter().collect()
    }

    pub fn visible_entries(&self) -> Vec<&ConversationEntry> {
        self.entries
            .iter()
            .filter(|entry| self.matches_agent_filter(entry))
            .collect()
    }

    pub fn visible_search_hits(&self) -> Vec<&ConversationSearchHit> {
        self.search_hits
            .iter()
            .filter(|hit| self.matches_agent_filter(&hit.conversation))
            .collect()
    }

    pub fn visible_len(&self) -> usize {
        if self.showing_search_results() {
            self.visible_search_hits().len()
        } else {
            self.visible_entries().len()
        }
    }

    pub fn selected_conversation(&self) -> Option<&ConversationEntry> {
        if self.showing_search_results() {
            self.visible_search_hits()
                .get(self.selected)
                .map(|hit| &hit.conversation)
        } else {
            self.visible_entries().get(self.selected).copied()
        }
    }

    fn matches_agent_filter(&self, entry: &ConversationEntry) -> bool {
        let Some(filter) = &self.agent_filter else {
            return true;
        };
        canonical_agent(entry).eq_ignore_ascii_case(filter)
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

    fn cycle_agent_filter(&mut self) {
        let agents = self.available_agents();
        if agents.is_empty() {
            self.agent_filter = None;
            self.clamp_selection();
            return;
        }
        self.agent_filter = match &self.agent_filter {
            None => Some(agents[0].clone()),
            Some(current) => {
                if let Some(pos) = agents.iter().position(|a| a == current) {
                    if pos + 1 < agents.len() {
                        Some(agents[pos + 1].clone())
                    } else {
                        None
                    }
                } else {
                    Some(agents[0].clone())
                }
            }
        };
        self.selected = 0;
        self.clamp_selection();
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> ConversationsAction {
        if self.search_active {
            return self.handle_search_key(key);
        }

        match key.code {
            KeyCode::Char('/') => {
                self.search_active = true;
                ConversationsAction::None
            }
            KeyCode::Char('j') | KeyCode::Down => {
                self.move_selection(1);
                ConversationsAction::None
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.move_selection(-1);
                ConversationsAction::None
            }
            KeyCode::Enter => {
                if let Some(entry) = self.selected_conversation() {
                    ConversationsAction::OpenConversation(entry.clone())
                } else {
                    ConversationsAction::None
                }
            }
            KeyCode::Char('a') => {
                self.cycle_agent_filter();
                ConversationsAction::None
            }
            KeyCode::Char('s') => {
                self.scope = self.scope.next();
                let query = self.search_query.trim().to_owned();
                if !query.is_empty() {
                    self.searching = true;
                    ConversationsAction::RunSearch {
                        query,
                        agent: self.agent_filter.clone(),
                        scope: self.scope,
                    }
                } else {
                    ConversationsAction::None
                }
            }
            KeyCode::Char('R') => {
                self.reindexing = true;
                ConversationsAction::Reindex { force: true }
            }
            KeyCode::Char('r') => ConversationsAction::Refresh,
            KeyCode::Esc => {
                if !self.search_hits.is_empty() || !self.search_query.is_empty() {
                    self.search_hits.clear();
                    self.search_query.clear();
                    self.searching = false;
                    self.selected = 0;
                    self.clamp_selection();
                    ConversationsAction::None
                } else {
                    ConversationsAction::Back
                }
            }
            KeyCode::Char('q') => ConversationsAction::Back,
            _ => ConversationsAction::None,
        }
    }

    fn handle_search_key(&mut self, key: KeyEvent) -> ConversationsAction {
        match key.code {
            KeyCode::Enter => {
                self.search_active = false;
                let query = self.search_query.trim().to_owned();
                if query.is_empty() {
                    self.search_hits.clear();
                    self.searching = false;
                    self.selected = 0;
                    self.clamp_selection();
                    ConversationsAction::None
                } else {
                    self.searching = true;
                    ConversationsAction::RunSearch {
                        query,
                        agent: self.agent_filter.clone(),
                        scope: self.scope,
                    }
                }
            }
            KeyCode::Esc => {
                self.search_active = false;
                self.search_query.clear();
                self.search_hits.clear();
                self.searching = false;
                self.selected = 0;
                self.clamp_selection();
                ConversationsAction::None
            }
            _ => {
                let mut input = TextInput::new(&self.search_query);
                if input.handle_key(key) {
                    self.search_query = input.value;
                }
                ConversationsAction::None
            }
        }
    }

    pub fn render(&mut self, frame: &mut Frame, area: Rect) {
        render_conversations(frame, area, self);
    }
}

pub fn render_conversations(frame: &mut Frame, area: Rect, state: &mut ConversationsViewState) {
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

    let agent_label = state
        .agent_filter
        .as_deref()
        .map(|a| format!("agent: {} {a}", theme::harness_icon(a)))
        .unwrap_or_else(|| "agent: all".to_owned());

    let mut right_header = vec![
        Span::styled(
            format!("[scope: {}]", state.scope.label()),
            if state.scope != SearchScope::All {
                theme::active_pill()
            } else {
                theme::inactive_pill()
            },
        ),
        Span::raw(" "),
        Span::styled(
            format!(" {agent_label} "),
            if state.agent_filter.is_some() {
                theme::active_pill()
            } else {
                theme::inactive_pill()
            },
        ),
    ];
    if state.reindexing {
        right_header.push(Span::styled(
            " reindexing… ",
            Style::default().fg(theme::YELLOW),
        ));
    } else if state.searching {
        right_header.push(Span::styled(
            " searching… ",
            Style::default().fg(theme::YELLOW),
        ));
    } else if state.loading {
        right_header.push(Span::styled(" loading… ", theme::muted()));
    }

    let mut left_header = vec![
        Span::styled(" Conversations ", theme::accent()),
        Span::styled(format!("({})", state.entries.len()), theme::muted()),
    ];
    if state.indexed_messages > 0 || state.pending_sources > 0 {
        left_header.push(Span::styled(" · ", theme::muted()));
        left_header.push(Span::styled(
            format!("{} msgs", state.indexed_messages),
            theme::subtext(),
        ));
        if state.pending_sources > 0 {
            left_header.push(Span::styled(
                format!(" · {} pending", state.pending_sources),
                Style::default().fg(theme::YELLOW),
            ));
        }
    }

    chrome::render_header_bar(frame, header_area, left_header, right_header);

    let search_input = TextInput::new(&state.search_query);
    let count_label = if state.showing_search_results() {
        format!("{} hits ", state.visible_search_hits().len())
    } else {
        format!("{} shown ", state.visible_entries().len())
    };
    chrome::render_search_bar(
        frame,
        search_area,
        &search_input,
        state.search_active,
        "press / to search conversations (FTS)…",
        vec![Span::styled(count_label, theme::muted())],
    );

    chrome::render_rule(frame, top_rule);

    let now_ms = current_time_ms();
    if state.loading && state.entries.is_empty() {
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                " Loading conversations…",
                theme::muted(),
            ))),
            body_area,
        );
    } else if state.showing_search_results() {
        let hits = state.visible_search_hits();
        if hits.is_empty() {
            frame.render_widget(
                Paragraph::new(Line::from(Span::styled(
                    " No matching search hits for the current agent filter.",
                    theme::muted(),
                ))),
                body_area,
            );
        } else {
            let kitty_icons = state.kitty_icons;
            let items: Vec<ListItem<'static>> = hits
                .into_iter()
                .map(|hit| build_search_hit_item(hit, now_ms, kitty_icons))
                .collect();
            let list = List::new(items).highlight_style(row_highlight_style());
            frame.render_stateful_widget(list, body_area, &mut state.list_state);
        }
    } else {
        let entries = state.visible_entries();
        if entries.is_empty() {
            let empty_msg = if state.agent_filter.is_some() {
                " No conversations for the selected agent filter. Press 'a' to cycle."
            } else {
                " No conversations found. Press 'r' to refresh."
            };
            frame.render_widget(
                Paragraph::new(Line::from(Span::styled(empty_msg, theme::muted()))),
                body_area,
            );
        } else {
            let kitty_icons = state.kitty_icons;
            let items: Vec<ListItem<'static>> = entries
                .into_iter()
                .map(|entry| build_entry_item(entry, now_ms, kitty_icons))
                .collect();
            let list = List::new(items).highlight_style(row_highlight_style());
            frame.render_stateful_widget(list, body_area, &mut state.list_state);
        }
    }

    chrome::render_rule(frame, bottom_rule);

    let hints: &[(&str, &str)] = if state.search_active {
        &[("Enter", "search"), ("Esc", "cancel")]
    } else {
        &[
            ("j/k", "move"),
            ("Enter", "resume"),
            ("/", "search"),
            ("s", "scope"),
            ("a", "agent"),
            ("r", "refresh"),
            ("R", "reindex"),
            ("Esc/q", "back"),
        ]
    };
    chrome::render_hints_bar(frame, hints_area, hints);
}

/// Background-only row highlight so per-span foreground colors (including Kitty
/// graphics image IDs encoded in RGB foreground color) are preserved on the selected row.
fn row_highlight_style() -> Style {
    Style::default().bg(theme::SURFACE0)
}

fn build_icon_prefixes(agent: &str, kitty_icons: bool) -> (Vec<Span<'static>>, Vec<Span<'static>>) {
    if kitty_icons {
        let icon = HarnessIconId::from_agent(agent);
        let mut row0 = Vec::with_capacity(kitty_icons::ICON_COLS + 2);
        row0.push(Span::raw(" "));
        row0.extend(kitty_icons::placeholder_row_spans(icon, 0));
        row0.push(Span::raw(" "));

        let mut row1 = Vec::with_capacity(kitty_icons::ICON_COLS + 2);
        row1.push(Span::raw(" "));
        row1.extend(kitty_icons::placeholder_row_spans(icon, 1));
        row1.push(Span::raw(" "));
        (row0, row1)
    } else {
        let row0 = vec![
            Span::raw(" "),
            Span::styled(
                theme::harness_icon(agent),
                Style::default()
                    .fg(theme::harness_color(agent))
                    .add_modifier(Modifier::BOLD),
            ),
            Span::raw(" "),
        ];
        let row1 = vec![Span::raw("   ")];
        (row0, row1)
    }
}

fn build_entry_item(
    entry: &ConversationEntry,
    now_ms: i64,
    kitty_icons: bool,
) -> ListItem<'static> {
    let agent = canonical_agent(entry);
    let title = display_title(entry);
    let rel = format_relative_time(entry.effective_time_ms().0, now_ms);
    let project = short_project_path(&entry.cwd);

    let (mut line1, mut line2) = build_icon_prefixes(&agent, kitty_icons);
    let line2_prefix_len = line2.len();

    line1.push(Span::styled(title, theme::text()));
    if !rel.is_empty() {
        line1.push(Span::styled(format!("  {rel}"), theme::muted()));
    }

    let has_project = !project.is_empty();
    if has_project {
        line2.push(Span::styled(project, theme::subtext()));
    }
    if !entry.branch.is_empty() {
        if has_project {
            line2.push(Span::styled(" · ", theme::muted()));
        }
        line2.push(Span::styled(
            format!("⎇ {}", entry.branch),
            Style::default().fg(theme::TEAL),
        ));
    }
    if entry.message_count > 0 {
        if line2.len() > line2_prefix_len {
            line2.push(Span::styled(" · ", theme::muted()));
        }
        line2.push(Span::styled(
            format!("{} msgs", entry.message_count),
            theme::muted(),
        ));
    }

    ListItem::new(vec![Line::from(line1), Line::from(line2)])
}

fn build_search_hit_item(
    hit: &ConversationSearchHit,
    now_ms: i64,
    kitty_icons: bool,
) -> ListItem<'static> {
    let entry = &hit.conversation;
    let agent = canonical_agent(entry);
    let title = display_title(entry);
    let rel = format_relative_time(entry.effective_time_ms().0, now_ms);
    let project = short_project_path(&entry.cwd);

    let (mut line1, mut line2) = build_icon_prefixes(&agent, kitty_icons);

    line1.push(Span::styled(title, theme::text()));
    if !project.is_empty() {
        line1.push(Span::styled(format!("  {project}"), theme::subtext()));
    }
    if !rel.is_empty() {
        line1.push(Span::styled(format!("  {rel}"), theme::muted()));
    }

    let role_tag = if !hit.match_role.trim().is_empty() {
        hit.match_role.trim()
    } else if !hit.match_kind.trim().is_empty() {
        hit.match_kind.trim()
    } else {
        "match"
    };
    line2.push(Span::styled(
        format!("{role_tag}: "),
        Style::default()
            .fg(theme::LAVENDER)
            .add_modifier(Modifier::BOLD),
    ));
    line2.extend(highlighted_snippet_spans(
        &hit.snippet,
        &hit.snippet_highlights,
    ));

    ListItem::new(vec![Line::from(line1), Line::from(line2)])
}

/// Splits `snippet` into spans, highlighting character ranges from `highlights` in `theme::YELLOW`.
pub fn highlighted_snippet_spans(snippet: &str, highlights: &[SnippetSpan]) -> Vec<Span<'static>> {
    let chars: Vec<char> = snippet.chars().collect();
    if chars.is_empty() {
        return vec![Span::styled("(no snippet)", theme::muted())];
    }

    let mut ranges: Vec<(usize, usize)> = highlights
        .iter()
        .filter_map(|span| {
            let start = (span.start as usize).min(chars.len());
            let end = (span.end as usize).min(chars.len());
            (start < end).then_some((start, end))
        })
        .collect();
    ranges.sort_by_key(|&(start, end)| (start, end));

    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(ranges.len());
    for (start, end) in ranges {
        if let Some(last) = merged.last_mut()
            && start <= last.1
        {
            last.1 = last.1.max(end);
            continue;
        }
        merged.push((start, end));
    }

    if merged.is_empty() {
        return vec![Span::styled(snippet.to_owned(), theme::subtext())];
    }

    let highlight_style = Style::default()
        .fg(theme::YELLOW)
        .add_modifier(Modifier::BOLD);

    let mut spans = Vec::new();
    let mut cursor = 0usize;
    for (start, end) in merged {
        if cursor < start {
            let plain: String = chars[cursor..start].iter().collect();
            spans.push(Span::styled(plain, theme::subtext()));
        }
        let hit_text: String = chars[start..end].iter().collect();
        spans.push(Span::styled(hit_text, highlight_style));
        cursor = end;
    }
    if cursor < chars.len() {
        let tail: String = chars[cursor..].iter().collect();
        spans.push(Span::styled(tail, theme::subtext()));
    }
    spans
}

fn canonical_agent(entry: &ConversationEntry) -> String {
    let agent = entry.agent.trim();
    if !agent.is_empty() {
        agent.to_ascii_lowercase()
    } else {
        let app = entry.app.trim();
        if !app.is_empty() {
            app.to_ascii_lowercase()
        } else {
            "agent".to_owned()
        }
    }
}

fn display_title(entry: &ConversationEntry) -> String {
    if !entry.title.trim().is_empty() {
        entry.title.trim().to_owned()
    } else if !entry.preview.trim().is_empty() {
        entry.preview.trim().to_owned()
    } else {
        entry.resume_session_id().to_owned()
    }
}

fn short_project_path(cwd: &str) -> String {
    let trimmed = cwd.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    let parts: Vec<&str> = trimmed.split('/').filter(|p| !p.is_empty()).collect();
    match parts.len() {
        0 => String::new(),
        1 => parts[0].to_owned(),
        n => format!("{}/{}", parts[n - 2], parts[n - 1]),
    }
}

fn current_time_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn format_relative_time(ts_ms: i64, now_ms: i64) -> String {
    if ts_ms <= 0 || now_ms <= 0 {
        return String::new();
    }
    let delta_secs = now_ms.saturating_sub(ts_ms).max(0) / 1000;
    if delta_secs < 60 {
        "just now".to_owned()
    } else if delta_secs < 3600 {
        format!("{}m ago", delta_secs / 60)
    } else if delta_secs < 86_400 {
        format!("{}h ago", delta_secs / 3600)
    } else {
        format!("{}d ago", delta_secs / 86_400)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossterm::event::KeyModifiers;
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;
    use spaces_types::TimestampMs;

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    fn sample_entries() -> Vec<ConversationEntry> {
        vec![
            ConversationEntry {
                agent: "claude".into(),
                id: "conv-1".into(),
                app: "Claude Code".into(),
                title: "Refactor daemon RPC".into(),
                cwd: "/home/dev/spaces".into(),
                branch: "feat/rpc".into(),
                updated_at_ms: TimestampMs(1_700_000_000_000),
                message_count: 14,
                ..ConversationEntry::default()
            },
            ConversationEntry {
                agent: "codex".into(),
                id: "conv-2".into(),
                app: "Codex".into(),
                title: "Fix worktree prune".into(),
                cwd: "/home/dev/spaces".into(),
                branch: "main".into(),
                updated_at_ms: TimestampMs(1_700_000_100_000),
                message_count: 6,
                ..ConversationEntry::default()
            },
        ]
    }

    #[test]
    fn snippet_highlights_split_and_merge_safely() {
        let spans = highlighted_snippet_spans(
            "Refactor daemon RPC handler",
            &[
                SnippetSpan { start: 9, end: 15 },
                SnippetSpan { start: 13, end: 19 },
                SnippetSpan {
                    start: 50,
                    end: 100,
                },
            ],
        );
        assert_eq!(spans.len(), 3);
        assert_eq!(spans[0].content, "Refactor ");
        assert_eq!(spans[1].content, "daemon RPC");
        assert_eq!(spans[1].style.fg, Some(theme::YELLOW));
        assert_eq!(spans[2].content, " handler");
    }

    #[test]
    fn keybindings_navigation_filter_and_search() {
        let mut state = ConversationsViewState::new();
        state.set_entries(sample_entries());

        assert_eq!(state.selected, 0);
        assert_eq!(
            state.handle_key(key(KeyCode::Char('j'))),
            ConversationsAction::None
        );
        assert_eq!(state.selected, 1);
        assert_eq!(
            state.handle_key(key(KeyCode::Char('k'))),
            ConversationsAction::None
        );
        assert_eq!(state.selected, 0);

        // Cycle agent filter: None -> claude -> codex -> None
        state.handle_key(key(KeyCode::Char('a')));
        assert_eq!(state.agent_filter.as_deref(), Some("claude"));
        assert_eq!(state.visible_entries().len(), 1);

        state.handle_key(key(KeyCode::Char('a')));
        assert_eq!(state.agent_filter.as_deref(), Some("codex"));
        assert_eq!(state.visible_entries().len(), 1);

        // Open selected conversation
        let action = state.handle_key(key(KeyCode::Enter));
        assert_eq!(
            action,
            ConversationsAction::OpenConversation(sample_entries()[1].clone())
        );

        // Enter search mode, type query, submit
        state.handle_key(key(KeyCode::Char('/')));
        assert!(state.search_active);
        for ch in "rpc".chars() {
            state.handle_key(key(KeyCode::Char(ch)));
        }
        assert_eq!(state.search_query, "rpc");
        let run = state.handle_key(key(KeyCode::Enter));
        assert_eq!(
            run,
            ConversationsAction::RunSearch {
                query: "rpc".into(),
                agent: Some("codex".into()),
                scope: SearchScope::All,
            }
        );
        assert!(!state.search_active);
        assert!(state.searching);

        // 's' cycles scope and re-runs active search query
        let rerun = state.handle_key(key(KeyCode::Char('s')));
        assert_eq!(state.scope, SearchScope::User);
        assert_eq!(
            rerun,
            ConversationsAction::RunSearch {
                query: "rpc".into(),
                agent: Some("codex".into()),
                scope: SearchScope::User,
            }
        );

        let rerun_titles = state.handle_key(key(KeyCode::Char('s')));
        assert_eq!(state.scope, SearchScope::Titles);
        assert_eq!(
            rerun_titles,
            ConversationsAction::RunSearch {
                query: "rpc".into(),
                agent: Some("codex".into()),
                scope: SearchScope::Titles,
            }
        );

        // Esc clears search query first, second Esc returns Back
        assert_eq!(
            state.handle_key(key(KeyCode::Esc)),
            ConversationsAction::None
        );
        assert!(state.search_query.is_empty());

        // 's' without active query cycles scope without emitting RunSearch
        assert_eq!(
            state.handle_key(key(KeyCode::Char('s'))),
            ConversationsAction::None
        );
        assert_eq!(state.scope, SearchScope::All);

        // 'R' emits force Reindex
        assert_eq!(
            state.handle_key(key(KeyCode::Char('R'))),
            ConversationsAction::Reindex { force: true }
        );
        assert!(state.reindexing);
        state.set_index_stats(420, 3);
        assert!(!state.reindexing);
        assert_eq!(state.indexed_messages, 420);
        assert_eq!(state.pending_sources, 3);

        assert_eq!(
            state.handle_key(key(KeyCode::Esc)),
            ConversationsAction::Back
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Char('r'))),
            ConversationsAction::Refresh
        );
    }

    #[test]
    fn renders_entries_and_search_hits_on_test_backend() {
        let mut state = ConversationsViewState::new();
        state.set_entries(sample_entries());
        state.set_index_stats(256, 2);

        let backend = TestBackend::new(110, 20);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal
            .draw(|frame| state.render(frame, frame.area()))
            .unwrap();

        let buf = terminal.backend().buffer();
        let text: String = (0..20)
            .map(|y| (0..110).map(|x| buf[(x, y)].symbol()).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("Conversations"));
        assert!(text.contains("256 msgs"));
        assert!(text.contains("2 pending"));
        assert!(text.contains("[scope: all]"));
        assert!(text.contains("Refactor daemon RPC"));
        assert!(text.contains(&format!(
            " {} Refactor daemon RPC",
            theme::harness_icon("claude")
        )));
        assert!(text.contains(&format!(
            " {} Fix worktree prune",
            theme::harness_icon("codex")
        )));
        assert!(!text.contains("[claude]"));
        assert!(!text.contains("[codex]"));

        // Switch to search hits view
        state.search_query = "daemon".into();
        state.set_search_hits(vec![ConversationSearchHit {
            conversation: sample_entries()[0].clone(),
            match_kind: "message".into(),
            match_role: "user".into(),
            snippet: "Refactor daemon RPC".into(),
            snippet_highlights: vec![SnippetSpan { start: 9, end: 15 }],
            score: 1.0,
        }]);
        terminal
            .draw(|frame| state.render(frame, frame.area()))
            .unwrap();
        let buf = terminal.backend().buffer();
        let hit_text: String = (0..20)
            .map(|y| (0..110).map(|x| buf[(x, y)].symbol()).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(hit_text.contains("1 hits"));
        assert!(hit_text.contains(&format!(
            " {} Refactor daemon RPC",
            theme::harness_icon("claude")
        )));
        assert!(!hit_text.contains("[claude]"));
        assert!(hit_text.contains("user:"));
    }

    #[test]
    fn renders_kitty_unicode_placeholder_icons_and_preserves_image_id_on_selected_row() {
        let mut state = ConversationsViewState::new();
        state.kitty_icons = true;
        state.set_entries(sample_entries());

        let backend = TestBackend::new(110, 20);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal
            .draw(|frame| state.render(frame, frame.area()))
            .unwrap();

        let buf = terminal.backend().buffer();
        // Body starts at row 3 (header=0, search=1, top_rule=2).
        // Row 3 & 4 are the selected Claude entry; row 5 & 6 are Codex.
        let claude_fg = HarnessIconId::Claude.fg_color();
        let codex_fg = HarnessIconId::Codex.fg_color();
        for col in 0..kitty_icons::ICON_COLS {
            let x = (1 + col) as u16;
            assert!(
                buf[(x, 3)]
                    .symbol()
                    .starts_with(kitty_icons::PLACEHOLDER_CHAR)
            );
            assert_eq!(buf[(x, 3)].fg, claude_fg);
            assert_eq!(buf[(x, 3)].bg, theme::SURFACE0);
            assert!(
                buf[(x, 4)]
                    .symbol()
                    .starts_with(kitty_icons::PLACEHOLDER_CHAR)
            );
            assert_eq!(buf[(x, 4)].fg, claude_fg);
            assert_eq!(buf[(x, 4)].bg, theme::SURFACE0);

            assert!(
                buf[(x, 5)]
                    .symbol()
                    .starts_with(kitty_icons::PLACEHOLDER_CHAR)
            );
            assert_eq!(buf[(x, 5)].fg, codex_fg);
            assert!(
                buf[(x, 6)]
                    .symbol()
                    .starts_with(kitty_icons::PLACEHOLDER_CHAR)
            );
            assert_eq!(buf[(x, 6)].fg, codex_fg);
        }
        // Title begins immediately after " " + 4 icon cells + " " (x = 6).
        let title_slice: String = (6..25).map(|x| buf[(x, 3)].symbol()).collect();
        assert_eq!(title_slice, "Refactor daemon RPC");
    }
}
