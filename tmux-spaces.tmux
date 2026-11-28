#!/usr/bin/env bash
# tmux-spaces TPM plugin entrypoint (thin wrapper around Rust `spaces` + `spacesd`).
#
# - Binds configurable keys to display-popup views backed by the shared Ratatui TUI.
# - Interpolates #{spaces_status} in status-right/status-left to `spaces status-bar`.
set -u

CURRENT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

find_bin() {
	if [ -x "$CURRENT_DIR/target/release/spaces" ]; then
		printf '%s\n' "$CURRENT_DIR/target/release/spaces"
		return 0
	fi
	if [ -x "$CURRENT_DIR/target/debug/spaces" ]; then
		printf '%s\n' "$CURRENT_DIR/target/debug/spaces"
		return 0
	fi
	if [ -x "$CURRENT_DIR/spaces" ]; then
		printf '%s\n' "$CURRENT_DIR/spaces"
		return 0
	fi
	if command -v spaces >/dev/null 2>&1; then
		command -v spaces
		return 0
	fi
	if command -v cargo >/dev/null 2>&1 && [ -f "$CURRENT_DIR/Cargo.toml" ]; then
		if (cd "$CURRENT_DIR" && cargo build --release -p spaces-cli >/dev/null 2>&1); then
			printf '%s\n' "$CURRENT_DIR/target/release/spaces"
			return 0
		fi
	fi
	return 1
}

BIN="$(find_bin || true)"
if [ -z "${BIN:-}" ]; then
	echo "tmux-spaces: spaces binary not found (expected ./target/release/spaces, ./spaces, or on PATH)" >&2
	echo "tmux-spaces: run ./build.sh in the plugin directory, then reload tmux" >&2
	exit 1
fi

# Read a global tmux option with a fallback default.
get_tmux_option() {
	local option="$1" default_value="$2" value=""
	value="$(tmux show-option -gqv "$option" 2>/dev/null || true)"
	if [ -z "$value" ]; then
		printf '%s\n' "$default_value"
	else
		printf '%s\n' "$value"
	fi
}

SPACES_KEY="$(get_tmux_option "@spaces-key" "s")"
SPACES_AGENTS_KEY="$(get_tmux_option "@spaces-agents-key" "a")"
SPACES_NEW_KEY="$(get_tmux_option "@spaces-new-key" "N")"
SPACES_WORKTREES_KEY="$(get_tmux_option "@spaces-worktrees-key" "W")"
SPACES_INBOX_KEY="$(get_tmux_option "@spaces-inbox-key" "i")"
SPACES_CHATS_KEY="$(get_tmux_option "@spaces-conversations-key" "y")"
SPACES_SHARED_KEY="$(get_tmux_option "@spaces-shared-key" "u")"
SPACES_SHARED_DIR="$(get_tmux_option "@spaces-shared-dir" "")"
SPACES_TABS_KEY="$(get_tmux_option "@spaces-tabs-key" "T")"
SPACES_NEW_TAB_KEY="$(get_tmux_option "@spaces-new-tab-key" "c")"
SPACES_USAGE_KEY="$(get_tmux_option "@spaces-usage-key" "U")"
POPUP_WIDTH="$(get_tmux_option "@spaces-popup-width" "86%")"
POPUP_HEIGHT="$(get_tmux_option "@spaces-popup-height" "82%")"
POPUP_BORDER="$(get_tmux_option "@spaces-border" "rounded")"

tmux set-option -g status-position bottom

# Keep tmux attached and switch to the most recently active remaining space
# when all panes/tabs of the current space are closed.
DETACH_ON_DESTROY="$(get_tmux_option "@spaces-detach-on-destroy" "off")"
tmux set-option -g detach-on-destroy "$DETACH_ON_DESTROY"

# Show the active coding agent (and profile) on top of every pane.
PANE_BORDER="$(get_tmux_option "@spaces-pane-border" "on")"
if [ "$PANE_BORDER" = "on" ] || [ "$PANE_BORDER" = "1" ] || [ "$PANE_BORDER" = "true" ]; then
	tmux set-option -gw pane-border-status top
	tmux set-option -gw pane-border-format " #{?#{@spaces_app},#{@spaces_app}#{?#{@spaces_profile}, — #{@spaces_profile},},#{pane_current_command}} "
fi

# Stabilize full-screen coding harness TUIs inside tmux.
tmux set-option -gq allow-passthrough on
term_features="$(tmux show-options -s terminal-features 2>/dev/null || true)"
case "$term_features" in
	*'xterm*:sync'*) ;;
	*) tmux set-option -as terminal-features ",xterm*:sync:RGB:usstyle:hyperlinks:extkeys" 2>/dev/null || true ;;
esac
term_overrides="$(tmux show-options -s terminal-overrides 2>/dev/null || true)"
case "$term_overrides" in
	*'Cmg@'*) ;;
	*) tmux set-option -as terminal-overrides ",*:Enmg@:Dsmg@:Cmg@:Clmg@" 2>/dev/null || true ;;
esac

