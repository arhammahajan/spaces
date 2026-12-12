import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createProfileStore, FsProfileStore, inferProfileKind } from "./profile-store";
import { loadProfileConfig, realHomeDir } from "./profiles";
import type { HarnessProfileConfig } from "./types";

const tempDirs: string[] = [];

function makeTempDir(prefix = "profile-store-test-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string, dirMode = 0o700): void {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: dirMode });
  writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 });
}

function ensureTightDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    chmodSync(dirPath, 0o700);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("inferProfileKind", () => {
  test("infers explicit kind, router flag, or defaults to subscription", () => {
    expect(inferProfileKind(null)).toBe("subscription");
    expect(inferProfileKind(undefined)).toBe("subscription");
    expect(inferProfileKind({ router: false })).toBe("subscription");
    expect(inferProfileKind({ router: true })).toBe("router");
    expect(inferProfileKind({ kind: "api_key", router: true })).toBe("api_key");
    expect(inferProfileKind({ kind: "custom", router: false })).toBe("custom");
    expect(inferProfileKind({ kind: "subscription", router: true })).toBe("subscription");
  });
});

describe("realHomeDir & normalizeProfileObject extensions", () => {
  test("realHomeDir unwraps custom SPACES_DIR inside $HOME to $HOME and outside $HOME to os.homedir()", () => {
    expect(
      realHomeDir("/Users/alice/custom-spaces/profiles/claude/work/home", {
        HOME: "/Users/alice",
        SPACES_DIR: "/Users/alice/custom-spaces",
      }),
    ).toBe("/Users/alice");

    expect(
      realHomeDir("/tmp/external-spaces/profiles/claude/work/home", {
        HOME: "/Users/alice",
        SPACES_DIR: "/tmp/external-spaces",
      }),
    ).toBe(os.homedir());

    // Also works when SPACES_DIR is set via process.env
    const prevSpaces = process.env.SPACES_DIR;
    try {
      process.env.SPACES_DIR = "/tmp/proc-spaces";
      expect(realHomeDir("/tmp/proc-spaces/profiles/codex/ops/home")).toBe(os.homedir());
    } finally {
      if (prevSpaces === undefined) {
        delete process.env.SPACES_DIR;
      } else {
        process.env.SPACES_DIR = prevSpaces;
      }
    }
  });

  test("loadProfileConfig parses valid kind and isolation_mode and omits invalid/absent ones", () => {
    const home = makeTempDir("home-kind-");
    const spacesDir = path.join(home, ".spaces");

    writeFile(
      path.join(spacesDir, "profiles", "claude", "api", "profile.json"),
      JSON.stringify({
        agent: "claude",
        kind: "api_key",
        isolation_mode: "credential_only",
        router: false,
      }),
    );

    const apiProfile = loadProfileConfig("claude", "api", { homeDir: home, spacesDir });
    expect(apiProfile).toEqual({
      agent: "claude",
      name: "api",
      enabled: true,
      shadowHomePath: path.join(spacesDir, "profiles", "claude", "api", "home"),
      env: {},
      prependArgs: [],
      router: false,
      kind: "api_key",
      isolationMode: "credential_only",
    });

    writeFile(
      path.join(spacesDir, "profiles", "claude", "invalid-meta", "profile.json"),
      JSON.stringify({
        agent: "claude",
        kind: "bogus_kind",
        isolation_mode: "bogus_mode",
      }),
    );
    const invalidMeta = loadProfileConfig("claude", "invalid-meta", { homeDir: home, spacesDir });
    expect(invalidMeta?.kind).toBeUndefined();
    expect(invalidMeta?.isolationMode).toBeUndefined();
  });
});

