# spaces

`spaces` manages tmux sessions, coding agents, git worktrees, and agent attention state from one control plane.

A Rust binary (`spaces`) handles the CLI, PTY hosting, and Ratatui terminal interface. A Bun TypeScript daemon (`spacesd`) owns state, SQLite storage, tmux operations, agent detection, telemetry, conversation indexing, and provider plugins. Both halves communicate over a Unix domain socket using NDJSON-RPC 2.0 with shared types generated from Rust via `ts-rs`.

## Requirements

- Rust toolchain (edition 2024) for building `spaces`
- [Bun](https://bun.sh) for running `spacesd`
- tmux for session, window, and popup management

## Install

### Build from source

```sh
bun install --frozen-lockfile
./build.sh
```

`./build.sh` builds `target/release/spaces` and symlinks it to `./spaces`.

### TPM

Add the plugin directory to `~/.tmux.conf`:

```tmux
set -g @plugin 'tmux-plugins/tpm'
set -g @plugin 'arhammahajan/spaces'
run '~/.tmux/plugins/tpm/tpm'
```

Press `prefix + I` to load it. On load, `tmux-spaces.tmux` locates `./target/release/spaces`, `./target/debug/spaces`, `./spaces`, or `spaces` on `PATH`. If none exist and `cargo` is installed, it runs `cargo build --release -p spaces-cli`.

### Manual tmux setup

Source the plugin script from `~/.tmux.conf`:

```tmux
run-shell /path/to/spaces/tmux-spaces.tmux
```

## Architecture and runtime files

![Unified spaces architecture](docs/unified-hub-tmux-arch.png)

The workspace splits responsibilities across two layers:

- `crates/spaces-types` defines domain models, IDs, OSC payloads, and RPC schemas, and exports 237 TypeScript bindings into `packages/types/src/generated/`.
- `crates/spaces-rpc` shares `DaemonEndpoint` discovery and validation, UDS NDJSON-RPC 2.0 framing, and the authenticated async `RpcClient` across all Rust binaries and crates.
- `crates/spaces-pty` runs the supervised `__pty-host` process with session/PGID isolation, a 1 MiB output replay ring, and OSC 7501 and OSC 7577 scanning.
- `crates/spaces-tui` implements the eight Ratatui views (`spaces`, `tabs`, `inbox`, `conversations`, `shared`, `worktrees`, `agents`, `usage`) and the embedded 7-panel monitor.
- `crates/spaces-cli` compiles the `spaces` binary.
- `packages/spacesd` runs the daemon, SQLite WAL database (`v5`), actor and lease state machine, tmux driver, screen arbitrator, resurrect engine, git/worktree/forge services, telemetry collectors, and 33 coding agent plugins.

By default, runtime state lives in `~/.spaces` (override with `--spaces-dir` or `SPACES_DIR`):

- `spaces.db` stores threads, leases, events, worktrees, usage records, imported legacy chats, and the FTS5 conversation index.
- `daemon.sock` serves authenticated NDJSON-RPC 2.0 connections.
- `daemon.endpoint.json` records the active daemon socket path, PID, boot ID, and auth token.
- `spacesd.log` captures daemon stdout and stderr logs.

See [docs/architecture.md](docs/architecture.md) for the full wire protocol, lease state machine, SQLite schema, 6-tier resurrect chain, and Go-to-Rust migration summary.

## Keybindings

`tmux-spaces.tmux` binds these keys in the `prefix` table:

| Key (default) | Command | Action |
| --- | --- | --- |
| `prefix + s` | `spaces popup` | Open the Spaces navigator |
| `prefix + i` | `spaces inbox` | Open the Attention Inbox |
| `prefix + y` | `spaces conversations` | Search and resume coding agent conversations |
| `prefix + U` | `spaces shared` | Browse shared MCP servers and skills |
| `prefix + u` | `spaces usage` | Open the Usage and Plan limits view |
| `prefix + T` | `spaces tabs` | Open the Tabs inspector for the current space |
| `prefix + c` | `spaces tabs --new` | Create a tab with an optional git worktree |
| `prefix + a` | `spaces agents` | Open the Agents launcher |
| `prefix + N` | `spaces popup --new` | Create a space with an optional git worktree |
| `prefix + W` | `spaces worktrees` | Open the Git worktrees manager |
| `prefix + ,` | `spaces popup --rename-window` | Open the one-line tab rename bar |
| `prefix + $` | `spaces popup --rename-space` | Open the one-line space rename bar |

## tmux options

Set any of these in `~/.tmux.conf` before sourcing `tmux-spaces.tmux`:

```tmux
set -g @spaces-key 's'                 # Navigator key
set -g @spaces-inbox-key 'i'           # Attention Inbox key
set -g @spaces-conversations-key 'y'   # Conversations search and resume key
set -g @spaces-shared-key 'U'          # Shared MCP and skills browser key
set -g @spaces-shared-dir ''           # Override shared directory (defaults to ~/.agents)
set -g @spaces-usage-key 'u'           # Usage and Plan limits key ('off' to disable)
set -g @spaces-tabs-key 'T'            # Tabs inspector key
set -g @spaces-new-tab-key 'c'         # New tab modal key ('off' to keep tmux default)
set -g @spaces-agents-key 'a'          # Agents launcher key
set -g @spaces-new-key 'N'             # New space modal key
set -g @spaces-worktrees-key 'W'       # Worktrees manager key
set -g @spaces-popup-width '86%'       # Popup width
set -g @spaces-popup-height '82%'      # Popup height
set -g @spaces-border 'rounded'        # Popup border style
set -g @spaces-pane-border 'on'        # Show agent and profile on top pane border
set -g @spaces-rename-popup 'on'       # Use one-line rename popups for ',' and '$'
set -g @spaces-detach-on-destroy 'off' # Switch to another space when the last pane closes
set -g @spaces-auto-restore 'on'       # Restore previously open spaces on fresh tmux start
```

The plugin sets `status-position bottom`, enables `allow-passthrough all` for terminal graphics inside popups, starts `spacesd` with `spaces daemon ensure`, and installs a `client-detached` autosave hook.

## Git worktrees

Create spaces or tabs backed by git worktrees from `prefix + N`, `prefix + c`, or the Spaces and Tabs popups. Both modals let you choose an existing worktree or create a new one.

When you leave the branch field empty, `spacesd` generates a branch name using the first available source in this order: explicit branch, tab or space name, active conversation title, active prompt, `<agent>-<adj>-<noun>`, or `<adj>-<noun>`. Press `Ctrl-g` to regenerate the suggestion, or `Ctrl-t` and `Alt-w` to toggle between existing and new worktree modes.

The Worktrees view (`prefix + W`) jumps to a worktree on `Enter`, runs dirty and unmerged safety checks before removing one on `x`, and prunes merged or stale worktrees on `p`. Managed worktrees default to `${XDG_DATA_HOME:-~/.local/share}/tmux-spaces/worktrees/<repo>/<name>` and can be overridden with `TMUX_SPACES_WORKTREE_DIR`, `TMUX_SPACES_DATA_DIR`, and `TMUX_SPACES_WORKTREE_PREFIX`.

## Status bar integration

Add `#{spaces_status}` to `status-right` or `status-left`:

```tmux
set -g status-right '#{spaces_status} %H:%M '
```

When `tmux-spaces.tmux` loads, it replaces `#{spaces_status}` with `#(<bin> status-bar)`. If neither status side contains `status-bar`, the plugin appends `#(<bin> status-bar)` to `status-right`.

`spaces status-bar` prints attention counts (`●2 ◐1 ✓3`) when panes need attention, are working, or finished, and prints nothing when all panes are idle.

## Hooks and pane status

`spacesd` tracks pane status from hooks, OSC 7501 status sequences, HMAC-signed OSC 7577 resume hints, OpenCode SSE streams, and manifest screen rules. It projects resolved status onto native tmux per-pane options so tmux formats and external scripts can read them directly:

- `@spaces_state` (`working`, `idle`, `done`, `blocked`, `error`)
- `@spaces_app` (canonical agent name)
- `@spaces_profile` (profile name when launched through a profile)
- `@spaces_kind` (blocker kind when blocked)
- `@spaces_msg` (short status detail)
- `@spaces_ts` (Unix millisecond timestamp)

## CLI reference

All commands accept `--spaces-dir <PATH>` and `--json`.

### Managed threads and PTYs

```sh
spaces spawn [--cwd DIR] [--profile P] [--space S] [--title T] [--model M] [-d|--detach] <AGENT> [-- ARGS...]
spaces attach [--takeover] [--read-only] [--no-replay] <THREAD_OR_PTY_ID>
spaces handoff --to <human|agent|system> [--id ID] [--force] [--reason R] <THREAD_ID>
spaces ls [--all]
```

`spawn` creates a thread in `spacesd`, starts a supervised PTY through `__pty-host`, and attaches by default unless `-d` is passed. `attach` replays up to 1 MiB of buffered output unless `--no-replay` is set. `handoff` transfers a thread's write lease between human, agent, and system actors.

### Spaces, panes, and automation

```sh
spaces space [list|current|new|switch|rename|close] ...
spaces panes [--session S]
spaces status [idle|working|done|blocked|error|failed|clear] [--app A] [--profile P] [--kind K] [--msg M] [--pane %N]
spaces status-bar [--plain] [--skip-autosave]
spaces next
spaces wait <TARGET> [--until needs_you|failed|done|working|idle|any] [--timeout 60s]
spaces prompt <TARGET> <TEXT...>
spaces read <TARGET> [--lines 200]
```

Running `spaces status` with no state argument prints `spacesd` daemon health. `spaces wait` polls a pane ID (such as `%12`) or space name until it enters the requested state or times out. `spaces next` jumps to the highest-priority pane in order of `needs_you`, `failed`, then `done`.

### Conversations, daemon, resurrect, and diagnostics

```sh
spaces search [QUERY] [--agent A] [--scope all|user|titles] [--cwd DIR] [--limit 25] [--include-archived] [--reindex] [--force-reindex]
spaces daemon <start|ensure|stop|restart|status|logs>
spaces resurrect <save|autosave|restore|auto-restore|list>
spaces doctor
spaces ping
spaces shell-init <zsh|bash|fish>
```

`spaces search` queries the SQLite FTS5 conversation index in `spacesd` across all supported coding agents. `spaces doctor` checks tmux, `spacesd`, server reachability, and active sessions.

### TUI views

```sh
spaces tui [--view spaces|tabs|inbox|conversations|shared|worktrees|agents|usage] [--new] [--monitor] [--query Q] [--target S]
spaces popup [--new] [--rename-space] [--rename-window] [--query Q] [--target S]
spaces tabs [--new] [--monitor] [-s|--session S] [-q|--query Q]
spaces inbox
spaces agents
spaces conversations [--query Q]
spaces shared [--dir DIR] [--query Q]
spaces worktrees
spaces usage
```

- **Tabs (`prefix + T`).** Displays a split inspector for every window and pane in the current space, with git branch and PR status, live foreground commands, full agent telemetry, and an embedded 7-panel monitor (`--monitor`).
- **Conversations (`prefix + y`).** Filters and searches conversations across all coding agents. Supports `@<agent>` inline filters, `Tab` and `Shift-Tab` to cycle agents, `Alt-c` for the current workspace, `Ctrl-s` to switch search scope, `Ctrl-a` to include archived chats, `Ctrl-r` to refresh, `Enter` to focus or resume, and `Ctrl-o` to open in a new tab.
- **Shared (`prefix + U`).** Searches shared MCP servers and skills from `~/.agents` and stowed agent config files. Press `Tab` to switch between all, MCP, and skills, `Enter` to inspect details, `Ctrl-o` to open the source file in your editor, and `Ctrl-r` to reload.
- **Usage (`prefix + u`).** Shows four tabs covering token usage, cost burndown, and per-profile plan limits. Press `1` through `4` or `Tab` to switch tabs, `r` to refresh, and `?` for the keybinding overlay.

## Development

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
./scripts/generate-types.sh --check
bun run typecheck
bun run test
```

Run `./scripts/generate-types.sh` after changing Rust types in `crates/spaces-types` to regenerate `packages/types/src/generated/`.

## Further documentation

- [docs/architecture.md](docs/architecture.md) documents the unified Rust and Bun architecture, wire protocol, SQLite schema, and Go-to-Rust migration summary.
- [docs/agent-plugins.md](docs/agent-plugins.md) explains the `HarnessPlugin` interface and how to add a new coding agent.
- [docs/features.md](docs/features.md) tracks shipped capabilities and planned work.
