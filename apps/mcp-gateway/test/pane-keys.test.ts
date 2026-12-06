/**
 * `tdmcli pane`: the key reducer, the flags, and the paths that need no
 * terminal (--once, --line, and the live screen asked for without one). The CLI
 * runs against a port nothing listens on, never :7891, and TANDEM_DECISIONS
 * points at a temp dir, so ~/.tandem is never read.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { boardTarget, GG_MS, initialUi, KEYMAPS, openPrompt, reduceKey, withBoardList, withRows, withState, withViewRows, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { parsePaneArgs, PaneUsageError, renderFrame } from "../src/pane/index.js";
import { renderPane } from "../src/pane/render.js";
import type { PaneState, PaneTicketRow } from "../src/pane/state.js";
import { writeQuestions } from "../src/vcs.js";

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const press = (ui: PaneUi, ...keys: (string | PaneKey)[]) =>
  keys.reduce<{ ui: PaneUi; intent?: unknown }>((r, k) => reduceKey(r.ui, typeof k === "string" ? { name: k } : k), { ui });

const paneKeysUi = () => withRows(initialUi(), { waiting: 2, board: 0, working: 3, recent: 0, rules: 4 });

test("up/down and j/k move over a section's rows, then on into the next section and back; they stop at the very top and bottom", () => {
  const ui = paneKeysUi(); // waiting 2, board 0, working 3, recent 0, rules 4
  const at = (u: PaneUi) => [u.section, u.selected];
  assert.deepEqual(at(press(ui, "k").ui), ["waiting", 0], "up at the very top stays");
  assert.deepEqual(at(press(ui, "j").ui), ["waiting", 1]);
  assert.deepEqual(at(press(ui, "down", "up").ui), ["waiting", 0]);

  // The bottom row of Waiting: down goes on to the Board (no rows), and down again straight through it.
  const board = press(ui, "j", "j").ui;
  assert.deepEqual(at(board), ["board", 0]);
  assert.deepEqual(at(press(board, "down").ui), ["working", 0], "an empty section passes straight through, landing on the next one's first row");
  assert.deepEqual(at(press(board, "up").ui), ["waiting", 1], "and up from it lands on the previous section's last row");
  assert.deepEqual(at(press(board, "j", "k").ui), ["board", 0], "up from a first row goes back");

  const working = press(board, "j").ui;
  assert.deepEqual(at(press(working, "j", "j").ui), ["working", 2]);
  assert.deepEqual(at(press(working, "j", "j", "j").ui), ["recent", 0], "past the last of 3 rows: the next section");
  assert.deepEqual(at(press(working, "j", "j", "j", "j").ui), ["rules", 0], "Recent is empty: straight through to Rules");
  assert.deepEqual(at(press(working, "j", "j", "j", "j", "up", "up").ui), ["working", 2], "back up lands on Working's last row");

  const rules = press(ui, { name: "tab", shift: true }).ui;
  assert.deepEqual(at(press(rules, "j", "j", "j").ui), ["rules", 3]);
  assert.deepEqual(at(press(rules, "j", "j", "j", "j", "down").ui), ["rules", 3], "the last section's last row: down does nothing, no wrap");

  // Tab and shift-tab are as they were.
  assert.deepEqual(at(press(ui, "j", "tab").ui), ["board", 0]);
  // A reload that leaves fewer rows pulls the selection back in.
  const deep = press(working, "j", "j").ui;
  assert.equal(withRows(deep, { waiting: 2, board: 0, working: 1, recent: 0, rules: 4 }).selected, 0);
});

test("inside a ticket open in full, a plan or a card with a picked line, up/down stay there; arrowing away from a card and back answers and picks nothing", () => {
  const state = paneKeysBoard();
  const board = press(withState(initialUi(), state), "tab").ui;
  const first = press(board, "k", "k", "k", "k").ui;
  assert.equal(first.boardKey, "epic:e-open", "the Board's first row: the epic in motion, before the finished one");
  assert.equal(press(first, "k").ui.section, "waiting", "up from the Board's first row goes back to Waiting");
  // The Board starts on TDM-4, the executing ticket.
  const open = press(board, "i").ui;
  assert.equal(open.boardOpen, "t-4");
  const scrolled = press(open, "down", "down", "down", "up").ui;
  assert.deepEqual([scrolled.section, scrolled.boardOpen, scrolled.boardScroll], ["board", "t-4", 2], "down and up scroll the open ticket");
  assert.deepEqual([press(open, "up", "up", "k").ui.section, press(open, "up").ui.boardScroll], ["board", 0], "and up at its top stays in it");
  // The ticket closed, back on TDM-4: down to TDM-5, the finished epic (unfolded while selected) and its two tickets, the Board's last rows, then on to the next section.
  const closed = press(open, "escape").ui;
  assert.deepEqual([press(closed, "j").ui.section, press(closed, "j").ui.boardKey], ["board", "ticket:t-5"]);
  assert.deepEqual([press(closed, "j", "j").ui.boardKey, press(closed, "j", "j", "j", "j").ui.boardKey], ["epic:e-done", "ticket:t-2"]);
  assert.equal(press(closed, "j", "j", "j", "j", "j").ui.section, "working");

  // A card with two lines: 2 picks the second; up/down then stay under Waiting.
  const waiting = { ...paneKeysUi(), cards: [{ taskId: "t-a", ids: ["q-a1", "q-a2"] }] };
  const picked = press(waiting, { name: "2", sequence: "2" }).ui;
  assert.equal(picked.picked, 1);
  assert.deepEqual([press(picked, "down", "down", "down").ui.section, press(picked, "up").ui.section], ["waiting", "waiting"]);
  // No pick: down past the rows leaves for the Board and up comes back; the card, its lines and the picks are as they were.
  const away = press(waiting, "down", "down").ui;
  assert.equal(away.section, "board");
  const back = press(away, "up").ui;
  assert.deepEqual([back.section, back.selected], ["waiting", 1]);
  assert.deepEqual([back.card, back.picked, back.cards, back.marked], [waiting.card, waiting.picked, waiting.cards, waiting.marked]);
  assert.deepEqual(press(back, "y", "y").intent, { type: "answer", ids: ["q-a1", "q-a2"], answer: { verdict: "allow", once: true } }, "the whole card, as before");
  assert.equal(press(away, "y").intent, undefined, "y on the Board answers nothing");
});

test("nvim movement in a section list, the board list and an open document: gg and G, Ctrl-d/u half the rows shown, Ctrl-f/b and PageDown/Up a page; a prompt types g; Ctrl-d never quits", () => {
  const g: PaneKey = { name: "g", sequence: "g" };
  const G: PaneKey = { name: "g", sequence: "G", shift: true };
  const ctrl = (c: string): PaneKey => ({ name: c, ctrl: true, sequence: String.fromCharCode(c.charCodeAt(0) - 96) });
  /** Keys at times (ms): gg is two g within GG_MS. */
  const keys = (ui: PaneUi, ...ks: [PaneKey, number?][]) => ks.reduce((u, [k, t]) => reduceKey(u, k, t ?? 0).ui, ui);

  // A section list: Rules, 30 rules, the screen showing 10 rows.
  const rules = withViewRows({ ...withRows(initialUi(), { waiting: 2, board: 0, working: 0, recent: 0, rules: 30 }), section: "rules" }, 10);
  const sel = (u: PaneUi) => u.selected;
  assert.equal(sel(keys(rules, [G])), 29, "G: the last row");
  assert.equal(sel(keys(rules, [G], [g, 1000], [g, 1000 + GG_MS])), 0, "gg: the first row");
  assert.equal(sel(keys(rules, [G], [g, 1000], [g, 1000 + GG_MS + 1])), 29, "a second g too late does nothing");
  assert.deepEqual(keys(rules, [G], [g, 5]).selected, 29, "a lone g does nothing else");
  assert.equal(sel(keys(rules, [ctrl("d")])), 5, "Ctrl-d: half of the 10 rows shown");
  assert.equal(sel(keys(rules, [ctrl("d")], [ctrl("d")], [ctrl("u")])), 5, "Ctrl-u: back half");
  assert.equal(sel(keys(rules, [ctrl("f")], [{ name: "pagedown" }])), 20, "Ctrl-f and PageDown: a page");
  assert.equal(sel(keys(rules, [G], [ctrl("b")], [{ name: "pageup" }])), 9);
  assert.deepEqual([sel(keys(rules, [{ name: "end" }])), sel(keys(rules, [G], [{ name: "home" }]))], [29, 0]);
  // At a section's edge, Ctrl-d goes on into the next section, as down does.
  const waiting = withViewRows(withRows(initialUi(), { waiting: 2, board: 0, working: 3, recent: 0, rules: 4 }), 10);
  assert.deepEqual([keys(waiting, [ctrl("d")]).section, sel(keys(waiting, [ctrl("d")]))], ["waiting", 1], "as far as the edge first");
  assert.equal(keys(waiting, [ctrl("d")], [ctrl("d")]).section, "board");

  // The board list: headings and boards as one list.
  const read = { ok: true as const, boards: Array.from({ length: 12 }, (_, i) => ({ code: `BRD${String(i).padStart(5, "0")}`, name: `board ${String(i).padStart(2, "0")}`, updatedAt: "2026-11-30T12:00:00Z" })) };
  const list = withViewRows(withBoardList({ ...initialUi(), boards: {} }, read, { readAt: Date.parse("2026-12-01T12:00:00Z") }), 10);
  const on = (u: PaneUi) => u.boards?.selected;
  assert.equal(on(list), "BRD00000");
  assert.equal(on(keys(list, [G])), "BRD00011");
  assert.equal(on(keys(list, [G], [g, 50], [g, 100])), "group:week", "gg: the first row, a heading");
  // By boards: 10 rows shown is a 14-row screen, two rows a board, so half of it is 2 boards.
  assert.equal(on(keys(list, [ctrl("d")])), "BRD00002");
  assert.equal(on(keys(list, [ctrl("f")])), "BRD00005", "a page: 5 boards");
  assert.equal(on(keys(list, [ctrl("d")], [ctrl("u")])), "BRD00000");

  // An open document: g is its own (top in one press), so gg is the same; G its end; Ctrl-d half the rows.
  const doc = withViewRows({ ...initialUi(), docs: { open: { id: "d1", name: "Notes", scroll: 0 } } }, 10);
  const scroll = (u: PaneUi) => u.docs?.open?.scroll;
  assert.equal(scroll(keys(doc, [G])), Number.MAX_SAFE_INTEGER, "G: the end (the screen keeps it at the last line)");
  assert.equal(scroll(keys(doc, [ctrl("d")], [ctrl("d")])), 10);
  assert.equal(scroll(keys(doc, [ctrl("d")], [g, 0])), 0, "one g: the top, as before");
  assert.equal(scroll(keys(doc, [ctrl("d")], [g, 0], [g, 1])), 0, "gg: the same");

  // A prompt: g and G type, Ctrl-d and the page keys do nothing.
  const typing = openPrompt(rules, "Filter", { kind: "filter" });
  const typed = keys(typing, [g], [g, 1], [G], [ctrl("d")], [{ name: "pagedown" }], [{ name: "end" }]);
  assert.deepEqual([typed.mode, typed.prompt?.text, typed.selected], ["prompt", "ggG", 0]);

  // Ctrl-d never quits; Ctrl-c still does.
  for (const u of [rules, list, doc, typing, { ...initialUi(), home: { selected: 0 } }]) {
    assert.equal(reduceKey(u, ctrl("d")).intent, undefined);
    assert.deepEqual(reduceKey(u, ctrl("c")).intent, { type: "quit" });
  }
});

