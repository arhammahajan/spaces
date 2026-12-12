export type ProfileKindWire = "subscription" | "api_key" | "router" | "custom";
export type ProfileIsolationModeWire = "isolated" | "auth_overlay" | "credential_only";

export interface ProfileDto {
  agent: string;
  name: string;
  display_name?: string;
  enabled: boolean;
  kind?: ProfileKindWire;
  isolation_mode?: ProfileIsolationModeWire;
  router: boolean;
  overlay?: boolean;
  binary_path?: string;
  home_path?: string;
  shadow_home_path?: string;
  env: Record<string, string>;
  prepend_args: string[];
}

export interface ProfileDiagnosticDto {
  agent: string;
  name: string;
  path: string;
  severity: "error" | "warning";
  code: string;
  message: string;
}

export interface ProfileRecordLike {
  agent: string;
  name: string;
  displayName?: string;
  enabled: boolean;
  kind?: ProfileKindWire;
  isolationMode?: ProfileIsolationModeWire;
  binaryPath?: string;
  homePath?: string;
  shadowHomePath?: string;
  env: Record<string, string>;
  prependArgs: string[];
  router: boolean;
  overlay?: boolean;
}

export interface ProfileStoreRpcAdapter {
  list(opts?: {
    agent?: string;
    includeDisabled?: boolean;
    includeDefault?: boolean;
    includeImplicitDirs?: boolean;
  }): ProfileRecordLike[];
  get(agent: string, name: string): ProfileRecordLike | null;
  upsert(profile: ProfileRecordLike): void;
  remove(agent: string, name: string, opts?: { purgeHome?: boolean }): boolean;
  validate(opts?: { agent?: string; name?: string }): ProfileDiagnosticDto[];
}

export const PROFILE_RPC_METHODS = [
  "profile.list",
  "profile.get",
  "profile.upsert",
  "profile.remove",
  "profile.doctor",
] as const;

export type ProfileRpcMethod = (typeof PROFILE_RPC_METHODS)[number];

export interface ProfileListParams {
  agent?: string;
  include_disabled?: boolean;
  include_default?: boolean;
  include_implicit_dirs?: boolean;
}

export interface ProfileListResult {
  profiles: ProfileDto[];
}

export interface ProfileGetParams {
  agent: string;
  name: string;
}

export interface ProfileGetResult {
  profile: ProfileDto | null;
}

export interface ProfileUpsertParams {
  agent: string;
  name: string;
  display_name?: string;
  enabled?: boolean;
  kind?: ProfileKindWire;
  isolation_mode?: ProfileIsolationModeWire;
  router?: boolean;
  overlay?: boolean;
  binary_path?: string;
  home_path?: string;
  shadow_home_path?: string;
  env?: Record<string, string>;
  prepend_args?: string[];
}

export interface ProfileUpsertResult {
  profile: ProfileDto;
}

export interface ProfileRemoveParams {
  agent: string;
  name: string;
  purge_home?: boolean;
}

export interface ProfileRemoveResult {
  removed: boolean;
}

export interface ProfileDoctorParams {
  agent?: string;
  name?: string;
}

export interface ProfileDoctorResult {
  diagnostics: ProfileDiagnosticDto[];
  ok: boolean;
}

export interface HandleProfileRpcOptions {
  normalizeAgent?: (agent: string) => string;
}

const VALID_PROFILE_KINDS: ReadonlySet<string> = new Set<ProfileKindWire>([
  "subscription",
  "api_key",
  "router",
  "custom",
]);

const VALID_ISOLATION_MODES: ReadonlySet<string> = new Set<ProfileIsolationModeWire>([
  "isolated",
  "auth_overlay",
  "credential_only",
]);

export function isProfileRpcMethod(method: string): method is ProfileRpcMethod {
  return (PROFILE_RPC_METHODS as readonly string[]).includes(method);
}

/**
 * Converts a camelCase profile store record into the snake_case wire DTO.
 */
