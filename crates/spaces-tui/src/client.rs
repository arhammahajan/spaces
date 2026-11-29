use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};

use anyhow::{Context, Result, anyhow};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use spaces_types::conversations::ConversationTitleQuery;
use spaces_types::rpc::{
    BackendConversationsReindexParams, BackendConversationsReindexResult,
    BackendConversationsTitlesParams, BackendConversationsTitlesResult, rpc_methods,
};
use spaces_types::rpc_core::{
    RpcAuthParams, RpcAuthResult, RpcClientKind, RpcFrame, RpcId, RpcRequest, RpcResponse,
};
use spaces_types::{
    BackendConversationsListParams, BackendConversationsListResult,
    BackendConversationsSearchParams, BackendConversationsSearchResult, BackendExecParams,
    BackendExecResult, BackendExitedListResult, BackendHarnessesListResult,
    BackendHookDetailParams, BackendHookDetailResult, BackendOutcomesListResult,
    BackendSharedListParams, BackendSharedListResult, BackendSpacesListResult,
    BackendTelemetryGetParams, BackendTelemetryGetResult, BackendUsageGetParams,
    BackendUsageGetResult, BackendUsageLimitsGetParams, BackendUsageLimitsGetResult, BackendVerb,
    BackendVerbResult, BackendWorktreesListResult, BootId, ConversationSearchRequest,
    EventEnvelope, EventPushNotification, EventSubscribeParams, EventSubscribeResult,
    EventSubscriptionFilter, PROTOCOL_VERSION, SPACES_CONFIG_DIR_NAME, TimestampMs,
    WorktreeContextParams, WorktreeContextResult, WorktreeInspectSafetyParams,
    WorktreeInspectSafetyResult, WorktreeListParams, WorktreeNameSuggestion, WorktreeNamingInput,
    WorktreeSuggestParams,
};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::sync::{Mutex, mpsc, oneshot};

#[derive(Debug, Clone, Deserialize)]
pub struct DaemonEndpoint {
    pub version: u32,
    pub protocol: String,
    pub pid: u32,
    pub uid: u32,
    pub socket: String,
    pub token: String,
    pub boot_id: BootId,
    pub started_ms: TimestampMs,
}

impl DaemonEndpoint {
    pub fn load_default() -> Result<Self> {
        Self::load_from_dir(None)
    }

    pub fn load_from_dir(spaces_dir: Option<&std::path::Path>) -> Result<Self> {
        let base = match spaces_dir {
            Some(dir) => dir.to_path_buf(),
            None => std::env::var("SPACES_DIR")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| {
                    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_owned());
                    PathBuf::from(home).join(SPACES_CONFIG_DIR_NAME)
                }),
        };
        let path = base.join("daemon.endpoint.json");
        let raw = std::fs::read_to_string(&path)
            .with_context(|| format!("failed to read {}", path.display()))?;
        serde_json::from_str(&raw).with_context(|| format!("failed to parse {}", path.display()))
    }
}

/// Async UDS NDJSON-RPC 2.0 client for `crates/spaces-tui` (`RpcClientKind::Tui`).
#[derive(Clone)]
pub struct TuiRpcClient {
    write_tx: mpsc::UnboundedSender<String>,
    pending: Arc<Mutex<HashMap<i64, oneshot::Sender<RpcResponse>>>>,
    next_id: Arc<AtomicI64>,
    event_rx: Arc<Mutex<Option<mpsc::UnboundedReceiver<EventEnvelope>>>>,
}

impl TuiRpcClient {
    pub async fn connect_default() -> Result<Self> {
        let ep = DaemonEndpoint::load_default()?;
        Self::connect(&ep).await
    }

    pub async fn connect_dir(spaces_dir: Option<&std::path::Path>) -> Result<Self> {
        let ep = DaemonEndpoint::load_from_dir(spaces_dir)?;
        Self::connect(&ep).await
    }

