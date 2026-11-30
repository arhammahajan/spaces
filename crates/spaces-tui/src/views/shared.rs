use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use spaces_types::{SharedKind, SharedMCP, SharedSkill, SharedSnapshot};
use unicode_width::UnicodeWidthStr;

use crate::theme;
use crate::widgets::chrome::{self, TextInput};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SharedAction {
    None,
    OpenFile(String),
    Refresh,
    Back,
}

#[derive(Debug, Clone)]
enum SharedItem<'a> {
    Mcp {
        mcp: &'a SharedMCP,
        score: i32,
        highlights: Vec<usize>,
    },
    Skill {
        skill: &'a SharedSkill,
        score: i32,
        highlights: Vec<usize>,
    },
}

impl<'a> SharedItem<'a> {
    fn key(&self) -> String {
        match self {
            Self::Mcp { mcp, .. } => format!("mcp:{}", mcp.name),
            Self::Skill { skill, .. } => format!("skill:{}", skill.dir_name),
        }
    }

    fn source_path(&self) -> &str {
        match self {
            Self::Mcp { mcp, .. } => mcp.source_path.trim(),
            Self::Skill { skill, .. } => skill.path.trim(),
        }
    }

    fn is_mcp(&self) -> bool {
        matches!(self, Self::Mcp { .. })
    }
}

enum SharedListEntry {
    Header {
        icon: &'static str,
        title: &'static str,
        color: Color,
        count: usize,
    },
    Spacer,
    Item(usize),
}

#[derive(Debug, Clone)]
pub struct SharedViewState {
    pub snapshot: Option<SharedSnapshot>,
    pub filter: SharedKind,
    pub search_query: String,
    pub search_cursor: usize,
    /// Always true when in the search-first list (false while in full-screen inspector).
    pub search_active: bool,
    pub selected: usize,
    pub inspecting: bool,
    pub detail_scroll: usize,
    pub loading: bool,
}

impl Default for SharedViewState {
    fn default() -> Self {
        Self {
            snapshot: None,
            filter: SharedKind::All,
            search_query: String::new(),
            search_cursor: 0,
            search_active: true,
            selected: 0,
            inspecting: false,
            detail_scroll: 0,
            loading: false,
        }
    }
}

