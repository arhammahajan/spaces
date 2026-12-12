import * as path from "node:path";
import type { VendorSessionLookup } from "../../../resurrect/capture";
import {
  listJsonStoreConversations,
  parseJsonOrJsonlLog,
  resolveJsonStoreVendorSession,
  type JsonStoreScanSpec,
} from "../../helpers/json-store";
import {
  buildStandardInteractiveLaunch,
  buildStandardResumeArgs,
  createEmptyDelta,
  runStandardStopAndFlush,
  type StandardLaunchConfig,
} from "../../helpers/launch";
import { SHARED_SKILLS_DOTFILES_REL } from "../../helpers/overlay";
import { realHomeDir } from "../../profiles";
import type {
  ConversationListOptions,
  ConversationRecord,
  DeltaCursor,
  DeltaReadResult,
  HarnessPlugin,
  HarnessPluginSpec,
  HeadlessSession,
  HeadlessStartRequest,
  InteractiveLaunchRequest,
  InteractiveLaunchSpec,
  ParsedLogMessage,
  StopAndFlushOptions,
} from "../../types";
import { KimiHeadlessExecutor } from "./executor";

export const KIMI_SPEC: HarnessPluginSpec = {
  id: "kimi",
  aliases: ["kimi-code", "kimi code"],
  displayApp: "kimi",
  cliDisplayApp: "kimi",
  binary: "kimi",
  screenManifestId: "kimi",
  oscAuthority: true,
  resumeFlag: "--session",
  positionalResume: false,
  uniqueExplicitSessions: false,
  titlePrefixes: ["Kimi - ", "Kimi: ", "Kimi Code - "],
  mcpTargets: [".kimi-code/mcp.json", ".kimi-code/config.toml"],
  profileLayout: {
    sharedHomeRel: { base: "home", rel: ".kimi" },
    overlayLinks: [
      {
        shadowRel: "config.toml",
        homeRel: path.join(".kimi-code", "config.toml"),
        dotfilesRel: path.join("kimi-code", ".kimi-code", "config.toml"),
        base: true,
      },
      {
        shadowRel: "mcp.json",
        homeRel: path.join(".kimi-code", "mcp.json"),
        dotfilesRel: path.join("kimi-code", ".kimi-code", "mcp.json"),
      },
      {
        shadowRel: "skills",
        homeRel: path.join(".kimi-code", "skills"),
        dotfilesRel: SHARED_SKILLS_DOTFILES_REL,
        dirOnly: true,
      },
    ],
  },
};

const KIMI_LAUNCH_CONFIG: StandardLaunchConfig = {
  shadowVar: "KIMI_CODE_HOME",
  accessArgs: {
    auto: ["--yolo"],
    full: ["--auto"],
  },
};

const KIMI_SCAN_SPEC: JsonStoreScanSpec = {
  agent: KIMI_SPEC.id,
  app: KIMI_SPEC.displayApp,
  relDirs: [".kimi-code/sessions"],
  indexRelPath: ".kimi-code/session_index.jsonl",
};

export interface KimiPluginOptions {
  homeDir?: string;
  spacesDir?: string;
  /**
   * Optional override for constructing a headless session (primarily for unit tests).
   */
  headlessFactory?: (req: HeadlessStartRequest, launch: InteractiveLaunchSpec) => HeadlessSession;
}

export class KimiPlugin implements HarnessPlugin {
  readonly spec: HarnessPluginSpec = KIMI_SPEC;
  private readonly defaults: KimiPluginOptions;

  constructor(opts: KimiPluginOptions = {}) {
    this.defaults = opts;
  }

  resumeArgs(sessionId: string): string[] {
    return buildStandardResumeArgs(this.spec, sessionId);
  }

  storePaths(homeDir: string): string[] {
    return KIMI_SCAN_SPEC.relDirs.map((rel) => path.join(homeDir, rel));
  }

  listConversations(opts: ConversationListOptions): ConversationRecord[] {
    return listJsonStoreConversations(KIMI_SCAN_SPEC, opts);
  }

  parseLog(sourcePath: string): ParsedLogMessage[] {
    return parseJsonOrJsonlLog(sourcePath);
  }

  resolveVendorSession: VendorSessionLookup = (_agent, cwd, profile, title, exclude) => {
    const home = realHomeDir(this.defaults.homeDir);
    return resolveJsonStoreVendorSession(KIMI_SCAN_SPEC, home, cwd, profile, title, exclude);
  };

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    return buildStandardInteractiveLaunch(this.spec, req, KIMI_LAUNCH_CONFIG, this.defaults);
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
    return new KimiHeadlessExecutor({
      agent: this.spec.id,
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
  KimiHeadlessError,
  KimiHeadlessExecutor,
  buildKimiSessionOptions,
  type KimiApprovalHandler,
  type KimiHeadlessExecutorOptions,
  type KimiSdkSessionLike,
  type KimiSdkTurnLike,
  type KimiSessionFactory,
} from "./executor";
