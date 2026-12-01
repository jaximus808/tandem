/**
 * CHARTDRAW: a state machine drawn as boxes and arrows. Pure: charts in,
 * lines out, no fakes needed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { drawStatechart } from "../src/pane/chartdraw.js";
import { parseStatechart, type Statechart } from "../src/statechart.js";

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const visible = (s: string) => [...plain(s)].length;
const chart = (s: string): Statechart => parseStatechart(s)!;

/** The worked example of docs/STATECHART.md: four states. */
const SHARE = chart(`Statechart: share a note by email
  idle -> sending : share [has a recipient]
  idle -> idle : share [no recipient]
  sending -> sent [final] : delivered
  sending -> failed : bounced
  sending -> failed : timed out
  failed -> sending : retry
  failed -> idle : give up
`);
/** The doc's same chart with its mistakes in: a fifth state, `archived`, that nothing leads to. */
const SHARE_FIVE = chart(`Statechart: share a note by email
  idle -> sending : share [has a recipient]
  idle -> idle : share [no recipient]
  sending -> sent [final] : delivered
  sending -> failed : bounced
  sending -> failed : timed out
  failed -> sending : retry
  failed -> idle : retry
  failed -> idle : give up
  archived -> idle : restore
`);
const LINEAR = chart(`Statechart: upload
  picked -> uploading : start
  uploading -> processing : bytes received
  processing -> ready [final] : thumbnails made`);
const DIAMOND = chart(`Statechart: review
  draft -> checking : submit
  checking -> approved : pass
  checking -> rejected : fail
  approved -> merged [final] : merge
  rejected -> merged : override [admin]
  rejected -> draft : revise
  approved -> checking : new commits`);
const CHECKOUT = chart(`Statechart: checkout
  cart -> address : checkout [cart has items]
  cart -> cart : add item
  address -> shipping : address saved [address is valid and deliverable]
  address -> cart : back
  shipping -> payment : method chosen
  payment -> authorizing : pay [card details complete]
  payment -> authorizing : pay with wallet
  authorizing -> confirmed : approved [amount within the card limit]
  authorizing -> declined : declined by the bank
  declined -> payment : try another card
  declined -> cancelled [final] : give up
  confirmed -> shipped : label printed
  shipped -> delivered [final] : carrier scan [signed for]
  payment -> cancelled : cancel`);
const TWENTY = chart(["Statechart: big", ...Array.from({ length: 19 }, (_, i) => `  s${i} -> s${i + 1} : go ${i}`), "  s19 -> s0 : again"].join("\n"));

type Box = { name: string; x: number; w: number; top: number };

/**
 * Every box in the drawing, each checked whole: corners where they belong,
 * an unbroken bottom border, both sides, and nothing inside but the name.
 */
function boxes(lines: string[]): Box[] {
  const rows = lines.map((l) => [...plain(l)]);
  const at = (y: number, x: number) => rows[y]?.[x] ?? " ";
  const out: Box[] = [];
  rows.forEach((row, y) => {
    row.forEach((ch, x) => {
      if (ch !== "╭" && ch !== "╔") return;
      if (at(y + 2, x) !== (ch === "╭" ? "╰" : "╚") || !"│║┆".includes(at(y + 1, x))) return;
      let w = 1;
      while (x + w < row.length && !"╮╗".includes(at(y, x + w))) w++;
      w++;
      assert.ok("╯╝".includes(at(y + 2, x + w - 1)), `box at ${x},${y} closes`);
      assert.ok("│║┆├╟".includes(at(y + 1, x + w - 1)), `box at ${x},${y} has a right side`);
      for (let i = 1; i < w - 1; i++) assert.ok("─═┄".includes(at(y + 2, x + i)), `box at ${x},${y}: bottom border whole`);
      const inside = rows[y + 1].slice(x + 1, x + w - 1).join("");
      assert.doesNotMatch(inside, /[─│╭╮╰╯├┤┬┴┼▶◀▲▼]/, `no line runs through the box at ${x},${y}`);
      out.push({ name: inside.trim(), x, w, top: y });
    });
  });
  return out;
}

test("the share example: a box per state, its two back lines in channels under every box, start and final marked", () => {
  for (const [c, names] of [
    [SHARE, ["failed", "idle", "sending", "sent"]],
    [SHARE_FIVE, ["archived", "failed", "idle", "sending", "sent"]],
  ] as const) {
    const d = drawStatechart(c, { width: 120 });
    assert.equal(d.form, "diagram");
    const bs = boxes(d.lines);
    assert.deepEqual(bs.map((b) => b.name).sort(), [...names]);
    const text = d.lines.map(plain);
    const lowest = Math.max(...bs.map((b) => b.top + 2));
    for (const label of ["◀ retry", "give up"]) {
      const row = text.findIndex((l) => l.includes(label));
      assert.ok(row > lowest, `"${label}" runs under the boxes (row ${row}, boxes end on ${lowest})`);
    }
    const idle = text.findIndex((l) => l.includes("│ idle"));
    assert.match(text[idle], /^●─.*▶│ idle/, "the start state has the lead-in");
    assert.match(text.find((l) => l.includes(" sent "))!, /║ sent +║/, "the final state has a double border");
  }
});

