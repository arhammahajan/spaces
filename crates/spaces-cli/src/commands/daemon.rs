use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use clap::{Args, Subcommand};
use nix::sys::signal::{Signal, kill};
use nix::unistd::Pid;
use spaces_types::rpc::rpc_methods;
use spaces_types::{DaemonPingResult, DaemonStatusResult};

use spaces_rpc::{RpcClient, load_endpoint, resolve_spaces_dir};

/// Arguments for `spaces daemon`.
#[derive(Debug, Args, Clone)]
pub struct DaemonArgs {
    #[command(subcommand)]
    pub subcommand: DaemonCommand,
}

#[derive(Debug, Subcommand, Clone)]
pub enum DaemonCommand {
    /// Start spacesd in the background (or foreground with --foreground)
    Start {
        /// Run spacesd attached to the current terminal
        #[arg(long)]
        foreground: bool,
    },
    /// Ensure spacesd is running (no-op if already healthy)
    Ensure,
    /// Stop the running spacesd daemon via SIGTERM
    Stop,
    /// Restart the spacesd daemon
    Restart,
    /// Show spacesd daemon status
    Status,
    /// Print recent lines from spacesd.log
    Logs {
        /// Number of trailing lines to print
        #[arg(short = 'n', long, default_value_t = 50)]
        lines: usize,
    },
}

pub async fn run(spaces_dir_override: Option<&Path>, args: DaemonArgs, json: bool) -> Result<()> {
    let spaces_dir = resolve_spaces_dir(spaces_dir_override);
    match args.subcommand {
        DaemonCommand::Start { foreground } => {
            start_daemon(&spaces_dir, foreground, false, json).await
        }
        DaemonCommand::Ensure => start_daemon(&spaces_dir, false, true, json).await,
        DaemonCommand::Stop => stop_daemon(&spaces_dir, json, false).await,
        DaemonCommand::Restart => {
            stop_daemon(&spaces_dir, false, json).await?;
            start_daemon(&spaces_dir, false, false, json).await
        }
        DaemonCommand::Status => status_daemon(&spaces_dir, json).await,
        DaemonCommand::Logs { lines } => show_logs(&spaces_dir, lines),
    }
}

async fn is_daemon_healthy(spaces_dir: &Path) -> Option<DaemonPingResult> {
    let ep = load_endpoint(spaces_dir).ok()?;
    let client = RpcClient::connect_cli(&ep).await.ok()?;
    client
        .call::<_, DaemonPingResult>(rpc_methods::DAEMON_PING, ())
        .await
        .ok()
        .filter(|r| r.ok)
}

