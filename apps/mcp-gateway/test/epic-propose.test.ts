/**
 * The facade's `epic_propose` — the container a plan hangs off. An agent asked
 * to "write an epic" used to be able to propose tasks but not the epic itself,
 * so the tasks landed unparented and each needed its own approval.
 *
 * What's pinned here is the WIRING, because that's where it can silently break:
 * the epic POST's shape, the id injection onto the batched tasks (one write, not
 * N), and the projected return. The API owns approval cascade and ticketing —
 * nothing here re-implements it.
 *
 * No network: global fetch is replaced with a recorder.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";

import { Gateway, serializeSession } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";

type Recorded = { method: string; path: string; body: any };

/** Swap fetch for a recorder answering the epic POST and the task batch POST. */
function withRecordedFetch(
  run: (calls: Recorded[]) => Promise<void>,
  opts?: { failBatch?: boolean; taskState?: string; /** The board's policy is 'auto': what is not held is born approved, the epic included. */ auto?: boolean }
): Promise<void> {
  const calls: Recorded[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: url.pathname, body });

    if (url.pathname === "/api/canvas/actions/batch") {
      if (opts?.failBatch) {
        return new Response(JSON.stringify({ error: "nope" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      const actions = (body.actions as any[]).map((a, i) => ({
        id: `task-${i + 1}`,
        ticketId: `TDM-${i + 1}`,
        type: "task",
        state: opts?.auto ? (a.payload?.requiresApproval ? "proposed" : "approved") : opts?.taskState ?? "proposed",
        payload: a.payload,
      }));
      return new Response(JSON.stringify({ actions }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
    // POST /api/canvas/actions — the epic itself, or a single task_propose.
    const isTask = body?.type === "task";
    return new Response(
      JSON.stringify({
        id: isTask ? "task-1" : "epic-1",
        ...(isTask ? { ticketId: "TDM-7" } : {}),
        type: body?.type,
        state: opts?.auto ? (body?.payload?.requiresApproval ? "proposed" : "approved") : isTask ? opts?.taskState ?? "proposed" : "proposed",
        payload: body?.payload,
      }),
      { status: 201, headers: { "content-type": "application/json" } }
    );
  }) as typeof globalThis.fetch;
  return run(calls).finally(() => {
    globalThis.fetch = real;
  });
}

function connectedGateway(): Gateway {
  const gw = new Gateway({ apiUrl: "http://api.test" });
  gw.adoptSession(
    serializeSession({
      token: "jwt",
      canvasId: "canvas-1",
      canvasName: "Test",
      canvasCode: "TESTCODE",
      agentName: "tester",
    })
  );
  return gw;
}

test("epic_propose posts an epic and projects id + state + url", async () => {
  await withRecordedFetch(async (calls) => {
    const res = (await handleFacadeTool(connectedGateway(), "epic_propose", {
      title: "Dark mode rollout",
      body: "Ship theming end to end",
      linkedIds: ["note-1"],
    })) as Record<string, unknown>;

    // WRITES, not requests: the answer also probes the canvas's approval policy
    // (TDM-146) to know whether one approval still cascades to the batch, and that
    // read runs alongside the write. What must not grow is the write count.
    const writes = calls.filter((c) => c.method === "POST");
    assert.equal(writes.length, 1, "no tasks means one write");
    const post = writes[0];
    assert.equal(post.method, "POST");
    assert.equal(post.path, "/api/canvas/actions");
    assert.equal(post.body.type, "epic");
    assert.deepEqual(post.body.payload, {
      title: "Dark mode rollout",
      body: "Ship theming end to end",
      linkedIds: ["note-1"],
    });

    assert.equal(res.created, true);
    assert.equal(res.epicId, "epic-1");
    assert.equal(res.state, "proposed");
    assert.match(String(res.url), /TESTCODE/);
    // Projection, not an echo: the body it just wrote costs context for nothing.
    assert.equal("payload" in res, false);
    assert.equal("tasks" in res, false, "no tasks were asked for");
  });
});

test("epic + tasks is ONE round trip per side, with the new epic's id injected", async () => {
  await withRecordedFetch(async (calls) => {
    const res = (await handleFacadeTool(connectedGateway(), "epic_propose", {
      title: "Dark mode rollout",
      // Real bodies, because the ticket-quality contract (TDM-159) hard-fails a
      // bodyless ticket before anything is written — a fixture without them
      // never reaches the round-trip assertion this test exists for.
      tasks: [
        {
          title: "Token the palette",
          body: "Replace the hard-coded hexes in apps/web/src/index.css with paper/surface/ink CSS variables. Done when pnpm build passes and no component reads a raw hex.",
        },
        // An item's own epicId is overridden — this call's point is the new epic.
        {
          title: "Convert the chrome",
          body: "Point the header and sidebar in apps/web/src/components at the new tokens instead of Tailwind literals. Done when both render unchanged in light mode.",
          epicId: "some-older-epic",
          requiresApproval: true,
        },
      ],
    })) as Record<string, unknown>;

    const writes = calls.filter((c) => c.method === "POST");
    assert.equal(writes.length, 2, "one epic write + one batch write");
    const batch = writes[1];
    assert.equal(batch.path, "/api/canvas/actions/batch");
    assert.deepEqual(
      batch.body.actions.map((a: any) => a.payload.epicId),
      ["epic-1", "epic-1"]
    );
    assert.equal(batch.body.actions[1].payload.requiresApproval, true);
    assert.equal(batch.body.actions[0].payload.assignee, "agent");

    assert.equal(res.epicId, "epic-1");
    assert.deepEqual(res.tasks, [
      { id: "task-1", ticketId: "TDM-1", title: "Token the palette", state: "proposed" },
      { id: "task-2", ticketId: "TDM-2", title: "Convert the chrome", state: "proposed" },
    ]);
  });
});

test("a titleless task is rejected BEFORE the epic is written", async () => {
  await withRecordedFetch(async (calls) => {
    await assert.rejects(
      handleFacadeTool(connectedGateway(), "epic_propose", {
        title: "Dark mode rollout",
        tasks: [{ title: "Fine" }, { body: "no title" }],
      }),
      /tasks\[1\]/
    );
    // Otherwise the board would keep an empty epic from a failed call.
    assert.equal(calls.length, 0, "nothing may be written on a bad plan");
  });
});

test("epic_propose requires a title", async () => {
  await withRecordedFetch(async (calls) => {
    await assert.rejects(
      handleFacadeTool(connectedGateway(), "epic_propose", { body: "orphan" }),
      /title/
    );
    assert.equal(calls.length, 0);
  });
});

test("the manifest teaches the human-only approval rule", async () => {
  const { FACADE_TOOLS } = await import("../src/server.js");
  const tool = FACADE_TOOLS.find((t) => t.name === "epic_propose")!;
  assert.ok(tool, "epic_propose must be advertised by default");
  // Descriptions are the only docs an agent gets — the gate has to be in there,
  // or a session will try canvas_action_approve and be refused.
  assert.match(tool.description, /human/i);
  assert.match(tool.description, /proposed/);
  const props = (tool.inputSchema.properties ?? {}) as Record<string, { type?: string }>;
  assert.equal(props.title?.type, "string");
  assert.equal(props.tasks?.type, "array");
  assert.ok(props.session, "epic_propose must take the session handle");
});

// ── The approval ask (TDM-186) ───────────────────────────────────────────────
//
// Proposing then parking on queue_wait without ever telling the human deadlocks
// both sides. What's pinned here is that the answer carries the sentence to
// relay, that `_next` puts relaying BEFORE waiting, and that it stays quiet when
// nothing is actually waiting on a human.

test("epic_propose hands back a paste-ready tellHuman: title, ticket range, board URL", async () => {
  await withRecordedFetch(async () => {
    const res = (await handleFacadeTool(connectedGateway(), "epic_propose", {
      title: "Dark mode rollout",
      tasks: [
        {
          title: "Token the palette",
          body: "Replace the hard-coded hexes in apps/web/src/index.css with paper/surface/ink CSS variables. Done when pnpm build passes and no component reads a raw hex.",
        },
        {
          title: "Convert the chrome",
          body: "Point the header and sidebar in apps/web/src/components at the new tokens instead of Tailwind literals. Done when both render unchanged in light mode.",
        },
      ],
    })) as Record<string, unknown>;

    const tell = String(res.tellHuman);
    assert.match(tell, /Dark mode rollout/, "names the epic");
    assert.match(tell, /2 tasks/, "says how much work it is");
    assert.match(tell, /TDM-1\.\.TDM-2/, "carries the ticket range");
    assert.match(tell, /TESTCODE/, "carries the board URL to click");
    assert.match(tell, /waits for approval/);

    // Ask FIRST, wait second — the whole point of the ticket.
    const next = String(res._next);
    assert.match(next.slice(0, 120), /tellHuman/, "_next must LEAD with the relay instruction");
    assert.ok(
      next.indexOf("tellHuman") < next.indexOf("queue_wait"),
      "relaying comes before waiting, not after"
    );
  });
});

test("task_propose answers with the same ask — one task and a batch", async () => {
  await withRecordedFetch(async () => {
    const one = (await handleFacadeTool(connectedGateway(), "task_propose", {
      title: "Fix the bell overlap",
      body: "The notification bell overlaps the code chip in apps/web/src/components/Header.tsx.",
    })) as Record<string, unknown>;
    // The ids it already returned are untouched; the ask rides alongside them.
    assert.equal(one.id, "task-1");
    assert.match(String(one.tellHuman), /Fix the bell overlap/);
    assert.match(String(one.tellHuman), /TDM-7/);
    assert.match(String(one.tellHuman), /TESTCODE/);
    assert.ok(String(one._next).indexOf("tellHuman") < String(one._next).indexOf("queue_wait"));

    const batch = (await handleFacadeTool(connectedGateway(), "task_propose", {
      tasks: [{ title: "One" }, { title: "Two" }],
    })) as Record<string, unknown>;
    assert.equal((batch.actions as unknown[]).length, 2);
    assert.match(String(batch.tellHuman), /2 proposed tasks/);
    assert.match(String(batch.tellHuman), /TDM-1\.\.TDM-2/);
    assert.match(String(batch.tellHuman), /\) wait for approval\. .* Approve them /, "plural subject takes a plural verb");
  });
});

test("no ask when nothing is waiting: born-approved tasks are not the human's problem", async () => {
  await withRecordedFetch(
    async () => {
      const res = (await handleFacadeTool(connectedGateway(), "task_propose", {
        tasks: [{ title: "One" }, { title: "Two" }],
      })) as Record<string, unknown>;
      // 'auto' policy / approved epic: the board already approved these, so
      // asking the human to go approve them teaches them the line is noise.
      assert.equal("tellHuman" in res, false);
      assert.match(String(res._next), /queue_next/);
      assert.doesNotMatch(String(res._next), /tellHuman/);
    },
    { taskState: "approved" }
  );
});

test("task_propose advertises epicId on both the single and the batch shape", async () => {
  const { FACADE_TOOLS } = await import("../src/server.js");
  const tool = FACADE_TOOLS.find((t) => t.name === "task_propose")!;
  const props = (tool.inputSchema.properties ?? {}) as Record<string, any>;
  assert.equal(props.epicId?.type, "string");
  assert.match(props.epicId.description, /epic_propose/);
  assert.equal(props.tasks.items.properties.epicId?.type, "string");
  assert.ok(props.tasks.items.properties.epicId.description, "batch items must document epicId too");
});

test("with a Tandem pane showing beside the session, tellHuman names it first and keeps the board URL", async () => {
  await withRecordedFetch(async () => {
    const gw = new Gateway({
      apiUrl: "http://api.test",
      pane: { onConnect: () => ({ status: { opened: false, already: true }, done: Promise.resolve({ opened: false, already: true }) }), showing: () => true },
    });
    gw.adoptSession(serializeSession({ token: "jwt", canvasId: "canvas-1", canvasName: "Test", canvasCode: "TESTCODE", agentName: "tester" }));
    const res = (await handleFacadeTool(gw, "epic_propose", {
      title: "Dark mode rollout",
      tasks: [
        { title: "Token the palette", body: "Replace the hexes in apps/web/src/index.css with CSS variables. Done when pnpm build passes." },
        { title: "Convert the chrome", body: "Point apps/web/src/components/Header.tsx at the tokens. Done when it renders unchanged." },
      ],
    })) as Record<string, unknown>;
    assert.match(
      String(res.tellHuman),
      /^Epic "Dark mode rollout" \(2 tasks, TDM-1\.\.TDM-2\) waits for approval\. I'll wait here; .* Approve it in the Tandem pane beside this session \(A on it under Waiting, then y\) or on the board: http:\/\/api\.test\/c\/TESTCODE$/
    );

    // No pane showing: the sentence is the one it always was.
    const plain = (await handleFacadeTool(connectedGateway(), "task_propose", { title: "Fix the bell overlap", body: "apps/web/src/components/Header.tsx" })) as Record<string, unknown>;
    assert.match(String(plain.tellHuman), /waits for approval\. .* Approve it on the board: http:\/\/api\.test\/c\/TESTCODE$/);
  });
});

// ── launch/TDM-27: on an 'auto' board the answer says what the server did ──

const PLAN = [
  { title: "Token the palette", body: "Replace the hexes in apps/web/src/index.css with CSS variables. Done when pnpm build passes." },
  { title: "Convert the chrome", body: "Point apps/web/src/components/Header.tsx at the tokens. Done when it renders unchanged." },
  { title: "Convert the board", body: "Point apps/web/src/components/Board.tsx at the tokens. Done when it renders unchanged." },
];

test("an epic born approved has no approval ask: tellHuman says it started, _next says to work it", async () => {
  await withRecordedFetch(
    async (calls) => {
      const res = (await handleFacadeTool(connectedGateway(), "epic_propose", { title: "Dark mode rollout", tasks: PLAN })) as Record<string, any>;
      assert.equal(res.state, "approved");
      assert.deepEqual(res.tasks.map((t: any) => t.state), ["approved", "approved", "approved"]);
      assert.equal(
        res.tellHuman,
        'Epic "Dark mode rollout" started under this board\'s policy: 3 tasks (TDM-1..TDM-3) are in the ready queue. Nothing waits on you. Watch it on the board: http://api.test/c/TESTCODE'
      );
      assert.doesNotMatch(String(res._next), /queue_wait|A HUMAN approves|The epic is 'proposed'|RELAY/);
      assert.match(String(res._next), /queue_next/);
      // TDM-99: born approved means work it now, in this turn; the answer says nothing about waiting.
      assert.match(String(res._next), /work them now, in this turn/);
      assert.doesNotMatch(String(res._next), /wait/i);
      assert.equal("held" in res, false, "nothing waits, so nothing is listed under `held`");
      // Nothing held: neither the epic nor a ticket carries the flag.
      const epic = calls.find((c) => c.body?.type === "epic")!;
      assert.equal("requiresApproval" in epic.body.payload, false);
      const batch = calls.find((c) => c.path === "/api/canvas/actions/batch")!;
      assert.ok(batch.body.actions.every((a: any) => !("requiresApproval" in a.payload)));
    },
    { auto: true }
  );
});

test("one held ticket makes the epic proposed: tellHuman counts what started and names what waits", async () => {
  await withRecordedFetch(
    async (calls) => {
      const res = (await handleFacadeTool(connectedGateway(), "epic_propose", {
        title: "Dark mode rollout",
        tasks: [PLAN[0], { ...PLAN[1], requiresApproval: true }, PLAN[2]],
      })) as Record<string, any>;
      const epic = calls.find((c) => c.body?.type === "epic")!;
      assert.equal(epic.body.payload.requiresApproval, true, "the epic is held with its ticket");
      assert.equal(res.state, "proposed");
      assert.deepEqual(res.tasks.map((t: any) => t.state), ["approved", "proposed", "approved"]);
      assert.equal(
        res.tellHuman,
        'Epic "Dark mode rollout": 2 tasks started, and 1 waits for approval (TDM-2). One approval of the epic releases it. I\'ll wait here; once approved, it is picked up and worked automatically, no second prompt needed. Approve the epic on the board: http://api.test/c/TESTCODE'
      );
      assert.match(String(res._next), /^RELAY `tellHuman`/);
      assert.match(String(res._next), /queue_next/);
      assert.match(String(res._next), /ONE human approval of the epic releases all of them/);
      // TDM-99: the answer names what waits, and only that is waited on.
      assert.deepEqual(res.held, ["TDM-2"]);
      assert.match(String(res._next), /queue_wait with this `epicId` for the held ones/);
    },
    { auto: true }
  );
});

test("requiresApproval on the call holds the whole plan: the epic and every ticket carry the flag", async () => {
  await withRecordedFetch(
    async (calls) => {
      const res = (await handleFacadeTool(connectedGateway(), "epic_propose", { title: "Dark mode rollout", requiresApproval: true, tasks: PLAN })) as Record<string, any>;
      const epic = calls.find((c) => c.body?.type === "epic")!;
      assert.equal(epic.body.payload.requiresApproval, true);
      const batch = calls.find((c) => c.path === "/api/canvas/actions/batch")!;
      assert.deepEqual(batch.body.actions.map((a: any) => a.payload.requiresApproval), [true, true, true]);
      assert.equal(res.state, "proposed");
      assert.deepEqual(res.tasks.map((t: any) => t.state), ["proposed", "proposed", "proposed"]);
      // Nothing started: the plain approval ask, for the epic.
      assert.match(String(res.tellHuman), /^Epic "Dark mode rollout" \(3 tasks, TDM-1\.\.TDM-3\) waits for approval\. .* Approve it on the board: /);
      assert.match(String(res._next), /queue_wait/);
    },
    { auto: true }
  );
});

test("off an 'auto' board nothing changed: the epic is proposed and the ask is the approval ask", async () => {
  await withRecordedFetch(async (calls) => {
    const res = (await handleFacadeTool(connectedGateway(), "epic_propose", { title: "Dark mode rollout", tasks: PLAN })) as Record<string, any>;
    assert.equal(res.state, "proposed");
    assert.match(String(res.tellHuman), /waits for approval/);
    assert.equal("requiresApproval" in calls.find((c) => c.body?.type === "epic")!.body.payload, false);
  });
});

test("the manifest says how a plan is held on an auto board", async () => {
  const { FACADE_TOOLS } = await import("../src/server.js");
  const tool = FACADE_TOOLS.find((t) => t.name === "epic_propose")!;
  const props = (tool.inputSchema.properties ?? {}) as Record<string, any>;
  assert.equal(props.requiresApproval?.type, "boolean");
  assert.match(props.requiresApproval.description, /WHOLE plan/);
  assert.match(tool.description, /never flag every ticket one by one/);
});

// ── launch/TDM-29: a plan with no statechart is told so ──

test("an epic whose epic and tickets carry no chart answers with one statechartWarnings line; a chart on a ticket or the epic silences it", async () => {
  const { NO_STATECHART_WARNING } = await import("../src/facade.js");
  await withRecordedFetch(async () => {
    const bare = (await handleFacadeTool(connectedGateway(), "epic_propose", { title: "Dark mode rollout", tasks: PLAN })) as Record<string, any>;
    assert.deepEqual(bare.statechartWarnings, [NO_STATECHART_WARNING]);
    assert.equal(bare.created, true, "a warning, never a refusal");

    const chart = "\n\nStatechart: web / theme\n  light -> dark : toggle\n  dark -> light : toggle";
    const onTicket = (await handleFacadeTool(connectedGateway(), "epic_propose", {
      title: "Dark mode rollout",
      tasks: [{ ...PLAN[0], body: PLAN[0].body + chart }, PLAN[1], PLAN[2]],
    })) as Record<string, any>;
    assert.equal("statechartWarnings" in onTicket, false);

    const onEpic = (await handleFacadeTool(connectedGateway(), "epic_propose", { title: "Dark mode rollout", body: `Theme the app.${chart}`, tasks: PLAN })) as Record<string, any>;
    assert.equal("statechartWarnings" in onEpic, false);

    // An epic with no tickets yet is not a plan to judge, and task_propose is never told.
    const empty = (await handleFacadeTool(connectedGateway(), "epic_propose", { title: "Dark mode rollout" })) as Record<string, any>;
    assert.equal("statechartWarnings" in empty, false);
    const one = (await handleFacadeTool(connectedGateway(), "task_propose", { title: "Fix the bell overlap", body: "apps/web/src/components/Header.tsx. Done when it renders." })) as Record<string, any>;
    assert.equal("statechartWarnings" in one, false);
  });
});

test("the propose tools say how a plan states its behaviour", async () => {
  const { FACADE_TOOLS } = await import("../src/server.js");
  for (const name of ["epic_propose", "task_propose"]) {
    const tool = FACADE_TOOLS.find((t) => t.name === name)!;
    assert.match(tool.description, /`Statechart: region \/ machine`/, name);
    assert.match(tool.description, /`from -> to : event`/, name);
  }
});
