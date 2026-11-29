use ratatui::style::{Color, Modifier, Style};
use spaces_types::Status;

/// Obsidian & muted slate-blue palette tuned for Kitty frosted blur (ported from Go `theme.go`).
pub const CRUST: Color = Color::Rgb(0x0b, 0x0b, 0x0c);
pub const MANTLE: Color = Color::Rgb(0x0b, 0x0b, 0x0c);
pub const BASE: Color = Color::Rgb(0x0b, 0x0b, 0x0c);
pub const SURFACE0: Color = Color::Rgb(0x2b, 0x32, 0x3e);
pub const SURFACE1: Color = Color::Rgb(0x3d, 0x47, 0x58);
pub const OVERLAY0: Color = Color::Rgb(0x61, 0x76, 0x8f);
pub const SUBTEXT0: Color = Color::Rgb(0x8c, 0x93, 0xa0);
pub const TEXT: Color = Color::Rgb(0xd8, 0xda, 0xdd);
pub const LAVENDER: Color = Color::Rgb(0xb7, 0xd4, 0xed);
pub const BLUE: Color = Color::Rgb(0x75, 0x8a, 0x9b);
pub const TEAL: Color = Color::Rgb(0x88, 0xb8, 0xc8);
pub const MAUVE: Color = Color::Rgb(0x9d, 0xb4, 0xcc);
pub const GREEN: Color = Color::Rgb(0x98, 0xc3, 0x79);
pub const YELLOW: Color = Color::Rgb(0xe5, 0xc0, 0x7b);
pub const RED: Color = Color::Rgb(0xe0, 0x6c, 0x75);

/// Stacked bar chart category palette (top 3 + Other).
pub const SERIES_COLORS: [Color; 4] = [
    Color::Rgb(0x60, 0xa5, 0xfa),
    Color::Rgb(0xc0, 0x84, 0xfc),
    Color::Rgb(0xfb, 0x92, 0x3c),
    Color::Rgb(0x34, 0xd3, 0x99),
];

/// 5-step warm amber ramp for the 52-week activity heatmap.
pub const HEATMAP_RAMP: [Color; 5] = [
    Color::Rgb(0x3a, 0x36, 0x33),
    Color::Rgb(0x6e, 0x58, 0x43),
    Color::Rgb(0x9d, 0x79, 0x56),
    Color::Rgb(0xc7, 0x9e, 0x74),
    Color::Rgb(0xe8, 0xc5, 0x9e),
];

pub fn text() -> Style {
    Style::default().fg(TEXT)
}

pub fn subtext() -> Style {
    Style::default().fg(SUBTEXT0)
}

pub fn muted() -> Style {
    Style::default().fg(OVERLAY0)
}

pub fn accent() -> Style {
    Style::default().fg(LAVENDER).add_modifier(Modifier::BOLD)
}

pub fn selected_row() -> Style {
    Style::default().bg(SURFACE0).fg(TEXT)
}

pub fn header_bar() -> Style {
    Style::default().bg(MANTLE).fg(TEXT)
}

pub fn active_pill() -> Style {
    Style::default()
        .bg(SURFACE1)
        .fg(LAVENDER)
        .add_modifier(Modifier::BOLD)
}

pub fn inactive_pill() -> Style {
    Style::default().fg(OVERLAY0)
}

pub fn status_color(status: Status) -> Color {
    match status {
        Status::NeedsYou => BLUE,
        Status::Failed => RED,
        Status::Working => YELLOW,
        Status::Done => GREEN,
        Status::Quiet | Status::NewOutput => BLUE,
        Status::Idle => OVERLAY0,
    }
}

pub fn status_glyph(status: Status) -> &'static str {
    match status {
        Status::NeedsYou => "●",
        Status::Failed => "✗",
        Status::Working => "◐",
        Status::Done => "✓",
        Status::Quiet | Status::NewOutput => "○",
        Status::Idle => "·",
    }
}

pub fn status_label(status: Status) -> &'static str {
    match status {
        Status::NeedsYou => "needs you",
        Status::Failed => "failed",
        Status::Working => "working",
        Status::Done => "done",
        Status::Quiet => "quiet",
        Status::NewOutput => "new output",
        Status::Idle => "idle",
    }
}

