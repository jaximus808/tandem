/**
 * TDM-88: a landing records what `tdmcli trace` reads back. The landing note on
 * the result holds the worktree and its branch, the check's exit code and time,
 * and every rule in scope for the diff with whether it fired. A failed check
 * records the same lines in a progress report on the task, its last landing
 * attempt. Real throwaway repos; the board is a fake that keeps what it is sent.
 */
import "./vcs-default.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LANDING_ATTEMPT, landingRecord, prepareWorkspace, readLandingRecord, vcsComplete } from "../src/vcs.js";
import type { Gateway } from "../src/gateway.js";

const sh88 = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const RULES88 = {
  rules: [
    // In scope for every file, and the diff matches it: read, fired.
    { id: "say-hello", say: "Hello is fine.", verdict: "allow", match: { lines: ["hello"] }, example: "hello" },
    // In scope for every file, nothing in the diff matches it: read, not fired.
    { id: "no-forbidden", say: "Ask before FORBIDDEN_WORD.", verdict: "ask", match: { lines: ["FORBIDDEN_WORD"] }, example: "FORBIDDEN_WORD" },
    // Scoped to a path the diff does not touch: not read.
    {
      id: "web-only",
      say: "Ask before x in web.",
      verdict: "ask",
      scope: { paths: ["web/**"] },
      match: { lines: ["hello"] },
      example: { file: "web/a.ts", text: "hello" },
    },
  ],
};

/** A repo, a data dir with the rules, and TDM-1 claimed into a worktree with one changed file. */
async function world88() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-record-")));
  const cwd = path.join(root, "repo");
  const data = path.join(root, "data");
  fs.mkdirSync(cwd);
  fs.mkdirSync(data);
  sh88(cwd, "init", "-q", "-b", "main");
  sh88(cwd, "config", "user.email", "t@example.com");
  sh88(cwd, "config", "user.name", "T");
  fs.writeFileSync(path.join(cwd, "a.txt"), "one\n");
  sh88(cwd, "add", "-A");
  sh88(cwd, "commit", "-q", "-m", "base");
  fs.writeFileSync(path.join(data, "decisions.json"), JSON.stringify(RULES88));
  const ws = await prepareWorkspace({ cwd, taskId: "task-1", ticketId: "TDM-1", epicId: "epic-88", epicTitle: "Landing record" });
  assert.ok(ws);
  fs.writeFileSync(path.join(ws.path, "b.txt"), "hello\n");
  return { cwd, data, ws };
}

/** A board that answers the task read, takes the completion, and keeps every status report. */
function board88() {
  const posted: Array<{ path: string; body: Record<string, unknown> }> = [];
  const completed: Array<Record<string, unknown>> = [];
  const gateway = {
    get: async (p: string) =>
      p === "/api/canvas/agents"
        ? { agents: [{ id: "agent-w", name: "worker-88", model: "claude-opus-5-5", registered: true }] }
        : {
            action: { id: "task-1", ticketId: "TDM-1", state: "executing", claimedBy: "worker-88", payload: { title: "Ticket 1", epicId: "epic-88" } },
            epic: { id: "epic-88", title: "Landing record" },
          },
    postWithConflict: async (p: string, body: Record<string, unknown>) => {
      posted.push({ path: p, body });
      return { data: {} };
    },
    claimant: () => "worker-88",
    claimGeneration: () => 2,
    getSession: () => ({ agentId: "agent-w", canvasCode: "REC00088" }),
  } as unknown as Gateway;
  const complete = async (a: Record<string, unknown>) => {
    completed.push(a);
    return { completed: true, action: { id: "task-1" } };
  };
  return { gateway, posted, completed, complete };
}

