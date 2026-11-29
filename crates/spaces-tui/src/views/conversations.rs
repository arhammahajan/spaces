use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use spaces_types::{ConversationEntry, ConversationSearchHit, SnippetSpan, Space, Status};
use unicode_width::UnicodeWidthStr;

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
    OpenConversation {
        entry: ConversationEntry,
        force_new_tab: bool,
    },
    FocusLivePane {
        session: String,
        window_id: String,
        pane_id: String,
    },
    RunSearch {
        query: String,
        agent: Option<String>,
        scope: SearchScope,
        include_archived: bool,
    },
    Reindex {
        force: bool,
    },
    Refresh {
        include_archived: bool,
    },
    Back,
}

#[derive(Debug, Clone)]
struct LivePaneRef {
    space: String,
    window_id: String,
    pane_id: String,
    status: Status,
}

#[derive(Debug, Clone)]
struct ConvItem<'a> {
    entry: &'a ConversationEntry,
    live: Option<LivePaneRef>,
    fuzzy_score: i32,
    title_highlights: Vec<usize>,
    hit: Option<&'a ConversationSearchHit>,
}

impl<'a> ConvItem<'a> {
    fn space_name(&self) -> &str {
        if let Some(lp) = &self.live {
            &lp.space
        } else {
            self.entry.space.trim()
        }
    }
}

#[derive(Debug, Clone)]
pub struct ConversationsViewState {
    pub entries: Vec<ConversationEntry>,
    pub spaces: Vec<Space>,
    pub search_hits: Vec<ConversationSearchHit>,
    pub search_query: String,
    pub search_cursor: usize,
    /// Search-first view: always true so typing filters immediately.
    pub search_active: bool,
    pub agent_filter: Option<String>,
    pub workspace_only: bool,
    pub include_archived: bool,
    pub scope: SearchScope,
    pub indexed_messages: u32,
    pub pending_sources: u32,
    pub reindexing: bool,
    pub selected: usize,
    pub loading: bool,
    pub searching: bool,
    pub current_cwd: String,
    /// When true, render embedded PNG brand icons via Kitty Unicode placeholders (`U+10EEEE`).
    pub kitty_icons: bool,
}

impl Default for ConversationsViewState {
    fn default() -> Self {
        Self {
            entries: Vec::new(),
            spaces: Vec::new(),
            search_hits: Vec::new(),
            search_query: String::new(),
            search_cursor: 0,
            search_active: true,
            agent_filter: None,
            workspace_only: false,
            include_archived: false,
            scope: SearchScope::All,
            indexed_messages: 0,
            pending_sources: 0,
            reindexing: false,
            selected: 0,
            loading: false,
            searching: false,
            current_cwd: String::new(),
            kitty_icons: false,
        }
    }
}

