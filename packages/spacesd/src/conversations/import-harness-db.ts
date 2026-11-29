import { Database } from "bun:sqlite";
import { realpathSync } from "node:fs";
import type { ConversationEntry } from "@spaces/types";
import { canonicalConversationAgent } from "../store/db";
import { openSpacesDatabase } from "../store/schema";

type LegacyConversation = Omit<
  ConversationEntry,
  "archived" | "space" | "last_outcome" | "last_opened_ms" | "launch_cmd"
> & { row_id: number; archived: number };

interface LegacyMessage {
  conv_row_id: number;
  seq: number;
  role: string;
  ts_ms: number;
  text: string;
  truncated: number;
}

interface LegacyOverlay {
  agent: string;
  session_id: string;
  space: string;
  last_opened_ms: number;
  last_outcome: string;
  profile: string;
  cwd: string;
  title: string;
  updated_at_ms: number;
}

export function importHarnessConversations(source: Database, target: Database) {
  const legacy = source.transaction(() => ({
    conversations: source.query<LegacyConversation, []>(`
      SELECT c.row_id, c.agent, c.id, c.app, c.profile, c.title, c.preview, c.cwd, c.branch,
             COALESCE(NULLIF(c.model, ''), o.model, '') AS model, c.created_at_ms,
             c.updated_at_ms, c.message_count, c.archived, c.source_path, c.resume_target
      FROM conversations c
      LEFT JOIN overlay o ON o.agent = c.agent AND o.session_id = c.id
      ORDER BY c.row_id
    `).all(),
    messages: source.query<LegacyMessage, []>(`
      SELECT conv_row_id, seq, role, ts_ms, text, truncated
      FROM messages ORDER BY conv_row_id, seq
    `).all(),
    overlays: source.query<LegacyOverlay, []>(`
      SELECT agent, session_id, space, last_opened_ms, last_outcome, profile, cwd, title, updated_at_ms
      FROM overlay ORDER BY updated_at_ms DESC
    `).all(),
  }))();

  const addConversation = target.prepare(`
    INSERT INTO conversation_imports
      (agent, id, app, profile, title, preview, cwd, branch, model, created_at_ms,
       updated_at_ms, message_count, archived, source_path, resume_target)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(agent, id) DO NOTHING
  `);
  const addMessage = target.prepare(`
    INSERT INTO conversation_import_messages (agent, session_id, seq, role, ts_ms, text, truncated)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(agent, session_id, seq) DO NOTHING
  `);
  const addOverlay = target.prepare(`
    INSERT INTO conversation_overlay
      (agent, session_id, space, last_opened_ms, last_outcome, profile, cwd, title, updated_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(agent, session_id) DO NOTHING
  `);
  const indexMetadata = target.prepare(`
    INSERT INTO conversation_fts (agent, session_id, kind, title, preview, cwd, branch, model, text)
    VALUES (?, ?, 'imported_metadata', ?, ?, ?, ?, ?, ?)
  `);
  const indexMessage = target.prepare(`
    INSERT INTO conversation_fts (agent, session_id, kind, role, text)
    VALUES (?, ?, 'imported_message', ?, ?)
  `);

  return target.transaction(() => {
    const imported = { conversations: 0, messages: 0, overlays: 0 };
    const identities = new Map<number, { agent: string; id: string }>();
    for (const row of legacy.conversations) {
      const agent = canonicalConversationAgent(row.agent);
      const id = row.id.trim();
      if (!agent || !id) throw new Error(`Invalid legacy conversation identity at row ${row.row_id}`);
      identities.set(row.row_id, { agent, id });
      if (addConversation.run(
        agent, id, row.app, row.profile, row.title, row.preview, row.cwd, row.branch, row.model,
        row.created_at_ms, row.updated_at_ms, row.message_count, row.archived, row.source_path,
        row.resume_target,
      ).changes) {
        indexMetadata.run(
          agent, id, row.title, row.preview, row.cwd, row.branch, row.model,
          [id, row.profile].filter(Boolean).join(" "),
        );
        imported.conversations += 1;
      }
    }
    for (const row of legacy.messages) {
      const identity = identities.get(row.conv_row_id);
      if (!identity) throw new Error(`Missing legacy conversation for message at row ${row.conv_row_id}`);
      const { agent, id } = identity;
      if (addMessage.run(agent, id, row.seq, row.role, row.ts_ms, row.text, row.truncated).changes) {
        indexMessage.run(agent, id, row.role, row.text);
        imported.messages += 1;
      }
    }
    for (const row of legacy.overlays) {
      const agent = canonicalConversationAgent(row.agent);
      const id = row.session_id.trim();
      if (!agent || !id) throw new Error("Invalid legacy conversation overlay identity");
      imported.overlays += addOverlay.run(
        agent, id, row.space, row.last_opened_ms, row.last_outcome, row.profile, row.cwd, row.title,
        row.updated_at_ms,
      ).changes;
    }
    return imported;
  }).immediate();
}

if (import.meta.main) {
  const [sourcePath, targetPath, ...extra] = Bun.argv.slice(2);
  if (!sourcePath || !targetPath || extra.length) {
    throw new Error("Usage: bun packages/spacesd/src/conversations/import-harness-db.ts SOURCE TARGET");
  }
  if (realpathSync(sourcePath) === realpathSync(targetPath)) {
    throw new Error("The legacy and unified database paths must refer to different files");
  }
  const source = new Database(sourcePath, { readonly: true });
  try {
    const target = openSpacesDatabase(targetPath);
    try {
      console.log(JSON.stringify(importHarnessConversations(source, target)));
    } finally {
      target.close();
    }
  } finally {
    source.close();
  }
}