/// Locates a compiled `spacesd` AOT executable via `$SPACESD_BIN` or next to
/// the current `spaces` binary (checking both raw and canonicalized exe paths).
pub fn resolve_spacesd_bin() -> Option<PathBuf> {
    if let Ok(override_path) = std::env::var("SPACESD_BIN") {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_file() {
                return Some(p);
            }
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        let mut dirs = Vec::new();
        if let Some(parent) = exe.parent() {
            dirs.push(parent.to_path_buf());
        }
        if let Ok(canon) = fs::canonicalize(&exe)
            && let Some(parent) = canon.parent()
            && !dirs.iter().any(|d| d == parent)
        {
            dirs.push(parent.to_path_buf());
        }
        let bin_name = if cfg!(windows) {
            "spacesd.exe"
        } else {
            "spacesd"
        };
        for dir in dirs {
            let candidate = dir.join(bin_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    None
}

enum SpacesdLaunch {
    Binary(PathBuf),
    BunEntry { bun: PathBuf, entry: PathBuf },
}

impl SpacesdLaunch {
    fn command(&self) -> Command {
        match self {
            Self::Binary(bin) => Command::new(bin),
            Self::BunEntry { bun, entry } => {
                let mut cmd = Command::new(bun);
                cmd.arg("run").arg(entry);
                cmd
            }
        }
    }
}

fn resolve_spacesd_launch() -> Result<SpacesdLaunch> {
    let explicit_entry = std::env::var("SPACESD_ENTRY")
        .ok()
        .is_some_and(|v| !v.trim().is_empty());

    if !explicit_entry && let Some(bin) = resolve_spacesd_bin() {
        return Ok(SpacesdLaunch::Binary(bin));
    }

    let bun = resolve_bun_bin()
        .context("could not find `bun` binary on PATH or ~/.bun/bin/bun (set BUN_BIN)")?;
    let entry = resolve_spacesd_entry()
        .context("could not locate packages/spacesd/src/index.ts (set SPACESD_ENTRY)")?;
    Ok(SpacesdLaunch::BunEntry { bun, entry })
}

/// Locates `packages/spacesd/src/index.ts` relative to `$SPACESD_ENTRY`, the
/// current executable's ancestor repo root, or the current working directory.
pub fn resolve_spacesd_entry() -> Option<PathBuf> {
    if let Ok(override_path) = std::env::var("SPACESD_ENTRY") {
        let p = PathBuf::from(override_path.trim());
        if p.is_file() {
            return Some(p);
        }
    }

    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent().map(Path::to_path_buf);
        for _ in 0..5 {
            if let Some(dir) = cur {
                roots.push(dir.clone());
                cur = dir.parent().map(Path::to_path_buf);
            } else {
                break;
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd);
    }

    for root in roots {
        let candidate = root.join("packages/spacesd/src/index.ts");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn resolve_bun_bin() -> Option<PathBuf> {
    if let Ok(bun) = std::env::var("BUN_BIN") {
        let p = PathBuf::from(bun.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join("bun");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let candidate = PathBuf::from(home).join(".bun/bin/bun");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

async fn start_daemon(
    spaces_dir: &Path,
    foreground: bool,
    quiet_if_running: bool,
    json: bool,
) -> Result<()> {
    if let Some(ping) = is_daemon_healthy(spaces_dir).await {
        if !quiet_if_running {
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "status": "already_running",
                        "boot_id": ping.boot_id,
                    }))?
                );
            } else {
                println!("spacesd already running (boot_id={})", ping.boot_id);
            }
        }
        return Ok(());
    }

    let launch = resolve_spacesd_launch()?;

    fs::create_dir_all(spaces_dir)
        .with_context(|| format!("failed to create {}", spaces_dir.display()))?;

    let self_bin = std::env::current_exe().ok();

    let sanitize_daemon_term = |cmd: &mut Command| {
        let usable = std::env::var("TERM")
            .ok()
            .as_deref()
            .map(str::trim)
            .is_some_and(|t| !t.is_empty() && !t.eq_ignore_ascii_case("dumb"));
        if !usable {
            cmd.env_remove("TERM");
        }
    };

    if foreground {
        let mut cmd = launch.command();
        cmd.env("SPACES_DIR", spaces_dir);
        sanitize_daemon_term(&mut cmd);
        if let Some(ref exe) = self_bin {
            cmd.env("SPACES_BIN", exe);
        }
        let status = cmd
            .status()
            .context("failed to run spacesd in foreground")?;
        if !status.success() {
            bail!("spacesd exited with status {status}");
        }
        return Ok(());
    }

    let log_path = spaces_dir.join("spacesd.log");
    let log_out = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .with_context(|| format!("failed to open {}", log_path.display()))?;
    let log_err = log_out.try_clone()?;

    let mut cmd = launch.command();
    cmd.env("SPACES_DIR", spaces_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_out))
        .stderr(Stdio::from(log_err));
    sanitize_daemon_term(&mut cmd);
    if let Some(ref exe) = self_bin {
        cmd.env("SPACES_BIN", exe);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().context("failed to spawn spacesd")?;

    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if let Some(ping) = is_daemon_healthy(spaces_dir).await {
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "status": "started",
                        "pid": child.id(),
                        "boot_id": ping.boot_id,
                        "log": log_path,
                    }))?
                );
            } else if !quiet_if_running {
                println!(
                    "started spacesd (pid={}, boot_id={})",
                    child.id(),
                    ping.boot_id
                );
            }
            return Ok(());
        }
        if let Some(status) = child.try_wait().context("failed to poll spacesd process")? {
            bail!(
                "spacesd exited prematurely with status {status} (see {})",
                log_path.display()
            );
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    bail!(
        "spacesd did not become ready within 5s (see {})",
        log_path.display()
    );
}

fn validate_pid(pid: u32) -> Result<Pid> {
    let raw = i32::try_from(pid)
        .ok()
        .filter(|&p| p > 0)
        .with_context(|| format!("invalid spacesd pid in endpoint file: {pid}"))?;
    Ok(Pid::from_raw(raw))
}