impl ConversationsViewState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_spaces(&mut self, spaces: Vec<Space>) {
        if let Some(cur) = spaces
            .iter()
            .find(|s| s.is_current)
            .or_else(|| spaces.first())
            && !cur.cwd.trim().is_empty()
        {
            self.current_cwd = cur.cwd.trim().to_owned();
        }
        self.spaces = spaces;
    }

    pub fn set_entries(&mut self, entries: Vec<ConversationEntry>) {
        let prev_key = self.selected_conv_key();
        self.entries = entries;
        self.loading = false;
        if let Some(filter) = &self.agent_filter
            && !self.harness_pills().iter().any(|p| p == filter)
        {
            self.agent_filter = None;
        }
        self.restore_selection(prev_key.as_deref());
    }

    pub fn set_search_hits(&mut self, hits: Vec<ConversationSearchHit>) {
        self.search_hits = hits;
        self.searching = false;
        self.clamp_selection();
    }

    pub fn set_index_stats(&mut self, indexed_messages: u32, pending_sources: u32) {
        self.indexed_messages = indexed_messages;
        self.pending_sources = pending_sources;
        self.reindexing = false;
    }

    fn selected_conv_key(&self) -> Option<String> {
        let items = self.visible_items();
        items
            .get(self.selected)
            .map(|it| conv_key(&canonical_agent(it.entry), &it.entry.id))
    }

    fn restore_selection(&mut self, prev_key: Option<&str>) {
        let items = self.visible_items();
        if items.is_empty() {
            self.selected = 0;
            return;
        }
        if let Some(key) = prev_key
            && let Some(pos) = items
                .iter()
                .position(|it| conv_key(&canonical_agent(it.entry), &it.entry.id) == key)
        {
            self.selected = pos;
            return;
        }
        if self.selected >= items.len() {
            self.selected = items.len() - 1;
        }
    }

    /// Returns harness filter pills ordered by conversation count desc, recency desc, name asc.
    /// Empty string `""` represents `"all"`.
    pub fn harness_pills(&self) -> Vec<String> {
        let mut stats: BTreeMap<String, (usize, i64)> = BTreeMap::new();
        for entry in &self.entries {
            if !self.include_archived && entry.archived {
                continue;
            }
            let agent = canonical_agent(entry);
            if agent.is_empty() {
                continue;
            }
            let st = stats.entry(agent).or_insert((0, 0));
            st.0 += 1;
            st.1 = st.1.max(entry.effective_time_ms().0);
        }
        let mut agents: Vec<(String, usize, i64)> =
            stats.into_iter().map(|(a, (c, t))| (a, c, t)).collect();
        agents.sort_by(|a, b| {
            b.1.cmp(&a.1)
                .then_with(|| b.2.cmp(&a.2))
                .then_with(|| a.0.cmp(&b.0))
        });

        let mut pills = Vec::with_capacity(agents.len() + 1);
        pills.push(String::new());
        pills.extend(agents.into_iter().map(|(a, _, _)| a));
        pills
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

    fn live_panes_map(&self) -> HashMap<String, LivePaneRef> {
        let mut live: HashMap<String, LivePaneRef> = HashMap::new();
        for sp in &self.spaces {
            for p in &sp.panes {
                if p.is_dead || !p.is_agent() {
                    continue;
                }
                let mut sids = Vec::new();
                if !p.resume_session.trim().is_empty() {
                    sids.push(p.resume_session.trim().to_owned());
                }
                if let Some(h) = &p.hook
                    && !h.session_id.trim().is_empty()
                {
                    sids.push(h.session_id.trim().to_owned());
                }
                if sids.is_empty() {
                    continue;
                }
                let mut agents = Vec::new();
                if !p.app.trim().is_empty() {
                    agents.push(normalize_agent_id(&p.app));
                }
                if let Some(h) = &p.hook {
                    if !h.agent.trim().is_empty() {
                        agents.push(normalize_agent_id(&h.agent));
                    }
                    if !h.app.trim().is_empty() {
                        agents.push(normalize_agent_id(&h.app));
                    }
                }
                let r = LivePaneRef {
                    space: sp.name.clone(),
                    window_id: p.window_id.clone(),
                    pane_id: p.id.clone(),
                    status: p.status,
                };
                for a in &agents {
                    for sid in &sids {
                        let k = conv_key(a, sid);
                        live.entry(k)
                            .and_modify(|e| {
                                if r.status.priority() < e.status.priority() {
                                    *e = r.clone();
                                }
                            })
                            .or_insert_with(|| r.clone());
                    }
                }
            }
        }
        live
    }

    fn visible_items(&self) -> Vec<ConvItem<'_>> {
        let (inline_agent, tokens) = parse_query(&self.search_query);
        let active_agent = inline_agent
            .as_deref()
            .or(self.agent_filter.as_deref())
            .unwrap_or("");
        let ws_cwd = if self.workspace_only {
            self.current_cwd.trim()
        } else {
            ""
        };
        let live_map = self.live_panes_map();

        let passes = |c: &ConversationEntry| -> bool {
            if !self.include_archived && c.archived {
                return false;
            }
            if !active_agent.is_empty() {
                let ca = canonical_agent(c);
                let capp = normalize_agent_id(&c.app);
                if ca != active_agent && capp != active_agent {
                    return false;
                }
            }
            if !ws_cwd.is_empty() && !cwd_matches_workspace(&c.cwd, ws_cwd) {
                return false;
            }
            true
        };

        let lookup_live = |c: &ConversationEntry| -> Option<LivePaneRef> {
            if live_map.is_empty() {
                return None;
            }
            let a = canonical_agent(c);
            for sid in [c.id.trim(), c.resume_session_id()] {
                if sid.is_empty() {
                    continue;
                }
                if let Some(lp) = live_map.get(&conv_key(&a, sid)) {
                    return Some(lp.clone());
                }
            }
            None
        };

        if tokens.is_empty() {
            let mut items: Vec<ConvItem<'_>> = self
                .entries
                .iter()
                .filter(|c| passes(c))
                .map(|c| ConvItem {
                    entry: c,
                    live: lookup_live(c),
                    fuzzy_score: 0,
                    title_highlights: Vec::new(),
                    hit: None,
                })
                .collect();
            items.sort_by(|a, b| {
                b.entry
                    .effective_time_ms()
                    .cmp(&a.entry.effective_time_ms())
                    .then_with(|| b.live.is_some().cmp(&a.live.is_some()))
                    .then_with(|| a.entry.id.cmp(&b.entry.id))
            });
            return items;
        }

        let mut hit_by_key: HashMap<String, &ConversationSearchHit> = HashMap::new();
        if self.scope != SearchScope::Titles {
            for hit in &self.search_hits {
                let k = conv_key(&canonical_agent(&hit.conversation), &hit.conversation.id);
                hit_by_key.entry(k).or_insert(hit);
            }
        }

        let mut items: Vec<ConvItem<'_>> = Vec::new();
        let mut seen: HashMap<String, usize> = HashMap::new();

        for c in &self.entries {
            if !passes(c) {
                continue;
            }
            let Some((score, hl)) = fuzzy_score_conversation(c, &tokens) else {
                continue;
            };
            let k = conv_key(&canonical_agent(c), &c.id);
            let hit = hit_by_key.get(&k).copied();
            seen.insert(k, items.len());
            items.push(ConvItem {
                entry: c,
                live: lookup_live(c),
                fuzzy_score: score,
                title_highlights: hl,
                hit,
            });
        }

        if self.scope != SearchScope::Titles {
            for hit in &self.search_hits {
                if !passes(&hit.conversation) {
                    continue;
                }
                let k = conv_key(&canonical_agent(&hit.conversation), &hit.conversation.id);
                if let Some(&idx) = seen.get(&k) {
                    if items[idx].hit.is_none() {
                        items[idx].hit = Some(hit);
                    }
                    continue;
                }
                seen.insert(k, items.len());
                items.push(ConvItem {
                    entry: &hit.conversation,
                    live: lookup_live(&hit.conversation),
                    fuzzy_score: 0,
                    title_highlights: Vec::new(),
                    hit: Some(hit),
                });
            }
        }

        let rank = |it: &ConvItem<'_>| -> f64 {
            let mut s = it.fuzzy_score as f64;
            if let Some(h) = it.hit {
                s += (120.0 + h.score * 10.0).clamp(60.0, 600.0);
            }
            s
        };

        items.sort_by(|a, b| {
            rank(b)
                .total_cmp(&rank(a))
                .then_with(|| {
                    b.entry
                        .effective_time_ms()
                        .cmp(&a.entry.effective_time_ms())
                })
                .then_with(|| a.entry.id.cmp(&b.entry.id))
        });
        items
    }

    pub fn visible_len(&self) -> usize {
        self.visible_items().len()
    }

    pub fn clamp_selection(&mut self) {
        let len = self.visible_len();
        if len == 0 {
            self.selected = 0;
        } else if self.selected >= len {
            self.selected = len - 1;
        }
    }

    fn move_selection(&mut self, delta: isize) {
        let len = self.visible_len();
        if len == 0 {
            self.selected = 0;
            return;
        }
        self.selected = (self.selected as isize + delta).clamp(0, len as isize - 1) as usize;
    }

    fn cycle_harness_pill(&mut self, reverse: bool) {
        let pills = self.harness_pills();
        if pills.len() <= 1 {
            self.agent_filter = None;
            return;
        }
        let cur = self.agent_filter.as_deref().unwrap_or("");
        let idx = pills.iter().position(|p| p == cur).unwrap_or(0);
        let next = if reverse {
            (idx + pills.len() - 1) % pills.len()
        } else {
            (idx + 1) % pills.len()
        };
        self.agent_filter = if pills[next].is_empty() {
            None
        } else {
            Some(pills[next].clone())
        };
        self.selected = 0;
        self.clamp_selection();
    }

    fn has_active_filters(&self) -> bool {
        !self.search_query.trim().is_empty() || self.agent_filter.is_some() || self.workspace_only
    }

    fn trigger_search_if_needed(&mut self) -> ConversationsAction {
        let (inline_agent, tokens) = parse_query(&self.search_query);
        if tokens.is_empty() || self.scope == SearchScope::Titles {
            self.search_hits.clear();
            self.searching = false;
            return ConversationsAction::None;
        }
        self.searching = true;
        ConversationsAction::RunSearch {
            query: tokens.join(" "),
            agent: inline_agent.or_else(|| self.agent_filter.clone()),
            scope: self.scope,
            include_archived: self.include_archived,
        }
    }

    fn activate_selected(&self, force_new_tab: bool) -> ConversationsAction {
        let items = self.visible_items();
        let Some(it) = items.get(self.selected) else {
            return ConversationsAction::None;
        };
        if !force_new_tab && let Some(lp) = &it.live {
            return ConversationsAction::FocusLivePane {
                session: lp.space.clone(),
                window_id: lp.window_id.clone(),
                pane_id: lp.pane_id.clone(),
            };
        }
        ConversationsAction::OpenConversation {
            entry: it.entry.clone(),
            force_new_tab,
        }
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> ConversationsAction {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let alt = key.modifiers.contains(KeyModifiers::ALT);

        match key.code {
            KeyCode::Esc => {
                if self.has_active_filters() {
                    self.search_query.clear();
                    self.search_cursor = 0;
                    self.search_hits.clear();
                    self.searching = false;
                    self.agent_filter = None;
                    self.workspace_only = false;
                    self.selected = 0;
                    self.clamp_selection();
                    ConversationsAction::None
                } else {
                    ConversationsAction::Back
                }
            }
            KeyCode::Enter => self.activate_selected(false),
            KeyCode::Char('o') if ctrl => self.activate_selected(true),
            KeyCode::Up => {
                self.move_selection(-1);
                ConversationsAction::None
            }
            KeyCode::Char('p') if ctrl => {
                self.move_selection(-1);
                ConversationsAction::None
            }
            KeyCode::Down => {
                self.move_selection(1);
                ConversationsAction::None
            }
            KeyCode::Char('n') if ctrl => {
                self.move_selection(1);
                ConversationsAction::None
            }
            KeyCode::PageUp => {
                self.move_selection(-10);
                ConversationsAction::None
            }
            KeyCode::PageDown => {
                self.move_selection(10);
                ConversationsAction::None
            }
            KeyCode::Tab => {
                self.cycle_harness_pill(false);
                self.trigger_search_if_needed()
            }
            KeyCode::BackTab => {
                self.cycle_harness_pill(true);
                self.trigger_search_if_needed()
            }
            KeyCode::Char('s') if ctrl => {
                self.scope = self.scope.next();
                self.trigger_search_if_needed()
            }
            KeyCode::Char('c') if alt => {
                self.workspace_only = !self.workspace_only;
                self.selected = 0;
                self.clamp_selection();
                ConversationsAction::None
            }
            KeyCode::Char('a') if ctrl => {
                self.include_archived = !self.include_archived;
                self.selected = 0;
                self.clamp_selection();
                ConversationsAction::Refresh {
                    include_archived: self.include_archived,
                }
            }
            KeyCode::Char('r') if ctrl => ConversationsAction::Refresh {
                include_archived: self.include_archived,
            },
            KeyCode::Char('R') if ctrl => {
                self.reindexing = true;
                ConversationsAction::Reindex { force: true }
            }
            _ if !alt => {
                let mut input = TextInput {
                    value: self.search_query.clone(),
                    cursor: self.search_cursor.min(self.search_query.chars().count()),
                };
                if input.handle_key(key) {
                    let changed = input.value != self.search_query;
                    self.search_query = input.value;
                    self.search_cursor = input.cursor;
                    if changed {
                        self.selected = 0;
                        self.clamp_selection();
                        return self.trigger_search_if_needed();
                    }
                }
                ConversationsAction::None
            }
            _ => ConversationsAction::None,
        }
    }

    pub fn render(&mut self, frame: &mut Frame, area: Rect) {
        render_conversations(frame, area, self);
    }
}

