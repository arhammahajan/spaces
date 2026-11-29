use std::io::{self, IsTerminal, Read};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use clap::Args;
use serde::Deserialize;
use spaces_types::rpc::rpc_methods;
use spaces_types::{HookEmitParams, HookRecordOutcomeParams, TimestampMs};
use tokio::process::Command;

use crate::endpoint::{load_endpoint, resolve_spaces_dir};
use crate::rpc::RpcClient;

/// Arguments for internal `spaces __space-hooks`.
#[derive(Debug, Args, Clone, Default)]
pub struct SpaceHooksArgs {
    /// Record an explicit JSON outcome payload (used by `spaces shell-init`)
    #[arg(long, value_name = "JSON")]
    pub record_outcome: Option<String>,

    /// Explicit agent name for hook emission
    #[arg(long)]
    pub agent: Option<String>,

    /// Explicit hook event name (e.g. PreToolUse, Stop, Notification)
    #[arg(long)]
    pub event: Option<String>,

    /// Optional pane id override (defaults to $TMUX_PANE)
    #[arg(long)]
    pub pane: Option<String>,

    /// Optional positional event name
    pub positional_event: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RecordOutcomePayload {
    #[serde(default)]
    session: String,
    #[serde(default)]
    pane: String,
    #[serde(default)]
    agent: String,
    #[serde(default)]
    app: String,
    #[serde(default)]
    profile: String,
    #[serde(default)]
    outcome: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    model: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    cwd: String,
    #[serde(default)]
    ts_ms: i64,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub async fn run(spaces_dir_override: Option<&Path>, args: SpaceHooksArgs) -> Result<()> {
    let spaces_dir = resolve_spaces_dir(spaces_dir_override);
    let Ok(ep) = load_endpoint(&spaces_dir) else {
        // Best-effort: hooks must never block or fail a coding harness when spacesd is stopped.
        return Ok(());
    };
    let Ok(client) = RpcClient::connect(&ep).await else {
        return Ok(());
    };

    run_with_client(client, args, None).await
}

pub async fn run_with_client(
    client: RpcClient,
    args: SpaceHooksArgs,
    stdin_override: Option<String>,
) -> Result<()> {
    if let Some(raw_json) = args.record_outcome {
        let parsed: RecordOutcomePayload =
            serde_json::from_str(&raw_json).context("invalid --record-outcome JSON")?;
        let pane = if !parsed.pane.is_empty() {
            parsed.pane
        } else {
            args.pane
                .or_else(|| std::env::var("TMUX_PANE").ok())
                .unwrap_or_default()
        };
        let app = if !parsed.app.is_empty() {
            parsed.app
        } else {
            parsed.agent.clone()
        };
        let agent = if !parsed.agent.is_empty() {
            parsed.agent
        } else {
            app.clone()
        };
        let ts_ms = if parsed.ts_ms > 0 {
            parsed.ts_ms
        } else {
            now_ms()
        };
        let session = if parsed.session.is_empty() {
            tmux_session(&pane).await.unwrap_or_default()
        } else {
            parsed.session
        };
        let _: serde_json::Value = client
            .call(
                rpc_methods::HOOK_RECORD_OUTCOME,
                HookRecordOutcomeParams {
                    session,
                    pane,
                    agent,
                    app,
                    profile: parsed.profile,
                    outcome: parsed.outcome,
                    title: parsed.title,
                    model: parsed.model,
                    text: parsed.text,
                    cwd: parsed.cwd,
                    ts_ms: Some(TimestampMs(ts_ms)),
                    ..Default::default()
                },
            )
            .await?;
        return Ok(());
    }

    let raw_stdin = match stdin_override {
        Some(s) => s,
        None => {
            if io::stdin().is_terminal() {
                String::new()
            } else {
                let mut buf = String::new();
                if let Err(err) = io::stdin().read_to_string(&mut buf) {
                    eprintln!("space-hooks: failed to read stdin: {err}");
                }
                buf
            }
        }
    };

    let mut payload: serde_json::Value = if raw_stdin.trim().is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_str(&raw_stdin).unwrap_or_else(|err| {
            eprintln!("space-hooks: ignoring malformed hook payload: {err}");
            serde_json::json!({})
        })
    };

    let event = args
        .event
        .or(args.positional_event)
        .or_else(|| {
            payload
                .get("hook_event_name")
                .or_else(|| payload.get("event"))
                .and_then(|v| v.as_str())
                .map(ToOwned::to_owned)
        })
        .unwrap_or_else(|| "notification".to_owned());

    let agent = args
        .agent
        .or_else(|| {
            payload
                .get("agent")
                .and_then(|v| v.as_str())
                .map(ToOwned::to_owned)
        })
        .unwrap_or_else(|| "claude".to_owned());

    let pane = args
        .pane
        .or_else(|| std::env::var("TMUX_PANE").ok())
        .unwrap_or_default();

    if let Some(obj) = payload.as_object_mut()
        && !pane.is_empty()
        && !obj.contains_key("pane")
    {
        obj.insert("pane".to_owned(), serde_json::Value::String(pane.clone()));
    }

    let _: serde_json::Value = client
        .call(
            rpc_methods::HOOK_EMIT,
            HookEmitParams {
                agent,
                event: Some(event),
                session: tmux_session(&pane).await,
                pane: if pane.is_empty() { None } else { Some(pane) },
                cwd: std::env::current_dir()
                    .ok()
                    .and_then(|p| p.to_str().map(ToOwned::to_owned)),
                payload: Some(payload),
                ..Default::default()
            },
        )
        .await?;

    Ok(())
}

async fn tmux_session(pane: &str) -> Option<String> {
    if pane.is_empty() {
        return None;
    }

    let tmux = std::env::var_os("TMUX_BIN").unwrap_or_else(|| "tmux".into());
    let output = Command::new(tmux)
        .args(["display-message", "-p", "-t", pane, "#{session_name}"])
        .output()
        .await
        .ok()?;
    let session = String::from_utf8(output.stdout).ok()?;
    let session = session.trim();
    (output.status.success() && !session.is_empty()).then(|| session.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::endpoint::DaemonEndpoint;
    use spaces_types::{
        BootId, PROTOCOL_VERSION, RpcAuthResult, RpcFrame, RpcRequest, RpcResponse, Seq,
    };
    use std::fs;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixListener;

    #[tokio::test]
    async fn space_hooks_emits_record_outcome_and_hook_emit() {
        let uniq = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("spaces-hooks-cli-{uniq}"));
        fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock).unwrap();

        let server = tokio::spawn(async move {
            let mut methods = Vec::new();
            for _ in 0..2 {
                let (stream, _) = listener.accept().await.unwrap();
                let (r, mut w) = stream.into_split();
                let mut lines = BufReader::new(r).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let Ok(RpcFrame::Request(RpcRequest { id, method, .. })) =
                        serde_json::from_str::<RpcFrame>(&line)
                    else {
                        continue;
                    };
                    let result = if method == rpc_methods::AUTH {
                        serde_json::to_value(RpcAuthResult {
                            ok: true,
                            protocol_version: PROTOCOL_VERSION,
                            boot_id: BootId("boot_h".into()),
                            client_id: "cli-h".into(),
                            current_seq: Seq(1),
                        })
                        .unwrap()
                    } else {
                        methods.push(method);
                        serde_json::json!({ "ok": true })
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
            boot_id: BootId("boot_h".into()),
            started_ms: TimestampMs(1_700_000_000_000),
        };

        let c1 = RpcClient::connect(&ep).await.unwrap();
        run_with_client(
            c1,
            SpaceHooksArgs {
                record_outcome: Some(
                    r#"{"pane":"%1","app":"claude","outcome":"done","text":"finished"}"#.into(),
                ),
                ..Default::default()
            },
            None,
        )
        .await
        .expect("record-outcome");

        let c2 = RpcClient::connect(&ep).await.unwrap();
        run_with_client(
            c2,
            SpaceHooksArgs {
                agent: Some("claude".into()),
                pane: Some("%1".into()),
                ..Default::default()
            },
            Some(r#"{"hook_event_name":"Stop"}"#.into()),
        )
        .await
        .expect("hook-emit");

        let seen = server.await.unwrap();
        assert_eq!(
            seen,
            vec![rpc_methods::HOOK_RECORD_OUTCOME, rpc_methods::HOOK_EMIT]
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
