use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Clear, Paragraph};

use crate::theme;

/// Single-line editable text input matching Go's `editText` keybindings.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TextInput {
    pub value: String,
    pub cursor: usize, // char index
}

impl TextInput {
    pub fn new(initial: impl Into<String>) -> Self {
        let value = initial.into();
        let cursor = value.chars().count();
        Self { value, cursor }
    }

    pub fn clear(&mut self) {
        self.value.clear();
        self.cursor = 0;
    }

    pub fn set(&mut self, next: impl Into<String>) {
        self.value = next.into();
        self.cursor = self.value.chars().count();
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> bool {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        match key.code {
            KeyCode::Left => {
                self.cursor = self.cursor.saturating_sub(1);
                true
            }
            KeyCode::Right => {
                let len = self.value.chars().count();
                if self.cursor < len {
                    self.cursor += 1;
                }
                true
            }
            KeyCode::Home => {
                self.cursor = 0;
                true
            }
            KeyCode::End => {
                self.cursor = self.value.chars().count();
                true
            }
            KeyCode::Char('a') if ctrl => {
                self.cursor = 0;
                true
            }
            KeyCode::Char('e') if ctrl => {
                self.cursor = self.value.chars().count();
                true
            }
            KeyCode::Char('u') if ctrl => {
                self.clear();
                true
            }
            KeyCode::Char('w') if ctrl => {
                let mut chars: Vec<char> = self.value.chars().collect();
                let mut end = self.cursor.min(chars.len());
                while end > 0 && chars[end - 1].is_whitespace() {
                    end -= 1;
                }
                while end > 0 && !chars[end - 1].is_whitespace() {
                    end -= 1;
                }
                chars.drain(end..self.cursor.min(chars.len()));
                self.value = chars.into_iter().collect();
                self.cursor = end;
                true
            }
            KeyCode::Backspace => {
                if self.cursor > 0 {
                    let mut chars: Vec<char> = self.value.chars().collect();
                    let idx = (self.cursor - 1).min(chars.len().saturating_sub(1));
                    if idx < chars.len() {
                        chars.remove(idx);
                        self.value = chars.into_iter().collect();
                        self.cursor -= 1;
                    }
                }
                true
            }
            KeyCode::Delete => {
                let mut chars: Vec<char> = self.value.chars().collect();
                if self.cursor < chars.len() {
                    chars.remove(self.cursor);
                    self.value = chars.into_iter().collect();
                }
                true
            }
            KeyCode::Char(c) if !ctrl && !key.modifiers.contains(KeyModifiers::ALT) => {
                let mut chars: Vec<char> = self.value.chars().collect();
                let idx = self.cursor.min(chars.len());
                chars.insert(idx, c);
                self.value = chars.into_iter().collect();
                self.cursor = idx + 1;
                true
            }
            _ => false,
        }
    }

    pub fn render_spans(&self, placeholder: &str, active: bool) -> Vec<Span<'static>> {
        if self.value.is_empty() && !active {
            return vec![Span::styled(placeholder.to_owned(), theme::muted())];
        }
        let mut out = vec![Span::styled(self.value.clone(), theme::text())];
        if active {
            out.push(Span::styled("▏", theme::accent()));
        }
        out
    }
}

/// Renders a full-width Mantle header bar with left spans and right-aligned filter/status spans.
pub fn render_header_bar(
    frame: &mut Frame,
    area: Rect,
    left: Vec<Span<'static>>,
    right: Vec<Span<'static>>,
) {
    let [left_area, right_area] =
        Layout::horizontal([Constraint::Fill(1), Constraint::Length(spans_width(&right))])
            .areas(area);
    frame.render_widget(
        Paragraph::new(Line::from(left)).style(theme::header_bar()),
        left_area,
    );
    frame.render_widget(
        Paragraph::new(Line::from(right))
            .style(theme::header_bar())
            .right_aligned(),
        right_area,
    );
}

