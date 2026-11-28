use std::path::PathBuf;

use anyhow::{Result, bail};
use clap::Args;
use spaces_tui::{InitialView, LaunchOptions};

/// Arguments for `spaces tui`.
#[derive(Debug, Args, Clone, Default)]
pub struct TuiArgs {
    /// Initial view to open (spaces, tabs, inbox, conversations, shared, worktrees, agents, usage)
    #[arg(long, default_value = "spaces")]
    pub view: String,

    /// Immediately open the New Space / New Tab modal
    #[arg(long)]
    pub new: bool,

    /// Open the compact standalone space rename bar
    #[arg(long)]
    pub rename_space: bool,

    /// Open the compact standalone tab/window rename bar
    #[arg(long)]
    pub rename_window: bool,

    /// Open the embedded 7-panel abtop monitor inside the Tabs view
    #[arg(long)]
    pub monitor: bool,

    /// Optional shared assets directory override (used by the Shared view)
    #[arg(long, value_name = "PATH")]
    pub dir: Option<String>,

    /// Pre-populate the initial view's search/filter query
    #[arg(long)]
    pub query: Option<String>,

    /// Target space/session name to select on launch
    #[arg(long)]
    pub target: Option<String>,
}

/// Arguments for `spaces popup` shorthand.
#[derive(Debug, Args, Clone, Default)]
pub struct PopupArgs {
    /// Immediately open the New Space modal
    #[arg(long)]
    pub new: bool,

    /// Open the compact standalone space rename bar
    #[arg(long)]
    pub rename_space: bool,

    /// Open the compact standalone tab/window rename bar
    #[arg(long)]
    pub rename_window: bool,

    /// Pre-populate the spaces search filter
    #[arg(long)]
    pub query: Option<String>,

    /// Target space name to focus on launch
    #[arg(long)]
    pub target: Option<String>,
}

/// Arguments for `spaces tabs` shorthand.
#[derive(Debug, Args, Clone, Default)]
pub struct TabsArgs {
    /// Immediately open the New Tab modal
    #[arg(long)]
    pub new: bool,

    /// Open directly into the 7-panel abtop monitor
    #[arg(long)]
    pub monitor: bool,

    /// Target space/session name to inspect
    #[arg(short = 's', long)]
    pub session: Option<String>,

    /// Pre-populate the tabs search filter
    #[arg(short = 'q', long)]
    pub query: Option<String>,
}

/// Arguments for `spaces shared` shorthand.
#[derive(Debug, Args, Clone, Default)]
pub struct SharedArgs {
    /// Optional shared assets directory override
    #[arg(long, value_name = "PATH")]
    pub dir: Option<String>,
    // Note: `#[arg(long)] pub query: Option<String>` is ready to add here once
    // `main.rs` updates its `SharedArgs { dir: Some(ref d) }` test pattern to include `..`.
}

/// Arguments for `spaces conversations` shorthand.
#[allow(dead_code)] // Wired in main.rs after Step 12 Track A + B merge
#[derive(Debug, Args, Clone, Default)]
pub struct ConversationsArgs {
    /// Pre-populate the conversations search query
    #[arg(long)]
    pub query: Option<String>,
}

pub fn build_tui_launch_options(
    spaces_dir: Option<PathBuf>,
    args: TuiArgs,
) -> Result<LaunchOptions> {
    let Some(initial_view) = InitialView::from_name(&args.view) else {
        bail!(
            "unknown TUI view '{}'; expected one of: spaces, tabs, inbox, conversations, shared, worktrees, agents, usage",
            args.view
        );
    };
    Ok(LaunchOptions {
        spaces_dir,
        initial_view,
        open_new_modal: args.new,
        rename_space: args.rename_space,
        rename_window: args.rename_window,
        shared_dir: args.dir,
        monitor: args.monitor,
        initial_query: args.query,
        target_space: args.target,
        ..Default::default()
    })
}

#[allow(dead_code)] // Wired in main.rs after Step 12 Track A + B merge
pub fn build_popup_launch_options(spaces_dir: Option<PathBuf>, args: PopupArgs) -> LaunchOptions {
    LaunchOptions {
        spaces_dir,
        initial_view: InitialView::Spaces,
        open_new_modal: args.new,
        rename_space: args.rename_space,
        rename_window: args.rename_window,
        initial_query: args.query,
        target_space: args.target,
        ..Default::default()
    }
}

#[allow(dead_code)] // Wired in main.rs after Step 12 Track A + B merge
pub fn build_tabs_launch_options(spaces_dir: Option<PathBuf>, args: TabsArgs) -> LaunchOptions {
    LaunchOptions {
        spaces_dir,
        initial_view: InitialView::Tabs,
        open_new_modal: args.new,
        monitor: args.monitor,
        initial_query: args.query,
        target_space: args.session,
        ..Default::default()
    }
}

#[allow(dead_code)] // Wired in main.rs after Step 12 Track A + B merge
pub fn build_conversations_launch_options(
    spaces_dir: Option<PathBuf>,
    args: ConversationsArgs,
) -> LaunchOptions {
    LaunchOptions {
        spaces_dir,
        initial_view: InitialView::Conversations,
        initial_query: args.query,
        ..Default::default()
    }
}

