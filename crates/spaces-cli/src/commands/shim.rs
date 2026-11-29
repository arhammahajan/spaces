use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use clap::Args;
use spaces_types::rpc::rpc_methods;
use spaces_types::{BackendExecParams, BackendVerb, HookRecordOutcomeParams, TimestampMs};

use crate::commands::spawn::{self, SpawnArgs};
use crate::endpoint::{load_endpoint, resolve_spaces_dir};
use crate::rpc::RpcClient;

/// Arguments for internal `spaces __shim`.
#[derive(Debug, Args, Clone)]
pub struct ShimArgs {
    /// Optional harness profile name
    #[arg(long)]
    pub profile: Option<String>,

    /// Canonical agent / app name
    pub agent: String,

    /// Command and arguments to execute (defaults to `<agent>`)
    #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
    pub command: Vec<String>,
}

async fn try_connect(spaces_dir_override: Option<&Path>) -> Option<RpcClient> {
    let dir = resolve_spaces_dir(spaces_dir_override);
    let ep = load_endpoint(&dir).ok()?;
    RpcClient::connect(&ep).await.ok()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub async fn run(spaces_dir_override: Option<&Path>, args: ShimArgs) -> Result<()> {
    let agent = args.agent.trim().to_owned();
    if agent.is_empty() {
        bail!("__shim requires a non-empty agent name");
    }

    let (program, cmd_args) = if let Some((first, rest)) = args.command.split_first() {
        (first.clone(), rest.to_vec())
    } else {
        (agent.clone(), Vec::new())
    };

    // Prefer unified `spaces-pty` via `spaces spawn --attach` when spacesd is running.
    if let Some(client) = try_connect(spaces_dir_override).await {
        return spawn::run(
            client,
            SpawnArgs {
                agent: program,
                cwd: None,
                profile: args.profile,
                space: None,
                title: None,
                model: None,
                detach: false,
                attach: false,
                args: cmd_args,
            },
            false,
        )
        .await;
    }

    let pane_id = std::env::var("TMUX_PANE").unwrap_or_default();
    let cwd = std::env::current_dir()
        .ok()
        .and_then(|p| p.to_str().map(ToOwned::to_owned))
        .unwrap_or_default();

    // Best-effort mark pane as working before launching child process.
    if !pane_id.is_empty()
        && let Some(client) = try_connect(spaces_dir_override).await
    {
        let _: Result<serde_json::Value> = client
            .call(
                rpc_methods::BACKEND_EXEC,
                BackendExecParams {
                    verb: BackendVerb::SetPaneStatus {
                        pane_id: pane_id.clone(),
                        state: "working".to_owned(),
                        app: Some(agent.clone()),
                        profile: args.profile.clone(),
                        kind: None,
                        msg: None,
                    },
                },
            )
            .await;
    }

    let status = Command::new(&program)
        .args(&cmd_args)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()
        .with_context(|| format!("__shim failed to spawn {program}"))?;

    let exit_code = status.code().unwrap_or(1);
    let (outcome, state, text) = if exit_code == 0 {
        ("done".to_owned(), "done".to_owned(), "finished".to_owned())
    } else {
        (
            "failed".to_owned(),
            "error".to_owned(),
            format!("exited with status {exit_code}"),
        )
    };

    // Best-effort report exit status and outcome back to spacesd.
    if !pane_id.is_empty()
        && let Some(client) = try_connect(spaces_dir_override).await
    {
        let _: Result<serde_json::Value> = client
            .call(
                rpc_methods::BACKEND_EXEC,
                BackendExecParams {
                    verb: BackendVerb::SetPaneStatus {
                        pane_id: pane_id.clone(),
                        state,
                        app: Some(agent.clone()),
                        profile: args.profile.clone(),
                        kind: None,
                        msg: Some(text.clone()),
                    },
                },
            )
            .await;

        let _: Result<serde_json::Value> = client
            .call(
                rpc_methods::HOOK_RECORD_OUTCOME,
                HookRecordOutcomeParams {
                    session: String::new(),
                    pane: pane_id,
                    agent: agent.clone(),
                    app: agent,
                    profile: args.profile.unwrap_or_default(),
                    outcome,
                    title: String::new(),
                    model: String::new(),
                    text,
                    cwd,
                    ts_ms: Some(TimestampMs(now_ms())),
                    ..Default::default()
                },
            )
            .await;
    }

    if exit_code != 0 {
        std::process::exit(exit_code);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn shim_runs_true_cleanly_without_daemon() {
        let args = ShimArgs {
            profile: Some("work".into()),
            agent: "claude".into(),
            command: vec!["true".into()],
        };
        run(Some(Path::new("/nonexistent/spaces-shim-test")), args)
            .await
            .expect("shim true");
    }
}
