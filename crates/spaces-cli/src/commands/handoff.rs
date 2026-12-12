use anyhow::{Context, Result};
use clap::{Args, ValueEnum};
use spaces_types::rpc::rpc_methods;
use spaces_types::rpc_core::{LeaseHandoffParams, LeaseResult, LeaseStatusParams};
use spaces_types::{HandoffReason, LeaseOwner, LeaseOwnerKind, ThreadId};

use crate::commands::{default_human_owner_id, format_lease_owner, format_lease_state};
use spaces_rpc::RpcClient;

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum OwnerKindArg {
    Human,
    Agent,
    System,
}

impl From<OwnerKindArg> for LeaseOwnerKind {
    fn from(value: OwnerKindArg) -> Self {
        match value {
            OwnerKindArg::Human => Self::Human,
            OwnerKindArg::Agent => Self::Agent,
            OwnerKindArg::System => Self::System,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum HandoffReasonArg {
    #[value(alias = "user_attach")]
    UserAttach,
    #[value(alias = "user_yield")]
    UserYield,
    #[value(alias = "agent_claim")]
    AgentClaim,
    #[value(alias = "agent_yield")]
    AgentYield,
    Disconnect,
    Timeout,
    Cancel,
}

impl From<HandoffReasonArg> for HandoffReason {
    fn from(value: HandoffReasonArg) -> Self {
        match value {
            HandoffReasonArg::UserAttach => Self::UserAttach,
            HandoffReasonArg::UserYield => Self::UserYield,
            HandoffReasonArg::AgentClaim => Self::AgentClaim,
            HandoffReasonArg::AgentYield => Self::AgentYield,
            HandoffReasonArg::Disconnect => Self::Disconnect,
            HandoffReasonArg::Timeout => Self::Timeout,
            HandoffReasonArg::Cancel => Self::Cancel,
        }
    }
}

#[derive(Debug, Clone, Args)]
pub struct HandoffArgs {
    /// Target thread ID to transfer lease ownership or profile transcript for
    pub thread_id: String,
    /// New lease owner kind
    #[arg(
        long,
        value_enum,
        required_unless_present = "profile",
        conflicts_with = "profile"
    )]
    pub to: Option<OwnerKindArg>,
    /// Target profile name to transfer the thread's transcript to
    #[arg(long)]
    pub profile: Option<String>,
    /// Overwrite existing transcript in target profile
    #[arg(long, requires = "profile", conflicts_with = "to")]
    pub overwrite: bool,
    /// Optional explicit owner ID (defaults based on `--to`)
    #[arg(long)]
    pub id: Option<String>,
    /// Cancel any active turn during handoff
    #[arg(long)]
    pub force: bool,
    /// Reason recorded in the lease transition audit log
    #[arg(long, value_enum)]
    pub reason: Option<HandoffReasonArg>,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
struct ProfileTransferResult {
    thread_id: String,
    agent: String,
    session_id: String,
    from_profile: String,
    target_profile: String,
    root_path: String,
    copied_files: Vec<String>,
    skipped_existing: bool,
}

/// Transfers a thread's fenced ownership lease to another actor, or transfers
/// its transcript to another profile when `--profile` is specified.
pub async fn run(client: RpcClient, args: HandoffArgs, json: bool) -> Result<()> {
    if let Some(target_profile) = args.profile.as_deref() {
        let res = execute_profile_transfer(
            &client,
            &args.thread_id,
            target_profile,
            args.overwrite,
            args.force,
        )
        .await?;
        println!("{}", format_profile_transfer(&res, json)?);
        return Ok(());
    }

    let res = execute_handoff(&client, &args).await?;

    if json {
        println!("{}", serde_json::to_string_pretty(&res)?);
    } else {
        let state = format_lease_state(res.lease.state);
        let owner = res
            .lease
            .owner
            .as_ref()
            .map(format_lease_owner)
            .unwrap_or_else(|| "-".to_owned());
        println!(
            "thread={} state={} epoch={} owner={}",
            res.lease.thread_id, state, res.lease.epoch.0, owner
        );
    }

    Ok(())
}

async fn execute_profile_transfer(
    client: &RpcClient,
    thread_id: &str,
    target_profile: &str,
    overwrite: bool,
    force: bool,
) -> Result<ProfileTransferResult> {
    client
        .call(
            "profile.transfer_session",
            serde_json::json!({
                "thread_id": thread_id,
                "target_profile": target_profile,
                "overwrite": overwrite,
                "force": force,
            }),
        )
        .await
        .with_context(|| format!("profile.transfer_session failed for {thread_id}"))
}

fn format_profile_transfer(res: &ProfileTransferResult, json: bool) -> Result<String> {
    if json {
        return Ok(serde_json::to_string_pretty(res)?);
    }
    Ok(format!(
        "thread={} agent={} session={} profile={}->{} files={} skipped={}",
        res.thread_id,
        res.agent,
        res.session_id,
        res.from_profile,
        res.target_profile,
        res.copied_files.len(),
        res.skipped_existing,
    ))
}

async fn execute_handoff(client: &RpcClient, args: &HandoffArgs) -> Result<LeaseResult> {
    let thread_id = ThreadId::from(args.thread_id.as_str());
    let status: LeaseResult = client
        .call(
            rpc_methods::LEASE_STATUS,
            LeaseStatusParams {
                thread_id: thread_id.clone(),
            },
        )
        .await
        .with_context(|| format!("failed to query lease status for {thread_id}"))?;

    let to_kind: LeaseOwnerKind = args
        .to
        .context("--to is required unless --profile is specified")?
        .into();
    let owner_id = args.id.clone().unwrap_or_else(|| default_owner_id(to_kind));
    let reason = args
        .reason
        .map(Into::into)
        .unwrap_or_else(|| default_reason(to_kind, args.force));

    client
        .call(
            rpc_methods::LEASE_HANDOFF,
            LeaseHandoffParams {
                thread_id: thread_id.clone(),
                from_epoch: status.lease.epoch,
                to_owner: LeaseOwner {
                    kind: to_kind,
                    id: owner_id,
                    client_id: Some(client.client_id().to_owned()),
                    label: Some("spaces handoff".to_owned()),
                },
                reason,
                from_owner: status.lease.owner,
                ttl_ms: None,
                cancel_active_turn: Some(args.force),
            },
        )
        .await
        .with_context(|| format!("lease.handoff failed for {thread_id}"))
}

fn default_owner_id(kind: LeaseOwnerKind) -> String {
    match kind {
        LeaseOwnerKind::Human => default_human_owner_id(),
        LeaseOwnerKind::Agent => "agent".to_owned(),
        LeaseOwnerKind::System => "system".to_owned(),
    }
}

fn default_reason(kind: LeaseOwnerKind, force: bool) -> HandoffReason {
    if force {
        return HandoffReason::Cancel;
    }
    match kind {
        LeaseOwnerKind::Human => HandoffReason::UserAttach,
        LeaseOwnerKind::Agent | LeaseOwnerKind::System => HandoffReason::AgentClaim,
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use clap::Parser;
    use spaces_types::rpc_core::{RpcAuthResult, RpcRequest, RpcResponse};
    use spaces_types::{BootId, Epoch, Lease, LeaseId, LeaseState, Seq, TimestampMs};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixListener;

    use super::*;
    use spaces_rpc::DaemonEndpoint;

    #[derive(Parser)]
    struct TestHandoffCli {
        #[command(flatten)]
        args: HandoffArgs,
    }

    #[tokio::test]
    async fn handoff_queries_status_and_forwards_from_epoch_and_force() {
        let dir = crate::commands::test_temp_dir("hoff");
        let sock_path: PathBuf = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).unwrap();

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (read_half, mut write_half) = stream.into_split();
            let mut reader = BufReader::new(read_half);
            let mut line = String::new();

            while reader.read_line(&mut line).await.unwrap() > 0 {
                let req: RpcRequest = serde_json::from_str(line.trim()).unwrap();
                let result = match req.method.as_str() {
                    rpc_methods::AUTH => serde_json::to_value(RpcAuthResult {
                        ok: true,
                        protocol_version: 1,
                        boot_id: BootId::from("boot_h"),
                        client_id: "cli-h".to_owned(),
                        current_seq: Seq(0),
                    })
                    .unwrap(),
                    rpc_methods::LEASE_STATUS => serde_json::to_value(LeaseResult {
                        lease: Lease {
                            id: LeaseId::from("lease_9"),
                            thread_id: ThreadId::from("thr_9"),
                            epoch: Epoch(3),
                            state: LeaseState::Owned,
                            owner: Some(LeaseOwner {
                                kind: LeaseOwnerKind::Human,
                                id: "alice".to_owned(),
                                client_id: None,
                                label: None,
                            }),
                            acquired_at_ms: Some(TimestampMs(10)),
                            expires_at_ms: None,
                            updated_at_ms: TimestampMs(10),
                        },
                        transition: None,
                    })
                    .unwrap(),
                    rpc_methods::LEASE_HANDOFF => {
                        let params: LeaseHandoffParams =
                            serde_json::from_value(req.params.unwrap()).unwrap();
                        assert_eq!(params.from_epoch, Epoch(3));
                        assert_eq!(params.to_owner.kind, LeaseOwnerKind::Agent);
                        assert_eq!(params.to_owner.id, "coordinator");
                        assert_eq!(params.cancel_active_turn, Some(true));
                        assert_eq!(params.reason, HandoffReason::Cancel);
                        serde_json::to_value(LeaseResult {
                            lease: Lease {
                                id: LeaseId::from("lease_9"),
                                thread_id: ThreadId::from("thr_9"),
                                epoch: Epoch(4),
                                state: LeaseState::Owned,
                                owner: Some(params.to_owner),
                                acquired_at_ms: Some(TimestampMs(20)),
                                expires_at_ms: None,
                                updated_at_ms: TimestampMs(20),
                            },
                            transition: None,
                        })
                        .unwrap()
                    }
                    other => panic!("unexpected call: {other}"),
                };

                let mut raw = serde_json::to_string(&RpcResponse::ok(req.id, result)).unwrap();
                raw.push('\n');
                write_half.write_all(raw.as_bytes()).await.unwrap();
                if req.method == rpc_methods::LEASE_HANDOFF {
                    break;
                }
                line.clear();
            }
        });

        let endpoint = DaemonEndpoint {
            version: 1,
            protocol: "ndjson-rpc/uds".to_owned(),
            pid: 1,
            uid: 1000,
            socket: sock_path.to_string_lossy().into_owned(),
            token: "tok".to_owned(),
            boot_id: BootId::from("boot_h"),
            started_ms: TimestampMs(1),
        };
        let client = RpcClient::connect_cli(&endpoint).await.unwrap();
        let res = execute_handoff(
            &client,
            &HandoffArgs {
                thread_id: "thr_9".to_owned(),
                to: Some(OwnerKindArg::Agent),
                profile: None,
                overwrite: false,
                id: Some("coordinator".to_owned()),
                force: true,
                reason: None,
            },
        )
        .await
        .unwrap();

        assert_eq!(res.lease.epoch, Epoch(4));
        assert_eq!(res.lease.owner.unwrap().id, "coordinator");
        server.await.unwrap();
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn handoff_cli_parsing_enforces_to_and_profile_rules() {
        let profile_only =
            TestHandoffCli::try_parse_from(["handoff", "thr_1", "--profile", "work"])
                .expect("--profile should parse without --to");
        assert_eq!(profile_only.args.thread_id, "thr_1");
        assert_eq!(profile_only.args.to, None);
        assert_eq!(profile_only.args.profile.as_deref(), Some("work"));
        assert!(!profile_only.args.overwrite);

        let profile_overwrite = TestHandoffCli::try_parse_from([
            "handoff",
            "thr_1",
            "--profile",
            "work",
            "--overwrite",
        ])
        .expect("--profile --overwrite should parse");
        assert!(profile_overwrite.args.overwrite);

        let to_only = TestHandoffCli::try_parse_from(["handoff", "thr_1", "--to", "agent"])
            .expect("--to should parse without --profile");
        assert_eq!(to_only.args.to, Some(OwnerKindArg::Agent));
        assert_eq!(to_only.args.profile, None);
        assert!(!to_only.args.overwrite);

        assert!(
            TestHandoffCli::try_parse_from([
                "handoff",
                "thr_1",
                "--to",
                "agent",
                "--profile",
                "work",
            ])
            .is_err(),
            "combining --to and --profile must be rejected"
        );

        assert!(
            TestHandoffCli::try_parse_from(["handoff", "thr_1"]).is_err(),
            "omitting both --to and --profile must be rejected"
        );

        assert!(
            TestHandoffCli::try_parse_from(["handoff", "thr_1", "--overwrite"]).is_err(),
            "--overwrite alone without --profile must be rejected"
        );

        assert!(
            TestHandoffCli::try_parse_from(["handoff", "thr_1", "--to", "agent", "--overwrite"])
                .is_err(),
            "--overwrite with --to and without --profile must be rejected"
        );
    }

    #[tokio::test]
    async fn handoff_profile_transfer_calls_rpc_and_formats_output() {
        let parsed = TestHandoffCli::try_parse_from([
            "handoff",
            "thr_42",
            "--profile",
            "work",
            "--overwrite",
            "--force",
        ])
        .expect("parse handoff --profile --overwrite --force");

        let dir = crate::commands::test_temp_dir("hoff-prof");
        let sock_path: PathBuf = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).unwrap();

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (read_half, mut write_half) = stream.into_split();
            let mut reader = BufReader::new(read_half);
            let mut line = String::new();

            while reader.read_line(&mut line).await.unwrap() > 0 {
                let req: RpcRequest = serde_json::from_str(line.trim()).unwrap();
                let result = match req.method.as_str() {
                    rpc_methods::AUTH => serde_json::to_value(RpcAuthResult {
                        ok: true,
                        protocol_version: 1,
                        boot_id: BootId::from("boot_hp"),
                        client_id: "cli-hp".to_owned(),
                        current_seq: Seq(0),
                    })
                    .unwrap(),
                    "profile.transfer_session" => {
                        let params = req.params.unwrap();
                        assert_eq!(params["thread_id"], "thr_42");
                        assert_eq!(params["target_profile"], "work");
                        assert_eq!(params["overwrite"], true);
                        assert_eq!(params["force"], true);
                        serde_json::to_value(ProfileTransferResult {
                            thread_id: "thr_42".to_owned(),
                            agent: "codex".to_owned(),
                            session_id: "sess_1".to_owned(),
                            from_profile: "default".to_owned(),
                            target_profile: "work".to_owned(),
                            root_path: "/home/user/.codex-work/sessions/2026/12/09".to_owned(),
                            copied_files: vec![
                                "rollout-1.jsonl".to_owned(),
                                "meta.json".to_owned(),
                            ],
                            skipped_existing: false,
                        })
                        .unwrap()
                    }
                    other => panic!("unexpected call: {other}"),
                };

                let mut raw = serde_json::to_string(&RpcResponse::ok(req.id, result)).unwrap();
                raw.push('\n');
                write_half.write_all(raw.as_bytes()).await.unwrap();
                if req.method == "profile.transfer_session" {
                    break;
                }
                line.clear();
            }
        });

        let endpoint = DaemonEndpoint {
            version: 1,
            protocol: "ndjson-rpc/uds".to_owned(),
            pid: 1,
            uid: 1000,
            socket: sock_path.to_string_lossy().into_owned(),
            token: "tok".to_owned(),
            boot_id: BootId::from("boot_hp"),
            started_ms: TimestampMs(1),
        };
        let client = RpcClient::connect_cli(&endpoint).await.unwrap();
        let res = execute_profile_transfer(
            &client,
            &parsed.args.thread_id,
            parsed.args.profile.as_deref().unwrap(),
            parsed.args.overwrite,
            parsed.args.force,
        )
        .await
        .unwrap();

        assert_eq!(
            format_profile_transfer(&res, false).unwrap(),
            "thread=thr_42 agent=codex session=sess_1 profile=default->work files=2 skipped=false"
        );
        let json_out = format_profile_transfer(&res, true).unwrap();
        let json_val: serde_json::Value = serde_json::from_str(&json_out).unwrap();
        assert_eq!(json_val["thread_id"], "thr_42");
        assert_eq!(json_val["target_profile"], "work");
        assert_eq!(json_val["copied_files"].as_array().unwrap().len(), 2);
        assert_eq!(json_val["skipped_existing"], false);

        server.await.unwrap();
        std::fs::remove_dir_all(&dir).ok();
    }
}
