import { describe, expect, test } from "bun:test";
import {
  PROFILE_RPC_METHODS,
  handleProfileRpc,
  isProfileRpcMethod,
  toProfileDto,
  type ProfileDiagnosticDto,
  type ProfileRecordLike,
  type ProfileStoreRpcAdapter,
} from "./profile-rpc";

interface RecordedCalls {
  listOpts: Array<Parameters<ProfileStoreRpcAdapter["list"]>[0]>;
  getArgs: Array<[string, string]>;
  upsertArgs: ProfileRecordLike[];
  removeArgs: Array<[string, string, Parameters<ProfileStoreRpcAdapter["remove"]>[2]]>;
  validateOpts: Array<Parameters<ProfileStoreRpcAdapter["validate"]>[0]>;
}

function makeMockStore(options?: {
  initial?: ProfileRecordLike[];
  diagnostics?: ProfileDiagnosticDto[];
  onUpsertTransform?: (record: ProfileRecordLike) => ProfileRecordLike;
  skipStoreAfterUpsert?: boolean;
}): { store: ProfileStoreRpcAdapter; calls: RecordedCalls; records: Map<string, ProfileRecordLike> } {
  const records = new Map<string, ProfileRecordLike>();
  for (const rec of options?.initial ?? []) {
    records.set(`${rec.agent}:${rec.name}`, rec);
  }

  const calls: RecordedCalls = {
    listOpts: [],
    getArgs: [],
    upsertArgs: [],
    removeArgs: [],
    validateOpts: [],
  };

  const store: ProfileStoreRpcAdapter = {
    list(opts) {
      calls.listOpts.push(opts);
      const out: ProfileRecordLike[] = [];
      for (const rec of records.values()) {
        if (opts?.agent && rec.agent !== opts.agent) continue;
        if (!opts?.includeDisabled && !rec.enabled) continue;
        if (!opts?.includeDefault && rec.name === "default") continue;
        out.push(rec);
      }
      return out;
    },
    get(agent, name) {
      calls.getArgs.push([agent, name]);
      return records.get(`${agent}:${name}`) ?? null;
    },
    upsert(profile) {
      calls.upsertArgs.push(profile);
      if (options?.skipStoreAfterUpsert) {
        return;
      }
      const next = options?.onUpsertTransform ? options.onUpsertTransform(profile) : profile;
      records.set(`${next.agent}:${next.name}`, next);
    },
    remove(agent, name, opts) {
      calls.removeArgs.push([agent, name, opts]);
      return records.delete(`${agent}:${name}`);
    },
    validate(opts) {
      calls.validateOpts.push(opts);
      return (options?.diagnostics ?? []).filter((d) => {
        if (opts?.agent && d.agent !== opts.agent) return false;
        if (opts?.name && d.name !== opts.name) return false;
        return true;
      });
    },
  };

  return { store, calls, records };
}

const normalizeAgent = (raw: string): string => {
  const lower = raw.trim().toLowerCase();
  if (lower === "cc" || lower === "claude-code") return "claude";
  if (lower === "cx") return "codex";
  return lower;
};

