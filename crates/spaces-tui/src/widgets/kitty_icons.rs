use std::collections::HashSet;
use std::io::{self, Write};
use std::process::Command;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use ratatui::style::{Color, Style};
use ratatui::text::Span;

/// Display width (in terminal columns) of a rendered harness icon.
/// At standard ~1:2 terminal cell aspect ratios, 4 columns x 2 rows is a crisp square.
pub const ICON_COLS: usize = 4;

/// Display height (in terminal rows) of a rendered harness icon.
pub const ICON_ROWS: usize = 2;

/// Base 24-bit Kitty graphics image ID (`"SP\0"` = `0x535000`) to avoid collisions with
/// low numeric IDs used by other terminal apps. Fits in 24-bit RGB foreground color.
const IMAGE_ID_BASE: u32 = 0x53_5000;

/// Maximum base64 payload bytes per Kitty graphics chunk.
const CHUNK_SIZE: usize = 4096;

/// Kitty graphics Unicode placeholder character (Plane 16 Private Use Area).
pub const PLACEHOLDER_CHAR: char = '\u{10EEEE}';

/// Combining diacritics for 0-based row/column indices from Kitty's official
/// `gen/rowcolumn-diacritics.txt`.
const ROW_COL_DIACRITICS: [char; 4] = [
    '\u{0305}', // 0: COMBINING OVERLINE
    '\u{030D}', // 1: COMBINING VERTICAL LINE ABOVE
    '\u{030E}', // 2: COMBINING DOUBLE VERTICAL LINE ABOVE
    '\u{0310}', // 3: COMBINING CANDRABINDU
];

/// Canonical embedded PNG brand icon identifier for each supported coding harness.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u32)]
pub enum HarnessIconId {
    Claude = 1,
    Codex = 2,
    Gemini = 3,
    Antigravity = 4,
    OpenCode = 5,
    Cursor = 6,
    Pi = 7,
    Kilo = 8,
    Muse = 9,
    DeepSeek = 10,
    Kimi = 11,
    Copilot = 12,
    Grok = 13,
    Amp = 14,
    Aider = 15,
    Cline = 16,
    Qwen = 17,
    Windsurf = 18,
    Goose = 19,
    Devin = 20,
    Droid = 21,
    Kiro = 22,
    Roo = 23,
    Crush = 24,
    Hermes = 25,
    Letta = 26,
    Vibe = 27,
    Fx = 28,
    Maki = 29,
    Mcode = 30,
    Omp = 31,
    QoderCli = 32,
    Default = 33,
}

impl HarnessIconId {
    /// Resolves any canonical harness ID, alias, or display name to its embedded icon.
    pub fn from_agent(agent: &str) -> Self {
        match agent.trim().to_ascii_lowercase().as_str() {
            "claude" | "claude-code" | "claude_code" | "claudecode" | "claude code" => Self::Claude,
            "codex" | "openai-codex" | "openai" => Self::Codex,
            "gemini" | "gemini-cli" | "gemini cli" => Self::Gemini,
            "antigravity" | "agy" | "antigravity-cli" => Self::Antigravity,
            "opencode" | "open-code" | "herdr:opencode" | "oc" => Self::OpenCode,
            "cursor" | "cursor-agent" | "cursor_agent" | "cursor-cli" => Self::Cursor,
            "pi" | "herdr:pi" | "pi-coding-agent" => Self::Pi,
            "kilo" | "kilo-code" | "kilo code" | "kilocode" | "herdr:kilo" => Self::Kilo,
            "muse" | "muse-code" | "muse-cli" => Self::Muse,
            "deepseek" | "dsh" | "dsh-tui" => Self::DeepSeek,
            "kimi" | "kimi-cli" | "kimi-code" | "kimi code" => Self::Kimi,
            "copilot" | "github-copilot" | "ghcs" => Self::Copilot,
            "grok" | "grok-build" => Self::Grok,
            "amp" | "amp-local" => Self::Amp,
            "aider" => Self::Aider,
            "cline" => Self::Cline,
            "qwen" | "qwen-code" | "qwen code" => Self::Qwen,
            "windsurf" => Self::Windsurf,
            "goose" => Self::Goose,
            "devin" | "devin-cli" | "devin cli" => Self::Devin,
            "droid" => Self::Droid,
            "kiro" | "kiro-cli" => Self::Kiro,
            "roo" | "roo-code" => Self::Roo,
            "crush" => Self::Crush,
            "hermes" | "hermes-agent" => Self::Hermes,
            "letta" | "letta-code" | "letta code" => Self::Letta,
            "vibe" | "vibe-acp" => Self::Vibe,
            "fx" | "fx-router" => Self::Fx,
            "maki" => Self::Maki,
            "mcode" => Self::Mcode,
            "omp" => Self::Omp,
            "qodercli" | "qoderclicn" | "qoder" | "qodercn" => Self::QoderCli,
            _ => Self::Default,
        }
    }

