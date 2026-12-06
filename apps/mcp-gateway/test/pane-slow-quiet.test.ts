/**
 * TDM-69: the pane shows the server's held fields (TDM-68) and the tickets it
 * stopped for going quiet (TDM-66). A Fleet row says how long a claim has been
 * held and, from 5 minutes, how long since its last report; a slow ticket says
 * `slow` in the warning colour; a ticket the server failed for going quiet is in
 * Recent as `TDM-7 stopped: no report for 30m` and counts in the header as
 * failed. A board answer without the fields draws as before.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: the flag-off path, as the other pane tests
import { test } from "node:test";
import assert from "node:assert/strict";

import { fleetEventsOf } from "../src/pane/fleet.js";
import { renderFrame } from "../src/pane/index.js";
import { initialUi, withState } from "../src/pane/keys.js";
import { headerBar, recentEntries, renderPane } from "../src/pane/render.js";
import { mapBoardAnswer, quietStopOf, ticketsOf, type PaneState, type PaneWorkingRow } from "../src/pane/state.js";
import { toneCode } from "../src/pane/theme.js";
import { NOW, PANE_FLEET_NOW, paneFleetState, paneRenderBoard, paneRenderState, paneRenderTicket } from "./pane-fixtures.js";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const visible = (s: string) => [...strip(s)].length;

/** board_status's in-flight row for TDM-7, from a server that sends the held fields, or from an older one. */
const inFlight = (fields: boolean) => ({
  id: "t-7",
  ticketId: "TDM-7",
  title: "Add billing",
  claimedBy: "worker-api",
  claimAgeMinutes: 11,
  lastProgress: { note: "wired the webhook" },
  ...(fields ? { heldMinutes: 42, quietMinutes: 11, slow: false, slowAfterMinutes: 45 } : {}),
});

const QUIET_ERROR = "no report from worker-api for 30 min: stopped by Tandem";

/** The board state with TDM-7 in flight as the answer maps it, and TDM-9 stopped for going quiet when `stopped`. */
function stateWith(working: PaneWorkingRow[], o: { stopped?: boolean } = {}): PaneState {
  const board = paneRenderBoard();
  const stopped = paneRenderTicket(9, "failed", "Send receipts", "e-board", { updatedAt: "2026-11-29T11:50:00Z", stopped: { minutes: 30, holder: "worker-api" } });
  const epics = board.tickets.epics.map((e) => (e.id === "e-board" && o.stopped ? { ...e, tickets: [...e.tickets, stopped] } : e));
  return { ...board, working, tickets: { ...board.tickets, epics } };
}

test("mapBoardAnswer takes the held fields; an answer without them maps as before", () => {
  const withFields = mapBoardAnswer({ inFlight: [inFlight(true), { ...inFlight(true), id: "t-8", ticketId: "TDM-8", slow: true }] }).working;
  assert.deepEqual(withFields[0], { taskId: "t-7", ticketId: "TDM-7", title: "Add billing", holder: "worker-api", minutesHeld: 42, quietMinutes: 11, lastProgress: "wired the webhook", stalled: false });
  assert.equal(withFields[1].slow, true);
  // An older server: the claim's age is the minutes, and nothing else is added.
  assert.deepEqual(mapBoardAnswer({ inFlight: [inFlight(false)] }).working[0], { taskId: "t-7", ticketId: "TDM-7", title: "Add billing", holder: "worker-api", minutesHeld: 11, lastProgress: "wired the webhook", stalled: false });
});

test("a failed ticket with the server's quiet error is stopped; any other failure is a plain one", () => {
  assert.deepEqual(quietStopOf(QUIET_ERROR), { minutes: 30, holder: "worker-api" });
  assert.deepEqual(quietStopOf("no report from agent for 31 min: stopped by Tandem"), { minutes: 31 });
  assert.equal(quietStopOf("tests failed"), undefined);
  const tickets = ticketsOf(
    [
      { id: "t-9", ticketId: "TDM-9", state: "failed", error: QUIET_ERROR, payload: { title: "Send receipts" } },
      { id: "t-10", ticketId: "TDM-10", state: "failed", error: "check failed", payload: { title: "Other" } },
    ],
    [],
    []
  );
  assert.deepEqual(tickets.loose[0].stopped, { minutes: 30, holder: "worker-api" });
  assert.equal(tickets.loose[1].stopped, undefined);
});