pub fn render_conversations(frame: &mut Frame, area: Rect, state: &mut ConversationsViewState) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    chrome::fill_base(frame, area);
    state.clamp_selection();

    let items = state.visible_items();
    let show_dividers = area.height >= 12;
    let detail_lines: u16 = if area.height >= 16 {
        2
    } else if area.height >= 12 {
        1
    } else {
        0
    };

    let mut constraints = vec![Constraint::Length(1), Constraint::Length(1)];
    if show_dividers {
        constraints.push(Constraint::Length(1));
    }
    constraints.push(Constraint::Fill(1));
    if detail_lines > 0 {
        if show_dividers {
            constraints.push(Constraint::Length(1));
        }
        constraints.push(Constraint::Length(detail_lines));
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
    let detail_area = if detail_lines > 0 {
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

    render_header(frame, header_area, state);
    render_search(frame, search_area, state, items.len());
    render_body(frame, body_area, state, &items);

    if let Some(da) = detail_area {
        let dlines = build_detail_lines(state, &items, detail_lines as usize);
        chrome::render_detail_lines(frame, da, dlines);
    }

    let hints: &[(&str, &str)] = if area.width < 76 {
        &[
            ("↑↓", "move"),
            ("Enter", "open"),
            ("Tab", "harness"),
            ("Ctrl-s", "scope"),
            ("Esc", "clear/close"),
        ]
    } else {
        &[
            ("↑↓", "move"),
            ("Enter", "open"),
            ("Ctrl-o", "new tab"),
            ("Tab", "harness"),
            ("Alt-c", "workspace"),
            ("Ctrl-s", "scope"),
            ("Ctrl-a", "archived"),
            ("Ctrl-r", "refresh"),
            ("Esc", "clear/close"),
        ]
    };
    chrome::render_hints_bar(frame, hints_area, hints);
}

fn render_header(frame: &mut Frame, area: Rect, state: &ConversationsViewState) {
    let bg = theme::MANTLE;
    let visible_total = state
        .entries
        .iter()
        .filter(|c| state.include_archived || !c.archived)
        .count();
    let pills = state.harness_pills();
    let harness_count = pills.len().saturating_sub(1);

    let mut segs: Vec<Vec<Span<'static>>> = Vec::new();
    if state.loading && visible_total == 0 {
        segs.push(vec![Span::styled(
            "loading…",
            Style::default().fg(theme::YELLOW).bg(bg),
        )]);
    } else {
        let noun = if visible_total == 1 { "chat" } else { "chats" };
        segs.push(vec![Span::styled(
            format!("{visible_total} {noun}"),
            Style::default().fg(theme::SUBTEXT0).bg(bg),
        )]);
        if harness_count > 0 {
            let h_noun = if harness_count == 1 {
                "harness"
            } else {
                "harnesses"
            };
            segs.push(vec![Span::styled(
                format!("{harness_count} {h_noun}"),
                Style::default().fg(theme::OVERLAY0).bg(bg),
            )]);
        }
        if state.reindexing {
            segs.push(vec![Span::styled(
                "reindexing…",
                Style::default().fg(theme::YELLOW).bg(bg),
            )]);
        } else if state.pending_sources > 0 {
            segs.push(vec![Span::styled(
                format!("indexing ({} pending)", state.pending_sources),
                Style::default().fg(theme::YELLOW).bg(bg),
            )]);
        } else if state.indexed_messages > 0 {
            segs.push(vec![Span::styled(
                format!(
                    "{} msgs indexed",
                    format_compact_count(state.indexed_messages)
                ),
                Style::default().fg(theme::GREEN).bg(bg),
            )]);
        }
    }

    let mut left = vec![Span::styled(
        " Conversations",
        Style::default()
            .fg(theme::TEXT)
            .bg(bg)
            .add_modifier(Modifier::BOLD),
    )];
    if !segs.is_empty() {
        left.push(Span::styled("   ", Style::default().bg(bg)));
        left.extend(chrome::join_span_groups(segs, bg));
    }

    let (inline_agent, _) = parse_query(&state.search_query);
    let active_pill = inline_agent
        .as_deref()
        .or(state.agent_filter.as_deref())
        .unwrap_or("");

    // Show "all" plus top 5 harnesses (including active if beyond top 5).
    const MAX_PILLS: usize = 6;
    let mut shown: Vec<&str> = pills.iter().take(MAX_PILLS).map(String::as_str).collect();
    if pills.len() > MAX_PILLS && !active_pill.is_empty() && !shown.contains(&active_pill) {
        shown[MAX_PILLS - 1] = active_pill;
    }

    let mut right = Vec::new();
    for (i, p) in shown.iter().enumerate() {
        if i > 0 {
            right.push(Span::styled(" ", Style::default().bg(bg)));
        }
        let lbl = if p.is_empty() { "all" } else { p };
        if *p == active_pill {
            right.push(Span::styled(format!("[{lbl}]"), theme::active_pill()));
        } else {
            right.push(Span::styled(lbl.to_owned(), theme::inactive_pill()));
        }
    }
    right.push(Span::styled(" ", Style::default().bg(bg)));

    chrome::render_header_bar(frame, area, left, right);
}

fn render_search(
    frame: &mut Frame,
    area: Rect,
    state: &ConversationsViewState,
    match_count: usize,
) {
    let input = TextInput {
        value: state.search_query.clone(),
        cursor: state.search_cursor.min(state.search_query.chars().count()),
    };

    let mut right_groups: Vec<Vec<Span<'static>>> = Vec::new();
    if state.workspace_only {
        let ws = Path::new(&state.current_cwd)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("workspace");
        right_groups.push(vec![Span::styled(
            format!("cwd:{}", chrome::truncate_str(ws, 16)),
            Style::default().fg(theme::TEAL).bg(theme::BASE),
        )]);
    }
    if state.include_archived {
        right_groups.push(vec![Span::styled(
            "+archived",
            Style::default().fg(theme::MAUVE).bg(theme::BASE),
        )]);
    }
    let scope_col = if state.scope != SearchScope::All {
        theme::LAVENDER
    } else {
        theme::OVERLAY0
    };
    right_groups.push(vec![Span::styled(
        format!("scope:{}", state.scope.label()),
        Style::default().fg(scope_col).bg(theme::BASE),
    )]);
    if state.searching {
        right_groups.push(vec![Span::styled(
            "searching…",
            Style::default().fg(theme::YELLOW).bg(theme::BASE),
        )]);
    } else if state.has_active_filters() {
        let noun = if match_count == 1 { "match" } else { "matches" };
        right_groups.push(vec![Span::styled(
            format!("{match_count} {noun}"),
            Style::default().fg(theme::SUBTEXT0).bg(theme::BASE),
        )]);
    }

    let mut right = chrome::join_span_groups(right_groups, theme::BASE);
    if !right.is_empty() {
        right.push(Span::styled(" ", Style::default().bg(theme::BASE)));
    }

    chrome::render_search_bar(
        frame,
        area,
        &input,
        true,
        "Search titles, messages, paths… (@agent)",
        right,
    );
}

enum ConvRowKind {
    Primary(usize),
    KittyRow1(usize),
    Snippet(usize),
}

fn render_body(
    frame: &mut Frame,
    area: Rect,
    state: &ConversationsViewState,
    items: &[ConvItem<'_>],
) {
    let width = area.width as usize;
    let height = area.height as usize;
    if width == 0 || height == 0 {
        return;
    }

    if items.is_empty() {
        let msg = if state.loading {
            "Loading conversations…"
        } else if state.entries.is_empty() {
            "No conversations indexed yet. Press Ctrl-r to sync."
        } else {
            "No conversations match this query."
        };
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                format!("  {}", chrome::truncate_str(msg, width.saturating_sub(2))),
                theme::muted(),
            )))
            .style(Style::default().bg(theme::BASE)),
            area,
        );
        return;
    }

    let mut rows: Vec<ConvRowKind> = Vec::with_capacity(items.len() * 2);
    for (idx, it) in items.iter().enumerate() {
        rows.push(ConvRowKind::Primary(idx));
        if state.kitty_icons {
            rows.push(ConvRowKind::KittyRow1(idx));
        } else if let Some(hit) = it.hit
            && !hit.snippet.trim().is_empty()
        {
            rows.push(ConvRowKind::Snippet(idx));
        }
    }

    let sel_row = rows
        .iter()
        .position(|r| matches!(r, ConvRowKind::Primary(i) if *i == state.selected))
        .unwrap_or(0);
    let start = chrome::window_start(sel_row, rows.len(), height);
    let now_ms = current_time_ms();

    let mut lines = Vec::with_capacity(height);
    for i in 0..height {
        let idx = start + i;
        let Some(row_kind) = rows.get(idx) else {
            lines.push(Line::default().style(Style::default().bg(theme::BASE)));
            continue;
        };
        match row_kind {
            ConvRowKind::Primary(item_idx) => {
                let it = &items[*item_idx];
                let selected = *item_idx == state.selected;
                if state.kitty_icons {
                    lines.push(render_conv_kitty_row0(it, selected, now_ms, width));
                } else {
                    lines.push(render_conv_primary_row(it, selected, now_ms, width));
                }
            }
            ConvRowKind::KittyRow1(item_idx) => {
                let it = &items[*item_idx];
                let selected = *item_idx == state.selected;
                lines.push(render_conv_kitty_row1(it, selected, width));
            }
            ConvRowKind::Snippet(item_idx) => {
                let it = &items[*item_idx];
                let selected = *item_idx == state.selected;
                lines.push(render_conv_snippet_row(it, selected, width));
            }
        }
    }

    frame.render_widget(
        Paragraph::new(lines).style(Style::default().bg(theme::BASE)),
        area,
    );
}

