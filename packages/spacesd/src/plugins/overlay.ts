import {
  materializeProfileOverlay,
  type SharedConfigLink,
} from "./helpers/overlay";
import { createDefaultPluginRegistry } from "./providers/index";
import type { HarnessPluginRegistry } from "./registry";

export type { SharedConfigLink };

export interface MaterializeOverlayOptions {
  /** Canonical agent ID (e.g. `"antigravity"`, `"claude"`, `"codex"`). */
  agent: string;
  /** Isolated profile shadow home under `~/.spaces/profiles/...`. */
  shadowHome: string;
  /** User's real home directory (`$HOME`). */
  realHome: string;
  /** Process environment (used to honor `$DOTFILES_DIR` / `$HARNESS_DOTFILES`). */
  env?: Record<string, string | undefined>;
  /**
   * When false, only base links (such as lifecycle hooks) are materialized;
   * defaults to true.
   */
  overlay?: boolean;
  /** Optional plugin registry override (defaults to built-in plugin specs). */
  registry?: HarnessPluginRegistry;
}

let cachedDefaultRegistry: HarnessPluginRegistry | null = null;

function defaultRegistry(): HarnessPluginRegistry {
  if (!cachedDefaultRegistry) {
    cachedDefaultRegistry = createDefaultPluginRegistry();
  }
  return cachedDefaultRegistry;
}

/**
 * Backwards-compatible entry point that looks up `agent`'s plugin-owned
 * `spec.profileLayout` and delegates to `materializeProfileOverlay`.
 */
export function materializeShadowConfigOverlay(opts: MaterializeOverlayOptions): string[] {
  const agent = opts.agent.trim().toLowerCase();
  const shadowHome = opts.shadowHome.trim();
  const realHome = opts.realHome.trim();
  if (!agent || !shadowHome || !realHome) {
    return [];
  }

  const registry = opts.registry ?? defaultRegistry();
  const plugin = registry.get(agent);
  const links = plugin?.spec.profileLayout?.overlayLinks;
  if (!links || links.length === 0) {
    return [];
  }

  const result = materializeProfileOverlay({
    shadowHome,
    realHome,
    links,
    env: opts.env,
    overlay: opts.overlay,
    ...(plugin?.spec.profileLayout?.privateFiles
      ? { privateFiles: plugin.spec.profileLayout.privateFiles }
      : {}),
  });
  return result.linked;
}
