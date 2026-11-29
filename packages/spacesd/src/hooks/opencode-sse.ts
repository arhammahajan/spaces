import type { HookEmitParams, TimestampMs } from "@spaces/types";
import {
  createLinuxProcFsReader,
  descendantTree,
  scanListeningPorts,
  scanProcessSnapshot,
  type ProcFsReader,
} from "../telemetry/proc";

export interface OpenCodeWatchTarget {
  session: string;
  paneId: string;
  paneNum: string;
  rootPid: number;
  cwd: string;
  profile: string;
  endpoint?: string;
}

export interface OpenCodeSseEventMapperOptions {
  cwd?: string;
  profile?: string;
  now?: () => TimestampMs;
}

interface ChildState {
  id: string;
  parentId: string;
  title: string;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function firstStr(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim() !== "") {
      return v.trim();
    }
  }
  return "";
}

function ocSessionId(props: Record<string, unknown>): string {
  const direct = firstStr(props, "sessionID", "sessionId", "session_id", "id");
  if (direct) {
    return direct;
  }
  const info = isRecord(props.info) ? props.info : isRecord(props.session) ? props.session : null;
  if (info) {
    return firstStr(info, "id", "sessionID", "sessionId", "session_id");
  }
  return "";
}

function ocExtractError(val: unknown): string {
  if (typeof val === "string") {
    return val.trim();
  }
  if (isRecord(val)) {
    const data = isRecord(val.data) ? val.data : null;
    return (
      firstStr(val, "message", "error", "reason", "name") ||
      (data ? firstStr(data, "message", "error", "reason") : "")
    );
  }
  return "";
}

/**
 * Stateful translator converting OpenCode v2 SSE event payloads into
 * `HookEmitParams` (with `source: "daemon_sse"`) for `HookIngestor`.
 */
export class OpenCodeSseMapper {
  private cwd: string;
  private readonly profile: string;
  private readonly now: () => TimestampMs;
  private rootSessionId = "";
  private readonly children = new Map<string, ChildState>();

  constructor(opts: OpenCodeSseEventMapperOptions = {}) {
    this.cwd = (opts.cwd ?? "").trim();
    this.profile = (opts.profile ?? "").trim();
    this.now = opts.now ?? (() => Date.now());
  }

