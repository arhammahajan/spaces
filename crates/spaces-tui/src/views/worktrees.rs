use std::collections::BTreeMap;

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use spaces_types::{WorktreeContext, WorktreeEntry};

use crate::theme;
use crate::widgets::{chrome, git_badges};

#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorktreesAction {
    None,
    FocusWindow { session: String, window_id: String },
    OpenSpace { name: String },
    OpenOrCreateSpace { path: String, name: String },
    CreateWorktree { dir: Option<String> },
    ConfirmRemove(WorktreeEntry),
    Prune { remove_orphaned_merged: bool },
    Refresh,
    Back,
}

#[derive(Debug, Clone)]
struct RepoGroup {
    repo_name: String,
    indices: Vec<usize>,
}

enum WtRowEntry {
    Header { repo_name: String, count: usize },
    Spacer,
    Item(usize),
}

#[derive(Debug, Clone, Default)]
pub struct WorktreesViewState {
    pub worktrees: Vec<WorktreeEntry>,
    pub context: Option<WorktreeContext>,
    pub selected: usize,
    pub search_active: bool,
    pub search_query: String,
    pub search_cursor: usize,
    pub loading: bool,
    pub status_message: Option<String>,
}

impl WorktreesViewState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_context(&mut self, context: WorktreeContext) {
        self.worktrees = context.worktrees.clone();
        self.context = Some(context);
        self.loading = false;
        self.clamp_selection();
    }

    pub fn set_worktrees(&mut self, entries: Vec<WorktreeEntry>) {
        let prev_path = self.selected_worktree().map(|w| w.path.clone());
        self.worktrees = entries;
        self.loading = false;
        if let Some(prev) = prev_path {
            let vis = self.flat_visible_indices();
            if let Some(pos) = vis.iter().position(|&idx| self.worktrees[idx].path == prev) {
                self.selected = pos;
                return;
            }
        }
        self.clamp_selection();
    }

    fn grouped_filtered(&self) -> Vec<RepoGroup> {
        let q = self.search_query.trim().to_ascii_lowercase();
        let mut by_repo: BTreeMap<String, (String, Vec<usize>)> = BTreeMap::new();

        for (i, wt) in self.worktrees.iter().enumerate() {
            if !q.is_empty() && !worktree_matches_query(wt, &q) {
                continue;
            }
            let key = if !wt.main_repo_root.trim().is_empty() {
                wt.main_repo_root.trim().to_owned()
            } else if !wt.repo_key.trim().is_empty() {
                wt.repo_key.trim().to_owned()
            } else {
                wt.repo_name.trim().to_owned()
            };
            let name = if !wt.repo_name.trim().is_empty() {
                wt.repo_name.trim().to_owned()
            } else {
                std::path::Path::new(&wt.path)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("repository")
                    .to_owned()
            };
            by_repo
                .entry(key)
                .or_insert_with(|| (name, Vec::new()))
                .1
                .push(i);
        }

        let mut groups: Vec<RepoGroup> = by_repo
            .into_values()
            .map(|(repo_name, mut indices)| {
                indices.sort_by(|&a, &b| {
                    let wa = &self.worktrees[a];
                    let wb = &self.worktrees[b];
                    wb.is_main
                        .cmp(&wa.is_main)
                        .then_with(|| wb.is_current.cmp(&wa.is_current))
                        .then_with(|| {
                            wa.branch
                                .to_ascii_lowercase()
                                .cmp(&wb.branch.to_ascii_lowercase())
                        })
                        .then_with(|| wa.path.cmp(&wb.path))
                });
                RepoGroup { repo_name, indices }
            })
            .collect();

        groups.sort_by(|a, b| {
            let a_cur = a.indices.iter().any(|&i| self.worktrees[i].is_current);
            let b_cur = b.indices.iter().any(|&i| self.worktrees[i].is_current);
            b_cur.cmp(&a_cur).then_with(|| {
                a.repo_name
                    .to_ascii_lowercase()
                    .cmp(&b.repo_name.to_ascii_lowercase())
            })
        });
        groups
    }

    fn flat_visible_indices(&self) -> Vec<usize> {
        let mut vis = Vec::new();
        for g in self.grouped_filtered() {
            vis.extend(g.indices);
        }
        vis
    }

    pub fn selected_worktree(&self) -> Option<&WorktreeEntry> {
        let vis = self.flat_visible_indices();
        vis.get(self.selected)
            .and_then(|&idx| self.worktrees.get(idx))
    }

    pub fn clamp_selection(&mut self) {
        let len = self.flat_visible_indices().len();
        if len == 0 {
            self.selected = 0;
        } else if self.selected >= len {
            self.selected = len - 1;
        }
    }

    fn move_selection(&mut self, delta: isize) {
        let len = self.flat_visible_indices().len();
        if len == 0 {
            self.selected = 0;
            return;
        }
        self.selected = (self.selected as isize + delta).clamp(0, len as isize - 1) as usize;
    }

    fn jump_repo(&mut self, delta: isize) {
        let groups = self.grouped_filtered();
        if groups.len() <= 1 {
            return;
        }
        let mut starts = Vec::with_capacity(groups.len());
        let mut cur_group = 0usize;
        let mut offset = 0usize;
        for (gi, g) in groups.iter().enumerate() {
            starts.push(offset);
            if self.selected >= offset && self.selected < offset + g.indices.len() {
                cur_group = gi;
            }
            offset += g.indices.len();
        }
        let next = (cur_group as isize + delta).rem_euclid(starts.len() as isize) as usize;
        self.selected = starts[next];
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> WorktreesAction {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        if self.search_active {
            return self.handle_search_key(key);
        }

        match key.code {
            KeyCode::Char('r') if ctrl => WorktreesAction::Refresh,
            KeyCode::Char('j') | KeyCode::Down => {
                self.move_selection(1);
                WorktreesAction::None
            }
            KeyCode::Char('n') if ctrl => {
                self.move_selection(1);
                WorktreesAction::None
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.move_selection(-1);
                WorktreesAction::None
            }
            KeyCode::Char('p') if ctrl => {
                self.move_selection(-1);
                WorktreesAction::None
            }
            KeyCode::PageUp => {
                self.move_selection(-10);
                WorktreesAction::None
            }
            KeyCode::PageDown => {
                self.move_selection(10);
                WorktreesAction::None
            }
            KeyCode::Left | KeyCode::Char('h') => {
                self.jump_repo(-1);
                WorktreesAction::None
            }
            KeyCode::Right | KeyCode::Char('l') => {
                self.jump_repo(1);
                WorktreesAction::None
            }
            KeyCode::Home | KeyCode::Char('g') => {
                self.selected = 0;
                self.clamp_selection();
                WorktreesAction::None
            }
            KeyCode::End | KeyCode::Char('G') => {
                let len = self.flat_visible_indices().len();
                if len > 0 {
                    self.selected = len - 1;
                }
                self.clamp_selection();
                WorktreesAction::None
            }
            KeyCode::Char('/') => {
                self.search_active = true;
                WorktreesAction::None
            }
            KeyCode::Enter => self.activate_selected(),
            KeyCode::Char('n') => {
                let dir = self.selected_worktree().map(|w| w.path.clone());
                WorktreesAction::CreateWorktree { dir }
            }
            KeyCode::Char('d') | KeyCode::Char('x') => {
                let Some(wt) = self.selected_worktree().cloned() else {
                    return WorktreesAction::None;
                };
                if wt.is_main {
                    self.status_message =
                        Some("Cannot remove the main repository worktree.".to_owned());
                    WorktreesAction::None
                } else {
                    self.status_message = None;
                    WorktreesAction::ConfirmRemove(wt)
                }
            }
            KeyCode::Char('p') => WorktreesAction::Prune {
                remove_orphaned_merged: true,
            },
            KeyCode::Char('P') => WorktreesAction::Prune {
                remove_orphaned_merged: true,
            },
            KeyCode::Char('r') => WorktreesAction::Refresh,
            KeyCode::Esc | KeyCode::Char('q') => {
                if !self.search_query.trim().is_empty() {
                    self.search_query.clear();
                    self.search_cursor = 0;
                    self.selected = 0;
                    self.clamp_selection();
                    WorktreesAction::None
                } else {
                    WorktreesAction::Back
                }
            }
            _ => WorktreesAction::None,
        }
    }

    fn handle_search_key(&mut self, key: KeyEvent) -> WorktreesAction {
        match key.code {
            KeyCode::Esc => {
                self.search_active = false;
                WorktreesAction::None
            }
            KeyCode::Enter => {
                self.search_active = false;
                self.activate_selected()
            }
            KeyCode::Up => {
                self.move_selection(-1);
                WorktreesAction::None
            }
            KeyCode::Down => {
                self.move_selection(1);
                WorktreesAction::None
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
                WorktreesAction::None
            }
        }
    }

    fn activate_selected(&self) -> WorktreesAction {
        let Some(wt) = self.selected_worktree() else {
            return WorktreesAction::None;
        };
        if let Some(session) = wt
            .open_spaces
            .first()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        {
            if let Some(window_id) = wt
                .open_window_ids
                .first()
                .map(|w| w.trim())
                .filter(|w| !w.is_empty())
            {
                return WorktreesAction::FocusWindow {
                    session: session.to_owned(),
                    window_id: window_id.to_owned(),
                };
            }
            return WorktreesAction::OpenSpace {
                name: session.to_owned(),
            };
        }
        let name = if !wt.name.trim().is_empty() {
            wt.name.trim().to_owned()
        } else if !wt.branch.trim().is_empty() {
            wt.branch.trim().to_owned()
        } else {
            wt.repo_name.trim().to_owned()
        };
        WorktreesAction::OpenOrCreateSpace {
            path: wt.path.clone(),
            name,
        }
    }

    pub fn render(&mut self, frame: &mut Frame, area: Rect) {
        render_worktrees(frame, area, self);
    }
}

