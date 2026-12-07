/**
 * Statecharts in ticket text: parsing, the structural checks, drawing and the
 * plan-against-built diff. Pure, no I/O.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  builtVerdict,
  diffStatecharts,
  pairStatecharts,
  parseStatechart,
  parseStatecharts,
  renderStatechart,
  renderStatechartDiff,
} from "../src/statechart.js";

const share = [
  "Sharing a note by email.", // 1
  "", // 2
  "Statechart: share a note by email", // 3
  "  idle -> sending : share [has a recipient]", // 4
  "  idle -> idle : share [no recipient]", // 5
  "  sending -> sent [final] : delivered", // 6
  "  sending -> failed : bounced", // 7
  "  failed -> sending : retry", // 8
  "  failed -> idle : give up", // 9
  "", // 10
  "Done when: a test sends to a stub mailer.", // 11
].join("\n");

const problemsOf = (body: string) => parseStatechart(body)!.problems.map((p) => `${p.line} ${p.level} ${p.code}`);
const escapes = (lines: string[]) => lines.some((l) => l.includes("\x1b"));
const columns = (l: string) => [...l.replace(/\x1b\[[0-9;]*m/g, "")].length;

test("a five-line chart parses to its states, start and transitions", () => {
  const chart = parseStatechart(
    [
      "Statechart: upload",
      "  idle -> uploading : pick a file",
      "  uploading -> done [final] : finished",
      "  uploading -> failed : error",
      "  failed -> uploading : retry",
    ].join("\n")
  )!;
  assert.equal(chart.name, "upload");
  assert.equal(chart.line, 1);
  assert.equal(chart.start, "idle");
  assert.deepEqual(chart.states, ["idle", "uploading", "done", "failed"]);
  assert.deepEqual(chart.final, ["done"]);
  assert.deepEqual(
    chart.transitions.map((t) => [t.from, t.event, t.to, t.line]),
    [
      ["idle", "pick a file", "uploading", 2],
      ["uploading", "finished", "done", 3],
      ["uploading", "error", "failed", 4],
      ["failed", "retry", "uploading", 5],
    ]
  );
  assert.deepEqual(chart.problems, []);
});

test("the worked example has guards, a self-loop, and no problems", () => {
  const chart = parseStatechart(share)!;
  assert.deepEqual(chart.problems, []);
  assert.deepEqual(
    chart.transitions.slice(0, 2).map((t) => [t.from, t.event, t.guard, t.to, t.line]),
    [
      ["idle", "share", "has a recipient", "sending", 4],
      ["idle", "share", "no recipient", "idle", 5],
    ]
  );
});

test("each problem is reported with its line in the body", () => {
  const body = [
    "Some prose first.", // 1
    "Statechart: broken", // 2
    "  idle -> sending : share", // 3
    "  idle -> queued : share", // 4  ambiguous: share has two targets, no guard
    "  sending then sent", // 5  unreadable
    "  sending -> sent [final] : delivered", // 6
    "  sending -> sent [final] : delivered", // 7  duplicate
    "  sending -> failed : bounced", // 8  failed: dead end
    "  archived -> idle : restore", // 9  archived: unreachable
  ].join("\n");
  assert.deepEqual(problemsOf(body), [
    "4 warning ambiguous",
    "4 warning dead_end", // queued has no way out either
    "5 error unreadable",
    "7 warning duplicate",
    "8 warning dead_end",
    "9 warning unreachable",
  ]);
});

test("the other checks: case-only names, a final state with a way out, a bad start, size, a repeated chart name", () => {
  assert.deepEqual(
    problemsOf(["Statechart: a", "  idle -> Sending : go", "  sending -> idle : back"].join("\n")),
    ["2 warning dead_end", "3 warning case_only", "3 warning unreachable"]
  );
  assert.deepEqual(problemsOf(["Statechart: b", "  idle -> done [final] : go", "  done -> idle : reopen"].join("\n")), [
    "3 warning final_exit",
  ]);
  assert.deepEqual(problemsOf(["Statechart: c", "  start: nowhere", "  idle -> done [final] : go"].join("\n")), [
    "2 error bad_start",
  ]);
  const chain = Array.from({ length: 13 }, (_, i) => `  s${i} -> s${i + 1} : next`);
  assert.deepEqual(problemsOf(["Statechart: d", ...chain, "  s13 [final]"].join("\n")), ["1 warning large"]);
  assert.deepEqual(problemsOf("Statechart: e"), ["1 error empty"]);

  const two = parseStatecharts(["Statechart: flow", "  a -> b [final] : go", "", "Statechart: Flow", "  c -> d [final] : go"].join("\n"));
  assert.equal(two.length, 2);
  assert.deepEqual(two[0].problems, []);
  assert.deepEqual(two[1].problems.map((p) => `${p.line} ${p.code}`), ["4 duplicate_name"]);
});

test("forgiving about layout, strict about the lines in the block", () => {
  const fenced = [
    "Plan:", // 1
    "```text", // 2
    "**State chart:** share.", // 3
    "idle->sending:share [has a recipient]", // 4  no indent needed inside a fence
    "- `sending` → `sent [final]` : delivered.", // 5
    "# a comment", // 6
    "```", // 7
    "idle -> failed : not in the chart", // 8
  ].join("\n");
  const chart = parseStatechart(fenced)!;
  assert.equal(chart.name, "share");
  assert.deepEqual(chart.transitions.map((t) => [t.from, t.event, t.guard, t.to, t.line]), [
    ["idle", "share", "has a recipient", "sending", 4],
    ["sending", "delivered", undefined, "sent", 5],
  ]);
  assert.deepEqual(chart.problems, []);

  // Outside a fence the block is the indented lines under the header, up to a blank line.
  const indented = parseStatechart(
    ["statechart: x", "  a -> b [final] : go", "not indented -> so : not part", "", "  c -> d : later"].join("\n")
  )!;
  assert.equal(indented.transitions.length, 1);

  // A fence opened right under the header holds the block; `start:` picks the start state.
  const under = parseStatechart(["Statechart: y", "```", "start: b", "a -> b : go", "b -> a : back", "```"].join("\n"))!;
  assert.equal(under.start, "b");
  assert.equal(under.transitions.length, 2);

  // [final] after an event is a mistake, not a guard named "final".
  assert.deepEqual(problemsOf(["Statechart: z", "  a -> b : done [final]"].join("\n")), ["1 error empty", "2 error unreadable"]);
});

test("drawing fits the width, lists every transition once, and has no escapes without colour", () => {
  const chart = parseStatechart(share)!;
  for (const width of [100, 50]) {
    const lines = renderStatechart(chart, { width });
    assert.ok(lines.every((l) => columns(l) <= width), `width ${width}`);
    assert.equal(lines.filter((l) => l.includes("→")).length, chart.transitions.length);
    assert.equal(escapes(lines), false);
  }
  const lines = renderStatechart(chart, { width: 62 });
  assert.deepEqual(lines.slice(0, 4), [
    "Statechart: share a note by email",
    "idle  (start)",
    "  share [has a recipient]  → sending",
    "  share [no recipient]     → idle",
  ]);
  assert.ok(lines.includes("sent  (final)"));
  assert.ok(escapes(renderStatechart(chart, { width: 62, color: true })));
});

test("long and hostile names are cut or wrapped, never overflow, and lose their control characters", () => {
  const long = "a".repeat(80);
  const chart = parseStatechart(
    [
      "Statechart: \x1b[31mred\x1b[0m",
      `  idle -> ${long} : an event with a long guard [the recipient has a verified address on file]`,
      `  ${long} [final]`,
      "  idle -> idle : bad line : here",
    ].join("\n")
  )!;
  for (const color of [false, true]) {
    const lines = renderStatechart(chart, { width: 50, color });
    assert.ok(lines.every((l) => columns(l) <= 50));
    if (!color) assert.equal(escapes(lines), false);
  }
  assert.equal(chart.name, "[31mred [0m");
  assert.deepEqual(chart.problems.map((p) => p.code), ["unreadable"]);
});

test("the diff: a plan of four against a built chart of five, one missing and two extra", () => {
  const plan = parseStatechart(
    [
      "Statechart: share",
      "  idle -> sending : share",
      "  sending -> sent [final] : delivered",
      "  sending -> failed : bounced",
      "  failed -> sending : retry",
    ].join("\n")
  )!;
  const built = parseStatechart(
    [
      "Statechart: share",
      "  Idle -> Sending : Share", // case differs: still the same transition
      "  sending -> sent [final] : delivered",
      "  sending ->  failed :  bounced",
      "  failed -> idle : dismiss",
      "  sending -> idle : cancel",
    ].join("\n")
  )!;
  const diff = diffStatecharts(plan, built);
  const names = (ts: { from: string; event: string; to: string }[]) => ts.map((t) => `${t.from} ${t.event} ${t.to}`);
  assert.deepEqual(names(diff.both), ["idle share sending", "sending delivered sent", "sending bounced failed"]);
  assert.deepEqual(names(diff.onlyPlanned), ["failed retry sending"]);
  assert.deepEqual(names(diff.onlyBuilt), ["failed dismiss idle", "sending cancel idle"]);
  assert.deepEqual([diff.statesOnlyPlanned, diff.statesOnlyBuilt], [[], []]);

  const lines = renderStatechartDiff(diff, { width: 50 });
  assert.ok(lines.every((l) => columns(l) <= 50));
  assert.equal(escapes(lines), false);
  assert.deepEqual(lines.slice(1, 4), [
    "3 kept, 1 missing, 2 added",
    "- missing  failed → sending : retry",
    "+ added    failed → idle : dismiss",
  ]);
  assert.equal(renderStatechartDiff(diffStatecharts(plan, plan), { width: 50 })[1], "Built as the ticket says: 4 kept");
});

test("a body with no chart gives undefined", () => {
  assert.equal(parseStatechart("Surface: src/x.ts\n\nThe statechart: none here.\nCheck: `pnpm test`"), undefined);
  assert.equal(parseStatechart(undefined), undefined);
  assert.deepEqual(parseStatecharts(""), []);
});

test("planned and built charts pair by name, folded; one of each pairs whatever the names; the verdict is one word", () => {
  const chart = (name: string, line = "a -> b [final] : go") => parseStatechart(`Statechart: ${name}\n  ${line}`)!;
  const two = pairStatecharts([chart("login"), chart("Logout ")], [chart(" logout"), chart("export")]);
  assert.deepEqual(two.pairs.map((p) => [p.planned.name, p.built?.name]), [["login", undefined], ["Logout", "logout"]]);
  assert.deepEqual(two.extra.map((c) => c.name), ["export"]);
  assert.equal(builtVerdict(two), "differs", "an extra built chart is a difference");
  const one = pairStatecharts([chart("login")], [chart("sign in")]);
  assert.equal(one.pairs[0].built?.name, "sign in");
  assert.equal(builtVerdict(one), "same");
  assert.equal(builtVerdict(pairStatecharts([chart("login")], [chart("login", "a -> c [final] : go")])), "differs");
  assert.equal(builtVerdict(pairStatecharts([chart("login")], [])), "not_stated");
  assert.equal(builtVerdict(pairStatecharts([], [chart("login")])), undefined, "nothing planned, nothing to say");
});

// ── the app: machines in regions, a ticket's chart as a change ──────────────

import { applyChange, composeApp, machineAddress, toMachine } from "../src/statechart.js";

const payment = toMachine(
  parseStatechart(
    [
      "Statechart: checkout / payment",
      "  idle -> paying : pay",
      "  idle -> cancelled [final] : cancel",
      "  paying -> paid [final] : ok",
      "  paying -> failed : declined",
      "  failed -> idle : retry",
    ].join("\n")
  )!
);
const change = (lines: string[]) => parseStatechart(lines.join("\n"))!;
const arrows = (ts: { from: string; event: string; to: string; guard?: string }[]) =>
  ts.map((t) => `${t.from} -${t.event}${t.guard ? ` [${t.guard}]` : ""}-> ${t.to}`);

test("a header with a region addresses a machine in it; no slash is the region app; names fold", () => {
  assert.deepEqual(machineAddress("checkout / payment"), {
    region: "checkout",
    machine: "payment",
    label: "checkout / payment",
    key: "checkout / payment",
  });
  const plain = machineAddress(parseStatechart("Statechart: Share a note\n  a -> b [final] : go")!.name);
  assert.deepEqual([plain.region, plain.machine, plain.key], ["app", "Share a note", "app / share a note"]);
  assert.equal(machineAddress("  Checkout/  PAYMENT ").key, payment.key);
  assert.equal(machineAddress("  Checkout/  PAYMENT ").label, "Checkout / PAYMENT", "the spelling as written");
});

test("remove: and rename: lines read as a change; a broken one is unreadable", () => {
  const c = change(["Statechart: checkout / payment", "  remove: failed -> idle : retry", "  rename: paid -> settled", "  remove: a -> b"]);
  assert.deepEqual(c.removals?.map((r) => [r.from, r.event, r.to, r.line]), [["failed", "retry", "idle", 2]]);
  assert.deepEqual(c.renames, [{ from: "paid", to: "settled", line: 3 }]);
  assert.deepEqual(c.transitions, []);
  assert.deepEqual(c.problems.map((p) => `${p.line} ${p.code}`), ["4 unreadable"], "no `empty`: removing is a change");
});

test("a change that adds two transitions, changes one and removes one: the machine and every mark", () => {
  const r = applyChange(
    payment,
    change([
      "Statechart: Checkout / Payment", // 1
      "  remove: failed -> idle : retry", // 2
      "  paying -> idle : Declined", // 3 changed: declined now goes back to idle
      "  paying -> review : flagged", // 4 added, with a new state
      "  review -> paid : cleared", // 5 added
    ]),
    "TDM-5"
  );
  assert.equal(r.created, false);
  assert.deepEqual(arrows(r.machine.transitions), [
    "idle -pay-> paying",
    "idle -cancel-> cancelled",
    "paying -ok-> paid",
    "paying -declined-> idle",
    "paying -flagged-> review",
    "review -cleared-> paid",
  ]);
  assert.deepEqual(r.machine.states, ["idle", "paying", "cancelled", "paid", "review"], "failed went with its last transition");
  assert.deepEqual(r.machine.final, ["cancelled", "paid"]);
  const marks = (t: { marks: { ref: string; kind: string; line: number; was?: string }[] }) => t.marks.map((m) => `${m.ref} ${m.kind} ${m.line}${m.was ? ` ${m.was}` : ""}`);
  assert.deepEqual(r.machine.transitions.map(marks), [[], [], [], ["TDM-5 changed 3 -> failed"], ["TDM-5 added 4"], ["TDM-5 added 5"]]);
  assert.deepEqual(arrows(r.removed), ["failed -retry-> idle"]);
  assert.deepEqual(marks(r.machine.removed[0]), ["TDM-5 removed 2"]);
  assert.deepEqual(r.machine.stateMarks, { review: [{ ref: "TDM-5", kind: "added", line: 4 }], failed: [{ ref: "TDM-5", kind: "removed", line: 2 }] });
  assert.deepEqual([r.addedStates, r.removedStates], [["review"], ["failed"]]);
  assert.deepEqual(r.problems, []);
  assert.equal(
    r.summary,
    "adds 1 state and 2 transitions to Checkout / Payment; changes paying -> idle : declined; removes failed -> idle : retry"
  );
  assert.equal(payment.transitions.length, 5, "the machine passed in is not touched");
});

test("two changes that send the same from and event to different states: one collision naming both", () => {
  const composed = composeApp({ machines: [payment] }, [
    { ref: "TDM-6", chart: change(["Statechart: checkout / payment", "  paying -> idle : declined"]) },
    { ref: "TDM-7", chart: change(["Statechart: checkout / payment", "  paying -> review : declined", "  review -> paid : ok"]) },
    { ref: "TDM-8", chart: change(["Statechart: auth / session", "  out -> in : sign in", "  in -> out : sign out"]) },
  ]);
  assert.equal(composed.collisions.length, 1);
  const [c] = composed.collisions;
  assert.deepEqual([c.kind, c.a.ref, c.a.to, c.b.ref, c.b.to, c.from, c.event], ["target", "TDM-6", "idle", "TDM-7", "review", "paying", "declined"]);
  assert.equal(c.message, 'in checkout / payment, TDM-6 sends "declined" from "paying" to "idle" and TDM-7 sends it to "review"');
  assert.deepEqual(composed.machines.map((m) => m.name), ["checkout / payment", "auth / session"]);
  assert.equal(composed.applied[2].created, true);
  assert.equal(composed.applied[2].summary, "creates auth / session with 2 states and 2 transitions");
  // The same line written by two tickets is no collision, and changing what is built is just a change.
  const agree = composeApp([payment], [
    { ref: "TDM-6", chart: change(["Statechart: checkout / payment", "  paying -> idle : declined"]) },
    { ref: "TDM-9", chart: change(["Statechart: checkout / payment", "  paying -> idle : declined"]) },
  ]);
  assert.deepEqual(agree.collisions, []);
  // Removing what another ticket adds is one too.
  const removes = composeApp([payment], [
    { ref: "TDM-6", chart: change(["Statechart: checkout / payment", "  paying -> review : flagged", "  review -> paid : ok"]) },
    { ref: "TDM-7", chart: change(["Statechart: checkout / payment", "  remove: paying -> review : flagged"]) },
  ]);
  assert.deepEqual(removes.collisions.map((x) => [x.kind, x.a.ref, x.b.ref]), [["remove", "TDM-6", "TDM-7"]]);
});

test("the checks run on the machine after the change, at the line of the ticket's own chart", () => {
  const orphan = applyChange(payment, change(["Statechart: checkout / payment", "  remove: idle -> paying : pay"]), "TDM-10");
  assert.deepEqual(
    orphan.problems.map((p) => `${p.line} ${p.code} ${p.message}`),
    [
      '2 unreachable in "checkout / payment", nothing leads to "paying" from the start state "idle"',
      '2 unreachable in "checkout / payment", nothing leads to "paid" from the start state "idle"',
      '2 unreachable in "checkout / payment", nothing leads to "failed" from the start state "idle"',
    ]
  );
  const stuck = applyChange(payment, change(["Statechart: checkout / payment", "  paying -> review : flagged", "  paying -> stuck : hang"]), "TDM-11");
  assert.deepEqual(stuck.problems.map((p) => `${p.line} ${p.code}`), ["2 dead_end", "3 dead_end"]);
  // Only what the change caused: a machine's old problems are not the ticket's.
  const quiet = applyChange(stuck.machine, change(["Statechart: checkout / payment", "  idle -> paying : pay"]), "TDM-12");
  assert.deepEqual([quiet.problems, quiet.summary], [[], "keeps checkout / payment as it is"]);
  const missing = applyChange(payment, change(["Statechart: checkout / payment", "  remove: idle -> gone : vanish", "  rename: nowhere -> somewhere"]), "TDM-13");
  assert.deepEqual(missing.problems.map((p) => `${p.line} ${p.code}`), ["2 not_in_machine", "3 not_in_machine"]);
});

test("rename moves a state everywhere; a change over the limit is not applied", () => {
  const r = applyChange(payment, change(["Statechart: checkout / payment", "  rename: Paid -> settled"]), "TDM-14");
  assert.deepEqual(arrows(r.machine.transitions.slice(2, 3)), ["paying -ok-> settled"]);
  assert.deepEqual(r.machine.final, ["cancelled", "settled"]);
  assert.deepEqual(r.machine.stateMarks.settled, [{ ref: "TDM-14", kind: "renamed", line: 2, was: "paid" }]);
  const huge = change(["Statechart: checkout / payment", ...Array.from({ length: 61 }, (_, i) => `  s${i} -> s${i + 1} : next`)]);
  const big = applyChange(payment, huge, "TDM-15");
  assert.equal(big.skipped, true);
  assert.equal(big.machine, payment);
  assert.deepEqual(big.problems.map((p) => `${p.line} ${p.level} ${p.code}`), ["1 error too_large"]);
});
