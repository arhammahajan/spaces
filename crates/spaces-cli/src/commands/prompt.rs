use anyhow::{Context, Result, bail};
use clap::Args;
use spaces_types::rpc::{BackendExecParams, BackendExecResult, rpc_methods};
use spaces_types::{BackendVerb, BackendVerbResult};

use spaces_rpc::RpcClient;

/// Arguments for `spaces prompt <target> <text...>`.
#[derive(Debug, Clone, Args)]
pub struct PromptArgs {
    /// Target tmux pane, window, or session (e.g. %1, space:0.0)
    pub target: String,

    /// Literal text to send (joined with spaces, followed by Enter)
    #[arg(required = true, trailing_var_arg = true, allow_hyphen_values = true)]
    pub text: Vec<String>,
}

/// Arguments for `spaces read <target> [--lines N]`.
#[derive(Debug, Clone, Args)]
pub struct ReadArgs {
    /// Target tmux pane, window, or session
    pub target: String,

    /// Number of lines to capture from the pane viewport
    #[arg(long, default_value_t = 200)]
    pub lines: u32,
}

/// Sends literal text + Enter to a tmux pane/window/session via `backend.exec`.
pub async fn run_prompt(client: RpcClient, args: PromptArgs) -> Result<()> {
    execute_prompt(&client, &args).await
}

/// Executes `BackendVerb::SendKeys` against the connected daemon.
pub async fn execute_prompt(client: &RpcClient, args: &PromptArgs) -> Result<()> {
    let target = args.target.trim();
    if target.is_empty() {
        bail!("target must not be empty");
    }
    let text = args.text.join(" ");
    if text.trim().is_empty() {
        bail!("prompt text must not be empty");
    }

    let _res: BackendExecResult = client
        .call(
            rpc_methods::BACKEND_EXEC,
            BackendExecParams {
                verb: BackendVerb::SendKeys {
                    target: target.to_owned(),
                    text,
                },
            },
        )
        .await
        .context("backend.exec (send_keys) RPC failed")?;

    Ok(())
}

/// Captures a pane viewport via `backend.exec` (`capture_pane`) and prints it.
pub async fn run_read(client: RpcClient, args: ReadArgs) -> Result<()> {
    let output = execute_read(&client, &args).await?;
    if !output.is_empty() {
        print!("{output}");
    }
    Ok(())
}