fn print_not_running(json: bool) -> Result<()> {
    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({ "status": "not_running" }))?
        );
    } else {
        println!("spacesd is not running");
    }
    Ok(())
}

async fn stop_daemon(spaces_dir: &Path, json: bool, quiet: bool) -> Result<()> {
    let ep = match load_endpoint(spaces_dir) {
        Ok(ep) => ep,
        Err(_) => {
            if !quiet {
                print_not_running(json)?;
            }
            return Ok(());
        }
    };

    let pid = validate_pid(ep.pid)?;

    // Confirm the daemon is actually running and matches this endpoint's boot_id
    // so a stale endpoint file cannot SIGTERM an unrelated process after PID reuse.
    match is_daemon_healthy(spaces_dir).await {
        Some(ping) if ping.boot_id == ep.boot_id => {}
        _ => {
            if !quiet {
                print_not_running(json)?;
            }
            return Ok(());
        }
    }

    let _ = kill(pid, Signal::SIGTERM);

    let deadline = Instant::now() + Duration::from_secs(3);
    let mut stopped = false;
    while Instant::now() < deadline {
        if is_daemon_healthy(spaces_dir).await.is_none() {
            stopped = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    if !stopped && is_daemon_healthy(spaces_dir).await.is_some() {
        bail!("spacesd (pid={}) did not stop within 3s", ep.pid);
    }

    if !quiet {
        if json {
            println!(
                "{}",
                serde_json::to_string_pretty(&serde_json::json!({
                    "status": "stopped",
                    "pid": ep.pid,
                }))?
            );
        } else {
            println!("stopped spacesd (pid={})", ep.pid);
        }
    }
    Ok(())
}

async fn status_daemon(spaces_dir: &Path, json: bool) -> Result<()> {
    let ep = match load_endpoint(spaces_dir) {
        Ok(ep) => ep,
        Err(_) => {
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({ "running": false }))?
                );
            } else {
                println!("spacesd: stopped");
            }
            return Ok(());
        }
    };

    let client = match RpcClient::connect_cli(&ep).await {
        Ok(c) => c,
        Err(_) => {
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({ "running": false }))?
                );
            } else {
                println!("spacesd: stopped (stale endpoint)");
            }
            return Ok(());
        }
    };

    let res: DaemonStatusResult = client
        .call(rpc_methods::DAEMON_STATUS, ())
        .await
        .context("daemon.status RPC failed")?;
    if json {
        println!("{}", serde_json::to_string_pretty(&res)?);
    } else {
        println!("spacesd: running");
        println!("boot_id: {}", res.boot_id);
        println!("pid: {}", res.pid);
        println!("uptime_ms: {}", res.uptime_ms);
        println!("active_threads: {}", res.active_threads);
        println!("active_ptys: {}", res.active_ptys);
        println!("connected_clients: {}", res.connected_clients);
    }
    Ok(())
}

const LOG_TAIL_CHUNK_BYTES: usize = 64 * 1024;

fn tail_lines(path: &Path, lines: usize) -> Result<Vec<String>> {
    tail_lines_with_chunk_size(path, lines, LOG_TAIL_CHUNK_BYTES)
}

fn tail_lines_with_chunk_size(path: &Path, lines: usize, chunk_size: usize) -> Result<Vec<String>> {
    let mut file =
        File::open(path).with_context(|| format!("failed to read {}", path.display()))?;
    let len = file
        .seek(SeekFrom::End(0))
        .with_context(|| format!("failed to seek {}", path.display()))?;
    if lines == 0 || len == 0 {
        return Ok(Vec::new());
    }

    let chunk_size = chunk_size.max(1) as u64;
    let mut pos = len;
    let mut chunks: Vec<Vec<u8>> = Vec::new();
    let mut newline_count = 0usize;
    let mut is_last_chunk = true;

    while pos > 0 {
        let start = pos.saturating_sub(chunk_size);
        let to_read = (pos - start) as usize;
        file.seek(SeekFrom::Start(start))
            .with_context(|| format!("failed to seek {}", path.display()))?;
        let mut buf = vec![0u8; to_read];
        file.read_exact(&mut buf)
            .with_context(|| format!("failed to read {}", path.display()))?;

        // Ignore a single trailing newline at EOF to match `str::lines()`.
        let scan_end = if is_last_chunk && buf.last() == Some(&b'\n') {
            buf.len() - 1
        } else {
            buf.len()
        };
        is_last_chunk = false;

        let mut cut_at = None;
        for (idx, &byte) in buf[..scan_end].iter().enumerate().rev() {
            if byte == b'\n' {
                newline_count += 1;
                if newline_count == lines {
                    cut_at = Some(idx + 1);
                    break;
                }
            }
        }

        if let Some(offset) = cut_at {
            chunks.push(buf[offset..].to_vec());
            break;
        }

        chunks.push(buf);
        pos = start;
    }

    chunks.reverse();
    let total_len: usize = chunks.iter().map(Vec::len).sum();
    let mut tail_bytes = Vec::with_capacity(total_len);
    for chunk in chunks {
        tail_bytes.extend_from_slice(&chunk);
    }

    let text = String::from_utf8_lossy(&tail_bytes);
    Ok(text.lines().map(str::to_owned).collect())
}

