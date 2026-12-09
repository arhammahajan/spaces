import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { GeminiHeadlessExecutor } from "./executor";
import {
  buildStandardInteractiveLaunch,
  buildStandardResumeArgs,
  createEmptyDelta,
  expandTilde,
  prepareStandardProfileHome,
  runStandardStopAndFlush,
} from "../../helpers/launch";
import { normalizeEpochMs } from "../../helpers/sqlite-store";
import {
  defaultSpacesDir,
  loadEffectiveProfileConfig,
  loadProfileConfig,
  realHomeDir,
} from "../../profiles";
import type {
  AccessLevel,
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
  ProfilePrepareContext,
  StopAndFlushOptions,
} from "../../types";

const GEMINI_ACCESS_ARGS: Partial<Record<AccessLevel, string[]>> = {
  "read-only": ["--approval-mode", "plan"],
  default: [],
  auto: ["--approval-mode", "auto_edit"],
  full: ["--yolo"],
};

export const GEMINI_PLUGIN_SPEC: HarnessPluginSpec = {
  id: "gemini",
  aliases: ["gemini-cli"],
  displayApp: "gemini",
  cliDisplayApp: "gemini",
  binary: "gemini",
  screenManifestId: "gemini",
  oscAuthority: false,
  resumeFlag: "--resume",
  positionalResume: false,
  uniqueExplicitSessions: false,
  titlePrefixes: [],
  mcpTargets: [".gemini/settings.json"],
  profileLayout: {
    sharedHomeRel: { base: "home", rel: ".gemini" },
    overlayLinks: [
      {
        shadowRel: path.join(".gemini", "settings.json"),
        homeRel: path.join(".gemini", "settings.json"),
        dotfilesRel: path.join("gemini", ".gemini", "settings.json"),
        base: true,
      },
      {
        shadowRel: path.join(".gemini", "skills"),
        homeRel: path.join(".gemini", "skills"),
        dotfilesRel: path.join("agents", ".agents", "skills"),
        dirOnly: true,
      },
    ],
  },
};

export interface GeminiPluginOptions {
  homeDir?: string;
  spacesDir?: string;
  headlessFactory?: (
    req: HeadlessStartRequest,
    launch: InteractiveLaunchSpec,
  ) => HeadlessSession;
}

