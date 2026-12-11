import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createDefaultPluginRegistry } from "../index";
import { PiPlugin } from "./index";

function writeProfile(
  spacesDir: string,
  agent: string,
  name: string,
  profile: Record<string, unknown>,
): void {
  const dir = path.join(spacesDir, "profiles", agent, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "profile.json"),
    JSON.stringify({ agent, display_name: name, enabled: true, ...profile }),
    "utf8",
  );
}

describe("PiPlugin.buildInteractiveLaunch program status env", () => {
  let tmpRoot: string;
  let realHome: string;
  let spacesDir: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), "spaces-pi-launch-test-"));
    realHome = path.join(tmpRoot, "home");
    spacesDir = path.join(realHome, ".spaces");
    mkdirSync(realHome, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("forces PI_PROGRAM_STATUS=1 so pi reports OSC 7501 status inside managed PTYs", () => {
    const plugin = new PiPlugin({ homeDir: realHome, spacesDir });
    const launch = plugin.buildInteractiveLaunch({
      cwd: "/tmp/repo",
      homeDir: realHome,
      spacesDir,
      env: {},
    });
    // Nothing answers pi-tui's OSC 7501 feature-detection query in a Spaces
    // managed PTY, so pi must not wait for one to start reporting status.
    expect(launch.env.PI_PROGRAM_STATUS).toBe("1");
  });

  test("profile env overrides the PI_PROGRAM_STATUS default", () => {
    writeProfile(spacesDir, "pi", "silent", { router: false, env: { PI_PROGRAM_STATUS: "0" } });
    const registry = createDefaultPluginRegistry({ homeDir: realHome, spacesDir });
    const plugin = registry.get("pi");
    expect(plugin).toBeDefined();
    const launch = plugin!.buildInteractiveLaunch({
      cwd: "/tmp/repo",
      profile: "silent",
      homeDir: realHome,
      spacesDir,
      env: {},
    });
    expect(launch.env.PI_PROGRAM_STATUS).toBe("0");
  });
});