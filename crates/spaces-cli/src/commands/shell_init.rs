use std::collections::BTreeSet;
use std::path::Path;

use anyhow::{Result, bail};
use clap::Args;
use spaces_types::HarnessEntry;
use spaces_types::rpc::{BackendHarnessesListResult, rpc_methods};

use crate::endpoint::{load_endpoint, resolve_spaces_dir};
use crate::rpc::RpcClient;

/// Arguments for `spaces shell-init <zsh|bash|fish>`.
#[derive(Debug, Clone, Args)]
pub struct ShellInitArgs {
    /// Target shell (zsh, bash, or fish)
    pub shell: String,
}

/// Comprehensive built-in coding-agent command names used as fallback when `spacesd` is offline.
pub const DEFAULT_AGENT_COMMANDS: &[&str] = &[
    "agy",
    "aider",
    "amp",
    "antigravity",
    "claude",
    "cline",
    "codex",
    "copilot",
    "crush",
    "cursor-agent",
    "deepseek",
    "devin",
    "droid",
    "fx",
    "gemini",
    "goose",
    "grok",
    "hermes",
    "kilo",
    "kimi",
    "kiro",
    "letta",
    "maki",
    "mcode",
    "muse",
    "omp",
    "opencode",
    "pi",
    "qodercli",
    "qwen",
    "roo",
    "vibe",
    "windsurf",
];

/// Prints an idempotent interactive shell hook for zsh, bash, or fish.
///
/// Optionally queries `spacesd` (`backend.harnesses.list`) for registered agent names,
/// falling back cleanly to [`DEFAULT_AGENT_COMMANDS`] when the daemon is not running.
pub async fn run(spaces_dir: Option<&Path>, args: ShellInitArgs) -> Result<()> {
    let script = render_for_spaces_dir(spaces_dir, &args.shell).await?;
    print!("{script}");
    Ok(())
}

/// Renders the shell hook script, attempting a best-effort lookup against `spacesd`.
pub async fn render_for_spaces_dir(spaces_dir: Option<&Path>, shell: &str) -> Result<String> {
    let normalized = shell.trim().to_ascii_lowercase();
    if !matches!(normalized.as_str(), "zsh" | "bash" | "fish") {
        bail!("unsupported shell {shell:?} (expected zsh, bash, or fish)");
    }

    let harnesses = try_fetch_harnesses(spaces_dir).await;
    let names = collect_agent_names(harnesses.as_deref());
    render_shell_init(&normalized, &names)
}

async fn try_fetch_harnesses(spaces_dir: Option<&Path>) -> Option<Vec<HarnessEntry>> {
    let dir = resolve_spaces_dir(spaces_dir);
    let endpoint = load_endpoint(&dir).ok()?;
    let client = RpcClient::connect(&endpoint).await.ok()?;
    let res: BackendHarnessesListResult = client
        .call(rpc_methods::BACKEND_HARNESSES_LIST, ())
        .await
        .ok()?;
    Some(res.harnesses)
}

/// Collects a deterministic, sorted list of safe shell command tokens from daemon harnesses,
/// falling back to [`DEFAULT_AGENT_COMMANDS`] if none are available.
pub fn collect_agent_names(harnesses: Option<&[HarnessEntry]>) -> Vec<String> {
    let mut set = BTreeSet::new();

    if let Some(entries) = harnesses {
        for entry in entries {
            insert_safe_token(&mut set, &entry.name);
            let bin = entry.binary.trim();
            if !bin.is_empty() {
                let base = Path::new(bin)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(bin);
                insert_safe_token(&mut set, base);
            }
        }
    }

    if set.is_empty() {
        for &default_name in DEFAULT_AGENT_COMMANDS {
            insert_safe_token(&mut set, default_name);
        }
    }

    set.into_iter().collect()
}

fn insert_safe_token(set: &mut BTreeSet<String>, raw: &str) {
    let normalized = raw.trim().to_ascii_lowercase();
    if is_safe_shell_command_token(&normalized) {
        set.insert(normalized);
    }
}

