/**
 * The shipped map (shipped.ts, TDM-43): computed from a real git history made
 * in a temp folder, and from ticket rows. No network; the facade test at the
 * end uses a fake API.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Gateway, serializeSession } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";
import { pickShippedEpic, runShippedCli } from "../src/shipped-cli.js";
import {
  areaOf,
  byNatural,
  isTestPath,
  linkedHashes,
  renderShipped,
  shipStateLine,
  shippedMap,
  shippedMarker,
  shippedTicketsOf,
  landedFrom,
  subjectNames,
  trailerNames,
  writeShipped,
  type GitRun,
  type ShippedIO,
  type ShippedTicket,
} from "../src/shipped.js";
import { gitReader } from "../src/vcs.js";

const EPIC = { id: "epic-refunds", title: "Refunds" };

const CHART_REFUND = "Statechart: refund an order\n  paid -> refunding : refund\n  refunding -> refunded [final] : the bank confirms\n";
const CHART_BUTTON_PLAN = "Statechart: refund button\n  hidden -> shown : the order is paid\n  shown -> pressed : click\n";
const CHART_BUTTON_BUILT = "Statechart: refund button\n  hidden -> shown : the order is paid\n  shown -> disabled : the window closed\n";

type Fixture = { dir: string; origin: string; git: GitRun; hash: Record<string, string>; sh: (args: string[], date?: string) => string };

/** A repo with one commit before the epic's tickets existed, then the epic's. Nothing is pushed and there is no remote yet. */
function fixtureRepo(t: { after: (fn: () => void) => void }): Fixture {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-shipped-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "work");
  const origin = path.join(root, "origin.git");
  fs.mkdirSync(dir);
  const sh = (args: string[], date?: string) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test", ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) },
    }).trim();
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  const commit = (subject: string, date: string) => {
    sh(["add", "-A"]);
    sh(["commit", "-q", "-m", subject], date);
    return sh(["rev-parse", "HEAD"]);
  };
  sh(["init", "-q", "-b", "main"]);
  const hash: Record<string, string> = {};
  write("README.md", "# shop\n");
  write("old.txt", "old\n");
  hash.init = commit("Initial commit", "2025-01-01T00:00:00Z");
  // Another board once had a TDM-1 in this repo: older than this epic's ticket.
  write("legacy.txt", "legacy\n");
  hash.legacy = commit("TDM-1: the old board's first ticket", "2025-06-01T00:00:00Z");
  write("apps/api/src/refund.ts", "export const refund = () => 1;\n");
  write("apps/api/test/refund.test.ts", 'test("refunds inside 30 days", () => {});\ntest("refuses after 30 days", () => {});\n');
  write("docs/REFUNDS.md", "# Refunds\n");
  hash.t1 = commit("launch/TDM-1: the refund endpoint", "2026-12-02T10:00:00Z");
  write("apps/api/src/refund.ts", "export const refund = () => 2;\nexport const window = 30;\n");
  write("apps/web/src/button.tsx", "export const Button = () => null;\n");
  write("apps/web/src/button.test.tsx", 'it("shows on a paid order", () => {});\n');
  fs.rmSync(path.join(dir, "old.txt"));
  hash.t2 = commit("TDM-2: the refund button", "2026-12-02T11:00:00Z");
  write("CHANGELOG.md", "refunds\n");
  hash.t3 = commit("chore: changelog", "2026-12-02T12:00:00Z");
  // A longer ref that starts the same is another ticket's.
  write("other.txt", "x\n");
  hash.t10 = commit("TDM-10: something else", "2026-12-02T13:00:00Z");
  return { dir, origin, git: gitReader(dir), hash, sh };
}

