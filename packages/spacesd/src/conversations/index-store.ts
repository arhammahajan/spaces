import { statSync } from "node:fs";
import * as path from "node:path";
import type {
  BackendConversationsReindexResult,
  ConversationEntry,
  ConversationSearchHit,
  ConversationSearchRequest,
} from "@spaces/types";
import type { HarnessPluginRegistry } from "../plugins/registry";
import type { ParsedLogMessage } from "../plugins/types";
import { canonicalConversationAgent, type SpacesStore } from "../store/db";
import { effectiveTimeMs, matchAndBuildSnippet } from "./service";

const DEFAULT_MAX_WORKERS = 8;
const MAX_CONV_SNIPPET_RUNES = 140;

export interface ConversationIndexStats {
  indexed_sources: number;
  indexed_messages: number;
}

export interface ConversationIndexSyncOptions {
  force?: boolean;
  maxWorkers?: number;
  nowMs?: number;
}

interface ExistingSourceRow {
  agent: string;
  session_id: string;
  fingerprint: string;
}

interface FtsSearchRow {
  agent: string;
  session_id: string;
  kind: string;
  role: string;
  title: string;
  preview: string;
  cwd: string;
  branch: string;
  model: string;
  text: string;
  rank: number;
}

interface FallbackSourceRow {
  agent: string;
  session_id: string;
}

interface FallbackMessageRow {
  agent: string;
  session_id: string;
  role: string;
  text: string;
}

type ImportedEntryRow = Omit<
  ConversationEntry,
  "archived" | "space" | "last_outcome" | "last_opened_ms" | "launch_cmd"
> & { archived: number };

export function conversationKey(agent: string, sessionId: string): string {
  const canon = canonicalConversationAgent(agent) || agent.trim().toLowerCase();
  return `${canon}\0${sessionId.trim()}`;
}

/**
 * Computes a deterministic fingerprint for a ConversationEntry so unchanged
 * transcripts can be skipped during incremental FTS5 reindexing.
 */
export function computeConversationFingerprint(entry: ConversationEntry): string {
  const sourcePath = (entry.source_path ?? "").trim();
  const updatedMs = entry.updated_at_ms || 0;
  const msgCount = entry.message_count || 0;
  const titleLen = (entry.title ?? "").length;

  if (sourcePath) {
    const hashIdx = sourcePath.indexOf("#");
    if (hashIdx >= 0) {
      const basePath = sourcePath.slice(0, hashIdx).trim();
      if (basePath) {
        try {
          const st = statSync(basePath);
          return `file:${st.mtimeMs}:${st.size}:u:${updatedMs}:m:${msgCount}`;
        } catch {
          // Fall through to metadata fingerprint.
        }
      }
    } else {
      try {
        const st = statSync(sourcePath);
        return `file:${st.mtimeMs}:${st.size}`;
      } catch {
        // Fall through to metadata fingerprint.
      }
    }
  }

  return `meta:${updatedMs}:${msgCount}:${titleLen}`;
}

/**
 * Builds a safe SQLite FTS5 MATCH expression from a free-text user query.
 * Extracts Unicode letter/digit runs, quotes each term to neutralize FTS5
 * operators and punctuation, and joins them with AND + prefix `*`.
 */
export function buildFts5Query(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return "";

  const matches = trimmed.match(/[\p{L}\p{N}]+/gu);
  if (!matches || matches.length === 0) {
    return "";
  }

  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of matches) {
    const clean = raw.replace(/"/g, "");
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(`"${clean}"*`);
  }
  return terms.join(" AND ");
}

function hasSpecialPunctuation(query: string): boolean {
  return /[^\p{L}\p{N}\s]/u.test(query);
}

function normalizeScope(scope: string | undefined): "all" | "user" | "titles" {
  switch ((scope ?? "").trim().toLowerCase()) {
    case "titles":
      return "titles";
    case "user":
      return "user";
    default:
      return "all";
  }
}

