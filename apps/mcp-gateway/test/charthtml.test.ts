/**
 * CHARTHTML: the whole app chart as one self-contained HTML file. Pure render
 * against a made-up board; the writer and `chart --html` against a temp dir.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.TANDEM_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "charthtml-"));

import { appView, parseAppChartNotes, type AppChartIO, type BoardTicket } from "../src/appchart.js";
import { renderChartHtml, writeChartHtml } from "../src/charthtml.js";
import { runChartCli } from "../src/chart-cli.js";

const fence = (lines: string[]) => ["```text", ...lines, "```"].join("\n");
const NOTES = [
  {
    noteId: "n1",
    body: [
      "## checkout",
      "",
      fence([
        "Statechart: checkout / payment",
        "start: idle",
        "idle -> paying : pay  # TDM-1 added",
        "paying -> paid : ok  # TDM-1 added",
        "paying -> failed : declined  # TDM-1 added",
        "failed -> idle : retry  # TDM-1 added",
        "paid [final]",
      ]),
      "",
      fence(["Statechart: checkout / cart", "empty -> full : add", "full -> empty : clear"]),
    ].join("\n"),
  },
  {
    noteId: "n2",
    body: ["## auth", "", fence(["Statechart: auth / session", "out -> in : sign in", "in -> out : sign out"])].join("\n"),
  },
];
const TICKETS: BoardTicket[] = [
  { ref: "TDM-1", state: "done", title: "Take payments", body: "Statechart: checkout / payment\n  idle -> paying : pay", result: "Built." },
  {
    ref: "TDM-10",
    state: "approved",
    title: "Review flagged payments",
    body: "Statechart: checkout / payment\n  paying -> review : flagged\n  review -> paid : cleared",
  },
  { ref: "TDM-3", state: "proposed", title: "Stop retrying", body: "Statechart: checkout / payment\n  remove: failed -> idle : retry" },
];
const META = { board: "Shop", code: "SHOP1234", writtenAt: "2026-12-01 09:00 UTC" };

const view = () => appView(parseAppChartNotes(NOTES), TICKETS);
/** The chart's own drawing, without the key's samples above it. */
const drawing = (html: string) => {
  const at = html.indexOf('role="img"');
  return html.slice(html.lastIndexOf("<svg", at), html.indexOf("</svg>", at));
};
const tags = (html: string) => html.match(/<[^>]+>/g) ?? [];
const textOf = (html: string, cls: string) => [...html.matchAll(new RegExp(`<text class="${cls}"[^>]*>([^<]*)</text>`, "g"))].map((m) => m[1]);

test("two regions and three machines: one document, no script, no network, nothing external", () => {
  const html = renderChartHtml(view(), META);
  assert.match(html, /^<!doctype html>\n<html lang="en">/);
  assert.equal(html.match(/<html/g)?.length, 1);
  assert.equal(html.match(/<\/html>/g)?.length, 1);
  assert.equal(html.match(/<svg width="\d+" height="\d+" viewBox="0 0 \d+ \d+" role="img"/g)?.length, 1, "one drawing");
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /https?:/i);
  assert.doesNotMatch(html, /url\(|@import|<link|<img|<iframe|<object|<embed/i);
  for (const tag of tags(html)) {
    assert.doesNotMatch(tag, /\son[a-z]+\s*=/i, tag);
    assert.doesNotMatch(tag, /\ssrc\s*=/i, tag);
    const href = /\shref="([^"]*)"/.exec(tag)?.[1];
    if (href !== undefined) assert.match(href, /^#t\d+$/, "a link only ever jumps to a legend row");
  }
  assert.match(html, /App chart of Shop<span class="code mono">SHOP1234<\/span>/);
  assert.match(html, /Written 2026-12-01 09:00 UTC · <b>2 regions<\/b> · <b>3 machines<\/b> · <b>2 open tickets<\/b>/);
  assert.match(html, /A snapshot of the board when it was written; it does not update\./);
  for (const r of ["checkout", "auth"]) assert.equal(textOf(html, "rt").filter((x) => x === r).length, 1, r);
  assert.deepEqual(textOf(html, "mt").sort(), ["cart", "payment", "session"]);
});

