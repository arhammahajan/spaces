use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

use ratatui::Terminal;
use ratatui::backend::TestBackend;
use spaces_tui::app::AppMessage;
use spaces_tui::client::TuiRpcClient;
use spaces_tui::{App, InitialView, LaunchOptions};
use spaces_types::rpc::rpc_methods;
use spaces_types::{
    BackendConversationsListResult, BackendExitedListResult, BackendHarnessesListResult,
    BackendOutcomesListResult, BackendSharedListResult, BackendSpacesListResult,
    BackendTelemetryGetResult, BackendUsageGetResult, BackendUsageLimitsGetResult, BootId,
    ConversationEntry, ConversationSnapshot, EventCursor, EventSubscribeResult, ExitedSpace,
    HarnessEntry, LimitsSnapshot, OutcomeEntry, PROTOCOL_VERSION, RpcAuthResult, RpcFrame,
    RpcRequest, RpcResponse, Seq, SharedSnapshot, Space, TelemetrySnapshot, UsageReport,
};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;

#[tokio::test]
async fn tui_rpc_client_hydrates_all_views_and_renders_cleanly() {
    let uniq = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos()
        % 1_000_000_000;
    let dir = std::path::PathBuf::from(format!("/tmp/sp-rpc-{}-{uniq}", std::process::id()));
    fs::create_dir_all(&dir).expect("create temp spaces dir");

    let sock_path = dir.join("daemon.sock");
    let token = "test-secret-token";
    let endpoint_json = serde_json::json!({
        "version": PROTOCOL_VERSION,
        "protocol": spaces_rpc::EXPECTED_PROTOCOL,
        "pid": std::process::id(),
        "uid": 1000,
        "socket": sock_path.to_string_lossy(),
        "token": token,
        "boot_id": "boot_test_1",
        "started_ms": 1_700_000_000_000i64,
    });
    fs::write(
        dir.join("daemon.endpoint.json"),
        serde_json::to_string(&endpoint_json).expect("serialize endpoint"),
    )
    .expect("write daemon.endpoint.json");

    let listener = UnixListener::bind(&sock_path).expect("bind mock spacesd uds");

    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.expect("accept");
        let (reader, mut writer) = stream.into_split();
        let mut lines = BufReader::new(reader).lines();

        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(RpcFrame::Request(RpcRequest { id, method, .. })) =
                serde_json::from_str::<RpcFrame>(&line)
            else {
                continue;
            };

            let result = match method.as_str() {
                rpc_methods::AUTH => serde_json::to_value(RpcAuthResult {
                    ok: true,
                    protocol_version: PROTOCOL_VERSION,
                    boot_id: BootId("boot_test_1".into()),
                    client_id: "tui-test-1".into(),
                    current_seq: Seq(1),
                })
                .unwrap(),
                rpc_methods::EVENT_SUBSCRIBE => serde_json::to_value(EventSubscribeResult {
                    subscription_id: "sub_1".into(),
                    cursor: EventCursor {
                        boot_id: BootId("boot_test_1".into()),
                        seq: Seq(1),
                    },
                })
                .unwrap(),
                rpc_methods::BACKEND_SPACES_LIST => serde_json::to_value(BackendSpacesListResult {
                    spaces: vec![Space {
                        name: "spaces-dev".into(),
                        id: "$1".into(),
                        is_current: true,
                        cwd: "/repo/spaces".into(),
                        ..Default::default()
                    }],
                })
                .unwrap(),
                rpc_methods::BACKEND_EXITED_LIST => serde_json::to_value(BackendExitedListResult {
                    exited: vec![ExitedSpace {
                        name: "archived-space".into(),
                        cwd: "/repo/old".into(),
                        window_count: 2,
                        pane_count: 3,
                        agents: vec!["claude".into()],
                        ..Default::default()
                    }],
                })
                .unwrap(),
                rpc_methods::BACKEND_OUTCOMES_LIST => {
                    serde_json::to_value(BackendOutcomesListResult {
                        outcomes: vec![OutcomeEntry {
                            session: "spaces-dev".into(),
                            pane: "%1".into(),
                            app: "claude".into(),
                            outcome: "needs_you".into(),
                            text: "Waiting for review".into(),
                            ..Default::default()
                        }],
                    })
                    .unwrap()
                }
                rpc_methods::BACKEND_HARNESSES_LIST => {
                    serde_json::to_value(BackendHarnessesListResult {
                        harnesses: vec![HarnessEntry {
                            name: "claude".into(),
                            binary: "claude".into(),
                            binary_state: "installed".into(),
                            description: "Claude Code".into(),
                            ..Default::default()
                        }],
                    })
                    .unwrap()
                }
                rpc_methods::BACKEND_SHARED_LIST => serde_json::to_value(BackendSharedListResult {
                    snapshot: SharedSnapshot::default(),
                })
                .unwrap(),
                rpc_methods::BACKEND_CONVERSATIONS_LIST => {
                    serde_json::to_value(BackendConversationsListResult {
                        snapshot: ConversationSnapshot {
                            conversations: vec![ConversationEntry {
                                id: "conv_1".into(),
                                agent: "claude".into(),
                                title: "Port TUI to Ratatui".into(),
                                ..Default::default()
                            }],
                            ..Default::default()
                        },
                    })
                    .unwrap()
                }
                rpc_methods::BACKEND_TELEMETRY_GET => {
                    serde_json::to_value(BackendTelemetryGetResult {
                        snapshot: TelemetrySnapshot::default(),
                    })
                    .unwrap()
                }
                rpc_methods::BACKEND_USAGE_GET => serde_json::to_value(BackendUsageGetResult {
                    report: UsageReport::default(),
                })
                .unwrap(),
                rpc_methods::BACKEND_USAGE_LIMITS_GET => {
                    serde_json::to_value(BackendUsageLimitsGetResult {
                        snapshot: LimitsSnapshot::default(),
                    })
                    .unwrap()
                }
                other => panic!("unexpected RPC method in test: {other}"),
            };

            let resp = RpcResponse::ok(id, result);
            let mut raw = serde_json::to_string(&resp).unwrap();
            raw.push('\n');
            writer.write_all(raw.as_bytes()).await.unwrap();
        }
    });

    let client = TuiRpcClient::connect_dir(Some(&dir))
        .await
        .expect("connect TuiRpcClient");
    assert_eq!(
        client
            .subscribe_events()
            .await
            .expect("subscribe")
            .subscription_id,
        "sub_1"
    );

    let spaces = client.load_spaces().await.expect("load_spaces").spaces;
    let exited = client.load_exited().await.expect("load_exited").exited;
    let outcomes = client
        .load_outcomes()
        .await
        .expect("load_outcomes")
        .outcomes;
    let harnesses = client
        .load_harnesses()
        .await
        .expect("load_harnesses")
        .harnesses;
    let shared = client
        .load_shared(None)
        .await
        .expect("load_shared")
        .snapshot;
    let conversations = client
        .load_conversations(false, false)
        .await
        .expect("load_conversations")
        .snapshot;
    let telemetry = client
        .load_telemetry(false)
        .await
        .expect("load_telemetry")
        .snapshot;
    let usage = client
        .load_usage(false, Some(7))
        .await
        .expect("load_usage")
        .report;
    let limits = client
        .load_usage_limits(false)
        .await
        .expect("load_usage_limits")
        .snapshot;

    let mut app = App::new(&LaunchOptions::default());
    app.apply_message(AppMessage::SpacesLoaded { spaces, exited });
    app.apply_message(AppMessage::OutcomesLoaded(outcomes));
    app.apply_message(AppMessage::HarnessesLoaded(harnesses));
    app.apply_message(AppMessage::SharedLoaded(shared));
    app.apply_message(AppMessage::ConversationsLoaded {
        entries: conversations.conversations,
        indexed_messages: conversations.indexed_messages,
        pending_sources: conversations.pending_sources,
    });
    app.apply_message(AppMessage::TelemetryLoaded(telemetry));
    app.apply_message(AppMessage::UsageLoaded(usage));
    app.apply_message(AppMessage::LimitsLoaded {
        snapshot: limits,
        force: false,
    });

    let backend = TestBackend::new(120, 36);
    let mut terminal = Terminal::new(backend).expect("terminal");
    for view in InitialView::ALL {
        app.active_view = view;
        terminal.draw(|frame| app.render(frame)).expect("draw view");
    }

    drop(client);
    let _ = server.await;
    let _ = fs::remove_dir_all(&dir);
}
