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
import { FxHeadlessExecutor } from "./executor";

export const FX_SPEC: HarnessPluginSpec = {
  id: "fx",
  aliases: ["fx-router"],
  displayApp: "fx",
  cliDisplayApp: "fx",
  binary: "fx",
  screenManifestId: "",
  oscAuthority: true,
  positionalResume: false,
  uniqueExplicitSessions: false,
  titlePrefixes: [],
  mcpTargets: [".fx/mcp.json"],
  profileLayout: {
    sharedHomeRel: { base: "home", rel: ".fx" },
    overlayLinks: [
      {
        shadowRel: "settings.json",
        homeRel: path.join(".fx", "settings.json"),
        dotfilesRel: path.join("fx", ".fx", "settings.json"),
      },
      {
        shadowRel: "mcp.json",
        homeRel: path.join(".fx", "mcp.json"),
        dotfilesRel: path.join("fx", ".fx", "mcp.json"),
      },
      {
        shadowRel: "skills",
        homeRel: path.join(".fx", "skills"),
        dotfilesRel: SHARED_SKILLS_DOTFILES_REL,
        dirOnly: true,
      },
    ],
  },
};

const FX_LAUNCH_CONFIG: StandardLaunchConfig = {
  shadowVar: "FX_HOME",
  defaultBinary: "~/.local/libexec/fx/fx-router",
  routerEnv: (router) => ({
    FX_MODEL_ROUTER_SESSION: router.apiKey,
  }),
  noRouterUnsets: ["FX_MODEL_ROUTER_SESSION"],
};

export interface FxPluginOptions {
  homeDir?: string;
  spacesDir?: string;
  /**
   * Optional override for constructing a headless session (primarily for unit tests).
   */
  headlessFactory?: (req: HeadlessStartRequest, launch: InteractiveLaunchSpec) => HeadlessSession;
}

export class FxPlugin implements HarnessPlugin {
  readonly spec: HarnessPluginSpec = FX_SPEC;
  private readonly defaults: FxPluginOptions;

  constructor(opts: FxPluginOptions = {}) {
    this.defaults = opts;
  }

  resumeArgs(sessionId: string): string[] {
    return buildStandardResumeArgs(this.spec, sessionId);
  }

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    return buildStandardInteractiveLaunch(this.spec, req, FX_LAUNCH_CONFIG, this.defaults);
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
    return new FxHeadlessExecutor({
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
  FxHeadlessError,
  FxHeadlessExecutor,
  buildFxAgentOptions,
  type FxAgentFactory,
  type FxHeadlessExecutorOptions,
  type FxSdkAgentLike,
  type FxSdkSessionLike,
  type FxSdkTurnLike,
} from "./executor";
