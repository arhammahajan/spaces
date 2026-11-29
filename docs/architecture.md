# Unified architecture and Go-to-Rust migration

`spaces` splits terminal I/O and control-plane state across two layers. Rust owns bytes in the CLI, PTY host, and Ratatui terminal interface. TypeScript on Bun (`spacesd`) owns state, persistence, tmux orchestration, status detection, telemetry, conversation indexing, and coding agent plugins. Rust structs in `crates/spaces-types` are the single source of truth for every domain type and RPC message, and `ts-rs` exports matching TypeScript definitions into `packages/types/src/generated/`.

![Unified spaces architecture](unified-hub-tmux-arch.png)

## System overview

```mermaid
flowchart LR
  subgraph Mux["Thin multiplexer entrypoints"]
    TMUX["tmux-spaces.tmux\npopups call spaces tui\nstatus-line calls spaces status-bar"]
    FUTURE["Planned kitty / zellij wrappers"]
  end

  subgraph Rust["Rust workspace (crates/)"]
    CLI["spaces-cli\nCLI commands, __pty-host,\n__shim, __space-hooks"]
    TUI["spaces-tui (Ratatui)\n8 views, 7 modals,\n7-panel monitor, charts"]
    PTY["spaces-pty\nopenpty, 1 MiB replay ring,\nOSC 7501 & 7577 scanner"]
    RPC_CRATE["spaces-rpc\nDaemonEndpoint, NDJSON framing,\nauthenticated RpcClient"]
    TYPES["spaces-types\n237 structs/enums\nserde + ts-rs"]
  end

  subgraph Daemon["spacesd (packages/spacesd on Bun)"]
    RPC["UDS NDJSON-RPC 2.0 server\n~/.spaces/daemon.sock (0600)"]
    CORE["ThreadActorRegistry,\nLeaseMachine, EventBus, HMAC"]
    SUB["drivers, detection, hooks,\nresurrect, git, worktree, forge,\nshared, conversations, telemetry"]
    PLUG["33 HarnessPlugin providers\n+ colocated headless executors"]
    DB[("SQLite WAL v5\n~/.spaces/spaces.db")]
  end

  TMUX & FUTURE --> CLI
  CLI --> TUI
  CLI --> PTY
  CLI & TUI & PTY --> RPC_CRATE --> TYPES
  RPC_CRATE <-->|"NDJSON-RPC 2.0"| RPC
  RPC --> CORE --> DB
  RPC --> SUB --> DB
  SUB --> PLUG
```

## Shared types and wire protocol

`crates/spaces-types` has no OS or async runtime dependencies. It defines every shared type using `serde` and `ts-rs` and exports 237 TypeScript files into `packages/types/src/generated/` plus a sorted barrel at `packages/types/src/index.ts`.

All wire contracts follow three conventions:

- **Uniform `snake_case` keys.** Wire fields across Rust and TypeScript use `snake_case` without legacy camelCase aliases.
- **JSON-safe 64-bit numbers.** `TimestampMs`, `Epoch`, `Seq`, token counts, and byte offsets use `#[ts(type = "number")]` so `JSON.parse` and `JSON.stringify` match generated TypeScript types without `bigint` or `JsonValue`.
- **CI drift enforcement.** `./scripts/generate-types.sh --check` runs `cargo test -p spaces-types --lib export_bindings` and fails if committed files in `packages/types/src` differ from Rust definitions.

Key protocol constants live in [`crates/spaces-types/src/lib.rs`](../crates/spaces-types/src/lib.rs):

| Constant | Value | Purpose |
| --- | --- | --- |
| `PROTOCOL_VERSION` | `1` | Checked during `rpc.auth` handshake |
| `OSC_STATUS_CODE` | `7501` | Pane status escape sequence (`OscStatus`) |
| `OSC_RESUME_HINT_CODE` | `7577` | Authenticated resume hint sequence (`OscResumeHint`) |
| `PTY_REPLAY_RING_BYTES` | `1048576` (1 MiB) | Per-PTY output buffer replayed on attach |
| `SPACES_CONFIG_DIR_NAME` | `.spaces` | Default runtime root under `$HOME` |

