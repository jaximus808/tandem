/**
 * TDM-87: the top of a plan (PLAN heading, NOW, DESCRIPTION, HOW IT WILL
 * BEHAVE) taller than the view is scrolled one line per j before j moves on
 * to DECISIONS, and k comes back through the same lines. The PLAN heading
 * stays the cursor line the whole time, so exactly one cursor is on screen.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { renderFrame } from "../src/pane/index.js";
import { initialUi, reduceKey, withPlanBlock, withState, type PaneUi } from "../src/pane/keys.js";
import { renderPlanView } from "../src/pane/render.js";
import { BOX_INSET } from "../src/pane/theme.js";
import { ticketsOf, type PaneState, type PlanRead } from "../src/pane/state.js";

const tdm87Press = (ui: PaneUi, key: string) => reduceKey(ui, { name: key }).ui;

/** "Share a note", the largest plan fixture (as in test/pane-plan.test.ts): an epic chart, TDM-51 and TDM-52 with charts, TDM-53 without. */
const TDM87_EPIC = "Let a user share a note by email.\n\nStatechart: share a note by email\n  idle -> sending : share [has a recipient]\n  sending -> sent [final] : delivered\n  sending -> failed : bounced\n  failed -> sending : retry\n  failed -> idle : give up";
const TDM87_TICKETS = [
  { n: 51, title: "Share button", body: "Add a Share button to apps/web/src/NoteMenu.tsx.\n\nStatechart: the send form\n  closed -> open : click Share\n  open -> closed : cancel\n  open -> sent [final] : send\n\nDone when the form sends the note.\nCheck: `pnpm --filter web test`" },
  { n: 52, title: "Retry a bounced send", body: "Retry in apps/api/internal/share/retry.go.\n\nStatechart: retry\n  failed -> sending : retry\n  sending -> sent [final] : delivered\n  sending then failed when bounced\n  archived -> failed : restore\n\nDone when a bounced note is retried once.\nCheck: `go test ./internal/share`" },
  { n: 53, title: "Delivery log", body: "Log every send in apps/api/internal/share/log.go.\nDone when each send writes a line.\nCheck: `go test ./internal/share`" },
];