function recencyBonus(tsMs: number): number {
  if (tsMs <= 0) return 0;
  const b = tsMs / 2e12;
  return b >= 0.99 ? 0.99 : b;
}

function bm25Boost(rank: number): number {
  if (!Number.isFinite(rank)) return 0;
  const mag = Math.max(0, -rank);
  // Bounded smoothly in [0, 8) so match-kind priority tiers remain intact.
  return (8 * mag) / (mag + 4);
}

async function runBounded<T, R>(
  items: readonly T[],
  maxWorkers: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) return results;

  let nextIdx = 0;
  const concurrency = Math.min(Math.max(1, maxWorkers), items.length);

  const runners = Array.from({ length: concurrency }, async () => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx]!, idx);
    }
  });

  await Promise.all(runners);
  return results;
}

function scoreMetadataHit(
  entry: ConversationEntry,
  query: string,
  extraBoost = 0,
): ConversationSearchHit | null {
  const fields: Array<{ text: string; baseScore: number }> = [
    { text: entry.title, baseScore: 100.0 },
    { text: entry.id, baseScore: 75.0 },
    { text: entry.cwd, baseScore: 70.0 },
    { text: entry.branch, baseScore: 65.0 },
    { text: entry.model, baseScore: 65.0 },
    { text: entry.profile, baseScore: 65.0 },
    { text: entry.preview, baseScore: 65.0 },
  ];

  let best: ConversationSearchHit | null = null;
  for (const f of fields) {
    if (!f.text || !f.text.trim()) continue;
    const res = matchAndBuildSnippet(f.text, query, MAX_CONV_SNIPPET_RUNES);
    if (!res.matched) continue;
    let score = f.baseScore + extraBoost + recencyBonus(effectiveTimeMs(entry));
    if (res.exact) score += 10.0;
    if (!best || score > best.score) {
      best = {
        conversation: entry,
        match_kind: "metadata",
        match_role: "",
        snippet: res.snippet,
        snippet_highlights: res.spans,
        score,
      };
    }
  }
  return best;
}

function scoreMessageHit(
  entry: ConversationEntry,
  role: string,
  text: string,
  query: string,
  extraBoost = 0,
): ConversationSearchHit | null {
  if (!text || !text.trim()) return null;
  const res = matchAndBuildSnippet(text, query, MAX_CONV_SNIPPET_RUNES);
  if (!res.matched) return null;

  const normRole = role.trim().toLowerCase();
  const base = normRole === "user" ? 80.0 : 50.0;
  let score = base + extraBoost + recencyBonus(effectiveTimeMs(entry));
  if (res.exact) score += 10.0;

  return {
    conversation: entry,
    match_kind: "message",
    match_role: normRole,
    snippet: res.snippet,
    snippet_highlights: res.spans,
    score,
  };
}

function sortAndLimitHits(
  hitsByConv: Map<string, ConversationSearchHit>,
  limit: number,
): ConversationSearchHit[] {
  const hits = Array.from(hitsByConv.values());
  hits.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    const ta = effectiveTimeMs(a.conversation);
    const tb = effectiveTimeMs(b.conversation);
    if (ta !== tb) return tb - ta;
    return a.conversation.id < b.conversation.id
      ? -1
      : a.conversation.id > b.conversation.id
        ? 1
        : 0;
  });

  if (limit > 0 && hits.length > limit) {
    return hits.slice(0, limit);
  }
  return hits;
}

/**
 * Persistent SQLite FTS5 conversation index backed by `SpacesStore` (`v4` tables:
 * `conversation_sources`, `conversation_messages`, `conversation_fts`).
 *
 * Strictly agent-agnostic: interacts with harnesses only via `HarnessPluginRegistry`.
 */
export class ConversationIndexStore {
  private readonly store: SpacesStore;

  constructor(store: SpacesStore) {
    this.store = store;
  }

