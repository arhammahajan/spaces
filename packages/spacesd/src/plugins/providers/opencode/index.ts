import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TokenUsage, UsageLimitWindow } from "@spaces/types";
import type { VendorSessionLookup } from "../../../resurrect/capture";
import {
  isSafeRegularFile,
  resolveProfileEnv,
  resolveProfileHome,
  safeLimitFetch,
  sanitizeAndRedact,
  sha256Fingerprint,
} from "../../../telemetry/helpers";
import {
  listJsonStoreConversations,
  parseJsonOrJsonlLog,
  type JsonStoreScanSpec,
} from "../../helpers/json-store";
import {
  buildStandardInteractiveLaunch,
  buildStandardResumeArgs,
  createEmptyDelta,
  runStandardStopAndFlush,
} from "../../helpers/launch";
import {
  normalizeEpochMs,
  sqliteTableExists,
  withReadOnlySqlite,
} from "../../helpers/sqlite-store";
import { loadProfileConfig, realHomeDir } from "../../profiles";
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
  ProviderUsageLimits,
  QuotaQuery,
  SessionMetrics,
  SessionTelemetryQuery,
  StopAndFlushOptions,
  UsageRecordInput,
  UsageScanOptions,
} from "../../types";
import { OpenCodeHeadlessExecutor } from "./executor";

const MAX_DERIVED_TITLE_LEN = 120;
const TELEMETRY_MAX_HISTORY = 64;
const SESSION_WINDOW_MINS = 300;
const WEEKLY_WINDOW_MINS = 10080;
const OPENCODE_USAGE_API_URL = "https://opencode.ai/zen/go/v1/usage";
const OPENCODE_DB_NAME_RE = /^opencode(?:-[a-zA-Z0-9_-]+)?\.db$/;

const OPENCODE_DB_REL = path.join(".local", "share", "opencode", "opencode.db");
const OPENCODE_JSON_SPEC: JsonStoreScanSpec = {
  agent: "opencode",
  app: "opencode",
  relDirs: [
    path.join(".local", "share", "opencode", "storage", "session"),
    path.join(".opencode", "sessions"),
  ],
};

const BOILERPLATE_USER_PREFIXES = [
  "<local-command-caveat>",
  "<command-name>",
  "<command-message>",
  "<system-reminder>",
  "<ide_opened_file>",
  "<ide_selection>",
  "[request interrupted",
] as const;

export interface OpenCodePluginOptions {
  homeDir?: string;
  spacesDir?: string;
  headlessFactory?: (
    req: HeadlessStartRequest,
    launch: InteractiveLaunchSpec,
  ) => HeadlessSession;
}

interface SqliteSessionSummary {
  firstUser: string;
  lastText: string;
  msgCount: number;
  model: string;
}

function cleanSingleLine(raw: string, maxRunes: number): string {
  const collapsed = raw.trim().replace(/\s+/g, " ");
  if (!collapsed) return "";
  const runes = Array.from(collapsed);
  if (runes.length <= maxRunes) return collapsed;
  if (maxRunes <= 1) return runes.slice(0, maxRunes).join("");
  return `${runes.slice(0, maxRunes - 1).join("")}…`;
}

function isPlaceholderSessionTitle(s: string): boolean {
  const low = s.trim().toLowerCase();
  if (!low || low === "new session" || low === "untitled") {
    return true;
  }
  return low.startsWith("new session - ");
}

function isBoilerplateUserMessage(text: string): boolean {
  const low = text.trim().toLowerCase();
  return BOILERPLATE_USER_PREFIXES.some((prefix) => low.startsWith(prefix));
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        if (item.trim()) parts.push(item.trim());
      } else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (typeof rec.text === "string" && rec.text.trim()) {
          parts.push(rec.text.trim());
        } else if (typeof rec.content === "string" && rec.content.trim()) {
          parts.push(rec.content.trim());
        }
      }
    }
    return parts.join("\n").trim();
  }
  return "";
}

function extractSqliteMessageText(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  try {
    const doc = JSON.parse(trimmed) as unknown;
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return "";
    const rec = doc as Record<string, unknown>;
    if (typeof rec.text === "string" && rec.text.trim()) {
      return rec.text.trim();
    }
    const content = rec.content ?? rec.parts;
    if (content !== undefined) {
      return extractTextFromContent(content);
    }
  } catch {
    // Ignore malformed JSON.
  }
  return "";
}

function extractSqliteRoleAndModel(raw: string | null | undefined): {
  role: ParsedLogMessage["role"];
  model: string;
} {
  let role: ParsedLogMessage["role"] = "assistant";
  let model = "";
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return { role, model };
  try {
    const doc = JSON.parse(trimmed) as unknown;
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      return { role, model };
    }
    const rec = doc as Record<string, unknown>;
    if (typeof rec.role === "string") {
      const r = rec.role.trim().toLowerCase();
      if (r === "user" || r === "human") role = "user";
      else if (r === "system") role = "system";
      else if (r === "tool") role = "tool";
      else role = "assistant";
    }
    if (rec.model && typeof rec.model === "object" && !Array.isArray(rec.model)) {
      const m = rec.model as Record<string, unknown>;
      model = String(m.modelID ?? m.id ?? m.model_id ?? m.name ?? "").trim();
    } else if (typeof rec.model === "string") {
      model = rec.model.trim();
    }
  } catch {
    // Ignore malformed JSON.
  }
  return { role, model };
}

