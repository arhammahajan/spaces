use std::collections::BTreeMap;

use anyhow::{Context, Result, bail};
use clap::{Args, Subcommand};
use serde::Serialize;
use serde_json::Value;

use spaces_rpc::RpcClient;

const VALID_KINDS: &[&str] = &["subscription", "api_key", "router", "custom"];
const VALID_ISOLATION_MODES: &[&str] = &["isolated", "auth_overlay", "credential_only"];

/// Arguments for `spaces profile`.
#[derive(Debug, Args, Clone)]
pub struct ProfileArgs {
    #[command(subcommand)]
    pub subcommand: ProfileCommand,
}

#[derive(Debug, Subcommand, Clone)]
pub enum ProfileCommand {
    /// List configured harness profiles
    #[command(alias = "ls")]
    List {
        /// Filter profiles to a specific coding agent
        #[arg(long)]
        agent: Option<String>,
        /// Include disabled profiles
        #[arg(long)]
        all: bool,
        /// Include implicit default profiles
        #[arg(long)]
        include_default: bool,
    },
    /// Show details for a configured profile
    #[command(alias = "get")]
    Show {
        /// Coding agent name (e.g., claude, codex)
        agent: String,
        /// Profile name
        name: String,
    },
    /// Create or update a harness profile
    #[command(alias = "upsert")]
    Create {
        /// Coding agent name (e.g., claude, codex)
        agent: String,
        /// Profile name
        name: String,
        /// Human-readable display label
        #[arg(long, value_name = "STR")]
        display_name: Option<String>,
        /// Profile authentication/routing kind
        #[arg(long, value_name = "KIND", value_parser = ["subscription", "api_key", "router", "custom"])]
        kind: Option<String>,
        /// Filesystem/credential isolation mode
        #[arg(long = "isolation", value_name = "MODE", value_parser = ["isolated", "auth_overlay", "credential_only"])]
        isolation: Option<String>,
        /// Enable model router for this profile
        #[arg(long, conflicts_with = "no_router")]
        router: bool,
        /// Disable model router for this profile
        #[arg(long = "no-router", conflicts_with = "router")]
        no_router: bool,
        /// Mark profile as disabled (sets enabled: false)
        #[arg(long)]
        disabled: bool,
        /// Override agent binary path
        #[arg(long = "binary", value_name = "PATH")]
        binary: Option<String>,
        /// Environment variable override (repeatable)
        #[arg(long = "env", value_name = "KEY=VALUE")]
        env: Vec<String>,
    },
    /// Remove a configured profile
    #[command(aliases = ["remove", "delete"])]
    Rm {
        /// Coding agent name
        agent: String,
        /// Profile name
        name: String,
        /// Also delete the profile's shadow home directory
        #[arg(long)]
        purge_home: bool,
    },
    /// Check profile configurations and shadow home directories
    Doctor {
        /// Filter diagnostics to a specific coding agent
        #[arg(long)]
        agent: Option<String>,
        /// Filter diagnostics to a specific profile name
        #[arg(long)]
        name: Option<String>,
    },
}

#[derive(Serialize)]
struct ProfileListParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    agent: Option<String>,
    include_disabled: bool,
    include_default: bool,
}

#[derive(Serialize)]
struct ProfileGetParams<'a> {
    agent: &'a str,
    name: &'a str,
}

#[derive(Serialize)]
struct ProfileUpsertParams {
    agent: String,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    isolation_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    router: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    binary_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    env: Option<BTreeMap<String, String>>,
}

#[derive(Serialize)]
struct ProfileRemoveParams<'a> {
    agent: &'a str,
    name: &'a str,
    purge_home: bool,
}

#[derive(Serialize)]
struct ProfileDoctorParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
}

/// Runs `spaces profile <subcommand>` against `spacesd`.
pub async fn run(client: RpcClient, args: ProfileArgs, json: bool) -> Result<()> {
    let (out, err_msg) = execute(&client, args, json).await?;
    if !out.is_empty() {
        print!("{out}");
    }
    if let Some(msg) = err_msg {
        bail!("{msg}");
    }
    Ok(())
}

