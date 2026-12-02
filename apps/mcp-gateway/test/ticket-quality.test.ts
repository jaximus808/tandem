/**
 * TDM-168 — the ticket-quality warnings are DERIVED at read time, not stored.
 *
 * TDM-159 computed them once, on the `epic_propose` response, and dropped them:
 * they reached the agent that had just made the mistake and nothing else could
 * read them back. The fix deliberately adds no column. The same rules now run
 * against the STORED row on task_get, which is what makes them answer for the
 * cases a propose-time snapshot could never have covered.
 *
 * What these pin:
 *
 *   1. a ticket that NEVER went through epic_propose — filed on its own with
 *      task_propose, or proposed before the contract existed — still reports;
 *   2. the derivation reads the row's CURRENT text, so amending a ticket
 *      changes what it says;
 *   3. propose time and read time AGREE. A read that disagreed with the call
 *      that proposed the batch would be worse than a read that said nothing;
 *   4. only ticket-scoped rules run on a single-ticket read. `context_duplicated`
 *      needs the batch, and a batch of one would never fire it — reporting
 *      "clean" where we mean "not checked" is the thing to avoid;
 *   5. `context_not_linked` respects the EPIC's links, which is the one fact the
 *      API has to supply (`epic.hasLinkedContext`, action_handler.go);
 *   6. finished work says nothing: a warning on a `done` ticket is noise on a
 *      read every session makes.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";

import { Gateway, serializeSession } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";
import {
  TICKET_CONTEXT_CHARS,
  TICKET_COORDINATE_CHARS_PER_REF,
  TICKET_COORDINATE_MIN_REFS,
  coordinateRefs,
  isCoordinateBrief,
} from "@agentcanvas/shared/ticket-quality";

type Routes = Record<string, (url: URL, body: any) => Response>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function install(routes: Routes) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const hit = routes[url.pathname];
    if (hit) return hit(url, body);
    throw new Error(`unexpected request: ${init?.method ?? "GET"} ${url.pathname}`);
  }) as typeof globalThis.fetch;
  return { restore: () => (globalThis.fetch = real) };
}

function gateway(): Gateway {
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

/** A body with nothing a rule can hold on to: no surface, no done condition. */
const MUSHY = "Clean up the auth stuff so it is less annoying to deal with day to day.";

/** The same ticket, written properly. */
const SPECIFIC =
  "In `apps/api/internal/api/auth_handler.go`, split the session lookup out of RequireUser. " +
  "Done when `go test ./...` passes and an expired cookie returns 401 rather than 500.";

/** Reads one task through task_get with whatever the API is pretending to hold. */
async function readTask(action: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const { restore } = install({
    "/api/canvas/actions/task-1": () => json({ action, linked: [], ...extra }),
  });
  try {
    return (await handleFacadeTool(gateway(), "task_get", { id: "task-1" })) as any;
  } finally {
    restore();
  }
}

function codes(res: any): string[] {
  return (res.quality ?? []).map((w: any) => w.code);
}

// ── 1. The case a stored warning could never have covered ────────────────────

test("a ticket that never went through epic_propose still reports its warnings", async () => {
  // No epicId: filed on its own with task_propose, which runs no contract at
  // all. Under a propose-time snapshot this ticket would be silent forever.
  const res = await readTask({
    id: "task-1",
    ticketId: "TDM-9",
    state: "proposed",
    payload: { title: "Fix auth", body: MUSHY },
  });

  assert.deepEqual(codes(res).sort(), ["no_done_condition", "no_surface_named"]);
  // Addressed to whoever can act: still 'proposed', so it is editable.
  assert.match(String(res._quality), /task_amend/);
  assert.match(String(res._quality), /do NOT block/i);
});

