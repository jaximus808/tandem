/**
 * TDM-82: a landed commit ends with a trailer block naming the ticket, the
 * agent that held the claim, the model it stated, its planner and its launch.
 * Real throwaway repos; the board is a fake read that also answers the roster
 * (GET /api/canvas/agents). `git interpret-trailers --parse` is the reader.
 */
import "./vcs-default.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { prepareWorkspace, readTrailers, vcsAfterClaim, vcsComplete, type RepoWorkspace } from "../src/vcs.js";
import { forgetWorkspaceCache } from "../src/workspace.js";
import type { Gateway } from "../src/gateway.js";
import { makeWorkspace } from "./multi-repo.js";

const sh82 = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** What `git interpret-trailers --parse` finds in a branch tip's message. */
const parsedTrailers82 = (cwd: string, ref: string) =>
  execFileSync("git", ["interpret-trailers", "--parse"], { cwd, encoding: "utf8", input: sh82(cwd, "log", "-1", "--format=%B", ref) })
    .split("\n")
    .filter(Boolean);

const EPIC82 = { id: "epic-1234", title: "Clean history" };

type RosterRow82 = { id: string; name: string; role?: string; model?: string; parentAgentId?: string; registered?: boolean };

const PLANNER82: RosterRow82 = { id: "agent-planner", name: "readme-manifesto", role: "planner", model: "claude-fable-5-2", registered: true };
const WORKER82: RosterRow82 = { id: "agent-worker", name: "tdm-81-worker", role: "executor", model: "claude-opus-5-5", parentAgentId: PLANNER82.id, registered: true };

/** A board that answers the task read (TDM-1, executing, claimed by `agent.name`) and the roster. */
function board82(agent: RosterRow82, roster: RosterRow82[], body = "") {
  return {
    get: async (p: string) =>
      p === "/api/canvas/agents"
        ? { agents: roster }
        : {
            action: { id: "task-1", ticketId: "TDM-1", state: "executing", claimedBy: agent.name, payload: { title: "Ticket 1", body, epicId: EPIC82.id } },
            epic: EPIC82,
          },
    claimant: () => agent.name,
    getSession: () => ({ agentId: agent.id }),
  } as unknown as Gateway;
}

function repo82() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-trailers-")));
  const cwd = path.join(root, "repo");
  fs.mkdirSync(cwd);
  sh82(cwd, "init", "-q", "-b", "main");
  sh82(cwd, "config", "user.email", "t@example.com");
  sh82(cwd, "config", "user.name", "T");
  fs.writeFileSync(path.join(cwd, "a.txt"), "one\n");
  sh82(cwd, "add", "-A");
  sh82(cwd, "commit", "-q", "-m", "base");
  return cwd;
}

