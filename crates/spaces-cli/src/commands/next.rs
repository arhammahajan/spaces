use anyhow::{Context, Result};
use serde::Serialize;
use spaces_types::rpc::{
    BackendExecParams, BackendExecResult, BackendSpacesListResult, rpc_methods,
};
use spaces_types::{BackendVerb, Space, Status};

use crate::rpc::RpcClient;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct NextTarget {
    session: String,
    window_id: String,
    pane_id: String,
    target: String,
    status: &'static str,
}

/// Jumps to the highest-priority attention pane (`NeedsYou` > `Failed` > `Done`).
pub async fn run(client: RpcClient, json: bool) -> Result<()> {
    match execute(&client, json).await? {
        Some(out) => print!("{out}"),
        None => eprintln!("spaces: no attention panes"),
    }
    Ok(())
}

async fn execute(client: &RpcClient, json: bool) -> Result<Option<String>> {
    let res: BackendSpacesListResult = client
        .call(rpc_methods::BACKEND_SPACES_LIST, ())
        .await
        .context("backend.spaces.list RPC failed")?;

    let Some(picked) = pick_next_target(&res.spaces) else {
        return Ok(None);
    };

    let _: BackendExecResult = client
        .call(
            rpc_methods::BACKEND_EXEC,
            BackendExecParams {
                verb: BackendVerb::FocusPane {
                    session: picked.session.clone(),
                    window_id: picked.window_id.clone(),
                    pane_id: picked.pane_id.clone(),
                },
            },
        )
        .await
        .context("backend.exec FocusPane RPC failed")?;

    if json {
        let mut out = serde_json::to_string_pretty(&picked)?;
        out.push('\n');
        return Ok(Some(out));
    }

    Ok(Some(format!("{}\n", picked.target)))
}

fn attention_priority(status: Status) -> Option<(u8, &'static str)> {
    match status {
        Status::NeedsYou => Some((0, "needs")),
        Status::Failed => Some((1, "failed")),
        Status::Done => Some((2, "done")),
        Status::Working | Status::Quiet | Status::NewOutput | Status::Idle => None,
    }
}