  stats(): ConversationIndexStats {
    const row = this.store.db
      .query<{ sources: number; messages: number }, []>(
        `SELECT COUNT(*) AS sources,
                COALESCE(SUM(message_count), 0) +
                  (SELECT COUNT(*) FROM conversation_import_messages) AS messages
         FROM conversation_sources`,
      )
      .get();
    return {
      indexed_sources: row?.sources ?? 0,
      indexed_messages: row?.messages ?? 0,
    };
  }

  listImports(): ConversationEntry[] {
    return this.store.db.query<ImportedEntryRow, []>("SELECT * FROM conversation_imports")
      .all()
      .map((row) => ({
        ...row,
        archived: Boolean(row.archived),
        space: "",
        last_outcome: "",
        last_opened_ms: 0,
        launch_cmd: [],
      }));
  }

  countPending(entries: readonly ConversationEntry[]): number {
    if (entries.length === 0) return 0;

    const existing = this.loadFingerprints();
    let pending = 0;
    const seen = new Set<string>();

    for (const entry of entries) {
      const sid = (entry.id ?? "").trim();
      if (!sid) continue;
      const key = conversationKey(entry.agent, sid);
      if (seen.has(key)) continue;
      seen.add(key);

      const fp = computeConversationFingerprint(entry);
      if (existing.get(key) !== fp) {
        pending += 1;
      }
    }

    return pending;
  }

