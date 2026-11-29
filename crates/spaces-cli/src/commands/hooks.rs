use std::io::{self, IsTerminal, Read};
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use clap::Args;
use serde::Deserialize;
use spaces_types::rpc::rpc_methods;
use spaces_types::{HookEmitParams, HookRecordOutcomeParams, TimestampMs};
use tokio::process::Command;

use spaces_rpc::{RpcClient, load_endpoint, resolve_spaces_dir};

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
    let Ok(client) = RpcClient::connect_cli(&ep).await else {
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
                read_stdin_bounded(Duration::from_millis(500)).await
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

    let from_codex_app_server =
        args.pane.is_none() && agent.eq_ignore_ascii_case("codex") && is_codex_app_server_daemon();

    let pane = if from_codex_app_server {
        String::new()
    } else {
        args.pane
            .or_else(|| std::env::var("TMUX_PANE").ok())
            .unwrap_or_default()
    };

    if let Some(obj) = payload.as_object_mut()
        && !pane.is_empty()
        && !obj.contains_key("pane")
    {
        obj.insert("pane".to_owned(), serde_json::Value::String(pane.clone()));
    }

    let payload_cwd = extract_payload_cwd(&payload);
    let cwd = payload_cwd.or_else(|| {
        std::env::current_dir()
            .ok()
            .and_then(|p| p.to_str().map(ToOwned::to_owned))
    });
    let profile = if from_codex_app_server {
        None
    } else {
        std::env::var("HARNESS_PROFILE")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
    };

    let _: serde_json::Value = client
        .call(
            rpc_methods::HOOK_EMIT,
            HookEmitParams {
                agent,
                event: Some(event),
                session: tmux_session(&pane).await,
                pane: if pane.is_empty() { None } else { Some(pane) },
                profile,
                cwd,
                payload: Some(payload),
                ..Default::default()
            },
        )
        .await?;

    Ok(())
}

async fn read_stdin_bounded(timeout: Duration) -> String {
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let mut buf = String::new();
        let _ = io::stdin().read_to_string(&mut buf);
        let _ = tx.send(buf);
    });
    tokio::time::timeout(timeout, rx)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default()
}

fn extract_payload_cwd(payload: &serde_json::Value) -> Option<String> {
    for key in [
        "cwd",
        "working_directory",
        "workingDirectory",
        "workspaceRoot",
    ] {
        if let Some(v) = payload.get(key).and_then(|v| v.as_str()) {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

/// Reports whether this hook process was spawned by Codex's shared `codex app-server`
/// daemon, which carries no per-pane `$TMUX_PANE` or a stale one from whichever pane
/// started the daemon first.
#[cfg(target_os = "linux")]
fn is_codex_app_server_daemon() -> bool {
    use std::collections::HashSet;
    let mut pid = std::process::id();
    let mut seen = HashSet::new();
    for _ in 0..16 {
        if pid <= 1 || !seen.insert(pid) {
            break;
        }
        if let Ok(raw) = std::fs::read(format!("/proc/{pid}/cmdline")) {
            let argv: Vec<String> = raw
                .split(|&b| b == 0)
                .filter(|s| !s.is_empty())
                .map(|s| String::from_utf8_lossy(s).into_owned())
                .collect();
            if argv_is_codex_app_server(&argv) {
                return true;
            }
        }
        let Some(ppid) = read_linux_ppid(pid) else {
            break;
        };
        pid = ppid;
    }
    false
}

#[cfg(not(target_os = "linux"))]
fn is_codex_app_server_daemon() -> bool {
    false
}

#[cfg(target_os = "linux")]
fn read_linux_ppid(pid: u32) -> Option<u32> {
    let raw = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let idx = raw.rfind(')')?;
    let fields: Vec<&str> = raw[idx + 1..].split_whitespace().collect();
    fields.get(1)?.parse::<u32>().ok()
}

#[cfg(any(target_os = "linux", test))]
fn argv_is_codex_app_server(argv: &[String]) -> bool {
    if argv.len() < 2 {
        return false;
    }
    let exe = Path::new(&argv[0])
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(&argv[0])
        .to_ascii_lowercase();
    let is_codex = exe == "codex" || exe.starts_with("codex-");
    is_codex && argv[1..].iter().any(|tok| tok == "app-server")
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
    use spaces_rpc::DaemonEndpoint;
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

        let c1 = RpcClient::connect_cli(&ep).await.unwrap();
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

        let c2 = RpcClient::connect_cli(&ep).await.unwrap();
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

    #[test]
    fn detects_codex_app_server_argv_and_extracts_payload_cwd() {
        assert!(argv_is_codex_app_server(&[
            "/home/user/.codex/bin/codex".to_owned(),
            "app-server".to_owned(),
            "--managed-daemon".to_owned(),
        ]));
        assert!(!argv_is_codex_app_server(&[
            "/home/user/.local/bin/codex".to_owned(),
            "--profile".to_owned(),
            "default".to_owned(),
        ]));
        assert!(!argv_is_codex_app_server(&[
            "claude".to_owned(),
            "app-server".to_owned(),
        ]));

        assert_eq!(
            extract_payload_cwd(&serde_json::json!({"cwd": "/repo/a"})),
            Some("/repo/a".to_owned())
        );
        assert_eq!(
            extract_payload_cwd(&serde_json::json!({"workspaceRoot": "/repo/b"})),
            Some("/repo/b".to_owned())
        );
        assert_eq!(extract_payload_cwd(&serde_json::json!({})), None);
    }
}
