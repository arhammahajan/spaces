use anyhow::{Context, Result};
use clap::Args;
use serde::Serialize;
use spaces_types::rpc::{BackendSpacesListResult, rpc_methods};
use spaces_types::{Pane, Space, Status};

use crate::rpc::RpcClient;

#[derive(Debug, Clone, Default, Args)]
pub struct PanesArgs {
    /// Filter panes to a single space/session name
    #[arg(long)]
    pub session: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct PaneRow {
    session: String,
    window: String,
    pane: String,
    status: String,
    app: String,
    title: String,
    cwd: String,
    active: bool,
    dead: bool,
    pid: u32,
}

/// Lists panes from `spacesd` as a formatted table or JSON array.
pub async fn run(client: RpcClient, args: PanesArgs, json: bool) -> Result<()> {
    let out = execute(&client, &args, json).await?;
    print!("{out}");
    Ok(())
}

async fn execute(client: &RpcClient, args: &PanesArgs, json: bool) -> Result<String> {
    let res: BackendSpacesListResult = client
        .call(rpc_methods::BACKEND_SPACES_LIST, ())
        .await
        .context("backend.spaces.list RPC failed")?;

    let rows = collect_rows(&res.spaces, args.session.as_deref());
    if json {
        let mut out = serde_json::to_string_pretty(&rows)?;
        out.push('\n');
        return Ok(out);
    }

    Ok(format_table(&rows))
}

fn collect_rows(spaces: &[Space], session_filter: Option<&str>) -> Vec<PaneRow> {
    let mut rows = Vec::new();
    for space in spaces {
        if let Some(filter) = session_filter
            && space.name != filter
        {
            continue;
        }
        for pane in &space.panes {
            rows.push(PaneRow {
                session: space.name.clone(),
                window: window_label(&pane.window_name, &pane.window_id),
                pane: pane.id.clone(),
                status: status_bucket(pane.status).to_owned(),
                app: pane_app(pane),
                title: pane.title.clone(),
                cwd: pane.cwd.clone(),
                active: pane.is_active,
                dead: pane.is_dead,
                pid: pane.pid,
            });
        }
    }
    rows
}

fn format_table(rows: &[PaneRow]) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "  {:<18} {:<12} {:<6} {:<8} {:<14} {:<20}  {}\n",
        "SESSION", "WINDOW", "PANE", "STATUS", "APP", "TITLE", "CWD"
    ));
    for r in rows {
        let status = if r.dead {
            format!("{} (dead)", r.status)
        } else {
            r.status.clone()
        };
        out.push_str(&format!(
            "  {:<18} {:<12} {:<6} {:<8} {:<14} {:<20}  {}\n",
            trunc(&r.session, 18),
            trunc(&r.window, 12),
            r.pane,
            status,
            trunc(&r.app, 14),
            trunc(&r.title, 20),
            r.cwd,
        ));
    }
    out
}

fn window_label(name: &str, id: &str) -> String {
    if !name.is_empty() {
        name.to_owned()
    } else {
        id.to_owned()
    }
}

fn pane_app(pane: &Pane) -> String {
    if !pane.app.is_empty() {
        pane.app.clone()
    } else if !pane.command.is_empty() {
        pane.command.clone()
    } else {
        "-".to_owned()
    }
}

const fn status_bucket(status: Status) -> &'static str {
    match status {
        Status::NeedsYou => "needs",
        Status::Failed => "failed",
        Status::Done => "done",
        Status::Working => "working",
        Status::Quiet | Status::NewOutput | Status::Idle => "idle",
    }
}