Clients connect to `~/.spaces/daemon.sock` (mode `0600`) and send newline-delimited JSON-RPC 2.0 frames capped at 1 MiB. Every Rust consumer (`spaces-cli`, `spaces-pty`, and `spaces-tui`) shares endpoint resolution, protocol validation (`ndjson-rpc/uds`), NDJSON framing, and `rpc.auth` handshakes through [`crates/spaces-rpc`](../crates/spaces-rpc/src/lib.rs). Every connection authenticates first with `rpc.auth` using the bearer token from `~/.spaces/daemon.endpoint.json` (mode `0600`) and identifies its `RpcClientKind` (`cli`, `tui`, `pty_host`, `hook_client`, or `mcp`).

The daemon exposes 61 RPC methods grouped by domain:

- **Session and daemon.** `rpc.auth`, `daemon.ping`, `daemon.status`.
- **Threads, turns, leases, and mailbox.** `thread.*`, `turn.*`, `lease.*`, `mailbox.*`.
- **Events.** `event.subscribe`, `event.unsubscribe`, `event.tail`, plus live `event.push` notifications.
- **PTY streaming.** `pty.spawn`, `pty.attach`, `pty.detach`, `pty.input`, `pty.resize`, `pty.kill`, plus `pty.output` (base64 chunks), `pty.osc`, and `pty.exit` notifications.
- **Backend queries and mutations.** `backend.exec` (typed `BackendVerb` union), `backend.spaces.list`, `backend.exited.list`, `backend.outcomes.list`, `backend.hook_detail.get`, `backend.harnesses.list`, `backend.telemetry.get`, `backend.usage.get`, `backend.usage_limits.get`, `backend.conversations.{list,search,titles,reindex}`, `backend.shared.list`, `backend.worktrees.list`, `backend.status_bar.get`.
- **Worktrees, git, forge, hooks, and resurrect.** `worktree.*`, `git.{status,diff,branches}`, `forge.{status,pr_list}`, `hook.{emit,record_outcome,remove_outcome}`, `resurrect.{autosave,auto_restore}`.

Application error codes distinguish authorization failures (`-32001`), stale lease epochs (`-32002`), missing records (`-32003`), lease ownership conflicts (`-32004`), and event replay gaps (`-32005`).

## Daemon core and SQLite WAL store

`packages/spacesd/src/server/daemon.ts` manages the single-instance daemon lifecycle inside `~/.spaces` (mode `0700`, overrideable via `SPACES_DIR` or `--spaces-dir`). Startup acquires `daemon.lock`, cleans stale sockets only when the recorded PID is dead, binds `daemon.sock` (`0600`), and writes `daemon.endpoint.json` (`0600`) with `{ version, protocol, pid, uid, socket, token, boot_id, started_ms }`. On `SIGTERM` or `SIGINT`, the daemon stops accepting connections, drains active thread actors, runs `PRAGMA wal_checkpoint(TRUNCATE)`, closes SQLite, and removes the socket and endpoint files.

### Unified SQLite WAL schema

[`packages/spacesd/src/store/schema.ts`](../packages/spacesd/src/store/schema.ts) opens `~/.spaces/spaces.db` (`0600`) with `journal_mode=WAL`, `busy_timeout=5000`, `synchronous=NORMAL`, and `foreign_keys=ON`. Versioned migrations (`v1` through `v5`) consolidate all prior Go JSON files, hook spools, and separate SQLite databases into one store:

| Migration | Tables | Responsibility |
| --- | --- | --- |
| `v1` | `threads`, `leases`, `lease_transitions`, `turns`, `events`, `seen_events`, `mailbox`, `subscriptions`, `outcomes`, `hook_panes`, `conversation_overlay`, `resurrect_spaces`, `resurrect_open_state`, `pane_hmac_tokens`, `verified_resume_hints` | Control plane, fenced leases, event bus, hooks and outcomes, conversation overlay, resurrect snapshots, and HMAC resume tokens |
| `v2` | `worktrees` | Managed git worktree metadata (replaced `worktrees.json` and `flock`) |
| `v3` | `usage_files`, `usage_records`, `usage_meta` | Incremental FNV-1a usage scan cache, 92-day token records, and cached usage report |
| `v4` | `conversation_sources`, `conversation_messages`, `conversation_fts` | Persistent incremental SQLite FTS5 index (`unicode61 remove_diacritics 2`, `bm25()`) |
| `v5` | `conversation_imports`, `conversation_import_messages` | Migrated legacy harness conversation history preserved across reindexes |

