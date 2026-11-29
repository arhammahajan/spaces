use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Widget};

use crate::theme;

/// btop-style notched rounded block (`╭─┐¹context┌──╮`).
pub fn notched_block(title: &str, border_color: Color) -> Block<'static> {
    Block::bordered()
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(border_color))
        .style(Style::default().bg(theme::BASE).fg(theme::TEXT))
        .title(Line::from(vec![
            Span::styled("┐", Style::default().fg(border_color)),
            Span::styled(
                title.to_owned(),
                Style::default()
                    .fg(theme::TEXT)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled("┌", Style::default().fg(border_color)),
        ]))
}

/// Proportional `■` meter bar stepping along the 3-stop Green→Yellow→Red RGB gradient.
pub fn meter_bar_spans(pct: f64, width: usize) -> Vec<Span<'static>> {
    let clamped = pct.clamp(0.0, 100.0);
    let filled = ((clamped / 100.0) * width as f64).round() as usize;
    let mut out = Vec::with_capacity(width);
    for i in 0..width {
        if i < filled {
            let step_pct = if width <= 1 {
                clamped
            } else {
                (i as f64 / (width - 1) as f64) * 100.0
            };
            out.push(Span::styled(
                "■",
                Style::default().fg(theme::lerp_gradient_pct(step_pct)),
            ));
        } else {
            out.push(Span::styled("■", Style::default().fg(theme::SURFACE1)));
        }
    }
    out
}

/// Remaining-capacity `■` bar (`100 - used_pct`), uniformly colored by `used_pct`.
pub fn remaining_bar_spans(used_pct: f64, width: usize) -> Vec<Span<'static>> {
    let remaining = (100.0 - used_pct).clamp(0.0, 100.0);
    let filled = ((remaining / 100.0) * width as f64).round() as usize;
    let color = theme::lerp_gradient_pct(used_pct);
    vec![
        Span::styled("■".repeat(filled), Style::default().fg(color)),
        Span::styled(
            "■".repeat(width.saturating_sub(filled)),
            Style::default().fg(theme::SURFACE1),
        ),
    ]
}

/// Codex-style `[████░░░░]` remaining quota bar.
pub fn codex_quota_bar_spans(used_pct: f64, width: usize) -> Vec<Span<'static>> {
    let remaining = (100.0 - used_pct).clamp(0.0, 100.0);
    let filled = ((remaining / 100.0) * width as f64).round() as usize;
    let fill_color = if remaining > 50.0 {
        theme::GREEN
    } else if remaining >= 20.0 {
        theme::YELLOW
    } else {
        theme::RED
    };
    vec![
        Span::styled("[", Style::default().fg(theme::OVERLAY0)),
        Span::styled("█".repeat(filled), Style::default().fg(fill_color)),
        Span::styled(
            "░".repeat(width.saturating_sub(filled)),
            Style::default().fg(theme::SURFACE1),
        ),
        Span::styled("]", Style::default().fg(theme::OVERLAY0)),
    ]
}

/// 1-row 25-state braille sparkline (2 samples per cell) with RGB gradient.
pub fn braille_sparkline_spans(values: &[f64], width: usize) -> Vec<Span<'static>> {
    if width == 0 {
        return Vec::new();
    }
    let max_val = values.iter().copied().fold(0.0_f64, f64::max).max(1e-9);
    let sample_slots = width * 2;
    let start = values.len().saturating_sub(sample_slots);
    let slice = &values[start..];

    let level = |v: f64| -> u8 {
        if v <= 0.0 {
            0
        } else {
            (((v / max_val).clamp(0.0, 1.0) * 4.0).ceil() as u8).clamp(1, 4)
        }
    };
    let left_bits = |lvl: u8| -> u8 {
        match lvl {
            0 => 0,
            1 => 0x40,
            2 => 0x44,
            3 => 0x46,
            _ => 0x47,
        }
    };
    let right_bits = |lvl: u8| -> u8 {
        match lvl {
            0 => 0,
            1 => 0x80,
            2 => 0xa0,
            3 => 0xb0,
            _ => 0xb8,
        }
    };

    let mut out = Vec::with_capacity(width);
    for col in 0..width {
        let i0 = col * 2;
        let v0 = slice.get(i0).copied().unwrap_or(0.0);
        let v1 = slice.get(i0 + 1).copied().unwrap_or(v0);
        let bits = left_bits(level(v0)) | right_bits(level(v1));
        let ch = char::from_u32(0x2800 + u32::from(bits)).unwrap_or('⠀');
        let peak_pct = (v0.max(v1) / max_val) * 100.0;
        let color = if bits == 0 {
            theme::SURFACE1
        } else {
            theme::lerp_gradient_pct(peak_pct)
        };
        out.push(Span::styled(ch.to_string(), Style::default().fg(color)));
    }
    out
}

