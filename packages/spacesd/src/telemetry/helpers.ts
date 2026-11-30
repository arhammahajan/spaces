import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import type {
  CachedFileUsage,
  QuotaQuery,
  UsageFileCache,
  UsageRecordInput,
} from "../plugins/types";

export const MAX_JSONL_LINE_BYTES = 16 * 1024 * 1024; // 16 MiB safety cap
export const USAGE_SINCE_GRACE_MS = 36 * 60 * 60 * 1000; // 36h
export const DEFAULT_LIMIT_HTTP_TIMEOUT_MS = 10_000;
export const MAX_LIMIT_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB
const FNV_GUARD_WINDOW_BYTES = 64;

/**
 * 64-bit FNV-1a hash returned as 16-char lowercase hex (matches Go `agent.FNV1a64`).
 */
export function fnv1a64Hex(bytes: Uint8Array): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= BigInt(bytes[i]!);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * Computes a stable SHA-256 fingerprint for cross-profile deduplication
 * without ever persisting raw bearer tokens or API keys.
 */
export function sha256Fingerprint(provider: string, secret: string): string {
  return createHash("sha256")
    .update(`${provider}\0${secret}`)
    .digest("hex");
}

/**
 * Strict profile env lookup: only falls back to host `process.env` when `q.isDefault === true`.
 */
export function resolveProfileEnv(q: QuotaQuery, key: string): string {
  const fromQuery = q.env?.[key]?.trim();
  if (fromQuery) {
    return fromQuery;
  }
  if (q.isDefault) {
    return (process.env[key] ?? "").trim();
  }
  return "";
}

/**
 * Strict profile home resolution: returns `q.homeDir` for named profiles,
 * falling back to `q.realHomeDir` only when `q.isDefault === true`.
 */
export function resolveProfileHome(q: QuotaQuery): string {
  if (q.homeDir.trim()) {
    return q.homeDir.trim();
  }
  return q.isDefault ? q.realHomeDir : "";
}

/**
 * Returns true iff `filePath` is a regular file and NOT a symlink (`lstatSync`).
 */
export function isSafeRegularFile(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

export interface SafeLimitFetchResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  bodyText: string;
}

/**
 * Performs a bounded, no-redirect HTTP fetch for quota/limit probes:
 * - `redirect: "manual"` prevents bearer-token leakage across redirects
 * - 10s timeout (combined with optional caller `AbortSignal`)
 * - 2 MiB response body cap
 */
export async function safeLimitFetch(
  url: string,
  init: RequestInit & {
    timeoutMs?: number;
    maxBytes?: number;
    fetchFn?: typeof fetch;
  } = {},
): Promise<SafeLimitFetchResponse> {
  const fetchImpl = init.fetchFn ?? fetch;
  const timeoutMs = init.timeoutMs ?? DEFAULT_LIMIT_HTTP_TIMEOUT_MS;
  const maxBytes = init.maxBytes ?? MAX_LIMIT_RESPONSE_BYTES;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`limit fetch timeout (${timeoutMs}ms)`)), timeoutMs);
  const callerSignal = init.signal;
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) {
      clearTimeout(timer);
      throw new Error("limit fetch aborted");
    }
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  try {
    const resp = await fetchImpl(url, {
      ...init,
      redirect: "manual",
      signal: controller.signal,
    });

    if (resp.status >= 300 && resp.status < 400) {
      throw new Error(`HTTP ${resp.status} redirect blocked for credential safety`);
    }

    const buf = new Uint8Array(await resp.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`limit response exceeded ${maxBytes} byte cap`);
    }

    return {
      status: resp.status,
      ok: resp.ok,
      headers: resp.headers,
      bodyText: new TextDecoder("utf-8").decode(buf),
    };
  } finally {
    clearTimeout(timer);
    if (callerSignal) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }
}

export interface IncrementalJsonlScanOptions<TState> {
  filePath: string;
  provider: string;
  sinceMs?: number;
  cache?: UsageFileCache;
  initialState: () => TState;
  parseLine: (
    line: string,
    state: TState,
    emit: (rec: UsageRecordInput) => void,
  ) => boolean | void;
}

/**
 * Incremental append-only JSONL scanner with:
 * - symlink rejection (`lstatSync`)
 * - `sinceMs - 36h` mtime skip
 * - `(size, mtimeNs)` fast cache hit
 * - 64-byte FNV-1a guard hash resume at `resumeOffset` with restored `stateJson`
 * - 16 MiB per-line cap; trailing unterminated line resets `resumeOffset = 0`
 */
