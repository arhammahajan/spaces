use std::collections::HashSet;

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use spaces_types::{
    AttentionFilter, Counts, ExitedSpace, GitInfo, HookChild, HookSummary, Pane, Space, Status,
};
use unicode_width::UnicodeWidthStr;

use crate::theme;
use crate::widgets::{chrome, git_badges};

/// Actions emitted by [`SpacesViewState::handle_key`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpacesAction {
    None,
    OpenSpace(String),
    FocusPane {
        session: String,
        window_id: String,
        pane_id: String,
    },
    OpenTabs(String),
    OpenInbox,
    OpenWorktrees,
    InspectHook {
        pane_id: String,
    },
    OpenNewSpaceModal,
    OpenNewSpaceWithName(String),
    OpenRenameSpaceModal(String),
    OpenKillSpaceModal(String),
    RestoreExited(String),
    DeleteExited(String),
    Refresh,
    Quit,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Row {
    Space(usize),
    Pane { space_idx: usize, pane_idx: usize },
    ExitedHeader,
    Exited(usize),
    Create(String),
}

impl Row {
    fn is_selectable(&self) -> bool {
        !matches!(self, Self::ExitedHeader)
    }
}

enum NavEntry {
    Spacer,
    Row {
        row_idx: usize,
    },
    PaneAction {
        row_idx: usize,
    },
    BgItem {
        row_idx: usize,
        bg_idx: usize,
        is_last: bool,
    },
}

/// State for the hierarchical Spaces + Child Panes navigator view (matching Go `renderNavigator`).
#[derive(Debug, Clone)]
pub struct SpacesViewState {
    pub spaces: Vec<Space>,
    pub exited: Vec<ExitedSpace>,
    pub selected: usize,
    pub search_active: bool,
    pub search_query: String,
    pub search_cursor: usize,
    pub show_exited: bool,
    pub attention_filter: AttentionFilter,
    pub collapsed: HashSet<String>,
    pub expanded_bg: HashSet<String>,
    pub loading: bool,
}

impl Default for SpacesViewState {
    fn default() -> Self {
        Self {
            spaces: Vec::new(),
            exited: Vec::new(),
            selected: 0,
            search_active: false,
            search_query: String::new(),
            search_cursor: 0,
            show_exited: true,
            attention_filter: AttentionFilter::All,
            collapsed: HashSet::new(),
            expanded_bg: HashSet::new(),
            loading: false,
        }
    }
}

impl SpacesViewState {
    pub fn new(spaces: Vec<Space>, exited: Vec<ExitedSpace>) -> Self {
        let mut state = Self {
            spaces,
            exited,
            ..Self::default()
        };
        state.clamp_selection();
        state
    }

    pub fn set_data(&mut self, spaces: Vec<Space>, exited: Vec<ExitedSpace>) {
        let prev_key = self.selected_row_key();
        self.spaces = spaces;
        self.exited = exited;
        self.loading = false;
        if let Some(key) = prev_key {
            let rows = self.visible_rows();
            if let Some(pos) = rows
                .iter()
                .position(|r| self.row_key(r) == Some(key.clone()))
            {
                self.selected = pos;
                return;
            }
        }
        self.clamp_selection();
    }

    fn row_key(&self, row: &Row) -> Option<String> {
        match row {
            Row::Space(si) => Some(format!("s:{}", self.spaces[*si].name)),
            Row::Pane {
                space_idx,
                pane_idx,
            } => Some(format!(
                "p:{}:{}",
                self.spaces[*space_idx].name, self.spaces[*space_idx].panes[*pane_idx].id
            )),
            Row::Exited(ei) => Some(format!("e:{}", self.exited[*ei].name)),
            Row::Create(name) => Some(format!("c:{name}")),
            Row::ExitedHeader => None,
        }
    }

    fn selected_row_key(&self) -> Option<String> {
        let rows = self.visible_rows();
        rows.get(self.selected).and_then(|r| self.row_key(r))
    }

    /// Returns indices of active spaces matching the current attention filter and search query.
    pub fn filtered_space_indices(&self) -> Vec<usize> {
        let q = self.search_query.trim();
        let matches_filter = |sp: &Space| -> bool {
            if self.attention_filter == AttentionFilter::All {
                return true;
            }
            if self.attention_filter.matches(sp.status) {
                return true;
            }
            sp.panes
                .iter()
                .any(|p| self.attention_filter.matches(p.status))
        };

        if q.is_empty() {
            return self
                .spaces
                .iter()
                .enumerate()
                .filter(|(_, sp)| matches_filter(sp))
                .map(|(i, _)| i)
                .collect();
        }

        let mut scored: Vec<(i32, usize)> = self
            .spaces
            .iter()
            .enumerate()
            .filter(|(_, sp)| matches_filter(sp))
            .filter_map(|(i, sp)| {
                let score =
                    space_score(sp, q).or_else(|| space_matches_query(sp, q).then_some(100))?;
                Some((score, i))
            })
            .collect();
        scored.sort_by_key(|&(score, _)| score);
        scored.into_iter().map(|(_, i)| i).collect()
    }

    /// Returns indices of exited spaces matching the search query when `show_exited` is enabled.
    pub fn filtered_exited_indices(&self) -> Vec<usize> {
        if !self.show_exited || self.attention_filter != AttentionFilter::All {
            return Vec::new();
        }
        let q = self.search_query.trim();
        self.exited
            .iter()
            .enumerate()
            .filter(|(_, ex)| q.is_empty() || exited_matches_query(ex, q))
            .map(|(i, _)| i)
            .collect()
    }

    fn visible_rows(&self) -> Vec<Row> {
        let q = self.search_query.trim();
        let active = self.filtered_space_indices();
        let exited = self.filtered_exited_indices();
        let mut rows = Vec::with_capacity(active.len() * 3 + exited.len() + 2);

        for si in active {
            let sp = &self.spaces[si];
            rows.push(Row::Space(si));

            let folded = self.collapsed.contains(&sp.name) && q.is_empty();
            if folded {
                continue;
            }

            let space_itself_matches = !q.is_empty() && {
                let ql = q.to_ascii_lowercase();
                sp.name.to_ascii_lowercase().contains(&ql)
                    || sp.cwd.to_ascii_lowercase().contains(&ql)
                    || git_matches_query(sp.git.as_ref(), &ql)
            };

            let mut pane_indices: Vec<(i32, usize)> = Vec::new();
            for (pi, p) in sp.panes.iter().enumerate() {
                if self.attention_filter != AttentionFilter::All
                    && !self.attention_filter.matches(p.status)
                {
                    continue;
                }
                if !q.is_empty() && !space_itself_matches {
                    if let Some(sc) = pane_score(p, q) {
                        pane_indices.push((sc, pi));
                    } else if fuzzy_match(&p.app, q)
                        || fuzzy_match(&p.title, q)
                        || fuzzy_match(&p.window_name, q)
                        || fuzzy_match(&p.conversation_title, q)
                    {
                        pane_indices.push((100, pi));
                    }
                } else {
                    pane_indices.push((0, pi));
                }
            }
            if !q.is_empty() && !space_itself_matches {
                pane_indices.sort_by_key(|&(sc, _)| sc);
            }
            for (_, pi) in pane_indices {
                rows.push(Row::Pane {
                    space_idx: si,
                    pane_idx: pi,
                });
            }
        }

        if !exited.is_empty() {
            rows.push(Row::ExitedHeader);
            for ei in exited {
                rows.push(Row::Exited(ei));
            }
        }

        if !q.is_empty() && !q.contains(' ') {
            let exact_exists = self.spaces.iter().any(|s| s.name.eq_ignore_ascii_case(q));
            if !exact_exists {
                rows.push(Row::Create(q.to_owned()));
            }
        }

        rows
    }

