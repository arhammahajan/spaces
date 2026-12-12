import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { RouterConfig } from "../../profiles";

export interface RouterModelEffortMetadata {
  supported?: { kind?: string | null; value?: boolean | null } | null;
  default?: { kind?: string | null; value?: string | null } | null;
  values?: { kind?: string | null; value?: string[] | null } | null;
}

export interface RouterModelEntry {
  id?: string | null;
  display_name?: string | null;
  name?: string | null;
  metadata?: {
    router?: {
      protocols?: {
        native?: { anthropic?: { value?: boolean | null } | null } | null;
        translated?: { anthropic?: { value?: boolean | null } | null } | null;
      } | null;
      limits?: {
        context_window?: { value?: number | null } | null;
      } | null;
      reasoning?: {
        effort?: RouterModelEffortMetadata | null;
      } | null;
    } | null;
  } | null;
}

export interface ClaudeModelPickerOption {
  model: string;
  label: string;
  description: string;
}

export interface ClaudeModelSetting {
  effortLevel?: string;
  maxEffortLevel?: string;
}

export interface ClaudeRouterSettings {
  env: Record<string, string>;
  modelPicker: {
    options: ClaudeModelPickerOption[];
    replaceBuiltInOptions: true;
  };
  modelSettings?: Record<string, ClaudeModelSetting>;
}

const DEFAULT_FETCH_TIMEOUT_MS = 2000;

export function claudeRouterSettingsPath(spacesDir: string): string {
  return path.join(spacesDir, "claude", "router-settings.json");
}

function isAnthropicCompatible(entry: RouterModelEntry): boolean {
  const protocols = entry.metadata?.router?.protocols;
  if (!protocols) {
    return true;
  }
  return (
    protocols.native?.anthropic?.value === true ||
    protocols.translated?.anthropic?.value === true
  );
}

function formatModelLabel(entry: RouterModelEntry, id: string): string {
  const explicit = (entry.display_name ?? entry.name ?? "").trim();
  if (explicit) {
    return explicit;
  }
  const slashIdx = id.indexOf("/");
  if (slashIdx > 0 && slashIdx < id.length - 1) {
    return `${id.slice(slashIdx + 1)} (${id.slice(0, slashIdx)})`;
  }
  return id;
}

function formatModelDescription(
  contextWindow: number | null | undefined,
  effortValues: string[],
): string {
  const parts = ["Model Router"];
  if (typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0) {
    parts.push(`${contextWindow.toLocaleString("en-US")} context`);
  }
  if (effortValues.length > 0) {
    parts.push(`effort: ${effortValues.join(", ")}`);
  }
  return parts.join(" · ");
}

function resolveEffortConfig(
  id: string,
  effort: RouterModelEffortMetadata | null | undefined,
): { capability?: string; setting?: ClaudeModelSetting } {
  if (!effort) {
    return {};
  }
  const supportedVal = effort.supported?.value;
  const rawValues = Array.isArray(effort.values?.value)
    ? effort.values.value.map((v) => String(v).trim()).filter(Boolean)
    : [];
  const nonNoneValues = rawValues.filter((v) => v !== "none");

  if (supportedVal === false) {
    return {
      capability: `${id}=-effort,-xhigh_effort,-max_effort`,
    };
  }

  if (supportedVal !== true && nonNoneValues.length === 0) {
    return {};
  }

  const hasXhigh = rawValues.includes("xhigh");
  const hasMax = rawValues.includes("max");
  const capability = `${id}=effort,${hasXhigh ? "xhigh_effort" : "-xhigh_effort"},${hasMax ? "max_effort" : "-max_effort"}`;

  let maxEffortLevel: string | undefined;
  if (hasMax) {
    maxEffortLevel = "max";
  } else if (hasXhigh) {
    maxEffortLevel = "xhigh";
  } else if (rawValues.includes("high")) {
    maxEffortLevel = "high";
  } else if (nonNoneValues.length > 0) {
    maxEffortLevel = nonNoneValues[nonNoneValues.length - 1];
  }

  const defaultEffort = effort.default?.value?.trim();
  const effortLevel =
    defaultEffort && defaultEffort !== "none" ? defaultEffort : undefined;

  const setting: ClaudeModelSetting = {
    ...(effortLevel ? { effortLevel } : {}),
    ...(maxEffortLevel ? { maxEffortLevel } : {}),
  };

  return {
    capability,
    ...(Object.keys(setting).length > 0 ? { setting } : {}),
  };
}

