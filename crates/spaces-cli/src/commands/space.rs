use std::io::{self, BufRead, IsTerminal, Write};
use std::path::PathBuf;

use anyhow::{Context, Result, bail};
use clap::{Args, Subcommand};
use serde_json::json;
use spaces_types::rpc::{
    BackendExecParams, BackendExecResult, BackendSpacesListResult, rpc_methods,
};
use spaces_types::{BackendVerb, Counts, Space};

use spaces_rpc::RpcClient;

#[derive(Debug, Clone, Default, Args)]
pub struct SpaceArgs {
    #[command(subcommand)]
    pub subcommand: Option<SpaceCommand>,
}

#[derive(Debug, Clone, Subcommand)]
pub enum SpaceCommand {
    /// List active spaces with window counts, attention buckets, and CWD
    #[command(alias = "ls")]
    List,

    /// Print the current space name
    Current,

    /// Create a new space
    New {
        /// Name for the new space (must not contain ':' or '.')
        name: String,

        /// Working directory for the new space (defaults to $PWD / current dir)
        cwd: Option<PathBuf>,
    },

    /// Switch to an existing space
    #[command(alias = "open")]
    Switch {
        /// Name of the space to switch to
        name: String,
    },

    /// Rename a space (defaults to the current space when old_name is omitted)
    Rename {
        /// New name for the space (must not contain ':' or '.')
        new_name: String,

        /// Existing space name to rename (defaults to current space)
        old_name: Option<String>,
    },

    /// Close (kill) a space (defaults to the current space when name is omitted)
    #[command(alias = "kill")]
    Close {
        /// Space name to close (defaults to current space)
        name: Option<String>,

        /// Skip interactive confirmation prompt (required when stdin is not a TTY)
        #[arg(short = 'y', long)]
        yes: bool,
    },
}

/// Validates that a space name is non-empty and does not contain ':' or '.'.
pub fn valid_space_name(name: &str) -> bool {
    !name.is_empty() && !name.contains(':') && !name.contains('.')
}

/// Runs `spaces space [subcommand]` against `spacesd`.
pub async fn run(client: RpcClient, args: SpaceArgs, json: bool) -> Result<()> {
    let stdin_is_tty = io::stdin().is_terminal();
    let out = execute(&client, args, json, stdin_is_tty, prompt_confirm).await?;
    if !out.is_empty() {
        print!("{out}");
    }
    Ok(())
}

async fn execute<F>(
    client: &RpcClient,
    args: SpaceArgs,
    json: bool,
    stdin_is_tty: bool,
    confirm_fn: F,
) -> Result<String>
where
    F: FnOnce(&str) -> Result<bool>,
{
    match args.subcommand.unwrap_or(SpaceCommand::List) {
        SpaceCommand::List => run_list(client, json).await,
        SpaceCommand::Current => run_current(client, json).await,
        SpaceCommand::New { name, cwd } => run_new(client, name, cwd, json).await,
        SpaceCommand::Switch { name } => run_switch(client, name).await,
        SpaceCommand::Rename { new_name, old_name } => {
            run_rename(client, new_name, old_name, json).await
        }
        SpaceCommand::Close { name, yes } => {
            run_close(client, name, yes, stdin_is_tty, confirm_fn).await
        }
    }
}

async fn fetch_spaces(client: &RpcClient) -> Result<Vec<Space>> {
    let res: BackendSpacesListResult = client
        .call(rpc_methods::BACKEND_SPACES_LIST, ())
        .await
        .context("backend.spaces.list RPC failed")?;
    Ok(res.spaces)
}

async fn exec_verb(client: &RpcClient, verb: BackendVerb) -> Result<BackendExecResult> {
    client
        .call(rpc_methods::BACKEND_EXEC, BackendExecParams { verb })
        .await
        .context("backend.exec RPC failed")
}

fn resolve_current_space(spaces: &[Space]) -> Option<&str> {
    if let Some(cur) = spaces.iter().find(|s| s.is_current) {
        return Some(cur.name.as_str());
    }
    if spaces.len() == 1 {
        return Some(spaces[0].name.as_str());
    }
    None
}