    pub fn clamp_selection(&mut self) {
        let rows = self.visible_rows();
        if rows.is_empty() {
            self.selected = 0;
            return;
        }
        if self.selected >= rows.len() {
            self.selected = rows.len() - 1;
        }
        if !rows[self.selected].is_selectable() {
            if let Some(pos) = rows
                .iter()
                .enumerate()
                .skip(self.selected)
                .find(|(_, r)| r.is_selectable())
                .map(|(i, _)| i)
                .or_else(|| rows.iter().rposition(Row::is_selectable))
            {
                self.selected = pos;
            }
        }
    }

    fn move_selection(&mut self, delta: isize) {
        let rows = self.visible_rows();
        if rows.is_empty() {
            self.selected = 0;
            return;
        }
        let step: isize = if delta >= 0 { 1 } else { -1 };
        let steps = delta.unsigned_abs().max(1);
        let mut idx = self.selected.min(rows.len() - 1);
        for _ in 0..steps {
            let mut next = idx as isize + step;
            while next >= 0 && (next as usize) < rows.len() && !rows[next as usize].is_selectable()
            {
                next += step;
            }
            if next >= 0 && (next as usize) < rows.len() {
                idx = next as usize;
            } else {
                break;
            }
        }
        self.selected = idx;
    }

    fn jump_space(&mut self, delta: isize) {
        let rows = self.visible_rows();
        if rows.is_empty() {
            return;
        }
        let space_positions: Vec<usize> = rows
            .iter()
            .enumerate()
            .filter_map(|(i, r)| matches!(r, Row::Space(_)).then_some(i))
            .collect();
        if space_positions.is_empty() {
            return;
        }
        if delta > 0 {
            if let Some(&next) = space_positions.iter().find(|&&p| p > self.selected) {
                self.selected = next;
            }
        } else if let Some(&prev) = space_positions.iter().rev().find(|&&p| p < self.selected) {
            self.selected = prev;
        }
    }

    fn selected_row(&self) -> Option<Row> {
        let rows = self.visible_rows();
        rows.get(self.selected).cloned()
    }

    fn selected_space_name(&self) -> Option<String> {
        match self.selected_row()? {
            Row::Space(si) | Row::Pane { space_idx: si, .. } => Some(self.spaces[si].name.clone()),
            _ => None,
        }
    }

    fn set_filter(&mut self, filter: AttentionFilter) {
        if self.attention_filter == filter {
            self.attention_filter = AttentionFilter::All;
        } else {
            self.attention_filter = filter;
        }
        self.selected = 0;
        self.clamp_selection();
    }

    fn cycle_filter(&mut self, reverse: bool) {
        let all = AttentionFilter::all();
        let idx = all
            .iter()
            .position(|&f| f == self.attention_filter)
            .unwrap_or(0);
        let next = if reverse {
            (idx + all.len() - 1) % all.len()
        } else {
            (idx + 1) % all.len()
        };
        self.attention_filter = all[next];
        self.selected = 0;
        self.clamp_selection();
    }

    fn toggle_fold_or_bg(&mut self) {
        match self.selected_row() {
            Some(Row::Space(si)) => {
                let name = self.spaces[si].name.clone();
                if !self.collapsed.remove(&name) {
                    self.collapsed.insert(name);
                }
                self.clamp_selection();
            }
            Some(Row::Pane {
                space_idx,
                pane_idx,
            }) => {
                let sp = &self.spaces[space_idx];
                let p = &sp.panes[pane_idx];
                if !bg_items_for_pane(p).is_empty() {
                    let key = format!("{}\0{}", sp.name, p.id);
                    if !self.expanded_bg.remove(&key) {
                        self.expanded_bg.insert(key);
                    }
                }
            }
            _ => {}
        }
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> SpacesAction {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);

        if self.search_active {
            return self.handle_search_key(key, ctrl);
        }

        match key.code {
            KeyCode::Char('r') if ctrl => SpacesAction::Refresh,
            KeyCode::Char('q') => SpacesAction::Quit,
            KeyCode::Esc => {
                if !self.search_query.is_empty() {
                    self.search_query.clear();
                    self.search_cursor = 0;
                    self.clamp_selection();
                    SpacesAction::None
                } else if self.attention_filter != AttentionFilter::All {
                    self.attention_filter = AttentionFilter::All;
                    self.clamp_selection();
                    SpacesAction::None
                } else {
                    SpacesAction::Quit
                }
            }
            KeyCode::Char('/') => {
                self.search_active = true;
                self.search_cursor = self.search_query.chars().count();
                SpacesAction::None
            }
            KeyCode::Char('j') | KeyCode::Down => {
                self.move_selection(1);
                SpacesAction::None
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.move_selection(-1);
                SpacesAction::None
            }
            KeyCode::Char('h') | KeyCode::Left => {
                self.jump_space(-1);
                SpacesAction::None
            }
            KeyCode::Char('l') => {
                self.jump_space(1);
                SpacesAction::None
            }
            KeyCode::Right => match self.selected_space_name() {
                Some(name) => SpacesAction::OpenTabs(name),
                None => SpacesAction::None,
            },
            KeyCode::Char('g') | KeyCode::Home => {
                self.selected = 0;
                self.clamp_selection();
                SpacesAction::None
            }
            KeyCode::Char('G') | KeyCode::End => {
                let rows = self.visible_rows();
                if let Some(pos) = rows.iter().rposition(Row::is_selectable) {
                    self.selected = pos;
                }
                SpacesAction::None
            }
            KeyCode::Char(' ') => {
                self.toggle_fold_or_bg();
                SpacesAction::None
            }
            KeyCode::Char('e') => {
                if let Some(Row::Pane {
                    space_idx,
                    pane_idx,
                }) = self.selected_row()
                {
                    let sp = &self.spaces[space_idx];
                    let p = &sp.panes[pane_idx];
                    if !bg_items_for_pane(p).is_empty() {
                        let key = format!("{}\0{}", sp.name, p.id);
                        if !self.expanded_bg.remove(&key) {
                            self.expanded_bg.insert(key);
                        }
                        return SpacesAction::None;
                    }
                }
                self.show_exited = !self.show_exited;
                self.clamp_selection();
                SpacesAction::None
            }
            KeyCode::Tab | KeyCode::Char('f') => {
                self.cycle_filter(false);
                SpacesAction::None
            }
            KeyCode::BackTab => {
                self.cycle_filter(true);
                SpacesAction::None
            }
            KeyCode::Char('b') => {
                self.set_filter(AttentionFilter::Needs);
                SpacesAction::None
            }
            KeyCode::Char('w') => {
                self.set_filter(AttentionFilter::Working);
                SpacesAction::None
            }
            KeyCode::Char('a') => {
                self.attention_filter = AttentionFilter::All;
                self.clamp_selection();
                SpacesAction::None
            }
            KeyCode::Char('W') => SpacesAction::OpenWorktrees,
            KeyCode::Char('H') => match self.selected_row() {
                Some(Row::Pane {
                    space_idx,
                    pane_idx,
                }) => SpacesAction::InspectHook {
                    pane_id: self.spaces[space_idx].panes[pane_idx].id.clone(),
                },
                _ => SpacesAction::None,
            },
            KeyCode::Enter => self.activate_selected(),
            KeyCode::Char('t') => match self.selected_space_name() {
                Some(name) => SpacesAction::OpenTabs(name),
                None => SpacesAction::None,
            },
            KeyCode::Char('n') => SpacesAction::OpenNewSpaceModal,
            KeyCode::Char('r') => match self.selected_space_name() {
                Some(name) => SpacesAction::OpenRenameSpaceModal(name),
                None => SpacesAction::None,
            },
            KeyCode::Char('x') | KeyCode::Char('d') => match self.selected_row() {
                Some(Row::Space(idx)) => {
                    SpacesAction::OpenKillSpaceModal(self.spaces[idx].name.clone())
                }
                Some(Row::Pane { space_idx, .. }) => {
                    SpacesAction::OpenKillSpaceModal(self.spaces[space_idx].name.clone())
                }
                Some(Row::Exited(idx)) => SpacesAction::DeleteExited(self.exited[idx].name.clone()),
                _ => SpacesAction::None,
            },
            KeyCode::Char('i') => SpacesAction::OpenInbox,
            KeyCode::Char(c @ '1'..='9') => {
                let target = (c as usize) - ('1' as usize);
                let rows = self.visible_rows();
                let space_positions: Vec<usize> = rows
                    .iter()
                    .enumerate()
                    .filter_map(|(i, r)| matches!(r, Row::Space(_)).then_some(i))
                    .collect();
                if let Some(&pos) = space_positions.get(target) {
                    self.selected = pos;
                }
                SpacesAction::None
            }
            _ => SpacesAction::None,
        }
    }