test("a specific ticket is left alone — no quality key at all", async () => {
  const res = await readTask({
    id: "task-1",
    state: "approved",
    payload: { title: "Split the session lookup out of RequireUser", body: SPECIFIC },
  });
  assert.equal("quality" in res, false, "a warning on a good ticket is the expensive mistake");
  assert.equal("_quality" in res, false);
});

// ── 2. It reads the text as it is NOW ────────────────────────────────────────

test("the derivation follows the row, so an amended ticket stops warning", async () => {
  const before = await readTask({
    id: "task-1",
    state: "proposed",
    payload: { title: "Fix auth", body: MUSHY },
  });
  assert.ok(codes(before).length > 0);

  // Same task id, text a human amended in place (TDM-160). Nothing was
  // re-proposed and no warning was rewritten — the rules simply read what is
  // there now.
  const after = await readTask({
    id: "task-1",
    state: "proposed",
    payload: { title: "Fix auth", body: SPECIFIC },
  });
  assert.equal("quality" in after, false);
});

// ── 3. Propose time and read time agree ──────────────────────────────────────

test("the read-time warnings are the same warnings epic_propose reported", async () => {
  const tasks = [
    { title: "Fix auth", body: MUSHY },
    { title: "Split the session lookup out of RequireUser", body: SPECIFIC },
  ];

  const { restore } = install({
    "/api/canvas/actions/batch": (_u, body: any) =>
      json(
        {
          actions: (body.actions as any[]).map((a, i) => ({
            id: `task-${i + 1}`,
            ticketId: `TDM-${i + 1}`,
            type: "task",
            state: "proposed",
            payload: a.payload,
          })),
        },
        201
      ),
    "/api/canvas/actions": (_u, body: any) =>
      json({ id: "epic-1", type: body?.type, state: "proposed", payload: body?.payload }, 201),
    "/api/canvas/meta": () => json({ canvas: {} }),
  });
  let proposed: any;
  try {
    proposed = (await handleFacadeTool(gateway(), "epic_propose", {
      title: "E99 · auth cleanup",
      tasks,
    })) as any;
  } finally {
    restore();
  }

  const proposeCodes = (proposed.warnings ?? [])
    .filter((w: any) => w.index === 0)
    .map((w: any) => w.code)
    .sort();
  assert.deepEqual(proposeCodes, ["no_done_condition", "no_surface_named"]);

  // The SAME ticket, read back off the row it just wrote.
  const read = await readTask({
    id: "task-1",
    ticketId: "TDM-1",
    state: "proposed",
    payload: { title: tasks[0].title, body: tasks[0].body },
  });
  assert.deepEqual(codes(read).sort(), proposeCodes, "the two ends must not drift");
});

// ── 4. Scope: a single-ticket read runs only what it can honestly answer ─────

test("context_duplicated never fires on a single-ticket read", async () => {
  // A long line that IS duplicated across the batch — but a read holding one
  // ticket cannot know that, so it must not claim to have checked.
  const pasted =
    "The claim fence rejects a heartbeat from a lease that has been superseded, by generation " +
    "rather than by name, so a worker whose task moved on cannot report into it.";
  const res = await readTask({
    id: "task-1",
    state: "approved",
    payload: { title: "Cover the fence in `apps/api`", body: `${pasted}\n${pasted}` },
  });
  assert.equal(codes(res).includes("context_duplicated"), false);
  assert.match(String(res._quality ?? ""), /Ticket-scoped rules only/);
});

// ── 5. The one fact the API supplies ─────────────────────────────────────────

test("an epic that links the shared note suppresses context_not_linked", async () => {
  const heavy = { title: "Wire the derivation", body: "x".repeat(1400) };

  const unlinked = await readTask(
    { id: "task-1", state: "proposed", payload: { ...heavy, epicId: "epic-1" } },
    { epic: { id: "epic-1", title: "E22", state: "proposed", hasLinkedContext: false } }
  );
  assert.ok(codes(unlinked).includes("context_not_linked"));

  const linked = await readTask(
    { id: "task-1", state: "proposed", payload: { ...heavy, epicId: "epic-1" } },
    { epic: { id: "epic-1", title: "E22", state: "proposed", hasLinkedContext: true } }
  );
  assert.equal(
    codes(linked).includes("context_not_linked"),
    false,
    "context linked once on the batch covers every ticket under it"
  );
});

