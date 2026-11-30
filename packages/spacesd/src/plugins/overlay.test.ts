import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { materializeShadowConfigOverlay } from "./overlay";
import { createDefaultPluginRegistry } from "./providers/index";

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

  test("isolated profile launch + dotfiles overlay matrix works across all 18 shadow-capable harnesses", () => {
    const spacesDir = path.join(realHome, ".spaces");
    const registry = createDefaultPluginRegistry({ homeDir: realHome, spacesDir });

    // Seed shared static configs inside ~/dev/dots + shared skills
    const dotsSkills = path.join(dotsDir, "agents", ".agents", "skills");
    writeFile(path.join(dotsSkills, "unslop", "SKILL.md"), "# unslop");
    const dotFilesToSeed: string[] = [
      "antigravity/.gemini/config/hooks.json",
      "antigravity/.gemini/config/mcp_config.json",
      "claude/.claude/settings.json",
      "cline/.cline/data/settings/cline_mcp_settings.json",
      "codex/.codex/hooks.json",
      "codex/.codex/config.toml",
      "copilot/.copilot/hooks/zellij.json",
      "copilot/.copilot/settings.json",
      "copilot/.copilot/mcp-config.json",
      "deepseek/.dsh/cordis.patch.yml",
      "fx/.fx/settings.json",
      "fx/.fx/mcp.json",
      "gemini/.gemini/settings.json",
      "grok/.grok/hooks/zellij.json",
      "grok/.grok/config.toml",
      "kimi-code/.kimi-code/config.toml",
      "kimi-code/.kimi-code/mcp.json",
      "kimi-cli/.kimi/config.toml",
      "kimi-cli/.kimi/mcp.json",
      "mcode/.minimax/config.yaml",
      "mcode/.minimax/mcp.json",
      "pi/.pi/agent/settings.json",
      "pi/.pi/agent/mcp.json",
      "qwen/.qwen/settings.json",
      "vibe/.vibe/config.toml",
    ];
    for (const rel of dotFilesToSeed) {
      writeFile(path.join(dotsDir, rel), "{}\n");
    }

    const matrix: Array<{
      agent: string;
      envVar: string;
      subpath?: string;
      expectedLinks: string[];
    }> = [
      {
        agent: "antigravity",
        envVar: "HOME",
        expectedLinks: [
          ".gemini/config/hooks.json",
          ".gemini/config/mcp_config.json",
          ".gemini/config/skills",
          ".gemini/skills",
        ],
      },
      { agent: "claude", envVar: "CLAUDE_CONFIG_DIR", expectedLinks: ["settings.json", "skills"] },
      {
        agent: "cline",
        envVar: "CLINE_DATA_DIR",
        expectedLinks: ["settings/cline_mcp_settings.json"],
      },
      {
        agent: "codex",
        envVar: "CODEX_HOME",
        expectedLinks: ["hooks.json", "config.toml", "skills/shared"],
      },
      {
        agent: "copilot",
        envVar: "COPILOT_HOME",
        expectedLinks: ["hooks/zellij.json", "settings.json", "mcp-config.json"],
      },
      { agent: "deepseek", envVar: "DSH_HOME", expectedLinks: ["cordis.patch.yml"] },
      { agent: "fx", envVar: "FX_HOME", expectedLinks: ["settings.json", "mcp.json", "skills"] },
      {
        agent: "gemini",
        envVar: "GEMINI_CLI_HOME",
        expectedLinks: [".gemini/settings.json", ".gemini/skills"],
      },
      {
        agent: "grok",
        envVar: "GROK_HOME",
        expectedLinks: ["hooks/zellij.json", "config.toml"],
      },
      { agent: "kilo", envVar: "XDG_DATA_HOME", expectedLinks: [] },
      {
        agent: "kimi",
        envVar: "KIMI_CODE_HOME",
        expectedLinks: ["config.toml", "mcp.json", "skills"],
      },
      {
        agent: "kimi-cli",
        envVar: "KIMI_SHARE_DIR",
        expectedLinks: ["config.toml", "mcp.json", "skills"],
      },
      {
        agent: "mcode",
        envVar: "MINIMAX_DATA_DIR",
        expectedLinks: ["config.yaml", "mcp.json", "skills"],
      },
      { agent: "muse", envVar: "MUSE_AUTH_PATH", subpath: "auth.json", expectedLinks: [] },
      { agent: "opencode", envVar: "XDG_DATA_HOME", expectedLinks: [] },
      {
        agent: "pi",
        envVar: "PI_CODING_AGENT_DIR",
        expectedLinks: ["settings.json", "mcp.json"],
      },
      { agent: "qwen", envVar: "QWEN_HOME", expectedLinks: ["settings.json"] },
      { agent: "vibe", envVar: "VIBE_HOME", expectedLinks: ["config.toml"] },
    ];

    for (const row of matrix) {
      const plugin = registry.get(row.agent);
      expect(plugin).toBeDefined();

      const profDir = path.join(spacesDir, "profiles", row.agent, "work");
      writeFile(
        path.join(profDir, "profile.json"),
        JSON.stringify({
          agent: row.agent,
          display_name: `Work ${row.agent}`,
          enabled: true,
          router: false,
          overlay: true,
          env: { PROFILE_TEST_ID: row.agent },
        }),
      );

      const spec = plugin!.buildInteractiveLaunch({
        cwd: "/tmp/repo",
        profile: "work",
        homeDir: realHome,
        spacesDir,
        env: {},
      });

      const expectedShadow = path.join(profDir, "home");
      expect(spec.shadowHome).toBe(expectedShadow);
      expect(spec.env[row.envVar]).toBe(
        row.subpath ? path.join(expectedShadow, row.subpath) : expectedShadow,
      );
      expect(spec.env.PROFILE_TEST_ID).toBe(row.agent);

      mkdirSync(spec.shadowHome!, { recursive: true });
      const linked = materializeShadowConfigOverlay({
        agent: row.agent,
        shadowHome: spec.shadowHome!,
        realHome,
        env: {},
        overlay: true,
      });

      const relLinked = linked.map((p) => path.relative(expectedShadow, p).replaceAll("\\", "/"));
      expect(relLinked).toEqual(row.expectedLinks);
      for (const dest of linked) {
        expect(lstatSync(dest).isSymbolicLink()).toBe(true);
        expect(existsSync(dest)).toBe(true);
        expect(readlinkSync(dest).startsWith(realpathSync(dotsDir))).toBe(true);
      }
    }
  });
});
