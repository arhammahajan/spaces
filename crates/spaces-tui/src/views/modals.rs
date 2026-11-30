use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Clear, Paragraph, Wrap};
use spaces_types::{HookDetail, WorktreeNameSuggestion};

use crate::theme;
use crate::widgets::chrome;

/// Target entity for [`ModalState::Rename`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RenameTarget {
    Space(String),
    Window { window_id: String, current: String },
}

/// Active modal dialog state covering all 7 modals (NewSpace / NewTab, Rename,
/// ConfirmKill, ConfirmRemoveWorktree, HookDetail, and Help).
#[derive(Debug, Clone, PartialEq)]
#[allow(clippy::large_enum_variant)]
pub enum ModalState {
    NewSpace {
        name: String,
        cwd: String,
        use_worktree: bool,
        worktree_branch: String,
        worktree_base: String,
        seed: u32,
        for_tab: bool,
        target_session: String,
        focus_field: usize,
        suggestion: Option<WorktreeNameSuggestion>,
    },
    Rename {
        target: RenameTarget,
        value: String,
        standalone_bar: bool,
    },
    ConfirmKill {
        space_name: String,
        worktree_path: Option<String>,
        remove_worktree: bool,
    },
    ConfirmRemoveWorktree {
        path: String,
        branch: String,
        is_dirty: bool,
        unmerged_commits: u32,
        force: bool,
        delete_branch: bool,
    },
    HookDetail {
        pane_id: String,
        detail: Option<HookDetail>,
        loading: bool,
        scroll: u16,
    },
    Help {
        context: &'static str,
        bindings: Vec<(&'static str, &'static str)>,
        scroll: u16,
    },
}

/// Actions emitted by [`ModalState::handle_key`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModalAction {
    None,
    Close,
    CreateSpace {
        name: String,
        cwd: String,
    },
    CreateSpaceWithWorktree {
        name: String,
        cwd: String,
        branch: String,
        base: String,
        seed: u32,
    },
    CreateTab {
        session: String,
        name: String,
        cwd: String,
        use_worktree: bool,
        branch: String,
        base: String,
    },
    RequestWorktreeSuggestion {
        cwd: String,
        seed: u32,
    },
    RenameSpace {
        old_name: String,
        new_name: String,
    },
    RenameWindow {
        window_id: String,
        new_name: String,
    },
    KillSpace {
        name: String,
        remove_worktree_path: Option<String>,
    },
    RemoveWorktree {
        path: String,
        force: bool,
        delete_branch: bool,
    },
}