function parseSqliteModel(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  if (!s) return "";
  if (s.startsWith("{")) {
    try {
      const obj = JSON.parse(s) as Record<string, unknown>;
      const val = obj.id ?? obj.modelID ?? obj.model_id ?? obj.name;
      return typeof val === "string" ? val.trim() : "";
    } catch {
      return s;
    }
  }
  return s;
}

function sqliteTableColumns(db: Database, tableName: string): Set<string> {
  const cols = new Set<string>();
  try {
    const rows = db
      .query<{ name: string }, []>(`PRAGMA table_info(${tableName})`)
      .all();
    for (const row of rows) {
      if (row.name) cols.add(row.name.trim().toLowerCase());
    }
  } catch {
    // Ignore PRAGMA errors.
  }
  return cols;
}

function loadSqliteSessionSummaries(db: Database): Map<string, SqliteSessionSummary> {
  const out = new Map<string, SqliteSessionSummary>();

  if (sqliteTableExists(db, "message") && sqliteTableExists(db, "part")) {
    try {
      const rows = db
        .query<
          { session_id: string | null; msg_data: string | null; part_data: string | null },
          []
        >(
          `SELECT m.session_id AS session_id, m.data AS msg_data, p.data AS part_data
           FROM message m
           LEFT JOIN part p ON p.message_id = m.id
           ORDER BY m.session_id ASC, m.time_created ASC, p.time_created ASC`,
        )
        .all();
      for (const row of rows) {
        const sid = (row.session_id ?? "").trim();
        if (!sid) continue;
        const { role, model } = extractSqliteRoleAndModel(row.msg_data);
        const text =
          extractSqliteMessageText(row.part_data) ||
          extractSqliteMessageText(row.msg_data);
        const sum = out.get(sid) ?? {
          firstUser: "",
          lastText: "",
          msgCount: 0,
          model: "",
        };
        if (!sum.model && model) sum.model = model;
        if (text) {
          sum.msgCount += 1;
          if (role === "user" && !sum.firstUser && !isBoilerplateUserMessage(text)) {
            sum.firstUser = text;
          }
          sum.lastText = text;
        }
        out.set(sid, sum);
      }
      if (out.size > 0) return out;
    } catch {
      // Fall through to session_message table.
    }
  }

  if (sqliteTableExists(db, "session_message")) {
    try {
      const countRows = db
        .query<{ session_id: string | null; cnt: number }, []>(
          `SELECT session_id, COUNT(*) AS cnt
           FROM session_message
           WHERE lower(type) IN ('user', 'assistant')
           GROUP BY session_id`,
        )
        .all();
      for (const row of countRows) {
        const sid = (row.session_id ?? "").trim();
        if (!sid) continue;
        const sum = out.get(sid) ?? {
          firstUser: "",
          lastText: "",
          msgCount: 0,
          model: "",
        };
        sum.msgCount = row.cnt ?? 0;
        out.set(sid, sum);
      }
    } catch {
      // Ignore count failure.
    }

    try {
      const msgRows = db
        .query<{ session_id: string | null; data: string | null }, []>(
          `SELECT session_id, data
           FROM session_message
           WHERE lower(type) = 'user'
           ORDER BY session_id ASC, seq ASC, time_created ASC`,
        )
        .all();
      for (const row of msgRows) {
        const sid = (row.session_id ?? "").trim();
        if (!sid) continue;
        const text = extractSqliteMessageText(row.data);
        if (!text) continue;
        const sum = out.get(sid) ?? {
          firstUser: "",
          lastText: "",
          msgCount: 0,
          model: "",
        };
        if (sum.msgCount === 0) sum.msgCount = 1;
        if (!sum.firstUser && !isBoilerplateUserMessage(text)) {
          sum.firstUser = text;
        }
        sum.lastText = text;
        out.set(sid, sum);
      }
    } catch {
      // Ignore message read failure.
    }
  }

  return out;
}

function loadOpenCodeSqliteConversations(
  dbPath: string,
  opts: ConversationListOptions,
): ConversationRecord[] {
  const result = withReadOnlySqlite(dbPath, (db) => {
    const tableName = ["session_v2", "session"].find((t) => sqliteTableExists(db, t));
    if (!tableName) return [];

    const summaries = loadSqliteSessionSummaries(db);
    const cols = sqliteTableColumns(db, tableName);
    const colExpr = (name: string): string =>
      cols.has(name.toLowerCase()) ? name : "NULL";

    const query = `SELECT ${colExpr("id")} AS id,
      ${colExpr("parent_id")} AS parent_id,
      ${colExpr("directory")} AS directory,
      ${colExpr("title")} AS title,
      ${colExpr("model")} AS model,
      ${colExpr("time_created")} AS time_created,
      ${colExpr("time_updated")} AS time_updated,
      ${colExpr("time_archived")} AS time_archived
      FROM ${tableName}`;

    const rows = db
      .query<
        {
          id: string | null;
          parent_id: string | null;
          directory: string | null;
          title: string | null;
          model: string | null;
          time_created: unknown;
          time_updated: unknown;
          time_archived: unknown;
        },
        []
      >(query)
      .all();

    const records: ConversationRecord[] = [];
    for (const row of rows) {
      if ((row.parent_id ?? "").trim() !== "") continue;
      const id = (row.id ?? "").trim();
      if (!id) continue;

      const sum = summaries.get(id) ?? {
        firstUser: "",
        lastText: "",
        msgCount: 0,
        model: "",
      };

      let title = cleanSingleLine(row.title ?? "", MAX_DERIVED_TITLE_LEN);
      if (isPlaceholderSessionTitle(title)) {
        if (sum.firstUser) {
          title = cleanSingleLine(sum.firstUser, MAX_DERIVED_TITLE_LEN);
        } else if (sum.lastText) {
          title = cleanSingleLine(sum.lastText, MAX_DERIVED_TITLE_LEN);
        } else if (sum.msgCount === 0) {
          continue;
        } else {
          title = "";
        }
      }

      const model = parseSqliteModel(row.model) || sum.model;
      let createdAtMs = normalizeEpochMs(row.time_created);
      let updatedAtMs = normalizeEpochMs(row.time_updated);
      const archivedMs = normalizeEpochMs(row.time_archived);
      if (updatedAtMs === 0) updatedAtMs = createdAtMs;
      if (createdAtMs === 0) createdAtMs = updatedAtMs;

      const archived = archivedMs > 0;
      if (opts.includeArchived === false && archived) {
        continue;
      }

      const cwd = (row.directory ?? "").trim();
      records.push({
        id,
        agent: "opencode",
        app: "opencode",
        ...(opts.profile ? { profile: opts.profile } : {}),
        ...(cwd ? { cwd } : {}),
        ...(title ? { title } : {}),
        ...(sum.firstUser ? { firstMessage: sum.firstUser } : {}),
        ...(sum.lastText ? { lastMessage: sum.lastText } : {}),
        ...(model ? { model } : {}),
        sourcePath: `${dbPath}#${id}`,
        resumeTarget: id,
        createdAtMs,
        updatedAtMs,
        messageCount: sum.msgCount,
        archived,
      });
    }

    return records;
  });

  return result ?? [];
}