fn show_logs(spaces_dir: &Path, lines: usize) -> Result<()> {
    let log_path = spaces_dir.join("spacesd.log");
    for line in tail_lines(&log_path, lines)? {
        println!("{line}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn show_logs_prints_tail_without_panic() {
        let uniq = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("spaces-daemon-log-test-{uniq}"));
        fs::create_dir_all(&dir).unwrap();
        let log_path = dir.join("spacesd.log");
        fs::write(&log_path, "l1\nl2\nl3\nl4\n").unwrap();
        assert_eq!(tail_lines(&log_path, 2).unwrap(), vec!["l3", "l4"]);
        assert_eq!(tail_lines(&log_path, 0).unwrap(), Vec::<String>::new());
        assert_eq!(
            tail_lines(&log_path, 10).unwrap(),
            vec!["l1", "l2", "l3", "l4"]
        );
        show_logs(&dir, 2).expect("show_logs");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tail_lines_handles_multi_chunk_edge_cases_and_lossy_utf8() {
        let uniq = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("spaces-daemon-tail-test-{uniq}"));
        fs::create_dir_all(&dir).unwrap();

        // Multi-chunk scan with small chunk size (including multibyte UTF-8 across chunks).
        let multi = dir.join("multi.log");
        let content: String = (1..=40).map(|i| format!("line-{i:02}-héllo\n")).collect();
        fs::write(&multi, &content).unwrap();
        assert_eq!(
            tail_lines_with_chunk_size(&multi, 3, 16).unwrap(),
            vec!["line-38-héllo", "line-39-héllo", "line-40-héllo"]
        );

        // No trailing newline and blank trailing line.
        let no_nl = dir.join("no_nl.log");
        fs::write(&no_nl, "a\nb\nc").unwrap();
        assert_eq!(
            tail_lines_with_chunk_size(&no_nl, 2, 2).unwrap(),
            vec!["b", "c"]
        );

        let blank_end = dir.join("blank_end.log");
        fs::write(&blank_end, "a\nb\n\n").unwrap();
        assert_eq!(
            tail_lines_with_chunk_size(&blank_end, 2, 2).unwrap(),
            vec!["b", ""]
        );

        // Empty file and invalid UTF-8 bytes.
        let empty = dir.join("empty.log");
        fs::write(&empty, "").unwrap();
        assert!(tail_lines(&empty, 5).unwrap().is_empty());

        let invalid = dir.join("invalid.log");
        fs::write(&invalid, b"ok\nbad-\xff-bytes\n").unwrap();
        assert_eq!(
            tail_lines_with_chunk_size(&invalid, 1, 4).unwrap(),
            vec!["bad-\u{FFFD}-bytes"]
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn validate_pid_rejects_zero_and_overflow() {
        assert!(validate_pid(0).is_err());
        assert!(validate_pid(u32::MAX).is_err());
        assert!(validate_pid((i32::MAX as u32) + 1).is_err());
        assert_eq!(validate_pid(1).unwrap(), Pid::from_raw(1));
        assert_eq!(
            validate_pid(i32::MAX as u32).unwrap(),
            Pid::from_raw(i32::MAX)
        );
    }

    #[tokio::test]
    async fn status_and_stop_handle_missing_endpoint_cleanly() {
        let uniq = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("spaces-daemon-empty-{uniq}"));
        fs::create_dir_all(&dir).unwrap();
        status_daemon(&dir, false).await.expect("status");
        stop_daemon(&dir, true, false).await.expect("stop");
        let _ = fs::remove_dir_all(&dir);
    }
}