impl ModalState {
    pub fn handle_key(&mut self, key: KeyEvent) -> ModalAction {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        match self {
            Self::NewSpace {
                name,
                cwd,
                use_worktree,
                worktree_branch,
                worktree_base,
                seed,
                for_tab,
                target_session,
                focus_field,
                suggestion,
            } => handle_new_space_key(
                key,
                ctrl,
                name,
                cwd,
                use_worktree,
                worktree_branch,
                worktree_base,
                seed,
                *for_tab,
                target_session,
                focus_field,
                suggestion,
            ),
            Self::Rename { target, value, .. } => match key.code {
                KeyCode::Esc => ModalAction::Close,
                KeyCode::Enter => {
                    let trimmed = value.trim().to_owned();
                    if trimmed.is_empty() {
                        return ModalAction::None;
                    }
                    match target {
                        RenameTarget::Space(old_name) => ModalAction::RenameSpace {
                            old_name: old_name.clone(),
                            new_name: trimmed,
                        },
                        RenameTarget::Window { window_id, .. } => ModalAction::RenameWindow {
                            window_id: window_id.clone(),
                            new_name: trimmed,
                        },
                    }
                }
                _ => {
                    edit_string_field(value, key, ctrl);
                    ModalAction::None
                }
            },
            Self::ConfirmKill {
                space_name,
                worktree_path,
                remove_worktree,
            } => match key.code {
                KeyCode::Esc | KeyCode::Char('n') | KeyCode::Char('N') => ModalAction::Close,
                KeyCode::Char('w') | KeyCode::Char(' ') => {
                    if worktree_path.is_some() {
                        *remove_worktree = !*remove_worktree;
                    }
                    ModalAction::None
                }
                KeyCode::Enter | KeyCode::Char('y') | KeyCode::Char('Y') => {
                    ModalAction::KillSpace {
                        name: space_name.clone(),
                        remove_worktree_path: if *remove_worktree {
                            worktree_path.clone()
                        } else {
                            None
                        },
                    }
                }
                _ => ModalAction::None,
            },
            Self::ConfirmRemoveWorktree {
                path,
                force,
                delete_branch,
                ..
            } => match key.code {
                KeyCode::Esc | KeyCode::Char('n') | KeyCode::Char('N') => ModalAction::Close,
                KeyCode::Char('f') | KeyCode::Char('F') => {
                    *force = !*force;
                    ModalAction::None
                }
                KeyCode::Char('b') | KeyCode::Char('B') => {
                    *delete_branch = !*delete_branch;
                    ModalAction::None
                }
                KeyCode::Enter | KeyCode::Char('y') | KeyCode::Char('Y') => {
                    ModalAction::RemoveWorktree {
                        path: path.clone(),
                        force: *force,
                        delete_branch: *delete_branch,
                    }
                }
                _ => ModalAction::None,
            },
            Self::HookDetail { scroll, .. } => match key.code {
                KeyCode::Esc | KeyCode::Char('q') | KeyCode::Char('H') => ModalAction::Close,
                KeyCode::Char('j') | KeyCode::Down => {
                    *scroll = scroll.saturating_add(1);
                    ModalAction::None
                }
                KeyCode::Char('k') | KeyCode::Up => {
                    *scroll = scroll.saturating_sub(1);
                    ModalAction::None
                }
                KeyCode::PageDown => {
                    *scroll = scroll.saturating_add(10);
                    ModalAction::None
                }
                KeyCode::PageUp => {
                    *scroll = scroll.saturating_sub(10);
                    ModalAction::None
                }
                KeyCode::Char('g') | KeyCode::Home => {
                    *scroll = 0;
                    ModalAction::None
                }
                _ => ModalAction::None,
            },
            Self::Help { scroll, .. } => match key.code {
                KeyCode::Esc | KeyCode::Char('q') | KeyCode::Char('?') => ModalAction::Close,
                KeyCode::Char('j') | KeyCode::Down => {
                    *scroll = scroll.saturating_add(1);
                    ModalAction::None
                }
                KeyCode::Char('k') | KeyCode::Up => {
                    *scroll = scroll.saturating_sub(1);
                    ModalAction::None
                }
                KeyCode::PageDown => {
                    *scroll = scroll.saturating_add(10);
                    ModalAction::None
                }
                KeyCode::PageUp => {
                    *scroll = scroll.saturating_sub(10);
                    ModalAction::None
                }
                KeyCode::Char('g') | KeyCode::Home => {
                    *scroll = 0;
                    ModalAction::None
                }
                _ => ModalAction::None,
            },
        }
    }

