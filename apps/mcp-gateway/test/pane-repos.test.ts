/**
 * The repos view (`v`, pane/repos.ts): the workspace's repos, their settings,
 * what Tandem has in each, and a setting changed behind a confirmation. Real
 * throwaway git repos under the system temp dir; repos.json in a temp data dir.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pane-repos-")));
process.env.TANDEM_DATA_DIR = path.join(TOP, "data");
// Paths under it print as ~/..., so the lines are short enough to read whole.
process.env.HOME = TOP;

import { renderFrame } from "../src/pane/index.js";
import { initialUi, reduceKey, withRepos, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import {
  describeRepoSave,
  listRepos,
  readRepoNow,
  readRepoRefs,
  saveRepoSetting,
  VCS_OFF_LINE,
  withRepoBranches,
  withRepoNow,
  withRepoRefs,
  withReposData,
  type GitRun,
} from "../src/pane/repos.js";
import { repoSettingsPath } from "../src/reposettings.js";

const ENV = { ...process.env, TANDEM_VCS: "" };
const visible = (s: string) => [...s.replace(/\x1b\[[0-9;]*m/g, "")].length;
const plain = (lines: string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
const k = (name: string, sequence = name): PaneKey => ({ name, sequence });
const press = (ui: PaneUi, ...keys: PaneKey[]) => keys.reduce((u, key) => reduceKey(u, key).ui, ui);

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV, stdio: ["pipe", "pipe", "pipe"] }).trim();
function commit(cwd: string, msg: string) {
  fs.writeFileSync(path.join(cwd, `${msg.replace(/\W+/g, "-")}.txt`), msg);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", msg);
}
function repo(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  commit(dir, "first");
  return dir;
}

/**
 * A workspace of two repos. alpha: no settings, checked out on v1.2 while main
 * is its line. beta: base and land set, an open ticket worktree (TDM-5) and an
 * epic branch two commits ahead of main.
 */
const WS = path.join(TOP, "ws");
const ALPHA = repo(path.join(WS, "alpha"));
git(ALPHA, "branch", "v1.2");
git(ALPHA, "checkout", "-q", "v1.2");
const BETA = repo(path.join(WS, "beta"));
git(BETA, "branch", "tandem/epic-x");
git(BETA, "checkout", "-q", "tandem/epic-x");
commit(BETA, "Calibrate the gripper");
commit(BETA, "Show the calibration");
git(BETA, "checkout", "-q", "-b", "dev", "main");
git(BETA, "config", "--local", "tandem.epic-1234.branch", "tandem/epic-x");
git(BETA, "worktree", "add", "-q", "-b", "tandem-wip/tdm-5", path.join(WS, "beta-tandem", "TDM-5"), "tandem/epic-x");
git(BETA, "config", "--local", "tandem.tdm-5.integration", "tandem/epic-x");
fs.mkdirSync(process.env.TANDEM_DATA_DIR, { recursive: true });
fs.writeFileSync(repoSettingsPath(ENV), JSON.stringify({ repos: { [BETA]: { base: "main", land: "ticket" } } }, null, 2));

/** The view opened with `v`, listed and read as the live screen reads it. */
async function opened(selected?: string, env = ENV): Promise<PaneUi> {
  const out = reduceKey(initialUi(), k("v"));
  assert.deepEqual(out.intent, { type: "repos" }, "v opens the view and asks for the read");
  let ui = withRepos(out.ui, (v) => withReposData(v, listRepos(WS, env)));
  for (const e of ui.repos!.data!.entries) {
    const refs = await readRepoRefs(e);
    ui = withRepos(ui, (v) => withRepoRefs(v, e.repo.mainRoot, refs));
    const now = await readRepoNow(e, env);
    ui = withRepos(ui, (v) => withRepoNow(v, e.repo.mainRoot, now));
  }
  return selected ? withRepos(ui, (v) => ({ ...v, selected })) : ui;
}

const frame = (ui: PaneUi, width: number, height: number, color: false | true = false) => renderFrame(null, ui, { width, height, color, folder: "~/ws", env: ENV });