    /// Deterministic 24-bit Kitty graphics image ID for this harness icon.
    pub const fn image_id(self) -> u32 {
        IMAGE_ID_BASE + (self as u32)
    }

    /// 24-bit RGB foreground color encoding `self.image_id()` for Unicode placeholders.
    pub const fn fg_color(self) -> Color {
        let id = self.image_id();
        Color::Rgb(
            ((id >> 16) & 0xff) as u8,
            ((id >> 8) & 0xff) as u8,
            (id & 0xff) as u8,
        )
    }

    /// Embedded 64x64 transparent RGBA PNG bytes for this harness icon.
    pub const fn png_bytes(self) -> &'static [u8] {
        match self {
            Self::Claude => include_bytes!("../../assets/icons/claude.png"),
            Self::Codex => include_bytes!("../../assets/icons/codex.png"),
            Self::Gemini => include_bytes!("../../assets/icons/gemini.png"),
            Self::Antigravity => include_bytes!("../../assets/icons/antigravity.png"),
            Self::OpenCode => include_bytes!("../../assets/icons/opencode.png"),
            Self::Cursor => include_bytes!("../../assets/icons/cursor.png"),
            Self::Pi => include_bytes!("../../assets/icons/pi.png"),
            Self::Kilo => include_bytes!("../../assets/icons/kilo.png"),
            Self::Muse => include_bytes!("../../assets/icons/muse.png"),
            Self::DeepSeek => include_bytes!("../../assets/icons/deepseek.png"),
            Self::Kimi => include_bytes!("../../assets/icons/kimi.png"),
            Self::Copilot => include_bytes!("../../assets/icons/copilot.png"),
            Self::Grok => include_bytes!("../../assets/icons/grok.png"),
            Self::Amp => include_bytes!("../../assets/icons/amp.png"),
            Self::Aider => include_bytes!("../../assets/icons/aider.png"),
            Self::Cline => include_bytes!("../../assets/icons/cline.png"),
            Self::Qwen => include_bytes!("../../assets/icons/qwen.png"),
            Self::Windsurf => include_bytes!("../../assets/icons/windsurf.png"),
            Self::Goose => include_bytes!("../../assets/icons/goose.png"),
            Self::Devin => include_bytes!("../../assets/icons/devin.png"),
            Self::Droid => include_bytes!("../../assets/icons/droid.png"),
            Self::Kiro => include_bytes!("../../assets/icons/kiro.png"),
            Self::Roo => include_bytes!("../../assets/icons/roo.png"),
            Self::Crush => include_bytes!("../../assets/icons/crush.png"),
            Self::Hermes => include_bytes!("../../assets/icons/hermes.png"),
            Self::Letta => include_bytes!("../../assets/icons/letta.png"),
            Self::Vibe => include_bytes!("../../assets/icons/vibe.png"),
            Self::Fx => include_bytes!("../../assets/icons/fx.png"),
            Self::Maki => include_bytes!("../../assets/icons/maki.png"),
            Self::Mcode => include_bytes!("../../assets/icons/mcode.png"),
            Self::Omp => include_bytes!("../../assets/icons/omp.png"),
            Self::QoderCli => include_bytes!("../../assets/icons/qodercli.png"),
            Self::Default => include_bytes!("../../assets/icons/default.png"),
        }
    }
}

