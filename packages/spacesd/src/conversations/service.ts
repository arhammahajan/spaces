import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  BackendConversationsReindexResult,
  ConversationEntry,
  ConversationSearchHit,
  ConversationSearchRequest,
  ConversationSnapshot,
  ConversationTitleQuery,
  SnippetSpan,
} from "@spaces/types";
import { createProfileStore } from "../plugins/profile-store";
import { defaultSpacesDir, realHomeDir } from "../plugins/profiles";
import type { HarnessPluginRegistry } from "../plugins/registry";
import type {
  ConversationRecord,
  HarnessPlugin,
  HarnessProfileConfig,
  ParsedLogMessage,
} from "../plugins/types";
import {
  canonicalConversationAgent,
  type ConversationOverlayRecord,
  type SpacesStore,
} from "../store/db";
import { ConversationIndexStore, conversationKey } from "./index-store";

const DEFAULT_MAX_WORKERS = 8;
const MAX_CONV_TITLE_RUNES = 120;
const MAX_CONV_PREVIEW_RUNES = 200;
const MAX_CONV_SNIPPET_RUNES = 140;
export const CURRENT_CONV_CACHE_VERSION = 4;
const TITLE_LIVE_REFRESH_INTERVAL_MS = 1000;

export interface ConversationServiceOptions {
  registry: HarnessPluginRegistry;
  store?: SpacesStore;
  homeDir?: string;
  spacesDir?: string;
  cachePath?: string;
  maxWorkers?: number;
  now?: () => number;
  profileStore?: {
    list(opts?: {
      agent?: string;
      includeDisabled?: boolean;
      includeDefault?: boolean;
      includeImplicitDirs?: boolean;
    }): HarnessProfileConfig[];
  };
}

export interface ConversationListParams {
  refresh?: boolean;
  includeArchived?: boolean;
}

interface ProfileRoot {
  agent: string;
  profile: string;
  homeDir: string;
}

interface ScanJob {
  plugin: HarnessPlugin;
  homeDir: string;
  resolvedHomeDir: string;
  profile: string;
}

interface CachedConvSnapshot {
  version: number;
  synced_ms: number;
  indexed_messages: number;
  conversations: ConversationEntry[];
}

export function effectiveTimeMs(entry: ConversationEntry): number {
  const latest = Math.max(entry.updated_at_ms || 0, entry.last_opened_ms || 0);
  return latest > 0 ? latest : entry.created_at_ms || 0;
}

function collapseWhitespace(s: string): string {
  return s.trim().replace(/\s+/g, " ");
}

function truncateSingleLine(s: string, maxRunes: number): string {
  const norm = collapseWhitespace(s);
  if (!norm || maxRunes <= 0) return norm;
  const runes = Array.from(norm);
  if (runes.length <= maxRunes) return norm;
  if (maxRunes <= 1) return runes.slice(0, maxRunes).join("");
  return `${runes.slice(0, maxRunes - 1).join("")}…`;
}

function resolveRealPath(targetPath: string): string {
  const clean = targetPath.trim();
  if (!clean) return "";
  try {
    return path.resolve(realpathSync(clean));
  } catch {
    return path.resolve(clean);
  }
}