    fn handle_search_key(&mut self, key: KeyEvent, ctrl: bool) -> SpacesAction {
        match key.code {
            KeyCode::Esc => {
                self.search_active = false;
                self.search_query.clear();
                self.search_cursor = 0;
                self.clamp_selection();
                SpacesAction::None
            }
            KeyCode::Enter => {
                self.search_active = false;
                self.activate_selected()
            }
            KeyCode::Down => {
                self.move_selection(1);
                SpacesAction::None
            }
            KeyCode::Up => {
                self.move_selection(-1);
                SpacesAction::None
            }
            KeyCode::Char('n') if ctrl => {
                self.move_selection(1);
                SpacesAction::None
            }
            KeyCode::Char('p') if ctrl => {
                self.move_selection(-1);
                SpacesAction::None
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
                SpacesAction::None
            }
        }
    }

    fn activate_selected(&self) -> SpacesAction {
        match self.selected_row() {
            Some(Row::Space(idx)) => SpacesAction::OpenSpace(self.spaces[idx].name.clone()),
            Some(Row::Pane {
                space_idx,
                pane_idx,
            }) => {
                let sp = &self.spaces[space_idx];
                let p = &sp.panes[pane_idx];
                SpacesAction::FocusPane {
                    session: sp.name.clone(),
                    window_id: p.window_id.clone(),
                    pane_id: p.id.clone(),
                }
            }
            Some(Row::Exited(idx)) => SpacesAction::RestoreExited(self.exited[idx].name.clone()),
            Some(Row::Create(name)) => SpacesAction::OpenNewSpaceWithName(name),
            _ => SpacesAction::None,
        }
    }

    fn build_entries(&self, rows: &[Row]) -> Vec<NavEntry> {
        let mut entries = Vec::with_capacity(rows.len() * 2);
        for (i, r) in rows.iter().enumerate() {
            match r {
                Row::Space(_) => {
                    if !entries.is_empty() {
                        entries.push(NavEntry::Spacer);
                    }
                    entries.push(NavEntry::Row { row_idx: i });
                }
                Row::Pane {
                    space_idx,
                    pane_idx,
                } => {
                    entries.push(NavEntry::Row { row_idx: i });
                    let sp = &self.spaces[*space_idx];
                    let p = &sp.panes[*pane_idx];
                    if pane_has_active_action_line(sp, p) {
                        entries.push(NavEntry::PaneAction { row_idx: i });
                    }
                    let key = format!("{}\0{}", sp.name, p.id);
                    if self.expanded_bg.contains(&key) {
                        let bg = bg_items_for_pane(p);
                        for bi in 0..bg.len() {
                            entries.push(NavEntry::BgItem {
                                row_idx: i,
                                bg_idx: bi,
                                is_last: bi + 1 == bg.len(),
                            });
                        }
                    }
                }
                Row::ExitedHeader | Row::Create(_) => {
                    if !entries.is_empty() {
                        entries.push(NavEntry::Spacer);
                    }
                    entries.push(NavEntry::Row { row_idx: i });
                }
                Row::Exited(_) => {
                    entries.push(NavEntry::Row { row_idx: i });
                }
            }
        }
        entries
    }

    fn app_col_width(&self, max_w: usize) -> usize {
        let mut col_w = 10usize;
        for sp in &self.spaces {
            for p in &sp.panes {
                let lbl = chrome::truncate_str(&format_app_label(&p.app, &p.profile), max_w);
                col_w = col_w.max(UnicodeWidthStr::width(lbl.as_str()));
            }
        }
        col_w.min(max_w)
    }

