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
export * from "./plugins/providers/amp/executor";
export * from "./plugins/providers/claude/executor";
export * from "./plugins/providers/cline/executor";
export * from "./plugins/providers/codex/executor";
export * from "./plugins/providers/copilot/executor";
export * from "./plugins/providers/droid/executor";
export * from "./plugins/providers/fx/executor";
export * from "./plugins/providers/gemini/executor";
export * from "./plugins/providers/grok/executor";
export * from "./plugins/providers/kilo/executor";
export * from "./plugins/providers/kimi/executor";
export * from "./plugins/providers/letta/executor";
export * from "./plugins/providers/muse/executor";
export * from "./plugins/providers/omp/executor";
export * from "./plugins/providers/opencode/executor";
export * from "./plugins/providers/pi/executor";
export * from "./plugins/providers/qodercli/executor";
export * from "./plugins/providers/qwen/executor";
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

if (import.meta.main) {
  void import("./main").then((m) => m.runSpacesDaemonMain());
}
