# Coding agent plugin architecture

`spaces` separates shared daemon, PTY, multiplexer, and TUI code from agent-specific behavior behind the `HarnessPlugin` interface in [`packages/spacesd/src/plugins/types.ts`](../packages/spacesd/src/plugins/types.ts). All 33 built-in provider plugins live in [`packages/spacesd/src/plugins/providers/`](../packages/spacesd/src/plugins/providers/) and are registered by `createDefaultPluginRegistry` in [`packages/spacesd/src/plugins/providers/index.ts`](../packages/spacesd/src/plugins/providers/index.ts).

## Shared and agent-specific boundaries

The daemon and Rust crates own all agent-agnostic infrastructure:

- **Multiplexer and PTY layers.** `packages/spacesd/src/drivers/` manages tmux sessions, windows, panes, and `@spaces_*` options behind `MultiplexerDriver`. `crates/spaces-pty` manages supervised PTY sessions, the 1 MiB replay ring, and OSC 7501 and OSC 7577 scanning.
- **Detection and hooks.** `packages/spacesd/src/detection/` runs the manifest screen engine (`manifests.json`), region parsers, regex compiler, title extractors, and 3-layer status arbitrator. `packages/spacesd/src/hooks/` ingests hook records, tracks background work, and produces status bar counts.
- **Storage and services.** `packages/spacesd/src/store/` owns the SQLite WAL schema. `packages/spacesd/src/conversations/` maintains the FTS5 conversation index. `packages/spacesd/src/telemetry/` collects process metrics, token usage, LiteLLM pricing, and quota windows. `packages/spacesd/src/git/`, `worktree/`, `forge/`, `resurrect/`, and `shared/` handle git state, worktrees, PR status, session snapshots, and shared MCP or skill discovery.
- **TUI and CLI.** `crates/spaces-tui` renders all views and `crates/spaces-cli` exposes all CLI commands over NDJSON-RPC 2.0.

Each `HarnessPlugin` implements only the behavior unique to its coding agent:

- **Identity and metadata (`spec`).** Canonical ID, aliases, display names, binary name, `screenManifestId`, `oscAuthority`, resume flag or subcommand conventions, `titlePrefixes`, and `mcpTargets`.
- **Launching and resume (`buildInteractiveLaunch`, `resumeArgs`).** Builds the argv, environment, and shadow home or profile config directory for interactive launches and session resume. Profile resolution in [`packages/spacesd/src/plugins/profiles.ts`](../packages/spacesd/src/plugins/profiles.ts) checks `~/.spaces/profiles/<agent>/<name>/profile.json` first and falls back read-only to `~/.harness/profiles/`. Shared helpers in [`packages/spacesd/src/plugins/helpers/launch.ts`](../packages/spacesd/src/plugins/helpers/launch.ts) cover the common case.
- **Live session discovery (`discoverLiveSessionId`, `resolveVendorSession`).** Optional hooks for finding an active session ID from a running PID, command line, or vendor store during resurrect capture. `HarnessPluginRegistry.asResumePolicy()` bridges these hooks into `resurrect/` so the restore engine contains no agent-specific logic.
- **Conversation stores and logs (`storePaths`, `listConversations`, `parseLog`).** Optional readers for native JSONL, JSON, or SQLite conversation stores. Reusable helpers live in `packages/spacesd/src/plugins/helpers/json-store.ts` and `sqlite-store.ts`. `HarnessPluginRegistry.runtimePlugins()` excludes `worktreeOnly` plugins (`aider`, `goose`, `windsurf`, `roo`), and `allMcpTargets()` feeds shared MCP discovery.
- **Telemetry, usage, and limits (`readUsage`, `readSessionTelemetry`, `readQuota`, `normalizeQuotaWindows`, `collectLiveMcp`).** Optional collectors that report historical token usage, live context fill, plan quota windows, and active MCP servers while keeping `packages/spacesd/src/telemetry/` agent-agnostic.
- **Headless execution and delta reads (`startHeadless`, `stopAndFlush`, `readDelta`).** Optional programmatic turn execution and incremental transcript reads for fenced lease handoffs. Providers with headless executors colocate `executor.ts` inside their own directory (`providers/claude/` using `@anthropic-ai/claude-agent-sdk`, `providers/codex/` using `codex exec --json`, and `providers/gemini/` using `gemini -p --output-format stream-json`). Plugins that only run interactively use `unsupportedHeadless` and `createEmptyDelta`.

## Adding a new agent plugin

1. Create `packages/spacesd/src/plugins/providers/<id>.ts` implementing `HarnessPlugin`:

```ts
import {
  buildStandardInteractiveLaunch,
  buildStandardResumeArgs,
  createEmptyDelta,
  runStandardStopAndFlush,
  unsupportedHeadless,
} from "../helpers/launch";
import type {
  DeltaCursor,
  DeltaReadResult,
  HarnessPlugin,
  HarnessPluginSpec,
  InteractiveLaunchRequest,
  InteractiveLaunchSpec,
  StopAndFlushOptions,
} from "../types";

export const MY_AGENT_SPEC: HarnessPluginSpec = {
  id: "my-agent",
  aliases: ["mya", "my-agent-cli"],
  displayApp: "my-agent",
  cliDisplayApp: "my-agent",
  binary: "my-agent",
  screenManifestId: "my-agent", // optional entry in packages/spacesd/src/detection/manifests.json
  oscAuthority: true,
  resumeFlag: "--resume",
  positionalResume: false,
  uniqueExplicitSessions: false,
  titlePrefixes: ["MYA | "],
  mcpTargets: [".my-agent/mcp.json"],
};

export interface MyAgentPluginOptions {
  homeDir?: string;
  spacesDir?: string;
}

export class MyAgentPlugin implements HarnessPlugin {
  readonly spec: HarnessPluginSpec = MY_AGENT_SPEC;
  private readonly defaults: MyAgentPluginOptions;

  constructor(opts: MyAgentPluginOptions = {}) {
    this.defaults = opts;
  }

  resumeArgs(sessionId: string): string[] {
    return buildStandardResumeArgs(this.spec, sessionId);
  }

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    return buildStandardInteractiveLaunch(this.spec, req, {}, this.defaults);
  }

  startHeadless = unsupportedHeadless(MY_AGENT_SPEC.id);

  stopAndFlush(opts: StopAndFlushOptions): Promise<DeltaReadResult | null> {
    return runStandardStopAndFlush(this, opts);
  }

  readDelta(sessionId: string, _cwd: string, cursor?: DeltaCursor): DeltaReadResult {
    return createEmptyDelta(sessionId, cursor);
  }
}
```

2. Add screen rules to [`packages/spacesd/src/detection/manifests.json`](../packages/spacesd/src/detection/manifests.json) if the agent needs custom screen state detection.
3. Register `new MyAgentPlugin(baseOpts)` in `createDefaultPluginRegistry` inside [`packages/spacesd/src/plugins/providers/index.ts`](../packages/spacesd/src/plugins/providers/index.ts) and export the class.
4. Add unit tests alongside your provider or in `packages/spacesd/src/plugins/` and run:

```sh
bun run typecheck
bun run test:spacesd
```

Once registered in `HarnessPluginRegistry`, alias normalization, process detection, screen reading, title cleanup, conversation indexing, MCP target discovery, interactive launching, resurrect capture and restore, and worktree auto-naming pick up the new agent without changes to other packages.