function parseOpenCodeSqliteLog(dbPath: string, sessionId: string): ParsedLogMessage[] {
  if (!sessionId) return [];
  const result = withReadOnlySqlite(dbPath, (db) => {
    if (sqliteTableExists(db, "message") && sqliteTableExists(db, "part")) {
      try {
        const rows = db
          .query<
            { time_created: unknown; msg_data: string | null; part_data: string | null },
            [string]
          >(
            `SELECT m.time_created AS time_created, m.data AS msg_data, p.data AS part_data
             FROM message m
             LEFT JOIN part p ON p.message_id = m.id
             WHERE m.session_id = ?
             ORDER BY m.time_created ASC, p.time_created ASC`,
          )
          .all(sessionId);
        const entries: ParsedLogMessage[] = [];
        for (const row of rows) {
          const { role, model } = extractSqliteRoleAndModel(row.msg_data);
          const text =
            extractSqliteMessageText(row.part_data) ||
            extractSqliteMessageText(row.msg_data);
          if (!text) continue;
          const ts = normalizeEpochMs(row.time_created);
          entries.push({
            role,
            text,
            ...(ts > 0 ? { timestampMs: ts } : {}),
            ...(model ? { model } : {}),
          });
        }
        if (entries.length > 0) return entries;
      } catch {
        // Fall through to session_message.
      }
    }

    if (sqliteTableExists(db, "session_message")) {
      try {
        const rows = db
          .query<{ type: string | null; time_created: unknown; data: string | null }, [string]>(
            `SELECT type, time_created, data
             FROM session_message
             WHERE session_id = ?
             ORDER BY seq ASC, time_created ASC`,
          )
          .all(sessionId);
        const entries: ParsedLogMessage[] = [];
        for (const row of rows) {
          const text = extractSqliteMessageText(row.data);
          if (!text) continue;
          const role: ParsedLogMessage["role"] =
            (row.type ?? "").trim().toLowerCase() === "user" ? "user" : "assistant";
          const ts = normalizeEpochMs(row.time_created);
          entries.push({
            role,
            text,
            ...(ts > 0 ? { timestampMs: ts } : {}),
          });
        }
        return entries;
      } catch {
        return [];
      }
    }

    return [];
  });
  return result ?? [];
}

function needsOpenCodeStandalone(args: string[]): boolean {
  const first = args[0] ?? "";
  if (!(first === "" || first.startsWith("-") || first === "mini")) {
    return false;
  }
  for (const a of args) {
    if (a === "--standalone" || a === "--server" || a.startsWith("--server=")) {
      return false;
    }
  }
  return true;
}

export class OpenCodePlugin implements HarnessPlugin {
  readonly spec: HarnessPluginSpec = {
    id: "opencode",
    aliases: ["open-code", "herdr:opencode", "oc"],
    displayApp: "OpenCode",
    cliDisplayApp: "opencode",
    binary: "opencode",
    screenManifestId: "opencode",
    oscAuthority: true,
    resumeFlag: "--session",
    positionalResume: false,
    uniqueExplicitSessions: false,
    titlePrefixes: ["OC | ", "OpenCode - ", "OpenCode: "],
    mcpTargets: [".config/opencode/opencode.json"],
    profileLayout: {
      sharedHomeRel: { base: "data", rel: "opencode" },
    },
  };

  private readonly opts: OpenCodePluginOptions;

  constructor(opts: OpenCodePluginOptions = {}) {
    this.opts = opts;
  }

  resumeArgs(sessionId: string): string[] {
    return buildStandardResumeArgs(this.spec, sessionId);
  }

  storePaths(homeDir: string): string[] {
    return [
      path.join(homeDir, OPENCODE_DB_REL),
      path.join(homeDir, "opencode", "opencode.db"),
      ...OPENCODE_JSON_SPEC.relDirs.map((rel) => path.join(homeDir, rel)),
    ];
  }

