use anyhow::{Context, Result, bail};
use clap::Args;
use serde::Serialize;
use spaces_types::rpc::{BackendExecParams, BackendExecResult, rpc_methods};
use spaces_types::{BackendVerb, DaemonStatusResult};

use spaces_rpc::RpcClient;

const VALID_PANE_STATES: &[&str] = &[
    "idle", "working", "done", "blocked", "error", "failed", "clear",
];

/// Arguments for `spaces status [STATE] [--app A] [--profile P] [--kind K] [--msg M] [--pane %N]`.
#[derive(Debug, Clone, Default, Args)]
pub struct StatusArgs {
    /// Optional pane state (idle, working, done, blocked, error, failed, clear).
    /// Omit to show spacesd daemon status.
    pub state: Option<String>,

    /// Agent or application name (@spaces_app)
    #[arg(long)]
    pub app: Option<String>,

    /// Agent profile name (@spaces_profile)
    #[arg(long)]
    pub profile: Option<String>,

    /// Status kind (@spaces_kind)
    #[arg(long)]
    pub kind: Option<String>,

    /// Status message (@spaces_msg)
    #[arg(long)]
    pub msg: Option<String>,

    /// Target tmux pane ID (defaults to $TMUX_PANE)
    #[arg(long)]
    pub pane: Option<String>,
}

#[derive(Debug, Serialize)]
struct PaneStatusAckJson<'a> {
    ok: bool,
    pane_id: &'a str,
    state: &'a str,
}

/// Runs `spaces status`:
/// - When `args.state` is `None`, queries and prints `daemon.status`.
/// - When `args.state` is `Some(_)`, sets `@spaces_*` options via `BackendVerb::SetPaneStatus`.
pub async fn run(client: RpcClient, args: StatusArgs, json: bool) -> Result<()> {
    let tmux_pane_env = std::env::var("TMUX_PANE").ok();
    let output = execute(&client, &args, json, tmux_pane_env.as_deref()).await?;
    if !output.is_empty() {
        print!("{output}");
    }
    Ok(())
}

/// Executes either daemon status or pane status and returns formatted stdout output.
pub async fn execute(
    client: &RpcClient,
    args: &StatusArgs,
    json: bool,
    tmux_pane_env: Option<&str>,
) -> Result<String> {
    let Some(raw_state) = args.state.as_deref() else {
        return execute_daemon_status(client, json).await;
    };

    let normalized_state = raw_state.trim().to_ascii_lowercase();
    if !VALID_PANE_STATES.contains(&normalized_state.as_str()) {
        bail!(
            "invalid state {raw_state:?} (expected one of: idle, working, done, blocked, error, failed, clear)"
        );
    }

    let wire_state = if normalized_state == "failed" {
        "error".to_owned()
    } else {
        normalized_state
    };

    let pane_id = args
        .pane
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| tmux_pane_env.map(str::trim).filter(|s| !s.is_empty()))
        .map(ToOwned::to_owned);

    let Some(pane_id) = pane_id else {
        bail!("no pane specified (pass --pane or run inside tmux)");
    };

    let _res: BackendExecResult = client
        .call(
            rpc_methods::BACKEND_EXEC,
            BackendExecParams {
                verb: BackendVerb::SetPaneStatus {
                    pane_id: pane_id.clone(),
                    state: wire_state.clone(),
                    app: args.app.clone(),
                    profile: args.profile.clone(),
                    kind: args.kind.clone(),
                    msg: args.msg.clone(),
                },
            },
        )
        .await
        .context("backend.exec (set_pane_status) RPC failed")?;

    if json {
        let mut out = serde_json::to_string_pretty(&PaneStatusAckJson {
            ok: true,
            pane_id: &pane_id,
            state: &wire_state,
        })?;
        out.push('\n');
        return Ok(out);
    }

    Ok(String::new())
}

