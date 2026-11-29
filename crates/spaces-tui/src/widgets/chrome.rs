use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Clear, Paragraph};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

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
        if self.value.is_empty() {
            if active {
                let mut out = vec![Span::styled("_", theme::accent())];
                if !placeholder.is_empty() {
                    out.push(Span::styled(format!(" {placeholder}"), theme::muted()));
                }
                return out;
            }
            return vec![Span::styled(placeholder.to_owned(), theme::muted())];
        }
        if !active {
            return vec![Span::styled(self.value.clone(), theme::text())];
        }
        let chars: Vec<char> = self.value.chars().collect();
        let idx = self.cursor.min(chars.len());
        let before: String = chars[..idx].iter().collect();
        let after: String = chars[idx..].iter().collect();
        let mut out = Vec::with_capacity(3);
        if !before.is_empty() {
            out.push(Span::styled(before, theme::text()));
        }
        out.push(Span::styled("_", theme::accent()));
        if !after.is_empty() {
            out.push(Span::styled(after, theme::text()));
        }
        out
    }
}

/// Fills an area with the obsidian base background (`#0b0b0c`) so Kitty frosted blur is uniform.
pub fn fill_base(frame: &mut Frame, area: Rect) {
    frame.render_widget(
        Block::default().style(Style::default().bg(theme::BASE).fg(theme::TEXT)),
        area,
    );
}

/// Renders a full-width Mantle header bar with left spans and right-aligned filter/status spans.
pub fn render_header_bar(
    frame: &mut Frame,
    area: Rect,
    left: Vec<Span<'static>>,
    right: Vec<Span<'static>>,
) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    let right_w = spans_width(&right);
    if right_w == 0 || area.width <= right_w + 4 {
        frame.render_widget(
            Paragraph::new(Line::from(left)).style(theme::header_bar()),
            area,
        );
        return;
    }
    let [left_area, right_area] =
        Layout::horizontal([Constraint::Fill(1), Constraint::Length(right_w)]).areas(area);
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
    if area.width == 0 || area.height == 0 {
        return;
    }
    let mut left = vec![Span::styled(" / ", theme::accent())];
    left.extend(input.render_spans(placeholder, active));

    let right_w = spans_width(&right);
    if right_w == 0 || area.width <= right_w + 8 {
        frame.render_widget(
            Paragraph::new(Line::from(left)).style(Style::default().bg(theme::BASE)),
            area,
        );
        return;
    }
    let [left_area, right_area] =
        Layout::horizontal([Constraint::Fill(1), Constraint::Length(right_w)]).areas(area);
    frame.render_widget(
        Paragraph::new(Line::from(left)).style(Style::default().bg(theme::BASE)),
        left_area,
    );
    frame.render_widget(
        Paragraph::new(Line::from(right))
            .style(Style::default().bg(theme::BASE))
            .right_aligned(),
        right_area,
    );
}

/// Renders a 1-row hairline horizontal rule.
pub fn render_rule(frame: &mut Frame, area: Rect) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    let rule = "─".repeat(area.width as usize);
    frame.render_widget(
        Paragraph::new(Span::styled(
            rule,
            Style::default().fg(theme::SURFACE0).bg(theme::BASE),
        )),
        area,
    );
}

