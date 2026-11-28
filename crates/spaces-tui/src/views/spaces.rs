use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{List, ListItem, ListState, Paragraph};
use spaces_types::{ExitedSpace, GitInfo, HookSummary, Pane, Space, Status};

use crate::theme;
use crate::widgets::chrome::{self, TextInput};
use crate::widgets::git_badges;

/// Attention filter for the Spaces navigator view.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum AttentionFilter {
    #[default]
    All,
    NeedsYou,
    Working,
    Failed,
}

impl AttentionFilter {
    pub const fn next(self) -> Self {
        match self {
            Self::All => Self::NeedsYou,
            Self::NeedsYou => Self::Working,
            Self::Working => Self::Failed,
            Self::Failed => Self::All,
        }
    }

    pub const fn all() -> &'static [Self] {
        &[Self::All, Self::NeedsYou, Self::Working, Self::Failed]
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::NeedsYou => "needs you",
            Self::Working => "working",
            Self::Failed => "failed",
        }
    }

    pub fn matches_space(self, space: &Space) -> bool {
        match self {
            Self::All => true,
            Self::NeedsYou => space.status == Status::NeedsYou || space.counts.needs > 0,
            Self::Working => space.status == Status::Working || space.counts.working > 0,
            Self::Failed => space.status == Status::Failed || space.counts.failed > 0,
        }
    }
}

/// Actions emitted by [`SpacesViewState::handle_key`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpacesAction {
    None,
    OpenSpace(String),
    OpenTabs(String),
    OpenInbox,
    OpenNewSpaceModal,
    OpenRenameSpaceModal(String),
    OpenKillSpaceModal(String),
    RestoreExited(String),
    DeleteExited(String),
    Refresh,
    Quit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SelectableRow {
    Space(usize),
    Exited(usize),
}

/// State for the Spaces navigator view.
#[derive(Debug, Clone)]
pub struct SpacesViewState {
    pub spaces: Vec<Space>,
    pub exited: Vec<ExitedSpace>,
    pub selected: usize,
    pub search_active: bool,
    pub search_query: String,
    pub show_exited: bool,
    pub attention_filter: AttentionFilter,
    pub list_state: ListState,
}

