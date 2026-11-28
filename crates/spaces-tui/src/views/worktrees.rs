use crossterm::event::{KeyCode, KeyEvent};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{List, ListItem, ListState, Paragraph};
use spaces_types::{WorktreeContext, WorktreeEntry};

use crate::theme;
use crate::widgets::{chrome, git_badges};

#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorktreesAction {
    None,
    OpenOrCreateSpace { path: String, name: String },
    CreateWorktree,
    ConfirmRemove(WorktreeEntry),
    Prune { remove_orphaned_merged: bool },
    Refresh,
    Back,
}

#[derive(Debug, Clone, Default)]
pub struct WorktreesViewState {
    pub context: Option<WorktreeContext>,
    pub selected: usize,
    pub list_state: ListState,
    pub loading: bool,
    pub status_message: Option<String>,
}

impl WorktreesViewState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_context(&mut self, context: WorktreeContext) {
        self.context = Some(context);
        self.loading = false;
        self.clamp_selection();
    }

    pub fn worktrees(&self) -> &[WorktreeEntry] {
        self.context
            .as_ref()
            .map(|ctx| ctx.worktrees.as_slice())
            .unwrap_or(&[])
    }

    pub fn selected_worktree(&self) -> Option<&WorktreeEntry> {
        self.worktrees().get(self.selected)
    }

    pub fn clamp_selection(&mut self) {
        let len = self.worktrees().len();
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
        let len = self.worktrees().len();
        if len == 0 {
            self.selected = 0;
            self.list_state.select(None);
            return;
        }
        let next = (self.selected as isize + delta).clamp(0, len as isize - 1) as usize;
        self.selected = next;
        self.list_state.select(Some(next));
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> WorktreesAction {
        match key.code {
            KeyCode::Char('j') | KeyCode::Down => {
                self.move_selection(1);
                WorktreesAction::None
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.move_selection(-1);
                WorktreesAction::None
            }
            KeyCode::Enter => {
                let Some(wt) = self.selected_worktree() else {
                    return WorktreesAction::None;
                };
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
            KeyCode::Char('n') => WorktreesAction::CreateWorktree,
            KeyCode::Char('d') | KeyCode::Char('x') => {
                let Some(wt) = self.selected_worktree().cloned() else {
                    return WorktreesAction::None;
                };
                if wt.is_main {
                    self.status_message = Some("Cannot remove the main worktree.".to_owned());
                    WorktreesAction::None
                } else {
                    self.status_message = None;
                    WorktreesAction::ConfirmRemove(wt)
                }
            }
            KeyCode::Char('p') => WorktreesAction::Prune {
                remove_orphaned_merged: false,
            },
            KeyCode::Char('P') => WorktreesAction::Prune {
                remove_orphaned_merged: true,
            },
            KeyCode::Char('r') => WorktreesAction::Refresh,
            KeyCode::Esc | KeyCode::Char('q') => WorktreesAction::Back,
            _ => WorktreesAction::None,
        }
    }

    pub fn render(&mut self, frame: &mut Frame, area: Rect) {
        render_worktrees(frame, area, self);
    }
}

pub fn render_worktrees(frame: &mut Frame, area: Rect, state: &mut WorktreesViewState) {
    state.clamp_selection();

    let has_status = state.status_message.is_some();
    let [
        header_area,
        repo_area,
        top_rule,
        body_area,
        status_area,
        bottom_rule,
        hints_area,
    ] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Fill(1),
        Constraint::Length(u16::from(has_status)),
        Constraint::Length(1),
        Constraint::Length(1),
    ])
    .areas(area);

    let wt_count = state.worktrees().len();
    let repo_name = state
        .context
        .as_ref()
        .map(|c| c.repo_name.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("repository");

    chrome::render_header_bar(
        frame,
        header_area,
        vec![
            Span::styled(" Worktrees ", theme::accent()),
            Span::styled(format!("({wt_count})"), theme::muted()),
        ],
        vec![Span::styled(format!(" {repo_name} "), theme::subtext())],
    );

    if let Some(ctx) = &state.context
        && ctx.in_repo
    {
        let mut info = vec![Span::raw(" ")];
        if !ctx.main_repo_root.is_empty() {
            info.push(Span::styled(ctx.main_repo_root.clone(), theme::subtext()));
        }
        if !ctx.default_base.is_empty() {
            info.push(Span::styled(" · base ", theme::muted()));
            info.push(Span::styled(
                ctx.default_base.clone(),
                Style::default().fg(theme::TEAL),
            ));
        }
        if !ctx.current_branch.is_empty() {
            info.push(Span::styled(" · head ", theme::muted()));
            info.push(Span::styled(
                ctx.current_branch.clone(),
                Style::default().fg(theme::LAVENDER),
            ));
        }
        frame.render_widget(Paragraph::new(Line::from(info)), repo_area);
    } else {
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                " Not inside a git repository",
                theme::muted(),
            ))),
            repo_area,
        );
    }

    chrome::render_rule(frame, top_rule);

    if state.loading && state.context.is_none() {
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                " Loading worktrees…",
                theme::muted(),
            ))),
            body_area,
        );
    } else if state.worktrees().is_empty() {
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                " No worktrees discovered. Press 'n' to create one or 'r' to refresh.",
                theme::muted(),
            ))),
            body_area,
        );
    } else {
        let items: Vec<ListItem<'static>> =
            state.worktrees().iter().map(build_worktree_item).collect();
        let list = List::new(items).highlight_style(theme::selected_row());
        frame.render_stateful_widget(list, body_area, &mut state.list_state);
    }

    if let Some(msg) = &state.status_message {
        chrome::render_toast(frame, status_area, msg);
    }

    chrome::render_rule(frame, bottom_rule);

    chrome::render_hints_bar(
        frame,
        hints_area,
        &[
            ("j/k", "move"),
            ("Enter", "open space"),
            ("n", "new"),
            ("d/x", "remove"),
            ("p", "prune"),
            ("r", "refresh"),
            ("Esc/q", "back"),
        ],
    );
}