test("two repos list with their branch and word; defaults are dim and set values plain; every line fits at 80x24 and 140x40", async () => {
  const ui = await opened(BETA);
  for (const [w, h] of [
    [80, 24],
    [140, 40],
  ]) {
    for (const sel of [ALPHA, BETA]) {
      const lines = frame(withRepos(ui, (v) => ({ ...v, selected: sel })), w, h);
      assert.equal(lines.length, h);
      for (const l of lines) assert.ok(visible(l) <= w, `${w}: ${l}`);
    }
  }
  const wide = plain(frame(ui, 140, 40));
  assert.match(wide, /alpha +v1\.2 +! default/);
  assert.match(wide, /› beta +dev +set/);
  // beta is selected: its own settings plain, the rest dim and marked default.
  const color = frame(ui, 140, 40, true).join("\n");
  assert.match(color, /land {10}ticket\n/, "a set value is plain, with no default after it");
  assert.match(color, /name {10}\x1b\[2mticket *\x1b\[0m {2}\x1b\[2mdefault/, "the same word at its default is dim");
  assert.match(color, /gate {10}\x1b\[2mon *\x1b\[0m {2}\x1b\[2mdefault/, "a default is dim, and says so");
});

test("a ticket worktree and an unmerged epic branch show under their repo, with the commit count, the log and the push command", async () => {
  const ui = await opened(BETA);
  const text = plain(frame(ui, 140, 40));
  assert.match(text, /In this repo now {2}1 worktree · 1 branch to push/);
  assert.match(text, /TDM-5\n +~\/ws\/beta-tandem\/TDM-5\n/, "the ticket, and where its worktree is (the default folder beside the repo)");
  assert.match(text, /Branches not merged into main\n +tandem\/epic-x {2}2 ahead\n +Show the calibration\n +Calibrate the gripper\n +\$ git -C ~\/ws\/beta push -u origin tandem\/epic-x\n/);
  // alpha has nothing of Tandem's.
  assert.match(plain(frame(withRepos(ui, (v) => ({ ...v, selected: ALPHA })), 140, 40)), /No ticket worktree open, and no Tandem branch waiting to be merged into v1\.2\./);
});

test("a repo checked out off its line with no base set shows the warning, on its row and in full", async () => {
  const text = plain(frame(await opened(ALPHA), 140, 40));
  assert.match(text, /alpha +v1\.2 +! default.*\n +on v1\.2, no base set/);
  assert.match(text, /! Checked out: v1\.2\. Work will build on v1\.2 until base names the line this repo develops on\./);
  // beta is checked out on dev too, but its base is set: no warning.
  assert.doesNotMatch(text, /on dev, no base set/);
});

test("changing base: the branches, then the confirmation in plain words, and a save only after y", async () => {
  const before = fs.readFileSync(repoSettingsPath(ENV), "utf8");
  let ui = await opened(ALPHA);
  ui = press(ui, k("return")); // to the settings, on base
  const ask = reduceKey(ui, k("return"));
  assert.deepEqual(ask.intent, { type: "repoBranches", root: ALPHA }, "the branches are read when the picker opens");
  ui = withRepos(ask.ui, (v) => withRepoBranches(v, ALPHA, ["main", "v1.2"]));
  // The checked-out branch first, then the repo's line.
  ui = press(ui, k("j"), k("return"));
  assert.equal(ui.repos?.step?.kind, "confirm");
  const footer = plain(frame(ui, 80, 24)).split("\n").slice(-7).join("\n");
  assert.match(footer, /base: \(default\) -> main/);
  assert.match(footer, /For tickets claimed from now on: new epic and ticket branches start from the tip\s+of main\./);
  assert.match(footer, /Tickets already claimed keep the settings they were claimed under\./);
  assert.match(footer, /y saves {2}· any other key cancels/);
  // While it is open no other key acts: q does not quit, tab does not move. Each just cancels.
  for (const key of [k("q"), k("tab"), k("v"), k("n")]) {
    const out = reduceKey(ui, key);
    assert.equal(out.intent, undefined, `${key.name} sends nothing`);
    assert.equal(out.ui.repos?.step, undefined, `${key.name} closes the question`);
    assert.ok(out.ui.repos, `${key.name} leaves the view open`);
  }
  assert.equal(fs.readFileSync(repoSettingsPath(ENV), "utf8"), before, "nothing written before y");
  const y = reduceKey(ui, k("y"));
  assert.deepEqual(y.intent, { type: "repoSave", root: ALPHA, key: "base", word: "base=main", from: "(default)", to: "main" });
  // The screen saves it through the command's checks: refused without a terminal, written with one.
  const intent = y.intent as { root: string; word: string; from: string };
  const entry = ui.repos!.data!.entries.find((e) => e.repo.mainRoot === ALPHA)!;
  const refused = saveRepoSetting({ repo: entry.repo, key: "base", word: intent.word, from: intent.from, cwd: WS, check: () => ["stdin is not a terminal"], env: ENV });
  assert.match(describeRepoSave(refused), /^Not saved: refusing to write: stdin is not a terminal\. .*Nothing was written\.$/);
  assert.equal(fs.readFileSync(repoSettingsPath(ENV), "utf8"), before);
  const saved = saveRepoSetting({ repo: entry.repo, key: "base", word: intent.word, from: intent.from, cwd: WS, check: () => [], env: ENV });
  assert.equal(describeRepoSave(saved), `Saved to ~/data/repos.json: alpha base: (default) -> main. Claims from now on use them; a ticket already claimed lands under the settings it was claimed with.`);
  assert.equal(JSON.parse(fs.readFileSync(repoSettingsPath(ENV), "utf8")).repos[ALPHA].base, "main");
  // The same confirmation again is refused: the file no longer says what it showed.
  assert.match(describeRepoSave(saveRepoSetting({ repo: entry.repo, key: "base", word: "base=main", from: "(default)", cwd: WS, check: () => [], env: ENV })), /base is main in repos\.json now, not \(default\)/);
  fs.writeFileSync(repoSettingsPath(ENV), before);
});

test("a bad value is refused with the reason and nothing is written", async () => {
  const before = fs.readFileSync(repoSettingsPath(ENV), "utf8");
  let ui = await opened(ALPHA);
  ui = press(ui, k("return"), k("j"), k("j"), k("j"), k("j"), k("j")); // checkTimeout
  ui = press(ui, k("return"), k("1"), k("x"));
  assert.equal(ui.repos?.step?.kind, "type");
  assert.match(plain(frame(ui, 80, 24)), /checkTimeout: 1x█/);
  ui = press(ui, k("return"));
  assert.equal(ui.repos?.step, undefined);
  assert.match(plain(frame(ui, 80, 24)), /Not changed: repo alpha: "checkTimeout" must be a whole number of seconds above\s+0 \(got "1x"\)/);
  // A base that is not a branch here is refused at the save, by the command's own check.
  const entry = ui.repos!.data!.entries.find((e) => e.repo.mainRoot === ALPHA)!;
  assert.match(describeRepoSave(saveRepoSetting({ repo: entry.repo, key: "base", word: "base=nope", from: "(default)", cwd: WS, check: () => [], env: ENV })), /Not saved: base: no branch "nope"/);
  assert.equal(fs.readFileSync(repoSettingsPath(ENV), "utf8"), before);
});

test("a malformed repos.json is shown with its file, repo and key, and nothing can be changed; TANDEM_VCS=0 says so in one line", async () => {
  const before = fs.readFileSync(repoSettingsPath(ENV), "utf8");
  fs.writeFileSync(repoSettingsPath(ENV), JSON.stringify({ repos: { [BETA]: { land: "sideways" } } }));
  try {
    let ui = await opened(BETA);
    const text = plain(frame(ui, 140, 40));
    assert.match(text, /! repos\.json has an error, so no repo's settings can be shown or changed until it is fixed/);
    assert.match(text, /setting land/);
    ui = press(ui, k("return"), k("return"));
    assert.equal(ui.repos?.step, undefined, "Enter opens nothing to edit");
  } finally {
    fs.writeFileSync(repoSettingsPath(ENV), before);
  }
  const off = plain(frame(await opened(ALPHA, { ...ENV, TANDEM_VCS: "0" }), 80, 24));
  assert.match(off, new RegExp(VCS_OFF_LINE.slice(0, 40).replace(/[.()]/g, "\\$&")));
});

test("reading a repo with 300 linked worktrees of its own costs the same few git calls, and never lists worktrees", async () => {
  const big = repo(path.join(TOP, "big", "VRTeleop"));
  const sha = git(big, "rev-parse", "HEAD");
  execFileSync("git", ["update-ref", "--stdin"], { cwd: big, input: Array.from({ length: 300 }, (_, i) => `create refs/heads/own-${i} ${sha}\n`).join("") });
  // 300 linked worktrees, written as git keeps them (much faster than 300 `git worktree add`).
  for (let i = 0; i < 300; i++) {
    const dir = path.join(TOP, "big", "worktrees", `own-${i}`);
    const admin = path.join(big, ".git", "worktrees", `own-${i}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(admin, { recursive: true });
    fs.writeFileSync(path.join(dir, ".git"), `gitdir: ${admin}\n`);
    fs.writeFileSync(path.join(admin, "gitdir"), `${path.join(dir, ".git")}\n`);
    fs.writeFileSync(path.join(admin, "HEAD"), `ref: refs/heads/own-${i}\n`);
    fs.writeFileSync(path.join(admin, "commondir"), "../..\n");
  }
  assert.equal(git(big, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 301);
  // Tandem's own: an epic branch one ahead, and one ticket's worktree.
  git(big, "branch", "tandem/haptics");
  git(big, "checkout", "-q", "tandem/haptics");
  commit(big, "Add haptics");
  git(big, "checkout", "-q", "main");
  git(big, "config", "--local", "tandem.epic-9.branch", "tandem/haptics");
  git(big, "config", "--local", "tandem.tdm-7.integration", "tandem/haptics");

  const calls: string[][] = [];
  const counted: GitRun = async (cwd, args) => {
    calls.push(args);
    return new Promise((resolve) => {
      try {
        resolve(execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
      } catch {
        resolve(undefined);
      }
    });
  };
  const data = listRepos(path.join(TOP, "big"), ENV);
  assert.deepEqual(data.entries.map((e) => e.repo.name), ["VRTeleop"]);
  const e = data.entries[0];
  await readRepoRefs(e, counted);
  assert.equal(calls.length, 1, "the row: one for-each-ref");
  const now = await readRepoNow(e, ENV, counted);
  assert.ok(!("error" in now));
  // git 2.41 and later count ahead/behind in the for-each-ref; an older git takes the fallback:
  // the for-each-ref with ahead-behind fails, a plain one, and one rev-list for the branch.
  const aheadBehind = (() => {
    try {
      execFileSync("git", ["for-each-ref", "--format=%(ahead-behind:refs/heads/main)", "refs/heads/main"], { cwd: big, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();
  const expected = aheadBehind ? 3 : 5;
  assert.equal(calls.length - 1, expected, "the full read: the config, one for-each-ref, one log for the one unmerged branch (plus two on git before 2.41)");
  assert.equal(now.calls, expected);
  assert.ok(calls.every((a) => !a.includes("worktree")), "never git worktree");
  assert.deepEqual(now.worktrees.map((w) => [w.ticket, w.missing]), [["TDM-7", true]], "only Tandem's worktree, missing: it was recorded but never made");
  assert.deepEqual(now.branches.map((b) => [b.name, b.ahead]), [["tandem/haptics", 1]]);
});

test("v opens the view from the board and from home, Esc and v close it, and with no repo it says how to open another folder", async () => {
  const ui = initialUi();
  const open = reduceKey(ui, k("v"));
  assert.deepEqual([open.intent, !!open.ui.repos], [{ type: "repos" }, true]);
  assert.equal(reduceKey(open.ui, k("escape")).ui.repos, undefined);
  assert.equal(reduceKey(open.ui, k("v")).ui.repos, undefined);
  const home = { ...ui, home: { selected: 0 } };
  const fromHome = reduceKey(home, k("v"));
  assert.deepEqual([fromHome.intent, !!fromHome.ui.repos, !!fromHome.ui.home], [{ type: "repos" }, true, true], "over home; Esc goes back to it");
  // Keys of the board do nothing while the view is open.
  for (const key of [k("y"), k("b"), k("s"), { name: "a", sequence: "A", shift: true }]) assert.equal(reduceKey(open.ui, key).intent, undefined);
  // Under the home folder: the climb to a workspace stops there.
  const empty = path.join(TOP, "empty");
  fs.mkdirSync(empty, { recursive: true });
  const none = withRepos(open.ui, (v) => withReposData(v, listRepos(empty, ENV)));
  assert.match(plain(frame(none, 80, 24)), /No git repo here: ~\/empty is not in a repo and holds none\. `tdm <path>` opens\s+another folder\./);
});