fn space_counts(space: &Space) -> Counts {
    let has_counts = space.counts.needs > 0
        || space.counts.failed > 0
        || space.counts.working > 0
        || space.counts.done > 0
        || space.counts.quiet > 0
        || space.counts.new_output > 0
        || space.counts.idle > 0;
    if has_counts || space.panes.is_empty() {
        return space.counts;
    }
    let mut counts = Counts::default();
    for pane in &space.panes {
        counts.add(pane.status);
    }
    counts
}

fn space_cwd(space: &Space) -> &str {
    if !space.cwd.is_empty() {
        return &space.cwd;
    }
    if let Some(pane) = space
        .panes
        .iter()
        .find(|p| p.is_active && !p.cwd.is_empty())
    {
        return &pane.cwd;
    }
    ""
}

fn resolve_cwd(cwd: Option<PathBuf>) -> Result<PathBuf> {
    let path = match cwd {
        Some(p) if p.is_absolute() => p,
        Some(p) => std::env::current_dir()
            .context("failed to determine current directory")?
            .join(p),
        None => match std::env::var("PWD") {
            Ok(pwd) if !pwd.trim().is_empty() => PathBuf::from(pwd),
            _ => std::env::current_dir().context("failed to determine current directory")?,
        },
    };
    if !path.is_dir() {
        bail!("not a directory: {}", path.display());
    }
    Ok(path)
}

fn prompt_confirm(name: &str) -> Result<bool> {
    eprint!("Close space {name:?}? [y/N] ");
    io::stderr().flush().ok();
    let mut line = String::new();
    let stdin = io::stdin();
    let mut handle = stdin.lock();
    handle.read_line(&mut line).ok();
    let resp = line.trim().to_ascii_lowercase();
    Ok(resp == "y" || resp == "yes")
}

async fn run_list(client: &RpcClient, json: bool) -> Result<String> {
    let spaces = fetch_spaces(client).await?;
    if json {
        let mut out = serde_json::to_string_pretty(&spaces)?;
        out.push('\n');
        return Ok(out);
    }

    let mut out = String::new();
    out.push_str(&format!(
        "  {:<22} {:>4} {:>5} {:>6} {:>5} {:>5}  {}\n",
        "SPACE", "WIN", "NEEDS", "FAILED", "WORK", "DONE", "CWD"
    ));
    for space in &spaces {
        let counts = space_counts(space);
        let marker = if space.is_current { "*" } else { " " };
        let cwd = space_cwd(space);
        out.push_str(&format!(
            "{} {:<22} {:>4} {:>5} {:>6} {:>5} {:>5}  {}\n",
            marker,
            space.name,
            space.windows.len(),
            counts.needs,
            counts.failed,
            counts.working,
            counts.done,
            cwd,
        ));
    }
    Ok(out)
}

async fn run_current(client: &RpcClient, json: bool) -> Result<String> {
    let spaces = fetch_spaces(client).await?;
    let Some(name) = resolve_current_space(&spaces) else {
        bail!("no current space");
    };
    if json {
        let mut out = serde_json::to_string_pretty(&json!({ "name": name }))?;
        out.push('\n');
        return Ok(out);
    }
    Ok(format!("{name}\n"))
}

async fn run_new(
    client: &RpcClient,
    name: String,
    cwd: Option<PathBuf>,
    json: bool,
) -> Result<String> {
    if !valid_space_name(&name) {
        bail!("invalid space name {name:?} (must not contain ':' or '.')");
    }
    let cwd = resolve_cwd(cwd)?;
    let spaces = fetch_spaces(client).await?;
    if spaces.iter().any(|s| s.name == name) {
        bail!("space {name:?} already exists");
    }

    let cwd_str = cwd.to_string_lossy().into_owned();
    exec_verb(
        client,
        BackendVerb::CreateSpace {
            name: name.clone(),
            cwd: cwd_str,
        },
    )
    .await?;

    if json {
        let mut out = serde_json::to_string_pretty(&json!({ "name": name }))?;
        out.push('\n');
        return Ok(out);
    }
    Ok(format!("{name}\n"))
}

