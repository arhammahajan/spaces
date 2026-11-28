use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use clap::Args;
use spaces_types::rpc::{BackendSpacesListResult, rpc_methods};
use spaces_types::{Space, Status};

use crate::rpc::RpcClient;

const DEFAULT_POLL_INTERVAL: Duration = Duration::from_millis(500);

#[derive(Debug, Clone, Args)]
pub struct WaitArgs {
    /// Target pane id (e.g. "%12" or "12") or space/session name
    pub target: String,

    /// State to wait for (needs_you, failed, done, working, idle, any)
    #[arg(long, default_value = "needs_you")]
    pub until: String,

    /// Maximum wait duration (e.g. "60s", "5m", "500ms", "1h", or bare seconds "30")
    #[arg(long, default_value = "60s")]
    pub timeout: String,
}

/// Normalizes a user-facing wait state name to a canonical bucket or `"any"`.
pub fn normalize_wait_state(want: &str) -> Option<&'static str> {
    match want.trim().to_ascii_lowercase().as_str() {
        "needs_you" | "needs-you" | "needsyou" | "blocked" | "needs" => Some("needs"),
        "failed" | "error" => Some("failed"),
        "done" => Some("done"),
        "working" => Some("working"),
        "idle" | "quiet" => Some("idle"),
        "any" => Some("any"),
        _ => None,
    }
}

/// Parses a duration string supporting `"ms"`, `"s"`, `"m"`, `"h"`, and bare integer seconds.
pub fn parse_wait_timeout(raw: &str) -> Result<Duration> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("empty timeout");
    }

    if let Some(ms) = trimmed.strip_suffix("ms") {
        let n: u64 = ms
            .parse()
            .map_err(|_| anyhow::anyhow!("invalid timeout {raw:?}"))?;
        return Ok(Duration::from_millis(n));
    }
    if let Some(secs) = trimmed.strip_suffix('s') {
        let n: u64 = secs
            .parse()
            .map_err(|_| anyhow::anyhow!("invalid timeout {raw:?}"))?;
        return Ok(Duration::from_secs(n));
    }
    if let Some(mins) = trimmed.strip_suffix('m') {
        let n: u64 = mins
            .parse()
            .map_err(|_| anyhow::anyhow!("invalid timeout {raw:?}"))?;
        return Ok(Duration::from_secs(n.saturating_mul(60)));
    }
    if let Some(hours) = trimmed.strip_suffix('h') {
        let n: u64 = hours
            .parse()
            .map_err(|_| anyhow::anyhow!("invalid timeout {raw:?}"))?;
        return Ok(Duration::from_secs(n.saturating_mul(3600)));
    }
    if let Ok(secs) = trimmed.parse::<u64>() {
        return Ok(Duration::from_secs(secs));
    }

    bail!("invalid timeout {raw:?}");
}

/// Polls `spacesd` until the target reaches the requested state or times out.
pub async fn run(client: RpcClient, args: WaitArgs) -> Result<()> {
    let matched = wait_with_interval(&client, &args, DEFAULT_POLL_INTERVAL).await?;
    println!("{matched}");
    Ok(())
}

