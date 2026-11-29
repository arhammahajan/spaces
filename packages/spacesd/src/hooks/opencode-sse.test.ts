import { describe, expect, test } from "bun:test";
import type { HookEmitParams } from "@spaces/types";
import { OpenCodeSseManager, OpenCodeSseMapper } from "./opencode-sse";

describe("OpenCodeSseMapper", () => {
  test("maps session.status, permissions, questions, tools, and subagent child sessions", () => {
    let clock = 5_000_000;
    const mapper = new OpenCodeSseMapper({ cwd: "/repo/app", profile: "work", now: () => clock });

    const busy = mapper.map(
      "",
      JSON.stringify({
        type: "session.status",
        properties: { sessionID: "ses_root", status: { type: "busy" } },
      }),
      "spaces",
      "1",
    );
    expect(busy).toHaveLength(1);
    expect(busy[0]!.event).toBe("session.busy");
    expect(busy[0]!.session_id).toBe("ses_root");
    expect((busy[0]!.payload as Record<string, unknown>).source).toBe("daemon_sse");

    const perm = mapper.map(
      "",
      JSON.stringify({
        type: "permission.asked",
        properties: {
          sessionID: "ses_root",
          permission: "bash",
          patterns: ["rm -rf dist"],
        },
      }),
      "spaces",
      "1",
    );
    expect(perm).toHaveLength(1);
    expect(perm[0]!.event).toBe("PermissionRequest");

    const replied = mapper.map(
      "",
      JSON.stringify({
        type: "permission.replied",
        properties: { sessionID: "ses_root", reply: "once" },
      }),
      "spaces",
      "1",
    );
    expect(replied[0]!.event).toBe("permission.replied");

    const question = mapper.map(
      "",
      JSON.stringify({
        type: "question.asked",
        properties: {
          sessionID: "ses_root",
          questions: [{ question: "Deploy to prod?" }],
        },
      }),
      "spaces",
      "1",
    );
    expect(question[0]!.event).toBe("question.asked");

    // Child subagent session created -> SubagentStart with parent_session_id, does not overwrite root
    const childStart = mapper.map(
      "",
      JSON.stringify({
        type: "session.created",
        properties: { info: { id: "ses_child", parentID: "ses_root", title: "Explore repo" } },
      }),
      "spaces",
      "1",
    );
    expect(childStart).toHaveLength(1);
    expect(childStart[0]!.event).toBe("SubagentStart");
    expect((childStart[0]!.payload as Record<string, unknown>).agent_id).toBe("ses_child");

    const childIdle = mapper.map(
      "",
      JSON.stringify({
        type: "session.status",
        properties: { sessionID: "ses_child", status: { type: "idle" } },
      }),
      "spaces",
      "1",
    );
    expect(childIdle[0]!.event).toBe("SubagentStop");

    clock += 1_000;
    const rootIdle = mapper.map(
      "",
      JSON.stringify({
        type: "session.status",
        properties: { sessionID: "ses_root", status: { type: "idle" } },
      }),
      "spaces",
      "1",
    );
    expect(rootIdle[0]!.event).toBe("session.idle");
    expect(rootIdle[0]!.session_id).toBe("ses_root");
  });
});

describe("OpenCodeSseManager", () => {
  test("connects to SSE endpoint, emits parsed events, and aborts cleanly on stop", async () => {
    const emitted: HookEmitParams[] = [];
    let resolvedDone: (() => void) | null = null;
    const donePromise = new Promise<void>((r) => {
      resolvedDone = r;
    });

    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(
          enc.encode(
            `data: ${JSON.stringify({
              type: "session.status",
              properties: { sessionID: "ses_1", status: { type: "busy" } },
            })}\n\n`,
          ),
        );
        controller.enqueue(
          enc.encode(
            `data: ${JSON.stringify({
              type: "session.status",
              properties: { sessionID: "ses_1", status: { type: "idle" } },
            })}\n\n`,
          ),
        );
        controller.close();
      },
    });

    const manager = new OpenCodeSseManager({
      listTargets: async () => [
        {
          session: "spaces",
          paneId: "%1",
          paneNum: "1",
          rootPid: 4242,
          cwd: "/repo",
          profile: "",
          endpoint: "http://127.0.0.1:44709",
        },
      ],
      onEmit: async (params) => {
        emitted.push(params);
        if (emitted.length >= 2) {
          resolvedDone?.();
        }
      },
      fetchFn: (async () => new Response(sseBody, { status: 200 })) as unknown as typeof fetch,
      reconcileIntervalMs: 60_000,
    });

    await manager.reconcile();
    await donePromise;
    manager.stop();

    expect(emitted.map((e) => e.event)).toEqual(["session.busy", "session.idle"]);
  });
});