/// Renders a compact `/ <query>` search row with right-aligned match count/metadata.
pub fn render_search_bar(
    frame: &mut Frame,
    area: Rect,
    input: &TextInput,
    active: bool,
    placeholder: &str,
    right: Vec<Span<'static>>,
) {
    let mut left = vec![Span::styled(
        " / ",
        if active {
            theme::accent()
        } else {
            theme::muted()
        },
    )];
    left.extend(input.render_spans(placeholder, active));
    let [left_area, right_area] =
        Layout::horizontal([Constraint::Fill(1), Constraint::Length(spans_width(&right))])
            .areas(area);
    frame.render_widget(Paragraph::new(Line::from(left)), left_area);
    frame.render_widget(
        Paragraph::new(Line::from(right)).right_aligned(),
        right_area,
    );
}

/// Renders a 1-row hairline horizontal rule.
pub fn render_rule(frame: &mut Frame, area: Rect) {
    let rule = "─".repeat(area.width as usize);
    frame.render_widget(
        Paragraph::new(Span::styled(rule, Style::default().fg(theme::SURFACE0))),
        area,
    );
}

/// Renders a 1-row footer key-hints bar (`key desc · key desc`).
pub fn render_hints_bar(frame: &mut Frame, area: Rect, hints: &[(&str, &str)]) {
    let mut spans: Vec<Span<'static>> = vec![Span::raw(" ")];
    for (i, (k, desc)) in hints.iter().enumerate() {
        if i > 0 {
            spans.push(Span::styled(" · ", theme::muted()));
        }
        spans.push(Span::styled(
            (*k).to_owned(),
            Style::default()
                .fg(theme::LAVENDER)
                .add_modifier(Modifier::BOLD),
        ));
        spans.push(Span::raw(" "));
        spans.push(Span::styled((*desc).to_owned(), theme::subtext()));
    }
    frame.render_widget(Paragraph::new(Line::from(spans)), area);
}

/// Renders an optional red toast message row.
pub fn render_toast(frame: &mut Frame, area: Rect, msg: &str) {
    let line = Line::from(vec![
        Span::styled(
            " ! ",
            Style::default().fg(theme::RED).add_modifier(Modifier::BOLD),
        ),
        Span::styled(msg.to_owned(), Style::default().fg(theme::RED)),
    ]);
    frame.render_widget(Paragraph::new(line), area);
}

/// Computes a centered popup `Rect` clamped inside `area` using Ratatui `Layout`.
pub fn centered_rect(width: u16, height: u16, area: Rect) -> Rect {
    let w = width.min(area.width.saturating_sub(2)).max(1);
    let h = height.min(area.height.saturating_sub(2)).max(1);
    let [_, vert, _] = Layout::vertical([
        Constraint::Fill(1),
        Constraint::Length(h),
        Constraint::Fill(1),
    ])
    .areas(area);
    let [_, horiz, _] = Layout::horizontal([
        Constraint::Fill(1),
        Constraint::Length(w),
        Constraint::Fill(1),
    ])
    .areas(vert);
    horiz
}

/// Clears the background and renders a rounded modal frame, returning its inner `Rect`.
pub fn render_modal_frame(
    frame: &mut Frame,
    area: Rect,
    title: &str,
    border_color: ratatui::style::Color,
) -> Rect {
    frame.render_widget(Clear, area);
    let block = Block::bordered()
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(border_color))
        .style(Style::default().bg(theme::BASE).fg(theme::TEXT))
        .title(Span::styled(
            format!(" {title} "),
            Style::default()
                .fg(border_color)
                .add_modifier(Modifier::BOLD),
        ));
    let inner = block.inner(area);
    frame.render_widget(block, area);
    inner
}

pub fn spans_width(spans: &[Span<'_>]) -> u16 {
    spans
        .iter()
        .map(|s| unicode_width::UnicodeWidthStr::width(s.content.as_ref()))
        .sum::<usize>() as u16
}