fn conv_status_icon(it: &ConvItem<'_>) -> (&'static str, Color, bool) {
    if let Some(lp) = &it.live {
        match lp.status {
            Status::Working => ("◐", theme::YELLOW, true),
            Status::Done => ("✓", theme::GREEN, true),
            Status::Failed => ("✗", theme::RED, true),
            Status::NeedsYou => ("●", theme::BLUE, true),
            _ => ("·", theme::OVERLAY0, false),
        }
    } else {
        match it.entry.last_outcome.trim().to_ascii_lowercase().as_str() {
            "done" => ("✓", theme::GREEN, true),
            "failed" | "error" => ("✗", theme::RED, true),
            _ => ("·", theme::OVERLAY0, false),
        }
    }
}

fn render_conv_primary_row(
    it: &ConvItem<'_>,
    selected: bool,
    now_ms: i64,
    width: usize,
) -> Line<'static> {
    let bg = if selected {
        theme::SURFACE0
    } else {
        theme::BASE
    };
    let (icon, icon_col, icon_bold) = conv_status_icon(it);
    let agent = canonical_agent(it.entry);

    let age = chrome::format_relative_age(it.entry.effective_time_ms().0, now_ms);
    let age_str = if age.is_empty() {
        "   ".to_owned()
    } else {
        format!("{age:>3}")
    };

    let mut meta_groups: Vec<Vec<Span<'static>>> = Vec::new();
    let folder = format_conv_folder(&it.entry.cwd, width);
    if !folder.is_empty() && width >= 72 {
        meta_groups.push(vec![Span::styled(
            folder,
            Style::default().fg(theme::SUBTEXT0).bg(bg),
        )]);
    }
    let sp = it.space_name();
    if !sp.is_empty() && width >= 64 {
        meta_groups.push(vec![Span::styled(
            chrome::truncate_str(sp, 14),
            Style::default().fg(theme::OVERLAY0).bg(bg),
        )]);
    }
    // Single-cell harness glyph + accent color (preserving brand icon cue cleanly!)
    meta_groups.push(vec![Span::styled(
        theme::harness_icon(&agent),
        Style::default()
            .fg(theme::harness_color(&agent))
            .bg(bg)
            .add_modifier(Modifier::BOLD),
    )]);

    let mut right = chrome::join_span_groups(meta_groups, bg);
    right.push(Span::styled("  ", Style::default().bg(bg)));
    right.push(Span::styled(
        age_str,
        Style::default().fg(theme::OVERLAY0).bg(bg),
    ));

    let (title, has_title) = display_title_parts(it.entry);
    let title_fg = if has_title {
        theme::TEXT
    } else {
        theme::SUBTEXT0
    };
    let mut title_st = Style::default().fg(title_fg).bg(bg);
    if selected {
        title_st = title_st.add_modifier(Modifier::BOLD);
    }

    let mut left: Vec<Span<'static>> = vec![
        Span::styled("  ", Style::default().bg(bg)),
        Span::styled(
            icon,
            Style::default()
                .fg(icon_col)
                .bg(bg)
                .add_modifier(if icon_bold {
                    Modifier::BOLD
                } else {
                    Modifier::empty()
                }),
        ),
        Span::styled("  ", Style::default().bg(bg)),
    ];

    let inner_w = width.saturating_sub(3);
    let right_w = chrome::spans_width(&right) as usize;
    let title_budget = inner_w.saturating_sub(right_w + 7).max(10);

    if has_title && !it.title_highlights.is_empty() {
        let hl_st = Style::default()
            .fg(theme::LAVENDER)
            .bg(bg)
            .add_modifier(Modifier::BOLD);
        left.extend(chrome::highlighted_char_spans(
            &title,
            &it.title_highlights,
            title_budget,
            title_st,
            hl_st,
        ));
    } else {
        left.push(Span::styled(
            chrome::truncate_str(&title, title_budget),
            title_st,
        ));
    }

    chrome::compose_split_row(left, right, selected, theme::BASE, width)
}

