/**
 * TDM-97: what tripped is named where a held plan shows in the pane. The plan
 * of a held epic leads with HELD BY: the rule id and its verdict, the rule's
 * sentence, the ticket ref and the line of its text that matched, before the
 * plan itself. A trip in the epic's own text is named as the epic's, and the
 * card of held tickets under an approved epic reads the epic's text too, as
 * the proposal check does (vcs.ts `epicHeld`).
 *
 * The fixture is the real case: when TDM-97 was first proposed, the datastore
 * check held it on an example in its own text, and the pane led with counts
 * ("no done condition") instead of the trip. Fakes only: a temp repo that
 * stores in SQLite, a temp rules file, no server.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { renderHeldGroupCard, renderPane, renderPlanView, heldEntries } from "../src/pane/render.js";
import { planDecisions, proposedTicketsOf, withHeldReasons, type PaneState, type PaneTicket, type PaneTicketRow, type PlanRead } from "../src/pane/state.js";
import { loadRules, type Rule } from "../src/decisions.js";

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
/** Lines as one text: the box's edge and the wrap's indent dropped, so a wrapped sentence reads whole. */
const flat = (lines: string[]) => lines.map((l) => plain(l).replace(/^\s*[┌│└]?\s*/, "")).join(" ");

/** The board's own rule, as the owner saved it. */
const KEEP_ONE_DATASTORE = {
  id: "keep-one-datastore",
  say: "This repo uses modernc.org/sqlite for storage. Ask before adding another datastore.",
  verdict: "ask",
  match: { deps: ["pg", "postgres", "mongodb", "redis", "ioredis", "@supabase/supabase-js", "supabase", "firebase"] },
  example: { file: "apps/api/go.mod", text: "\tgithub.com/jackc/pgx/v5 v5.0.0" },
};

const EPIC = { id: "e-auto", title: "Auto by default", body: "New boards are on auto. A plan waits only when a rule trips." };
/** TDM-97 as first proposed: its example line names a datastore the repo does not have. */
const TRIP_LINE = "Real case for the fixture: the pane held a ticket that said Use Redis for the score cache.";
const TICKETS = [
  { n: 95, title: "New boards are born on auto", body: "Surface: apps/api/internal/store/sqlite/schema.sql.\nDone when a new board reads auto." },
  { n: 97, title: "What tripped is named everywhere a held plan shows", body: `Surface: apps/mcp-gateway/src/pane/render.ts.\n${TRIP_LINE}\nDone when the Waiting card leads with the trip.` },
];

/** A repo that stores in SQLite and nothing else, and the rules file, for the length of `run`. */
async function withFixture<T>(run: (env: NodeJS.ProcessEnv, repo: string, rules: Rule[]) => Promise<T>): Promise<T> {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "held-trip-repo-"));
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "shop", dependencies: { "better-sqlite3": "^11.0.0" } }, null, 2));
  fs.writeFileSync(path.join(repo, "src/db.ts"), "export const db = 1;\n");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "held-trip-data-"));
  const file = path.join(data, "decisions.json");
  fs.writeFileSync(file, JSON.stringify({ rules: [KEEP_ONE_DATASTORE] }));
  try {
    const env = { TANDEM_DECISIONS: file, TANDEM_VCS_REPO: repo, TANDEM_DATA_DIR: data };
    return await run(env, repo, loadRules(env).rules);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
}

const row = (t: (typeof TICKETS)[number], own = false): PaneTicketRow => ({
  id: `t-${t.n}`,
  ticketId: `TDM-${t.n}`,
  title: t.title,
  state: "proposed",
  epicId: EPIC.id,
  hasCheck: false,
  ...(own ? { requiresApproval: true as const } : {}),
});

function heldState(epicState = "proposed", own = [false, true]): PaneState {
  const rows = TICKETS.map((t, i) => row(t, own[i]));
  return {
    canvas: { name: "Tandem", code: "MRH2JLK8", url: "" },
    code: "MRH2JLK8",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: epicState === "proposed" ? 1 : 0, proposedTasks: rows.length },
    working: [],
    epics: [{ id: EPIC.id, title: EPIC.title, state: epicState, counts: { proposed: rows.length }, drained: false }],
    tickets: { epics: [{ id: EPIC.id, title: EPIC.title, state: epicState, tickets: rows, intro: EPIC.body, proposedBy: "agent:readme-manifesto", createdAt: "2026-12-06T21:00:00Z" }], loose: [] },
    fires: [],
    rules: { file: "", active: [], retired: [], rules: [] },
    problems: [],
    readAt: "2026-12-06T21:30:00Z",
  } as unknown as PaneState;
}

function planRead(epicBody = EPIC.body): PlanRead {
  const tickets: PlanRead["tickets"] = {};
  for (const t of TICKETS) tickets[`t-${t.n}`] = { ok: true, id: `t-${t.n}`, ticketId: `TDM-${t.n}`, title: t.title, state: "proposed", body: t.body, progress: [], links: [] } satisfies PaneTicket;
  return { epic: { ok: true, id: EPIC.id, title: EPIC.title, state: "proposed", body: epicBody }, tickets };
}

const decide = (env: NodeJS.ProcessEnv, epicBody = EPIC.body) =>
  planDecisions({ epic: { title: EPIC.title, body: epicBody }, tickets: TICKETS.map((t) => ({ id: `t-${t.n}`, title: t.title, body: t.body })) }, env);