fn pick_next_target(spaces: &[Space]) -> Option<NextTarget> {
    let mut candidates = Vec::new();
    for space in spaces {
        for pane in &space.panes {
            let Some((prio, status_str)) = attention_priority(pane.status) else {
                continue;
            };
            let target = format!("{}:{}.{}", space.name, pane.window_id, pane.id);
            candidates.push((
                (
                    prio,
                    space.name.as_str(),
                    pane.window_index,
                    pane.numeric_id,
                ),
                NextTarget {
                    session: space.name.clone(),
                    window_id: pane.window_id.clone(),
                    pane_id: pane.id.clone(),
                    target,
                    status: status_str,
                },
            ));
        }
    }

    candidates.sort_by(|a, b| a.0.cmp(&b.0));
    candidates.into_iter().next().map(|(_, target)| target)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use serde::Serialize;
    use spaces_types::rpc_core::{RpcAuthParams, RpcAuthResult, RpcRequest, RpcResponse};
    use spaces_types::{BackendVerbResult, BootId, PROTOCOL_VERSION, Pane, Seq, TimestampMs};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixListener;

    use super::*;
    use crate::endpoint::DaemonEndpoint;

    fn temp_dir(prefix: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("spaces-cli-next-{prefix}-{}", uuid::Uuid::new_v4()));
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
        let auth_params: RpcAuthParams =
            serde_json::from_value(auth_req.params.expect("auth params")).expect("decode auth");
        let auth_resp = RpcResponse::ok(
            auth_req.id,
            serde_json::to_value(RpcAuthResult {
                ok: true,
                protocol_version: PROTOCOL_VERSION,
                boot_id: BootId::from("boot_next"),
                client_id: auth_params.client_id.unwrap_or_else(|| "cli-1".to_owned()),
                current_seq: Seq(1),
            })
            .unwrap(),
        );
        write_frame(writer, &auth_resp).await;
    }

    #[test]
    fn picks_by_priority_and_deterministic_tie_breakers() {
        let spaces = vec![
            Space {
                name: "zeta".into(),
                panes: vec![Pane {
                    id: "%9".into(),
                    numeric_id: 9,
                    window_id: "@1".into(),
                    window_index: 1,
                    status: Status::NeedsYou,
                    ..Default::default()
                }],
                ..Default::default()
            },
            Space {
                name: "alpha".into(),
                panes: vec![
                    Pane {
                        id: "%5".into(),
                        numeric_id: 5,
                        window_id: "@2".into(),
                        window_index: 2,
                        status: Status::NeedsYou,
                        ..Default::default()
                    },
                    Pane {
                        id: "%3".into(),
                        numeric_id: 3,
                        window_id: "@1".into(),
                        window_index: 1,
                        status: Status::NeedsYou,
                        ..Default::default()
                    },
                    Pane {
                        id: "%1".into(),
                        numeric_id: 1,
                        window_id: "@0".into(),
                        window_index: 0,
                        status: Status::Failed,
                        ..Default::default()
                    },
                ],
                ..Default::default()
            },
        ];

        let picked = pick_next_target(&spaces).expect("picked");
        assert_eq!(picked.target, "alpha:@1.%3");
        assert_eq!(picked.status, "needs");
    }

    #[tokio::test]
    async fn focuses_highest_priority_pane_and_handles_empty() {
        let dir = temp_dir("focus");
        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind");

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let (read_half, mut write_half) = stream.into_split();
            let mut reader = BufReader::new(read_half);
            handle_auth(&mut reader, &mut write_half).await;

            // 1. No attention panes
            let mut line = String::new();
            reader.read_line(&mut line).await.unwrap();
            let req: RpcRequest = serde_json::from_str(line.trim()).unwrap();
            assert_eq!(req.method, rpc_methods::BACKEND_SPACES_LIST);
            write_frame(
                &mut write_half,
                &RpcResponse::ok(
                    req.id,
                    serde_json::to_value(BackendSpacesListResult {
                        spaces: vec![Space {
                            name: "idle".into(),
                            panes: vec![Pane {
                                id: "%1".into(),
                                status: Status::Working,
                                ..Default::default()
                            }],
                            ..Default::default()
                        }],
                    })
                    .unwrap(),
                ),
            )
            .await;

            // 2. Has Failed & Done -> focuses Failed
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            let req: RpcRequest = serde_json::from_str(line.trim()).unwrap();
            assert_eq!(req.method, rpc_methods::BACKEND_SPACES_LIST);
            write_frame(
                &mut write_half,
                &RpcResponse::ok(
                    req.id,
                    serde_json::to_value(BackendSpacesListResult {
                        spaces: vec![Space {
                            name: "dev".into(),
                            panes: vec![
                                Pane {
                                    id: "%1".into(),
                                    numeric_id: 1,
                                    window_id: "@1".into(),
                                    window_index: 1,
                                    status: Status::Done,
                                    ..Default::default()
                                },
                                Pane {
                                    id: "%2".into(),
                                    numeric_id: 2,
                                    window_id: "@2".into(),
                                    window_index: 2,
                                    status: Status::Failed,
                                    ..Default::default()
                                },
                            ],
                            ..Default::default()
                        }],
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
                BackendVerb::FocusPane {
                    session: "dev".into(),
                    window_id: "@2".into(),
                    pane_id: "%2".into(),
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

        let endpoint = DaemonEndpoint {
            version: PROTOCOL_VERSION,
            protocol: "ndjson-rpc/uds".to_owned(),
            pid: 1,
            uid: 1000,
            socket: sock_path.to_string_lossy().into_owned(),
            token: "tok".to_owned(),
            boot_id: BootId::from("boot_next"),
            started_ms: TimestampMs(1),
        };
        let client = RpcClient::connect(&endpoint).await.expect("connect");

        let none = execute(&client, false).await.expect("empty");
        assert!(none.is_none());

        let out = execute(&client, false).await.expect("focus");
        assert_eq!(out.as_deref(), Some("dev:@2.%2\n"));

        server.await.expect("server");
        std::fs::remove_dir_all(&dir).ok();
    }
}