/// Single-cell Unicode icon for a coding harness ID or display name.
pub fn harness_icon(agent: &str) -> &'static str {
    match agent.trim().to_ascii_lowercase().as_str() {
        "claude" | "claude-code" | "claude_code" | "claudecode" | "claude code" => "✻",
        "codex" | "openai-codex" | "openai" => "⬡",
        "gemini" | "gemini-cli" | "gemini cli" => "✦",
        "antigravity" | "agy" | "antigravity-cli" => "▲",
        "opencode" | "open-code" | "herdr:opencode" | "oc" => "▣",
        "cursor" | "cursor-agent" | "cursor_agent" | "cursor-cli" => "▸",
        "pi" | "herdr:pi" | "pi-coding-agent" => "π",
        "kilo" | "kilo-code" | "kilo code" | "kilocode" | "herdr:kilo" => "◆",
        "muse" | "muse-code" | "muse-cli" => "♪",
        "deepseek" | "dsh" | "dsh-tui" => "◉",
        "kimi" | "kimi-cli" | "kimi-code" | "kimi code" => "☽",
        "copilot" | "github-copilot" | "ghcs" => "⊕",
        "grok" | "grok-build" => "⊘",
        "amp" | "amp-local" => "∆",
        "aider" => "◇",
        "cline" => "⊞",
        "qwen" | "qwen-code" | "qwen code" => "✧",
        "windsurf" => "≈",
        "goose" => "◊",
        "devin" | "devin-cli" | "devin cli" => "◈",
        "droid" => "■",
        "kiro" | "kiro-cli" => "◩",
        "roo" | "roo-code" => "▹",
        "crush" => "❖",
        "hermes" | "hermes-agent" => "»",
        "letta" | "letta-code" | "letta code" => "○",
        "vibe" | "vibe-acp" => "∿",
        "fx" | "fx-router" => "ƒ",
        "maki" => "◒",
        "mcode" => "▪",
        "omp" => "Ω",
        "qodercli" | "qoderclicn" | "qoder" | "qodercn" => "◧",
        _ => "◇",
    }
}

/// Accent color for a coding harness ID or display name.
pub fn harness_color(agent: &str) -> Color {
    match agent.trim().to_ascii_lowercase().as_str() {
        "claude" | "claude-code" | "claude_code" | "claudecode" | "claude code" => {
            Color::Rgb(0xd9, 0x77, 0x57)
        }
        "codex" | "openai-codex" | "openai" => TEAL,
        "gemini" | "gemini-cli" | "gemini cli" => Color::Rgb(0x8a, 0xb4, 0xf8),
        "antigravity" | "agy" | "antigravity-cli" => SERIES_COLORS[0],
        "opencode" | "open-code" | "herdr:opencode" | "oc" => GREEN,
        "cursor" | "cursor-agent" | "cursor_agent" | "cursor-cli" => TEAL,
        "pi" | "herdr:pi" | "pi-coding-agent" => SERIES_COLORS[1],
        "kilo" | "kilo-code" | "kilo code" | "kilocode" | "herdr:kilo" => YELLOW,
        "muse" | "muse-code" | "muse-cli" => Color::Rgb(0xf4, 0x72, 0xb6),
        "deepseek" | "dsh" | "dsh-tui" => Color::Rgb(0x6e, 0x8b, 0xff),
        "kimi" | "kimi-cli" | "kimi-code" | "kimi code" => LAVENDER,
        "copilot" | "github-copilot" | "ghcs" => SERIES_COLORS[3],
        "grok" | "grok-build" => TEXT,
        "amp" | "amp-local" => SERIES_COLORS[2],
        "aider" => GREEN,
        "cline" => TEAL,
        "qwen" | "qwen-code" | "qwen code" => SERIES_COLORS[1],
        "windsurf" => SERIES_COLORS[3],
        "goose" => YELLOW,
        "devin" | "devin-cli" | "devin cli" => SERIES_COLORS[3],
        "droid" => SERIES_COLORS[2],
        "kiro" | "kiro-cli" => SERIES_COLORS[1],
        "roo" | "roo-code" => RED,
        "crush" => Color::Rgb(0xf4, 0x72, 0xb6),
        "hermes" | "hermes-agent" => YELLOW,
        "letta" | "letta-code" | "letta code" => LAVENDER,
        "vibe" | "vibe-acp" => SERIES_COLORS[2],
        "fx" | "fx-router" => TEAL,
        "maki" => GREEN,
        "mcode" => BLUE,
        "omp" => MAUVE,
        "qodercli" | "qoderclicn" | "qoder" | "qodercn" => TEAL,
        _ => MAUVE,
    }
}