function isPathWithin(targetPath: string, dir: string): boolean {
  if (!targetPath || !dir) return false;
  const rel = path.relative(dir, targetPath);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

/**
 * Reports whether `targetPath` (which may carry a `#id` SQLite fragment suffix)
 * resolves via symlinks into `resolvedRealHome` and outside `resolvedProfileHome`.
 */
export function pathPointsIntoRealHome(
  targetPath: string,
  resolvedProfileHome: string,
  resolvedRealHome: string,
): boolean {
  if (!resolvedRealHome || !resolvedProfileHome) return false;
  let clean = targetPath.trim();
  if (!clean) return false;
  const hashIdx = clean.indexOf("#");
  if (hashIdx >= 0) {
    clean = clean.slice(0, hashIdx);
  }
  if (!clean) return false;
  let resolved: string;
  try {
    resolved = path.resolve(realpathSync(clean));
  } catch {
    return false;
  }
  return (
    isPathWithin(resolved, resolvedRealHome) &&
    !isPathWithin(resolved, resolvedProfileHome)
  );
}

/**
 * Reports whether `profileHome` itself resolves to `resolvedRealHome`, or all
 * existing `plugin.storePaths(profileHome)` resolve via symlinks into
 * `resolvedRealHome` outside `profileHome`.
 */
function profileStorePointsToRealHome(
  plugin: HarnessPlugin,
  profileHome: string,
  resolvedRealHome: string,
): boolean {
  if (!resolvedRealHome || !profileHome.trim()) return false;
  let resolvedProfile: string;
  try {
    resolvedProfile = path.resolve(realpathSync(profileHome));
  } catch {
    return false;
  }
  if (resolvedProfile === resolvedRealHome) {
    return true;
  }
  if (!plugin.storePaths) {
    return false;
  }
  const paths = plugin.storePaths(profileHome);
  if (paths.length === 0) {
    return false;
  }
  let existing = 0;
  for (const p of paths) {
    if (!existsSync(p)) continue;
    existing += 1;
    if (!pathPointsIntoRealHome(p, resolvedProfile, resolvedRealHome)) {
      return false;
    }
  }
  return existing > 0;
}

function overlayKey(canonAgent: string, sessionId: string): string {
  return `${canonAgent}:${sessionId}`;
}

function cloneEntry(entry: ConversationEntry): ConversationEntry {
  return {
    ...entry,
    launch_cmd: entry.launch_cmd ? [...entry.launch_cmd] : [],
  };
}

const BOILERPLATE_OVERLAY_TITLE_PREFIXES = [
  "<local-command-caveat>",
  "<local-command-stdout>",
  "<local-command-stderr>",
  "<command-name>",
  "<command-message>",
  "<command-args>",
  "<task-notification>",
  "<system-reminder>",
  "<environment_context>",
] as const;

function isBoilerplateOverlayTitle(title: string): boolean {
  const lower = title.trim().toLowerCase();
  if (!lower) return true;
  return BOILERPLATE_OVERLAY_TITLE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function applyOverlayToEntry(
  entry: ConversationEntry,
  ov: ConversationOverlayRecord,
): void {
  if (ov.space) {
    entry.space = ov.space;
  }
  if (ov.last_opened_ms > entry.last_opened_ms) {
    entry.last_opened_ms = ov.last_opened_ms;
  }
  if (ov.last_outcome) {
    entry.last_outcome = ov.last_outcome;
  }
  if (!entry.profile.trim() && ov.profile) {
    entry.profile = ov.profile;
  }
  if (!entry.cwd.trim() && ov.cwd) {
    entry.cwd = ov.cwd;
  }
  if (!entry.title.trim() && ov.title && !isBoilerplateOverlayTitle(ov.title)) {
    entry.title = ov.title;
  }
  if (ov.launch_cmd && ov.launch_cmd.length > 0) {
    entry.launch_cmd = [...ov.launch_cmd];
  }
}

function mergeConversationEntries(
  a: ConversationEntry,
  b: ConversationEntry,
): ConversationEntry {
  let winner = cloneEntry(a);
  let loser = b;
  if (
    b.updated_at_ms > a.updated_at_ms ||
    (b.updated_at_ms === a.updated_at_ms && b.message_count > a.message_count)
  ) {
    winner = cloneEntry(b);
    loser = a;
  }
  if (!winner.profile) winner.profile = loser.profile;
  if (!winner.title && !isBoilerplateOverlayTitle(loser.title)) winner.title = loser.title;
  if (!winner.preview) winner.preview = loser.preview;
  if (!winner.cwd) winner.cwd = loser.cwd;
  if (!winner.branch) winner.branch = loser.branch;
  if (!winner.model) winner.model = loser.model;
  if (!winner.app) winner.app = loser.app;
  if (!winner.source_path) winner.source_path = loser.source_path;
  if (!winner.resume_target) winner.resume_target = loser.resume_target;
  if (winner.launch_cmd.length === 0 && loser.launch_cmd.length > 0) {
    winner.launch_cmd = [...loser.launch_cmd];
  }
  if (
    loser.created_at_ms > 0 &&
    (winner.created_at_ms === 0 || loser.created_at_ms < winner.created_at_ms)
  ) {
    winner.created_at_ms = loser.created_at_ms;
  }
  if (loser.message_count > winner.message_count) {
    winner.message_count = loser.message_count;
  }
  return winner;
}

function sortConversationEntries(entries: ConversationEntry[]): void {
  entries.sort((a, b) => {
    const ea = effectiveTimeMs(a);
    const eb = effectiveTimeMs(b);
    if (ea !== eb) return eb - ea;
    if (a.updated_at_ms !== b.updated_at_ms) {
      return b.updated_at_ms - a.updated_at_ms;
    }
    if (a.created_at_ms !== b.created_at_ms) {
      return b.created_at_ms - a.created_at_ms;
    }
    if (a.agent !== b.agent) return a.agent < b.agent ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function filterArchivedEntries(
  entries: ConversationEntry[],
  includeArchived: boolean,
): ConversationEntry[] {
  if (includeArchived) return entries.map(cloneEntry);
  return entries.filter((e) => !e.archived).map(cloneEntry);
}

function mapRecordToEntry(
  plugin: HarnessPlugin,
  fallbackProfile: string,
  rec: ConversationRecord,
): ConversationEntry {
  const rawAgent = (rec.agent ?? "").trim() || plugin.spec.id;
  const canonAgent = canonicalConversationAgent(rawAgent) || plugin.spec.id;
  const app = plugin.spec.cliDisplayApp || (rec.app ?? "").trim() || canonAgent;
  const profile = (rec.profile ?? "").trim() || fallbackProfile.trim();
  const id = (rec.id ?? "").trim();
  const title =
    (rec.title ?? "").trim() ||
    truncateSingleLine(rec.firstMessage ?? "", MAX_CONV_TITLE_RUNES);
  const preview =
    truncateSingleLine(rec.lastMessage ?? "", MAX_CONV_PREVIEW_RUNES) ||
    truncateSingleLine(rec.firstMessage ?? "", MAX_CONV_PREVIEW_RUNES);

  return {
    agent: canonAgent,
    id,
    app,
    profile,
    title,
    preview,
    cwd: (rec.cwd ?? "").trim(),
    branch: "",
    model: (rec.model ?? "").trim(),
    created_at_ms: rec.createdAtMs || 0,
    updated_at_ms: rec.updatedAtMs || 0,
    message_count: rec.messageCount || 0,
    archived: Boolean(rec.archived),
    source_path: (rec.sourcePath ?? "").trim(),
    resume_target: (rec.resumeTarget ?? "").trim() || id,
    space: "",
    last_outcome: "",
    last_opened_ms: 0,
    launch_cmd: [],
  };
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

// -----------------------------------------------------------------------------
// Full-text search & Unicode code-point (rune) snippet helpers
// -----------------------------------------------------------------------------

function normalizeSearchScope(scope: string | undefined): "all" | "user" | "titles" {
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

function toLowerRunes(runes: string[]): string[] {
  return runes.map((r) => r.toLowerCase());
}

function indexRunesFrom(
  haystack: readonly string[],
  needle: readonly string[],
  from: number,
): number {
  const nLen = needle.length;
  if (nLen === 0 || from < 0 || from + nLen > haystack.length) {
    return -1;
  }
  const limit = haystack.length - nLen;
  const first = needle[0];
  for (let i = from; i <= limit; i += 1) {
    if (haystack[i] !== first) continue;
    let matched = true;
    for (let j = 1; j < nLen; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

function mergeSnippetSpans(spans: SnippetSpan[]): SnippetSpan[] {
  if (spans.length <= 1) return spans;
  const sorted = [...spans].sort((a, b) =>
    a.start !== b.start ? a.start - b.start : a.end - b.end,
  );
  const merged: SnippetSpan[] = [];
  let cur: SnippetSpan = { start: sorted[0]!.start, end: sorted[0]!.end };
  for (let i = 1; i < sorted.length; i += 1) {
    const s = sorted[i]!;
    if (s.start <= cur.end) {
      if (s.end > cur.end) cur.end = s.end;
    } else {
      merged.push(cur);
      cur = { start: s.start, end: s.end };
    }
  }
  merged.push(cur);
  return merged;
}

function buildCenteredSnippet(
  textRunes: string[],
  lowerText: string[],
  needles: string[][],
  matchStart: number,
  matchLen: number,
  maxRunes: number,
): { snippet: string; spans: SnippetSpan[] } {
  const total = textRunes.length;
  const effectiveMax = maxRunes > 0 ? maxRunes : MAX_CONV_SNIPPET_RUNES;

  let winStart = 0;
  let winEnd = total;
  if (total > effectiveMax) {
    const center = matchStart + Math.floor(matchLen / 2);
    winStart = Math.max(0, center - Math.floor(effectiveMax / 2));
    winEnd = winStart + effectiveMax;
    if (winEnd > total) {
      winEnd = total;
      winStart = Math.max(0, total - effectiveMax);
    }
  }

  const hasLeading = winStart > 0;
  const hasTrailing = winEnd < total;
  const offset = hasLeading ? 1 : 0;

  const windowRunes = textRunes.slice(winStart, winEnd);
  const windowLower = lowerText.slice(winStart, winEnd);

  const snippet =
    (hasLeading ? "…" : "") +
    windowRunes.join("") +
    (hasTrailing ? "…" : "");

  const spans: SnippetSpan[] = [];
  for (const needle of needles) {
    if (needle.length === 0) continue;
    let from = 0;
    while (true) {
      const pos = indexRunesFrom(windowLower, needle, from);
      if (pos < 0) break;
      spans.push({
        start: offset + pos,
        end: offset + pos + needle.length,
      });
      from = pos + needle.length;
    }
  }

  return {
    snippet,
    spans: mergeSnippetSpans(spans),
  };
}

export function matchAndBuildSnippet(
  text: string,
  query: string,
  maxRunes = MAX_CONV_SNIPPET_RUNES,
): { matched: boolean; exact: boolean; snippet: string; spans: SnippetSpan[] } {
  const normText = collapseWhitespace(text);
  const normQuery = collapseWhitespace(query);
  if (!normText || !normQuery) {
    return { matched: false, exact: false, snippet: "", spans: [] };
  }

  const textRunes = Array.from(normText);
  const lowerText = toLowerRunes(textRunes);
  const queryRunes = toLowerRunes(Array.from(normQuery));

  const exactPos = indexRunesFrom(lowerText, queryRunes, 0);
  if (exactPos >= 0) {
    const { snippet, spans } = buildCenteredSnippet(
      textRunes,
      lowerText,
      [queryRunes],
      exactPos,
      queryRunes.length,
      maxRunes,
    );
    return { matched: true, exact: true, snippet, spans };
  }

  const rawTokens = normQuery.split(" ").filter(Boolean);
  if (rawTokens.length < 2) {
    return { matched: false, exact: false, snippet: "", spans: [] };
  }

  const tokens: string[][] = [];
  let firstPos = -1;
  let firstLen = 0;
  for (const tok of rawTokens) {
    const tr = toLowerRunes(Array.from(tok));
    if (tr.length === 0) continue;
    const pos = indexRunesFrom(lowerText, tr, 0);
    if (pos < 0) {
      return { matched: false, exact: false, snippet: "", spans: [] };
    }
    if (firstPos < 0 || pos < firstPos) {
      firstPos = pos;
      firstLen = tr.length;
    }
    tokens.push(tr);
  }
  if (firstPos < 0) {
    return { matched: false, exact: false, snippet: "", spans: [] };
  }

  const { snippet, spans } = buildCenteredSnippet(
    textRunes,
    lowerText,
    tokens,
    firstPos,
    firstLen,
    maxRunes,
  );
  return { matched: true, exact: false, snippet, spans };
}

function matchConversationMetadata(
  entry: ConversationEntry,
  query: string,
): ConversationSearchHit | null {
  const fields: Array<{ text: string; baseScore: number }> = [
    { text: entry.title, baseScore: 100.0 },
    { text: entry.id, baseScore: 75.0 },
    { text: entry.cwd, baseScore: 70.0 },
    { text: entry.model, baseScore: 65.0 },
    { text: entry.profile, baseScore: 65.0 },
  ];

  let best: ConversationSearchHit | null = null;
  for (const f of fields) {
    if (!f.text.trim()) continue;
    const res = matchAndBuildSnippet(f.text, query, MAX_CONV_SNIPPET_RUNES);
    if (!res.matched) continue;
    let score = f.baseScore + recencyBonus(effectiveTimeMs(entry));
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

async function matchConversationMessages(
  registry: HarnessPluginRegistry,
  entry: ConversationEntry,
  query: string,
  scope: "all" | "user",
): Promise<ConversationSearchHit | null> {
  if (!entry.source_path.trim()) return null;
  const plugin = registry.get(entry.agent);
  if (!plugin || plugin.spec.worktreeOnly || !plugin.parseLog) return null;

  let messages: ParsedLogMessage[];
  try {
    messages = await plugin.parseLog(entry.source_path);
  } catch {
    return null;
  }
  if (!messages.length) return null;

  let best: ConversationSearchHit | null = null;
  for (const msg of messages) {
    const role = (msg.role ?? "").trim().toLowerCase();
    if (scope === "user" && role !== "user") continue;
    if (!msg.text.trim()) continue;

    const res = matchAndBuildSnippet(msg.text, query, MAX_CONV_SNIPPET_RUNES);
    if (!res.matched) continue;

    const base = role === "user" ? 80.0 : 50.0;
    let score = base + recencyBonus(effectiveTimeMs(entry));
    if (res.exact) score += 10.0;

    if (!best || score > best.score) {
      best = {
        conversation: entry,
        match_kind: "message",
        match_role: role,
        snippet: res.snippet,
        snippet_highlights: res.spans,
        score,
      };
    }
  }

  return best;
}

export class ConversationService {
  private readonly registry: HarnessPluginRegistry;
  private readonly store?: SpacesStore;
  private readonly indexStore?: ConversationIndexStore;
  private readonly homeDir: string;
  private readonly spacesDir: string;
  private readonly cachePath: string;
  private readonly maxWorkers: number;
  private readonly now: () => number;
  private readonly profileStore?: {
    list(opts?: {
      agent?: string;
      includeDisabled?: boolean;
      includeDefault?: boolean;
      includeImplicitDirs?: boolean;
    }): HarnessProfileConfig[];
  };

  private cacheLoaded = false;
  private cachedEntries: ConversationEntry[] = [];
  private cachedSyncedMs = 0;
  private cachedIndexedMessages = 0;
  private allScannedAtMs = 0;
  private readonly agentScannedAtMs = new Map<string, number>();

  constructor(opts: ConversationServiceOptions) {
    this.registry = opts.registry;
    this.store = opts.store;
    this.indexStore = opts.store ? new ConversationIndexStore(opts.store) : undefined;
    this.homeDir = realHomeDir(opts.homeDir ?? os.homedir());
    this.spacesDir = opts.spacesDir ?? defaultSpacesDir(this.homeDir);
    this.cachePath =
      opts.cachePath ?? path.join(this.spacesDir, "conversations-cache.json");
    this.maxWorkers = Math.max(1, opts.maxWorkers ?? DEFAULT_MAX_WORKERS);
    this.now = opts.now ?? (() => Date.now());
    this.profileStore = opts.profileStore;
  }

  getIndexStore(): ConversationIndexStore | undefined {
    return this.indexStore;
  }

  resetCache(): void {
    this.cacheLoaded = false;
    this.cachedEntries = [];
    this.cachedSyncedMs = 0;
    this.cachedIndexedMessages = 0;
    this.allScannedAtMs = 0;
    this.agentScannedAtMs.clear();
  }

  async list(params: ConversationListParams = {}): Promise<ConversationSnapshot> {
    const refresh = Boolean(params.refresh);
    const includeArchived = Boolean(params.includeArchived);

    if (!refresh) {
      if (this.cacheLoaded) {
        const merged = this.applyOverlays(this.cachedEntries);
        const indexedMessages = this.indexStore
          ? this.indexStore.stats().indexed_messages
          : this.cachedIndexedMessages;
        const pendingSources = this.indexStore
          ? this.indexStore.countPending(merged)
          : 0;
        return {
          ok: true,
          conversations: this.listWithImports(merged, includeArchived),
          synced_ms: this.cachedSyncedMs,
          indexed_messages: indexedMessages,
          pending_sources: pendingSources,
        };
      }

      const diskSnap = this.loadDiskCache();
      if (diskSnap) {
        const merged = this.applyOverlays(diskSnap.conversations);
        this.cacheLoaded = true;
        this.cachedEntries = merged.map(cloneEntry);
        this.cachedSyncedMs = diskSnap.synced_ms;
        this.cachedIndexedMessages = diskSnap.indexed_messages;
        const indexedMessages = this.indexStore
          ? this.indexStore.stats().indexed_messages
          : diskSnap.indexed_messages;
        const pendingSources = this.indexStore
          ? this.indexStore.countPending(merged)
          : 0;
        return {
          ok: true,
          conversations: this.listWithImports(merged, includeArchived),
          synced_ms: diskSnap.synced_ms,
          indexed_messages: indexedMessages,
          pending_sources: pendingSources,
        };
      }
    }

    const { entries, indexedMessages: scannedMessages } = await this.scanAgents(null);
    const syncedMs = this.now();

    let indexedMessages = scannedMessages;
    let pendingSources = 0;
    if (this.indexStore) {
      const syncRes = await this.indexStore.syncEntries(entries, this.registry, {
        maxWorkers: this.maxWorkers,
        nowMs: syncedMs,
      });
      indexedMessages = syncRes.indexed_messages;
      pendingSources = syncRes.pending_sources;
    }

    this.cacheLoaded = true;
    this.cachedEntries = entries.map(cloneEntry);
    this.cachedSyncedMs = syncedMs;
    this.cachedIndexedMessages = indexedMessages;
    this.markAgentsScanned(null, syncedMs);

    this.saveDiskCache({
      version: CURRENT_CONV_CACHE_VERSION,
      synced_ms: syncedMs,
      indexed_messages: indexedMessages,
      conversations: entries,
    });

    return {
      ok: true,
      conversations: this.listWithImports(entries, includeArchived),
      synced_ms: syncedMs,
      indexed_messages: indexedMessages,
      pending_sources: pendingSources,
    };
  }

  async reindex(opts: { force?: boolean } = {}): Promise<BackendConversationsReindexResult> {
    const { entries, indexedMessages: scannedMessages } = await this.scanAgents(null);
    const syncedMs = this.now();

    let result: BackendConversationsReindexResult;
    if (this.indexStore) {
      result = await this.indexStore.syncEntries(entries, this.registry, {
        force: Boolean(opts.force),
        maxWorkers: this.maxWorkers,
        nowMs: syncedMs,
      });
    } else {
      result = {
        indexed_sources: entries.length,
        skipped_sources: 0,
        removed_sources: 0,
        indexed_messages: scannedMessages,
        pending_sources: 0,
      };
    }

    this.cacheLoaded = true;
    this.cachedEntries = entries.map(cloneEntry);
    this.cachedSyncedMs = syncedMs;
    this.cachedIndexedMessages = result.indexed_messages;
    this.markAgentsScanned(null, syncedMs);

    this.saveDiskCache({
      version: CURRENT_CONV_CACHE_VERSION,
      synced_ms: syncedMs,
      indexed_messages: result.indexed_messages,
      conversations: entries,
    });

    return result;
  }

  async resolveTitles(
    queries: readonly ConversationTitleQuery[],
    opts?: { minUpdatedAtMs?: Readonly<Record<string, number>> },
  ): Promise<Record<string, string>> {
    if (!queries || queries.length === 0) {
      return {};
    }

    // Seed from disk cache first so deleted/archived entries remain available as
    // fallback, then live-scan only the queried agents whose cached snapshot is
    // older than TITLE_LIVE_REFRESH_INTERVAL_MS.
    if (!this.cacheLoaded) {
      const diskSnap = this.loadDiskCache();
      if (diskSnap) {
        const merged = this.applyOverlays(diskSnap.conversations);
        this.cacheLoaded = true;
        this.cachedEntries = merged.map(cloneEntry);
        this.cachedSyncedMs = diskSnap.synced_ms;
        this.cachedIndexedMessages = diskSnap.indexed_messages;
      }
    }

    const wantAgents = new Set<string>();
    let scanAll = false;
    for (const q of queries) {
      if (!(q.key ?? "").trim()) continue;
      const canon = canonicalConversationAgent(q.agent ?? "");
      if (!canon) {
        scanAll = true;
      } else {
        wantAgents.add(canon);
      }
    }

    const nowMs = this.now();
    let needScanAll = false;
    const staleAgents = new Set<string>();
    if (scanAll) {
      if (
        this.allScannedAtMs === 0 ||
        nowMs - this.allScannedAtMs >= TITLE_LIVE_REFRESH_INTERVAL_MS
      ) {
        needScanAll = true;
      }
    } else {
      for (const a of wantAgents) {
        const last = this.agentScannedAtMs.get(a) ?? 0;
        if (last === 0 || nowMs - last >= TITLE_LIVE_REFRESH_INTERVAL_MS) {
          staleAgents.add(a);
        }
      }
    }

    if (needScanAll) {
      const { entries: fresh } = await this.scanAgents(null);
      this.mergeFreshIntoCache(fresh, null, nowMs);
    } else if (staleAgents.size > 0) {
      const { entries: fresh } = await this.scanAgents(staleAgents);
      this.mergeFreshIntoCache(fresh, staleAgents, nowMs);
    }

    const entries = this.listWithImports(this.cachedEntries, true);
    const byAgentSession = new Map<string, string>();
    const bySessionOnly = new Map<string, string>();
    for (const entry of entries) {
      const title = (entry.title ?? "").trim();
      if (!title) continue;
      const sid = (entry.id ?? "").trim();
      if (!sid) continue;
      const canon = canonicalConversationAgent(entry.agent) || entry.agent;
      const k = overlayKey(canon, sid);
      if (!byAgentSession.has(k)) {
        byAgentSession.set(k, title);
      }
      if (!bySessionOnly.has(sid)) {
        bySessionOnly.set(sid, title);
      }
    }

    const titles: Record<string, string> = {};
    for (const q of queries) {
      const key = (q.key ?? "").trim();
      if (!key) continue;
      const canonAgent = canonicalConversationAgent(q.agent ?? "");
      const sid = (q.session_id ?? "").trim();

      if (sid) {
        if (canonAgent) {
          const hit = byAgentSession.get(overlayKey(canonAgent, sid));
          if (hit) {
            titles[key] = hit;
            continue;
          }
        }
        const hit = bySessionOnly.get(sid);
        if (hit) {
          titles[key] = hit;
        }
        continue;
      }

      const wantCwd = (q.cwd ?? "").trim();
      if (!wantCwd) continue;
      const cleanCwd = path.resolve(wantCwd);
      const minUpdated = opts?.minUpdatedAtMs?.[key] ?? 0;

      // entries is sorted newest-first; prefer non-archived, fallback to archived.
      let archivedFallback = "";
      for (const entry of entries) {
        const entryAgent = canonicalConversationAgent(entry.agent) || entry.agent;
        if (canonAgent && entryAgent !== canonAgent) continue;
        if (minUpdated > 0 && effectiveTimeMs(entry) < minUpdated) continue;
        const entryCwd = (entry.cwd ?? "").trim();
        if (!entryCwd || path.resolve(entryCwd) !== cleanCwd) continue;
        const title = (entry.title ?? "").trim();
        if (!title) continue;

        if (!entry.archived) {
          titles[key] = title;
          archivedFallback = "";
          break;
        }
        if (!archivedFallback) {
          archivedFallback = title;
        }
      }
      if (!titles[key] && archivedFallback) {
        titles[key] = archivedFallback;
      }
    }

    return titles;
  }

  async search(
    req: Partial<ConversationSearchRequest> & { query: string },
  ): Promise<ConversationSearchHit[]> {
    const scope = normalizeSearchScope(req.scope);
    const query = (req.query ?? "").trim();
    if (!query) return [];

    const snap = await this.list({
      refresh: false,
      includeArchived: Boolean(req.include_archived),
    });

    if (this.indexStore) {
      if (this.indexStore.countPending(this.cachedEntries) > 0) {
        const syncRes = await this.indexStore.syncEntries(
          this.cachedEntries,
          this.registry,
          {
            maxWorkers: this.maxWorkers,
            nowMs: this.now(),
          },
        );
        this.cachedIndexedMessages = syncRes.indexed_messages;
      }

      const entriesByKey = new Map<string, ConversationEntry>();
      for (const entry of snap.conversations) {
        const sid = (entry.id ?? "").trim();
        if (!sid) continue;
        entriesByKey.set(conversationKey(entry.agent, sid), entry);
      }

      return this.indexStore.search(req, entriesByKey, this.registry);
    }

    const wantAgent = (req.agent ?? "").trim()
      ? canonicalConversationAgent(req.agent!)
      : "";
    const wantCwd = (req.cwd ?? "").trim() ? path.resolve(req.cwd!.trim()) : "";

    const candidates = snap.conversations.filter((entry) => {
      if (wantAgent && canonicalConversationAgent(entry.agent) !== wantAgent) {
        return false;
      }
      if (wantCwd) {
        if (!entry.cwd.trim() || path.resolve(entry.cwd.trim()) !== wantCwd) {
          return false;
        }
      }
      return true;
    });

    let hits: Array<ConversationSearchHit | null>;
    if (scope === "titles") {
      hits = candidates.map((entry) => matchConversationMetadata(entry, query));
    } else {
      hits = await runBounded(candidates, this.maxWorkers, async (entry) => {
        let best = matchConversationMetadata(entry, query);
        const msgHit = await matchConversationMessages(
          this.registry,
          entry,
          query,
          scope,
        );
        if (msgHit && (!best || msgHit.score > best.score)) {
          best = msgHit;
        }
        return best;
      });
    }

    const validHits = hits.filter((h): h is ConversationSearchHit => h !== null);
    validHits.sort((a, b) => {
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

    const limit = req.limit ?? 0;
    if (limit > 0 && validHits.length > limit) {
      return validHits.slice(0, limit);
    }
    return validHits;
  }

  private markAgentsScanned(
    scannedAgents: ReadonlySet<string> | null,
    nowMs: number,
  ): void {
    if (scannedAgents === null) {
      this.allScannedAtMs = nowMs;
      for (const p of this.registry.runtimePlugins()) {
        const canon = canonicalConversationAgent(p.spec.id) || p.spec.id;
        if (canon) {
          this.agentScannedAtMs.set(canon, nowMs);
        }
      }
    } else {
      for (const a of scannedAgents) {
        this.agentScannedAtMs.set(a, nowMs);
      }
    }
  }

  private mergeFreshIntoCache(
    fresh: ConversationEntry[],
    scannedAgents: ReadonlySet<string> | null,
    nowMs: number,
  ): void {
    const byKey = new Map<string, ConversationEntry>();
    for (const entry of this.cachedEntries) {
      const idKey = entry.id.trim() || entry.source_path.trim();
      if (!idKey) continue;
      const canon = canonicalConversationAgent(entry.agent) || entry.agent;
      byKey.set(`${canon}\0${idKey}`, cloneEntry(entry));
    }

    for (const rawFresh of fresh) {
      const idKey = rawFresh.id.trim() || rawFresh.source_path.trim();
      if (!idKey) continue;
      const canon = canonicalConversationAgent(rawFresh.agent) || rawFresh.agent;
      const k = `${canon}\0${idKey}`;
      const entry = cloneEntry(rawFresh);
      const prev = byKey.get(k);
      if (prev) {
        if (!entry.title.trim() && !isBoilerplateOverlayTitle(prev.title)) {
          entry.title = prev.title;
        }
        if (!entry.space.trim()) entry.space = prev.space;
        if (prev.last_opened_ms > entry.last_opened_ms) {
          entry.last_opened_ms = prev.last_opened_ms;
        }
        if (!entry.last_outcome.trim()) entry.last_outcome = prev.last_outcome;
        if (entry.launch_cmd.length === 0 && prev.launch_cmd.length > 0) {
          entry.launch_cmd = [...prev.launch_cmd];
        }
      }
      byKey.set(k, entry);
    }

    const merged = Array.from(byKey.values());
    sortConversationEntries(merged);
    this.cacheLoaded = true;
    this.cachedEntries = merged;
    this.markAgentsScanned(scannedAgents, nowMs);
  }

  private discoverProfileRoots(): ProfileRoot[] {
    const out: ProfileRoot[] = [];
    const seen = new Set<string>();
    const profilesDir = path.join(this.spacesDir, "profiles");

    const addIfExistingDir = (
      agentId: string,
      profile: string,
      homeCandidate: string,
    ): void => {
      const key = `${agentId}/${profile}`;
      if (seen.has(key)) return;
      try {
        if (statSync(homeCandidate).isDirectory()) {
          seen.add(key);
          out.push({
            agent: agentId,
            profile,
            homeDir: homeCandidate,
          });
        }
      } catch {
        // Directory does not exist; skip.
      }
    };

    const store =
      this.profileStore ??
      createProfileStore({
        homeDir: this.homeDir,
        spacesDir: this.spacesDir,
      });
    const configs = store.list({
      includeDisabled: false,
      includeDefault: false,
      includeImplicitDirs: true,
    });
    for (const cfg of configs) {
      if (!cfg.enabled) continue;
      const profileName = cfg.name.trim();
      if (!profileName || profileName.toLowerCase() === "default") continue;
      const agentId = (
        this.registry.get(cfg.agent)?.spec.id ?? cfg.agent
      )
        .trim()
        .toLowerCase();
      if (!agentId) continue;

      const homeCandidate =
        cfg.shadowHomePath?.trim() ||
        path.join(profilesDir, cfg.agent.trim(), profileName, "home");

      addIfExistingDir(agentId, profileName, homeCandidate);
    }

    out.sort((a, b) =>
      a.agent !== b.agent
        ? a.agent < b.agent
          ? -1
          : 1
        : a.profile < b.profile
          ? -1
          : a.profile > b.profile
            ? 1
            : 0,
    );
    return out;
  }

  private async scanAgents(
    onlyAgents: ReadonlySet<string> | null,
  ): Promise<{
    entries: ConversationEntry[];
    indexedMessages: number;
  }> {
    const resolvedRealHome = resolveRealPath(this.homeDir);
    const jobs: ScanJob[] = [];

    for (const plugin of this.registry.runtimePlugins()) {
      if (!plugin.listConversations) continue;
      const canonPluginAgent = canonicalConversationAgent(plugin.spec.id) || plugin.spec.id;
      if (onlyAgents && !onlyAgents.has(canonPluginAgent)) continue;
      if (this.homeDir) {
        jobs.push({
          plugin,
          homeDir: this.homeDir,
          resolvedHomeDir: resolvedRealHome,
          profile: "",
        });
      }
    }

    if (this.homeDir) {
      for (const pr of this.discoverProfileRoots()) {
        const plugin = this.registry.get(pr.agent);
        if (!plugin || plugin.spec.worktreeOnly || !plugin.listConversations) {
          continue;
        }
        const canonPluginAgent = canonicalConversationAgent(plugin.spec.id) || plugin.spec.id;
        if (onlyAgents && !onlyAgents.has(canonPluginAgent)) continue;
        if (profileStorePointsToRealHome(plugin, pr.homeDir, resolvedRealHome)) {
          continue;
        }
        jobs.push({
          plugin,
          homeDir: pr.homeDir,
          resolvedHomeDir: resolveRealPath(pr.homeDir),
          profile: pr.profile,
        });
      }
    }

    const batches = await runBounded(jobs, this.maxWorkers, async (job) => {
      let recs: ConversationRecord[];
      try {
        recs = await job.plugin.listConversations!({
          homeDir: job.homeDir,
          profile: job.profile || undefined,
          includeArchived: true,
        });
      } catch {
        return [];
      }
      if (!recs || recs.length === 0) return [];

      const mapped: ConversationEntry[] = [];
      for (const rawRec of recs) {
        let fallbackProfile = job.profile;
        let rec = rawRec;
        if (
          fallbackProfile &&
          pathPointsIntoRealHome(
            rawRec.sourcePath,
            job.resolvedHomeDir,
            resolvedRealHome,
          )
        ) {
          fallbackProfile = "";
          if (
            (rawRec.profile ?? "").trim().toLowerCase() ===
            job.profile.toLowerCase()
          ) {
            rec = { ...rawRec, profile: undefined };
          }
        }
        mapped.push(mapRecordToEntry(job.plugin, fallbackProfile, rec));
      }
      return mapped;
    });

    const byKey = new Map<string, ConversationEntry>();
    for (const batch of batches) {
      for (const entry of batch) {
        const idKey = entry.id.trim() || entry.source_path.trim();
        if (!idKey) continue;
        const canonAgent = canonicalConversationAgent(entry.agent) || entry.agent;
        const key = `${canonAgent}\0${idKey}`;
        const existing = byKey.get(key);
        if (existing) {
          byKey.set(key, mergeConversationEntries(existing, entry));
        } else {
          byKey.set(key, entry);
        }
      }
    }

    const merged = this.applyOverlays(Array.from(byKey.values()));
    let indexedMessages = 0;
    for (const entry of merged) {
      indexedMessages += entry.message_count;
    }
    return { entries: merged, indexedMessages };
  }

  private loadOverlayMap(): Map<string, ConversationOverlayRecord> {
    const map = new Map<string, ConversationOverlayRecord>();
    if (!this.store) return map;
    let overlays: ConversationOverlayRecord[];
    try {
      overlays = this.store.listConversationOverlays();
    } catch {
      return map;
    }
    for (const ov of overlays) {
      const canon = canonicalConversationAgent(ov.agent);
      const sid = ov.session_id.trim();
      if (!canon || !sid) continue;
      map.set(overlayKey(canon, sid), ov);
    }
    return map;
  }

  private listWithImports(
    entries: ConversationEntry[],
    includeArchived: boolean,
  ): ConversationEntry[] {
    const imports = this.indexStore?.listImports() ?? [];
    if (imports.length === 0) return filterArchivedEntries(entries, includeArchived);

    const liveKeys = new Set(entries.map((entry) => conversationKey(entry.agent, entry.id)));
    const importedOnly = imports.filter((entry) => !liveKeys.has(conversationKey(entry.agent, entry.id)));
    return filterArchivedEntries(this.applyOverlays([...entries, ...importedOnly]), includeArchived);
  }

  private applyOverlays(entries: ConversationEntry[]): ConversationEntry[] {
    const overlays = this.loadOverlayMap();
    const out = entries.map(cloneEntry);
    if (overlays.size > 0) {
      for (const entry of out) {
        const canon = canonicalConversationAgent(entry.agent) || entry.agent;
        const ov = overlays.get(overlayKey(canon, entry.id));
        if (ov) {
          applyOverlayToEntry(entry, ov);
        }
      }
    }
    sortConversationEntries(out);
    return out;
  }

  private loadDiskCache(): CachedConvSnapshot | null {
    if (!this.cachePath || !existsSync(this.cachePath)) return null;
    try {
      const raw = readFileSync(this.cachePath, "utf8").trim();
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<CachedConvSnapshot>;
      if (parsed.version !== CURRENT_CONV_CACHE_VERSION) return null;
      if (!Array.isArray(parsed.conversations)) return null;
      const syncedMs = typeof parsed.synced_ms === "number" ? parsed.synced_ms : 0;
      if (parsed.conversations.length === 0 && syncedMs <= 0) return null;
      const sanitized = parsed.conversations.map((entry) =>
        isBoilerplateOverlayTitle(entry.title ?? "")
          ? { ...entry, title: "" }
          : entry,
      );
      return {
        version: CURRENT_CONV_CACHE_VERSION,
        synced_ms: syncedMs,
        indexed_messages:
          typeof parsed.indexed_messages === "number"
            ? parsed.indexed_messages
            : 0,
        conversations: sanitized,
      };
    } catch {
      return null;
    }
  }

  private saveDiskCache(snap: CachedConvSnapshot): void {
    if (!this.cachePath) return;
    const dir = path.dirname(this.cachePath);
    const tmpPath = path.join(
      dir,
      `.conversations-cache-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
    );
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(tmpPath, JSON.stringify(snap), {
        encoding: "utf8",
        mode: 0o600,
      });
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, this.cachePath);
    } catch {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup error.
      }
    }
  }
}
