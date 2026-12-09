export { ThreadActor, ThreadActorRegistry } from "./core/actor";
export {
  EventBus,
  matchesEventFilter,
  type EventBusOptions,
  type EventStoreAdapter,
  type PublishEventOptions,
  type SubscribeResult,
  type TailResult,
} from "./core/event-bus";
export {
  SAFE_RESTORE_COMMANDS,
  canonicalResumeHintPayload,
  generatePaneSecret,
  signOscResumeHint,
  validateResumeCommand,
  verifyOscResumeHint,
  type ValidateResumeCommandOptions,
  type ValidateResumeCommandResult,
} from "./core/hmac";
export {
  LeaseError,
  LeaseMachine,
  type LeaseCancelInput,
  type LeaseClaimInput,
  type LeaseHandoffInput,
  type LeaseHooks,
  type LeaseMachineOptions,
  type LeaseStoreAdapter,
  type LeaseTransitionResult,
  type LeaseYieldInput,
} from "./core/lease-fsm";
export {
  AUTH_TTL_MS,
  BLOCK_TTL_MS,
  DONE_TTL_MS,
  FAILED_TTL_MS,
  MAX_OUTCOMES,
  OUTCOME_DEDUPE_MS,
  OUTCOME_TTL_MS,
  SpacesStore,
  WORKING_STALE_MS,
  canonicalConversationAgent,
  type ConversationOverlayInput,
  type ConversationOverlayRecord,
  type EventBounds,
  type HookChildInput,
  type HookPaneInput,
  type HookPaneRecord,
  type OutcomeInput,
  type PaneHmacTokenRecord,
  type RecordOutcomeResult,
  type RemoveOutcomeOptions,
  type ResurrectOpenState,
  type ResurrectPaneSnapshot,
  type ResurrectSpaceSnapshot,
  type ResurrectWindowSnapshot,
  type ThreadPatch,
  type TurnPatch,
  type VerifiedResumeHintInput,
  type VerifiedResumeHintRecord,
} from "./store/db";
export { SCHEMA_VERSION, openSpacesDatabase } from "./store/schema";
export {
  MAX_RPC_FRAME_BYTES,
  SPACESD_VERSION,
  SpacesDaemon,
  type DaemonEndpointMetadata,
  type SpacesDaemonOptions,
} from "./server/daemon";
export * from "./detection/index";
export * from "./drivers/types";
export * from "./drivers/tmux";
export * from "./resurrect/capture";
export * from "./resurrect/restore";
export * from "./backend/service";
export * from "./client/rpc-client";
export * from "./plugins/types";
export * from "./plugins/profiles";
export * from "./plugins/overlay";
export * from "./plugins/registry";
export * from "./plugins/providers/claude";
export * from "./plugins/providers/index";
export * from "./plugins/providers/claude/executor";
export * from "./plugins/providers/codex/executor";
export * from "./plugins/providers/gemini/executor";
export * from "./conversations/service";
export * from "./git/driver";
export * from "./git/diff-parser";
export * from "./git/collector";
export * from "./worktree/naming";
export * from "./worktree/manager";
export * from "./forge/types";
export * from "./forge/http";
export * from "./forge/registry";
export * from "./forge/github";
export * from "./forge/gitlab";
export * from "./forge/forgejo";
export * from "./issues/types";
export * from "./issues/registry";
export * from "./shared/index";
export {
  HookIngestor,
  canonicalAgent as canonicalHookAgent,
  canonicalEvent,
  displayApp,
  eventState,
  normalizeHookEvent,
  type HookIngestorOptions,
  type NormalizedHookEvent,
} from "./hooks/ingest";
export * from "./hooks/statusbar";
export * from "./telemetry/helpers";
export * from "./telemetry/pricing";
export * from "./telemetry/proc";
export * from "./telemetry/live-collector";
export * from "./telemetry/aggregator";
export * from "./telemetry/usage-collector";
export * from "./telemetry/limits-collector";

import { existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SpacesDaemon } from "./server/daemon";

function resolveSpacesBinary(): string | null {
  const explicit = process.env.SPACES_BIN?.trim();
  if (explicit && existsSync(explicit)) {
    return explicit;
  }
  const repoRoot = path.resolve(import.meta.dir, "../../..");
  const candidates = [
    path.join(repoRoot, "target", "release", "spaces"),
    path.join(repoRoot, "spaces"),
    path.join(repoRoot, "target", "debug", "spaces"),
    path.join(os.homedir(), ".local", "bin", "spaces"),
  ];
  for (const cand of candidates) {
    if (existsSync(cand)) {
      return cand;
    }
  }
  return Bun.which("spaces");
}

if (import.meta.main) {
  const spacesDir =
    process.env.SPACES_DIR?.trim() || path.join(os.homedir(), ".spaces");
  const daemon = new SpacesDaemon({ spacesDir, enableDaemonWatchers: true });
  const endpoint = daemon.start();
  console.log(
    JSON.stringify({
      event: "spacesd_started",
      pid: endpoint.pid,
      boot_id: endpoint.boot_id,
      socket: endpoint.socket,
    }),
  );

  let shuttingDown = false;
  let ptyHostProc: ReturnType<typeof Bun.spawn> | null = null;
  let respawnTimer: ReturnType<typeof setTimeout> | null = null;

  const spawnPtyHost = (): void => {
    if (shuttingDown) {
      return;
    }
    const spacesBin = resolveSpacesBinary();
    if (!spacesBin) {
      console.error(
        JSON.stringify({
          event: "pty_host_missing_binary",
          message: "could not locate spaces binary for __pty-host",
        }),
      );
      return;
    }
    const hostEnv: Record<string, string | undefined> = {
      ...process.env,
      SPACES_DIR: spacesDir,
    };
    const inheritedTerm = hostEnv.TERM?.trim() ?? "";
    if (!inheritedTerm || inheritedTerm.toLowerCase() === "dumb") {
      delete hostEnv.TERM;
    }
    const proc = Bun.spawn([spacesBin, "--spaces-dir", spacesDir, "__pty-host"], {
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
      env: hostEnv,
    });
    ptyHostProc = proc;
    console.log(
      JSON.stringify({
        event: "pty_host_started",
        pid: proc.pid,
        bin: spacesBin,
      }),
    );
    void proc.exited.then((code) => {
      if (ptyHostProc === proc) {
        ptyHostProc = null;
      }
      if (shuttingDown) {
        return;
      }
      console.error(
        JSON.stringify({
          event: "pty_host_exited",
          code,
        }),
      );
      respawnTimer = setTimeout(() => {
        respawnTimer = null;
        spawnPtyHost();
      }, 500);
    });
  };

  spawnPtyHost();

  const shutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    if (respawnTimer) {
      clearTimeout(respawnTimer);
      respawnTimer = null;
    }
    if (ptyHostProc) {
      try {
        ptyHostProc.kill("SIGTERM");
      } catch {
        // Ignore if already exited.
      }
      ptyHostProc = null;
    }
    void daemon.stop().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