### Serial actors, fenced leases, event bus, and HMAC verification

- **Per-thread serial actors.** [`packages/spacesd/src/core/actor.ts`](../packages/spacesd/src/core/actor.ts) runs a FIFO async queue per `thread_id` in `ThreadActorRegistry`. Operations on the same thread never interleave, while distinct threads progress in parallel.
- **Fenced lease FSM.** [`packages/spacesd/src/core/lease-fsm.ts`](../packages/spacesd/src/core/lease-fsm.ts) coordinates write ownership across human, agent, and system actors. Every transition updates `leases`, appends `lease_transitions`, updates `threads.epoch`, and writes `LeaseChanged` in one SQLite transaction. Mutating calls (`turn.send`, `pty.input`, `lease.yield`) require a matching owner and current `epoch`.

```mermaid
stateDiagram-v2
  [*] --> unowned
  unowned --> owned : claim (epoch + 1)
  owned --> unowned : yield (epoch + 1)
  owned --> draining : graceful handoff
  draining --> stopping_and_flushing : drained
  owned --> cancelling : cancel or preempt
  draining --> cancelling : cancel or timeout
  cancelling --> stopping_and_flushing : cancelled
  stopping_and_flushing --> owned : flushed to target (epoch + 1)
  stopping_and_flushing --> unowned : flushed to release (epoch + 1)
```

- **Monotonic event bus.** [`packages/spacesd/src/core/event-bus.ts`](../packages/spacesd/src/core/event-bus.ts) assigns monotonic `seq` values per `boot_id`, deduplicates event IDs through `seen_events`, trims old replay rows, fans out live `event.push` frames to filtered subscribers, and emits `GapReloadRequired` when a client reconnects with an expired cursor or a different `boot_id`.
- **OSC 7577 HMAC verification.** [`packages/spacesd/src/core/hmac.ts`](../packages/spacesd/src/core/hmac.ts) generates a 256-bit secret per PTY or pane in `pane_hmac_tokens`. Resume hints are verified with constant-time HMAC-SHA256 over the NUL-delimited canonical string `v1\0<pane_id>\0<agent>\0<session_id>\0<profile>\0<cwd>\0<resume_target>`. Verified argv arrays are still validated against `SAFE_RESTORE_COMMANDS` and shell-injection checks before persistence.

## Supervised PTY host and Rust CLI

`crates/spaces-pty` implements the hidden `spaces __pty-host` worker supervised by `spacesd`:

- **Process isolation.** [`crates/spaces-pty/src/pty.rs`](../crates/spaces-pty/src/pty.rs) opens a Unix PTY via `nix::pty::openpty` and runs async-signal-safe `pre_exec` setup (`setsid`, `TIOCSCTTY`, `setpgid`, `dup2`, `SIG_DFL`, `sigprocmask`). Resizing calls `TIOCSWINSZ`, termination signals the process group with `killpg`, and EOF on `EIO` reaps the child exit status.
- **Replay ring.** [`crates/spaces-pty/src/ring.rs`](../crates/spaces-pty/src/ring.rs) keeps a 1 MiB circular buffer with monotonic `u64` byte offsets. On `pty.attach`, the host streams missed output in 32 KiB chunks and flags `replay_truncated` if the ring wrapped.
- **Streaming OSC scanner.** [`crates/spaces-pty/src/osc.rs`](../crates/spaces-pty/src/osc.rs) parses both OSC 7501 (`OscStatus`) and OSC 7577 (`OscResumeHint`) byte-by-byte with a 16 KiB frame cap, `BEL` and `ST` terminators, tmux DCS passthrough unwrapping, `CAN` and `SUB` abort handling, 4-alphabet base64 decoding with raw fallback, and control-character sanitization.
- **Per-PTY secret injection.** When `spacesd` spawns a PTY, it injects `SPACES_PTY_ID`, `SPACES_THREAD_ID`, and `SPACES_PTY_HMAC_TOKEN` into the child environment so plugins or wrappers can emit signed OSC 7577 hints.