  map(
    eventName: string,
    data: string,
    session: string,
    paneNum: string,
  ): HookEmitParams[] {
    const trimmed = data.trim();
    if (!trimmed) {
      return [];
    }
    let top: unknown;
    try {
      top = JSON.parse(trimmed);
    } catch {
      return [];
    }
    if (!isRecord(top)) {
      return [];
    }

    let evObj: Record<string, unknown> = top;
    let eventDir = firstStr(top, "directory", "cwd");
    if (isRecord(top.payload)) {
      if (firstStr(top, "type") === "" || firstStr(top.payload, "type") !== "") {
        evObj = top.payload;
      }
    }

    const eventType = firstStr(evObj, "type") || eventName.trim();
    if (!eventType || eventType === "server.connected" || eventType === "server.heartbeat") {
      return [];
    }

    const props = isRecord(evObj.properties) ? evObj.properties : evObj;
    if (!eventDir) {
      eventDir = firstStr(props, "directory", "cwd");
    }
    if (eventDir && !this.cwd) {
      this.cwd = eventDir;
    }
    const cwd = eventDir || this.cwd;
    const tsMs = this.now();

    const makeEmit = (
      event: string,
      payload: Record<string, unknown>,
      title?: string,
      sessionId?: string,
    ): HookEmitParams => ({
      agent: "opencode",
      event,
      session,
      pane: paneNum,
      ...(this.profile ? { profile: this.profile } : {}),
      ...(cwd ? { cwd } : {}),
      ...(title ? { title } : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
      ts_ms: tsMs,
      payload: {
        ...payload,
        source: "daemon_sse",
      },
    });

    const trackRoot = (sid: string): string => {
      if (sid && !this.children.has(sid)) {
        this.rootSessionId = sid;
      }
      return this.rootSessionId || sid;
    };

    switch (eventType) {
      case "session.created":
      case "session.updated": {
        const info = isRecord(props.info)
          ? props.info
          : isRecord(props.session)
            ? props.session
            : props;
        const sid = firstStr(info, "id", "sessionID", "sessionId", "session_id");
        const parentId = firstStr(info, "parentID", "parentId", "parent_id");
        const title = firstStr(info, "title", "name");
        if (parentId && sid) {
          this.children.set(sid, { id: sid, parentId, title });
          if (eventType === "session.created") {
            return [
              makeEmit(
                "SubagentStart",
                {
                  session_id: sid,
                  parent_session_id: parentId,
                  agent_id: sid,
                  description: title || "subagent",
                },
                undefined,
                this.rootSessionId || parentId,
              ),
            ];
          }
          return [];
        }
        if (sid) {
          trackRoot(sid);
        }
        // Only emit a lightweight session_start on session.created (not on every updated).
        if (eventType === "session.created" && sid) {
          return [makeEmit("SessionStart", { session_id: sid, ...(title ? { title } : {}) }, title || undefined, sid)];
        }
        return [];
      }

      case "session.deleted": {
        const sid = ocSessionId(props);
        const child = sid ? this.children.get(sid) : undefined;
        if (child) {
          this.children.delete(sid);
          return [
            makeEmit(
              "SubagentStop",
              {
                session_id: child.id,
                parent_session_id: child.parentId,
                agent_id: child.id,
                description: child.title || "subagent",
              },
              undefined,
              this.rootSessionId || child.parentId,
            ),
          ];
        }
        return [];
      }

      case "session.status": {
        const sid = ocSessionId(props);
        const stObj = isRecord(props.status) ? props.status : null;
        const statusType = (
          stObj
            ? firstStr(stObj, "type", "status", "state")
            : firstStr(props, "status", "state")
        ).toLowerCase();
        const msg = stObj
          ? firstStr(stObj, "message", "reason", "error")
          : firstStr(props, "message", "reason");

        if (statusType === "busy" || statusType === "running" || statusType === "retry" || statusType === "retrying") {
          return this.emitRunning(makeEmit, trackRoot, sid, msg || "working");
        }
        if (statusType === "idle" || statusType === "done" || statusType === "completed") {
          return this.emitDone(makeEmit, trackRoot, sid, "turn complete");
        }
        if (statusType === "error" || statusType === "failed") {
          return this.emitError(makeEmit, trackRoot, sid, msg || "session failed");
        }
        return [];
      }

      case "session.busy":
      case "session.execution.started": {
        const sid = ocSessionId(props);
        return this.emitRunning(makeEmit, trackRoot, sid, "working");
      }

      case "session.idle":
      case "session.execution.succeeded":
      case "session.execution.interrupted": {
        const sid = ocSessionId(props);
        const text = eventType === "session.execution.interrupted" ? "turn interrupted" : "turn complete";
        return this.emitDone(makeEmit, trackRoot, sid, text);
      }

      case "session.error":
      case "session.execution.failed": {
        const sid = ocSessionId(props);
        const errText = ocExtractError(props.error ?? props.message ?? props.reason) || "session failed";
        return this.emitError(makeEmit, trackRoot, sid, errText);
      }

      case "tool.execute.before": {
        const sid = ocSessionId(props);
        const toolName = firstStr(props, "tool", "tool_name", "toolName", "name");
        const child = sid ? this.children.get(sid) : undefined;
        if (child) {
          return [
            makeEmit(
              "PreToolUse",
              {
                session_id: child.id,
                parent_session_id: child.parentId,
                agent_id: child.id,
                tool_name: toolName,
                tool_input: props.input ?? props.args,
              },
              undefined,
              this.rootSessionId || child.parentId,
            ),
          ];
        }
        const root = trackRoot(sid);
        return [
          makeEmit(
            "PreToolUse",
            {
              session_id: root,
              tool_name: toolName,
              tool_input: props.input ?? props.args,
            },
            undefined,
            root || undefined,
          ),
        ];
      }

      case "tool.execute.after": {
        const sid = ocSessionId(props);
        const toolName = firstStr(props, "tool", "tool_name", "toolName", "name");
        const failed = firstStr(props, "status").toLowerCase() === "error";
        const child = sid ? this.children.get(sid) : undefined;
        if (child) {
          return [
            makeEmit(
              failed ? "PostToolUseFailure" : "PostToolUse",
              {
                session_id: child.id,
                parent_session_id: child.parentId,
                agent_id: child.id,
                tool_name: toolName,
                tool_input: props.input ?? props.args,
                tool_output: props.output ?? props.result,
                ...(failed ? { error: ocExtractError(props.error) } : {}),
              },
              undefined,
              this.rootSessionId || child.parentId,
            ),
          ];
        }
        const root = trackRoot(sid);
        return [
          makeEmit(
            failed ? "PostToolUseFailure" : "PostToolUse",
            {
              session_id: root,
              tool_name: toolName,
              tool_input: props.input ?? props.args,
              tool_output: props.output ?? props.result,
              ...(failed ? { error: ocExtractError(props.error) } : {}),
            },
            undefined,
            root || undefined,
          ),
        ];
      }

      case "permission.asked":
      case "permission.updated": {
        const sid = ocSessionId(props);
        const tool = firstStr(props, "permission", "type", "tool", "tool_name", "toolName");
        const title = firstStr(props, "title", "message");
        let pattern = firstStr(props, "pattern");
        if (!pattern && Array.isArray(props.patterns)) {
          pattern = props.patterns
            .filter((x): x is string => typeof x === "string" && x.trim() !== "")
            .join(", ");
        }
        if (!pattern && isRecord(props.metadata)) {
          pattern = firstStr(props.metadata, "command", "path", "filePath", "filepath", "pattern", "url");
        }
        const root = this.children.has(sid) ? this.rootSessionId || this.children.get(sid)!.parentId : trackRoot(sid);
        return [
          makeEmit(
            "PermissionRequest",
            {
              session_id: root,
              tool_name: tool || title,
              tool_input: pattern || title,
              message: title || pattern || "needs approval",
            },
            undefined,
            root || undefined,
          ),
        ];
      }

      case "permission.replied": {
        const sid = ocSessionId(props);
        const root = this.children.has(sid) ? this.rootSessionId || this.children.get(sid)!.parentId : trackRoot(sid);
        return [makeEmit("permission.replied", { session_id: root }, undefined, root || undefined)];
      }

      case "question.asked": {
        const sid = ocSessionId(props);
        let qText = firstStr(props, "question", "prompt", "text", "title", "message");
        if (!qText && Array.isArray(props.questions) && props.questions.length > 0) {
          const firstQ = props.questions[0];
          if (typeof firstQ === "string") {
            qText = firstQ.trim();
          } else if (isRecord(firstQ)) {
            qText = firstStr(firstQ, "question", "header", "text", "title");
          }
        }
        const root = this.children.has(sid) ? this.rootSessionId || this.children.get(sid)!.parentId : trackRoot(sid);
        return [
          makeEmit(
            "question.asked",
            {
              session_id: root,
              prompt: qText || "needs an answer",
            },
            undefined,
            root || undefined,
          ),
        ];
      }

      case "question.replied":
      case "question.rejected": {
        const sid = ocSessionId(props);
        const root = this.children.has(sid) ? this.rootSessionId || this.children.get(sid)!.parentId : trackRoot(sid);
        return [makeEmit(eventType, { session_id: root }, undefined, root || undefined)];
      }

      default:
        return [];
    }
  }

  private emitRunning(
    makeEmit: (
      event: string,
      payload: Record<string, unknown>,
      title?: string,
      sessionId?: string,
    ) => HookEmitParams,
    trackRoot: (sid: string) => string,
    sid: string,
    text: string,
  ): HookEmitParams[] {
    const child = sid ? this.children.get(sid) : undefined;
    if (child) {
      return [
        makeEmit(
          "SubagentStart",
          {
            session_id: child.id,
            parent_session_id: child.parentId,
            agent_id: child.id,
            description: child.title || text,
          },
          undefined,
          this.rootSessionId || child.parentId,
        ),
      ];
    }
    const root = trackRoot(sid);
    return [makeEmit("session.busy", { session_id: root, prompt: text }, undefined, root || undefined)];
  }

  private emitDone(
    makeEmit: (
      event: string,
      payload: Record<string, unknown>,
      title?: string,
      sessionId?: string,
    ) => HookEmitParams,
    trackRoot: (sid: string) => string,
    sid: string,
    text: string,
  ): HookEmitParams[] {
    const child = sid ? this.children.get(sid) : undefined;
    if (child) {
      return [
        makeEmit(
          "SubagentStop",
          {
            session_id: child.id,
            parent_session_id: child.parentId,
            agent_id: child.id,
            description: child.title || text,
          },
          undefined,
          this.rootSessionId || child.parentId,
        ),
      ];
    }
    const root = trackRoot(sid);
    return [makeEmit("session.idle", { session_id: root, text }, undefined, root || undefined)];
  }

  private emitError(
    makeEmit: (
      event: string,
      payload: Record<string, unknown>,
      title?: string,
      sessionId?: string,
    ) => HookEmitParams,
    trackRoot: (sid: string) => string,
    sid: string,
    errText: string,
  ): HookEmitParams[] {
    const child = sid ? this.children.get(sid) : undefined;
    if (child) {
      return [
        makeEmit(
          "StopFailure",
          {
            session_id: child.id,
            parent_session_id: child.parentId,
            agent_id: child.id,
            error: errText,
          },
          undefined,
          this.rootSessionId || child.parentId,
        ),
      ];
    }
    const root = trackRoot(sid);
    return [makeEmit("session.error", { session_id: root, error: errText }, undefined, root || undefined)];
  }
}

/**
 * Discovers an OpenCode process tree's local HTTP server endpoint on Linux by
 * inspecting listening TCP ports owned by `rootPid` or its descendants.
 */
export function discoverOpenCodeEndpoint(
  rootPid: number,
  reader: ProcFsReader = createLinuxProcFsReader(),
): string | null {
  if (!Number.isInteger(rootPid) || rootPid <= 1) {
    return null;
  }
  const snap = scanProcessSnapshot(reader);
  if (!snap.processes.has(rootPid)) {
    return null;
  }
  const tree = descendantTree(snap, rootPid);
  const { portsByPid } = scanListeningPorts(snap, reader);
  for (const pid of tree.pids) {
    const ports = portsByPid.get(pid);
    if (ports && ports.length > 0) {
      return `http://127.0.0.1:${ports[0]}`;
    }
  }
  return null;
}

export interface OpenCodeSseManagerOptions {
  listTargets: () => Promise<OpenCodeWatchTarget[]>;
  onEmit: (params: HookEmitParams) => Promise<void>;
  discoverEndpoint?: (rootPid: number) => string | null;
  fetchFn?: typeof fetch;
  reconcileIntervalMs?: number;
  now?: () => TimestampMs;
}

interface ActiveWatcher {
  key: string;
  target: OpenCodeWatchTarget;
  controller: AbortController;
}

/**
 * Background watcher manager that reconciles live OpenCode panes (both direct
 * tmux panes and managed `spaces spawn opencode` PTYs) and streams real-time
 * SSE events (`source: "daemon_sse"`) into `SpacesDaemon`.
 */
export class OpenCodeSseManager {
  private readonly listTargets: () => Promise<OpenCodeWatchTarget[]>;
  private readonly onEmit: (params: HookEmitParams) => Promise<void>;
  private readonly discoverEndpointFn: (rootPid: number) => string | null;
  private readonly fetchFn: typeof fetch;
  private readonly reconcileIntervalMs: number;
  private readonly now: () => TimestampMs;
  private readonly watchers = new Map<string, ActiveWatcher>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(opts: OpenCodeSseManagerOptions) {
    this.listTargets = opts.listTargets;
    this.onEmit = opts.onEmit;
    this.discoverEndpointFn = opts.discoverEndpoint ?? discoverOpenCodeEndpoint;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.reconcileIntervalMs = opts.reconcileIntervalMs ?? 2_000;
    this.now = opts.now ?? (() => Date.now());
  }