    pub fn render(&self, frame: &mut Frame, area: Rect) {
        if area.width == 0 || area.height == 0 {
            return;
        }
        match self {
            Self::NewSpace {
                name,
                cwd,
                use_worktree,
                worktree_branch,
                worktree_base,
                for_tab,
                target_session,
                focus_field,
                suggestion,
                ..
            } => render_new_space(
                frame,
                area,
                name,
                cwd,
                *use_worktree,
                worktree_branch,
                worktree_base,
                *for_tab,
                target_session,
                *focus_field,
                suggestion.as_ref(),
            ),
            Self::Rename {
                target,
                value,
                standalone_bar,
            } => {
                if *standalone_bar && area.height <= 3 {
                    render_rename_bottom_bar(frame, area, target, value);
                } else {
                    render_rename_modal(frame, area, target, value);
                }
            }
            Self::ConfirmKill {
                space_name,
                worktree_path,
                remove_worktree,
            } => render_confirm_kill(
                frame,
                area,
                space_name,
                worktree_path.as_deref(),
                *remove_worktree,
            ),
            Self::ConfirmRemoveWorktree {
                path,
                branch,
                is_dirty,
                unmerged_commits,
                force,
                delete_branch,
            } => render_confirm_remove_worktree(
                frame,
                area,
                path,
                branch,
                *is_dirty,
                *unmerged_commits,
                *force,
                *delete_branch,
            ),
            Self::HookDetail {
                pane_id,
                detail,
                loading,
                scroll,
            } => render_hook_detail(frame, area, pane_id, detail.as_ref(), *loading, *scroll),
            Self::Help {
                context,
                bindings,
                scroll,
            } => render_help(frame, area, context, bindings, *scroll),
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_new_space_key(
    key: KeyEvent,
    ctrl: bool,
    name: &mut String,
    cwd: &mut String,
    use_worktree: &mut bool,
    worktree_branch: &mut String,
    worktree_base: &mut String,
    seed: &mut u32,
    for_tab: bool,
    target_session: &str,
    focus_field: &mut usize,
    suggestion: &Option<WorktreeNameSuggestion>,
) -> ModalAction {
    let field_count = if *use_worktree { 4 } else { 2 };
    match key.code {
        KeyCode::Esc => ModalAction::Close,
        KeyCode::Char('w') if ctrl => {
            *use_worktree = !*use_worktree;
            if !*use_worktree && *focus_field >= 2 {
                *focus_field = 1;
            }
            ModalAction::None
        }
        KeyCode::Char('g') if ctrl => {
            *seed = seed.wrapping_add(1);
            ModalAction::RequestWorktreeSuggestion {
                cwd: cwd.clone(),
                seed: *seed,
            }
        }
        KeyCode::Tab | KeyCode::Down => {
            *focus_field = (*focus_field + 1) % field_count;
            ModalAction::None
        }
        KeyCode::BackTab | KeyCode::Up => {
            *focus_field = (*focus_field + field_count - 1) % field_count;
            ModalAction::None
        }
        KeyCode::Enter => {
            let trimmed_name = name.trim().to_owned();
            let trimmed_cwd = cwd.trim().to_owned();
            let effective_branch = if !worktree_branch.trim().is_empty() {
                worktree_branch.trim().to_owned()
            } else {
                suggestion
                    .as_ref()
                    .map(|s| s.branch.clone())
                    .unwrap_or_default()
            };
            let trimmed_base = worktree_base.trim().to_owned();

            if for_tab {
                ModalAction::CreateTab {
                    session: target_session.to_owned(),
                    name: trimmed_name,
                    cwd: trimmed_cwd,
                    use_worktree: *use_worktree,
                    branch: effective_branch,
                    base: trimmed_base,
                }
            } else if *use_worktree {
                ModalAction::CreateSpaceWithWorktree {
                    name: trimmed_name,
                    cwd: trimmed_cwd,
                    branch: effective_branch,
                    base: trimmed_base,
                    seed: *seed,
                }
            } else if trimmed_name.is_empty() {
                ModalAction::None
            } else {
                ModalAction::CreateSpace {
                    name: trimmed_name,
                    cwd: trimmed_cwd,
                }
            }
        }
        _ => {
            let target = match *focus_field {
                0 => name,
                1 => cwd,
                2 if *use_worktree => worktree_branch,
                3 if *use_worktree => worktree_base,
                _ => name,
            };
            edit_string_field(target, key, ctrl);
            ModalAction::None
        }
    }
}

fn edit_string_field(value: &mut String, key: KeyEvent, ctrl: bool) {
    match key.code {
        KeyCode::Backspace => {
            value.pop();
        }
        KeyCode::Char('u') if ctrl => {
            value.clear();
        }
        KeyCode::Char('w') if ctrl => {
            while value.ends_with(char::is_whitespace) {
                value.pop();
            }
            while let Some(c) = value.chars().last() {
                if c.is_whitespace() {
                    break;
                }
                value.pop();
            }
        }
        KeyCode::Char(c) if !ctrl && !key.modifiers.contains(KeyModifiers::ALT) => {
            value.push(c);
        }
        _ => {}
    }
}

#[allow(clippy::too_many_arguments)]
fn render_new_space(
    frame: &mut Frame,
    area: Rect,
    name: &str,
    cwd: &str,
    use_worktree: bool,
    worktree_branch: &str,
    worktree_base: &str,
    for_tab: bool,
    target_session: &str,
    focus_field: usize,
    suggestion: Option<&WorktreeNameSuggestion>,
) {
    let title = if for_tab {
        if target_session.is_empty() {
            "New tab".to_owned()
        } else {
            format!("New tab · {target_session}")
        }
    } else {
        "New space".to_owned()
    };

    let height = if use_worktree { 12 } else { 9 };
    let popup = chrome::centered_rect(64, height, area);
    let inner = chrome::render_modal_frame(frame, popup, &title, theme::LAVENDER);

    let field_line = |idx: usize, label: &str, val: &str, placeholder: &str| -> Line<'static> {
        let active = focus_field == idx;
        let lbl_style = if active {
            theme::accent()
        } else {
            theme::subtext()
        };
        let mut spans = vec![Span::styled(format!(" {label:<10} "), lbl_style)];
        if val.is_empty() {
            if active {
                spans.push(Span::styled("▏", theme::accent()));
                spans.push(Span::raw(" "));
            }
            spans.push(Span::styled(placeholder.to_owned(), theme::muted()));
        } else {
            spans.push(Span::styled(val.to_owned(), theme::text()));
            if active {
                spans.push(Span::styled("▏", theme::accent()));
            }
        }
        Line::from(spans)
    };

    let mut lines = vec![
        field_line(
            0,
            if for_tab { "Tab name" } else { "Name" },
            name,
            "(optional with worktree)",
        ),
        field_line(1, "Folder", cwd, "(current directory)"),
        Line::from(vec![
            Span::styled(" Worktree   ", theme::subtext()),
            Span::styled(
                if use_worktree {
                    "[x] enabled"
                } else {
                    "[ ] off"
                },
                if use_worktree {
                    theme::active_pill()
                } else {
                    theme::muted()
                },
            ),
            Span::styled("  (Ctrl-w)", theme::muted()),
        ]),
    ];

    if use_worktree {
        let branch_placeholder = suggestion
            .map(|s| format!("auto: {}", s.branch))
            .unwrap_or_else(|| "(auto-generated)".to_owned());
        lines.push(field_line(
            2,
            "Branch",
            worktree_branch,
            &branch_placeholder,
        ));
        lines.push(field_line(3, "Base", worktree_base, "main"));
    }

    lines.push(Line::raw(""));
    let hint = if use_worktree {
        " Tab field · Ctrl-w worktree · Ctrl-g suggest · Enter create · Esc cancel"
    } else {
        " Tab field · Ctrl-w worktree · Enter create · Esc cancel"
    };
    lines.push(Line::from(Span::styled(hint, theme::muted())));

    frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), inner);
}