test("tab and shift-tab cycle the five sections, wrapping, and start at the first row", () => {
  const ui = press(paneKeysUi(), "j").ui;
  assert.equal(ui.selected, 1);
  const next = press(ui, "tab", "tab").ui;
  assert.deepEqual([next.section, next.selected], ["working", 0]);
  assert.deepEqual(
    ["tab", "tab", "tab", "tab", "tab"].map((_, i) => press(ui, ...Array(i + 1).fill("tab")).ui.section),
    ["board", "working", "recent", "rules", "waiting"],
    "tab goes through all five, the Board right after Waiting, then wraps"
  );
  assert.equal(press(ui, { name: "tab", shift: true }).ui.section, "rules", "shift-tab goes back, wrapping");
  const rules = press(ui, { name: "tab", shift: true }).ui;
  assert.equal(press(rules, "j", "j", "j", "j", "j").ui.selected, 3, "j moves over the 4 rules and stops at the last");
  assert.equal(press(ui, "i").ui.expanded, true, "i expands the row");
  assert.equal(press(ui, "i", "i").ui.expanded, false, "and again collapses it");
  assert.equal(press(ui, "return").ui.expanded, false, "enter no longer does: it answers a card in words");
});

test("left/right and h/l flip cards, wrapping; a number picks one line; esc un-picks", () => {
  const ui = {
    ...paneKeysUi(),
    cards: [
      { taskId: "t-a", ids: ["q-a1", "q-a2"] },
      { taskId: "t-b", ids: ["q-b1"] },
      { taskId: "t-c", ids: ["q-c1"] },
    ],
  };
  assert.equal(press(ui, "right").ui.card, 1);
  assert.equal(press(ui, "l", "l", "l").ui.card, 0, "right wraps");
  assert.equal(press(ui, "left").ui.card, 2, "left wraps");
  assert.equal(press(ui, "h", "right").ui.card, 0);
  assert.equal(press(ui, "right").ui.selected, 0, "flipping is not j/k: the row selection stays");
  assert.equal(press(ui, "j").ui.card, 0, "and j/k do not flip");

  assert.equal(press(ui, "2").ui.picked, 1);
  assert.equal(press(ui, "2", "2").ui.picked, undefined, "the same number again un-picks");
  assert.equal(press(ui, "3").ui.picked, undefined, "no line 3 on this card");
  assert.equal(press(ui, "2", "escape").ui.picked, undefined);
  assert.equal(press(ui, "2", "right").ui.picked, undefined, "flipping drops the pick");
  assert.equal(press(ui, "right", "1").ui.picked, undefined, "a one-line card has nothing to pick");
  assert.deepEqual(press(ui, "right", "y", "y").intent, { type: "answer", ids: ["q-b1"], answer: { verdict: "allow", once: true } });
});

