import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DEFAULT_PRIVATE_AUTH_FILES,
  materializeProfileOverlay,
  resolveDotfilesRoots,
  SHARED_SKILLS_DOTFILES_REL,
  type SharedConfigLink,
} from "./overlay";

function writeFile(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function modeBits(targetPath: string): number {
  return statSync(targetPath).mode & 0o777;
}

describe("helpers/overlay", () => {
  let tmpRoot: string;
  let realHome: string;
  let dotsDir: string;
  let profileDir: string;
  let shadowHome: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), "spaces-helper-overlay-test-"));
    realHome = path.join(tmpRoot, "real-home");
    dotsDir = path.join(realHome, "dev", "dots");
    profileDir = path.join(realHome, ".spaces", "profiles", "codex", "work");
    shadowHome = path.join(profileDir, "home");
    mkdirSync(dotsDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("exports expected constants and resolves dotfiles roots in priority order", () => {
    expect(SHARED_SKILLS_DOTFILES_REL).toBe(path.join("agents", ".agents", "skills"));
    expect(DEFAULT_PRIVATE_AUTH_FILES).toEqual(["auth.json", "auth.lock", ".credentials.json"]);

    const roots = resolveDotfilesRoots(realHome, {
      DOTFILES_DIR: "~/custom-dots",
      HARNESS_DOTFILES: path.join(tmpRoot, "harness-dots"),
    });

    expect(roots).toEqual([
      path.resolve(path.join(realHome, "custom-dots")),
      path.resolve(path.join(tmpRoot, "harness-dots")),
      path.resolve(path.join(realHome, "dev", "dots")),
      path.resolve(path.join(realHome, "dots")),
      path.resolve(path.join(realHome, ".dotfiles")),
    ]);
  });

  test("enforces 0700 permissions on shadowHome and parent profile dir when basename is home", () => {
    if (process.platform === "win32") return;

    mkdirSync(shadowHome, { recursive: true, mode: 0o755 });
    chmodSync(profileDir, 0o755);
    chmodSync(shadowHome, 0o755);

    expect(modeBits(profileDir)).toBe(0o755);
    expect(modeBits(shadowHome)).toBe(0o755);

    materializeProfileOverlay({
      shadowHome,
      realHome,
      links: [],
      env: {},
    });

    expect(modeBits(shadowHome)).toBe(0o700);
    expect(modeBits(profileDir)).toBe(0o700);
  });

  test("does not chmod parent directory when shadowHome basename is not home, and respects enforcePermissions=false", () => {
    if (process.platform === "win32") return;

    const customParent = path.join(tmpRoot, "custom-parent");
    const customShadow = path.join(customParent, "sandbox");
    mkdirSync(customShadow, { recursive: true });
    chmodSync(customParent, 0o755);
    chmodSync(customShadow, 0o755);

    materializeProfileOverlay({
      shadowHome: customShadow,
      realHome,
      links: [],
      env: {},
    });

    expect(modeBits(customShadow)).toBe(0o700);
    expect(modeBits(customParent)).toBe(0o755);

    const relaxedShadow = path.join(tmpRoot, "relaxed-parent", "home");
    mkdirSync(relaxedShadow, { recursive: true });
    chmodSync(path.dirname(relaxedShadow), 0o755);
    chmodSync(relaxedShadow, 0o755);

    materializeProfileOverlay({
      shadowHome: relaxedShadow,
      realHome,
      links: [],
      env: {},
      enforcePermissions: false,
    });

    expect(modeBits(relaxedShadow)).toBe(0o755);
    expect(modeBits(path.dirname(relaxedShadow))).toBe(0o755);
  });

  test("refuses to symlink privateFiles even when listed in links and preserves existing auth files", () => {
    const realAuth = path.join(realHome, ".codex", "auth.json");
    const realLock = path.join(realHome, ".codex", "auth.lock");
    const realCreds = path.join(realHome, ".claude", ".credentials.json");
    const realConfig = path.join(realHome, ".codex", "config.toml");

    writeFile(realAuth, '{"token":"real-home-secret"}');
    writeFile(realLock, "lock-data");
    writeFile(realCreds, '{"oauth":"real"}');
    writeFile(realConfig, 'model = "gpt-5"');

    // Pre-existing regular auth file in shadowHome must remain untouched
    const shadowAuth = path.join(shadowHome, "auth.json");
    writeFile(shadowAuth, '{"token":"profile-specific-secret"}');

    const links: SharedConfigLink[] = [
      { shadowRel: "auth.json", homeRel: path.join(".codex", "auth.json") },
      { shadowRel: "auth.lock", homeRel: path.join(".codex", "auth.lock") },
      {
        shadowRel: path.join("nested", ".credentials.json"),
        homeRel: path.join(".claude", ".credentials.json"),
      },
      { shadowRel: "config.toml", homeRel: path.join(".codex", "config.toml") },
    ];

    const result = materializeProfileOverlay({
      shadowHome,
      realHome,
      links,
      env: {},
    });

    expect(result.skippedPrivate).toEqual([
      path.join(shadowHome, "auth.json"),
      path.join(shadowHome, "auth.lock"),
      path.join(shadowHome, "nested", ".credentials.json"),
    ]);
    expect(result.linked).toEqual([path.join(shadowHome, "config.toml")]);

    // Existing auth.json remains a regular file with its own content
    expect(lstatSync(shadowAuth).isSymbolicLink()).toBe(false);
    expect(readFileSync(shadowAuth, "utf8")).toBe('{"token":"profile-specific-secret"}');

    // auth.lock and nested/.credentials.json were never created as symlinks
    expect(() => lstatSync(path.join(shadowHome, "auth.lock"))).toThrow();
    expect(() => lstatSync(path.join(shadowHome, "nested", ".credentials.json"))).toThrow();

    // Non-private config.toml was linked normally
    expect(lstatSync(path.join(shadowHome, "config.toml")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(path.join(shadowHome, "config.toml"))).toBe(realpathSync(realConfig));
  });

  test("supports custom privateFiles matching normalized relative paths", () => {
    const secretSrc = path.join(realHome, "secret.json");
    const otherSecretSrc = path.join(realHome, "other-secret.json");
    writeFile(secretSrc, '{"key":"a"}');
    writeFile(otherSecretSrc, '{"key":"b"}');

    const result = materializeProfileOverlay({
      shadowHome,
      realHome,
      links: [
        { shadowRel: path.join("sub", "secret.json"), homeRel: "secret.json" },
        { shadowRel: path.join("other", "secret.json"), homeRel: "other-secret.json" },
      ],
      privateFiles: ["sub/secret.json"],
      env: {},
    });

    expect(result.skippedPrivate).toEqual([path.join(shadowHome, "sub", "secret.json")]);
    expect(result.linked).toEqual([path.join(shadowHome, "other", "secret.json")]);
  });

  test("pruneDangling removes broken symlinks into realHome or dotfilesRoots while keeping valid and unrelated broken symlinks", () => {
    const customDotsRoot = path.join(tmpRoot, "external-dots");
    const unrelatedDir = path.join(tmpRoot, "unrelated");
    mkdirSync(customDotsRoot, { recursive: true });
    mkdirSync(unrelatedDir, { recursive: true });
    mkdirSync(shadowHome, { recursive: true });

    // Valid target & valid symlink
    const validTarget = path.join(customDotsRoot, "hooks.json");
    writeFile(validTarget, '{"hooks":{}}');
    const validLink = path.join(shadowHome, "hooks.json");
    symlinkSync(realpathSync(validTarget), validLink);

    // Broken symlink pointing into realHome
    const brokenRealHomeLink = path.join(shadowHome, ".gemini", "config", "old.json");
    mkdirSync(path.dirname(brokenRealHomeLink), { recursive: true });
    symlinkSync(path.join(realHome, ".gemini", "config", "deleted.json"), brokenRealHomeLink);

    // Broken symlink pointing into custom dotfilesRoot (4 levels deep)
    const brokenDotsLink = path.join(shadowHome, "a", "b", "c", "stale.json");
    mkdirSync(path.dirname(brokenDotsLink), { recursive: true });
    symlinkSync(path.join(customDotsRoot, "removed.json"), brokenDotsLink);

    // Broken symlink pointing to an unrelated external path (must be preserved)
    const unrelatedBrokenLink = path.join(shadowHome, "external-broken.json");
    symlinkSync(path.join(unrelatedDir, "missing.json"), unrelatedBrokenLink);

    // Valid symlink to an external dir containing a broken symlink inside (must NOT traverse symlinked dir)
    const externalSubdir = path.join(unrelatedDir, "linked-dir");
    mkdirSync(externalSubdir, { recursive: true });
    const innerBroken = path.join(externalSubdir, "inner.json");
    symlinkSync(path.join(realHome, "does-not-exist.json"), innerBroken);
    const dirSymlink = path.join(shadowHome, "skills");
    symlinkSync(externalSubdir, dirSymlink);

    const result = materializeProfileOverlay({
      shadowHome,
      realHome,
      dotfilesRoots: [customDotsRoot],
      links: [{ shadowRel: "hooks.json", dotfilesRel: "hooks.json", base: true }],
      env: {},
    });

    expect(result.pruned.sort()).toEqual([brokenRealHomeLink, brokenDotsLink].sort());
    expect(() => lstatSync(brokenRealHomeLink)).toThrow();
    expect(() => lstatSync(brokenDotsLink)).toThrow();

    // Valid symlink, unrelated broken symlink, and inner symlink inside symlinked dir remain untouched
    expect(lstatSync(validLink).isSymbolicLink()).toBe(true);
    expect(existsSync(validLink)).toBe(true);
    expect(lstatSync(unrelatedBrokenLink).isSymbolicLink()).toBe(true);
    expect(lstatSync(innerBroken).isSymbolicLink()).toBe(true);
    expect(result.linked).toEqual([validLink]);
  });

  test("respects pruneDangling=false", () => {
    mkdirSync(shadowHome, { recursive: true });
    const brokenRealHomeLink = path.join(shadowHome, "stale.json");
    symlinkSync(path.join(realHome, "gone.json"), brokenRealHomeLink);

    const result = materializeProfileOverlay({
      shadowHome,
      realHome,
      links: [],
      pruneDangling: false,
      env: {},
    });

    expect(result.pruned).toEqual([]);
    expect(lstatSync(brokenRealHomeLink).isSymbolicLink()).toBe(true);
  });

  test("overlay=false materializes only base=true entries", () => {
    const baseSrc = path.join(dotsDir, "codex", ".codex", "hooks.json");
    const extraSrc = path.join(dotsDir, "codex", ".codex", "config.toml");
    const skillsSrc = path.join(dotsDir, SHARED_SKILLS_DOTFILES_REL);
    writeFile(baseSrc, '{"hooks":{}}');
    writeFile(extraSrc, 'model = "gpt-5"');
    writeFile(path.join(skillsSrc, "pstack", "SKILL.md"), "# pstack");

    const links: SharedConfigLink[] = [
      {
        shadowRel: "hooks.json",
        dotfilesRel: path.join("codex", ".codex", "hooks.json"),
        base: true,
      },
      {
        shadowRel: "config.toml",
        dotfilesRel: path.join("codex", ".codex", "config.toml"),
      },
      {
        shadowRel: path.join("skills", "shared"),
        dotfilesRel: SHARED_SKILLS_DOTFILES_REL,
        dirOnly: true,
      },
    ];

    const result = materializeProfileOverlay({
      shadowHome,
      realHome,
      links,
      overlay: false,
      env: {},
    });

    expect(result.linked).toEqual([path.join(shadowHome, "hooks.json")]);
    expect(lstatSync(path.join(shadowHome, "hooks.json")).isSymbolicLink()).toBe(true);
    expect(() => lstatSync(path.join(shadowHome, "config.toml"))).toThrow();
    expect(() => lstatSync(path.join(shadowHome, "skills", "shared"))).toThrow();
  });

  test("preserves non-empty files and dirs while replacing 0-byte stubs, empty dirs, and stale symlinks", () => {
    const dotsSettings = path.join(dotsDir, "claude", ".claude", "settings.json");
    const dotsMcp = path.join(dotsDir, "claude", ".claude", "mcp.json");
    const dotsHooks = path.join(dotsDir, "claude", ".claude", "hooks.json");
    const dotsSkills = path.join(dotsDir, SHARED_SKILLS_DOTFILES_REL);
    const dotsAltSkills = path.join(dotsDir, "alt-skills");

    writeFile(dotsSettings, '{"model":"sonnet"}');
    writeFile(dotsMcp, '{"mcpServers":{}}');
    writeFile(dotsHooks, '{"hooks":{}}');
    writeFile(path.join(dotsSkills, "unslop", "SKILL.md"), "# unslop");
    writeFile(path.join(dotsAltSkills, "custom", "SKILL.md"), "# custom");

    // 1. 0-byte stub file -> replaced by symlink
    const settingsDest = path.join(shadowHome, "settings.json");
    writeFile(settingsDest, "");

    // 2. Non-empty file -> preserved
    const mcpDest = path.join(shadowHome, "mcp.json");
    writeFile(mcpDest, '{"mcpServers":{"local":{}}}');

    // 3. Stale symlink pointing to wrong target -> replaced by symlink to dotsHooks
    const hooksDest = path.join(shadowHome, "hooks.json");
    const oldTarget = path.join(tmpRoot, "old-hooks.json");
    writeFile(oldTarget, '{"old":true}');
    mkdirSync(path.dirname(hooksDest), { recursive: true });
    symlinkSync(oldTarget, hooksDest);

    // 4. Empty directory -> replaced by symlink to shared skills
    const emptySkillsDest = path.join(shadowHome, "skills");
    mkdirSync(emptySkillsDest, { recursive: true });

    // 5. Non-empty directory -> preserved
    const nonEmptySkillsDest = path.join(shadowHome, "custom-skills");
    writeFile(path.join(nonEmptySkillsDest, "local-skill", "SKILL.md"), "# local");

    const links: SharedConfigLink[] = [
      { shadowRel: "settings.json", dotfilesRel: path.join("claude", ".claude", "settings.json") },
      { shadowRel: "mcp.json", dotfilesRel: path.join("claude", ".claude", "mcp.json") },
      { shadowRel: "hooks.json", dotfilesRel: path.join("claude", ".claude", "hooks.json") },
      { shadowRel: "skills", dotfilesRel: SHARED_SKILLS_DOTFILES_REL, dirOnly: true },
      { shadowRel: "custom-skills", dotfilesRel: "alt-skills", dirOnly: true },
    ];

    const result = materializeProfileOverlay({
      shadowHome,
      realHome,
      links,
      env: {},
    });

    expect(result.linked).toEqual([settingsDest, hooksDest, emptySkillsDest]);

    expect(lstatSync(settingsDest).isSymbolicLink()).toBe(true);
    expect(readlinkSync(settingsDest)).toBe(realpathSync(dotsSettings));

    expect(lstatSync(hooksDest).isSymbolicLink()).toBe(true);
    expect(readlinkSync(hooksDest)).toBe(realpathSync(dotsHooks));

    expect(lstatSync(emptySkillsDest).isSymbolicLink()).toBe(true);
    expect(readlinkSync(emptySkillsDest)).toBe(realpathSync(dotsSkills));

    // Preserved non-empty file and directory
    expect(lstatSync(mcpDest).isSymbolicLink()).toBe(false);
    expect(readFileSync(mcpDest, "utf8")).toBe('{"mcpServers":{"local":{}}}');

    expect(lstatSync(nonEmptySkillsDest).isSymbolicLink()).toBe(false);
    expect(lstatSync(nonEmptySkillsDest).isDirectory()).toBe(true);
    expect(readFileSync(path.join(nonEmptySkillsDest, "local-skill", "SKILL.md"), "utf8")).toBe(
      "# local",
    );
  });

  test("ignores path traversal shadowRel escaping shadowHome", () => {
    const src = path.join(realHome, "escape.json");
    writeFile(src, "{}");
    const outsidePath = path.join(profileDir, "escape.json");

    const result = materializeProfileOverlay({
      shadowHome,
      realHome,
      links: [{ shadowRel: path.join("..", "escape.json"), homeRel: "escape.json" }],
      env: {},
    });

    expect(result.linked).toEqual([]);
    expect(() => lstatSync(outsidePath)).toThrow();
  });

  test("prefers extraOverlaySources (<agent>/<shadowRel> then <shadowRel>) over homeRel and dotfilesRel", () => {
    const homeFile = path.join(realHome, ".claude", "settings.json");
    const agentOverride = path.join(tmpRoot, "overrides", "claude-settings.json");
    const genericOverride = path.join(tmpRoot, "overrides", "generic-mcp.json");
    writeFile(homeFile, '{"source":"home"}');
    writeFile(agentOverride, '{"source":"agent-override"}');
    writeFile(genericOverride, '{"source":"generic-override"}');

    const links: SharedConfigLink[] = [
      { shadowRel: path.join(".claude", "settings.json"), homeRel: path.join(".claude", "settings.json") },
      { shadowRel: path.join(".claude", "mcp.json"), dotfilesRel: path.join("claude", ".claude", "mcp.json") },
    ];

    const result = materializeProfileOverlay({
      shadowHome,
      realHome,
      links,
      agent: "claude",
      extraOverlaySources: {
        "claude/.claude/settings.json": agentOverride,
        ".claude/settings.json": genericOverride,
        ".claude/mcp.json": genericOverride,
      },
      env: {},
    });

    const settingsDest = path.join(shadowHome, ".claude", "settings.json");
    const mcpDest = path.join(shadowHome, ".claude", "mcp.json");
    expect(result.linked).toEqual([settingsDest, mcpDest]);
    expect(readlinkSync(settingsDest)).toBe(realpathSync(agentOverride));
    expect(readlinkSync(mcpDest)).toBe(realpathSync(genericOverride));
  });
});