fn render_rename_bottom_bar(frame: &mut Frame, area: Rect, target: &RenameTarget, value: &str) {
    let bar_area = Rect::new(
        area.x,
        area.y + area.height.saturating_sub(1),
        area.width,
        1,
    );
    frame.render_widget(Clear, bar_area);

    let label = match target {
        RenameTarget::Space(_) => " Rename space: ",
        RenameTarget::Window { .. } => " Rename tab: ",
    };

    let left = vec![
        Span::styled(label, theme::accent()),
        Span::styled(value.to_owned(), theme::text()),
        Span::styled("▏", theme::accent()),
    ];
    let right = vec![Span::styled("Enter save · Esc cancel ", theme::muted())];
    chrome::render_header_bar(frame, bar_area, left, right);
}

fn render_rename_modal(frame: &mut Frame, area: Rect, target: &RenameTarget, value: &str) {
    let title = match target {
        RenameTarget::Space(_) => "Rename space",
        RenameTarget::Window { .. } => "Rename tab",
    };
    let popup = chrome::centered_rect(52, 7, area);
    let inner = chrome::render_modal_frame(frame, popup, title, theme::LAVENDER);

    let lines = vec![
        Line::from(vec![
            Span::styled(" Name: ", theme::subtext()),
            Span::styled(value.to_owned(), theme::text()),
            Span::styled("▏", theme::accent()),
        ]),
        Line::raw(""),
        Line::from(Span::styled(" Enter save · Esc cancel", theme::muted())),
    ];
    frame.render_widget(Paragraph::new(lines), inner);
}

