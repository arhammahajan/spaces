import * as path from "node:path";
import {
  buildStandardInteractiveLaunch,
  buildStandardResumeArgs,
  createEmptyDelta,
  runStandardStopAndFlush,
  type StandardLaunchConfig,
} from "../../helpers/launch";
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
import { ClineHeadlessExecutor } from "./executor";

export const CLINE_SPEC: HarnessPluginSpec = {
  id: "cline",
  aliases: [],
  displayApp: "cline",
  cliDisplayApp: "cline",
  binary: "cline",
  screenManifestId: "cline",
  oscAuthority: false,
  positionalResume: false,
  uniqueExplicitSessions: false,
  titlePrefixes: [],
  mcpTargets: [".cline/cline_mcp_settings.json"],
  profileLayout: {
    sharedHomeRel: { base: "home", rel: ".cline" },
    overlayLinks: [
      {
        shadowRel: path.join("settings", "cline_mcp_settings.json"),
        homeRel: path.join(".cline", "data", "settings", "cline_mcp_settings.json"),
        dotfilesRel: path.join("cline", ".cline", "data", "settings", "cline_mcp_settings.json"),
      },
    ],
  },
};

const CLINE_LAUNCH_CONFIG: StandardLaunchConfig = {
  shadowVar: "CLINE_DATA_DIR",
  routerArgs: (router) => ["--key", router.apiKey],
};

export interface ClinePluginOptions {
  homeDir?: string;
  spacesDir?: string;
  /**
   * Optional override for constructing a headless session (primarily for unit tests).
   */
  headlessFactory?: (req: HeadlessStartRequest, launch: InteractiveLaunchSpec) => HeadlessSession;
}

export class ClinePlugin implements HarnessPlugin {
  readonly spec: HarnessPluginSpec = CLINE_SPEC;
  private readonly defaults: ClinePluginOptions;

  constructor(opts: ClinePluginOptions = {}) {
    this.defaults = opts;
  }

  resumeArgs(sessionId: string): string[] {
    return buildStandardResumeArgs(this.spec, sessionId);
  }

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    return buildStandardInteractiveLaunch(this.spec, req, CLINE_LAUNCH_CONFIG, this.defaults);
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
    return new ClineHeadlessExecutor({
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
  ClineHeadlessError,
  ClineHeadlessExecutor,
  buildClineSdkConfig,
  type ClineCoreFactory,
  type ClineHeadlessExecutorOptions,
  type ClineSdkConfigBundle,
  type ClineSdkCoreLike,
} from "./executor";
