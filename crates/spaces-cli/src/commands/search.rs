use anyhow::{Context, Result, bail};
use clap::{Args, ValueEnum};
use serde::Serialize;
use spaces_types::rpc::{
    BackendConversationsReindexParams, BackendConversationsReindexResult,
    BackendConversationsSearchParams, BackendConversationsSearchResult, rpc_methods,
};
use spaces_types::{ConversationSearchHit, ConversationSearchRequest};

use spaces_rpc::RpcClient;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, ValueEnum)]
pub enum SearchScopeArg {
    #[default]
    All,
    User,
    Titles,
}

impl SearchScopeArg {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::User => "user",
            Self::Titles => "titles",
        }
    }
}

#[derive(Debug, Clone, Args)]
pub struct SearchArgs {
    /// Full-text query string to search across coding-agent conversations
    pub query: Option<String>,

    /// Filter results to a single coding agent (e.g., claude, codex, gemini)
    #[arg(long)]
    pub agent: Option<String>,

    /// Search scope (all messages, user messages only, or titles only)
    #[arg(long, value_enum, default_value_t = SearchScopeArg::All)]
    pub scope: SearchScopeArg,

    /// Filter results to conversations under a working directory path
    #[arg(long, value_name = "PATH")]
    pub cwd: Option<String>,

    /// Maximum number of search hits to return
    #[arg(long, default_value_t = 25)]
    pub limit: u32,

    /// Include archived conversations in search results
    #[arg(long)]
    pub include_archived: bool,

    /// Refresh the conversation FTS index before searching (or standalone if no QUERY)
    #[arg(long)]
    pub reindex: bool,

    /// Force a full rebuild of the conversation FTS index before searching
    #[arg(long)]
    pub force_reindex: bool,
}

#[derive(Serialize)]
struct SearchWithReindexJson {
    reindex: BackendConversationsReindexResult,
    hits: Vec<ConversationSearchHit>,
}

/// Runs `spaces search` against the connected `spacesd` daemon and prints the formatted output.
pub async fn run(client: RpcClient, args: SearchArgs, json: bool) -> Result<()> {
    let output = execute(&client, &args, json).await?;
    print!("{output}");
    Ok(())
}

/// Executes the RPC calls for `spaces search` and returns the formatted output string.
pub async fn execute(client: &RpcClient, args: &SearchArgs, json: bool) -> Result<String> {
    let do_reindex = args.reindex || args.force_reindex;
    let query = args
        .query
        .as_deref()
        .map(str::trim)
        .filter(|q| !q.is_empty());

    if !do_reindex && query.is_none() {
        bail!("provide a search QUERY or pass --reindex / --force-reindex");
    }

    let reindex_res = if do_reindex {
        let res: BackendConversationsReindexResult = client
            .call(
                rpc_methods::BACKEND_CONVERSATIONS_REINDEX,
                BackendConversationsReindexParams {
                    force: args.force_reindex,
                },
            )
            .await
            .context("backend.conversations.reindex RPC failed")?;
        Some(res)
    } else {
        None
    };

    let Some(query) = query else {
        let reindex = reindex_res.expect("reindex result present when query is absent");
        if json {
            let mut out = serde_json::to_string_pretty(&reindex)?;
            out.push('\n');
            return Ok(out);
        }
        return Ok(format!("{}\n", format_reindex_summary(&reindex)));
    };

    let request = ConversationSearchRequest {
        query: query.to_owned(),
        agent: args.agent.clone().unwrap_or_default(),
        cwd: args.cwd.clone().unwrap_or_default(),
        scope: args.scope.as_str().to_owned(),
        include_archived: args.include_archived,
        limit: args.limit,
    };

    let search_res: BackendConversationsSearchResult = client
        .call(
            rpc_methods::BACKEND_CONVERSATIONS_SEARCH,
            BackendConversationsSearchParams { request },
        )
        .await
        .context("backend.conversations.search RPC failed")?;

    if json {
        let mut out = match reindex_res {
            Some(reindex) => serde_json::to_string_pretty(&SearchWithReindexJson {
                reindex,
                hits: search_res.hits,
            })?,
            None => serde_json::to_string_pretty(&search_res)?,
        };
        out.push('\n');
        return Ok(out);
    }

    let mut out = String::new();
    if let Some(reindex) = &reindex_res {
        out.push_str(&format_reindex_summary(reindex));
        out.push('\n');
    }

    if search_res.hits.is_empty() {
        out.push_str(&format!(
            "No matching conversations found for \"{query}\".\n"
        ));
        return Ok(out);
    }

    out.push_str(&format_hits(&search_res.hits));
    Ok(out)
}