fn render_conv_kitty_row0(
    it: &ConvItem<'_>,
    selected: bool,
    now_ms: i64,
    width: usize,
) -> Line<'static> {
    let bg = if selected {
        theme::SURFACE0
    } else {
        theme::BASE
    };
    let agent = canonical_agent(it.entry);
    let icon = HarnessIconId::from_agent(&agent);
    let (title, has_title) = display_title_parts(it.entry);
    let title_fg = if has_title {
        theme::TEXT
    } else {
        theme::SUBTEXT0
    };
    let mut title_st = Style::default().fg(title_fg).bg(bg);
    if selected {
        title_st = title_st.add_modifier(Modifier::BOLD);
    }

    let mut left: Vec<Span<'static>> = Vec::with_capacity(kitty_icons::ICON_COLS + 4);
    for span in kitty_icons::placeholder_row_spans(icon, 0) {
        left.push(Span::styled(span.content, span.style.bg(bg)));
    }
    left.push(Span::styled(" ", Style::default().bg(bg)));

    let age = chrome::format_relative_age(it.entry.effective_time_ms().0, now_ms);
    let right = if age.is_empty() {
        Vec::new()
    } else {
        vec![Span::styled(
            format!("{age:>3}"),
            Style::default().fg(theme::OVERLAY0).bg(bg),
        )]
    };

    let budget = width
        .saturating_sub(3 + kitty_icons::ICON_COLS + 1 + chrome::spans_width(&right) as usize + 2)
        .max(10);
    if has_title && !it.title_highlights.is_empty() {
        let hl_st = Style::default()
            .fg(theme::LAVENDER)
            .bg(bg)
            .add_modifier(Modifier::BOLD);
        left.extend(chrome::highlighted_char_spans(
            &title,
            &it.title_highlights,
            budget,
            title_st,
            hl_st,
        ));
    } else {
        left.push(Span::styled(chrome::truncate_str(&title, budget), title_st));
    }

    chrome::compose_split_row(left, right, selected, theme::BASE, width)
}

