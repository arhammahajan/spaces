import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ConversationEntry } from "@spaces/types";
import { HarnessPluginRegistry } from "../plugins/registry";
import type { HarnessPlugin, ParsedLogMessage } from "../plugins/types";
import { SpacesStore } from "../store/db";
import { importHarnessConversations } from "./import-harness-db";
import {
  buildFts5Query,
  computeConversationFingerprint,
  ConversationIndexStore,
  conversationKey,
} from "./index-store";
import { ConversationService } from "./service";

function makeEntry(overrides: Partial<ConversationEntry> = {}): ConversationEntry {
  return {
    agent: "claude",
    id: "sess-1",
    app: "claude",
    profile: "",
    title: "Default Title",
    preview: "Default preview",
    cwd: "/repo/app",
    branch: "main",
    model: "claude-sonnet-4-5",
    created_at_ms: 1_700_000_000_000,
    updated_at_ms: 1_700_000_100_000,
    message_count: 2,
    archived: false,
    source_path: "",
    resume_target: "sess-1",
    space: "",
    last_outcome: "",
    last_opened_ms: 0,
    launch_cmd: [],
    ...overrides,
  };
}

function makeFakePlugin(
  id: string,
  parseFn: (sourcePath: string) => Promise<ParsedLogMessage[]>,
  listFn?: () => Promise<
    Array<{
      id: string;
      agent?: string;
      title?: string;
      cwd?: string;
      sourcePath: string;
      updatedAtMs?: number;
      createdAtMs?: number;
      messageCount?: number;
      archived?: boolean;
    }>
  >,
): HarnessPlugin {
  return {
    spec: {
      id,
      displayName: id,
      cliDisplayApp: id,
      aliases: [],
      worktreeOnly: false,
    },
    listConversations: listFn
      ? async () => listFn()
      : async () => [],
    parseLog: parseFn,
  } as unknown as HarnessPlugin;
}