/// Executes `BackendVerb::CapturePane` and returns output with trailing newline when non-empty.
pub async fn execute_read(client: &RpcClient, args: &ReadArgs) -> Result<String> {
    let target = args.target.trim();
    if target.is_empty() {
        bail!("target must not be empty");
    }
    if args.lines == 0 {
        bail!("--lines must be a positive number");
    }

    let res: BackendExecResult = client
        .call(
            rpc_methods::BACKEND_EXEC,
            BackendExecParams {
                verb: BackendVerb::CapturePane {
                    target: target.to_owned(),
                    lines: args.lines,
                },
            },
        )
        .await
        .context("backend.exec (capture_pane) RPC failed")?;

    let mut text = match res.result {
        BackendVerbResult::Captured { text } => text,
        other => bail!("unexpected backend.exec result for capture_pane: {other:?}"),
    };

    if text.is_empty() {
        return Ok(String::new());
    }
    if !text.ends_with('\n') {
        text.push('\n');
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use clap::Parser;
    use serde::Serialize;
    use spaces_types::rpc_core::{RpcAuthParams, RpcAuthResult, RpcRequest, RpcResponse};
    use spaces_types::{BootId, PROTOCOL_VERSION, Seq, TimestampMs};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixListener;

    use super::*;
    use spaces_rpc::DaemonEndpoint;

    #[derive(Debug, Parser)]
    struct TestPromptCli {
        #[command(flatten)]
        args: PromptArgs,
    }

    #[derive(Debug, Parser)]
    struct TestReadCli {
        #[command(flatten)]
        args: ReadArgs,
    }

    fn temp_socket_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "spaces-cli-prompt-{prefix}-{}",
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
                boot_id: BootId::from("boot_prompt"),
                client_id: auth_params.client_id.unwrap_or_else(|| "cli-1".to_owned()),
                current_seq: Seq(1),
            })
            .unwrap(),
        );
        write_frame(writer, &auth_resp).await;
    }

    fn mock_endpoint(sock_path: &std::path::Path) -> DaemonEndpoint {
        DaemonEndpoint {
            version: PROTOCOL_VERSION,
            protocol: "ndjson-rpc/uds".to_owned(),
            pid: 1,
            uid: 1000,
            socket: sock_path.to_string_lossy().into_owned(),
            token: "tok".to_owned(),
            boot_id: BootId::from("boot_prompt"),
            started_ms: TimestampMs(1),
        }
    }

    #[test]
    fn parses_prompt_with_hyphen_values_and_read_defaults() {
        let parsed = TestPromptCli::try_parse_from(["prompt", "%3", "--fix", "the", "tests"])
            .expect("parse prompt with hyphen");
        assert_eq!(parsed.args.target, "%3");
        assert_eq!(parsed.args.text, vec!["--fix", "the", "tests"]);

        let read_default = TestReadCli::try_parse_from(["read", "dev:0.1"]).expect("parse read");
        assert_eq!(read_default.args.target, "dev:0.1");
        assert_eq!(read_default.args.lines, 200);

        let read_lines =
            TestReadCli::try_parse_from(["read", "%9", "--lines", "50"]).expect("parse read lines");
        assert_eq!(read_lines.args.target, "%9");
        assert_eq!(read_lines.args.lines, 50);
    }

    #[tokio::test]
    async fn prompt_sends_send_keys_and_rejects_blank_text() {
        let dir = temp_socket_dir("send");
        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind mock socket");

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let (read_half, mut write_half) = stream.into_split();
            let mut reader = BufReader::new(read_half);
            handle_auth(&mut reader, &mut write_half).await;

            let mut line = String::new();
            reader.read_line(&mut line).await.expect("read send_keys");
            let req: RpcRequest = serde_json::from_str(line.trim()).expect("parse req");
            assert_eq!(req.method, rpc_methods::BACKEND_EXEC);
            let params: BackendExecParams =
                serde_json::from_value(req.params.expect("params")).expect("decode params");
            assert_eq!(
                params.verb,
                BackendVerb::SendKeys {
                    target: "%7".to_owned(),
                    text: "--check all files".to_owned(),
                }
            );
            let resp = RpcResponse::ok(
                req.id,
                serde_json::to_value(BackendExecResult {
                    result: BackendVerbResult::Ack,
                })
                .unwrap(),
            );
            write_frame(&mut write_half, &resp).await;
        });

        let client = RpcClient::connect_cli(&mock_endpoint(&sock_path))
            .await
            .expect("connect");

        let blank_err = execute_prompt(
            &client,
            &PromptArgs {
                target: "%7".to_owned(),
                text: vec!["   ".to_owned()],
            },
        )
        .await
        .expect_err("blank text should fail");
        assert!(blank_err.to_string().contains("must not be empty"));

        execute_prompt(
            &client,
            &PromptArgs {
                target: "%7".to_owned(),
                text: vec!["--check".to_owned(), "all".to_owned(), "files".to_owned()],
            },
        )
        .await
        .expect("send_keys ok");

        server.await.expect("server");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn read_captures_pane_appends_newline_and_validates_lines() {
        let dir = temp_socket_dir("capture");
        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind mock socket");

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let (read_half, mut write_half) = stream.into_split();
            let mut reader = BufReader::new(read_half);
            handle_auth(&mut reader, &mut write_half).await;

            for expected_text in ["hello viewport", ""] {
                let mut line = String::new();
                reader.read_line(&mut line).await.expect("read capture");
                let req: RpcRequest = serde_json::from_str(line.trim()).expect("parse req");
                assert_eq!(req.method, rpc_methods::BACKEND_EXEC);
                let params: BackendExecParams =
                    serde_json::from_value(req.params.expect("params")).expect("decode params");
                assert_eq!(
                    params.verb,
                    BackendVerb::CapturePane {
                        target: "%2".to_owned(),
                        lines: 80,
                    }
                );
                let resp = RpcResponse::ok(
                    req.id,
                    serde_json::to_value(BackendExecResult {
                        result: BackendVerbResult::Captured {
                            text: expected_text.to_owned(),
                        },
                    })
                    .unwrap(),
                );
                write_frame(&mut write_half, &resp).await;
            }
        });

        let client = RpcClient::connect_cli(&mock_endpoint(&sock_path))
            .await
            .expect("connect");

        let zero_err = execute_read(
            &client,
            &ReadArgs {
                target: "%2".to_owned(),
                lines: 0,
            },
        )
        .await
        .expect_err("lines=0 should fail");
        assert!(zero_err.to_string().contains("positive number"));

        let out = execute_read(
            &client,
            &ReadArgs {
                target: "%2".to_owned(),
                lines: 80,
            },
        )
        .await
        .expect("capture ok");
        assert_eq!(out, "hello viewport\n");

        let empty = execute_read(
            &client,
            &ReadArgs {
                target: "%2".to_owned(),
                lines: 80,
            },
        )
        .await
        .expect("empty capture ok");
        assert_eq!(empty, "");

        server.await.expect("server");
        std::fs::remove_dir_all(&dir).ok();
    }
}
