/**
 * The run itself, started by workspace-run.mjs with a throwaway server already
 * up (RUN_API) and every path under one temp folder (RUN_TMP). Do not run this
 * file directly: the launcher owns the server and the safety checks.
 *
 * A workspace folder that is not a git repo, holding `teleop` (on main,
 * developing on main, no settings) and `robot` (checked out on v1, developing
 * on release-2, with settings), plus a shared worktrees folder that already
 * holds two of the owner's robot worktrees. One board, one epic of four
 * tickets proposed from the workspace folder, approved as the board's local
 * owner, then each ticket claimed, worked and completed through the gateway's
 * real tool routing (server.ts dispatch: isFacadeTool ? handleFacadeTool :
 * handleTool, inside gateway.runInCallScope).
 */
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const TMP = need("RUN_TMP");
const API = need("RUN_API");
const PKG = need("RUN_PKG");
const TSX = need("RUN_TSX");
if (/:(7891|7899)\b/.test(API)) throw new Error(`refusing: ${API} is not a throwaway server`);

const { Gateway } = await import(`${PKG}/src/gateway.ts`);
const { handleTool } = await import(`${PKG}/src/tools.ts`);
const { handleFacadeTool, isFacadeTool } = await import(`${PKG}/src/facade.ts`);
const { applySettingWords, settingsProblems, writeRepoSettings, repoSettingsPath, settingsFor } = await import(`${PKG}/src/reposettings.ts`);
const { parseRuleArgs, saveRule } = await import(`${PKG}/src/decisions-cli.ts`);
const { slugify } = await import(`${PKG}/src/vcs.ts`);
const { settleBoardNotes } = await import(`${PKG}/src/folders.ts`);
const { forgetWorkspaceCache } = await import(`${PKG}/src/workspace.ts`);

