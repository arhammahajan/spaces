use ratatui::style::{Modifier, Style};
use ratatui::text::Span;
use spaces_types::{CheckState, GitInfo};

use crate::theme;

/// Renders git branch, dirty/diff stats, conflict, ahead/behind, PR, and CI badges.
pub fn git_badge_spans(git: &GitInfo) -> Vec<Span<'static>> {
    let mut out = Vec::new();
    if !git.branch.is_empty() {
        out.push(Span::styled("⎇ ", Style::default().fg(theme::MAUVE)));
        out.push(Span::styled(
            git.branch.clone(),
            Style::default().fg(theme::TEAL),
        ));
        if git.is_rebasing {
            out.push(Span::styled(
                " R",
                Style::default()
                    .fg(theme::YELLOW)
                    .add_modifier(Modifier::BOLD),
            ));
        }
    }

    if git.is_dirty {
        out.push(Span::styled(
            " *",
            Style::default()
                .fg(theme::YELLOW)
                .add_modifier(Modifier::BOLD),
        ));
        if git.uncommitted_added > 0 || git.uncommitted_removed > 0 {
            out.push(Span::styled(
                format!(" +{}", git.uncommitted_added),
                Style::default()
                    .fg(theme::GREEN)
                    .add_modifier(Modifier::BOLD),
            ));
            out.push(Span::styled(
                format!(" -{}", git.uncommitted_removed),
                Style::default().fg(theme::RED).add_modifier(Modifier::BOLD),
            ));
        }
    } else if git.lines_added > 0 || git.lines_removed > 0 {
        out.push(Span::styled(
            format!(" +{}", git.lines_added),
            Style::default().fg(theme::GREEN),
        ));
        out.push(Span::styled(
            format!(" -{}", git.lines_removed),
            Style::default().fg(theme::RED),
        ));
    }

    if git.has_conflict {
        out.push(Span::styled(
            " !",
            Style::default().fg(theme::RED).add_modifier(Modifier::BOLD),
        ));
    }
    if git.ahead > 0 {
        out.push(Span::styled(
            format!(" ↑{}", git.ahead),
            Style::default().fg(theme::BLUE),
        ));
    }
    if git.behind > 0 {
        out.push(Span::styled(
            format!(" ↓{}", git.behind),
            Style::default().fg(theme::YELLOW),
        ));
    }

    if let Some(pr) = &git.pr {
        let (glyph, color) = if pr.is_draft {
            ("○", theme::SUBTEXT0)
        } else {
            match pr.state.to_uppercase().as_str() {
                "OPEN" => ("●", theme::GREEN),
                "MERGED" => ("◆", theme::MAUVE),
                "CLOSED" => ("×", theme::RED),
                _ => ("●", theme::SUBTEXT0),
            }
        };
        out.push(Span::raw(" "));
        out.push(Span::styled(
            format!("{glyph}#{}", pr.number),
            Style::default().fg(color),
        ));
    }

    if let Some(checks) = &git.checks {
        match checks.state {
            CheckState::Success => {
                out.push(Span::styled(" ✓", Style::default().fg(theme::GREEN)));
            }
            CheckState::Failure => {
                out.push(Span::styled(
                    format!(" ✗{}/{}", checks.passed, checks.total),
                    Style::default().fg(theme::RED),
                ));
            }
            CheckState::Pending => {
                out.push(Span::styled(
                    format!(" ◷{}/{}", checks.passed, checks.total),
                    Style::default().fg(theme::YELLOW),
                ));
            }
            CheckState::None => {}
        }
    }

    out
}