/// Reports whether `s` is a non-empty single-token command name free of whitespace
/// and shell pattern metacharacters.
pub fn is_safe_shell_command_token(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    s.chars()
        .all(|c| matches!(c, 'a'..='z' | '0'..='9' | '-' | '_' | '.' | ':' | '+'))
}

/// Renders the hook script for a validated shell name (`zsh`, `bash`, or `fish`).
pub fn render_shell_init(shell: &str, agent_names: &[String]) -> Result<String> {
    let safe_names: Vec<String> = agent_names
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| is_safe_shell_command_token(s))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();

    match shell.trim().to_ascii_lowercase().as_str() {
        "zsh" => Ok(render_zsh_shell_init(&safe_names)),
        "bash" => Ok(render_bash_shell_init(&safe_names)),
        "fish" => Ok(render_fish_shell_init(&safe_names)),
        other => bail!("unsupported shell {other:?} (expected zsh, bash, or fish)"),
    }
}

pub fn render_zsh_shell_init(agent_names: &[String]) -> String {
    let pattern = agent_names.join("|");
    ZSH_TEMPLATE.replace("__AGENT_PATTERN__", &pattern)
}

pub fn render_bash_shell_init(agent_names: &[String]) -> String {
    let pattern = agent_names.join("|");
    BASH_TEMPLATE.replace("__AGENT_PATTERN__", &pattern)
}

pub fn render_fish_shell_init(agent_names: &[String]) -> String {
    let cases = agent_names.join(" ");
    FISH_TEMPLATE.replace("__AGENT_CASES__", &cases)
}

const ZSH_TEMPLATE: &str = r#"# tmux-spaces shell-init zsh
# Generated dynamically from registered tmux-spaces agent plugins.

_tmux_spaces_is_agent() {
  case "$1" in
    __AGENT_PATTERN__) return 0 ;;
    *) return 1 ;;
  esac
}

_tmux_spaces_json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "$s"
}

_tmux_spaces_preexec() {
  emulate -L zsh
  [[ -z "${TMUX_PANE:-}" || -z "${1:-}" ]] && return
  _TMUX_SPACES_ACTIVE_APP=""
  _TMUX_SPACES_ACTIVE_PROFILE=""

  local -a words
  words=(${(z)1})
  local idx=1
  local n=${#words[@]}
  while (( idx <= n )); do
    local w="${words[$idx]}"
    case "$w" in
      env|[A-Za-z_]*=*)
        (( idx++ ))
        continue
        ;;
    esac
    break
  done
  (( idx > n )) && return

  local cmd="${(Q)words[$idx]}"
  cmd="${cmd##*/}"
  if _tmux_spaces_is_agent "$cmd"; then
    _TMUX_SPACES_ACTIVE_APP="$cmd"
    return
  fi
  case "$cmd" in
    harness|spaces|tmux-spaces)
      if (( idx + 1 <= n )); then
        local sub_idx=$(( idx + 1 ))
        local sub="${(Q)words[$sub_idx]}"
        if [[ "$sub" == "spawn" ]] && (( sub_idx + 1 <= n )); then
          sub_idx=$(( sub_idx + 1 ))
          sub="${(Q)words[$sub_idx]}"
        fi
        if _tmux_spaces_is_agent "$sub"; then
          _TMUX_SPACES_ACTIVE_APP="$sub"
          if (( sub_idx + 2 <= n )) && [[ "${(Q)words[$(( sub_idx + 1 ))]}" == "profile" ]]; then
            _TMUX_SPACES_ACTIVE_PROFILE="${(Q)words[$(( sub_idx + 2 ))]}"
          elif (( sub_idx + 2 <= n )) && [[ "${(Q)words[$(( sub_idx + 1 ))]}" == "--profile" || "${(Q)words[$(( sub_idx + 1 ))]}" == "-p" ]]; then
            _TMUX_SPACES_ACTIVE_PROFILE="${(Q)words[$(( sub_idx + 2 ))]}"
          fi
        fi
      fi
      ;;
  esac
}