fn format_reindex_summary(res: &BackendConversationsReindexResult) -> String {
    format!(
        "Reindexed conversations: {} indexed, {} skipped, {} removed, {} messages ({} pending)",
        res.indexed_sources,
        res.skipped_sources,
        res.removed_sources,
        res.indexed_messages,
        res.pending_sources,
    )
}

fn format_hits(hits: &[ConversationSearchHit]) -> String {
    let mut out = String::new();
    for (idx, hit) in hits.iter().enumerate() {
        let conv = &hit.conversation;
        let agent = if !conv.agent.trim().is_empty() {
            conv.agent.trim()
        } else if !conv.app.trim().is_empty() {
            conv.app.trim()
        } else {
            "agent"
        };
        let title = if !conv.title.trim().is_empty() {
            conv.title.trim()
        } else {
            conv.resume_session_id()
        };
        let match_label = match (hit.match_kind.trim(), hit.match_role.trim()) {
            ("", "") => "match".to_owned(),
            (kind, "") => kind.to_owned(),
            ("", role) => role.to_owned(),
            (kind, role) => format!("{kind}/{role}"),
        };

        out.push_str(&format!(
            "{}. [{}] {}  ({}, score {:.2})\n",
            idx + 1,
            agent,
            title,
            match_label,
            hit.score,
        ));
        if !conv.cwd.trim().is_empty() {
            out.push_str(&format!("   cwd: {}\n", conv.cwd.trim()));
        }
        let snippet = hit.snippet.trim();
        if !snippet.is_empty() {
            let single_line = snippet.split_whitespace().collect::<Vec<_>>().join(" ");
            out.push_str(&format!("   {single_line}\n"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use serde_json::json;
    use spaces_types::rpc_core::{RpcAuthParams, RpcAuthResult, RpcRequest, RpcResponse};
    use spaces_types::{BootId, ConversationEntry, PROTOCOL_VERSION, Seq, TimestampMs};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixListener;

    use super::*;
    use spaces_rpc::DaemonEndpoint;

    fn temp_socket_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "spaces-cli-search-{prefix}-{}",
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
        assert_eq!(auth_req.method, rpc_methods::AUTH);
        let auth_params: RpcAuthParams =
            serde_json::from_value(auth_req.params.expect("auth params")).expect("decode auth");
        let auth_resp = RpcResponse::ok(
            auth_req.id,
            serde_json::to_value(RpcAuthResult {
                ok: true,
                protocol_version: PROTOCOL_VERSION,
                boot_id: BootId::from("boot_search"),
                client_id: auth_params.client_id.unwrap_or_else(|| "cli-1".to_owned()),
                current_seq: Seq(1),
            })
            .unwrap(),
        );
        write_frame(writer, &auth_resp).await;
    }

    #[tokio::test]
    async fn reindex_only_calls_reindex_rpc_and_formats_summary() {
        let dir = temp_socket_dir("reindex");
        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind mock socket");

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let (read_half, mut write_half) = stream.into_split();
            let mut reader = BufReader::new(read_half);
            handle_auth(&mut reader, &mut write_half).await;

            let mut line = String::new();
            reader.read_line(&mut line).await.expect("read reindex");
            let req: RpcRequest = serde_json::from_str(line.trim()).expect("parse reindex");
            assert_eq!(req.method, rpc_methods::BACKEND_CONVERSATIONS_REINDEX);
            let params: BackendConversationsReindexParams =
                serde_json::from_value(req.params.expect("params")).expect("decode params");
            assert!(params.force);

            let resp = RpcResponse::ok(
                req.id,
                serde_json::to_value(BackendConversationsReindexResult {
                    indexed_sources: 4,
                    skipped_sources: 2,
                    removed_sources: 1,
                    indexed_messages: 120,
                    pending_sources: 0,
                })
                .unwrap(),
            );
            write_frame(&mut write_half, &resp).await;
        });

        let endpoint = DaemonEndpoint {
            version: PROTOCOL_VERSION,
            protocol: "ndjson-rpc/uds".to_owned(),
            pid: 1,
            uid: 1000,
            socket: sock_path.to_string_lossy().into_owned(),
            token: "tok".to_owned(),
            boot_id: BootId::from("boot_search"),
            started_ms: TimestampMs(1),
        };
        let client = RpcClient::connect_cli(&endpoint).await.expect("connect");

        let args = SearchArgs {
            query: None,
            agent: None,
            scope: SearchScopeArg::All,
            cwd: None,
            limit: 25,
            include_archived: false,
            reindex: false,
            force_reindex: true,
        };
        let out = execute(&client, &args, false).await.expect("execute");
        assert!(out.contains("4 indexed"));
        assert!(out.contains("120 messages"));

        server.await.expect("server");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn search_sends_all_filters_and_formats_hits_and_json() {
        let dir = temp_socket_dir("query");
        let sock_path = dir.join("daemon.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind mock socket");

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let (read_half, mut write_half) = stream.into_split();
            let mut reader = BufReader::new(read_half);
            handle_auth(&mut reader, &mut write_half).await;

            for _ in 0..2 {
                let mut line = String::new();
                reader.read_line(&mut line).await.expect("read search");
                let req: RpcRequest = serde_json::from_str(line.trim()).expect("parse search");
                assert_eq!(req.method, rpc_methods::BACKEND_CONVERSATIONS_SEARCH);
                let params: BackendConversationsSearchParams =
                    serde_json::from_value(req.params.expect("params")).expect("decode params");
                assert_eq!(params.request.query, "worktree");
                assert_eq!(params.request.agent, "claude");
                assert_eq!(params.request.scope, "user");
                assert_eq!(params.request.cwd, "/repo");
                assert_eq!(params.request.limit, 10);
                assert!(params.request.include_archived);

                let result = BackendConversationsSearchResult {
                    hits: vec![ConversationSearchHit {
                        conversation: ConversationEntry {
                            agent: "claude".into(),
                            id: "conv-42".into(),
                            title: "Fix worktree prune".into(),
                            cwd: "/repo".into(),
                            ..Default::default()
                        },
                        match_kind: "message".into(),
                        match_role: "user".into(),
                        snippet: "prune merged worktree branches".into(),
                        score: 9.25,
                        ..Default::default()
                    }],
                };
                let resp = RpcResponse::ok(req.id, serde_json::to_value(result).unwrap());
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
            boot_id: BootId::from("boot_search"),
            started_ms: TimestampMs(1),
        };
        let client = RpcClient::connect_cli(&endpoint).await.expect("connect");

        let args = SearchArgs {
            query: Some("worktree".into()),
            agent: Some("claude".into()),
            scope: SearchScopeArg::User,
            cwd: Some("/repo".into()),
            limit: 10,
            include_archived: true,
            reindex: false,
            force_reindex: false,
        };

        let text = execute(&client, &args, false).await.expect("text search");
        assert!(text.contains("[claude] Fix worktree prune"));
        assert!(text.contains("message/user"));
        assert!(text.contains("score 9.25"));
        assert!(text.contains("cwd: /repo"));
        assert!(text.contains("prune merged worktree branches"));

        let raw_json = execute(&client, &args, true).await.expect("json search");
        let parsed: serde_json::Value = serde_json::from_str(&raw_json).expect("valid json");
        assert_eq!(parsed["hits"][0]["conversation"]["id"], json!("conv-42"));

        server.await.expect("server");
        std::fs::remove_dir_all(&dir).ok();
    }
}
