/** `tdm` with no subcommand opens the pane; everything else is tandem-mcp as is. */
import { test } from "node:test";
import assert from "node:assert/strict";

import { tdmArgs } from "../src/tdm-args.js";

test("tdm alone, or with only options, opens the pane", () => {
  assert.deepEqual(tdmArgs([]), ["pane"]);
  assert.deepEqual(tdmArgs(["--once"]), ["pane", "--once"]);
  assert.deepEqual(tdmArgs(["--code", "ABCD1234"]), ["pane", "--code", "ABCD1234"]);
});

test("a subcommand, help and version pass through unchanged", () => {
  assert.deepEqual(tdmArgs(["rules", "drop", "x"]), ["rules", "drop", "x"]);
  assert.deepEqual(tdmArgs(["pane", "--once"]), ["pane", "--once"]);
  assert.deepEqual(tdmArgs(["--help"]), ["--help"]);
  assert.deepEqual(tdmArgs(["-v"]), ["-v"]);
});
