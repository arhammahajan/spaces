mod commands;
mod endpoint;
mod rpc;
mod terminal;

use std::path::PathBuf;

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use spaces_types::rpc::rpc_methods;
use spaces_types::{DaemonPingResult, DaemonStatusResult};

use crate::commands::attach::AttachArgs;
use crate::commands::handoff::HandoffArgs;
use crate::commands::ls::LsArgs;
use crate::commands::search::SearchArgs;
use crate::commands::spawn::SpawnArgs;
use crate::commands::status_bar::StatusBarArgs;
use crate::commands::tui::{PopupArgs, SharedArgs, TabsArgs, TuiArgs};
use crate::endpoint::{load_endpoint, resolve_spaces_dir};
use crate::rpc::RpcClient;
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
    /// Show spacesd daemon status and counters
    Status,
    /// Print a compact status-bar badge segment for tmux
    #[command(name = "status-bar")]
    StatusBar(StatusBarArgs),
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
    Conversations,
    /// Shorthand for `spaces tui --view shared`
    Shared(SharedArgs),
    /// Shorthand for `spaces tui --view worktrees`
    Worktrees,
    /// Shorthand for `spaces tui --view usage`
    Usage,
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
        Command::Tui(args) => return commands::tui::run_tui(cli.spaces_dir, args).await,
        Command::Popup(args) => {
            return commands::tui::run_view(
                cli.spaces_dir,
                InitialView::Spaces,
                args.new,
                args.rename_space,
                args.rename_window,
                false,
                None,
            )
            .await;
        }
        Command::Tabs(args) => {
            return commands::tui::run_view(
                cli.spaces_dir,
                InitialView::Tabs,
                args.new,
                false,
                false,
                args.monitor,
                None,
            )
            .await;
        }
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
        Command::Conversations => {
            return commands::tui::run_view(
                cli.spaces_dir,
                InitialView::Conversations,
                false,
                false,
                false,
                false,
                None,
            )
            .await;
        }
        Command::Shared(args) => {
            return commands::tui::run_view(
                cli.spaces_dir,
                InitialView::Shared,
                false,
                false,
                false,
                false,
                args.dir,
            )
            .await;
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
    let client = RpcClient::connect(&endpoint).await?;

    match cli.command {
        Command::Spawn(args) => commands::spawn::run(client, args, cli.json).await,
        Command::Attach(args) => commands::attach::run(client, args).await,
        Command::Handoff(args) => commands::handoff::run(client, args, cli.json).await,
        Command::Ls(args) => commands::ls::run(client, args, cli.json).await,
        Command::Search(args) => commands::search::run(client, args, cli.json).await,
        Command::Ping => run_ping(client, cli.json).await,
        Command::Status => run_status(client, cli.json).await,
        Command::StatusBar(args) => commands::status_bar::run(client, args, cli.json).await,
        Command::PtyHost
        | Command::Tui(_)
        | Command::Popup(_)
        | Command::Tabs(_)
        | Command::Inbox
        | Command::Agents
        | Command::Conversations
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

async fn run_status(client: RpcClient, json: bool) -> Result<()> {
    let res: DaemonStatusResult = client
        .call(rpc_methods::DAEMON_STATUS, ())
        .await
        .context("daemon.status RPC failed")?;
    if json {
        println!("{}", serde_json::to_string_pretty(&res)?);
    } else {
        println!("boot_id: {}", res.boot_id);
        println!("protocol_version: {}", res.protocol_version);
        println!("pid: {}", res.pid);
        println!("uptime_ms: {}", res.uptime_ms);
        println!("current_seq: {}", res.current_seq.0);
        println!("active_threads: {}", res.active_threads);
        println!("active_ptys: {}", res.active_ptys);
        println!("connected_clients: {}", res.connected_clients);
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
            "--attach",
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
                assert!(args.attach);
                assert_eq!(args.args, vec!["--resume", "sess_1"]);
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
                assert_eq!(args.to, OwnerKindArg::Agent);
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
        assert!(matches!(status.command, Command::Status));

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

        let shared = Cli::try_parse_from(["spaces", "shared", "--dir", "/tmp/skills"])
            .expect("parse shared");
        assert!(matches!(
            shared.command,
            Command::Shared(SharedArgs { dir: Some(ref d) }) if d == "/tmp/skills"
        ));

        for sub in ["inbox", "agents", "conversations", "worktrees", "usage"] {
            assert!(
                Cli::try_parse_from(["spaces", sub]).is_ok(),
                "failed to parse shorthand {sub}"
            );
        }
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