const tickets = (f: Fixture): ShippedTicket[] => [
  { id: "t-1", ref: "TDM-1", title: "Refund endpoint", state: "done", createdAt: "2026-12-02T09:00:00Z", updatedAt: "2026-12-02T10:05:00Z", body: `Surface: api.\n\nCheck: \`pnpm test\`\n\n${CHART_REFUND}`, result: `Landed abc on main (3 file(s), +3 -0; check \`pnpm test\` passed).\n\n${CHART_REFUND}` },
  { id: "t-2", ref: "TDM-2", title: "Refund button", state: "done", createdAt: "2026-12-02T09:00:00Z", updatedAt: "2026-12-02T11:05:00Z", body: `Surface: web.\n\nCheck: go test ./...\n\n${CHART_BUTTON_PLAN}`, result: `Done.\n\n${CHART_BUTTON_BUILT}` },
  { id: "t-3", ref: "TDM-3", title: "Changelog", state: "done", createdAt: "2026-12-02T09:00:00Z", updatedAt: "2026-12-02T12:05:00Z", result: "Statechart: changelog\n  empty -> written : a release\n", links: [`https://github.com/x/y/commit/${f.hash.t3.slice(0, 9)}`, "https://example.test/not-a-commit"] },
  { id: "t-4", ref: "TDM-4", title: "Refund email", state: "done", createdAt: "2026-12-02T09:00:00Z", updatedAt: "2026-12-03T08:00:00Z", body: "Statechart: refund email\n  none -> sent : refunded\n" },
];

test("the small rules: a ref before a colon, the hashes in links, areas, test paths, natural order", () => {
  assert.equal(subjectNames("launch/TDM-45: the pane", "TDM-45"), true);
  assert.equal(subjectNames("TDM-45: the pane", "tdm-45"), true);
  assert.equal(subjectNames("TDM-450: other", "TDM-45"), false);
  assert.equal(subjectNames("XTDM-45: other", "TDM-45"), false);
  assert.equal(subjectNames("mentions TDM-45 in passing", "TDM-45"), false);
  assert.deepEqual(linkedHashes(["https://github.com/a/b/commit/D6E7C7B", "https://github.com/a/b/pull/3", "https://github.com/a/b/commit/0123456789abcdef0123456789abcdef01234567?x=1"]), ["d6e7c7b", "0123456789abcdef0123456789abcdef01234567"]);
  assert.deepEqual(["apps/api/src/a.ts", "docs/PANE.md", "README.md"].map(areaOf), ["apps/api", "docs", "(root)"]);
  assert.deepEqual(["a/test/x.ts", "a/x.test.tsx", "a/x_test.go", "a/test_x.py", "a/x.ts", "a/contest/x.ts"].map(isTestPath), [true, true, true, true, false, false]);
  assert.deepEqual(["TDM-10", "TDM-9", "v0.10.0", "v0.2.2"].sort(byNatural), ["TDM-9", "TDM-10", "v0.2.2", "v0.10.0"]);
});

test("TDM-116: a Tandem-Ticket trailer names its ticket, and not a longer ref", () => {
  assert.equal(trailerNames("TDM-45", "TDM-45"), true);
  assert.equal(trailerNames(" tdm-45 ", "TDM-45"), true);
  assert.equal(trailerNames("TDM-9,TDM-45", "TDM-45"), true);
  assert.equal(trailerNames("TDM-450", "TDM-45"), false);
  assert.equal(trailerNames("XTDM-45", "TDM-45"), false);
  assert.equal(trailerNames("", "TDM-45"), false);
  assert.equal(trailerNames("TDM-45", " "), false);
});