fn render_conv_kitty_row1(it: &ConvItem<'_>, selected: bool, width: usize) -> Line<'static> {
    let bg = if selected {
        theme::SURFACE0
    } else {
        theme::BASE
    };
    let agent = canonical_agent(it.entry);
    let icon = HarnessIconId::from_agent(&agent);

    let mut left: Vec<Span<'static>> = Vec::with_capacity(kitty_icons::ICON_COLS + 8);
    for span in kitty_icons::placeholder_row_spans(icon, 1) {
        left.push(Span::styled(span.content, span.style.bg(bg)));
    }
    left.push(Span::styled(" ", Style::default().bg(bg)));

    if let Some(hit) = it.hit
        && !hit.snippet.trim().is_empty()
    {
        let role = hit.match_role.trim();
        if !role.is_empty() {
            left.push(Span::styled(
                format!("{role}: "),
                Style::default()
                    .fg(theme::LAVENDER)
                    .bg(bg)
                    .add_modifier(Modifier::BOLD),
            ));
        }
        left.extend(highlighted_snippet_spans(
            &single_line_preserve_length(&hit.snippet),
            &hit.snippet_highlights,
        ));
    } else {
        let mut meta_groups: Vec<Vec<Span<'static>>> = Vec::new();
        let folder = format_conv_folder(&it.entry.cwd, width);
        if !folder.is_empty() {
            meta_groups.push(vec![Span::styled(
                folder,
                Style::default().fg(theme::SUBTEXT0).bg(bg),
            )]);
        }
        if !it.entry.branch.is_empty() {
            meta_groups.push(vec![Span::styled(
                format!("⎇ {}", it.entry.branch),
                Style::default().fg(theme::TEAL).bg(bg),
            )]);
        }
        let sp = it.space_name();
        if !sp.is_empty() {
            meta_groups.push(vec![Span::styled(
                sp.to_owned(),
                Style::default().fg(theme::OVERLAY0).bg(bg),
            )]);
        }
        if it.entry.message_count > 0 {
            meta_groups.push(vec![Span::styled(
                format!("{} msgs", it.entry.message_count),
                Style::default().fg(theme::OVERLAY0).bg(bg),
            )]);
        }
        left.extend(chrome::join_span_groups(meta_groups, bg));
    }

    chrome::compose_split_row(left, Vec::new(), selected, theme::BASE, width)
}

fn render_conv_snippet_row(it: &ConvItem<'_>, selected: bool, width: usize) -> Line<'static> {
    let bg = if selected {
        theme::SURFACE0
    } else {
        theme::BASE
    };
    let Some(hit) = it.hit else {
        return Line::default().style(Style::default().bg(bg));
    };

    let mut left: Vec<Span<'static>> = vec![
        Span::styled("     ", Style::default().bg(bg)),
        Span::styled("↳ ", Style::default().fg(theme::SURFACE1).bg(bg)),
    ];
    let role = hit.match_role.trim();
    if !role.is_empty() {
        let rcol = match role.to_ascii_lowercase().as_str() {
            "user" => theme::BLUE,
            "assistant" => theme::MAUVE,
            _ => theme::SUBTEXT0,
        };
        left.push(Span::styled(
            format!("{role}: "),
            Style::default().fg(rcol).bg(bg),
        ));
    }
    let snippet = single_line_preserve_length(&hit.snippet);
    for s in highlighted_snippet_spans(&snippet, &hit.snippet_highlights) {
        left.push(Span::styled(s.content, s.style.bg(bg)));
    }

    chrome::compose_split_row(left, Vec::new(), selected, theme::BASE, width)
}

fn build_detail_lines(
    state: &ConversationsViewState,
    items: &[ConvItem<'_>],
    max_lines: usize,
) -> Vec<Vec<Span<'static>>> {
    let bg = theme::MANTLE;
    let Some(it) = items.get(state.selected) else {
        let empty = vec![Span::styled(
            "Type to fuzzy-search titles and message history across coding harnesses.",
            Style::default().fg(theme::OVERLAY0).bg(bg),
        )];
        return if max_lines <= 1 {
            vec![empty]
        } else {
            vec![empty, Vec::new()]
        };
    };

    let c = it.entry;
    let mut l1: Vec<Vec<Span<'static>>> = Vec::new();
    let title = single_line_text(c.title.trim());
    if !title.is_empty() {
        l1.push(vec![Span::styled(
            chrome::truncate_str(&title, 48),
            Style::default()
                .fg(theme::TEXT)
                .bg(bg)
                .add_modifier(Modifier::BOLD),
        )]);
    }
    let cwd = chrome::shorten_path(&c.cwd);
    if !cwd.is_empty() {
        l1.push(vec![Span::styled(
            cwd,
            Style::default().fg(theme::SUBTEXT0).bg(bg),
        )]);
    }
    if !c.branch.trim().is_empty() {
        l1.push(vec![Span::styled(
            format!("⎇ {}", c.branch.trim()),
            Style::default().fg(theme::TEAL).bg(bg),
        )]);
    }
    let sp = it.space_name();
    if !sp.is_empty() {
        l1.push(vec![Span::styled(
            format!("space {sp}"),
            Style::default().fg(theme::LAVENDER).bg(bg),
        )]);
    }
    let app = if !c.app.trim().is_empty() {
        c.app.trim()
    } else if !c.agent.trim().is_empty() {
        c.agent.trim()
    } else {
        "agent"
    };
    l1.push(vec![Span::styled(
        app.to_owned(),
        Style::default().fg(theme::OVERLAY0).bg(bg),
    )]);
    if !c.model.trim().is_empty() {
        l1.push(vec![Span::styled(
            c.model.trim().to_owned(),
            Style::default().fg(theme::OVERLAY0).bg(bg),
        )]);
    }
    if c.message_count > 0 {
        l1.push(vec![Span::styled(
            format!("{} msgs", c.message_count),
            Style::default().fg(theme::OVERLAY0).bg(bg),
        )]);
    }

    let mut l2: Vec<Vec<Span<'static>>> = Vec::new();
    if let Some(hit) = it.hit
        && !hit.snippet.trim().is_empty()
    {
        l2.push(vec![Span::styled(
            single_line_text(&hit.snippet),
            Style::default().fg(theme::TEXT).bg(bg),
        )]);
    } else if !c.preview.trim().is_empty() {
        l2.push(vec![Span::styled(
            single_line_text(&c.preview),
            Style::default().fg(theme::TEXT).bg(bg),
        )]);
    }
    let now_ms = current_time_ms();
    let age = chrome::format_relative_age(c.effective_time_ms().0, now_ms);
    if !age.is_empty() {
        l2.push(vec![Span::styled(
            age,
            Style::default().fg(theme::OVERLAY0).bg(bg),
        )]);
    }
    let hint = if it.live.is_some() {
        "Enter focus live pane · Ctrl-o new tab"
    } else {
        "Enter resume in new tab"
    };
    l2.push(vec![Span::styled(
        hint,
        Style::default().fg(theme::LAVENDER).bg(bg),
    )]);

    if max_lines <= 1 {
        l1.extend(l2);
        vec![chrome::join_span_groups(l1, bg)]
    } else {
        vec![
            chrome::join_span_groups(l1, bg),
            chrome::join_span_groups(l2, bg),
        ]
    }
}

/// Splits `snippet` into spans, highlighting character ranges from `highlights` in `theme::LAVENDER`.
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
        .fg(theme::LAVENDER)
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

fn parse_query(raw: &str) -> (Option<String>, Vec<String>) {
    let mut agent = None;
    let mut tokens = Vec::new();
    for field in raw.split_whitespace() {
        if let Some(rest) = field.strip_prefix('@')
            && !rest.is_empty()
        {
            agent = Some(normalize_agent_id(rest));
            continue;
        }
        tokens.push(field.to_owned());
    }
    (agent, tokens)
}

fn fuzzy_score_conversation(c: &ConversationEntry, tokens: &[String]) -> Option<(i32, Vec<usize>)> {
    let mut total = 0i32;
    let mut title_hl = Vec::new();
    let title = single_line_text(c.title.trim());
    for tok in tokens {
        if let Some((s, pos)) = chrome::fuzzy_score_positions(&title, tok) {
            total += s * 2;
            title_hl.extend(pos);
        } else if let Some((s, _)) = chrome::fuzzy_score_positions(&c.preview, tok) {
            total += s;
        } else if let Some((s, _)) = chrome::fuzzy_score_positions(&c.cwd, tok) {
            total += s;
        } else if let Some((s, _)) = chrome::fuzzy_score_positions(&c.branch, tok) {
            total += s;
        } else if let Some((s, _)) = chrome::fuzzy_score_positions(&c.space, tok) {
            total += s;
        } else if let Some((s, _)) = chrome::fuzzy_score_positions(&c.agent, tok) {
            total += s / 2;
        } else if let Some((s, _)) = chrome::fuzzy_score_positions(&c.app, tok) {
            total += s / 2;
        } else {
            return None;
        }
    }
    title_hl.sort_unstable();
    title_hl.dedup();
    Some((total, title_hl))
}

fn conv_key(agent: &str, id: &str) -> String {
    format!("{}\0{}", normalize_agent_id(agent), id.trim())
}

fn normalize_agent_id(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "claude-code" | "claude_code" | "claudecode" | "claude code" => "claude".to_owned(),
        "openai-codex" | "openai" => "codex".to_owned(),
        "gemini-cli" | "gemini cli" => "gemini".to_owned(),
        "agy" | "antigravity-cli" => "antigravity".to_owned(),
        "open-code" | "oc" => "opencode".to_owned(),
        "cursor" | "cursor_agent" | "cursor-cli" => "cursor-agent".to_owned(),
        other => other.to_owned(),
    }
}