    pub fn render(&mut self, frame: &mut Frame, area: Rect) {
        if area.width == 0 || area.height == 0 {
            return;
        }
        chrome::fill_base(frame, area);
        if area.height < 4 {
            frame.render_widget(
                Paragraph::new(Span::styled(
                    " Spaces",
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
        let rows = self.visible_rows();

        let show_dividers = area.height >= 12;
        let detail_h: u16 = if area.height >= 16 {
            2
        } else if area.height >= 10 {
            1
        } else {
            0
        };

        let mut constraints = vec![
            Constraint::Length(1), // header
            Constraint::Length(1), // search
        ];
        if show_dividers {
            constraints.push(Constraint::Length(1)); // top rule
        }
        constraints.push(Constraint::Fill(1)); // body
        if detail_h > 0 {
            if show_dividers {
                constraints.push(Constraint::Length(1)); // bottom rule
            }
            constraints.push(Constraint::Length(detail_h)); // detail bar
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
        let detail_area = if detail_h > 0 {
            if show_dividers {
                chrome::render_rule(frame, chunks[ci]);
                ci += 1;
            }
            let d = chunks[ci];
            ci += 1;
            Some(d)
        } else {
            None
        };
        let hints_area = chunks[ci];

        self.render_header(frame, header_area);
        self.render_search(frame, search_area, &rows);
        self.render_body(frame, body_area, &rows);
        if let Some(da) = detail_area {
            let lines = self.build_detail_lines(&rows);
            chrome::render_detail_lines(frame, da, lines);
        }
        self.render_hints(frame, hints_area);
    }

    fn render_header(&self, frame: &mut Frame, area: Rect) {
        let mut needs = 0u32;
        let mut failed = 0u32;
        let mut working = 0u32;
        let mut done = 0u32;
        for sp in &self.spaces {
            needs = needs.saturating_add(sp.counts.needs);
            failed = failed.saturating_add(sp.counts.failed);
            working = working.saturating_add(sp.counts.working);
            done = done.saturating_add(sp.counts.done);
        }

        let noun = if self.spaces.len() == 1 {
            "space"
        } else {
            "spaces"
        };
        let mut left = vec![
            Span::styled(
                " Spaces",
                Style::default()
                    .fg(theme::TEXT)
                    .bg(theme::MANTLE)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                format!("   {} {noun}", self.spaces.len()),
                Style::default().fg(theme::SUBTEXT0).bg(theme::MANTLE),
            ),
        ];
        if needs > 0 {
            left.push(Span::styled(
                " · ",
                Style::default().fg(theme::SURFACE1).bg(theme::MANTLE),
            ));
            left.push(Span::styled(
                format!("● {needs} needs you"),
                Style::default()
                    .fg(theme::BLUE)
                    .bg(theme::MANTLE)
                    .add_modifier(Modifier::BOLD),
            ));
        }
        if failed > 0 {
            left.push(Span::styled(
                " · ",
                Style::default().fg(theme::SURFACE1).bg(theme::MANTLE),
            ));
            left.push(Span::styled(
                format!("✗ {failed} failed"),
                Style::default()
                    .fg(theme::RED)
                    .bg(theme::MANTLE)
                    .add_modifier(Modifier::BOLD),
            ));
        }
        if working > 0 {
            left.push(Span::styled(
                " · ",
                Style::default().fg(theme::SURFACE1).bg(theme::MANTLE),
            ));
            left.push(Span::styled(
                format!("◐ {working} working"),
                Style::default().fg(theme::YELLOW).bg(theme::MANTLE),
            ));
        }
        if done > 0 {
            left.push(Span::styled(
                " · ",
                Style::default().fg(theme::SURFACE1).bg(theme::MANTLE),
            ));
            left.push(Span::styled(
                format!("✓ {done} done"),
                Style::default().fg(theme::GREEN).bg(theme::MANTLE),
            ));
        }

        let mut right = Vec::new();
        for (i, &filter) in AttentionFilter::all().iter().enumerate() {
            if i > 0 {
                right.push(Span::styled(" ", Style::default().bg(theme::MANTLE)));
            }
            if filter == self.attention_filter {
                right.push(Span::styled(
                    format!("[{}]", filter.label()),
                    theme::active_pill(),
                ));
            } else {
                right.push(Span::styled(filter.label(), theme::inactive_pill()));
            }
        }
        right.push(Span::styled(" ", Style::default().bg(theme::MANTLE)));

        chrome::render_header_bar(frame, area, left, right);
    }

    fn render_search(&self, frame: &mut Frame, area: Rect, rows: &[Row]) {
        let input = chrome::TextInput {
            value: self.search_query.clone(),
            cursor: self.search_cursor.min(self.search_query.chars().count()),
        };
        let mut right = Vec::new();
        if !self.search_query.trim().is_empty() {
            let matches = rows
                .iter()
                .filter(|r| matches!(r, Row::Pane { .. } | Row::Exited(_)))
                .count();
            let noun = if matches == 1 { "match" } else { "matches" };
            right.push(Span::styled(format!("{matches} {noun} "), theme::muted()));
        }
        chrome::render_search_bar(
            frame,
            area,
            &input,
            self.search_active,
            "Search spaces, agents, branches, paths…",
            right,
        );
    }

    fn render_body(&self, frame: &mut Frame, area: Rect, rows: &[Row]) {
        let width = area.width as usize;
        let height = area.height as usize;
        if width == 0 || height == 0 {
            return;
        }

        if rows.is_empty() {
            let msg = if self.loading && self.spaces.is_empty() {
                "  Loading spaces…"
            } else if !self.search_query.trim().is_empty()
                || self.attention_filter != AttentionFilter::All
            {
                "  No spaces match this filter."
            } else {
                "  No running spaces. Press n to create one."
            };
            frame.render_widget(
                Paragraph::new(Span::styled(msg, theme::muted()))
                    .style(Style::default().bg(theme::BASE)),
                area,
            );
            return;
        }

        let entries = self.build_entries(rows);
        let sel_entry = entries
            .iter()
            .position(|e| matches!(e, NavEntry::Row { row_idx } if *row_idx == self.selected))
            .unwrap_or(0);
        let start = chrome::window_start(sel_entry, entries.len(), height);

        let max_app_w = if width >= 92 {
            24
        } else if width >= 68 {
            20
        } else {
            14
        };
        let app_col_w = self.app_col_width(max_app_w);

        let mut lines: Vec<Line<'static>> = Vec::with_capacity(height);
        for i in 0..height {
            let Some(entry) = entries.get(start + i) else {
                lines.push(Line::default().style(Style::default().bg(theme::BASE)));
                continue;
            };
            let line = match entry {
                NavEntry::Spacer => Line::default().style(Style::default().bg(theme::BASE)),
                NavEntry::Row { row_idx } => {
                    let selected = *row_idx == self.selected;
                    self.render_row(&rows[*row_idx], selected, width, app_col_w, max_app_w)
                }
                NavEntry::PaneAction { row_idx } => {
                    let selected = *row_idx == self.selected;
                    if let Row::Pane {
                        space_idx,
                        pane_idx,
                    } = &rows[*row_idx]
                    {
                        render_pane_action_row(
                            &self.spaces[*space_idx],
                            &self.spaces[*space_idx].panes[*pane_idx],
                            selected,
                            width,
                        )
                    } else {
                        Line::default().style(Style::default().bg(theme::BASE))
                    }
                }
                NavEntry::BgItem {
                    row_idx,
                    bg_idx,
                    is_last,
                } => {
                    let selected = *row_idx == self.selected;
                    if let Row::Pane {
                        space_idx,
                        pane_idx,
                    } = &rows[*row_idx]
                    {
                        let items = bg_items_for_pane(&self.spaces[*space_idx].panes[*pane_idx]);
                        if let Some(bg) = items.get(*bg_idx) {
                            render_bg_row(bg, *is_last, selected, width)
                        } else {
                            Line::default().style(Style::default().bg(theme::BASE))
                        }
                    } else {
                        Line::default().style(Style::default().bg(theme::BASE))
                    }
                }
            };
            lines.push(line);
        }

        frame.render_widget(
            Paragraph::new(lines).style(Style::default().bg(theme::BASE)),
            area,
        );
    }

    fn render_row(
        &self,
        row: &Row,
        selected: bool,
        width: usize,
        app_col_w: usize,
        max_app_w: usize,
    ) -> Line<'static> {
        match row {
            Row::ExitedHeader => {
                let count = self.filtered_exited_indices().len();
                chrome::section_rule_line(
                    vec![Span::styled(
                        format!("  EXITED · {count}"),
                        Style::default()
                            .fg(theme::OVERLAY0)
                            .bg(theme::BASE)
                            .add_modifier(Modifier::BOLD),
                    )],
                    width,
                )
            }
            Row::Space(si) => self.render_space_row(&self.spaces[*si], selected, width),
            Row::Pane {
                space_idx,
                pane_idx,
            } => self.render_pane_row(
                &self.spaces[*space_idx],
                &self.spaces[*space_idx].panes[*pane_idx],
                selected,
                width,
                app_col_w,
                max_app_w,
            ),
            Row::Exited(ei) => render_exited_row(&self.exited[*ei], selected, width),
            Row::Create(name) => chrome::compose_split_row(
                vec![Span::styled(
                    format!("  + Create space \"{name}\""),
                    Style::default()
                        .fg(theme::GREEN)
                        .add_modifier(Modifier::BOLD),
                )],
                Vec::new(),
                selected,
                theme::BASE,
                width,
            ),
        }
    }

    fn render_space_row(&self, sp: &Space, selected: bool, width: usize) -> Line<'static> {
        let chev = if self.collapsed.contains(&sp.name) && self.search_query.trim().is_empty() {
            "▸ "
        } else {
            "▾ "
        };

        let mut left: Vec<Span<'static>> = vec![
            Span::styled(chev, Style::default().fg(theme::OVERLAY0)),
            Span::styled(
                sp.name.clone(),
                Style::default()
                    .fg(theme::TEXT)
                    .add_modifier(Modifier::BOLD),
            ),
        ];

        if sp.is_current {
            left.push(Span::raw("  "));
            left.push(Span::styled(
                "current",
                Style::default().fg(theme::LAVENDER),
            ));
        }

        let wt_count = space_linked_worktree_count(sp);
        if wt_count > 0 {
            let noun = if wt_count == 1 { "wt" } else { "wts" };
            left.push(Span::raw("  "));
            left.push(Span::styled(
                format!("⎇ {wt_count} {noun}"),
                Style::default().fg(theme::MAUVE),
            ));
        }

        if let Some(git) = &sp.git {
            let badges = git_badges::git_badge_spans(git);
            if !badges.is_empty() {
                left.push(Span::raw("   "));
                left.extend(badges);
            }
        }

        let mut right: Vec<Span<'static>> = Vec::new();
        let badges = space_count_badges(&sp.counts);
        if !badges.is_empty() {
            right.extend(badges);
            right.push(Span::raw("  "));
        }
        let win_n = window_count(sp);
        let pane_n = sp.panes.len();
        let meta = if width >= 96 {
            let p_noun = if pane_n == 1 { "pane" } else { "panes" };
            format!("{win_n} win · {pane_n} {p_noun}")
        } else {
            format!("{win_n}w · {pane_n}p")
        };
        right.push(Span::styled(meta, Style::default().fg(theme::OVERLAY0)));

        chrome::compose_split_row(left, right, selected, theme::MANTLE, width)
    }

    fn render_pane_row(
        &self,
        sp: &Space,
        p: &Pane,
        selected: bool,
        width: usize,
        app_col_w: usize,
        max_app_w: usize,
    ) -> Line<'static> {
        let conv = pane_conversation_name(p);
        let has_action = pane_has_active_action_line(sp, p);

        let mut right: Vec<Span<'static>> = Vec::new();
        if !has_action {
            if pane_shows_git(sp, p)
                && let Some(git) = &p.git
            {
                let badges = git_badges::git_badge_spans(git);
                if !badges.is_empty() {
                    right.extend(badges);
                    right.push(Span::raw("  "));
                }
            }
            if width >= 84
                && let Some(h) = &p.hook
                && !h.model.trim().is_empty()
            {
                right.push(Span::styled(
                    chrome::truncate_str(h.model.trim(), 20),
                    Style::default().fg(theme::SUBTEXT0),
                ));
                right.push(Span::raw("  "));
            }
        }

        let bg_items = bg_items_for_pane(p);
        if !bg_items.is_empty() && width >= 60 {
            let key = format!("{}\0{}", sp.name, p.id);
            let chev = if self.expanded_bg.contains(&key) {
                "▾"
            } else {
                "▸"
            };
            let active_n = bg_items.iter().filter(|b| b.is_active()).count();
            let lbl = if active_n > 0 {
                format!("{chev} +{active_n} bg")
            } else {
                format!("{chev} {} bg", bg_items.len())
            };
            right.push(Span::styled(
                lbl,
                Style::default()
                    .fg(if active_n > 0 {
                        theme::BLUE
                    } else {
                        theme::OVERLAY0
                    })
                    .add_modifier(if active_n > 0 {
                        Modifier::BOLD
                    } else {
                        Modifier::empty()
                    }),
            ));
            right.push(Span::raw("  "));
        }

        // Fixed-width status + age tail
        let status_lbl = chrome::pad_right(p.status.label(), 9);
        let mut status_st = Style::default().fg(theme::status_color(p.status));
        if p.status.is_attention() {
            status_st = status_st.add_modifier(Modifier::BOLD);
        }
        right.push(Span::styled(status_lbl, status_st));
        let age = if p.age_ms > 0 {
            format!(" {:>3}", chrome::format_age_ms(p.age_ms))
        } else {
            "    ".to_owned()
        };
        right.push(Span::styled(age, Style::default().fg(theme::OVERLAY0)));

        // Left: `  <icon>  <App — Profile>  <Title>`
        let mut left: Vec<Span<'static>> = vec![
            Span::raw("  "),
            Span::styled(
                p.status.icon(),
                Style::default()
                    .fg(theme::status_color(p.status))
                    .add_modifier(if p.status != Status::Idle {
                        Modifier::BOLD
                    } else {
                        Modifier::empty()
                    }),
            ),
            Span::raw("  "),
        ];

        let app_label = if !p.app.trim().is_empty() {
            format_app_label(&p.app, &p.profile)
        } else if !p.window_name.trim().is_empty() {
            p.window_name.trim().to_owned()
        } else {
            p.command.trim().to_owned()
        };
        left.extend(styled_app_col(&app_label, app_col_w, max_app_w, selected));

        if !conv.is_empty() {
            left.push(Span::raw("  "));
            let mut title_st = Style::default().fg(theme::TEXT);
            if selected || p.status.is_attention() {
                title_st = title_st.add_modifier(Modifier::BOLD);
            }
            left.push(Span::styled(conv, title_st));
        }

        chrome::compose_split_row(left, right, selected, theme::BASE, width)
    }