// task_get has three return paths (no epic, epic with no rollup, epic with a
// rollup). The deepest one is what a worker in a batch actually hits, and it is
// the easy one to drop a field out of.
test("the warnings survive the epic-rollup branch of task_get", async () => {
  const { restore } = install({
    "/api/canvas/actions/task-1": () =>
      json({
        action: {
          id: "task-1",
          state: "approved",
          payload: { title: "Fix auth", body: MUSHY, epicId: "epic-1" },
        },
        linked: [],
        epic: { id: "epic-1", title: "E22", state: "approved", hasLinkedContext: false },
      }),
    "/api/canvas/epics": () =>
      json({
        epics: [
          {
            id: "epic-1",
            title: "E22",
            state: "approved",
            tasks: { total: 3, byState: { approved: 2, done: 1 } },
            done: [],
            returned: [],
            drained: false,
            summaryNeeded: false,
          },
        ],
        unepiced: { total: 0, byState: {} },
        unepicedReturned: [],
      }),
  });
  try {
    const res = (await handleFacadeTool(gateway(), "task_get", { id: "task-1" })) as any;
    assert.deepEqual(codes(res).sort(), ["no_done_condition", "no_surface_named"]);
    // …and the epic block it shares the answer with is still the deepened one.
    assert.equal(res.epic.openTasks, 2);
  } finally {
    restore();
  }
});

// ── 6. Finished work says nothing ────────────────────────────────────────────

test("a done or rejected ticket carries no warnings", async () => {
  for (const state of ["done", "failed", "rejected"]) {
    const res = await readTask({
      id: "task-1",
      state,
      payload: { title: "Fix auth", body: MUSHY },
    });
    assert.equal("quality" in res, false, `${state} is history, not something to fix`);
  }
});

test("an executing ticket is told to settle the questions before writing code", async () => {
  const res = await readTask({
    id: "task-1",
    state: "executing",
    payload: { title: "Fix auth", body: MUSHY },
  });
  assert.ok(codes(res).length > 0);
  assert.match(String(res._quality), /before you write code/i);
  assert.doesNotMatch(String(res._quality), /task_amend/);
});

// ── 7. context_not_linked measures DENSITY, not length (TDM-7) ───────────────
//
// The rule fired on `body.length > TICKET_CONTEXT_CHARS && !linked`, which is
// pure weight — and a coordinate brief is heavy for the right reason. A body
// that is mostly `path/file.go:123` IS the brief; there is no note it could
// have linked, so the advice ("link it instead of pasting it") had nothing to
// point at. What these pin is that the exemption is narrow: prose stays prose
// however many paths it name-drops, and both sides of the density bar are here.

/** TDM-7's calibration case, verbatim: TDM-1's real body — 1416 chars, a walk
 *  down one component naming 15 distinct coordinates and nothing else. */