_tmux_spaces_precmd() {
  local ec=$?
  emulate -L zsh
  local app="${_TMUX_SPACES_ACTIVE_APP:-}"
  local profile="${_TMUX_SPACES_ACTIVE_PROFILE:-}"
  _TMUX_SPACES_ACTIVE_APP=""
  _TMUX_SPACES_ACTIVE_PROFILE=""

  if [[ -z "${TMUX_PANE:-}" || -z "$app" ]]; then
    return $ec
  fi
  if (( ec == 0 )); then
    return 0
  fi
  command -v spaces >/dev/null 2>&1 || return $ec

  local outcome="failed"
  local text="exited with status ${ec}"

  local ts_ms
  ts_ms="$(date +%s%3N 2>/dev/null)"
  case "$ts_ms" in
    *[!0-9]*|"") ts_ms="$(date +%s)000" ;;
  esac

  local j_pane j_app j_profile j_cwd payload
  j_pane="$(_tmux_spaces_json_escape "$TMUX_PANE")"
  j_app="$(_tmux_spaces_json_escape "$app")"
  j_profile="$(_tmux_spaces_json_escape "$profile")"
  j_cwd="$(_tmux_spaces_json_escape "$PWD")"
  payload="{\"pane\":\"${j_pane}\",\"app\":\"${j_app}\",\"profile\":\"${j_profile}\",\"outcome\":\"${outcome}\",\"text\":\"${text}\",\"cwd\":\"${j_cwd}\",\"ts_ms\":${ts_ms}}"

  spaces __space-hooks --record-outcome "$payload" >/dev/null 2>&1 &!
  return $ec
}

autoload -Uz add-zsh-hook
add-zsh-hook preexec _tmux_spaces_preexec
add-zsh-hook precmd _tmux_spaces_precmd
"#;

const BASH_TEMPLATE: &str = r#"# tmux-spaces shell-init bash
# Generated dynamically from registered tmux-spaces agent plugins.

_tmux_spaces_is_agent() {
  case "$1" in
    __AGENT_PATTERN__) return 0 ;;
    *) return 1 ;;
  esac
}

_tmux_spaces_json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "$s"
}

_tmux_spaces_strip_quotes() {
  local s="$1"
  s="${s#\"}"
  s="${s%\"}"
  s="${s#\'}"
  s="${s%\'}"
  printf '%s' "$s"
}

_tmux_spaces_preexec() {
  [ -z "${TMUX_PANE:-}" ] && return
  [ "${_TMUX_SPACES_IN_PROMPT:-0}" = "1" ] && return
  [ -n "${COMP_LINE:-}" ] && return
  [ -n "${_TMUX_SPACES_ACTIVE_APP:-}" ] && return

  local cmdline="$1"
  [ -z "$cmdline" ] && return

  local -a words
  IFS=$' \t\n' read -ra words <<< "$cmdline"
  local idx=0
  local n=${#words[@]}
  while [ "$idx" -lt "$n" ]; do
    local w="${words[$idx]}"
    case "$w" in
      env|[A-Za-z_]*=*)
        idx=$((idx + 1))
        continue
        ;;
    esac
    break
  done
  [ "$idx" -ge "$n" ] && return

  local cmd
  cmd="$(_tmux_spaces_strip_quotes "${words[$idx]}")"
  cmd="${cmd##*/}"
  if _tmux_spaces_is_agent "$cmd"; then
    _TMUX_SPACES_ACTIVE_APP="$cmd"
    _TMUX_SPACES_ACTIVE_PROFILE=""
    return
  fi
  case "$cmd" in
    harness|spaces|tmux-spaces)
      if [ $((idx + 1)) -lt "$n" ]; then
        local sub_idx=$((idx + 1))
        local sub
        sub="$(_tmux_spaces_strip_quotes "${words[$sub_idx]}")"
        if [ "$sub" = "spawn" ] && [ $((sub_idx + 1)) -lt "$n" ]; then
          sub_idx=$((sub_idx + 1))
          sub="$(_tmux_spaces_strip_quotes "${words[$sub_idx]}")"
        fi
        if _tmux_spaces_is_agent "$sub"; then
          _TMUX_SPACES_ACTIVE_APP="$sub"
          _TMUX_SPACES_ACTIVE_PROFILE=""
          if [ $((sub_idx + 2)) -lt "$n" ]; then
            local next_arg
            next_arg="$(_tmux_spaces_strip_quotes "${words[$((sub_idx + 1))]}")"
            if [ "$next_arg" = "profile" ] || [ "$next_arg" = "--profile" ] || [ "$next_arg" = "-p" ]; then
              _TMUX_SPACES_ACTIVE_PROFILE="$(_tmux_spaces_strip_quotes "${words[$((sub_idx + 2))]}")"
            fi
          fi
        fi
      fi
      ;;
  esac
}

