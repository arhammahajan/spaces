use std::time::{SystemTime, UNIX_EPOCH};

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{List, ListItem, ListState, Paragraph};
use spaces_types::{OutcomeEntry, Status};

use crate::theme;
use crate::widgets::chrome;

/// Alias for [`OutcomeEntry`] representing a recorded hook outcome in the inbox.
pub type HookOutcome = OutcomeEntry;

/// Filter for the Attention Inbox view.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum InboxFilter {
    #[default]
    All,
    NeedsYou,
    Failed,
    Done,
}

impl InboxFilter {
    pub const fn next(self) -> Self {
        match self {
            Self::All => Self::NeedsYou,
            Self::NeedsYou => Self::Failed,
            Self::Failed => Self::Done,
            Self::Done => Self::All,
        }
    }

    pub const fn all() -> &'static [Self] {
        &[Self::All, Self::NeedsYou, Self::Failed, Self::Done]
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::NeedsYou => "needs you",
            Self::Failed => "failed",
            Self::Done => "done",
        }
    }

    pub fn matches(self, outcome: &HookOutcome) -> bool {
        let st = outcome_status(outcome);
        match self {
            Self::All => true,
            Self::NeedsYou => st == Status::NeedsYou,
            Self::Failed => st == Status::Failed,
            Self::Done => st == Status::Done,
        }
    }
}

/// Actions emitted by [`InboxViewState::handle_key`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InboxAction {
    None,
    FocusPane {
        session: String,
        window_id: String,
        pane_id: String,
    },
    DismissOutcome(String),
    InspectHook {
        pane_id: String,
    },
    Back,
    Refresh,
}

/// State for the Attention Inbox view.
#[derive(Debug, Clone)]
pub struct InboxViewState {
    pub outcomes: Vec<HookOutcome>,
    pub selected: usize,
    pub filter: InboxFilter,
    pub list_state: ListState,
    /// Optional fixed clock (ms since epoch) used for deterministic relative-age rendering in tests.
    pub now_ms: Option<i64>,
}