for (const width of [80, 200]) {
  test(`at ${width} columns: the Working row says held and quiet minutes, Recent lists the stopped ticket, the header counts it failed`, () => {
    const working = mapBoardAnswer({ inFlight: [inFlight(true)] }).working;
    const state = stateWith(working, { stopped: true });
    const lines = renderPane(state, { width, height: 60, color: false, now: NOW });
    for (const l of lines) assert.ok(visible(l) <= width, `too wide (${visible(l)}): ${JSON.stringify(l)}`);
    const text = lines.join("\n");
    // At 200 columns Working is in the side column, its title cut.
    assert.match(text, /TDM-7 {2}worker-api {2}42m · quiet 11m {2}Add bill/);
    assert.match(text, /TDM-9 stopped: no report for 30m/);
    const head = headerBar(state, { width });
    assert.match(head, /1 working · 1 failed/);
    // The pane's copy rule (pane-words.test.ts): none of these words on the screen.
    assert.doesNotMatch(`${text}\n${head}`, /\b(you|your|yours|what|where|why)\b/i);
  });

  test(`at ${width} columns: a slow ticket says slow in the warning colour; quiet under 5 minutes is not shown`, () => {
    const working: PaneWorkingRow[] = [{ taskId: "t-7", ticketId: "TDM-7", title: "Add billing", holder: "worker-api", minutesHeld: 50, quietMinutes: 3, slow: true, stalled: false }];
    const state = stateWith(working);
    const colored = renderPane(state, { width, height: 60, color: "truecolor", now: NOW });
    const plain = colored.map(strip).join("\n");
    assert.match(plain, /TDM-7 {2}worker-api {2}50m · slow {2}Add billing/);
    assert.ok(!/quiet 3m/.test(plain));
    assert.ok(colored.join("\n").includes(`\x1b[${toneCode("yellow", "truecolor")}mslow`), "slow in the warning colour");
  });

  test(`at ${width} columns: a Fleet card's border says held and quiet minutes and slow; an older server's card says the ticket alone`, () => {
    const fleet = paneFleetState();
    const fields = (r: PaneWorkingRow, i: number): PaneWorkingRow => ({ ...r, minutesHeld: 42, quietMinutes: 11, ...(i === 1 ? { slow: true as const } : {}) });
    const state: PaneState = { ...fleet, working: fleet.working.map(fields) };
    const ui = { ...withState(initialUi(), state), section: "working" as const };
    const lines = renderFrame(state, ui, { width, height: 60, color: "truecolor", frames: true, now: PANE_FLEET_NOW });
    for (const l of lines) assert.ok(visible(l) <= width, `too wide (${visible(l)}): ${JSON.stringify(l)}`);
    const plain = lines.map(strip).join("\n");
    // A card narrower than the whole line keeps the quiet minutes first, then the held ones, then `slow`.
    if (width === 80) {
      assert.match(plain, /TDM-1 42m · quiet 11m/, plain);
      assert.match(plain, /TDM-2 42m · quiet 11m · slow/);
    } else {
      assert.match(plain, /TDM-1 (42m · )?quiet 11m/, plain);
      assert.match(plain, /TDM-2 .*slow ─/);
    }
    assert.ok(lines.join("\n").includes(`\x1b[${toneCode("yellow", "truecolor")}mslow`), "slow in the warning colour");

    // The same fleet from an older server: the borders as they were, the ticket alone.
    const old = renderFrame(fleet, { ...withState(initialUi(), fleet), section: "working" as const }, { width, height: 60, color: false, frames: true, now: PANE_FLEET_NOW }).join("\n");
    assert.ok(!/quiet|slow/.test(old), "no held words without the fields");
    assert.match(old, /TDM-1 ─/);
  });
}

test("a board answer without the fields draws as before: the Working rows from the claim's age, no stopped row, no failed count", () => {
  const today = stateWith([{ taskId: "t-7", ticketId: "TDM-7", title: "Add billing", holder: "worker-api", minutesHeld: 11, lastProgress: "wired the webhook", stalled: false }]);
  const mapped = stateWith(mapBoardAnswer({ inFlight: [inFlight(false)] }).working);
  for (const width of [80, 200]) {
    assert.deepEqual(renderPane(mapped, { width, height: 60, color: false, now: NOW }), renderPane(today, { width, height: 60, color: false, now: NOW }));
    assert.doesNotMatch(headerBar(mapped, { width }), /failed/);
  }
  assert.equal(recentEntries(mapped).filter((e) => e.kind === "stopped").length, 0);
});

test("the Fleet's card for a ticket the server stopped reads as stopped, not as a task_complete that failed", () => {
  const fleet = paneFleetState();
  const tasks = [
    {
      id: "ft-1",
      ticketId: "TDM-1",
      state: "failed",
      error: "no report from fleet-alpha for 30 min: stopped by Tandem",
      createdAt: new Date(PANE_FLEET_NOW - 40 * 60_000).toISOString(),
      updatedAt: new Date(PANE_FLEET_NOW - 60_000).toISOString(),
      claimedBy: "fleet-alpha",
      payload: { title: "Fleet ticket 1", claim: { at: new Date(PANE_FLEET_NOW - 35 * 60_000).toISOString(), generation: 1 } },
    },
  ];
  const events = fleet.fleet!.events.filter((e) => e.actionId !== "ft-1");
  const state: PaneState = {
    ...fleet,
    working: fleet.working.filter((w) => w.taskId !== "ft-1"),
    fleet: { ...fleet.fleet!, events: [...events, ...paneEventsOf(tasks)] },
  };
  const ui = { ...withState(initialUi(), state), section: "working" as const };
  const text = renderFrame(state, ui, { width: 120, height: 60, color: false, frames: true, now: PANE_FLEET_NOW }).join("\n");
  assert.match(text, /stopped TDM-1/);
  assert.match(text, /no report for 30m/);
  assert.doesNotMatch(text, /task_complete TDM-1/);
});

function paneEventsOf(tasks: unknown[]) {
  return fleetEventsOf(tasks, [], []).filter((e) => e.verb === "completed");
}