function need(k: string): string {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is not set: run scripts/workspace-run.mjs, not this file`);
  return v;
}

// ── output and checks ──────────────────────────────────────────────────────

const failures: string[] = [];
let checks = 0;
const out = (s = "") => process.stdout.write(`${s}\n`);
const step = (title: string) => out(`\n== ${title}`);
const show = (label: string, v: unknown) => {
  const text = typeof v === "string" ? v : JSON.stringify(v, null, 2);
  out(`${label}:`);
  for (const line of String(text).trimEnd().split("\n")) out(`  ${line}`);
};
function expect(ok: unknown, what: string): boolean {
  checks++;
  out(`${ok ? "  ok   " : "  FAIL "} ${what}`);
  if (!ok) failures.push(what);
  return !!ok;
}
/** The tmp folder printed as <tmp>, so the output reads the same on every run. */
const rel = (s: string) => s.split(TMP).join("<tmp>");

// ── git helpers ────────────────────────────────────────────────────────────

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tryGit = (cwd: string, ...args: string[]) => {
  try {
    return git(cwd, ...args);
  } catch {
    return undefined;
  }
};
const tip = (repo: string, branch: string) => tryGit(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
const parentOf = (repo: string, ref: string) => git(repo, "rev-parse", `${ref}^`);
/** Every branch and its commit, except a ticket's private `tandem-wip/` branch (a refused landing resets it to the squashed commit). */
const heads = (repo: string) =>
  git(repo, "for-each-ref", "--format=%(refname:short) %(objectname:short)", "refs/heads/")
    .split("\n")
    .filter((l) => !l.startsWith("tandem-wip/"))
    .join("\n");
const wipLeft = (repo: string) => git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/tandem-wip/");
const write = (dir: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};
const commitAll = (dir: string, msg: string) => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", msg);
};
/** A worktree's HEAD, status and every file's bytes, hashed: equal before and after means untouched. */
function fingerprint(dir: string): string {
  const h = createHash("sha256");
  h.update(git(dir, "rev-parse", "HEAD"));
  h.update(git(dir, "status", "--porcelain"));
  const walk = (d: string) => {
    for (const name of fs.readdirSync(d).sort()) {
      if (name === ".git") continue;
      const p = path.join(d, name);
      if (fs.statSync(p).isDirectory()) walk(p);
      else h.update(`${path.relative(dir, p)}\0`).update(fs.readFileSync(p));
    }
  };
  walk(dir);
  return h.digest("hex").slice(0, 16);
}
function newRepo(dir: string, branch: string, files: Record<string, string>, msg: string) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", branch);
  git(dir, "config", "user.email", "owner@example.com");
  git(dir, "config", "user.name", "Owner");
  for (const [f, t] of Object.entries(files)) write(dir, f, t);
  commitAll(dir, msg);
}

// ── the tool routing, as server.ts does it ─────────────────────────────────

type Answer = Record<string, any>;
/** A task_complete answer that finished the ticket: the board's action, now done. */
const isDone = (d: Answer) => d?.completed !== false && (d?.state ?? d?.action?.state) === "done";
const resultOf = async (who: { call: (t: string, a: Record<string, unknown>) => Promise<Answer> }, id: string) =>
  String((await who.call("task_get", { id })).action?.result ?? "");
/** One tool call the way the MCP server dispatches it, carrying the session handle the way an agent does. */
function agent(name: string) {
  const gateway = new Gateway({ apiUrl: API, webUrl: API, log: () => {} });
  let session: string | undefined;
  return {
    name,
    gateway,
    async call(tool: string, args: Record<string, unknown> = {}): Promise<Answer> {
      const a = { ...(session ? { session } : {}), ...args };
      const result = (await gateway.runInCallScope(() => (isFacadeTool(tool) ? handleFacadeTool(gateway, tool, a) : handleTool(gateway, tool, a)))) as Answer;
      if (typeof result?.session === "string") session = result.session;
      return result;
    },
  };
}

/** The throwaway board's local owner: the cookie the board page sets, then the approve route. Only on this run's server. */
async function approveAsOwner(code: string, token: string, id: string): Promise<{ status: number; state?: string }> {
  const page = await fetch(`${API}/c/${code}`, { headers: { Accept: "text/html" }, redirect: "manual" });
  const cookie = /tandem_session=([^;,\s]+)/.exec(page.headers.get("set-cookie") ?? "")?.[1];
  await page.body?.cancel();
  if (!cookie) throw new Error("the throwaway server's board page set no owner cookie");
  const res = await fetch(`${API}/api/canvas/actions/${id}/approve`, {
    method: "POST",
    headers: { Accept: "application/json", Authorization: `Bearer ${token}`, Cookie: `tandem_session=${cookie}` },
  });
  const body = (await res.json().catch(() => ({}))) as Answer;
  return { status: res.status, state: body?.action?.state ?? body?.state };
}

/** `tandem-mcp <args>` from the gateway's sources, run from `cwd` against this run's server and data dir. */
function cli(cwd: string, args: string[]) {
  const r = spawnSync(TSX, [path.join(PKG, "src", "index.ts"), ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, API_URL: API, COLUMNS: "100" },
    timeout: 60_000,
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

// ── 1. the workspace ───────────────────────────────────────────────────────

const WS = path.join(TMP, "ws");
const TELEOP = path.join(WS, "teleop");
const ROBOT = path.join(WS, "robot");
const SHARED = path.join(WS, "worktrees");

const T1 = "Stream gripper state from robot to the teleop view";
const T2 = "Show round-trip latency in the teleop status bar";
const T3 = "Publish robot telemetry over MQTT";
const T4 = "Tidy up the shared calibration notes";
const T5 = "Show the calibration status in teleop";
const EPIC = "Gripper telemetry";
const SLUG1 = slugify(T1);

step("Step 1: the workspace (a plain folder holding two repos)");
fs.mkdirSync(WS, { recursive: true });
newRepo(TELEOP, "main", { "README.md": "teleop\n", "view/__init__.py": "" }, "teleop base");
newRepo(ROBOT, "v1", { "README.md": "robot\n", "requirements.txt": "numpy==1.26.4\n" }, "v1 base");
git(ROBOT, "checkout", "-q", "-b", "release-2");
write(ROBOT, "release.txt", "2\n");
commitAll(ROBOT, "release-2 line");
git(ROBOT, "checkout", "-q", "v1");
// The owner's own worktrees in the shared folder: one unrelated, one at exactly the
// path ticket 1's title slug gives, with uncommitted work in it.
git(ROBOT, "worktree", "add", "-q", "-b", "owner/arm-sweep", path.join(SHARED, "arm-sweep"), "v1");
git(ROBOT, "worktree", "add", "-q", "-b", "owner/gripper-old", path.join(SHARED, SLUG1), "release-2");
write(path.join(SHARED, SLUG1), "notes.txt", "the owner's uncommitted notes\n");

const start = {
  teleopMain: tip(TELEOP, "main")!,
  robotV1: tip(ROBOT, "v1")!,
  robotRelease: tip(ROBOT, "release-2")!,
  teleopHeads: heads(TELEOP),
};
const preexisting = [path.join(SHARED, "arm-sweep"), path.join(SHARED, SLUG1)];
const before = Object.fromEntries(preexisting.map((p) => [p, fingerprint(p)]));
out(rel(`${WS}/teleop     on main (develops on main), no settings`));
out(rel(`${WS}/robot      on v1, develops on release-2 (not checked out)`));
out(rel(`${WS}/worktrees  the owner's robot worktrees: arm-sweep, ${SLUG1}`));
out(`teleop main ${start.teleopMain.slice(0, 10)}; robot v1 ${start.robotV1.slice(0, 10)}, release-2 ${start.robotRelease.slice(0, 10)}`);
show("pre-existing worktree fingerprints", Object.fromEntries(Object.entries(before).map(([p, h]) => [rel(p), h])));

// The gateway runs from the workspace folder, as an agent launched in ~/northstar does.
process.chdir(WS);
delete process.env.TANDEM_VCS_REPO;
delete process.env.TANDEM_VCS_WORKTREES;
delete process.env.TANDEM_VCS_CHECK;
forgetWorkspaceCache();

// ── 2. settings and a rule ─────────────────────────────────────────────────

step("Step 2: robot's settings, written the way `tandem-mcp repos set` writes them");
{
  const refused = cli(WS, ["repos", "set", "robot", "base=release-2"]);
  show("`tandem-mcp repos set robot base=release-2` from this script (no terminal)", refused.stderr.split("\n")[0]);
  expect(refused.status === 1 && /refusing to write/.test(refused.stderr), "repos set refuses without a terminal, so the settings below are written through the same functions it calls after its terminal check");
  const words = ["base=release-2", `worktrees=${SHARED}`, "name=title", "land=ticket", "check=none"];
  const next = applySettingWords(ROBOT, settingsFor(ROBOT), words, WS, repoSettingsPath());
  const problems = settingsProblems(ROBOT, next);
  expect(problems.length === 0, `settingsProblems finds nothing wrong with: ${rel(words.join(" "))}`);
  const saved = writeRepoSettings(ROBOT, next);
  out(rel(`saved to ${saved.path}`));
  expect(settingsFor(TELEOP) === undefined, "teleop has no settings at all");
}

step("Step 3: an owner rule denying one dependency in robot (saveRule, as `tandem-mcp rule` after its terminal check)");
const RULE_SAY = "Robot talks to the broker through our own client, not paho-mqtt.";
const draft = await parseRuleArgs([RULE_SAY, "--deny", "--dep", "paho-mqtt", "--repo", "robot", "--example", "paho-mqtt==1.6.1", "--example-file", "requirements.txt"], { cwd: WS });
const rule = saveRule(draft.rule).rule;
out(`rule ${rule.id}: deny deps paho-mqtt, scope repos [robot]`);

// ── 3. the board and the epic ──────────────────────────────────────────────

step("Step 4: one board, and an epic of four tickets proposed from the workspace folder");
const planner = agent("run-planner");
const made = await planner.call("canvas_create", { name: "northstar-like run", role: "planner", agentName: "run-planner" });
const CODE = made.canvasCode as string;
out(`board ${CODE} "${made.canvasName}" (approval policy: the default, epic)`);
const tickets = [
  {
    title: T1,
    body:
      "Repo: teleop, robot\n" +
      "Robot publishes the gripper state from state/gripper.py and teleop reads it in view/gripper.py. " +
      "Done when both files exist and the teleop check passes.\n" +
      "Check teleop: `test -f view/gripper.py`",
  },
  {
    title: T2,
    body: "Change teleop/ui/status.py so the status bar shows the round-trip latency in milliseconds. Done when status.py prints the latency line.\nCheck: `test -f ui/status.py`",
  },
  {
    title: T3,
    body: "Repo: robot\nAdd `paho-mqtt` to requirements.txt and a telemetry publisher in telemetry.py. Done when telemetry.py publishes the arm state.",
  },
  {
    title: T4,
    body: "Rewrite the calibration notes so the steps read in order and the old numbers are gone. Done when the notes read top to bottom without forward references.",
  },
];
const proposed = await planner.call("epic_propose", {
  title: EPIC,
  body: "Gripper state and telemetry across teleop and robot.",
  tasks: tickets,
});
const EPIC_ID = proposed.epicId as string;
const refs = (proposed.tasks as Answer[]).map((t) => t.ticketId as string);
const ids = (proposed.tasks as Answer[]).map((t) => t.id as string);
const [R1, R2, R3, R4] = refs;
out(`epic ${EPIC_ID.slice(0, 8)} "${EPIC}": ${refs.map((r, i) => `${r} "${tickets[i].title}"`).join(", ")}`);
show("repoWarnings", proposed.repoWarnings ?? "(none)");
expect(
  (proposed.repoWarnings as Answer[] | undefined)?.length === 1 && proposed.repoWarnings[0].ticketId === R4,
  `the propose answer warns about ${R4} only: its repo cannot be determined`
);
show(
  "decisionWarnings",
  (proposed.decisionWarnings as Answer[] | undefined)?.map((w) => `${w.ticketId ?? "epic"}: ${w.source} ${w.ruleId ?? w.kind} ${w.found} (${w.verdict})`) ?? "(none)"
);
const ruleWarning = (proposed.decisionWarnings as Answer[] | undefined)?.find((w) => w.ticketId === R3 && w.ruleId === rule.id);
expect(ruleWarning, `the propose answer names ${R3} and the rule ${rule.id} that denies paho-mqtt in robot`);

step("Step 5: the owner approves the epic (as the throwaway board's local owner)");
const token = planner.gateway.getSession().token as string;
const approved = await approveAsOwner(CODE, token, EPIC_ID);
out(`POST /api/canvas/actions/<epic>/approve -> ${approved.status}`);
const states = async (who: ReturnType<typeof agent>) =>
  Object.fromEntries(await Promise.all(refs.map(async (r) => [r, (await who.call("task_get", { id: r })).action?.state])));
let now = await states(planner);
show("ticket states", now);
expect(now[R3] === "proposed" && [R1, R2, R4].every((r) => now[r] === "approved"), `the epic's approval released ${R1}, ${R2} and ${R4}; ${R3} is held back by the rule warning`);
out(`The owner approves ${R3} on its own, to see what the landing gate does with it:`);
const a3 = await approveAsOwner(CODE, token, ids[2]);
out(`POST /api/canvas/actions/<${R3}>/approve -> ${a3.status}`);
now = await states(planner);
expect(refs.every((r) => now[r] === "approved"), "all four tickets are approved");

// ── 4. the worker ──────────────────────────────────────────────────────────

const worker = agent("run-worker");
await worker.call("canvas_connect", { code: CODE, role: "executor", name: "run-worker" });
const pathOf = (ws: Answer[], repo: string) => ws.find((w) => w.repo === repo);

step(`Step 6: ${R1} touches both repos: the claim`);
const c1 = await worker.call("task_claim", { id: R1 });
const w1 = (c1.workspaces ?? []) as Answer[];
show(
  "workspaces",
  w1.map((w) => rel(`${w.repo}: ${w.path}  branch ${w.branch}  lands on ${w.integrationBranch}  builds on ${w.base}${w.notes?.length ? `  [${w.notes.join(", ")}]` : ""}`))
);
show("_workspace", rel(String(c1._workspace ?? "")));
if (c1._decisions) show("_decisions", c1._decisions);
const tw1 = pathOf(w1, "teleop");
const rw1 = pathOf(w1, "robot");
const EPIC_BRANCH = `tandem/${slugify(EPIC)}`;
expect(c1.claimed === true && w1.length === 2, "claimed, with two workspaces");
expect(tw1?.path === path.join(WS, "teleop-tandem", R1) && tw1?.integrationBranch === EPIC_BRANCH && tw1?.base === "main", `teleop: <ws>/teleop-tandem/${R1}, lands on ${EPIC_BRANCH}, builds on main (no settings: the defaults)`);
expect(
  rw1?.path === path.join(SHARED, `${SLUG1}-robot`) && rw1?.integrationBranch === `tandem/${SLUG1}-robot` && rw1?.base === "release-2",
  `robot: in the shared folder under the title's slug, with the clash avoided (${SLUG1}-robot), its own branch, builds on release-2`
);
expect(preexisting.every((p) => fingerprint(p) === before[p]), "the two pre-existing worktrees are untouched");
expect(tip(ROBOT, `tandem/${SLUG1}-robot`) === start.robotRelease, "robot's ticket branch starts at the tip of release-2, not v1");

step(`Step 7: ${R1}: the work (some committed, some left uncommitted), then task_complete`);
write(tw1!.path, "view/gripper.py", "def gripper_state(msg):\n    return msg['width']\n");
commitAll(tw1!.path, "read gripper state");
write(tw1!.path, "view/gripper_test.py", "from view.gripper import gripper_state\n");
write(rw1!.path, "state/gripper.py", "def publish(width):\n    return {'width': width}\n");
commitAll(rw1!.path, "publish gripper state");
write(rw1!.path, "state/README.md", "Gripper state publisher.\n");
const d1 = await worker.call("task_complete", { id: R1, result: "Robot publishes the gripper width; teleop reads it." });
show("landing", rel(String(d1._landing ?? JSON.stringify(d1.landing))));
expect(isDone(d1) && d1.landing?.status === "landed", "completed, landed in every repo");
const teleopLand1 = tip(TELEOP, EPIC_BRANCH)!;
const robotLand1 = tip(ROBOT, `tandem/${SLUG1}-robot`)!;
expect(parentOf(TELEOP, teleopLand1) === start.teleopMain, `teleop: one commit on ${EPIC_BRANCH} whose parent is main's tip`);
expect(parentOf(ROBOT, robotLand1) === start.robotRelease && parentOf(ROBOT, robotLand1) !== start.robotV1, `robot: one commit on tandem/${SLUG1}-robot whose parent is release-2's tip (not v1)`);
expect(tryGit(TELEOP, "cat-file", "-e", `${teleopLand1}:view/gripper_test.py`) !== undefined, "teleop: the uncommitted file landed in the same commit");
expect(tryGit(ROBOT, "cat-file", "-e", `${robotLand1}:state/README.md`) !== undefined, "robot: the uncommitted file landed in the same commit");
const g1 = await worker.call("task_get", { id: R1 });
const result1 = String(g1.action?.result ?? "");
show(`board: ${R1} ${g1.action?.state}, result`, rel(result1));
expect(g1.action?.state === "done", "the board shows it done");
expect(/^teleop: Landed /m.test(result1) && /^robot: Landed /m.test(result1), "the result has one landing line per repo");
expect(result1.includes(`git -C ${ROBOT} push -u origin tandem/${SLUG1}-robot`), "robot's line names the command to push its branch");
expect(!fs.existsSync(tw1!.path) && !fs.existsSync(rw1!.path), "Tandem's two worktrees are removed after landing");
expect(preexisting.every((p) => fingerprint(p) === before[p]), "the two pre-existing worktrees are still untouched");

step(`Step 8: ${R2} names only a teleop path: claim, work, complete`);
const robotBefore2 = heads(ROBOT);
const c2 = await worker.call("task_claim", { id: R2 });
show("workspaces", ((c2.workspaces ?? []) as Answer[]).map((w) => rel(`${w.repo}: ${w.path}  lands on ${w.integrationBranch}`)));
expect(c2.workspace?.path === path.join(WS, "teleop-tandem", R2) && (c2.workspaces as Answer[]).length === 1, "one worktree, in teleop only (inferred from the path teleop/ui/status.py)");
write(c2.workspace.path, "ui/status.py", "print('latency 42 ms')\n");
commitAll(c2.workspace.path, "latency line");
const d2 = await worker.call("task_complete", { id: R2, result: "The status bar shows the latency." });
show("landing", rel(String(d2._landing ?? "")));
const teleopLand2 = tip(TELEOP, EPIC_BRANCH)!;
expect(isDone(d2) && parentOf(TELEOP, teleopLand2) === teleopLand1, `teleop: a second commit on ${EPIC_BRANCH}, on top of ${R1}'s`);
expect(heads(ROBOT) === robotBefore2, "robot is untouched: every branch where it was");

step(`Step 9: ${R3} adds the dependency robot's rule denies`);
const c3 = await worker.call("task_claim", { id: R3 });
const SLUG3 = slugify(T3);
show("workspace", rel(`${c3.workspace?.path}  lands on ${c3.workspace?.integrationBranch}`));
if (c3._decisions) show("_decisions", c3._decisions);
expect(c3.workspace?.path === path.join(SHARED, SLUG3), `robot only: <ws>/worktrees/${SLUG3}`);
const wt3 = c3.workspace.path as string;
write(wt3, "requirements.txt", "numpy==1.26.4\npaho-mqtt==1.6.1\n");
write(wt3, "telemetry.py", "import paho.mqtt.client as mqtt\n");
commitAll(wt3, "telemetry over mqtt");
const snap3 = { teleop: heads(TELEOP), robot: heads(ROBOT) };
const d3 = await worker.call("task_complete", { id: R3, result: "Telemetry over MQTT." });
show("_landing", rel(String(d3._landing ?? "")));
expect(d3.completed === false && d3.landing?.status === "decision_denied" && d3.landing?.repo === "robot", "refused: decision_denied, naming robot");
expect(String(d3._landing).includes(rule.id) && String(d3._landing).includes("robot stopped it"), `the answer names the rule ${rule.id} and says robot stopped it`);
expect(heads(TELEOP) === snap3.teleop && heads(ROBOT) === snap3.robot, "nothing moved in either repo (every branch but the ticket's private tandem-wip one, which now holds the squashed tree)");
expect((await worker.call("task_get", { id: R3 })).action?.state === "executing", "the ticket stays executing");
out("the worker removes the dependency and uses the in-house client, then completes again");
write(wt3, "requirements.txt", "numpy==1.26.4\n");
write(wt3, "telemetry.py", "from robot_bus import client\n");
commitAll(wt3, "use our own client");
const d3b = await worker.call("task_complete", { id: R3, result: "Telemetry through our own client." });
show("landing", rel(String(d3b._landing ?? "")));
const robotLand3 = tip(ROBOT, `tandem/${SLUG3}`);
expect(isDone(d3b) && robotLand3 && parentOf(ROBOT, robotLand3) === start.robotRelease, `landed on tandem/${SLUG3}, parent release-2's tip`);

step(`Step 10: ${R4} names no repo and no path`);
const snap4 = { teleop: heads(TELEOP), robot: heads(ROBOT), wtT: git(TELEOP, "worktree", "list"), wtR: git(ROBOT, "worktree", "list") };
const c4 = await worker.call("task_claim", { id: R4 });
show("_workspace", String(c4._workspace ?? ""));
expect(c4.claimed === true && !c4.workspace && (c4.workspaces as Answer[]).length === 0, "claimed, no worktree made");
expect(/Repo:/.test(String(c4._workspace)), "the answer says to add a `Repo:` line");
const d4 = await worker.call("task_complete", { id: R4, result: "Rewrote the notes." });
const result4 = await resultOf(worker, R4);
show("board result", result4);
expect(isDone(d4) && /Nothing landed/.test(result4), "completed on the board, with \"Nothing landed\" and why");
expect(
  heads(TELEOP) === snap4.teleop && heads(ROBOT) === snap4.robot && git(TELEOP, "worktree", "list") === snap4.wtT && git(ROBOT, "worktree", "list") === snap4.wtR,
  "no repo changed"
);

// ── 5. all or none ─────────────────────────────────────────────────────────

step("Step 11: all or none: a fifth ticket across both repos whose teleop check fails");
const p5 = await planner.call("task_propose", {
  epicId: EPIC_ID,
  title: T5,
  body:
    "Repo: teleop, robot\nRobot reports calibration in calib/status.py; teleop shows it from ui/calibration.txt. " +
    "Done when teleop's calibration file says ready.\nCheck teleop: `grep -q ready ui/calibration.txt`",
});
const R5 = (p5.action?.ticketId ?? p5.ticketId) as string;
const state5 = (await planner.call("task_get", { id: R5 })).action?.state;
out(`${R5} proposed into the approved epic: ${state5} (the epic policy releases it)`);
expect(state5 === "approved", `${R5} is born approved`);
const c5 = await worker.call("task_claim", { id: R5 });
const w5 = (c5.workspaces ?? []) as Answer[];
show("workspaces", w5.map((w) => rel(`${w.repo}: ${w.path}  lands on ${w.integrationBranch}`)));
const tw5 = pathOf(w5, "teleop")!;
const rw5 = pathOf(w5, "robot")!;
write(tw5.path, "ui/calibration.txt", "draft\n");
commitAll(tw5.path, "calibration status");
write(rw5.path, "calib/status.py", "STATUS = 'ready'\n");
commitAll(rw5.path, "calibration status");
const snap5 = { teleop: heads(TELEOP), robot: heads(ROBOT) };
const robotBranch5 = rw5.integrationBranch as string;
const d5 = await worker.call("task_complete", { id: R5, result: "Calibration status shown." });
show("_landing", rel(String(d5._landing ?? "")));
expect(d5.completed === false && d5.landing?.status === "check_failed" && d5.landing?.repo === "teleop", "refused: check_failed, naming teleop");
expect(heads(ROBOT) === snap5.robot && tip(ROBOT, robotBranch5) === start.robotRelease, `robot's branch ${robotBranch5} did not move (still release-2's tip)`);
expect(heads(TELEOP) === snap5.teleop, "teleop did not move");
out("the worker fixes teleop's file and completes again");
write(tw5.path, "ui/calibration.txt", "ready\n");
commitAll(tw5.path, "calibration ready");
const d5b = await worker.call("task_complete", { id: R5, result: "Calibration status shown." });
show("landing", rel(String(d5b._landing ?? "")));
expect(isDone(d5b) && d5b.landing?.status === "landed", "now it lands in both");
expect(parentOf(TELEOP, tip(TELEOP, EPIC_BRANCH)!) === teleopLand2, `teleop: on ${EPIC_BRANCH} after ${R2}'s commit`);
expect(parentOf(ROBOT, tip(ROBOT, robotBranch5)!) === start.robotRelease, `robot: on ${robotBranch5}, parent release-2's tip`);

// ── 6. the end state ───────────────────────────────────────────────────────

step("Step 12: the end state");
out(`teleop: git log --oneline main..${EPIC_BRANCH}`);
for (const l of git(TELEOP, "log", "--oneline", `main..${EPIC_BRANCH}`).split("\n")) out(`  ${l}`);
const robotTandem = git(ROBOT, "for-each-ref", "--format=%(refname:short)", "refs/heads/tandem/").split("\n").filter(Boolean);
for (const b of robotTandem) {
  out(`robot: git log --oneline release-2..${b}`);
  for (const l of git(ROBOT, "log", "--oneline", `release-2..${b}`).split("\n")) out(`  ${l}`);
}
expect(git(TELEOP, "rev-list", "--count", `main..${EPIC_BRANCH}`) === "3", `teleop: three commits on ${EPIC_BRANCH}, one per ticket that touched it`);
expect(robotTandem.length === 3 && robotTandem.every((b) => git(ROBOT, "rev-list", "--count", `release-2..${b}`) === "1"), "robot: three ticket branches, one commit each, all on release-2");
const wtT = git(TELEOP, "worktree", "list");
const wtR = git(ROBOT, "worktree", "list");
show("teleop: git worktree list", rel(wtT));
show("robot: git worktree list", rel(wtR));
expect(wtT.split("\n").length === 1, "teleop: only the main checkout; Tandem's worktrees are gone");
expect(wtR.split("\n").length === 3 && preexisting.every((p) => wtR.includes(p)) && !/tandem-wip/.test(wtR), "robot: the main checkout and the two pre-existing worktrees; Tandem's are gone");
expect(!wipLeft(TELEOP) && !wipLeft(ROBOT), "no tandem-wip branches left");
const after = Object.fromEntries(preexisting.map((p) => [p, fingerprint(p)]));
show("pre-existing worktree fingerprints", Object.fromEntries(Object.entries(after).map(([p, h]) => [rel(p), h])));
expect(preexisting.every((p) => after[p] === before[p]), "the pre-existing worktrees' HEADs, status and files are unchanged");
expect(git(TELEOP, "status", "--porcelain") === "" && git(TELEOP, "symbolic-ref", "--short", "HEAD") === "main", "teleop's main checkout: clean, on main");
expect(git(ROBOT, "status", "--porcelain") === "" && git(ROBOT, "symbolic-ref", "--short", "HEAD") === "v1", "robot's main checkout: clean, on v1");
expect(tip(TELEOP, "main") === start.teleopMain && tip(ROBOT, "v1") === start.robotV1 && tip(ROBOT, "release-2") === start.robotRelease, "main, v1 and release-2 never moved");

step("Step 13: `tandem-mcp repos` and `tandem-mcp repos show`, run in the workspace folder");
const list = cli(WS, ["repos"]);
show("tandem-mcp repos", rel(list.stdout));
const shown = cli(WS, ["repos", "show"]);
show("tandem-mcp repos show", rel(shown.stdout));
expect(shown.status === 0 && /base\s+release-2\n/.test(shown.stdout) && /land\s+ticket\n/.test(shown.stdout) && /teleop[\s\S]*land\s+epic\s+\(default\)/.test(shown.stdout), "robot's settings shown as set, teleop's as defaults");

step("Step 14: the pane's plain snapshot (`tandem-mcp pane --once`), from the workspace folder and from inside teleop");
await settleBoardNotes();
const fromWs = cli(WS, ["pane", "--once"]);
const fromTeleop = cli(TELEOP, ["pane", "--once"]);
show("from <tmp>/ws", rel(fromWs.stdout || fromWs.stderr));
show("from <tmp>/ws/teleop", rel(fromTeleop.stdout || fromTeleop.stderr));
expect(fromWs.status === 0 && fromWs.stdout.includes(CODE), `from the workspace folder the pane finds board ${CODE}`);
expect(fromTeleop.status === 0 && fromTeleop.stdout.includes(CODE), `from inside teleop the pane finds the same board`);

// ── verdict ────────────────────────────────────────────────────────────────

step("Verdict");
if (failures.length) {
  out(`${failures.length} of ${checks} checks FAILED:`);
  for (const f of failures) out(`  - ${f}`);
  process.exit(1);
}
out(`all ${checks} checks passed`);
process.exit(0);
