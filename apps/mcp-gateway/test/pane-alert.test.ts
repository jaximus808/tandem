/**
 * The pane going off: which reloads are alerts, the exact bytes the live screen
 * writes for them, and the "new" marks. Pure functions only: no terminal, no
 * files, no server.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { alertBytes, alertsFor, markAlerts, NO_MARKS, notifications, NOTIFY_MAX, seenOnKey, type PaneAlert } from "../src/pane/alert.js";
import { parsePaneArgs } from "../src/pane/index.js";
import { renderPane } from "../src/pane/render.js";
import type { PaneState, PaneWorkingRow } from "../src/pane/state.js";
import type { DecisionQuestion, RuleFire } from "../src/vcs.js";

const NOW = "2026-11-29T12:00:00Z";
const NO_TMUX = { quiet: false, env: {} };

function paneAlertQuestion(id: string, ticketId: string, title: string, kind: string, name: string): DecisionQuestion {
  return {
    id,
    key: `k-${id}`,
    status: "open",
    question: `${ticketId} "${title}": new ${kind} ${name}. Allow it?`,
    repo: "/Users/owner/work/shop",
    branch: "tandem/shop",
    ticket: { taskId: `task-${ticketId}`, ticketId, title },
    about: { source: "detector", kind, name, file: "package.json" },
    askedAt: "2026-11-29T11:00:00Z",
  };
}

const paneAlertFire = (minute: number, ruleId: string, verdict: RuleFire["verdict"], ticket = 3): RuleFire => ({
  at: `2026-11-29T11:${String(minute).padStart(2, "0")}:00Z`,
  ruleId,
  verdict,
  repo: "/Users/owner/work/shop",
  taskId: `t-${ticket}`,
  ticketId: `TDM-${ticket}`,
});

const paneAlertWorking = (n: number, stalled: boolean): PaneWorkingRow => ({
  taskId: `t-${n}`,
  ticketId: `TDM-${n}`,
  title: `Work for TDM-${n}`,
  holder: "worker-search",
  minutesHeld: 20,
  stalled,
});

function paneAlertState(over: Partial<PaneState> = {}, questions: DecisionQuestion[] = []): PaneState {
  return {
    canvas: { name: "Shop", code: "SHOPCODE", url: "" },
    code: "SHOPCODE",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions, proposedEpics: 0, proposedTasks: 0 },
    working: [],
    epics: [],
    fires: [],
    problems: [],
    readAt: NOW,
    ...over,
  };
}

const billing = paneAlertQuestion("q-bill0001", "TDM-7", "Add billing", "dependency", "stripe");

test("one event per new question; none on the first load, the same state twice, or an answered question", () => {
  const before = paneAlertState();
  const after = paneAlertState({}, [billing]);
  assert.deepEqual(alertsFor(null, after), [], "the first load is not news");

  const events = alertsFor(before, after);
  assert.equal(events.length, 1);
  const e = events[0] as Extract<PaneAlert, { kind: "question" }>;
  assert.equal(e.kind, "question");
  assert.equal(e.ref, "TDM-7", "names the ticket");
  assert.equal(e.question.id, "q-bill0001", "and the question");
  assert.deepEqual(notifications(events), ["Tandem: TDM-7 Add billing wants a new dependency."]);

  assert.deepEqual(alertsFor(after, after), [], "the same state twice");
  assert.deepEqual(alertsFor(after, before), [], "answering removes a question: never an event");
});

test("a new deny fire is an event by its identity, not the list's length; allow and ask fires are not", () => {
  const twenty = Array.from({ length: 20 }, (_, i) => paneAlertFire(i, `rule-${i}`, "deny"));
  // Capped at 20: one new fire pushes the oldest out, so the length does not change.
  const shifted = [...twenty.slice(1), paneAlertFire(30, "factory-sdk", "deny")];
  const events = alertsFor(paneAlertState({ fires: twenty }), paneAlertState({ fires: shifted }));
  assert.deepEqual(events.map((e) => (e.kind === "refused" ? e.fire.ruleId : e.kind)), ["factory-sdk"]);

  const quiet = alertsFor(paneAlertState({ fires: twenty }), paneAlertState({ fires: [...twenty, paneAlertFire(31, "allow-zod", "allow"), paneAlertFire(32, "ask-db", "ask")] }));
  assert.deepEqual(quiet, []);
});

test("a claim that just went stalled is an event, except when the board was not there before", () => {
  const live = paneAlertState({ working: [paneAlertWorking(12, false)] });
  const stalled = paneAlertState({ working: [paneAlertWorking(12, true)] });
  assert.deepEqual(alertsFor(live, stalled).map((e) => [e.kind, e.ref]), [["stalled", "TDM-12"]]);
  assert.deepEqual(alertsFor(stalled, stalled), [], "still stalled is not news");

  // The board coming back must not replay its stalled claims; local questions still count.
  const offline = paneAlertState({ canvas: null, offline: true, boardError: "down" });
  const back = paneAlertState({ working: [paneAlertWorking(12, true)] }, [billing]);
  assert.deepEqual(alertsFor(offline, back).map((e) => e.kind), ["question"]);
  assert.deepEqual(alertsFor(paneAlertState({ canvas: null }), back).map((e) => e.kind), ["question"], "no canvas before: the same");
});

test("the bytes: one bell per reload, one OSC 9 per ticket, tmux passthrough, and nothing with --quiet", () => {
  const one = alertsFor(paneAlertState(), paneAlertState({}, [billing]));
  assert.equal(alertBytes(one, NO_TMUX), "\x07\x1b]9;Tandem: TDM-7 Add billing wants a new dependency.\x07");

  const files = [
    paneAlertQuestion("q-file0001", "TDM-21", "File attachments", "env", "S3_BUCKET"),
    paneAlertQuestion("q-file0002", "TDM-21", "File attachments", "env", "S3_SECRET_KEY"),
  ];
  const two = alertsFor(paneAlertState(), paneAlertState({}, files));
  assert.equal(two.length, 2, "two events");
  assert.equal(alertBytes(two, NO_TMUX), "\x07\x1b]9;Tandem: TDM-21 File attachments wants 2 new secrets.\x07", "one bell, one notification");

  const refused = alertsFor(paneAlertState(), paneAlertState({ fires: [paneAlertFire(40, "factory-sdk", "deny")] }));
  assert.equal(alertBytes(refused, NO_TMUX), "\x07\x1b]9;Tandem: TDM-3 landing refused by your rule factory-sdk in shop.\x07");
  assert.equal(
    alertBytes(refused, { quiet: false, env: { TMUX: "/tmp/tmux-501/default,1234,0" } }),
    "\x07\x1bPtmux;\x1b\x1b]9;Tandem: TDM-3 landing refused by your rule factory-sdk in shop.\x07\x1b\\",
    "inside tmux: the bell as is, the notification wrapped with its ESC doubled"
  );

  const stalled = alertsFor(paneAlertState({ working: [paneAlertWorking(12, false)] }), paneAlertState({ working: [paneAlertWorking(12, true)] }));
  assert.deepEqual(notifications(stalled), ["Tandem: TDM-12 Work for TDM-12 stalled: no report from worker-search."]);

  const all = [...one, ...two, ...refused, ...stalled];
  const loud = alertBytes(all, NO_TMUX);
  assert.equal(loud.split("\x07").length - 1, 1 + 3, "one bell, and a terminator for each of 3 notifications");
  assert.match(loud, /\x1b\]9;Tandem: 2 more things need you\.\x07$/, "past 3, the rest are counted");
  assert.equal(alertBytes(all, { quiet: true, env: {} }), "", "--quiet: no bell, no notification");
  assert.equal(alertBytes([], NO_TMUX), "", "nothing new: nothing written");
  assert.equal(parsePaneArgs(["--quiet"]).quiet, true);
});

test("a hostile ticket title or rule id cannot end the sequence or reach the terminal", () => {
  const title = `Pwn\x07\x1b]9;owned\x1b\\\x1b[2J\r\nnext\x9c${"A".repeat(300)}`;
  const q = paneAlertQuestion("q-evil0001", "TDM-66", title, "dependency", "left-pad");
  const fire = { ...paneAlertFire(50, "x\x1b]9;y\x07\x1b\\z", "deny", 66), ticketId: "TDM-66\x1b[31m" };
  const events = alertsFor(paneAlertState(), paneAlertState({ fires: [fire] }, [q]));

  for (const text of notifications(events)) {
    assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(text), `no control characters: ${JSON.stringify(text)}`);
    assert.ok([...text].length <= NOTIFY_MAX, `cut to ${NOTIFY_MAX}`);
  }
  assert.equal(notifications(events)[0], `Tandem: TDM-66 Pwn ]9;owned \\ [2J next ${"A".repeat(NOTIFY_MAX - 40)}…`);
  assert.equal(notifications(events)[1], "Tandem: TDM-66 [31m landing refused by your rule x ]9;y \\z in shop.");

  const bytes = alertBytes(events, NO_TMUX);
  // Only the pane's own bytes: a bell, then per notification ESC ] 9 ; ... BEL.
  assert.equal(bytes.split("\x1b").length - 1, 2, "one ESC per notification");
  assert.equal(bytes.split("\x07").length - 1, 3, "the bell and two terminators");
  assert.match(bytes, /^\x07\x1b\]9;[^\x00-\x1f\x7f-\x9f]+\x07\x1b\]9;[^\x00-\x1f\x7f-\x9f]+\x07$/);
});

test("new things are marked on screen: a card until it has been on screen, rows until the next key", () => {
  const receipts = paneAlertQuestion("q-recv0001", "TDM-9", "Send receipts", "env", "POSTMARK_TOKEN");
  const before = paneAlertState({ working: [paneAlertWorking(12, false)], fires: [paneAlertFire(10, "allow-zod", "allow")] }, [billing]);
  const after = paneAlertState(
    { working: [paneAlertWorking(12, true)], fires: [paneAlertFire(10, "allow-zod", "allow"), paneAlertFire(55, "factory-sdk", "deny")] },
    [billing, receipts]
  );
  const marks = markAlerts(NO_MARKS, alertsFor(before, after));
  const screen = (card: number, fresh = marks) => renderPane(after, { width: 100, card, color: false, now: NOW, fresh }).join("\n");

  const first = screen(0);
  assert.match(first, /1 of 2 +\+1 new +TDM-7/, "on another card: there is a new one behind it");
  assert.match(first, /TDM-12 +worker-search +20m +new +stalled/);
  // Recent rows read as what happened; with no rules in this state the rule is named by its id.
  assert.match(first, /refused +TDM-3 +shop +factory-sdk/);
  assert.match(first, / new +refused +TDM-3 +shop +factory-sdk/, "the refused landing is marked");
  assert.match(first, /50m ago {7}allowed +TDM-3 +shop +allow-zod/, "a fire not new keeps the column blank");
  assert.match(screen(1), /2 of 2 +new +TDM-9/, "the new card itself");

  // A key on card 1 (TDM-7): the rows are seen, the TDM-9 card is not yet.
  const keyed = seenOnKey(marks, "task-TDM-7");
  assert.deepEqual(keyed, { cards: ["task-TDM-9"], working: [], fires: [] });
  assert.doesNotMatch(screen(0, keyed), /\bnew +(stalled|refused)/);
  assert.match(screen(0, keyed), /1 of 2 +\+1 new +TDM-7/);
  // Flipped to TDM-9 and pressed a key there: nothing is new any more.
  assert.deepEqual(seenOnKey(keyed, "task-TDM-9"), { cards: [], working: [], fires: [] });
  const seen = screen(1, seenOnKey(keyed, "task-TDM-9"));
  assert.match(seen, /2 of 2 +TDM-9/);
  assert.doesNotMatch(seen, /\+\d+ new|\bnew +(stalled|refused)/);
});

test("a check's new question rings with its repo and branch; a refused check says what it refused, never a landing; the mark finds its card", () => {
  const checkQ = (id: string, kind: string, name: string): DecisionQuestion => ({
    ...paneAlertQuestion(id, "x", "x", kind, name),
    ticket: undefined,
    branch: "main",
    from: { kind: "worktree", branch: "main" },
    question: `shop on main, uncommitted work: new ${kind} ${name}. Allow it?`,
  });
  const qs = [checkQ("q-chk00001", "dependency", "stripe"), checkQ("q-chk00002", "env", "STRIPE_SECRET_KEY")];
  const asked = alertsFor(paneAlertState(), paneAlertState({}, qs));
  assert.deepEqual(notifications(asked), ["Tandem: shop on main wants a new dependency and a new secret."]);
  const marks = markAlerts(NO_MARKS, asked);
  assert.match(renderPane(paneAlertState({}, qs), { width: 80, fresh: marks, now: NOW }).join("\n"), /DECISION 1 of 1 {2}new {2}shop on main/);

  const fire = (minute: number, from: RuleFire["from"], range?: string): RuleFire => ({
    at: `2026-11-29T11:${minute}:00Z`, ruleId: "factory-sdk", verdict: "deny", repo: "/Users/owner/work/shop", branch: "main", from, ...(range ? { range } : {}),
  });
  const fires = [fire(50, "staged"), fire(51, "worktree"), fire(52, "range", "main..feature"), paneAlertFire(53, "factory-sdk", "deny")];
  const lines = notifications(alertsFor(paneAlertState(), paneAlertState({ fires })));
  assert.deepEqual(lines, [
    "Tandem: shop on main: commit refused by your rule factory-sdk.",
    "Tandem: shop on main: uncommitted work refused by your rule factory-sdk.",
    "Tandem: 2 more things need you.",
  ]);
  assert.deepEqual(notifications(alertsFor(paneAlertState(), paneAlertState({ fires: [fires[2]] }))), ["Tandem: shop on main: range main..feature refused by your rule factory-sdk."]);
  assert.deepEqual(notifications(alertsFor(paneAlertState(), paneAlertState({ fires: [fires[3]] }))), ["Tandem: TDM-3 landing refused by your rule factory-sdk in shop."]);
});
