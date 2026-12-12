import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  copyFileAtomic,
  transferAgentSession,
  transferClaudeSession,
  transferCodexSession,
} from "./transfer";

function writeFile(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

describe("session transfer helpers", () => {
  let tmpRoot: string;
  let fromConfigDir: string;
  let toConfigDir: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), "spaces-transfer-test-"));
    fromConfigDir = path.join(tmpRoot, "from-profile");
    toConfigDir = path.join(tmpRoot, "to-profile");
    mkdirSync(fromConfigDir, { recursive: true });
    mkdirSync(toConfigDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("copyFileAtomic writes with mode 0o600 and leaves no temp files", () => {
    const src = path.join(tmpRoot, "src.jsonl");
    const dest = path.join(tmpRoot, "nested", "dest.jsonl");
    writeFile(src, '{"hello":"world"}\n');

    copyFileAtomic(src, dest);

    expect(readFileSync(dest, "utf8")).toBe('{"hello":"world"}\n');
    expect(statSync(dest).mode & 0o777).toBe(0o600);
    expect(readdirSync(path.dirname(dest))).toEqual(["dest.jsonl"]);
  });

  test("transferClaudeSession copies subagents and file-history before the root jsonl", () => {
    const sessionId = "claude-sess-123";
    const cwd = "/Users/dev/my-repo";
    const slug = "-Users-dev-my-repo";

    const srcRoot = path.join(fromConfigDir, "projects", slug, `${sessionId}.jsonl`);
    const srcSubagent1 = path.join(
      fromConfigDir,
      "projects",
      slug,
      sessionId,
      "subagents",
      "agent-a1.jsonl",
    );
    const srcSubagentMeta = path.join(
      fromConfigDir,
      "projects",
      slug,
      sessionId,
      "tool-results",
      "out.txt",
    );
    const srcHistory = path.join(fromConfigDir, "file-history", sessionId, "snap-v1.json");

    writeFile(srcRoot, '{"type":"root"}\n');
    writeFile(srcSubagent1, '{"type":"subagent"}\n');
    writeFile(srcSubagentMeta, "tool output");
    writeFile(srcHistory, '{"version":1}');

    const result = transferAgentSession("claude", {
      sessionId,
      fromConfigDir,
      toConfigDir,
      cwd,
    });

    const expectedRoot = path.join(toConfigDir, "projects", slug, `${sessionId}.jsonl`);
    const expectedSubagent1 = path.join(
      toConfigDir,
      "projects",
      slug,
      sessionId,
      "subagents",
      "agent-a1.jsonl",
    );
    const expectedSubagentMeta = path.join(
      toConfigDir,
      "projects",
      slug,
      sessionId,
      "tool-results",
      "out.txt",
    );
    const expectedHistory = path.join(toConfigDir, "file-history", sessionId, "snap-v1.json");

    expect(result.sessionId).toBe(sessionId);
    expect(result.skippedExisting).toBe(false);
    expect(result.rootPath).toBe(expectedRoot);
    expect(result.copiedFiles).toHaveLength(4);
    expect(result.copiedFiles[result.copiedFiles.length - 1]).toBe(expectedRoot);
    expect(result.copiedFiles.slice(0, -1)).toEqual(
      expect.arrayContaining([expectedSubagent1, expectedSubagentMeta, expectedHistory]),
    );

    expect(readFileSync(expectedRoot, "utf8")).toBe('{"type":"root"}\n');
    expect(readFileSync(expectedSubagent1, "utf8")).toBe('{"type":"subagent"}\n');
    expect(readFileSync(expectedSubagentMeta, "utf8")).toBe("tool output");
    expect(readFileSync(expectedHistory, "utf8")).toBe('{"version":1}');
  });

  test("transferClaudeSession falls back to scanning projects/* when cwd is omitted or mismatched", () => {
    const sessionId = "claude-scan-456";
    const slug = "-tmp-other-project";
    const srcRoot = path.join(fromConfigDir, "projects", slug, `${sessionId}.jsonl`);
    writeFile(srcRoot, '{"scanned":true}\n');

    const result = transferClaudeSession({
      sessionId,
      fromConfigDir,
      toConfigDir,
      cwd: "/does/not/match",
    });

    const expectedRoot = path.join(toConfigDir, "projects", slug, `${sessionId}.jsonl`);
    expect(result.rootPath).toBe(expectedRoot);
    expect(result.copiedFiles).toEqual([expectedRoot]);
    expect(readFileSync(expectedRoot, "utf8")).toBe('{"scanned":true}\n');
  });

  test("transferClaudeSession respects overwrite: false and overwrite: true", () => {
    const sessionId = "claude-overwrite-789";
    const slug = "-work-app";
    const srcRoot = path.join(fromConfigDir, "projects", slug, `${sessionId}.jsonl`);
    const destRoot = path.join(toConfigDir, "projects", slug, `${sessionId}.jsonl`);

    writeFile(srcRoot, '{"source":"new"}\n');
    writeFile(destRoot, '{"dest":"existing"}\n');

    const skipped = transferClaudeSession({
      sessionId,
      fromConfigDir,
      toConfigDir,
      overwrite: false,
    });
    expect(skipped).toEqual({
      sessionId,
      rootPath: destRoot,
      copiedFiles: [],
      skippedExisting: true,
    });
    expect(readFileSync(destRoot, "utf8")).toBe('{"dest":"existing"}\n');

    const replaced = transferClaudeSession({
      sessionId,
      fromConfigDir,
      toConfigDir,
      overwrite: true,
    });
    expect(replaced).toEqual({
      sessionId,
      rootPath: destRoot,
      copiedFiles: [destRoot],
      skippedExisting: false,
    });
    expect(readFileSync(destRoot, "utf8")).toBe('{"source":"new"}\n');
  });

  test("transferCodexSession preserves nested sessions/YYYY/MM/DD layout", () => {
    const sessionId = "0194b1e8-1111-7222-8333-444455556666";
    const relPath = path.join(
      "sessions",
      "2026",
      "12",
      "09",
      `rollout-2026-12-09T10-00-00-${sessionId}.jsonl`,
    );
    const srcRollout = path.join(fromConfigDir, relPath);
    writeFile(srcRollout, '{"type":"session_meta"}\n');

    const result = transferAgentSession("codex", {
      sessionId,
      fromConfigDir,
      toConfigDir,
    });

    const expectedDest = path.join(toConfigDir, relPath);
    expect(result).toEqual({
      sessionId,
      rootPath: expectedDest,
      copiedFiles: [expectedDest],
      skippedExisting: false,
    });
    expect(readFileSync(expectedDest, "utf8")).toBe('{"type":"session_meta"}\n');
  });

  test("transferCodexSession falls back to archived_sessions and respects overwrite", () => {
    const sessionId = "codex-arch-999";
    const relPath = path.join("archived_sessions", `rollout-2026-11-01-${sessionId}.jsonl`);
    const srcRollout = path.join(fromConfigDir, relPath);
    const destRollout = path.join(toConfigDir, relPath);

    writeFile(srcRollout, '{"archived":true}\n');

    const first = transferCodexSession({
      sessionId,
      fromConfigDir,
      toConfigDir,
    });
    expect(first.skippedExisting).toBe(false);
    expect(first.rootPath).toBe(destRollout);
    expect(readFileSync(destRollout, "utf8")).toBe('{"archived":true}\n');

    writeFile(srcRollout, '{"archived":"updated"}\n');
    const skipped = transferCodexSession({
      sessionId,
      fromConfigDir,
      toConfigDir,
      overwrite: false,
    });
    expect(skipped.skippedExisting).toBe(true);
    expect(skipped.copiedFiles).toEqual([]);
    expect(readFileSync(destRollout, "utf8")).toBe('{"archived":true}\n');
  });

  test("rejects path traversal in sessionId, missing sessions, and unsupported agents", () => {
    for (const badId of ["", "   ", "../evil", "a/b", "a\\b", "foo..bar"]) {
      expect(() =>
        transferClaudeSession({
          sessionId: badId,
          fromConfigDir,
          toConfigDir,
        }),
      ).toThrow();
      expect(() =>
        transferCodexSession({
          sessionId: badId,
          fromConfigDir,
          toConfigDir,
        }),
      ).toThrow();
    }

    expect(() =>
      transferClaudeSession({
        sessionId: "does-not-exist",
        fromConfigDir,
        toConfigDir,
      }),
    ).toThrow(/not found/i);

    expect(() =>
      transferCodexSession({
        sessionId: "does-not-exist",
        fromConfigDir,
        toConfigDir,
      }),
    ).toThrow(/not found/i);

    expect(() =>
      transferAgentSession("gemini", {
        sessionId: "some-id",
        fromConfigDir,
        toConfigDir,
      }),
    ).toThrow(/unsupported agent/i);

    expect(existsSync(path.join(toConfigDir, "projects"))).toBe(false);
  });
});
