import { describe, expect, test } from "bun:test";
import { isBareVersionString, isRuntimeOrVersionCommand } from "./policies";
import {
  detectDescendantAgent,
  detectDescendantProfile,
  extractProfileFromProcData,
  inspectPaneProcess,
  parseProcStatPgrp,
  procIsLive,
  type PaneProcReader,
} from "./proc";

interface MockProcNode {
  comm?: string;
  cmdline?: string[];
  environ?: string[];
  stat?: string;
  children?: number[];
}

function makeMockReader(
  nodes: Record<number, MockProcNode>,
  platform: NodeJS.Platform = "linux",
): PaneProcReader {
  const enc = new TextEncoder();
  return {
    platform,
    exists(filePath: string): boolean {
      const m = /^\/proc\/(\d+)$/.exec(filePath);
      if (!m) return false;
      return Object.hasOwn(nodes, Number(m[1]));
    },
    listDir(dirPath: string): string[] {
      const m = /^\/proc\/(\d+)\/task$/.exec(dirPath);
      if (!m) return [];
      const pid = Number(m[1]);
      return Object.hasOwn(nodes, pid) ? [String(pid)] : [];
    },
    readText(filePath: string): string | null {
      const commMatch = /^\/proc\/(\d+)\/comm$/.exec(filePath);
      if (commMatch) {
        return nodes[Number(commMatch[1])]?.comm ?? null;
      }
      const statMatch = /^\/proc\/(\d+)\/stat$/.exec(filePath);
      if (statMatch) {
        return nodes[Number(statMatch[1])]?.stat ?? null;
      }
      const childrenMatch = /^\/proc\/(\d+)\/task\/\d+\/children$/.exec(filePath);
      if (childrenMatch) {
        const children = nodes[Number(childrenMatch[1])]?.children;
        return children ? children.join(" ") : "";
      }
      return null;
    },
    readBuffer(filePath: string): Uint8Array | null {
      const cmdMatch = /^\/proc\/(\d+)\/cmdline$/.exec(filePath);
      if (cmdMatch) {
        const argv = nodes[Number(cmdMatch[1])]?.cmdline;
        return argv ? enc.encode(`${argv.join("\0")}\0`) : null;
      }
      const envMatch = /^\/proc\/(\d+)\/environ$/.exec(filePath);
      if (envMatch) {
        const env = nodes[Number(envMatch[1])]?.environ;
        return env ? enc.encode(`${env.join("\0")}\0`) : null;
      }
      return null;
    },
  };
}