impl Default for SpacesViewState {
    fn default() -> Self {
        let mut list_state = ListState::default();
        list_state.select(Some(0));
        Self {
            spaces: Vec::new(),
            exited: Vec::new(),
            selected: 0,
            search_active: false,
            search_query: String::new(),
            show_exited: true,
            attention_filter: AttentionFilter::All,
            list_state,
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
        self.spaces = spaces;
        self.exited = exited;
        self.clamp_selection();
    }

    /// Returns indices of active spaces matching the current attention filter and search query.
    ///
    /// When a search query is active, results are ranked by [`space_score`] ascending (with a
    /// score-100 fallback for fuzzy subsequence matches) while keeping tie-breaking stable.
    pub fn filtered_space_indices(&self) -> Vec<usize> {
        let q = self.search_query.trim();
        if q.is_empty() {
            return self
                .spaces
                .iter()
                .enumerate()
                .filter(|(_, sp)| self.attention_filter.matches_space(sp))
                .map(|(i, _)| i)
                .collect();
        }

        let mut scored: Vec<(i32, usize)> = self
            .spaces
            .iter()
            .enumerate()
            .filter(|(_, sp)| self.attention_filter.matches_space(sp))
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

    fn selectable_rows(&self) -> (Vec<SelectableRow>, usize) {
        let active = self.filtered_space_indices();
        let exited = self.filtered_exited_indices();
        let active_count = active.len();
        let mut rows = Vec::with_capacity(active_count + exited.len());
        for idx in active {
            rows.push(SelectableRow::Space(idx));
        }
        for idx in exited {
            rows.push(SelectableRow::Exited(idx));
        }
        (rows, active_count)
    }

    pub fn clamp_selection(&mut self) {
        let (rows, active_count) = self.selectable_rows();
        if rows.is_empty() {
            self.selected = 0;
            self.list_state.select(None);
            return;
        }
        if self.selected >= rows.len() {
            self.selected = rows.len() - 1;
        }
        let list_idx = self.selected_to_list_index(active_count, rows.len() > active_count);
        self.list_state.select(Some(list_idx));
    }

    fn selected_to_list_index(&self, active_count: usize, has_exited: bool) -> usize {
        if has_exited && self.selected >= active_count {
            // Account for the non-selectable exited divider row.
            self.selected + 1
        } else {
            self.selected
        }
    }

    fn selected_row(&self) -> Option<SelectableRow> {
        let (rows, _) = self.selectable_rows();
        rows.get(self.selected).copied()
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
                    self.clamp_selection();
                    SpacesAction::None
                } else {
                    SpacesAction::Quit
                }
            }
            KeyCode::Char('/') => {
                self.search_active = true;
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
            KeyCode::Char('g') | KeyCode::Home => {
                self.selected = 0;
                self.clamp_selection();
                SpacesAction::None
            }
            KeyCode::Char('G') | KeyCode::End => {
                let (rows, _) = self.selectable_rows();
                if !rows.is_empty() {
                    self.selected = rows.len() - 1;
                }
                self.clamp_selection();
                SpacesAction::None
            }
            KeyCode::Char('e') => {
                self.show_exited = !self.show_exited;
                self.clamp_selection();
                SpacesAction::None
            }
            KeyCode::Char('f') => {
                self.attention_filter = self.attention_filter.next();
                self.clamp_selection();
                SpacesAction::None
            }
            KeyCode::Enter => self.activate_selected(),
            KeyCode::Char('t') | KeyCode::Right => match self.selected_row() {
                Some(SelectableRow::Space(idx)) => {
                    SpacesAction::OpenTabs(self.spaces[idx].name.clone())
                }
                _ => SpacesAction::None,
            },
            KeyCode::Char('n') => SpacesAction::OpenNewSpaceModal,
            KeyCode::Char('r') => match self.selected_row() {
                Some(SelectableRow::Space(idx)) => {
                    SpacesAction::OpenRenameSpaceModal(self.spaces[idx].name.clone())
                }
                _ => SpacesAction::None,
            },
            KeyCode::Char('x') | KeyCode::Char('d') => match self.selected_row() {
                Some(SelectableRow::Space(idx)) => {
                    SpacesAction::OpenKillSpaceModal(self.spaces[idx].name.clone())
                }
                Some(SelectableRow::Exited(idx)) => {
                    SpacesAction::DeleteExited(self.exited[idx].name.clone())
                }
                None => SpacesAction::None,
            },
            KeyCode::Char('i') => SpacesAction::OpenInbox,
            KeyCode::Char(c @ '1'..='9') => {
                let target = (c as usize) - ('1' as usize);
                let (rows, _) = self.selectable_rows();
                if target < rows.len() {
                    self.selected = target;
                    self.clamp_selection();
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
            KeyCode::Char('u') if ctrl => {
                self.search_query.clear();
                self.clamp_selection();
                SpacesAction::None
            }
            KeyCode::Char('w') if ctrl => {
                delete_last_word(&mut self.search_query);
                self.clamp_selection();
                SpacesAction::None
            }
            KeyCode::Backspace => {
                self.search_query.pop();
                self.clamp_selection();
                SpacesAction::None
            }
            KeyCode::Char(c) if !ctrl && !key.modifiers.contains(KeyModifiers::ALT) => {
                self.search_query.push(c);
                self.clamp_selection();
                SpacesAction::None
            }
            _ => SpacesAction::None,
        }
    }

    fn move_selection(&mut self, delta: isize) {
        let (rows, _) = self.selectable_rows();
        if rows.is_empty() {
            self.selected = 0;
            self.list_state.select(None);
            return;
        }
        let next = (self.selected as isize + delta).clamp(0, (rows.len() - 1) as isize) as usize;
        self.selected = next;
        self.clamp_selection();
    }

    fn activate_selected(&self) -> SpacesAction {
        match self.selected_row() {
            Some(SelectableRow::Space(idx)) => {
                SpacesAction::OpenSpace(self.spaces[idx].name.clone())
            }
            Some(SelectableRow::Exited(idx)) => {
                SpacesAction::RestoreExited(self.exited[idx].name.clone())
            }
            None => SpacesAction::None,
        }
    }

    pub fn render(&mut self, frame: &mut Frame, area: Rect) {
        if area.width == 0 || area.height == 0 {
            return;
        }
        if area.height < 4 {
            frame.render_widget(
                Paragraph::new(Span::styled(" Spaces", theme::accent())).style(theme::header_bar()),
                area,
            );
            return;
        }

        self.clamp_selection();

        let show_rule = area.height >= 10;
        let constraints = if show_rule {
            vec![
                Constraint::Length(1),
                Constraint::Length(1),
                Constraint::Length(1),
                Constraint::Fill(1),
                Constraint::Length(1),
            ]
        } else {
            vec![
                Constraint::Length(1),
                Constraint::Length(1),
                Constraint::Fill(1),
                Constraint::Length(1),
            ]
        };

        let chunks = Layout::vertical(constraints).split(area);
        let header_area = chunks[0];
        let search_area = chunks[1];
        let (list_area, hints_area) = if show_rule {
            chrome::render_rule(frame, chunks[2]);
            (chunks[3], chunks[4])
        } else {
            (chunks[2], chunks[3])
        };

        self.render_header(frame, header_area);
        self.render_search(frame, search_area);
        self.render_list(frame, list_area);
        self.render_hints(frame, hints_area);
    }

    fn render_header(&self, frame: &mut Frame, area: Rect) {
        let mut needs = 0u32;
        let mut failed = 0u32;
        let mut working = 0u32;
        for sp in &self.spaces {
            needs = needs.saturating_add(sp.counts.needs);
            failed = failed.saturating_add(sp.counts.failed);
            working = working.saturating_add(sp.counts.working);
        }

        let mut left = vec![
            Span::styled(" Spaces", theme::accent()),
            Span::styled(format!("  {}", self.spaces.len()), theme::subtext()),
        ];
        if needs > 0 {
            left.push(Span::styled(" · ", theme::muted()));
            left.push(Span::styled(
                format!("● {needs}"),
                Style::default().fg(theme::BLUE),
            ));
        }
        if failed > 0 {
            left.push(Span::styled(" · ", theme::muted()));
            left.push(Span::styled(
                format!("✗ {failed}"),
                Style::default().fg(theme::RED),
            ));
        }
        if working > 0 {
            left.push(Span::styled(" · ", theme::muted()));
            left.push(Span::styled(
                format!("◐ {working}"),
                Style::default().fg(theme::YELLOW),
            ));
        }

        let mut right = Vec::new();
        for (i, filter) in AttentionFilter::all().iter().enumerate() {
            if i > 0 {
                right.push(Span::raw(" "));
            }
            if *filter == self.attention_filter {
                right.push(Span::styled(
                    format!("[{}]", filter.label()),
                    theme::active_pill(),
                ));
            } else {
                right.push(Span::styled(filter.label(), theme::inactive_pill()));
            }
        }
        right.push(Span::raw(" "));

        chrome::render_header_bar(frame, area, left, right);
    }

    fn render_search(&self, frame: &mut Frame, area: Rect) {
        let input = TextInput::new(self.search_query.clone());
        let active_n = self.filtered_space_indices().len();
        let exited_n = self.filtered_exited_indices().len();
        let right = if exited_n > 0 {
            vec![Span::styled(
                format!("{active_n} active · {exited_n} exited "),
                theme::muted(),
            )]
        } else {
            vec![Span::styled(format!("{active_n} spaces "), theme::muted())]
        };
        chrome::render_search_bar(
            frame,
            area,
            &input,
            self.search_active,
            "search spaces, branches, agents…",
            right,
        );
    }

    fn render_list(&mut self, frame: &mut Frame, area: Rect) {
        let active_indices = self.filtered_space_indices();
        let exited_indices = self.filtered_exited_indices();

        if active_indices.is_empty() && exited_indices.is_empty() {
            let msg =
                if !self.search_query.is_empty() || self.attention_filter != AttentionFilter::All {
                    "  No spaces match this filter."
                } else {
                    "  No active spaces. Press n to create one."
                };
            frame.render_widget(Paragraph::new(Span::styled(msg, theme::muted())), area);
            return;
        }

        let mut items: Vec<ListItem<'static>> =
            Vec::with_capacity(active_indices.len() + exited_indices.len() + 1);

        for (display_idx, &space_idx) in active_indices.iter().enumerate() {
            let sp = &self.spaces[space_idx];
            items.push(render_space_item(sp, display_idx));
        }

        if !exited_indices.is_empty() {
            let divider_line = Line::from(vec![
                Span::styled(
                    format!(" ── Exited ({}) ", exited_indices.len()),
                    theme::muted(),
                ),
                Span::styled(
                    "─".repeat(area.width.saturating_sub(16) as usize),
                    Style::default().fg(theme::SURFACE0),
                ),
            ]);
            items.push(ListItem::new(divider_line));

            for &exited_idx in &exited_indices {
                let ex = &self.exited[exited_idx];
                items.push(render_exited_item(ex));
            }
        }

        let list = List::new(items).highlight_style(theme::selected_row());
        frame.render_stateful_widget(list, area, &mut self.list_state);
    }

    fn render_hints(&self, frame: &mut Frame, area: Rect) {
        let hints: &[(&str, &str)] = if self.search_active {
            &[("Enter", "open"), ("↑↓", "move"), ("Esc", "clear")]
        } else {
            &[
                ("Enter", "open"),
                ("t", "tabs"),
                ("n", "new"),
                ("r", "rename"),
                ("x", "kill"),
                ("i", "inbox"),
                ("f", "filter"),
                ("e", "exited"),
                ("/", "search"),
                ("q", "quit"),
            ]
        };
        chrome::render_hints_bar(frame, area, hints);
    }
}

fn render_space_item(sp: &Space, display_idx: usize) -> ListItem<'static> {
    let mut spans: Vec<Span<'static>> = Vec::new();

    if display_idx < 9 {
        spans.push(Span::styled(
            format!(" {} ", display_idx + 1),
            theme::muted(),
        ));
    } else {
        spans.push(Span::raw("   "));
    }

    spans.push(Span::styled(
        theme::status_glyph(sp.status),
        Style::default().fg(theme::status_color(sp.status)),
    ));
    spans.push(Span::raw(" "));

    if sp.is_current {
        spans.push(Span::styled("▸ ", theme::accent()));
    }

    spans.push(Span::styled(
        sp.name.clone(),
        if sp.is_current {
            theme::accent()
        } else {
            theme::text().add_modifier(Modifier::BOLD)
        },
    ));

    // Attention pills
    if sp.counts.needs > 0 {
        spans.push(Span::raw(" "));
        spans.push(Span::styled(
            format!("●{}", sp.counts.needs),
            Style::default()
                .fg(theme::BLUE)
                .add_modifier(Modifier::BOLD),
        ));
    }
    if sp.counts.failed > 0 {
        spans.push(Span::raw(" "));
        spans.push(Span::styled(
            format!("✗{}", sp.counts.failed),
            Style::default().fg(theme::RED).add_modifier(Modifier::BOLD),
        ));
    }
    if sp.counts.working > 0 {
        spans.push(Span::raw(" "));
        spans.push(Span::styled(
            format!("◐{}", sp.counts.working),
            Style::default().fg(theme::YELLOW),
        ));
    }

    // Worktree indicator
    let is_wt = !sp.worktree_name.is_empty()
        || !sp.worktree_path.is_empty()
        || sp.git.as_ref().is_some_and(|g| g.is_worktree);
    if is_wt {
        let wt_label = if !sp.worktree_name.is_empty() {
            format!(" [wt:{}]", sp.worktree_name)
        } else if let Some(name) = sp
            .git
            .as_ref()
            .filter(|g| !g.worktree_name.is_empty())
            .map(|g| g.worktree_name.as_str())
        {
            format!(" [wt:{name}]")
        } else {
            " [wt]".to_owned()
        };
        spans.push(Span::styled(wt_label, Style::default().fg(theme::MAUVE)));
    }

    // Git badges
    if let Some(git) = &sp.git {
        let badges = git_badges::git_badge_spans(git);
        if !badges.is_empty() {
            spans.push(Span::raw("  "));
            spans.extend(badges);
        }
    }

    // Window / pane count summary
    let win_n = sp.windows.len();
    let pane_n = sp.panes.len();
    if win_n > 0 || pane_n > 0 {
        spans.push(Span::styled(
            format!("  {win_n}w/{pane_n}p"),
            theme::muted(),
        ));
    }

    ListItem::new(Line::from(spans))
}

fn render_exited_item(ex: &ExitedSpace) -> ListItem<'static> {
    let mut spans = vec![
        Span::styled("   ○ ", theme::muted()),
        Span::styled(ex.name.clone(), theme::subtext()),
    ];
    if ex.window_count > 0 || ex.pane_count > 0 {
        spans.push(Span::styled(
            format!("  {}w/{}p", ex.window_count, ex.pane_count),
            theme::muted(),
        ));
    }
    if !ex.agents.is_empty() {
        spans.push(Span::styled(
            format!("  [{}]", ex.agents.join(", ")),
            Style::default().fg(theme::TEAL),
        ));
    }
    if !ex.cwd.is_empty() {
        spans.push(Span::styled(format!("  {}", ex.cwd), theme::muted()));
    }
    ListItem::new(Line::from(spans))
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
///
/// Mirrors Go `model.PaneScore`:
/// exact app (20) < app prefix (25) < exact window (30) < window prefix (35) <
/// title/conv_title/screen_title (40) < git branch (42) < worktree (43) <
/// app substr (45) < profile (46) < window substr (50) < text (55) <
/// git PR (56) < hook identity/background work (58) < cwd (60) < status label (65).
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

fn delete_last_word(s: &mut String) {
    while s.ends_with(char::is_whitespace) {
        s.pop();
    }
    while let Some(c) = s.chars().last() {
        if c.is_whitespace() {
            break;
        }
        s.pop();
    }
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
                    working: 2,
                    ..Counts::default()
                },
                worktree_name: "step10".into(),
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
    fn navigation_and_quick_jump_keys() {
        let mut state = SpacesViewState::new(sample_spaces(), sample_exited());
        assert_eq!(state.selected, 0);

        assert_eq!(
            state.handle_key(key(KeyCode::Char('j'))),
            SpacesAction::None
        );
        assert_eq!(state.selected, 1);

        assert_eq!(
            state.handle_key(key(KeyCode::Char('G'))),
            SpacesAction::None
        );
        assert_eq!(state.selected, 3); // 3 active + 1 exited

        assert_eq!(
            state.handle_key(key(KeyCode::Char('g'))),
            SpacesAction::None
        );
        assert_eq!(state.selected, 0);

        assert_eq!(
            state.handle_key(key(KeyCode::Char('3'))),
            SpacesAction::None
        );
        assert_eq!(state.selected, 2);
        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            SpacesAction::OpenSpace("docs-site".into())
        );
    }

    #[test]
    fn actions_for_active_and_exited_spaces() {
        let mut state = SpacesViewState::new(sample_spaces(), sample_exited());

        assert_eq!(
            state.handle_key(key(KeyCode::Char('t'))),
            SpacesAction::OpenTabs("spaces-core".into())
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Right)),
            SpacesAction::OpenTabs("spaces-core".into())
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Char('n'))),
            SpacesAction::OpenNewSpaceModal
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Char('r'))),
            SpacesAction::OpenRenameSpaceModal("spaces-core".into())
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Char('x'))),
            SpacesAction::OpenKillSpaceModal("spaces-core".into())
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Char('i'))),
            SpacesAction::OpenInbox
        );
        assert_eq!(state.handle_key(ctrl_key('r')), SpacesAction::Refresh);

        // Move to exited space
        state.handle_key(key(KeyCode::Char('G')));
        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            SpacesAction::RestoreExited("archived-exp".into())
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Char('d'))),
            SpacesAction::DeleteExited("archived-exp".into())
        );

        // Toggle exited off
        state.handle_key(key(KeyCode::Char('e')));
        assert!(!state.show_exited);
        assert_eq!(state.selected, 2);
    }

    #[test]
    fn attention_filter_cycles_and_filters() {
        let mut state = SpacesViewState::new(sample_spaces(), sample_exited());
        assert_eq!(state.attention_filter, AttentionFilter::All);
        assert_eq!(state.filtered_space_indices().len(), 3);

        state.handle_key(key(KeyCode::Char('f')));
        assert_eq!(state.attention_filter, AttentionFilter::NeedsYou);
        assert_eq!(state.filtered_space_indices(), vec![0]);

        state.handle_key(key(KeyCode::Char('f')));
        assert_eq!(state.attention_filter, AttentionFilter::Working);
        assert_eq!(state.filtered_space_indices(), vec![0, 1]);

        state.handle_key(key(KeyCode::Char('f')));
        assert_eq!(state.attention_filter, AttentionFilter::Failed);
        assert_eq!(state.filtered_space_indices(), vec![2]);

        state.handle_key(key(KeyCode::Char('f')));
        assert_eq!(state.attention_filter, AttentionFilter::All);
    }

    #[test]
    fn fuzzy_search_enter_and_esc() {
        let mut state = SpacesViewState::new(sample_spaces(), sample_exited());
        state.handle_key(key(KeyCode::Char('/')));
        assert!(state.search_active);

        for c in "bapi".chars() {
            state.handle_key(key(KeyCode::Char(c)));
        }
        assert_eq!(state.search_query, "bapi");
        assert_eq!(state.filtered_space_indices(), vec![1]);

        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            SpacesAction::OpenSpace("backend-api".into())
        );
        assert!(!state.search_active);

        // Esc clears existing query before quitting
        assert_eq!(state.handle_key(key(KeyCode::Esc)), SpacesAction::None);
        assert!(state.search_query.is_empty());
        assert_eq!(state.handle_key(key(KeyCode::Esc)), SpacesAction::Quit);
    }

    #[test]
    fn renders_full_and_small_terminal_cleanly() {
        let mut state = SpacesViewState::new(sample_spaces(), sample_exited());

        let mut term = Terminal::new(TestBackend::new(100, 20)).unwrap();
        term.draw(|f| state.render(f, f.area())).unwrap();
        let text = buffer_text(&term);
        assert!(text.contains("Spaces"));
        assert!(text.contains("spaces-core"));
        assert!(text.contains("feat/step10"));
        assert!(text.contains("[wt:step10]"));
        assert!(text.contains("Exited (1)"));
        assert!(text.contains("archived-exp"));

        // Small 40x12 terminal must not panic
        let mut small = Terminal::new(TestBackend::new(40, 12)).unwrap();
        small.draw(|f| state.render(f, f.area())).unwrap();
        let small_text = buffer_text(&small);
        assert!(small_text.contains("Spaces"));
    }

    #[test]
    fn space_score_and_pane_score_follow_go_priority_tiers() {
        use spaces_types::{HookChild, HookSummary};

        // Space tiers: exact (0) < prefix (5) < substr (10) < cwd (20) < git (22) < pane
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

        // Pane tiers: 20 < 25 < 30 < 35 < 40 < 42 < 43 < 45 < 46 < 50 < 55 < 56 < 58 < 60 < 65
        let p_app_exact = Pane {
            app: "claude".into(),
            ..Default::default()
        };
        let p_app_prefix = Pane {
            app: "claude-code".into(),
            ..Default::default()
        };
        let p_win_exact = Pane {
            window_name: "claude".into(),
            ..Default::default()
        };
        let p_win_prefix = Pane {
            window_name: "claude-tab".into(),
            ..Default::default()
        };
        let p_title = Pane {
            conversation_title: "fix claude hook".into(),
            ..Default::default()
        };
        let p_branch = Pane {
            git: Some(GitInfo {
                branch: "feat/claude".into(),
                ..Default::default()
            }),
            ..Default::default()
        };
        let p_wt = Pane {
            git: Some(GitInfo {
                is_worktree: true,
                worktree_name: "claude-wt".into(),
                ..Default::default()
            }),
            ..Default::default()
        };
        let p_app_substr = Pane {
            app: "my-claude".into(),
            ..Default::default()
        };
        let p_profile = Pane {
            profile: "claude-work".into(),
            ..Default::default()
        };
        let p_win_substr = Pane {
            window_name: "tab-claude".into(),
            ..Default::default()
        };
        let p_text = Pane {
            text: "running claude".into(),
            ..Default::default()
        };
        let p_pr = Pane {
            git: Some(GitInfo {
                pr: Some(PRSummary {
                    number: 77,
                    title: "Add claude support".into(),
                    ..Default::default()
                }),
                ..Default::default()
            }),
            ..Default::default()
        };
        let p_hook = Pane {
            hook: Some(HookSummary {
                children: vec![HookChild {
                    text: "claude subagent".into(),
                    ..Default::default()
                }],
                ..Default::default()
            }),
            ..Default::default()
        };
        let p_cwd = Pane {
            cwd: "/tmp/claude".into(),
            ..Default::default()
        };
        let p_status = Pane {
            status: Status::Working,
            ..Default::default()
        };

        assert_eq!(pane_score(&p_app_exact, "claude"), Some(20));
        assert_eq!(pane_score(&p_app_prefix, "claude"), Some(25));
        assert_eq!(pane_score(&p_win_exact, "claude"), Some(30));
        assert_eq!(pane_score(&p_win_prefix, "claude"), Some(35));
        assert_eq!(pane_score(&p_title, "claude"), Some(40));
        assert_eq!(pane_score(&p_branch, "claude"), Some(42));
        assert_eq!(pane_score(&p_wt, "claude"), Some(43));
        assert_eq!(pane_score(&p_app_substr, "claude"), Some(45));
        assert_eq!(pane_score(&p_profile, "claude"), Some(46));
        assert_eq!(pane_score(&p_win_substr, "claude"), Some(50));
        assert_eq!(pane_score(&p_text, "claude"), Some(55));
        assert_eq!(pane_score(&p_pr, "claude"), Some(56));
        assert_eq!(pane_score(&p_pr, "#77"), Some(56));
        assert_eq!(pane_score(&p_hook, "claude"), Some(58));
        assert_eq!(pane_score(&p_cwd, "claude"), Some(60));
        assert_eq!(pane_score(&p_status, "working"), Some(65));
        assert_eq!(pane_score(&p_status, "nonexistent"), None);

        // Filtered spaces are ranked by score ascending with stable tie-breaking
        let mut state =
            SpacesViewState::new(vec![s_pane, s_git, s_substr, s_prefix, s_exact], Vec::new());
        state.search_query = "alpha".into();
        assert_eq!(state.filtered_space_indices(), vec![4, 3, 2, 1, 0]);
    }
}
