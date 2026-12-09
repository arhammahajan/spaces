# Profile System Refactor Plan

This document outlines a phased plan to refactor the `spaces` profile system in `packages/spacesd/src/plugins/` from a centralized shadow-home/overlay layer into a **plugin-owned, validated `ProfileStore`** architecture—adapting the strongest patterns from `t3code` (per-driver isolation + typed registry), `agent-orchestrator` (safe overlay lifecycle + account kinds), `diri` (`CLAUDE_SECURESTORAGE_CONFIG_DIR` + quota headroom ranking), and `monocode` (conflicting env neutralization + atomic transcript transfer).

---

## 1. Goals & Non-Goals

### Goals
- **Single source of truth (`ProfileStore`)**: replace the three independent directory scanners with one validated store supporting `list`, `get`, `upsert`, `remove`, and `validate`.
- **Plugin-owned isolation**: move agent-specific overlay tables, shared-home relative paths, and restore-script quirks out of shared infrastructure (`profiles.ts`, `overlay.ts`, `daemon.ts`) onto each `HarnessPlugin`.
- **Clean multi-account isolation in parallel panes**: keep simultaneous multi-account tmux panes working while eliminating unnecessary `$HOME` overrides wherever a CLI supports native isolation flags/env vars.
- **No personal setup baked into core**: move hardcoded dotfiles paths (`~/dev/dots`, `~/dots`, `~/.dotfiles`) and `router: true` defaults into explicit user configuration (`~/.spaces/config.json`).
- **First-class CLI & diagnostics**: add `spaces profile` commands (`list`, `create`, `show`, `rm`, `doctor`) so malformed `profile.json` files surface actionable errors instead of failing silently.
- **Backwards compatibility**: keep the existing `~/.spaces/profiles/<agent>/<name>/profile.json` + `home/` on-disk layout readable without a breaking migration.

### Non-Goals
- Adopting Effect-TS or long-lived in-process `ProviderInstance` runtime scopes (`spaces` launches interactive PTY/tmux processes).
- Global credential-file swapping (e.g., swapping `~/.codex/auth.json` in place), which breaks parallel panes running two accounts of the same agent concurrently.
- External secret vault integrations (1Password, etc.) in the initial phases.

---

## 2. Current Pain Points

| Issue | Current Location(s) |
| --- | --- |
| 3 separate disk-profile scanners | [`packages/spacesd/src/backend/service.ts`](../packages/spacesd/src/backend/service.ts), [`packages/spacesd/src/telemetry/usage-collector.ts`](../packages/spacesd/src/telemetry/usage-collector.ts), [`packages/spacesd/src/conversations/service.ts`](../packages/spacesd/src/conversations/service.ts) |
| Per-agent profile metadata split across 3 files | `providers/*.ts`, `DEFAULT_SHARED_HOME_RELS` in [`profiles.ts`](../packages/spacesd/src/plugins/profiles.ts), `AGENT_CONFIG_LINKS` in [`overlay.ts`](../packages/spacesd/src/plugins/overlay.ts) |
| Daemon re-loads profile & special-cases `BASH_ENV` | [`packages/spacesd/src/server/daemon.ts`](../packages/spacesd/src/server/daemon.ts) (lines 2712–2750) |
| Hardcoded personal dotfiles & `router: true` default | [`profiles.ts`](../packages/spacesd/src/plugins/profiles.ts), [`overlay.ts`](../packages/spacesd/src/plugins/overlay.ts) |
| `realHomeDir()` unwraps via `"/.spaces/"` substring | [`profiles.ts`](../packages/spacesd/src/plugins/profiles.ts) (breaks when `SPACES_DIR` is customized) |
| Overlay never prunes stale symlinks or sets `0700` | [`overlay.ts`](../packages/spacesd/src/plugins/overlay.ts) |
| Conflicting API-key env vars can silently hijack subscription profiles | [`helpers/launch.ts`](../packages/spacesd/src/plugins/helpers/launch.ts), `providers/claude/`, `providers/codex/` |
| Silent JSON parse failures; no profile CLI | [`profiles.ts`](../packages/spacesd/src/plugins/profiles.ts), [`crates/spaces-cli/src/main.rs`](../crates/spaces-cli/src/main.rs) |