test("a self-loop is a hook over its box, its label beside it", () => {
  const text = drawStatechart(SHARE, { width: 120 }).lines.map(plain);
  const idle = text.findIndex((l) => l.includes("│ idle"));
  const x = text[idle].indexOf("│ idle");
  assert.equal(text[idle - 1].slice(x, x + 7), "╭─┴─▼──", "leaves the top border and comes back into it");
  assert.equal(text[idle - 2].slice(x + 2), "╭─╮ share [no recipient]");
});

test("two transitions between one pair of states share one line with both labels", () => {
  const text = drawStatechart(SHARE, { width: 120 }).lines.map(plain);
  const failed = text.find((l) => l.includes("│ failed"))!;
  assert.match(failed, /─ bounced · timed out ─▶│ failed/);
  assert.equal(text.filter((l) => /▶│ failed/.test(l)).length, 1, "one arrow into failed");
  const stacked = drawStatechart(SHARE, { width: 80 }).lines.map(plain);
  const i = stacked.findIndex((l) => l.includes("bounced ·"));
  assert.equal(stacked[i + 1].indexOf("timed out"), stacked[i].indexOf("bounced"), "too wide to join: stacked under each other");
});

test("markers sit at a box's top right corner and right after a transition's label; styles read without colour", () => {
  const d = drawStatechart(SHARE, {
    width: 120,
    states: { sending: { marker: "1" }, sent: { marker: "2·3", style: "planned" }, failed: { style: "removed" } },
    transitions: SHARE.transitions.map((t) => (t.event === "bounced" ? { marker: "4" } : t.event === "give up" ? { style: "planned" as const } : undefined)),
  });
  const text = d.lines.map(plain);
  const sending = text.findIndex((l) => l.includes("│ sending"));
  const x = text[sending].indexOf("│ sending");
  const top = text[sending - 1];
  const w = [...text[sending + 1].slice(x)].indexOf("╯") + 1;
  assert.equal(top.slice(x + w - 5, x + w), "(1)─╮", "the state's marker by the top right corner");
  assert.match(text.join("\n"), /bounced \(4\) · timed out/, "the transition's marker right after its label");
  assert.match(text.join("\n"), /╔┄+\(2·3\)┄╗/, "a planned state is dashed");
  assert.match(text.join("\n"), /│ × failed/, "a removed state is crossed");
  assert.match(text.find((l) => l.includes("give up"))!, /┄◀ give up ┄/, "a planned transition is dashed");
  const bounced = d.cut.find((c) => c.event === "bounced")!;
  assert.equal(bounced.marker, "4");
  assert.equal(d.cut.length, SHARE.transitions.length);
});

test("every line fits the width at 80, 120 and 160, with no escape codes without colour, the same every time", () => {
  for (const c of [SHARE, LINEAR, DIAMOND, CHECKOUT, TWENTY]) {
    for (const width of [80, 120, 160]) {
      for (const color of [undefined, "truecolor"] as const) {
        const d = drawStatechart(c, { width, ...(color ? { color } : {}) });
        for (const l of d.lines) assert.ok(visible(l) <= width, `${c.name} at ${width}: ${visible(l)} columns`);
        if (!color) assert.ok(!d.lines.some((l) => l.includes("\x1b")), `${c.name} at ${width}: no escapes`);
        assert.deepEqual(drawStatechart(c, { width, ...(color ? { color } : {}) }).lines, d.lines);
      }
    }
  }
});

test("a long label wraps before it is cut, and the cut one keeps its full text", () => {
  const long = chart(`Statechart: x
  a -> b : save [the address is valid and deliverable to the region]
  b -> c [final] : done`);
  const d = drawStatechart(long, { width: 80 });
  assert.equal(d.form, "diagram");
  const t = d.cut[0];
  assert.equal(t.text, "save [the address is valid and deliverable to the region]");
  assert.equal(t.cut, d.lines.some((l) => plain(l).includes("…")));
});

test("a 20-state machine at 80 columns comes back as the list, with a one-line reason", () => {
  const d = drawStatechart(TWENTY, { width: 80, maxHeight: 20 });
  assert.equal(d.form, "list");
  assert.match(d.reason!, /^Drawn as a list: 20 states/);
  assert.equal(plain(d.lines[0]), d.reason);
  assert.equal(plain(d.lines[1]), "Statechart: big");
  assert.equal(d.tall, true);
  assert.equal(d.height, d.lines.length);
});