export function toProfileDto(record: ProfileRecordLike): ProfileDto {
  const dto: ProfileDto = {
    agent: record.agent,
    name: record.name,
    enabled: record.enabled,
    router: record.router,
    env: { ...record.env },
    prepend_args: [...record.prependArgs],
  };
  if (record.displayName !== undefined) dto.display_name = record.displayName;
  if (record.kind !== undefined) dto.kind = record.kind;
  if (record.isolationMode !== undefined) dto.isolation_mode = record.isolationMode;
  if (record.overlay !== undefined) dto.overlay = record.overlay;
  if (record.binaryPath !== undefined) dto.binary_path = record.binaryPath;
  if (record.homePath !== undefined) dto.home_path = record.homePath;
  if (record.shadowHomePath !== undefined) dto.shadow_home_path = record.shadowHomePath;
  return dto;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireParamsObject(params: unknown, method: string): Record<string, unknown> {
  if (!isPlainObject(params)) {
    throw new Error(`${method} params must be a JSON object`);
  }
  return params;
}

function optionalParamsObject(params: unknown, method: string): Record<string, unknown> {
  if (params === undefined || params === null) {
    return {};
  }
  return requireParamsObject(params, method);
}

function requireNonEmptyString(value: unknown, field: string, method: string): string {
  if (typeof value !== "string") {
    throw new Error(`${method} requires a non-empty string "${field}"`);
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new Error(`${method} requires a non-empty string "${field}"`);
  }
  return trimmed;
}

function requireAgent(
  value: unknown,
  method: string,
  normalizeAgent?: (agent: string) => string,
): string {
  const raw = requireNonEmptyString(value, "agent", method);
  const normalized = normalizeAgent ? normalizeAgent(raw).trim() : raw;
  if (normalized === "") {
    throw new Error(`${method} requires a non-empty string "agent"`);
  }
  return normalized;
}

function optionalNonEmptyString(
  value: unknown,
  field: string,
  method: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return requireNonEmptyString(value, field, method);
}

function optionalStringField(
  value: unknown,
  field: string,
  method: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error(`${method} "${field}" must be a string`);
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function optionalBoolean(
  value: unknown,
  field: string,
  method: string,
): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new Error(`${method} "${field}" must be a boolean`);
  }
  return value;
}

function optionalProfileKind(value: unknown, method: string): ProfileKindWire | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || !VALID_PROFILE_KINDS.has(value)) {
    throw new Error(
      `${method} invalid "kind": ${String(value)}; expected one of subscription, api_key, router, custom`,
    );
  }
  return value as ProfileKindWire;
}

function optionalIsolationMode(
  value: unknown,
  method: string,
): ProfileIsolationModeWire | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || !VALID_ISOLATION_MODES.has(value)) {
    throw new Error(
      `${method} invalid "isolation_mode": ${String(value)}; expected one of isolated, auth_overlay, credential_only`,
    );
  }
  return value as ProfileIsolationModeWire;
}

function parseEnvMap(value: unknown, method: string): Record<string, string> {
  if (value === undefined) {
    return {};
  }
  if (!isPlainObject(value)) {
    throw new Error(`${method} "env" must be an object mapping string keys to string values`);
  }
  const env: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      throw new Error(`${method} "env.${key}" must be a string`);
    }
    env[key] = entry;
  }
  return env;
}

function parseStringArray(value: unknown, field: string, method: string): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`${method} "${field}" must be an array of strings`);
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item !== "string") {
      throw new Error(`${method} "${field}[${i}]" must be a string`);
    }
    out.push(item);
  }
  return out;
}

/**
 * Dispatches a `profile.*` JSON-RPC method against a `ProfileStoreRpcAdapter`.
 */