impl SharedViewState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_snapshot(&mut self, snapshot: SharedSnapshot) {
        let prev_key = self.selected_item_key();
        self.snapshot = Some(snapshot);
        self.loading = false;
        self.restore_selection(prev_key.as_deref());
    }

    fn selected_item_key(&self) -> Option<String> {
        let items = self.visible_items();
        items.get(self.selected).map(SharedItem::key)
    }

    fn restore_selection(&mut self, prev_key: Option<&str>) {
        let items = self.visible_items();
        if items.is_empty() {
            self.selected = 0;
            return;
        }
        if let Some(key) = prev_key
            && let Some(pos) = items.iter().position(|it| it.key() == key)
        {
            self.selected = pos;
            return;
        }
        if self.selected >= items.len() {
            self.selected = items.len() - 1;
        }
    }

    fn visible_items(&self) -> Vec<SharedItem<'_>> {
        let Some(snap) = &self.snapshot else {
            return Vec::new();
        };
        let tokens: Vec<&str> = self.search_query.split_whitespace().collect();
        let has_query = !tokens.is_empty();

        let mut mcps: Vec<SharedItem<'_>> = Vec::new();
        if matches!(self.filter, SharedKind::All | SharedKind::Mcp) {
            for mcp in &snap.mcps {
                if !has_query {
                    mcps.push(SharedItem::Mcp {
                        mcp,
                        score: 0,
                        highlights: Vec::new(),
                    });
                    continue;
                }
                if let Some((score, hl)) = score_mcp(mcp, &tokens) {
                    mcps.push(SharedItem::Mcp {
                        mcp,
                        score,
                        highlights: hl,
                    });
                }
            }
            if has_query {
                mcps.sort_by(|a, b| match (a, b) {
                    (
                        SharedItem::Mcp {
                            mcp: ma, score: sa, ..
                        },
                        SharedItem::Mcp {
                            mcp: mb, score: sb, ..
                        },
                    ) => sb
                        .cmp(sa)
                        .then_with(|| ma.name.to_lowercase().cmp(&mb.name.to_lowercase())),
                    _ => std::cmp::Ordering::Equal,
                });
            }
        }

        let mut skills: Vec<SharedItem<'_>> = Vec::new();
        if matches!(self.filter, SharedKind::All | SharedKind::Skills) {
            for skill in &snap.skills {
                if !has_query {
                    skills.push(SharedItem::Skill {
                        skill,
                        score: 0,
                        highlights: Vec::new(),
                    });
                    continue;
                }
                if let Some((score, hl)) = score_skill(skill, &tokens) {
                    skills.push(SharedItem::Skill {
                        skill,
                        score,
                        highlights: hl,
                    });
                }
            }
            if has_query {
                skills.sort_by(|a, b| match (a, b) {
                    (
                        SharedItem::Skill {
                            skill: sa_s,
                            score: sa,
                            ..
                        },
                        SharedItem::Skill {
                            skill: sb_s,
                            score: sb,
                            ..
                        },
                    ) => sb
                        .cmp(sa)
                        .then_with(|| sa_s.name.to_lowercase().cmp(&sb_s.name.to_lowercase())),
                    _ => std::cmp::Ordering::Equal,
                });
            }
        }

        let mut items = Vec::with_capacity(mcps.len() + skills.len());
        items.extend(mcps);
        items.extend(skills);
        items
    }

    pub fn visible_len(&self) -> usize {
        self.visible_items().len()
    }

    pub fn has_active_filter(&self) -> bool {
        !self.search_query.trim().is_empty() || self.filter != SharedKind::All
    }

    pub fn selected_file_path(&self) -> Option<String> {
        let items = self.visible_items();
        let path = items.get(self.selected)?.source_path();
        (!path.is_empty()).then(|| path.to_owned())
    }

    pub fn clamp_selection(&mut self) {
        let len = self.visible_len();
        if len == 0 {
            self.selected = 0;
        } else if self.selected >= len {
            self.selected = len - 1;
        }
        self.search_active = !self.inspecting;
    }

    fn move_selection(&mut self, delta: isize) {
        let len = self.visible_len();
        if len == 0 {
            self.selected = 0;
            return;
        }
        self.selected = (self.selected as isize + delta).clamp(0, len as isize - 1) as usize;
    }

    fn cycle_filter(&mut self, reverse: bool) {
        let all = SharedKind::all();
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

    pub fn handle_key(&mut self, key: KeyEvent) -> SharedAction {
        if self.inspecting {
            return self.handle_inspector_key(key);
        }
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let alt = key.modifiers.contains(KeyModifiers::ALT);

        match key.code {
            KeyCode::Esc => {
                if self.has_active_filter() {
                    self.search_query.clear();
                    self.search_cursor = 0;
                    self.filter = SharedKind::All;
                    self.selected = 0;
                    self.clamp_selection();
                    SharedAction::None
                } else {
                    SharedAction::Back
                }
            }
            KeyCode::Enter => {
                if self.selected < self.visible_len() {
                    self.inspecting = true;
                    self.search_active = false;
                    self.detail_scroll = 0;
                }
                SharedAction::None
            }
            KeyCode::Char('o') if ctrl => self
                .selected_file_path()
                .map(SharedAction::OpenFile)
                .unwrap_or(SharedAction::None),
            KeyCode::Char('r') if ctrl => SharedAction::Refresh,
            KeyCode::Up => {
                self.move_selection(-1);
                SharedAction::None
            }
            KeyCode::Char('p') if ctrl => {
                self.move_selection(-1);
                SharedAction::None
            }
            KeyCode::Down => {
                self.move_selection(1);
                SharedAction::None
            }
            KeyCode::Char('n') if ctrl => {
                self.move_selection(1);
                SharedAction::None
            }
            KeyCode::PageUp => {
                self.move_selection(-10);
                SharedAction::None
            }
            KeyCode::PageDown => {
                self.move_selection(10);
                SharedAction::None
            }
            KeyCode::Tab => {
                self.cycle_filter(false);
                SharedAction::None
            }
            KeyCode::BackTab => {
                self.cycle_filter(true);
                SharedAction::None
            }
            _ if !alt => {
                let mut input = TextInput {
                    value: self.search_query.clone(),
                    cursor: self.search_cursor.min(self.search_query.chars().count()),
                };
                if input.handle_key(key) {
                    self.search_query = input.value;
                    self.search_cursor = input.cursor;
                    self.selected = 0;
                    self.clamp_selection();
                }
                SharedAction::None
            }
            _ => SharedAction::None,
        }
    }

    fn handle_inspector_key(&mut self, key: KeyEvent) -> SharedAction {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        match key.code {
            KeyCode::Esc | KeyCode::Enter | KeyCode::Char('q') => {
                self.inspecting = false;
                self.search_active = true;
                self.detail_scroll = 0;
                SharedAction::None
            }
            KeyCode::Char('o') if ctrl => self
                .selected_file_path()
                .map(SharedAction::OpenFile)
                .unwrap_or(SharedAction::None),
            KeyCode::Char('e') => self
                .selected_file_path()
                .map(SharedAction::OpenFile)
                .unwrap_or(SharedAction::None),
            KeyCode::Up | KeyCode::Char('k') => {
                self.detail_scroll = self.detail_scroll.saturating_sub(1);
                SharedAction::None
            }
            KeyCode::Char('p') if ctrl => {
                self.detail_scroll = self.detail_scroll.saturating_sub(1);
                SharedAction::None
            }
            KeyCode::Down | KeyCode::Char('j') => {
                self.detail_scroll = self.detail_scroll.saturating_add(1);
                SharedAction::None
            }
            KeyCode::Char('n') if ctrl => {
                self.detail_scroll = self.detail_scroll.saturating_add(1);
                SharedAction::None
            }
            KeyCode::PageUp => {
                self.detail_scroll = self.detail_scroll.saturating_sub(12);
                SharedAction::None
            }
            KeyCode::PageDown => {
                self.detail_scroll = self.detail_scroll.saturating_add(12);
                SharedAction::None
            }
            KeyCode::Home | KeyCode::Char('g') => {
                self.detail_scroll = 0;
                SharedAction::None
            }
            KeyCode::End | KeyCode::Char('G') => {
                self.detail_scroll = usize::MAX / 2;
                SharedAction::None
            }
            _ => SharedAction::None,
        }
    }

    pub fn render(&mut self, frame: &mut Frame, area: Rect) {
        render_shared(frame, area, self);
    }
}

pub fn render_shared(frame: &mut Frame, area: Rect, state: &mut SharedViewState) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    chrome::fill_base(frame, area);
    state.clamp_selection();

    if state.inspecting {
        render_shared_inspector(frame, area, state);
        return;
    }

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
    render_list(frame, body_area, state, &items);

    if let Some(da) = detail_area {
        let dlines = build_detail_lines(state, &items, detail_lines as usize);
        chrome::render_detail_lines(frame, da, dlines);
    }

    let hints: &[(&str, &str)] = if area.width < 72 {
        &[
            ("↑↓", "move"),
            ("Enter", "inspect"),
            ("Tab", "filter"),
            ("Esc", "close"),
        ]
    } else {
        &[
            ("↑↓", "move"),
            ("Enter", "inspect"),
            ("Ctrl-o", "edit"),
            ("Tab", "filter"),
            ("Ctrl-r", "refresh"),
            ("Esc", "clear/close"),
        ]
    };
    chrome::render_hints_bar(frame, hints_area, hints);
}