describe("profile-rpc", () => {
  test("PROFILE_RPC_METHODS and isProfileRpcMethod match all 5 methods", () => {
    expect(PROFILE_RPC_METHODS).toEqual([
      "profile.list",
      "profile.get",
      "profile.upsert",
      "profile.remove",
      "profile.doctor",
    ]);
    for (const method of PROFILE_RPC_METHODS) {
      expect(isProfileRpcMethod(method)).toBe(true);
    }
    expect(isProfileRpcMethod("daemon.ping")).toBe(false);
    expect(isProfileRpcMethod("profile.unknown")).toBe(false);
    expect(isProfileRpcMethod("")).toBe(false);
  });

  test("handleProfileRpc throws on unsupported method", () => {
    const { store } = makeMockStore();
    expect(() => handleProfileRpc("profile.unknown", {}, store)).toThrow(
      /Unsupported profile RPC method/,
    );
  });

  test("toProfileDto converts camelCase record to snake_case wire DTO without sharing mutable refs", () => {
    const record: ProfileRecordLike = {
      agent: "claude",
      name: "work",
      displayName: "Work Claude",
      enabled: true,
      kind: "api_key",
      isolationMode: "auth_overlay",
      binaryPath: "/usr/local/bin/claude",
      homePath: "/tmp/work-home",
      shadowHomePath: "/tmp/shadow-home",
      env: { ANTHROPIC_API_KEY: "sk-test" },
      prependArgs: ["--model", "sonnet"],
      router: false,
      overlay: true,
    };

    const dto = toProfileDto(record);
    expect(dto).toEqual({
      agent: "claude",
      name: "work",
      display_name: "Work Claude",
      enabled: true,
      kind: "api_key",
      isolation_mode: "auth_overlay",
      router: false,
      overlay: true,
      binary_path: "/usr/local/bin/claude",
      home_path: "/tmp/work-home",
      shadow_home_path: "/tmp/shadow-home",
      env: { ANTHROPIC_API_KEY: "sk-test" },
      prepend_args: ["--model", "sonnet"],
    });

    dto.env.MUTATED = "1";
    dto.prepend_args.push("--extra");
    expect(record.env).toEqual({ ANTHROPIC_API_KEY: "sk-test" });
    expect(record.prependArgs).toEqual(["--model", "sonnet"]);
  });

  describe("profile.list", () => {
    test("lists profiles with optional filters and normalizes agent alias", () => {
      const { store, calls } = makeMockStore({
        initial: [
          {
            agent: "claude",
            name: "default",
            enabled: true,
            router: true,
            env: {},
            prependArgs: [],
          },
          {
            agent: "claude",
            name: "work",
            enabled: true,
            kind: "subscription",
            router: false,
            env: { FOO: "bar" },
            prependArgs: ["--fast"],
          },
          {
            agent: "claude",
            name: "archived",
            enabled: false,
            router: false,
            env: {},
            prependArgs: [],
          },
          {
            agent: "codex",
            name: "alt",
            enabled: true,
            router: false,
            env: {},
            prependArgs: [],
          },
        ],
      });

      const defaultRes = handleProfileRpc("profile.list", undefined, store);
      expect(defaultRes).toEqual({
        profiles: [
          {
            agent: "claude",
            name: "work",
            enabled: true,
            kind: "subscription",
            router: false,
            env: { FOO: "bar" },
            prepend_args: ["--fast"],
          },
          {
            agent: "codex",
            name: "alt",
            enabled: true,
            router: false,
            env: {},
            prepend_args: [],
          },
        ],
      });
      expect(calls.listOpts[0]).toBeUndefined();

      const filteredRes = handleProfileRpc(
        "profile.list",
        {
          agent: "cc",
          include_disabled: true,
          include_default: true,
        },
        store,
        { normalizeAgent },
      );
      expect(calls.listOpts[1]).toEqual({
        agent: "claude",
        includeDisabled: true,
        includeDefault: true,
      });
      expect((filteredRes as { profiles: unknown[] }).profiles).toHaveLength(3);
    });

    test("validates profile.list params", () => {
      const { store } = makeMockStore();
      expect(() => handleProfileRpc("profile.list", "bad", store)).toThrow(/JSON object/);
      expect(() => handleProfileRpc("profile.list", [], store)).toThrow(/JSON object/);
      expect(() => handleProfileRpc("profile.list", { agent: "" }, store)).toThrow(
        /non-empty string "agent"/,
      );
      expect(() =>
        handleProfileRpc("profile.list", { include_disabled: "yes" }, store),
      ).toThrow(/"include_disabled" must be a boolean/);
      expect(() =>
        handleProfileRpc("profile.list", { include_default: 1 }, store),
      ).toThrow(/"include_default" must be a boolean/);
    });
  });

  describe("profile.get", () => {
    test("returns matching profile DTO or null, normalizing agent alias", () => {
      const { store, calls } = makeMockStore({
        initial: [
          {
            agent: "claude",
            name: "work",
            displayName: "Work",
            enabled: true,
            kind: "router",
            isolationMode: "credential_only",
            router: true,
            env: { MODEL_ROUTER_URL: "http://127.0.0.1:4000" },
            prependArgs: [],
          },
        ],
      });

      const found = handleProfileRpc(
        "profile.get",
        { agent: "CC", name: " work " },
        store,
        { normalizeAgent },
      );
      expect(calls.getArgs[0]).toEqual(["claude", "work"]);
      expect(found).toEqual({
        profile: {
          agent: "claude",
          name: "work",
          display_name: "Work",
          enabled: true,
          kind: "router",
          isolation_mode: "credential_only",
          router: true,
          env: { MODEL_ROUTER_URL: "http://127.0.0.1:4000" },
          prepend_args: [],
        },
      });

      const missing = handleProfileRpc(
        "profile.get",
        { agent: "claude", name: "nonexistent" },
        store,
      );
      expect(missing).toEqual({ profile: null });
    });

    test("throws descriptive errors when agent or name is missing or invalid", () => {
      const { store } = makeMockStore();
      expect(() => handleProfileRpc("profile.get", undefined, store)).toThrow(/JSON object/);
      expect(() => handleProfileRpc("profile.get", { name: "work" }, store)).toThrow(
        /non-empty string "agent"/,
      );
      expect(() => handleProfileRpc("profile.get", { agent: "  ", name: "work" }, store)).toThrow(
        /non-empty string "agent"/,
      );
      expect(() => handleProfileRpc("profile.get", { agent: "claude" }, store)).toThrow(
        /non-empty string "name"/,
      );
      expect(() => handleProfileRpc("profile.get", { agent: "claude", name: "" }, store)).toThrow(
        /non-empty string "name"/,
      );
    });
  });

  describe("profile.upsert", () => {
    test("creates a new profile with defaults enabled=true and router=false", () => {
      const { store, calls } = makeMockStore({
        onUpsertTransform: (rec) => ({
          ...rec,
          shadowHomePath: `/home/user/.spaces/profiles/${rec.agent}/${rec.name}/home`,
        }),
      });

      const result = handleProfileRpc(
        "profile.upsert",
        { agent: "cx", name: "personal" },
        store,
        { normalizeAgent },
      );

      expect(calls.upsertArgs[0]).toEqual({
        agent: "codex",
        name: "personal",
        enabled: true,
        router: false,
        env: {},
        prependArgs: [],
      });
      expect(result).toEqual({
        profile: {
          agent: "codex",
          name: "personal",
          enabled: true,
          router: false,
          shadow_home_path: "/home/user/.spaces/profiles/codex/personal/home",
          env: {},
          prepend_args: [],
        },
      });
    });

    test("creates a profile with all optional fields validated and mapped", () => {
      const { store } = makeMockStore();

      const result = handleProfileRpc(
        "profile.upsert",
        {
          agent: "claude",
          name: "custom-api",
          display_name: "Custom API",
          enabled: false,
          kind: "custom",
          isolation_mode: "isolated",
          router: true,
          overlay: false,
          binary_path: "/opt/bin/claude",
          home_path: "/tmp/custom-home",
          shadow_home_path: "/tmp/custom-shadow",
          env: { ANTHROPIC_BASE_URL: "https://api.example.com" },
          prepend_args: ["--verbose", "--permission-mode", "plan"],
        },
        store,
      );

      expect(result).toEqual({
        profile: {
          agent: "claude",
          name: "custom-api",
          display_name: "Custom API",
          enabled: false,
          kind: "custom",
          isolation_mode: "isolated",
          router: true,
          overlay: false,
          binary_path: "/opt/bin/claude",
          home_path: "/tmp/custom-home",
          shadow_home_path: "/tmp/custom-shadow",
          env: { ANTHROPIC_BASE_URL: "https://api.example.com" },
          prepend_args: ["--verbose", "--permission-mode", "plan"],
        },
      });
    });

    test("preserves existing router when updating without specifying router, and allows explicit override", () => {
      const { store } = makeMockStore({
        initial: [
          {
            agent: "claude",
            name: "work",
            enabled: true,
            router: true,
            env: {},
            prependArgs: [],
          },
        ],
      });

      const preserved = handleProfileRpc(
        "profile.upsert",
        { agent: "cc", name: "work", display_name: "Updated Work" },
        store,
        { normalizeAgent },
      ) as { profile: { router: boolean; display_name?: string } };
      expect(preserved.profile.router).toBe(true);
      expect(preserved.profile.display_name).toBe("Updated Work");

      const overridden = handleProfileRpc(
        "profile.upsert",
        { agent: "claude", name: "work", router: false },
        store,
      ) as { profile: { router: boolean } };
      expect(overridden.profile.router).toBe(false);
    });

    test("preserves existing optional fields, env, and prepend_args on partial updates", () => {
      const { store } = makeMockStore({
        initial: [
          {
            agent: "claude",
            name: "work",
            displayName: "Work",
            enabled: false,
            kind: "api_key",
            isolationMode: "credential_only",
            router: true,
            overlay: false,
            binaryPath: "/opt/bin/claude",
            homePath: "/tmp/custom-home",
            shadowHomePath: "/tmp/custom-shadow",
            env: { ANTHROPIC_API_KEY: "sk-keep", CUSTOM: "yes" },
            prependArgs: ["--model", "sonnet"],
          },
        ],
      });

      const updated = handleProfileRpc(
        "profile.upsert",
        { agent: "claude", name: "work", display_name: "Renamed Work" },
        store,
      );
      expect(updated).toEqual({
        profile: {
          agent: "claude",
          name: "work",
          display_name: "Renamed Work",
          enabled: false,
          kind: "api_key",
          isolation_mode: "credential_only",
          router: true,
          overlay: false,
          binary_path: "/opt/bin/claude",
          home_path: "/tmp/custom-home",
          shadow_home_path: "/tmp/custom-shadow",
          env: { ANTHROPIC_API_KEY: "sk-keep", CUSTOM: "yes" },
          prepend_args: ["--model", "sonnet"],
        },
      });

      const replacedEnvAndArgs = handleProfileRpc(
        "profile.upsert",
        {
          agent: "claude",
          name: "work",
          enabled: true,
          env: { ONLY_THIS: "1" },
          prepend_args: [],
        },
        store,
      );
      expect(replacedEnvAndArgs).toEqual({
        profile: {
          agent: "claude",
          name: "work",
          display_name: "Renamed Work",
          enabled: true,
          kind: "api_key",
          isolation_mode: "credential_only",
          router: true,
          overlay: false,
          binary_path: "/opt/bin/claude",
          home_path: "/tmp/custom-home",
          shadow_home_path: "/tmp/custom-shadow",
          env: { ONLY_THIS: "1" },
          prepend_args: [],
        },
      });
    });

    test("falls back to saved record if store.get returns null after upsert", () => {
      const { store } = makeMockStore({ skipStoreAfterUpsert: true });
      const res = handleProfileRpc(
        "profile.upsert",
        { agent: "claude", name: "ephemeral", kind: "api_key" },
        store,
      );
      expect(res).toEqual({
        profile: {
          agent: "claude",
          name: "ephemeral",
          enabled: true,
          kind: "api_key",
          router: false,
          env: {},
          prepend_args: [],
        },
      });
    });

    test("validates invalid upsert parameters", () => {
      const { store } = makeMockStore();

      expect(() => handleProfileRpc("profile.upsert", null, store)).toThrow(/JSON object/);
      expect(() => handleProfileRpc("profile.upsert", { name: "x" }, store)).toThrow(
        /non-empty string "agent"/,
      );
      expect(() => handleProfileRpc("profile.upsert", { agent: "claude" }, store)).toThrow(
        /non-empty string "name"/,
      );
      expect(() =>
        handleProfileRpc("profile.upsert", { agent: "claude", name: "x", kind: "oauth" }, store),
      ).toThrow(/invalid "kind"/);
      expect(() =>
        handleProfileRpc(
          "profile.upsert",
          { agent: "claude", name: "x", isolation_mode: "shared" },
          store,
        ),
      ).toThrow(/invalid "isolation_mode"/);
      expect(() =>
        handleProfileRpc("profile.upsert", { agent: "claude", name: "x", enabled: "true" }, store),
      ).toThrow(/"enabled" must be a boolean/);
      expect(() =>
        handleProfileRpc("profile.upsert", { agent: "claude", name: "x", router: 1 }, store),
      ).toThrow(/"router" must be a boolean/);
      expect(() =>
        handleProfileRpc("profile.upsert", { agent: "claude", name: "x", overlay: "yes" }, store),
      ).toThrow(/"overlay" must be a boolean/);
      expect(() =>
        handleProfileRpc(
          "profile.upsert",
          { agent: "claude", name: "x", display_name: 123 },
          store,
        ),
      ).toThrow(/"display_name" must be a string/);
      expect(() =>
        handleProfileRpc(
          "profile.upsert",
          { agent: "claude", name: "x", env: ["FOO=bar"] },
          store,
        ),
      ).toThrow(/"env" must be an object/);
      expect(() =>
        handleProfileRpc(
          "profile.upsert",
          { agent: "claude", name: "x", env: { PORT: 4000 } },
          store,
        ),
      ).toThrow(/"env\.PORT" must be a string/);
      expect(() =>
        handleProfileRpc(
          "profile.upsert",
          { agent: "claude", name: "x", env: { EMPTY: null } },
          store,
        ),
      ).toThrow(/"env\.EMPTY" must be a string/);
      expect(() =>
        handleProfileRpc(
          "profile.upsert",
          { agent: "claude", name: "x", prepend_args: "--model" },
          store,
        ),
      ).toThrow(/"prepend_args" must be an array/);
      expect(() =>
        handleProfileRpc(
          "profile.upsert",
          { agent: "claude", name: "x", prepend_args: ["--ok", 42] },
          store,
        ),
      ).toThrow(/"prepend_args\[1\]" must be a string/);
    });
  });

  describe("profile.remove", () => {
    test("removes profile, forwards purge_home, and normalizes agent alias", () => {
      const { store, calls } = makeMockStore({
        initial: [
          {
            agent: "claude",
            name: "work",
            enabled: true,
            router: false,
            env: {},
            prependArgs: [],
          },
          {
            agent: "codex",
            name: "temp",
            enabled: true,
            router: false,
            env: {},
            prependArgs: [],
          },
        ],
      });

      const res1 = handleProfileRpc(
        "profile.remove",
        { agent: "cc", name: "work" },
        store,
        { normalizeAgent },
      );
      expect(res1).toEqual({ removed: true });
      expect(calls.removeArgs[0]).toEqual(["claude", "work", undefined]);

      const res2 = handleProfileRpc(
        "profile.remove",
        { agent: "cx", name: "temp", purge_home: true },
        store,
        { normalizeAgent },
      );
      expect(res2).toEqual({ removed: true });
      expect(calls.removeArgs[1]).toEqual(["codex", "temp", { purgeHome: true }]);

      const res3 = handleProfileRpc(
        "profile.remove",
        { agent: "claude", name: "work" },
        store,
      );
      expect(res3).toEqual({ removed: false });
    });

    test("validates profile.remove parameters", () => {
      const { store } = makeMockStore();
      expect(() => handleProfileRpc("profile.remove", {}, store)).toThrow(
        /non-empty string "agent"/,
      );
      expect(() =>
        handleProfileRpc("profile.remove", { agent: "claude", name: "   " }, store),
      ).toThrow(/non-empty string "name"/);
      expect(() =>
        handleProfileRpc(
          "profile.remove",
          { agent: "claude", name: "work", purge_home: "true" },
          store,
        ),
      ).toThrow(/"purge_home" must be a boolean/);
    });
  });

  describe("profile.doctor", () => {
    test("returns ok=true when no diagnostics or warnings only", () => {
      const emptyStore = makeMockStore({ diagnostics: [] });
      expect(handleProfileRpc("profile.doctor", undefined, emptyStore.store)).toEqual({
        diagnostics: [],
        ok: true,
      });

      const warningsOnly: ProfileDiagnosticDto[] = [
        {
          agent: "claude",
          name: "work",
          path: "/home/user/.spaces/profiles/claude/work/profile.json",
          severity: "warning",
          code: "MISSING_BINARY",
          message: "Configured binary_path does not exist",
        },
      ];
      const warnStore = makeMockStore({ diagnostics: warningsOnly });
      expect(handleProfileRpc("profile.doctor", {}, warnStore.store)).toEqual({
        diagnostics: warningsOnly,
        ok: true,
      });
    });

    test("returns ok=false when at least one diagnostic has severity error and filters via normalized agent", () => {
      const diagnostics: ProfileDiagnosticDto[] = [
        {
          agent: "claude",
          name: "work",
          path: "/home/user/.spaces/profiles/claude/work/profile.json",
          severity: "warning",
          code: "UNUSED_ENV",
          message: "Unused env override",
        },
        {
          agent: "claude",
          name: "broken",
          path: "/home/user/.spaces/profiles/claude/broken/profile.json",
          severity: "error",
          code: "INVALID_HOME",
          message: "home_path cannot point inside ~/.spaces shadow dir",
        },
        {
          agent: "codex",
          name: "ok",
          path: "/home/user/.spaces/profiles/codex/ok/profile.json",
          severity: "warning",
          code: "SHADOW_MISSING",
          message: "Shadow dir not initialized yet",
        },
      ];
      const { store, calls } = makeMockStore({ diagnostics });

      const allRes = handleProfileRpc(
        "profile.doctor",
        { agent: "cc" },
        store,
        { normalizeAgent },
      );
      expect(calls.validateOpts[0]).toEqual({ agent: "claude" });
      expect(allRes).toEqual({
        diagnostics: [diagnostics[0], diagnostics[1]],
        ok: false,
      });

      const workOnlyRes = handleProfileRpc(
        "profile.doctor",
        { agent: "cc", name: "work" },
        store,
        { normalizeAgent },
      );
      expect(calls.validateOpts[1]).toEqual({ agent: "claude", name: "work" });
      expect(workOnlyRes).toEqual({
        diagnostics: [diagnostics[0]],
        ok: true,
      });
    });

    test("validates profile.doctor params", () => {
      const { store } = makeMockStore();
      expect(() => handleProfileRpc("profile.doctor", 42, store)).toThrow(/JSON object/);
      expect(() => handleProfileRpc("profile.doctor", { agent: "" }, store)).toThrow(
        /non-empty string "agent"/,
      );
      expect(() => handleProfileRpc("profile.doctor", { name: "" }, store)).toThrow(
        /non-empty string "name"/,
      );
    });
  });
});