const COORDINATE_BRIEF =
  "Surface: apps/web/src/components/TaskBoard.tsx only. Today only the bulk triage bar " +
  "(lines ~3583-3667, `bulkReason` textarea, ⌘/Ctrl+Enter submit) collects a reason; single " +
  "rejects never do. Add an optional-reason step, reusing the bulk bar's textarea pattern and " +
  "styling, to: (a) card-level `TriageControls` (~line 1021) — tapping Reject on a task opens " +
  "an inline reason strip (textarea + Reject submit + cancel) instead of firing `onReject()` " +
  "immediately (~1069-1076); (b) the epic two-step 'Confirm reject' strip (~1044-1058) — add " +
  "the textarea there; (c) the detail slide-over `confirmStrip` for reject (~4358-4383, " +
  "invoked ~4866) — add a textarea to the reject variant only (not delete). Reason stays " +
  "OPTIONAL everywhere — empty submit still rejects. Thread the string through `rejectOne` " +
  "(~2010), `reject` (~2021), and TaskDetail's `reject` (~4296) into the existing " +
  "`rejectAction(code, id, reason)` (apps/web/src/lib/api.ts:647 — no API changes needed). " +
  "Keep the `agent_task_rejected` analytics event and add a `with_reason` property mirroring " +
  "the batch event (~2233). Update the now-false header comment at ~999-1019 ('Neither path " +
  "takes a reason'). DONE WHEN: rejecting one task from card, epic strip, or detail panel can " +
  "carry a reason that shows in the existing 'Rejection reason' display (TaskBoard.tsx ~4804) " +
  "and TicketView; `cd apps/web && pnpm build` passes. Do not touch apps/api or apps/mcp-gateway.";

/** Prose with no coordinate in it, for padding a body out to a length. */
const FILLER =
  "the fence rejects a heartbeat from a lease that has been superseded, by generation rather " +
  "than by name, so a worker whose task has moved on cannot report into it ";

/** A body of exactly `length` chars carrying exactly `refs` distinct coordinates. */
function body(refs: number, length: number): string {
  const head = Array.from(
    { length: refs },
    (_, i) => `apps/api/internal/api/action_handler.go:${100 + i}`
  ).join(", ");
  let out = head;
  while (out.length < length) out += ` ${FILLER}`;
  return out.slice(0, Math.max(length, head.length));
}

/** Reads a heavy body with nothing linked on it or its epic — the firing case. */
async function heavy(text: string) {
  return readTask({
    id: "task-1",
    state: "proposed",
    payload: { title: "Thread the rejection reason through", body: text },
  });
}

test("a coordinate brief is not pasted context — TDM-1's body warns about nothing", async () => {
  assert.ok(COORDINATE_BRIEF.length > TICKET_CONTEXT_CHARS, "must be heavy enough to have fired");
  assert.equal(coordinateRefs(COORDINATE_BRIEF).length, 15);

  const res = await heavy(COORDINATE_BRIEF);
  assert.equal(
    codes(res).includes("context_not_linked"),
    false,
    "the map IS the brief — there is no note it could have linked instead"
  );
  // And nothing else took its place: a brief this specific is simply a good
  // ticket, so the read stays silent rather than swapping one warning for another.
  assert.equal("quality" in res, false, JSON.stringify(codes(res)));
});

test("prose stays prose however many paths it name-drops", async () => {
  // 1400 chars, two file mentions — one coordinate per ~700 chars. This is the
  // body the rule is FOR: the context is real, and it belongs in a linked note.
  const prose = `We should revisit how apps/api/internal/api/hub.go and the board in ` +
    `apps/web/src/components/TaskBoard.tsx came to disagree about presence. ${FILLER.repeat(9)}`;
  assert.ok(prose.length > TICKET_CONTEXT_CHARS);

  const res = await heavy(prose);
  assert.ok(codes(res).includes("context_not_linked"));
});

test("the density bar, from both sides", async () => {
  // Same eight coordinates. Under the bar (8 × 200 ≥ 1500) it is a brief; the
  // only thing that changes below is how much prose is wrapped around them.
  const tight = await heavy(body(8, 1500));
  assert.equal(codes(tight).includes("context_not_linked"), false);

  // 8 × 200 = 1600 < 1700: the same coordinates, now diluted. Kept under
  // TICKET_SPRAWL_CHARS so this is the context rule answering, not sprawl.
  const diluted = await heavy(body(8, 1700));
  assert.ok(codes(diluted).includes("context_not_linked"));
  assert.equal(codes(diluted).includes("may_exceed_one_sitting"), false);
});