fn render_confirm_kill(
    frame: &mut Frame,
    area: Rect,
    space_name: &str,
    worktree_path: Option<&str>,
    remove_worktree: bool,
) {
    let height = if worktree_path.is_some() { 9 } else { 7 };
    let popup = chrome::centered_rect(58, height, area);
    let inner = chrome::render_modal_frame(frame, popup, "Close space?", theme::RED);

    let mut lines = vec![Line::from(vec![
        Span::raw(" Close space "),
        Span::styled(space_name.to_owned(), theme::accent()),
        Span::raw("? All panes in it will stop."),
    ])];

    if let Some(wt_path) = worktree_path {
        let checkbox = if remove_worktree { "[x]" } else { "[ ]" };
        lines.push(Line::raw(""));
        lines.push(Line::from(vec![
            Span::styled(
                format!(" {checkbox} Also remove linked worktree "),
                Style::default().fg(theme::YELLOW),
            ),
            Span::styled(wt_path.to_owned(), theme::muted()),
            Span::styled(" (w)", theme::muted()),
        ]));
    }

    lines.push(Line::raw(""));
    let hint = if worktree_path.is_some() {
        " y/Enter confirm · w/Space toggle worktree · n/Esc cancel"
    } else {
        " y/Enter confirm · n/Esc cancel"
    };
    lines.push(Line::from(Span::styled(hint, theme::muted())));

    frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), inner);
}

#[allow(clippy::too_many_arguments)]
fn render_confirm_remove_worktree(
    frame: &mut Frame,
    area: Rect,
    path: &str,
    branch: &str,
    is_dirty: bool,
    unmerged_commits: u32,
    force: bool,
    delete_branch: bool,
) {
    let popup = chrome::centered_rect(64, 11, area);
    let inner = chrome::render_modal_frame(frame, popup, "Remove worktree?", theme::RED);

    let mut lines = vec![
        Line::from(vec![
            Span::styled(" Branch: ", theme::subtext()),
            Span::styled(branch.to_owned(), Style::default().fg(theme::TEAL)),
        ]),
        Line::from(vec![
            Span::styled(" Path:   ", theme::subtext()),
            Span::styled(path.to_owned(), theme::muted()),
        ]),
    ];

    if is_dirty {
        lines.push(Line::from(Span::styled(
            " ⚠ Worktree has uncommitted changes",
            Style::default().fg(theme::YELLOW),
        )));
    }
    if unmerged_commits > 0 {
        lines.push(Line::from(Span::styled(
            format!(" ⚠ {unmerged_commits} unmerged commit(s)"),
            Style::default().fg(theme::YELLOW),
        )));
    }

    let force_box = if force { "[x]" } else { "[ ]" };
    let branch_box = if delete_branch { "[x]" } else { "[ ]" };

    lines.push(Line::raw(""));
    lines.push(Line::from(Span::styled(
        format!(" {force_box} Force remove dirty worktree (f)"),
        theme::text(),
    )));
    lines.push(Line::from(Span::styled(
        format!(" {branch_box} Delete local branch {branch} (b)"),
        theme::text(),
    )));
    lines.push(Line::raw(""));
    lines.push(Line::from(Span::styled(
        " y/Enter remove · f force · b branch · n/Esc cancel",
        theme::muted(),
    )));

    frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), inner);
}