/// Builds a section header line: `<left_styled> ────────────── ` (matching Go `renderSectionRule`).
pub fn section_rule_line(mut left: Vec<Span<'static>>, width: usize) -> Line<'static> {
    let left_w: usize = left
        .iter()
        .map(|s| UnicodeWidthStr::width(s.content.as_ref()))
        .sum();
    if left_w + 3 < width {
        let rule_len = width - left_w - 2;
        left.push(Span::styled(" ", Style::default().bg(theme::BASE)));
        left.push(Span::styled(
            "─".repeat(rule_len),
            Style::default().fg(theme::SURFACE0).bg(theme::BASE),
        ));
        left.push(Span::styled(" ", Style::default().bg(theme::BASE)));
    }
    Line::from(left)
}

/// Builds a full-width list row with `▌ ` selection bar, left spans, right-aligned spans,
/// and uniform background (`SURFACE0` when selected, `base_bg` otherwise).
pub fn compose_split_row(
    left: Vec<Span<'static>>,
    right: Vec<Span<'static>>,
    selected: bool,
    base_bg: Color,
    width: usize,
) -> Line<'static> {
    if width == 0 {
        return Line::default();
    }
    let bg = if selected { theme::SURFACE0 } else { base_bg };
    let pad_style = Style::default().bg(bg);

    let mut out: Vec<Span<'static>> = Vec::with_capacity(left.len() + right.len() + 4);
    if selected {
        out.push(Span::styled(
            "▌ ",
            Style::default()
                .fg(theme::LAVENDER)
                .bg(bg)
                .add_modifier(Modifier::BOLD),
        ));
    } else {
        out.push(Span::styled("  ", pad_style));
    }

    let inner_w = width.saturating_sub(3); // 2-char prefix + 1-char right margin
    let right_w: usize = right
        .iter()
        .map(|s| UnicodeWidthStr::width(s.content.as_ref()))
        .sum();
    let left_w: usize = left
        .iter()
        .map(|s| UnicodeWidthStr::width(s.content.as_ref()))
        .sum();

    let apply_bg = |s: Span<'static>| -> Span<'static> {
        let style = if s.style.bg.is_none() {
            s.style.bg(bg)
        } else {
            s.style
        };
        Span::styled(s.content, style)
    };

    if right_w > 0 && left_w + right_w + 2 <= inner_w {
        for s in left {
            out.push(apply_bg(s));
        }
        out.push(Span::styled(
            " ".repeat(inner_w - left_w - right_w),
            pad_style,
        ));
        for s in right {
            out.push(apply_bg(s));
        }
        out.push(Span::styled(" ", pad_style));
    } else if right_w > 0 && inner_w > right_w + 4 {
        let max_left = inner_w - right_w - 2;
        let truncated = truncate_spans(left, max_left);
        let trunc_w: usize = truncated
            .iter()
            .map(|s| UnicodeWidthStr::width(s.content.as_ref()))
            .sum();
        for s in truncated {
            out.push(apply_bg(s));
        }
        let gap = inner_w.saturating_sub(trunc_w + right_w).max(1);
        out.push(Span::styled(" ".repeat(gap), pad_style));
        for s in right {
            out.push(apply_bg(s));
        }
        out.push(Span::styled(" ", pad_style));
    } else {
        let truncated = truncate_spans(left, inner_w);
        let trunc_w: usize = truncated
            .iter()
            .map(|s| UnicodeWidthStr::width(s.content.as_ref()))
            .sum();
        for s in truncated {
            out.push(apply_bg(s));
        }
        let rem = width.saturating_sub(2 + trunc_w);
        if rem > 0 {
            out.push(Span::styled(" ".repeat(rem), pad_style));
        }
    }

    Line::from(out).style(pad_style)
}

/// Truncates a vector of styled spans to at most `max_cells` display columns, adding `…` if clipped.
pub fn truncate_spans(spans: Vec<Span<'static>>, max_cells: usize) -> Vec<Span<'static>> {
    if max_cells == 0 {
        return Vec::new();
    }
    let total: usize = spans
        .iter()
        .map(|s| UnicodeWidthStr::width(s.content.as_ref()))
        .sum();
    if total <= max_cells {
        return spans;
    }

    let limit = max_cells.saturating_sub(1);
    let mut used = 0usize;
    let mut out = Vec::with_capacity(spans.len() + 1);
    let mut last_style = Style::default();

    for span in spans {
        last_style = span.style;
        let w = UnicodeWidthStr::width(span.content.as_ref());
        if used + w <= limit {
            used += w;
            out.push(span);
        } else {
            let mut buf = String::new();
            for ch in span.content.chars() {
                let cw = UnicodeWidthChar::width(ch).unwrap_or(0);
                if used + cw > limit {
                    break;
                }
                buf.push(ch);
                used += cw;
            }
            if !buf.is_empty() {
                out.push(Span::styled(buf, span.style));
            }
            break;
        }
    }
    if max_cells >= 1 {
        out.push(Span::styled("…", last_style));
    }
    out
}

/// Renders a 1- or 2-line Mantle detail bar at the bottom of a popup (above hints).
pub fn render_detail_lines(frame: &mut Frame, area: Rect, lines: Vec<Vec<Span<'static>>>) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    let bg = theme::MANTLE;
    let width = area.width as usize;
    let rendered: Vec<Line<'static>> = lines
        .into_iter()
        .take(area.height as usize)
        .map(|spans| {
            let mut full = Vec::with_capacity(spans.len() + 2);
            full.push(Span::styled(" ", Style::default().bg(bg)));
            let clipped = truncate_spans(spans, width.saturating_sub(2));
            for s in clipped {
                let st = if s.style.bg.is_none() {
                    s.style.bg(bg)
                } else {
                    s.style
                };
                full.push(Span::styled(s.content, st));
            }
            Line::from(full).style(Style::default().bg(bg))
        })
        .collect();
    frame.render_widget(
        Paragraph::new(rendered).style(Style::default().bg(bg)),
        area,
    );
}

/// Renders a 1-row footer key-hints bar matching Go's understated palette (`SUBTEXT0` key, `OVERLAY0` desc, `SURFACE1` ·).
pub fn render_hints_bar(frame: &mut Frame, area: Rect, hints: &[(&str, &str)]) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    let max_w = area.width as usize;
    let key_st = Style::default().fg(theme::SUBTEXT0).bg(theme::BASE);
    let desc_st = Style::default().fg(theme::OVERLAY0).bg(theme::BASE);
    let sep_st = Style::default().fg(theme::SURFACE1).bg(theme::BASE);

    let mut spans: Vec<Span<'static>> = vec![Span::styled(" ", Style::default().bg(theme::BASE))];
    let mut used = 1usize;

    for (i, (k, desc)) in hints.iter().enumerate() {
        let sep_w = if i > 0 { 3 } else { 0 };
        let k_w = UnicodeWidthStr::width(*k);
        let d_w = if desc.is_empty() {
            0
        } else {
            1 + UnicodeWidthStr::width(*desc)
        };
        if i > 0 && used + sep_w + k_w + d_w > max_w.saturating_sub(1) {
            break;
        }
        if i > 0 {
            spans.push(Span::styled(" · ", sep_st));
            used += 3;
        }
        spans.push(Span::styled((*k).to_owned(), key_st));
        used += k_w;
        if !desc.is_empty() {
            spans.push(Span::styled(format!(" {desc}"), desc_st));
            used += d_w;
        }
    }
    frame.render_widget(
        Paragraph::new(Line::from(spans)).style(Style::default().bg(theme::BASE)),
        area,
    );
}