export function scanJsonlFileIncremental<TState>(
  opts: IncrementalJsonlScanOptions<TState>,
): UsageRecordInput[] {
  let st;
  try {
    st = lstatSync(opts.filePath, { bigint: true });
  } catch {
    return [];
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return [];
  }

  const size = Number(st.size);
  const mtimeMs = Number(st.mtimeNs / 1_000_000n);
  const mtimeNs = st.mtimeNs.toString();

  if (opts.sinceMs && mtimeMs < opts.sinceMs - USAGE_SINCE_GRACE_MS) {
    return [];
  }

  const cached = opts.cache?.get(opts.filePath);
  if (cached && cached.size === size && cached.mtimeNs === mtimeNs) {
    return cached.records;
  }

  let fd: number | null = null;
  try {
    fd = openSync(opts.filePath, "r");

    let startOffset = 0;
    let state: TState = opts.initialState();
    let records: UsageRecordInput[] = [];

    if (cached && size > cached.size && cached.resumeOffset > 0 && cached.resumeOffset <= size) {
      const guardStart = Math.max(0, cached.resumeOffset - FNV_GUARD_WINDOW_BYTES);
      const guardLen = cached.resumeOffset - guardStart;
      const guardBuf = Buffer.allocUnsafe(guardLen);
      const readGuard = readSync(fd, guardBuf, 0, guardLen, guardStart);
      if (readGuard === guardLen && fnv1a64Hex(guardBuf) === cached.guardHash) {
        startOffset = cached.resumeOffset;
        records = cached.records.slice();
        if (cached.stateJson) {
          try {
            state = JSON.parse(cached.stateJson) as TState;
          } catch {
            startOffset = 0;
            records = [];
            state = opts.initialState();
          }
        }
      }
    }

    const toRead = size - startOffset;
    if (toRead <= 0) {
      return records;
    }

    const chunkBuf = Buffer.allocUnsafe(toRead);
    let totalRead = 0;
    while (totalRead < toRead) {
      const n = readSync(fd, chunkBuf, totalRead, toRead - totalRead, startOffset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }

    const slice = chunkBuf.subarray(0, totalRead);
    const endsWithNewline = totalRead > 0 && slice[totalRead - 1] === 0x0a;
    let lineStart = 0;
    let stoppedEarly = false;

    for (let i = 0; i < totalRead; i += 1) {
      if (slice[i] !== 0x0a) continue;
      const lineLen = i - lineStart;
      if (lineLen > 0 && lineLen <= MAX_JSONL_LINE_BYTES) {
        const line = slice.subarray(lineStart, i).toString("utf8").replace(/\r$/u, "");
        if (line.trim().length > 0) {
          const stop = opts.parseLine(line, state, (rec) => records.push(rec));
          if (stop === true) {
            stoppedEarly = true;
            break;
          }
        }
      }
      lineStart = i + 1;
    }

    // Parse trailing line if not newline-terminated (but force resumeOffset=0 so next append reparses cleanly).
    if (!stoppedEarly && !endsWithNewline && lineStart < totalRead) {
      const lineLen = totalRead - lineStart;
      if (lineLen > 0 && lineLen <= MAX_JSONL_LINE_BYTES) {
        const line = slice.subarray(lineStart, totalRead).toString("utf8").replace(/\r$/u, "");
        if (line.trim().length > 0) {
          opts.parseLine(line, state, (rec) => records.push(rec));
        }
      }
    }

    if (opts.cache) {
      let resumeOffset = endsWithNewline && !stoppedEarly ? startOffset + totalRead : 0;
      let guardHash = "";
      if (resumeOffset > 0) {
        const guardStart = Math.max(0, resumeOffset - FNV_GUARD_WINDOW_BYTES);
        const guardLen = resumeOffset - guardStart;
        const gBuf = Buffer.allocUnsafe(guardLen);
        const gRead = readSync(fd, gBuf, 0, guardLen, guardStart);
        if (gRead === guardLen) {
          guardHash = fnv1a64Hex(gBuf);
        } else {
          resumeOffset = 0;
        }
      }

      const entry: CachedFileUsage = {
        path: opts.filePath,
        provider: opts.provider,
        size,
        mtimeNs,
        resumeOffset,
        guardHash,
        stateJson: JSON.stringify(state),
        records,
      };
      opts.cache.put(entry);
    }

    return records;
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

const ANSI_ESC_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const CONTROL_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu;
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{8,}\b/gu,
  /\bsk-proj-[A-Za-z0-9_-]{8,}\b/gu,
  /\bsk-[A-Za-z0-9]{16,}\b/gu,
  /\bgh[pousr]_[A-Za-z0-9]{12,}\b/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\bxai-[A-Za-z0-9_-]{12,}\b/gu,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gu,
];

/**
 * Strips ANSI escapes, terminal control characters, and Unicode bidi overrides.
 */
export function sanitizeTerminalText(raw: string): string {
  return raw
    .replace(ANSI_ESC_RE, "")
    .replace(CONTROL_BIDI_RE, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Redacts common API key / bearer token prefixes from untrusted transcript snippets.
 */
export function redactSecrets(raw: string): string {
  let out = raw;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, "[REDACTED]");
  }
  return out;
}

export function sanitizeAndRedact(raw: string, maxLen = 200): string {
  const cleaned = redactSecrets(sanitizeTerminalText(raw));
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 1))}…`;
}