fn render_header(frame: &mut Frame, area: Rect, state: &SharedViewState) {
    let bg = theme::MANTLE;
    let mut left = vec![Span::styled(
        " Shared MCP & Skills",
        Style::default()
            .fg(theme::TEXT)
            .bg(bg)
            .add_modifier(Modifier::BOLD),
    )];

    let mut segs: Vec<Vec<Span<'static>>> = Vec::new();
    let mcp_n = state.snapshot.as_ref().map_or(0, |s| s.mcps.len());
    let skill_n = state.snapshot.as_ref().map_or(0, |s| s.skills.len());
    if state.loading && mcp_n == 0 && skill_n == 0 {
        segs.push(vec![Span::styled(
            "loading…",
            Style::default().fg(theme::YELLOW).bg(bg),
        )]);
    } else {
        let mcp_style = if mcp_n > 0 {
            Style::default()
                .fg(theme::TEAL)
                .bg(bg)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default().fg(theme::OVERLAY0).bg(bg)
        };
        segs.push(vec![Span::styled(format!("⚡ {mcp_n} mcp"), mcp_style)]);

        let skill_noun = if skill_n == 1 { "skill" } else { "skills" };
        segs.push(vec![Span::styled(
            format!("✦ {skill_n} {skill_noun}"),
            Style::default().fg(theme::SUBTEXT0).bg(bg),
        )]);

        if area.width >= 92
            && let Some(snap) = &state.snapshot
            && !snap.root_dir.is_empty()
        {
            let short = chrome::truncate_str(&chrome::shorten_path(&snap.root_dir), 34);
            segs.push(vec![Span::styled(
                short,
                Style::default().fg(theme::OVERLAY0).bg(bg),
            )]);
        }
    }

    if !segs.is_empty() {
        left.push(Span::styled("   ", Style::default().bg(bg)));
        left.extend(chrome::join_span_groups(segs, bg));
    }

    let mut right = Vec::new();
    for (i, &kind) in SharedKind::all().iter().enumerate() {
        if i > 0 {
            right.push(Span::styled(" ", Style::default().bg(bg)));
        }
        if kind == state.filter {
            right.push(Span::styled(
                format!("[{}]", kind.label()),
                theme::active_pill(),
            ));
        } else {
            right.push(Span::styled(kind.label(), theme::inactive_pill()));
        }
    }
    right.push(Span::styled(" ", Style::default().bg(bg)));

    chrome::render_header_bar(frame, area, left, right);
}

fn render_search(frame: &mut Frame, area: Rect, state: &SharedViewState, match_count: usize) {
    let input = TextInput {
        value: state.search_query.clone(),
        cursor: state.search_cursor.min(state.search_query.chars().count()),
    };
    let right = if state.has_active_filter() {
        let noun = if match_count == 1 { "match" } else { "matches" };
        vec![Span::styled(
            format!("{match_count} {noun} "),
            Style::default().fg(theme::SUBTEXT0).bg(theme::BASE),
        )]
    } else {
        Vec::new()
    };
    chrome::render_search_bar(
        frame,
        area,
        &input,
        true,
        "Search shared MCP servers and skills…",
        right,
    );
}

fn build_list_entries(items: &[SharedItem<'_>]) -> Vec<SharedListEntry> {
    if items.is_empty() {
        return Vec::new();
    }
    let mcp_count = items.iter().filter(|it| it.is_mcp()).count();
    let skill_count = items.len() - mcp_count;

    let mut entries = Vec::with_capacity(items.len() + 4);
    if mcp_count > 0 {
        entries.push(SharedListEntry::Header {
            icon: "⚡",
            title: "MCP SERVERS",
            color: theme::TEAL,
            count: mcp_count,
        });
        for (i, it) in items.iter().enumerate() {
            if it.is_mcp() {
                entries.push(SharedListEntry::Item(i));
            }
        }
    }
    if skill_count > 0 {
        if !entries.is_empty() {
            entries.push(SharedListEntry::Spacer);
        }
        entries.push(SharedListEntry::Header {
            icon: "✦",
            title: "SKILLS",
            color: theme::LAVENDER,
            count: skill_count,
        });
        for (i, it) in items.iter().enumerate() {
            if !it.is_mcp() {
                entries.push(SharedListEntry::Item(i));
            }
        }
    }
    entries
}

fn render_list(frame: &mut Frame, area: Rect, state: &SharedViewState, items: &[SharedItem<'_>]) {
    let width = area.width as usize;
    let height = area.height as usize;
    if height == 0 || width == 0 {
        return;
    }

    if items.is_empty() {
        let msg = if state.loading {
            "Loading shared MCP servers and skills…".to_owned()
        } else if let Some(snap) = &state.snapshot {
            if !snap.root_exists && !snap.root_dir.is_empty() {
                format!(
                    "Directory not found: {}",
                    chrome::shorten_path(&snap.root_dir)
                )
            } else if snap.mcps.is_empty() && snap.skills.is_empty() {
                format!(
                    "No shared MCP servers or skills found in {}",
                    chrome::shorten_path(&snap.root_dir)
                )
            } else if state.filter == SharedKind::Mcp && snap.mcps.is_empty() {
                "No shared MCP servers found.".to_owned()
            } else if state.filter == SharedKind::Skills && snap.skills.is_empty() {
                "No shared skills found.".to_owned()
            } else {
                "No shared MCP servers or skills match this query.".to_owned()
            }
        } else {
            "No shared MCP servers or skills found.".to_owned()
        };
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                format!("  {}", chrome::truncate_str(&msg, width.saturating_sub(2))),
                theme::muted(),
            )))
            .style(Style::default().bg(theme::BASE)),
            area,
        );
        return;
    }

    let entries = build_list_entries(items);
    let sel_entry = entries
        .iter()
        .position(|e| matches!(e, SharedListEntry::Item(i) if *i == state.selected))
        .unwrap_or(0);
    let start = chrome::window_start(sel_entry, entries.len(), height);

    let mut lines: Vec<Line<'static>> = Vec::with_capacity(height);
    for i in 0..height {
        let idx = start + i;
        let Some(entry) = entries.get(idx) else {
            lines.push(Line::default().style(Style::default().bg(theme::BASE)));
            continue;
        };
        match entry {
            SharedListEntry::Spacer => {
                lines.push(Line::default().style(Style::default().bg(theme::BASE)));
            }
            SharedListEntry::Header {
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
            SharedListEntry::Item(item_idx) => {
                let selected = *item_idx == state.selected;
                match &items[*item_idx] {
                    SharedItem::Mcp {
                        mcp, highlights, ..
                    } => lines.push(render_mcp_row(mcp, highlights, selected, width)),
                    SharedItem::Skill {
                        skill, highlights, ..
                    } => lines.push(render_skill_row(skill, highlights, selected, width)),
                }
            }
        }
    }

    frame.render_widget(
        Paragraph::new(lines).style(Style::default().bg(theme::BASE)),
        area,
    );
}