/// Builds the Kitty Unicode placeholder spans for one row (`0..ICON_ROWS`) of an icon.
pub fn placeholder_row_spans(icon: HarnessIconId, row: usize) -> Vec<Span<'static>> {
    debug_assert!(row < ICON_ROWS);
    let row_mark = ROW_COL_DIACRITICS[row.min(ICON_ROWS - 1)];
    let style = Style::default().fg(icon.fg_color());
    (0..ICON_COLS)
        .map(|col| {
            let mut cell = String::with_capacity(8);
            cell.push(PLACEHOLDER_CHAR);
            cell.push(row_mark);
            cell.push(ROW_COL_DIACRITICS[col]);
            Span::styled(cell, style)
        })
        .collect()
}

/// Encodes a Kitty graphics APC payload, optionally wrapped in tmux DCS passthrough.
fn wrap_apc(payload: &str, in_tmux: bool) -> String {
    if in_tmux {
        format!("\x1bPtmux;\x1b\x1b_G{payload}\x1b\x1b\\\x1b\\")
    } else {
        format!("\x1b_G{payload}\x1b\\")
    }
}

/// Encodes the quiet Kitty graphics upload + virtual Unicode placeholder placement (`U=1`)
/// escape sequence(s) for `icon`.
pub fn encode_upload_command(icon: HarnessIconId, in_tmux: bool) -> String {
    let encoded = BASE64.encode(icon.png_bytes());
    let bytes = encoded.as_bytes();
    let id = icon.image_id();
    let total_chunks = bytes.len().div_ceil(CHUNK_SIZE).max(1);
    let mut out = String::with_capacity(encoded.len() + total_chunks * 64);

    for (idx, chunk) in bytes.chunks(CHUNK_SIZE).enumerate() {
        let chunk_str = std::str::from_utf8(chunk).expect("base64 is valid ASCII");
        let more = usize::from(idx + 1 < total_chunks);
        let payload = if idx == 0 && total_chunks == 1 {
            format!("a=T,U=1,q=2,f=100,C=1,i={id},c={ICON_COLS},r={ICON_ROWS};{chunk_str}")
        } else if idx == 0 {
            format!("a=T,U=1,q=2,f=100,C=1,i={id},c={ICON_COLS},r={ICON_ROWS},m={more};{chunk_str}")
        } else {
            format!("m={more};{chunk_str}")
        };
        out.push_str(&wrap_apc(&payload, in_tmux));
    }
    out
}

/// Encodes the quiet Kitty graphics delete command freeing image `icon` and its placements.
pub fn encode_delete_command(icon: HarnessIconId, in_tmux: bool) -> String {
    let payload = format!("a=d,d=I,i={},q=2", icon.image_id());
    wrap_apc(&payload, in_tmux)
}

/// Manages lazy Kitty graphics PNG uploads and clean teardown for a TUI session.
#[derive(Debug, Default)]
pub struct KittyIconSession {
    enabled: bool,
    in_tmux: bool,
    uploaded: HashSet<HarnessIconId>,
}

impl KittyIconSession {
    /// Detects whether the active terminal (directly or behind tmux) supports the
    /// Kitty graphics protocol with Unicode placeholders.
    pub fn detect() -> Self {
        let in_tmux = std::env::var_os("TMUX").is_some_and(|v| !v.is_empty());

        if let Ok(override_val) = std::env::var("SPACES_KITTY_ICONS") {
            let enabled = matches!(
                override_val.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "on" | "yes"
            );
            return Self {
                enabled,
                in_tmux,
                uploaded: HashSet::new(),
            };
        }

        let enabled = detect_kitty_graphics_support(in_tmux);
        Self {
            enabled,
            in_tmux,
            uploaded: HashSet::new(),
        }
    }