_tmux_spaces_precmd() {
  local ec=$?
  _TMUX_SPACES_IN_PROMPT=1
  local app="${_TMUX_SPACES_ACTIVE_APP:-}"
  local profile="${_TMUX_SPACES_ACTIVE_PROFILE:-}"
  _TMUX_SPACES_ACTIVE_APP=""
  _TMUX_SPACES_ACTIVE_PROFILE=""

  if [ "$ec" -ne 0 ] && [ -n "${TMUX_PANE:-}" ] && [ -n "$app" ] && command -v spaces >/dev/null 2>&1; then
    local outcome="failed"
    local text="exited with status ${ec}"

    local ts_ms
    ts_ms="$(date +%s%3N 2>/dev/null)"
    case "$ts_ms" in
      *[!0-9]*|"") ts_ms="$(date +%s)000" ;;
    esac

    local j_pane j_app j_profile j_cwd payload
    j_pane="$(_tmux_spaces_json_escape "$TMUX_PANE")"
    j_app="$(_tmux_spaces_json_escape "$app")"
    j_profile="$(_tmux_spaces_json_escape "$profile")"
    j_cwd="$(_tmux_spaces_json_escape "$PWD")"
    payload="{\"pane\":\"${j_pane}\",\"app\":\"${j_app}\",\"profile\":\"${j_profile}\",\"outcome\":\"${outcome}\",\"text\":\"${text}\",\"cwd\":\"${j_cwd}\",\"ts_ms\":${ts_ms}}"

    ( spaces __space-hooks --record-outcome "$payload" >/dev/null 2>&1 & )
  fi

  _TMUX_SPACES_IN_PROMPT=0
  return $ec
}

if [ -z "${_TMUX_SPACES_BASH_HOOK_INSTALLED:-}" ]; then
  _TMUX_SPACES_BASH_HOOK_INSTALLED=1
  trap '_tmux_spaces_preexec "$BASH_COMMAND"' DEBUG
fi

case ";${PROMPT_COMMAND:-};" in
  *";_tmux_spaces_precmd;"*) ;;
  *)
    if [ -n "${PROMPT_COMMAND:-}" ]; then
      PROMPT_COMMAND="_tmux_spaces_precmd;${PROMPT_COMMAND}"
    else
      PROMPT_COMMAND="_tmux_spaces_precmd"
    fi
    ;;
esac
"#;

const FISH_TEMPLATE: &str = r#"# tmux-spaces shell-init fish
# Generated dynamically from registered tmux-spaces agent plugins.

function _tmux_spaces_is_agent
    switch $argv[1]
        case __AGENT_CASES__
            return 0
        case '*'
            return 1
    end
end

function _tmux_spaces_json_escape
    string replace -a '\\' '\\\\' -- "$argv[1]" | string replace -a '"' '\\"'
end

