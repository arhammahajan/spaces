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
import { PiDurableHeadlessExecutor } from "./executor";

export const PI_DURABLE_SPEC: HarnessPluginSpec = {
  id: "pi-durable",
  aliases: ["pi_durable", "pidurable"],
  displayApp: "pi-durable",
  cliDisplayApp: "pi-durable",
  binary: "pi-durable",
  screenManifestId: "",
  oscAuthority: true,
  positionalResume: false,
  uniqueExplicitSessions: false,
  titlePrefixes: [],
  mcpTargets: [],
  profileLayout: {
    sharedHomeRel: { base: "home", rel: ".pi-durable" },
    overlayLinks: [
      {
        shadowRel: "settings.json",
        homeRel: path.join(".pi-durable", "settings.json"),
        dotfilesRel: path.join("pi-durable", ".pi-durable", "settings.json"),
      },
      {
        shadowRel: "skills",
        homeRel: path.join(".pi-durable", "skills"),
        dotfilesRel: SHARED_SKILLS_DOTFILES_REL,
        dirOnly: true,
      },
    ],
  },
};

const PI_DURABLE_LAUNCH_CONFIG: StandardLaunchConfig = {
  shadowVar: "PI_DURABLE_HOME",
  defaultBinary: "pi-durable",
};

export interface PiDurablePluginOptions {
  homeDir?: string;
  spacesDir?: string;
  /**
   * Optional override for constructing a headless session (primarily for unit tests).
   */
  headlessFactory?: (req: HeadlessStartRequest, launch: InteractiveLaunchSpec) => HeadlessSession;
}

export class PiDurablePlugin implements HarnessPlugin {
  readonly spec: HarnessPluginSpec = PI_DURABLE_SPEC;
  private readonly defaults: PiDurablePluginOptions;

  constructor(opts: PiDurablePluginOptions = {}) {
    this.defaults = opts;
  }

  resumeArgs(sessionId: string): string[] {
    return buildStandardResumeArgs(this.spec, sessionId);
  }

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    return buildStandardInteractiveLaunch(this.spec, req, PI_DURABLE_LAUNCH_CONFIG, this.defaults);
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
    return new PiDurableHeadlessExecutor({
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
  PiDurableHeadlessError,
  PiDurableHeadlessExecutor,
  buildPiDurableConfig,
  parsePiDurableModelRef,
  type PiDurableHarnessBundle,
  type PiDurableHarnessFactory,
  type PiDurableHarnessFactoryContext,
  type PiDurableHeadlessExecutorOptions,
  type PiDurableRuntimeConfig,
} from "./executor";