/// Executes a `spaces profile` command and returns `(output, optional_failure_message)`.
///
/// Returning the failure message separately lets `doctor` emit JSON or human
/// diagnostics before exiting non-zero when checks fail.
pub async fn execute(
    client: &RpcClient,
    args: ProfileArgs,
    json: bool,
) -> Result<(String, Option<String>)> {
    match args.subcommand {
        ProfileCommand::List {
            agent,
            all,
            include_default,
        } => {
            let res: Value = client
                .call(
                    "profile.list",
                    ProfileListParams {
                        agent,
                        include_disabled: all,
                        include_default,
                    },
                )
                .await
                .context("profile.list RPC failed")?;
            if json {
                return Ok((format!("{}\n", serde_json::to_string_pretty(&res)?), None));
            }
            let profiles = res
                .get("profiles")
                .and_then(Value::as_array)
                .or_else(|| res.as_array())
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            if profiles.is_empty() {
                return Ok(("no profiles configured\n".to_owned(), None));
            }
            Ok((format_profile_table(profiles), None))
        }
        ProfileCommand::Show { agent, name } => {
            let res: Value = client
                .call(
                    "profile.get",
                    ProfileGetParams {
                        agent: &agent,
                        name: &name,
                    },
                )
                .await
                .context("profile.get RPC failed")?;

            let profile = match res.get("profile") {
                Some(Value::Null) | None if res.is_null() => {
                    bail!("profile not found: {agent}/{name}");
                }
                Some(Value::Null) => bail!("profile not found: {agent}/{name}"),
                Some(p) => p,
                None if res.get("agent").is_some() && res.get("name").is_some() => &res,
                None => bail!("profile not found: {agent}/{name}"),
            };

            if json {
                return Ok((format!("{}\n", serde_json::to_string_pretty(&res)?), None));
            }
            Ok((format_profile_detail(profile, &agent, &name), None))
        }
        ProfileCommand::Create {
            agent,
            name,
            display_name,
            kind,
            isolation,
            router,
            no_router,
            disabled,
            binary,
            env,
        } => {
            if let Some(ref k) = kind
                && !VALID_KINDS.contains(&k.as_str())
            {
                bail!(
                    "invalid --kind {k:?}: expected one of {}",
                    VALID_KINDS.join(", ")
                );
            }
            if let Some(ref mode) = isolation
                && !VALID_ISOLATION_MODES.contains(&mode.as_str())
            {
                bail!(
                    "invalid --isolation {mode:?}: expected one of {}",
                    VALID_ISOLATION_MODES.join(", ")
                );
            }
            if router && no_router {
                bail!("--router and --no-router cannot be used together");
            }
            let env_map = parse_env_pairs(&env)?;
            let router_opt = if router {
                Some(true)
            } else if no_router {
                Some(false)
            } else {
                None
            };
            let enabled_opt = if disabled { Some(false) } else { None };
            let env_opt = if env_map.is_empty() {
                None
            } else {
                Some(env_map)
            };

            let res: Value = client
                .call(
                    "profile.upsert",
                    ProfileUpsertParams {
                        agent: agent.clone(),
                        name: name.clone(),
                        display_name,
                        kind,
                        isolation_mode: isolation,
                        router: router_opt,
                        enabled: enabled_opt,
                        binary_path: binary,
                        env: env_opt,
                    },
                )
                .await
                .context("profile.upsert RPC failed")?;
            if json {
                return Ok((format!("{}\n", serde_json::to_string_pretty(&res)?), None));
            }
            Ok((format!("saved profile {agent}/{name}\n"), None))
        }
        ProfileCommand::Rm {
            agent,
            name,
            purge_home,
        } => {
            let res: Value = client
                .call(
                    "profile.remove",
                    ProfileRemoveParams {
                        agent: &agent,
                        name: &name,
                        purge_home,
                    },
                )
                .await
                .context("profile.remove RPC failed")?;
            if json {
                return Ok((format!("{}\n", serde_json::to_string_pretty(&res)?), None));
            }
            let removed = res
                .get("removed")
                .and_then(Value::as_bool)
                .or_else(|| res.get("found").and_then(Value::as_bool))
                .unwrap_or(true);
            if removed {
                Ok((format!("removed {agent}/{name}\n"), None))
            } else {
                Ok((format!("profile not found: {agent}/{name}\n"), None))
            }
        }
        ProfileCommand::Doctor { agent, name } => {
            let res: Value = client
                .call("profile.doctor", ProfileDoctorParams { agent, name })
                .await
                .context("profile.doctor RPC failed")?;
            let diagnostics = res
                .get("diagnostics")
                .or_else(|| res.get("issues"))
                .or_else(|| res.get("checks"))
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let ok = res
                .get("ok")
                .and_then(Value::as_bool)
                .unwrap_or_else(|| !diagnostics.iter().any(is_error_diagnostic));
            let err_msg = if ok {
                None
            } else {
                Some("profile doctor checks failed".to_owned())
            };
            if json {
                return Ok((
                    format!("{}\n", serde_json::to_string_pretty(&res)?),
                    err_msg,
                ));
            }
            let out = if diagnostics.is_empty() {
                "all profiles ok\n".to_owned()
            } else {
                format_diagnostics(diagnostics)
            };
            Ok((out, err_msg))
        }
    }
}