function resolveGeminiLocalDistEntry(
  baseHome: string,
  env: Record<string, string | undefined>,
): string | null {
  const repoEnv = (env.GEMINI_CLI_REPO ?? "").trim();
  const repoDir = repoEnv
    ? expandTilde(repoEnv, baseHome)
    : path.join(baseHome, "dev", "gemini-cli");
  const distIndex = path.join(repoDir, "packages", "cli", "dist", "index.js");
  return existsSync(distIndex) ? distIndex : null;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function strField(obj: Record<string, unknown> | undefined, key: string): string {
  if (!obj) return "";
  const val = obj[key];
  return typeof val === "string" ? val.trim() : "";
}

function geminiTmpDirForHome(homeDir: string): string {
  const resolved = path.resolve(homeDir);
  if (path.basename(resolved) === ".gemini") {
    return path.join(resolved, "tmp");
  }
  return path.join(resolved, ".gemini", "tmp");
}

function extractGeminiContentText(val: unknown): string {
  if (typeof val === "string") {
    return val.trim();
  }
  if (Array.isArray(val)) {
    const parts: string[] = [];
    for (const item of val) {
      if (typeof item === "string") {
        const s = item.trim();
        if (s) parts.push(s);
        continue;
      }
      if (!isPlainRecord(item)) continue;
      if (item.thought === true) continue;
      const itemType = strField(item, "type").toLowerCase();
      if (
        itemType === "thinking" ||
        itemType === "thought" ||
        itemType === "tool_use" ||
        itemType === "tool_result" ||
        "functionCall" in item ||
        "functionResponse" in item
      ) {
        continue;
      }
      const text =
        typeof item.text === "string"
          ? item.text.trim()
          : typeof item.content === "string"
            ? item.content.trim()
            : "";
      if (text) parts.push(text);
    }
    return parts.join("\n").trim();
  }
  if (isPlainRecord(val)) {
    if (typeof val.text === "string") {
      return val.text.trim();
    }
    if (Array.isArray(val.parts)) {
      return extractGeminiContentText(val.parts);
    }
    if (val.content !== undefined) {
      return extractGeminiContentText(val.content);
    }
  }
  return "";
}

function parseGeminiMessagesFromDoc(doc: Record<string, unknown>): ParsedLogMessage[] {
  const rawList = Array.isArray(doc.messages)
    ? doc.messages
    : Array.isArray(doc.history)
      ? doc.history
      : [];

  const messages: ParsedLogMessage[] = [];
  for (const rawItem of rawList) {
    if (!isPlainRecord(rawItem)) continue;
    const rawRole = (
      strField(rawItem, "type") || strField(rawItem, "role")
    ).toLowerCase();

    let role: "user" | "assistant" | null = null;
    if (rawRole === "user" || rawRole === "human") {
      role = "user";
    } else if (
      rawRole === "gemini" ||
      rawRole === "model" ||
      rawRole === "assistant" ||
      rawRole === "ai"
    ) {
      role = "assistant";
    }
    if (!role) continue;

    const text = extractGeminiContentText(
      rawItem.content ?? rawItem.parts ?? rawItem.text,
    );
    if (!text) continue;

    const tsMs = normalizeEpochMs(
      rawItem.timestamp ?? rawItem.createdAt ?? rawItem.created_at ?? rawItem.ts,
    );
    const model =
      role === "assistant"
        ? strField(rawItem, "model") || strField(rawItem, "modelName") || undefined
        : undefined;

    messages.push({
      role,
      text,
      ...(tsMs > 0 ? { timestampMs: tsMs } : {}),
      ...(model ? { model } : {}),
    });
  }
  return messages;
}

function loadGeminiProjectsMap(geminiDir: string): Map<string, string> {
  const map = new Map<string, string>();
  const projectsPath = path.join(geminiDir, "projects.json");
  if (!existsSync(projectsPath)) return map;
  try {
    const parsed = JSON.parse(readFileSync(projectsPath, "utf8")) as unknown;
    if (!isPlainRecord(parsed)) return map;
    const projects = isPlainRecord(parsed.projects) ? parsed.projects : parsed;
    for (const [key, val] of Object.entries(projects)) {
      if (typeof val !== "string" || !val.trim()) continue;
      const k = key.trim();
      const v = val.trim();
      if (path.isAbsolute(k)) {
        map.set(v, k);
      } else if (path.isAbsolute(v)) {
        map.set(k, v);
      }
    }
  } catch {
    // Ignore malformed projects.json.
  }
  return map;
}

function readGeminiProjectCwd(
  projectHashDir: string,
  projectHash: string,
  projectsMap: ReadonlyMap<string, string>,
): string | undefined {
  const dotRootPath = path.join(projectHashDir, ".project_root");
  if (existsSync(dotRootPath)) {
    try {
      const content = readFileSync(dotRootPath, "utf8").trim();
      if (content) return content;
    } catch {
      // Ignore unreadable .project_root.
    }
  }

  for (const metaFile of ["project.json", "metadata.json"]) {
    const metaPath = path.join(projectHashDir, metaFile);
    if (!existsSync(metaPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as unknown;
      if (!isPlainRecord(parsed)) continue;
      const cwd =
        strField(parsed, "cwd") ||
        strField(parsed, "projectRoot") ||
        strField(parsed, "project_root") ||
        strField(parsed, "path") ||
        strField(parsed, "root");
      if (cwd) return cwd;
    } catch {
      // Ignore malformed metadata file.
    }
  }

  return projectsMap.get(projectHash);
}

/**
 * Unified `HarnessPlugin` implementation for Google Gemini CLI (`gemini`).
 */
export class GeminiPlugin implements HarnessPlugin {
  readonly spec: HarnessPluginSpec = GEMINI_PLUGIN_SPEC;

  private readonly homeDir?: string;
  private readonly spacesDir?: string;
  private readonly headlessFactory?: (
    req: HeadlessStartRequest,
    launch: InteractiveLaunchSpec,
  ) => HeadlessSession;

  constructor(options: GeminiPluginOptions = {}) {
    this.homeDir = options.homeDir;
    this.spacesDir = options.spacesDir;
    this.headlessFactory = options.headlessFactory;
  }

  resumeArgs(sessionId: string): string[] {
    return buildStandardResumeArgs(this.spec, sessionId);
  }

  storePaths(homeDir: string): string[] {
    return [path.join(homeDir, ".gemini", "tmp")];
  }

  parseLog(sourcePath: string): ParsedLogMessage[] {
    if (!sourcePath.trim() || !existsSync(sourcePath)) {
      return [];
    }
    let raw: string;
    try {
      raw = readFileSync(sourcePath, "utf8");
    } catch {
      return [];
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!isPlainRecord(parsed)) {
        return [];
      }
      return parseGeminiMessagesFromDoc(parsed);
    } catch {
      return [];
    }
  }

  listConversations(opts: ConversationListOptions): ConversationRecord[] {
    const homeDir = opts.homeDir.trim();
    if (!homeDir) {
      return [];
    }

    const tmpRoots = new Set<string>([path.resolve(geminiTmpDirForHome(homeDir))]);

    if (opts.profile?.trim()) {
      const spacesDir = this.spacesDir ?? defaultSpacesDir(homeDir);
      const profile = loadProfileConfig(this.spec.id, opts.profile, {
        homeDir,
        spacesDir,
      });
      if (profile?.env?.GEMINI_CLI_HOME?.trim()) {
        tmpRoots.add(
          path.resolve(
            geminiTmpDirForHome(expandTilde(profile.env.GEMINI_CLI_HOME, homeDir)),
          ),
        );
      }
      if (profile?.shadowHomePath?.trim()) {
        tmpRoots.add(
          path.resolve(geminiTmpDirForHome(profile.shadowHomePath)),
        );
      }
    }

    const envGeminiHome = (process.env.GEMINI_CLI_HOME ?? "").trim();
    if (envGeminiHome) {
      const configuredHome = path.resolve(realHomeDir(this.homeDir ?? os.homedir()));
      if (path.resolve(homeDir) === configuredHome) {
        tmpRoots.add(
          path.resolve(geminiTmpDirForHome(expandTilde(envGeminiHome, homeDir))),
        );
      }
    }

    const seenFiles = new Set<string>();
    const records: ConversationRecord[] = [];

    for (const tmpRoot of tmpRoots) {
      let projectEntries;
      try {
        projectEntries = readdirSync(tmpRoot, { withFileTypes: true });
      } catch {
        continue;
      }

      const projectsMap = loadGeminiProjectsMap(path.dirname(tmpRoot));

      for (const projEnt of projectEntries) {
        if (!projEnt.isDirectory() || projEnt.name.startsWith(".")) {
          continue;
        }
        const projectHashDir = path.join(tmpRoot, projEnt.name);
        const chatsDir = path.join(projectHashDir, "chats");
        let chatEntries;
        try {
          chatEntries = readdirSync(chatsDir, { withFileTypes: true });
        } catch {
          continue;
        }

        const projectCwd = readGeminiProjectCwd(
          projectHashDir,
          projEnt.name,
          projectsMap,
        );

        for (const chatEnt of chatEntries) {
          if (
            !chatEnt.isFile() ||
            !chatEnt.name.startsWith("session-") ||
            !chatEnt.name.endsWith(".json")
          ) {
            continue;
          }

          const filePath = path.join(chatsDir, chatEnt.name);
          const resolvedPath = path.resolve(filePath);
          if (seenFiles.has(resolvedPath)) continue;
          seenFiles.add(resolvedPath);

          let st;
          try {
            st = statSync(filePath);
          } catch {
            continue;
          }

          let doc: Record<string, unknown>;
          try {
            const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
            if (!isPlainRecord(parsed)) continue;
            doc = parsed;
          } catch {
            continue;
          }

          const stem = chatEnt.name.replace(/\.json$/u, "");
          const id =
            strField(doc, "sessionId") ||
            strField(doc, "session_id") ||
            strField(doc, "id") ||
            stem;

          const msgs = parseGeminiMessagesFromDoc(doc);
          const title =
            strField(doc, "title") || strField(doc, "summary") || undefined;
          const cwd =
            strField(doc, "cwd") ||
            strField(doc, "projectRoot") ||
            strField(doc, "project_root") ||
            strField(doc, "workspacePath") ||
            strField(doc, "directory") ||
            projectCwd ||
            undefined;
          const firstMessage = msgs.find((m) => m.role === "user")?.text;
          const lastMessage =
            msgs.length > 0 ? msgs[msgs.length - 1]!.text : undefined;
          const model =
            strField(doc, "model") ||
            [...msgs].reverse().find((m) => m.model)?.model ||
            undefined;

          const firstMsgTs = msgs.find((m) => m.timestampMs !== undefined)?.timestampMs;
          const lastMsgTs = [...msgs]
            .reverse()
            .find((m) => m.timestampMs !== undefined)?.timestampMs;

          const createdAtMs =
            normalizeEpochMs(doc.startTime ?? doc.createdAt ?? doc.created_at) ||
            firstMsgTs ||
            Math.trunc(st.birthtimeMs || st.mtimeMs);
          const updatedAtMs =
            normalizeEpochMs(doc.lastUpdated ?? doc.updatedAt ?? doc.updated_at) ||
            lastMsgTs ||
            Math.trunc(st.mtimeMs) ||
            createdAtMs;

          records.push({
            id,
            agent: this.spec.id,
            app: this.spec.displayApp,
            ...(opts.profile ? { profile: opts.profile } : {}),
            ...(cwd ? { cwd } : {}),
            ...(title ? { title } : {}),
            ...(firstMessage ? { firstMessage } : {}),
            ...(lastMessage ? { lastMessage } : {}),
            ...(model ? { model } : {}),
            sourcePath: filePath,
            resumeTarget: id,
            createdAtMs,
            updatedAtMs,
            messageCount: msgs.length,
          });
        }
      }
    }

    records.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return records;
  }

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    const reqEnv = req.env ?? process.env;
    const baseHome = realHomeDir(req.homeDir ?? this.homeDir ?? os.homedir());
    const spacesDir =
      req.spacesDir ?? this.spacesDir ?? defaultSpacesDir(baseHome, reqEnv);

    const { profile } = loadEffectiveProfileConfig(this.spec.id, req.profile, {
      homeDir: baseHome,
      spacesDir,
    });

    return buildStandardInteractiveLaunch(
      this.spec,
      req,
      {
        shadowVar: "GEMINI_CLI_HOME",
        accessArgs: GEMINI_ACCESS_ARGS,
        routerEnv: (router) => ({
          GOOGLE_GEMINI_BASE_URL: router.url,
          GEMINI_MODEL_ROUTER: "1",
          GEMINI_API_KEY: router.apiKey,
        }),
        noRouterUnsets: [
          "GOOGLE_GEMINI_BASE_URL",
          "GEMINI_MODEL_ROUTER",
          "GEMINI_API_KEY",
        ],
        customize: (spec) => {
          if (profile?.binaryPath) {
            return spec;
          }
          const localDist = resolveGeminiLocalDistEntry(baseHome, reqEnv);
          if (!localDist) {
            return spec;
          }
          return {
            ...spec,
            argv: ["node", localDist, ...spec.argv.slice(1)],
          };
        },
      },
      { homeDir: this.homeDir, spacesDir: this.spacesDir },
    );
  }

  prepareProfileHome(ctx: ProfilePrepareContext): void {
    prepareStandardProfileHome(this.spec, ctx);
  }

  startHeadless(req: HeadlessStartRequest): HeadlessSession {
    const launch = this.buildInteractiveLaunch(req);
    if (this.headlessFactory) {
      return this.headlessFactory(req, launch);
    }
    return new GeminiHeadlessExecutor({
      threadId: req.threadId,
      launch,
      sessionId: req.sessionId,
    });
  }

  readDelta(
    sessionId: string,
    _cwd: string,
    cursor?: DeltaCursor,
    _configDir?: string,
  ): DeltaReadResult {
    return createEmptyDelta(sessionId, cursor);
  }

  stopAndFlush(opts: StopAndFlushOptions): Promise<DeltaReadResult | null> {
    return runStandardStopAndFlush(this, opts);
  }
}