`crates/spaces-cli` builds the `spaces` binary. `spaces attach` uses an RAII `RawModeGuard`, forwards `SIGWINCH` to `pty.resize`, claims or yields thread leases, and intercepts `Ctrl-] d` to detach (`Ctrl-] Ctrl-]` sends literal `0x1d`). Launch flows (`LaunchAgent`, `OpenConversation`, and `resurrect`) use `spaces spawn --attach` so panes run under the supervised PTY host. Hidden internal subcommands (`__pty-host`, `__shim`, `__space-hooks`) support daemon hosting, legacy pane wrappers, and agent hook callbacks.

## Detection pack and three-layer arbitrator

`packages/spacesd/src/detection/` implements the status detection pipeline ported from Go:

- **Manifest screen engine.** [`packages/spacesd/src/detection/screen.ts`](../packages/spacesd/src/detection/screen.ts) loads [`manifests.json`](../packages/spacesd/src/detection/manifests.json) (23 agent manifests, 155 rules, `engine_version: 3`). [`regex.ts`](../packages/spacesd/src/detection/regex.ts) translates RE2 and Rust regex flags (`(?i)`, `(?m)`, `(?s)`), `\A`, `\z` under multiline mode (`(?![\s\S])`), and `\x{HHHH}` to JS `RegExp` with the `u` flag. [`regions.ts`](../packages/spacesd/src/detection/regions.ts) slices all 15 viewport and OSC regions. Rules evaluate recursive gates (`contains`, `regex`, `line_regex`, `all`, `any`, `not`) and pick the highest priority match.
- **Title extractors and hook policies.** [`titles.ts`](../packages/spacesd/src/detection/titles.ts) provides `GenericTitleExtractor` plus 9 custom extractors (`antigravity`, `claude`, `codex`, `cursor`, `deepseek`, `kilo`, `kimi`/`kimi-cli`, `muse`, `opencode`) and filters boilerplate headings. [`policies.ts`](../packages/spacesd/src/detection/policies.ts) registers all 33 agents (15 with `oscAuthority: true`), `BaseHookPolicy` (120s stale local-command yield), and `AntigravityHookPolicy` (10s idle grace).
- **Three-layer arbitrator.** [`arbitrate.ts`](../packages/spacesd/src/detection/arbitrate.ts) merges Layer 1 (`@spaces_*` and OSC status), Layer 2 (hooks and OpenCode `daemon_sse`, with TTLs of 120s for working/idle, 30m for done/failed/blocked, and 60m for sticky auth blocks plus ATT-5 finite-work hold), and Layer 3 (manifest screen readings plus 10m `done` memory).

## Multiplexer driver, backend verbs, and resurrect

[`packages/spacesd/src/drivers/types.ts`](../packages/spacesd/src/drivers/types.ts) defines the `MultiplexerDriver` seam so `BackendService` and `resurrect` do not hardcode tmux commands. [`tmux.ts`](../packages/spacesd/src/drivers/tmux.ts) implements `TmuxClient` using `\x1f`-delimited format strings for sessions, windows, and panes, concurrent `snapshot()`, and daemon-safe `switch-client` when `$TMUX` is unset.

[`packages/spacesd/src/resurrect/`](../packages/spacesd/src/resurrect/) captures and restores space layouts backed by `SpacesStore`. Session resume follows a strict 6-tier priority chain:

1. MAC-verified OSC 7577 argv and resume hint from `verified_resume_hints` (re-validated against `SAFE_RESTORE_COMMANDS`).
2. `@spaces_resume_session` pane option.
3. Active hook record `session_id` from `hook_panes`.
4. Explicit CLI resume flags parsed from child process argv (`--resume`, `--session`, `--conversation`, `--id`, or positional `resume <id>`).
5. Live agent discovery via `HarnessPlugin.discoverLiveSessionId` (such as Antigravity `/proc/<pid>/fd` inspection).
6. Vendor store lookup via `HarnessPlugin.resolveVendorSession` (with Codex `uniqueExplicitSessions` falling back to a plain shell on duplicate panes).