impl Default for InboxViewState {
    fn default() -> Self {
        let mut list_state = ListState::default();
        list_state.select(Some(0));
        Self {
            outcomes: Vec::new(),
            selected: 0,
            filter: InboxFilter::All,
            list_state,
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

    pub fn set_outcomes(&mut self, outcomes: Vec<HookOutcome>) {
        self.outcomes = outcomes;
        self.clamp_selection();
    }

    pub fn filtered_indices(&self) -> Vec<usize> {
        self.outcomes
            .iter()
            .enumerate()
            .filter(|(_, o)| self.filter.matches(o))
            .map(|(i, _)| i)
            .collect()
    }

    pub fn clamp_selection(&mut self) {
        let len = self.filtered_indices().len();
        if len == 0 {
            self.selected = 0;
            self.list_state.select(None);
            return;
        }
        if self.selected >= len {
            self.selected = len - 1;
        }
        self.list_state.select(Some(self.selected));
    }

    fn selected_outcome(&self) -> Option<&HookOutcome> {
        let indices = self.filtered_indices();
        indices
            .get(self.selected)
            .and_then(|&idx| self.outcomes.get(idx))
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> InboxAction {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        match key.code {
            KeyCode::Char('r') if ctrl => InboxAction::Refresh,
            KeyCode::Esc | KeyCode::Char('q') => InboxAction::Back,
            KeyCode::Char('j') | KeyCode::Down => {
                self.move_selection(1);
                InboxAction::None
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.move_selection(-1);
                InboxAction::None
            }
            KeyCode::Char('g') | KeyCode::Home => {
                self.selected = 0;
                self.clamp_selection();
                InboxAction::None
            }
            KeyCode::Char('G') | KeyCode::End => {
                let len = self.filtered_indices().len();
                if len > 0 {
                    self.selected = len - 1;
                }
                self.clamp_selection();
                InboxAction::None
            }
            KeyCode::Char('f') => {
                self.filter = self.filter.next();
                self.clamp_selection();
                InboxAction::None
            }
            KeyCode::Enter => match self.selected_outcome() {
                Some(o) => InboxAction::FocusPane {
                    session: o.session.clone(),
                    window_id: String::new(),
                    pane_id: o.pane.clone(),
                },
                None => InboxAction::None,
            },
            KeyCode::Char('d') | KeyCode::Char('x') => match self.selected_outcome() {
                Some(o) => InboxAction::DismissOutcome(outcome_key(o)),
                None => InboxAction::None,
            },
            KeyCode::Char('o') | KeyCode::Char(' ') => match self.selected_outcome() {
                Some(o) => InboxAction::InspectHook {
                    pane_id: o.pane.clone(),
                },
                None => InboxAction::None,
            },
            _ => InboxAction::None,
        }
    }

    fn move_selection(&mut self, delta: isize) {
        let len = self.filtered_indices().len();
        if len == 0 {
            self.selected = 0;
            self.list_state.select(None);
            return;
        }
        self.selected = (self.selected as isize + delta).clamp(0, (len - 1) as isize) as usize;
        self.list_state.select(Some(self.selected));
    }

    pub fn render(&mut self, frame: &mut Frame, area: Rect) {
        if area.width == 0 || area.height == 0 {
            return;
        }
        if area.height < 4 {
            frame.render_widget(
                Paragraph::new(Span::styled(" Inbox", theme::accent())).style(theme::header_bar()),
                area,
            );
            return;
        }

        self.clamp_selection();

        let show_rule = area.height >= 8;
        let constraints = if show_rule {
            vec![
                Constraint::Length(1),
                Constraint::Length(1),
                Constraint::Fill(1),
                Constraint::Length(1),
            ]
        } else {
            vec![
                Constraint::Length(1),
                Constraint::Fill(1),
                Constraint::Length(1),
            ]
        };

        let chunks = Layout::vertical(constraints).split(area);
        let header_area = chunks[0];
        let (body_area, hints_area) = if show_rule {
            chrome::render_rule(frame, chunks[1]);
            (chunks[2], chunks[3])
        } else {
            (chunks[1], chunks[2])
        };

        self.render_header(frame, header_area);
        self.render_body(frame, body_area);
        chrome::render_hints_bar(
            frame,
            hints_area,
            &[
                ("Enter", "focus"),
                ("o/Space", "inspect"),
                ("d", "dismiss"),
                ("f", "filter"),
                ("Esc/q", "back"),
            ],
        );
    }

    fn render_header(&self, frame: &mut Frame, area: Rect) {
        let count = self.filtered_indices().len();
        let left = vec![
            Span::styled(" Inbox", theme::accent()),
            Span::styled(format!("  {count}"), theme::subtext()),
        ];

        let mut right = Vec::new();
        for (i, filter) in InboxFilter::all().iter().enumerate() {
            if i > 0 {
                right.push(Span::raw(" "));
            }
            if *filter == self.filter {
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

    fn render_body(&mut self, frame: &mut Frame, area: Rect) {
        let indices = self.filtered_indices();
        if indices.is_empty() {
            let msg = if self.filter == InboxFilter::All {
                "  Inbox is clear — no agent notifications or outcomes."
            } else {
                "  No inbox items match this filter."
            };
            frame.render_widget(Paragraph::new(Span::styled(msg, theme::muted())), area);
            return;
        }

        let now_ms = self.now_ms.unwrap_or_else(current_time_ms);
        let items: Vec<ListItem<'static>> = indices
            .into_iter()
            .map(|idx| render_outcome_item(&self.outcomes[idx], now_ms))
            .collect();

        let list = List::new(items).highlight_style(theme::selected_row());
        frame.render_stateful_widget(list, area, &mut self.list_state);
    }
}

pub fn outcome_status(outcome: &HookOutcome) -> Status {
    match outcome.outcome.trim().to_ascii_lowercase().as_str() {
        "needs_you" | "blocked" => Status::NeedsYou,
        "failed" | "error" => Status::Failed,
        _ => Status::Done,
    }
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

fn render_outcome_item(o: &HookOutcome, now_ms: i64) -> ListItem<'static> {
    let status = outcome_status(o);
    let icon = theme::status_glyph(status);
    let color = theme::status_color(status);

    let agent = {
        let app = o.display_app();
        if app.is_empty() { "agent" } else { app }
    };

    let target = if o.pane.is_empty() {
        o.session.clone()
    } else {
        format!("{}:{}", o.session, o.pane)
    };

    let summary = if !o.text.trim().is_empty() {
        o.text.trim()
    } else if !o.title.trim().is_empty() {
        o.title.trim()
    } else {
        theme::status_label(status)
    };

    let age = format_relative_age(now_ms, o.ts_ms.0);

    let mut spans = vec![
        Span::raw(" "),
        Span::styled(
            icon,
            Style::default().fg(color).add_modifier(Modifier::BOLD),
        ),
        Span::raw(" "),
        Span::styled(
            format!("{agent:<10}"),
            Style::default()
                .fg(theme::LAVENDER)
                .add_modifier(Modifier::BOLD),
        ),
        Span::raw(" "),
        Span::styled(target, Style::default().fg(theme::TEAL)),
        Span::styled("  ", theme::muted()),
        Span::styled(summary.to_owned(), theme::text()),
    ];

    if !age.is_empty() {
        spans.push(Span::styled(format!("  {age}"), theme::muted()));
    }

    ListItem::new(Line::from(spans))
}

fn current_time_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn format_relative_age(now_ms: i64, ts_ms: i64) -> String {
    if ts_ms <= 0 || now_ms <= 0 {
        return String::new();
    }
    let secs = (now_ms.saturating_sub(ts_ms) / 1000).max(0);
    if secs < 60 {
        format!("{secs}s")
    } else if secs < 3600 {
        format!("{}m", secs / 60)
    } else if secs < 86_400 {
        format!("{}h", secs / 3600)
    } else {
        format!("{}d", secs / 86_400)
    }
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
    fn inbox_navigation_and_actions() {
        let mut state = InboxViewState::new(sample_outcomes());
        assert_eq!(state.selected, 0);

        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            InboxAction::FocusPane {
                session: "spaces".into(),
                window_id: String::new(),
                pane_id: "%1".into(),
            }
        );

        assert_eq!(
            state.handle_key(key(KeyCode::Char('o'))),
            InboxAction::InspectHook {
                pane_id: "%1".into(),
            }
        );

        assert_eq!(state.handle_key(key(KeyCode::Char('j'))), InboxAction::None);
        assert_eq!(state.selected, 1);

        assert_eq!(
            state.handle_key(key(KeyCode::Char(' '))),
            InboxAction::InspectHook {
                pane_id: "%2".into(),
            }
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Char('d'))),
            InboxAction::DismissOutcome("sess-2".into())
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Char('x'))),
            InboxAction::DismissOutcome("sess-2".into())
        );
        assert_eq!(state.handle_key(key(KeyCode::Esc)), InboxAction::Back);
        assert_eq!(state.handle_key(key(KeyCode::Char('q'))), InboxAction::Back);
    }

    #[test]
    fn inbox_filter_cycling() {
        let mut state = InboxViewState::new(sample_outcomes());
        assert_eq!(state.filtered_indices(), vec![0, 1, 2]);

        state.handle_key(key(KeyCode::Char('f')));
        assert_eq!(state.filter, InboxFilter::NeedsYou);
        assert_eq!(state.filtered_indices(), vec![0]);

        state.handle_key(key(KeyCode::Char('f')));
        assert_eq!(state.filter, InboxFilter::Failed);
        assert_eq!(state.filtered_indices(), vec![1]);

        state.handle_key(key(KeyCode::Char('f')));
        assert_eq!(state.filter, InboxFilter::Done);
        assert_eq!(state.filtered_indices(), vec![2]);

        state.handle_key(key(KeyCode::Char('f')));
        assert_eq!(state.filter, InboxFilter::All);
        assert_eq!(state.filtered_indices(), vec![0, 1, 2]);
    }

    #[test]
    fn inbox_renders_items_and_empty_state() {
        let mut state = InboxViewState::new(sample_outcomes());
        state.now_ms = Some(1_700_000_180_000);

        let mut term = Terminal::new(TestBackend::new(90, 14)).unwrap();
        term.draw(|f| state.render(f, f.area())).unwrap();
        let text = buffer_text(&term);
        assert!(text.contains("Inbox"));
        assert!(text.contains("Claude"));
        assert!(text.contains("spaces:%1"));
        assert!(text.contains("Approve shell command"));
        assert!(text.contains("3m"));

        // Empty state
        let mut empty = InboxViewState::default();
        let mut small = Terminal::new(TestBackend::new(40, 12)).unwrap();
        small.draw(|f| empty.render(f, f.area())).unwrap();
        let empty_text = buffer_text(&small);
        assert!(empty_text.contains("Inbox is clear"));
    }
}
