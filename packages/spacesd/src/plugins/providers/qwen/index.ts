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
import { QwenHeadlessExecutor } from "./executor";

export const QWEN_SPEC: HarnessPluginSpec = {
  id: "qwen",
  aliases: ["qwen-code", "qwen code"],
  displayApp: "qwen",
  cliDisplayApp: "qwen",
  binary: "qwen",
  screenManifestId: "qwen",
  oscAuthority: false,
  positionalResume: false,
  uniqueExplicitSessions: false,
  titlePrefixes: [],
  mcpTargets: [".qwen/settings.json"],
  profileLayout: {
    sharedHomeRel: { base: "home", rel: ".qwen" },
    overlayLinks: [
      {
        shadowRel: "settings.json",
        homeRel: path.join(".qwen", "settings.json"),
        dotfilesRel: path.join("qwen", ".qwen", "settings.json"),
        base: true,
      },
    ],
  },
};

const QWEN_LAUNCH_CONFIG: StandardLaunchConfig = {
  shadowVar: "QWEN_HOME",
  accessArgs: {
    "read-only": ["--approval-mode", "plan"],
    auto: ["--approval-mode", "auto-edit"],
    full: ["--yolo"],
  },
};

export interface QwenPluginOptions {
  homeDir?: string;
  spacesDir?: string;
  /**
   * Optional override for constructing a headless session (primarily for unit tests).
   */
  headlessFactory?: (req: HeadlessStartRequest, launch: InteractiveLaunchSpec) => HeadlessSession;
}

export class QwenPlugin implements HarnessPlugin {
  readonly spec: HarnessPluginSpec = QWEN_SPEC;
  private readonly defaults: QwenPluginOptions;

  constructor(opts: QwenPluginOptions = {}) {
    this.defaults = opts;
  }

  resumeArgs(sessionId: string): string[] {
    return buildStandardResumeArgs(this.spec, sessionId);
  }

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    return buildStandardInteractiveLaunch(this.spec, req, QWEN_LAUNCH_CONFIG, this.defaults);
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
    return new QwenHeadlessExecutor({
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
  QwenHeadlessError,
  QwenHeadlessExecutor,
  buildQwenSdkOptions,
  type QwenHeadlessExecutorOptions,
  type QwenQueryFactory,
  type QwenSdkQueryLike,
} from "./executor";
