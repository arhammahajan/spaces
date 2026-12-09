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
import { CodexSecurityHeadlessExecutor } from "./executor";

export const CODEX_SECURITY_SPEC: HarnessPluginSpec = {
  id: "codex-security",
  aliases: ["codex_security", "cs"],
  displayApp: "codex-security",
  cliDisplayApp: "codex-security",
  binary: "codex-security",
  screenManifestId: "",
  oscAuthority: true,
  positionalResume: false,
  uniqueExplicitSessions: false,
  titlePrefixes: [],
  mcpTargets: [],
  profileLayout: {
    sharedHomeRel: { base: "home", rel: ".codex-security" },
    overlayLinks: [
      {
        shadowRel: "settings.json",
        homeRel: path.join(".codex-security", "settings.json"),
        dotfilesRel: path.join("codex-security", ".codex-security", "settings.json"),
      },
      {
        shadowRel: "skills",
        homeRel: path.join(".codex-security", "skills"),
        dotfilesRel: SHARED_SKILLS_DOTFILES_REL,
        dirOnly: true,
      },
    ],
  },
};

const CODEX_SECURITY_LAUNCH_CONFIG: StandardLaunchConfig = {
  shadowVar: "CODEX_SECURITY_HOME",
  defaultBinary: "codex-security",
};

export interface CodexSecurityPluginOptions {
  homeDir?: string;
  spacesDir?: string;
  /**
   * Optional override for constructing a headless session (primarily for unit tests).
   */
  headlessFactory?: (req: HeadlessStartRequest, launch: InteractiveLaunchSpec) => HeadlessSession;
}

export class CodexSecurityPlugin implements HarnessPlugin {
  readonly spec: HarnessPluginSpec = CODEX_SECURITY_SPEC;
  private readonly defaults: CodexSecurityPluginOptions;

  constructor(opts: CodexSecurityPluginOptions = {}) {
    this.defaults = opts;
  }

  resumeArgs(sessionId: string): string[] {
    return buildStandardResumeArgs(this.spec, sessionId);
  }

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    return buildStandardInteractiveLaunch(
      this.spec,
      req,
      CODEX_SECURITY_LAUNCH_CONFIG,
      this.defaults,
    );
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
    return new CodexSecurityHeadlessExecutor({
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
  CodexSecurityHeadlessError,
  CodexSecurityHeadlessExecutor,
  buildCodexSecurityConfig,
  type CodexSecurityClientFactory,
  type CodexSecurityClientLike,
  type CodexSecurityHeadlessExecutorOptions,
  type CodexSecurityRuntimeConfig,
} from "./executor";