tmux bind-key "$SPACES_KEY" display-popup -E -w "$POPUP_WIDTH" -h "$POPUP_HEIGHT" -b "$POPUP_BORDER" "$BIN popup"
tmux bind-key "$SPACES_AGENTS_KEY" display-popup -E -w "$POPUP_WIDTH" -h "$POPUP_HEIGHT" -b "$POPUP_BORDER" "$BIN agents"
tmux bind-key "$SPACES_NEW_KEY" display-popup -E -w "$POPUP_WIDTH" -h "$POPUP_HEIGHT" -b "$POPUP_BORDER" "$BIN popup --new"
tmux bind-key "$SPACES_WORKTREES_KEY" display-popup -E -w "$POPUP_WIDTH" -h "$POPUP_HEIGHT" -b "$POPUP_BORDER" "$BIN worktrees"
tmux bind-key "$SPACES_INBOX_KEY" display-popup -E -w "$POPUP_WIDTH" -h "$POPUP_HEIGHT" -b "$POPUP_BORDER" "$BIN inbox"
tmux bind-key "$SPACES_CHATS_KEY" display-popup -E -w "$POPUP_WIDTH" -h "$POPUP_HEIGHT" -b "$POPUP_BORDER" "$BIN conversations"
if [ -n "$SPACES_SHARED_DIR" ]; then
	tmux bind-key "$SPACES_SHARED_KEY" display-popup -E -w "$POPUP_WIDTH" -h "$POPUP_HEIGHT" -b "$POPUP_BORDER" "$BIN shared --dir \"$SPACES_SHARED_DIR\""
else
	tmux bind-key "$SPACES_SHARED_KEY" display-popup -E -w "$POPUP_WIDTH" -h "$POPUP_HEIGHT" -b "$POPUP_BORDER" "$BIN shared"
fi
tmux bind-key "$SPACES_TABS_KEY" display-popup -E -w "$POPUP_WIDTH" -h "$POPUP_HEIGHT" -b "$POPUP_BORDER" "$BIN tabs"
if [ "$SPACES_NEW_TAB_KEY" != "off" ]; then
	tmux bind-key "$SPACES_NEW_TAB_KEY" display-popup -E -w "$POPUP_WIDTH" -h "$POPUP_HEIGHT" -b "$POPUP_BORDER" "$BIN tabs --new"
fi
if [ "$SPACES_USAGE_KEY" != "off" ]; then
	tmux bind-key "$SPACES_USAGE_KEY" display-popup -E -w "$POPUP_WIDTH" -h "$POPUP_HEIGHT" -b "$POPUP_BORDER" "$BIN usage"
fi

# Non-blocking 1-line bottom-bar rename popups for tabs (,) and spaces ($).
RENAME_POPUP="$(get_tmux_option "@spaces-rename-popup" "on")"
if [ "$RENAME_POPUP" = "on" ] || [ "$RENAME_POPUP" = "1" ] || [ "$RENAME_POPUP" = "true" ]; then
	tmux bind-key "," display-popup -E -B -x 0 -y "#{?#{==:#{status-position},top},0,#{client_height}}" -w "100%" -h 1 -s "bg=#181825,fg=#cdd6f4" "$BIN popup --rename-window"
	tmux bind-key "\$" display-popup -E -B -x 0 -y "#{?#{==:#{status-position},top},0,#{client_height}}" -w "100%" -h 1 -s "bg=#181825,fg=#cdd6f4" "$BIN popup --rename-space"
fi

# Interpolate #{spaces_status} to the live badge command.
for side in status-right status-left; do
	current="$(tmux show-option -gqv "$side" 2>/dev/null || true)"
	case "$current" in
		*'#{spaces_status}'*)
			updated="${current//'#{spaces_status}'/'#('"${BIN}"' status-bar)'}"
			tmux set-option -gq "$side" "$updated"
			;;
	esac
done

right="$(tmux show-option -gqv "status-right" 2>/dev/null || true)"
left="$(tmux show-option -gqv "status-left" 2>/dev/null || true)"
case "$right$left" in
	*'status-bar'*) ;;
	*) tmux set-option -gqa status-right " #($BIN status-bar)" ;;
esac

# Persist running spaces on detach and auto-restore on fresh tmux server start via spacesd.
SPACES_DIR_RESOLVED="${SPACES_DIR:-$HOME/.spaces}"
SPACESD_CLI="$CURRENT_DIR/packages/spacesd/src/client/cli.ts"
BUN_BIN="$(command -v bun 2>/dev/null || ([ -x "$HOME/.bun/bin/bun" ] && printf '%s' "$HOME/.bun/bin/bun") || true)"
if [ -n "$BUN_BIN" ] && [ -f "$SPACESD_CLI" ]; then
	AUTOSAVE_CMD="if [ -S \"$SPACES_DIR_RESOLVED/daemon.sock\" ]; then \"$BUN_BIN\" run \"$SPACESD_CLI\" resurrect autosave --force; fi"
	AUTORESTORE_CMD="if [ -S \"$SPACES_DIR_RESOLVED/daemon.sock\" ]; then \"$BUN_BIN\" run \"$SPACESD_CLI\" resurrect auto-restore; fi"

	tmux set-hook -g "client-detached[90]" "run-shell -b '$AUTOSAVE_CMD'" 2>/dev/null || true

	AUTO_RESTORE="$(get_tmux_option "@spaces-auto-restore" "on")"
	if [ "$AUTO_RESTORE" = "on" ] || [ "$AUTO_RESTORE" = "1" ] || [ "$AUTO_RESTORE" = "true" ]; then
		RESTORED_STATE="$(tmux show-option -gqv "@spaces_restored" 2>/dev/null || true)"
		if [ -z "$RESTORED_STATE" ]; then
			tmux set-option -gq "@spaces_restored" "pending" 2>/dev/null || true
			tmux run-shell -b "$AUTORESTORE_CMD" 2>/dev/null || true
		fi
	fi
fi
