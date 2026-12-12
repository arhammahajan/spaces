pub mod attach;
pub mod daemon;
pub mod doctor;
pub mod handoff;
pub mod hooks;
pub mod ls;
pub mod next;
pub mod panes;
pub mod profile;
pub mod prompt;
pub mod resurrect;
pub mod search;
pub mod shell_init;
pub mod shim;
pub mod space;
pub mod spawn;
pub mod status;
pub mod status_bar;
pub mod tui;
pub mod wait;

use spaces_types::{LeaseOwner, LeaseOwnerKind, LeaseState};

/// Returns the default human owner identifier from `$USER` or `"human"`.
pub fn default_human_owner_id() -> String {
    std::env::var("USER")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "human".to_owned())
}

/// Formats a [`LeaseOwnerKind`] as lowercase wire/display text.
pub fn format_owner_kind(kind: LeaseOwnerKind) -> &'static str {
    match kind {
        LeaseOwnerKind::Human => "human",
        LeaseOwnerKind::Agent => "agent",
        LeaseOwnerKind::System => "system",
    }
}

/// Formats a [`LeaseOwner`] as `<kind>:<id>`.
pub fn format_lease_owner(owner: &LeaseOwner) -> String {
    format!("{}:{}", format_owner_kind(owner.kind), owner.id)
}

/// Formats a [`LeaseState`] as lowercase snake_case text.
pub fn format_lease_state(state: LeaseState) -> &'static str {
    match state {
        LeaseState::Unowned => "unowned",
        LeaseState::Owned => "owned",
        LeaseState::Draining => "draining",
        LeaseState::Cancelling => "cancelling",
        LeaseState::StoppingAndFlushing => "stopping_and_flushing",
    }
}

#[cfg(test)]
pub(crate) fn test_temp_dir(prefix: &str) -> std::path::PathBuf {
    // Keep Unix socket test paths well below macOS's 104-byte SUN_LEN limit
    // (`$TMPDIR` on macOS is ~50 bytes under `/var/folders/...`).
    let short_id = &uuid::Uuid::new_v4().simple().to_string()[..8];
    let dir = std::path::PathBuf::from("/tmp").join(format!("scli-{prefix}-{short_id}"));
    std::fs::create_dir_all(&dir).expect("create temp test dir");
    dir
}
