use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Result, bail};
use serde::Serialize;
use spaces_types::DaemonPingResult;
use spaces_types::rpc::{BackendSpacesListResult, rpc_methods};

use spaces_rpc::{RpcClient, load_endpoint, resolve_spaces_dir};

/// One row of the `spaces doctor` diagnostic report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DoctorCheck {
    pub name: String,
    pub ok: bool,
    pub detail: String,
}

/// Complete `spaces doctor` report serialized for `--json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DoctorReport {
    pub ok: bool,
    pub checks: Vec<DoctorCheck>,
}

/// Runs `spaces doctor [--json]` and returns an error if any required check failed.
pub async fn run(spaces_dir: Option<&Path>, json: bool) -> Result<()> {
    let resolved_dir = resolve_spaces_dir(spaces_dir);
    let tmux_bin = std::env::var("TMUX_BIN")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "tmux".to_owned());
    let path_env = std::env::var_os("PATH");
    let tmux_env = std::env::var("TMUX").ok();

    let report = collect_report(
        &resolved_dir,
        &tmux_bin,
        path_env.as_deref(),
        tmux_env.as_deref(),
    )
    .await;
    let formatted = format_report(&report, json)?;
    print!("{formatted}");

    if !report.ok {
        bail!("doctor checks failed");
    }
    Ok(())
}

/// Collects all diagnostic checks without printing or mutating process state.
pub async fn collect_report(
    spaces_dir: &Path,
    tmux_bin: &str,
    path_env: Option<&OsStr>,
    tmux_env: Option<&str>,
) -> DoctorReport {
    let mut checks = Vec::with_capacity(4);

    // 1. tmux binary check (pure Rust PATH lookup)
    match find_in_path(tmux_bin, path_env) {
        Some(path) => checks.push(DoctorCheck {
            name: "tmux".to_owned(),
            ok: true,
            detail: path.display().to_string(),
        }),
        None => checks.push(DoctorCheck {
            name: "tmux".to_owned(),
            ok: false,
            detail: if tmux_bin == "tmux" {
                "not found on PATH".to_owned()
            } else {
                format!("{tmux_bin} not found on PATH")
            },
        }),
    }

    // 2. spacesd endpoint + daemon.ping check
    let mut connected_client: Option<RpcClient> = None;
    match load_endpoint(spaces_dir) {
        Ok(endpoint) => match RpcClient::connect_cli(&endpoint).await {
            Ok(client) => match client
                .call::<_, DaemonPingResult>(rpc_methods::DAEMON_PING, ())
                .await
            {
                Ok(ping) if ping.ok => {
                    checks.push(DoctorCheck {
                        name: "spacesd".to_owned(),
                        ok: true,
                        detail: format!("healthy (boot_id={})", ping.boot_id),
                    });
                    connected_client = Some(client);
                }
                Ok(_) => {
                    checks.push(DoctorCheck {
                        name: "spacesd".to_owned(),
                        ok: false,
                        detail: "daemon.ping returned ok=false".to_owned(),
                    });
                    connected_client = Some(client);
                }
                Err(err) => checks.push(DoctorCheck {
                    name: "spacesd".to_owned(),
                    ok: false,
                    detail: format!("daemon.ping failed: {err}"),
                }),
            },
            Err(err) => checks.push(DoctorCheck {
                name: "spacesd".to_owned(),
                ok: false,
                detail: format!("{err}"),
            }),
        },
        Err(err) => checks.push(DoctorCheck {
            name: "spacesd".to_owned(),
            ok: false,
            detail: format!("{err}"),
        }),
    }

    // 3. tmux/mux server check via backend.spaces.list
    if let Some(client) = connected_client {
        match client
            .call::<_, BackendSpacesListResult>(rpc_methods::BACKEND_SPACES_LIST, ())
            .await
        {
            Ok(res) => {
                let count = res.spaces.len();
                let noun = if count == 1 { "space" } else { "spaces" };
                checks.push(DoctorCheck {
                    name: "server".to_owned(),
                    ok: true,
                    detail: format!("running ({count} {noun})"),
                });
            }
            Err(err) => checks.push(DoctorCheck {
                name: "server".to_owned(),
                ok: false,
                detail: format!("backend.spaces.list failed: {err}"),
            }),
        }
    } else {
        checks.push(DoctorCheck {
            name: "server".to_owned(),
            ok: false,
            detail: "unavailable (spacesd not reachable)".to_owned(),
        });
    }

    // 4. session context check (always informational / ok: true)
    let in_tmux = tmux_env.map(|v| !v.trim().is_empty()).unwrap_or(false);
    checks.push(DoctorCheck {
        name: "session".to_owned(),
        ok: true,
        detail: if in_tmux {
            "inside tmux".to_owned()
        } else {
            "outside tmux".to_owned()
        },
    });

    let ok = !checks
        .iter()
        .any(|c| matches!(c.name.as_str(), "tmux" | "spacesd" | "server") && !c.ok);

    DoctorReport { ok, checks }
}

