#!/usr/bin/env bash
# Build the unified Spaces Rust CLI/TUI binary and verify TypeScript workspaces.
set -euo pipefail

cd "$(dirname "$0")"

cargo build --release -p spaces-cli
ln -sf target/release/spaces ./spaces

echo "built ./target/release/spaces (linked at ./spaces)"