pub fn render_worktrees(frame: &mut Frame, area: Rect, state: &mut WorktreesViewState) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    chrome::fill_base(frame, area);
    state.clamp_selection();

    let groups = state.grouped_filtered();
    let mut vis = Vec::new();
    for g in &groups {
        vis.extend_from_slice(&g.indices);
    }

    let show_dividers = area.height >= 12;
    let detail_lines: u16 = if area.height >= 16 {
        2
    } else if area.height >= 12 {
        1
    } else {
        0
    };
    let has_status = state.status_message.is_some();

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
    if has_status {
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
    let status_area = if has_status {
        let sa = chunks[ci];
        ci += 1;
        Some(sa)
    } else {
        None
    };
    let hints_area = chunks[ci];

    // Header
    let bg = theme::MANTLE;
    let managed = state.worktrees.iter().filter(|w| w.managed).count();
    let detached = state
        .worktrees
        .iter()
        .filter(|w| !w.is_main && w.open_window_count == 0)
        .count();
    let mut segs: Vec<Vec<Span<'static>>> = vec![vec![Span::styled(
        format!("{} worktrees", state.worktrees.len()),
        Style::default().fg(theme::SUBTEXT0).bg(bg),
    )]];
    if managed > 0 {
        segs.push(vec![Span::styled(
            format!("{managed} managed"),
            Style::default().fg(theme::MAUVE).bg(bg),
        )]);
    }
    if detached > 0 {
        segs.push(vec![Span::styled(
            format!("{detached} detached"),
            Style::default().fg(theme::YELLOW).bg(bg),
        )]);
    }
    let mut left_hdr = vec![
        Span::styled(
            " Worktrees",
            Style::default()
                .fg(theme::TEXT)
                .bg(bg)
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled("   ", Style::default().bg(bg)),
    ];
    left_hdr.extend(chrome::join_span_groups(segs, bg));
    chrome::render_header_bar(frame, header_area, left_hdr, Vec::new());

    // Search
    let input = chrome::TextInput {
        value: state.search_query.clone(),
        cursor: state.search_cursor.min(state.search_query.chars().count()),
    };
    let right_search = if !state.search_query.trim().is_empty() {
        vec![Span::styled(
            format!("{} matches ", vis.len()),
            Style::default().fg(theme::OVERLAY0).bg(theme::BASE),
        )]
    } else {
        Vec::new()
    };
    chrome::render_search_bar(
        frame,
        search_area,
        &input,
        state.search_active,
        "Filter worktrees by repo, branch, name, path, managed, detached…",
        right_search,
    );

    // Body
    let width = body_area.width as usize;
    let height = body_area.height as usize;
    if state.loading && state.worktrees.is_empty() {
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                "  Loading git worktrees…",
                theme::muted(),
            )))
            .style(Style::default().bg(theme::BASE)),
            body_area,
        );
    } else if vis.is_empty() {
        let msg = if !state.search_query.trim().is_empty() {
            "  No worktrees match this filter."
        } else {
            "  No git worktrees found across active spaces."
        };
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(msg, theme::muted())))
                .style(Style::default().bg(theme::BASE)),
            body_area,
        );
    } else {
        let entries = build_entries(&groups);
        let sel_entry = entries
            .iter()
            .position(|e| matches!(e, WtRowEntry::Item(i) if *i == state.selected))
            .unwrap_or(0);
        let start = chrome::window_start(sel_entry, entries.len(), height);

        let mut lines = Vec::with_capacity(height);
        for i in 0..height {
            let idx = start + i;
            let Some(entry) = entries.get(idx) else {
                lines.push(Line::default().style(Style::default().bg(theme::BASE)));
                continue;
            };
            match entry {
                WtRowEntry::Spacer => {
                    lines.push(Line::default().style(Style::default().bg(theme::BASE)));
                }
                WtRowEntry::Header { repo_name, count } => {
                    let hdr = vec![Span::styled(
                        format!("  {repo_name} · {count}"),
                        Style::default()
                            .fg(theme::LAVENDER)
                            .bg(theme::BASE)
                            .add_modifier(Modifier::BOLD),
                    )];
                    lines.push(chrome::section_rule_line(hdr, width));
                }
                WtRowEntry::Item(pos) => {
                    let wt = &state.worktrees[vis[*pos]];
                    lines.push(render_worktree_row(wt, *pos == state.selected, width));
                }
            }
        }
        frame.render_widget(
            Paragraph::new(lines).style(Style::default().bg(theme::BASE)),
            body_area,
        );
    }

    // Detail footer
    if let Some(da) = detail_area {
        let dlines = build_detail_lines(state.selected_worktree(), detail_lines as usize);
        chrome::render_detail_lines(frame, da, dlines);
    }

    if let (Some(sa), Some(msg)) = (status_area, &state.status_message) {
        chrome::render_toast(frame, sa, msg);
    }

    chrome::render_hints_bar(
        frame,
        hints_area,
        &[
            ("↑↓", "move"),
            ("Enter", "open/focus"),
            ("n", "new"),
            ("x", "remove"),
            ("p", "prune"),
            ("/", "filter"),
            ("Ctrl-r", "refresh"),
            ("Esc", "back"),
        ],
    );
}

