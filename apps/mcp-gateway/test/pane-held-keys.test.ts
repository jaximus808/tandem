/**
 * TDM-81: a held-back ticket's card takes its listed keys, and the confirm or
 * prompt each key opens is drawn inside the frame, on its last rows.
 *
 * The owner's report (gateway 3.9.x, about 84x30): one held-back ticket under
 * an approved epic, "1 waiting", the card filling the pane; keys pressed on it
 * changed nothing he could see. The first test is the reproduction, at that
 * size, and records which of the three suspected causes holds.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import type { ProposalReason } from "../src/decisions.js";
import { renderFrame } from "../src/pane/index.js";
import { heldOnScreen, initialUi, reduceKey, withState, type KeyResult, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import type { PaneState } from "../src/pane/state.js";
import { paneRenderState } from "./pane-fixtures.js";

const HK_READ = "2026-12-05T12:00:00Z";
const HK_TITLE = "Prompt labels and notices in the pane drop the words: index.ts, keys.ts, approve.ts, reject.ts, boards.ts";
const HK_TARGET = { kind: "ticket" as const, id: "t-80", ref: "TDM-80", title: HK_TITLE };
const HK_SIZES: [number, number][] = [
  [84, 30],
  [84, 50],
];

/** A key as readline gives it: a capital letter is the lowercase name, shifted. */
function hkKey(k: string): PaneKey {
  if (k === "←") return { name: "left" };
  if (k === "→") return { name: "right" };
  if (k === "enter") return { name: "return", sequence: "\r" };
  if (/^[A-Z]$/.test(k)) return { name: k.toLowerCase(), sequence: k, shift: true };
  return { name: k, sequence: k };
}

const hkPress = (ui: PaneUi, ...keys: string[]) => keys.reduce<KeyResult>((r, k) => reduceKey(r.ui, hkKey(k)), { ui });

/** An ask rule tripped on one quoted line of the ticket's text: the owner's `pane-words`, worded here without the six words. */
const hkReason = (line: string): ProposalReason => ({
  source: "rule",
  kind: "lines",
  name: line,
  text: line,
  verdict: "ask",
  reason: "A rule names it.",
  ruleId: "pane-words",
  say: "Pane text names the thing. Ask before a line addresses the reader.",
});

/**
 * One held-back ticket under an approved epic, as the owner's board had it:
 * nothing else waits, so the card is the Waiting section's only content and
 * there is no row under it. `lines`: how many quoted lines tripped the rule.
 */
function hkHeldState(lines = 1): PaneState {
  const row = (n: number, state: string, title: string, extra: object = {}) => ({ id: `t-${n}`, ticketId: `TDM-${n}`, title, state, epicId: "e-pane", hasCheck: true, ...extra });
  const tickets = [
    row(58, "done", "Section names"),
    row(59, "done", "Headings drop the words"),
    row(60, "executing", "Confirms are two lines", { holder: "worker-60", minutesHeld: 12, stalled: false }),
    row(61, "approved", "The row cursor"),
    row(80, "proposed", HK_TITLE, { requiresApproval: true }),
  ];
  const quoted = ["Answer:", "h todo", "Match on", "Typed", "Started alone", "Under Waiting"].slice(0, lines);
  return {
    canvas: { name: "Tandem", code: "HELDKEYS", url: "" },
    code: "HELDKEYS",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: {
      questions: [],
      proposedEpics: 0,
      proposedTasks: 1,
      proposedTickets: [{ id: "t-80", ticketId: "TDM-80", title: HK_TITLE, held: true, epicId: "e-pane", body: "Surface: apps/mcp-gateway/src/pane.\nDone when the words test passes.\nCheck: `pnpm test`" }],
    },
    working: [{ taskId: "t-60", ticketId: "TDM-60", title: "Confirms are two lines", holder: "worker-60", minutesHeld: 12, stalled: false }],
    epics: [{ id: "e-pane", title: "Pane: fewer words", state: "approved", counts: { done: 2, executing: 1, approved: 1, proposed: 1 }, drained: false }],
    tickets: { epics: [{ id: "e-pane", title: "Pane: fewer words", state: "approved", tickets }], loose: [] },
    fires: [],
    problems: [],
    readAt: HK_READ,
    heldReasons: { "t-80": quoted.map(hkReason) },
    repoRoot: "/Users/owner/work/agentcanvas",
  } as unknown as PaneState;
}

/** Two held-back tickets under one approved epic: one card, for the epic. */
function hkHeldEpicState(): PaneState {
  const s = hkHeldState();
  const second = { id: "t-81", ticketId: "TDM-81", title: "Held card keys", held: true as const, epicId: "e-pane", body: "Surface: keys.ts." };
  const rows = s.tickets!.epics[0].tickets;
  return {
    ...s,
    waitingOnYou: { ...s.waitingOnYou, proposedTasks: 2, proposedTickets: [...s.waitingOnYou.proposedTickets!, second] },
    tickets: { ...s.tickets!, epics: [{ ...s.tickets!.epics[0], tickets: [...rows, { id: "t-81", ticketId: "TDM-81", title: second.title, state: "proposed", epicId: "e-pane", hasCheck: true, requiresApproval: true }] }] },
  } as PaneState;
}