describe("FsProfileStore", () => {
  test("list filters by agent, disabled, default, hidden, implicit dirs, and sorts deterministically", () => {
    const home = makeTempDir("store-list-");
    const spacesDir = path.join(home, ".spaces");
    const store = createProfileStore({ homeDir: home, spacesDir });

    expect(store.list()).toEqual([]);

    // Enabled profiles
    writeFile(
      path.join(spacesDir, "profiles", "codex", "zeta", "profile.json"),
      JSON.stringify({ agent: "codex", router: false, kind: "subscription" }),
    );
    writeFile(
      path.join(spacesDir, "profiles", "claude", "beta", "profile.json"),
      JSON.stringify({ agent: "claude", router: true }),
    );
    writeFile(
      path.join(spacesDir, "profiles", "claude", "alpha", "profile.json"),
      JSON.stringify({ agent: "claude", router: false }),
    );

    // Default profile
    writeFile(
      path.join(spacesDir, "profiles", "claude", "default", "profile.json"),
      JSON.stringify({ agent: "claude", router: false }),
    );

    // Disabled profile
    writeFile(
      path.join(spacesDir, "profiles", "claude", "off", "profile.json"),
      JSON.stringify({ agent: "claude", enabled: false }),
    );

    // Hidden dirs (must always be skipped)
    writeFile(
      path.join(spacesDir, "profiles", ".hidden-agent", "work", "profile.json"),
      JSON.stringify({ agent: ".hidden-agent" }),
    );
    writeFile(
      path.join(spacesDir, "profiles", "claude", ".hidden-profile", "profile.json"),
      JSON.stringify({ agent: "claude" }),
    );

    // Malformed JSON (skipped in list)
    writeFile(path.join(spacesDir, "profiles", "claude", "broken", "profile.json"), "{bad");

    // Implicit dirs without profile.json (one with home/, one without home/)
    mkdirSync(path.join(spacesDir, "profiles", "claude", "implicit-with-home", "home"), {
      recursive: true,
    });
    mkdirSync(path.join(spacesDir, "profiles", "gemini", "implicit-bare"), {
      recursive: true,
    });

    // Default list: sorted (claude/alpha, claude/beta, codex/zeta)
    expect(store.list().map((p) => `${p.agent}/${p.name}`)).toEqual([
      "claude/alpha",
      "claude/beta",
      "codex/zeta",
    ]);

    // Agent filter
    expect(store.list({ agent: "CLAUDE" }).map((p) => `${p.agent}/${p.name}`)).toEqual([
      "claude/alpha",
      "claude/beta",
    ]);

    // includeDisabled
    expect(
      store.list({ agent: "claude", includeDisabled: true }).map((p) => p.name),
    ).toEqual(["alpha", "beta", "off"]);

    // includeDefault
    expect(
      store.list({ agent: "claude", includeDefault: true }).map((p) => p.name),
    ).toEqual(["alpha", "beta", "default"]);

    // includeImplicitDirs
    const withImplicit = store.list({ includeImplicitDirs: true });
    expect(withImplicit.map((p) => `${p.agent}/${p.name}`)).toEqual([
      "claude/alpha",
      "claude/beta",
      "claude/implicit-with-home",
      "codex/zeta",
      "gemini/implicit-bare",
    ]);
    const implicitWithHome = withImplicit.find((p) => p.name === "implicit-with-home");
    expect(implicitWithHome).toEqual({
      agent: "claude",
      name: "implicit-with-home",
      enabled: true,
      shadowHomePath: path.join(
        spacesDir,
        "profiles",
        "claude",
        "implicit-with-home",
        "home",
      ),
      env: {},
      prependArgs: [],
      router: true,
    });
    const implicitBare = withImplicit.find((p) => p.name === "implicit-bare");
    expect(implicitBare?.shadowHomePath).toBe(
      path.join(spacesDir, "profiles", "gemini", "implicit-bare"),
    );
  });

  test("get and resolveEffective resolve named, qualified, default, and missing profiles", () => {
    const home = makeTempDir("store-get-");
    const spacesDir = path.join(home, ".spaces");
    const store = new FsProfileStore({ homeDir: home, spacesDir });

    expect(store.resolveEffective("claude")).toEqual({ profile: null, isExplicit: false });
    expect(store.resolveEffective("claude", "work")).toEqual({
      profile: null,
      isExplicit: true,
    });

    writeFile(
      path.join(spacesDir, "profiles", "claude", "default", "profile.json"),
      JSON.stringify({ agent: "claude", router: false }),
    );
    writeFile(
      path.join(spacesDir, "profiles", "claude", "work", "profile.json"),
      JSON.stringify({ agent: "claude", display_name: "Work", kind: "subscription" }),
    );

    expect(store.get("claude", "work")?.displayName).toBe("Work");
    expect(store.get("claude", "claude/work")?.displayName).toBe("Work");
    expect(store.get("claude", "codex/work")).toBeNull();
    expect(store.get("claude", "../escape")).toBeNull();
    expect(store.get("claude", ".hidden")).toBeNull();

    const implicit = store.resolveEffective("claude");
    expect(implicit.isExplicit).toBe(false);
    expect(implicit.profile?.name).toBe("default");
    expect(implicit.profile?.router).toBe(false);

    const explicitDefault = store.resolveEffective("claude", "default");
    expect(explicitDefault.isExplicit).toBe(true);
    expect(explicitDefault.profile?.name).toBe("default");

    const explicitNamed = store.resolveEffective("claude", "  work  ");
    expect(explicitNamed.isExplicit).toBe(true);
    expect(explicitNamed.profile?.name).toBe("work");
  });

  test("upsert writes canonical snake_case profile.json atomically with 0700/0600 perms and round-trips", () => {
    const home = makeTempDir("store-upsert-");
    const spacesDir = path.join(home, ".spaces");
    const store = createProfileStore({ homeDir: home, spacesDir });

    const input: HarnessProfileConfig = {
      agent: "Claude",
      name: "work",
      displayName: "Work Claude",
      enabled: true,
      binaryPath: "/opt/bin/claude",
      homePath: path.join(home, "custom-home"),
      shadowHomePath: path.join(spacesDir, "profiles", "claude", "work", "home"),
      env: { FOO: "bar" },
      prependArgs: ["--model", "sonnet"],
      router: false,
      overlay: true,
      kind: "subscription",
      isolationMode: "auth_overlay",
    };

    store.upsert(input);

    const profileDir = path.join(spacesDir, "profiles", "claude", "work");
    const profileJsonPath = path.join(profileDir, "profile.json");
    expect(existsSync(profileJsonPath)).toBe(true);
    // No leftover atomic temp files
    expect(readdirSync(profileDir)).toEqual(["profile.json"]);

    if (process.platform !== "win32") {
      expect(statSync(profileDir).mode & 0o777).toBe(0o700);
      expect(statSync(profileJsonPath).mode & 0o777).toBe(0o600);
    }

    const raw = JSON.parse(readFileSync(profileJsonPath, "utf8")) as Record<string, unknown>;
    expect(raw).toEqual({
      agent: "claude",
      name: "work",
      display_name: "Work Claude",
      enabled: true,
      binary_path: "/opt/bin/claude",
      home_path: path.join(home, "custom-home"),
      shadow_home_path: path.join(spacesDir, "profiles", "claude", "work", "home"),
      env: { FOO: "bar" },
      prepend_args: ["--model", "sonnet"],
      router: false,
      overlay: true,
      kind: "subscription",
      isolation_mode: "auth_overlay",
    });

    expect(store.get("claude", "work")).toEqual({
      ...input,
      agent: "claude",
    });

    expect(() =>
      store.upsert({
        agent: "../bad",
        name: "work",
        enabled: true,
        env: {},
        prependArgs: [],
        router: true,
      }),
    ).toThrow();
    expect(() =>
      store.upsert({
        agent: "claude",
        name: ".hidden",
        enabled: true,
        env: {},
        prependArgs: [],
        router: true,
      }),
    ).toThrow();
  });

  test("remove deletes profile.json and preserves or purges home/ based on purgeHome", () => {
    const home = makeTempDir("store-remove-");
    const spacesDir = path.join(home, ".spaces");
    const store = createProfileStore({ homeDir: home, spacesDir });

    expect(store.remove("claude", "missing")).toBe(false);

    // Without home/: removes entire profile dir
    store.upsert({
      agent: "claude",
      name: "bare",
      enabled: true,
      env: {},
      prependArgs: [],
      router: true,
    });
    const bareDir = path.join(spacesDir, "profiles", "claude", "bare");
    expect(store.remove("claude", "bare")).toBe(true);
    expect(existsSync(bareDir)).toBe(false);

    // With home/ and purgeHome=false: removes profile.json only, keeps home/
    store.upsert({
      agent: "codex",
      name: "keep-home",
      enabled: true,
      env: {},
      prependArgs: [],
      router: false,
    });
    const keepDir = path.join(spacesDir, "profiles", "codex", "keep-home");
    const keepHomeDir = path.join(keepDir, "home");
    mkdirSync(keepHomeDir, { recursive: true });
    writeFileSync(path.join(keepHomeDir, "state.txt"), "keep", "utf8");

    expect(store.remove("codex", "keep-home")).toBe(true);
    expect(existsSync(path.join(keepDir, "profile.json"))).toBe(false);
    expect(existsSync(path.join(keepHomeDir, "state.txt"))).toBe(true);
    // Subsequent remove without purgeHome returns false
    expect(store.remove("codex", "keep-home")).toBe(false);
    // purgeHome=true removes remaining profile dir + home/
    expect(store.remove("codex", "keep-home", { purgeHome: true })).toBe(true);
    expect(existsSync(keepDir)).toBe(false);
  });

  test("validate reports every diagnostic code and respects filters and knownAgents", () => {
    const home = makeTempDir("store-validate-");
    const spacesDir = path.join(home, ".spaces");

    // 1. Clean profile (no diagnostics)
    const storeNoKnown = createProfileStore({ homeDir: home, spacesDir });
    storeNoKnown.upsert({
      agent: "claude",
      name: "clean",
      enabled: true,
      env: {},
      prependArgs: [],
      router: false,
      kind: "subscription",
      isolationMode: "isolated",
    });
    ensureTightDir(path.join(spacesDir, "profiles", "claude", "clean", "home"));
    expect(storeNoKnown.validate()).toEqual([]);

    // 2. invalid_json (malformed + non-object root)
    const malformedDir = path.join(spacesDir, "profiles", "claude", "bad-json");
    ensureTightDir(malformedDir);
    writeFile(path.join(malformedDir, "profile.json"), "{not valid json");

    const arrayJsonDir = path.join(spacesDir, "profiles", "claude", "array-json");
    ensureTightDir(arrayJsonDir);
    writeFile(path.join(arrayJsonDir, "profile.json"), "[]");

    // 3. invalid_field + disabled
    const badFieldsDir = path.join(spacesDir, "profiles", "claude", "bad-fields");
    ensureTightDir(badFieldsDir);
    writeFile(
      path.join(badFieldsDir, "profile.json"),
      JSON.stringify({
        agent: "claude",
        enabled: "yes",
        router: 1,
        overlay: "true",
        kind: "unknown-kind",
        isolation_mode: "shared",
        prepend_args: "--flag",
        env: ["not-an-object"],
      }),
    );

    const disabledDir = path.join(spacesDir, "profiles", "claude", "disabled-prof");
    ensureTightDir(disabledDir);
    writeFile(
      path.join(disabledDir, "profile.json"),
      JSON.stringify({ agent: "claude", enabled: false }),
    );

    // 4. unknown_agent
    const unknownDir = path.join(spacesDir, "profiles", "mystery", "p1");
    ensureTightDir(unknownDir);
    writeFile(
      path.join(unknownDir, "profile.json"),
      JSON.stringify({ agent: "mystery" }),
    );

    // 5. insecure_permissions, dangling_symlink, symlinked_auth_file
    const permsAndLinksDir = path.join(spacesDir, "profiles", "codex", "unsafe");
    const unsafeHomeDir = path.join(permsAndLinksDir, "home");
    const codexSubdir = path.join(unsafeHomeDir, ".codex");
    mkdirSync(codexSubdir, { recursive: true });
    writeFile(path.join(permsAndLinksDir, "profile.json"), JSON.stringify({ agent: "codex" }));
    if (process.platform !== "win32") {
      chmodSync(permsAndLinksDir, 0o755);
      chmodSync(unsafeHomeDir, 0o777);
    }

    const realAuthTarget = path.join(home, "shared-auth.json");
    writeFile(realAuthTarget, "{}");
    symlinkSync(realAuthTarget, path.join(codexSubdir, "auth.json"));
    symlinkSync(path.join(home, "shared-auth.lock"), path.join(codexSubdir, "auth.lock"));
    symlinkSync(path.join(home, "shared-creds.json"), path.join(unsafeHomeDir, ".credentials.json"));
    symlinkSync(path.join(home, "does-not-exist"), path.join(unsafeHomeDir, "broken-link"));

    // Without knownAgents, unknown_agent is NOT reported
    expect(storeNoKnown.validate({ agent: "mystery" })).toEqual([]);

    // With Set knownAgents
    const storeSet = createProfileStore({
      homeDir: home,
      spacesDir,
      knownAgents: new Set(["claude", "codex"]),
    });
    const allDiags = storeSet.validate();
    const codes = new Set(allDiags.map((d) => d.code));
    expect(codes.has("invalid_json")).toBe(true);
    expect(codes.has("invalid_field")).toBe(true);
    expect(codes.has("disabled")).toBe(true);
    expect(codes.has("unknown_agent")).toBe(true);
    expect(codes.has("dangling_symlink")).toBe(true);
    expect(codes.has("symlinked_auth_file")).toBe(true);
    if (process.platform !== "win32") {
      expect(codes.has("insecure_permissions")).toBe(true);
    }

    // Verify specific diagnostics & severities
    const badJsonDiags = storeSet.validate({ agent: "claude", name: "bad-json" });
    expect(badJsonDiags).toHaveLength(1);
    expect(badJsonDiags[0]?.code).toBe("invalid_json");
    expect(badJsonDiags[0]?.severity).toBe("error");

    const arrayJsonDiags = storeSet.validate({ agent: "claude", name: "array-json" });
    expect(arrayJsonDiags[0]?.code).toBe("invalid_json");

    const badFieldDiags = storeSet.validate({ agent: "claude", name: "bad-fields" });
    expect(badFieldDiags.filter((d) => d.code === "invalid_field")).toHaveLength(7);

    const disabledDiags = storeSet.validate({ agent: "claude", name: "disabled-prof" });
    expect(disabledDiags).toEqual([
      expect.objectContaining({
        agent: "claude",
        name: "disabled-prof",
        severity: "warning",
        code: "disabled",
      }),
    ]);

    const unsafeDiags = storeSet.validate({ agent: "codex", name: "unsafe" });
    const symlinkAuthDiags = unsafeDiags.filter((d) => d.code === "symlinked_auth_file");
    expect(symlinkAuthDiags).toHaveLength(3);
    expect(symlinkAuthDiags.every((d) => d.severity === "error")).toBe(true);

    const danglingDiags = unsafeDiags.filter((d) => d.code === "dangling_symlink");
    expect(danglingDiags.some((d) => d.path.endsWith("broken-link"))).toBe(true);
    expect(danglingDiags.every((d) => d.severity === "warning")).toBe(true);

    if (process.platform !== "win32") {
      const permDiags = unsafeDiags.filter((d) => d.code === "insecure_permissions");
      expect(permDiags.map((d) => d.path).sort()).toEqual(
        [permsAndLinksDir, unsafeHomeDir].sort(),
      );
      expect(permDiags.every((d) => d.severity === "warning")).toBe(true);
    }

    // With resolver function knownAgents (recognizing mystery -> mystery)
    const storeResolver = createProfileStore({
      homeDir: home,
      spacesDir,
      knownAgents: (agent) =>
        agent === "claude" || agent === "codex" || agent === "mystery" ? agent : undefined,
    });
    expect(storeResolver.validate({ agent: "mystery" })).toEqual([]);
  });

  test("validate checks plugin-specific privateFiles and custom shadow_home_path / home_path directories", () => {
    const home = makeTempDir("profile-store-custom-home-");
    const spacesDir = path.join(home, ".spaces");
    const customShadow = path.join(home, "custom-codex-shadow");
    const customHome = path.join(home, "custom-codex-home");
    mkdirSync(customShadow, { recursive: true, mode: 0o700 });
    mkdirSync(customHome, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      chmodSync(customShadow, 0o755);
    }

    const profDir = path.join(spacesDir, "profiles", "codex", "custom");
    writeFile(
      path.join(profDir, "profile.json"),
      JSON.stringify({
        agent: "codex",
        shadow_home_path: customShadow,
        home_path: customHome,
      }),
    );
    if (process.platform !== "win32") {
      chmodSync(profDir, 0o700);
    }

    const sharedModelsCache = path.join(home, "shared-models-cache.json");
    writeFile(sharedModelsCache, "{}");
    symlinkSync(sharedModelsCache, path.join(customShadow, "models_cache.json"));
    symlinkSync(path.join(home, "missing-target"), path.join(customHome, "dangling-link"));

    const store = createProfileStore({
      homeDir: home,
      spacesDir,
      privateFilesForAgent: (agent) =>
        agent === "codex" ? ["models_cache.json"] : undefined,
    });

    const diags = store.validate({ agent: "codex", name: "custom" });
    expect(diags).toContainEqual(
      expect.objectContaining({
        agent: "codex",
        name: "custom",
        path: path.join(customShadow, "models_cache.json"),
        severity: "error",
        code: "symlinked_auth_file",
      }),
    );
    expect(diags).toContainEqual(
      expect.objectContaining({
        agent: "codex",
        name: "custom",
        path: path.join(customHome, "dangling-link"),
        severity: "warning",
        code: "dangling_symlink",
      }),
    );
    if (process.platform !== "win32") {
      expect(diags).toContainEqual(
        expect.objectContaining({
          agent: "codex",
          name: "custom",
          path: customShadow,
          severity: "warning",
          code: "insecure_permissions",
        }),
      );
    }
  });
});