test("a held epic's plan leads with the trip: rule id, verdict, sentence, ticket ref and the matched line in its first 6 lines", async () => {
  await withFixture(async (env) => {
    const decisions = await decide(env);
    const hit = decisions.hits.find((h) => h.taskId === "t-97");
    assert.ok(hit, `TDM-97 trips: ${JSON.stringify(decisions.hits)}`);
    assert.equal(hit.ruleId, "keep-one-datastore");
    assert.equal(hit.verdict, "ask");
    assert.equal(decisions.hits.filter((h) => h.taskId === "t-95").length, 0, "the clean ticket trips nothing");

    for (const width of [80, 50]) {
      const { body } = renderPlanView(heldState(), { epicId: EPIC.id, read: planRead(), decisions }, { width, color: false, now: Date.parse("2026-12-06T21:30:00Z") });
      // At 80 columns the whole trip is in the first 6 lines; at 50 it wraps, and still comes before the plan.
      const planAt = body.findIndex((l) => /^PLAN {2}/.test(plain(l)));
      const first = body.slice(0, width >= 80 ? 6 : planAt).map(plain).join("\n");
      const joined = first.replace(/\n\s*/g, " ");
      assert.match(body[0], /^HELD BY {2}rule keep-one-datastore\b.*\(ask\)$/, `the card opens on the trip at ${width}:\n${first}`);
      assert.match(joined, /"This repo uses modernc\.org\/sqlite for storage\. Ask before adding another datastore\."/, `the sentence at ${width}:\n${first}`);
      assert.match(joined, /TDM-97 matched "/, `the ticket ref at ${width}:\n${first}`);
      assert.match(joined, /Use Redis for the score cache/, `the matched line at ${width}:\n${first}`);
      // The plan follows the trip: its head and counts come after.
      assert.ok(planAt > body.findIndex((l) => /TDM-97 matched/.test(plain(l))), "the plan comes after the trip");
      for (const l of body.slice(0, planAt)) assert.ok([...plain(l)].length <= width, `over ${width}: ${l}`);
    }

    // On the live screen, under Waiting: the card's first 6 lines carry the same.
    const screen = renderPane(heldState(), { width: 84, height: 30, section: "waiting", plan: { epicId: EPIC.id, read: planRead(), decisions }, color: false, now: Date.parse("2026-12-06T21:30:00Z") }).map(plain);
    const top = screen.findIndex((l) => l.includes("┌"));
    assert.ok(top >= 0, screen.join("\n"));
    const card = flat(screen.slice(top, top + 6));
    for (const want of [/HELD BY {2}rule keep-one-datastore \(ask\)/, /Ask before adding another datastore/, /TDM-97/, /Use Redis for the score cache/]) assert.match(card, want, card);
  });
});

test("a trip in the epic's own text is named as the epic's, and its tickets are not said to have asked by themselves", async () => {
  await withFixture(async (env) => {
    const epicBody = "Move the scores to Supabase.";
    const decisions = await decide(env, epicBody);
    assert.equal(decisions.epicHeld, true);
    const state = heldState("proposed", [true, true]);
    const { body } = renderPlanView(state, { epicId: EPIC.id, read: planRead(epicBody), decisions }, { width: 80, color: false });
    const text = body.map(plain).join("\n");
    assert.match(body.slice(0, 6).map(plain).join("\n"), /HELD BY {2}rule keep-one-datastore \(ask\)[\s\S]*the epic matched "Move the scores to Supabase\."/, text);
    assert.match(text, /A trip in the epic's own text holds every ticket under it\./);
    assert.doesNotMatch(text, /asked for its own approval/, "the epic's trip is the reason, not the ticket's own ask");
  });
});

test("held tickets under an approved epic read the epic's text too, and their card leads with the trip", async () => {
  await withFixture(async (_env, repo, rules) => {
    const epicBody = "Move the scores to Supabase.";
    const tasks = TICKETS.map((t) => ({ id: `t-${t.n}`, ticketId: `TDM-${t.n}`, state: "proposed", payload: { title: t.title, body: t.body, epicId: EPIC.id, requiresApproval: true } }));
    const epics = [{ id: EPIC.id, title: EPIC.title, state: "approved", counts: { proposed: 2 }, drained: false }];
    const proposed = proposedTicketsOf(tasks, epics, [{ id: EPIC.id, payload: { title: EPIC.title, body: epicBody } }]);
    assert.ok(proposed.every((t) => t.held && t.epicText?.includes("Supabase")), "each held ticket carries its epic's text");

    const base = heldState("approved", [true, true]);
    const state = withHeldReasons({ ...base, rules: { ...base.rules!, rules }, waitingOnYou: { ...base.waitingOnYou, proposedEpics: 0, proposedTickets: proposed } } as PaneState, repo);
    const reasons95 = state.heldReasons?.["t-95"] ?? [];
    assert.ok(reasons95.some((r) => r.epic && r.ruleId === "keep-one-datastore"), `TDM-95 waits on the epic's trip: ${JSON.stringify(reasons95)}`);
    assert.ok((state.heldReasons?.["t-97"] ?? []).some((r) => !r.epic && /Redis/.test(r.text)), "TDM-97 keeps its own trip");

    const [entry] = heldEntries(state);
    assert.equal(entry.kind, "epic");
    const card = renderHeldGroupCard((entry as Extract<typeof entry, { kind: "epic" }>).group, { width: 84, at: 0, of: 1, color: false }).map(plain);
    const first = flat(card.slice(0, 6));
    assert.match(first, /HELD BY {2}rule keep-one-datastore \(ask\)/, card.join("\n"));
    assert.match(first, /Ask before adding another datastore/);
    assert.match(first, /the epic matched "Move the scores to Supabase\."/);
    assert.doesNotMatch(card.join("\n"), /its proposer asked/);
  });
});
