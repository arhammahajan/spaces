import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import * as path from "node:path";
import { expandHomePath } from "./profiles";

export interface SharedConfigLink {
  /** Destination path relative to `<shadowHome>`. */
  shadowRel: string;
  /** Preferred path relative to `<realHome>` (typically stowed from `~/dev/dots`). */
  homeRel?: string;
  /** Fallback path relative to the dotfiles root (e.g. `~/dev/dots`). */
  dotfilesRel?: string;
  /** When true, target must be a directory (e.g. shared skills). */
  dirOnly?: boolean;
  /** Base links (such as lifecycle hooks) stay active even when `overlay: false`. */
  base?: boolean;
}

const SHARED_SKILLS_DOTFILES_REL = path.join("agents", ".agents", "skills");

const AGENT_CONFIG_LINKS: Record<string, readonly SharedConfigLink[]> = {
  antigravity: [
    {
      shadowRel: path.join(".gemini", "config", "hooks.json"),
      homeRel: path.join(".gemini", "config", "hooks.json"),
      dotfilesRel: path.join("antigravity", ".gemini", "config", "hooks.json"),
      base: true,
    },
    {
      shadowRel: path.join(".gemini", "config", "mcp_config.json"),
      homeRel: path.join(".gemini", "config", "mcp_config.json"),
      dotfilesRel: path.join("antigravity", ".gemini", "config", "mcp_config.json"),
    },
    {
      shadowRel: path.join(".gemini", "config", "skills"),
      homeRel: path.join(".gemini", "config", "skills"),
      dotfilesRel: SHARED_SKILLS_DOTFILES_REL,
      dirOnly: true,
    },
    {
      shadowRel: path.join(".gemini", "skills"),
      homeRel: path.join(".gemini", "skills"),
      dotfilesRel: SHARED_SKILLS_DOTFILES_REL,
      dirOnly: true,
    },
    // Note: `.gemini/antigravity-cli/settings.json` is intentionally NOT linked
    // into dotfiles because `agy` mutates it at runtime (model selection and
    // trustedWorkspaces) and router vs Google-auth profiles require distinct settings.
  ],
  claude: [
    {
      shadowRel: "settings.json",
      homeRel: path.join(".claude", "settings.json"),
      dotfilesRel: path.join("claude", ".claude", "settings.json"),
      base: true,
    },
    {
      shadowRel: "skills",
      homeRel: path.join(".claude", "skills"),
      dotfilesRel: SHARED_SKILLS_DOTFILES_REL,
      dirOnly: true,
    },
  ],
  codex: [
    {
      shadowRel: "hooks.json",
      homeRel: path.join(".codex", "hooks.json"),
      dotfilesRel: path.join("codex", ".codex", "hooks.json"),
      base: true,
    },
    {
      shadowRel: "config.toml",
      homeRel: path.join(".codex", "config.toml"),
      dotfilesRel: path.join("codex", ".codex", "config.toml"),
    },
    {
      shadowRel: path.join("skills", "shared"),
      homeRel: path.join(".codex", "skills", "shared"),
      dotfilesRel: SHARED_SKILLS_DOTFILES_REL,
      dirOnly: true,
    },
  ],
  gemini: [
    {
      shadowRel: path.join(".gemini", "settings.json"),
      homeRel: path.join(".gemini", "settings.json"),
      dotfilesRel: path.join("gemini", ".gemini", "settings.json"),
      base: true,
    },
    {
      shadowRel: path.join(".gemini", "skills"),
      homeRel: path.join(".gemini", "skills"),
      dotfilesRel: SHARED_SKILLS_DOTFILES_REL,
      dirOnly: true,
    },
  ],
  grok: [
    {
      shadowRel: path.join("hooks", "zellij.json"),
      homeRel: path.join(".grok", "hooks", "zellij.json"),
      dotfilesRel: path.join("grok", ".grok", "hooks", "zellij.json"),
      base: true,
    },
    {
      shadowRel: "config.toml",
      homeRel: path.join(".grok", "config.toml"),
      dotfilesRel: path.join("grok", ".grok", "config.toml"),
    },
  ],
  copilot: [
    {
      shadowRel: path.join("hooks", "zellij.json"),
      homeRel: path.join(".copilot", "hooks", "zellij.json"),
      dotfilesRel: path.join("copilot", ".copilot", "hooks", "zellij.json"),
      base: true,
    },
    {
      shadowRel: "settings.json",
      homeRel: path.join(".copilot", "settings.json"),
      dotfilesRel: path.join("copilot", ".copilot", "settings.json"),
    },
    {
      shadowRel: "mcp-config.json",
      homeRel: path.join(".copilot", "mcp-config.json"),
      dotfilesRel: path.join("copilot", ".copilot", "mcp-config.json"),
    },
  ],
  cline: [
    {
      shadowRel: path.join("settings", "cline_mcp_settings.json"),
      homeRel: path.join(".cline", "data", "settings", "cline_mcp_settings.json"),
      dotfilesRel: path.join("cline", ".cline", "data", "settings", "cline_mcp_settings.json"),
    },
  ],
  deepseek: [
    {
      shadowRel: "cordis.patch.yml",
      homeRel: path.join(".dsh", "cordis.patch.yml"),
      dotfilesRel: path.join("deepseek", ".dsh", "cordis.patch.yml"),
    },
  ],
  fx: [
    {
      shadowRel: "settings.json",
      homeRel: path.join(".fx", "settings.json"),
      dotfilesRel: path.join("fx", ".fx", "settings.json"),
    },
    {
      shadowRel: "mcp.json",
      homeRel: path.join(".fx", "mcp.json"),
      dotfilesRel: path.join("fx", ".fx", "mcp.json"),
    },
    {
      shadowRel: "skills",
      homeRel: path.join(".fx", "skills"),
      dotfilesRel: SHARED_SKILLS_DOTFILES_REL,
      dirOnly: true,
    },
  ],
  kimi: [
    {
      shadowRel: "config.toml",
      homeRel: path.join(".kimi-code", "config.toml"),
      dotfilesRel: path.join("kimi-code", ".kimi-code", "config.toml"),
      base: true,
    },
    {
      shadowRel: "mcp.json",
      homeRel: path.join(".kimi-code", "mcp.json"),
      dotfilesRel: path.join("kimi-code", ".kimi-code", "mcp.json"),
    },
    {
      shadowRel: "skills",
      homeRel: path.join(".kimi-code", "skills"),
      dotfilesRel: SHARED_SKILLS_DOTFILES_REL,
      dirOnly: true,
    },
  ],
  "kimi-cli": [
    {
      shadowRel: "config.toml",
      homeRel: path.join(".kimi", "config.toml"),
      dotfilesRel: path.join("kimi-cli", ".kimi", "config.toml"),
    },
    {
      shadowRel: "mcp.json",
      homeRel: path.join(".kimi", "mcp.json"),
      dotfilesRel: path.join("kimi-cli", ".kimi", "mcp.json"),
    },
    {
      shadowRel: "skills",
      homeRel: path.join(".kimi", "skills"),
      dotfilesRel: SHARED_SKILLS_DOTFILES_REL,
      dirOnly: true,
    },
  ],
  mcode: [
    {
      shadowRel: "config.yaml",
      homeRel: path.join(".minimax", "config.yaml"),
      dotfilesRel: path.join("mcode", ".minimax", "config.yaml"),
    },
    {
      shadowRel: "mcp.json",
      homeRel: path.join(".minimax", "mcp.json"),
      dotfilesRel: path.join("mcode", ".minimax", "mcp.json"),
    },
    {
      shadowRel: "skills",
      homeRel: path.join(".minimax", "skills"),
      dotfilesRel: SHARED_SKILLS_DOTFILES_REL,
      dirOnly: true,
    },
  ],
  pi: [
    {
      shadowRel: "settings.json",
      homeRel: path.join(".pi", "agent", "settings.json"),
      dotfilesRel: path.join("pi", ".pi", "agent", "settings.json"),
    },
    {
      shadowRel: "mcp.json",
      homeRel: path.join(".pi", "agent", "mcp.json"),
      dotfilesRel: path.join("pi", ".pi", "agent", "mcp.json"),
    },
    {
      shadowRel: path.join("extensions", "router.ts"),
      homeRel: path.join(".pi", "agent", "extensions", "router.ts"),
    },
  ],
  qwen: [
    {
      shadowRel: "settings.json",
      homeRel: path.join(".qwen", "settings.json"),
      dotfilesRel: path.join("qwen", ".qwen", "settings.json"),
      base: true,
    },
  ],
  vibe: [
    {
      shadowRel: "config.toml",
      homeRel: path.join(".vibe", "config.toml"),
      dotfilesRel: path.join("vibe", ".vibe", "config.toml"),
    },
  ],
};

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
}