/**
 * Converts a Model Router `/v1/models` `data` array into Claude Code settings
 * JSON (`env`, `modelPicker`, and optional `modelSettings`).
 */
export function buildClaudeRouterSettings(
  models: readonly RouterModelEntry[],
): ClaudeRouterSettings {
  const options: ClaudeModelPickerOption[] = [];
  const capabilities: string[] = [];
  const modelSettings: Record<string, ClaudeModelSetting> = {};

  for (const entry of models) {
    const id = entry?.id?.trim() ?? "";
    if (!id || !isAnthropicCompatible(entry)) {
      continue;
    }

    const effort = entry.metadata?.router?.reasoning?.effort;
    const rawEffortValues = Array.isArray(effort?.values?.value)
      ? effort.values.value.map((v) => String(v).trim()).filter(Boolean)
      : [];
    const contextWindow = entry.metadata?.router?.limits?.context_window?.value;

    options.push({
      model: id,
      label: formatModelLabel(entry, id),
      description: formatModelDescription(contextWindow, rawEffortValues),
    });

    const resolvedEffort = resolveEffortConfig(id, effort);
    if (resolvedEffort.capability) {
      capabilities.push(resolvedEffort.capability);
    }
    if (resolvedEffort.setting) {
      modelSettings[id] = resolvedEffort.setting;
    }
  }

  const env: Record<string, string> = {
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
    ANTHROPIC_API_KEY: "",
    ...(capabilities.length > 0
      ? { CLAUDE_CODE_MODEL_CAPABILITIES: capabilities.join(";") }
      : {}),
  };

  return {
    env,
    modelPicker: {
      options,
      replaceBuiltInOptions: true,
    },
    ...(Object.keys(modelSettings).length > 0 ? { modelSettings } : {}),
  };
}

export type RouterFetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/**
 * Queries the Model Router's `/v1/models` endpoint and caches the generated
 * Claude `--settings` file under `<spacesDir>/claude/router-settings.json`.
 * Falls back to any existing cached file on network/parse failure.
 */
export async function refreshClaudeRouterSettings(
  router: RouterConfig,
  spacesDir: string,
  opts?: { fetchFn?: RouterFetchFn; timeoutMs?: number },
): Promise<string | null> {
  const targetPath = claudeRouterSettingsPath(spacesDir);
  const cachedPath = existsSync(targetPath) ? targetPath : null;
  const baseUrl = router.url.trim().replace(/\/+$/, "");
  if (!baseUrl) {
    return cachedPath;
  }

  const fetchFn = opts?.fetchFn ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let tmpPath: string | null = null;
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    const apiKey = router.apiKey.trim();
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const res = await fetchFn(`${baseUrl}/v1/models`, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      return cachedPath;
    }

    const body = (await res.json()) as { data?: unknown } | null;
    if (!body || !Array.isArray(body.data)) {
      return cachedPath;
    }

    const settings = buildClaudeRouterSettings(body.data as RouterModelEntry[]);
    if (settings.modelPicker.options.length === 0) {
      return cachedPath;
    }

    const dir = path.dirname(targetPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmpPath, `${JSON.stringify(settings, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmpPath, targetPath);
    tmpPath = null;
    return targetPath;
  } catch {
    if (tmpPath) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure.
      }
    }
    return cachedPath;
  } finally {
    clearTimeout(timer);
  }
}