---

## 3. Target Architecture

### 3.1 `ProfileStore` (`packages/spacesd/src/plugins/profile-store.ts`)

A single module owns reading, validating, listing, and mutating `~/.spaces/profiles/<agent>/<name>/profile.json`:

```ts
export type ProfileKind = "subscription" | "api_key" | "router" | "custom";

export type ProfileIsolationMode = "isolated" | "auth_overlay" | "credential_only";

export interface HarnessProfileConfig {
  agent: string;
  name: string;
  displayName?: string;
  enabled: boolean;
  kind: ProfileKind; // default: inferred ("router" if router===true, else "subscription")
  isolationMode?: ProfileIsolationMode; // plugin-interpreted default
  binaryPath?: string;
  homePath?: string;
  shadowHomePath?: string;
  env: Record<string, string>;
  prependArgs: string[];
  router: boolean;
  overlay?: boolean;
}

export interface ProfileDiagnostic {
  agent: string;
  name: string;
  path: string;
  severity: "error" | "warning";
  code:
    | "invalid_json"
    | "unknown_agent"
    | "invalid_field"
    | "disabled"
    | "dangling_symlink"
    | "insecure_permissions"
    | "symlinked_auth_file";
  message: string;
}

export interface ProfileStore {
  list(opts?: { agent?: string; includeDisabled?: boolean }): HarnessProfileConfig[];
  get(agent: string, name: string): HarnessProfileConfig | null;
  resolveEffective(agent: string, name?: string): {
    profile: HarnessProfileConfig | null;
    isExplicit: boolean;
  };
  upsert(profile: HarnessProfileConfig): void;
  remove(agent: string, name: string, opts?: { purgeHome?: boolean }): void;
  validate(opts?: { agent?: string; name?: string }): ProfileDiagnostic[];
}
```

- All consumers (`backend/service.ts`, `telemetry/usage-collector.ts`, `telemetry/limits-collector.ts`, `conversations/service.ts`, `helpers/launch.ts`, and all provider plugins) read exclusively through `ProfileStore`.
- Fix `realHomeDir()` to check `SPACES_DIR` (when set) in addition to `/.spaces/` so custom `SPACES_DIR` paths unwrap reliably.

### 3.2 Plugin-Owned Isolation & Home Preparation

Extend `HarnessPlugin` in [`packages/spacesd/src/plugins/types.ts`](../packages/spacesd/src/plugins/types.ts):

```ts
export interface ProfilePrepareContext {
  profile: HarnessProfileConfig | null;
  launch: InteractiveLaunchSpec;
  realHome: string;
  spacesDir: string;
  env: Record<string, string | undefined>;
}

export interface ProfileOverlayRule {
  /** Path relative to shadowHome / profile home. */
  destRel: string;
  /** Candidate source paths (relative to realHome or configured dotfiles roots). */
  sourceCandidates: string[];
  kind: "file" | "dir";
  /** Never symlink this path even if present in realHome (e.g. auth.json, .credentials.json). */
  privateOnly?: boolean;
}
```

On `HarnessPlugin`:
- Optional `prepareProfileHome?(ctx: ProfilePrepareContext): void` — called by `daemon.ts` once after `buildInteractiveLaunch()`. Replaces the ad-hoc `mkdirSync` + `loadEffectiveProfileConfig` + `materializeShadowConfigOverlay` + `ensureRestoreEnvScript` block in `daemon.ts`.
- Optional `profileHomeLayout?` on `StandardLaunchConfig` (so the 20+ standard `shadowVar` plugins declare their `sharedHomeRel` and `overlayRules` right next to `shadowVar` instead of in global maps in `profiles.ts` and `overlay.ts`).
- `InteractiveLaunchSpec` carries any resolved `profile` / `overlay` / `env` mutations so `daemon.ts` never reloads `profile.json`.