function resolveDotfilesRoots(
  realHome: string,
  env: Record<string, string | undefined>,
): string[] {
  const roots: string[] = [];
  const add = (raw?: string) => {
    const trimmed = (raw ?? "").trim();
    if (!trimmed) return;
    const expanded = path.resolve(expandHomePath(trimmed, realHome));
    if (!roots.includes(expanded)) {
      roots.push(expanded);
    }
  };
  add(env.DOTFILES_DIR);
  add(env.HARNESS_DOTFILES);
  if (realHome) {
    add(path.join(realHome, "dev", "dots"));
    add(path.join(realHome, "dots"));
    add(path.join(realHome, ".dotfiles"));
  }
  return roots;
}

function resolveSharedTarget(
  link: SharedConfigLink,
  realHome: string,
  dotfilesRoots: readonly string[],
  destPath: string,
): { target: string; isDir: boolean } | null {
  const candidates: string[] = [];
  if (link.homeRel && realHome) {
    candidates.push(path.join(realHome, link.homeRel));
  }
  if (link.dotfilesRel) {
    for (const root of dotfilesRoots) {
      candidates.push(path.join(root, link.dotfilesRel));
    }
  }

  const resolvedDest = path.resolve(destPath);
  for (const cand of candidates) {
    if (!existsSync(cand)) {
      continue;
    }
    let st;
    try {
      st = statSync(cand);
    } catch {
      continue;
    }
    if (link.dirOnly && !st.isDirectory()) {
      continue;
    }
    if (!link.dirOnly && st.isDirectory()) {
      continue;
    }
    let target = path.resolve(cand);
    try {
      target = realpathSync(cand);
    } catch {
      // Fall back to path.resolve(cand) if realpath fails.
    }
    if (target === resolvedDest) {
      continue;
    }
    return { target, isDir: st.isDirectory() };
  }
  return null;
}