fn build_entries(groups: &[RepoGroup]) -> Vec<WtRowEntry> {
    let mut entries = Vec::new();
    let mut item_pos = 0usize;
    for (gi, g) in groups.iter().enumerate() {
        if gi > 0 {
            entries.push(WtRowEntry::Spacer);
        }
        entries.push(WtRowEntry::Header {
            repo_name: g.repo_name.clone(),
            count: g.indices.len(),
        });
        for _ in &g.indices {
            entries.push(WtRowEntry::Item(item_pos));
            item_pos += 1;
        }
    }
    entries
}

fn render_worktree_row(wt: &WorktreeEntry, selected: bool, width: usize) -> Line<'static> {
    let bg = if selected {
        theme::SURFACE0
    } else {
        theme::BASE
    };

    let (icon, icon_color) = if wt.is_main {
        ("● ", theme::BLUE)
    } else if wt.is_prunable {
        ("! ", theme::RED)
    } else {
        ("⎇ ", theme::MAUVE)
    };

    let branch = if !wt.branch.trim().is_empty() {
        wt.branch.trim().to_owned()
    } else if wt.is_detached {
        "(detached)".to_owned()
    } else {
        wt.name.clone()
    };

    let indent = if wt.is_main { "  " } else { "    " };
    let mut left = vec![
        Span::styled(indent, Style::default().bg(bg)),
        Span::styled(
            icon,
            Style::default()
                .fg(icon_color)
                .bg(bg)
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled(
            chrome::truncate_str(&branch, 28),
            Style::default()
                .fg(theme::TEAL)
                .bg(bg)
                .add_modifier(if selected {
                    Modifier::BOLD
                } else {
                    Modifier::empty()
                }),
        ),
    ];

    if wt.is_main {
        left.push(Span::styled("  ", Style::default().bg(bg)));
        left.push(Span::styled(
            "main",
            Style::default().fg(theme::BLUE).bg(bg),
        ));
    } else if !wt.name.is_empty() && wt.name != branch && wt.name != branch.replace('/', "-") {
        left.push(Span::styled("  ", Style::default().bg(bg)));
        left.push(Span::styled(
            format!("[{}]", chrome::truncate_str(&wt.name, 18)),
            Style::default().fg(theme::SUBTEXT0).bg(bg),
        ));
    }
    if wt.is_current {
        left.push(Span::styled("  ", Style::default().bg(bg)));
        left.push(Span::styled(
            "current",
            Style::default().fg(theme::LAVENDER).bg(bg),
        ));
    }

    let mut right: Vec<Span<'static>> = Vec::new();
    let push_right = |r: &mut Vec<Span<'static>>, spans: Vec<Span<'static>>| {
        if spans.is_empty() {
            return;
        }
        if !r.is_empty() {
            r.push(Span::styled("  ", Style::default().bg(bg)));
        }
        r.extend(spans);
    };

    if let Some(git) = &wt.git {
        let mut diff_spans = Vec::new();
        if git.is_dirty {
            diff_spans.push(Span::styled(
                "*",
                Style::default()
                    .fg(theme::YELLOW)
                    .bg(bg)
                    .add_modifier(Modifier::BOLD),
            ));
            if git.uncommitted_added > 0 || git.uncommitted_removed > 0 {
                diff_spans.push(Span::styled(
                    format!(" +{}", git.uncommitted_added),
                    Style::default()
                        .fg(theme::GREEN)
                        .bg(bg)
                        .add_modifier(Modifier::BOLD),
                ));
                diff_spans.push(Span::styled(
                    format!(" -{}", git.uncommitted_removed),
                    Style::default()
                        .fg(theme::RED)
                        .bg(bg)
                        .add_modifier(Modifier::BOLD),
                ));
            }
        }
        push_right(&mut right, diff_spans);
    } else if wt.is_dirty {
        push_right(
            &mut right,
            vec![Span::styled(
                "*",
                Style::default()
                    .fg(theme::YELLOW)
                    .bg(bg)
                    .add_modifier(Modifier::BOLD),
            )],
        );
    }

    if wt.open_window_count > 0 {
        let noun = if wt.open_window_count == 1 {
            "tab"
        } else {
            "tabs"
        };
        let mut loc = format!("{} {noun}", wt.open_window_count);
        if !wt.open_spaces.is_empty() {
            loc.push_str(" · ");
            loc.push_str(&chrome::truncate_str(&wt.open_spaces.join(","), 18));
        }
        push_right(
            &mut right,
            vec![Span::styled(loc, Style::default().fg(theme::GREEN).bg(bg))],
        );
    } else if !wt.is_main {
        push_right(
            &mut right,
            vec![Span::styled(
                "detached",
                Style::default().fg(theme::OVERLAY0).bg(bg),
            )],
        );
    }

    if wt.managed {
        push_right(
            &mut right,
            vec![Span::styled(
                "managed",
                Style::default().fg(theme::MAUVE).bg(bg),
            )],
        );
    }

    chrome::compose_split_row(left, right, selected, theme::BASE, width)
}