    pub async fn connect(endpoint: &DaemonEndpoint) -> Result<Self> {
        let stream = UnixStream::connect(&endpoint.socket)
            .await
            .with_context(|| format!("failed to connect to spacesd at {}", endpoint.socket))?;
        let (read_half, mut write_half) = stream.into_split();

        let (write_tx, mut write_rx) = mpsc::unbounded_channel::<String>();
        let (event_tx, event_rx) = mpsc::unbounded_channel::<EventEnvelope>();
        let pending: Arc<Mutex<HashMap<i64, oneshot::Sender<RpcResponse>>>> =
            Arc::new(Mutex::new(HashMap::new()));

        tokio::spawn(async move {
            while let Some(line) = write_rx.recv().await {
                if write_half.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
            }
        });

        let pending_reader = Arc::clone(&pending);
        tokio::spawn(async move {
            let mut reader = BufReader::new(read_half);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        if let Ok(frame) = serde_json::from_str::<RpcFrame>(trimmed) {
                            match frame {
                                RpcFrame::Response(resp) => {
                                    if let RpcId::Number(id) = resp.id
                                        && let Some(tx) = pending_reader.lock().await.remove(&id)
                                    {
                                        let _ = tx.send(resp);
                                    }
                                }
                                RpcFrame::Notification(notif)
                                    if notif.method == rpc_methods::EVENT_PUSH =>
                                {
                                    if let Some(params) = notif.params
                                        && let Ok(push) =
                                            serde_json::from_value::<EventPushNotification>(params)
                                    {
                                        let _ = event_tx.send(push.event);
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
            pending_reader.lock().await.clear();
        });

        let client = Self {
            write_tx,
            pending,
            next_id: Arc::new(AtomicI64::new(1)),
            event_rx: Arc::new(Mutex::new(Some(event_rx))),
        };

        let _auth: RpcAuthResult = client
            .call(
                rpc_methods::AUTH,
                RpcAuthParams {
                    protocol_version: PROTOCOL_VERSION,
                    client_kind: RpcClientKind::Tui,
                    client_id: Some(format!("tui-{}", uuid::Uuid::new_v4())),
                    token: Some(endpoint.token.clone()),
                    label: Some("spaces-tui".to_owned()),
                },
            )
            .await
            .context("spacesd rpc.auth failed")?;

        Ok(client)
    }

    pub async fn take_event_receiver(&self) -> Option<mpsc::UnboundedReceiver<EventEnvelope>> {
        self.event_rx.lock().await.take()
    }

    pub async fn call<P: Serialize, R: DeserializeOwned>(
        &self,
        method: &str,
        params: P,
    ) -> Result<R> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let val = serde_json::to_value(params)?;
        let req = RpcRequest::new(RpcId::Number(id), method, Some(val));
        let mut raw = serde_json::to_string(&req)?;
        raw.push('\n');

        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);
        self.write_tx
            .send(raw)
            .map_err(|_| anyhow!("spacesd connection closed"))?;

        let resp = rx
            .await
            .map_err(|_| anyhow!("spacesd closed before responding to {method}"))?;
        if let Some(err) = resp.error {
            return Err(anyhow!(
                "RPC {method} error ({}): {}",
                err.code,
                err.message
            ));
        }
        let result = resp.result.unwrap_or(serde_json::Value::Null);
        serde_json::from_value(result)
            .with_context(|| format!("failed to decode response for {method}"))
    }

    pub async fn subscribe_events(&self) -> Result<EventSubscribeResult> {
        self.call(
            rpc_methods::EVENT_SUBSCRIBE,
            EventSubscribeParams {
                filter: EventSubscriptionFilter::default(),
            },
        )
        .await
    }

    pub async fn load_spaces(&self) -> Result<BackendSpacesListResult> {
        self.call(rpc_methods::BACKEND_SPACES_LIST, serde_json::json!({}))
            .await
    }

    pub async fn load_exited(&self) -> Result<BackendExitedListResult> {
        self.call(rpc_methods::BACKEND_EXITED_LIST, serde_json::json!({}))
            .await
    }

    pub async fn load_outcomes(&self) -> Result<BackendOutcomesListResult> {
        self.call(rpc_methods::BACKEND_OUTCOMES_LIST, serde_json::json!({}))
            .await
    }

    pub async fn load_hook_detail(
        &self,
        session: String,
        pane_num: u32,
    ) -> Result<BackendHookDetailResult> {
        self.call(
            rpc_methods::BACKEND_HOOK_DETAIL_GET,
            BackendHookDetailParams { session, pane_num },
        )
        .await
    }

    pub async fn load_harnesses(&self) -> Result<BackendHarnessesListResult> {
        self.call(rpc_methods::BACKEND_HARNESSES_LIST, serde_json::json!({}))
            .await
    }

    pub async fn load_shared(&self, dir: Option<String>) -> Result<BackendSharedListResult> {
        self.call(
            rpc_methods::BACKEND_SHARED_LIST,
            BackendSharedListParams { dir },
        )
        .await
    }

    pub async fn load_conversations(
        &self,
        refresh: bool,
        include_archived: bool,
    ) -> Result<BackendConversationsListResult> {
        self.call(
            rpc_methods::BACKEND_CONVERSATIONS_LIST,
            BackendConversationsListParams {
                refresh,
                include_archived,
            },
        )
        .await
    }

    pub async fn search_conversations(
        &self,
        request: ConversationSearchRequest,
    ) -> Result<BackendConversationsSearchResult> {
        self.call(
            rpc_methods::BACKEND_CONVERSATIONS_SEARCH,
            BackendConversationsSearchParams { request },
        )
        .await
    }

    pub async fn reindex_conversations(
        &self,
        force: bool,
    ) -> Result<BackendConversationsReindexResult> {
        self.call(
            rpc_methods::BACKEND_CONVERSATIONS_REINDEX,
            BackendConversationsReindexParams { force },
        )
        .await
    }

    pub async fn resolve_conversation_titles(
        &self,
        queries: Vec<ConversationTitleQuery>,
    ) -> Result<BackendConversationsTitlesResult> {
        self.call(
            rpc_methods::BACKEND_CONVERSATIONS_TITLES,
            BackendConversationsTitlesParams { queries },
        )
        .await
    }

    pub async fn load_worktrees(&self, dir: Option<String>) -> Result<BackendWorktreesListResult> {
        self.call(rpc_methods::WORKTREE_LIST, WorktreeListParams { dir })
            .await
    }

    pub async fn inspect_worktree_context(&self, dir: String) -> Result<WorktreeContextResult> {
        self.call(rpc_methods::WORKTREE_CONTEXT, WorktreeContextParams { dir })
            .await
    }

    pub async fn suggest_worktree_name(
        &self,
        dir: String,
        naming: WorktreeNamingInput,
    ) -> Result<WorktreeNameSuggestion> {
        #[derive(serde::Deserialize)]
        struct SuggestEnvelope {
            suggestion: WorktreeNameSuggestion,
        }
        let env: SuggestEnvelope = self
            .call(
                rpc_methods::WORKTREE_SUGGEST_NAME,
                WorktreeSuggestParams { dir, naming },
            )
            .await?;
        Ok(env.suggestion)
    }

    pub async fn inspect_worktree_safety(
        &self,
        path: String,
    ) -> Result<WorktreeInspectSafetyResult> {
        self.call(
            rpc_methods::WORKTREE_INSPECT_SAFETY,
            WorktreeInspectSafetyParams { path },
        )
        .await
    }

    pub async fn load_telemetry(&self, force: bool) -> Result<BackendTelemetryGetResult> {
        self.call(
            rpc_methods::BACKEND_TELEMETRY_GET,
            BackendTelemetryGetParams { force },
        )
        .await
    }

    pub async fn load_usage(
        &self,
        force: bool,
        window_days: Option<u32>,
    ) -> Result<BackendUsageGetResult> {
        self.call(
            rpc_methods::BACKEND_USAGE_GET,
            BackendUsageGetParams { force, window_days },
        )
        .await
    }

    pub async fn load_usage_limits(&self, force: bool) -> Result<BackendUsageLimitsGetResult> {
        self.call(
            rpc_methods::BACKEND_USAGE_LIMITS_GET,
            BackendUsageLimitsGetParams { force },
        )
        .await
    }

    pub async fn exec_verb(&self, verb: BackendVerb) -> Result<BackendVerbResult> {
        let res: BackendExecResult = self
            .call(rpc_methods::BACKEND_EXEC, BackendExecParams { verb })
            .await?;
        Ok(res.result)
    }
}