Restore rebalances panes through an intermediate `tiled` layout when restoring more than two panes per window, reapplies the saved layout string, restores pane zoom and `@spaces_worktree_*` options, and guards fresh-server auto-restore with `@spaces_restored` (`pending` to `done`) plus a temporary `__spaces_bootstrap_<pid>` placeholder session.

## Plugins, colocated executors, and lease handoffs

All 33 coding agent providers live under [`packages/spacesd/src/plugins/providers/`](../packages/spacesd/src/plugins/providers/) behind the single `HarnessPlugin` interface in [`packages/spacesd/src/plugins/types.ts`](../packages/spacesd/src/plugins/types.ts). See [agent-plugins.md](agent-plugins.md) for the interface guide and onboarding walkthrough.

Providers that support programmatic headless execution colocate their `executor.ts` inside their provider folder:

- **Claude (`providers/claude/`).** `ClaudeHeadlessExecutor` runs on `@anthropic-ai/claude-agent-sdk` (`query()`), streaming text, tool, and permission events with `TurnUsage` accounting and `CLAUDE_CONFIG_DIR` shadow-home isolation.
- **Codex (`providers/codex/`).** `CodexHeadlessExecutor` runs `codex exec --json` and `codex exec resume <id> --json`.
- **Gemini (`providers/gemini/`).** `GeminiHeadlessExecutor` runs `gemini -p --output-format stream-json`.

Profile configs resolve from `~/.spaces/profiles/<agent>/<name>/profile.json` with read-only fallback to `~/.harness/profiles/`.

When a thread hands off between an interactive human pane and a headless agent executor, `SpacesDaemon` coordinates the lease FSM, active runner teardown, and incremental transcript flushing inside the thread's serial actor:

```mermaid
sequenceDiagram
  participant Human as Interactive pane (PTY)
  participant Daemon as SpacesDaemon (Actor + LeaseMachine)
  participant Plugin as HarnessPlugin
  participant Exec as HeadlessExecutor

  Human->>Daemon: lease.claim (epoch = 1)
  Human->>Daemon: pty.osc (OSC 7501 + HMAC OSC 7577)
  Daemon->>Daemon: Verify HMAC and save vendor_session_id

  Note over Daemon,Exec: Human to AI handoff
  Daemon->>Daemon: lease.handoff (epoch 1 to agent)
  Daemon->>Plugin: onDrain then stopAndFlush
  Plugin-->>Daemon: readDelta (turns, title, usage)
  Daemon->>Daemon: Commit owned by agent (epoch = 2)
  Daemon->>Exec: turn.send (epoch = 2, resume session_id)
  Exec-->>Daemon: Stream turn_updated and TurnUsage

  Note over Daemon,Human: AI to human handoff
  Daemon->>Daemon: lease.handoff (epoch 2 to human)
  Daemon->>Exec: stopAndFlush
  Plugin-->>Daemon: Final readDelta
  Daemon->>Daemon: Commit owned by human (epoch = 3)
  Daemon->>Plugin: buildInteractiveLaunch (resume session_id)
```

## Git, diff engine, multi-forge, worktrees, and shared assets

- **Local git and structured diffs.** [`packages/spacesd/src/git/`](../packages/spacesd/src/git/) runs `git --no-optional-locks` behind `LocalGitDriver`, parses porcelain v2 `-z`, detects conflicts via `merge-tree --write-tree`, converts unified diffs into structured files, hunks, and lines in `diff-parser.ts` (with byte truncation caps), and caches results in `GitCollector` (5s git TTL, 30s PR TTL, 60s error TTL, 4 workers).
- **Multi-forge and issue-tracker seams.** [`packages/spacesd/src/forge/`](../packages/spacesd/src/forge/) separates pure `ForgeDefinition` remote matching from stateful `ForgeProvider` HTTP clients for GitHub (batched GraphQL and REST), GitLab (REST v4 with nested groups), and Forgejo, Gitea, and Codeberg (REST v1 with port and subpath preservation). `RequestPolicy` enforces a concurrency cap of 8 per host, rate-limit backoff, cross-origin `Authorization` header stripping, and host-scoped token isolation. [`packages/spacesd/src/issues/`](../packages/spacesd/src/issues/) defines decoupled `IssueTrackerProvider` and `StandaloneIssueTrackerProvider` seams for Linear and Jira.
- **Worktrees.** [`packages/spacesd/src/worktree/`](../packages/spacesd/src/worktree/) stores managed worktrees in SQLite `v2`, implements 6-tier deterministic naming (`splitMix64`, stride 137, 64x64 wordlists), and runs dirty, unmerged, and active-pane safety checks before removal or pruning.
- **Shared assets.** [`packages/spacesd/src/shared/index.ts`](../packages/spacesd/src/shared/index.ts) discovers `SKILL.md` skills and performs 3-pass JSON and TOML MCP server discovery using `HarnessPluginRegistry.allMcpTargets()`.