test("q and Ctrl-C quit; a plain c opens the app chart, not a quit; an unbound key does nothing", () => {
  const ui = paneKeysUi();
  assert.deepEqual(press(ui, "q").intent, { type: "quit" });
  assert.deepEqual(press(ui, { name: "c", ctrl: true }).intent, { type: "quit" });
  assert.deepEqual(press(ui, "c").intent, { type: "appChart" });
  const x = press(ui, "x");
  assert.equal(x.intent, undefined);
  assert.equal(x.ui, ui, "an unbound key returns the same ui");
});

test("r is bound in no mode: the pane changes by itself, there is nothing to reload", () => {
  for (const [mode, table] of Object.entries(KEYMAPS)) assert.ok(!("r" in table), `r is not in the ${mode} table`);
  const ui = paneKeysUi();
  const r = press(ui, { name: "r", sequence: "r" });
  assert.equal(r.intent, undefined);
  assert.equal(r.ui, ui, "r in browse changes nothing");
});

test("flags: unknown ones and bad values are usage errors", () => {
  assert.deepEqual(parsePaneArgs(["--code", "abc", "--interval=5", "--once"]), {
    code: "abc",
    interval: 5,
    once: true,
    line: false,
    quiet: false,
    open: false,
    help: false,
  });
  assert.throws(() => parsePaneArgs(["--nope"]), PaneUsageError);
  assert.throws(() => parsePaneArgs(["--interval", "0"]), PaneUsageError);
  assert.throws(() => parsePaneArgs(["--code"]), PaneUsageError);
  assert.throws(() => parsePaneArgs(["--once", "--line"]), PaneUsageError);
});