fn build_detail_lines(wt: Option<&WorktreeEntry>, max_lines: usize) -> Vec<Vec<Span<'static>>> {
    let bg = theme::MANTLE;
    let Some(wt) = wt else {
        let empty = vec![Span::styled(
            "Press n to create a new worktree or p to prune.",
            Style::default().fg(theme::OVERLAY0).bg(bg),
        )];
        return if max_lines <= 1 {
            vec![empty]
        } else {
            vec![empty, Vec::new()]
        };
    };

    let mut l1: Vec<Vec<Span<'static>>> = vec![vec![Span::styled(
        wt.repo_name.clone(),
        Style::default()
            .fg(theme::TEXT)
            .bg(bg)
            .add_modifier(Modifier::BOLD),
    )]];
    if !wt.branch.is_empty() {
        l1.push(vec![Span::styled(
            format!("⎇ {}", wt.branch),
            Style::default().fg(theme::TEAL).bg(bg),
        )]);
    }
    if !wt.base_branch.is_empty() && wt.base_branch != wt.branch {
        l1.push(vec![Span::styled(
            format!("base {}", wt.base_branch),
            Style::default().fg(theme::SUBTEXT0).bg(bg),
        )]);
    }
    if wt.unmerged_commits > 0 {
        l1.push(vec![Span::styled(
            format!("{} unmerged", wt.unmerged_commits),
            Style::default().fg(theme::YELLOW).bg(bg),
        )]);
    }
    l1.push(vec![Span::styled(
        chrome::shorten_path(&wt.path),
        Style::default().fg(theme::OVERLAY0).bg(bg),
    )]);

    let mut l2: Vec<Vec<Span<'static>>> = Vec::new();
    if let Some(git) = &wt.git {
        let badges = git_badges::git_badge_spans(git);
        if !badges.is_empty() {
            l2.push(badges);
        }
    }
    if !wt.name_source.is_empty() {
        l2.push(vec![Span::styled(
            format!("named: {}", wt.name_source),
            Style::default().fg(theme::OVERLAY0).bg(bg),
        )]);
    }
    if wt.open_window_count > 0 {
        l2.push(vec![Span::styled(
            "Enter focuses open tab",
            Style::default().fg(theme::GREEN).bg(bg),
        )]);
    } else {
        l2.push(vec![Span::styled(
            "Enter opens new tab here",
            Style::default().fg(theme::LAVENDER).bg(bg),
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

fn worktree_matches_query(wt: &WorktreeEntry, q: &str) -> bool {
    if q == "managed" {
        return wt.managed;
    }
    if q == "detached" {
        return !wt.is_main && wt.open_window_count == 0;
    }
    if q == "dirty" {
        return wt.is_dirty;
    }
    wt.repo_name.to_ascii_lowercase().contains(q)
        || wt.branch.to_ascii_lowercase().contains(q)
        || wt.name.to_ascii_lowercase().contains(q)
        || wt.path.to_ascii_lowercase().contains(q)
        || wt
            .open_spaces
            .iter()
            .any(|s| s.to_ascii_lowercase().contains(q))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;
    use spaces_types::GitInfo;

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    fn sample_context() -> WorktreeContext {
        WorktreeContext {
            in_repo: true,
            repo_name: "spaces".into(),
            main_repo_root: "/home/dev/spaces".into(),
            default_base: "main".into(),
            current_branch: "main".into(),
            worktrees: vec![
                WorktreeEntry {
                    path: "/home/dev/spaces".into(),
                    name: "spaces".into(),
                    repo_name: "spaces".into(),
                    main_repo_root: "/home/dev/spaces".into(),
                    branch: "main".into(),
                    is_main: true,
                    is_current: true,
                    open_window_count: 1,
                    open_spaces: vec!["spaces".into()],
                    ..WorktreeEntry::default()
                },
                WorktreeEntry {
                    path: "/home/dev/spaces-wt-feat".into(),
                    name: "feat-tui".into(),
                    repo_name: "spaces".into(),
                    main_repo_root: "/home/dev/spaces".into(),
                    branch: "feat/tui".into(),
                    managed: true,
                    is_dirty: true,
                    unmerged_commits: 3,
                    open_window_count: 2,
                    open_spaces: vec!["tui-1".into(), "tui-2".into()],
                    git: Some(GitInfo {
                        branch: "feat/tui".into(),
                        is_dirty: true,
                        uncommitted_added: 12,
                        uncommitted_removed: 4,
                        ahead: 3,
                        ..GitInfo::default()
                    }),
                    ..WorktreeEntry::default()
                },
            ],
            ..WorktreeContext::default()
        }
    }

    #[test]
    fn disallows_removing_main_worktree_and_supports_all_actions() {
        let mut state = WorktreesViewState::new();
        state.set_context(sample_context());

        assert_eq!(
            state.handle_key(key(KeyCode::Char('d'))),
            WorktreesAction::None
        );
        assert!(state.status_message.is_some());

        state.handle_key(key(KeyCode::Char('j')));
        assert_eq!(state.selected, 1);

        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            WorktreesAction::OpenSpace {
                name: "tui-1".into(),
            }
        );

        let remove = state.handle_key(key(KeyCode::Char('x')));
        assert_eq!(
            remove,
            WorktreesAction::ConfirmRemove(sample_context().worktrees[1].clone())
        );

        assert_eq!(
            state.handle_key(key(KeyCode::Char('n'))),
            WorktreesAction::CreateWorktree {
                dir: Some("/home/dev/spaces-wt-feat".into())
            }
        );
        assert_eq!(state.handle_key(key(KeyCode::Esc)), WorktreesAction::Back);
    }

    #[test]
    fn renders_grouped_worktrees_and_detail_footer() {
        let mut state = WorktreesViewState::new();
        state.set_context(sample_context());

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
        assert!(text.contains("Worktrees"));
        assert!(text.contains("2 worktrees"));
        assert!(text.contains("spaces · 2"));
        assert!(text.contains("feat/tui"));
        assert!(text.contains("managed"));
        assert!(text.contains("2 tabs"));
    }
}