/** Run with these variables set (undefined: unset) and every launch variable unset unless given. */
async function withEnv82<T>(vars: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  for (const k of ["TANDEM_LAUNCH_ID", "TANDEM_LAUNCH_HARNESS", "TANDEM_VCS_WORKTREES", "TANDEM_VCS_CHECK", "TANDEM_VCS_KEEP"]) delete process.env[k];
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await run();
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

/** Claim TDM-1 in a fresh repo, change a file, and complete it through the seam as `agent`. */
async function landOne82(agent: RosterRow82, roster: RosterRow82[], launch: Record<string, string> = {}, result = "Did it.") {
  const cwd = repo82();
  const ws = await prepareWorkspace({ cwd, taskId: "task-1", ticketId: "TDM-1", epicId: EPIC82.id, epicTitle: EPIC82.title });
  assert.ok(ws);
  fs.writeFileSync(path.join(ws.path, "b.txt"), "b\n");
  const data = path.join(path.dirname(cwd), "tandem");
  const out = (await withEnv82(
    { TANDEM_VCS_REPO: cwd, TANDEM_DATA_DIR: data, TANDEM_DECISIONS: path.join(data, "decisions.json"), ...launch },
    () => vcsComplete(board82(agent, roster), { id: "task-1", result }, async () => ({ completed: true, action: { id: "task-1" } }))
  )) as { completed?: boolean; landing?: { status: string } };
  assert.equal(out.completed, true, JSON.stringify(out));
  assert.equal(out.landing?.status, "landed");
  return { cwd, branch: ws.integrationBranch };
}

test("a launched worker's landed commit carries five trailers, after a result that ends in a trailer-shaped line", async () => {
  const { cwd, branch } = await landOne82(
    WORKER82,
    [PLANNER82, WORKER82],
    { TANDEM_LAUNCH_ID: "tdm-1-claude-ab12", TANDEM_LAUNCH_HARNESS: "claude" },
    "Did it.\nReviewed-by: someone"
  );
  assert.deepEqual(parsedTrailers82(cwd, branch), [
    "Tandem-Ticket: TDM-1",
    "Tandem-Agent: tdm-81-worker",
    "Tandem-Model: claude-opus-5-5",
    "Tandem-Planner: readme-manifesto",
    "Tandem-Launch: tdm-1-claude-ab12 (claude)",
  ]);
  const message = sh82(cwd, "log", "-1", "--format=%B", branch);
  assert.match(message, /Reviewed-by: someone\n\nTandem-Ticket: TDM-1\n/, "a blank line before the block");
  assert.deepEqual(readTrailers(message), {
    ticket: "TDM-1",
    agent: "tdm-81-worker",
    model: "claude-opus-5-5",
    planner: "readme-manifesto",
    launch: { id: "tdm-1-claude-ab12", harness: "claude" },
  });
});

test("a subagent with a planner and no launch gets four trailers", async () => {
  const { cwd, branch } = await landOne82(WORKER82, [PLANNER82, WORKER82]);
  assert.deepEqual(parsedTrailers82(cwd, branch), [
    "Tandem-Ticket: TDM-1",
    "Tandem-Agent: tdm-81-worker",
    "Tandem-Model: claude-opus-5-5",
    "Tandem-Planner: readme-manifesto",
  ]);
  assert.equal(readTrailers(sh82(cwd, "log", "-1", "--format=%B", branch))?.launch, undefined);
});

test("an agent that stated no model is Tandem-Model: unknown", async () => {
  const loose: RosterRow82 = { id: "agent-loose", name: "loose-worker", role: "executor", registered: true };
  const { cwd, branch } = await landOne82(loose, [PLANNER82, loose]);
  assert.deepEqual(parsedTrailers82(cwd, branch), ["Tandem-Ticket: TDM-1", "Tandem-Agent: loose-worker", "Tandem-Model: unknown"]);
});

test("readTrailers reads nothing from a message with no Tandem block", () => {
  assert.equal(readTrailers("Subject\n\nBody.\n"), undefined);
  assert.equal(readTrailers("Subject\n\nTandem-Agent: a\n\nlast paragraph\n"), undefined, "only the last paragraph is the block");
});

test("a landing across several repos writes the same block in every repo", async () => {
  const w = makeWorkspace("tandem-trailers-multi-");
  const cwd = process.cwd();
  process.chdir(w.ws);
  forgetWorkspaceCache();
  try {
    await withEnv82(
      { TANDEM_DATA_DIR: w.env.TANDEM_DATA_DIR, TANDEM_DECISIONS: w.env.TANDEM_DECISIONS, TANDEM_VCS_REPO: undefined },
      async () => {
        const gw = board82(WORKER82, [PLANNER82, WORKER82], "Repo: VRTeleop, LARP\nTouch both.");
        const claimed = (await vcsAfterClaim(gw, "task-1", undefined, process.env)) as { workspaces?: RepoWorkspace[] };
        const list = claimed.workspaces ?? [];
        assert.equal(list.length, 2);
        fs.writeFileSync(path.join(list[0].path!, "teleop.txt"), "vr\n");
        fs.writeFileSync(path.join(list[1].path!, "policy.txt"), "larp\n");
        const out = (await vcsComplete(gw, { id: "task-1", result: "Did it." }, async () => ({ completed: true, action: { id: "task-1" } }))) as {
          landing?: { status: string };
        };
        assert.equal(out.landing?.status, "landed");
      }
    );
  } finally {
    process.chdir(cwd);
  }
  const block = ["Tandem-Ticket: TDM-1", "Tandem-Agent: tdm-81-worker", "Tandem-Model: claude-opus-5-5", "Tandem-Planner: readme-manifesto"];
  assert.deepEqual(parsedTrailers82(w.vr, "tandem/clean-history"), block);
  assert.deepEqual(parsedTrailers82(w.larp, "tandem/clean-history"), block);
});