fn parse_env_pairs(entries: &[String]) -> Result<BTreeMap<String, String>> {
    let mut map = BTreeMap::new();
    for entry in entries {
        let Some((key, value)) = entry.split_once('=') else {
            bail!("invalid --env value {entry:?}: expected KEY=VALUE");
        };
        let key = key.trim();
        if key.is_empty() {
            bail!("invalid --env value {entry:?}: key cannot be empty");
        }
        map.insert(key.to_owned(), value.to_owned());
    }
    Ok(map)
}

fn str_field<'a>(val: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(s) = val.get(*key).and_then(Value::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    None
}

fn bool_field(val: &Value, keys: &[&str], default: bool) -> bool {
    for key in keys {
        if let Some(b) = val.get(*key).and_then(Value::as_bool) {
            return b;
        }
    }
    default
}

fn format_profile_table(profiles: &[Value]) -> String {
    const HEADERS: [&str; 7] = [
        "AGENT",
        "NAME",
        "KIND",
        "ISOLATION",
        "ENABLED",
        "ROUTER",
        "DISPLAY",
    ];
    let rows: Vec<[String; 7]> = profiles
        .iter()
        .map(|p| {
            [
                str_field(p, &["agent"]).unwrap_or("-").to_owned(),
                str_field(p, &["name"]).unwrap_or("-").to_owned(),
                str_field(p, &["kind"]).unwrap_or("-").to_owned(),
                str_field(p, &["isolation_mode", "isolation"])
                    .unwrap_or("-")
                    .to_owned(),
                bool_field(p, &["enabled"], true).to_string(),
                bool_field(p, &["router"], true).to_string(),
                str_field(p, &["display_name"]).unwrap_or("-").to_owned(),
            ]
        })
        .collect();

    let mut widths = HEADERS.map(str::len);
    for row in &rows {
        for (i, cell) in row.iter().enumerate() {
            widths[i] = widths[i].max(cell.len());
        }
    }

    let mut out = String::new();
    append_row(&mut out, &HEADERS, &widths);
    for row in &rows {
        let refs = [
            row[0].as_str(),
            row[1].as_str(),
            row[2].as_str(),
            row[3].as_str(),
            row[4].as_str(),
            row[5].as_str(),
            row[6].as_str(),
        ];
        append_row(&mut out, &refs, &widths);
    }
    out
}