  listConversations(opts: ConversationListOptions): ConversationRecord[] {
    const dbCandidates = [
      path.join(opts.homeDir, OPENCODE_DB_REL),
      path.join(opts.homeDir, "opencode", "opencode.db"),
    ];
    const sqliteRecords: ConversationRecord[] = [];
    const seenSqlite = new Set<string>();
    for (const dbPath of dbCandidates) {
      for (const rec of loadOpenCodeSqliteConversations(dbPath, opts)) {
        if (!seenSqlite.has(rec.id)) {
          seenSqlite.add(rec.id);
          sqliteRecords.push(rec);
        }
      }
    }
    const jsonRecords = listJsonStoreConversations(OPENCODE_JSON_SPEC, opts);

    if (sqliteRecords.length === 0) return jsonRecords;
    if (jsonRecords.length === 0) return sqliteRecords;

    const seen = new Set(sqliteRecords.map((r) => r.id));
    const merged = [...sqliteRecords];
    for (const rec of jsonRecords) {
      if (!seen.has(rec.id)) {
        seen.add(rec.id);
        merged.push(rec);
      }
    }
    return merged;
  }

  parseLog(sourcePath: string): ParsedLogMessage[] {
    const hashIdx = sourcePath.indexOf("#");
    if (hashIdx >= 0) {
      const dbPath = sourcePath.slice(0, hashIdx);
      const sessionId = sourcePath.slice(hashIdx + 1).trim();
      return parseOpenCodeSqliteLog(dbPath, sessionId);
    }
    return parseJsonOrJsonlLog(sourcePath);
  }

  resolveVendorSession: VendorSessionLookup = (
    _agent,
    cwd,
    profile,
    title,
    exclude,
  ) => {
    const baseHome = realHomeDir(this.opts.homeDir ?? os.homedir());
    let homeDir = baseHome;
    if (profile && profile !== "default") {
      const cfg = loadProfileConfig(this.spec.id, profile, {
        homeDir: baseHome,
        spacesDir: this.opts.spacesDir,
      });
      if (cfg?.shadowHomePath) {
        homeDir = cfg.shadowHomePath;
      } else if (cfg?.homePath) {
        homeDir = cfg.homePath;
      }
    }

    const available = this.storePaths(homeDir).some((p) => existsSync(p));
    if (!available) {
      return { sessionId: "", storeAvailable: false };
    }

    const records = this.listConversations({
      homeDir,
      profile: profile || undefined,
      includeArchived: false,
    });
    const normCwd = cwd ? path.resolve(cwd) : "";
    const normTitle = title.trim().toLowerCase();

    const matching = records
      .filter((r) => !exclude.has(r.id))
      .filter((r) => !normCwd || !r.cwd || path.resolve(r.cwd) === normCwd)
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);

    if (normTitle) {
      const exact = matching.find(
        (r) =>
          (r.title && r.title.trim().toLowerCase() === normTitle) ||
          (r.firstMessage && r.firstMessage.trim().toLowerCase() === normTitle),
      );
      if (exact) return { sessionId: exact.id, storeAvailable: true };
    }

