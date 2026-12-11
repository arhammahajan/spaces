use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use spaces_types::{AttentionFilter, Counts, HookChild, OutcomeEntry, Pane, Space, Status};
use unicode_width::UnicodeWidthStr;

use crate::theme;
use crate::widgets::kitty_icons::{self, HarnessIconId};
use crate::widgets::{chrome, git_badges};

/// Alias for [`OutcomeEntry`] representing a recorded hook outcome in the inbox.
pub type HookOutcome = OutcomeEntry;

/// Actions emitted by [`InboxViewState::handle_key`].
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InboxAction {
    None,
    FocusPane {
        session: String,
        window_id: String,
        pane_id: String,
    },
    OpenOutcome(OutcomeEntry),
    DismissOutcome(String),
    InspectHook {
        session: Option<String>,
        pane_id: String,
    },
    Back,
    Refresh,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InboxItem {
    Live { space_idx: usize, pane_idx: usize },
    Outcome { outcome_idx: usize },
}

enum InboxEntry {
    Header {
        icon: &'static str,
        title: &'static str,
        color: Color,
        count: usize,
    },
    Spacer,
    Primary(usize),
    Action(usize),
    KittyRow1(usize),
    BgItem {
        item_idx: usize,
        bg_idx: usize,
        is_last: bool,
    },
}

struct LivePaneIdentity {
    app: String,
    session_id: Option<String>,
}

/// State for the Attention Inbox view (live agent panes + persisted outcomes across all spaces).
#[derive(Debug, Clone)]
pub struct InboxViewState {
    pub spaces: Vec<Space>,
    pub outcomes: Vec<HookOutcome>,
    pub selected: usize,
    pub filter: AttentionFilter,
    pub search_active: bool,
    pub search_query: String,
    pub search_cursor: usize,
    pub expanded_bg: HashSet<String>,
    pub loading: bool,
    /// Render crisp 4x2 Kitty graphics PNG harness icons when supported by the terminal.
    pub kitty_icons: bool,
    /// Optional fixed clock (ms since epoch) used for deterministic relative-age rendering in tests.
    pub now_ms: Option<i64>,
}

impl Default for InboxViewState {
    fn default() -> Self {
        Self {
            spaces: Vec::new(),
            outcomes: Vec::new(),
            selected: 0,
            filter: AttentionFilter::All,
            search_active: false,
            search_query: String::new(),
            search_cursor: 0,
            expanded_bg: HashSet::new(),
            loading: false,
            kitty_icons: false,
            now_ms: None,
        }
    }
}

impl InboxViewState {
    pub fn new(outcomes: Vec<HookOutcome>) -> Self {
        let mut state = Self {
            outcomes,
            ..Self::default()
        };
        state.clamp_selection();
        state
    }

    pub fn set_spaces(&mut self, spaces: Vec<Space>) {
        self.spaces = spaces;
        self.loading = false;
        self.clamp_selection();
    }

    pub fn set_outcomes(&mut self, outcomes: Vec<HookOutcome>) {
        self.outcomes = outcomes;
        self.clamp_selection();
    }

    /// Distinct agent identifiers present in the inbox (used to upload Kitty PNG icons).
    pub fn active_agents(&self) -> Vec<String> {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for sp in &self.spaces {
            for p in &sp.panes {
                if !p.is_agent() {
                    continue;
                }
                let a = p.app.trim();
                if !a.is_empty() && seen.insert(a.to_ascii_lowercase()) {
                    out.push(a.to_owned());
                }
            }
        }
        for o in &self.outcomes {
            let a = o.display_app().trim();
            if !a.is_empty() && seen.insert(a.to_ascii_lowercase()) {
                out.push(a.to_owned());
            }
        }
        out
    }

    fn live_conversation_sets(&self) -> (HashSet<String>, HashMap<String, LivePaneIdentity>) {
        let mut session_ids = HashSet::new();
        let mut pane_info = HashMap::new();
        for sp in &self.spaces {
            for p in &sp.panes {
                if !p.is_agent() {
                    continue;
                }
                let mut live_sid: Option<String> = None;
                let rs = p.resume_session.trim();
                if !rs.is_empty() {
                    session_ids.insert(rs.to_owned());
                    live_sid = Some(rs.to_owned());
                }
                if let Some(h) = &p.hook {
                    let sid = h.session_id.trim();
                    if !sid.is_empty() {
                        session_ids.insert(sid.to_owned());
                        live_sid = Some(sid.to_owned());
                    }
                }
                if p.numeric_id >= 0 {
                    pane_info.insert(
                        format!("{}\0{}", sp.name, p.numeric_id),
                        LivePaneIdentity {
                            app: p.app.trim().to_owned(),
                            session_id: live_sid,
                        },
                    );
                }
            }
        }
        (session_ids, pane_info)
    }

    fn item_status(&self, item: InboxItem) -> Status {
        match item {
            InboxItem::Live {
                space_idx,
                pane_idx,
            } => self.spaces[space_idx].panes[pane_idx].status,
            InboxItem::Outcome { outcome_idx } => outcome_status(&self.outcomes[outcome_idx]),
        }
    }

    fn inbox_items(&self) -> Vec<InboxItem> {
        let q = self.search_query.trim().to_ascii_lowercase();
        let (live_sids, live_panes) = self.live_conversation_sets();
        let mut items = Vec::new();

        for (si, sp) in self.spaces.iter().enumerate() {
            for (pi, p) in sp.panes.iter().enumerate() {
                if !p.is_agent() {
                    continue;
                }
                if !self.filter.matches(p.status) {
                    continue;
                }
                if !q.is_empty() && !pane_matches_query(sp, p, &q) {
                    continue;
                }
                items.push(InboxItem::Live {
                    space_idx: si,
                    pane_idx: pi,
                });
            }
        }

        for (oi, o) in self.outcomes.iter().enumerate() {
            if outcome_is_live(o, &live_sids, &live_panes) {
                continue;
            }
            if !self.filter.matches(outcome_status(o)) {
                continue;
            }
            if !q.is_empty() && !outcome_matches_query(o, &q) {
                continue;
            }
            items.push(InboxItem::Outcome { outcome_idx: oi });
        }

        items.sort_by(|&a, &b| {
            let st_a = self.item_status(a);
            let st_b = self.item_status(b);
            inbox_status_priority(st_a)
                .cmp(&inbox_status_priority(st_b))
                .then_with(|| match (a, b) {
                    (InboxItem::Live { .. }, InboxItem::Outcome { .. }) => std::cmp::Ordering::Less,
                    (InboxItem::Outcome { .. }, InboxItem::Live { .. }) => {
                        std::cmp::Ordering::Greater
                    }
                    (
                        InboxItem::Outcome { outcome_idx: ia },
                        InboxItem::Outcome { outcome_idx: ib },
                    ) => self.outcomes[ib].ts_ms.cmp(&self.outcomes[ia].ts_ms),
                    (
                        InboxItem::Live {
                            space_idx: sa,
                            pane_idx: pa,
                        },
                        InboxItem::Live {
                            space_idx: sb,
                            pane_idx: pb,
                        },
                    ) => {
                        let spa = &self.spaces[sa];
                        let spb = &self.spaces[sb];
                        let pna = &spa.panes[pa];
                        let pnb = &spb.panes[pb];
                        spa.name
                            .to_ascii_lowercase()
                            .cmp(&spb.name.to_ascii_lowercase())
                            .then_with(|| pna.window_index.cmp(&pnb.window_index))
                            .then_with(|| pna.numeric_id.cmp(&pnb.numeric_id))
                    }
                })
        });

        items
    }

    pub fn clamp_selection(&mut self) {
        let len = self.inbox_items().len();
        if len == 0 {
            self.selected = 0;
        } else if self.selected >= len {
            self.selected = len - 1;
        }
    }

    fn move_selection(&mut self, delta: isize) {
        let len = self.inbox_items().len();
        if len == 0 {
            self.selected = 0;
            return;
        }
        self.selected = (self.selected as isize + delta).clamp(0, len as isize - 1) as usize;
    }

    fn set_filter(&mut self, f: AttentionFilter) {
        if self.filter == f {
            self.filter = AttentionFilter::All;
        } else {
            self.filter = f;
        }
        self.selected = 0;
        self.clamp_selection();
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
        self.selected = 0;
        self.clamp_selection();
    }

    fn toggle_expand_selected(&mut self, force: Option<bool>) {
        let items = self.inbox_items();
        let Some(&InboxItem::Live {
            space_idx,
            pane_idx,
        }) = items.get(self.selected)
        else {
            return;
        };
        let sp = &self.spaces[space_idx];
        let p = &sp.panes[pane_idx];
        if bg_items_for_pane(p).is_empty() {
            return;
        }
        let key = format!("{}\0{}", sp.name, p.id);
        match force {
            Some(true) => {
                self.expanded_bg.insert(key);
            }
            Some(false) => {
                self.expanded_bg.remove(&key);
            }
            None => {
                if !self.expanded_bg.remove(&key) {
                    self.expanded_bg.insert(key);
                }
            }
        }
    }

    fn activate_selected(&self) -> InboxAction {
        let items = self.inbox_items();
        match items.get(self.selected) {
            Some(&InboxItem::Live {
                space_idx,
                pane_idx,
            }) => {
                let sp = &self.spaces[space_idx];
                let p = &sp.panes[pane_idx];
                InboxAction::FocusPane {
                    session: sp.name.clone(),
                    window_id: p.window_id.clone(),
                    pane_id: p.id.clone(),
                }
            }
            Some(&InboxItem::Outcome { outcome_idx }) => {
                InboxAction::OpenOutcome(self.outcomes[outcome_idx].clone())
            }
            None => InboxAction::None,
        }
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> InboxAction {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        if self.search_active {
            return self.handle_search_key(key);
        }

        match key.code {
            KeyCode::Char('r') if ctrl => InboxAction::Refresh,
            KeyCode::Esc | KeyCode::Char('q') => {
                if !self.search_query.trim().is_empty() {
                    self.search_query.clear();
                    self.search_cursor = 0;
                    self.selected = 0;
                    self.clamp_selection();
                    InboxAction::None
                } else {
                    InboxAction::Back
                }
            }
            KeyCode::Enter => self.activate_selected(),
            KeyCode::Char('j') | KeyCode::Down => {
                self.move_selection(1);
                InboxAction::None
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.move_selection(-1);
                InboxAction::None
            }
            KeyCode::PageUp => {
                self.move_selection(-10);
                InboxAction::None
            }
            KeyCode::PageDown => {
                self.move_selection(10);
                InboxAction::None
            }
            KeyCode::Char('g') | KeyCode::Home => {
                self.selected = 0;
                self.clamp_selection();
                InboxAction::None
            }
            KeyCode::Char('G') | KeyCode::End => {
                let len = self.inbox_items().len();
                if len > 0 {
                    self.selected = len - 1;
                }
                self.clamp_selection();
                InboxAction::None
            }
            KeyCode::Char('/') => {
                self.search_active = true;
                InboxAction::None
            }
            KeyCode::Tab => {
                self.cycle_filter(false);
                InboxAction::None
            }
            KeyCode::BackTab => {
                self.cycle_filter(true);
                InboxAction::None
            }
            KeyCode::Char('b') => {
                self.set_filter(AttentionFilter::Needs);
                InboxAction::None
            }
            KeyCode::Char('w') => {
                self.set_filter(AttentionFilter::Working);
                InboxAction::None
            }
            KeyCode::Char('d') => {
                self.set_filter(AttentionFilter::Done);
                InboxAction::None
            }
            KeyCode::Char('i') => {
                self.set_filter(AttentionFilter::Idle);
                InboxAction::None
            }
            KeyCode::Char('a') => {
                self.filter = AttentionFilter::All;
                self.selected = 0;
                self.clamp_selection();
                InboxAction::None
            }
            KeyCode::Char('f') => {
                self.cycle_filter(false);
                InboxAction::None
            }
            KeyCode::Char('e') | KeyCode::Char(' ') => {
                self.toggle_expand_selected(None);
                InboxAction::None
            }
            KeyCode::Right | KeyCode::Char('l') => {
                self.toggle_expand_selected(Some(true));
                InboxAction::None
            }
            KeyCode::Left | KeyCode::Char('h') => {
                self.toggle_expand_selected(Some(false));
                InboxAction::None
            }
            KeyCode::Char('H') | KeyCode::Char('o') => {
                let items = self.inbox_items();
                match items.get(self.selected) {
                    Some(&InboxItem::Live {
                        space_idx,
                        pane_idx,
                    }) => InboxAction::InspectHook {
                        session: Some(self.spaces[space_idx].name.clone()),
                        pane_id: self.spaces[space_idx].panes[pane_idx].id.clone(),
                    },
                    Some(&InboxItem::Outcome { outcome_idx }) => {
                        let o = &self.outcomes[outcome_idx];
                        InboxAction::InspectHook {
                            session: (!o.session.trim().is_empty()).then(|| o.session.clone()),
                            pane_id: o.pane.clone(),
                        }
                    }
                    None => InboxAction::None,
                }
            }
            KeyCode::Char('x') => {
                let items = self.inbox_items();
                if let Some(&InboxItem::Outcome { outcome_idx }) = items.get(self.selected) {
                    InboxAction::DismissOutcome(outcome_key(&self.outcomes[outcome_idx]))
                } else {
                    InboxAction::None
                }
            }
            KeyCode::Char(c @ '1'..='9') => {
                let idx = (c as usize) - ('1' as usize);
                if idx < self.inbox_items().len() {
                    self.selected = idx;
                }
                InboxAction::None
            }
            _ => InboxAction::None,
        }
    }

    fn handle_search_key(&mut self, key: KeyEvent) -> InboxAction {
        match key.code {
            KeyCode::Esc => {
                if !self.search_query.trim().is_empty() {
                    self.search_query.clear();
                    self.search_cursor = 0;
                    self.selected = 0;
                }
                self.search_active = false;
                self.clamp_selection();
                InboxAction::None
            }
            KeyCode::Enter => {
                self.search_active = false;
                self.activate_selected()
            }
            KeyCode::Up => {
                self.move_selection(-1);
                InboxAction::None
            }
            KeyCode::Down => {
                self.move_selection(1);
                InboxAction::None
            }
            _ => {
                let mut input = chrome::TextInput {
                    value: self.search_query.clone(),
                    cursor: self.search_cursor.min(self.search_query.chars().count()),
                };
                if input.handle_key(key) {
                    self.search_query = input.value;
                    self.search_cursor = input.cursor;
                    self.selected = 0;
                    self.clamp_selection();
                }
                InboxAction::None
            }
        }
    }

    pub fn render(&mut self, frame: &mut Frame, area: Rect) {
        if area.width == 0 || area.height == 0 {
            return;
        }
        chrome::fill_base(frame, area);
        if area.height < 4 {
            frame.render_widget(
                Paragraph::new(Span::styled(
                    " Inbox",
                    Style::default()
                        .fg(theme::TEXT)
                        .bg(theme::MANTLE)
                        .add_modifier(Modifier::BOLD),
                ))
                .style(theme::header_bar()),
                area,
            );
            return;
        }

        self.clamp_selection();
        let items = self.inbox_items();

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

        self.render_header(frame, header_area);
        self.render_search(frame, search_area, items.len());
        self.render_body(frame, body_area, &items);

        if let Some(da) = detail_area {
            let dlines = self.build_detail_lines(&items, detail_lines as usize);
            chrome::render_detail_lines(frame, da, dlines);
        }

        let hints: &[(&str, &str)] = if self.search_active {
            &[
                ("type", "filter"),
                ("↑↓", "select"),
                ("Enter", "open"),
                ("Esc", "done"),
            ]
        } else if area.width < 72 {
            &[
                ("↑↓", "move"),
                ("Enter", "open"),
                ("/", "filter"),
                ("Esc", "close"),
            ]
        } else {
            &[
                ("↑↓", "move"),
                ("Enter", "open"),
                ("/", "filter"),
                ("b/w/d/i/a", "status"),
                ("e", "expand"),
                ("H", "hooks"),
                ("?", "keys"),
                ("Esc", "close"),
            ]
        };
        chrome::render_hints_bar(frame, hints_area, hints);
    }

    fn render_header(&self, frame: &mut Frame, area: Rect) {
        let bg = theme::MANTLE;
        let mut counts = Counts::default();
        let mut total = 0usize;
        let (live_sids, live_panes) = self.live_conversation_sets();
        for sp in &self.spaces {
            for p in &sp.panes {
                if !p.is_agent() {
                    continue;
                }
                total += 1;
                counts.add(p.status);
            }
        }
        for o in &self.outcomes {
            if outcome_is_live(o, &live_sids, &live_panes) {
                continue;
            }
            total += 1;
            counts.add(outcome_status(o));
        }

        let noun = if total == 1 { "agent" } else { "agents" };
        let mut segs: Vec<Vec<Span<'static>>> = vec![vec![Span::styled(
            format!("{total} {noun}"),
            Style::default().fg(theme::SUBTEXT0).bg(bg),
        )]];
        if counts.needs > 0 {
            segs.push(vec![Span::styled(
                format!("● {} needs you", counts.needs),
                Style::default()
                    .fg(theme::BLUE)
                    .bg(bg)
                    .add_modifier(Modifier::BOLD),
            )]);
        }
        if counts.failed > 0 {
            segs.push(vec![Span::styled(
                format!("✗ {} failed", counts.failed),
                Style::default()
                    .fg(theme::RED)
                    .bg(bg)
                    .add_modifier(Modifier::BOLD),
            )]);
        }
        if counts.working > 0 {
            segs.push(vec![Span::styled(
                format!("◐ {} working", counts.working),
                Style::default().fg(theme::YELLOW).bg(bg),
            )]);
        }
        if counts.done > 0 {
            segs.push(vec![Span::styled(
                format!("✓ {} done", counts.done),
                Style::default().fg(theme::GREEN).bg(bg),
            )]);
        }

        let mut left = vec![
            Span::styled(
                " Inbox",
                Style::default()
                    .fg(theme::TEXT)
                    .bg(bg)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled("   ", Style::default().bg(bg)),
        ];
        left.extend(chrome::join_span_groups(segs, bg));

        let mut right = Vec::new();
        for (i, &f) in AttentionFilter::all().iter().enumerate() {
            if i > 0 {
                right.push(Span::styled(" ", Style::default().bg(bg)));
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
        right.push(Span::styled(" ", Style::default().bg(bg)));

        chrome::render_header_bar(frame, area, left, right);
    }

    fn render_search(&self, frame: &mut Frame, area: Rect, count: usize) {
        let input = chrome::TextInput {
            value: self.search_query.clone(),
            cursor: self.search_cursor.min(self.search_query.chars().count()),
        };
        let right = if !self.search_query.trim().is_empty() {
            let noun = if count == 1 { "match" } else { "matches" };
            vec![Span::styled(
                format!("{count} {noun} "),
                Style::default().fg(theme::OVERLAY0).bg(theme::BASE),
            )]
        } else {
            Vec::new()
        };
        chrome::render_search_bar(
            frame,
            area,
            &input,
            self.search_active,
            "Filter agents by name, space, branch, title, status…",
            right,
        );
    }

    fn build_entries(&self, items: &[InboxItem]) -> Vec<InboxEntry> {
        if items.is_empty() {
            return Vec::new();
        }
        let mut entries = Vec::with_capacity(items.len() * 2 + 8);
        let mut i = 0;
        while i < items.len() {
            let (icon, title, color) = section_for_status(self.item_status(items[i]));
            let mut j = i + 1;
            while j < items.len() {
                let (_, t2, _) = section_for_status(self.item_status(items[j]));
                if t2 != title {
                    break;
                }
                j += 1;
            }
            if !entries.is_empty() {
                entries.push(InboxEntry::Spacer);
            }
            entries.push(InboxEntry::Header {
                icon,
                title,
                color,
                count: j - i,
            });
            for (k, item) in items.iter().enumerate().take(j).skip(i) {
                entries.push(InboxEntry::Primary(k));
                match *item {
                    InboxItem::Live {
                        space_idx,
                        pane_idx,
                    } => {
                        let sp = &self.spaces[space_idx];
                        let p = &sp.panes[pane_idx];
                        if pane_has_action_line(p) {
                            entries.push(InboxEntry::Action(k));
                        } else if self.kitty_icons {
                            entries.push(InboxEntry::KittyRow1(k));
                        }
                        let key = format!("{}\0{}", sp.name, p.id);
                        if self.expanded_bg.contains(&key) {
                            let bg = bg_items_for_pane(p);
                            for bi in 0..bg.len() {
                                entries.push(InboxEntry::BgItem {
                                    item_idx: k,
                                    bg_idx: bi,
                                    is_last: bi + 1 == bg.len(),
                                });
                            }
                        }
                    }
                    InboxItem::Outcome { .. } => {
                        if self.kitty_icons {
                            entries.push(InboxEntry::KittyRow1(k));
                        }
                    }
                }
            }
            i = j;
        }
        entries
    }

    fn space_col_width(&self) -> usize {
        let mut w = 8usize;
        for sp in &self.spaces {
            w = w.max(UnicodeWidthStr::width(sp.name.as_str()).min(14));
        }
        for o in &self.outcomes {
            w = w.max(UnicodeWidthStr::width(o.session.trim()).min(14));
        }
        w.min(14)
    }

    fn render_body(&self, frame: &mut Frame, area: Rect, items: &[InboxItem]) {
        let width = area.width as usize;
        let height = area.height as usize;
        if width == 0 || height == 0 {
            return;
        }

        if items.is_empty() {
            let total_live: usize = self
                .spaces
                .iter()
                .map(|s| s.panes.iter().filter(|p| p.is_agent()).count())
                .sum();
            let msg = if self.loading && self.spaces.is_empty() && self.outcomes.is_empty() {
                "Loading agents…"
            } else if total_live == 0 && self.outcomes.is_empty() {
                "No running agents found."
            } else {
                "No active agents match this filter."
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

        let entries = self.build_entries(items);
        let sel_entry = entries
            .iter()
            .position(|e| matches!(e, InboxEntry::Primary(i) if *i == self.selected))
            .unwrap_or(0);
        let mut start = chrome::window_start(sel_entry, entries.len(), height);
        if self.kitty_icons
            && height >= 2
            && sel_entry + 1 < entries.len()
            && matches!(
                entries[sel_entry + 1],
                InboxEntry::Action(i) | InboxEntry::KittyRow1(i) if i == self.selected
            )
            && sel_entry + 1 >= start + height
        {
            start = (sel_entry + 2).saturating_sub(height);
        }

        let now_ms = self.now_ms.unwrap_or_else(current_time_ms);
        let space_col_w = self.space_col_width();

        let mut lines: Vec<Line<'static>> = Vec::with_capacity(height);
        for i in 0..height {
            let idx = start + i;
            let Some(entry) = entries.get(idx) else {
                lines.push(Line::default().style(Style::default().bg(theme::BASE)));
                continue;
            };
            match entry {
                InboxEntry::Spacer => {
                    lines.push(Line::default().style(Style::default().bg(theme::BASE)));
                }
                InboxEntry::Header {
                    icon,
                    title,
                    color,
                    count,
                } => {
                    let hdr = vec![Span::styled(
                        format!("  {icon} {title} · {count}"),
                        Style::default()
                            .fg(*color)
                            .bg(theme::BASE)
                            .add_modifier(Modifier::BOLD),
                    )];
                    lines.push(chrome::section_rule_line(hdr, width));
                }
                InboxEntry::Primary(item_idx) => {
                    let selected = *item_idx == self.selected;
                    match items[*item_idx] {
                        InboxItem::Live {
                            space_idx,
                            pane_idx,
                        } => {
                            let sp = &self.spaces[space_idx];
                            let p = &sp.panes[pane_idx];
                            let expanded =
                                self.expanded_bg.contains(&format!("{}\0{}", sp.name, p.id));
                            lines.push(render_live_primary_row(
                                sp,
                                p,
                                selected,
                                expanded,
                                self.kitty_icons,
                                space_col_w,
                                width,
                            ));
                        }
                        InboxItem::Outcome { outcome_idx } => {
                            let o = &self.outcomes[outcome_idx];
                            let is_cur = self
                                .spaces
                                .iter()
                                .any(|s| s.is_current && s.name == o.session.trim());
                            lines.push(render_outcome_row(
                                o,
                                is_cur,
                                selected,
                                self.kitty_icons,
                                now_ms,
                                space_col_w,
                                width,
                            ));
                        }
                    }
                }
                InboxEntry::Action(item_idx) => {
                    let selected = *item_idx == self.selected;
                    if let InboxItem::Live {
                        space_idx,
                        pane_idx,
                    } = items[*item_idx]
                    {
                        let sp = &self.spaces[space_idx];
                        let p = &sp.panes[pane_idx];
                        lines.push(render_live_action_row(
                            sp,
                            p,
                            selected,
                            self.kitty_icons,
                            width,
                        ));
                    }
                }
                InboxEntry::KittyRow1(item_idx) => {
                    let selected = *item_idx == self.selected;
                    match items[*item_idx] {
                        InboxItem::Live {
                            space_idx,
                            pane_idx,
                        } => {
                            let sp = &self.spaces[space_idx];
                            let p = &sp.panes[pane_idx];
                            lines.push(render_live_kitty_row1(sp, p, selected, width));
                        }
                        InboxItem::Outcome { outcome_idx } => {
                            let o = &self.outcomes[outcome_idx];
                            lines.push(render_outcome_kitty_row1(o, selected, width));
                        }
                    }
                }
                InboxEntry::BgItem {
                    item_idx,
                    bg_idx,
                    is_last,
                } => {
                    let selected = *item_idx == self.selected;
                    if let InboxItem::Live {
                        space_idx,
                        pane_idx,
                    } = items[*item_idx]
                    {
                        let p = &self.spaces[space_idx].panes[pane_idx];
                        let bg_items = bg_items_for_pane(p);
                        if let Some(child) = bg_items.get(*bg_idx) {
                            lines.push(render_bg_row(child, *is_last, selected, now_ms, width));
                        }
                    }
                }
            }
        }

        frame.render_widget(
            Paragraph::new(lines).style(Style::default().bg(theme::BASE)),
            area,
        );
    }

    fn build_detail_lines(&self, items: &[InboxItem], max_lines: usize) -> Vec<Vec<Span<'static>>> {
        let bg = theme::MANTLE;
        let now_ms = self.now_ms.unwrap_or_else(current_time_ms);
        let Some(&item) = items.get(self.selected) else {
            let lbl = if self.loading && self.spaces.is_empty() && self.outcomes.is_empty() {
                "Loading agents…"
            } else {
                "No active agents."
            };
            let empty = vec![Span::styled(
                lbl,
                Style::default().fg(theme::OVERLAY0).bg(bg),
            )];
            return if max_lines <= 1 {
                vec![empty]
            } else {
                vec![empty, Vec::new()]
            };
        };

        match item {
            InboxItem::Live {
                space_idx,
                pane_idx,
            } => {
                let sp = &self.spaces[space_idx];
                let p = &sp.panes[pane_idx];
                pane_detail_lines(sp, p, max_lines)
            }
            InboxItem::Outcome { outcome_idx } => {
                let o = &self.outcomes[outcome_idx];
                let status = outcome_status(o);
                let mut l1: Vec<Vec<Span<'static>>> = Vec::new();
                if !o.session.trim().is_empty() {
                    l1.push(vec![Span::styled(
                        o.session.trim().to_owned(),
                        Style::default()
                            .fg(theme::LAVENDER)
                            .bg(bg)
                            .add_modifier(Modifier::BOLD),
                    )]);
                }
                let app = o.display_app();
                if !app.is_empty() {
                    l1.push(vec![Span::styled(
                        app.to_owned(),
                        Style::default().fg(theme::SUBTEXT0).bg(bg),
                    )]);
                }
                l1.push(vec![Span::styled(
                    format!("{} {}", status.icon(), status.label()),
                    Style::default()
                        .fg(theme::status_color(status))
                        .bg(bg)
                        .add_modifier(if status.is_attention() {
                            Modifier::BOLD
                        } else {
                            Modifier::empty()
                        }),
                )]);
                if !o.model.trim().is_empty() {
                    l1.push(vec![Span::styled(
                        format!("model {}", o.model.trim()),
                        Style::default().fg(theme::SUBTEXT0).bg(bg),
                    )]);
                }
                if !o.cwd.trim().is_empty() {
                    l1.push(vec![Span::styled(
                        chrome::shorten_path(&o.cwd),
                        Style::default().fg(theme::OVERLAY0).bg(bg),
                    )]);
                }

                let mut l2: Vec<Vec<Span<'static>>> = Vec::new();
                if !o.text.trim().is_empty() {
                    l2.push(vec![Span::styled(
                        o.text.trim().to_owned(),
                        Style::default().fg(theme::TEXT).bg(bg),
                    )]);
                }
                let age = chrome::format_relative_age(o.ts_ms.0, now_ms);
                if !age.is_empty() {
                    l2.push(vec![Span::styled(
                        age,
                        Style::default().fg(theme::OVERLAY0).bg(bg),
                    )]);
                }
                l2.push(vec![Span::styled(
                    "Enter: open in new tab",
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
        }
    }
}

fn section_for_status(s: Status) -> (&'static str, &'static str, Color) {
    match s {
        Status::NeedsYou => ("●", "NEEDS YOU", theme::BLUE),
        Status::Failed => ("✗", "FAILED", theme::RED),
        Status::Done => ("✓", "DONE", theme::GREEN),
        Status::Working => ("◐", "WORKING", theme::YELLOW),
        _ => ("○", "IDLE", theme::OVERLAY0),
    }
}

fn inbox_status_priority(s: Status) -> u8 {
    match s {
        Status::NeedsYou => 0,
        Status::Failed => 1,
        Status::Working => 2,
        Status::Quiet => 3,
        Status::NewOutput => 4,
        Status::Idle => 5,
        Status::Done => 6,
    }
}

pub fn outcome_status(outcome: &HookOutcome) -> Status {
    match outcome.outcome.trim().to_ascii_lowercase().as_str() {
        "needs_you" | "blocked" => Status::NeedsYou,
        "failed" | "error" => Status::Failed,
        _ => Status::Done,
    }
}

fn outcome_is_live(
    o: &HookOutcome,
    live_sids: &HashSet<String>,
    live_panes: &HashMap<String, LivePaneIdentity>,
) -> bool {
    let sid = o.session_id.trim();
    if !sid.is_empty() && live_sids.contains(sid) {
        return true;
    }
    if !o.session.is_empty() && !o.pane.is_empty() {
        let pane_num = o.pane.trim().trim_start_matches('%');
        let key = format!("{}\0{pane_num}", o.session);
        if let Some(live) = live_panes.get(&key) {
            // If both the completed outcome and the live agent in this pane have
            // session IDs and they differ, a brand-new conversation was started
            // in the reused pane — keep the previous DONE outcome visible.
            if !sid.is_empty()
                && let Some(cur_sid) = live.session_id.as_deref()
                && !cur_sid.is_empty()
                && cur_sid != sid
            {
                return false;
            }
            let o_app = o.display_app();
            if live.app.is_empty()
                || o_app.is_empty()
                || live.app.eq_ignore_ascii_case(o_app)
                || live.app.eq_ignore_ascii_case(o.agent.trim())
            {
                return true;
            }
        }
    }
    false
}

fn outcome_key(outcome: &HookOutcome) -> String {
    if !outcome.session_id.trim().is_empty() {
        outcome.session_id.clone()
    } else if !outcome.pane.trim().is_empty() {
        format!("{}:{}", outcome.session, outcome.pane)
    } else {
        outcome.session.clone()
    }
}

fn strip_title_decorations(raw: &str) -> String {
    let mut t = raw.trim();
    if t.is_empty() {
        return String::new();
    }
    // Strip leading spinner / status glyphs harnesses prepend to OSC titles
    // (e.g. Claude Code's `✳ Claude Code` or Braille working spinners).
    t = t.trim_start_matches(|c: char| {
        matches!(
            c,
            '✳' | '✻' | '●' | '◐' | '✓' | '✗' | '○' | '◌' | '•' | ' ' | '\u{2800}'..='\u{28FF}'
        )
    });
    for prefix in [
        "OC | ",
        "OC |",
        "opencode | ",
        "Claude Code - ",
        "Claude Code: ",
        // pi's default terminal title: `π - <cwd>` or `π - <name> - <cwd>`.
        "π - ",
    ] {
        if t.len() > prefix.len()
            && t.get(..prefix.len()).is_some_and(|head| head.eq_ignore_ascii_case(prefix))
        {
            t = t[prefix.len()..].trim();
        }
    }
    let cleaned = t.trim();
    if cleaned.is_empty()
        || cleaned
            .chars()
            .all(|c| ('\u{2500}'..='\u{259F}').contains(&c) || matches!(c, '|' | '_' | '-' | ' '))
    {
        return String::new();
    }
    cleaned.to_owned()
}

fn is_path_or_cwd_basename(s: &str, cwd: &str) -> bool {
    let s = s.trim();
    if s.is_empty() {
        return false;
    }
    if s.starts_with('/') || s.starts_with("~/") || s == "~" {
        return true;
    }
    let cwd = cwd.trim().trim_end_matches('/');
    if cwd.is_empty() {
        return false;
    }
    if s.eq_ignore_ascii_case(cwd) {
        return true;
    }
    let base = cwd.rsplit('/').next().unwrap_or(cwd);
    !base.is_empty() && s.eq_ignore_ascii_case(base)
}

fn local_hostnames() -> &'static [String] {
    static HOSTNAMES: OnceLock<Vec<String>> = OnceLock::new();
    HOSTNAMES.get_or_init(|| {
        let mut names = Vec::new();
        let mut push = |raw: &str| {
            let trimmed = raw.trim().to_ascii_lowercase();
            if trimmed.is_empty() {
                return;
            }
            if !names.contains(&trimmed) {
                names.push(trimmed.clone());
            }
            if let Some((short, _)) = trimmed.split_once('.')
                && !short.is_empty()
                && !names.iter().any(|existing| existing == short)
            {
                names.push(short.to_owned());
            }
        };
        if let Ok(env_host) = std::env::var("HOSTNAME") {
            push(&env_host);
        }
        for path in ["/proc/sys/kernel/hostname", "/etc/hostname"] {
            if let Ok(contents) = std::fs::read_to_string(path) {
                push(&contents);
            }
        }
        names
    })
}

fn is_kitty_graphics_apc_payload(s: &str) -> bool {
    let Some(rest) = s.strip_prefix('G') else {
        return false;
    };
    if rest.is_empty() || s.contains(char::is_whitespace) {
        return false;
    }
    let header = rest.split(';').next().unwrap_or("");
    if header.is_empty() || !header.contains('=') {
        return false;
    }
    header.split(',').all(|part| {
        let Some((k, v)) = part.split_once('=') else {
            return false;
        };
        !k.is_empty()
            && !v.is_empty()
            && k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            && v.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

fn clean_pane_osc_title_with_hostnames(
    raw: &str,
    app: &str,
    cmd: &str,
    cwd: &str,
    hostnames: &[String],
) -> String {
    let mut t = strip_title_decorations(raw);
    if t.is_empty() || is_kitty_graphics_apc_payload(&t) {
        return String::new();
    }
    if let Some(pipe) = t.rfind(" | ") {
        let right = t[pipe + 3..].trim();
        if is_path_or_cwd_basename(right, cwd) {
            t = t[..pipe].trim().to_owned();
        }
    }
    if t.is_empty() {
        return String::new();
    }
    let lower = t.to_ascii_lowercase();
    let app_lower = app.trim().to_ascii_lowercase();
    if lower == app_lower
        || lower == cmd.trim().to_ascii_lowercase()
        || (!app_lower.is_empty()
            && (lower == format!("{app_lower} cli")
                || lower == format!("{app_lower} code")
                || lower == format!("{app_lower} agent")))
        || matches!(
            lower.as_str(),
            "zsh" | "bash" | "fish" | "sh" | "dash" | "spaces" | "tmux-spaces" | "harness"
        )
        || hostnames.iter().any(|h| h == &lower)
        || is_path_or_cwd_basename(&t, cwd)
    {
        return String::new();
    }
    if lower.starts_with("spaces ")
        || lower.starts_with("tmux-spaces ")
        || lower.starts_with("harness ")
    {
        return String::new();
    }
    if let Some(at) = t.find('@')
        && at > 0
        && !t.contains(char::is_whitespace)
    {
        return String::new();
    }
    t
}

fn clean_pane_osc_title(raw: &str, app: &str, cmd: &str, cwd: &str) -> String {
    clean_pane_osc_title_with_hostnames(raw, app, cmd, cwd, local_hostnames())
}

pub fn pane_display_title(p: &Pane) -> String {
    let conv = strip_title_decorations(&p.conversation_title);
    if !conv.is_empty() {
        return conv;
    }
    if let Some(h) = &p.hook {
        let ht = strip_title_decorations(&h.title);
        if !ht.is_empty() {
            return ht;
        }
    }
    let screen = strip_title_decorations(&p.screen_title);
    if !screen.is_empty() {
        return screen;
    }
    let title = clean_pane_osc_title(&p.title, &p.app, &p.command, &p.cwd);
    if !title.is_empty() {
        return title;
    }
    if !p.app.trim().is_empty() {
        return p.app.trim().to_owned();
    }
    if !p.window_name.trim().is_empty() {
        return p.window_name.trim().to_owned();
    }
    chrome::shorten_path(&p.cwd)
}

pub fn pane_action_text(p: &Pane, primary: &str) -> (String, Color) {
    let raw_text = if !p.text.trim().is_empty() {
        p.text.trim()
    } else if let Some(h) = &p.hook {
        h.text.trim()
    } else {
        ""
    };
    let kind = if !p.kind.trim().is_empty() {
        p.kind.trim()
    } else if let Some(h) = &p.hook {
        h.kind.trim()
    } else {
        ""
    };
    let event = p.hook.as_ref().map(|h| h.event.trim()).unwrap_or("");

    let color = match p.status {
        Status::NeedsYou => theme::BLUE,
        Status::Failed => theme::RED,
        Status::Working => theme::YELLOW,
        Status::Done => theme::GREEN,
        _ => theme::SUBTEXT0,
    };

    if !kind.is_empty() && !raw_text.is_empty() && !raw_text.eq_ignore_ascii_case(primary) {
        (format!("{kind}: {raw_text}"), color)
    } else if !kind.is_empty() {
        (kind.to_owned(), color)
    } else if !raw_text.is_empty() && !raw_text.eq_ignore_ascii_case(primary) {
        (raw_text.to_owned(), color)
    } else if !event.is_empty() && !event.eq_ignore_ascii_case(primary) {
        (event.to_owned(), theme::OVERLAY0)
    } else {
        (String::new(), theme::OVERLAY0)
    }
}

fn pane_has_action_line(p: &Pane) -> bool {
    if !p.is_agent() {
        return false;
    }
    if !matches!(
        p.status,
        Status::NeedsYou | Status::Failed | Status::Working
    ) {
        return false;
    }
    let primary = pane_display_title(p);
    let (action, _) = pane_action_text(p, &primary);
    !action.is_empty()
        || !p.cwd.trim().is_empty()
        || p.git.is_some()
        || p.hook.as_ref().is_some_and(|h| !h.model.trim().is_empty())
}

fn bg_items_for_pane(p: &Pane) -> Vec<&HookChild> {
    let Some(h) = &p.hook else {
        return Vec::new();
    };
    h.children.iter().chain(h.background_tasks.iter()).collect()
}

fn format_age_tail(age: &str, prefix: &str) -> String {
    if age.is_empty() {
        if prefix.is_empty() {
            "     ".to_owned()
        } else {
            format!("{prefix}    ")
        }
    } else if prefix.is_empty() {
        format!("  {age:>3}")
    } else {
        format!("{prefix} {age:>3}")
    }
}

fn push_harness_icon_spans(
    target: &mut Vec<Span<'static>>,
    agent: &str,
    kitty_icons: bool,
    kitty_row: usize,
    bg: Color,
) {
    if kitty_icons {
        let icon = HarnessIconId::from_agent(agent);
        for span in kitty_icons::placeholder_row_spans(icon, kitty_row) {
            target.push(Span::styled(span.content, span.style.bg(bg)));
        }
    } else {
        target.push(Span::styled(
            theme::harness_icon(agent),
            Style::default()
                .fg(theme::harness_color(agent))
                .bg(bg)
                .add_modifier(Modifier::BOLD),
        ));
    }
}

fn render_live_primary_row(
    sp: &Space,
    p: &Pane,
    selected: bool,
    expanded: bool,
    kitty_icons: bool,
    space_col_w: usize,
    width: usize,
) -> Line<'static> {
    let bg = if selected {
        theme::SURFACE0
    } else {
        theme::BASE
    };
    let has_action = pane_has_action_line(p);

    let title = pane_display_title(p);
    let title_bold = selected || p.status.is_attention();

    let mut left: Vec<Span<'static>> = Vec::with_capacity(kitty_icons::ICON_COLS + 4);
    if kitty_icons {
        push_harness_icon_spans(&mut left, p.app.trim(), true, 0, bg);
        left.push(Span::styled(" ", Style::default().bg(bg)));
    } else {
        left.push(Span::styled("  ", Style::default().bg(bg)));
        push_harness_icon_spans(&mut left, p.app.trim(), false, 0, bg);
        left.push(Span::styled("  ", Style::default().bg(bg)));
    }
    left.push(Span::styled(
        title,
        Style::default()
            .fg(theme::TEXT)
            .bg(bg)
            .add_modifier(if title_bold {
                Modifier::BOLD
            } else {
                Modifier::empty()
            }),
    ));

    let mut right: Vec<Span<'static>> = Vec::new();
    if !has_action && !kitty_icons && width >= 76 {
        if let Some(git) = &p.git {
            let g = git_badges::git_badge_spans(git);
            if !g.is_empty() {
                right.extend(g);
                right.push(Span::styled("  ", Style::default().bg(bg)));
            }
        }
        if let Some(h) = &p.hook
            && !h.model.trim().is_empty()
            && width >= 92
        {
            right.push(Span::styled(
                chrome::truncate_str(h.model.trim(), 20),
                Style::default().fg(theme::SUBTEXT0).bg(bg),
            ));
            right.push(Span::styled("  ", Style::default().bg(bg)));
        }
    }

    let bg_items = bg_items_for_pane(p);
    if !bg_items.is_empty() && width >= 54 {
        let chev = if expanded { "▾" } else { "▸" };
        right.push(Span::styled(
            format!("{chev} {} bg", bg_items.len()),
            Style::default()
                .fg(theme::BLUE)
                .bg(bg)
                .add_modifier(Modifier::BOLD),
        ));
        right.push(Span::styled("  ", Style::default().bg(bg)));
    }

    let space_fg = if sp.is_current {
        theme::LAVENDER
    } else {
        theme::SUBTEXT0
    };
    right.push(Span::styled(
        chrome::pad_right(&sp.name, space_col_w),
        Style::default()
            .fg(space_fg)
            .bg(bg)
            .add_modifier(if selected || sp.is_current {
                Modifier::BOLD
            } else {
                Modifier::empty()
            }),
    ));
    right.push(Span::styled("  ", Style::default().bg(bg)));

    let age = chrome::format_age_ms(p.age_ms);
    let age_str = format_age_tail(&age, "");
    right.push(Span::styled(
        age_str,
        Style::default().fg(theme::OVERLAY0).bg(bg),
    ));

    chrome::compose_split_row(left, right, selected, theme::BASE, width)
}

fn render_live_action_row(
    sp: &Space,
    p: &Pane,
    selected: bool,
    kitty_icons: bool,
    width: usize,
) -> Line<'static> {
    let bg = if selected {
        theme::SURFACE0
    } else {
        theme::BASE
    };
    let primary = pane_display_title(p);
    let (action_text, action_color) = pane_action_text(p, &primary);

    let mut left: Vec<Span<'static>> = Vec::with_capacity(kitty_icons::ICON_COLS + 4);
    if kitty_icons {
        push_harness_icon_spans(&mut left, p.app.trim(), true, 1, bg);
        left.push(Span::styled(" ", Style::default().bg(bg)));
    } else {
        left.push(Span::styled("     ", Style::default().bg(bg)));
    }
    left.push(Span::styled(
        "↳ ",
        Style::default().fg(theme::SURFACE1).bg(bg),
    ));
    if !action_text.is_empty() {
        left.push(Span::styled(
            action_text,
            Style::default().fg(action_color).bg(bg),
        ));
    } else if !p.window_name.is_empty() {
        left.push(Span::styled(
            format!("{} ({})", p.window_name, p.id),
            Style::default().fg(theme::OVERLAY0).bg(bg),
        ));
    }

    let mut right_groups: Vec<Vec<Span<'static>>> = Vec::new();
    if width >= 72
        && let Some(git) = p.git.as_ref().or(sp.git.as_ref())
        && !git.branch.is_empty()
    {
        right_groups.push(git_badges::git_badge_spans(git));
    }
    if width >= 80
        && let Some(h) = &p.hook
        && !h.model.trim().is_empty()
    {
        right_groups.push(vec![Span::styled(
            chrome::truncate_str(h.model.trim(), 20),
            Style::default().fg(theme::SUBTEXT0).bg(bg),
        )]);
    }
    if !p.cwd.trim().is_empty() && width >= 96 {
        right_groups.push(vec![Span::styled(
            chrome::truncate_str(&chrome::shorten_path(&p.cwd), 24),
            Style::default().fg(theme::OVERLAY0).bg(bg),
        )]);
    }
    let right = chrome::join_span_groups(right_groups, bg);
    chrome::compose_split_row(left, right, selected, theme::BASE, width)
}

fn render_live_kitty_row1(sp: &Space, p: &Pane, selected: bool, width: usize) -> Line<'static> {
    let bg = if selected {
        theme::SURFACE0
    } else {
        theme::BASE
    };

    let mut left: Vec<Span<'static>> = Vec::with_capacity(kitty_icons::ICON_COLS + 8);
    push_harness_icon_spans(&mut left, p.app.trim(), true, 1, bg);
    left.push(Span::styled(" ", Style::default().bg(bg)));

    let mut meta_groups: Vec<Vec<Span<'static>>> = Vec::new();
    if let Some(git) = p.git.as_ref().or(sp.git.as_ref())
        && !git.branch.is_empty()
    {
        meta_groups.push(git_badges::git_badge_spans(git));
    }
    if let Some(h) = &p.hook
        && !h.model.trim().is_empty()
    {
        meta_groups.push(vec![Span::styled(
            chrome::truncate_str(h.model.trim(), 20),
            Style::default().fg(theme::SUBTEXT0).bg(bg),
        )]);
    }
    if !p.cwd.trim().is_empty() {
        meta_groups.push(vec![Span::styled(
            chrome::truncate_str(&chrome::shorten_path(&p.cwd), 32),
            Style::default().fg(theme::OVERLAY0).bg(bg),
        )]);
    }
    left.extend(chrome::join_span_groups(meta_groups, bg));

    chrome::compose_split_row(left, Vec::new(), selected, theme::BASE, width)
}

fn render_outcome_kitty_row1(o: &HookOutcome, selected: bool, width: usize) -> Line<'static> {
    let bg = if selected {
        theme::SURFACE0
    } else {
        theme::BASE
    };

    let mut left: Vec<Span<'static>> = Vec::with_capacity(kitty_icons::ICON_COLS + 8);
    push_harness_icon_spans(&mut left, o.display_app(), true, 1, bg);
    left.push(Span::styled(" ", Style::default().bg(bg)));

    let title = o.title.trim();
    let text = o.text.trim();
    if !title.is_empty() && !text.is_empty() && !text.eq_ignore_ascii_case(title) {
        left.push(Span::styled(
            "↳ ",
            Style::default().fg(theme::SURFACE1).bg(bg),
        ));
        left.push(Span::styled(
            text.to_owned(),
            Style::default().fg(theme::SUBTEXT0).bg(bg),
        ));
    } else {
        let mut meta_groups: Vec<Vec<Span<'static>>> = Vec::new();
        if !o.model.trim().is_empty() {
            meta_groups.push(vec![Span::styled(
                chrome::truncate_str(o.model.trim(), 20),
                Style::default().fg(theme::SUBTEXT0).bg(bg),
            )]);
        }
        if !o.cwd.trim().is_empty() {
            meta_groups.push(vec![Span::styled(
                chrome::truncate_str(&chrome::shorten_path(&o.cwd), 32),
                Style::default().fg(theme::OVERLAY0).bg(bg),
            )]);
        }
        left.extend(chrome::join_span_groups(meta_groups, bg));
    }

    chrome::compose_split_row(left, Vec::new(), selected, theme::BASE, width)
}

fn render_bg_row(
    child: &HookChild,
    is_last: bool,
    selected: bool,
    now_ms: i64,
    width: usize,
) -> Line<'static> {
    let bg = if selected {
        theme::SURFACE0
    } else {
        theme::BASE
    };
    let branch_glyph = if is_last { "└─ " } else { "├─ " };
    let (dot, dot_col) = if child.is_active() {
        ("◐", theme::YELLOW)
    } else if child.outcome.eq_ignore_ascii_case("failed") {
        ("✗", theme::RED)
    } else {
        ("✓", theme::GREEN)
    };
    let text = if !child.text.trim().is_empty() {
        child.text.trim()
    } else if !child.command.trim().is_empty() {
        child.command.trim()
    } else {
        child.effective_role()
    };

    let left = vec![
        Span::styled("       ", Style::default().bg(bg)),
        Span::styled(branch_glyph, Style::default().fg(theme::SURFACE1).bg(bg)),
        Span::styled(format!("{dot} "), Style::default().fg(dot_col).bg(bg)),
        Span::styled(
            format!("{} ", child.effective_role()),
            Style::default().fg(theme::MAUVE).bg(bg),
        ),
        Span::styled(text.to_owned(), Style::default().fg(theme::SUBTEXT0).bg(bg)),
    ];

    let elapsed = chrome::format_age_ms(child.elapsed_ms(spaces_types::TimestampMs(now_ms)));
    let right = if elapsed.is_empty() {
        Vec::new()
    } else {
        vec![Span::styled(
            elapsed,
            Style::default().fg(theme::OVERLAY0).bg(bg),
        )]
    };

    chrome::compose_split_row(left, right, selected, theme::BASE, width)
}

fn render_outcome_row(
    o: &HookOutcome,
    is_current_space: bool,
    selected: bool,
    kitty_icons: bool,
    now_ms: i64,
    space_col_w: usize,
    width: usize,
) -> Line<'static> {
    let bg = if selected {
        theme::SURFACE0
    } else {
        theme::BASE
    };
    let status = outcome_status(o);
    let summary = if !o.title.trim().is_empty() {
        o.title.trim().to_owned()
    } else if !o.text.trim().is_empty() {
        o.text.trim().to_owned()
    } else {
        chrome::shorten_path(&o.cwd)
    };

    let mut left: Vec<Span<'static>> = Vec::with_capacity(kitty_icons::ICON_COLS + 4);
    if kitty_icons {
        push_harness_icon_spans(&mut left, o.display_app(), true, 0, bg);
        left.push(Span::styled(" ", Style::default().bg(bg)));
    } else {
        left.push(Span::styled("  ", Style::default().bg(bg)));
        push_harness_icon_spans(&mut left, o.display_app(), false, 0, bg);
        left.push(Span::styled("  ", Style::default().bg(bg)));
    }
    left.push(Span::styled(
        summary,
        Style::default().fg(theme::TEXT).bg(bg).add_modifier(
            if selected || status.is_attention() {
                Modifier::BOLD
            } else {
                Modifier::empty()
            },
        ),
    ));

    let mut right: Vec<Span<'static>> = Vec::new();
    if !kitty_icons && !o.model.trim().is_empty() && width >= 88 {
        right.push(Span::styled(
            chrome::truncate_str(o.model.trim(), 20),
            Style::default().fg(theme::SUBTEXT0).bg(bg),
        ));
        right.push(Span::styled("  ", Style::default().bg(bg)));
    }

    let space_name = if o.session.trim().is_empty() {
        "-"
    } else {
        o.session.trim()
    };
    let space_fg = if is_current_space {
        theme::LAVENDER
    } else {
        theme::SUBTEXT0
    };
    right.push(Span::styled(
        chrome::pad_right(space_name, space_col_w),
        Style::default()
            .fg(space_fg)
            .bg(bg)
            .add_modifier(if selected || is_current_space {
                Modifier::BOLD
            } else {
                Modifier::empty()
            }),
    ));
    right.push(Span::styled("  ", Style::default().bg(bg)));

    let age = chrome::format_relative_age(o.ts_ms.0, now_ms);
    let tail = format_age_tail(&age, "↺");
    right.push(Span::styled(
        tail,
        Style::default().fg(theme::OVERLAY0).bg(bg),
    ));

    chrome::compose_split_row(left, right, selected, theme::BASE, width)
}

pub fn pane_detail_lines(sp: &Space, p: &Pane, max_lines: usize) -> Vec<Vec<Span<'static>>> {
    let bg = theme::MANTLE;
    let win = if p.window_name.is_empty() {
        &p.window_id
    } else {
        &p.window_name
    };
    let loc = if !win.is_empty() && !p.id.is_empty() {
        format!("{win} ({})", p.id)
    } else if !win.is_empty() {
        win.clone()
    } else {
        p.id.clone()
    };

    let mut id_spans = vec![Span::styled(
        sp.name.clone(),
        Style::default()
            .fg(theme::LAVENDER)
            .bg(bg)
            .add_modifier(Modifier::BOLD),
    )];
    if !loc.is_empty() {
        id_spans.push(Span::styled(
            " › ",
            Style::default().fg(theme::SURFACE1).bg(bg),
        ));
        id_spans.push(Span::styled(
            loc,
            Style::default().fg(theme::SUBTEXT0).bg(bg),
        ));
    }

    let mut l1: Vec<Vec<Span<'static>>> = vec![id_spans];
    if !p.app.trim().is_empty() {
        let mut app_spans = vec![Span::styled(
            p.app.trim().to_owned(),
            Style::default().fg(theme::SUBTEXT0).bg(bg),
        )];
        if !p.profile.trim().is_empty() {
            app_spans.push(Span::styled(
                " — ",
                Style::default().fg(theme::OVERLAY0).bg(bg),
            ));
            app_spans.push(Span::styled(
                p.profile.trim().to_owned(),
                Style::default().fg(theme::MAUVE).bg(bg),
            ));
        }
        l1.push(app_spans);
    }

    let mut st_spans = vec![Span::styled(
        format!("{} {}", p.status.icon(), p.status.label()),
        Style::default()
            .fg(theme::status_color(p.status))
            .bg(bg)
            .add_modifier(if p.status.is_attention() {
                Modifier::BOLD
            } else {
                Modifier::empty()
            }),
    )];
    let age = chrome::format_age_ms(p.age_ms);
    if !age.is_empty() {
        st_spans.push(Span::styled(
            format!(" {age}"),
            Style::default().fg(theme::OVERLAY0).bg(bg),
        ));
    }
    l1.push(st_spans);

    if let Some(h) = &p.hook
        && !h.model.trim().is_empty()
    {
        l1.push(vec![Span::styled(
            format!("model {}", h.model.trim()),
            Style::default().fg(theme::SUBTEXT0).bg(bg),
        )]);
    }
    if !p.cwd.trim().is_empty() {
        l1.push(vec![Span::styled(
            chrome::shorten_path(&p.cwd),
            Style::default().fg(theme::OVERLAY0).bg(bg),
        )]);
    }

    let mut l2: Vec<Vec<Span<'static>>> = Vec::new();
    if let Some(git) = p.git.as_ref().or(sp.git.as_ref()) {
        let badges = git_badges::git_badge_spans(git);
        if !badges.is_empty() {
            l2.push(badges);
        }
    }
    let primary = pane_display_title(p);
    let (action_text, action_col) = pane_action_text(p, &primary);
    if !action_text.is_empty() {
        l2.push(vec![Span::styled(
            action_text,
            Style::default().fg(action_col).bg(bg),
        )]);
    }
    if l2.is_empty() {
        l2.push(vec![Span::styled(
            "Enter focus pane · H hook details · e expand background",
            Style::default().fg(theme::OVERLAY0).bg(bg),
        )]);
    }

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

fn pane_matches_query(sp: &Space, p: &Pane, q: &str) -> bool {
    p.app.to_ascii_lowercase().contains(q)
        || p.profile.to_ascii_lowercase().contains(q)
        || sp.name.to_ascii_lowercase().contains(q)
        || p.conversation_title.to_ascii_lowercase().contains(q)
        || p.screen_title.to_ascii_lowercase().contains(q)
        || p.title.to_ascii_lowercase().contains(q)
        || p.window_name.to_ascii_lowercase().contains(q)
        || p.text.to_ascii_lowercase().contains(q)
        || p.cwd.to_ascii_lowercase().contains(q)
        || p.status.label().to_ascii_lowercase().contains(q)
        || p.git
            .as_ref()
            .is_some_and(|g| g.branch.to_ascii_lowercase().contains(q))
        || p.hook.as_ref().is_some_and(|h| {
            h.title.to_ascii_lowercase().contains(q)
                || h.text.to_ascii_lowercase().contains(q)
                || h.model.to_ascii_lowercase().contains(q)
                || h.waiting_on.to_ascii_lowercase().contains(q)
        })
}

fn outcome_matches_query(o: &HookOutcome, q: &str) -> bool {
    o.session.to_ascii_lowercase().contains(q)
        || o.agent.to_ascii_lowercase().contains(q)
        || o.app.to_ascii_lowercase().contains(q)
        || o.profile.to_ascii_lowercase().contains(q)
        || o.outcome.to_ascii_lowercase().contains(q)
        || o.title.to_ascii_lowercase().contains(q)
        || o.text.to_ascii_lowercase().contains(q)
        || o.model.to_ascii_lowercase().contains(q)
        || o.cwd.to_ascii_lowercase().contains(q)
        || outcome_status(o).label().to_ascii_lowercase().contains(q)
}

fn current_time_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn format_relative_age(now_ms: i64, ts_ms: i64) -> String {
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

    fn sample_outcomes() -> Vec<HookOutcome> {
        vec![
            HookOutcome {
                session: "spaces".into(),
                pane: "%1".into(),
                agent: "claude".into(),
                app: "Claude".into(),
                outcome: "needs_you".into(),
                text: "Approve shell command".into(),
                session_id: "sess-1".into(),
                ts_ms: TimestampMs(1_700_000_000_000),
                ..HookOutcome::default()
            },
            HookOutcome {
                session: "api".into(),
                pane: "%2".into(),
                agent: "codex".into(),
                app: "Codex".into(),
                outcome: "failed".into(),
                text: "Tests failed in rpc".into(),
                session_id: "sess-2".into(),
                ts_ms: TimestampMs(1_700_000_060_000),
                ..HookOutcome::default()
            },
            HookOutcome {
                session: "docs".into(),
                pane: "%3".into(),
                agent: "gemini".into(),
                app: "Gemini".into(),
                outcome: "done".into(),
                text: "Updated README".into(),
                session_id: "sess-3".into(),
                ts_ms: TimestampMs(1_700_000_120_000),
                ..HookOutcome::default()
            },
        ]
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
    fn inbox_combines_live_panes_and_outcomes_with_section_headers() {
        let mut state = InboxViewState::new(sample_outcomes());
        state.set_spaces(vec![Space {
            name: "live-space".into(),
            id: "$1".into(),
            is_current: true,
            panes: vec![Pane {
                id: "%9".into(),
                numeric_id: 9,
                window_id: "@1".into(),
                app: "claude".into(),
                conversation_title: "Fix popup UI".into(),
                status: Status::Working,
                age_ms: 45_000,
                ..Pane::default()
            }],
            ..Space::default()
        }]);
        state.now_ms = Some(1_700_000_180_000);

        let mut term = Terminal::new(TestBackend::new(100, 20)).unwrap();
        term.draw(|f| state.render(f, f.area())).unwrap();
        let text = buffer_text(&term);
        assert!(text.contains("Inbox"));
        assert!(text.contains("NEEDS YOU · 1"));
        assert!(text.contains("FAILED · 1"));
        assert!(text.contains("WORKING · 1"));
        assert!(text.contains("DONE · 1"));
        assert!(text.contains("Fix popup UI"));
        assert!(text.contains("Approve shell command"));
        // Harness name text on the right side of list entries is replaced by its icon glyph.
        assert!(text.contains(theme::harness_icon("claude")));
        assert!(text.contains(theme::harness_icon("codex")));
        assert!(text.contains(theme::harness_icon("gemini")));
        let row_lines: Vec<&str> = text
            .lines()
            .take(15)
            .filter(|l| {
                l.contains("Fix popup UI")
                    || l.contains("Approve shell command")
                    || l.contains("Tests failed in rpc")
                    || l.contains("Updated README")
            })
            .collect();
        assert_eq!(row_lines.len(), 4);
        for row in row_lines {
            assert!(!row.contains("Claude"), "row still had harness text: {row}");
            assert!(!row.contains("Codex"), "row still had harness text: {row}");
            assert!(!row.contains("Gemini"), "row still had harness text: {row}");
            assert!(
                !row.contains('✓'),
                "row should not repeat status tick: {row}"
            );
            assert!(
                !row.contains('●'),
                "row should not repeat status dot: {row}"
            );
            assert!(
                !row.contains('◐'),
                "row should not repeat working glyph: {row}"
            );
            assert!(
                !row.contains('✗'),
                "row should not repeat failed glyph: {row}"
            );
        }
    }

    #[test]
    fn inbox_kitty_icons_align_vertically_on_left_for_live_and_outcomes() {
        let mut state = InboxViewState::new(vec![HookOutcome {
            session: "docs".into(),
            pane: "%3".into(),
            agent: "codex".into(),
            app: "Codex".into(),
            outcome: "done".into(),
            title: "Refactor auth middleware".into(),
            text: "All tests pass".into(),
            session_id: "sess-3".into(),
            ts_ms: TimestampMs(1_700_000_120_000),
            ..HookOutcome::default()
        }]);
        state.set_spaces(vec![Space {
            name: "work".into(),
            id: "$1".into(),
            is_current: true,
            panes: vec![
                Pane {
                    id: "%1".into(),
                    numeric_id: 1,
                    window_id: "@1".into(),
                    app: "claude".into(),
                    conversation_title: "Investigate state tracking".into(),
                    status: Status::Working,
                    text: "Running cargo test".into(),
                    age_ms: 15_000,
                    ..Pane::default()
                },
                Pane {
                    id: "%2".into(),
                    numeric_id: 2,
                    window_id: "@2".into(),
                    app: "opencode".into(),
                    conversation_title: "Fix inbox UI".into(),
                    status: Status::Done,
                    age_ms: 120_000,
                    ..Pane::default()
                },
            ],
            ..Space::default()
        }]);
        state.kitty_icons = true;
        state.now_ms = Some(1_700_000_180_000);

        let agents = state.active_agents();
        assert!(agents.iter().any(|a| a.eq_ignore_ascii_case("claude")));
        assert!(agents.iter().any(|a| a.eq_ignore_ascii_case("opencode")));
        assert!(agents.iter().any(|a| a.eq_ignore_ascii_case("codex")));

        let mut term = Terminal::new(TestBackend::new(100, 20)).unwrap();
        term.draw(|f| state.render(f, f.area())).unwrap();
        let text = buffer_text(&term);
        assert!(text.contains("Investigate state tracking"));
        assert!(text.contains("Fix inbox UI"));
        assert!(text.contains("Refactor auth middleware"));

        // Verify every 4x2 Kitty icon has row 0 and row 1 placeholders at the exact same x columns.
        let buf = term.backend().buffer();
        let mut icon_rows: Vec<(u16, Vec<u16>)> = Vec::new();
        for y in 0..buf.area.height {
            let mut xs = Vec::new();
            for x in 0..buf.area.width {
                if buf[(x, y)].symbol().contains(kitty_icons::PLACEHOLDER_CHAR) {
                    xs.push(x);
                }
            }
            if !xs.is_empty() {
                icon_rows.push((y, xs));
            }
        }
        // 3 items × 2 rows each = 6 icon rows, each 4 cells wide at the exact same x columns.
        assert_eq!(
            icon_rows.len(),
            6,
            "expected 6 kitty icon rows: {icon_rows:?}"
        );
        for pair in icon_rows.as_chunks::<2>().0 {
            assert_eq!(pair[0].0 + 1, pair[1].0, "row0 and row1 must be adjacent");
            assert_eq!(pair[0].1.len(), kitty_icons::ICON_COLS);
            assert_eq!(
                pair[0].1, pair[1].1,
                "row0 and row1 must align horizontally"
            );
        }
        // All three icons should align cleanly on the left (columns 2..6, right after selection bar).
        assert_eq!(icon_rows[0].1, vec![2, 3, 4, 5]);
        assert_eq!(icon_rows[0].1, icon_rows[2].1);
        assert_eq!(icon_rows[0].1, icon_rows[4].1);
    }

    #[test]
    fn inbox_navigation_filters_and_actions() {
        let mut state = InboxViewState::new(sample_outcomes());
        assert_eq!(state.selected, 0);

        // Outcome opens via OpenOutcome
        assert!(matches!(
            state.handle_key(key(KeyCode::Enter)),
            InboxAction::OpenOutcome(_)
        ));
        assert_eq!(
            state.handle_key(key(KeyCode::Char('H'))),
            InboxAction::InspectHook {
                session: Some("spaces".into()),
                pane_id: "%1".into()
            }
        );

        state.handle_key(key(KeyCode::Char('j')));
        assert_eq!(state.selected, 1);
        assert_eq!(
            state.handle_key(key(KeyCode::Char('x'))),
            InboxAction::DismissOutcome("sess-2".into())
        );

        // Quick filter keys: b (needs/failed), d (done), a (all)
        state.handle_key(key(KeyCode::Char('b')));
        assert_eq!(state.filter, AttentionFilter::Needs);
        assert_eq!(state.inbox_items().len(), 2);

        state.handle_key(key(KeyCode::Char('d')));
        assert_eq!(state.filter, AttentionFilter::Done);
        assert_eq!(state.inbox_items().len(), 1);

        state.handle_key(key(KeyCode::Char('a')));
        assert_eq!(state.filter, AttentionFilter::All);
        assert_eq!(state.inbox_items().len(), 3);

        assert_eq!(state.handle_key(key(KeyCode::Esc)), InboxAction::Back);
    }

    #[test]
    fn pane_display_title_strips_osc_spinner_and_status_prefixes() {
        let p1 = Pane {
            app: "claude-code".into(),
            title: "✳ Claude Code".into(),
            ..Pane::default()
        };
        assert_eq!(pane_display_title(&p1), "Claude Code");

        let p2 = Pane {
            app: "claude-code".into(),
            title: "⠋ Fix auth middleware".into(),
            ..Pane::default()
        };
        assert_eq!(pane_display_title(&p2), "Fix auth middleware");

        let p3 = Pane {
            app: "opencode".into(),
            title: "OC | Refactor inbox UI".into(),
            ..Pane::default()
        };
        assert_eq!(pane_display_title(&p3), "Refactor inbox UI");

        let p4 = Pane {
            app: "codex".into(),
            title: "arhammahajan".into(),
            window_name: "zsh".into(),
            cwd: "/home/arhammahajan".into(),
            ..Pane::default()
        };
        assert_eq!(pane_display_title(&p4), "codex");

        let p5 = Pane {
            app: "opencode".into(),
            title: "arhammahajan@fedora:~".into(),
            window_name: "dev".into(),
            cwd: "/home/arhammahajan".into(),
            ..Pane::default()
        };
        assert_eq!(pane_display_title(&p5), "opencode");

        let p6 = Pane {
            app: "kilo".into(),
            title: "Kilo CLI".into(),
            screen_title: "┃".into(),
            window_name: "kilo".into(),
            cwd: "/home/arhammahajan".into(),
            ..Pane::default()
        };
        assert_eq!(pane_display_title(&p6), "kilo");

        // pi's default OSC title `π - <cwd basename>` must fall back to the
        // harness name, while an assigned `/name` conversation title wins.
        let p7 = Pane {
            app: "pi".into(),
            title: "π - spaces".into(),
            cwd: "/home/arhammahajan/dev/spaces".into(),
            ..Pane::default()
        };
        assert_eq!(pane_display_title(&p7), "pi");

        let p8 = Pane {
            app: "pi".into(),
            title: "π - fix inbox titles - spaces".into(),
            conversation_title: "fix inbox titles".into(),
            cwd: "/home/arhammahajan/dev/spaces".into(),
            ..Pane::default()
        };
        assert_eq!(pane_display_title(&p8), "fix inbox titles");

        let p9 = Pane {
            app: "pi".into(),
            title: "π - fix inbox titles - spaces".into(),
            screen_title: "investigate the pi title progression".into(),
            cwd: "/home/arhammahajan/dev/spaces".into(),
            ..Pane::default()
        };
        assert_eq!(pane_display_title(&p9), "investigate the pi title progression");

        // Bare local hostname (tmux's default pane_title when a harness doesn't emit OSC titles)
        // and wrapper names must be ignored so title falls back to harness name.
        assert_eq!(
            clean_pane_osc_title_with_hostnames(
                "fedora",
                "antigravity",
                "spaces",
                "/home/arhammahajan/dev/spaces",
                &["fedora".to_owned()],
            ),
            ""
        );
        assert_eq!(
            clean_pane_osc_title_with_hostnames(
                "spaces",
                "antigravity",
                "zsh",
                "/home/arhammahajan/dev/spaces",
                &["fedora".to_owned()],
            ),
            ""
        );

        // Title progression: harness name -> entered prompt -> assigned title.
        let p_fresh = Pane {
            app: "antigravity".into(),
            title: "".into(),
            window_name: "antigravity".into(),
            cwd: "/home/arhammahajan/dev/spaces".into(),
            ..Pane::default()
        };
        assert_eq!(pane_display_title(&p_fresh), "antigravity");

        let p_prompt = Pane {
            screen_title: "fix inbox antigravity bugs".into(),
            ..p_fresh.clone()
        };
        assert_eq!(pane_display_title(&p_prompt), "fix inbox antigravity bugs");

        let p_assigned = Pane {
            conversation_title: "Inbox Antigravity Fixes".into(),
            ..p_prompt
        };
        assert_eq!(pane_display_title(&p_assigned), "Inbox Antigravity Fixes");

        // Kitty graphics APC capability probes leaked into tmux `pane_title` must be ignored.
        let p_kitty_apc = Pane {
            app: "claude-code".into(),
            title: "Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA".into(),
            window_name: "spaces".into(),
            cwd: "/home/arhammahajan/dev/dots".into(),
            ..Pane::default()
        };
        assert_eq!(pane_display_title(&p_kitty_apc), "claude-code");
    }

    #[test]
    fn outcome_in_reused_pane_stays_visible_when_new_session_id_starts() {
        let live_pane = Pane {
            id: "%0".into(),
            numeric_id: 0,
            app: "claude-code".into(),
            status: Status::Idle,
            hook: Some(spaces_types::HookSummary {
                agent: "claude".into(),
                app: "claude-code".into(),
                state: "idle".into(),
                event: "session_start".into(),
                session_id: "sess-new".into(),
                ..spaces_types::HookSummary::default()
            }),
            ..Pane::default()
        };

        let space = Space {
            name: "0".into(),
            panes: vec![live_pane],
            ..Space::default()
        };

        let old_outcome = OutcomeEntry {
            session: "0".into(),
            pane: "0".into(),
            agent: "claude".into(),
            app: "claude-code".into(),
            outcome: "done".into(),
            title: "Photosynthesis".into(),
            session_id: "sess-old".into(),
            ts_ms: TimestampMs(1_700_000_000_000),
            ..OutcomeEntry::default()
        };

        let mut state = InboxViewState::new(vec![old_outcome]);
        state.set_spaces(vec![space]);

        let items = state.inbox_items();
        assert_eq!(
            items.len(),
            2,
            "both DONE outcome and new IDLE session should appear"
        );
    }
}