fn build_worktree_item(wt: &WorktreeEntry) -> ListItem<'static> {
    let branch_label = if !wt.branch.trim().is_empty() {
        wt.branch.trim().to_owned()
    } else if wt.is_detached {
        let short_sha: String = wt.head_sha.chars().take(7).collect();
        if short_sha.is_empty() {
            "(detached)".to_owned()
        } else {
            format!("(detached {short_sha})")
        }
    } else {
        wt.name.clone()
    };

    let mut line1 = vec![
        Span::raw(" "),
        Span::styled(
            branch_label,
            Style::default()
                .fg(theme::TEXT)
                .add_modifier(Modifier::BOLD),
        ),
    ];

    if wt.is_main {
        line1.push(Span::styled(
            " [main]",
            Style::default()
                .fg(theme::LAVENDER)
                .add_modifier(Modifier::BOLD),
        ));
    }
    if wt.is_current {
        line1.push(Span::styled(
            " [current]",
            Style::default().fg(theme::GREEN),
        ));
    }
    if wt.managed {
        line1.push(Span::styled(" [managed]", Style::default().fg(theme::TEAL)));
    }
    if wt.is_dirty {
        line1.push(Span::styled(" [dirty]", Style::default().fg(theme::YELLOW)));
    }
    if wt.is_locked {
        line1.push(Span::styled(" [locked]", Style::default().fg(theme::MAUVE)));
    }
    if wt.is_prunable {
        line1.push(Span::styled(" [prunable]", Style::default().fg(theme::RED)));
    }

    if let Some(git) = &wt.git {
        let badges = git_badges::git_badge_spans(git);
        if !badges.is_empty() {
            line1.push(Span::raw("  "));
            line1.extend(badges);
        }
    }

    if !wt.open_spaces.is_empty() {
        let n = wt.open_spaces.len();
        let label = if n == 1 {
            "1 space".to_owned()
        } else {
            format!("{n} spaces")
        };
        line1.push(Span::styled(
            format!("  {label}"),
            Style::default().fg(theme::BLUE),
        ));
    }
    if wt.unmerged_commits > 0 {
        line1.push(Span::styled(
            format!("  ↑{} unmerged", wt.unmerged_commits),
            Style::default().fg(theme::YELLOW),
        ));
    }

    let line2 = Line::from(vec![
        Span::raw("   "),
        Span::styled(wt.path.clone(), theme::subtext()),
    ]);

    ListItem::new(vec![Line::from(line1), line2])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossterm::event::KeyModifiers;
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
                    branch: "main".into(),
                    is_main: true,
                    is_current: true,
                    open_spaces: vec!["spaces".into()],
                    ..WorktreeEntry::default()
                },
                WorktreeEntry {
                    path: "/home/dev/spaces-wt-feat".into(),
                    name: "feat-tui".into(),
                    branch: "feat/tui".into(),
                    managed: true,
                    is_dirty: true,
                    unmerged_commits: 3,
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

        // Main worktree is index 0: d/x must not emit ConfirmRemove
        assert_eq!(
            state.handle_key(key(KeyCode::Char('d'))),
            WorktreesAction::None
        );
        assert!(state.status_message.is_some());

        // Move to feature worktree (index 1)
        state.handle_key(key(KeyCode::Char('j')));
        assert_eq!(state.selected, 1);

        assert_eq!(
            state.handle_key(key(KeyCode::Enter)),
            WorktreesAction::OpenOrCreateSpace {
                path: "/home/dev/spaces-wt-feat".into(),
                name: "feat-tui".into(),
            }
        );

        let remove = state.handle_key(key(KeyCode::Char('x')));
        assert_eq!(
            remove,
            WorktreesAction::ConfirmRemove(sample_context().worktrees[1].clone())
        );
        assert!(state.status_message.is_none());

        assert_eq!(
            state.handle_key(key(KeyCode::Char('n'))),
            WorktreesAction::CreateWorktree
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Char('p'))),
            WorktreesAction::Prune {
                remove_orphaned_merged: false,
            }
        );
        assert_eq!(
            state.handle_key(key(KeyCode::Char('r'))),
            WorktreesAction::Refresh
        );
        assert_eq!(state.handle_key(key(KeyCode::Esc)), WorktreesAction::Back);
    }

    #[test]
    fn renders_worktrees_badges_and_header_on_test_backend() {
        let mut state = WorktreesViewState::new();
        state.set_context(sample_context());
        state.status_message = Some("Cannot remove the main worktree.".into());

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
        assert!(text.contains("Worktrees (2)"));
        assert!(text.contains("[main]"));
        assert!(text.contains("[managed]"));
        assert!(text.contains("[dirty]"));
        assert!(text.contains("2 spaces"));
        assert!(text.contains("↑3 unmerged"));
        assert!(text.contains("Cannot remove the main worktree."));
    }
}
