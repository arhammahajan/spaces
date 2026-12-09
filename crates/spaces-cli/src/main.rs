mod commands;
mod terminal;

use std::path::PathBuf;

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use spaces_types::DaemonPingResult;
use spaces_types::rpc::rpc_methods;

use crate::commands::attach::AttachArgs;
use crate::commands::daemon::DaemonArgs;
use crate::commands::handoff::HandoffArgs;
use crate::commands::hooks::SpaceHooksArgs;
use crate::commands::ls::LsArgs;
use crate::commands::panes::PanesArgs;
use crate::commands::profile::ProfileArgs;
use crate::commands::prompt::{PromptArgs, ReadArgs};
use crate::commands::resurrect::ResurrectArgs;
use crate::commands::search::SearchArgs;
use crate::commands::shell_init::ShellInitArgs;
use crate::commands::shim::ShimArgs;
use crate::commands::space::SpaceArgs;
use crate::commands::spawn::SpawnArgs;
use crate::commands::status::StatusArgs;
use crate::commands::status_bar::StatusBarArgs;
use crate::commands::tui::{ConversationsArgs, PopupArgs, SharedArgs, TabsArgs, TuiArgs};
use crate::commands::wait::WaitArgs;
use spaces_rpc::{RpcClient, load_endpoint, resolve_spaces_dir};
use spaces_tui::InitialView;

#[derive(Debug, Parser)]
#[command(name = "spaces", version, about = "Spaces unified control-plane CLI")]
pub struct Cli {
    /// Override the Spaces runtime directory (defaults to SPACES_DIR or ~/.spaces)
    #[arg(long, global = true, value_name = "PATH")]
    pub spaces_dir: Option<PathBuf>,

    /// Emit machine-readable JSON output
    #[arg(long, global = true)]
    pub json: bool,

    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Spawn a new managed thread and PTY session
    Spawn(SpawnArgs),
    /// Attach to an existing thread or PTY session
    Attach(AttachArgs),
    /// Hand off a thread's write lease to another owner
    Handoff(HandoffArgs),
    /// List managed threads and their current lease status
    Ls(LsArgs),
    /// Search coding-agent conversations via the daemon FTS index
    Search(SearchArgs),
    /// Ping the running spacesd daemon
    Ping,
    /// Show spacesd daemon status, or set/clear a pane's @spaces_* status
    Status(StatusArgs),
    /// Print a compact status-bar badge segment for tmux
    #[command(name = "status-bar")]
    StatusBar(StatusBarArgs),
    /// Manage spaces (list, current, new, switch, rename, close)
    #[command(alias = "spaces")]
    Space(SpaceArgs),
    /// List panes across spaces with status, app, title, and CWD
    Panes(PanesArgs),
    /// Jump to the highest-priority attention pane (needs_you > failed > done)
    Next,
    /// Poll a pane or space until it reaches a target status
    Wait(WaitArgs),
    /// Send literal text + Enter to a target pane
    Prompt(PromptArgs),
    /// Capture and print a pane's viewport text
    Read(ReadArgs),
    /// Check tmux, spacesd daemon, server, and session health
    Doctor,
    /// Manage the spacesd background daemon (start, ensure, stop, restart, status, logs)
    Daemon(DaemonArgs),
    /// Save, restore, and list persisted space snapshots
    Resurrect(ResurrectArgs),
    /// Manage harness profiles (list, show, create, remove, doctor)
    #[command(alias = "profiles")]
    Profile(ProfileArgs),
    /// Print an idempotent interactive shell hook for zsh, bash, or fish
    #[command(name = "shell-init")]
    ShellInit(ShellInitArgs),
    /// Launch the shared Ratatui interface
    Tui(TuiArgs),
    /// Shorthand for `spaces tui --view spaces`
    Popup(PopupArgs),
    /// Shorthand for `spaces tui --view tabs`
    Tabs(TabsArgs),
    /// Shorthand for `spaces tui --view inbox`
    Inbox,
    /// Shorthand for `spaces tui --view agents`
    Agents,
    /// Shorthand for `spaces tui --view conversations`
    Conversations(ConversationsArgs),
    /// Shorthand for `spaces tui --view shared`
    Shared(SharedArgs),
    /// Shorthand for `spaces tui --view worktrees`
    Worktrees,
    /// Shorthand for `spaces tui --view usage`
    Usage,
    /// Internal pane-side launcher wrapper invoked by spacesd
    #[command(name = "__shim", hide = true)]
    Shim(ShimArgs),
    /// Internal hook/outcome emitter invoked by agent hooks and shell-init
    #[command(name = "__space-hooks", hide = true)]
    SpaceHooks(SpaceHooksArgs),
    /// Internal PTY host process spawned by spacesd
    #[command(name = "__pty-host", hide = true)]
    PtyHost,
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    run_cli(cli).await
}