fn append_row(out: &mut String, cols: &[&str; 7], widths: &[usize; 7]) {
    for i in 0..cols.len() {
        if i > 0 {
            out.push_str("  ");
        }
        if i + 1 == cols.len() {
            out.push_str(cols[i]);
        } else {
            out.push_str(&format!("{:<width$}", cols[i], width = widths[i]));
        }
    }
    out.push('\n');
}

fn format_profile_detail(profile: &Value, fallback_agent: &str, fallback_name: &str) -> String {
    let agent = str_field(profile, &["agent"]).unwrap_or(fallback_agent);
    let name = str_field(profile, &["name"]).unwrap_or(fallback_name);
    let display_name = str_field(profile, &["display_name"]).unwrap_or("-");
    let enabled = bool_field(profile, &["enabled"], true);
    let kind = str_field(profile, &["kind"]).unwrap_or("-");
    let isolation_mode = str_field(profile, &["isolation_mode", "isolation"]).unwrap_or("-");
    let router = bool_field(profile, &["router"], true);
    let overlay = profile
        .get("overlay")
        .and_then(Value::as_bool)
        .map(|b| b.to_string())
        .unwrap_or_else(|| "-".to_owned());
    let binary_path = str_field(profile, &["binary_path"]).unwrap_or("-");
    let home_path = str_field(profile, &["home_path"]).unwrap_or("-");
    let shadow_home_path = str_field(profile, &["shadow_home_path"]).unwrap_or("-");

    // Never print env values in human output because profiles may hold API keys.
    let env_keys = profile
        .get("env")
        .and_then(Value::as_object)
        .map(|map| {
            let mut keys: Vec<&str> = map.keys().map(String::as_str).collect();
            keys.sort_unstable();
            if keys.is_empty() {
                "(none)".to_owned()
            } else {
                keys.join(", ")
            }
        })
        .unwrap_or_else(|| "(none)".to_owned());

    let prepend_args = profile
        .get("prepend_args")
        .and_then(Value::as_array)
        .map(|arr| {
            let items: Vec<&str> = arr.iter().filter_map(Value::as_str).collect();
            if items.is_empty() {
                "(none)".to_owned()
            } else {
                items.join(" ")
            }
        })
        .unwrap_or_else(|| "(none)".to_owned());

    let rows = [
        ("agent", agent.to_owned()),
        ("name", name.to_owned()),
        ("display_name", display_name.to_owned()),
        ("enabled", enabled.to_string()),
        ("kind", kind.to_owned()),
        ("isolation_mode", isolation_mode.to_owned()),
        ("router", router.to_string()),
        ("overlay", overlay),
        ("binary_path", binary_path.to_owned()),
        ("home_path", home_path.to_owned()),
        ("shadow_home_path", shadow_home_path.to_owned()),
        ("env_keys", env_keys),
        ("prepend_args", prepend_args),
    ];

    let mut out = String::new();
    for (k, v) in rows {
        out.push_str(&format!("{:<18}{}\n", format!("{k}:"), v));
    }
    out
}

fn is_error_diagnostic(diag: &Value) -> bool {
    str_field(diag, &["severity", "level"])
        .map(|s| s.eq_ignore_ascii_case("error"))
        .unwrap_or(false)
}

fn format_severity(diag: &Value) -> &'static str {
    match str_field(diag, &["severity", "level"]) {
        Some(s) if s.eq_ignore_ascii_case("error") => "[ERROR]",
        Some(s) if s.eq_ignore_ascii_case("warn") || s.eq_ignore_ascii_case("warning") => "[WARN]",
        _ => "[WARN]",
    }
}

