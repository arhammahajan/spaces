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
}

/// Arguments for `spaces shared` shorthand.
#[derive(Debug, Args, Clone, Default)]
pub struct SharedArgs {
    /// Optional shared assets directory override
    #[arg(long, value_name = "PATH")]
    pub dir: Option<String>,
}

pub async fn run_tui(spaces_dir: Option<PathBuf>, args: TuiArgs) -> Result<()> {
    let Some(initial_view) = InitialView::from_name(&args.view) else {
        bail!(
            "unknown TUI view '{}'; expected one of: spaces, tabs, inbox, conversations, shared, worktrees, agents, usage",
            args.view
        );
    };
    spaces_tui::run(LaunchOptions {
        spaces_dir,
        initial_view,
        open_new_modal: args.new,
        rename_space: args.rename_space,
        rename_window: args.rename_window,
        shared_dir: args.dir,
        monitor: args.monitor,
        ..Default::default()
    })
    .await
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