const hkFrame = (s: PaneState, ui: PaneUi, [width, height]: [number, number]) => renderFrame(s, ui, { width, height, color: false, frames: true, feed: "live", now: Date.parse(HK_READ) });

/** The decision card's own lines in a frame: from its top corner to its bottom one. */
function hkCard(frame: string[]): string[] {
  const top = frame.findIndex((l) => l.includes("┌ "));
  const end = frame.findIndex((l, i) => i > top && l.includes("└ "));
  assert.ok(top >= 0 && end > top, `the card is whole in the frame:\n${frame.join("\n")}`);
  return frame.slice(top, end + 1);
}

/** The keys the card lists: each choice's key (`y  APPROVE`), then the keys on its last line (`←/→ next decision · i details`). */
function hkListedKeys(card: string[]): string[] {
  const keys: string[] = [];
  for (const l of card) {
    const choice = /[┌│└] (\S+) {2}[A-Z][A-Z ,']+/.exec(l);
    if (choice) keys.push(choice[1]);
  }
  const last = card[card.length - 1].replace(/^.*└ /, "").replace(/│\s*$/, "").trim();
  for (const part of last.split(" · ")) {
    const k = part.trim().split(" ")[0];
    if (k === "←/→") keys.push("←", "→");
    else if (/^\d-\d$/.test(k)) keys.push(k[0], k[2]);
    else if (k) keys.push(k);
  }
  return keys;
}

test("reproduction at 84x30: a held-back card with Waiting focused takes y, its confirm is in the frame, and no row holds the cursor", () => {
  const s = hkHeldState();
  const ui = withState(initialUi(), s);
  const frame = hkFrame(s, ui, [84, 30]);
  const text = frame.join("\n");
  assert.equal(frame.length, 30);
  assert.match(frame[0], /1 waiting/);
  assert.match(text, /Waiting {2}1 held back/);
  assert.match(text, /TICKET DECISION 1 of 1 {2}TDM-80/);
  // Case 3 (another row holds the cursor) does not hold: Waiting has the focus, there is no row under the card, and the card's keys are live.
  assert.equal(ui.section, "waiting");
  assert.deepEqual(ui.approvals, []);
  assert.deepEqual(heldOnScreen(ui), HK_TARGET);
  // Case 1 (the key is not handled) does not hold: y is taken.
  const y = hkPress(ui, "y");
  assert.equal(y.ui.mode, "approve");
  // Case 2 (the confirm is drawn off the frame) does not hold: it is the frame's last two rows.
  const after = hkFrame(s, y.ui, [84, 30]);
  assert.equal(after.length, 30);
  assert.deepEqual(after.slice(-2).map((l) => l.trimEnd()), ['Approve TDM-80 "Prompt labels and notices…" into the ready queue. No rule is saved.', "y approve · any key cancels"]);
  // What the owner saw instead: before this change, y sent the approval at once and the only trace was a footer notice.
  // The confirm makes the key's effect visible on the card's own screen, as Y and N already did.
});

for (const lines of [1, 6]) {
  for (const size of HK_SIZES) {
    const at = `${size[0]}x${size[1]}, ${lines === 1 ? "one thing tripped" : `${lines} things tripped`}`;

    test(`held-back card at ${at}: y, then y; n; Y; N each act on the card with no key before them, inside the frame`, () => {
      const s = hkHeldState(lines);
      const ui = withState(initialUi(), s);
      const card = hkCard(hkFrame(s, ui, size)).join("\n");
      // Every choice is on screen: a short screen shrinks what tripped first, never the keys.
      for (const k of [/│ y {2}APPROVE/, /│ n {2}REJECT/, /│ Y {2}APPROVE, ALWAYS ALLOW/, /│ N {2}REJECT, ALWAYS DENY/]) assert.match(card, k);

      const y = hkPress(ui, "y");
      const confirm = hkFrame(s, y.ui, size);
      assert.equal(confirm.length, size[1]);
      assert.match(confirm[size[1] - 2], /^Approve TDM-80 "Prompt labels.*" into the ready queue\. No rule is saved\./);
      assert.match(confirm[size[1] - 1], /^y approve · any key cancels/);
      assert.equal(y.intent, undefined, "nothing is sent on the first y");
      assert.deepEqual(hkPress(ui, "y", "y").intent, { type: "approve", target: HK_TARGET });
      assert.equal(hkPress(ui, "y", "x").intent, undefined, "any other key cancels");

      const n = hkFrame(s, hkPress(ui, "n").ui, size);
      assert.match(n[size[1] - 1], /^Reason: █ {2}enter rejects it · esc cancels/);
      assert.match(n.slice(-4).join("\n"), /Rejecting TDM-80/);

      const Y = hkFrame(s, hkPress(ui, "Y").ui, size);
      assert.match(Y[size[1] - 2], new RegExp(`^Approve TDM-80 and save ${lines === 1 ? "an allow rule" : `${lines} allow rules`} in agentcanvas`));
      assert.match(Y[size[1] - 1], /^y approve · any key cancels/);
      assert.deepEqual(hkPress(ui, "Y", "y").intent, { type: "approve", target: HK_TARGET, always: true });

      const N = hkFrame(s, hkPress(ui, "N").ui, size);
      assert.match(N[size[1] - 1], /^Reason, saved as the rule's sentence: █/);
    });

    test(`held-back card at ${at}: every key the card lists changes the frame`, () => {
      const s = hkHeldState(lines);
      const ui = withState(initialUi(), s);
      const before = hkFrame(s, ui, size);
      const listed = hkListedKeys(hkCard(before));
      assert.ok(listed.includes("y") && listed.includes("n"), `keys listed: ${listed.join(" ")}`);
      for (const k of listed) assert.notDeepEqual(hkFrame(s, hkPress(ui, k).ui, size), before, `${k} changes the frame`);
    });
  }
}

test("i on a held-back ticket's card shows the ticket, each thing that tripped and its text, not an empty selection", () => {
  const s = hkHeldState(2);
  const ui = hkPress(withState(initialUi(), s), "i").ui;
  const text = hkFrame(s, ui, [84, 50]).join("\n");
  assert.doesNotMatch(text, /Nothing selected/);
  assert.match(text, /\n {2}Ticket +TDM-80 Prompt labels/);
  assert.equal((text.match(/\n {2}Tripped +ask · rule pane-words: Pane text names the thing/g) ?? []).length, 2);
  assert.match(text, /\n {2}Text +Surface: apps\/mcp-gateway\/src\/pane\./);
});

for (const size of HK_SIZES) {
  test(`held-back epic's card at ${size[0]}x${size[1]}: y asks inside the frame, y then y approves the epic, and every listed key changes the frame`, () => {
    const s = hkHeldEpicState();
    const ui = withState(initialUi(), s);
    const before = hkFrame(s, ui, size);
    assert.match(before.join("\n"), /EPIC DECISION 1 of 1 {2}Pane: fewer words/);
    const confirm = hkFrame(s, hkPress(ui, "y").ui, size);
    assert.match(confirm[size[1] - 2], /^Approve epic "Pane: fewer words" and release its 2 proposed tickets/);
    assert.match(confirm[size[1] - 1], /^y approve · any key cancels/);
    assert.deepEqual(hkPress(ui, "y", "y").intent, { type: "approve", target: { kind: "epic", id: "e-pane", title: "Pane: fewer words", proposed: 2, refs: ["TDM-80", "TDM-81"] } });
    const listed = hkListedKeys(hkCard(before));
    assert.deepEqual(listed, ["y", "i"]);
    for (const k of listed) assert.notDeepEqual(hkFrame(s, hkPress(ui, k).ui, size), before, `${k} changes the frame`);
  });

  test(`landing question's card at ${size[0]}x${size[1]}: every listed key changes the frame or sends its answer, and Enter's prompt is in the frame`, () => {
    const s = paneRenderState({ readAt: HK_READ });
    const ui = withState(initialUi(), s);
    const before = hkFrame(s, ui, size);
    const listed = hkListedKeys(hkCard(before));
    // TDM-86: y and n answer this landing once; Y and N, listed because a rule can be saved for both things, save one.
    assert.deepEqual(listed, ["y", "Y", "n", "N", "enter", "←", "→", "1", "2", "i", "u"]);
    for (const k of listed) {
      const out = hkPress(ui, k);
      assert.ok(out.intent || hkFrame(s, out.ui, size).join("\n") !== before.join("\n"), `${k} changes the frame or sends`);
    }
    assert.equal(hkPress(ui, "y").intent, undefined, "y asks first");
    const once = hkFrame(s, hkPress(ui, "y").ui, size);
    assert.deepEqual(once.slice(-2).map((l) => l.trimEnd()), ["Let TDM-7 land once, all 2 lines. No rule is saved.", "y allow once · any key cancels"]);
    assert.deepEqual(hkPress(ui, "y", "y").intent, { type: "answer", ids: ["q-1a2b3c4d", "q-3c4d5e6f"], answer: { verdict: "allow", once: true } });
    assert.deepEqual(hkPress(ui, "Y").intent, { type: "answer", ids: ["q-1a2b3c4d", "q-3c4d5e6f"], answer: { verdict: "allow" } });
    const words = hkFrame(s, hkPress(ui, "enter").ui, size);
    assert.match(words[size[1] - 1], /█/, "the prompt for an answer in words is the frame's last row");
  });
}

test("the confirms y and Y open on a held-back card name the thing, without the six words", () => {
  const s = hkHeldState(6);
  for (const key of ["y", "Y"]) {
    const confirm = hkFrame(s, hkPress(withState(initialUi(), s), key).ui, [84, 30]).slice(-2).join("\n");
    assert.match(confirm, /^Approve TDM-80/);
    assert.doesNotMatch(confirm, /\b(you|your|yours|what|where|why)\b/i, confirm);
  }
});