  start(): void {
    if (this.timer || this.stopped) {
      return;
    }
    void this.reconcile().catch(() => {});
    this.timer = setInterval(() => {
      void this.reconcile().catch(() => {});
    }, this.reconcileIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const w of this.watchers.values()) {
      w.controller.abort();
    }
    this.watchers.clear();
  }

  async reconcile(): Promise<void> {
    if (this.stopped) {
      return;
    }
    const targets = await this.listTargets();
    const seen = new Set<string>();

    for (const target of targets) {
      const key = `${target.paneId}:${target.rootPid}`;
      seen.add(key);
      if (this.watchers.has(key)) {
        continue;
      }
      const controller = new AbortController();
      const watcher: ActiveWatcher = { key, target, controller };
      this.watchers.set(key, watcher);
      void this.runWatcher(watcher);
    }

    for (const [key, watcher] of this.watchers.entries()) {
      if (!seen.has(key)) {
        watcher.controller.abort();
        this.watchers.delete(key);
      }
    }
  }

  private async runWatcher(watcher: ActiveWatcher): Promise<void> {
    const { target, controller } = watcher;
    const mapper = new OpenCodeSseMapper({
      cwd: target.cwd,
      profile: target.profile,
      now: this.now,
    });

    let backoffMs = 250;
    const maxBackoffMs = 5_000;

    while (!controller.signal.aborted && !this.stopped) {
      const endpoint = target.endpoint || this.discoverEndpointFn(target.rootPid);
      if (!endpoint) {
        await sleepAbortable(backoffMs, controller.signal);
        backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
        continue;
      }

      try {
        let resp = await this.fetchFn(`${endpoint}/event`, {
          headers: { Accept: "text/event-stream", "Cache-Control": "no-cache" },
          signal: controller.signal,
        });
        if (resp.status === 404) {
          resp = await this.fetchFn(`${endpoint}/global/event`, {
            headers: { Accept: "text/event-stream", "Cache-Control": "no-cache" },
            signal: controller.signal,
          });
        }
        if (!resp.ok || !resp.body) {
          await sleepAbortable(backoffMs, controller.signal);
          backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
          continue;
        }

        backoffMs = 250;
        const reader = resp.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let buf = "";
        let eventName = "";
        let dataLines: string[] = [];

        const dispatch = async () => {
          if (dataLines.length === 0) {
            eventName = "";
            return;
          }
          const data = dataLines.join("\n");
          const ev = eventName;
          eventName = "";
          dataLines = [];
          const emits = mapper.map(ev, data, target.session, target.paneNum);
          for (const item of emits) {
            await this.onEmit(item).catch(() => {});
          }
        };

        while (!controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          buf += decoder.decode(value, { stream: true });
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            let line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (line.endsWith("\r")) {
              line = line.slice(0, -1);
            }
            if (line === "") {
              await dispatch();
            } else if (!line.startsWith(":")) {
              const colon = line.indexOf(":");
              const field = colon >= 0 ? line.slice(0, colon) : line;
              let val = colon >= 0 ? line.slice(colon + 1) : "";
              if (val.startsWith(" ")) {
                val = val.slice(1);
              }
              if (field === "event") {
                eventName = val;
              } else if (field === "data") {
                dataLines.push(val);
              }
            }
            nl = buf.indexOf("\n");
          }
        }
      } catch {
        // Reconnect with backoff until aborted.
      }

      if (!controller.signal.aborted && !this.stopped) {
        await sleepAbortable(backoffMs, controller.signal);
        backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
      }
    }

    if (this.watchers.get(watcher.key) === watcher) {
      this.watchers.delete(watcher.key);
    }
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