async fn run_cli(cli: Cli) -> Result<()> {
    match cli.command {
        Command::PtyHost => return spaces_pty::run_host(cli.spaces_dir).await,
        Command::Shim(args) => return commands::shim::run(cli.spaces_dir.as_deref(), args).await,
        Command::SpaceHooks(args) => {
            return commands::hooks::run(cli.spaces_dir.as_deref(), args).await;
        }
        Command::Daemon(args) => {
            return commands::daemon::run(cli.spaces_dir.as_deref(), args, cli.json).await;
        }
        Command::Doctor => {
            return commands::doctor::run(cli.spaces_dir.as_deref(), cli.json).await;
        }
        Command::ShellInit(args) => {
            return commands::shell_init::run(cli.spaces_dir.as_deref(), args).await;
        }
        Command::Tui(args) => return commands::tui::run_tui(cli.spaces_dir, args).await,
        Command::Popup(args) => return commands::tui::run_popup(cli.spaces_dir, args).await,
        Command::Tabs(args) => return commands::tui::run_tabs(cli.spaces_dir, args).await,
        Command::Inbox => {
            return commands::tui::run_view(
                cli.spaces_dir,
                InitialView::Inbox,
                false,
                false,
                false,
                false,
                None,
            )
            .await;
        }
        Command::Agents => {
            return commands::tui::run_view(
                cli.spaces_dir,
                InitialView::Agents,
                false,
                false,
                false,
                false,
                None,
            )
            .await;
        }
        Command::Conversations(args) => {
            return commands::tui::run_conversations(cli.spaces_dir, args).await;
        }
        Command::Shared(args) => {
            return commands::tui::run_shared(cli.spaces_dir, args.dir, args.query).await;
        }
        Command::Worktrees => {
            return commands::tui::run_view(
                cli.spaces_dir,
                InitialView::Worktrees,
                false,
                false,
                false,
                false,
                None,
            )
            .await;
        }
        Command::Usage => {
            return commands::tui::run_view(
                cli.spaces_dir,
                InitialView::Usage,
                false,
                false,
                false,
                false,
                None,
            )
            .await;
        }
        _ => {}
    }

    let spaces_dir = resolve_spaces_dir(cli.spaces_dir.as_deref());
    let endpoint = load_endpoint(&spaces_dir)?;
    let client = RpcClient::connect_cli(&endpoint).await?;

    match cli.command {
        Command::Spawn(args) => commands::spawn::run(client, args, cli.json).await,
        Command::Attach(args) => commands::attach::run(client, args).await,
        Command::Handoff(args) => commands::handoff::run(client, args, cli.json).await,
        Command::Ls(args) => commands::ls::run(client, args, cli.json).await,
        Command::Search(args) => commands::search::run(client, args, cli.json).await,
        Command::Ping => run_ping(client, cli.json).await,
        Command::Status(args) => commands::status::run(client, args, cli.json).await,
        Command::StatusBar(args) => commands::status_bar::run(client, args, cli.json).await,
        Command::Space(args) => commands::space::run(client, args, cli.json).await,
        Command::Panes(args) => commands::panes::run(client, args, cli.json).await,
        Command::Next => commands::next::run(client, cli.json).await,
        Command::Wait(args) => commands::wait::run(client, args).await,
        Command::Prompt(args) => commands::prompt::run_prompt(client, args).await,
        Command::Read(args) => commands::prompt::run_read(client, args).await,
        Command::Resurrect(args) => commands::resurrect::run(client, args, cli.json).await,
        Command::Profile(args) => commands::profile::run(client, args, cli.json).await,
        Command::PtyHost
        | Command::Shim(_)
        | Command::SpaceHooks(_)
        | Command::Daemon(_)
        | Command::Doctor
        | Command::ShellInit(_)
        | Command::Tui(_)
        | Command::Popup(_)
        | Command::Tabs(_)
        | Command::Inbox
        | Command::Agents
        | Command::Conversations(_)
        | Command::Shared(_)
        | Command::Worktrees
        | Command::Usage => unreachable!("handled above"),
    }
}