### 3.3 Hardened Overlay Helper (`packages/spacesd/src/plugins/helpers/overlay.ts`)

Keep a small, generic, agent-agnostic overlay helper that plugins opt into:
1. Enforce `0700` permissions on created profile root and `home/` directories.
2. **Never symlink private auth files** (explicit deny-list per plugin, e.g. `auth.json`, `auth.lock`, `.credentials.json`); verify with `lstatSync` that existing auth files are regular files, not symlinks.
3. **Prune dangling managed symlinks**: track or detect symlinks inside the profile home pointing to `realHome` / configured dotfiles roots that no longer exist, and remove them on prepare.
4. **Never clobber non-empty per-profile files** (preserving current safety behavior).

### 3.4 Provider-Specific Isolation Upgrades

| Provider | Target Isolation Strategy |
| --- | --- |
| **Claude** ([`providers/claude/index.ts`](../packages/spacesd/src/plugins/providers/claude/index.ts)) | Never override `HOME`. Set `CLAUDE_CONFIG_DIR` (in `isolated` / `auth_overlay` mode) **and** `CLAUDE_SECURESTORAGE_CONFIG_DIR` to a `0700` per-profile directory so macOS Keychain / `.credentials.json` never collide. Support `credential_only` mode (share `~/.claude`, isolate only `CLAUDE_SECURESTORAGE_CONFIG_DIR`). Strip inherited host-session vars (`CLAUDECODE`, `CLAUDE_CODE_SSE_PORT`, `CLAUDE_CODE_ENTRYPOINT`) and neutralize `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN` when `kind === "subscription"`. |
| **Codex** ([`providers/codex/index.ts`](../packages/spacesd/src/plugins/providers/codex/index.ts)) | Set `CODEX_HOME`. Support `isolationMode: "auth_overlay"` (share `sessions`, `skills`, `plugins`, `sqlite`, `worktrees` via symlinks to `~/.codex`; keep `auth.json`, `auth.lock`, `models_cache.json` strictly private) alongside `"isolated"`. Neutralize `OPENAI_API_KEY` / `CODEX_API_KEY` when `kind === "subscription"`. |
| **Antigravity** ([`providers/antigravity.ts`](../packages/spacesd/src/plugins/providers/antigravity.ts)) | Test whether interactive `agy` honors `--gemini-dir <profileDir> --app-data-dir antigravity-acp` + `GEMINI_HOME` + `AGY_ACP_FORCE_FILE_STORAGE=1` (as in `t3code`). If yes, drop shadow-`HOME` and `BASH_ENV` completely. If interactive `agy` still requires shadow-`HOME`, move `ensureRestoreEnvScript` inside `AntigravityPlugin.prepareProfileHome()` so `daemon.ts` and `profiles.ts` have zero `BASH_ENV` knowledge. |
| **Other 25+ CLIs** | Declare `shadowVar`, `sharedHomeRel`, and `overlayRules` directly in each plugin's `StandardLaunchConfig` (no global tables). |

### 3.5 Global User Config (`~/.spaces/config.json`)

Decouple personal machine conventions from core code:

```json
{
  "profiles": {
    "defaultRouter": false,
    "routerEnvFile": "~/.config/ai/model-router.env",
    "dotfilesRoots": ["~/dev/dots"],
    "extraOverlaySources": {}
  }
}
```

- When `~/.spaces/config.json` is absent, `defaultRouter` defaults to `false` (or `true` only if `routerEnvFile` exists—see Open Questions) and `dotfilesRoots` is empty, linking only from standard user paths (`~/.claude`, `~/.codex`, `~/.gemini`, `~/.config/...`).

### 3.6 Quota Headroom & Account Kinds