test("one path repeated is repetition, not a map", async () => {
  // Thirty mentions, one distinct coordinate. Counting matches instead of
  // distinct refs would have handed this an exemption, and a body that repeats
  // itself is exactly the shape the rule exists to notice.
  const repeated = `apps/api/internal/api/action_handler.go:412 `.repeat(30);
  assert.equal(coordinateRefs(repeated).length, 1);
  assert.ok(repeated.length > TICKET_CONTEXT_CHARS);

  const res = await heavy(repeated);
  assert.ok(codes(res).includes("context_not_linked"));
});

test("the exemption's constants say what the comment says they say", () => {
  // 200 is TICKET_CONTEXT_CHARS / TICKET_COORDINATE_MIN_REFS, so the floor and
  // the density are the same bar at the length where the rule starts firing.
  // Retune one of the three and this fails rather than drifting quietly.
  assert.equal(
    TICKET_CONTEXT_CHARS / TICKET_COORDINATE_MIN_REFS,
    TICKET_COORDINATE_CHARS_PER_REF
  );

  // The floor on its own: five coordinates in a short body is a mention, not a
  // map, however dense. (Unreachable through the rule while the trigger is
  // 1200 chars — which is the point of keeping it.)
  const five = body(5, 400);
  assert.equal(coordinateRefs(five).length, 5);
  assert.equal(isCoordinateBrief(five), false);
  assert.equal(isCoordinateBrief(body(6, 400)), true);
});

test("a linked coordinate brief is still just linked", async () => {
  // The exemption is a second reason not to warn, never a reason to. The
  // pre-existing suppressions have to keep working underneath it.
  const res = await readTask(
    {
      id: "task-1",
      state: "proposed",
      payload: { title: "Thread the reason through", body: body(8, 1700), epicId: "epic-1" },
    },
    { epic: { id: "epic-1", title: "E22", state: "proposed", hasLinkedContext: true } }
  );
  assert.equal(codes(res).includes("context_not_linked"), false);
});

// ── 8. task_get as a worker's brief (TDM-36) ─────────────────────────────────
//
// Shape and sizes are those of a real answer (the Dreamscale workers' averaged
// 11k characters: 59% linked notes, 17% the epic's body, 13% the ticket's body);
// the text is filler.

const FILL = (n: number, word: string) => `${word} `.repeat(Math.ceil(n / (word.length + 1))).slice(0, n);

/** One ticket as the API returns it, with a note of its own and a note its epic links too. */
function briefFixture(state = "executing") {
  const action = {
    id: "11111111-2222-4333-8444-555555555555",
    kind: "action",
    type: "task",
    state,
    ticket: 48,
    ticketId: "TDM-48",
    proposedBy: "aaaaaaaa-2222-4333-8444-555555555555",
    approvedBy: "policy:auto",
    authoredBy: "agent:plan-orchestrator",
    claimedBy: "worker-a",
    claimedByAgentId: "bbbbbbbb-2222-4333-8444-555555555555",
    claimedAt: "2026-12-02T17:00:00.000000Z",
    createdAt: "2026-12-02T16:00:00.000000Z",
    updatedAt: "2026-12-02T17:00:00.000000Z",
    payload: {
      title: "In `apps/console/src/deploy/list.tsx`, list the deployments",
      body: `In \`apps/console/src/deploy/list.tsx\`: ${FILL(1300, "row")} Done when \`pnpm test\` passes.`,
      assignee: "agent",
      epicId: "epic-1",
      linkedIds: ["note-own", "note-shared"],
      claim: { holder: "worker-a", generation: 1, at: "2026-12-02T17:00:00Z" },
    },
  };
  const own = { id: "note-own", kind: "note", body: FILL(8400, "contract") };
  const shared = { id: "note-shared", kind: "note", body: FILL(3000, "shared") };
  return { action, linked: [own, shared], epic: { id: "epic-1", title: "Deployments", state: "approved", body: FILL(1850, "plan"), hasLinkedContext: true, linked: [shared] } };
}