  async syncEntries(
    entries: readonly ConversationEntry[],
    registry: HarnessPluginRegistry,
    opts: ConversationIndexSyncOptions = {},
  ): Promise<BackendConversationsReindexResult> {
    const force = Boolean(opts.force);
    const maxWorkers = Math.max(1, opts.maxWorkers ?? DEFAULT_MAX_WORKERS);
    const nowMs = opts.nowMs ?? Date.now();

    const existing = this.loadFingerprints();

    interface IndexedEntry {
      key: string;
      agent: string;
      sessionId: string;
      entry: ConversationEntry;
      fingerprint: string;
    }

    const incoming = new Map<string, IndexedEntry>();
    for (const entry of entries) {
      const sessionId = (entry.id ?? "").trim();
      if (!sessionId) continue;
      const agent =
        canonicalConversationAgent(entry.agent) || entry.agent.trim().toLowerCase();
      if (!agent) continue;
      const key = `${agent}\0${sessionId}`;
      incoming.set(key, {
        key,
        agent,
        sessionId,
        entry,
        fingerprint: computeConversationFingerprint(entry),
      });
    }

    const stale: Array<{ agent: string; sessionId: string }> = [];
    for (const key of existing.keys()) {
      if (!incoming.has(key)) {
        const sepIdx = key.indexOf("\0");
        if (sepIdx > 0) {
          stale.push({
            agent: key.slice(0, sepIdx),
            sessionId: key.slice(sepIdx + 1),
          });
        }
      }
    }

    const toIndex: IndexedEntry[] = [];
    let skippedSources = 0;
    for (const item of incoming.values()) {
      if (!force && existing.get(item.key) === item.fingerprint) {
        skippedSources += 1;
      } else {
        toIndex.push(item);
      }
    }

    const parsedBatches = await runBounded(toIndex, maxWorkers, async (item) => {
      const sourcePath = (item.entry.source_path ?? "").trim();
      if (!sourcePath) return [] as ParsedLogMessage[];
      const plugin = registry.get(item.agent);
      if (!plugin || plugin.spec.worktreeOnly || !plugin.parseLog) {
        return [] as ParsedLogMessage[];
      }
      try {
        const msgs = await plugin.parseLog(sourcePath);
        return Array.isArray(msgs)
          ? msgs.filter((m) => typeof m?.text === "string" && m.text.trim().length > 0)
          : [];
      } catch {
        return [] as ParsedLogMessage[];
      }
    });

    const db = this.store.db;
    const delSource = db.prepare<unknown, [string, string]>(
      "DELETE FROM conversation_sources WHERE agent = ? AND session_id = ?",
    );
    const delMessages = db.prepare<unknown, [string, string]>(
      "DELETE FROM conversation_messages WHERE agent = ? AND session_id = ?",
    );
    const delFts = db.prepare<unknown, [string, string]>(
      `DELETE FROM conversation_fts WHERE agent = ? AND session_id = ?
       AND kind IN ('metadata', 'message')`,
    );
    const upsertSource = db.prepare<
      unknown,
      [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        number,
        number,
        number,
        number,
      ]
    >(
      `INSERT OR REPLACE INTO conversation_sources (
         agent, session_id, source_path, fingerprint,
         title, preview, cwd, branch, model, profile,
         archived, updated_at_ms, message_count, indexed_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertMessage = db.prepare<
      unknown,
      [string, string, number, string, number, string]
    >(
      `INSERT INTO conversation_messages (agent, session_id, seq, role, ts_ms, text)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const insertFts = db.prepare<
      unknown,
      [string, string, string, string, string, string, string, string, string, string]
    >(
      `INSERT INTO conversation_fts (
         agent, session_id, kind, role,
         title, preview, cwd, branch, model, text
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const applyTx = db.transaction(() => {
      for (const s of stale) {
        delSource.run(s.agent, s.sessionId);
        delMessages.run(s.agent, s.sessionId);
        delFts.run(s.agent, s.sessionId);
      }

      for (let idx = 0; idx < toIndex.length; idx += 1) {
        const item = toIndex[idx]!;
        const messages = parsedBatches[idx] ?? [];
        const e = item.entry;

        delMessages.run(item.agent, item.sessionId);
        delFts.run(item.agent, item.sessionId);

        upsertSource.run(
          item.agent,
          item.sessionId,
          e.source_path ?? "",
          item.fingerprint,
          e.title ?? "",
          e.preview ?? "",
          e.cwd ?? "",
          e.branch ?? "",
          e.model ?? "",
          e.profile ?? "",
          e.archived ? 1 : 0,
          e.updated_at_ms || 0,
          messages.length,
          nowMs,
        );

        // Metadata FTS row: also index session_id & profile in the unused `text` column
        // so searches by session id or profile name hit via FTS5.
        const extraMetaText = [item.sessionId, e.profile ?? ""]
          .map((s) => s.trim())
          .filter(Boolean)
          .join(" ");

        insertFts.run(
          item.agent,
          item.sessionId,
          "metadata",
          "",
          e.title ?? "",
          e.preview ?? "",
          e.cwd ?? "",
          e.branch ?? "",
          e.model ?? "",
          extraMetaText,
        );

        for (let seq = 0; seq < messages.length; seq += 1) {
          const msg = messages[seq]!;
          const role = (msg.role ?? "").trim().toLowerCase();
          const tsMs = msg.timestampMs || 0;
          const text = msg.text;

          insertMessage.run(item.agent, item.sessionId, seq, role, tsMs, text);
          insertFts.run(
            item.agent,
            item.sessionId,
            "message",
            role,
            "",
            "",
            "",
            "",
            "",
            text,
          );
        }
      }
    });

    applyTx();

    const currentStats = this.stats();
    return {
      indexed_sources: toIndex.length,
      skipped_sources: skippedSources,
      removed_sources: stale.length,
      indexed_messages: currentStats.indexed_messages,
      pending_sources: 0,
    };
  }

  search(
    req: Partial<ConversationSearchRequest> & { query: string },
    entriesByKey: ReadonlyMap<string, ConversationEntry>,
    _registry?: HarnessPluginRegistry,
  ): ConversationSearchHit[] {
    const query = (req.query ?? "").trim();
    if (!query) return [];

    const scope = normalizeScope(req.scope);
    const wantAgent = (req.agent ?? "").trim()
      ? canonicalConversationAgent(req.agent!) || req.agent!.trim().toLowerCase()
      : "";
    const wantCwd = (req.cwd ?? "").trim() ? path.resolve(req.cwd!.trim()) : "";
    const includeArchived = Boolean(req.include_archived);
    const limit = req.limit ?? 0;

    const ftsQuery = buildFts5Query(query);
    const hitsByConv = new Map<string, ConversationSearchHit>();

    if (ftsQuery) {
      this.runFtsQuery(
        ftsQuery,
        query,
        scope,
        wantAgent,
        wantCwd,
        includeArchived,
        limit,
        entriesByKey,
        hitsByConv,
      );
    }

    // Graceful fallback when FTS5 cannot tokenize punctuation-heavy queries
    // (e.g. `/path/to/file`, `foo-bar_baz`, `C++`, `::`) or yields 0 hits.
    if (hitsByConv.size === 0 && (!ftsQuery || hasSpecialPunctuation(query))) {
      this.runSubstringFallback(
        query,
        scope,
        wantAgent,
        wantCwd,
        includeArchived,
        entriesByKey,
        hitsByConv,
      );
    }

    return sortAndLimitHits(hitsByConv, limit);
  }

  private runFtsQuery(
    ftsQuery: string,
    rawQuery: string,
    scope: "all" | "user" | "titles",
    wantAgent: string,
    wantCwd: string,
    includeArchived: boolean,
    limit: number,
    entriesByKey: ReadonlyMap<string, ConversationEntry>,
    hitsByConv: Map<string, ConversationSearchHit>,
  ): void {
    const where: string[] = [
      "conversation_fts MATCH ?",
      "(s.session_id IS NOT NULL OR imported.id IS NOT NULL)",
    ];
    const bindings: Array<string | number> = [ftsQuery];

    if (wantAgent) {
      where.push("f.agent = ?");
      bindings.push(wantAgent);
    }
    if (!includeArchived) {
      where.push("COALESCE(s.archived, imported.archived) = 0");
    }
    if (scope === "titles") {
      where.push("f.kind IN ('metadata', 'imported_metadata')");
    } else if (scope === "user") {
      where.push("(f.kind IN ('metadata', 'imported_metadata') OR f.role = 'user')");
    }

    // Generous SQL row limit to allow post-filtering by CWD and per-conversation dedupe.
    const sqlLimit = Math.max(500, (limit > 0 ? limit : 50) * 20);
    bindings.push(sqlLimit);

    const sql = `
      SELECT
        f.agent,
        f.session_id,
        f.kind,
        f.role,
        f.title,
        f.preview,
        f.cwd,
        f.branch,
        f.model,
        f.text,
        bm25(conversation_fts) AS rank
      FROM conversation_fts f
      LEFT JOIN conversation_sources s
        ON s.agent = f.agent AND s.session_id = f.session_id
      LEFT JOIN conversation_imports imported
        ON imported.agent = f.agent AND imported.id = f.session_id
      WHERE ${where.join(" AND ")}
      ORDER BY rank ASC
      LIMIT ?
    `;

    let rows: FtsSearchRow[];
    try {
      rows = this.store.db.query<FtsSearchRow, Array<string | number>>(sql).all(...bindings);
    } catch {
      return;
    }

    for (const row of rows) {
      const key = `${row.agent}\0${row.session_id}`;
      const entry = entriesByKey.get(key);
      if (!entry) continue;
      if (!includeArchived && entry.archived) continue;
      if (wantCwd) {
        if (!entry.cwd.trim() || path.resolve(entry.cwd.trim()) !== wantCwd) {
          continue;
        }
      }

      const boost = bm25Boost(row.rank);
      let hit: ConversationSearchHit | null = null;
      if (row.kind === "metadata") {
        hit = scoreMetadataHit(entry, rawQuery, boost);
      } else if (row.kind === "imported_metadata") {
        hit = scoreMetadataHit({
          ...entry,
          title: row.title,
          preview: row.preview,
          cwd: row.cwd,
          branch: row.branch,
          model: row.model,
        }, rawQuery, boost);
      } else {
        hit = scoreMessageHit(entry, row.role, row.text, rawQuery, boost);
      }

      if (!hit) continue;
      hit.conversation = entry;
      const prev = hitsByConv.get(key);
      if (!prev || hit.score > prev.score) {
        hitsByConv.set(key, hit);
      }
    }
  }

  private runSubstringFallback(
    rawQuery: string,
    scope: "all" | "user" | "titles",
    wantAgent: string,
    wantCwd: string,
    includeArchived: boolean,
    entriesByKey: ReadonlyMap<string, ConversationEntry>,
    hitsByConv: Map<string, ConversationSearchHit>,
  ): void {
    const srcWhere: string[] = [];
    const srcBindings: Array<string | number> = [];
    if (wantAgent) {
      srcWhere.push("agent = ?");
      srcBindings.push(wantAgent);
    }
    if (!includeArchived) {
      srcWhere.push("archived = 0");
    }

    const srcSql = `
      SELECT agent, session_id
      FROM (
        SELECT agent, session_id, archived FROM conversation_sources
        UNION
        SELECT agent, id, archived FROM conversation_imports
      )
      ${srcWhere.length > 0 ? `WHERE ${srcWhere.join(" AND ")}` : ""}
    `;
    const srcRows = this.store.db
      .query<FallbackSourceRow, Array<string | number>>(srcSql)
      .all(...srcBindings);

    for (const row of srcRows) {
      const key = `${row.agent}\0${row.session_id}`;
      const entry = entriesByKey.get(key);
      if (!entry) continue;
      if (!includeArchived && entry.archived) continue;
      if (wantCwd) {
        if (!entry.cwd.trim() || path.resolve(entry.cwd.trim()) !== wantCwd) {
          continue;
        }
      }
      const hit = scoreMetadataHit(entry, rawQuery, 0);
      if (!hit) continue;
      const prev = hitsByConv.get(key);
      if (!prev || hit.score > prev.score) {
        hitsByConv.set(key, hit);
      }
    }

    if (scope === "titles") {
      return;
    }

    const msgWhere: string[] = [];
    const msgBindings: Array<string | number> = [];
    if (wantAgent) {
      msgWhere.push("m.agent = ?");
      msgBindings.push(wantAgent);
    }
    if (!includeArchived) {
      msgWhere.push("COALESCE(s.archived, imported.archived) = 0");
    }
    if (scope === "user") {
      msgWhere.push("m.role = 'user'");
    }

    const msgSql = `
      SELECT m.agent, m.session_id, m.role, m.text
      FROM (
        SELECT agent, session_id, role, text FROM conversation_messages
        UNION ALL
        SELECT agent, session_id, role, text FROM conversation_import_messages
      ) m
      LEFT JOIN conversation_sources s
        ON s.agent = m.agent AND s.session_id = m.session_id
      LEFT JOIN conversation_imports imported
        ON imported.agent = m.agent AND imported.id = m.session_id
      ${msgWhere.length > 0 ? `WHERE ${msgWhere.join(" AND ")}` : ""}
    `;
    const msgRows = this.store.db
      .query<FallbackMessageRow, Array<string | number>>(msgSql)
      .all(...msgBindings);

    for (const row of msgRows) {
      const key = `${row.agent}\0${row.session_id}`;
      const entry = entriesByKey.get(key);
      if (!entry) continue;
      if (!includeArchived && entry.archived) continue;
      if (wantCwd) {
        if (!entry.cwd.trim() || path.resolve(entry.cwd.trim()) !== wantCwd) {
          continue;
        }
      }
      const hit = scoreMessageHit(entry, row.role, row.text, rawQuery, 0);
      if (!hit) continue;
      const prev = hitsByConv.get(key);
      if (!prev || hit.score > prev.score) {
        hitsByConv.set(key, hit);
      }
    }
  }

  private loadFingerprints(): Map<string, string> {
    const rows = this.store.db
      .query<ExistingSourceRow, []>(
        "SELECT agent, session_id, fingerprint FROM conversation_sources",
      )
      .all();
    const map = new Map<string, string>();
    for (const row of rows) {
      map.set(`${row.agent}\0${row.session_id}`, row.fingerprint);
    }
    return map;
  }
}