    fn build_detail_lines(&self, rows: &[Row]) -> Vec<Vec<Span<'static>>> {
        let sep = Span::styled(" · ", Style::default().fg(theme::SURFACE1));
        match rows.get(self.selected) {
            Some(Row::Space(si)) => {
                let sp = &self.spaces[*si];
                let mut l1 = vec![Span::styled(
                    sp.name.clone(),
                    Style::default()
                        .fg(theme::LAVENDER)
                        .add_modifier(Modifier::BOLD),
                )];
                if !sp.cwd.trim().is_empty() {
                    l1.push(sep.clone());
                    l1.push(Span::styled(
                        chrome::shorten_path(&sp.cwd),
                        Style::default().fg(theme::SUBTEXT0),
                    ));
                }
                if let Some(git) = &sp.git {
                    let badges = git_badges::git_badge_spans(git);
                    if !badges.is_empty() {
                        l1.push(sep.clone());
                        l1.extend(badges);
                    }
                }
                let l2 = vec![Span::styled(
                    format!(
                        "{} windows · {} panes · Enter open space · t tabs · Space fold · n new · r rename · x kill",
                        window_count(sp),
                        sp.panes.len()
                    ),
                    Style::default().fg(theme::OVERLAY0),
                )];
                vec![l1, l2]
            }
            Some(Row::Pane {
                space_idx,
                pane_idx,
            }) => {
                let sp = &self.spaces[*space_idx];
                let p = &sp.panes[*pane_idx];
                let mut l1 = vec![
                    Span::styled(
                        format!("{} {}", p.status.icon(), p.status.label()),
                        Style::default()
                            .fg(theme::status_color(p.status))
                            .add_modifier(Modifier::BOLD),
                    ),
                    sep.clone(),
                    Span::styled(sp.name.clone(), Style::default().fg(theme::LAVENDER)),
                ];
                if !p.window_name.trim().is_empty() {
                    l1.push(sep.clone());
                    l1.push(Span::styled(
                        format!("{}:{}", p.window_index, p.window_name),
                        Style::default().fg(theme::SUBTEXT0),
                    ));
                }
                if !p.cwd.trim().is_empty() {
                    l1.push(sep.clone());
                    l1.push(Span::styled(
                        chrome::shorten_path(&p.cwd),
                        Style::default().fg(theme::OVERLAY0),
                    ));
                }
                if let Some(h) = &p.hook
                    && !h.model.trim().is_empty()
                {
                    l1.push(sep.clone());
                    l1.push(Span::styled(
                        h.model.trim().to_owned(),
                        Style::default().fg(theme::MAUVE),
                    ));
                }

                let mut l2 = Vec::new();
                let conv = pane_conversation_name(p);
                let action = pane_action_text(p, &conv);
                if !action.is_empty() {
                    l2.push(Span::styled(action, Style::default().fg(theme::TEXT)));
                } else if !conv.is_empty() {
                    l2.push(Span::styled(conv, Style::default().fg(theme::SUBTEXT0)));
                } else {
                    l2.push(Span::styled(
                        format!("Pane {} · Enter focus · t tabs · H hook detail", p.id),
                        Style::default().fg(theme::OVERLAY0),
                    ));
                }
                vec![l1, l2]
            }
            Some(Row::Exited(ei)) => {
                let ex = &self.exited[*ei];
                let mut l1 = vec![
                    Span::styled("○ Exited", Style::default().fg(theme::OVERLAY0)),
                    sep.clone(),
                    Span::styled(
                        ex.name.clone(),
                        Style::default()
                            .fg(theme::TEXT)
                            .add_modifier(Modifier::BOLD),
                    ),
                ];
                if !ex.cwd.trim().is_empty() {
                    l1.push(sep.clone());
                    l1.push(Span::styled(
                        chrome::shorten_path(&ex.cwd),
                        Style::default().fg(theme::SUBTEXT0),
                    ));
                }
                let l2 = vec![Span::styled(
                    format!(
                        "{}w/{}p · Enter restore snapshot · d/x delete snapshot",
                        ex.window_count, ex.pane_count
                    ),
                    Style::default().fg(theme::OVERLAY0),
                )];
                vec![l1, l2]
            }
            Some(Row::Create(name)) => vec![
                vec![Span::styled(
                    format!("Create new space \"{name}\""),
                    Style::default().fg(theme::GREEN),
                )],
                vec![Span::styled(
                    "Press Enter to open the New Space dialog with this name.",
                    Style::default().fg(theme::OVERLAY0),
                )],
            ],
            _ => vec![vec![Span::styled(
                "No spaces selected.",
                Style::default().fg(theme::OVERLAY0),
            )]],
        }
    }

    fn render_hints(&self, frame: &mut Frame, area: Rect) {
        let hints: &[(&str, &str)] = if self.search_active {
            &[
                ("type", "filter"),
                ("↑↓", "move"),
                ("Enter", "open"),
                ("Esc", "clear"),
            ]
        } else {
            &[
                ("↑↓", "move"),
                ("h/l", "space"),
                ("Enter", "open"),
                ("Space", "fold"),
                ("t", "tabs"),
                ("i", "inbox"),
                ("W", "worktrees"),
                ("n", "new"),
                ("r", "rename"),
                ("x", "kill"),
                ("Tab", "filter"),
                ("/", "search"),
                ("Esc", "close"),
            ]
        };
        chrome::render_hints_bar(frame, area, hints);
    }
}

