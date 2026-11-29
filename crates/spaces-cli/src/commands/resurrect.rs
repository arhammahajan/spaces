use anyhow::{Context, Result};
use clap::{Args, Subcommand};
use spaces_types::rpc::rpc_methods;
use spaces_types::{BackendExecParams, BackendExitedListResult, BackendVerb};

use spaces_rpc::RpcClient;

/// Arguments for `spaces resurrect`.
#[derive(Debug, Args, Clone)]
pub struct ResurrectArgs {
    #[command(subcommand)]
    pub subcommand: ResurrectCommand,
}

#[derive(Debug, Subcommand, Clone)]
pub enum ResurrectCommand {
    /// Save all currently running spaces immediately
    Save,
    /// Autosave running spaces (throttled unless --force is passed)
    Autosave {
        /// Bypass throttle and save immediately
        #[arg(short, long)]
        force: bool,
    },
    /// Restore a saved/exited space by name
    Restore {
        /// Name of the saved space snapshot
        name: String,
    },
    /// Automatically restore previously open spaces on fresh server start
    #[command(name = "auto-restore")]
    AutoRestore,
    /// List saved/exited space snapshots
    #[command(alias = "ls")]
    List,
}

pub async fn run(client: RpcClient, args: ResurrectArgs, json: bool) -> Result<()> {
    match args.subcommand {
        ResurrectCommand::Save => {
            let res: serde_json::Value = client
                .call("resurrect.autosave", serde_json::json!({ "force": true }))
                .await
                .context("resurrect.autosave RPC failed")?;
            if json {
                println!("{}", serde_json::to_string_pretty(&res)?);
            } else {
                println!("saved spaces");
            }
            Ok(())
        }
        ResurrectCommand::Autosave { force } => {
            let res: serde_json::Value = client
                .call("resurrect.autosave", serde_json::json!({ "force": force }))
                .await
                .context("resurrect.autosave RPC failed")?;
            if json {
                println!("{}", serde_json::to_string_pretty(&res)?);
            }
            Ok(())
        }
        ResurrectCommand::Restore { name } => {
            let res: serde_json::Value = client
                .call(
                    rpc_methods::BACKEND_EXEC,
                    BackendExecParams {
                        verb: BackendVerb::RestoreSpace { name: name.clone() },
                    },
                )
                .await
                .context("backend.exec restore_space failed")?;
            if json {
                println!("{}", serde_json::to_string_pretty(&res)?);
            } else {
                println!("restored {name}");
            }
            Ok(())
        }
        ResurrectCommand::AutoRestore => {
            let res: serde_json::Value = client
                .call("resurrect.auto_restore", serde_json::json!({}))
                .await
                .context("resurrect.auto_restore RPC failed")?;
            if json {
                println!("{}", serde_json::to_string_pretty(&res)?);
            }
            Ok(())
        }
        ResurrectCommand::List => {
            let res: BackendExitedListResult = client
                .call(rpc_methods::BACKEND_EXITED_LIST, serde_json::json!({}))
                .await
                .context("backend.exited.list RPC failed")?;
            if json {
                println!("{}", serde_json::to_string_pretty(&res.exited)?);
            } else if res.exited.is_empty() {
                println!("no saved exited spaces");
            } else {
                println!("  {:<22} {:>4} {:>5}  CWD", "SPACE", "WIN", "PANES");
                for ex in &res.exited {
                    println!(
                        "  {:<22} {:>4} {:>5}  {}",
                        ex.name, ex.window_count, ex.pane_count, ex.cwd
                    );
                }
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use spaces_rpc::DaemonEndpoint;
    use spaces_types::{
        BootId, ExitedSpace, PROTOCOL_VERSION, RpcAuthResult, RpcFrame, RpcRequest, RpcResponse,
        Seq, TimestampMs,
    };
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixListener;

    #[tokio::test]
    async fn resurrect_calls_autosave_auto_restore_and_list() {
        let uniq = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("spaces-resurrect-cli-{uniq}"));
        fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock).unwrap();

        let server = tokio::spawn(async move {
            let mut methods = Vec::new();
            for _ in 0..3 {
                let (stream, _) = listener.accept().await.unwrap();
                let (r, mut w) = stream.into_split();
                let mut lines = BufReader::new(r).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let Ok(RpcFrame::Request(RpcRequest { id, method, .. })) =
                        serde_json::from_str::<RpcFrame>(&line)
                    else {
                        continue;
                    };
                    let result = match method.as_str() {
                        rpc_methods::AUTH => serde_json::to_value(RpcAuthResult {
                            ok: true,
                            protocol_version: PROTOCOL_VERSION,
                            boot_id: BootId("boot_r".into()),
                            client_id: "cli-r".into(),
                            current_seq: Seq(1),
                        })
                        .unwrap(),
                        rpc_methods::BACKEND_EXITED_LIST => {
                            methods.push(method);
                            serde_json::to_value(BackendExitedListResult {
                                exited: vec![ExitedSpace {
                                    name: "old-space".into(),
                                    cwd: "/tmp".into(),
                                    window_count: 1,
                                    pane_count: 2,
                                    ..Default::default()
                                }],
                            })
                            .unwrap()
                        }
                        _ => {
                            methods.push(method);
                            serde_json::json!({ "ok": true })
                        }
                    };
                    let mut raw = serde_json::to_string(&RpcResponse::ok(id, result)).unwrap();
                    raw.push('\n');
                    w.write_all(raw.as_bytes()).await.unwrap();
                }
            }
            methods
        });

        let ep = DaemonEndpoint {
            version: PROTOCOL_VERSION,
            protocol: "ndjson-rpc-2.0".into(),
            pid: std::process::id(),
            uid: 1000,
            socket: sock.to_string_lossy().into_owned(),
            token: "tok".into(),
            boot_id: BootId("boot_r".into()),
            started_ms: TimestampMs(1_700_000_000_000),
        };

        run(
            RpcClient::connect_cli(&ep).await.unwrap(),
            ResurrectArgs {
                subcommand: ResurrectCommand::Autosave { force: true },
            },
            false,
        )
        .await
        .expect("autosave");

        run(
            RpcClient::connect_cli(&ep).await.unwrap(),
            ResurrectArgs {
                subcommand: ResurrectCommand::AutoRestore,
            },
            false,
        )
        .await
        .expect("auto-restore");

        run(
            RpcClient::connect_cli(&ep).await.unwrap(),
            ResurrectArgs {
                subcommand: ResurrectCommand::List,
            },
            true,
        )
        .await
        .expect("list");

        let seen = server.await.unwrap();
        assert_eq!(
            seen,
            vec![
                "resurrect.autosave",
                "resurrect.auto_restore",
                rpc_methods::BACKEND_EXITED_LIST,
            ]
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