/** A loopback port with nothing listening on it. */
async function paneKeysClosedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address() as net.AddressInfo;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

test("--once, --line and the live screen without a terminal print, quietly, and exit 0", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pane-keys-")));
  const env = { ...process.env, TANDEM_DECISIONS: path.join(root, "decisions.json"), API_URL: `http://127.0.0.1:${await paneKeysClosedPort()}` };
  writeQuestions(
    {
      questions: [
        {
          id: "q-pane0001",
          key: "k-1",
          status: "open",
          question: `TDM-3 "Add billing": new dependency stripe (package.json). Allow it?`,
          repo: "/work/shop",
          branch: "tandem/shop",
          ticket: { taskId: "task-3", ticketId: "TDM-3", title: "Add billing" },
          about: { source: "detector", kind: "dependency", name: "stripe", file: "package.json" },
          askedAt: "2026-11-29T11:00:00Z",
        },
      ],
    },
    env
  );
  const pane = (...args: string[]) =>
    spawnSync(path.join(PKG_DIR, "node_modules", ".bin", "tsx"), ["src/index.ts", "pane", "--code", "PANEKEYS", ...args], {
      cwd: PKG_DIR,
      env,
      input: "", // piped stdin: not a terminal
      encoding: "utf8",
    });

  const once = pane("--once");
  assert.equal(once.status, 0, once.stderr);
  assert.match(once.stdout, /DECISION 1 of 1 +TDM-3 Add billing\n +│ in shop/, "the question card");
  assert.match(once.stdout, /│ NEW\n +│ +package +stripe +package\.json/);
  assert.match(once.stdout, /│ ALLOW ONCE\n/, "the outcomes, worded without keys");
  assert.doesNotMatch(once.stdout, /│ (y|Y|n|N|enter) {2}|u undo|←\/→|i details/, "no key hints in a snapshot");
  assert.match(once.stdout, /OFFLINE/);
  assert.doesNotMatch(once.stdout, /needs a terminal/);
  assert.ok(!once.stdout.includes("\x1b"), "a plain snapshot");

  const line = pane("--line");
  assert.equal(line.status, 0, line.stderr);
  assert.equal(line.stdout, "board offline · 1 waiting\n");

  const live = pane();
  assert.equal(live.status, 0, live.stderr);
  assert.match(live.stdout, /stripe +package\.json/);
  assert.match(live.stdout, /The live screen needs a terminal/);

  for (const r of [once, line, live]) assert.doesNotMatch(r.stdout + r.stderr, /\[tandem\]/, "no request log");
});