fn render_exited_row(ex: &ExitedSpace, selected: bool, width: usize) -> Line<'static> {
    let mut left = vec![
        Span::styled("  ○  ", Style::default().fg(theme::OVERLAY0)),
        Span::styled(
            ex.name.clone(),
            Style::default()
                .fg(theme::SUBTEXT0)
                .add_modifier(if selected {
                    Modifier::BOLD
                } else {
                    Modifier::empty()
                }),
        ),
    ];
    if !ex.agents.is_empty() {
        left.push(Span::raw("  "));
        left.push(Span::styled(
            ex.agents.join(", "),
            Style::default().fg(theme::OVERLAY0),
        ));
    }

    let mut right = Vec::new();
    if ex.window_count > 0 || ex.pane_count > 0 {
        right.push(Span::styled(
            format!("{}w · {}p", ex.window_count, ex.pane_count),
            Style::default().fg(theme::OVERLAY0),
        ));
    }
    chrome::compose_split_row(left, right, selected, theme::BASE, width)
}

fn render_pane_action_row(sp: &Space, p: &Pane, selected: bool, width: usize) -> Line<'static> {
    let conv = pane_conversation_name(p);
    let action = pane_action_text(p, &conv);
    let action_color = match p.status {
        Status::NeedsYou => theme::BLUE,
        Status::Failed => theme::RED,
        Status::Working => theme::SUBTEXT0,
        _ => theme::OVERLAY0,
    };
    let mut left = vec![
        Span::raw("     "),
        Span::styled("↳ ", Style::default().fg(theme::SURFACE1)),
    ];
    if !action.is_empty() {
        left.push(Span::styled(
            action,
            Style::default()
                .fg(action_color)
                .add_modifier(if p.status.is_attention() {
                    Modifier::BOLD
                } else {
                    Modifier::empty()
                }),
        ));
    } else if !p.cwd.trim().is_empty() {
        left.push(Span::styled(
            chrome::shorten_path(&p.cwd),
            Style::default().fg(theme::OVERLAY0),
        ));
    }

    let mut right = Vec::new();
    if pane_shows_git(sp, p)
        && let Some(git) = &p.git
    {
        right.extend(git_badges::git_badge_spans(git));
    }
    if let Some(h) = &p.hook
        && !h.model.trim().is_empty()
    {
        if !right.is_empty() {
            right.push(Span::raw("  "));
        }
        right.push(Span::styled(
            chrome::truncate_str(h.model.trim(), 20),
            Style::default().fg(theme::OVERLAY0),
        ));
    }
    chrome::compose_split_row(left, right, selected, theme::BASE, width)
}

fn render_bg_row(bg: &HookChild, is_last: bool, selected: bool, width: usize) -> Line<'static> {
    let tree = if is_last { "└─ " } else { "├─ " };
    let (icon, color) = if bg.is_active() {
        ("◐", theme::YELLOW)
    } else if bg.outcome.eq_ignore_ascii_case("failed") {
        ("✗", theme::RED)
    } else {
        ("✓", theme::GREEN)
    };
    let role = bg.effective_role();
    let text = if !bg.text.trim().is_empty() {
        bg.text.trim()
    } else if !bg.command.trim().is_empty() {
        bg.command.trim()
    } else {
        bg.state.trim()
    };
    let left = vec![
        Span::raw("       "),
        Span::styled(tree, Style::default().fg(theme::SURFACE1)),
        Span::styled(format!("{icon} "), Style::default().fg(color)),
        Span::styled(format!("{role} "), Style::default().fg(theme::MAUVE)),
        Span::styled(text.to_owned(), Style::default().fg(theme::SUBTEXT0)),
    ];
    chrome::compose_split_row(left, Vec::new(), selected, theme::BASE, width)
}

fn bg_items_for_pane(p: &Pane) -> Vec<&HookChild> {
    let Some(h) = p.hook.as_ref() else {
        return Vec::new();
    };
    h.children.iter().chain(h.background_tasks.iter()).collect()
}

fn pane_shows_git(sp: &Space, p: &Pane) -> bool {
    let Some(pg) = p.git.as_ref() else {
        return false;
    };
    let Some(sg) = sp.git.as_ref() else {
        return true;
    };
    pg.branch != sg.branch
        || pg.repo_root != sg.repo_root
        || pg.worktree_name != sg.worktree_name
        || pg.is_dirty != sg.is_dirty
}

fn pane_has_active_action_line(sp: &Space, p: &Pane) -> bool {
    if !p.is_agent() {
        return false;
    }
    if !matches!(
        p.status,
        Status::NeedsYou | Status::Failed | Status::Working
    ) {
        return false;
    }
    let conv = pane_conversation_name(p);
    !pane_action_text(p, &conv).is_empty()
        || pane_shows_git(sp, p)
        || p.hook.as_ref().is_some_and(|h| !h.model.trim().is_empty())
}

fn pane_conversation_name(p: &Pane) -> String {
    if !p.conversation_title.trim().is_empty() {
        return p.conversation_title.trim().to_owned();
    }
    if let Some(h) = &p.hook
        && !h.title.trim().is_empty()
    {
        return h.title.trim().to_owned();
    }
    if !p.title.trim().is_empty()
        && !p.title.trim().eq_ignore_ascii_case(&p.app)
        && !p.title.trim().eq_ignore_ascii_case(&p.command)
    {
        return p.title.trim().to_owned();
    }
    String::new()
}

fn pane_action_text(p: &Pane, primary: &str) -> String {
    if let Some(h) = &p.hook {
        if !h.waiting_on.trim().is_empty() {
            return h.waiting_on.trim().to_owned();
        }
        if !h.text.trim().is_empty() && !h.text.trim().eq_ignore_ascii_case(primary) {
            return h.text.trim().to_owned();
        }
    }
    if !p.text.trim().is_empty() && !p.text.trim().eq_ignore_ascii_case(primary) {
        return p.text.trim().to_owned();
    }
    String::new()
}

fn format_app_label(app: &str, profile: &str) -> String {
    let a = app.trim();
    let p = profile.trim();
    if !a.is_empty() && !p.is_empty() && !p.eq_ignore_ascii_case("default") {
        format!("{a} — {p}")
    } else if !a.is_empty() {
        a.to_owned()
    } else {
        p.to_owned()
    }
}

fn styled_app_col(label: &str, col_w: usize, max_w: usize, selected: bool) -> Vec<Span<'static>> {
    let clipped = chrome::truncate_str(label, max_w);
    let w = UnicodeWidthStr::width(clipped.as_str());
    let app_fg: Color = if selected {
        theme::TEXT
    } else {
        theme::SUBTEXT0
    };
    let mut app_st = Style::default().fg(app_fg);
    let mut prof_st = Style::default().fg(theme::MAUVE);
    if selected {
        app_st = app_st.add_modifier(Modifier::BOLD);
        prof_st = prof_st.add_modifier(Modifier::BOLD);
    }
    let mut out = Vec::new();
    if let Some((left, right)) = clipped.split_once(" — ") {
        out.push(Span::styled(left.to_owned(), app_st));
        out.push(Span::styled(" — ", Style::default().fg(theme::OVERLAY0)));
        out.push(Span::styled(right.to_owned(), prof_st));
    } else {
        out.push(Span::styled(clipped, app_st));
    }
    if w < col_w {
        out.push(Span::raw(" ".repeat(col_w - w)));
    }
    out
}