In [`packages/spacesd/src/telemetry/limits-collector.ts`](../packages/spacesd/src/telemetry/limits-collector.ts):
- Skip remote quota probes for profiles with `kind === "api_key"` or `kind === "router"` (avoids wasted probes and noisy `missing_credentials` errors).
- Compute a normalized headroom score per profile from active rate-limit windows and tag the best available profile with `recommended: true` / `"most_room"` (when ≥20% more headroom than the active/default profile) for TUI and CLI display.

### 3.7 CLI & RPC Surface

Add RPC methods in `packages/spacesd` (`profile.list`, `profile.get`, `profile.upsert`, `profile.remove`, `profile.doctor`) and a `spaces profile` subcommand in [`crates/spaces-cli/src/main.rs`](../crates/spaces-cli/src/main.rs):

```sh
spaces profile list [--agent <id>] [--all] [--json]
spaces profile show <agent> <name>
spaces profile create <agent> <name> [--kind subscription|api_key|router] [--isolation isolated|auth_overlay|credential_only] [--display-name "..."]
spaces profile rm <agent> <name> [--purge-home]
spaces profile doctor [--agent <id>] [--fix]
```

*(Phase 5 stretch)* Add `spaces handoff <pane-or-thread> --profile <target>` with atomic transcript transfer (copy subagent logs + file-history first, root `.jsonl` / rollout file last) for switching a rate-limited pane onto a profile with more headroom.

---

## 4. Phased Implementation Plan

### Phase 1 — Unified `ProfileStore` & Schema Validation
- **Create**: `packages/spacesd/src/plugins/profile-store.ts` (+ unit tests).
- **Update**:
  - [`packages/spacesd/src/plugins/types.ts`](../packages/spacesd/src/plugins/types.ts): add `ProfileKind`, `ProfileIsolationMode`, `ProfileDiagnostic`.
  - [`packages/spacesd/src/plugins/profiles.ts`](../packages/spacesd/src/plugins/profiles.ts): fix `realHomeDir()` for custom `SPACES_DIR`; keep thin compatibility re-exports pointing to `ProfileStore` while migrating callers.
  - Replace duplicate scanners in:
    - [`packages/spacesd/src/backend/service.ts`](../packages/spacesd/src/backend/service.ts) (`discoverDiskProfiles`)
    - [`packages/spacesd/src/telemetry/usage-collector.ts`](../packages/spacesd/src/telemetry/usage-collector.ts) (`discoverNamedProfiles`)
    - [`packages/spacesd/src/telemetry/limits-collector.ts`](../packages/spacesd/src/telemetry/limits-collector.ts)
    - [`packages/spacesd/src/conversations/service.ts`](../packages/spacesd/src/conversations/service.ts)
- **Verify**: `bun run typecheck && bun run test:spacesd`. Zero behavior change for existing valid profiles; malformed `profile.json` now reported by `ProfileStore.validate()`.

### Phase 2 — Plugin-Owned Isolation & Hardened Overlay
- **Create**: `packages/spacesd/src/plugins/helpers/overlay.ts` with `0700` enforcement, private-file deny-list, and dangling-symlink pruning.
- **Update**:
  - [`packages/spacesd/src/plugins/types.ts`](../packages/spacesd/src/plugins/types.ts): add `prepareProfileHome?` to `HarnessPlugin`.
  - [`packages/spacesd/src/plugins/helpers/launch.ts`](../packages/spacesd/src/plugins/helpers/launch.ts): support `profileHomeLayout` (`sharedHomeRel`, `overlayRules`, `privateFiles`, `subscriptionUnsets`) and default `prepareProfileHome` helper.
  - Migrate entries from `DEFAULT_SHARED_HOME_RELS` and `AGENT_CONFIG_LINKS` into each provider plugin; delete the global tables from `profiles.ts` and `overlay.ts`.
  - [`packages/spacesd/src/server/daemon.ts`](../packages/spacesd/src/server/daemon.ts): replace lines 2721–2750 with a single `plugin.prepareProfileHome?.(ctx)` call.