/// 3-stop RGB gradient interpolation: `0%` -> Green, `50%` -> Yellow, `100%` -> Red.
pub fn lerp_gradient_pct(pct: f64) -> Color {
    let clamped = pct.clamp(0.0, 100.0);
    let (c0, c1, t) = if clamped <= 50.0 {
        ((0x98, 0xc3, 0x79), (0xe5, 0xc0, 0x7b), clamped / 50.0)
    } else {
        (
            (0xe5, 0xc0, 0x7b),
            (0xe0, 0x6c, 0x75),
            (clamped - 50.0) / 50.0,
        )
    };
    let r = (c0.0 as f64 + (c1.0 as f64 - c0.0 as f64) * t).round() as u8;
    let g = (c0.1 as f64 + (c1.1 as f64 - c0.1 as f64) * t).round() as u8;
    let b = (c0.2 as f64 + (c1.2 as f64 - c0.2 as f64) * t).round() as u8;
    Color::Rgb(r, g, b)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gradient_endpoints_match_theme() {
        assert_eq!(lerp_gradient_pct(0.0), GREEN);
        assert_eq!(lerp_gradient_pct(50.0), YELLOW);
        assert_eq!(lerp_gradient_pct(100.0), RED);
    }

    #[test]
    fn harness_icons_are_single_cell_and_alias_consistent() {
        let canonical = [
            "claude",
            "codex",
            "gemini",
            "antigravity",
            "opencode",
            "cursor-agent",
            "pi",
            "kilo",
            "muse",
            "deepseek",
            "kimi",
            "kimi-cli",
            "copilot",
            "grok",
            "amp",
            "aider",
            "cline",
            "qwen",
            "windsurf",
            "goose",
            "devin",
            "droid",
            "kiro",
            "roo",
            "crush",
            "hermes",
            "letta",
            "vibe",
            "fx",
            "maki",
            "mcode",
            "omp",
            "qodercli",
            "unknown-agent",
        ];
        for agent in canonical {
            let icon = harness_icon(agent);
            assert_eq!(
                unicode_width::UnicodeWidthStr::width(icon),
                1,
                "harness icon for {agent} ({icon:?}) must be 1 display cell wide"
            );
        }

        // Aliases resolve to the same icon and color as their canonical harness.
        for (alias, canon) in [
            ("claude-code", "claude"),
            ("Claude Code", "claude"),
            ("openai-codex", "codex"),
            ("gemini-cli", "gemini"),
            ("agy", "antigravity"),
            ("open-code", "opencode"),
            ("cursor", "cursor-agent"),
            ("herdr:pi", "pi"),
            ("kilo-code", "kilo"),
            ("dsh", "deepseek"),
            ("kimi-code", "kimi"),
        ] {
            assert_eq!(harness_icon(alias), harness_icon(canon));
            assert_eq!(harness_color(alias), harness_color(canon));
        }

        // Core conversation harnesses have distinct icons.
        let core = [
            "claude",
            "codex",
            "gemini",
            "antigravity",
            "opencode",
            "cursor-agent",
            "pi",
            "kilo",
            "muse",
            "deepseek",
            "kimi",
        ];
        let mut seen = std::collections::HashSet::new();
        for agent in core {
            assert!(
                seen.insert(harness_icon(agent)),
                "duplicate icon for core harness {agent}"
            );
        }
    }
}