/// Multi-row filled braille area graph (2 samples × 4 vertical dots per cell).
pub struct BrailleAreaGraph<'a> {
    pub values: &'a [f64],
}

impl Widget for BrailleAreaGraph<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        if area.width == 0 || area.height == 0 {
            return;
        }
        let cols = area.width as usize;
        let rows = area.height as usize;
        let total_dots = rows * 4;
        let max_val = self
            .values
            .iter()
            .copied()
            .fold(0.0_f64, f64::max)
            .max(1e-9);
        let sample_slots = cols * 2;
        let start = self.values.len().saturating_sub(sample_slots);
        let slice = &self.values[start..];

        const LEFT_DOT: [u8; 4] = [0x01, 0x02, 0x04, 0x40]; // top..bottom
        const RIGHT_DOT: [u8; 4] = [0x08, 0x10, 0x20, 0x80];

        for col in 0..cols {
            let v0 = slice.get(col * 2).copied().unwrap_or(0.0);
            let v1 = slice.get(col * 2 + 1).copied().unwrap_or(v0);
            let h0 = ((v0 / max_val).clamp(0.0, 1.0) * total_dots as f64).round() as usize;
            let h1 = ((v1 / max_val).clamp(0.0, 1.0) * total_dots as f64).round() as usize;
            let peak_pct = (v0.max(v1) / max_val) * 100.0;
            let fg = theme::lerp_gradient_pct(peak_pct);

            for row in 0..rows {
                let mut bits = 0u8;
                let row_bottom = (rows - 1 - row) * 4;
                for d in 0..4 {
                    let dot_height = row_bottom + (3 - d) + 1;
                    if h0 >= dot_height {
                        bits |= LEFT_DOT[d];
                    }
                    if h1 >= dot_height {
                        bits |= RIGHT_DOT[d];
                    }
                }
                let ch = char::from_u32(0x2800 + u32::from(bits)).unwrap_or('⠀');
                let color = if bits == 0 { theme::SURFACE1 } else { fg };
                buf[(area.x + col as u16, area.y + row as u16)]
                    .set_char(ch)
                    .set_fg(color);
            }
        }
    }
}

/// Vertical stacked bar chart (top-3 series + Other) with selected-bar `▲` cursor.
pub struct StackedBarBucket {
    pub label: String,
    pub segments: Vec<f64>,
}

pub struct StackedBarChart<'a> {
    pub buckets: &'a [StackedBarBucket],
    pub selected: usize,
}

impl Widget for StackedBarChart<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        if area.width < 6 || area.height < 3 || self.buckets.is_empty() {
            return;
        }
        let bar_h = (area.height - 1) as usize;
        let max_total = self
            .buckets
            .iter()
            .map(|b| b.segments.iter().sum::<f64>())
            .fold(0.0_f64, f64::max)
            .max(1e-9);
        let visible = (area.width as usize).min(self.buckets.len());
        let start = self.buckets.len().saturating_sub(visible);

        for (i, bucket) in self.buckets[start..].iter().enumerate() {
            let x = area.x + i as u16;
            let total: f64 = bucket.segments.iter().sum();
            let filled_rows = ((total / max_total).clamp(0.0, 1.0) * bar_h as f64).round() as usize;

            let mut acc = 0.0;
            for r in 0..filled_rows {
                let target = (r as f64 + 0.5) / bar_h as f64 * max_total;
                let mut seg_idx = 0usize;
                let mut running = 0.0;
                for (si, v) in bucket.segments.iter().enumerate() {
                    running += *v;
                    if target <= running {
                        seg_idx = si;
                        break;
                    }
                }
                acc += 1.0;
                let _ = acc;
                let color = theme::SERIES_COLORS[seg_idx.min(theme::SERIES_COLORS.len() - 1)];
                let y = area.y + (bar_h - 1 - r) as u16;
                buf[(x, y)].set_char('█').set_fg(color);
            }

            let abs_idx = start + i;
            if abs_idx == self.selected {
                buf[(x, area.y + area.height - 1)]
                    .set_char('▲')
                    .set_fg(theme::LAVENDER);
            }
        }
    }
}

