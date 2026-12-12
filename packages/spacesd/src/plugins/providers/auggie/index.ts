import * as path from "node:path";
import {
  buildStandardInteractiveLaunch,
  buildStandardResumeArgs,
  createEmptyDelta,
  runStandardStopAndFlush,
  type StandardLaunchConfig,
} from "../../helpers/launch";
import { SHARED_SKILLS_DOTFILES_REL } from "../../helpers/overlay";
import type {
  DeltaCursor,
  DeltaReadResult,
  HarnessPlugin,
  HarnessPluginSpec,
  HeadlessSession,
  HeadlessStartRequest,
  InteractiveLaunchRequest,
  InteractiveLaunchSpec,
  StopAndFlushOptions,
} from "../../types";
import { AuggieHeadlessExecutor } from "./executor";

export const AUGGIE_SPEC: HarnessPluginSpec = {
  id: "auggie",
  aliases: ["augment", "augment-code", "augmentcode"],
  displayApp: "auggie",
  cliDisplayApp: "auggie",
  binary: "auggie",
  screenManifestId: "",
  oscAuthority: true,
  positionalResume: false,
  uniqueExplicitSessions: false,
  titlePrefixes: ["Auggie - ", "Auggie: "],
  mcpTargets: [".augment/settings.json"],
  profileLayout: {
    sharedHomeRel: { base: "home", rel: ".augment" },
    overlayLinks: [
      {
        shadowRel: "settings.json",
        homeRel: path.join(".augment", "settings.json"),
        dotfilesRel: path.join("auggie", ".augment", "settings.json"),
      },
      {
        shadowRel: "skills",
        homeRel: path.join(".augment", "skills"),
        dotfilesRel: SHARED_SKILLS_DOTFILES_REL,
        dirOnly: true,
      },
    ],
  },
};

const AUGGIE_LAUNCH_CONFIG: StandardLaunchConfig = {
  shadowVar: "AUGMENT_HOME",
  defaultBinary: "auggie",
};

export interface AuggiePluginOptions {
  homeDir?: string;
  spacesDir?: string;
  /**
   * Optional override for constructing a headless session (primarily for unit tests).
   */
  headlessFactory?: (req: HeadlessStartRequest, launch: InteractiveLaunchSpec) => HeadlessSession;
}

export class AuggiePlugin implements HarnessPlugin {
  readonly spec: HarnessPluginSpec = AUGGIE_SPEC;
  private readonly defaults: AuggiePluginOptions;

  constructor(opts: AuggiePluginOptions = {}) {
    this.defaults = opts;
  }

  resumeArgs(sessionId: string): string[] {
    return buildStandardResumeArgs(this.spec, sessionId);
  }

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    return buildStandardInteractiveLaunch(this.spec, req, AUGGIE_LAUNCH_CONFIG, this.defaults);
  }

  startHeadless(req: HeadlessStartRequest): HeadlessSession {
    const launch = this.buildInteractiveLaunch({
      cwd: req.cwd,
      profile: req.profile,
      accessLevel: req.accessLevel,
      sessionId: req.sessionId,
      model: req.model,
      effort: req.effort,
      extraArgs: req.extraArgs,
      env: req.env,
    });
    if (this.defaults.headlessFactory) {
      return this.defaults.headlessFactory(req, launch);
    }
    return new AuggieHeadlessExecutor({
      threadId: req.threadId,
      launch,
      sessionId: req.sessionId,
      accessLevel: req.accessLevel,
      model: req.model,
      effort: req.effort,
    });
  }

  stopAndFlush(opts: StopAndFlushOptions): Promise<DeltaReadResult | null> {
    return runStandardStopAndFlush(this, opts);
  }

  readDelta(sessionId: string, _cwd: string, cursor?: DeltaCursor): DeltaReadResult {
    return createEmptyDelta(sessionId, cursor);
  }
}

export {
  AuggieHeadlessError,
  AuggieHeadlessExecutor,
  buildAuggieOptions,
  type AuggieClientFactory,
  type AuggieClientLike,
  type AuggieCreateOptions,
  type AuggieHeadlessExecutorOptions,
  type AuggieSessionNotificationLike,
} from "./executor";
