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
import { CodebuffHeadlessExecutor } from "./executor";

export const CODEBUFF_SPEC: HarnessPluginSpec = {
  id: "codebuff",
  aliases: ["cb", "codebuff-sdk"],
  displayApp: "codebuff",
  cliDisplayApp: "codebuff",
  binary: "codebuff",
  screenManifestId: "",
  oscAuthority: true,
  positionalResume: false,
  uniqueExplicitSessions: false,
  titlePrefixes: ["Codebuff - ", "Codebuff: "],
  mcpTargets: [".codebuff/mcp.json"],
  profileLayout: {
    sharedHomeRel: { base: "home", rel: ".codebuff" },
    overlayLinks: [
      {
        shadowRel: "settings.json",
        homeRel: path.join(".codebuff", "settings.json"),
        dotfilesRel: path.join("codebuff", ".codebuff", "settings.json"),
      },
      {
        shadowRel: "skills",
        homeRel: path.join(".codebuff", "skills"),
        dotfilesRel: SHARED_SKILLS_DOTFILES_REL,
        dirOnly: true,
      },
    ],
  },
};

const CODEBUFF_LAUNCH_CONFIG: StandardLaunchConfig = {
  shadowVar: "CODEBUFF_HOME",
  defaultBinary: "codebuff",
};

export interface CodebuffPluginOptions {
  homeDir?: string;
  spacesDir?: string;
  /**
   * Optional override for constructing a headless session (primarily for unit tests).
   */
  headlessFactory?: (req: HeadlessStartRequest, launch: InteractiveLaunchSpec) => HeadlessSession;
}

export class CodebuffPlugin implements HarnessPlugin {
  readonly spec: HarnessPluginSpec = CODEBUFF_SPEC;
  private readonly defaults: CodebuffPluginOptions;

  constructor(opts: CodebuffPluginOptions = {}) {
    this.defaults = opts;
  }

  resumeArgs(sessionId: string): string[] {
    return buildStandardResumeArgs(this.spec, sessionId);
  }

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    return buildStandardInteractiveLaunch(this.spec, req, CODEBUFF_LAUNCH_CONFIG, this.defaults);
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
    return new CodebuffHeadlessExecutor({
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
  CodebuffHeadlessError,
  CodebuffHeadlessExecutor,
  buildCodebuffConfig,
  type CodebuffClientFactory,
  type CodebuffClientLike,
  type CodebuffHeadlessExecutorOptions,
  type CodebuffRuntimeConfig,
} from "./executor";
