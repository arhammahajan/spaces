import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadSpacesConfig, resolveConfiguredDotfilesRoots } from "./config";

function writeConfigFile(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

describe("loadSpacesConfig and resolveConfiguredDotfilesRoots", () => {
  let tmpRoot: string;
  let realHome: string;
  let spacesDir: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), "spaces-config-test-"));
    realHome = path.join(tmpRoot, "home");
    spacesDir = path.join(realHome, ".spaces");
    mkdirSync(spacesDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("returns empty profiles config and default dotfiles fallback when config.json is missing", () => {
    const config = loadSpacesConfig({ homeDir: realHome, env: {} });
    expect(config).toEqual({ profiles: {} });

    const roots = resolveConfiguredDotfilesRoots(realHome, {}, config);
    expect(roots).toEqual([
      path.join(realHome, "dev", "dots"),
      path.join(realHome, "dots"),
      path.join(realHome, ".dotfiles"),
    ]);
  });

  test("returns empty profiles config without throwing for empty, malformed, or non-object JSON", () => {
    const configPath = path.join(spacesDir, "config.json");

    writeConfigFile(configPath, "   \n");
    expect(loadSpacesConfig({ spacesDir, homeDir: realHome, env: {} })).toEqual({
      profiles: {},
    });

    writeConfigFile(configPath, "{ invalid json");
    expect(loadSpacesConfig({ spacesDir, homeDir: realHome, env: {} })).toEqual({
      profiles: {},
    });

    writeConfigFile(configPath, '["not", "an", "object"]');
    expect(loadSpacesConfig({ spacesDir, homeDir: realHome, env: {} })).toEqual({
      profiles: {},
    });
  });

  test("parses camelCase config fields and expands tilde and $HOME paths", () => {
    writeConfigFile(
      path.join(spacesDir, "config.json"),
      JSON.stringify({
        profiles: {
          defaultRouter: false,
          routerEnvFile: "~/custom/model-router.env",
          dotfilesRoots: ["~/my-dots", "$HOME/work-dots", "   ", "${HOME}/.extra-dots"],
          extraOverlaySources: {
            claude: "~/.config/claude/settings.json",
            "codex/config.toml": "$HOME/shared/codex.toml",
            emptyIgnored: "   ",
          },
        },
      }),
    );

    const config = loadSpacesConfig({ homeDir: realHome, env: {} });
    expect(config).toEqual({
      profiles: {
        defaultRouter: false,
        routerEnvFile: path.join(realHome, "custom", "model-router.env"),
        dotfilesRoots: [
          path.join(realHome, "my-dots"),
          path.join(realHome, "work-dots"),
          path.join(realHome, ".extra-dots"),
        ],
        extraOverlaySources: {
          claude: path.join(realHome, ".config", "claude", "settings.json"),
          "codex/config.toml": path.join(realHome, "shared", "codex.toml"),
        },
      },
    });
  });

  test("parses snake_case config fields and honors SPACES_DIR / shadow home unwrapping", () => {
    const customSpacesDir = path.join(tmpRoot, "custom-spaces");
    const shadowHome = path.join(realHome, ".spaces", "profiles", "codex", "work", "home");

    writeConfigFile(
      path.join(customSpacesDir, "config.json"),
      JSON.stringify({
        profiles: {
          default_router: true,
          router_env_file: "$HOME/.config/ai/router.env",
          dotfiles_roots: ["~/dots-primary", ""],
          extra_overlay_sources: {
            gemini: "~/custom-gemini.json",
          },
        },
      }),
    );

    const config = loadSpacesConfig({
      homeDir: shadowHome,
      env: { SPACES_DIR: customSpacesDir },
    });
    expect(config).toEqual({
      profiles: {
        defaultRouter: true,
        routerEnvFile: path.join(realHome, ".config", "ai", "router.env"),
        dotfilesRoots: [path.join(realHome, "dots-primary")],
        extraOverlaySources: {
          gemini: path.join(realHome, "custom-gemini.json"),
        },
      },
    });
  });

  test("explicit empty dotfilesRoots disables hardcoded fallback while honoring DOTFILES_DIR and HARNESS_DOTFILES", () => {
    writeConfigFile(
      path.join(spacesDir, "config.json"),
      JSON.stringify({
        profiles: {
          dotfilesRoots: [],
        },
      }),
    );

    const config = loadSpacesConfig({ homeDir: realHome, env: {} });
    expect(config).toEqual({ profiles: { dotfilesRoots: [] } });

    expect(resolveConfiguredDotfilesRoots(realHome, {}, config)).toEqual([]);

    const customEnvDots = path.join(tmpRoot, "env-dots");
    expect(
      resolveConfiguredDotfilesRoots(
        realHome,
        { DOTFILES_DIR: customEnvDots, HARNESS_DOTFILES: "~/harness-dots" },
        config,
      ),
    ).toEqual([customEnvDots, path.join(realHome, "harness-dots")]);
  });

  test("combines env vars and non-empty configured dotfilesRoots without hardcoded fallback", () => {
    writeConfigFile(
      path.join(spacesDir, "config.json"),
      JSON.stringify({
        profiles: {
          dotfilesRoots: ["~/org-dots", "/opt/shared-dots", "~/org-dots"],
        },
      }),
    );

    const config = loadSpacesConfig({ homeDir: realHome, env: {} });
    const envDots = path.join(tmpRoot, "env-dots");
    const roots = resolveConfiguredDotfilesRoots(
      realHome,
      { DOTFILES_DIR: envDots },
      config,
    );

    expect(roots).toEqual([
      envDots,
      path.join(realHome, "org-dots"),
      path.resolve("/opt/shared-dots"),
    ]);
  });
});