    pub const fn is_enabled(&self) -> bool {
        self.enabled
    }

    /// Lazily uploads PNGs for any harness in `agents` not yet uploaded in this session.
    pub fn sync_agents<'a, W: Write>(
        &mut self,
        out: &mut W,
        agents: impl IntoIterator<Item = &'a str>,
    ) -> io::Result<()> {
        if !self.enabled {
            return Ok(());
        }
        let mut wrote = false;
        for agent in agents {
            let icon = HarnessIconId::from_agent(agent);
            if self.uploaded.insert(icon) {
                let seq = encode_upload_command(icon, self.in_tmux);
                out.write_all(seq.as_bytes())?;
                wrote = true;
            }
        }
        if wrote {
            out.flush()?;
        }
        Ok(())
    }

    /// Deletes all icons uploaded during this session so the terminal frees their buffers.
    pub fn cleanup<W: Write>(&mut self, out: &mut W) -> io::Result<()> {
        if !self.enabled || self.uploaded.is_empty() {
            return Ok(());
        }
        for icon in self.uploaded.drain() {
            let seq = encode_delete_command(icon, self.in_tmux);
            out.write_all(seq.as_bytes())?;
        }
        out.flush()
    }
}

fn env_mentions_kitty_protocol() -> bool {
    if std::env::var_os("KITTY_WINDOW_ID").is_some_and(|v| !v.is_empty())
        || std::env::var_os("KITTY_PID").is_some_and(|v| !v.is_empty())
        || std::env::var_os("GHOSTTY_RESOURCES_DIR").is_some_and(|v| !v.is_empty())
    {
        return true;
    }
    if let Ok(term) = std::env::var("TERM") {
        let lower = term.to_ascii_lowercase();
        if lower.contains("kitty") || lower.contains("ghostty") {
            return true;
        }
    }
    if let Ok(prog) = std::env::var("TERM_PROGRAM") {
        let lower = prog.to_ascii_lowercase();
        if matches!(lower.as_str(), "kitty" | "ghostty" | "wezterm") {
            return true;
        }
    }
    false
}