// ── the Board ──

function paneKeysTicket(n: number, state: string, title: string, epicId: string, holder?: string): PaneTicketRow {
  return { id: `t-${n}`, ticketId: `TDM-${n}`, title, state, epicId, hasCheck: false, ...(holder ? { holder, minutesHeld: 5, stalled: false } : {}) };
}

/** A finished epic (TDM-1, TDM-2) and an open one (TDM-3 to TDM-5). */
function paneKeysBoard(open = [3, 4, 5]): PaneState {
  const titles: Record<number, string> = { 3: "Export the plan", 4: "Reject with a reason", 5: "Plan view" };
  const done = [1, 2].map((n) => paneKeysTicket(n, "done", `Gate step ${n}`, "e-done"));
  const live = open.map((n) => paneKeysTicket(n, n === 4 ? "executing" : "approved", titles[n], "e-open", n === 4 ? "worker-bot" : undefined));
  return {
    canvas: { name: "Keys", code: "KEYSCODE", url: "" },
    code: "KEYSCODE",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 },
    working: [],
    epics: [
      { id: "e-done", title: "Finished", state: "approved", counts: { done: 2 }, drained: true },
      { id: "e-open", title: "Open work", state: "approved", counts: {}, drained: false },
    ],
    tickets: {
      epics: [
        { id: "e-done", title: "Finished", state: "approved", tickets: done },
        { id: "e-open", title: "Open work", state: "approved", tickets: live },
      ],
      loose: [],
    },
    fires: [],
    rules: { file: "", active: [], retired: [], rules: [] },
    problems: [],
    readAt: "2026-11-29T12:00:00Z",
  };
}

const paneKeysType = (ui: PaneUi, text: string) => [...text].reduce((u, ch) => reduceKey(u, { name: ch, sequence: ch }).ui, ui);

test("on the Board j/k move over epic headings and tickets; a finished epic unfolds while selected; i folds an epic; the selection survives a state replace", () => {
  const state = paneKeysBoard();
  let ui = press(withState(initialUi(), state), "tab").ui;
  assert.deepEqual([ui.boardKey, ui.selected], ["ticket:t-4", 2], "it starts on the executing ticket: open heading, TDM-3, TDM-4; the finished epic is listed after");
  assert.deepEqual(boardTarget(press(ui, "k", "k").ui), { kind: "epic", id: "e-open", state: "approved", title: "Open work" });
  assert.deepEqual(boardTarget(ui), { kind: "ticket", id: "t-4", state: "executing", ref: "TDM-4", title: "Reject with a reason" });
  const screen = (u: PaneUi) => renderPane(state, { width: 60, section: "board", board: { selected: u.boardKey, folds: u.boardFolds }, color: false }).join("\n");
  assert.ok(!screen(ui).includes("TDM-1"), "the finished epic is folded");

  const onDone = press(ui, "j", "j").ui;
  assert.equal(onDone.boardKey, "epic:e-done");
  assert.match(screen(onDone), /TDM-1 +● done/, "selected, the finished epic shows its tickets");
  assert.deepEqual(press(onDone, "j").ui.boardKey, "ticket:t-1", "and j goes into them");

  const folded = press(ui, "k", "k", "i").ui;
  assert.equal(folded.boardFolds["e-open"], true);
  assert.ok(!screen(folded).includes("TDM-3"), "i on a heading folds it");
  assert.equal(press(folded, "i").ui.boardFolds["e-open"], false, "and again unfolds it");

  // TDM-3 leaves the board: the selection stays on TDM-4, at its new index.
  const kept = withState(ui, paneKeysBoard([4, 5]));
  assert.deepEqual([kept.boardKey, kept.selected], ["ticket:t-4", 1]);
  // TDM-4 leaves: the selection moves to the row now where it was.
  const near = withState(ui, paneKeysBoard([3, 5]));
  assert.deepEqual([near.boardKey, near.selected], ["ticket:t-5", 2]);

  // The answer keys act on a card, and none is on screen here.
  assert.equal(press(ui, "y").intent, undefined);
  assert.equal(press(ui, "return").ui.mode, "browse");
});