async fn execute_daemon_status(client: &RpcClient, json: bool) -> Result<String> {
    let res: DaemonStatusResult = client
        .call(rpc_methods::DAEMON_STATUS, ())
        .await
        .context("daemon.status RPC failed")?;

    if json {
        let mut out = serde_json::to_string_pretty(&res)?;
        out.push('\n');
        return Ok(out);
    }

    Ok(format!(
        "boot_id: {}\nprotocol_version: {}\npid: {}\nuptime_ms: {}\ncurrent_seq: {}\nactive_threads: {}\nactive_ptys: {}\nconnected_clients: {}\n",
        res.boot_id,
        res.protocol_version,
        res.pid,
        res.uptime_ms,
        res.current_seq.0,
        res.active_threads,
        res.active_ptys,
        res.connected_clients,
    ))
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use clap::Parser;
    use serde_json::json;
    use spaces_types::rpc_core::{RpcAuthParams, RpcAuthResult, RpcRequest, RpcResponse};
    use spaces_types::{BackendVerbResult, BootId, PROTOCOL_VERSION, Seq, TimestampMs};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixListener;

    use super::*;
    use spaces_rpc::DaemonEndpoint;

    #[derive(Debug, Parser)]
    struct TestStatusCli {
        #[command(flatten)]
        args: StatusArgs,
    }

    fn temp_socket_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "spaces-cli-status-{prefix}-{}",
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
        let auth_params: RpcAuthParams =
            serde_json::from_value(auth_req.params.expect("params")).expect("decode");
        write_frame(
            writer,
            &RpcResponse::ok(
                auth_req.id,
                serde_json::to_value(RpcAuthResult {
                    ok: true,
                    protocol_version: PROTOCOL_VERSION,
                    boot_id: BootId::from("boot_status"),
                    client_id: auth_params.client_id.unwrap_or_else(|| "cli".to_owned()),
                    current_seq: Seq(9),
                })
                .unwrap(),
            ),
        )
        .await;
    }

    fn mock_endpoint(sock_path: &std::path::Path) -> DaemonEndpoint {
        DaemonEndpoint {
            version: PROTOCOL_VERSION,
            protocol: "ndjson-rpc/uds".to_owned(),
            pid: 1,
            uid: 1000,
            socket: sock_path.to_string_lossy().into_owned(),
            token: "tok".to_owned(),
            boot_id: BootId::from("boot_status"),
            started_ms: TimestampMs(1),
        }
    }

    #[test]
    fn parses_daemon_and_pane_status_cli_forms() {
        let daemon = TestStatusCli::try_parse_from(["status"]).expect("parse daemon status");
        assert!(daemon.args.state.is_none());

        let pane = TestStatusCli::try_parse_from([
            "status",
            "working",
            "--app",
            "claude",
            "--profile",
            "work",
            "--kind",
            "agent",
            "--msg",
            "running tests",
            "--pane",
            "%12",
        ])
        .expect("parse pane status");
        assert_eq!(pane.args.state.as_deref(), Some("working"));
        assert_eq!(pane.args.app.as_deref(), Some("claude"));
        assert_eq!(pane.args.profile.as_deref(), Some("work"));
        assert_eq!(pane.args.kind.as_deref(), Some("agent"));
        assert_eq!(pane.args.msg.as_deref(), Some("running tests"));
        assert_eq!(pane.args.pane.as_deref(), Some("%12"));
    }

    #[tokio::test]
    async fn dispatches_daemon_status_when_state_is_none() {
        let dir = temp_socket_dir("daemon");
        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind mock socket");

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let (read_half, mut write_half) = stream.into_split();
            let mut reader = BufReader::new(read_half);
            handle_auth(&mut reader, &mut write_half).await;

            for _ in 0..2 {
                let mut line = String::new();
                reader.read_line(&mut line).await.expect("read status");
                let req: RpcRequest = serde_json::from_str(line.trim()).expect("parse status");
                assert_eq!(req.method, rpc_methods::DAEMON_STATUS);
                write_frame(
                    &mut write_half,
                    &RpcResponse::ok(
                        req.id,
                        serde_json::to_value(DaemonStatusResult {
                            boot_id: BootId::from("boot_status"),
                            protocol_version: PROTOCOL_VERSION,
                            pid: 1234,
                            started_at_ms: TimestampMs(1_000),
                            uptime_ms: 5678,
                            current_seq: Seq(9),
                            active_threads: 2,
                            active_ptys: 1,
                            connected_clients: 3,
                        })
                        .unwrap(),
                    ),
                )
                .await;
            }
        });

        let client = RpcClient::connect_cli(&mock_endpoint(&sock_path))
            .await
            .expect("connect");

        let text = execute(&client, &StatusArgs::default(), false, None)
            .await
            .expect("daemon text");
        assert!(text.contains("boot_id: boot_status"));
        assert!(text.contains("pid: 1234"));
        assert!(text.contains("connected_clients: 3"));

        let raw_json = execute(&client, &StatusArgs::default(), true, None)
            .await
            .expect("daemon json");
        let parsed: serde_json::Value = serde_json::from_str(&raw_json).expect("valid json");
        assert_eq!(parsed["pid"], json!(1234));
        assert_eq!(parsed["active_threads"], json!(2));

        server.await.expect("server");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn dispatches_set_pane_status_and_validates_state_and_pane() {
        let dir = temp_socket_dir("pane");
        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind mock socket");

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let (read_half, mut write_half) = stream.into_split();
            let mut reader = BufReader::new(read_half);
            handle_auth(&mut reader, &mut write_half).await;

            // 1. Expect failed -> normalized to "error" using TMUX_PANE fallback
            let mut line = String::new();
            reader.read_line(&mut line).await.expect("read set 1");
            let req1: RpcRequest = serde_json::from_str(line.trim()).expect("parse req1");
            assert_eq!(req1.method, rpc_methods::BACKEND_EXEC);
            let params1: BackendExecParams =
                serde_json::from_value(req1.params.expect("params")).expect("decode");
            assert_eq!(
                params1.verb,
                BackendVerb::SetPaneStatus {
                    pane_id: "%5".to_owned(),
                    state: "error".to_owned(),
                    app: Some("codex".to_owned()),
                    profile: None,
                    kind: None,
                    msg: Some("exit 1".to_owned()),
                }
            );
            write_frame(
                &mut write_half,
                &RpcResponse::ok(
                    req1.id,
                    serde_json::to_value(BackendExecResult {
                        result: BackendVerbResult::Ack,
                    })
                    .unwrap(),
                ),
            )
            .await;

            // 2. Expect explicit --pane overriding TMUX_PANE with "clear"
            line.clear();
            reader.read_line(&mut line).await.expect("read set 2");
            let req2: RpcRequest = serde_json::from_str(line.trim()).expect("parse req2");
            let params2: BackendExecParams =
                serde_json::from_value(req2.params.expect("params")).expect("decode");
            assert_eq!(
                params2.verb,
                BackendVerb::SetPaneStatus {
                    pane_id: "%9".to_owned(),
                    state: "clear".to_owned(),
                    app: None,
                    profile: None,
                    kind: None,
                    msg: None,
                }
            );
            write_frame(
                &mut write_half,
                &RpcResponse::ok(
                    req2.id,
                    serde_json::to_value(BackendExecResult {
                        result: BackendVerbResult::Ack,
                    })
                    .unwrap(),
                ),
            )
            .await;
        });

        let client = RpcClient::connect_cli(&mock_endpoint(&sock_path))
            .await
            .expect("connect");

        let bad_state = execute(
            &client,
            &StatusArgs {
                state: Some("bogus".to_owned()),
                ..Default::default()
            },
            false,
            Some("%5"),
        )
        .await
        .expect_err("invalid state");
        assert!(bad_state.to_string().contains("invalid state"));

        let no_pane = execute(
            &client,
            &StatusArgs {
                state: Some("working".to_owned()),
                ..Default::default()
            },
            false,
            None,
        )
        .await
        .expect_err("missing pane");
        assert!(no_pane.to_string().contains("no pane"));

        let out1 = execute(
            &client,
            &StatusArgs {
                state: Some("failed".to_owned()),
                app: Some("codex".to_owned()),
                msg: Some("exit 1".to_owned()),
                ..Default::default()
            },
            false,
            Some("%5"),
        )
        .await
        .expect("set failed ok");
        assert_eq!(out1, "");

        let out2 = execute(
            &client,
            &StatusArgs {
                state: Some("clear".to_owned()),
                pane: Some("%9".to_owned()),
                ..Default::default()
            },
            true,
            Some("%5"),
        )
        .await
        .expect("clear ok");
        let parsed: serde_json::Value = serde_json::from_str(&out2).expect("valid json");
        assert_eq!(parsed["ok"], json!(true));
        assert_eq!(parsed["pane_id"], json!("%9"));
        assert_eq!(parsed["state"], json!("clear"));

        server.await.expect("server");
        std::fs::remove_dir_all(&dir).ok();
    }
}