fn detect_kitty_graphics_support(in_tmux: bool) -> bool {
    if env_mentions_kitty_protocol() {
        return true;
    }
    if !in_tmux {
        return false;
    }
    // Inside a tmux popup, $TERM is usually `tmux-256color` and KITTY_WINDOW_ID may
    // not be propagated; inspect the attached tmux client's outer terminal name/type.
    let Ok(output) = Command::new("tmux")
        .args([
            "display-message",
            "-p",
            "#{client_termname} #{client_termtype}",
        ])
        .output()
    else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    let info = String::from_utf8_lossy(&output.stdout).to_ascii_lowercase();
    info.contains("kitty") || info.contains("ghostty") || info.contains("wezterm")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_embedded_icons_are_valid_pngs_with_unique_ids() {
        let all = [
            HarnessIconId::Claude,
            HarnessIconId::Codex,
            HarnessIconId::Gemini,
            HarnessIconId::Antigravity,
            HarnessIconId::OpenCode,
            HarnessIconId::Cursor,
            HarnessIconId::Pi,
            HarnessIconId::Kilo,
            HarnessIconId::Muse,
            HarnessIconId::DeepSeek,
            HarnessIconId::Kimi,
            HarnessIconId::Copilot,
            HarnessIconId::Grok,
            HarnessIconId::Amp,
            HarnessIconId::Aider,
            HarnessIconId::Cline,
            HarnessIconId::Qwen,
            HarnessIconId::Windsurf,
            HarnessIconId::Goose,
            HarnessIconId::Devin,
            HarnessIconId::Droid,
            HarnessIconId::Kiro,
            HarnessIconId::Roo,
            HarnessIconId::Crush,
            HarnessIconId::Hermes,
            HarnessIconId::Letta,
            HarnessIconId::Vibe,
            HarnessIconId::Fx,
            HarnessIconId::Maki,
            HarnessIconId::Mcode,
            HarnessIconId::Omp,
            HarnessIconId::QoderCli,
            HarnessIconId::Default,
        ];
        let mut ids = HashSet::new();
        for icon in all {
            assert!(
                ids.insert(icon.image_id()),
                "duplicate image_id for {icon:?}"
            );
            assert!(
                icon.image_id() <= 0x00ff_ffff,
                "image_id must fit in 24-bit RGB"
            );
            let bytes = icon.png_bytes();
            assert!(
                bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
                "embedded asset for {icon:?} is not a PNG"
            );
        }
    }

    #[test]
    fn placeholder_cells_have_unit_width_and_expected_diacritics() {
        let row0 = placeholder_row_spans(HarnessIconId::Claude, 0);
        let row1 = placeholder_row_spans(HarnessIconId::Claude, 1);
        assert_eq!(row0.len(), ICON_COLS);
        assert_eq!(row1.len(), ICON_COLS);
        assert_eq!(row0[0].content, "\u{10EEEE}\u{0305}\u{0305}");
        assert_eq!(row0[1].content, "\u{10EEEE}\u{0305}\u{030D}");
        assert_eq!(row0[2].content, "\u{10EEEE}\u{0305}\u{030E}");
        assert_eq!(row0[3].content, "\u{10EEEE}\u{0305}\u{0310}");
        assert_eq!(row1[0].content, "\u{10EEEE}\u{030D}\u{0305}");
        assert_eq!(row1[3].content, "\u{10EEEE}\u{030D}\u{0310}");

        for span in row0.iter().chain(row1.iter()) {
            assert_eq!(
                unicode_width::UnicodeWidthStr::width(span.content.as_ref()),
                1,
                "placeholder cell must have display width 1 for ratatui grid alignment"
            );
            assert_eq!(span.style.fg, Some(HarnessIconId::Claude.fg_color()));
        }
    }

    #[test]
    fn upload_and_delete_sequences_wrap_for_tmux_and_deduplicate() {
        let mut session = KittyIconSession {
            enabled: true,
            in_tmux: true,
            uploaded: HashSet::new(),
        };
        let mut buf = Vec::new();
        session
            .sync_agents(&mut buf, ["claude", "claude-code", "codex"])
            .unwrap();
        let text = String::from_utf8(buf).unwrap();
        assert!(text.contains("\x1bPtmux;\x1b\x1b_Ga=T,U=1,q=2,f=100,C=1,"));
        assert!(text.contains(&format!("i={},", HarnessIconId::Claude.image_id())));
        assert!(text.contains(&format!("i={},", HarnessIconId::Codex.image_id())));
        // Alias "claude-code" must not trigger a second upload.
        assert_eq!(session.uploaded.len(), 2);

        // Second sync for already-uploaded agents writes nothing.
        let mut buf2 = Vec::new();
        session.sync_agents(&mut buf2, ["claude"]).unwrap();
        assert!(buf2.is_empty());

        // Cleanup frees both uploaded images.
        let mut del = Vec::new();
        session.cleanup(&mut del).unwrap();
        let del_text = String::from_utf8(del).unwrap();
        assert!(del_text.contains(&format!(
            "\x1bPtmux;\x1b\x1b_Ga=d,d=I,i={},q=2\x1b\x1b\\\x1b\\",
            HarnessIconId::Claude.image_id()
        )));
        assert!(del_text.contains(&format!(
            "\x1bPtmux;\x1b\x1b_Ga=d,d=I,i={},q=2\x1b\x1b\\\x1b\\",
            HarnessIconId::Codex.image_id()
        )));
        assert!(session.uploaded.is_empty());
    }
}
