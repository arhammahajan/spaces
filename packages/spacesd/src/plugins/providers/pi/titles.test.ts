import { describe, expect, test } from "bun:test";
import { extractPiAssignedOscTitle, extractPiViewportTitle } from "./index";

const RULE = "─".repeat(60);
const FOOTER = "0.0%/131k (auto)                    Qwen4-35B-A3B • low";

describe("extractPiViewportTitle", () => {
  test("empty editor yields no title", () => {
    const viewport = [RULE, "", RULE, "/tmp/pi-title-probe", FOOTER].join("\n");
    expect(extractPiViewportTitle(viewport)).toBe("");
  });

  test("typed prompt becomes the screen title", () => {
    const viewport = [
      RULE,
      "investigate the pi title progression",
      RULE,
      "/tmp/pi-title-probe",
      FOOTER,
    ].join("\n");
    expect(extractPiViewportTitle(viewport)).toBe("investigate the pi title progression");
  });

  test("multi-line prompt is joined into one line", () => {
    const viewport = [RULE, "line one", "line two", RULE, "/tmp/x", FOOTER].join("\n");
    expect(extractPiViewportTitle(viewport)).toBe("line one line two");
  });

  test("working indicator replaces the editor and yields no title", () => {
    const viewport = [
      RULE,
      `── ⠹ Working ${"─".repeat(20)}`,
      "",
      RULE,
      "/tmp/pi-title-probe",
      "12.0%/131k (auto)                   Qwen4-35B-A3B • high",
    ].join("\n");
    expect(extractPiViewportTitle(viewport)).toBe("");
  });

  test("notification lines above the editor do not leak into the title", () => {
    const viewport = [
      " Session name set: title probe session",
      "",
      RULE,
      "",
      RULE,
      "/tmp/pi-title-probe · title probe session",
      FOOTER,
    ].join("\n");
    expect(extractPiViewportTitle(viewport)).toBe("");
  });

  test("unrecognized viewport layouts yield no title", () => {
    expect(extractPiViewportTitle("")).toBe("");
    expect(extractPiViewportTitle("just some transcript text")).toBe("");
    expect(
      extractPiViewportTitle([RULE, "/tmp/x", "footer without borders"].join("\n")),
    ).toBe("");
  });

  test("slash-command prompts are normalized like other viewport titles", () => {
    const viewport = [RULE, "/model", RULE, "/tmp/x", FOOTER].join("\n");
    expect(extractPiViewportTitle(viewport)).toBe("");
  });
});

describe("extractPiAssignedOscTitle", () => {
  test("default unnamed title yields nothing", () => {
    expect(extractPiAssignedOscTitle("π - spaces", "/home/user/dev/spaces")).toBe("");
  });

  test("named session yields the session name", () => {
    expect(extractPiAssignedOscTitle("π - fix auth - spaces", "/home/user/dev/spaces")).toBe(
      "fix auth",
    );
  });

  test("names containing the cwd basename are extracted correctly", () => {
    expect(extractPiAssignedOscTitle("π - spaces fixes - spaces", "/home/user/dev/spaces")).toBe(
      "spaces fixes",
    );
    // cwd basename "my - dir": unnamed title is indistinguishable from the
    // basename itself, a named one carries `<name> - <basename>`.
    expect(extractPiAssignedOscTitle("π - my - dir", "/tmp/my - dir")).toBe("");
    expect(extractPiAssignedOscTitle("π - fix - my - dir", "/tmp/my - dir")).toBe("fix");
  });

  test("mismatched cwd or missing prefix yields nothing", () => {
    expect(extractPiAssignedOscTitle("π - fix auth - other", "/home/user/dev/spaces")).toBe("");
    expect(extractPiAssignedOscTitle("✳ Claude Code - Refactor", "/home/user/dev/spaces")).toBe("");
    expect(extractPiAssignedOscTitle("", "/home/user/dev/spaces")).toBe("");
  });

  test("without a cwd the title cannot be verified", () => {
    expect(extractPiAssignedOscTitle("π - fix auth - spaces", "")).toBe("");
    expect(extractPiAssignedOscTitle("π - spaces", "")).toBe("");
  });
});