## Conversations index and telemetry

### Persistent FTS5 conversation index

[`packages/spacesd/src/conversations/`](../packages/spacesd/src/conversations/) stays agent-agnostic by calling `listConversations`, `parseLog`, and `storePaths` on every runtime `HarnessPlugin`.

- `index-store.ts` compares file and `#fragment` fingerprints against `conversation_sources`, indexes only changed conversations into `conversation_messages` and `conversation_fts`, prunes deleted sources, ranks hits by `bm25()`, match kind (`title`, `user`, `metadata`, `assistant`), and recency, and produces 140-rune centered `SnippetSpan` highlights.
- `service.ts` merges `conversation_overlay`, exposes 1-second live title resolution (`backend.conversations.titles`), and preserves legacy harness conversations imported into the `v5` `conversation_imports` and `conversation_import_messages` tables across reindexes.

### Telemetry, historical usage, and plan limits

[`packages/spacesd/src/telemetry/`](../packages/spacesd/src/telemetry/) has zero provider-specific branches. All agent formats live in optional `HarnessPlugin` hooks (`readUsage`, `readSessionTelemetry`, `readQuota`, `normalizeQuotaWindows`, `collectLiveMcp`).

- **Process and live telemetry.** `proc.ts` runs single-pass Linux `/proc` tree, RSS, and TCP listening port scans, and guards `killOrphanPorts` by re-verifying PID liveness, port ownership, and exact `cmdline` before sending `SIGTERM`. `live-collector.ts` separates fast process ticks from slow port, quota, and MCP ticks, computes rolling 60-second `tokens_per_min`, tracks 200-sample rate history, raises context-fill warnings at 75% and 90%, and promotes panes to `rate_limited` when quota reaches 90%.
- **Historical usage and pricing.** `pricing.ts` fetches LiteLLM pricing JSON with a 24-hour atomic `0600` cache and zero static USD rate table, handling speed tiers and cache savings with graceful unpriced fallback. `usage-collector.ts` and `aggregator.ts` run 6-worker incremental JSONL scanning with FNV-1a guard hashes, store 92 days of records in SQLite `v3`, and compute daily, hourly, and 5-hour buckets plus 30-day plan burndown projections.
- **Per-profile quota limits.** `limits-collector.ts` probes profiles across `~/.spaces/profiles` and `~/.harness/profiles` with 8-worker singleflight coalescing, strict shadow-profile credential isolation, SHA-256 token fingerprint deduplication (never storing raw tokens), no-redirect 2 MiB capped HTTP fetches, stale-fallback bars on transient errors, and an atomic `0600` cache at `~/.spaces/usage-limits-cache.json`.

## Shared Rust Ratatui TUI

`crates/spaces-tui` implements all 8 views (`spaces`, `tabs`, `inbox`, `conversations`, `shared`, `worktrees`, `agents`, `usage`), 7 modals, and the embedded 7-panel monitor over a single async `TuiRpcClient` (`RpcClientKind::Tui`) with `event.subscribe` push updates and 1.5-second live polling.

- `theme.rs` defines the Obsidian and slate-blue palette and 3-stop RGB gradient interpolation.
- `widgets/charts.rs` implements `BrailleAreaGraph`, `BrailleSparkline`, `MeterBar`, `RemainingBar`, `CodexQuotaBar`, `StackedBarChart`, and `ActivityHeatmap`.
- `views/spaces.rs` and `views/tabs.rs` run ranked `SpaceScore` and `PaneScore` search tiers and support global `F1` through `F8` view switching.
- `tmux-spaces.tmux` launches `spaces tui` inside tmux popups, runs `spaces daemon ensure` on load, and invokes `spaces status-bar` and `spaces resurrect` directly without any Go binary or Bun CLI wrapper.