    return {
      sessionId: matching[0]?.id ?? "",
      storeAvailable: true,
    };
  };

  buildInteractiveLaunch(req: InteractiveLaunchRequest): InteractiveLaunchSpec {
    return buildStandardInteractiveLaunch(
      this.spec,
      req,
      {
        shadowVar: "XDG_DATA_HOME",
        accessArgs: {
          auto: ["--auto-approve"],
        },
        customize: (spec) => {
          const args = spec.argv.slice(1);
          if (needsOpenCodeStandalone(args)) {
            return {
              ...spec,
              argv: [spec.argv[0]!, "--standalone", ...args],
            };
          }
          return spec;
        },
      },
      this.opts,
    );
  }

  startHeadless(req: HeadlessStartRequest): HeadlessSession {
    const launch = this.buildInteractiveLaunch(req);
    if (this.opts.headlessFactory) {
      return this.opts.headlessFactory(req, launch);
    }
    return new OpenCodeHeadlessExecutor({
      threadId: req.threadId,
      launch,
      sessionId: req.sessionId,
      accessLevel: req.accessLevel,
      model: req.model,
      effort: req.effort,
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

  readUsage(opts: UsageScanOptions): UsageRecordInput[] {
    if (opts.signal?.aborted) return [];
    const homeDir = opts.homeDir.trim();
    if (!homeDir) return [];

    const roots = resolveOpenCodeUsageDirs(homeDir, opts.isRealHome, opts.env);
    const seenDedupe = new Set<string>();
    const all: UsageRecordInput[] = [];

    for (const root of roots) {
      if (opts.signal?.aborted) break;
      try {
        if (!statSync(root).isDirectory()) continue;
      } catch {
        continue;
      }

      // 1. Scan opencode*.db SQLite databases (opencode.db first).
      let dbNames: string[] = [];
      try {
        const entries = readdirSync(root, { withFileTypes: true });
        dbNames = entries
          .filter((e) => !e.isDirectory() && OPENCODE_DB_NAME_RE.test(e.name))
          .map((e) => e.name)
          .sort((a, b) => {
            if (a === "opencode.db") return -1;
            if (b === "opencode.db") return 1;
            return a < b ? -1 : a > b ? 1 : 0;
          });
      } catch {
        dbNames = [];
      }

      for (const name of dbNames) {
        if (opts.signal?.aborted) break;
        const dbPath = path.join(root, name);
        if (!isSafeRegularFile(dbPath)) continue;
        const recs = scanOpenCodeSqliteUsage(dbPath, opts, seenDedupe);
        all.push(...recs);
      }

      // 2. Scan legacy <root>/storage/message/**/*.json files.
      const legacyRoot = path.join(root, "storage", "message");
      if (existsSync(legacyRoot)) {
        const jsonFiles: string[] = [];
        walkOpenCodeJsonFiles(legacyRoot, jsonFiles, opts.signal);
        for (const filePath of jsonFiles) {
          if (opts.signal?.aborted) break;
          if (!isSafeRegularFile(filePath)) continue;
          const id = path.basename(filePath, path.extname(filePath));
          if (id && seenDedupe.has(`opencode:${id}`)) continue;
          if (opts.sinceMs) {
            try {
              const st = statSync(filePath);
              if (st.mtimeMs < opts.sinceMs) continue;
            } catch {
              continue;
            }
          }
          let raw: string;
          try {
            raw = readFileSync(filePath, "utf8");
          } catch {
            continue;
          }
          const rec = parseOpenCodeUsageMessage(raw, {
            id,
            sessionId: "",
            tsMs: 0,
            directory: "",
            filePath,
            profile: opts.profile,
          });
          if (!rec) continue;
          if (opts.sinceMs && rec.tsMs < opts.sinceMs) continue;
          if (rec.dedupeKey) {
            if (seenDedupe.has(rec.dedupeKey)) continue;
            seenDedupe.add(rec.dedupeKey);
          }
          all.push(rec);
        }
      }
    }

    return all;
  }

  readSessionTelemetry(q: SessionTelemetryQuery): SessionMetrics | null {
    if (q.signal?.aborted) return null;
    const dbPath = resolveOpenCodeTelemetryDbPath(q);
    if (!dbPath || !isSafeRegularFile(dbPath)) return null;

    return withReadOnlySqlite<SessionMetrics | null>(dbPath, (db) => {
      const sessionTable = ["session_v2", "session"].find((t) => sqliteTableExists(db, t));
      if (!sessionTable) return null;

      const cols = sqliteTableColumns(db, sessionTable);
      const colExpr = (name: string): string => (cols.has(name.toLowerCase()) ? name : "NULL");
      const selectClause = `SELECT ${colExpr("id")} AS id, ${colExpr("title")} AS title, ${colExpr("directory")} AS directory, ${colExpr("model")} AS model FROM ${sessionTable}`;

      let sessionRow:
        | { id: string | null; title: string | null; directory: string | null; model: string | null }
        | null
        | undefined = null;

      const sid = (q.sessionId ?? "").trim();
      const cwd = (q.cwd ?? "").trim();
      if (sid) {
        sessionRow = db
          .query<
            { id: string | null; title: string | null; directory: string | null; model: string | null },
            [string]
          >(`${selectClause} WHERE id = ? LIMIT 1`)
          .get(sid);
      } else if (cwd) {
        const orderCol = cols.has("time_updated") ? "time_updated" : "time_created";
        sessionRow = db
          .query<
            { id: string | null; title: string | null; directory: string | null; model: string | null },
            [string]
          >(`${selectClause} WHERE directory = ? ORDER BY ${orderCol} DESC LIMIT 1`)
          .get(cwd);
      } else {
        return null;
      }

      if (!sessionRow) return null;
      const sessionId = (sessionRow.id ?? "").trim();
      if (!sessionId) return null;

      const usage: TokenUsage = {
        input_tokens: 0,
        output_tokens: 0,
        reasoning_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cost_usd: 0,
        cost_priced: false,
      };
      let model = parseSqliteModel(sessionRow.model);
      const summary = sanitizeAndRedact(sessionRow.title ?? "", 160);
      let turnCount = 0;
      let contextTokens = 0;
      let maxContextTokens = 0;
      const tokenHistory: number[] = [];
      const contextHistory: number[] = [];

      if (sqliteTableExists(db, "message")) {
        try {
          const rows = db
            .query<{ data: string | null }, [string]>(
              `SELECT data FROM message WHERE session_id = ? ORDER BY time_created ASC`,
            )
            .all(sessionId);

          let latestModel = "";
          let latestProvider = "";
          for (const row of rows) {
            if (!row.data) continue;
            let doc: unknown;
            try {
              doc = JSON.parse(row.data);
            } catch {
              continue;
            }
            if (!doc || typeof doc !== "object" || Array.isArray(doc)) continue;
            const rec = doc as Record<string, unknown>;
            if (typeof rec.role === "string" && rec.role.trim().toLowerCase() !== "assistant") {
              continue;
            }

            turnCount += 1;

            if (typeof rec.modelID === "string" && rec.modelID.trim()) {
              latestModel = rec.modelID.trim();
            } else if (rec.model && typeof rec.model === "object" && !Array.isArray(rec.model)) {
              const mObj = rec.model as Record<string, unknown>;
              const m = String(mObj.modelID ?? mObj.id ?? "").trim();
              if (m) latestModel = m;
              if (typeof mObj.providerID === "string" && mObj.providerID.trim()) {
                latestProvider = mObj.providerID.trim();
              }
            }
            if (typeof rec.providerID === "string" && rec.providerID.trim()) {
              latestProvider = rec.providerID.trim();
            }

            if (typeof rec.cost === "number" && Number.isFinite(rec.cost) && rec.cost > 0) {
              usage.cost_usd += rec.cost;
            }

            if (rec.tokens && typeof rec.tokens === "object" && !Array.isArray(rec.tokens)) {
              const toks = rec.tokens as Record<string, unknown>;
              const inp = ocNonNegInt(toks.input);
              const out = ocNonNegInt(toks.output);
              const reasoning = ocNonNegInt(toks.reasoning);
              let cacheRead = 0;
              let cacheWrite = 0;
              if (toks.cache && typeof toks.cache === "object" && !Array.isArray(toks.cache)) {
                const c = toks.cache as Record<string, unknown>;
                cacheRead = ocNonNegInt(c.read);
                cacheWrite = ocNonNegInt(c.write);
              }

              usage.input_tokens += inp;
              usage.output_tokens += out;
              usage.reasoning_tokens += reasoning;
              usage.cache_read_tokens += cacheRead;
              usage.cache_write_tokens += cacheWrite;

              const turnTotal = inp + out + reasoning + cacheRead + cacheWrite;
              if (turnTotal > 0) {
                appendCapped(tokenHistory, turnTotal, TELEMETRY_MAX_HISTORY);
              }

              let turnCtx = inp + cacheRead;
              if (turnCtx === 0 && cacheWrite > 0) turnCtx = inp + cacheWrite;
              if (turnCtx === 0) turnCtx = inp + out;
              if (turnCtx > 0) {
                contextTokens = turnCtx;
                if (turnCtx > maxContextTokens) maxContextTokens = turnCtx;
                appendCapped(contextHistory, turnCtx, TELEMETRY_MAX_HISTORY);
              }
            }
          }

          if (latestProvider && latestModel) {
            model = `${latestProvider}/${latestModel}`;
          } else if (latestModel) {
            model = latestModel;
          }
        } catch {
          // Ignore query failure.
        }
      }

      if (contextTokens === 0 && usage.input_tokens + usage.output_tokens > 0) {
        contextTokens = usage.input_tokens + usage.output_tokens;
      }
      if (usage.cost_usd > 0) {
        usage.cost_priced = true;
      }

      return {
        sessionId,
        ...(model ? { model } : {}),
        ...(summary ? { summary } : {}),
        usage,
        contextTokens,
        contextWindow: estimateContextWindow(model, maxContextTokens),
        turnCount,
        compactions: 0,
        ...(usage.cost_usd > 0 ? { costUsd: usage.cost_usd } : {}),
        tokenHistory,
        contextHistory,
      };
    });
  }

  async readQuota(q: QuotaQuery): Promise<ProviderUsageLimits | null> {
    const nowMs = Date.now();
    const unavailable = (
      reason: "unsupported" | "missing_credentials" | "probe_failed" | "rate_limited",
      message: string,
    ): ProviderUsageLimits => ({
      provider: "opencode",
      profile: q.profile,
      ...(q.displayName ? { displayName: q.displayName } : {}),
      source: "api",
      observedAtMs: nowMs,
      windows: [],
      unavailable: { reason, message },
    });

    let apiKey = "";
    try {
      apiKey = resolveOpenCodeQuotaApiKey(q);
    } catch {
      return unavailable("probe_failed", "Could not read OpenCode credentials.");
    }

    if (!apiKey) {
      return unavailable("missing_credentials", "OpenCode Go credentials not found.");
    }
    if (q.mode === "localOnly") {
      return null;
    }

    let resp;
    try {
      resp = await safeLimitFetch(OPENCODE_USAGE_API_URL, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        fetchFn: q.fetchFn,
        signal: q.signal,
      });
    } catch {
      return unavailable("probe_failed", "OpenCode Go could not read usage.");
    }

    if (resp.status === 403) {
      return unavailable("unsupported", "OpenCode Go subscription is not active.");
    }
    if (resp.status === 429) {
      return unavailable("rate_limited", "OpenCode Go usage endpoint rate limited.");
    }
    if (!resp.ok) {
      return unavailable("probe_failed", `OpenCode Go usage endpoint returned HTTP ${resp.status}.`);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(resp.bodyText);
    } catch {
      return unavailable("probe_failed", "OpenCode Go returned invalid usage payload.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return unavailable("probe_failed", "OpenCode Go returned invalid usage payload.");
    }
    const usageObj = (parsed as Record<string, unknown>).usage;
    if (!usageObj || typeof usageObj !== "object" || Array.isArray(usageObj)) {
      return unavailable("probe_failed", "OpenCode Go returned invalid usage payload.");
    }
    const u = usageObj as Record<string, unknown>;

    const windows: UsageLimitWindow[] = [];
    const addWindow = (
      raw: unknown,
      id: string,
      kind: "session" | "weekly" | "monthly",
      label: string,
      durationMins?: number,
    ) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      const w = raw as Record<string, unknown>;
      if (typeof w.percent !== "number" || !Number.isFinite(w.percent)) return;
      const resetsAtMs =
        typeof w.resetsAt === "string" && w.resetsAt.trim()
          ? Date.parse(w.resetsAt.trim())
          : undefined;
      windows.push({
        id,
        label,
        kind,
        used_percent: Math.max(0, Math.min(100, w.percent)),
        ...(durationMins !== undefined ? { duration_mins: durationMins } : {}),
        ...(resetsAtMs !== undefined && Number.isFinite(resetsAtMs) && resetsAtMs > 0
          ? { resets_at_ms: resetsAtMs }
          : {}),
      });
    };

    addWindow(u.rolling, "go_rolling", "session", "Go · Session", SESSION_WINDOW_MINS);
    addWindow(u.weekly, "go_weekly", "weekly", "Go · Weekly", WEEKLY_WINDOW_MINS);
    addWindow(u.monthly, "go_monthly", "monthly", "Go · Monthly");

    return {
      provider: "opencode",
      profile: q.profile,
      ...(q.displayName ? { displayName: q.displayName } : {}),
      plan: "Go",
      source: "api",
      observedAtMs: nowMs,
      credentialFingerprint: sha256Fingerprint("opencode-go", apiKey),
      windows,
    };
  }
}

function ocNonNegInt(val: unknown): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) return 0;
  return Math.trunc(val);
}