export function handleProfileRpc(
  method: string,
  params: unknown,
  store: ProfileStoreRpcAdapter,
  opts?: HandleProfileRpcOptions,
): unknown {
  const normalizeAgent = opts?.normalizeAgent;

  switch (method) {
    case "profile.list": {
      const p = optionalParamsObject(params, method);
      const rawAgent = optionalNonEmptyString(p.agent, "agent", method);
      const agent = rawAgent !== undefined ? requireAgent(rawAgent, method, normalizeAgent) : undefined;
      const includeDisabled = optionalBoolean(p.include_disabled, "include_disabled", method);
      const includeDefault = optionalBoolean(p.include_default, "include_default", method);
      const includeImplicitDirs = optionalBoolean(
        p.include_implicit_dirs,
        "include_implicit_dirs",
        method,
      );

      const listOpts: NonNullable<Parameters<ProfileStoreRpcAdapter["list"]>[0]> = {};
      if (agent !== undefined) listOpts.agent = agent;
      if (includeDisabled !== undefined) listOpts.includeDisabled = includeDisabled;
      if (includeDefault !== undefined) listOpts.includeDefault = includeDefault;
      if (includeImplicitDirs !== undefined) listOpts.includeImplicitDirs = includeImplicitDirs;

      const records = store.list(Object.keys(listOpts).length > 0 ? listOpts : undefined);
      const result: ProfileListResult = {
        profiles: records.map(toProfileDto),
      };
      return result;
    }

    case "profile.get": {
      const p = requireParamsObject(params, method);
      const agent = requireAgent(p.agent, method, normalizeAgent);
      const name = requireNonEmptyString(p.name, "name", method);
      const found = store.get(agent, name);
      const result: ProfileGetResult = {
        profile: found ? toProfileDto(found) : null,
      };
      return result;
    }

    case "profile.upsert": {
      const p = requireParamsObject(params, method);
      const agent = requireAgent(p.agent, method, normalizeAgent);
      const name = requireNonEmptyString(p.name, "name", method);
      const existing = store.get(agent, name);

      const kind =
        p.kind !== undefined ? optionalProfileKind(p.kind, method) : existing?.kind;
      const isolationMode =
        p.isolation_mode !== undefined
          ? optionalIsolationMode(p.isolation_mode, method)
          : existing?.isolationMode;
      const enabled =
        optionalBoolean(p.enabled, "enabled", method) ?? existing?.enabled ?? true;
      const explicitRouter = optionalBoolean(p.router, "router", method);
      const overlay =
        p.overlay !== undefined
          ? optionalBoolean(p.overlay, "overlay", method)
          : existing?.overlay;
      const displayName =
        p.display_name !== undefined
          ? optionalStringField(p.display_name, "display_name", method)
          : existing?.displayName;
      const binaryPath =
        p.binary_path !== undefined
          ? optionalStringField(p.binary_path, "binary_path", method)
          : existing?.binaryPath;
      const homePath =
        p.home_path !== undefined
          ? optionalStringField(p.home_path, "home_path", method)
          : existing?.homePath;
      const shadowHomePath =
        p.shadow_home_path !== undefined
          ? optionalStringField(p.shadow_home_path, "shadow_home_path", method)
          : existing?.shadowHomePath;
      const env =
        p.env !== undefined
          ? parseEnvMap(p.env, method)
          : { ...(existing?.env ?? {}) };
      const prependArgs =
        p.prepend_args !== undefined
          ? parseStringArray(p.prepend_args, "prepend_args", method)
          : [...(existing?.prependArgs ?? [])];

      // New CLI-created profiles default router=false; updates preserve existing router unless specified.
      const router = explicitRouter ?? existing?.router ?? false;

      const saved: ProfileRecordLike = {
        agent,
        name,
        enabled,
        router,
        env,
        prependArgs,
      };
      if (displayName !== undefined) saved.displayName = displayName;
      if (kind !== undefined) saved.kind = kind;
      if (isolationMode !== undefined) saved.isolationMode = isolationMode;
      if (overlay !== undefined) saved.overlay = overlay;
      if (binaryPath !== undefined) saved.binaryPath = binaryPath;
      if (homePath !== undefined) saved.homePath = homePath;
      if (shadowHomePath !== undefined) saved.shadowHomePath = shadowHomePath;

      store.upsert(saved);
      const persisted = store.get(agent, name) ?? saved;
      const result: ProfileUpsertResult = {
        profile: toProfileDto(persisted),
      };
      return result;
    }

    case "profile.remove": {
      const p = requireParamsObject(params, method);
      const agent = requireAgent(p.agent, method, normalizeAgent);
      const name = requireNonEmptyString(p.name, "name", method);
      const purgeHome = optionalBoolean(p.purge_home, "purge_home", method);

      const removed = store.remove(
        agent,
        name,
        purgeHome !== undefined ? { purgeHome } : undefined,
      );
      const result: ProfileRemoveResult = { removed };
      return result;
    }

    case "profile.doctor": {
      const p = optionalParamsObject(params, method);
      const rawAgent = optionalNonEmptyString(p.agent, "agent", method);
      const agent = rawAgent !== undefined ? requireAgent(rawAgent, method, normalizeAgent) : undefined;
      const name = optionalNonEmptyString(p.name, "name", method);

      const validateOpts: NonNullable<Parameters<ProfileStoreRpcAdapter["validate"]>[0]> = {};
      if (agent !== undefined) validateOpts.agent = agent;
      if (name !== undefined) validateOpts.name = name;

      const diagnostics = store.validate(
        Object.keys(validateOpts).length > 0 ? validateOpts : undefined,
      );
      const ok = diagnostics.every((diag) => diag.severity !== "error");
      const result: ProfileDoctorResult = { diagnostics, ok };
      return result;
    }

    default:
      throw new Error(`Unsupported profile RPC method: ${method}`);
  }
}