async fn run_ping(client: RpcClient, json: bool) -> Result<()> {
    let res: DaemonPingResult = client
        .call(rpc_methods::DAEMON_PING, ())
        .await
        .context("daemon.ping RPC failed")?;
    if json {
        println!("{}", serde_json::to_string_pretty(&res)?);
    } else {
        println!(
            "ok={} boot_id={} ts_ms={}",
            res.ok, res.boot_id, res.ts_ms.0
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::handoff::{HandoffReasonArg, OwnerKindArg};

    #[test]
    fn parses_spawn_command_with_passthrough_args() {
        let cli = Cli::try_parse_from([
            "spaces",
            "--spaces-dir",
            "/tmp/sp",
            "--json",
            "spawn",
            "claude",
            "--cwd",
            "/repo",
            "--profile",
            "work",
            "--space",
            "main",
            "--title",
            "fix bug",
            "--model",
            "claude-sonnet",
            "--",
            "--resume",
            "sess_1",
        ])
        .expect("parse spawn");

        assert_eq!(cli.spaces_dir, Some(PathBuf::from("/tmp/sp")));
        assert!(cli.json);
        match cli.command {
            Command::Spawn(args) => {
                assert_eq!(args.agent, "claude");
                assert_eq!(args.cwd, Some(PathBuf::from("/repo")));
                assert_eq!(args.profile.as_deref(), Some("work"));
                assert_eq!(args.space.as_deref(), Some("main"));
                assert_eq!(args.title.as_deref(), Some("fix bug"));
                assert_eq!(args.model.as_deref(), Some("claude-sonnet"));
                assert!(!args.detach);
                assert_eq!(args.args, vec!["--resume", "sess_1"]);
            }
            other => panic!("unexpected command: {other:?}"),
        }

        let detached =
            Cli::try_parse_from(["spaces", "spawn", "claude", "-d"]).expect("parse spawn -d");
        match detached.command {
            Command::Spawn(args) => assert!(args.detach),
            other => panic!("unexpected command: {other:?}"),
        }

        let legacy_attach = Cli::try_parse_from(["spaces", "spawn", "claude", "--attach"])
            .expect("parse spawn --attach");
        match legacy_attach.command {
            Command::Spawn(args) => {
                assert!(!args.detach);
                assert!(args.attach);
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn parses_attach_variants() {
        let cli = Cli::try_parse_from(["spaces", "attach", "thr_42", "--takeover", "--no-replay"])
            .expect("parse attach takeover");
        match cli.command {
            Command::Attach(args) => {
                assert_eq!(args.target, "thr_42");
                assert!(args.takeover);
                assert!(!args.read_only);
                assert!(args.no_replay);
            }
            other => panic!("unexpected command: {other:?}"),
        }

        let ro = Cli::try_parse_from(["spaces", "attach", "pty_7", "--read-only"])
            .expect("parse attach read-only");
        match ro.command {
            Command::Attach(args) => {
                assert_eq!(args.target, "pty_7");
                assert!(!args.takeover);
                assert!(args.read_only);
                assert!(!args.no_replay);
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn parses_handoff_subcommand() {
        let cli = Cli::try_parse_from([
            "spaces",
            "handoff",
            "thr_1",
            "--to",
            "agent",
            "--id",
            "coordinator",
            "--force",
            "--reason",
            "agent_claim",
        ])
        .expect("parse handoff");

        match cli.command {
            Command::Handoff(args) => {
                assert_eq!(args.thread_id, "thr_1");
                assert_eq!(args.to, Some(OwnerKindArg::Agent));
                assert_eq!(args.id.as_deref(), Some("coordinator"));
                assert!(args.force);
                assert_eq!(args.reason, Some(HandoffReasonArg::AgentClaim));
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn parses_ls_ping_status_and_pty_host() {
        let ls = Cli::try_parse_from(["spaces", "ls", "--all", "--json"]).expect("parse ls");
        assert!(ls.json);
        assert!(matches!(ls.command, Command::Ls(LsArgs { all: true })));

        let ping = Cli::try_parse_from(["spaces", "ping"]).expect("parse ping");
        assert!(matches!(ping.command, Command::Ping));

        let status = Cli::try_parse_from(["spaces", "status", "--json"]).expect("parse status");
        assert!(status.json);
        assert!(matches!(
            status.command,
            Command::Status(StatusArgs { state: None, .. })
        ));

        let host = Cli::try_parse_from(["spaces", "__pty-host", "--spaces-dir", "/var/sp"])
            .expect("parse __pty-host");
        assert_eq!(host.spaces_dir, Some(PathBuf::from("/var/sp")));
        assert!(matches!(host.command, Command::PtyHost));
    }

    #[test]
    fn parses_status_bar_subcommand() {
        let default_sb = Cli::try_parse_from(["spaces", "status-bar"]).expect("parse status-bar");
        assert!(!default_sb.json);
        assert!(matches!(
            default_sb.command,
            Command::StatusBar(StatusBarArgs {
                plain: false,
                skip_autosave: false
            })
        ));

        let flags_sb = Cli::try_parse_from([
            "spaces",
            "status-bar",
            "--plain",
            "--json",
            "--skip-autosave",
        ])
        .expect("parse status-bar flags");
        assert!(flags_sb.json);
        assert!(matches!(
            flags_sb.command,
            Command::StatusBar(StatusBarArgs {
                plain: true,
                skip_autosave: true
            })
        ));
    }

    #[test]
    fn parses_tui_and_shorthand_subcommands() {
        let tui = Cli::try_parse_from(["spaces", "tui", "--view", "usage", "--monitor"])
            .expect("parse tui");
        match tui.command {
            Command::Tui(args) => {
                assert_eq!(args.view, "usage");
                assert!(args.monitor);
            }
            other => panic!("unexpected command: {other:?}"),
        }

        let popup = Cli::try_parse_from(["spaces", "popup", "--rename-space"])
            .expect("parse popup --rename-space");
        assert!(matches!(
            popup.command,
            Command::Popup(PopupArgs {
                rename_space: true,
                ..
            })
        ));

        let tabs = Cli::try_parse_from(["spaces", "tabs", "--new"]).expect("parse tabs --new");
        assert!(matches!(
            tabs.command,
            Command::Tabs(TabsArgs { new: true, .. })
        ));

        let shared =
            Cli::try_parse_from(["spaces", "shared", "--dir", "/tmp/skills", "--query", "mcp"])
                .expect("parse shared");
        assert!(matches!(
            shared.command,
            Command::Shared(SharedArgs {
                dir: Some(ref d),
                query: Some(ref q),
            }) if d == "/tmp/skills" && q == "mcp"
        ));

        for sub in ["inbox", "agents", "conversations", "worktrees", "usage"] {
            assert!(
                Cli::try_parse_from(["spaces", sub]).is_ok(),
                "failed to parse shorthand {sub}"
            );
        }
    }

    #[test]
    fn parses_step12_utility_subcommands() {
        assert!(Cli::try_parse_from(["spaces", "space"]).is_ok());
        assert!(Cli::try_parse_from(["spaces", "spaces", "list"]).is_ok());
        assert!(Cli::try_parse_from(["spaces", "space", "new", "dev", "/tmp"]).is_ok());
        assert!(Cli::try_parse_from(["spaces", "panes", "--session", "dev", "--json"]).is_ok());
        assert!(Cli::try_parse_from(["spaces", "next"]).is_ok());
        assert!(
            Cli::try_parse_from([
                "spaces",
                "wait",
                "%1",
                "--until",
                "done",
                "--timeout",
                "30s"
            ])
            .is_ok()
        );
        assert!(Cli::try_parse_from(["spaces", "prompt", "%1", "--flag-like", "text"]).is_ok());
        assert!(Cli::try_parse_from(["spaces", "read", "%1", "--lines", "50"]).is_ok());
        assert!(Cli::try_parse_from(["spaces", "doctor", "--json"]).is_ok());
        assert!(Cli::try_parse_from(["spaces", "shell-init", "zsh"]).is_ok());
        assert!(
            Cli::try_parse_from([
                "spaces", "status", "working", "--app", "claude", "--pane", "%2"
            ])
            .is_ok()
        );
        assert!(Cli::try_parse_from(["spaces", "daemon", "ensure"]).is_ok());
        assert!(Cli::try_parse_from(["spaces", "daemon", "logs", "-n", "25"]).is_ok());
        assert!(Cli::try_parse_from(["spaces", "resurrect", "autosave", "--force"]).is_ok());
        assert!(Cli::try_parse_from(["spaces", "resurrect", "auto-restore"]).is_ok());
        assert!(Cli::try_parse_from(["spaces", "resurrect", "restore", "dev"]).is_ok());
        assert!(Cli::try_parse_from(["spaces", "profile", "ls", "--agent", "claude"]).is_ok());
        assert!(Cli::try_parse_from(["spaces", "profiles", "doctor", "--json"]).is_ok());
        assert!(
            Cli::try_parse_from([
                "spaces",
                "__shim",
                "--profile",
                "work",
                "claude",
                "claude",
                "--resume",
                "abc"
            ])
            .is_ok()
        );
        assert!(Cli::try_parse_from(["spaces", "__space-hooks", "--record-outcome", "{}"]).is_ok());
    }

    #[test]
    fn parses_search_subcommand_and_flags() {
        use crate::commands::search::SearchScopeArg;

        let cli = Cli::try_parse_from([
            "spaces",
            "search",
            "refactor rpc",
            "--agent",
            "claude",
            "--scope",
            "titles",
            "--cwd",
            "/repo/spaces",
            "--limit",
            "50",
            "--include-archived",
            "--reindex",
            "--json",
        ])
        .expect("parse search");
        assert!(cli.json);
        match cli.command {
            Command::Search(args) => {
                assert_eq!(args.query.as_deref(), Some("refactor rpc"));
                assert_eq!(args.agent.as_deref(), Some("claude"));
                assert_eq!(args.scope, SearchScopeArg::Titles);
                assert_eq!(args.cwd.as_deref(), Some("/repo/spaces"));
                assert_eq!(args.limit, 50);
                assert!(args.include_archived);
                assert!(args.reindex);
                assert!(!args.force_reindex);
            }
            other => panic!("unexpected command: {other:?}"),
        }

        let reindex_only = Cli::try_parse_from(["spaces", "search", "--force-reindex"])
            .expect("parse search --force-reindex");
        match reindex_only.command {
            Command::Search(args) => {
                assert!(args.query.is_none());
                assert_eq!(args.scope, SearchScopeArg::All);
                assert!(args.force_reindex);
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }
}
