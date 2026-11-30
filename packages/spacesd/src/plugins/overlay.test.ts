import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { materializeShadowConfigOverlay } from "./overlay";

function writeFile(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

describe("materializeShadowConfigOverlay", () => {
  let tmpRoot: string;
  let realHome: string;
  let dotsDir: string;
  let shadowHome: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), "spaces-overlay-test-"));
    realHome = path.join(tmpRoot, "home");
    dotsDir = path.join(realHome, "dev", "dots");
    shadowHome = path.join(realHome, ".spaces", "profiles", "antigravity", "pratham", "home");
    mkdirSync(shadowHome, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("links shared dotfiles config and skills into antigravity shadow home without clobbering private files", () => {
    const dotsHooks = path.join(dotsDir, "antigravity", ".gemini", "config", "hooks.json");
    const dotsMcp = path.join(dotsDir, "antigravity", ".gemini", "config", "mcp_config.json");
    const dotsSettings = path.join(dotsDir, "antigravity", ".gemini", "antigravity-cli", "settings.json");
    const dotsSkills = path.join(dotsDir, "agents", ".agents", "skills");

    writeFile(dotsHooks, '{"hooks":{}}');
    writeFile(dotsMcp, '{"mcpServers":{}}');
    writeFile(dotsSettings, '{"model":"gemini-4-argon"}');
    writeFile(path.join(dotsSkills, "unslop", "SKILL.md"), "# unslop");

    // Simulate Stow symlinks under realHome -> ~/dev/dots
    mkdirSync(path.join(realHome, ".gemini", "config"), { recursive: true });
    symlinkSync(dotsHooks, path.join(realHome, ".gemini", "config", "hooks.json"));

    // Simulate an existing non-empty per-profile mcp_config.json that must be preserved
    const profileMcp = path.join(shadowHome, ".gemini", "config", "mcp_config.json");
    writeFile(profileMcp, '{"mcpServers":{"local":{}}}');

    const linked = materializeShadowConfigOverlay({
      agent: "antigravity",
      shadowHome,
      realHome,
      env: {},
    });

    // hooks.json, config/skills, and skills linked to canonical ~/dev/dots targets
    expect(lstatSync(path.join(shadowHome, ".gemini", "config", "hooks.json")).isSymbolicLink()).toBe(
      true,
    );
    expect(readlinkSync(path.join(shadowHome, ".gemini", "config", "hooks.json"))).toBe(
      realpathSync(dotsHooks),
    );
    expect(readlinkSync(path.join(shadowHome, ".gemini", "config", "skills"))).toBe(
      realpathSync(dotsSkills),
    );
    expect(readlinkSync(path.join(shadowHome, ".gemini", "skills"))).toBe(
      realpathSync(dotsSkills),
    );

    // Non-empty per-profile mcp_config.json stays a regular file with its custom contents
    expect(lstatSync(profileMcp).isSymbolicLink()).toBe(false);
    expect(readFileSync(profileMcp, "utf8")).toBe('{"mcpServers":{"local":{}}}');
    expect(linked).not.toContain(profileMcp);

    // Runtime-mutated antigravity-cli/settings.json is never symlinked into dotfiles
    const profileSettings = path.join(shadowHome, ".gemini", "antigravity-cli", "settings.json");
    expect(() => lstatSync(profileSettings)).toThrow();
    expect(linked).not.toContain(profileSettings);
  });

  test("overlay=false links only base hooks while skipping settings and skills", () => {
    const dotsHooks = path.join(dotsDir, "codex", ".codex", "hooks.json");
    const dotsConfig = path.join(dotsDir, "codex", ".codex", "config.toml");
    const dotsSkills = path.join(dotsDir, "agents", ".agents", "skills");
    writeFile(dotsHooks, '{"hooks":{}}');
    writeFile(dotsConfig, 'model = "gpt-5"');
    writeFile(path.join(dotsSkills, "pstack", "SKILL.md"), "# pstack");

    const codexShadow = path.join(realHome, ".spaces", "profiles", "codex", "work", "home");
    mkdirSync(codexShadow, { recursive: true });

    const linked = materializeShadowConfigOverlay({
      agent: "codex",
      shadowHome: codexShadow,
      realHome,
      env: {},
      overlay: false,
    });

    expect(linked).toEqual([path.join(codexShadow, "hooks.json")]);
    expect(lstatSync(path.join(codexShadow, "hooks.json")).isSymbolicLink()).toBe(true);
    expect(() => lstatSync(path.join(codexShadow, "config.toml"))).toThrow();
    expect(() => lstatSync(path.join(codexShadow, "skills", "shared"))).toThrow();
  });

  test("replaces empty 0-byte stubs and stale symlinks cleanly", () => {
    const dotsSettings = path.join(dotsDir, "claude", ".claude", "settings.json");
    writeFile(dotsSettings, '{"model":"sonnet"}');

    const claudeShadow = path.join(realHome, ".spaces", "profiles", "claude", "work", "home");
    const dest = path.join(claudeShadow, "settings.json");
    writeFile(dest, ""); // 0-byte stub

    materializeShadowConfigOverlay({
      agent: "claude",
      shadowHome: claudeShadow,
      realHome,
      env: {},
    });

    expect(lstatSync(dest).isSymbolicLink()).toBe(true);
    expect(readlinkSync(dest)).toBe(realpathSync(dotsSettings));
  });
});