test("/ on the Board filters the tickets as typed, by ref, title or holder; Esc closes an open ticket first, then clears the filter", () => {
  const state = paneKeysBoard();
  const board = press(withState(initialUi(), state), "tab").ui;
  const view = (u: PaneUi) =>
    renderPane(state, { width: 60, section: "board", board: { selected: u.boardKey, folds: u.boardFolds, filter: u.mode === "prompt" ? u.prompt?.text : u.boardFilter }, color: false }).join("\n");

  const typing = paneKeysType(press(board, { name: "/", sequence: "/" }).ui, "plan");
  assert.equal(typing.mode, "prompt");
  const text = view(typing);
  assert.match(text, /  Board {2}filter: plan · 2 of 5 tickets/);
  assert.match(text, /TDM-3 +● ready +Export the plan/);
  assert.match(text, /TDM-5 +● ready +Plan view/);
  assert.ok(!/TDM-4 |Finished/.test(text), "a ticket that does not match, and an epic with none, are gone");
  assert.match(view(paneKeysType(press(board, { name: "/", sequence: "/" }).ui, "worker-bot")), /TDM-4 +● executing/, "the holder matches");
  assert.match(view(paneKeysType(press(board, { name: "/", sequence: "/" }).ui, "tdm-2")), /TDM-2 +● done/, "the ref matches, and a finished epic is not folded under a filter");

  const kept = press(typing, "return").ui;
  assert.deepEqual([kept.mode, kept.boardFilter], ["browse", "plan"]);
  // TDM-4, where the selection was, does not match: the selection is on the first ticket listed.
  assert.equal(kept.boardKey, "ticket:t-3");
  const open = press(kept, "i").ui;
  assert.equal(open.boardOpen, "t-3");
  const first = press(open, "escape").ui;
  assert.deepEqual([first.boardOpen, first.boardFilter, first.boardKey], [undefined, "plan", "ticket:t-3"], "the first Esc closes the ticket");
  const second = press(first, "escape").ui;
  assert.deepEqual([second.boardFilter, second.boardKey], [undefined, "ticket:t-3"], "the second clears the filter, on the same ticket");
  assert.equal(press(typing, "escape").ui.boardFilter, undefined, "Esc in the prompt clears it too");
});