fn render_mcp_row(
    srv: &SharedMCP,
    highlights: &[usize],
    selected: bool,
    width: usize,
) -> Line<'static> {
    let bg = if selected {
        theme::SURFACE0
    } else {
        theme::BASE
    };
    let inner_w = width.saturating_sub(3);

    let mut right_groups: Vec<Vec<Span<'static>>> = Vec::new();
    if srv.disabled {
        right_groups.push(vec![Span::styled(
            "disabled",
            Style::default().fg(theme::RED).bg(bg),
        )]);
    }
    if !srv.transport.trim().is_empty() {
        right_groups.push(vec![Span::styled(
            srv.transport.trim().to_owned(),
            Style::default().fg(theme::TEAL).bg(bg),
        )]);
    }
    if srv.source_kind == "shared" {
        right_groups.push(vec![Span::styled(
            "shared",
            Style::default().fg(theme::GREEN).bg(bg),
        )]);
    } else if !srv.harnesses.is_empty() {
        let noun = if srv.harnesses.len() == 1 {
            "harness"
        } else {
            "harnesses"
        };
        right_groups.push(vec![Span::styled(
            format!("{} {noun}", srv.harnesses.len()),
            Style::default().fg(theme::OVERLAY0).bg(bg),
        )]);
    }
    let right = chrome::join_span_groups(right_groups, bg);
    let right_w = chrome::spans_width(&right) as usize;
    let max_left = inner_w.saturating_sub(right_w + 2).max(10);

    let mut name_col_w = if width >= 110 {
        30
    } else if width < 76 {
        18
    } else {
        24
    };
    name_col_w = name_col_w.min(max_left.saturating_sub(6)).max(8);

    let icon_color = if srv.disabled {
        theme::OVERLAY0
    } else {
        theme::TEAL
    };
    let name_fg = if srv.disabled {
        theme::OVERLAY0
    } else {
        theme::TEXT
    };
    let mut name_st = Style::default().fg(name_fg).bg(bg);
    if selected {
        name_st = name_st.add_modifier(Modifier::BOLD);
    }

    let mut left: Vec<Span<'static>> = vec![
        Span::styled("  ", Style::default().bg(bg)),
        Span::styled(
            "⚡",
            Style::default()
                .fg(icon_color)
                .bg(bg)
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled(" ", Style::default().bg(bg)),
    ];

    if !highlights.is_empty() {
        let hl_st = Style::default()
            .fg(theme::LAVENDER)
            .bg(bg)
            .add_modifier(Modifier::BOLD);
        let name_spans =
            chrome::highlighted_char_spans(&srv.name, highlights, name_col_w, name_st, hl_st);
        let rendered_w: usize = name_spans
            .iter()
            .map(|s| UnicodeWidthStr::width(s.content.as_ref()))
            .sum();
        left.extend(name_spans);
        if rendered_w < name_col_w {
            left.push(Span::styled(
                " ".repeat(name_col_w - rendered_w),
                Style::default().bg(bg),
            ));
        }
    } else {
        left.push(Span::styled(
            chrome::pad_right(&srv.name, name_col_w),
            name_st,
        ));
    }

    let summary = if !srv.description.trim().is_empty() {
        srv.description.trim().to_owned()
    } else {
        chrome::shorten_path(&srv.command_line())
    };
    let rem = max_left.saturating_sub(5 + name_col_w + 2);
    if !summary.is_empty() && rem > 6 {
        left.push(Span::styled("  ", Style::default().bg(bg)));
        left.push(Span::styled(
            chrome::truncate_str(&summary, rem),
            Style::default().fg(theme::SUBTEXT0).bg(bg),
        ));
    }

    chrome::compose_split_row(left, right, selected, theme::BASE, width)
}

