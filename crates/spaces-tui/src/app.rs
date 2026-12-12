use std::collections::{BTreeMap, HashSet};
use std::io;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use crossterm::event::{self, Event as TermEvent, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use crossterm::execute;
use crossterm::terminal::{
    EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode,
};
use ratatui::backend::CrosstermBackend;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use ratatui::{Frame, Terminal};
use spaces_types::rpc::{BackendConversationsReindexResult, rpc_methods};
use spaces_types::{
    BackendVerb, BackendVerbResult, ConversationEntry, ConversationSearchHit,
    ConversationSearchRequest, ExitedSpace, HarnessEntry, HookDetail, HookRemoveOutcomeParams,
    LimitsSnapshot, OutcomeEntry, SharedSnapshot, Space, TelemetrySnapshot, UsageReport,
    WorktreeContext, WorktreeCreateRequest, WorktreeEntry, WorktreeNameSuggestion,
    WorktreeNamingInput,
};
use tokio::sync::mpsc;

use crate::client::TuiRpcClient;
use crate::theme;
use crate::views::agents::{AgentsAction, AgentsViewState};
use crate::views::conversations::{ConversationsAction, ConversationsViewState};
use crate::views::inbox::{InboxAction, InboxViewState};
use crate::views::modals::{ModalAction, ModalState, RenameTarget};
use crate::views::shared::{SharedAction, SharedViewState};
use crate::views::spaces::{SpacesAction, SpacesViewState};
use crate::views::tabs::{TabsAction, TabsViewState};
use crate::views::usage::{UsageAction, UsageTab, UsageViewState};
use crate::views::worktrees::{WorktreesAction, WorktreesViewState};
use crate::widgets::chrome;
use crate::widgets::kitty_icons::KittyIconSession;

/// Top-level view selectable at launch or via global navigation shortcuts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum InitialView {
    #[default]
    Spaces,
    Tabs,
    Inbox,
    Conversations,
    Shared,
    Worktrees,
    Agents,
    Usage,
}

impl InitialView {
    pub const ALL: [Self; 8] = [
        Self::Spaces,
        Self::Tabs,
        Self::Inbox,
        Self::Conversations,
        Self::Shared,
        Self::Worktrees,
        Self::Agents,
        Self::Usage,
    ];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Spaces => "Spaces",
            Self::Tabs => "Tabs",
            Self::Inbox => "Inbox",
            Self::Conversations => "Chats",
            Self::Shared => "Shared",
            Self::Worktrees => "Worktrees",
            Self::Agents => "Agents",
            Self::Usage => "Usage",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        match name.trim().to_ascii_lowercase().as_str() {
            "spaces" | "popup" | "nav" => Some(Self::Spaces),
            "tabs" | "monitor" => Some(Self::Tabs),
            "inbox" => Some(Self::Inbox),
            "conversations" | "chats" => Some(Self::Conversations),
            "shared" | "skills" | "mcps" => Some(Self::Shared),
            "worktrees" | "wt" => Some(Self::Worktrees),
            "agents" | "harnesses" => Some(Self::Agents),
            "usage" | "limits" => Some(Self::Usage),
            _ => None,
        }
    }
}

/// Launch options passed from `spaces-cli` (or another host) to [`run`].
#[derive(Debug, Clone, Default)]
pub struct LaunchOptions {
    pub spaces_dir: Option<PathBuf>,
    pub initial_view: InitialView,
    pub open_new_modal: bool,
    pub rename_space: bool,
    pub rename_window: bool,
    pub shared_dir: Option<String>,
    pub cwd: Option<String>,
    pub monitor: bool,
    pub usage_tab: Option<UsageTab>,
    pub initial_query: Option<String>,
    pub target_space: Option<String>,
}

/// Asynchronous messages produced by background RPC tasks.
#[allow(clippy::large_enum_variant)]
pub enum AppMessage {
    SpacesLoaded {
        spaces: Vec<Space>,
        exited: Vec<ExitedSpace>,
    },
    OutcomesLoaded(Vec<OutcomeEntry>),
    HookDetailLoaded {
        pane_id: String,
        detail: Option<HookDetail>,
    },
    HarnessesLoaded(Vec<HarnessEntry>),
    SharedLoaded(SharedSnapshot),
    ConversationsLoaded {
        entries: Vec<ConversationEntry>,
        indexed_messages: u32,
        pending_sources: u32,
    },
    ConversationSearchLoaded {
        seq: u64,
        hits: Vec<ConversationSearchHit>,
    },
    ReindexFinished(BackendConversationsReindexResult),
    WorktreesLoaded(Vec<WorktreeEntry>),
    WorktreeContextLoaded(WorktreeContext),
    WorktreeSuggestionLoaded(WorktreeNameSuggestion),
    TelemetryLoaded(TelemetrySnapshot),
    UsageLoaded(UsageReport),
    LimitsLoaded {
        snapshot: LimitsSnapshot,
        force: bool,
    },
    PreviewsLoaded(BTreeMap<String, String>),
    VerbFinished {
        close_after: bool,
        refresh_spaces: bool,
        refresh_worktrees: bool,
        toast: Option<String>,
    },
    Error(String),
}

/// Root shared Ratatui application state.
pub struct App {
    pub active_view: InitialView,
    pub view_stack: Vec<InitialView>,
    pub spaces: SpacesViewState,
    pub tabs: TabsViewState,
    pub inbox: InboxViewState,
    pub conversations: ConversationsViewState,
    pub shared: SharedViewState,
    pub worktrees: WorktreesViewState,
    pub agents: AgentsViewState,
    pub usage: UsageViewState,
    pub modal: Option<ModalState>,
    pub toast: Option<String>,
    pub should_quit: bool,
    pub standalone_rename: bool,
    pub cwd: String,
    pub shared_dir: Option<String>,
    selected_space_name: Option<String>,
    conversation_search_seq: u64,
}

impl App {
    pub fn new(opts: &LaunchOptions) -> Self {
        let cwd = opts.cwd.clone().unwrap_or_else(|| {
            std::env::current_dir()
                .ok()
                .and_then(|p| p.to_str().map(ToOwned::to_owned))
                .unwrap_or_else(|| ".".to_owned())
        });

        let mut spaces = SpacesViewState::new(Vec::new(), Vec::new());
        let mut tabs = TabsViewState::new();
        tabs.monitor_open = opts.monitor;
        let mut conversations = ConversationsViewState::new();
        conversations.current_cwd = cwd.clone();
        let mut shared = SharedViewState::new();

        if let Some(query) = opts
            .initial_query
            .as_deref()
            .map(str::trim)
            .filter(|q| !q.is_empty())
        {
            match opts.initial_view {
                InitialView::Spaces => {
                    spaces.search_query = query.to_owned();
                    spaces.search_cursor = query.chars().count();
                }
                InitialView::Tabs => {
                    tabs.search_query = query.to_owned();
                    tabs.search_cursor = query.chars().count();
                }
                InitialView::Conversations => {
                    conversations.search_query = query.to_owned();
                    conversations.search_cursor = query.chars().count();
                }
                InitialView::Shared => {
                    shared.search_query = query.to_owned();
                    shared.search_cursor = query.chars().count();
                }
                _ => {}
            }
        }

        let selected_space_name = opts
            .target_space
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let mut usage = UsageViewState::new();
        if let Some(tab) = opts.usage_tab {
            usage.set_tab(tab);
        }

        let standalone_rename = opts.rename_space || opts.rename_window;
        let modal = if opts.rename_space {
            Some(ModalState::Rename {
                target: RenameTarget::Space(String::new()),
                value: String::new(),
                standalone_bar: true,
            })
        } else if opts.rename_window {
            Some(ModalState::Rename {
                target: RenameTarget::Window {
                    window_id: String::new(),
                    current: String::new(),
                },
                value: String::new(),
                standalone_bar: true,
            })
        } else if opts.open_new_modal {
            Some(ModalState::NewSpace {
                name: String::new(),
                cwd: cwd.clone(),
                use_worktree: false,
                worktree_branch: String::new(),
                worktree_base: String::new(),
                seed: 0,
                for_tab: matches!(opts.initial_view, InitialView::Tabs),
                target_session: selected_space_name.clone().unwrap_or_default(),
                focus_field: 0,
                suggestion: None,
            })
        } else {
            None
        };

        Self {
            active_view: opts.initial_view,
            view_stack: Vec::new(),
            spaces,
            tabs,
            inbox: InboxViewState::new(Vec::new()),
            conversations,
            shared,
            worktrees: WorktreesViewState::new(),
            agents: AgentsViewState::new(),
            usage,
            modal,
            toast: None,
            should_quit: false,
            standalone_rename,
            cwd,
            shared_dir: opts.shared_dir.clone(),
            selected_space_name,
            conversation_search_seq: 0,
        }
    }