async function readBrief(full: boolean, state = "executing") {
  const f = briefFixture(state);
  const was = process.env.TANDEM_FULL_TOOLS;
  if (full) process.env.TANDEM_FULL_TOOLS = "1";
  else delete process.env.TANDEM_FULL_TOOLS;
  const { restore } = install({
    "/api/canvas/actions/TDM-48": () => json(f),
    "/api/canvas/actions": () => json({ actions: [] }),
    "/api/canvas/epics/epic-1": () => json({ error: "not found" }, 404),
  });
  try {
    return { res: (await handleFacadeTool(gateway(), "task_get", { id: "TDM-48" })) as any, fixture: f };
  } finally {
    restore();
    if (was === undefined) delete process.env.TANDEM_FULL_TOOLS;
    else process.env.TANDEM_FULL_TOOLS = was;
  }
}

test("task_get returns the brief whole and the ticket's row without what a worker does not act on", async () => {
  const { res, fixture } = await readBrief(false);
  // The brief is whole: the ticket's body, its own note, the epic's body.
  assert.equal(res.action.payload.body, fixture.action.payload.body);
  assert.equal(res.action.payload.title, fixture.action.payload.title);
  assert.equal(res.epic.body, fixture.epic.body);
  assert.deepEqual(res.linked[0], fixture.linked[0]);
  // What a worker acts on is kept.
  assert.deepEqual([res.action.ticketId, res.action.state, res.action.claimedBy, res.action.id], ["TDM-48", "executing", "worker-a", fixture.action.id]);
  assert.deepEqual(res.action.payload.claim, fixture.action.payload.claim);
  // Provenance, timestamps and the copies are not in it.
  for (const k of ["kind", "type", "ticket", "proposedBy", "approvedBy", "authoredBy", "createdAt", "updatedAt", "claimedAt", "claimedByAgentId"]) assert.equal(k in res.action, false, k);
  for (const k of ["epicId", "linkedIds", "assignee"]) assert.equal(k in res.action.payload, false, k);
});

test("a note linked from the ticket and from its epic is sent once: whole under epic.linked, named by id under linked", async () => {
  const { res, fixture } = await readBrief(false);
  assert.deepEqual(res.epic.linked, [fixture.linked[1]]);
  assert.deepEqual(res.linked[1], { id: "note-shared", see: "epic.linked" });
  const text = JSON.stringify(res);
  assert.equal(text.split(fixture.linked[1].body).length - 1, 1, "the shared note's body is in the answer once");
  // The raw surface keeps the server's answer: both copies, every field.
  const raw = (await readBrief(true)).res;
  assert.equal(JSON.stringify(raw).split(fixture.linked[1].body).length - 1, 2);
  assert.equal(raw.action.proposedBy, fixture.action.proposedBy);
  assert.deepEqual(raw.action.payload.linkedIds, ["note-own", "note-shared"]);
  // Sizes, for the record: what the trims are worth on an answer of this shape.
  const [lean, full] = [text.length, JSON.stringify(raw).length];
  assert.ok(full - lean >= fixture.linked[1].body.length + 300, `lean ${lean}, raw ${full}`);
  if (process.env.TANDEM_PRINT_SIZES) console.log(`task_get fixture: raw ${full}, lean ${lean}, of which the note sent once ${fixture.linked[1].body.length}`);
});

test("the brief's trims leave the quality advice alone: an executing ticket has it, a finished one has none", async () => {
  const mushy = (state: string) => readTask({ id: "task-1", state, payload: { title: "Fix auth", body: MUSHY } });
  assert.ok(codes(await mushy("executing")).length > 0);
  for (const state of ["done", "failed", "rejected"]) {
    const res = await mushy(state);
    assert.equal(res.quality, undefined, state);
    assert.equal(res._quality, undefined, state);
  }
});