## Go-to-Rust and Bun migration summary

The rewrite replaced the Go codebase incrementally across 14 steps plus post-migration hardening:

| Step | Scope | Replaced legacy Go package | New location |
| --- | --- | --- | --- |
| 1 | Shared types, NDJSON-RPC 2.0 wire protocol, `ts-rs` codegen and CI check | `internal/model/*.go`, `internal/tui/backend.go` | `crates/spaces-types/`, `packages/types/`, `scripts/generate-types.sh` |
| 2 | Minimal `spacesd` daemon, SQLite WAL `v1`, serial actors, lease FSM, event bus, HMAC | `internal/hooks/core`, `internal/resurrect` store, `convoverlay_sqlite.go` | `packages/spacesd/src/{store,core,server}/` |
| 3 | Manifest screen evaluator, 9 custom title extractors, hook policies, 3-layer arbitrator | `internal/screen/`, `internal/model/arbitrate.go` | `packages/spacesd/src/detection/` |
| 4 | `MultiplexerDriver`, `TmuxClient`, 6-tier resurrect capture and restore, `BackendService` | `internal/tmux/`, `internal/resurrect/` | `packages/spacesd/src/{drivers,resurrect,backend}/` |
| 5 | Rust `__pty-host` (1 MiB ring, OSC 7501/7577), core `spaces` CLI, daemon PTY broker | `internal/osc/`, `internal/cli/{shim,oscwatch}.go` | `crates/spaces-pty/`, `crates/spaces-cli/` |
| 6 | Unified `HarnessPlugin` contract, profile/router loaders, reference Claude plugin and handoff | `internal/agent/`, `internal/harness/` | `packages/spacesd/src/plugins/` |
| 7 | Git and structured diff engine, multi-forge and issue seams, worktrees (`v2`), shared assets, hooks | `internal/gitinfo/`, `internal/worktree/`, `internal/hooks/client` | `packages/spacesd/src/{git,forge,issues,worktree,shared,hooks}/` |
| 8 | All 33 per-provider plugins and conversation discovery | `internal/agent/plugins/`, `internal/model/convstore.go` | `packages/spacesd/src/plugins/providers/`, `conversations/` |
| 9 | Agent-agnostic live telemetry, historical usage (`v3`), LiteLLM pricing, per-profile limits | `internal/model/telemetry*.go`, `internal/usage/` | `packages/spacesd/src/telemetry/`, provider hooks |
| 10 | Shared Ratatui TUI (8 views, 7 modals, 7-panel monitor, charts) and CLI TUI subcommands | `internal/tui/` | `crates/spaces-tui/`, `crates/spaces-cli/src/commands/tui.rs` |
| 11 | Persistent SQLite `v4` FTS5 conversation index, `spaces search`, live title resolution | `internal/model/convstore.go`, `internal/model/search.go` | `packages/spacesd/src/conversations/index-store.ts`, `crates/spaces-cli/src/commands/search.rs` |
| 12 | Remaining CLI commands (`space`, `panes`, `next`, `wait`, `prompt`, `read`, `doctor`, `shell-init`, `status`) | `internal/cli/` | `crates/spaces-cli/src/commands/` |
| 13 | Removal of `cmd/`, `internal/`, `go.mod`, `go.sum`; relocated `manifests.json`; updated `build.sh` and CI | Legacy Go workspace | Unified Cargo + Bun workspace |
| 14 | `spaces daemon`, `spaces __shim`, `spaces __space-hooks`, `spaces resurrect`, single-binary `tmux-spaces.tmux` | Legacy Go entrypoint and Bun CLI detour | `crates/spaces-cli/src/commands/{daemon,shim,hooks,resurrect}.rs`, `tmux-spaces.tmux` |
| Post-14 | `spaces spawn --attach` launch migration, SQLite `v5` legacy harness conversation imports, colocated provider executors with Claude Agent SDK | Transitional `__shim` launch path and split `executors/` dir | `packages/spacesd/src/conversations/import-harness-db.ts`, `packages/spacesd/src/plugins/providers/{claude,codex,gemini}/` |