describe("ConversationIndexStore (SQLite FTS5)", () => {
  const tempDirs: string[] = [];
  const stores: SpacesStore[] = [];

  afterEach(() => {
    while (stores.length > 0) {
      stores.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function createTempStore(): { dir: string; store: SpacesStore; index: ConversationIndexStore } {
    const dir = mkdtempSync(path.join(os.tmpdir(), "spaces-fts5-test-"));
    tempDirs.push(dir);
    const store = new SpacesStore(path.join(dir, "spaces.db"));
    stores.push(store);
    return { dir, store, index: new ConversationIndexStore(store) };
  }

  test("imported history stays searchable after refreshing the live index", async () => {
    const { dir, store } = createTempStore();
    const legacy = new Database(":memory:");
    try {
      legacy.run(`
        CREATE TABLE conversations (
          row_id INTEGER PRIMARY KEY, agent TEXT, id TEXT, app TEXT, profile TEXT,
          title TEXT, preview TEXT, cwd TEXT, branch TEXT, model TEXT, created_at_ms INTEGER,
          updated_at_ms INTEGER, message_count INTEGER, archived INTEGER, source_path TEXT,
          resume_target TEXT
        );
        CREATE TABLE messages (
          conv_row_id INTEGER, seq INTEGER, role TEXT, ts_ms INTEGER, text TEXT, truncated INTEGER
        );
        CREATE TABLE overlay (
          agent TEXT, session_id TEXT, space TEXT, last_opened_ms INTEGER, last_outcome TEXT,
          profile TEXT, cwd TEXT, title TEXT, updated_at_ms INTEGER, model TEXT
        );
        INSERT INTO conversations VALUES
          (1, 'claude-code', 'sess-1', 'Claude', '', 'Old title', '', '/repo', '', '', 1, 2, 1, 0, '', 'sess-1'),
          (2, 'claude', 'legacy-only', 'Claude', '', 'Recovered title', '', '/repo', '', '', 1, 2, 1, 0, '', 'legacy-only');
        INSERT INTO messages VALUES
          (1, 0, 'user', 2, 'older-message', 0),
          (2, 0, 'assistant', 2, 'recovered-message', 0);
        INSERT INTO overlay VALUES
          ('claude', 'legacy-only', 'recovered-space', 3, 'done', '', '', '', 3, '');
      `);
      const registry = new HarnessPluginRegistry();
      registry.register(makeFakePlugin(
        "claude",
        async () => [{ role: "user", timestampMs: 4, text: "current-message" }],
        async () => [{ id: "sess-1", title: "Current title", sourcePath: "/unused", updatedAtMs: 4 }],
      ));
      const service = new ConversationService({ store, registry, homeDir: dir, spacesDir: dir });
      await service.reindex();

      expect(importHarnessConversations(legacy, store.db)).toEqual({ conversations: 2, messages: 2, overlays: 1 });
      expect(importHarnessConversations(legacy, store.db)).toEqual({ conversations: 0, messages: 0, overlays: 0 });
      await service.reindex({ force: true });

      const { conversations } = await service.list();
      expect(conversations.map(({ id }) => id).sort()).toEqual(["legacy-only", "sess-1"]);
      expect(conversations.find(({ id }) => id === "legacy-only")?.space).toBe("recovered-space");
      expect(conversations.find(({ id }) => id === "sess-1")?.title).toBe("Current title");
      expect((await service.search({ query: "older-message" })).map(({ conversation }) => conversation.id)).toEqual(["sess-1"]);
      expect((await service.search({ query: "current-message" })).map(({ conversation }) => conversation.id)).toEqual(["sess-1"]);
      expect((await service.search({ query: "recovered-message" })).map(({ conversation }) => conversation.id)).toEqual(["legacy-only"]);
      expect(await service.search({ query: "recovered-message", scope: "user" })).toHaveLength(0);
    } finally {
      legacy.close();
    }
  });

  test("buildFts5Query sanitizes FTS5 syntax and builds AND prefix terms", () => {
    expect(buildFts5Query("")).toBe("");
    expect(buildFts5Query("   ")).toBe("");
    expect(buildFts5Query("Refactor ACP")).toBe('"Refactor"* AND "ACP"*');
    expect(buildFts5Query('"quoted" (parens) col:on NOT OR NEAR')).toBe(
      '"quoted"* AND "parens"* AND "col"* AND "on"* AND "NOT"* AND "OR"* AND "NEAR"*',
    );
    expect(buildFts5Query("foo-bar_baz")).toBe('"foo"* AND "bar"* AND "baz"*');
    expect(buildFts5Query("::: --- ()")).toBe("");
  });

  test("computeConversationFingerprint handles files, #fragment SQLite paths, and missing files", () => {
    const { dir } = createTempStore();
    const logPath = path.join(dir, "conv.jsonl");
    writeFileSync(logPath, "line1\n");

    const fileFp1 = computeConversationFingerprint(makeEntry({ source_path: logPath }));
    expect(fileFp1.startsWith("file:")).toBe(true);

    // SQLite #fragment includes updated_at_ms and message_count
    const dbPath = path.join(dir, "opencode.db");
    writeFileSync(dbPath, "sqlite-stub");
    const fragFp1 = computeConversationFingerprint(
      makeEntry({
        source_path: `${dbPath}#sess-a`,
        updated_at_ms: 1000,
        message_count: 3,
      }),
    );
    const fragFp2 = computeConversationFingerprint(
      makeEntry({
        source_path: `${dbPath}#sess-a`,
        updated_at_ms: 2000,
        message_count: 4,
      }),
    );
    expect(fragFp1).not.toBe(fragFp2);
    expect(fragFp1).toContain(":u:1000:m:3");
    expect(fragFp2).toContain(":u:2000:m:4");

    // Missing file falls back to meta fingerprint
    const metaFp = computeConversationFingerprint(
      makeEntry({
        source_path: path.join(dir, "does-not-exist.jsonl"),
        updated_at_ms: 5000,
        message_count: 7,
        title: "Hello",
      }),
    );
    expect(metaFp).toBe("meta:5000:7:5");
  });

  test("incremental sync skips unchanged, re-indexes modified, prunes deleted, and respects force", async () => {
    const { dir, store, index } = createTempStore();
    const fileA = path.join(dir, "a.jsonl");
    const fileB = path.join(dir, "b.jsonl");
    writeFileSync(fileA, "a-v1");
    writeFileSync(fileB, "b-v1");

    const parseCounts = new Map<string, number>();
    const messagesByPath = new Map<string, ParsedLogMessage[]>([
      [
        fileA,
        [
          { role: "user", text: "First question about alpha", timestampMs: 1000 },
          { role: "assistant", text: "Answer about alpha", timestampMs: 1001 },
        ],
      ],
      [fileB, [{ role: "user", text: "Beta conversation body", timestampMs: 2000 }]],
    ]);

    const registry = new HarnessPluginRegistry();
    registry.register(
      makeFakePlugin("claude", async (p) => {
        parseCounts.set(p, (parseCounts.get(p) ?? 0) + 1);
        return messagesByPath.get(p) ?? [];
      }),
    );

    const entryA = makeEntry({ id: "a", title: "Alpha", source_path: fileA });
    const entryB = makeEntry({ id: "b", title: "Beta", source_path: fileB });

    expect(index.countPending([entryA, entryB])).toBe(2);

    // 1. Initial sync indexes both
    const r1 = await index.syncEntries([entryA, entryB], registry, { nowMs: 10_000 });
    expect(r1).toEqual({
      indexed_sources: 2,
      skipped_sources: 0,
      removed_sources: 0,
      indexed_messages: 3,
      pending_sources: 0,
    });
    expect(index.countPending([entryA, entryB])).toBe(0);
    expect(parseCounts.get(fileA)).toBe(1);
    expect(parseCounts.get(fileB)).toBe(1);

    // 2. Unchanged sync skips both without calling parseLog
    const r2 = await index.syncEntries([entryA, entryB], registry, { nowMs: 11_000 });
    expect(r2).toEqual({
      indexed_sources: 0,
      skipped_sources: 2,
      removed_sources: 0,
      indexed_messages: 3,
      pending_sources: 0,
    });
    expect(parseCounts.get(fileA)).toBe(1);
    expect(parseCounts.get(fileB)).toBe(1);

    // 3. Modify fileA -> only fileA is pending & re-indexed
    writeFileSync(fileA, "a-v2-longer-content");
    const future = new Date(Date.now() + 5000);
    utimesSync(fileA, future, future);
    messagesByPath.set(fileA, [
      { role: "user", text: "Updated alpha transcript", timestampMs: 1005 },
    ]);

    expect(index.countPending([entryA, entryB])).toBe(1);
    const r3 = await index.syncEntries([entryA, entryB], registry, { nowMs: 12_000 });
    expect(r3).toEqual({
      indexed_sources: 1,
      skipped_sources: 1,
      removed_sources: 0,
      indexed_messages: 2,
      pending_sources: 0,
    });
    expect(parseCounts.get(fileA)).toBe(2);
    expect(parseCounts.get(fileB)).toBe(1);

    // 4. Delete entryB -> pruned from sources, messages, and fts
    const r4 = await index.syncEntries([entryA], registry, { nowMs: 13_000 });
    expect(r4).toEqual({
      indexed_sources: 0,
      skipped_sources: 1,
      removed_sources: 1,
      indexed_messages: 1,
      pending_sources: 0,
    });
    const remainingMsgs = store.db
      .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM conversation_messages")
      .get()!.c;
    const remainingFts = store.db
      .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM conversation_fts")
      .get()!.c;
    expect(remainingMsgs).toBe(1);
    expect(remainingFts).toBe(2); // 1 metadata row + 1 message row

    // 5. force: true re-indexes unchanged entryA
    const r5 = await index.syncEntries([entryA], registry, {
      force: true,
      nowMs: 14_000,
    });
    expect(r5.indexed_sources).toBe(1);
    expect(r5.skipped_sources).toBe(0);
    expect(parseCounts.get(fileA)).toBe(3);
  });

  test("FTS5 search supports scopes, filters, multi-token prefix, punctuation fallback, and SnippetSpans", async () => {
    const { dir, index } = createTempStore();
    const fClaude = path.join(dir, "claude.jsonl");
    const fCodex = path.join(dir, "codex.jsonl");
    const fArchived = path.join(dir, "archived.jsonl");
    writeFileSync(fClaude, "c");
    writeFileSync(fCodex, "x");
    writeFileSync(fArchived, "a");

    const registry = new HarnessPluginRegistry();
    registry.register(
      makeFakePlugin("claude", async (p) => {
        if (p === fClaude) {
          return [
            {
              role: "user",
              text: "Please inspect /src/daemon/foo-bar_baz.ts for C++ bindings",
              timestampMs: 1000,
            },
            {
              role: "assistant",
              text: "The assistant-only keyword zymurgy appears here with 🚀 Unicode runes",
              timestampMs: 1001,
            },
          ];
        }
        return [{ role: "user", text: "Archived conversation about Ratatui", timestampMs: 500 }];
      }),
    );
    registry.register(
      makeFakePlugin("codex", async () => [
        { role: "user", text: "Implement Ratatui layout tree with flexbox", timestampMs: 2000 },
      ]),
    );

    const eClaude = makeEntry({
      agent: "claude",
      id: "c-1",
      title: "Refactor ACP Subsystem",
      cwd: "/repo/alpha",
      source_path: fClaude,
      updated_at_ms: 1_700_000_200_000,
    });
    const eCodex = makeEntry({
      agent: "codex",
      id: "x-1",
      title: "Build TUI Shell",
      cwd: "/repo/beta",
      source_path: fCodex,
      updated_at_ms: 1_700_000_300_000,
    });
    const eArchived = makeEntry({
      agent: "claude",
      id: "c-arch",
      title: "Old Ratatui Prototype",
      cwd: "/repo/alpha",
      archived: true,
      source_path: fArchived,
      updated_at_ms: 1_700_000_100_000,
    });

    const entries = [eClaude, eCodex, eArchived];
    await index.syncEntries(entries, registry, { nowMs: 20_000 });

    const byKey = new Map<string, ConversationEntry>();
    for (const e of entries) {
      byKey.set(conversationKey(e.agent, e.id), e);
    }

    // Scope: titles only -> does NOT match message-only keyword "zymurgy"
    expect(index.search({ query: "zymurgy", scope: "titles" }, byKey)).toHaveLength(0);
    // Scope: user -> does NOT match assistant-only keyword "zymurgy"
    expect(index.search({ query: "zymurgy", scope: "user" }, byKey)).toHaveLength(0);
    // Scope: all -> matches assistant message + accurate rune SnippetSpan
    const allHits = index.search({ query: "zymurgy", scope: "all" }, byKey);
    expect(allHits).toHaveLength(1);
    expect(allHits[0]!.match_kind).toBe("message");
    expect(allHits[0]!.match_role).toBe("assistant");
    const span = allHits[0]!.snippet_highlights[0]!;
    const runes = Array.from(allHits[0]!.snippet);
    expect(runes.slice(span.start, span.end).join("").toLowerCase()).toBe("zymurgy");

    // Multi-token + prefix search
    const prefixHits = index.search({ query: "Ratat lay", scope: "all" }, byKey);
    expect(prefixHits).toHaveLength(1);
    expect(prefixHits[0]!.conversation.id).toBe("x-1");
    expect(prefixHits[0]!.snippet_highlights.length).toBeGreaterThanOrEqual(2);

    // include_archived: false vs true (and title score > user message score!)
    const nonArch = index.search(
      { query: "Ratatui", scope: "all", include_archived: false },
      byKey,
    );
    expect(nonArch.map((h) => h.conversation.id)).toEqual(["x-1"]);

    const withArch = index.search(
      { query: "Ratatui", scope: "all", include_archived: true },
      byKey,
    );
    // Archived entry matched in title (100+) > codex user message (80+)
    expect(withArch.map((h) => h.conversation.id)).toEqual(["c-arch", "x-1"]);

    // Agent & CWD & limit filters
    expect(
      index.search(
        { query: "Ratatui", scope: "all", agent: "codex", include_archived: true },
        byKey,
      ).map((h) => h.conversation.id),
    ).toEqual(["x-1"]);
    expect(
      index.search(
        { query: "Ratatui", scope: "all", cwd: "/repo/beta", include_archived: true },
        byKey,
      ).map((h) => h.conversation.id),
    ).toEqual(["x-1"]);
    expect(
      index.search(
        { query: "Ratatui", scope: "all", include_archived: true, limit: 1 },
        byKey,
      ),
    ).toHaveLength(1);

    // Punctuation queries (path, hyphen/underscore, C++)
    const pathHits = index.search(
      { query: "/src/daemon/foo-bar_baz.ts", scope: "all" },
      byKey,
    );
    expect(pathHits).toHaveLength(1);
    expect(pathHits[0]!.conversation.id).toBe("c-1");

    const cppHits = index.search({ query: "C++", scope: "all" }, byKey);
    expect(cppHits).toHaveLength(1);
    expect(cppHits[0]!.conversation.id).toBe("c-1");
  });

  test("ConversationService integrates FTS5 index and resolveTitles with 1s throttle", async () => {
    const { dir, store } = createTempStore();
    const homeDir = path.join(dir, "home");
    const spacesDir = path.join(dir, "spaces");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(spacesDir, { recursive: true });

    const logA = path.join(dir, "claude-a.jsonl");
    const logB = path.join(dir, "claude-b.jsonl");
    writeFileSync(logA, "a");
    writeFileSync(logB, "b");

    let claudeTitle = "Initial Claude Title";
    let claudeListCalls = 0;
    let nowMs = 1_700_000_000_000;

    const registry = new HarnessPluginRegistry();
    registry.register(
      makeFakePlugin(
        "claude",
        async () => [{ role: "user", text: "Persistent FTS5 query token", timestampMs: nowMs }],
        async () => {
          claudeListCalls += 1;
          return [
            {
              id: "sess-live",
              title: claudeTitle,
              cwd: "/repo/live",
              sourcePath: logA,
              updatedAtMs: nowMs,
              messageCount: 1,
              archived: false,
            },
            {
              id: "sess-arch",
              title: "Archived Fallback Title",
              cwd: "/repo/archived-only",
              sourcePath: logB,
              updatedAtMs: nowMs - 1000,
              messageCount: 1,
              archived: true,
            },
          ];
        },
      ),
    );

    const svc = new ConversationService({
      registry,
      store,
      homeDir,
      spacesDir,
      now: () => nowMs,
    });

    // list(refresh: true) populates FTS5
    const snap = await svc.list({ refresh: true, includeArchived: true });
    expect(snap.indexed_messages).toBe(2);
    expect(snap.pending_sources).toBe(0);
    expect(claudeListCalls).toBe(1);

    // resolveTitles within 1s throttle uses cached title without re-scanning
    claudeTitle = "Updated Live Title";
    nowMs += 500;
    const t1 = await svc.resolveTitles([
      { key: "k1", agent: "claude", session_id: "sess-live", cwd: "" },
      { key: "k2", agent: "", session_id: "sess-live", cwd: "" },
      { key: "k3", agent: "claude", session_id: "", cwd: "/repo/live" },
      { key: "k4", agent: "claude", session_id: "", cwd: "/repo/archived-only" },
    ]);
    expect(claudeListCalls).toBe(1);
    expect(t1).toEqual({
      k1: "Initial Claude Title",
      k2: "Initial Claude Title",
      k3: "Initial Claude Title",
      k4: "Archived Fallback Title",
    });

    // Advance past 1s throttle -> live-rescans claude and returns updated title
    nowMs += 600;
    const t2 = await svc.resolveTitles([
      { key: "k1", agent: "claude", session_id: "sess-live", cwd: "" },
    ]);
    expect(claudeListCalls).toBe(2);
    expect(t2.k1).toBe("Updated Live Title");

    // reindex incremental + force
    const re1 = await svc.reindex({ force: false });
    expect(re1.skipped_sources).toBe(2);
    expect(re1.indexed_sources).toBe(0);

    const re2 = await svc.reindex({ force: true });
    expect(re2.indexed_sources).toBe(2);
    expect(re2.skipped_sources).toBe(0);
  });
});