test("TDM-116: commits Tandem landed are found by their Tandem-Ticket trailer; the date guard and the subject match still hold", async (t) => {
  const f = fixtureRepo(t);
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(f.dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(f.dir, rel), text);
  };
  const landed = (subject: string, trailers: string, date: string) => {
    f.sh(["add", "-A"]);
    f.sh(["commit", "-q", "-m", subject, "-m", "What changed, in the worker's words.", "-m", trailers], date);
    return f.sh(["rev-parse", "HEAD"]);
  };
  write("pane/old.ts", "old\n");
  // Another board's TDM-20 in this repo, older than this epic's ticket.
  const older = landed("Pane rules, the old board's", "Tandem-Ticket: TDM-20\nTandem-Agent: someone", "2026-11-01T00:00:00Z");
  write("pane/state.ts", "export const here = 1;\n");
  write("pane/state.test.ts", 'test("keeps this repo\'s rules", () => {});\n');
  const t20 = landed("Pane state keeps only this repo's rules and proposals", "Tandem-Ticket: TDM-20\nTandem-Agent: rules-here\nTandem-Model: claude-opus-5-5", "2026-12-07T02:39:00Z");
  write("pane/render.ts", "export const line = 1;\n");
  const t21 = landed("Rules heading and list say how many rules belong to other repos", "tandem-ticket: TDM-21\nTandem-Agent: rules-here", "2026-12-07T02:43:00Z");
  write("other.ts", "x\n");
  landed("A longer ref's landing", "Tandem-Ticket: TDM-210", "2026-12-07T02:50:00Z");
  // A subject with the ref and the trailer too: found once.
  write("pane/both.ts", "x\n");
  const t22 = landed("TDM-22: both ways", "Tandem-Ticket: TDM-22", "2026-12-07T02:55:00Z");
  // The merge that brings the epic in names the refs without a colon: not a ticket's commit.
  write("CHANGELOG.md", "pane\n");
  landed("Merge the pane-rules epic (TDM-20, TDM-21)", "Claude-Session: x", "2026-12-07T03:00:00Z");

  const ticket = (ref: string): ShippedTicket => ({ id: ref, ref, title: ref, state: "done", createdAt: "2026-12-07T02:00:00Z", updatedAt: "2026-12-07T03:00:00Z" });
  const map = await shippedMap(f.git, { epic: { id: "epic-pane", title: "Pane rules" }, tickets: [ticket("TDM-20"), ticket("TDM-21"), ticket("TDM-22")] });
  assert.deepEqual(map.tickets.map((k) => [k.ref, k.commits.map((c) => c.hash)]), [
    ["TDM-20", [t20]],
    ["TDM-21", [t21]],
    ["TDM-22", [t22]],
  ]);
  assert.ok(!map.tickets.some((k) => k.commits.some((c) => c.hash === older)));
  // The subject is the subject, not the trailer or the body.
  assert.equal(map.tickets[0].commits[0].subject, "Pane state keeps only this repo's rules and proposals");
  assert.deepEqual(map.totals, { commits: 3, files: 4, added: 4, removed: 0, testCases: 1 });
  assert.doesNotMatch(renderShipped(map), /no commit found/);
});