fn trunc(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        return s.to_owned();
    }
    if max_chars <= 1 {
        return s.chars().take(max_chars).collect();
    }
    let mut out: String = s.chars().take(max_chars - 1).collect();
    out.push('…');
    out
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use serde::Serialize;
    use spaces_types::rpc_core::{RpcAuthParams, RpcAuthResult, RpcRequest, RpcResponse};
    use spaces_types::{BootId, PROTOCOL_VERSION, Seq, TimestampMs};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixListener;

    use super::*;
    use crate::endpoint::DaemonEndpoint;

    fn temp_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "spaces-cli-panes-{prefix}-{}",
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
                boot_id: BootId::from("boot_panes"),
                client_id: auth_params.client_id.unwrap_or_else(|| "cli-1".to_owned()),
                current_seq: Seq(1),
            })
            .unwrap(),
        );
        write_frame(writer, &auth_resp).await;
    }

    #[test]
    fn trunc_and_label_helpers_work() {
        assert_eq!(trunc("short", 10), "short");
        assert_eq!(trunc("abcdefghijk", 5), "abcd…");
        assert_eq!(window_label("editor", "@1"), "editor");
        assert_eq!(window_label("", "@1"), "@1");
        assert_eq!(
            pane_app(&Pane {
                app: "claude".into(),
                command: "node".into(),
                ..Default::default()
            }),
            "claude"
        );
        assert_eq!(
            pane_app(&Pane {
                command: "zsh".into(),
                ..Default::default()
            }),
            "zsh"
        );
        assert_eq!(pane_app(&Pane::default()), "-");
    }

    #[tokio::test]
    async fn lists_all_and_filtered_panes_in_table_and_json() {
        let dir = temp_dir("list");
        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind");

        let spaces = vec![
            Space {
                name: "alpha".into(),
                panes: vec![Pane {
                    id: "%1".into(),
                    window_id: "@1".into(),
                    window_name: "code".into(),
                    status: Status::NeedsYou,
                    app: "claude".into(),
                    title: "Review PR".into(),
                    cwd: "/repo/alpha".into(),
                    is_active: true,
                    is_dead: false,
                    pid: 1001,
                    ..Default::default()
                }],
                ..Default::default()
            },
            Space {
                name: "beta".into(),
                panes: vec![Pane {
                    id: "%2".into(),
                    window_id: "@2".into(),
                    window_name: String::new(),
                    status: Status::Failed,
                    command: "pytest".into(),
                    title: "Tests".into(),
                    cwd: "/repo/beta".into(),
                    is_active: false,
                    is_dead: true,
                    pid: 2002,
                    ..Default::default()
                }],
                ..Default::default()
            },
        ];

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
                        spaces: spaces.clone(),
                    })
                    .unwrap(),
                );
                write_frame(&mut write_half, &resp).await;
            }
        });

        let endpoint = DaemonEndpoint {
            version: PROTOCOL_VERSION,
            protocol: "ndjson-rpc/uds".to_owned(),
            pid: 1,
            uid: 1000,
            socket: sock_path.to_string_lossy().into_owned(),
            token: "tok".to_owned(),
            boot_id: BootId::from("boot_panes"),
            started_ms: TimestampMs(1),
        };
        let client = RpcClient::connect(&endpoint).await.expect("connect");

        let table = execute(&client, &PanesArgs { session: None }, false)
            .await
            .expect("table");
        assert!(table.contains("SESSION"));
        assert!(table.contains("alpha"));
        assert!(table.contains("needs"));
        assert!(table.contains("failed (dead)"));

        let filtered_json = execute(
            &client,
            &PanesArgs {
                session: Some("beta".into()),
            },
            true,
        )
        .await
        .expect("json");
        let parsed: serde_json::Value = serde_json::from_str(&filtered_json).expect("valid json");
        let arr = parsed.as_array().expect("json array");
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["session"], "beta");
        assert_eq!(arr[0]["window"], "@2");
        assert_eq!(arr[0]["pane"], "%2");
        assert_eq!(arr[0]["status"], "failed");
        assert_eq!(arr[0]["app"], "pytest");
        assert_eq!(arr[0]["dead"], true);
        assert_eq!(arr[0]["pid"], 2002);

        server.await.expect("server");
        std::fs::remove_dir_all(&dir).ok();
    }
}