fn format_diagnostics(diagnostics: &[Value]) -> String {
    let mut out = String::new();
    for diag in diagnostics {
        let sev = format_severity(diag);
        let agent = str_field(diag, &["agent"]).unwrap_or("-");
        let name = str_field(diag, &["name", "profile"]).unwrap_or("-");
        let code = str_field(diag, &["code"]);
        let message = str_field(diag, &["message"]).unwrap_or("");
        let path = str_field(diag, &["path"]);

        out.push_str(&format!("{sev} {agent}/{name}"));
        if let Some(code) = code {
            out.push_str(&format!(" ({code})"));
        }
        out.push_str(&format!(": {message}"));
        if let Some(path) = path {
            out.push_str(&format!(" ({path})"));
        }
        out.push('\n');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    use spaces_rpc::DaemonEndpoint;
    use spaces_types::rpc::rpc_methods;
    use spaces_types::{
        BootId, PROTOCOL_VERSION, RpcAuthResult, RpcFrame, RpcRequest, RpcResponse, Seq,
        TimestampMs,
    };
    use std::fs;
    use std::path::PathBuf;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixListener;

    #[derive(Debug, Parser)]
    struct TestCli {
        #[command(subcommand)]
        cmd: TestRoot,
    }

    #[derive(Debug, Subcommand)]
    enum TestRoot {
        #[command(alias = "profiles")]
        Profile(ProfileArgs),
    }

    type RpcCallLog = Vec<(String, Option<Value>)>;
    type MockServer = (PathBuf, DaemonEndpoint, tokio::task::JoinHandle<RpcCallLog>);

    fn spawn_mock_server<F>(expected_connections: usize, handler: F) -> MockServer
    where
        F: Fn(&str, Option<&Value>) -> Value + Send + Sync + 'static,
    {
        let dir = crate::commands::test_temp_dir("profile");
        let sock = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock).unwrap();

        let ep = DaemonEndpoint {
            version: PROTOCOL_VERSION,
            protocol: "ndjson-rpc-2.0".into(),
            pid: std::process::id(),
            uid: 1000,
            socket: sock.to_string_lossy().into_owned(),
            token: "tok".into(),
            boot_id: BootId("boot_p".into()),
            started_ms: TimestampMs(1_700_000_000_000),
        };

        let server = tokio::spawn(async move {
            let mut calls = Vec::new();
            for _ in 0..expected_connections {
                let (stream, _) = listener.accept().await.unwrap();
                let (r, mut w) = stream.into_split();
                let mut lines = BufReader::new(r).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let Ok(RpcFrame::Request(RpcRequest {
                        id, method, params, ..
                    })) = serde_json::from_str::<RpcFrame>(&line)
                    else {
                        continue;
                    };
                    let result = if method == rpc_methods::AUTH {
                        serde_json::to_value(RpcAuthResult {
                            ok: true,
                            protocol_version: PROTOCOL_VERSION,
                            boot_id: BootId("boot_p".into()),
                            client_id: "cli-p".into(),
                            current_seq: Seq(1),
                        })
                        .unwrap()
                    } else {
                        calls.push((method.clone(), params.clone()));
                        handler(&method, params.as_ref())
                    };
                    let mut raw = serde_json::to_string(&RpcResponse::ok(id, result)).unwrap();
                    raw.push('\n');
                    w.write_all(raw.as_bytes()).await.unwrap();
                }
            }
            calls
        });

        (dir, ep, server)
    }

    #[test]
    fn parses_profile_cli_variants_and_rejects_conflicting_router_flags() {
        let parsed = TestCli::try_parse_from([
            "spaces",
            "profiles",
            "upsert",
            "claude",
            "work",
            "--display-name",
            "Work",
            "--kind",
            "subscription",
            "--isolation",
            "isolated",
            "--no-router",
            "--disabled",
            "--binary",
            "/usr/local/bin/claude",
            "--env",
            "FOO=bar",
            "--env",
            "BAZ=a=b",
        ])
        .expect("parse profile upsert");
        match parsed.cmd {
            TestRoot::Profile(ProfileArgs {
                subcommand:
                    ProfileCommand::Create {
                        agent,
                        name,
                        display_name,
                        kind,
                        isolation,
                        router,
                        no_router,
                        disabled,
                        binary,
                        env,
                    },
            }) => {
                assert_eq!(agent, "claude");
                assert_eq!(name, "work");
                assert_eq!(display_name.as_deref(), Some("Work"));
                assert_eq!(kind.as_deref(), Some("subscription"));
                assert_eq!(isolation.as_deref(), Some("isolated"));
                assert!(!router);
                assert!(no_router);
                assert!(disabled);
                assert_eq!(binary.as_deref(), Some("/usr/local/bin/claude"));
                assert_eq!(env, vec!["FOO=bar", "BAZ=a=b"]);
            }
            other => panic!("unexpected parsed command: {other:?}"),
        }

        assert!(
            TestCli::try_parse_from([
                "spaces",
                "profile",
                "create",
                "claude",
                "work",
                "--router",
                "--no-router",
            ])
            .is_err()
        );
        assert!(
            TestCli::try_parse_from([
                "spaces", "profile", "create", "claude", "work", "--kind", "invalid",
            ])
            .is_err()
        );
        assert!(
            TestCli::try_parse_from([
                "spaces",
                "profile",
                "create",
                "claude",
                "work",
                "--isolation",
                "invalid",
            ])
            .is_err()
        );
        assert!(
            TestCli::try_parse_from([
                "spaces",
                "profile",
                "remove",
                "claude",
                "work",
                "--purge-home"
            ])
            .is_ok()
        );
        assert!(TestCli::try_parse_from(["spaces", "profile", "delete", "claude", "work"]).is_ok());
        assert!(TestCli::try_parse_from(["spaces", "profile", "ls"]).is_ok());
        assert!(TestCli::try_parse_from(["spaces", "profile", "get", "claude", "work"]).is_ok());
    }

    #[tokio::test]
    async fn profile_list_formats_table_and_empty_state() {
        let (dir, ep, server) = spawn_mock_server(2, |method, params| {
            assert_eq!(method, "profile.list");
            let p = params.unwrap();
            if p.get("agent").and_then(Value::as_str) == Some("claude") {
                serde_json::json!({
                    "profiles": [
                        {
                            "agent": "claude",
                            "name": "work",
                            "kind": "subscription",
                            "isolation_mode": "isolated",
                            "enabled": true,
                            "router": false,
                            "display_name": "Work Claude"
                        }
                    ]
                })
            } else {
                serde_json::json!({ "profiles": [] })
            }
        });

        let (table_out, err1) = execute(
            &RpcClient::connect_cli(&ep).await.unwrap(),
            ProfileArgs {
                subcommand: ProfileCommand::List {
                    agent: Some("claude".into()),
                    all: true,
                    include_default: true,
                },
            },
            false,
        )
        .await
        .unwrap();
        assert!(err1.is_none());
        assert!(table_out.contains("AGENT"));
        assert!(table_out.contains("ISOLATION"));
        assert!(table_out.contains("claude"));
        assert!(table_out.contains("work"));
        assert!(table_out.contains("subscription"));
        assert!(table_out.contains("isolated"));
        assert!(table_out.contains("Work Claude"));

        let (empty_out, err2) = execute(
            &RpcClient::connect_cli(&ep).await.unwrap(),
            ProfileArgs {
                subcommand: ProfileCommand::List {
                    agent: None,
                    all: false,
                    include_default: false,
                },
            },
            false,
        )
        .await
        .unwrap();
        assert!(err2.is_none());
        assert_eq!(empty_out, "no profiles configured\n");

        let calls = server.await.unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(
            calls[0].1.as_ref().unwrap(),
            &serde_json::json!({
                "agent": "claude",
                "include_disabled": true,
                "include_default": true,
            })
        );
        assert_eq!(
            calls[1].1.as_ref().unwrap(),
            &serde_json::json!({
                "include_disabled": false,
                "include_default": false,
            })
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn profile_show_prints_detail_and_errors_when_missing() {
        let (dir, ep, server) = spawn_mock_server(2, |method, params| {
            assert_eq!(method, "profile.get");
            let name = params.unwrap()["name"].as_str().unwrap();
            if name == "work" {
                serde_json::json!({
                    "profile": {
                        "agent": "claude",
                        "name": "work",
                        "display_name": "Work",
                        "enabled": true,
                        "kind": "api_key",
                        "isolation_mode": "auth_overlay",
                        "router": false,
                        "overlay": true,
                        "binary_path": "/opt/claude",
                        "home_path": "/home/u/.spaces/profiles/claude/work/home",
                        "shadow_home_path": "/home/u/.spaces/profiles/claude/work/home",
                        "env": {
                            "ANTHROPIC_API_KEY": "sk-secret",
                            "CUSTOM_FLAG": "1"
                        },
                        "prepend_args": ["--model", "sonnet"]
                    }
                })
            } else {
                serde_json::json!({ "profile": null })
            }
        });

        let (out, err) = execute(
            &RpcClient::connect_cli(&ep).await.unwrap(),
            ProfileArgs {
                subcommand: ProfileCommand::Show {
                    agent: "claude".into(),
                    name: "work".into(),
                },
            },
            false,
        )
        .await
        .unwrap();
        assert!(err.is_none());
        assert!(out.contains("agent:            claude"));
        assert!(out.contains("name:             work"));
        assert!(out.contains("display_name:     Work"));
        assert!(out.contains("kind:             api_key"));
        assert!(out.contains("isolation_mode:   auth_overlay"));
        assert!(out.contains("overlay:          true"));
        assert!(out.contains("binary_path:      /opt/claude"));
        assert!(out.contains("env_keys:         ANTHROPIC_API_KEY, CUSTOM_FLAG"));
        assert!(!out.contains("sk-secret"));
        assert!(out.contains("prepend_args:     --model sonnet"));

        let missing = execute(
            &RpcClient::connect_cli(&ep).await.unwrap(),
            ProfileArgs {
                subcommand: ProfileCommand::Show {
                    agent: "claude".into(),
                    name: "ghost".into(),
                },
            },
            false,
        )
        .await
        .unwrap_err();
        assert!(
            missing
                .to_string()
                .contains("profile not found: claude/ghost")
        );

        let calls = server.await.unwrap();
        assert_eq!(calls.len(), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn profile_create_parses_env_and_rejects_missing_equals() {
        let (dir, ep, server) = spawn_mock_server(2, |method, _| {
            assert_eq!(method, "profile.upsert");
            serde_json::json!({ "ok": true })
        });

        let bad_env = execute(
            &RpcClient::connect_cli(&ep).await.unwrap(),
            ProfileArgs {
                subcommand: ProfileCommand::Create {
                    agent: "codex".into(),
                    name: "bad".into(),
                    display_name: None,
                    kind: None,
                    isolation: None,
                    router: false,
                    no_router: false,
                    disabled: false,
                    binary: None,
                    env: vec!["MISSING_EQUALS".into()],
                },
            },
            false,
        )
        .await
        .unwrap_err();
        assert!(bad_env.to_string().contains("expected KEY=VALUE"));

        let (out, err) = execute(
            &RpcClient::connect_cli(&ep).await.unwrap(),
            ProfileArgs {
                subcommand: ProfileCommand::Create {
                    agent: "codex".into(),
                    name: "work".into(),
                    display_name: Some("Work Codex".into()),
                    kind: Some("router".into()),
                    isolation: Some("credential_only".into()),
                    router: true,
                    no_router: false,
                    disabled: true,
                    binary: Some("/usr/bin/codex".into()),
                    env: vec!["KEY_A=1".into(), "KEY_B=x=y".into()],
                },
            },
            false,
        )
        .await
        .unwrap();
        assert!(err.is_none());
        assert_eq!(out, "saved profile codex/work\n");

        let calls = server.await.unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0].1.as_ref().unwrap(),
            &serde_json::json!({
                "agent": "codex",
                "name": "work",
                "display_name": "Work Codex",
                "kind": "router",
                "isolation_mode": "credential_only",
                "router": true,
                "enabled": false,
                "binary_path": "/usr/bin/codex",
                "env": {
                    "KEY_A": "1",
                    "KEY_B": "x=y"
                }
            })
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn profile_rm_sends_purge_home_and_formats_result() {
        let (dir, ep, server) = spawn_mock_server(2, |method, params| {
            assert_eq!(method, "profile.remove");
            let name = params.unwrap()["name"].as_str().unwrap();
            serde_json::json!({ "removed": name == "work" })
        });

        let (out1, _) = execute(
            &RpcClient::connect_cli(&ep).await.unwrap(),
            ProfileArgs {
                subcommand: ProfileCommand::Rm {
                    agent: "claude".into(),
                    name: "work".into(),
                    purge_home: true,
                },
            },
            false,
        )
        .await
        .unwrap();
        assert_eq!(out1, "removed claude/work\n");

        let (out2, _) = execute(
            &RpcClient::connect_cli(&ep).await.unwrap(),
            ProfileArgs {
                subcommand: ProfileCommand::Rm {
                    agent: "claude".into(),
                    name: "missing".into(),
                    purge_home: false,
                },
            },
            false,
        )
        .await
        .unwrap();
        assert_eq!(out2, "profile not found: claude/missing\n");

        let calls = server.await.unwrap();
        assert_eq!(
            calls[0].1.as_ref().unwrap(),
            &serde_json::json!({
                "agent": "claude",
                "name": "work",
                "purge_home": true
            })
        );
        assert_eq!(
            calls[1].1.as_ref().unwrap(),
            &serde_json::json!({
                "agent": "claude",
                "name": "missing",
                "purge_home": false
            })
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn profile_doctor_handles_ok_true_and_ok_false() {
        let (dir, ep, server) = spawn_mock_server(3, |method, params| {
            assert_eq!(method, "profile.doctor");
            let p = params.unwrap();
            if p.get("name").and_then(Value::as_str) == Some("broken") {
                serde_json::json!({
                    "ok": false,
                    "diagnostics": [
                        {
                            "severity": "error",
                            "agent": "claude",
                            "name": "broken",
                            "code": "missing_binary",
                            "message": "binary not found",
                            "path": "/missing/claude"
                        },
                        {
                            "severity": "warn",
                            "agent": "claude",
                            "name": "broken",
                            "code": "empty_shadow",
                            "message": "shadow home not initialized",
                            "path": "/tmp/shadow"
                        }
                    ]
                })
            } else {
                serde_json::json!({
                    "ok": true,
                    "diagnostics": []
                })
            }
        });

        // ok: true
        run(
            RpcClient::connect_cli(&ep).await.unwrap(),
            ProfileArgs {
                subcommand: ProfileCommand::Doctor {
                    agent: None,
                    name: None,
                },
            },
            false,
        )
        .await
        .expect("doctor ok=true should succeed");

        // ok: false in human mode -> formatted diagnostics + Err
        let (diag_out, diag_err) = execute(
            &RpcClient::connect_cli(&ep).await.unwrap(),
            ProfileArgs {
                subcommand: ProfileCommand::Doctor {
                    agent: Some("claude".into()),
                    name: Some("broken".into()),
                },
            },
            false,
        )
        .await
        .unwrap();
        assert!(diag_err.is_some());
        assert!(diag_out.contains(
            "[ERROR] claude/broken (missing_binary): binary not found (/missing/claude)"
        ));
        assert!(diag_out.contains(
            "[WARN] claude/broken (empty_shadow): shadow home not initialized (/tmp/shadow)"
        ));

        // ok: false via run() -> returns Err for non-zero CLI exit
        let run_err = run(
            RpcClient::connect_cli(&ep).await.unwrap(),
            ProfileArgs {
                subcommand: ProfileCommand::Doctor {
                    agent: Some("claude".into()),
                    name: Some("broken".into()),
                },
            },
            true,
        )
        .await
        .unwrap_err();
        assert!(run_err.to_string().contains("doctor"));

        let calls = server.await.unwrap();
        assert_eq!(calls.len(), 3);
        let _ = fs::remove_dir_all(&dir);
    }
}