test("TDM-119: the Landed line of a result finds a landing that carries no ref; a cherry-picked one counts once", async (t) => {
  const f = fixtureRepo(t);
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(f.dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(f.dir, rel), text);
  };
  const commit = (subject: string, date: string, body?: string) => {
    f.sh(["add", "-A"]);
    f.sh(["commit", "-q", "-m", subject, ...(body ? ["-m", body] : [])], date);
    return f.sh(["rev-parse", "HEAD"]);
  };
  const landedLine = (sha: string, branch: string) => `Done.\n\nLanded ${sha.slice(0, 10)} on ${branch} (1 file(s), +1 -0).\nWorked in /wt on branch tandem-wip/x.`;

  // On main, landed before trailers existed: a plain subject and nothing else.
  write("pane/a.ts", "a\n");
  const inHistory = commit("The pane drops the words", "2026-12-06T01:00:00Z");
  // On an epic branch not merged yet.
  f.sh(["checkout", "-q", "-b", "tandem/epic"]);
  write("pane/b.ts", "b\n");
  const unmerged = commit("The headline is the same everywhere", "2026-12-06T02:00:00Z");
  // Landed on the epic branch with a trailer, then cherry-picked onto main.
  write("pane/c.ts", "c\n");
  const landed = commit("A strip keeps Behaviour on screen", "2026-12-06T03:00:00Z", "Tandem-Ticket: TDM-32");
  f.sh(["checkout", "-q", "main"]);
  f.sh(["cherry-pick", "-x", landed], "2026-12-06T04:00:00Z");
  const picked = f.sh(["rev-parse", "HEAD"]);
  assert.notEqual(picked, landed);

  const ticket = (ref: string, result: string): ShippedTicket => ({ id: ref, ref, title: ref, state: "done", createdAt: "2026-12-06T00:00:00Z", updatedAt: "2026-12-06T05:00:00Z", result });
  const map = await shippedMap(f.git, {
    epic: { id: "epic-words", title: "Fewer words" },
    tickets: [
      ticket("TDM-30", landedLine(inHistory, "tandem/epic")),
      ticket("TDM-31", landedLine(unmerged, "tandem/epic")),
      ticket("TDM-32", landedLine(landed, "tandem/epic")),
      // A sha this repo does not have: nothing.
      ticket("TDM-33", landedLine("0123456789abcdef0123456789abcdef01234567", "tandem/epic")),
    ],
  });
  assert.deepEqual(map.tickets.map((k) => [k.ref, k.commits.map((c) => c.hash)]), [
    ["TDM-30", [inHistory]],
    ["TDM-31", [unmerged]],
    ["TDM-32", [picked]],
    ["TDM-33", []],
  ]);
  assert.equal(map.totals.commits, 3);
  assert.deepEqual(landedFrom("api: Landed abcdef1234 on main (2 file(s)).\nnot a landing"), [{ repo: "api", sha: "abcdef1234", branch: "main", checkPassed: false }]);
});