async fn run_switch(client: &RpcClient, name: String) -> Result<String> {
    let spaces = fetch_spaces(client).await?;
    if !spaces.iter().any(|s| s.name == name) {
        bail!("no space named {name:?}");
    }
    exec_verb(client, BackendVerb::OpenSpace { name }).await?;
    Ok(String::new())
}

async fn run_rename(
    client: &RpcClient,
    new_name: String,
    old_name: Option<String>,
    json: bool,
) -> Result<String> {
    if !valid_space_name(&new_name) {
        bail!("invalid space name {new_name:?} (must not contain ':' or '.')");
    }
    let old_name = match old_name {
        Some(old) => old,
        None => {
            let spaces = fetch_spaces(client).await?;
            match resolve_current_space(&spaces) {
                Some(cur) => cur.to_owned(),
                None => bail!("no current space; pass <new_name> [old_name]"),
            }
        }
    };

    exec_verb(
        client,
        BackendVerb::RenameSpace {
            old_name,
            new_name: new_name.clone(),
        },
    )
    .await?;

    if json {
        let mut out = serde_json::to_string_pretty(&json!({ "name": new_name }))?;
        out.push('\n');
        return Ok(out);
    }
    Ok(format!("{new_name}\n"))
}

async fn run_close<F>(
    client: &RpcClient,
    name: Option<String>,
    yes: bool,
    stdin_is_tty: bool,
    confirm_fn: F,
) -> Result<String>
where
    F: FnOnce(&str) -> Result<bool>,
{
    let name = match name {
        Some(n) => n,
        None => {
            let spaces = fetch_spaces(client).await?;
            match resolve_current_space(&spaces) {
                Some(cur) => cur.to_owned(),
                None => bail!("no current space; pass a space name"),
            }
        }
    };

    if !yes {
        if stdin_is_tty {
            if !confirm_fn(&name)? {
                eprintln!("cancelled");
                return Ok(String::new());
            }
        } else {
            bail!("refusing to close {name:?} without --yes");
        }
    }

    exec_verb(client, BackendVerb::KillSpace { name: name.clone() }).await?;
    eprintln!("spaces: closed space {name}");
    Ok(String::new())
}

#[cfg(test)]
mod tests {
    use serde::Serialize;
    use spaces_types::rpc_core::{RpcAuthParams, RpcAuthResult, RpcRequest, RpcResponse};
    use spaces_types::{
        BackendVerbResult, BootId, PROTOCOL_VERSION, Pane, Seq, Status, TimestampMs, Window,
    };
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixListener;

    use super::*;
    use spaces_rpc::DaemonEndpoint;