function isEmptyDir(dirPath: string): boolean {
  try {
    return readdirSync(dirPath).length === 0;
  } catch {
    return false;
  }
}

/**
 * Symlinks shared static config files (settings, hooks, MCP configs, and skills)
 * from the user's real home / dotfiles checkout into an isolated profile shadow
 * home under `~/.spaces/profiles/`, while keeping all runtime data, caches,
 * sessions, and credentials private inside `shadowHome`.
 *
 * Existing non-empty per-profile files or directories are never clobbered.
 */
export function materializeShadowConfigOverlay(opts: MaterializeOverlayOptions): string[] {
  const agent = opts.agent.trim().toLowerCase();
  const shadowHome = opts.shadowHome.trim();
  const realHome = opts.realHome.trim();
  if (!agent || !shadowHome || !realHome) {
    return [];
  }

  const links = AGENT_CONFIG_LINKS[agent];
  if (!links || links.length === 0) {
    return [];
  }

  const env = opts.env ?? process.env;
  const includeAll = opts.overlay !== false;
  const dotfilesRoots = resolveDotfilesRoots(realHome, env);
  const linked: string[] = [];

  for (const link of links) {
    if (!includeAll && !link.base) {
      continue;
    }
    const dest = path.join(shadowHome, link.shadowRel);
    const resolved = resolveSharedTarget(link, realHome, dotfilesRoots, dest);
    if (!resolved) {
      continue;
    }

    mkdirSync(path.dirname(dest), { recursive: true });

    let existingStat;
    try {
      existingStat = lstatSync(dest);
    } catch {
      existingStat = null;
    }

    if (existingStat) {
      if (existingStat.isSymbolicLink()) {
        try {
          const rawLink = readlinkSync(dest);
          const curTarget = path.isAbsolute(rawLink)
            ? path.resolve(rawLink)
            : path.resolve(path.dirname(dest), rawLink);
          if (curTarget === resolved.target) {
            linked.push(dest);
            continue;
          }
        } catch {
          // Replace unreadable symlink below.
        }
        unlinkSync(dest);
      } else if (resolved.isDir && existingStat.isDirectory() && isEmptyDir(dest)) {
        rmdirSync(dest);
      } else if (!resolved.isDir && existingStat.isFile() && existingStat.size === 0) {
        unlinkSync(dest);
      } else {
        // Preserve non-empty per-profile config rather than overwriting it.
        continue;
      }
    }

    symlinkSync(resolved.target, dest);
    linked.push(dest);
  }

  return linked;
}