fn render_skill_row(
    sk: &SharedSkill,
    highlights: &[usize],
    selected: bool,
    width: usize,
) -> Line<'static> {
    let bg = if selected {
        theme::SURFACE0
    } else {
        theme::BASE
    };
    let inner_w = width.saturating_sub(3);

    let mut right_groups: Vec<Vec<Span<'static>>> = Vec::new();
    if sk.has_references {
        right_groups.push(vec![Span::styled(
            "refs",
            Style::default().fg(theme::BLUE).bg(bg),
        )]);
    }
    if sk.has_scripts {
        right_groups.push(vec![Span::styled(
            "scripts",
            Style::default().fg(theme::YELLOW).bg(bg),
        )]);
    }
    if sk.disable_model_invocation {
        right_groups.push(vec![Span::styled(
            "slash",
            Style::default().fg(theme::OVERLAY0).bg(bg),
        )]);
    } else {
        right_groups.push(vec![Span::styled(
            "auto",
            Style::default().fg(theme::GREEN).bg(bg),
        )]);
    }
    let right = chrome::join_span_groups(right_groups, bg);
    let right_w = chrome::spans_width(&right) as usize;
    let max_left = inner_w.saturating_sub(right_w + 2).max(10);

    let mut name_col_w = if width >= 115 {
        36
    } else if width < 80 {
        20
    } else {
        28
    };
    name_col_w = name_col_w.min(max_left.saturating_sub(6)).max(8);

    let (icon, icon_color) = if sk.disable_model_invocation {
        ("/", theme::MAUVE)
    } else {
        ("✦", theme::GREEN)
    };
    let mut name_st = Style::default().fg(theme::TEXT).bg(bg);
    if selected {
        name_st = name_st.add_modifier(Modifier::BOLD);
    }

    let mut left: Vec<Span<'static>> = vec![
        Span::styled("  ", Style::default().bg(bg)),
        Span::styled(
            icon,
            Style::default()
                .fg(icon_color)
                .bg(bg)
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled("  ", Style::default().bg(bg)),
    ];

    if !highlights.is_empty() {
        let hl_st = Style::default()
            .fg(theme::LAVENDER)
            .bg(bg)
            .add_modifier(Modifier::BOLD);
        let name_spans =
            chrome::highlighted_char_spans(&sk.name, highlights, name_col_w, name_st, hl_st);
        let rendered_w: usize = name_spans
            .iter()
            .map(|s| UnicodeWidthStr::width(s.content.as_ref()))
            .sum();
        left.extend(name_spans);
        if rendered_w < name_col_w {
            left.push(Span::styled(
                " ".repeat(name_col_w - rendered_w),
                Style::default().bg(bg),
            ));
        }
    } else {
        left.push(Span::styled(
            chrome::pad_right(&sk.name, name_col_w),
            name_st,
        ));
    }

    let rem = max_left.saturating_sub(5 + name_col_w + 2);
    if !sk.description.trim().is_empty() && rem > 6 {
        left.push(Span::styled("  ", Style::default().bg(bg)));
        left.push(Span::styled(
            chrome::truncate_str(sk.description.trim(), rem),
            Style::default().fg(theme::SUBTEXT0).bg(bg),
        ));
    }

    chrome::compose_split_row(left, right, selected, theme::BASE, width)
}