test("space picks and un-picks proposed ticket rows under Waiting; with picks, A and X act on them all; Esc drops them", () => {
  const state: PaneState = {
    canvas: { name: "Shop", code: "KEYCODE1", url: "" },
    code: "KEYCODE1",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: {
      questions: [],
      proposedEpics: 1,
      proposedTasks: 3,
      proposedTickets: [1, 2, 3].map((n) => ({ id: `t-${n}`, ticketId: `TDM-${n}`, title: `Ticket ${n}` })),
    },
    working: [],
    epics: [{ id: "e-1", title: "Search", state: "proposed", counts: { proposed: 2 }, drained: false }],
    fires: [],
    problems: [],
    readAt: "2026-11-29T12:00:00Z",
  };
  const SPACE: PaneKey = { name: "space", sequence: " " };
  const A: PaneKey = { name: "a", sequence: "A", shift: true };
  const X: PaneKey = { name: "x", sequence: "X", shift: true };
  const ui = withState(initialUi(), state);
  assert.deepEqual(press(ui, SPACE).ui.marked, [], "an epic row cannot be picked");
  const two = press(ui, "j", SPACE, "j", "j", SPACE).ui;
  assert.deepEqual(two.marked, ["t-1", "t-3"]);
  assert.deepEqual(press(two, SPACE).ui.marked, ["t-1"], "space again un-picks");
  // A acts on the picks, not the selected row; y sends one batch intent.
  const asked = press(two, "k", A).ui;
  assert.deepEqual([asked.mode, asked.batch?.verb, asked.batch?.tickets.map((t) => t.ref)], ["batch", "approve", ["TDM-1", "TDM-3"]]);
  assert.deepEqual(press(asked, "y").intent, {
    type: "batch",
    verb: "approve",
    tickets: [
      { id: "t-1", ref: "TDM-1", title: "Ticket 1" },
      { id: "t-3", ref: "TDM-3", title: "Ticket 3" },
    ],
  });
  assert.deepEqual([press(asked, "n").ui.mode, press(asked, "n").intent, press(asked, "n").ui.marked], ["browse", undefined, ["t-1", "t-3"]], "a cancel keeps the picks");
  // X asks one reason for all, then asks; an empty reason does nothing.
  const reason = press(two, X).ui;
  assert.equal(reason.prompt?.purpose.kind, "batchReason");
  assert.equal(press(reason, "return").ui.mode, "prompt");
  const typed = [..."Later."].reduce((u, c) => reduceKey(u, { name: c.toLowerCase(), sequence: c }).ui, reason);
  const sent = press(press(typed, "return").ui, "y").intent as { type: string; verb: string; reason: string; tickets: unknown[] };
  assert.deepEqual([sent.type, sent.verb, sent.reason, sent.tickets.length], ["batch", "reject", "Later.", 2]);
  // Esc drops every pick; elsewhere space does nothing; a pick whose row left goes.
  assert.deepEqual(press(two, "escape").ui.marked, []);
  assert.deepEqual(press(two, "tab", "escape").ui.marked, ["t-1", "t-3"], "Esc in another section leaves them");
  assert.deepEqual(press(ui, "tab", SPACE).ui.marked, []);
  const later = withState(two, { ...state, waitingOnYou: { ...state.waitingOnYou, proposedTickets: state.waitingOnYou.proposedTickets!.slice(0, 2) } });
  assert.deepEqual(later.marked, ["t-1"]);
  // The rows show which are picked and how many.
  const lines = renderPane(state, { width: 80, marked: two.marked, selected: 1 }).join("\n");
  assert.match(lines, /Waiting {2}2 picked · 1 epic to approve/);
  assert.match(lines, /› ● task {2}TDM-1 {2}Ticket 1\n {2}○ task {2}TDM-2 {2}Ticket 2\n {2}● task {2}TDM-3/);
  assert.match(lines, /A approves the 2 picked · X rejects them, with one reason/);
});

// ── number keys jump to a section, and inside a plan to a block (TDM-63) ──

/** paneKeysBoard with TDM-4, the executing ticket, carrying a chart: Behaviour draws a machine, so 3 is a stop. */
function paneKeysCharted(): PaneState {
  const state = paneKeysBoard();
  const epics = state.tickets!.epics.map((e) => (e.id === "e-open" ? { ...e, tickets: e.tickets.map((t) => (t.id === "t-4" ? { ...t, charts: 1 } : t)) } : e));
  return { ...state, tickets: { ...state.tickets!, epics } };
}
const paneKeysPlain = (lines: string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));

test("1 to 6 move the focus to Waiting, Board, Behaviour, Fleet, Recent and Rules; each heading shows its number", () => {
  const state = paneKeysCharted();
  const sections = ["waiting", "board", "behave", "working", "recent", "rules"] as const;
  const fromWaiting = withState(initialUi(), state);
  const fromRules = press(fromWaiting, "6").ui;
  assert.equal(fromRules.section, "rules");
  for (const [i, section] of sections.entries()) {
    for (const from of [fromWaiting, fromRules]) {
      const r = press(from, String(i + 1));
      assert.equal(r.ui.section, section, `${i + 1} from ${from.section}`);
      assert.equal(r.intent, undefined);
    }
  }
  // As tab lands: Behaviour on the plan it draws, the Board on its selected row.
  assert.equal(press(fromWaiting, "3").ui.behave?.epicId, "e-open");
  assert.equal(press(fromRules, "2").ui.boardKey, "ticket:t-4");
  // 7 to 9 name no section.
  for (const k of ["7", "8", "9"]) assert.equal(press(fromRules, k).ui, fromRules, `${k} does nothing`);

  const lines = paneKeysPlain(renderFrame(state, fromWaiting, { width: 80, height: 50, color: false, frames: true, behave: {} }));
  for (const [n, name] of [[1, "Waiting"], [2, "Board"], [3, "Behaviour"], [4, "Fleet"], [5, "Recent"], [6, "Rules"]] as const) {
    assert.ok(lines.some((l) => new RegExp(`^[╭├─]─ ${n} ${name}\\b`).test(l)), `${n} ${name}:\n${lines.join("\n")}`);
  }
  assert.match(lines.at(-1)!, /tab\/1-6 section/);
});