/// 52-week × 7-day token activity heatmap with warm amber ramp.
pub struct ActivityHeatmap<'a> {
    pub daily_values: &'a [f64],
}

impl Widget for ActivityHeatmap<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        if area.width < 10 || area.height < 7 {
            return;
        }
        let max_val = self
            .daily_values
            .iter()
            .copied()
            .fold(0.0_f64, f64::max)
            .max(1e-9);
        let days = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
        for (row, label) in days.iter().enumerate() {
            buf.set_string(
                area.x,
                area.y + row as u16,
                label,
                Style::default().fg(theme::OVERLAY0),
            );
        }

        let max_weeks = ((area.width - 3) / 2) as usize;
        let total_weeks = self.daily_values.len().div_ceil(7);
        let start_week = total_weeks.saturating_sub(max_weeks);

        for w in 0..max_weeks.min(total_weeks) {
            let week_idx = start_week + w;
            let x = area.x + 3 + (w as u16) * 2;
            for d in 0..7 {
                let idx = week_idx * 7 + d;
                let v = self.daily_values.get(idx).copied().unwrap_or(0.0);
                let ratio = v / max_val;
                let (ch, color) = if v <= 0.0 {
                    ('\u{F0763}', theme::HEATMAP_RAMP[0])
                } else if ratio <= 0.15 {
                    ('\u{F0764}', theme::HEATMAP_RAMP[1])
                } else if ratio <= 0.40 {
                    ('\u{F0764}', theme::HEATMAP_RAMP[2])
                } else if ratio <= 0.70 {
                    ('\u{F0764}', theme::HEATMAP_RAMP[3])
                } else {
                    ('\u{F0764}', theme::HEATMAP_RAMP[4])
                };
                buf[(x, area.y + d as u16)].set_char(ch).set_fg(color);
            }
        }
    }
}

pub fn format_tokens(n: u64) -> String {
    if n >= 1_000_000_000 {
        format!("{:.1}B", n as f64 / 1e9)
    } else if n >= 1_000_000 {
        format!("{:.1}M", n as f64 / 1e6)
    } else if n >= 1_000 {
        format!("{:.1}k", n as f64 / 1e3)
    } else {
        n.to_string()
    }
}

pub fn format_usd(usd: f64) -> String {
    if usd >= 100.0 {
        format!("${usd:.0}")
    } else if usd >= 1.0 {
        format!("${usd:.2}")
    } else {
        format!("${usd:.3}")
    }
}

#[cfg(test)]
mod tests {
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;

    use super::*;

    #[test]
    fn charts_render_cleanly_on_test_backend() {
        let backend = TestBackend::new(40, 12);
        let mut terminal = Terminal::new(backend).unwrap();
        let vals = vec![10.0, 40.0, 80.0, 20.0, 100.0, 60.0];
        let buckets = vec![
            StackedBarBucket {
                label: "d1".into(),
                segments: vec![1.0, 2.0],
            },
            StackedBarBucket {
                label: "d2".into(),
                segments: vec![3.0, 1.0],
            },
        ];
        terminal
            .draw(|f| {
                let area = f.area();
                f.render_widget(BrailleAreaGraph { values: &vals }, Rect::new(0, 0, 20, 4));
                f.render_widget(
                    StackedBarChart {
                        buckets: &buckets,
                        selected: 1,
                    },
                    Rect::new(20, 0, 20, 4),
                );
                f.render_widget(
                    ActivityHeatmap {
                        daily_values: &vals,
                    },
                    Rect::new(0, 5, 40, 7),
                );
                let _ = area;
            })
            .unwrap();
        assert_eq!(meter_bar_spans(50.0, 10).len(), 10);
        assert_eq!(codex_quota_bar_spans(25.0, 10).len(), 4);
        assert_eq!(braille_sparkline_spans(&vals, 6).len(), 6);
    }
}