async function withEnv88<T>(vars: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  for (const k of ["TANDEM_LAUNCH_ID", "TANDEM_LAUNCH_HARNESS", "TANDEM_VCS_WORKTREES", "TANDEM_VCS_CHECK", "TANDEM_VCS_KEEP"]) delete process.env[k];
  Object.assign(process.env, vars);
  try {
    return await run();
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

const env88 = (w: { cwd: string; data: string }, check: string) => ({
  TANDEM_VCS_REPO: w.cwd,
  TANDEM_DATA_DIR: w.data,
  TANDEM_DECISIONS: path.join(w.data, "decisions.json"),
  TANDEM_VCS_CHECK: check,
});

test("TDM-88: the landing note holds the worktree, the check's exit code and every rule in scope", async () => {
  const w = await world88();
  const b = board88();
  const out = (await withEnv88(env88(w, "exit 0"), () => vcsComplete(b.gateway, { id: "task-1", result: "Did it." }, b.complete))) as {
    completed?: boolean;
    landing?: { status: string };
  };
  assert.equal(out.completed, true, JSON.stringify(out));
  assert.equal(out.landing?.status, "landed");
  const result = String(b.completed[0].result);
  const lines = result.split("\n");

  assert.ok(lines.includes(`Worked in ${w.ws.path} on branch tandem-wip/tdm-1.`), result);
  assert.ok(lines.some((l) => /^Check `exit 0` exited 0 after \d+\.\d+s\.$/.test(l)), result);
  assert.ok(lines.includes("Rules read: say-hello (allow, fired), no-forbidden (ask, not fired)."), result);
  for (const l of lines) {
    assert.ok(!/\b(you|your|yours|what|where|why)\b/i.test(l), `banned word: ${l}`);
    assert.ok(!l.includes("—"), `em dash: ${l}`);
  }

  // The same record reads back.
  const [rec] = readLandingRecord(result);
  assert.deepEqual(rec.worktree, { path: w.ws.path, branch: "tandem-wip/tdm-1" });
  assert.equal(rec.check?.command, "exit 0");
  assert.equal(rec.check?.exitCode, 0);
  assert.equal(typeof rec.check?.durationMs, "number");
  assert.deepEqual(rec.rules, [
    { id: "say-hello", verdict: "allow", fired: true },
    { id: "no-forbidden", verdict: "ask", fired: false },
  ]);
  // A landing records no attempt.
  assert.equal(b.posted.length, 0);
});

test("TDM-88: a failed check records the attempt on the task: exit code, worktree, rules read", async () => {
  const w = await world88();
  const b = board88();
  const out = (await withEnv88(env88(w, "exit 3"), () => vcsComplete(b.gateway, { id: "task-1", result: "Did it." }, b.complete))) as {
    completed?: boolean;
    landing?: { status: string };
  };
  assert.equal(out.completed, false, JSON.stringify(out));
  assert.equal(out.landing?.status, "check_failed");
  assert.equal(b.completed.length, 0);

  assert.equal(b.posted.length, 1);
  const { path: p, body } = b.posted[0];
  assert.equal(p, "/api/canvas/REC00088/tasks/task-1/status");
  assert.equal(body.state, "progress");
  assert.equal(body.agent, "worker-88");
  assert.equal(body.claimGeneration, 2);
  const note = String(body.summary);
  assert.ok(note.startsWith(`${LANDING_ATTEMPT}\n`), note);
  const [rec] = readLandingRecord(note);
  assert.equal(rec.check?.exitCode, 3);
  assert.equal(rec.check?.command, "exit 3");
  assert.deepEqual(rec.worktree, { path: w.ws.path, branch: "tandem-wip/tdm-1" });
  assert.deepEqual(rec.rules?.map((r) => r.id), ["say-hello", "no-forbidden"]);
});

test("TDM-88: the record's lines carry the repo in a landing across several, and read back per repo", () => {
  const text = [
    "Did it.",
    "",
    ...landingRecord({ worktree: { path: "/w/a b/TDM-2" }, check: { command: "pnpm test", exitCode: 0, output: "", durationMs: 1234 }, rules: [] }, "LARP"),
    ...landingRecord({ worktree: { path: "/w/TDM-2", branch: "tandem-wip/tdm-2" }, rules: [{ id: "r1", verdict: "deny", fired: false }] }, "VRTeleop"),
  ].join("\n");
  assert.deepEqual(readLandingRecord(text), [
    { repo: "LARP", worktree: { path: "/w/a b/TDM-2" }, check: { command: "pnpm test", exitCode: 0, durationMs: 1200 }, rules: [] },
    { repo: "VRTeleop", worktree: { path: "/w/TDM-2", branch: "tandem-wip/tdm-2" }, rules: [{ id: "r1", verdict: "deny", fired: false }] },
  ]);
});