test("each state is one labelled box and each transition a path with its label", () => {
  const html = drawing(renderChartHtml(view(), META));
  // payment: idle paying paid failed + review (planned); cart: empty full; session: out in.
  const states = ["idle", "paying", "paid", "failed", "review", "empty", "full", "out", "in"];
  const names = textOf(html, "nm(?: rm)?");
  assert.deepEqual([...names].sort(), [...states].sort());
  assert.equal(html.match(/<rect class="bx /g)?.length, states.length);
  // Labels: every transition's event once; the removed one marked as removed.
  const labels = textOf(html, "lb(?: rm)?");
  for (const e of ["pay", "ok", "declined", "flagged", "cleared", "add", "clear", "sign in", "sign out"]) {
    assert.equal(labels.filter((l) => l === e).length, 1, e);
  }
  assert.deepEqual(textOf(html, "lb rm"), ["× retry"]);
  // One line per transition (none share a pair here), plus one lead-in per machine's start.
  const lines = html.match(/<path class="e (?:bu|pl|rm)"/g)?.length;
  assert.equal(lines, 10 + 3);
  assert.equal(html.match(/<path class="e pl"/g)?.length, 2, "the two planned lines are dashed");
  assert.equal(html.match(/<rect class="fin"/g)?.length, 1, "paid is final");
  assert.equal(html.match(/<circle class="st0"/g)?.length, 3, "each machine's start");
});

test("a ticket's number sits on what it changes and on its legend row; numbering is by ref", () => {
  const html = renderChartHtml(view(), META);
  // TDM-1 < TDM-3 < TDM-10.
  assert.match(html, /<tr id="t1">.*TDM-1<\/td>.*done/);
  assert.match(html, /<tr id="t2">.*TDM-3<\/td>.*proposed.*removes failed -&gt; idle : retry in checkout \/ payment/);
  assert.match(html, /<tr id="t3">.*TDM-10<\/td>.*approved.*Review flagged payments.*adds 1 state and 2 transitions to checkout \/ payment/);
  // The state TDM-10 adds carries its badge; so do the lines it adds, and TDM-3's removed one carries 2.
  assert.match(html, />review<\/text><\/g><a href="#t3"><g class="bd s-approved">/);
  assert.match(html, />flagged<\/text><a href="#t3">/);
  assert.match(html, />× retry<\/text><path class="st"[^>]*\/><a href="#t1">[^]*?<\/a><a href="#t2"><g class="bd s-proposed">/);
  // A legend row for every number drawn.
  for (const m of html.matchAll(/href="#t(\d+)"/g)) assert.match(html, new RegExp(`<tr id="t${m[1]}">`));
});

test("collisions come first in the legend, naming both tickets, the from and the event", () => {
  const tickets: BoardTicket[] = [
    ...TICKETS,
    { ref: "TDM-20", state: "proposed", title: "Declined goes back", body: "Statechart: checkout / payment\n  paying -> idle : declined" },
    { ref: "TDM-21", state: "approved", title: "Declined goes to review", body: "Statechart: checkout / payment\n  paying -> review : declined" },
  ];
  const v = appView(parseAppChartNotes(NOTES), tickets);
  assert.equal(v.collisions.length, 1);
  const html = renderChartHtml(v, META);
  assert.ok(html.indexOf("COLLISIONS") < html.indexOf("TICKETS"));
  assert.match(html, /<b class="warn">1 collision<\/b>/);
  assert.match(html, /<li><a href="#t4">.*TDM-20<\/span> and <a href="#t5">.*TDM-21<\/span> disagree in checkout \/ payment about <span class="mono">paying<\/span> on <span class="mono">declined<\/span>/);
});

test("board text is escaped everywhere: no markup can come from a name or a title", () => {
  const notes = [
    {
      noteId: "h1",
      body: [
        "## R&D <b>lab",
        "",
        fence([
          "Statechart: R&D <b>lab / \"quoted\" 'machine'",
          "start: idle",
          "idle -> \"><svg/onload=alert(1)> : </text><script>alert(1)</script> [a & b \"c\"]",
        ]),
      ].join("\n"),
    },
  ];
  const tickets: BoardTicket[] = [
    {
      ref: "TDM-9",
      state: "proposed",
      title: "<img src=x onerror=alert(1)> & \"quotes\"\nnext line",
      body: "Statechart: R&D <b>lab / \"quoted\" 'machine'\n  idle -> done : finish",
    },
  ];
  const html = renderChartHtml(appView(parseAppChartNotes(notes), tickets), {
    board: "</title><script>alert(1)</script>",
    code: "AB<CD>",
    writtenAt: "<b>now</b>",
  });
  assert.doesNotMatch(html, /<script|<img|<svg\/onload|<b>lab|<b>now|<\/text><script/i);
  for (const tag of tags(html)) assert.doesNotMatch(tag, /\son[a-z]+\s*=/i, tag);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt; &amp; &quot;quotes&quot; next line/, "the title, escaped, its newline a space");
  assert.match(html, />&quot;&gt;&lt;svg\/onload=alert\(1\)&gt;<\/text>/, "the state name");
  assert.match(html, /<title>idle → &quot;&gt;&lt;svg\/onload=alert\(1\)&gt; : &lt;\/text&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt; \[/, "the event, whole in its title");
  assert.match(html, /\[a &amp; b &quot;c&quot;\]/, "the guard");
  assert.match(html, /<text class="rt"[^>]*>R&amp;D &lt;b&gt;lab<\/text>/, "the region");
  assert.match(html, /&quot;quoted&quot; &#39;machine&#39;/, "the machine");
  assert.match(html, /<title>App chart · &lt;\/title&gt;&lt;script&gt;/, "the board name");
});

test("the same view gives the same bytes; only the written-at line differs", () => {
  const a = renderChartHtml(view(), META);
  assert.equal(renderChartHtml(view(), META), a);
  const b = renderChartHtml(view(), { ...META, writtenAt: "2027-01-01 00:00 UTC" });
  assert.notEqual(a, b);
  assert.equal(b.replace("2027-01-01 00:00 UTC", META.writtenAt), a);
});

test("writeChartHtml: a new owner-only file in the temp dir named for the board, or the file given", () => {
  const at = writeChartHtml(view(), META);
  try {
    assert.equal(path.dirname(at), path.resolve(os.tmpdir()));
    assert.match(path.basename(at), /^tandem-chart-SHOP1234-[0-9a-f]{8}\.html$/);
    if (process.platform !== "win32") assert.equal(fs.statSync(at).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(at, "utf8"), renderChartHtml(view(), META));
    assert.notEqual(writeChartHtml(view(), META), at, "a new file each time");
  } finally {
    fs.rmSync(at, { force: true });
  }
  const given = path.join(process.env.TANDEM_DATA_DIR!, "given.html");
  assert.equal(writeChartHtml(view(), META, given), given);
  assert.ok(fs.readFileSync(given, "utf8").startsWith("<!doctype html>"));
});

test("`chart --html FILE` prints only the path; --open opens it, and a failed open is one line", async () => {
  const io: AppChartIO = { read: async () => NOTES, update: async () => {}, create: async () => ({ noteId: "x" }) };
  const file = path.join(process.env.TANDEM_DATA_DIR!, "cli.html");
  const out: string[] = [];
  const err: string[] = [];
  const opened: string[] = [];
  const deps = {
    io: async () => io,
    board: async () => ({ name: "Shop", tickets: TICKETS }),
    now: () => new Date("2026-12-01T09:00:00Z"),
    out: (s: string) => out.push(s),
    err: (s: string) => err.push(s),
  };
  assert.equal(await runChartCli(["--code", "shop1234", "--html", file], deps), 0);
  assert.deepEqual(out, [`${file}\n`]);
  assert.deepEqual(err, []);
  assert.equal(fs.readFileSync(file, "utf8"), renderChartHtml(view(), META));

  out.length = 0;
  const code = await runChartCli(["--code", "SHOP1234", "--html", file, "--open"], {
    ...deps,
    open: async (f: string) => {
      opened.push(f);
      return "could not open it with xdg-open: not found";
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(opened, [file]);
  assert.deepEqual(out, [`${file}\n`]);
  assert.deepEqual(err, ["tandem chart: could not open it with xdg-open: not found\n"]);

  err.length = 0;
  assert.equal(await runChartCli(["--code", "SHOP1234", "--open"], deps), 64, "--open needs --html");
  const failing = { ...deps, io: async () => ({ ...io, read: async () => Promise.reject(new Error("no such board")) }) };
  assert.equal(await runChartCli(["--code", "NOPE0000", "--html"], failing), 3);
});