function tdm87Share(): { state: PaneState; read: PlanRead } {
  const epics = [{ id: "e-share", title: "Share a note", state: "proposed", counts: { proposed: 3 }, drained: false }];
  const tasks = TDM87_TICKETS.map((t) => ({ id: `t-${t.n}`, ticketId: `TDM-${t.n}`, ticket: t.n, state: "proposed", payload: { title: t.title, body: t.body, epicId: "e-share" } }));
  const tickets = ticketsOf(tasks, epics, [], [{ id: "e-share", payload: { title: "Share a note", body: TDM87_EPIC } }]);
  const state: PaneState = {
    canvas: { name: "Notes", code: "NOTESCOD", url: "" },
    code: "NOTESCOD",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 1, proposedTasks: 3 },
    working: [],
    epics,
    tickets,
    fires: [],
    rules: { file: "", active: [], retired: [], rules: [] },
    problems: [],
    readAt: "2026-11-29T12:00:00Z",
  };
  const read: PlanRead = { epic: { ok: true, id: "e-share", title: "Share a note", state: "proposed", body: TDM87_EPIC }, tickets: {} };
  for (const t of TDM87_TICKETS) {
    const check = /^check:\s*`([^`]+)`/im.exec(t.body)?.[1];
    read.tickets[`t-${t.n}`] = { ok: true, id: `t-${t.n}`, ticketId: `TDM-${t.n}`, title: t.title, state: "proposed", body: t.body, ...(check ? { check } : {}), progress: [], links: [] };
  }
  return { state, read };
}

const W = 80;
const H = 24;
const strip = (l: string) => l.replace(/\x1b\[[0-9;]*m/g, "");

test("at 80x24 in \"Share a note\" j scrolls the plan's top line by line, then puts DECISIONS on screen; k comes back through the same lines; one cursor after every press", () => {
  const { state, read } = tdm87Share();
  const plan = { epicId: "e-share", read, decisions: { hits: [] as [] } };
  const draw = (ui: PaneUi, height = H) => {
    const layout: { planBlock?: { more: number; step: number } } = {};
    const lines = renderFrame(state, ui, { width: W, height, color: false, frames: true, plan, layout }).map(strip);
    return { lines, ui: withPlanBlock(ui, layout.planBlock) };
  };
  /** The body lines drawn in the plan's box, without its edge. */
  const boxText = (lines: string[]) =>
    lines.flatMap((l) => {
      const m = /^│ {3}[┌│└┃] ?(.*?) *│$/.exec(l);
      return m ? [m[1]] : [];
    });
  const opened = { ...withState(initialUi(), state), section: "board" as const, plan: { epicId: "e-share", from: "board" as const, selected: 0 } };
  // The plan's top as the box draws it (the box is the screen's width less BOX_INSET): every line above DECISIONS and the blank before it.
  const { body, landmarks } = renderPlanView(state, plan, { width: W - BOX_INSET, inset: BOX_INSET });
  const decisionsAt = landmarks.find((m) => m.name === "DECISIONS")!.line;
  assert.deepEqual(landmarks.slice(0, 4).map((m) => m.name), ["EPIC", "NOW", "DESCRIPTION", "HOW IT WILL BEHAVE"]);
  const topLines = body.slice(0, decisionsAt - 1).map((l) => strip(l).trimEnd());
  /** Exactly one cursor: at the top the PLAN heading in the box's corner and nothing else marked; at a landmark one bar. */
  const oneCursor = (ui: PaneUi, lines: string[], how: string) => {
    const name = `${how}, at ${ui.plan?.at ?? "the top"}, ${ui.plan?.into ?? 0} in\n${lines.join("\n")}`;
    assert.equal(lines.length, H, name);
    const arrows = lines.filter((l) => l.includes("›")).length;
    const bars = lines.filter((l) => l.includes("┃")).length;
    if (!ui.plan?.at) {
      assert.ok(lines.some((l) => /┌ EPIC {2}Share a note/.test(l)), `the EPIC heading is the cursor line: ${name}`);
      assert.deepEqual([arrows, bars], [0, 0], `nothing else marked: ${name}`);
    } else assert.deepEqual([arrows, bars], [0, 1], `one bar at the landmark: ${name}`);
  };

  /** A box line shows a body line: the same text, or cut to the box and ending in `…`. */
  const shows = (box: string, line: string) => box === line || (box.endsWith("…") && line.startsWith(box.slice(0, -1)));
  /** The body lines a view at the top draws: between the PLAN heading (and its `↑` hint) and the `↓` hint. */
  const shownOf = (view: string[]) => {
    const down = view.findIndex((l) => /^↓ \d+ more line/.test(l));
    return view.slice(/^↑ \d+ more line/.test(view[1] ?? "") ? 2 : 0, down < 0 ? view.length : down);
  };

  let { ui, lines } = draw(opened);
  oneCursor(ui, lines, "opened");
  /** The views at the top, in order, to walk back through with k. */
  const views: string[][] = [boxText(lines)];
  // Before TDM-87 the first j went straight to DECISIONS: the top's lines below this first view were never drawn.
  const firstView = shownOf(views[0]);
  firstView.forEach((l, i) => assert.ok(shows(l, topLines[i]), `line ${i} at the top: ${l}`));
  const unreachableBefore = topLines.length - firstView.length;
  assert.ok(unreachableBefore > 0, "the top is taller than the view at 80x24");

  let presses = 0;
  while (!ui.plan?.at && presses < 200) {
    ({ ui, lines } = draw(tdm87Press(ui, "j")));
    oneCursor(ui, lines, `j ${++presses}`);
    if (ui.plan?.at) break;
    const view = boxText(lines);
    views.push(view);
    // The PLAN heading pinned first, the lines above the window counted, then the window: one more line of the top per j.
    assert.match(view[0], /^EPIC {2}Share a note/, `the heading stays: j ${presses}`);
    const shown = shownOf(view);
    const last = firstView.length + presses - 1;
    const cut = last - shown.length + 1;
    assert.equal(view[1], `↑ ${cut - 1} more line${cut - 1 === 1 ? "" : "s"}${/ · in /.test(view[1]) ? view[1].slice(view[1].indexOf(" · in ")) : ""}`, `the ↑ hint counts the lines above the window: j ${presses}`);
    shown.forEach((l, i) => assert.ok(shows(l, topLines[cut + i]), `j ${presses}: line ${cut + i} of the top, got ${l}`));
  }
  // One j per line: every line of the top was on screen before j left it.
  assert.equal(views.length - 1, unreachableBefore, "one j per line of the top below the first view");
  // The j after the top's last line: DECISIONS' landmark on screen, carrying the bar.
  assert.equal(ui.plan?.at, "DECISIONS");
  assert.ok(lines.some((l) => /┃ .*DECISIONS/.test(l)), `DECISIONS on screen with the bar:\n${lines.join("\n")}`);

  // k comes back through the same views, last first, to the top.
  for (let i = views.length - 1; i >= 0; i--) {
    ({ ui, lines } = draw(tdm87Press(ui, "k")));
    oneCursor(ui, lines, `k back to view ${i}`);
    assert.equal(ui.plan?.at, undefined);
    assert.deepEqual(boxText(lines), views[i], `k shows the same lines as j did, view ${i}`);
  }
  assert.equal(ui.plan?.into ?? 0, 0, "back at the very top");
  // One more k at the top stays there.
  ({ ui, lines } = draw(tdm87Press(ui, "k")));
  oneCursor(ui, lines, "k at the top");
  assert.deepEqual(boxText(lines), views[0]);
});
