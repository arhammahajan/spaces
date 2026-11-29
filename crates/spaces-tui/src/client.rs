use std::sync::Arc;

use anyhow::Result;
use serde::Serialize;
use serde::de::DeserializeOwned;
use spaces_rpc::RpcClient;
use spaces_types::conversations::ConversationTitleQuery;
use spaces_types::rpc::{
    BackendConversationsReindexParams, BackendConversationsReindexResult,
    BackendConversationsTitlesParams, BackendConversationsTitlesResult, rpc_methods,
};
use spaces_types::{
    BackendConversationsListParams, BackendConversationsListResult,
    BackendConversationsSearchParams, BackendConversationsSearchResult, BackendExecParams,
    BackendExecResult, BackendExitedListResult, BackendHarnessesListResult,
    BackendHookDetailParams, BackendHookDetailResult, BackendOutcomesListResult,
    BackendSharedListParams, BackendSharedListResult, BackendSpacesListResult,
    BackendTelemetryGetParams, BackendTelemetryGetResult, BackendUsageGetParams,
    BackendUsageGetResult, BackendUsageLimitsGetParams, BackendUsageLimitsGetResult, BackendVerb,
    BackendVerbResult, BackendWorktreesListResult, ConversationSearchRequest, EventEnvelope,
    EventPushNotification, EventSubscribeParams, EventSubscribeResult, EventSubscriptionFilter,
    WorktreeContextParams, WorktreeContextResult, WorktreeInspectSafetyParams,
    WorktreeInspectSafetyResult, WorktreeListParams, WorktreeNameSuggestion, WorktreeNamingInput,
    WorktreeSuggestParams,
};
use tokio::sync::{Mutex, mpsc};

pub use spaces_rpc::DaemonEndpoint;

/// Async UDS NDJSON-RPC 2.0 client for `crates/spaces-tui` (`RpcClientKind::Tui`).
#[derive(Clone)]
pub struct TuiRpcClient {
    rpc: RpcClient,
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
        let rpc = RpcClient::connect_tui(endpoint).await?;
        let (event_tx, event_rx) = mpsc::unbounded_channel::<EventEnvelope>();

        if let Some(mut notif_rx) = rpc.take_notifications() {
            tokio::spawn(async move {
                while let Some(notif) = notif_rx.recv().await {
                    if notif.method == rpc_methods::EVENT_PUSH
                        && let Some(params) = notif.params
                        && let Ok(push) = serde_json::from_value::<EventPushNotification>(params)
                        && event_tx.send(push.event).is_err()
                    {
                        break;
                    }
                }
            });
        }

        Ok(Self {
            rpc,
            event_rx: Arc::new(Mutex::new(Some(event_rx))),
        })
    }

    pub async fn take_event_receiver(&self) -> Option<mpsc::UnboundedReceiver<EventEnvelope>> {
        self.event_rx.lock().await.take()
    }

    pub async fn call<P: Serialize, R: DeserializeOwned>(
        &self,
        method: &str,
        params: P,
    ) -> Result<R> {
        self.rpc.call(method, params).await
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