fn canonical_agent(entry: &ConversationEntry) -> String {
    let agent = entry.agent.trim();
    if !agent.is_empty() {
        normalize_agent_id(agent)
    } else {
        let app = entry.app.trim();
        if !app.is_empty() {
            normalize_agent_id(app)
        } else {
            "agent".to_owned()
        }
    }
}

fn display_title_parts(entry: &ConversationEntry) -> (String, bool) {
    let t = single_line_text(entry.title.trim());
    if !t.is_empty() {
        return (t, true);
    }
    let p = single_line_text(entry.preview.trim());
    if !p.is_empty() {
        return (p, false);
    }
    ("(untitled)".to_owned(), false)
}

fn format_conv_folder(cwd: &str, width: usize) -> String {
    let short = chrome::shorten_path(cwd);
    if short.is_empty() {
        return String::new();
    }
    let max_w = if width >= 120 {
        32
    } else if width >= 96 {
        24
    } else if width >= 76 {
        18
    } else {
        14
    };
    if UnicodeWidthStr::width(short.as_str()) <= max_w {
        return short;
    }
    let parts: Vec<&str> = short.split('/').filter(|p| !p.is_empty()).collect();
    if parts.len() >= 2 {
        let tail = format!("…/{}/{}", parts[parts.len() - 2], parts[parts.len() - 1]);
        if UnicodeWidthStr::width(tail.as_str()) <= max_w {
            return tail;
        }
        return chrome::truncate_str(parts[parts.len() - 1], max_w);
    }
    chrome::truncate_str(&short, max_w)
}