    /// Applies an asynchronous [`AppMessage`] to the view state.
    pub fn apply_message(&mut self, msg: AppMessage) {
        match msg {
            AppMessage::SpacesLoaded { spaces, exited } => {
                // Keep tabs view synced with selected or current space.
                let target_space = self
                    .selected_space_name
                    .as_deref()
                    .and_then(|name| spaces.iter().find(|s| s.name == name))
                    .or_else(|| spaces.iter().find(|s| s.is_current))
                    .or_else(|| spaces.first())
                    .cloned();

                if let Some(space) = target_space {
                    if let Some(ModalState::Rename { target, value, .. }) = self.modal.as_mut() {
                        match target {
                            RenameTarget::Space(name) if name.is_empty() => {
                                *name = space.name.clone();
                                if value.is_empty() {
                                    *value = space.name.clone();
                                }
                            }
                            RenameTarget::Window { window_id, current } if window_id.is_empty() => {
                                if let Some(win) = space
                                    .windows
                                    .iter()
                                    .find(|w| w.active)
                                    .or_else(|| space.windows.first())
                                {
                                    *window_id = win.id.clone();
                                    *current = win.name.clone();
                                    if value.is_empty() {
                                        *value = win.name.clone();
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    if let Some(ModalState::NewSpace {
                        for_tab: true,
                        target_session,
                        ..
                    }) = self.modal.as_mut()
                        && target_session.is_empty()
                    {
                        *target_session = space.name.clone();
                    }
                    self.selected_space_name = Some(space.name.clone());
                    self.tabs.set_space(space);
                }

                // Hydrate live agent panes into Inbox and Conversations.
                self.inbox.set_spaces(spaces.clone());
                self.conversations.set_spaces(spaces.clone());
                self.spaces.set_data(spaces, exited);
            }
            AppMessage::OutcomesLoaded(outcomes) => {
                self.inbox.set_outcomes(outcomes);
            }
            AppMessage::HookDetailLoaded { pane_id, detail } => {
                if let Some(ModalState::HookDetail {
                    pane_id: cur,
                    detail: slot,
                    loading,
                    ..
                }) = self.modal.as_mut()
                    && *cur == pane_id
                {
                    *slot = detail;
                    *loading = false;
                }
            }
            AppMessage::HarnessesLoaded(harnesses) => {
                self.agents.set_harnesses(harnesses);
            }
            AppMessage::SharedLoaded(snapshot) => {
                self.shared.set_snapshot(snapshot);
            }
            AppMessage::ConversationsLoaded {
                entries,
                indexed_messages,
                pending_sources,
            } => {
                self.conversations.set_entries(entries);
                self.conversations
                    .set_index_stats(indexed_messages, pending_sources);
            }
            AppMessage::ConversationSearchLoaded { seq, hits } => {
                if seq == self.conversation_search_seq {
                    self.conversations.set_search_hits(hits);
                }
            }
            AppMessage::ReindexFinished(res) => {
                self.conversations
                    .set_index_stats(res.indexed_messages, res.pending_sources);
                self.toast = Some(format!(
                    "Reindexed {} sources ({} msgs, {} pending)",
                    res.indexed_sources, res.indexed_messages, res.pending_sources
                ));
            }
            AppMessage::WorktreesLoaded(entries) => {
                self.worktrees.set_worktrees(entries);
            }
            AppMessage::WorktreeContextLoaded(ctx) => {
                self.worktrees.set_context(ctx);
            }
            AppMessage::WorktreeSuggestionLoaded(suggestion) => {
                if let Some(ModalState::NewSpace {
                    worktree_branch,
                    suggestion: slot,
                    ..
                }) = self.modal.as_mut()
                {
                    *worktree_branch = suggestion.branch.clone();
                    *slot = Some(suggestion);
                }
            }
            AppMessage::TelemetryLoaded(snap) => {
                self.tabs.monitor.set_snapshot(snap);
            }
            AppMessage::UsageLoaded(report) => {
                self.usage.set_report(report);
            }
            AppMessage::LimitsLoaded { snapshot, force } => {
                self.usage.set_limits_from_fetch(snapshot, force, now_ms());
            }
            AppMessage::PreviewsLoaded(previews) => {
                for (pane_id, content) in previews {
                    self.tabs.set_preview(pane_id, content);
                }
            }
            AppMessage::VerbFinished {
                close_after, toast, ..
            } => {
                if let Some(t) = toast {
                    self.toast = Some(t);
                }
                if close_after {
                    self.should_quit = true;
                }
            }
            AppMessage::Error(err) => {
                self.spaces.loading = false;
                self.inbox.loading = false;
                self.tabs.monitor.loading = false;
                self.conversations.loading = false;
                self.conversations.searching = false;
                self.conversations.reindexing = false;
                self.worktrees.loading = false;
                self.shared.loading = false;
                self.agents.loading = false;
                self.usage.loading_usage = false;
                self.usage.loading_limits = false;
                self.usage.refreshing_limits = false;
                if let Some(ModalState::HookDetail { loading, .. }) = &mut self.modal {
                    *loading = false;
                }
                self.toast = Some(format!("error: {err}"));
            }
        }
    }

    /// Renders the top Fn navigation bar, active view, optional toast, and any modal overlay.
    pub fn render(&mut self, frame: &mut Frame) {
        let area = frame.area();
        let now_ms = now_ms();

        chrome::fill_base(frame, area);

        // Compact 1-line standalone rename bar takes the entire popup area.
        if self.standalone_rename
            && area.height <= 3
            && let Some(modal) = &self.modal
        {
            modal.render(frame, area);
            return;
        }

        let has_toast = self.toast.is_some();
        let [nav_area, body_area, toast_area] = Layout::vertical([
            Constraint::Length(1),
            Constraint::Fill(1),
            Constraint::Length(if has_toast { 1 } else { 0 }),
        ])
        .areas(area);

        self.render_nav_bar(frame, nav_area);

        match self.active_view {
            InitialView::Spaces => self.spaces.render(frame, body_area),
            InitialView::Tabs => self.tabs.render(frame, body_area),
            InitialView::Inbox => self.inbox.render(frame, body_area),
            InitialView::Conversations => self.conversations.render(frame, body_area),
            InitialView::Shared => self.shared.render(frame, body_area),
            InitialView::Worktrees => self.worktrees.render(frame, body_area),
            InitialView::Agents => self.agents.render(frame, body_area),
            InitialView::Usage => self.usage.render(frame, body_area, now_ms),
        }

        if let Some(toast) = &self.toast
            && toast_area.height > 0
        {
            let line = Line::from(vec![
                Span::styled(" ! ", Style::default().fg(theme::RED)),
                Span::styled(toast.as_str(), Style::default().fg(theme::TEXT)),
            ]);
            frame.render_widget(
                Paragraph::new(line).style(Style::default().bg(theme::MANTLE)),
                toast_area,
            );
        }

        if let Some(modal) = &self.modal {
            modal.render(frame, area);
        }
    }

    fn render_nav_bar(&self, frame: &mut Frame, area: Rect) {
        let mut spans = vec![Span::styled(
            " SPACES ",
            Style::default()
                .fg(theme::BASE)
                .bg(theme::LAVENDER)
                .add_modifier(Modifier::BOLD),
        )];
        spans.push(Span::styled(" ", Style::default().bg(theme::MANTLE)));

        for (idx, view) in InitialView::ALL.iter().enumerate() {
            let active = *view == self.active_view;
            let label = format!(" F{} {} ", idx + 1, view.label());
            let style = if active {
                Style::default()
                    .fg(theme::TEXT)
                    .bg(theme::SURFACE1)
                    .add_modifier(Modifier::BOLD)
            } else {
                Style::default().fg(theme::SUBTEXT0).bg(theme::MANTLE)
            };
            spans.push(Span::styled(label, style));
        }

        frame.render_widget(
            Paragraph::new(Line::from(spans)).style(Style::default().bg(theme::MANTLE)),
            area,
        );
    }

    fn is_text_input_active(&self) -> bool {
        self.modal.is_some()
            || match self.active_view {
                InitialView::Spaces => self.spaces.search_active,
                InitialView::Tabs => self.tabs.search_active,
                InitialView::Inbox => self.inbox.search_active,
                InitialView::Worktrees => self.worktrees.search_active,
                InitialView::Conversations => self.conversations.search_active,
                InitialView::Shared => self.shared.search_active && !self.shared.inspecting,
                InitialView::Agents => self.agents.search_active,
                InitialView::Usage => false,
            }
    }

    fn current_session_and_cwd(&self) -> (String, String) {
        if let Some(space) = &self.tabs.space {
            let cwd = if space.cwd.is_empty() {
                self.cwd.clone()
            } else {
                space.cwd.clone()
            };
            return (space.name.clone(), cwd);
        }
        if let Some(space) = self
            .spaces
            .spaces
            .iter()
            .find(|s| s.is_current)
            .or_else(|| self.spaces.spaces.first())
        {
            let cwd = if space.cwd.is_empty() {
                self.cwd.clone()
            } else {
                space.cwd.clone()
            };
            return (space.name.clone(), cwd);
        }
        (String::new(), self.cwd.clone())
    }

    fn find_pane_session_and_num(&self, pane_id: &str) -> (String, u32) {
        let parsed_num = pane_id.trim_start_matches('%').parse::<u32>().unwrap_or(0);
        for space in &self.spaces.spaces {
            if let Some(pane) = space.panes.iter().find(|p| p.id == pane_id) {
                let num = if pane.numeric_id > 0 {
                    pane.numeric_id as u32
                } else {
                    parsed_num
                };
                return (space.name.clone(), num);
            }
        }
        let (session, _) = self.current_session_and_cwd();
        (session, parsed_num)
    }

    /// Handles a keyboard event and dispatches any required RPC calls via `client`.
    pub fn handle_key(
        &mut self,
        key: KeyEvent,
        client: &Arc<TuiRpcClient>,
        tx: &mpsc::UnboundedSender<AppMessage>,
    ) {
        if key.kind == KeyEventKind::Release {
            return;
        }
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
            self.should_quit = true;
            return;
        }

        // Clear transient toast on next keypress.
        self.toast = None;

        // Active modal intercepts all keys.
        if let Some(modal) = self.modal.as_mut() {
            let action = modal.handle_key(key);
            self.dispatch_modal_action(action, client, tx);
            return;
        }

        // Global F1..F8 view switcher works from every view (including search-first popups).
        if let KeyCode::F(n @ 1..=8) = key.code {
            let target = InitialView::ALL[(n - 1) as usize];
            self.switch_view(target, client, tx);
            return;
        }

        // Global `?` help overlay (when not typing in a search box).
        if !self.is_text_input_active()
            && key.code == KeyCode::Char('?')
            && self.active_view != InitialView::Usage
        {
            self.modal = Some(ModalState::Help {
                context: self.active_view.label(),
                bindings: vec![
                    ("F1..F8", "Switch views (Spaces..Usage)"),
                    ("j / k", "Move selection down / up"),
                    ("/", "Filter / search"),
                    ("Enter", "Open / focus / launch"),
                    ("Esc / q", "Back / close popup"),
                    ("Ctrl-c", "Quit"),
                ],
                scroll: 0,
            });
            return;
        }

        match self.active_view {
            InitialView::Spaces => {
                let action = self.spaces.handle_key(key);
                self.dispatch_spaces_action(action, client, tx);
            }
            InitialView::Tabs => {
                let action = self.tabs.handle_key(key);
                self.dispatch_tabs_action(action, client, tx);
            }
            InitialView::Inbox => {
                let action = self.inbox.handle_key(key);
                self.dispatch_inbox_action(action, client, tx);
            }
            InitialView::Conversations => {
                let action = self.conversations.handle_key(key);
                self.dispatch_conversations_action(action, client, tx);
            }
            InitialView::Shared => {
                let action = self.shared.handle_key(key);
                self.dispatch_shared_action(action, client, tx);
            }
            InitialView::Worktrees => {
                let action = self.worktrees.handle_key(key);
                self.dispatch_worktrees_action(action, client, tx);
            }
            InitialView::Agents => {
                let action = self.agents.handle_key(key);
                self.dispatch_agents_action(action, client, tx);
            }
            InitialView::Usage => {
                let action = self.usage.handle_key(key, now_ms());
                self.dispatch_usage_action(action, client, tx);
            }
        }
    }

    pub fn switch_view(
        &mut self,
        view: InitialView,
        client: &Arc<TuiRpcClient>,
        tx: &mpsc::UnboundedSender<AppMessage>,
    ) {
        if view != self.active_view {
            self.view_stack.push(self.active_view);
            self.active_view = view;
        }
        self.refresh_active_view(client, tx, false);
    }

    fn go_back(&mut self, client: &Arc<TuiRpcClient>, tx: &mpsc::UnboundedSender<AppMessage>) {
        if let Some(prev) = self.view_stack.pop() {
            self.active_view = prev;
            self.refresh_active_view(client, tx, false);
        } else {
            self.should_quit = true;
        }
    }

    pub fn refresh_active_view(
        &mut self,
        client: &Arc<TuiRpcClient>,
        tx: &mpsc::UnboundedSender<AppMessage>,
        force: bool,
    ) {
        match self.active_view {
            InitialView::Spaces => {
                self.spaces.loading = true;
                spawn_load_spaces(client, tx);
            }
            InitialView::Tabs => {
                spawn_load_spaces(client, tx);
                if self.tabs.monitor_open {
                    spawn_load_telemetry(client, tx, force);
                }
            }
            InitialView::Inbox => {
                self.inbox.loading = true;
                spawn_load_spaces(client, tx);
                spawn_load_outcomes(client, tx);
            }
            InitialView::Conversations => {
                self.conversations.loading = true;
                spawn_load_spaces(client, tx);
                spawn_load_conversations(client, tx, force, self.conversations.include_archived);
            }
            InitialView::Shared => {
                self.shared.loading = true;
                spawn_load_shared(client, tx, self.shared_dir.clone());
            }
            InitialView::Worktrees => {
                self.worktrees.loading = true;
                let (_, cwd) = self.current_session_and_cwd();
                spawn_load_all_worktrees(client, tx, self.spaces.spaces.clone(), cwd);
            }
            InitialView::Agents => {
                self.agents.loading = true;
                spawn_load_spaces(client, tx);
                spawn_load_harnesses(client, tx);
            }
            InitialView::Usage => {
                self.usage.loading_usage = true;
                let days = self.usage.range.days();
                spawn_load_usage(client, tx, force, if days > 0 { Some(days) } else { None });
                if force {
                    self.usage.loading_limits = true;
                    self.usage.refreshing_limits = true;
                    self.usage.last_plan_refresh_ms = now_ms();
                    spawn_load_limits(client, tx, true);
                } else {
                    if self.usage.limits.is_none() {
                        self.usage.loading_limits = true;
                        spawn_load_limits(client, tx, false);
                    }
                    if self.usage.begin_limits_refresh(now_ms()) {
                        spawn_load_limits(client, tx, true);
                    }
                }
            }
        }
    }

    fn dispatch_spaces_action(
        &mut self,
        action: SpacesAction,
        client: &Arc<TuiRpcClient>,
        tx: &mpsc::UnboundedSender<AppMessage>,
    ) {
        match action {
            SpacesAction::None => {}
            SpacesAction::OpenSpace(name) => {
                spawn_exec_verb(client, tx, BackendVerb::OpenSpace { name }, true, None);
            }
            SpacesAction::FocusPane {
                session,
                window_id,
                pane_id,
            } => {
                spawn_exec_verb(
                    client,
                    tx,
                    BackendVerb::FocusPane {
                        session,
                        window_id,
                        pane_id,
                    },
                    true,
                    None,
                );
            }
            SpacesAction::OpenTabs(name) => {
                self.selected_space_name = Some(name.clone());
                if let Some(space) = self.spaces.spaces.iter().find(|s| s.name == name).cloned() {
                    self.tabs.set_space(space);
                }
                self.switch_view(InitialView::Tabs, client, tx);
            }
            SpacesAction::OpenInbox => self.switch_view(InitialView::Inbox, client, tx),
            SpacesAction::OpenWorktrees => self.switch_view(InitialView::Worktrees, client, tx),
            SpacesAction::InspectHook { pane_id } => {
                self.open_hook_detail_modal(None, pane_id, client, tx);
            }
            SpacesAction::OpenNewSpaceModal => {
                let (_, cwd) = self.current_session_and_cwd();
                self.modal = Some(ModalState::NewSpace {
                    name: String::new(),
                    cwd,
                    use_worktree: false,
                    worktree_branch: String::new(),
                    worktree_base: String::new(),
                    seed: 0,
                    for_tab: false,
                    target_session: String::new(),
                    focus_field: 0,
                    suggestion: None,
                });
            }
            SpacesAction::OpenNewSpaceWithName(name) => {
                let (_, cwd) = self.current_session_and_cwd();
                self.modal = Some(ModalState::NewSpace {
                    name,
                    cwd,
                    use_worktree: false,
                    worktree_branch: String::new(),
                    worktree_base: String::new(),
                    seed: 0,
                    for_tab: false,
                    target_session: String::new(),
                    focus_field: 0,
                    suggestion: None,
                });
            }
            SpacesAction::OpenRenameSpaceModal(name) => {
                self.modal = Some(ModalState::Rename {
                    target: RenameTarget::Space(name.clone()),
                    value: name,
                    standalone_bar: false,
                });
            }
            SpacesAction::OpenKillSpaceModal(name) => {
                let worktree_path = self
                    .spaces
                    .spaces
                    .iter()
                    .find(|s| s.name == name)
                    .filter(|s| s.worktree_managed && !s.worktree_path.is_empty())
                    .map(|s| s.worktree_path.clone());
                self.modal = Some(ModalState::ConfirmKill {
                    space_name: name,
                    worktree_path,
                    remove_worktree: false,
                });
            }
            SpacesAction::RestoreExited(name) => {
                spawn_exec_verb(client, tx, BackendVerb::RestoreSpace { name }, true, None);
            }
            SpacesAction::DeleteExited(name) => {
                spawn_exec_verb(
                    client,
                    tx,
                    BackendVerb::DeleteExitedSpace { name },
                    false,
                    Some("Deleted exited space snapshot".to_owned()),
                );
            }
            SpacesAction::Refresh => spawn_load_spaces(client, tx),
            SpacesAction::Quit => self.go_back(client, tx),
        }
    }

    fn dispatch_tabs_action(
        &mut self,
        action: TabsAction,
        client: &Arc<TuiRpcClient>,
        tx: &mpsc::UnboundedSender<AppMessage>,
    ) {
        match action {
            TabsAction::None => {}
            TabsAction::FocusPane {
                session,
                window_id,
                pane_id,
            } => {
                spawn_exec_verb(
                    client,
                    tx,
                    BackendVerb::FocusPane {
                        session,
                        window_id,
                        pane_id,
                    },
                    true,
                    None,
                );
            }
            TabsAction::OpenNewTabModal(session) => {
                let (_, cwd) = self.current_session_and_cwd();
                self.modal = Some(ModalState::NewSpace {
                    name: String::new(),
                    cwd,
                    use_worktree: false,
                    worktree_branch: String::new(),
                    worktree_base: String::new(),
                    seed: 0,
                    for_tab: true,
                    target_session: session,
                    focus_field: 0,
                    suggestion: None,
                });
            }
            TabsAction::OpenRenameWindowModal {
                window_id,
                current_name,
            } => {
                self.modal = Some(ModalState::Rename {
                    target: RenameTarget::Window {
                        window_id,
                        current: current_name.clone(),
                    },
                    value: current_name,
                    standalone_bar: false,
                });
            }
            TabsAction::KillWindow(window_id) => {
                spawn_exec_verb(
                    client,
                    tx,
                    BackendVerb::KillWindow { window_id },
                    false,
                    Some("Closed tab".to_owned()),
                );
            }
            TabsAction::LaunchAgent { session, cwd } => {
                self.selected_space_name = Some(session);
                if !cwd.is_empty() {
                    self.cwd = cwd;
                }
                self.switch_view(InitialView::Agents, client, tx);
            }
            TabsAction::InspectHook { pane_id } => {
                self.open_hook_detail_modal(None, pane_id, client, tx);
            }
            TabsAction::OpenWorktrees => self.switch_view(InitialView::Worktrees, client, tx),
            TabsAction::CapturePreviews(pane_ids) => {
                let c = Arc::clone(client);
                let tx = tx.clone();
                tokio::spawn(async move {
                    match c
                        .exec_verb(BackendVerb::CapturePreviews {
                            pane_ids,
                            lines: 40,
                        })
                        .await
                    {
                        Ok(BackendVerbResult::Previews { previews }) => {
                            let _ = tx.send(AppMessage::PreviewsLoaded(previews));
                        }
                        Ok(_) => {}
                        Err(e) => {
                            let _ = tx.send(AppMessage::Error(e.to_string()));
                        }
                    }
                });
            }
            TabsAction::KillOrphanPorts(orphans) => {
                spawn_exec_verb(
                    client,
                    tx,
                    BackendVerb::KillOrphanPorts { orphans },
                    false,
                    Some("Cleaned up orphan ports".to_owned()),
                );
                spawn_load_telemetry(client, tx, true);
            }
            TabsAction::RefreshTelemetry => {
                self.tabs.monitor.loading = true;
                spawn_load_telemetry(client, tx, false);
            }
            TabsAction::Back => self.go_back(client, tx),
            TabsAction::Refresh => {
                spawn_load_spaces(client, tx);
                if self.tabs.monitor_open {
                    spawn_load_telemetry(client, tx, true);
                }
            }
        }
    }

    fn dispatch_inbox_action(
        &mut self,
        action: InboxAction,
        client: &Arc<TuiRpcClient>,
        tx: &mpsc::UnboundedSender<AppMessage>,
    ) {
        match action {
            InboxAction::None => {}
            InboxAction::FocusPane {
                session,
                window_id,
                pane_id,
            } => {
                spawn_exec_verb(
                    client,
                    tx,
                    BackendVerb::FocusPane {
                        session,
                        window_id,
                        pane_id,
                    },
                    true,
                    None,
                );
            }
            InboxAction::OpenOutcome(o) => {
                if !o.session_id.trim().is_empty() || !o.display_app().trim().is_empty() {
                    spawn_exec_verb(
                        client,
                        tx,
                        BackendVerb::OpenOutcome { outcome: o },
                        true,
                        None,
                    );
                } else if !o.session.trim().is_empty() {
                    spawn_exec_verb(
                        client,
                        tx,
                        BackendVerb::FocusPane {
                            session: o.session,
                            window_id: String::new(),
                            pane_id: o.pane,
                        },
                        true,
                        None,
                    );
                }
            }
            InboxAction::DismissOutcome(id) => {
                let (session, pane) = self
                    .inbox
                    .outcomes
                    .iter()
                    .find(|o| {
                        (!o.session_id.trim().is_empty() && o.session_id.trim() == id)
                            || format!("{}:{}", o.session, o.pane) == id
                            || o.session == id
                    })
                    .map(|o| {
                        if !o.session.trim().is_empty() {
                            (o.session.clone(), o.pane.clone())
                        } else {
                            (o.session_id.clone(), String::new())
                        }
                    })
                    .unwrap_or_else(|| match id.split_once(':') {
                        Some((s, p)) => (s.to_owned(), p.to_owned()),
                        None => (id.clone(), String::new()),
                    });
                let c = Arc::clone(client);
                let tx = tx.clone();
                tokio::spawn(async move {
                    let res: Result<serde_json::Value> = c
                        .call(
                            rpc_methods::HOOK_REMOVE_OUTCOME,
                            HookRemoveOutcomeParams { session, pane },
                        )
                        .await;
                    match res {
                        Ok(_) => {
                            if let Ok(loaded) = c.load_outcomes().await {
                                let _ = tx.send(AppMessage::OutcomesLoaded(loaded.outcomes));
                            }
                        }
                        Err(e) => {
                            let _ = tx.send(AppMessage::Error(e.to_string()));
                        }
                    }
                });
            }
            InboxAction::InspectHook { session, pane_id } => {
                self.open_hook_detail_modal(session, pane_id, client, tx);
            }
            InboxAction::Back => self.go_back(client, tx),
            InboxAction::Refresh => {
                spawn_load_spaces(client, tx);
                spawn_load_outcomes(client, tx);
            }
        }
    }

    fn dispatch_conversations_action(
        &mut self,
        action: ConversationsAction,
        client: &Arc<TuiRpcClient>,
        tx: &mpsc::UnboundedSender<AppMessage>,
    ) {
        match action {
            ConversationsAction::None => {}
            ConversationsAction::OpenConversation {
                entry,
                force_new_tab,
            } => {
                spawn_exec_verb(
                    client,
                    tx,
                    BackendVerb::OpenConversation {
                        conversation: entry,
                        force_new_tab,
                    },
                    true,
                    None,
                );
            }
            ConversationsAction::FocusLivePane {
                session,
                window_id,
                pane_id,
            } => {
                spawn_exec_verb(
                    client,
                    tx,
                    BackendVerb::FocusPane {
                        session,
                        window_id,
                        pane_id,
                    },
                    true,
                    None,
                );
            }
            ConversationsAction::RunSearch {
                query,
                agent,
                scope,
                include_archived,
            } => {
                self.conversation_search_seq = self.conversation_search_seq.wrapping_add(1);
                let seq = self.conversation_search_seq;
                self.conversations.searching = true;
                let c = Arc::clone(client);
                let tx = tx.clone();
                tokio::spawn(async move {
                    let req = ConversationSearchRequest {
                        query,
                        agent: agent.unwrap_or_default(),
                        scope: scope.as_str().to_owned(),
                        include_archived,
                        limit: 100,
                        ..Default::default()
                    };
                    match c.search_conversations(req).await {
                        Ok(res) => {
                            let _ = tx.send(AppMessage::ConversationSearchLoaded {
                                seq,
                                hits: res.hits,
                            });
                        }
                        Err(e) => {
                            let _ = tx.send(AppMessage::Error(e.to_string()));
                        }
                    }
                });
            }
            ConversationsAction::Reindex { force } => {
                self.conversations.reindexing = true;
                let include_archived = self.conversations.include_archived;
                let c = Arc::clone(client);
                let tx = tx.clone();
                tokio::spawn(async move {
                    match c.reindex_conversations(force).await {
                        Ok(res) => {
                            let _ = tx.send(AppMessage::ReindexFinished(res));
                            if let Ok(loaded) = c.load_conversations(true, include_archived).await {
                                let _ = tx.send(AppMessage::ConversationsLoaded {
                                    entries: loaded.snapshot.conversations,
                                    indexed_messages: loaded.snapshot.indexed_messages,
                                    pending_sources: loaded.snapshot.pending_sources,
                                });
                            }
                        }
                        Err(e) => {
                            let _ = tx.send(AppMessage::Error(e.to_string()));
                        }
                    }
                });
            }
            ConversationsAction::Refresh { include_archived } => {
                self.conversations.loading = true;
                spawn_load_conversations(client, tx, true, include_archived);
                let search_action = self.conversations.trigger_search_if_needed();
                if !matches!(search_action, ConversationsAction::None) {
                    self.dispatch_conversations_action(search_action, client, tx);
                }
            }
            ConversationsAction::Back => self.go_back(client, tx),
        }
    }

    fn dispatch_shared_action(
        &mut self,
        action: SharedAction,
        client: &Arc<TuiRpcClient>,
        tx: &mpsc::UnboundedSender<AppMessage>,
    ) {
        match action {
            SharedAction::None => {}
            SharedAction::OpenFile(path) => {
                spawn_exec_verb(client, tx, BackendVerb::OpenSharedFile { path }, true, None);
            }
            SharedAction::Refresh => {
                self.shared.loading = true;
                spawn_load_shared(client, tx, self.shared_dir.clone());
            }
            SharedAction::Back => self.go_back(client, tx),
        }
    }

    fn dispatch_worktrees_action(
        &mut self,
        action: WorktreesAction,
        client: &Arc<TuiRpcClient>,
        tx: &mpsc::UnboundedSender<AppMessage>,
    ) {
        match action {
            WorktreesAction::None => {}
            WorktreesAction::FocusWindow { session, window_id } => {
                spawn_exec_verb(
                    client,
                    tx,
                    BackendVerb::FocusPane {
                        session,
                        window_id,
                        pane_id: String::new(),
                    },
                    true,
                    None,
                );
            }
            WorktreesAction::OpenSpace { name } => {
                spawn_exec_verb(client, tx, BackendVerb::OpenSpace { name }, true, None);
            }
            WorktreesAction::OpenOrCreateSpace { path, name } => {
                let existing = self.spaces.spaces.iter().find(|s| s.name == name);
                let verb = if existing.is_some() {
                    BackendVerb::OpenSpace { name }
                } else {
                    BackendVerb::CreateSpace { name, cwd: path }
                };
                spawn_exec_verb(client, tx, verb, true, None);
            }
            WorktreesAction::CreateWorktree { dir } => {
                let (_, fallback_cwd) = self.current_session_and_cwd();
                let cwd = dir.filter(|d| !d.trim().is_empty()).unwrap_or(fallback_cwd);
                self.modal = Some(ModalState::NewSpace {
                    name: String::new(),
                    cwd,
                    use_worktree: true,
                    worktree_branch: String::new(),
                    worktree_base: String::new(),
                    seed: 0,
                    for_tab: false,
                    target_session: String::new(),
                    focus_field: 0,
                    suggestion: None,
                });
            }
            WorktreesAction::ConfirmRemove(wt) => {
                self.modal = Some(ModalState::ConfirmRemoveWorktree {
                    path: wt.path,
                    branch: wt.branch,
                    is_dirty: wt.is_dirty,
                    unmerged_commits: wt.unmerged_commits,
                    force: false,
                    delete_branch: false,
                });
            }
            WorktreesAction::Prune {
                remove_orphaned_merged,
            } => {
                let spaces = self.spaces.spaces.clone();
                let c = Arc::clone(client);
                let tx = tx.clone();
                let (_, cwd) = self.current_session_and_cwd();
                tokio::spawn(async move {
                    match c
                        .exec_verb(BackendVerb::PruneWorktrees {
                            spaces: spaces.clone(),
                            remove_orphaned_merged,
                        })
                        .await
                    {
                        Ok(BackendVerbResult::Pruned { summary }) => {
                            let _ = tx.send(AppMessage::VerbFinished {
                                close_after: false,
                                refresh_spaces: false,
                                refresh_worktrees: true,
                                toast: Some(summary),
                            });
                            load_all_worktrees_inner(&c, &tx, spaces, cwd).await;
                        }
                        Ok(_) => {}
                        Err(e) => {
                            let _ = tx.send(AppMessage::Error(e.to_string()));
                        }
                    }
                });
            }
            WorktreesAction::Refresh => {
                self.worktrees.loading = true;
                let (_, cwd) = self.current_session_and_cwd();
                spawn_load_all_worktrees(client, tx, self.spaces.spaces.clone(), cwd);
            }
            WorktreesAction::Back => self.go_back(client, tx),
        }
    }

    fn dispatch_agents_action(
        &mut self,
        action: AgentsAction,
        client: &Arc<TuiRpcClient>,
        tx: &mpsc::UnboundedSender<AppMessage>,
    ) {
        match action {
            AgentsAction::None => {}
            AgentsAction::LaunchAgent { agent, profile } => {
                let (session, cwd) = self.current_session_and_cwd();
                spawn_exec_verb(
                    client,
                    tx,
                    BackendVerb::LaunchAgent {
                        session,
                        cwd,
                        agent,
                        profile: profile.unwrap_or_default(),
                        args: None,
                    },
                    true,
                    None,
                );
            }
            AgentsAction::Refresh => {
                self.agents.loading = true;
                spawn_load_harnesses(client, tx);
            }
            AgentsAction::Back => self.go_back(client, tx),
        }
    }

    fn dispatch_usage_action(
        &mut self,
        action: UsageAction,
        client: &Arc<TuiRpcClient>,
        tx: &mpsc::UnboundedSender<AppMessage>,
    ) {
        match action {
            UsageAction::None => {}
            UsageAction::FetchUsage { days, force } => {
                self.usage.loading_usage = true;
                spawn_load_usage(client, tx, force, if days > 0 { Some(days) } else { None });
            }
            UsageAction::FetchLimits { force } => {
                self.usage.loading_limits = true;
                if force {
                    self.usage.refreshing_limits = true;
                }
                spawn_load_limits(client, tx, force);
            }
            UsageAction::Back => self.go_back(client, tx),
        }
    }

    fn dispatch_modal_action(
        &mut self,
        action: ModalAction,
        client: &Arc<TuiRpcClient>,
        tx: &mpsc::UnboundedSender<AppMessage>,
    ) {
        match action {
            ModalAction::None => {}
            ModalAction::Close => {
                self.modal = None;
                if self.standalone_rename {
                    self.should_quit = true;
                }
            }
            ModalAction::CreateSpace { name, cwd } => {
                self.modal = None;
                spawn_exec_verb(
                    client,
                    tx,
                    BackendVerb::CreateSpace { name, cwd },
                    true,
                    None,
                );
            }
            ModalAction::CreateSpaceWithWorktree {
                name,
                cwd,
                branch,
                base,
                seed,
            } => {
                self.modal = None;
                let request = WorktreeCreateRequest {
                    space_name: name,
                    folder: cwd,
                    use_worktree: true,
                    create_new: true,
                    branch_name: branch,
                    base_branch: base,
                    auto_seed: i64::from(seed),
                    ..Default::default()
                };
                spawn_exec_verb(
                    client,
                    tx,
                    BackendVerb::CreateSpaceWithWorktree { request },
                    true,
                    None,
                );
            }
            ModalAction::CreateTab {
                session,
                name,
                cwd,
                use_worktree,
                branch,
                base,
            } => {
                self.modal = None;
                let verb = if use_worktree {
                    BackendVerb::CreateTab {
                        request: WorktreeCreateRequest {
                            session: session.clone(),
                            space_name: session,
                            tab_name: name,
                            folder: cwd,
                            use_worktree: true,
                            create_new: true,
                            branch_name: branch,
                            base_branch: base,
                            ..Default::default()
                        },
                    }
                } else {
                    BackendVerb::NewWindow { session, cwd, name }
                };
                spawn_exec_verb(client, tx, verb, true, None);
            }
            ModalAction::RequestWorktreeSuggestion { cwd, seed } => {
                let c = Arc::clone(client);
                let tx = tx.clone();
                tokio::spawn(async move {
                    let naming = WorktreeNamingInput {
                        seed: i64::from(seed),
                        ..Default::default()
                    };
                    match c.suggest_worktree_name(cwd, naming).await {
                        Ok(suggestion) => {
                            let _ = tx.send(AppMessage::WorktreeSuggestionLoaded(suggestion));
                        }
                        Err(e) => {
                            let _ = tx.send(AppMessage::Error(e.to_string()));
                        }
                    }
                });
            }
            ModalAction::RenameSpace { old_name, new_name } => {
                self.modal = None;
                let close_after = self.standalone_rename;
                spawn_exec_verb(
                    client,
                    tx,
                    BackendVerb::RenameSpace { old_name, new_name },
                    close_after,
                    Some("Renamed space".to_owned()),
                );
            }
            ModalAction::RenameWindow {
                window_id,
                new_name,
            } => {
                self.modal = None;
                let close_after = self.standalone_rename;
                spawn_exec_verb(
                    client,
                    tx,
                    BackendVerb::RenameWindow {
                        window_id,
                        new_name,
                    },
                    close_after,
                    Some("Renamed tab".to_owned()),
                );
            }
            ModalAction::KillSpace {
                name,
                remove_worktree_path,
            } => {
                self.modal = None;
                let c = Arc::clone(client);
                let tx = tx.clone();
                tokio::spawn(async move {
                    if let Err(e) = c.exec_verb(BackendVerb::KillSpace { name }).await {
                        let _ = tx.send(AppMessage::Error(e.to_string()));
                        return;
                    }
                    if let Some(path) = remove_worktree_path
                        && let Err(e) = c
                            .exec_verb(BackendVerb::RemoveWorktree {
                                path,
                                force: false,
                                delete_branch: false,
                                close_windows: Vec::new(),
                            })
                            .await
                    {
                        let _ = tx.send(AppMessage::Error(e.to_string()));
                    }
                    if let Ok(spaces) = c.load_spaces().await {
                        let exited = c.load_exited().await.map(|r| r.exited).unwrap_or_default();
                        let _ = tx.send(AppMessage::SpacesLoaded {
                            spaces: spaces.spaces,
                            exited,
                        });
                    }
                });
            }
            ModalAction::RemoveWorktree {
                path,
                force,
                delete_branch,
            } => {
                self.modal = None;
                let c = Arc::clone(client);
                let tx = tx.clone();
                let spaces = self.spaces.spaces.clone();
                let (_, cwd) = self.current_session_and_cwd();
                tokio::spawn(async move {
                    match c
                        .exec_verb(BackendVerb::RemoveWorktree {
                            path,
                            force,
                            delete_branch,
                            close_windows: Vec::new(),
                        })
                        .await
                    {
                        Ok(_) => {
                            let _ = tx.send(AppMessage::VerbFinished {
                                close_after: false,
                                refresh_spaces: false,
                                refresh_worktrees: true,
                                toast: Some("Removed worktree".to_owned()),
                            });
                            load_all_worktrees_inner(&c, &tx, spaces, cwd).await;
                        }
                        Err(e) => {
                            let _ = tx.send(AppMessage::Error(e.to_string()));
                        }
                    }
                });
            }
        }
    }

    fn open_hook_detail_modal(
        &mut self,
        explicit_session: Option<String>,
        pane_id: String,
        client: &Arc<TuiRpcClient>,
        tx: &mpsc::UnboundedSender<AppMessage>,
    ) {
        let (found_session, pane_num) = self.find_pane_session_and_num(&pane_id);
        let session = explicit_session
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(found_session);
        self.modal = Some(ModalState::HookDetail {
            pane_id: pane_id.clone(),
            detail: None,
            loading: true,
            scroll: 0,
        });
        let c = Arc::clone(client);
        let tx = tx.clone();
        tokio::spawn(async move {
            match c.load_hook_detail(session, pane_num).await {
                Ok(res) => {
                    let _ = tx.send(AppMessage::HookDetailLoaded {
                        pane_id,
                        detail: res.detail,
                    });
                }
                Err(e) => {
                    let _ = tx.send(AppMessage::Error(e.to_string()));
                }
            }
        });
    }
}

fn spawn_load_spaces(client: &Arc<TuiRpcClient>, tx: &mpsc::UnboundedSender<AppMessage>) {
    let c = Arc::clone(client);
    let tx = tx.clone();
    tokio::spawn(async move {
        match c.load_spaces().await {
            Ok(spaces_res) => {
                let exited = c.load_exited().await.map(|r| r.exited).unwrap_or_default();
                let _ = tx.send(AppMessage::SpacesLoaded {
                    spaces: spaces_res.spaces,
                    exited,
                });
            }
            Err(e) => {
                let _ = tx.send(AppMessage::Error(e.to_string()));
            }
        }
    });
}

fn spawn_load_outcomes(client: &Arc<TuiRpcClient>, tx: &mpsc::UnboundedSender<AppMessage>) {
    let c = Arc::clone(client);
    let tx = tx.clone();
    tokio::spawn(async move {
        match c.load_outcomes().await {
            Ok(res) => {
                let _ = tx.send(AppMessage::OutcomesLoaded(res.outcomes));
            }
            Err(e) => {
                let _ = tx.send(AppMessage::Error(e.to_string()));
            }
        }
    });
}

fn spawn_load_harnesses(client: &Arc<TuiRpcClient>, tx: &mpsc::UnboundedSender<AppMessage>) {
    let c = Arc::clone(client);
    let tx = tx.clone();
    tokio::spawn(async move {
        match c.load_harnesses().await {
            Ok(res) => {
                let _ = tx.send(AppMessage::HarnessesLoaded(res.harnesses));
            }
            Err(e) => {
                let _ = tx.send(AppMessage::Error(e.to_string()));
            }
        }
    });
}

fn spawn_load_shared(
    client: &Arc<TuiRpcClient>,
    tx: &mpsc::UnboundedSender<AppMessage>,
    dir: Option<String>,
) {
    let c = Arc::clone(client);
    let tx = tx.clone();
    tokio::spawn(async move {
        match c.load_shared(dir).await {
            Ok(res) => {
                let _ = tx.send(AppMessage::SharedLoaded(res.snapshot));
            }
            Err(e) => {
                let _ = tx.send(AppMessage::Error(e.to_string()));
            }
        }
    });
}

fn spawn_load_conversations(
    client: &Arc<TuiRpcClient>,
    tx: &mpsc::UnboundedSender<AppMessage>,
    refresh: bool,
    include_archived: bool,
) {
    let c = Arc::clone(client);
    let tx = tx.clone();
    tokio::spawn(async move {
        match c.load_conversations(refresh, include_archived).await {
            Ok(res) => {
                let _ = tx.send(AppMessage::ConversationsLoaded {
                    entries: res.snapshot.conversations,
                    indexed_messages: res.snapshot.indexed_messages,
                    pending_sources: res.snapshot.pending_sources,
                });
            }
            Err(e) => {
                let _ = tx.send(AppMessage::Error(e.to_string()));
            }
        }
    });
}

fn spawn_load_all_worktrees(
    client: &Arc<TuiRpcClient>,
    tx: &mpsc::UnboundedSender<AppMessage>,
    spaces: Vec<Space>,
    fallback_cwd: String,
) {
    let c = Arc::clone(client);
    let tx = tx.clone();
    tokio::spawn(async move {
        load_all_worktrees_inner(&c, &tx, spaces, fallback_cwd).await;
    });
}

async fn load_all_worktrees_inner(
    client: &TuiRpcClient,
    tx: &mpsc::UnboundedSender<AppMessage>,
    mut spaces: Vec<Space>,
    fallback_cwd: String,
) {
    if spaces.is_empty()
        && let Ok(res) = client.load_spaces().await
    {
        spaces = res.spaces;
        let exited = client
            .load_exited()
            .await
            .map(|r| r.exited)
            .unwrap_or_default();
        let _ = tx.send(AppMessage::SpacesLoaded {
            spaces: spaces.clone(),
            exited,
        });
    }

    // Gather unique candidate repo roots / CWDs from all spaces, panes, and fallback cwd.
    let mut dirs: Vec<String> = Vec::new();
    let mut seen_dirs: HashSet<String> = HashSet::new();
    let mut push_dir = |d: &str| {
        let trimmed = d.trim();
        if !trimmed.is_empty() && seen_dirs.insert(trimmed.to_owned()) {
            dirs.push(trimmed.to_owned());
        }
    };
    push_dir(&fallback_cwd);
    for sp in &spaces {
        if let Some(g) = &sp.git {
            push_dir(&g.main_repo_root);
            push_dir(&g.repo_root);
        }
        push_dir(&sp.worktree_path);
        push_dir(&sp.cwd);
        for w in &sp.windows {
            push_dir(&w.worktree_path);
        }
        for p in &sp.panes {
            if let Some(g) = &p.git {
                push_dir(&g.main_repo_root);
                push_dir(&g.repo_root);
            }
            push_dir(&p.cwd);
        }
    }

    let mut by_path: BTreeMap<String, WorktreeEntry> = BTreeMap::new();
    for dir in dirs {
        if let Ok(res) = client.load_worktrees(Some(dir)).await {
            for wt in res.worktrees {
                let key = wt.path.trim().to_owned();
                if key.is_empty() {
                    continue;
                }
                by_path.entry(key).or_insert(wt);
            }
        }
    }

    // Fallback to inspect_worktree_context if worktree.list returned nothing.
    if by_path.is_empty()
        && !fallback_cwd.trim().is_empty()
        && let Ok(res) = client.inspect_worktree_context(fallback_cwd).await
        && let Some(ctx) = res.context
    {
        let _ = tx.send(AppMessage::WorktreeContextLoaded(ctx));
        return;
    }

    // Enrich worktrees with live open_spaces / open_window_count / is_current from spaces.
    for wt in by_path.values_mut() {
        let wt_path = wt.path.trim_end_matches('/');
        let mut open_spaces: Vec<String> = Vec::new();
        let mut open_windows: HashSet<String> = HashSet::new();
        for sp in &spaces {
            let mut sp_uses = sp.cwd.trim_end_matches('/') == wt_path
                || sp.worktree_path.trim_end_matches('/') == wt_path
                || sp
                    .git
                    .as_ref()
                    .is_some_and(|g| g.repo_root.trim_end_matches('/') == wt_path);
            for w in &sp.windows {
                if w.worktree_path.trim_end_matches('/') == wt_path {
                    sp_uses = true;
                    open_windows.insert(w.id.clone());
                }
            }
            for p in &sp.panes {
                if p.cwd.trim_end_matches('/') == wt_path
                    || p.git
                        .as_ref()
                        .is_some_and(|g| g.repo_root.trim_end_matches('/') == wt_path)
                {
                    sp_uses = true;
                    if !p.window_id.is_empty() {
                        open_windows.insert(p.window_id.clone());
                    }
                    if wt.git.is_none() && p.git.is_some() {
                        wt.git = p.git.clone();
                    }
                }
            }
            if sp_uses {
                if sp.is_current {
                    wt.is_current = true;
                }
                if wt.git.is_none() && sp.git.is_some() {
                    wt.git = sp.git.clone();
                }
                if !open_spaces.contains(&sp.name) {
                    open_spaces.push(sp.name.clone());
                }
            }
        }
        if !open_spaces.is_empty() {
            wt.open_spaces = open_spaces;
        }
        if !open_windows.is_empty() {
            wt.open_window_count = open_windows.len() as u32;
            wt.open_window_ids = open_windows.into_iter().collect();
        }
    }

    let _ = tx.send(AppMessage::WorktreesLoaded(by_path.into_values().collect()));
}

fn spawn_load_telemetry(
    client: &Arc<TuiRpcClient>,
    tx: &mpsc::UnboundedSender<AppMessage>,
    force: bool,
) {
    let c = Arc::clone(client);
    let tx = tx.clone();
    tokio::spawn(async move {
        match c.load_telemetry(force).await {
            Ok(res) => {
                let _ = tx.send(AppMessage::TelemetryLoaded(res.snapshot));
            }
            Err(e) => {
                let _ = tx.send(AppMessage::Error(e.to_string()));
            }
        }
    });
}

fn spawn_load_usage(
    client: &Arc<TuiRpcClient>,
    tx: &mpsc::UnboundedSender<AppMessage>,
    force: bool,
    window_days: Option<u32>,
) {
    let c = Arc::clone(client);
    let tx = tx.clone();
    tokio::spawn(async move {
        match c.load_usage(force, window_days).await {
            Ok(res) => {
                let _ = tx.send(AppMessage::UsageLoaded(res.report));
            }
            Err(e) => {
                let _ = tx.send(AppMessage::Error(e.to_string()));
            }
        }
    });
}

fn spawn_load_limits(
    client: &Arc<TuiRpcClient>,
    tx: &mpsc::UnboundedSender<AppMessage>,
    force: bool,
) {
    let c = Arc::clone(client);
    let tx = tx.clone();
    tokio::spawn(async move {
        match c.load_usage_limits(force).await {
            Ok(res) => {
                let _ = tx.send(AppMessage::LimitsLoaded {
                    snapshot: res.snapshot,
                    force,
                });
            }
            Err(e) => {
                let _ = tx.send(AppMessage::Error(e.to_string()));
            }
        }
    });
}

fn spawn_exec_verb(
    client: &Arc<TuiRpcClient>,
    tx: &mpsc::UnboundedSender<AppMessage>,
    verb: BackendVerb,
    close_after: bool,
    toast: Option<String>,
) {
    let c = Arc::clone(client);
    let tx = tx.clone();
    tokio::spawn(async move {
        match c.exec_verb(verb).await {
            Ok(_) => {
                let _ = tx.send(AppMessage::VerbFinished {
                    close_after,
                    refresh_spaces: !close_after,
                    refresh_worktrees: false,
                    toast,
                });
                if !close_after && let Ok(spaces) = c.load_spaces().await {
                    let exited = c.load_exited().await.map(|r| r.exited).unwrap_or_default();
                    let _ = tx.send(AppMessage::SpacesLoaded {
                        spaces: spaces.spaces,
                        exited,
                    });
                }
            }
            Err(e) => {
                let _ = tx.send(AppMessage::Error(e.to_string()));
            }
        }
    });
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// RAII guard restoring terminal raw mode and leaving alternate screen on drop.
struct TerminalGuard;

impl TerminalGuard {
    fn enter() -> Result<Self> {
        enable_raw_mode().context("enable terminal raw mode")?;
        execute!(io::stdout(), EnterAlternateScreen).context("enter alternate screen")?;
        Ok(Self)
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        let _ = disable_raw_mode();
        let _ = execute!(io::stdout(), LeaveAlternateScreen);
    }
}

/// Runs the interactive Ratatui event loop connected to `spacesd` over UDS.
pub async fn run(opts: LaunchOptions) -> Result<()> {
    let client = Arc::new(TuiRpcClient::connect_dir(opts.spaces_dir.as_deref()).await?);
    let mut event_rx = client
        .take_event_receiver()
        .await
        .expect("fresh client has event receiver");
    let _ = client.subscribe_events().await;

    let _guard = TerminalGuard::enter()?;
    let backend = CrosstermBackend::new(io::stdout());
    let mut terminal = Terminal::new(backend).context("initialize ratatui terminal")?;
    terminal.clear()?;

    let mut app = App::new(&opts);
    let mut kitty_icons = KittyIconSession::detect();
    app.conversations.kitty_icons = kitty_icons.is_enabled();
    app.inbox.kitty_icons = kitty_icons.is_enabled();
    let (msg_tx, mut msg_rx) = mpsc::unbounded_channel::<AppMessage>();

    // Kick off initial data fetches for the requested view.
    app.refresh_active_view(&client, &msg_tx, false);
    if app.standalone_rename {
        spawn_load_spaces(&client, &msg_tx);
    }

    // Dedicated OS thread reading crossterm events without blocking Tokio workers.
    let (term_tx, mut term_rx) = mpsc::unbounded_channel::<TermEvent>();
    let stop_reader = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stop_reader_bg = Arc::clone(&stop_reader);
    std::thread::spawn(move || {
        while !stop_reader_bg.load(std::sync::atomic::Ordering::Relaxed) {
            if event::poll(Duration::from_millis(50)).unwrap_or(false)
                && let Ok(ev) = event::read()
                && term_tx.send(ev).is_err()
            {
                break;
            }
        }
    });

    let mut poll_tick = tokio::time::interval(Duration::from_millis(1500));
    poll_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    while !app.should_quit {
        if kitty_icons.is_enabled() {
            match app.active_view {
                InitialView::Conversations => {
                    let agents = app.conversations.active_agents();
                    let _ = kitty_icons
                        .sync_agents(&mut io::stdout(), agents.iter().map(String::as_str));
                }
                InitialView::Inbox => {
                    let agents = app.inbox.active_agents();
                    let _ = kitty_icons
                        .sync_agents(&mut io::stdout(), agents.iter().map(String::as_str));
                }
                _ => {}
            }
        }
        terminal.draw(|frame| app.render(frame))?;

        tokio::select! {
            Some(ev) = term_rx.recv() => {
                if let TermEvent::Key(key) = ev {
                    app.handle_key(key, &client, &msg_tx);
                }
            }
            Some(msg) = msg_rx.recv() => {
                app.apply_message(msg);
            }
            Some(_daemon_ev) = event_rx.recv() => {
                if matches!(app.active_view, InitialView::Spaces | InitialView::Tabs | InitialView::Inbox) {
                    spawn_load_spaces(&client, &msg_tx);
                }
            }
            _ = poll_tick.tick() => {
                match app.active_view {
                    InitialView::Spaces => spawn_load_spaces(&client, &msg_tx),
                    InitialView::Tabs => {
                        spawn_load_spaces(&client, &msg_tx);
                        if app.tabs.monitor_open {
                            spawn_load_telemetry(&client, &msg_tx, false);
                        }
                    }
                    InitialView::Inbox => {
                        spawn_load_spaces(&client, &msg_tx);
                        spawn_load_outcomes(&client, &msg_tx);
                    }
                    _ => {}
                }
            }
        }
    }

    let _ = kitty_icons.cleanup(&mut io::stdout());
    stop_reader.store(true, std::sync::atomic::Ordering::Relaxed);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::backend::TestBackend;

    #[test]
    fn initial_view_parses_all_aliases() {
        assert_eq!(InitialView::from_name("spaces"), Some(InitialView::Spaces));
        assert_eq!(InitialView::from_name("popup"), Some(InitialView::Spaces));
        assert_eq!(InitialView::from_name("tabs"), Some(InitialView::Tabs));
        assert_eq!(InitialView::from_name("inbox"), Some(InitialView::Inbox));
        assert_eq!(
            InitialView::from_name("conversations"),
            Some(InitialView::Conversations)
        );
        assert_eq!(InitialView::from_name("shared"), Some(InitialView::Shared));
        assert_eq!(
            InitialView::from_name("worktrees"),
            Some(InitialView::Worktrees)
        );
        assert_eq!(InitialView::from_name("agents"), Some(InitialView::Agents));
        assert_eq!(InitialView::from_name("usage"), Some(InitialView::Usage));
        assert_eq!(InitialView::from_name("unknown"), None);
    }

    #[test]
    fn app_renders_every_view_on_test_backend_with_nav_bar() {
        for view in InitialView::ALL {
            let opts = LaunchOptions {
                initial_view: view,
                ..Default::default()
            };
            let mut app = App::new(&opts);
            app.apply_message(AppMessage::SpacesLoaded {
                spaces: vec![Space {
                    name: "alpha".into(),
                    id: "$1".into(),
                    is_current: true,
                    ..Default::default()
                }],
                exited: Vec::new(),
            });

            let backend = TestBackend::new(100, 30);
            let mut terminal = Terminal::new(backend).expect("terminal");
            terminal.draw(|frame| app.render(frame)).expect("draw");
            let buf = terminal.backend().buffer();
            let row0: String = (0..100).map(|x| buf[(x, 0)].symbol()).collect();
            assert!(
                row0.contains("F1 Spaces"),
                "view {view:?} should render the F1..F8 nav bar on row 0: {row0}"
            );
        }
    }

    #[test]
    fn standalone_rename_bar_renders_on_one_line_terminal() {
        let opts = LaunchOptions {
            rename_space: true,
            ..Default::default()
        };
        let mut app = App::new(&opts);
        app.apply_message(AppMessage::SpacesLoaded {
            spaces: vec![Space {
                name: "spaces-dev".into(),
                id: "$1".into(),
                is_current: true,
                ..Default::default()
            }],
            exited: Vec::new(),
        });

        let backend = TestBackend::new(80, 1);
        let mut terminal = Terminal::new(backend).expect("terminal");
        terminal.draw(|frame| app.render(frame)).expect("draw");
        let buf = terminal.backend().buffer();
        let row: String = (0..80).map(|x| buf[(x, 0)].symbol()).collect();
        assert!(
            row.contains("spaces-dev"),
            "expected current space name in 1-line bar: {row}"
        );
    }
}