function _tmux_spaces_postexec --on-event fish_postexec
    set -l ec $status
    test -z "$TMUX_PANE"; and return
    type -q spaces; or return

    set -l cmdline (string trim -- "$argv[1]")
    test -z "$cmdline"; and return

    set -l words (string match -ra '\S+' -- "$cmdline")
    set -l idx 1
    set -l n (count $words)
    while test $idx -le $n
        set -l w $words[$idx]
        if test "$w" = "env"; or string match -qr '^[A-Za-z_][A-Za-z0-9_]*=' -- "$w"
            set idx (math $idx + 1)
            continue
        end
        break
    end
    test $idx -gt $n; and return

    set -l cmd (string trim -c "\"'" -- $words[$idx])
    set cmd (string replace -r '^.*/' '' -- "$cmd")

    set -l app ""
    set -l profile ""
    if _tmux_spaces_is_agent "$cmd"
        set app "$cmd"
    else if contains -- "$cmd" harness spaces tmux-spaces; and test (math $idx + 1) -le $n
        set -l sub_idx (math $idx + 1)
        set -l sub (string trim -c "\"'" -- $words[$sub_idx])
        if test "$sub" = "spawn"; and test (math $sub_idx + 1) -le $n
            set sub_idx (math $sub_idx + 1)
            set sub (string trim -c "\"'" -- $words[$sub_idx])
        end
        if _tmux_spaces_is_agent "$sub"
            set app "$sub"
            if test (math $sub_idx + 2) -le $n
                set -l next_arg (string trim -c "\"'" -- $words[(math $sub_idx + 1)])
                if contains -- "$next_arg" profile --profile -p
                    set profile (string trim -c "\"'" -- $words[(math $sub_idx + 2)])
                end
            end
        end
    end

    test -z "$app"; and return
    test $ec -eq 0; and return

    set -l outcome "failed"
    set -l text "exited with status $ec"

    set -l ts_ms (date +%s%3N 2>/dev/null)
    if not string match -qr '^[0-9]+$' -- "$ts_ms"
        set ts_ms (date +%s)"000"
    end

    set -l j_pane (_tmux_spaces_json_escape "$TMUX_PANE")
    set -l j_app (_tmux_spaces_json_escape "$app")
    set -l j_profile (_tmux_spaces_json_escape "$profile")
    set -l j_cwd (_tmux_spaces_json_escape "$PWD")
    set -l payload "{\"pane\":\"$j_pane\",\"app\":\"$j_app\",\"profile\":\"$j_profile\",\"outcome\":\"$outcome\",\"text\":\"$text\",\"cwd\":\"$j_cwd\",\"ts_ms\":$ts_ms}"

    spaces __space-hooks --record-outcome "$payload" >/dev/null 2>&1 &