fn cwd_matches_workspace(conv_cwd: &str, ws_cwd: &str) -> bool {
    let c = conv_cwd.trim().trim_end_matches('/');
    let w = ws_cwd.trim().trim_end_matches('/');
    if w.is_empty() {
        return true;
    }
    if c.is_empty() {
        return false;
    }
    c == w || c.starts_with(&format!("{w}/")) || w.starts_with(&format!("{c}/"))
}

fn single_line_text(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn single_line_preserve_length(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            '\n' | '\r' | '\t' => ' ',
            other => other,
        })
        .collect()
}

fn format_compact_count(n: u32) -> String {
    if n >= 1_000_000 {
        format!("{:.1}M", f64::from(n) / 1_000_000.0)
    } else if n >= 10_000 {
        format!("{:.0}k", f64::from(n) / 1_000.0)
    } else if n >= 1_000 {
        format!("{:.1}k", f64::from(n) / 1_000.0)
    } else {
        n.to_string()
    }
}

fn current_time_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn format_relative_time(ts_ms: i64, now_ms: i64) -> String {
    chrome::format_relative_age(ts_ms, now_ms)
}

#[cfg(test)]
mod tests {
    use super::*;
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
            ],
        );
        assert_eq!(spans.len(), 3);
        assert_eq!(spans[0].content, "Refactor ");
        assert_eq!(spans[1].content, "daemon RPC");
        assert_eq!(spans[1].style.fg, Some(theme::LAVENDER));
        assert_eq!(spans[2].content, " handler");
    }

    #[test]
    fn renders_go_layout_and_kitty_icons_preserving_image_id() {
        let mut state = ConversationsViewState::new();
        state.set_entries(sample_entries());
        state.set_index_stats(1200, 0);

        // Plain mode
        let mut term = Terminal::new(TestBackend::new(100, 20)).unwrap();
        term.draw(|f| state.render(f, f.area())).unwrap();
        let buf = term.backend().buffer();
        let text: String = (0..20)
            .map(|y| (0..100).map(|x| buf[(x, y)].symbol()).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("Conversations"));
        assert!(text.contains("2 chats"));
        assert!(text.contains("[all]"));
        assert!(text.contains("Refactor daemon RPC"));
        assert!(text.contains("Fix worktree prune"));

        // Kitty icon mode preserves image ID RGB foreground on selected row
        state.kitty_icons = true;
        term.draw(|f| state.render(f, f.area())).unwrap();
        let buf = term.backend().buffer();
        let mut found_placeholder = false;
        for y in 0..20 {
            for x in 0..100 {
                let cell = &buf[(x, y)];
                if cell.symbol().contains(kitty_icons::PLACEHOLDER_CHAR) {
                    found_placeholder = true;
                    assert_ne!(cell.fg, theme::TEXT);
                }
            }
        }
        assert!(found_placeholder);
    }

    #[test]
    fn search_first_typing_and_tab_harness_pills() {
        let mut state = ConversationsViewState::new();
        state.set_entries(sample_entries());
        assert_eq!(state.visible_len(), 2);

        state.handle_key(key(KeyCode::Tab));
        assert!(state.agent_filter.is_some());
        assert_eq!(state.visible_len(), 1);

        // Esc clears filter, second Esc goes Back
        assert_eq!(
            state.handle_key(key(KeyCode::Esc)),
            ConversationsAction::None
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Esc)),
            ConversationsAction::Back
        );
    }
}