/// Renders an optional red toast message row.
pub fn render_toast(frame: &mut Frame, area: Rect, msg: &str) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    let line = Line::from(vec![
        Span::styled(
            " ! ",
            Style::default()
                .fg(theme::RED)
                .bg(theme::BASE)
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled(
            truncate_str(msg, area.width.saturating_sub(3) as usize),
            Style::default()
                .fg(theme::RED)
                .bg(theme::BASE)
                .add_modifier(Modifier::BOLD),
        ),
    ]);
    frame.render_widget(
        Paragraph::new(line).style(Style::default().bg(theme::BASE)),
        area,
    );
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
pub fn render_modal_frame(frame: &mut Frame, area: Rect, title: &str, border_color: Color) -> Rect {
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
        .map(|s| UnicodeWidthStr::width(s.content.as_ref()))
        .sum::<usize>() as u16
}

/// Computes a centered scroll window start index (matching Go's `windowStart`).
pub fn window_start(selected: usize, total: usize, height: usize) -> usize {
    if height == 0 || total <= height {
        return 0;
    }
    let half = height / 2;
    let start = selected.saturating_sub(half);
    start.min(total.saturating_sub(height))
}

/// Truncates a string to at most `max_cells` terminal columns, appending `…` when truncated.
pub fn truncate_str(s: &str, max_cells: usize) -> String {
    if max_cells == 0 {
        return String::new();
    }
    if UnicodeWidthStr::width(s) <= max_cells {
        return s.to_owned();
    }
    if max_cells == 1 {
        return "…".to_owned();
    }
    let limit = max_cells - 1;
    let mut out = String::new();
    let mut used = 0usize;
    for ch in s.chars() {
        let cw = UnicodeWidthChar::width(ch).unwrap_or(0);
        if used + cw > limit {
            break;
        }
        out.push(ch);
        used += cw;
    }
    out.push('…');
    out
}

/// Pads a string with trailing spaces to `target_cells` display columns (truncating if longer).
pub fn pad_right(s: &str, target_cells: usize) -> String {
    let t = truncate_str(s, target_cells);
    let w = UnicodeWidthStr::width(t.as_str());
    if w < target_cells {
        format!("{t}{}", " ".repeat(target_cells - w))
    } else {
        t
    }
}

/// Replaces `$HOME` prefix with `~` (matching Go `shortenPath`).
pub fn shorten_path(path: &str) -> String {
    let p = path.trim();
    if p.is_empty() {
        return String::new();
    }
    if let Ok(home) = std::env::var("HOME") {
        let h = home.trim_end_matches('/');
        if !h.is_empty() {
            if p == h {
                return "~".to_owned();
            }
            if let Some(rest) = p.strip_prefix(h)
                && rest.starts_with('/')
            {
                return format!("~{rest}");
            }
        }
    }
    p.to_owned()
}

/// Formats a duration in milliseconds as compact age (`12s`, `5m`, `3h`, `2d`).
pub fn format_age_ms(ms: i64) -> String {
    if ms <= 0 {
        return String::new();
    }
    let secs = ms / 1000;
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

/// Formats an epoch timestamp relative to `now_ms` (`now`, `12s`, `5m`, `3h`, `2d`).
pub fn format_relative_age(ts_ms: i64, now_ms: i64) -> String {
    if ts_ms <= 0 || now_ms <= 0 {
        return String::new();
    }
    let diff = now_ms.saturating_sub(ts_ms);
    if diff < 1000 {
        "now".to_owned()
    } else {
        format_age_ms(diff)
    }
}

/// Joins non-empty span groups with a muted ` · ` separator on `bg`.
pub fn join_span_groups(groups: Vec<Vec<Span<'static>>>, bg: Color) -> Vec<Span<'static>> {
    let sep = Span::styled(" · ", Style::default().fg(theme::SURFACE1).bg(bg));
    let mut out = Vec::new();
    for (i, group) in groups.into_iter().filter(|g| !g.is_empty()).enumerate() {
        if i > 0 {
            out.push(sep.clone());
        }
        out.extend(group);
    }
    out
}

/// Case-insensitive fuzzy subsequence scorer returning `(score, matched_char_indices)`.
pub fn fuzzy_score_positions(text: &str, needle: &str) -> Option<(i32, Vec<usize>)> {
    let needle = needle.trim();
    if needle.is_empty() {
        return Some((0, Vec::new()));
    }
    let hay_chars: Vec<char> = text.chars().collect();
    let hay_lower: Vec<char> = hay_chars.iter().map(|c| c.to_ascii_lowercase()).collect();
    let ned_lower: Vec<char> = needle.chars().map(|c| c.to_ascii_lowercase()).collect();

    // Fast exact/substring check first for best positions & score.
    if hay_lower.len() >= ned_lower.len() {
        for start in 0..=(hay_lower.len() - ned_lower.len()) {
            if hay_lower[start..start + ned_lower.len()] == ned_lower[..] {
                let positions: Vec<usize> = (start..start + ned_lower.len()).collect();
                let score = if start == 0 && hay_lower.len() == ned_lower.len() {
                    200
                } else if start == 0 {
                    150
                } else {
                    100 - (start as i32).min(40)
                };
                return Some((score, positions));
            }
        }
    }

    // Subsequence match.
    let mut positions = Vec::with_capacity(ned_lower.len());
    let mut qi = 0usize;
    let mut score = 40i32;
    let mut prev_pos: Option<usize> = None;
    for (hi, &hc) in hay_lower.iter().enumerate() {
        if hc == ned_lower[qi] {
            if prev_pos == Some(hi.saturating_sub(1)) {
                score += 8;
            }
            if hi == 0 || matches!(hay_chars[hi - 1], '/' | '-' | '_' | ' ' | '.') {
                score += 10;
            }
            positions.push(hi);
            prev_pos = Some(hi);
            qi += 1;
            if qi == ned_lower.len() {
                return Some((score, positions));
            }
        }
    }
    None
}

/// Renders `text` with specific character indices highlighted in `hl_style` and others in `base_style`.
pub fn highlighted_char_spans(
    text: &str,
    positions: &[usize],
    max_cells: usize,
    base_style: Style,
    hl_style: Style,
) -> Vec<Span<'static>> {
    if max_cells == 0 || text.is_empty() {
        return Vec::new();
    }
    let chars: Vec<char> = text.chars().collect();
    let mut mask = vec![false; chars.len()];
    for &p in positions {
        if p < mask.len() {
            mask[p] = true;
        }
    }
    let truncated = UnicodeWidthStr::width(text) > max_cells;
    let limit = if truncated {
        max_cells.saturating_sub(1)
    } else {
        max_cells
    };

    let mut out = Vec::new();
    let mut buf = String::new();
    let mut cur_hl = false;
    let mut used = 0usize;

    for (i, ch) in chars.into_iter().enumerate() {
        let cw = UnicodeWidthChar::width(ch).unwrap_or(0);
        if used + cw > limit {
            break;
        }
        let is_hl = mask[i];
        if !buf.is_empty() && is_hl != cur_hl {
            out.push(Span::styled(
                std::mem::take(&mut buf),
                if cur_hl { hl_style } else { base_style },
            ));
        }
        cur_hl = is_hl;
        buf.push(ch);
        used += cw;
    }
    if !buf.is_empty() {
        out.push(Span::styled(
            buf,
            if cur_hl { hl_style } else { base_style },
        ));
    }
    if truncated && max_cells >= 1 {
        out.push(Span::styled("…", base_style));
    }
    out
}