    fn temp_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "spaces-cli-space-{prefix}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    async fn write_frame<T: Serialize>(writer: &mut tokio::net::unix::OwnedWriteHalf, frame: &T) {
        let mut raw = serde_json::to_string(frame).unwrap();
        raw.push('\n');
        writer.write_all(raw.as_bytes()).await.unwrap();
    }

    async fn handle_auth(
        reader: &mut BufReader<tokio::net::unix::OwnedReadHalf>,
        writer: &mut tokio::net::unix::OwnedWriteHalf,
    ) {
        let mut line = String::new();
        reader.read_line(&mut line).await.expect("read auth");
        let auth_req: RpcRequest = serde_json::from_str(line.trim()).expect("parse auth");
        assert_eq!(auth_req.method, rpc_methods::AUTH);
        let auth_params: RpcAuthParams =
            serde_json::from_value(auth_req.params.expect("auth params")).expect("decode auth");
        let auth_resp = RpcResponse::ok(
            auth_req.id,
            serde_json::to_value(RpcAuthResult {
                ok: true,
                protocol_version: PROTOCOL_VERSION,
                boot_id: BootId::from("boot_space"),
                client_id: auth_params.client_id.unwrap_or_else(|| "cli-1".to_owned()),
                current_seq: Seq(1),
            })
            .unwrap(),
        );
        write_frame(writer, &auth_resp).await;
    }

    fn endpoint_for(sock_path: &std::path::Path) -> DaemonEndpoint {
        DaemonEndpoint {
            version: PROTOCOL_VERSION,
            protocol: "ndjson-rpc/uds".to_owned(),
            pid: 1,
            uid: 1000,
            socket: sock_path.to_string_lossy().into_owned(),
            token: "tok".to_owned(),
            boot_id: BootId::from("boot_space"),
            started_ms: TimestampMs(1),
        }
    }

    fn sample_spaces() -> Vec<Space> {
        vec![
            Space {
                name: "alpha".into(),
                id: "$1".into(),
                is_current: true,
                cwd: "/repo/alpha".into(),
                windows: vec![Window::default(), Window::default()],
                counts: Counts {
                    needs: 1,
                    failed: 0,
                    working: 2,
                    done: 1,
                    ..Default::default()
                },
                ..Default::default()
            },
            Space {
                name: "beta".into(),
                id: "$2".into(),
                is_current: false,
                windows: vec![Window::default()],
                panes: vec![Pane {
                    id: "%5".into(),
                    status: Status::Failed,
                    is_active: true,
                    cwd: "/repo/beta".into(),
                    ..Default::default()
                }],
                ..Default::default()
            },
        ]
    }

    #[test]
    fn validates_space_names() {
        assert!(valid_space_name("alpha"));
        assert!(valid_space_name("my-space_1"));
        assert!(!valid_space_name(""));
        assert!(!valid_space_name("bad:name"));
        assert!(!valid_space_name("bad.name"));
    }

    #[tokio::test]
    async fn list_default_and_json_render_spaces() {
        let dir = temp_dir("list");
        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind");

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let (read_half, mut write_half) = stream.into_split();
            let mut reader = BufReader::new(read_half);
            handle_auth(&mut reader, &mut write_half).await;

            for _ in 0..2 {
                let mut line = String::new();
                reader.read_line(&mut line).await.expect("read req");
                let req: RpcRequest = serde_json::from_str(line.trim()).expect("parse");
                assert_eq!(req.method, rpc_methods::BACKEND_SPACES_LIST);
                let resp = RpcResponse::ok(
                    req.id,
                    serde_json::to_value(BackendSpacesListResult {
                        spaces: sample_spaces(),
                    })
                    .unwrap(),
                );
                write_frame(&mut write_half, &resp).await;
            }
        });

        let client = RpcClient::connect_cli(&endpoint_for(&sock_path))
            .await
            .expect("connect");

        let table = execute(
            &client,
            SpaceArgs { subcommand: None },
            false,
            false,
            |_| Ok(false),
        )
        .await
        .expect("list table");
        assert!(table.contains("SPACE"));
        assert!(table.contains("* alpha"));
        assert!(table.contains("/repo/alpha"));
        assert!(table.contains("  beta"));
        assert!(table.contains("/repo/beta"));

        let json_out = execute(
            &client,
            SpaceArgs {
                subcommand: Some(SpaceCommand::List),
            },
            true,
            false,
            |_| Ok(false),
        )
        .await
        .expect("list json");
        let parsed: serde_json::Value = serde_json::from_str(&json_out).expect("valid json");
        assert_eq!(parsed.as_array().unwrap().len(), 2);
        assert_eq!(parsed[0]["name"], "alpha");

        server.await.expect("server");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn current_resolves_active_or_sole_space_and_errors_when_ambiguous() {
        let dir = temp_dir("current");
        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind");

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let (read_half, mut write_half) = stream.into_split();
            let mut reader = BufReader::new(read_half);
            handle_auth(&mut reader, &mut write_half).await;

            let responses = vec![
                sample_spaces(),
                vec![Space {
                    name: "solo".into(),
                    is_current: false,
                    ..Default::default()
                }],
                vec![],
            ];
            for spaces in responses {
                let mut line = String::new();
                reader.read_line(&mut line).await.expect("read req");
                let req: RpcRequest = serde_json::from_str(line.trim()).expect("parse");
                let resp = RpcResponse::ok(
                    req.id,
                    serde_json::to_value(BackendSpacesListResult { spaces }).unwrap(),
                );
                write_frame(&mut write_half, &resp).await;
            }
        });

        let client = RpcClient::connect_cli(&endpoint_for(&sock_path))
            .await
            .expect("connect");

        let cur = execute(
            &client,
            SpaceArgs {
                subcommand: Some(SpaceCommand::Current),
            },
            false,
            false,
            |_| Ok(false),
        )
        .await
        .expect("current");
        assert_eq!(cur, "alpha\n");

        let solo = execute(
            &client,
            SpaceArgs {
                subcommand: Some(SpaceCommand::Current),
            },
            false,
            false,
            |_| Ok(false),
        )
        .await
        .expect("solo");
        assert_eq!(solo, "solo\n");

        let err = execute(
            &client,
            SpaceArgs {
                subcommand: Some(SpaceCommand::Current),
            },
            false,
            false,
            |_| Ok(false),
        )
        .await
        .expect_err("expected error");
        assert!(err.to_string().contains("no current space"));

        server.await.expect("server");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn new_switch_rename_and_close_execute_expected_verbs() {
        let dir = temp_dir("verbs");
        let work_dir = dir.join("proj");
        std::fs::create_dir_all(&work_dir).expect("create proj dir");
        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind");
        let expected_cwd = work_dir.to_string_lossy().into_owned();

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let (read_half, mut write_half) = stream.into_split();
            let mut reader = BufReader::new(read_half);
            handle_auth(&mut reader, &mut write_half).await;

            // 1. new duplicate check -> spaces list
            let mut line = String::new();
            reader.read_line(&mut line).await.unwrap();
            let req: RpcRequest = serde_json::from_str(line.trim()).unwrap();
            assert_eq!(req.method, rpc_methods::BACKEND_SPACES_LIST);
            write_frame(
                &mut write_half,
                &RpcResponse::ok(
                    req.id,
                    serde_json::to_value(BackendSpacesListResult {
                        spaces: sample_spaces(),
                    })
                    .unwrap(),
                ),
            )
            .await;

            // 2. new valid -> spaces list + CreateSpace
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            let req: RpcRequest = serde_json::from_str(line.trim()).unwrap();
            assert_eq!(req.method, rpc_methods::BACKEND_SPACES_LIST);
            write_frame(
                &mut write_half,
                &RpcResponse::ok(
                    req.id,
                    serde_json::to_value(BackendSpacesListResult {
                        spaces: sample_spaces(),
                    })
                    .unwrap(),
                ),
            )
            .await;

            line.clear();
            reader.read_line(&mut line).await.unwrap();
            let req: RpcRequest = serde_json::from_str(line.trim()).unwrap();
            assert_eq!(req.method, rpc_methods::BACKEND_EXEC);
            let params: BackendExecParams = serde_json::from_value(req.params.unwrap()).unwrap();
            assert_eq!(
                params.verb,
                BackendVerb::CreateSpace {
                    name: "gamma".into(),
                    cwd: expected_cwd,
                }
            );
            write_frame(
                &mut write_half,
                &RpcResponse::ok(
                    req.id,
                    serde_json::to_value(BackendExecResult {
                        result: BackendVerbResult::Ack,
                    })
                    .unwrap(),
                ),
            )
            .await;

            // 3. switch -> spaces list + OpenSpace
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            let req: RpcRequest = serde_json::from_str(line.trim()).unwrap();
            assert_eq!(req.method, rpc_methods::BACKEND_SPACES_LIST);
            write_frame(
                &mut write_half,
                &RpcResponse::ok(
                    req.id,
                    serde_json::to_value(BackendSpacesListResult {
                        spaces: sample_spaces(),
                    })
                    .unwrap(),
                ),
            )
            .await;

            line.clear();
            reader.read_line(&mut line).await.unwrap();
            let req: RpcRequest = serde_json::from_str(line.trim()).unwrap();
            let params: BackendExecParams = serde_json::from_value(req.params.unwrap()).unwrap();
            assert_eq!(
                params.verb,
                BackendVerb::OpenSpace {
                    name: "beta".into()
                }
            );
            write_frame(
                &mut write_half,
                &RpcResponse::ok(
                    req.id,
                    serde_json::to_value(BackendExecResult {
                        result: BackendVerbResult::Ack,
                    })
                    .unwrap(),
                ),
            )
            .await;

            // 4. rename (default old_name) -> spaces list + RenameSpace
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            let req: RpcRequest = serde_json::from_str(line.trim()).unwrap();
            assert_eq!(req.method, rpc_methods::BACKEND_SPACES_LIST);
            write_frame(
                &mut write_half,
                &RpcResponse::ok(
                    req.id,
                    serde_json::to_value(BackendSpacesListResult {
                        spaces: sample_spaces(),
                    })
                    .unwrap(),
                ),
            )
            .await;

            line.clear();
            reader.read_line(&mut line).await.unwrap();
            let req: RpcRequest = serde_json::from_str(line.trim()).unwrap();
            let params: BackendExecParams = serde_json::from_value(req.params.unwrap()).unwrap();
            assert_eq!(
                params.verb,
                BackendVerb::RenameSpace {
                    old_name: "alpha".into(),
                    new_name: "alpha-2".into(),
                }
            );
            write_frame(
                &mut write_half,
                &RpcResponse::ok(
                    req.id,
                    serde_json::to_value(BackendExecResult {
                        result: BackendVerbResult::Ack,
                    })
                    .unwrap(),
                ),
            )
            .await;

            // 5. close with --yes -> KillSpace
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            let req: RpcRequest = serde_json::from_str(line.trim()).unwrap();
            let params: BackendExecParams = serde_json::from_value(req.params.unwrap()).unwrap();
            assert_eq!(
                params.verb,
                BackendVerb::KillSpace {
                    name: "beta".into()
                }
            );
            write_frame(
                &mut write_half,
                &RpcResponse::ok(
                    req.id,
                    serde_json::to_value(BackendExecResult {
                        result: BackendVerbResult::Ack,
                    })
                    .unwrap(),
                ),
            )
            .await;
        });

        let client = RpcClient::connect_cli(&endpoint_for(&sock_path))
            .await
            .expect("connect");

        // Invalid name fails before RPC.
        let bad = execute(
            &client,
            SpaceArgs {
                subcommand: Some(SpaceCommand::New {
                    name: "bad:name".into(),
                    cwd: Some(work_dir.clone()),
                }),
            },
            false,
            false,
            |_| Ok(false),
        )
        .await
        .expect_err("invalid name");
        assert!(bad.to_string().contains("invalid space name"));

        // Duplicate name fails after list.
        let dup = execute(
            &client,
            SpaceArgs {
                subcommand: Some(SpaceCommand::New {
                    name: "alpha".into(),
                    cwd: Some(work_dir.clone()),
                }),
            },
            false,
            false,
            |_| Ok(false),
        )
        .await
        .expect_err("duplicate");
        assert!(dup.to_string().contains("already exists"));

        // Valid new.
        let created = execute(
            &client,
            SpaceArgs {
                subcommand: Some(SpaceCommand::New {
                    name: "gamma".into(),
                    cwd: Some(work_dir.clone()),
                }),
            },
            false,
            false,
            |_| Ok(false),
        )
        .await
        .expect("create");
        assert_eq!(created, "gamma\n");

        // Switch.
        execute(
            &client,
            SpaceArgs {
                subcommand: Some(SpaceCommand::Switch {
                    name: "beta".into(),
                }),
            },
            false,
            false,
            |_| Ok(false),
        )
        .await
        .expect("switch");

        // Rename current space.
        let renamed = execute(
            &client,
            SpaceArgs {
                subcommand: Some(SpaceCommand::Rename {
                    new_name: "alpha-2".into(),
                    old_name: None,
                }),
            },
            false,
            false,
            |_| Ok(false),
        )
        .await
        .expect("rename");
        assert_eq!(renamed, "alpha-2\n");

        // Close without --yes on non-TTY fails before RPC.
        let refused = execute(
            &client,
            SpaceArgs {
                subcommand: Some(SpaceCommand::Close {
                    name: Some("beta".into()),
                    yes: false,
                }),
            },
            false,
            false,
            |_| Ok(false),
        )
        .await
        .expect_err("refuse without --yes");
        assert!(refused.to_string().contains("--yes"));

        // Close with --yes succeeds.
        execute(
            &client,
            SpaceArgs {
                subcommand: Some(SpaceCommand::Close {
                    name: Some("beta".into()),
                    yes: true,
                }),
            },
            false,
            false,
            |_| Ok(false),
        )
        .await
        .expect("close");

        server.await.expect("server");
        std::fs::remove_dir_all(&dir).ok();
    }
}
