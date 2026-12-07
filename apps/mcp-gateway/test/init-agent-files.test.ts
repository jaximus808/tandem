/**
 * TDM-127: `init --write` puts the agent section where Claude Code and Codex
 * both read it. Codex reads AGENTS.md and Claude Code reads CLAUDE.md, so the
 * section goes in AGENTS.md and CLAUDE.md imports it with `@AGENTS.md`; a repo
 * with only a CLAUDE.md gets it there. Fake fs and network, as init.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CLAUDE_IMPORT_LINE,
  SNIPPET_MARKER,
  agentSnippet,
  importsAgentsMd,
  mergeMcpConfig,
  planAgentDocs,
  runInit,
  serializeMcpConfig,
  type InitDeps,
  type InitOptions,
} from "../src/init.js";

const DIR = "/proj/app";
const AGENTS = `${DIR}/AGENTS.md`;
const CLAUDE = `${DIR}/CLAUDE.md`;
const CODE = "K3P9TQXR";

function agentFilesHarness(files: Record<string, string>) {
  const out: string[] = [];
  const writes: string[] = [];
  const deps: InitDeps = {
    webUrl: "https://tandemcanvas.com",
    createCanvas: async (name) => ({ code: CODE, name, url: `https://tandemcanvas.com/c/${CODE}` }),
    connectCanvas: async (code) => ({ code, name: "Existing", url: `https://tandemcanvas.com/c/${code}` }),
    readFile: (p) => files[p] ?? null,
    writeFile: (p, c) => {
      writes.push(p);
      files[p] = c;
    },
    exists: (p) => p in files,
    out: (l) => out.push(l),
  };
  return { deps, files, writes, text: () => out.join("\n") };
}

const writeOpts = (over: Partial<InitOptions> = {}): InitOptions => ({
  dir: DIR,
  write: true,
  force: false,
  pane: false,
  gate: false,
  remove: false,
  worker: false,
  help: false,
  ...over,
});

const sectionCount = (text: string | undefined) => (text ?? "").split(SNIPPET_MARKER).length - 1;

test("neither file: the section starts AGENTS.md, and CLAUDE.md holds only @AGENTS.md", async () => {
  const h = agentFilesHarness({});
  assert.equal(await runInit(writeOpts(), h.deps), 0);
  assert.equal(sectionCount(h.files[AGENTS]), 1);
  assert.ok(h.files[AGENTS].startsWith(SNIPPET_MARKER));
  assert.equal(h.files[CLAUDE], `${CLAUDE_IMPORT_LINE}\n`);
  assert.deepEqual(h.writes, [`${DIR}/.mcp.json`, AGENTS, CLAUDE]);
  assert.match(h.text(), /Wrote AGENTS\.md with the queue section\./);
  assert.match(h.text(), /Wrote CLAUDE\.md holding `@AGENTS\.md`: Claude Code reads AGENTS\.md through it\./);
});

test("only AGENTS.md: the section is appended there, and CLAUDE.md is created with @AGENTS.md", async () => {
  const h = agentFilesHarness({ [AGENTS]: "# Agents\n\nBuild with make.\n" });
  await runInit(writeOpts(), h.deps);
  assert.ok(h.files[AGENTS].startsWith("# Agents\n\nBuild with make.\n\n"), "what was there is kept, first");
  assert.equal(sectionCount(h.files[AGENTS]), 1);
  assert.equal(h.files[CLAUDE], `${CLAUDE_IMPORT_LINE}\n`);
  assert.match(h.text(), /Appended the queue section to AGENTS\.md\./);
  assert.match(h.text(), /Wrote CLAUDE\.md holding `@AGENTS\.md`/);
});

test("only CLAUDE.md: the section is appended there, and no AGENTS.md is started", async () => {
  const h = agentFilesHarness({ [CLAUDE]: "# Rules\n" });
  await runInit(writeOpts(), h.deps);
  assert.ok(h.files[CLAUDE].startsWith("# Rules\n\n"));
  assert.equal(sectionCount(h.files[CLAUDE]), 1);
  assert.equal(h.files[AGENTS], undefined);
  assert.ok(!importsAgentsMd(h.files[CLAUDE]), "no import of a file that is not there");
  assert.deepEqual(h.writes, [`${DIR}/.mcp.json`, CLAUDE]);
  assert.match(h.text(), /Appended the queue section to CLAUDE\.md\./);
});

test("both: the section goes in AGENTS.md, and @AGENTS.md is added to CLAUDE.md unless it is imported already", async () => {
  const h = agentFilesHarness({ [AGENTS]: "# Agents\n", [CLAUDE]: "# Claude\n\nUse pnpm.\n" });
  await runInit(writeOpts(), h.deps);
  assert.equal(sectionCount(h.files[AGENTS]), 1);
  assert.equal(h.files[CLAUDE], `# Claude\n\nUse pnpm.\n\n${CLAUDE_IMPORT_LINE}\n`);
  assert.equal(sectionCount(h.files[CLAUDE]), 0, "the section is read through the import, not copied");
  assert.match(h.text(), /Added `@AGENTS\.md` to CLAUDE\.md: Claude Code reads AGENTS\.md through it\./);

  for (const imported of ["@AGENTS.md\n\n# Claude\n", "# Claude\n\nSee @./AGENTS.md for the rest.\n"]) {
    const kept = agentFilesHarness({ [AGENTS]: "# Agents\n", [CLAUDE]: imported });
    await runInit(writeOpts(), kept.deps);
    assert.equal(kept.files[CLAUDE], imported, JSON.stringify(imported));
    assert.ok(!kept.writes.includes(CLAUDE));
    assert.equal(sectionCount(kept.files[AGENTS]), 1);
  }
});

test("a re-run changes nothing, from each of the four starting points", async () => {
  const starts: Record<string, Record<string, string>> = {
    neither: {},
    "only AGENTS.md": { [AGENTS]: "# Agents\n" },
    "only CLAUDE.md": { [CLAUDE]: "# Rules\n" },
    both: { [AGENTS]: "# Agents\n", [CLAUDE]: "# Claude\n" },
  };
  for (const [name, files] of Object.entries(starts)) {
    const first = agentFilesHarness({ ...files });
    await runInit(writeOpts(), first.deps);
    const docs = { [AGENTS]: first.files[AGENTS], [CLAUDE]: first.files[CLAUDE] };

    // --force reaches the write step again on the same code: no agent doc is written.
    const again = agentFilesHarness({ ...first.files });
    await runInit(writeOpts({ force: true }), again.deps);
    assert.deepEqual(again.writes, [`${DIR}/.mcp.json`], name);
    assert.deepEqual({ [AGENTS]: again.files[AGENTS], [CLAUDE]: again.files[CLAUDE] }, docs, name);
    assert.match(again.text(), /already mentions this canvas: left alone\./, name);
    assert.doesNotMatch(again.text(), /Wrote (AGENTS|CLAUDE)\.md|Appended|Added `@AGENTS/, name);

    // And a plain rerun (already set up) touches no file at all.
    const rerun = agentFilesHarness({ ...first.files });
    await runInit(writeOpts(), rerun.deps);
    assert.deepEqual(rerun.writes, [], name);
  }

  // The planner over its own output plans nothing.
  const snippet = agentSnippet({ code: CODE, url: `https://x/c/${CODE}` });
  const once = planAgentDocs({ agents: null, claude: null }, snippet, CODE);
  const byFile = Object.fromEntries(once.writes.map((w) => [w.file, w.content]));
  assert.deepEqual(planAgentDocs({ agents: byFile["AGENTS.md"], claude: byFile["CLAUDE.md"] }, snippet, CODE).writes, []);
});

test("a project set up before this (the section in AGENTS.md, no CLAUDE.md) gets the import on the next --write", async () => {
  const snippet = agentSnippet({ code: CODE, url: `https://tandemcanvas.com/c/${CODE}` });
  const h = agentFilesHarness({
    [`${DIR}/.mcp.json`]: serializeMcpConfig(mergeMcpConfig(null, { code: CODE })),
    [AGENTS]: snippet,
  });
  await runInit(writeOpts({ force: true }), h.deps);
  assert.equal(h.files[AGENTS], snippet);
  assert.equal(h.files[CLAUDE], `${CLAUDE_IMPORT_LINE}\n`);
});