test("3 does nothing while Behaviour is not shown, and the other numbers keep theirs", () => {
  const state = paneKeysBoard(); // no ticket carries a chart: no machine is drawn
  const ui = press(withState(initialUi(), state), "5").ui;
  assert.equal(ui.section, "recent");
  assert.equal(press(ui, "3").ui, ui, "3 changes nothing");
  assert.deepEqual(["4", "6", "2", "1"].map((k) => press(ui, k).ui.section), ["working", "rules", "board", "waiting"]);
  const lines = paneKeysPlain(renderFrame(state, ui, { width: 80, height: 40, color: false, frames: true, behave: {} }));
  assert.ok(!lines.some((l) => /3 Behaviour/.test(l)), "no heading numbered 3");
  assert.ok(lines.some((l) => /^[╭─]─ 4 Fleet\b/.test(l)) && lines.some((l) => /^[╭─]─ 6 Rules\b/.test(l)));
});

test("inside a plan 1 to n jump to its blocks in the order drawn: 2 puts TOUCHES at the top of the window, as j lands on it", () => {
  const state = paneKeysBoard();
  const plan = press(withState(initialUi(), state), "2", "p").ui;
  assert.equal(plan.plan?.epicId, "e-open");
  const draw = (ui: PaneUi) => paneKeysPlain(renderFrame(state, ui, { width: 80, height: 16, color: false, frames: true, plan: { epicId: "e-open", decisions: { hits: [] } } }));
  // No After: line: FLOW is one line and no stop, so the blocks are DECISIONS, TOUCHES, TICKETS.
  assert.deepEqual(["1", "2", "3"].map((k) => press(plan, k).ui.plan?.at), ["DECISIONS", "TOUCHES", "tickets"]);
  assert.equal(press(plan, "4").ui, plan, "no fourth block");
  const touches = press(plan, "2").ui;
  assert.deepEqual(touches.plan, press(plan, "j", "j").ui.plan, "the same place two j reach");
  assert.equal(touches.section, "board", "the focus stays on the plan");
  const lines = draw(touches);
  const box = lines.findIndex((l) => l.includes("┌"));
  assert.match(lines[box], /┌ ↑ \d+ more lines · in TOUCHES/);
  assert.match(lines[box + 1], /┃ 2 TOUCHES/, `TOUCHES at the top:\n${lines.join("\n")}`);
  // Each block head shows its number; the section headings show none while the numbers are the plan's.
  const top = draw(plan);
  const decisions = draw(press(plan, "1").ui);
  assert.ok(decisions.some((l) => /┃ 1 DECISIONS/.test(l)), decisions.join("\n"));
  assert.ok(draw(press(plan, "3").ui).some((l) => /│ 3 TICKETS/.test(l)));
  assert.ok(!top.some((l) => /─ \d (Waiting|Board|Fleet|Recent|Rules)/.test(l)), "no section number over a plan");
  assert.match(top.at(-1)!, /1-3 block/);
  // A ticket open from the plan: the numbers do nothing.
  const open = press(touches, "3", "i").ui;
  assert.ok(open.plan?.open);
  assert.equal(press(open, "1").ui, open);
});

test("with a card of several lines open, 2 still picks line 2 and no heading shows a number; a card of one line leaves the numbers to the sections", () => {
  const state = paneKeysBoard();
  const ui = { ...withState(initialUi(), state), cards: [{ taskId: "t-a", ids: ["q-a1", "q-a2", "q-a3"] }, { taskId: "t-b", ids: ["q-b1"] }] };
  assert.equal(ui.section, "waiting");
  const two = press(ui, "2").ui;
  assert.deepEqual([two.section, two.picked], ["waiting", 1], "2 picks line 2");
  assert.deepEqual([press(ui, "6").ui.section, press(ui, "6").ui.picked], ["waiting", undefined], "6: no line 6 and no jump");
  const lines = paneKeysPlain(renderFrame(state, ui, { width: 80, height: 40, color: false, frames: true }));
  assert.ok(!lines.some((l) => /─ \d (Waiting|Board|Fleet|Recent|Rules)/.test(l)), lines.join("\n"));
  assert.match(lines.at(-1)!, /tab section/);
  assert.doesNotMatch(lines.at(-1)!, /1-6/);
  // The next card has one line: 2 is the Board's key again.
  assert.equal(press(ui, "right", "2").ui.section, "board");
  // Elsewhere the numbers are the sections' even with the card: 1 back to Waiting picks nothing.
  assert.equal(press(ui, "4").ui.section, "waiting", "4 is no line of the card and no jump while it is open");
  const back = press(ui, "tab", "1").ui;
  assert.deepEqual([back.section, back.picked], ["waiting", undefined]);
});