/// Renders a [`DoctorReport`] as JSON or an aligned text table.
pub fn format_report(report: &DoctorReport, json: bool) -> Result<String> {
    if json {
        let mut out = serde_json::to_string_pretty(report)?;
        out.push('\n');
        return Ok(out);
    }

    let mut out = String::new();
    for check in &report.checks {
        let mark = if check.ok { "ok" } else { "FAIL" };
        let label = format!("{}:", check.name);
        out.push_str(&format!("{label:<8} {mark:<4} {}\n", check.detail));
    }
    Ok(out)
}

/// Pure-Rust PATH lookup for an executable binary.
pub fn find_in_path(bin: &str, path_env: Option<&OsStr>) -> Option<PathBuf> {
    let trimmed = bin.trim();
    if trimmed.is_empty() {
        return None;
    }

    if trimmed.contains('/') || trimmed.contains(std::path::MAIN_SEPARATOR) {
        let direct = PathBuf::from(trimmed);
        return is_executable_file(&direct).then_some(direct);
    }

    let paths = path_env?;
    for dir in std::env::split_paths(paths) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(trimmed);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;
    use std::os::unix::fs::PermissionsExt;

    use serde_json::json;
    use spaces_types::rpc_core::{RpcAuthParams, RpcAuthResult, RpcRequest, RpcResponse};
    use spaces_types::{BootId, PROTOCOL_VERSION, Seq, Space, TimestampMs};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixListener;

    use super::*;
    use spaces_rpc::DaemonEndpoint;

    fn temp_dir(prefix: &str) -> PathBuf {
        crate::commands::test_temp_dir(&format!("doc-{prefix}"))
    }

    async fn write_frame<T: Serialize>(writer: &mut tokio::net::unix::OwnedWriteHalf, frame: &T) {
        let mut raw = serde_json::to_string(frame).unwrap();
        raw.push('\n');
        writer.write_all(raw.as_bytes()).await.unwrap();
    }

    #[tokio::test]
    async fn doctor_reports_all_ok_with_mock_daemon_and_formats_text_and_json() {
        let dir = temp_dir("healthy");
        let bin_dir = dir.join("bin");
        fs::create_dir_all(&bin_dir).expect("create bin dir");
        let fake_tmux = bin_dir.join("tmux");
        fs::write(&fake_tmux, "#!/bin/sh\n").expect("write fake tmux");
        fs::set_permissions(&fake_tmux, fs::Permissions::from_mode(0o755)).expect("chmod +x");

        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind mock socket");

        let endpoint = DaemonEndpoint {
            version: PROTOCOL_VERSION,
            protocol: "ndjson-rpc/uds".to_owned(),
            pid: 42,
            uid: 1000,
            socket: sock_path.to_string_lossy().into_owned(),
            token: "tok".to_owned(),
            boot_id: BootId::from("boot_doc"),
            started_ms: TimestampMs(100),
        };
        fs::write(
            dir.join("daemon.endpoint.json"),
            serde_json::to_string(&endpoint).unwrap(),
        )
        .expect("write endpoint");

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let (read_half, mut write_half) = stream.into_split();
            let mut reader = BufReader::new(read_half);

            // 1. rpc.auth
            let mut line = String::new();
            reader.read_line(&mut line).await.expect("read auth");
            let auth_req: RpcRequest = serde_json::from_str(line.trim()).expect("parse auth");
            let auth_params: RpcAuthParams =
                serde_json::from_value(auth_req.params.expect("params")).expect("decode auth");
            write_frame(
                &mut write_half,
                &RpcResponse::ok(
                    auth_req.id,
                    serde_json::to_value(RpcAuthResult {
                        ok: true,
                        protocol_version: PROTOCOL_VERSION,
                        boot_id: BootId::from("boot_doc"),
                        client_id: auth_params.client_id.unwrap_or_else(|| "cli".to_owned()),
                        current_seq: Seq(3),
                    })
                    .unwrap(),
                ),
            )
            .await;

            // 2. daemon.ping
            line.clear();
            reader.read_line(&mut line).await.expect("read ping");
            let ping_req: RpcRequest = serde_json::from_str(line.trim()).expect("parse ping");
            assert_eq!(ping_req.method, rpc_methods::DAEMON_PING);
            write_frame(
                &mut write_half,
                &RpcResponse::ok(
                    ping_req.id,
                    serde_json::to_value(DaemonPingResult {
                        ok: true,
                        boot_id: BootId::from("boot_doc"),
                        ts_ms: TimestampMs(999),
                    })
                    .unwrap(),
                ),
            )
            .await;

            // 3. backend.spaces.list
            line.clear();
            reader.read_line(&mut line).await.expect("read spaces.list");
            let list_req: RpcRequest = serde_json::from_str(line.trim()).expect("parse list");
            assert_eq!(list_req.method, rpc_methods::BACKEND_SPACES_LIST);
            write_frame(
                &mut write_half,
                &RpcResponse::ok(
                    list_req.id,
                    serde_json::to_value(BackendSpacesListResult {
                        spaces: vec![
                            Space {
                                name: "main".to_owned(),
                                id: "$1".to_owned(),
                                ..Default::default()
                            },
                            Space {
                                name: "api".to_owned(),
                                id: "$2".to_owned(),
                                ..Default::default()
                            },
                        ],
                    })
                    .unwrap(),
                ),
            )
            .await;
        });

        let path_env = OsString::from(&bin_dir);
        let report = collect_report(
            &dir,
            "tmux",
            Some(&path_env),
            Some("/tmp/tmux-1000/default"),
        )
        .await;
        assert!(report.ok);
        assert_eq!(report.checks.len(), 4);
        assert!(report.checks.iter().all(|c| c.ok));
        assert!(report.checks[1].detail.contains("boot_doc"));
        assert_eq!(report.checks[2].detail, "running (2 spaces)");
        assert_eq!(report.checks[3].detail, "inside tmux");

        let text = format_report(&report, false).expect("format text");
        assert!(text.contains("tmux:    ok   "));
        assert!(text.contains("spacesd: ok   healthy (boot_id=boot_doc)"));
        assert!(text.contains("server:  ok   running (2 spaces)"));
        assert!(text.contains("session: ok   inside tmux"));

        let raw_json = format_report(&report, true).expect("format json");
        let parsed: serde_json::Value = serde_json::from_str(&raw_json).expect("valid json");
        assert_eq!(parsed["ok"], json!(true));
        assert_eq!(parsed["checks"][2]["detail"], json!("running (2 spaces)"));

        server.await.expect("server");
        fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn doctor_reports_failures_when_tmux_and_spacesd_missing() {
        let dir = temp_dir("missing");
        let empty_path = OsString::from(dir.join("no-such-bin"));

        let report = collect_report(&dir, "tmux", Some(&empty_path), None).await;
        assert!(!report.ok);
        assert!(!report.checks[0].ok);
        assert_eq!(report.checks[0].detail, "not found on PATH");
        assert!(!report.checks[1].ok);
        assert!(!report.checks[2].ok);
        assert!(report.checks[2].detail.contains("unavailable"));
        assert!(report.checks[3].ok);
        assert_eq!(report.checks[3].detail, "outside tmux");

        let text = format_report(&report, false).expect("format text");
        assert!(text.contains("tmux:    FAIL not found on PATH"));
        assert!(text.contains("spacesd: FAIL "));
        assert!(text.contains("server:  FAIL unavailable"));
        assert!(text.contains("session: ok   outside tmux"));

        fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn doctor_still_probes_server_when_ping_returns_ok_false() {
        let dir = temp_dir("ping-false");
        let bin_dir = dir.join("bin");
        fs::create_dir_all(&bin_dir).expect("create bin dir");
        let fake_tmux = bin_dir.join("tmux");
        fs::write(&fake_tmux, "#!/bin/sh\n").expect("write fake tmux");
        fs::set_permissions(&fake_tmux, fs::Permissions::from_mode(0o755)).expect("chmod +x");

        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind mock socket");

        let endpoint = DaemonEndpoint {
            version: PROTOCOL_VERSION,
            protocol: "ndjson-rpc/uds".to_owned(),
            pid: 42,
            uid: 1000,
            socket: sock_path.to_string_lossy().into_owned(),
            token: "tok".to_owned(),
            boot_id: BootId::from("boot_doc"),
            started_ms: TimestampMs(100),
        };
        fs::write(
            dir.join("daemon.endpoint.json"),
            serde_json::to_string(&endpoint).unwrap(),
        )
        .expect("write endpoint");

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let (read_half, mut write_half) = stream.into_split();
            let mut reader = BufReader::new(read_half);

            // 1. rpc.auth
            let mut line = String::new();
            reader.read_line(&mut line).await.expect("read auth");
            let auth_req: RpcRequest = serde_json::from_str(line.trim()).expect("parse auth");
            let auth_params: RpcAuthParams =
                serde_json::from_value(auth_req.params.expect("params")).expect("decode auth");
            write_frame(
                &mut write_half,
                &RpcResponse::ok(
                    auth_req.id,
                    serde_json::to_value(RpcAuthResult {
                        ok: true,
                        protocol_version: PROTOCOL_VERSION,
                        boot_id: BootId::from("boot_doc"),
                        client_id: auth_params.client_id.unwrap_or_else(|| "cli".to_owned()),
                        current_seq: Seq(3),
                    })
                    .unwrap(),
                ),
            )
            .await;

            // 2. daemon.ping returns ok=false
            line.clear();
            reader.read_line(&mut line).await.expect("read ping");
            let ping_req: RpcRequest = serde_json::from_str(line.trim()).expect("parse ping");
            assert_eq!(ping_req.method, rpc_methods::DAEMON_PING);
            write_frame(
                &mut write_half,
                &RpcResponse::ok(
                    ping_req.id,
                    serde_json::to_value(DaemonPingResult {
                        ok: false,
                        boot_id: BootId::from("boot_doc"),
                        ts_ms: TimestampMs(999),
                    })
                    .unwrap(),
                ),
            )
            .await;

            // 3. backend.spaces.list is still probed over the connected client
            line.clear();
            reader.read_line(&mut line).await.expect("read spaces.list");
            let list_req: RpcRequest = serde_json::from_str(line.trim()).expect("parse list");
            assert_eq!(list_req.method, rpc_methods::BACKEND_SPACES_LIST);
            write_frame(
                &mut write_half,
                &RpcResponse::ok(
                    list_req.id,
                    serde_json::to_value(BackendSpacesListResult {
                        spaces: vec![Space {
                            name: "main".to_owned(),
                            id: "$1".to_owned(),
                            ..Default::default()
                        }],
                    })
                    .unwrap(),
                ),
            )
            .await;
        });

        let path_env = OsString::from(&bin_dir);
        let report = collect_report(&dir, "tmux", Some(&path_env), None).await;
        assert!(!report.ok);
        assert!(report.checks[0].ok);
        assert!(!report.checks[1].ok);
        assert_eq!(report.checks[1].detail, "daemon.ping returned ok=false");
        assert!(report.checks[2].ok);
        assert_eq!(report.checks[2].detail, "running (1 space)");

        server.await.expect("server");
        fs::remove_dir_all(&dir).ok();
    }
}