test("the map of an epic: each ticket's commits, areas, shared files, behaviour, tests, docs and checks, from the history", async (t) => {
  const f = fixtureRepo(t);
  const map = await shippedMap(f.git, { epic: { ...EPIC, summary: "Refunds work.\nNot run in production." }, tickets: tickets(f) });

  // Tickets: by subject (not the older commit with the same ref, not TDM-10's), by link, and one with none.
  assert.deepEqual(map.tickets.map((k) => [k.ref, k.commits.map((c) => c.hash)]), [
    ["TDM-1", [f.hash.t1]],
    ["TDM-2", [f.hash.t2]],
    ["TDM-3", [f.hash.t3]],
    ["TDM-4", []],
  ]);
  assert.equal(map.finished, "2026-12-03");
  assert.deepEqual(map.totals, { commits: 3, files: 7, added: 9, removed: 2, testCases: 3 });

  assert.deepEqual(map.areas, [
    { area: "(root)", files: 2, added: 1, removed: 1, filesAdded: 1, filesDeleted: 1, tickets: ["TDM-2", "TDM-3"] },
    { area: "apps/api", files: 2, added: 5, removed: 1, filesAdded: 2, filesDeleted: 0, tickets: ["TDM-1", "TDM-2"] },
    { area: "apps/web", files: 2, added: 2, removed: 0, filesAdded: 2, filesDeleted: 0, tickets: ["TDM-2"] },
    { area: "docs", files: 1, added: 1, removed: 0, filesAdded: 1, filesDeleted: 0, tickets: ["TDM-1"] },
  ]);
  assert.deepEqual(map.shared, [{ path: "apps/api/src/refund.ts", tickets: ["TDM-1", "TDM-2"] }]);

  assert.deepEqual(map.behaviour, [
    { ticket: "TDM-1", machine: "refund an order", verdict: "built as planned (2 transitions)" },
    { ticket: "TDM-2", machine: "refund button", verdict: "built, differs from the plan: 1 transition added, 1 transition of the plan left out (2 transitions in all)" },
    { ticket: "TDM-3", machine: "changelog", verdict: "built, not in the plan (1 transition)" },
    { ticket: "TDM-4", machine: "refund email", verdict: "planned, not stated as built" },
  ]);
  assert.deepEqual(map.tests, [
    { path: "apps/api/test/refund.test.ts", status: "added", cases: 2 },
    { path: "apps/web/src/button.test.tsx", status: "added", cases: 1 },
  ]);
  assert.deepEqual(map.docs, ["CHANGELOG.md", "docs/REFUNDS.md"]);
  assert.deepEqual(map.checks, [
    { ticket: "TDM-1", command: "pnpm test", record: "passed" },
    { ticket: "TDM-2", command: "go test ./...", record: "no record" },
  ]);

  const text = renderShipped(map);
  assert.match(text, /^## Shipped: Refunds \(finished 2026-12-03\)\n/);
  assert.match(text, /\*\*Ship state:\*\* committed, not pushed: 3 commits, and this repo has no remote/);
  assert.match(text, /3 commits, 7 files, \+9 −2 lines, 3 test cases added\./);
  assert.match(text, new RegExp(`\\| TDM-1 Refund endpoint \\| done \\| \`${f.hash.t1.slice(0, 7)}\` \\|`));
  assert.match(text, /\| TDM-4 Refund email \| done \| no commit found \|/);
  assert.match(text, /\| `apps\/api` \| 2 \| \+5 \| −1 \| 2 \| 0 \| TDM-1, TDM-2 \|/);
  assert.match(text, /Files that more than one ticket changed:\n\n- `apps\/api\/src\/refund\.ts`: TDM-1, TDM-2/);
  assert.match(text, /- TDM-4 `refund email`: planned, not stated as built/);
  assert.match(text, /- `apps\/api\/test\/refund\.test\.ts` \(new\): \+2/);
  assert.match(text, /Docs changed, which is where how to use it is written:\n\n- `CHANGELOG\.md`\n- `docs\/REFUNDS\.md`/);
  assert.match(text, /- TDM-1 `pnpm test`: passed, recorded by the gate\n- TDM-2 `go test \.\/\.\.\.`: no record that the gate ran it/);
  assert.match(text, /### In the agent's words\n\nThe one part that is not computed:\n\n> Refunds work\.\n> Not run in production\./);
  assert.ok(text.endsWith(shippedMarker("epic-refunds")));
  // The agent's words are last, after every computed part.
  assert.ok(text.indexOf("### Checks") < text.indexOf("### In the agent's words"));

  // The same history, read again and with the rows in another order: the same text.
  const again = await shippedMap(gitReader(f.dir), { epic: { ...EPIC, summary: "Refunds work.\nNot run in production." }, tickets: [...tickets(f)].reverse() });
  assert.equal(renderShipped(again), text);
  // From a folder inside the repo: the same map.
  const inside = await shippedMap(gitReader(path.join(f.dir, "apps", "api")), { epic: EPIC, tickets: tickets(f) });
  assert.deepEqual(inside.totals, map.totals);
});

test("the four ship states, read from git: not committed, committed, pushed, released", async (t) => {
  const f = fixtureRepo(t);
  const state = async (rows = tickets(f)) => (await shippedMap(f.git, { epic: EPIC, tickets: rows })).state;

  // No commit carries a ticket of the epic.
  const none = await shippedMap(f.git, { epic: EPIC, tickets: [{ id: "t-9", ref: "TDM-99", title: "Nothing yet", state: "approved" }] });
  assert.deepEqual(none.state, { kind: "not committed" });
  assert.match(renderShipped(none), /\*\*Ship state:\*\* not committed/);
  assert.match(renderShipped(none), /No commit, so no file\./);
  assert.match(renderShipped(none), /\| TDM-99 Nothing yet \| approved \|  \|/, "an open ticket with no commit is not flagged");
  assert.doesNotMatch(renderShipped(none), /In the agent's words/);

  assert.deepEqual(await state(), { kind: "committed, not pushed", commits: 3, pushed: 0 });

  // A remote that has only the first of the epic's commits.
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", f.origin]);
  f.sh(["remote", "add", "origin", f.origin]);
  f.sh(["push", "-q", "origin", `${f.hash.t1}:refs/heads/main`]);
  assert.deepEqual(await state(), { kind: "committed, not pushed", commits: 3, pushed: 1, remote: "origin/main" });
  assert.equal(shipStateLine(await state()), "committed, not pushed: 1 of 3 commits on origin/main");

  f.sh(["push", "-q", "origin", "main"]);
  // A tag that holds only part of the epic is not its release.
  f.sh(["tag", "v0.9.0", f.hash.t1]);
  assert.deepEqual(await state(), { kind: "pushed, in no release", commits: 3, remote: "origin/main" });

  f.sh(["tag", "v1.10.0"]);
  f.sh(["tag", "v1.2.0"]);
  assert.deepEqual(await state(), { kind: "released", commits: 3, remote: "origin/main", tags: ["v1.2.0", "v1.10.0"] });
  assert.equal(shipStateLine(await state()), "released in `v1.2.0`, `v1.10.0`: 3 commits on origin/main");
});

test("the note is created once, then rewritten in place, and left alone when nothing changed", async () => {
  const notes: Array<{ noteId: string; body: string }> = [{ noteId: "n-other", body: `## Shipped: Other\n${shippedMarker("epic-other")}` }];
  const calls: string[] = [];
  const io: ShippedIO = {
    read: async () => notes.map((n) => ({ ...n })),
    update: async (noteId, body) => {
      calls.push(`update ${noteId}`);
      notes.find((n) => n.noteId === noteId)!.body = body;
    },
    create: async (body) => {
      calls.push("create");
      notes.push({ noteId: `n-${notes.length}`, body });
      return { noteId: `n-${notes.length - 1}` };
    },
  };
  const text = (state: string) => `## Shipped: Refunds\n**Ship state:** ${state}\n${shippedMarker("epic-refunds")}`;
  assert.deepEqual(await writeShipped(io, "epic-refunds", text("committed, not pushed")), { noteId: "n-1", wrote: "created" });
  assert.deepEqual(await writeShipped(io, "epic-refunds", text("committed, not pushed")), { noteId: "n-1", wrote: "unchanged" });
  assert.deepEqual(await writeShipped(io, "epic-refunds", text("released in `v1.0.0`")), { noteId: "n-1", wrote: "updated" });
  assert.deepEqual(calls, ["create", "update n-1"]);
  assert.match(notes[1].body, /released in `v1\.0\.0`/);
  assert.match(notes[0].body, /Shipped: Other/, "another epic's note is not touched");
});

// ── On the completion that finishes the epic, and from the command ──

const EPIC_ID = "22222222-2222-4222-8222-222222222222";

function fakeBoard(f: Fixture | undefined, opts: { drained: boolean }) {
  const notes: Array<{ id: string; body: string; document: string }> = [];
  const epicPayload: Record<string, unknown> = { title: "Refunds", body: "Refunds.", linkedIds: ["note-plan"] };
  const real = globalThis.fetch;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const rows = (f ? tickets(f) : [{ id: "t-1", ref: "TDM-1", title: "Refund endpoint", state: "done" } as ShippedTicket]).map((k) => ({
    id: k.id,
    ticketId: k.ref,
    state: k.state,
    createdAt: k.createdAt,
    updatedAt: k.updatedAt,
    result: k.result,
    payload: { title: k.title, body: k.body, epicId: EPIC_ID, links: k.links },
  }));
  const rollup = { id: EPIC_ID, title: "Refunds", state: "approved", tasks: { total: 4, byState: opts.drained ? { done: 4 } : { done: 3, executing: 1 } }, done: [], drained: opts.drained, summaryNeeded: false, lastActivity: "2026-12-03T08:00:00Z" };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const p = url.pathname;
    if (p === "/api/mcp/auth") return json({ token: "t", canvasId: "canvas-shipped", canvasName: "Shop", canvasCode: "SHIPPED1" });
    if (p === "/api/canvas/epics") return json({ epics: [rollup] });
    if (p === "/api/canvas/actions" && method === "GET") return json({ actions: url.searchParams.get("type") === "epic" ? [] : rows });
    if (p.startsWith("/api/canvas/actions/") && method === "GET") return json({ action: { id: EPIC_ID, type: "epic", state: "approved", payload: { ...epicPayload } } });
    if (p.startsWith("/api/canvas/actions/") && method === "PATCH") {
      if (body?.payload) {
        Object.assign(epicPayload, body.payload);
        return json({ action: { id: EPIC_ID, payload: body.payload } });
      }
      return json({ completed: true, action: { id: "t-4", ticketId: "TDM-4", state: "done", payload: { title: "Refund email", epicId: EPIC_ID } } });
    }
    if (p === "/api/canvas/documents/Shipped/notes") return json({ document: { id: "doc-shipped", name: "Shipped" }, notes: notes.map((n) => ({ id: n.id, body: n.body })) });
    if (p === "/api/canvas/documents" && method === "GET") return json({ documents: [{ id: "doc-shipped", type: "notes", name: "Shipped" }] });
    if (p === "/api/canvas/notes" && method === "POST") {
      notes.push({ id: `note-${notes.length + 1}`, body: String(body?.body ?? ""), document: String(body?.document ?? "") });
      return json({ note: { id: `note-${notes.length}` }, id: `note-${notes.length}` }, 201);
    }
    if (p.startsWith("/api/canvas/notes/") && method === "PATCH") {
      notes.find((n) => n.id === p.split("/").pop())!.body = String(body?.body ?? "");
      return json({ ok: true });
    }
    return json({ error: "not found" }, 404);
  }) as typeof globalThis.fetch;
  return { notes, epicPayload, restore: () => (globalThis.fetch = real) };
}

const gatewayIn = (projectDir?: string): Gateway => {
  const gw = new Gateway({ apiUrl: "http://api.test", ...(projectDir ? { projectDir } : {}) });
  gw.adoptSession(serializeSession({ token: "jwt", canvasId: "canvas-shipped", canvasName: "Shop", canvasCode: "SHIPPED1", agentName: "tester" }));
  return gw;
};

test("the completion that finishes an epic writes its map to the Shipped tab and says its ship state", async (t) => {
  const f = fixtureRepo(t);
  const board = fakeBoard(f, { drained: true });
  try {
    const done = (await handleFacadeTool(gatewayIn(f.dir), "task_complete", { id: "TDM-4", result: "Sent.", epicSummary: "Refunds work." })) as Record<string, any>;
    assert.equal(done.completed, true);
    assert.equal(done.shipped.made, true, done.shipped.reason);
    assert.equal(done.shipped.wrote, "created");
    assert.equal(done.shipped.document, "Shipped");
    assert.equal(done.shipped.state, "committed, not pushed: 3 commits, and this repo has no remote");
    assert.deepEqual([done.shipped.tickets, done.shipped.commits, done.shipped.files], [4, 3, 7]);
    assert.equal(board.notes.length, 1);
    assert.equal(done.shipped.noteId, board.notes[0].id);
    assert.match(board.notes[0].body, /^## Shipped: Refunds/);
    assert.match(board.notes[0].body, /> Refunds work\./, "the summary passed on this call is in it, labelled");
    assert.ok(board.notes[0].body.includes(shippedMarker(EPIC_ID)));
    assert.equal(board.notes[0].document, "doc-shipped", "in the Shipped tab");
    assert.equal(done.shipped.linkedOnEpic, true);
    assert.deepEqual(board.epicPayload.linkedIds, ["note-plan", board.notes[0].id], "linked on the epic, beside what was linked");
    assert.equal(board.epicPayload.summary, "Refunds work.", "the summary write is kept");
  } finally {
    board.restore();
  }
});

test("no map while the epic has open work; with no project folder or no repo the completion still succeeds and says why", async (t) => {
  const f = fixtureRepo(t);
  const open = fakeBoard(f, { drained: false });
  try {
    const done = (await handleFacadeTool(gatewayIn(f.dir), "task_complete", { id: "TDM-4", result: "Sent." })) as Record<string, any>;
    assert.equal(done.completed, true);
    assert.equal("shipped" in done, false);
    assert.equal(open.notes.length, 0);
  } finally {
    open.restore();
  }
  const board = fakeBoard(f, { drained: true });
  try {
    const hosted = (await handleFacadeTool(gatewayIn(), "task_complete", { id: "TDM-4", result: "Sent." })) as Record<string, any>;
    assert.equal(hosted.completed, true);
    assert.equal(hosted.shipped.made, false);
    assert.match(hosted.shipped.reason, /no project folder/);
    const bare = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-shipped-norepo-")));
    t.after(() => fs.rmSync(bare, { recursive: true, force: true }));
    const outside = (await handleFacadeTool(gatewayIn(bare), "task_complete", { id: "TDM-4", result: "Sent." })) as Record<string, any>;
    assert.equal(outside.completed, true);
    assert.equal(outside.shipped.made, false);
    assert.match(outside.shipped.reason, /is not in a git repository/);
    assert.equal(board.notes.length, 0);
  } finally {
    board.restore();
  }
});

test("tdmcli shipped: prints without writing, writes the note, rewrites it after a push, lists, and refuses a name that fits nothing", async (t) => {
  const f = fixtureRepo(t);
  const board = fakeBoard(f, { drained: true });
  const run = async (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runShippedCli(argv, { cwd: f.dir, env: {}, out: (s) => out.push(s), err: (s) => err.push(s), gateway: async () => gatewayIn(f.dir) });
    return { code, out: out.join(""), err: err.join("") };
  };
  try {
    const printed = await run(["--print", "--code", "SHIPPED1"]);
    assert.equal(printed.code, 0, printed.err);
    assert.match(printed.out, /^## Shipped: Refunds/);
    assert.equal(board.notes.length, 0, "--print writes nothing");

    const wrote = await run(["refunds", "--code", "SHIPPED1"]);
    assert.equal(wrote.code, 0);
    assert.match(wrote.out, /^Refunds\n {2}committed, not pushed: 3 commits, and this repo has no remote\n {2}3 commits, 7 files\. The note in the Shipped tab was created\.\n$/);
    assert.equal(board.notes.length, 1);
    assert.match((await run(["--code", "SHIPPED1"])).out, /was already current/);

    execFileSync("git", ["init", "-q", "--bare", "-b", "main", f.origin]);
    f.sh(["remote", "add", "origin", f.origin]);
    f.sh(["push", "-q", "origin", "main"]);
    f.sh(["tag", "v1.0.0"]);
    assert.match((await run(["--code", "SHIPPED1"])).out, /released in `v1\.0\.0`: 3 commits on origin\/main\n.*was updated/s);
    assert.equal(board.notes.length, 1, "the same note");
    assert.match(board.notes[0].body, /\*\*Ship state:\*\* released in `v1\.0\.0`/);

    assert.equal((await run(["--list", "--code", "SHIPPED1"])).out, "2026-12-03  Refunds\n");
    const missing = await run(["payroll", "--code", "SHIPPED1"]);
    assert.equal(missing.code, 1);
    assert.match(missing.err, /no epic named "payroll"/);
    assert.equal((await run(["--nope"])).code, 64);
  } finally {
    board.restore();
  }
  const epics = [{ id: "a", title: "Refunds", state: "approved" }, { id: "b", title: "Refunds by email", state: "approved" }];
  assert.equal(pickShippedEpic(epics, "refunds").epic?.id, "a", "an exact title wins over one that contains it");
  assert.equal(pickShippedEpic(epics, "b").epic?.id, "b");
  assert.equal(pickShippedEpic(epics, "refund").several.length, 2);
  assert.deepEqual(shippedTicketsOf([{ id: "x", ticketId: "TDM-7", state: "done", payload: { title: "T", epicId: "a", links: ["l", 3] } }, { id: "y", payload: { epicId: "b" } }], "a"), [{ id: "x", ref: "TDM-7", title: "T", state: "done", links: ["l"] }]);
});