end
"#;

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

    #[test]
    fn safe_shell_command_token_rejects_metacharacters_and_spaces() {
        assert!(is_safe_shell_command_token("claude"));
        assert!(is_safe_shell_command_token("cursor-agent"));
        assert!(is_safe_shell_command_token("agent_v2.1:beta+1"));

        assert!(!is_safe_shell_command_token(""));
        assert!(!is_safe_shell_command_token("Claude"));
        assert!(!is_safe_shell_command_token("foo bar"));
        assert!(!is_safe_shell_command_token("foo;rm"));
        assert!(!is_safe_shell_command_token("foo|bar"));
        assert!(!is_safe_shell_command_token("$(whoami)"));
        assert!(!is_safe_shell_command_token("a*"));
    }

    #[test]
    fn renders_zsh_bash_and_fish_with_filtered_sorted_tokens() {
        let names = vec![
            "codex".to_owned(),
            "claude".to_owned(),
            "bad;inject".to_owned(),
            "agy".to_owned(),
        ];

        let zsh = render_shell_init("zsh", &names).expect("zsh");
        assert!(zsh.contains("# tmux-spaces shell-init zsh"));
        assert!(zsh.contains("agy|claude|codex) return 0 ;;"));
        assert!(!zsh.contains("bad;inject"));
        assert!(zsh.contains("add-zsh-hook preexec _tmux_spaces_preexec"));
        assert!(zsh.contains("date +%s%3N"));

        let bash = render_shell_init("bash", &names).expect("bash");
        assert!(bash.contains("# tmux-spaces shell-init bash"));
        assert!(bash.contains("agy|claude|codex) return 0 ;;"));
        assert!(bash.contains("_TMUX_SPACES_BASH_HOOK_INSTALLED"));
        assert!(bash.contains("PROMPT_COMMAND"));

        let fish = render_shell_init("fish", &names).expect("fish");
        assert!(fish.contains("# tmux-spaces shell-init fish"));
        assert!(fish.contains("case agy claude codex"));
        assert!(fish.contains("--on-event fish_postexec"));

        let err = render_shell_init("pwsh", &names).expect_err("unsupported shell");
        assert!(err.to_string().contains("unsupported shell"));
    }

    #[tokio::test]
    async fn falls_back_to_defaults_when_daemon_offline_and_uses_daemon_when_online() {
        let missing_dir = std::env::temp_dir().join(format!(
            "spaces-cli-shell-init-offline-{}",
            uuid::Uuid::new_v4()
        ));
        let offline_zsh = render_for_spaces_dir(Some(&missing_dir), "zsh")
            .await
            .expect("offline fallback succeeds");
        assert!(offline_zsh.contains("claude"));
        assert!(offline_zsh.contains("cursor-agent"));
        assert!(offline_zsh.contains("antigravity"));

        // Now spin up a mock daemon returning custom harnesses.
        let dir = PathBuf::from(format!(
            "{}/spaces-cli-shell-init-online-{}",
            std::env::temp_dir().display(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("create dir");
        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind mock socket");

        let endpoint = DaemonEndpoint {
            version: PROTOCOL_VERSION,
            protocol: "ndjson-rpc/uds".to_owned(),
            pid: 1,
            uid: 1000,
            socket: sock_path.to_string_lossy().into_owned(),
            token: "tok".to_owned(),
            boot_id: BootId::from("boot_si"),
            started_ms: TimestampMs(1),
        };
        std::fs::write(
            dir.join("daemon.endpoint.json"),
            serde_json::to_string(&endpoint).unwrap(),
        )
        .expect("write endpoint");

        async fn send<T: Serialize>(w: &mut tokio::net::unix::OwnedWriteHalf, frame: &T) {
            let mut raw = serde_json::to_string(frame).unwrap();
            raw.push('\n');
            w.write_all(raw.as_bytes()).await.unwrap();
        }

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let (read_half, mut write_half) = stream.into_split();
            let mut reader = BufReader::new(read_half);

            let mut line = String::new();
            reader.read_line(&mut line).await.expect("read auth");
            let auth_req: RpcRequest = serde_json::from_str(line.trim()).expect("parse auth");
            let auth_params: RpcAuthParams =
                serde_json::from_value(auth_req.params.expect("params")).expect("decode");
            send(
                &mut write_half,
                &RpcResponse::ok(
                    auth_req.id,
                    serde_json::to_value(RpcAuthResult {
                        ok: true,
                        protocol_version: PROTOCOL_VERSION,
                        boot_id: BootId::from("boot_si"),
                        client_id: auth_params.client_id.unwrap_or_else(|| "cli".to_owned()),
                        current_seq: Seq(1),
                    })
                    .unwrap(),
                ),
            )
            .await;

            line.clear();
            reader.read_line(&mut line).await.expect("read harnesses");
            let req: RpcRequest = serde_json::from_str(line.trim()).expect("parse req");
            assert_eq!(req.method, rpc_methods::BACKEND_HARNESSES_LIST);
            send(
                &mut write_half,
                &RpcResponse::ok(
                    req.id,
                    serde_json::to_value(BackendHarnessesListResult {
                        harnesses: vec![
                            HarnessEntry {
                                name: "my-agent".to_owned(),
                                binary: "/usr/local/bin/my-agent-bin".to_owned(),
                                ..Default::default()
                            },
                            HarnessEntry {
                                name: "unsafe;cmd".to_owned(),
                                binary: "bad$bin".to_owned(),
                                ..Default::default()
                            },
                        ],
                    })
                    .unwrap(),
                ),
            )
            .await;
        });

        let online_fish = render_for_spaces_dir(Some(&dir), "fish")
            .await
            .expect("online fish");
        assert!(online_fish.contains("case my-agent my-agent-bin"));
        assert!(!online_fish.contains("unsafe;cmd"));
        assert!(!online_fish.contains("bad$bin"));

        server.await.expect("server");
        std::fs::remove_dir_all(&dir).ok();
    }
}