function appendCapped(arr: number[], value: number, maxLen: number): void {
  arr.push(value);
  if (arr.length > maxLen) {
    arr.splice(0, arr.length - maxLen);
  }
}

function estimateContextWindow(model: string, maxObserved: number): number {
  const low = model.toLowerCase();
  let base = 200_000;
  if (low.includes("1m") || low.includes("gemini-2") || low.includes("gemini-1.5")) {
    base = 1_000_000;
  } else if (low.includes("gpt-5") || low.includes("codex")) {
    base = 272_000;
  }
  if (maxObserved > base) {
    return maxObserved > 400_000 ? 1_000_000 : Math.max(base, maxObserved);
  }
  return base;
}

function expandOpenCodeHomePath(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/")) return path.join(homeDir, trimmed.slice(2));
  return trimmed;
}

function resolveOpenCodeUsageDirs(
  homeDir: string,
  isRealHome: boolean,
  env?: Record<string, string | undefined>,
): string[] {
  const dirs = new Set<string>();
  const dataDirEnv = (
    env?.OPENCODE_DATA_DIR ??
    (isRealHome ? process.env.OPENCODE_DATA_DIR : undefined) ??
    ""
  ).trim();
  if (dataDirEnv) {
    for (const part of dataDirEnv.split(",")) {
      const expanded = expandOpenCodeHomePath(part, homeDir);
      if (expanded) dirs.add(expanded);
    }
  }
  const xdgEnv = (
    env?.XDG_DATA_HOME ??
    (isRealHome ? process.env.XDG_DATA_HOME : undefined) ??
    ""
  ).trim();
  if (xdgEnv && path.isAbsolute(xdgEnv)) {
    dirs.add(path.join(xdgEnv, "opencode"));
  }
  dirs.add(path.join(homeDir, ".local", "share", "opencode"));
  if (!isRealHome && existsSync(path.join(homeDir, "opencode"))) {
    dirs.add(path.join(homeDir, "opencode"));
  }
  return Array.from(dirs);
}

