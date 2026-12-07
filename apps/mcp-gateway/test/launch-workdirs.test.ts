/**
 * launch/workdirs.ts (TDM-115): the folder of a repo's ticket worktrees and the
 * repo's Python environments, as agent_launch gives them to the process it
 * starts. Every test works in its own temp folder and points TANDEM_DATA_DIR
 * at one, so neither ~/.tandem nor a real repo is read.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PYTHONS_MAX, findPythons, launchWorkdirs, pythonTools } from "../src/launch/workdirs.js";

/** A temp parent folder, removed after the test, with a repo in it when `repo` is set. */
function placeTdm115(t: TestContext, opts: { repo?: boolean } = {}) {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-workdirs-")));
  const data = path.join(parent, "data");
  const root = path.join(parent, "proj");
  fs.mkdirSync(data);
  fs.mkdirSync(root);
  if (opts.repo) {
    execFileSync("git", ["init", "-q", "-b", "main", root]);
    execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "first"]);
  }
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  return { parent, root, env: { TANDEM_DATA_DIR: data } as Record<string, string | undefined> };
}

/** A virtual environment at `dir`: pyvenv.cfg and bin/<exe>. */
function venvTdm115(dir: string, exe = "python") {
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "pyvenv.cfg"), "home = /usr/bin\n");
  fs.writeFileSync(path.join(dir, "bin", exe), "");
  return path.join(dir, "bin");
}

test("environments: the repo's own first, then one folder down, by name; not deeper, not in skipped folders", (t) => {
  const { root } = placeTdm115(t);
  const top = venvTdm115(path.join(root, ".venv"));
  const b = venvTdm115(path.join(root, "b-service", "venv"), "python3");
  const a = venvTdm115(path.join(root, "a-app", ".venv"));
  venvTdm115(path.join(root, "node_modules", ".venv"));
  venvTdm115(path.join(root, ".hidden", ".venv"));
  venvTdm115(path.join(root, "deep", "er", ".venv"));
  // A folder named like one that is not an environment: no pyvenv.cfg.
  fs.mkdirSync(path.join(root, "c-lib", ".venv", "bin"), { recursive: true });
  fs.writeFileSync(path.join(root, "c-lib", ".venv", "bin", "python"), "");

  assert.deepEqual(findPythons(root), [
    { bin: top, folder: "" },
    { bin: a, folder: "a-app" },
    { bin: b, folder: "b-service" },
  ]);
  assert.deepEqual(pythonTools([{ bin: top, folder: "" }]), [`Bash(${top}/python:*)`, `Bash(${top}/python3:*)`, `Bash(${top}/pytest:*)`]);
});

test("environments: a path a rule cannot name is left out, and at most PYTHONS_MAX are named", (t) => {
  const { root } = placeTdm115(t);
  venvTdm115(path.join(root, "has space", ".venv"));
  venvTdm115(path.join(root, "quote'd", ".venv"));
  assert.deepEqual(findPythons(root), []);
  for (let i = 0; i < PYTHONS_MAX + 2; i++) venvTdm115(path.join(root, `svc${i}`, ".venv"));
  assert.equal(findPythons(root).length, PYTHONS_MAX);
  assert.deepEqual(findPythons(path.join(root, "no-such-folder")), []);
});

test("a repo: the worktrees' folder beside it is named and made; its environments come with it", async (t) => {
  const { root, env } = placeTdm115(t, { repo: true });
  const bin = venvTdm115(path.join(root, "final-project", ".venv"));
  const folder = `${root}-tandem`;
  assert.equal(fs.existsSync(folder), false);

  const got = await launchWorkdirs(root, env);
  assert.deepEqual(got, { worktrees: folder, pythons: [{ bin, folder: "final-project" }] });
  assert.ok(fs.statSync(folder).isDirectory());
  // From a folder inside the repo: the same repo, the same answer.
  assert.deepEqual(await launchWorkdirs(path.join(root, "final-project"), env), got);
});

test("no folder when no claim here makes a worktree, or when it is inside the launch folder", async (t) => {
  const { parent, root, env } = placeTdm115(t, { repo: true });
  assert.equal((await launchWorkdirs(root, { ...env, TANDEM_VCS: "0" })).worktrees, undefined);

  // The owner's folder inside the launch folder: the agent may use it already.
  const inside = path.join(root, "wt");
  assert.equal((await launchWorkdirs(root, { ...env, TANDEM_VCS_WORKTREES: inside })).worktrees, undefined);
  assert.equal(fs.existsSync(inside), false);

  // TANDEM_VCS_WORKTREES elsewhere is the folder.
  const elsewhere = path.join(parent, "trees");
  assert.equal((await launchWorkdirs(root, { ...env, TANDEM_VCS_WORKTREES: elsewhere })).worktrees, elsewhere);

  // repos.json `land: off`: claims make no worktree.
  fs.writeFileSync(path.join(env.TANDEM_DATA_DIR as string, "repos.json"), JSON.stringify({ repos: { [root]: { land: "off" } } }));
  assert.equal((await launchWorkdirs(root, env)).worktrees, undefined);
  // repos.json `worktrees`: that folder, as a claim uses it.
  const owners = path.join(parent, "owners-trees");
  fs.writeFileSync(path.join(env.TANDEM_DATA_DIR as string, "repos.json"), JSON.stringify({ repos: { [root]: { worktrees: owners } } }));
  assert.equal((await launchWorkdirs(root, env)).worktrees, owners);
  // A repos.json that cannot be read names no folder, and the launch goes on.
  fs.writeFileSync(path.join(env.TANDEM_DATA_DIR as string, "repos.json"), "{ not json");
  assert.equal((await launchWorkdirs(root, env)).worktrees, undefined);
});

test("outside a repo: no folder, and the launch folder's own environments", async (t) => {
  const { root, env } = placeTdm115(t);
  const bin = venvTdm115(path.join(root, ".venv"));
  assert.deepEqual(await launchWorkdirs(root, env), { pythons: [{ bin, folder: "" }] });
});
