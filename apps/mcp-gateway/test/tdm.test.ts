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

test("tdm names tandem-mcp's file, not its own, as the script to start again", async () => {
  // selfCommand() reads process.argv[1]. A keeper started as `tdm keep` gave its workers
  // `tdm` as their Tandem MCP server, which is the pane, and none of them could reach the board.
  const src = fs.readFileSync(new URL("../src/tdm.ts", import.meta.url), "utf8");
  const setsScript = src.indexOf("process.argv[1] = fileURLToPath(program)");
  const runs = src.indexOf("await import(program.href)");
  assert.ok(setsScript > 0, "tdm.ts sets process.argv[1]");
  assert.ok(runs > setsScript, "and does it before the program is loaded");
  assert.match(src, /const program = new URL\("\.\/index\.js", import\.meta\.url\)/);

  // The built command, when there is one: started through a link named `tdm`, as npm installs it.
  const built = new URL("../dist/tdm.js", import.meta.url);
  if (!fs.existsSync(built)) return;
  const os = await import("node:os");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tdm-self-"));
  try {
    const link = path.join(dir, "tdm");
    fs.symlinkSync(fileURLToPath(built), link);
    const probe = path.join(dir, "probe.mjs");
    fs.writeFileSync(probe, "process.on('exit', () => process.stdout.write('\\nSCRIPT=' + process.argv[1] + '\\n'));\n");
    const out = execFileSync(process.execPath, ["--import", probe, link, "--version"], { encoding: "utf8" });
    const script = /SCRIPT=(.*)/.exec(out)?.[1] ?? "";
    assert.equal(fs.realpathSync(script), fs.realpathSync(fileURLToPath(new URL("../dist/index.js", import.meta.url))));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