describe("detection/proc", () => {
  test("isBareVersionString and isRuntimeOrVersionCommand classify wrappers and versioned binaries", () => {
    expect(isBareVersionString("2.1.76")).toBe(true);
    expect(isBareVersionString("1.0")).toBe(true);
    expect(isBareVersionString("claude")).toBe(false);
    expect(isBareVersionString("2")).toBe(false);

    expect(isRuntimeOrVersionCommand("2.1.76")).toBe(true);
    expect(isRuntimeOrVersionCommand("node")).toBe(true);
    expect(isRuntimeOrVersionCommand("spaces")).toBe(true);
    expect(isRuntimeOrVersionCommand("harness")).toBe(true);
    expect(isRuntimeOrVersionCommand("zsh")).toBe(false);
    expect(isRuntimeOrVersionCommand("vim")).toBe(false);
  });

  test("procIsLive respects Linux /proc presence and ignores synthetic or non-Linux PIDs", () => {
    const reader = makeMockReader({ 100: { comm: "zsh" } });
    expect(procIsLive(100, reader)).toBe(true);
    expect(procIsLive(999, reader)).toBe(false);
    expect(procIsLive(1, reader)).toBe(false);
    expect(procIsLive(0, reader)).toBe(false);
    expect(procIsLive(100, makeMockReader({ 100: { comm: "zsh" } }, "darwin"))).toBe(false);
  });

  test("detectDescendantAgent resolves versioned Claude binaries, Node wrappers, and direct root PIDs", () => {
    const reader = makeMockReader({
      100: { comm: "zsh", cmdline: ["-zsh"], children: [101] },
      101: {
        comm: "2.1.76",
        cmdline: ["/home/user/.local/share/claude/versions/2.1.76", "--resume", "abc"],
        children: [],
      },
      200: { comm: "zsh", cmdline: ["-zsh"], children: [201] },
      201: {
        comm: "node",
        cmdline: ["node", "--no-warnings", "/opt/lib/codex/cli.js"],
        children: [],
      },
      300: {
        comm: "2.1.76",
        cmdline: ["/home/user/.local/share/claude/versions/2.1.76"],
        children: [],
      },
      400: { comm: "zsh", cmdline: ["-zsh"], children: [] },
    });

    expect(detectDescendantAgent(100, undefined, reader)).toBe("claude");
    expect(detectDescendantAgent(200, undefined, reader)).toBe("codex");
    expect(detectDescendantAgent(300, undefined, reader)).toBe("claude");
    expect(detectDescendantAgent(400, undefined, reader)).toBe("");
  });

  test("detectDescendantProfile extracts profile from wrapper argv or HARNESS_PROFILE env", () => {
    const reader = makeMockReader({
      100: { comm: "zsh", cmdline: ["-zsh"], children: [101] },
      101: {
        comm: "spaces",
        cmdline: ["/usr/local/bin/spaces", "spawn", "claude", "--profile", "work"],
        children: [],
      },
      200: { comm: "zsh", cmdline: ["-zsh"], children: [201] },
      201: {
        comm: "agy",
        cmdline: ["/opt/agy"],
        environ: ["PATH=/usr/bin", "HARNESS_PROFILE=saucerf166"],
        children: [],
      },
    });

    expect(detectDescendantProfile(100, reader)).toBe("work");
    expect(detectDescendantProfile(200, reader)).toBe("saucerf166");
    expect(
      extractProfileFromProcData(
        new TextEncoder().encode("harness\0__shim-profile\0antigravity/personal\0"),
        null,
      ),
    ).toBe("personal");
  });

  test("parseProcStatPgrp handles comm names with spaces and parentheses", () => {
    expect(parseProcStatPgrp("42 (my (cool) proc) S 10 42 10 34816 42 4194304")).toEqual({
      pgrp: 42,
      tpgid: 42,
    });
    expect(parseProcStatPgrp("malformed")).toBeNull();
  });

  test("inspectPaneProcess ranks foreground leaf descendants and skips helpers & bare login shells", () => {
    const reader = makeMockReader({
      100: {
        comm: "zsh",
        cmdline: ["-zsh"],
        stat: "100 (zsh) S 1 100 100 34816 202 0",
        children: [200, 201, 202],
      },
      200: {
        comm: "spaces",
        cmdline: ["/usr/bin/spaces", "__osc-watch", "%1"],
        stat: "200 (spaces) S 100 200 100 34816 202 0",
        children: [],
      },
      201: {
        comm: "sleep",
        cmdline: ["/usr/bin/sleep", "60"],
        stat: "201 (sleep) S 100 201 100 34816 202 0",
        children: [],
      },
      202: {
        comm: "cargo",
        cmdline: ["/usr/bin/cargo", "test", "--workspace"],
        stat: "202 (cargo) S 100 202 100 34816 202 0",
        children: [],
      },
      300: {
        comm: "zsh",
        cmdline: ["-zsh"],
        stat: "300 (zsh) S 1 300 300 34816 300 0",
        children: [],
      },
    });

    expect(inspectPaneProcess(100, reader)).toEqual({
      foregroundCmd: "cargo test --workspace",
      childProcessCount: 3,
    });
    expect(inspectPaneProcess(300, reader)).toEqual({
      foregroundCmd: "",
      childProcessCount: 0,
    });
  });
});
