/** `tdm` with no subcommand opens the pane; everything else is tandem-mcp as is. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { SUBCOMMANDS, tdmArgs } from "../src/tdm-args.js";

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

test("a first word that is not a subcommand is the folder: pane --dir; ./name is a folder even when name is a subcommand", () => {
  assert.deepEqual(tdmArgs(["."]), ["pane", "--dir", "."]);
  assert.deepEqual(tdmArgs(["~/code/shop", "--once"]), ["pane", "--dir", "~/code/shop", "--once"]);
  assert.deepEqual(tdmArgs(["./rules"]), ["pane", "--dir", "./rules"]);
  assert.deepEqual(tdmArgs(["rules"]), ["rules"]);
  // Every subcommand tandem-mcp has is known here, so none of them is taken for a folder.
  const index = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const words = [...index.matchAll(/cliArgs\[0\] === "([a-z-]+)"/g)].map((m) => m[1]);
  assert.ok(words.length >= 10);
  for (const w of words) assert.ok(SUBCOMMANDS.has(w), `${w} is a subcommand`);
});