fn window_count(sp: &Space) -> usize {
    if !sp.windows.is_empty() {
        sp.windows.len()
    } else {
        let ids: HashSet<&str> = sp.panes.iter().map(|p| p.window_id.as_str()).collect();
        ids.len()
    }
}

fn space_linked_worktree_count(sp: &Space) -> usize {
    let mut seen: HashSet<&str> = HashSet::new();
    if !sp.worktree_path.trim().is_empty() {
        seen.insert(sp.worktree_path.trim());
    } else if let Some(g) = &sp.git
        && g.is_worktree
        && !g.repo_root.trim().is_empty()
    {
        seen.insert(g.repo_root.trim());
    }
    for w in &sp.windows {
        if !w.worktree_path.trim().is_empty() {
            seen.insert(w.worktree_path.trim());
        }
    }
    for p in &sp.panes {
        if let Some(g) = &p.git
            && g.is_worktree
            && !g.repo_root.trim().is_empty()
        {
            seen.insert(g.repo_root.trim());
        }
    }
    seen.len()
}

fn space_count_badges(c: &Counts) -> Vec<Span<'static>> {
    let mut out = Vec::new();
    let mut push = |text: String, color: Color, bold: bool| {
        if !out.is_empty() {
            out.push(Span::raw(" "));
        }
        let mut st = Style::default().fg(color);
        if bold {
            st = st.add_modifier(Modifier::BOLD);
        }
        out.push(Span::styled(text, st));
    };
    if c.needs > 0 {
        push(format!("●{}", c.needs), theme::BLUE, true);
    }
    if c.failed > 0 {
        push(format!("✗{}", c.failed), theme::RED, true);
    }
    if c.working > 0 {
        push(format!("◐{}", c.working), theme::YELLOW, false);
    }
    if c.done > 0 {
        push(format!("✓{}", c.done), theme::GREEN, false);
    }
    out
}

/// Ranks a space against a search query, lower is better.
///
/// Mirrors Go `model.SpaceScore`:
/// exact name (0) < name prefix (5) < name substring (10) < cwd substring (20) <
/// git branch/worktree/PR (22) < best [`pane_score`].
pub fn space_score(space: &Space, query: &str) -> Option<i32> {
    let q = query.trim().to_ascii_lowercase();
    if q.is_empty() {
        return Some(0);
    }
    let name = space.name.to_ascii_lowercase();
    if name == q {
        return Some(0);
    }
    if name.starts_with(&q) {
        return Some(5);
    }
    if name.contains(&q) {
        return Some(10);
    }
    let cwd = space.cwd.to_ascii_lowercase();
    if !cwd.is_empty() && cwd.contains(&q) {
        return Some(20);
    }
    if git_matches_query(space.git.as_ref(), &q)
        || (!space.worktree_name.is_empty()
            && space.worktree_name.to_ascii_lowercase().contains(&q))
    {
        return Some(22);
    }
    space.panes.iter().filter_map(|p| pane_score(p, &q)).min()
}

/// Ranks a pane against a search query, lower is better.
pub fn pane_score(pane: &Pane, query: &str) -> Option<i32> {
    let q = query.trim().to_ascii_lowercase();
    if q.is_empty() {
        return Some(0);
    }

    let app = pane.app.to_ascii_lowercase();
    let profile = pane.profile.to_ascii_lowercase();
    let title = pane.title.to_ascii_lowercase();
    let conv_title = pane.conversation_title.to_ascii_lowercase();
    let screen_title = pane.screen_title.to_ascii_lowercase();
    let tab = pane.window_name.to_ascii_lowercase();
    let text = pane.text.to_ascii_lowercase();
    let cwd = pane.cwd.to_ascii_lowercase();

    if app == q {
        return Some(20);
    }
    if !app.is_empty() && app.starts_with(&q) {
        return Some(25);
    }
    if tab == q {
        return Some(30);
    }
    if !tab.is_empty() && tab.starts_with(&q) {
        return Some(35);
    }
    if (!conv_title.is_empty() && conv_title.contains(&q))
        || (!title.is_empty() && title.contains(&q))
        || (!screen_title.is_empty() && screen_title.contains(&q))
    {
        return Some(40);
    }
    if let Some(git) = pane.git.as_ref() {
        if !git.branch.is_empty() && git.branch.to_ascii_lowercase().contains(&q) {
            return Some(42);
        }
        if git.is_worktree
            && (q == "worktree"
                || q == "wt"
                || (!git.worktree_name.is_empty()
                    && git.worktree_name.to_ascii_lowercase().contains(&q))
                || (!git.repo_name.is_empty() && git.repo_name.to_ascii_lowercase().contains(&q)))
        {
            return Some(43);
        }
    }
    if !app.is_empty() && app.contains(&q) {
        return Some(45);
    }
    if !profile.is_empty() && profile.contains(&q) {
        return Some(46);
    }
    if !tab.is_empty() && tab.contains(&q) {
        return Some(50);
    }
    if !text.is_empty() && text.contains(&q) {
        return Some(55);
    }
    if git_pr_matches_query(pane.git.as_ref(), &q) {
        return Some(56);
    }
    let hook = hook_text(pane.hook.as_ref());
    if !hook.is_empty() && hook.contains(&q) {
        return Some(58);
    }
    if !cwd.is_empty() && cwd.contains(&q) {
        return Some(60);
    }
    if pane.status.label().to_ascii_lowercase().contains(&q) {
        return Some(65);
    }
    None
}

fn git_matches_query(git: Option<&GitInfo>, q: &str) -> bool {
    let Some(g) = git else {
        return false;
    };
    if !g.branch.is_empty() && g.branch.to_ascii_lowercase().contains(q) {
        return true;
    }
    if g.is_worktree {
        if q == "worktree" || q == "wt" {
            return true;
        }
        if !g.worktree_name.is_empty() && g.worktree_name.to_ascii_lowercase().contains(q) {
            return true;
        }
        if !g.repo_name.is_empty() && g.repo_name.to_ascii_lowercase().contains(q) {
            return true;
        }
    }
    git_pr_matches_query(Some(g), q)
}

fn git_pr_matches_query(git: Option<&GitInfo>, q: &str) -> bool {
    let Some(pr) = git.and_then(|g| g.pr.as_ref()) else {
        return false;
    };
    if pr.number > 0 && format!("#{}", pr.number).contains(q) {
        return true;
    }
    !pr.title.is_empty() && pr.title.to_ascii_lowercase().contains(q)
}

fn hook_text(hook: Option<&HookSummary>) -> String {
    let Some(h) = hook else {
        return String::new();
    };
    let mut parts: Vec<&str> = vec![
        &h.title,
        &h.model,
        &h.session_id,
        &h.event,
        &h.kind,
        &h.waiting_on,
    ];
    for item in h.children.iter().chain(h.background_tasks.iter()) {
        parts.extend([
            item.kind.as_str(),
            item.effective_role(),
            item.category.as_str(),
            item.command.as_str(),
            item.text.as_str(),
            item.state.as_str(),
            item.outcome.as_str(),
        ]);
    }
    parts.join(" ").to_ascii_lowercase()
}

/// Case-insensitive fuzzy subsequence matcher.
pub fn fuzzy_match(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    let hay = haystack.to_ascii_lowercase();
    let ned = needle.to_ascii_lowercase();
    if hay.contains(&ned) {
        return true;
    }
    let mut chars = ned.chars();
    let mut current = match chars.next() {
        Some(c) => c,
        None => return true,
    };
    for hc in hay.chars() {
        if hc == current {
            match chars.next() {
                Some(next) => current = next,
                None => return true,
            }
        }
    }
    false
}