function walkOpenCodeJsonFiles(dir: string, out: string[], signal?: AbortSignal, depth = 0): void {
  if (depth > 8 || signal?.aborted) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (signal?.aborted) return;
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkOpenCodeJsonFiles(full, out, signal, depth + 1);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".json")) {
      out.push(full);
    }
  }
}

function scanOpenCodeSqliteUsage(
  dbPath: string,
  opts: UsageScanOptions,
  seenDedupe: Set<string>,
): UsageRecordInput[] {
  const out = withReadOnlySqlite<UsageRecordInput[]>(dbPath, (db) => {
    const sessionDirs = new Map<string, string>();
    for (const table of ["session", "session_v2"]) {
      if (!sqliteTableExists(db, table)) continue;
      const cols = sqliteTableColumns(db, table);
      if (!cols.has("id")) continue;
      const dirCol = cols.has("directory")
        ? "directory"
        : cols.has("cwd")
          ? "cwd"
          : cols.has("project_dir")
            ? "project_dir"
            : "";
      if (!dirCol) continue;
      try {
        const rows = db
          .query<{ id: string | null; dir: string | null }, []>(
            `SELECT id, ${dirCol} AS dir FROM ${table}`,
          )
          .all();
        for (const r of rows) {
          const sid = (r.id ?? "").trim();
          const d = (r.dir ?? "").trim();
          if (sid && d && !sessionDirs.has(sid)) {
            sessionDirs.set(sid, d);
          }
        }
      } catch {
        // Ignore query error.
      }
    }

    const records: UsageRecordInput[] = [];
    for (const table of ["message", "session_message"]) {
      if (!sqliteTableExists(db, table)) continue;
      const cols = sqliteTableColumns(db, table);
      if (!cols.has("data")) continue;

      const idExpr = cols.has("id") ? "id" : "''";
      const sessionExpr = cols.has("session_id") ? "session_id" : "''";
      const createdExpr = cols.has("time_created") ? "time_created" : "NULL";

      const where: string[] = [];
      const params: Array<string | number> = [];
      if (table === "session_message" && cols.has("type")) {
        where.push("type = 'assistant'");
      }
      if (cols.has("time_created") && opts.sinceMs && opts.sinceMs > 0) {
        where.push("time_created >= ?");
        params.push(opts.sinceMs);
      }

      const sql = `SELECT ${idExpr} AS id, ${sessionExpr} AS session_id, data, ${createdExpr} AS time_created FROM ${table}${
        where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""
      }`;

      try {
        const rows = db
          .query<
            {
              id: string | null;
              session_id: string | null;
              data: string | null;
              time_created: unknown;
            },
            Array<string | number>
          >(sql)
          .all(...params);

        for (const row of rows) {
          if (opts.signal?.aborted) break;
          if (!row.data) continue;
          const sid = (row.session_id ?? "").trim();
          const rec = parseOpenCodeUsageMessage(row.data, {
            id: (row.id ?? "").trim(),
            sessionId: sid,
            tsMs: normalizeEpochMs(row.time_created),
            directory: sessionDirs.get(sid) ?? "",
            filePath: dbPath,
            profile: opts.profile,
          });
          if (!rec) continue;
          if (opts.sinceMs && rec.tsMs < opts.sinceMs) continue;
          if (rec.dedupeKey) {
            if (seenDedupe.has(rec.dedupeKey)) continue;
            seenDedupe.add(rec.dedupeKey);
          }
          records.push(rec);
        }
      } catch {
        // Ignore table query error.
      }
    }

    return records;
  });

  return out ?? [];
}