fn render_hook_detail(
    frame: &mut Frame,
    area: Rect,
    pane_id: &str,
    detail: Option<&HookDetail>,
    loading: bool,
    scroll: u16,
) {
    let title = if pane_id.is_empty() {
        "Hook detail".to_owned()
    } else {
        format!("Hook detail · {pane_id}")
    };
    let popup = chrome::centered_rect(76, area.height.saturating_sub(4).clamp(10, 28), area);
    let inner = chrome::render_modal_frame(frame, popup, &title, theme::LAVENDER);

    let [body_area, footer_area] =
        Layout::vertical([Constraint::Fill(1), Constraint::Length(1)]).areas(inner);

    let mut lines: Vec<Line<'static>> = Vec::new();
    if loading && detail.is_none() {
        lines.push(Line::from(Span::styled(
            " Loading hook detail…",
            theme::muted(),
        )));
    } else if let Some(d) = detail {
        let s = &d.summary;
        let agent = if !s.app.is_empty() {
            s.app.as_str()
        } else {
            s.agent.as_str()
        };
        lines.push(Line::from(vec![
            Span::styled(format!(" {agent}"), theme::accent()),
            Span::styled(" · ", theme::muted()),
            Span::styled(s.state.clone(), theme::text()),
            if !s.kind.is_empty() {
                Span::styled(format!(" · {}", s.kind), theme::subtext())
            } else {
                Span::raw("")
            },
        ]));
        if !s.model.is_empty() {
            lines.push(Line::from(vec![
                Span::styled(" model   ", theme::muted()),
                Span::styled(s.model.clone(), theme::text()),
            ]));
        }
        if !s.text.is_empty() {
            lines.push(Line::from(vec![
                Span::styled(" summary ", theme::muted()),
                Span::styled(s.text.clone(), theme::text()),
            ]));
        }
        if let Some(usage) = &s.usage
            && usage.has_data()
        {
            lines.push(Line::from(vec![
                Span::styled(" usage   ", theme::muted()),
                Span::styled(
                    format!(
                        "{} tok (in {} / out {} / reason {}) · ${:.4}",
                        usage.total_tokens(),
                        usage.input_tokens,
                        usage.output_tokens,
                        usage.reasoning_tokens,
                        usage.cost_usd
                    ),
                    Style::default().fg(theme::TEAL),
                ),
            ]));
        }

        if let Some(tool) = &d.tool {
            lines.push(Line::raw(""));
            lines.push(Line::from(Span::styled(
                format!(" tool · {}", tool.name),
                theme::accent(),
            )));
            if !tool.input.trim().is_empty() {
                for ln in tool.input.lines() {
                    lines.push(Line::from(Span::styled(format!("   {ln}"), theme::text())));
                }
            }
            if !tool.output.trim().is_empty() {
                lines.push(Line::from(Span::styled("   output:", theme::muted())));
                for ln in tool.output.lines() {
                    lines.push(Line::from(Span::styled(
                        format!("   {ln}"),
                        theme::subtext(),
                    )));
                }
            }
        }

        let all_children: Vec<_> = s.children.iter().chain(s.background_tasks.iter()).collect();
        if !all_children.is_empty() {
            lines.push(Line::raw(""));
            lines.push(Line::from(Span::styled(
                format!(" children / subagents ({})", all_children.len()),
                theme::accent(),
            )));
            for child in all_children {
                lines.push(Line::from(vec![
                    Span::styled("   · ", theme::muted()),
                    Span::styled(
                        child.effective_role().to_owned(),
                        Style::default()
                            .fg(theme::MAUVE)
                            .add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(format!(" [{}] ", child.state), theme::subtext()),
                    Span::styled(child.text.clone(), theme::text()),
                ]));
            }
        }
    } else {
        lines.push(Line::from(Span::styled(
            " No hook detail available for this pane.",
            theme::muted(),
        )));
    }

    frame.render_widget(
        Paragraph::new(lines)
            .wrap(Wrap { trim: false })
            .scroll((scroll, 0)),
        body_area,
    );
    frame.render_widget(
        Paragraph::new(Span::styled(
            " ↑↓/jk scroll · PgUp/PgDn page · Esc/H close",
            theme::muted(),
        )),
        footer_area,
    );
}

fn render_help(
    frame: &mut Frame,
    area: Rect,
    context: &str,
    bindings: &[(&str, &str)],
    scroll: u16,
) {
    let title = format!("{context} · Help");
    let popup = chrome::centered_rect(60, area.height.saturating_sub(4).clamp(8, 22), area);
    let inner = chrome::render_modal_frame(frame, popup, &title, theme::LAVENDER);

    let [body_area, footer_area] =
        Layout::vertical([Constraint::Fill(1), Constraint::Length(1)]).areas(inner);

    let lines: Vec<Line<'static>> = bindings
        .iter()
        .map(|(k, desc)| {
            Line::from(vec![
                Span::styled(format!("  {k:<14}"), theme::accent()),
                Span::styled((*desc).to_owned(), theme::subtext()),
            ])
        })
        .collect();

    frame.render_widget(
        Paragraph::new(lines)
            .wrap(Wrap { trim: false })
            .scroll((scroll, 0)),
        body_area,
    );
    frame.render_widget(
        Paragraph::new(Span::styled(" ↑↓ scroll · ? / Esc close", theme::muted())),
        footer_area,
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;
    use spaces_types::{HookChild, HookSummary, HookTool, HookUsage};

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    fn ctrl_key(c: char) -> KeyEvent {
        KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL)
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
    fn new_space_modal_worktree_toggle_seed_and_submit() {
        let mut modal = ModalState::NewSpace {
            name: String::new(),
            cwd: "/tmp/repo".into(),
            use_worktree: false,
            worktree_branch: String::new(),
            worktree_base: "main".into(),
            seed: 0,
            for_tab: false,
            target_session: String::new(),
            focus_field: 0,
            suggestion: Some(WorktreeNameSuggestion {
                branch: "feat/auto-1".into(),
                dir_name: "feat-auto-1".into(),
                source: "auto".into(),
                rule: "default".into(),
            }),
        };

        // Typing into name field
        for c in "my-space".chars() {
            assert_eq!(modal.handle_key(key(KeyCode::Char(c))), ModalAction::None);
        }
        // Toggle worktree on
        assert_eq!(modal.handle_key(ctrl_key('w')), ModalAction::None);
        // Bump seed
        assert_eq!(
            modal.handle_key(ctrl_key('g')),
            ModalAction::RequestWorktreeSuggestion {
                cwd: "/tmp/repo".into(),
                seed: 1,
            }
        );
        // Cycle focus through all 4 fields
        modal.handle_key(key(KeyCode::Tab));
        modal.handle_key(key(KeyCode::Tab));
        // Submit
        assert_eq!(
            modal.handle_key(key(KeyCode::Enter)),
            ModalAction::CreateSpaceWithWorktree {
                name: "my-space".into(),
                cwd: "/tmp/repo".into(),
                branch: "feat/auto-1".into(),
                base: "main".into(),
                seed: 1,
            }
        );

        let mut term = Terminal::new(TestBackend::new(80, 20)).unwrap();
        term.draw(|f| modal.render(f, f.area())).unwrap();
        let text = buffer_text(&term);
        assert!(text.contains("New space"));
        assert!(text.contains("my-space"));
        assert!(text.contains("feat/auto-1"));

        // Also verify NewTab submission
        let mut tab_modal = ModalState::NewSpace {
            name: "tests".into(),
            cwd: "/tmp/repo".into(),
            use_worktree: false,
            worktree_branch: String::new(),
            worktree_base: String::new(),
            seed: 0,
            for_tab: true,
            target_session: "spaces".into(),
            focus_field: 0,
            suggestion: None,
        };
        assert_eq!(
            tab_modal.handle_key(key(KeyCode::Enter)),
            ModalAction::CreateTab {
                session: "spaces".into(),
                name: "tests".into(),
                cwd: "/tmp/repo".into(),
                use_worktree: false,
                branch: String::new(),
                base: String::new(),
            }
        );
    }

    #[test]
    fn rename_standalone_bottom_bar_at_80x3_and_modal() {
        let mut modal = ModalState::Rename {
            target: RenameTarget::Space("old".into()),
            value: "new".into(),
            standalone_bar: true,
        };

        // 80x3 standalone bar render
        let mut bar_term = Terminal::new(TestBackend::new(80, 3)).unwrap();
        bar_term.draw(|f| modal.render(f, f.area())).unwrap();
        let bar_text = buffer_text(&bar_term);
        assert!(bar_text.contains("Rename space:"));
        assert!(bar_text.contains("new"));

        // Edit and submit
        modal.handle_key(key(KeyCode::Char('-')));
        modal.handle_key(key(KeyCode::Char('2')));
        assert_eq!(
            modal.handle_key(key(KeyCode::Enter)),
            ModalAction::RenameSpace {
                old_name: "old".into(),
                new_name: "new-2".into(),
            }
        );

        // Window rename
        let mut win_modal = ModalState::Rename {
            target: RenameTarget::Window {
                window_id: "@7".into(),
                current: "shell".into(),
            },
            value: "editor".into(),
            standalone_bar: false,
        };
        assert_eq!(
            win_modal.handle_key(key(KeyCode::Enter)),
            ModalAction::RenameWindow {
                window_id: "@7".into(),
                new_name: "editor".into(),
            }
        );
    }

    #[test]
    fn confirm_kill_and_remove_worktree_toggles() {
        let mut kill = ModalState::ConfirmKill {
            space_name: "demo".into(),
            worktree_path: Some("/tmp/wt-demo".into()),
            remove_worktree: false,
        };
        kill.handle_key(key(KeyCode::Char('w')));
        assert_eq!(
            kill.handle_key(key(KeyCode::Enter)),
            ModalAction::KillSpace {
                name: "demo".into(),
                remove_worktree_path: Some("/tmp/wt-demo".into()),
            }
        );

        let mut rm = ModalState::ConfirmRemoveWorktree {
            path: "/tmp/wt-demo".into(),
            branch: "feat/demo".into(),
            is_dirty: true,
            unmerged_commits: 2,
            force: false,
            delete_branch: false,
        };
        rm.handle_key(key(KeyCode::Char('f')));
        rm.handle_key(key(KeyCode::Char('b')));
        assert_eq!(
            rm.handle_key(key(KeyCode::Char('y'))),
            ModalAction::RemoveWorktree {
                path: "/tmp/wt-demo".into(),
                force: true,
                delete_branch: true,
            }
        );

        let mut term = Terminal::new(TestBackend::new(80, 18)).unwrap();
        term.draw(|f| rm.render(f, f.area())).unwrap();
        let text = buffer_text(&term);
        assert!(text.contains("Remove worktree?"));
        assert!(text.contains("uncommitted changes"));
        assert!(text.contains("2 unmerged commit(s)"));
    }

    #[test]
    fn hook_detail_and_help_render_and_scroll() {
        let mut hook_modal = ModalState::HookDetail {
            pane_id: "%5".into(),
            detail: Some(HookDetail {
                summary: HookSummary {
                    agent: "claude".into(),
                    app: "Claude".into(),
                    state: "working".into(),
                    model: "claude-opus".into(),
                    text: "Running cargo test".into(),
                    usage: Some(HookUsage {
                        input_tokens: 1200,
                        output_tokens: 300,
                        reasoning_tokens: 50,
                        cost_usd: 0.045,
                        ..HookUsage::default()
                    }),
                    children: vec![HookChild {
                        id: "c1".into(),
                        kind: "subagent".into(),
                        state: "running".into(),
                        text: "Checking tests".into(),
                        ..HookChild::default()
                    }],
                    ..HookSummary::default()
                },
                tool: Some(HookTool {
                    name: "bash".into(),
                    input: "cargo test -p spaces-tui".into(),
                    output: "ok".into(),
                }),
                ..HookDetail::default()
            }),
            loading: false,
            scroll: 0,
        };

        hook_modal.handle_key(key(KeyCode::Char('j')));
        if let ModalState::HookDetail { scroll, .. } = hook_modal {
            assert_eq!(scroll, 1);
        }

        let mut term = Terminal::new(TestBackend::new(80, 22)).unwrap();
        term.draw(|f| hook_modal.render(f, f.area())).unwrap();
        let text = buffer_text(&term);
        assert!(text.contains("Hook detail"));
        assert!(text.contains("bash"));
        assert!(text.contains("subagent"));
        assert!(text.contains("1550 tok"));

        let mut help = ModalState::Help {
            context: "Spaces",
            bindings: vec![("Enter", "open space"), ("n", "new space")],
            scroll: 0,
        };
        let mut small = Terminal::new(TestBackend::new(40, 12)).unwrap();
        small.draw(|f| help.render(f, f.area())).unwrap();
        let help_text = buffer_text(&small);
        assert!(help_text.contains("Spaces · Help"));
        assert_eq!(help.handle_key(key(KeyCode::Char('?'))), ModalAction::Close);
    }
}
