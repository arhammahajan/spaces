use std::path::PathBuf;

use anyhow::{Context, Result, bail};
use clap::Args;
use spaces_types::BackendVerb;
use spaces_types::rpc::{BackendExecParams, BackendExecResult, rpc_methods};

use crate::rpc::RpcClient;

#[derive(Debug, Clone, Args)]
pub struct AgentArgs {
    /// Agent name to launch (e.g., claude, codex, gemini)
    pub name: String,

    /// Optional harness profile name
    #[arg(long)]
    pub profile: Option<String>,

    /// Target space/session name (defaults to current space on daemon)
    #[arg(long)]
    pub session: Option<String>,

    /// Working directory for the agent (defaults to $PWD / current dir)
    #[arg(long)]
    pub cwd: Option<PathBuf>,

    /// Extra arguments passed through to the agent after `--`
    #[arg(last = true)]
    pub args: Vec<String>,
}

/// Launches an agent window via `spacesd` (`BackendVerb::LaunchAgent`).
pub async fn run(client: RpcClient, args: AgentArgs) -> Result<()> {
    execute(&client, args).await
}

async fn execute(client: &RpcClient, args: AgentArgs) -> Result<()> {
    let agent = args.name.trim().to_owned();
    if agent.is_empty() {
        bail!("agent name must not be empty");
    }

    let cwd = resolve_cwd(args.cwd)?;
    let verb = BackendVerb::LaunchAgent {
        session: args.session.unwrap_or_default(),
        cwd: cwd.to_string_lossy().into_owned(),
        agent,
        profile: args.profile.unwrap_or_default(),
        args: if args.args.is_empty() {
            None
        } else {
            Some(args.args)
        },
    };

    let _: BackendExecResult = client
        .call(rpc_methods::BACKEND_EXEC, BackendExecParams { verb })
        .await
        .context("backend.exec LaunchAgent RPC failed")?;
    Ok(())
}

fn resolve_cwd(cwd: Option<PathBuf>) -> Result<PathBuf> {
    let path = match cwd {
        Some(p) => p,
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

#[cfg(test)]
mod tests {
    use serde::Serialize;
    use spaces_types::rpc_core::{RpcAuthParams, RpcAuthResult, RpcRequest, RpcResponse};
    use spaces_types::{BackendVerbResult, BootId, PROTOCOL_VERSION, Seq, TimestampMs};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixListener;

    use super::*;
    use crate::endpoint::DaemonEndpoint;

    fn temp_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "spaces-cli-agent-{prefix}-{}",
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
            serde_json::from_value(auth_req.params.expect("auth params")).expect("decode auth");
        let auth_resp = RpcResponse::ok(
            auth_req.id,
            serde_json::to_value(RpcAuthResult {
                ok: true,
                protocol_version: PROTOCOL_VERSION,
                boot_id: BootId::from("boot_agent"),
                client_id: auth_params.client_id.unwrap_or_else(|| "cli-1".to_owned()),
                current_seq: Seq(1),
            })
            .unwrap(),
        );
        write_frame(writer, &auth_resp).await;
    }

    #[tokio::test]
    async fn launches_agent_with_profile_session_cwd_and_args() {
        let dir = temp_dir("launch");
        let work_dir = dir.join("repo");
        std::fs::create_dir_all(&work_dir).expect("create repo dir");
        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind");
        let expected_cwd = work_dir.to_string_lossy().into_owned();

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let (read_half, mut write_half) = stream.into_split();
            let mut reader = BufReader::new(read_half);
            handle_auth(&mut reader, &mut write_half).await;

            // 1. With profile, session, and extra args
            let mut line = String::new();
            reader.read_line(&mut line).await.unwrap();
            let req: RpcRequest = serde_json::from_str(line.trim()).unwrap();
            assert_eq!(req.method, rpc_methods::BACKEND_EXEC);
            let params: BackendExecParams = serde_json::from_value(req.params.unwrap()).unwrap();
            assert_eq!(
                params.verb,
                BackendVerb::LaunchAgent {
                    session: "dev".into(),
                    cwd: expected_cwd.clone(),
                    agent: "claude".into(),
                    profile: "work".into(),
                    args: Some(vec!["--resume".into(), "sess-1".into()]),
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

            // 2. Minimal (no profile, no session, no extra args)
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            let req: RpcRequest = serde_json::from_str(line.trim()).unwrap();
            let params: BackendExecParams = serde_json::from_value(req.params.unwrap()).unwrap();
            assert_eq!(
                params.verb,
                BackendVerb::LaunchAgent {
                    session: String::new(),
                    cwd: expected_cwd,
                    agent: "codex".into(),
                    profile: String::new(),
                    args: None,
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
            boot_id: BootId::from("boot_agent"),
            started_ms: TimestampMs(1),
        };
        let client = RpcClient::connect(&endpoint).await.expect("connect");

        // Non-existent CWD fails before RPC.
        let bad_cwd = execute(
            &client,
            AgentArgs {
                name: "claude".into(),
                profile: None,
                session: None,
                cwd: Some(dir.join("does-not-exist")),
                args: vec![],
            },
        )
        .await
        .expect_err("expected missing dir error");
        assert!(bad_cwd.to_string().contains("not a directory"));

        execute(
            &client,
            AgentArgs {
                name: "claude".into(),
                profile: Some("work".into()),
                session: Some("dev".into()),
                cwd: Some(work_dir.clone()),
                args: vec!["--resume".into(), "sess-1".into()],
            },
        )
        .await
        .expect("launch full");

        execute(
            &client,
            AgentArgs {
                name: "codex".into(),
                profile: None,
                session: None,
                cwd: Some(work_dir),
                args: vec![],
            },
        )
        .await
        .expect("launch minimal");

        server.await.expect("server");
        std::fs::remove_dir_all(&dir).ok();
    }
}