async fn wait_with_interval(
    client: &RpcClient,
    args: &WaitArgs,
    poll_interval: Duration,
) -> Result<String> {
    let Some(want) = normalize_wait_state(&args.until) else {
        bail!(
            "invalid state {:?} (done, failed, needs_you, idle, working, any)",
            args.until
        );
    };
    let timeout = parse_wait_timeout(&args.timeout)?;
    let deadline = Instant::now() + timeout;

    let mut last: Option<&'static str> = None;
    loop {
        let res: BackendSpacesListResult = client
            .call(rpc_methods::BACKEND_SPACES_LIST, ())
            .await
            .context("backend.spaces.list RPC failed")?;

        if let Some(current) = snapshot_bucket(&res.spaces, &args.target) {
            last = Some(current);
            if wait_satisfied(current, want) {
                return Ok(current.to_owned());
            }
        }

        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let sleep_for = poll_interval.min(deadline.saturating_duration_since(now));
        tokio::time::sleep(sleep_for).await;
    }

    let last_label = last.unwrap_or("unknown");
    bail!("timed out waiting for {want} (last: {last_label})");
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

const fn bucket_priority(bucket: &str) -> u8 {
    match bucket.as_bytes() {
        b"needs" => 0,
        b"failed" => 1,
        b"done" => 2,
        b"working" => 3,
        _ => 4,
    }
}

fn snapshot_bucket(spaces: &[Space], target: &str) -> Option<&'static str> {
    for space in spaces {
        for pane in &space.panes {
            let num_str = pane.numeric_id.to_string();
            let pct_num = format!("%{num_str}");
            if pane.id == target || pct_num == target || num_str == target {
                return Some(status_bucket(pane.status));
            }
        }
    }

    let mut hottest: Option<(u8, &'static str)> = None;
    for space in spaces {
        if space.name != target {
            continue;
        }
        for pane in &space.panes {
            let b = status_bucket(pane.status);
            let pr = bucket_priority(b);
            if hottest.is_none_or(|(best, _)| pr < best) {
                hottest = Some((pr, b));
            }
        }
    }
    hottest.map(|(_, b)| b)
}

fn wait_satisfied(bucket: &str, want: &str) -> bool {
    if want == "any" {
        return matches!(bucket, "needs" | "failed" | "done");
    }
    bucket == want
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use serde::Serialize;
    use spaces_types::rpc_core::{RpcAuthParams, RpcAuthResult, RpcRequest, RpcResponse};
    use spaces_types::{BootId, PROTOCOL_VERSION, Pane, Seq, TimestampMs};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixListener;

    use super::*;
    use crate::endpoint::DaemonEndpoint;

    fn temp_dir(prefix: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("spaces-cli-wait-{prefix}-{}", uuid::Uuid::new_v4()));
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
                boot_id: BootId::from("boot_wait"),
                client_id: auth_params.client_id.unwrap_or_else(|| "cli-1".to_owned()),
                current_seq: Seq(1),
            })
            .unwrap(),
        );
        write_frame(writer, &auth_resp).await;
    }

    #[test]
    fn normalizes_wait_states_and_parses_timeouts() {
        for alias in ["needs_you", "needs-you", "needsyou", "blocked", "needs"] {
            assert_eq!(normalize_wait_state(alias), Some("needs"));
        }
        assert_eq!(normalize_wait_state("failed"), Some("failed"));
        assert_eq!(normalize_wait_state("error"), Some("failed"));
        assert_eq!(normalize_wait_state("done"), Some("done"));
        assert_eq!(normalize_wait_state("working"), Some("working"));
        assert_eq!(normalize_wait_state("idle"), Some("idle"));
        assert_eq!(normalize_wait_state("quiet"), Some("idle"));
        assert_eq!(normalize_wait_state("any"), Some("any"));
        assert_eq!(normalize_wait_state("bogus"), None);

        assert_eq!(
            parse_wait_timeout("500ms").unwrap(),
            Duration::from_millis(500)
        );
        assert_eq!(parse_wait_timeout("60s").unwrap(), Duration::from_secs(60));
        assert_eq!(parse_wait_timeout("5m").unwrap(), Duration::from_secs(300));
        assert_eq!(parse_wait_timeout("1h").unwrap(), Duration::from_secs(3600));
        assert_eq!(parse_wait_timeout("30").unwrap(), Duration::from_secs(30));
        assert!(parse_wait_timeout("").is_err());
        assert!(parse_wait_timeout("abc").is_err());
    }

    #[test]
    fn resolves_pane_id_and_session_rollup() {
        let spaces = vec![Space {
            name: "alpha".into(),
            panes: vec![
                Pane {
                    id: "%12".into(),
                    numeric_id: 12,
                    status: Status::Working,
                    ..Default::default()
                },
                Pane {
                    id: "%13".into(),
                    numeric_id: 13,
                    status: Status::Failed,
                    ..Default::default()
                },
            ],
            ..Default::default()
        }];

        assert_eq!(snapshot_bucket(&spaces, "%12"), Some("working"));
        assert_eq!(snapshot_bucket(&spaces, "12"), Some("working"));
        assert_eq!(snapshot_bucket(&spaces, "alpha"), Some("failed"));
        assert_eq!(snapshot_bucket(&spaces, "missing"), None);
    }

    #[tokio::test]
    async fn polls_until_condition_met_and_handles_timeout() {
        let dir = temp_dir("poll");
        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind");

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let (read_half, mut write_half) = stream.into_split();
            let mut reader = BufReader::new(read_half);
            handle_auth(&mut reader, &mut write_half).await;

            // First poll: Working; second poll: Done (satisfies "any").
            let responses = vec![Status::Working, Status::Done];
            for status in responses {
                let mut line = String::new();
                reader.read_line(&mut line).await.unwrap();
                let req: RpcRequest = serde_json::from_str(line.trim()).unwrap();
                assert_eq!(req.method, rpc_methods::BACKEND_SPACES_LIST);
                let resp = RpcResponse::ok(
                    req.id,
                    serde_json::to_value(BackendSpacesListResult {
                        spaces: vec![Space {
                            name: "dev".into(),
                            panes: vec![Pane {
                                id: "%7".into(),
                                numeric_id: 7,
                                status,
                                ..Default::default()
                            }],
                            ..Default::default()
                        }],
                    })
                    .unwrap(),
                );
                write_frame(&mut write_half, &resp).await;
            }

            // Timeout test: keep answering Working until client disconnects.
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                    break;
                }
                let req: RpcRequest = serde_json::from_str(line.trim()).unwrap();
                let resp = RpcResponse::ok(
                    req.id,
                    serde_json::to_value(BackendSpacesListResult {
                        spaces: vec![Space {
                            name: "dev".into(),
                            panes: vec![Pane {
                                id: "%7".into(),
                                numeric_id: 7,
                                status: Status::Working,
                                ..Default::default()
                            }],
                            ..Default::default()
                        }],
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
            boot_id: BootId::from("boot_wait"),
            started_ms: TimestampMs(1),
        };
        let client = RpcClient::connect(&endpoint).await.expect("connect");

        let matched = wait_with_interval(
            &client,
            &WaitArgs {
                target: "7".into(),
                until: "any".into(),
                timeout: "2s".into(),
            },
            Duration::from_millis(10),
        )
        .await
        .expect("matched");
        assert_eq!(matched, "done");

        let err = wait_with_interval(
            &client,
            &WaitArgs {
                target: "dev".into(),
                until: "needs_you".into(),
                timeout: "30ms".into(),
            },
            Duration::from_millis(10),
        )
        .await
        .expect_err("expected timeout");
        assert!(err.to_string().contains("timed out waiting for needs"));
        assert!(err.to_string().contains("last: working"));

        drop(client);
        server.await.expect("server");
        std::fs::remove_dir_all(&dir).ok();
    }
}