- **Verify**: port & expand [`packages/spacesd/src/plugins/overlay.test.ts`](../packages/spacesd/src/plugins/overlay.test.ts) to cover `0700` perms, dangling-symlink pruning, and private-file protection; run `bun run test:spacesd`.

### Phase 3 — Claude, Codex, Antigravity & Global Config Cleanup
- **Claude** ([`packages/spacesd/src/plugins/providers/claude/index.ts`](../packages/spacesd/src/plugins/providers/claude/index.ts)):
  - Wire `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `credential_only` mode, host-session env stripping, and subscription API-key neutralization.
- **Codex** ([`packages/spacesd/src/plugins/providers/codex/index.ts`](../packages/spacesd/src/plugins/providers/codex/index.ts)):
  - Add `auth_overlay` layout (symlink shared dirs, enforce non-symlink `auth.json`/`auth.lock`/`models_cache.json`) and subscription API-key neutralization.
- **Antigravity** ([`packages/spacesd/src/plugins/providers/antigravity.ts`](../packages/spacesd/src/plugins/providers/antigravity.ts)):
  - Spike interactive `agy` with `--gemini-dir` + `GEMINI_HOME` + `AGY_ACP_FORCE_FILE_STORAGE=1`. Remove `BASH_ENV` if supported; otherwise keep `ensureRestoreEnvScript` private to `antigravity.ts`.
- **Global config**:
  - Introduce `~/.spaces/config.json` loader for `defaultRouter`, `routerEnvFile`, and `dotfilesRoots`; remove hardcoded `~/dev/dots` paths from core plugin code.
- **Limits**:
  - Skip quota probes for `api_key` / `router` profiles and add headroom recommendation metadata in [`limits-collector.ts`](../packages/spacesd/src/telemetry/limits-collector.ts).
- **Verify**: provider unit tests (`claude.test.ts`, `codex`, `antigravity-gemini.test.ts`) + live smoke test spawning two parallel Claude and Codex profiles in tmux panes.

### Phase 4 — `spaces profile` CLI & Daemon RPC
- **Update**:
  - `packages/types`: add RPC request/response types for `profile.*`.
  - `packages/spacesd/src/server/daemon.ts`: register `profile.list`, `profile.get`, `profile.upsert`, `profile.remove`, `profile.doctor` handlers.
  - `crates/spaces-cli`: add `Profile(ProfileArgs)` subcommand in [`main.rs`](../crates/spaces-cli/src/main.rs) + formatted table output and `--json` flag.
- **Verify**: `cargo test` in `crates/spaces-cli` + end-to-end CLI checks (`spaces profile list`, `spaces profile doctor`).

### Phase 5 (Optional) — Cross-Profile Transcript Handoff
- Add `transferSession?(opts: { sessionId: string; fromHome: string; toHome: string })` to `HarnessPlugin` (starting with Claude and Codex), using atomic ordering (subagents/attachments first, root transcript file last).
- Expose via `spaces handoff <thread> --profile <target>` to recover rate-limited panes without losing thread context.

---

## 5. Open Decisions Before Starting

1. **Default `router` behavior**: Should `router` default to `false` globally (and require `~/.spaces/config.json` `"defaultRouter": true` or `"router": true` per profile), or auto-enable only when `~/.config/ai/model-router.env` exists?
2. **Codex default isolation mode**: For newly created Codex profiles, should `isolationMode` default to `"auth_overlay"` (shared sessions/skills, private login) or `"isolated"` (current behavior)?
3. **Claude default isolation mode**: Keep `"isolated"` (`CLAUDE_CONFIG_DIR` + `CLAUDE_SECURESTORAGE_CONFIG_DIR`) as default, or prefer `"credential_only"` (shared `~/.claude`, private `CLAUDE_SECURESTORAGE_CONFIG_DIR`)?
4. **Antigravity interactive `agy` check**: Run a quick local test of `agy --gemini-dir <tmp> --app-data-dir antigravity-acp` with `AGY_ACP_FORCE_FILE_STORAGE=1` before Phase 3 to confirm whether `BASH_ENV` can be retired completely.
