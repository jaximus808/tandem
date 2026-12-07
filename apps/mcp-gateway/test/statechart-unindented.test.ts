/**
 * TDM-123: transitions written flush under a `Statechart:` heading, with no
 * indent, belong to it up to a blank line or a line that is not a chart line.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { parseStatechart } from "../src/statechart.js";

const lines = [
  "Statechart: share a note by email",
  "idle -> sending : share [has a recipient]",
  "idle -> idle : share [no recipient]",
  "sending -> sent [final] : delivered",
  "sending -> failed : bounced",
  "failed -> sending : retry",
  "failed -> idle : give up",
];
const indent = (ls: string[]) => ls.map((l, i) => (i === 0 ? l : `  ${l}`));

test("an unindented block parses the same as the indented one", () => {
  const flush = parseStatechart(lines.join("\n"))!;
  const indented = parseStatechart(indent(lines).join("\n"))!;
  assert.deepEqual(flush, indented);
  assert.equal(flush.transitions.length, 6);
  assert.deepEqual(flush.problems, []);

  // The other line forms read flush too: start:, a [final] line, a list marker.
  const forms = ["Statechart: x", "start: b", "- a -> b : go", "b -> a : back", "a [final]"];
  assert.deepEqual(parseStatechart(forms.join("\n")), parseStatechart(indent(forms).join("\n")));
  assert.equal(parseStatechart(forms.join("\n"))!.start, "b");
});

test("a prose line after an unindented block ends it", () => {
  const chart = parseStatechart(
    [...lines, "Done when: a test sends to a stub mailer.", "archived -> idle : restore"].join("\n")
  )!;
  assert.equal(chart.transitions.length, 6);
  assert.deepEqual(chart.problems, []);
});

test("a heading followed by a blank line and prose still errors, saying where the lines go", () => {
  const chart = parseStatechart(["Statechart: share", "", "Sharing sends the note by email."].join("\n"))!;
  assert.deepEqual(
    chart.problems.map((p) => [p.line, p.level, p.code, p.message]),
    [[1, "error", "empty", 'no transitions; put one "from -> to : event" line per transition right under the heading']]
  );
});