fn build_detail_lines(
    state: &SharedViewState,
    items: &[SharedItem<'_>],
    max_lines: usize,
) -> Vec<Vec<Span<'static>>> {
    let bg = theme::MANTLE;
    let Some(item) = items.get(state.selected) else {
        let empty = vec![Span::styled(
            "Type to fuzzy-search shared MCP servers and skills. Tab filters by type.",
            Style::default().fg(theme::OVERLAY0).bg(bg),
        )];
        return if max_lines <= 1 {
            vec![empty]
        } else {
            vec![empty, Vec::new()]
        };
    };

    match item {
        SharedItem::Mcp { mcp: srv, .. } => {
            let mut l1: Vec<Vec<Span<'static>>> = vec![vec![Span::styled(
                format!("⚡ {}", srv.name),
                Style::default()
                    .fg(theme::TEAL)
                    .bg(bg)
                    .add_modifier(Modifier::BOLD),
            )]];
            if !srv.transport.is_empty() {
                l1.push(vec![Span::styled(
                    srv.transport.clone(),
                    Style::default().fg(theme::SUBTEXT0).bg(bg),
                )]);
            }
            if !srv.exposure.is_empty() {
                l1.push(vec![Span::styled(
                    srv.exposure.clone(),
                    Style::default().fg(theme::MAUVE).bg(bg),
                )]);
            }
            if srv.source_kind == "shared" {
                l1.push(vec![Span::styled(
                    "shared",
                    Style::default().fg(theme::GREEN).bg(bg),
                )]);
            } else if !srv.harnesses.is_empty() {
                l1.push(vec![Span::styled(
                    format!(
                        "{} harnesses: {}",
                        srv.harnesses.len(),
                        chrome::truncate_str(&srv.harnesses.join(", "), 44)
                    ),
                    Style::default().fg(theme::SUBTEXT0).bg(bg),
                )]);
            }
            if !srv.source_path.is_empty() {
                l1.push(vec![Span::styled(
                    chrome::shorten_path(&srv.source_path),
                    Style::default().fg(theme::OVERLAY0).bg(bg),
                )]);
            }

            let mut l2: Vec<Vec<Span<'static>>> = Vec::new();
            let cmd = chrome::shorten_path(&srv.command_line());
            if !cmd.is_empty() {
                l2.push(vec![Span::styled(
                    cmd,
                    Style::default().fg(theme::TEXT).bg(bg),
                )]);
            }
            if !srv.description.trim().is_empty() {
                l2.push(vec![Span::styled(
                    srv.description.trim().to_owned(),
                    Style::default().fg(theme::SUBTEXT0).bg(bg),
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
        SharedItem::Skill { skill: sk, .. } => {
            let mut l1: Vec<Vec<Span<'static>>> = vec![vec![Span::styled(
                sk.name.clone(),
                Style::default()
                    .fg(theme::LAVENDER)
                    .bg(bg)
                    .add_modifier(Modifier::BOLD),
            )]];
            if sk.disable_model_invocation {
                l1.push(vec![Span::styled(
                    format!("/{} (manual)", sk.name),
                    Style::default().fg(theme::MAUVE).bg(bg),
                )]);
            } else {
                l1.push(vec![Span::styled(
                    "auto-invocable",
                    Style::default().fg(theme::GREEN).bg(bg),
                )]);
            }
            if sk.extra_files > 0 {
                let noun = if sk.extra_files == 1 { "file" } else { "files" };
                l1.push(vec![Span::styled(
                    format!("+{} {noun}", sk.extra_files),
                    Style::default().fg(theme::SUBTEXT0).bg(bg),
                )]);
            }
            if !sk.paths.is_empty() {
                l1.push(vec![Span::styled(
                    format!("paths: {}", sk.paths.join(", ")),
                    Style::default().fg(theme::TEAL).bg(bg),
                )]);
            }
            if !sk.path.is_empty() {
                l1.push(vec![Span::styled(
                    chrome::shorten_path(&sk.path),
                    Style::default().fg(theme::OVERLAY0).bg(bg),
                )]);
            }

            let l2: Vec<Vec<Span<'static>>> = if !sk.description.trim().is_empty() {
                vec![vec![Span::styled(
                    sk.description.trim().to_owned(),
                    Style::default().fg(theme::TEXT).bg(bg),
                )]]
            } else {
                vec![vec![Span::styled(
                    "Enter inspect SKILL.md · Ctrl-o open in editor",
                    Style::default().fg(theme::OVERLAY0).bg(bg),
                )]]
            };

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

fn render_shared_inspector(frame: &mut Frame, area: Rect, state: &mut SharedViewState) {
    let items = state.visible_items();
    let Some(item) = items.get(state.selected) else {
        state.inspecting = false;
        state.search_active = true;
        return;
    };

    let show_dividers = area.height >= 10;
    let mut constraints = vec![Constraint::Length(1)];
    if show_dividers {
        constraints.push(Constraint::Length(1));
    }
    constraints.push(Constraint::Fill(1));
    if show_dividers {
        constraints.push(Constraint::Length(1));
    }
    constraints.push(Constraint::Length(1));

    let chunks = Layout::vertical(constraints).split(area);
    let mut ci = 0;
    let header_area = chunks[ci];
    ci += 1;
    if show_dividers {
        chrome::render_rule(frame, chunks[ci]);
        ci += 1;
    }
    let body_area = chunks[ci];
    ci += 1;
    if show_dividers {
        chrome::render_rule(frame, chunks[ci]);
        ci += 1;
    }
    let hints_area = chunks[ci];

    let content_w = (area.width as usize).saturating_sub(4).max(20);
    let doc_lines = build_inspector_lines(item, content_w);
    let body_h = body_area.height as usize;
    let max_scroll = doc_lines.len().saturating_sub(body_h);
    let scroll = state.detail_scroll.min(max_scroll);

    // Header
    let bg = theme::MANTLE;
    let left = match item {
        SharedItem::Mcp { mcp, .. } => vec![
            Span::styled(
                format!(" ⚡ {}", mcp.name),
                Style::default()
                    .fg(theme::TEAL)
                    .bg(bg)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(" · ", Style::default().fg(theme::SURFACE1).bg(bg)),
            Span::styled("MCP server", Style::default().fg(theme::SUBTEXT0).bg(bg)),
        ],
        SharedItem::Skill { skill, .. } => vec![
            Span::styled(
                format!(" ✦ {}", skill.name),
                Style::default()
                    .fg(theme::LAVENDER)
                    .bg(bg)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(" · ", Style::default().fg(theme::SURFACE1).bg(bg)),
            Span::styled("Skill", Style::default().fg(theme::SUBTEXT0).bg(bg)),
        ],
    };

    let right_text = if doc_lines.len() > body_h && !doc_lines.is_empty() {
        let end = (scroll + body_h).min(doc_lines.len());
        format!("{}–{} / {} ", scroll + 1, end, doc_lines.len())
    } else if let Some(base) = std::path::Path::new(item.source_path())
        .file_name()
        .and_then(|s| s.to_str())
    {
        format!("{base} ")
    } else {
        String::new()
    };
    drop(items);
    state.detail_scroll = scroll;
    let right = if right_text.is_empty() {
        Vec::new()
    } else {
        vec![Span::styled(
            right_text,
            Style::default().fg(theme::OVERLAY0).bg(bg),
        )]
    };
    chrome::render_header_bar(frame, header_area, left, right);

    // Body
    let mut visible_lines: Vec<Line<'static>> = Vec::with_capacity(body_h);
    for i in 0..body_h {
        if let Some(line) = doc_lines.get(scroll + i) {
            let mut spans = vec![Span::styled("  ", Style::default().bg(theme::BASE))];
            spans.extend(line.spans.clone());
            visible_lines.push(Line::from(spans).style(Style::default().bg(theme::BASE)));
        } else {
            visible_lines.push(Line::default().style(Style::default().bg(theme::BASE)));
        }
    }
    frame.render_widget(
        Paragraph::new(visible_lines).style(Style::default().bg(theme::BASE)),
        body_area,
    );

    chrome::render_hints_bar(
        frame,
        hints_area,
        &[
            ("↑↓/jk", "scroll"),
            ("PgUp/PgDn", "page"),
            ("g/G", "top/bottom"),
            ("e/Ctrl-o", "edit"),
            ("Esc/q", "back"),
        ],
    );
}

fn build_inspector_lines(item: &SharedItem<'_>, max_w: usize) -> Vec<Line<'static>> {
    let label_st = Style::default().fg(theme::OVERLAY0).bg(theme::BASE);
    let section_st = Style::default()
        .fg(theme::LAVENDER)
        .bg(theme::BASE)
        .add_modifier(Modifier::BOLD);
    let sub_head_st = Style::default()
        .fg(theme::BLUE)
        .bg(theme::BASE)
        .add_modifier(Modifier::BOLD);
    let val_st = Style::default().fg(theme::TEXT).bg(theme::BASE);
    let sub_st = Style::default().fg(theme::SUBTEXT0).bg(theme::BASE);
    let code_st = Style::default().fg(theme::TEAL).bg(theme::BASE);

    let kv = |k: &str, v: &str| -> Line<'static> {
        Line::from(vec![
            Span::styled(format!("{k:<11}"), label_st),
            Span::styled(chrome::truncate_str(v, max_w.saturating_sub(11)), val_st),
        ])
    };

    let mut lines: Vec<Line<'static>> = Vec::new();
    match item {
        SharedItem::Mcp { mcp: srv, .. } => {
            lines.push(kv("name", &srv.name));
            if !srv.transport.is_empty() {
                lines.push(kv("transport", &srv.transport));
            }
            lines.push(kv(
                "status",
                if srv.disabled { "disabled" } else { "enabled" },
            ));
            if !srv.exposure.is_empty() {
                lines.push(kv("exposure", &srv.exposure));
            }
            if !srv.source_path.is_empty() {
                lines.push(kv("config", &chrome::shorten_path(&srv.source_path)));
            }
            if !srv.command.is_empty() {
                lines.push(kv("command", &chrome::shorten_path(&srv.command)));
            }
            if !srv.args.is_empty() {
                lines.push(kv("args", &srv.args.join(" ")));
            }
            if !srv.url.is_empty() {
                lines.push(kv("url", &srv.url));
            }
            if !srv.description.trim().is_empty() {
                lines.push(Line::default());
                lines.push(Line::from(Span::styled("Description", section_st)));
                for wl in wrap_words(srv.description.trim(), max_w) {
                    lines.push(Line::from(Span::styled(wl, val_st)));
                }
            }
            if !srv.harnesses.is_empty() {
                lines.push(Line::default());
                lines.push(Line::from(Span::styled(
                    format!("Configured in {} harnesses", srv.harnesses.len()),
                    section_st,
                )));
                for wl in wrap_words(&srv.harnesses.join(", "), max_w) {
                    lines.push(Line::from(Span::styled(wl, sub_st)));
                }
            }
            if !srv.env.is_empty() {
                lines.push(Line::default());
                lines.push(Line::from(Span::styled("Environment", section_st)));
                for (k, v) in &srv.env {
                    lines.push(Line::from(Span::styled(
                        chrome::truncate_str(&format!("{k}={v}"), max_w),
                        code_st,
                    )));
                }
            }
            if !srv.raw_json.trim().is_empty() {
                lines.push(Line::default());
                lines.push(Line::from(Span::styled("Definition", section_st)));
                for raw in srv.raw_json.lines() {
                    lines.push(Line::from(Span::styled(
                        chrome::truncate_str(raw, max_w),
                        code_st,
                    )));
                }
            }
        }
        SharedItem::Skill { skill: sk, .. } => {
            lines.push(kv("name", &sk.name));
            if !sk.dir_name.is_empty() && sk.dir_name != sk.name {
                lines.push(kv("directory", &sk.dir_name));
            }
            let inv = if sk.disable_model_invocation {
                format!("manual (/{})", sk.name)
            } else {
                "auto-invocable".to_owned()
            };
            lines.push(kv("invocation", &inv));
            if !sk.paths.is_empty() {
                lines.push(kv("paths", &sk.paths.join(", ")));
            }
            if sk.extra_files > 0 {
                let mut parts = Vec::new();
                if sk.has_references {
                    parts.push("references/".to_owned());
                }
                if sk.has_scripts {
                    parts.push("scripts/".to_owned());
                }
                parts.push(format!("{} extra files", sk.extra_files));
                lines.push(kv("assets", &parts.join(" · ")));
            }
            if !sk.path.is_empty() {
                lines.push(kv("file", &chrome::shorten_path(&sk.path)));
            }
            if !sk.description.trim().is_empty() {
                lines.push(Line::default());
                lines.push(Line::from(Span::styled("Description", section_st)));
                for wl in wrap_words(sk.description.trim(), max_w) {
                    lines.push(Line::from(Span::styled(wl, val_st)));
                }
            }
            if !sk.body.trim().is_empty() {
                lines.push(Line::default());
                lines.push(Line::from(Span::styled("SKILL.md", section_st)));
                let mut in_code = false;
                for raw in sk.body.lines() {
                    let trimmed = raw.trim();
                    if trimmed.starts_with("```") {
                        in_code = !in_code;
                        lines.push(Line::from(Span::styled(
                            chrome::truncate_str(raw, max_w),
                            label_st,
                        )));
                        continue;
                    }
                    if in_code {
                        lines.push(Line::from(Span::styled(
                            chrome::truncate_str(raw, max_w),
                            code_st,
                        )));
                        continue;
                    }
                    if trimmed.is_empty() {
                        lines.push(Line::default());
                        continue;
                    }
                    if let Some(h1) = trimmed.strip_prefix("# ") {
                        lines.push(Line::from(Span::styled(
                            chrome::truncate_str(h1, max_w),
                            section_st,
                        )));
                        continue;
                    }
                    if trimmed.starts_with("## ") || trimmed.starts_with("### ") {
                        let clean = trimmed.trim_start_matches('#').trim();
                        lines.push(Line::from(Span::styled(
                            chrome::truncate_str(clean, max_w),
                            sub_head_st,
                        )));
                        continue;
                    }
                    for wl in wrap_words(raw, max_w) {
                        lines.push(Line::from(Span::styled(wl, val_st)));
                    }
                }
            }
        }
    }
    lines
}

fn wrap_words(s: &str, max_w: usize) -> Vec<String> {
    if max_w <= 8 || UnicodeWidthStr::width(s) <= max_w {
        return vec![s.to_owned()];
    }
    let mut out = Vec::new();
    let mut cur = String::new();
    for word in s.split_whitespace() {
        let w = UnicodeWidthStr::width(word);
        let cur_w = UnicodeWidthStr::width(cur.as_str());
        if cur.is_empty() {
            cur.push_str(word);
        } else if cur_w + 1 + w <= max_w {
            cur.push(' ');
            cur.push_str(word);
        } else {
            out.push(cur);
            cur = word.to_owned();
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn score_mcp(mcp: &SharedMCP, tokens: &[&str]) -> Option<(i32, Vec<usize>)> {
    let mut total = 0i32;
    let mut name_hl = Vec::new();
    let cmd = mcp.command_line();
    let harnesses = mcp.harnesses.join(" ");
    for &tok in tokens {
        if let Some((s, pos)) = chrome::fuzzy_score_positions(&mcp.name, tok) {
            total += s * 2;
            name_hl.extend(pos);
        } else if let Some((s, _)) = chrome::fuzzy_score_positions(&mcp.description, tok) {
            total += s;
        } else if let Some((s, _)) = chrome::fuzzy_score_positions(&cmd, tok) {
            total += s;
        } else if let Some((s, _)) = chrome::fuzzy_score_positions(&mcp.transport, tok) {
            total += s / 2;
        } else if let Some((s, _)) = chrome::fuzzy_score_positions(&mcp.source_kind, tok) {
            total += s / 2;
        } else if let Some((s, _)) = chrome::fuzzy_score_positions(&harnesses, tok) {
            total += s / 2;
        } else {
            return None;
        }
    }
    name_hl.sort_unstable();
    name_hl.dedup();
    Some((total, name_hl))
}

fn score_skill(sk: &SharedSkill, tokens: &[&str]) -> Option<(i32, Vec<usize>)> {
    let mut total = 0i32;
    let mut name_hl = Vec::new();
    let paths = sk.paths.join(" ");
    for &tok in tokens {
        if let Some((s, pos)) = chrome::fuzzy_score_positions(&sk.name, tok) {
            total += s * 2;
            name_hl.extend(pos);
        } else if let Some((s, _)) = chrome::fuzzy_score_positions(&sk.dir_name, tok) {
            total += s;
        } else if let Some((s, _)) = chrome::fuzzy_score_positions(&sk.description, tok) {
            total += s;
        } else if let Some((s, _)) = chrome::fuzzy_score_positions(&paths, tok) {
            total += s / 2;
        } else if let Some((s, _)) = chrome::fuzzy_score_positions(&sk.path, tok) {
            total += s / 2;
        } else {
            return None;
        }
    }
    name_hl.sort_unstable();
    name_hl.dedup();
    Some((total, name_hl))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    fn ctrl(c: char) -> KeyEvent {
        KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL)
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
                    body: "# Review\nCheck error handling.".into(),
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
    fn search_first_filtering_inspector_and_open_file() {
        let mut state = SharedViewState::new();
        state.set_snapshot(sample_snapshot());

        // All shows MCPs then Skills (4 items total)
        assert_eq!(state.filter, SharedKind::All);
        assert_eq!(state.visible_len(), 4);

        // Ctrl-o opens selected file directly
        assert_eq!(
            state.handle_key(ctrl('o')),
            SharedAction::OpenFile("/home/dev/.agents/mcp.json".into())
        );

        // Enter opens full-screen inspector; Esc closes inspector
        assert_eq!(state.handle_key(key(KeyCode::Enter)), SharedAction::None);
        assert!(state.inspecting);
        assert_eq!(state.handle_key(key(KeyCode::Esc)), SharedAction::None);
        assert!(!state.inspecting);

        // Tab cycles All -> Mcp -> Skills -> All
        state.handle_key(key(KeyCode::Tab));
        assert_eq!(state.filter, SharedKind::Mcp);
        assert_eq!(state.visible_len(), 2);
        state.handle_key(key(KeyCode::Tab));
        assert_eq!(state.filter, SharedKind::Skills);
        assert_eq!(state.visible_len(), 2);

        // Typing filters immediately
        for ch in "rust".chars() {
            state.handle_key(key(KeyCode::Char(ch)));
        }
        assert_eq!(state.visible_len(), 1);
        assert_eq!(
            state.handle_key(ctrl('o')),
            SharedAction::OpenFile("/home/dev/.agents/skills/rust-review/SKILL.md".into())
        );

        // First Esc clears query+filter; second Esc emits Back
        assert_eq!(state.handle_key(key(KeyCode::Esc)), SharedAction::None);
        assert!(!state.has_active_filter());
        assert_eq!(state.handle_key(key(KeyCode::Esc)), SharedAction::Back);
    }

    #[test]
    fn renders_sectioned_list_detail_footer_and_inspector() {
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
        assert!(text.contains("Shared MCP & Skills"));
        assert!(text.contains("MCP SERVERS · 2"));
        assert!(text.contains("SKILLS · 2"));
        assert!(text.contains("filesystem"));
        assert!(text.contains("rust-review"));

        // Enter inspector mode and render
        state.handle_key(key(KeyCode::Enter));
        terminal
            .draw(|frame| state.render(frame, frame.area()))
            .unwrap();
        let buf = terminal.backend().buffer();
        let insp: String = (0..22)
            .map(|y| (0..100).map(|x| buf[(x, y)].symbol()).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(insp.contains("MCP server"));
        assert!(insp.contains("stdio"));
    }
}