function parseOpenCodeUsageMessage(
  raw: string,
  fb: {
    id: string;
    sessionId: string;
    tsMs: number;
    directory: string;
    filePath: string;
    profile?: string;
  },
): UsageRecordInput | null {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  const msg = doc as Record<string, unknown>;

  if (typeof msg.role === "string" && msg.role.trim() !== "" && msg.role.trim() !== "assistant") {
    return null;
  }
  if (!msg.tokens || typeof msg.tokens !== "object" || Array.isArray(msg.tokens)) {
    return null;
  }
  const toks = msg.tokens as Record<string, unknown>;

  let model = "";
  if (msg.model && typeof msg.model === "object" && !Array.isArray(msg.model)) {
    const m = msg.model as Record<string, unknown>;
    model = String(m.id ?? m.modelID ?? "").trim();
  }
  if (!model && typeof msg.modelID === "string") {
    model = msg.modelID.trim();
  }
  if (!model) return null;

  let tsMs = 0;
  if (msg.time && typeof msg.time === "object" && !Array.isArray(msg.time)) {
    tsMs = normalizeEpochMs((msg.time as Record<string, unknown>).created);
  }
  if (tsMs <= 0) tsMs = fb.tsMs;
  if (tsMs <= 0) return null;

  let cachedInput = 0;
  let cacheCreation = 0;
  if (toks.cache && typeof toks.cache === "object" && !Array.isArray(toks.cache)) {
    const c = toks.cache as Record<string, unknown>;
    cachedInput = ocNonNegInt(c.read);
    cacheCreation = ocNonNegInt(c.write);
  }
  const uncachedInput = ocNonNegInt(toks.input);
  const reasoningTokens = ocNonNegInt(toks.reasoning);
  const outputTokens = ocNonNegInt(toks.output) + reasoningTokens;

  if (uncachedInput + cachedInput + cacheCreation + outputTokens <= 0) {
    return null;
  }

  const id = fb.id || (typeof msg.id === "string" ? msg.id.trim() : "");
  const dedupeKey = id ? `opencode:${id}` : undefined;
  const sessionId = fb.sessionId || (typeof msg.sessionID === "string" ? msg.sessionID.trim() : "");

  let cwd = fb.directory;
  if (!cwd && typeof msg.directory === "string") cwd = msg.directory.trim();
  if (!cwd && typeof msg.cwd === "string") cwd = msg.cwd.trim();
  if (!cwd && msg.path && typeof msg.path === "object" && !Array.isArray(msg.path)) {
    const p = msg.path as Record<string, unknown>;
    cwd = String(p.cwd ?? p.root ?? "").trim();
  }

  const reportedCostUsd =
    typeof msg.cost === "number" && Number.isFinite(msg.cost) && msg.cost > 0
      ? msg.cost
      : undefined;

  return {
    filePath: fb.filePath,
    ...(dedupeKey ? { dedupeKey } : {}),
    provider: "opencode",
    ...(fb.profile ? { profile: fb.profile } : {}),
    sessionId,
    ...(cwd ? { cwd } : {}),
    model,
    speed: "standard",
    tsMs,
    uncachedInput,
    cachedInput,
    cacheCreation,
    outputTokens,
    reasoningTokens,
    ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}),
  };
}

function resolveOpenCodeTelemetryDbPath(q: SessionTelemetryQuery): string {
  const candidates: string[] = [];
  if (q.homeDir.trim()) {
    candidates.push(path.join(q.homeDir.trim(), ".local", "share", "opencode", "opencode.db"));
  }
  for (const r of q.configRoots) {
    const trimmed = r.trim();
    if (trimmed) {
      candidates.push(path.join(trimmed, "opencode.db"));
      candidates.push(path.join(trimmed, "opencode", "opencode.db"));
    }
  }
  const xdg = (process.env.XDG_DATA_HOME ?? "").trim();
  if (xdg) {
    candidates.push(path.join(xdg, "opencode", "opencode.db"));
  }
  for (const c of candidates) {
    if (isSafeRegularFile(c)) return c;
  }
  return "";
}

function resolveOpenCodeQuotaApiKey(q: QuotaQuery): string {
  let authDoc: Record<string, unknown> | null = null;
  const rawAuthContent = resolveProfileEnv(q, "OPENCODE_AUTH_CONTENT");
  if (rawAuthContent) {
    const parsed = JSON.parse(rawAuthContent) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      authDoc = parsed as Record<string, unknown>;
    }
  } else {
    let dataHome = resolveProfileEnv(q, "XDG_DATA_HOME");
    if (!dataHome) {
      const homeDir = resolveProfileHome(q);
      if (homeDir) {
        dataHome = path.join(homeDir, ".local", "share");
      }
    }
    if (dataHome) {
      const authPath = path.join(dataHome, "opencode", "auth.json");
      if (isSafeRegularFile(authPath)) {
        const raw = readFileSync(authPath, "utf8");
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          authDoc = parsed as Record<string, unknown>;
        }
      }
    }
  }

  if (authDoc) {
    const go = authDoc["opencode-go"];
    if (go && typeof go === "object" && !Array.isArray(go)) {
      const goObj = go as Record<string, unknown>;
      if (goObj.type === "api" && typeof goObj.key === "string" && goObj.key.trim()) {
        return goObj.key.trim();
      }
    }
  }

  return resolveProfileEnv(q, "OPENCODE_API_KEY");
}