#[allow(dead_code)] // Wired in main.rs after Step 12 Track A + B merge
pub fn build_shared_launch_options(
    spaces_dir: Option<PathBuf>,
    dir: Option<String>,
    query: Option<String>,
) -> LaunchOptions {
    LaunchOptions {
        spaces_dir,
        initial_view: InitialView::Shared,
        shared_dir: dir,
        initial_query: query,
        ..Default::default()
    }
}

pub async fn run_tui(spaces_dir: Option<PathBuf>, args: TuiArgs) -> Result<()> {
    let opts = build_tui_launch_options(spaces_dir, args)?;
    spaces_tui::run(opts).await
}

#[allow(dead_code)] // Wired in main.rs after Step 12 Track A + B merge
pub async fn run_popup(spaces_dir: Option<PathBuf>, args: PopupArgs) -> Result<()> {
    spaces_tui::run(build_popup_launch_options(spaces_dir, args)).await
}

#[allow(dead_code)] // Wired in main.rs after Step 12 Track A + B merge
pub async fn run_tabs(spaces_dir: Option<PathBuf>, args: TabsArgs) -> Result<()> {
    spaces_tui::run(build_tabs_launch_options(spaces_dir, args)).await
}

#[allow(dead_code)] // Wired in main.rs after Step 12 Track A + B merge
pub async fn run_conversations(spaces_dir: Option<PathBuf>, args: ConversationsArgs) -> Result<()> {
    spaces_tui::run(build_conversations_launch_options(spaces_dir, args)).await
}

#[allow(dead_code)] // Wired in main.rs after Step 12 Track A + B merge
pub async fn run_shared(
    spaces_dir: Option<PathBuf>,
    dir: Option<String>,
    query: Option<String>,
) -> Result<()> {
    spaces_tui::run(build_shared_launch_options(spaces_dir, dir, query)).await
}

pub async fn run_view(
    spaces_dir: Option<PathBuf>,
    initial_view: InitialView,
    open_new_modal: bool,
    rename_space: bool,
    rename_window: bool,
    monitor: bool,
    shared_dir: Option<String>,
) -> Result<()> {
    spaces_tui::run(LaunchOptions {
        spaces_dir,
        initial_view,
        open_new_modal,
        rename_space,
        rename_window,
        shared_dir,
        monitor,
        ..Default::default()
    })
    .await
}

#[cfg(test)]
mod tests {
    use clap::Parser;
    use spaces_tui::App;

    use super::*;

    #[derive(Debug, Parser)]
    struct TestPopupCli {
        #[command(flatten)]
        args: PopupArgs,
    }

    #[derive(Debug, Parser)]
    struct TestTabsCli {
        #[command(flatten)]
        args: TabsArgs,
    }

    #[derive(Debug, Parser)]
    struct TestConversationsCli {
        #[command(flatten)]
        args: ConversationsArgs,
    }

    #[test]
    fn parses_popup_tabs_and_conversations_flags_and_forwards_to_launch_options() {
        let popup =
            TestPopupCli::try_parse_from(["popup", "--new", "--query", "auth", "--target", "api"])
                .expect("parse popup");
        let popup_opts = build_popup_launch_options(None, popup.args);
        assert_eq!(popup_opts.initial_view, InitialView::Spaces);
        assert!(popup_opts.open_new_modal);
        assert_eq!(popup_opts.initial_query.as_deref(), Some("auth"));
        assert_eq!(popup_opts.target_space.as_deref(), Some("api"));

        let popup_app = App::new(&popup_opts);
        assert_eq!(popup_app.spaces.search_query, "auth");

        let tabs =
            TestTabsCli::try_parse_from(["tabs", "-s", "backend", "-q", "logs", "--monitor"])
                .expect("parse tabs");
        let tabs_opts = build_tabs_launch_options(None, tabs.args);
        assert_eq!(tabs_opts.initial_view, InitialView::Tabs);
        assert!(tabs_opts.monitor);
        assert_eq!(tabs_opts.target_space.as_deref(), Some("backend"));
        assert_eq!(tabs_opts.initial_query.as_deref(), Some("logs"));

        let tabs_app = App::new(&tabs_opts);
        assert_eq!(tabs_app.tabs.search_query, "logs");

        let convs = TestConversationsCli::try_parse_from(["conversations", "--query", "worktree"])
            .expect("parse conversations");
        let conv_opts = build_conversations_launch_options(None, convs.args);
        assert_eq!(conv_opts.initial_view, InitialView::Conversations);
        assert_eq!(conv_opts.initial_query.as_deref(), Some("worktree"));

        let conv_app = App::new(&conv_opts);
        assert_eq!(conv_app.conversations.search_query, "worktree");

        let shared_opts = build_shared_launch_options(
            None,
            Some("/tmp/skills".to_owned()),
            Some("mcp".to_owned()),
        );
        let shared_app = App::new(&shared_opts);
        assert_eq!(shared_app.shared.search_query, "mcp");
        assert_eq!(shared_app.shared_dir.as_deref(), Some("/tmp/skills"));
    }
}