fn space_matches_query(sp: &Space, q: &str) -> bool {
    if fuzzy_match(&sp.name, q)
        || fuzzy_match(&sp.cwd, q)
        || fuzzy_match(&sp.worktree_name, q)
        || fuzzy_match(sp.status.label(), q)
    {
        return true;
    }
    if let Some(git) = &sp.git
        && (fuzzy_match(&git.branch, q)
            || fuzzy_match(&git.repo_name, q)
            || fuzzy_match(&git.worktree_name, q))
    {
        return true;
    }
    sp.panes.iter().any(|p| {
        fuzzy_match(&p.app, q)
            || fuzzy_match(&p.title, q)
            || fuzzy_match(&p.window_name, q)
            || fuzzy_match(&p.conversation_title, q)
    })
}

fn exited_matches_query(ex: &ExitedSpace, q: &str) -> bool {
    fuzzy_match(&ex.name, q)
        || fuzzy_match(&ex.cwd, q)
        || ex.agents.iter().any(|a| fuzzy_match(a, q))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;
    use spaces_types::{CheckState, CheckSummary, Counts, GitInfo, PRSummary, Window};

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    fn ctrl_key(c: char) -> KeyEvent {
        KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL)
    }

    fn sample_spaces() -> Vec<Space> {
        vec![
            Space {
                name: "spaces-core".into(),
                id: "$1".into(),
                is_current: true,
                status: Status::NeedsYou,
                counts: Counts {
                    needs: 1,
                    working: 1,
                    ..Counts::default()
                },
                worktree_name: "step10".into(),
                worktree_path: "/repo/wt-step10".into(),
                git: Some(GitInfo {
                    branch: "feat/step10".into(),
                    is_worktree: true,
                    worktree_name: "step10".into(),
                    is_dirty: true,
                    uncommitted_added: 12,
                    uncommitted_removed: 3,
                    pr: Some(PRSummary {
                        number: 42,
                        state: "OPEN".into(),
                        ..PRSummary::default()
                    }),
                    checks: Some(CheckSummary {
                        state: CheckState::Success,
                        passed: 3,
                        total: 3,
                        ..CheckSummary::default()
                    }),
                    ..GitInfo::default()
                }),
                windows: vec![Window::default()],
                panes: vec![Pane {
                    id: "%1".into(),
                    window_id: "@1".into(),
                    app: "claude".into(),
                    conversation_title: "Fix popup styling".into(),
                    status: Status::NeedsYou,
                    kind: "agent".into(),
                    ..Pane::default()
                }],
                ..Space::default()
            },
            Space {
                name: "backend-api".into(),
                id: "$2".into(),
                status: Status::Working,
                counts: Counts {
                    working: 1,
                    ..Counts::default()
                },
                ..Space::default()
            },
            Space {
                name: "docs-site".into(),
                id: "$3".into(),
                status: Status::Failed,
                counts: Counts {
                    failed: 1,
                    ..Counts::default()
                },
                ..Space::default()
            },
        ]
    }

    fn sample_exited() -> Vec<ExitedSpace> {
        vec![ExitedSpace {
            name: "archived-exp".into(),
            cwd: "/tmp/exp".into(),
            window_count: 2,
            pane_count: 3,
            agents: vec!["claude".into()],
            ..ExitedSpace::default()
        }]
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
    fn navigation_and_pane_focus() {
        let mut state = SpacesViewState::new(sample_spaces(), sample_exited());
        assert_eq!(state.selected, 0);

        // Move to child pane of spaces-core
        state.handle_key(key(KeyCode::Char('j')));
        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            SpacesAction::FocusPane {
                session: "spaces-core".into(),
                window_id: "@1".into(),
                pane_id: "%1".into(),
            }
        );

        // Jump to 3rd space
        state.handle_key(key(KeyCode::Char('3')));
        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            SpacesAction::OpenSpace("docs-site".into())
        );

        // Jump to end (exited space)
        state.handle_key(key(KeyCode::Char('G')));
        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            SpacesAction::RestoreExited("archived-exp".into())
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Char('d'))),
            SpacesAction::DeleteExited("archived-exp".into())
        );

        // Fold space collapses child panes
        state.handle_key(key(KeyCode::Char('g')));
        state.handle_key(key(KeyCode::Char(' ')));
        assert!(state.collapsed.contains("spaces-core"));
        state.handle_key(key(KeyCode::Char('j')));
        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            SpacesAction::OpenSpace("backend-api".into())
        );
    }

    #[test]
    fn actions_and_filters() {
        let mut state = SpacesViewState::new(sample_spaces(), sample_exited());
        assert_eq!(
            state.handle_key(key(KeyCode::Char('t'))),
            SpacesAction::OpenTabs("spaces-core".into())
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Char('i'))),
            SpacesAction::OpenInbox
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Char('W'))),
            SpacesAction::OpenWorktrees
        );
        assert_eq!(state.handle_key(ctrl_key('r')), SpacesAction::Refresh);

        state.handle_key(key(KeyCode::Char('b')));
        assert_eq!(state.attention_filter, AttentionFilter::Needs);
        assert_eq!(state.filtered_space_indices(), vec![0, 2]);

        state.handle_key(key(KeyCode::Char('w')));
        assert_eq!(state.attention_filter, AttentionFilter::Working);
        assert_eq!(state.filtered_space_indices(), vec![1]);

        state.handle_key(key(KeyCode::Char('a')));
        assert_eq!(state.attention_filter, AttentionFilter::All);
    }

    #[test]
    fn renders_hierarchical_spaces_and_panes() {
        let mut state = SpacesViewState::new(sample_spaces(), sample_exited());
        let mut term = Terminal::new(TestBackend::new(110, 24)).unwrap();
        term.draw(|f| state.render(f, f.area())).unwrap();
        let text = buffer_text(&term);
        assert!(text.contains("Spaces"));
        assert!(text.contains("spaces-core"));
        assert!(text.contains("Fix popup styling"));
        assert!(text.contains("feat/step10"));
        assert!(text.contains("EXITED · 1"));
        assert!(text.contains("archived-exp"));

        // Small terminal must not panic
        let mut small = Terminal::new(TestBackend::new(40, 12)).unwrap();
        small.draw(|f| state.render(f, f.area())).unwrap();
    }

    #[test]
    fn space_score_and_pane_score_follow_go_priority_tiers() {
        let s_exact = Space {
            name: "alpha".into(),
            ..Default::default()
        };
        let s_prefix = Space {
            name: "alpha-dev".into(),
            ..Default::default()
        };
        let s_substr = Space {
            name: "my-alpha-app".into(),
            ..Default::default()
        };
        let s_cwd = Space {
            name: "other".into(),
            cwd: "/home/dev/alpha".into(),
            ..Default::default()
        };
        let s_git = Space {
            name: "repo".into(),
            git: Some(GitInfo {
                branch: "feat/alpha".into(),
                ..Default::default()
            }),
            ..Default::default()
        };
        let s_pane = Space {
            name: "misc".into(),
            panes: vec![Pane {
                window_name: "alpha".into(),
                ..Default::default()
            }],
            ..Default::default()
        };

        assert_eq!(space_score(&s_exact, "alpha"), Some(0));
        assert_eq!(space_score(&s_prefix, "alpha"), Some(5));
        assert_eq!(space_score(&s_substr, "alpha"), Some(10));
        assert_eq!(space_score(&s_cwd, "alpha"), Some(20));
        assert_eq!(space_score(&s_git, "alpha"), Some(22));
        assert_eq!(space_score(&s_pane, "alpha"), Some(30));

        let mut state =
            SpacesViewState::new(vec![s_pane, s_git, s_substr, s_prefix, s_exact], Vec::new());
        state.search_query = "alpha".into();
        assert_eq!(state.filtered_space_indices(), vec![4, 3, 2, 1, 0]);
    }
}
