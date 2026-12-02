# Workspaces: several repos, set per repo

How Tandem handles git when agents are launched from a folder that holds
several repos, and how to set each repo up. The single-repo flow and every
field of the answers are in [VCS.md](VCS.md); the rules and the landing gate
are in [DECISIONS.md](DECISIONS.md).

Everything here was run end to end by `apps/mcp-gateway/scripts/workspace-run.mjs`
(see "What the run showed"). It is newer than `@jaximus/tandem-mcp` 3.3.0 on
npm and not in a release yet: see "Turning it on".

## What a workspace is

The workspace is the folder an agent's gateway was started in
(`TANDEM_VCS_REPO` if set, else its working directory).

| Started in | The workspace's repos |
|---|---|
| a git repo, or a worktree of one | that one repo, exactly as in 3.3.0 |
| a plain folder | every folder directly inside it that is a git main checkout with a commit |
| anywhere, with `TANDEM_VCS_REPO` set | that one repo |

Only one level down is looked at. Linked worktrees, bare repos, repos with no
commit, dot-folders and `node_modules` are skipped. `tandem-mcp repos` lists
what Tandem found, one line each:

```text
robot   /…/ws/robot   v1
teleop  /…/ws/teleop  main
```

## Settings

Each repo can have its own settings. They live in `repos.json` in the Tandem
data dir (`~/.tandem`), outside every repo, keyed by the repo's main checkout.
A repo with no settings behaves exactly as in 3.3.0.

| Setting | Values | Default | What it does |
|---|---|---|---|
| `base` | a branch | the branch checked out | The line finished work builds on. Never checked out or moved by Tandem. |
| `worktrees` | a folder | `<repo>-tandem` beside the repo | Where ticket worktrees go. |
| `name` | `ticket` or `title` | `ticket` | Worktree and branch named `TDM-5`, or after the ticket title. |
| `land` | `epic`, `ticket` or `off` | `epic` | One commit per ticket on the epic's branch; on the ticket's own branch; or Tandem leaves git alone in this repo. |
| `check` | `ticket`, `none` or a command | `ticket` | The ticket's `Check:` line runs at landing; nothing runs; or this command runs instead. |
| `checkTimeout` | seconds | 300 | Time limit for the check. |
| `gate` | `on` or `off` | `on` | The decision gate (your rules and the detectors) at landing. |
| `adopt` | `ask` or `never` | `ask` | Whether a worktree the worker is already in is used for the ticket. |

A ticket keeps the settings it was claimed under, even if you change them
before it lands.

With `name: title` the worktree is `<worktrees>/<slug of the title>` (at most
48 characters). Tandem never reuses a folder or branch it did not make: if the
name is taken it tries `<slug>-<repo>` (for a ticket across several repos),
then `<slug>-tdm-5`, and if those are taken too the claim makes no worktree in
that repo and says why.

With `land: ticket` each ticket lands as one commit on its own branch
`tandem/<name>`, started from the tip of `base`. The branch is kept after
landing and the result shows the command to push it. Tandem does not run it.

## Which repos a ticket touches

A ticket names its repos with one line in its body:

```text
Repo: VRTeleop, LARP
```

Names match the workspace's repos ignoring case. Without the line, Tandem
looks for paths that start with a repo's folder name (`LARP/larp/policy.py`)
or a repo's full path. The bare word `LARP` in a sentence does not count.

A ticket with no `Repo:` line and no such path touches no repo: the propose
answer warns (`repoWarnings`), the claim makes no worktree and says to add a
`Repo:` line, and completing goes to the board with "Nothing landed" and the
reason in the result. Tandem does not guess.

A check can be given per repo. The plain `Check:` line is used for every repo
without its own:

```text
Check LARP: `pytest -q tests/test_policy.py`
Check: `make test`
```

The repo's `check` setting wins over both: with `check: none` nothing runs in
that repo, whatever the ticket says.

## Claim and landing across repos

`task_claim` makes one worktree in each repo the ticket touches, each under
that repo's settings, and lists them as `workspaces` (repo, path, branch,
where it lands, what it builds on). The worker is told to do each repo's part
in that repo's worktree and nowhere else.

`task_complete` lands every repo or none:

1. In every repo: the ticket's work is squashed into one commit and the
   decision gate runs on it. No branch moves.
2. Only if every gate passed: each repo's check runs, stopping at the first
   failure.
3. Only if every check passed: the branches move, one repo after another.
4. Only then is the ticket marked done on the board, with one line per repo:

```text
teleop: Landed a58b29ff85 on tandem/gripper-telemetry (2 file(s), +3 -0; check `test -f view/gripper.py` passed).
robot: Landed 796433a7ef on tandem/stream-gripper-state-from-robot-to-the-teleop-vi-robot (2 file(s), +3 -0). It is this ticket's own branch. Tandem does not push; to open it as a PR: `git -C …/robot push -u origin tandem/stream-gripper-state-from-robot-to-the-teleop-vi-robot`
```

When one repo refuses (a rule denies something, a check fails, a conflict), no
branch moves in any repo, the ticket stays `executing`, and the answer names
the repo and what to do:

```text
Nothing landed in any repo: teleop stopped it. Every worktree is as it was.
In teleop: The check `grep -q ready ui/calibration.txt` failed (exit 1) on the tree that would land. Fix it in …/teleop-tandem/TDM-5, commit, then call task_complete again.
```

The worktrees are kept, each now holding the ticket's work as one commit, so
the worker fixes the one repo and completes again. A rule's "ask" parks the
whole ticket until you answer with `tandem-mcp decisions`.

## A worktree the worker is already in

If you start a worker inside a worktree you made, Tandem can land from it
instead of making its own:

- The worker passes its path as `workspace` on `task_claim` (a list of paths,
  one per repo, for a ticket across several). A session started inside a
  linked worktree of a repo adopts it without being told.
- Tandem never commits there, never moves its branch, and never removes it.
  Uncommitted changes there block the landing until the worker commits or
  removes them.
- `workspace: "new"` asks for a fresh worktree anyway.
- `adopt: never` on a repo makes Tandem always make a fresh worktree there,
  and the claim says which path it did not use.

A worker started inside one repo's worktree has that one repo as its
workspace, so its tickets land only in that repo.

## Boards and folders

A board belongs to the folder it was used from: when an agent connects to
it or creates it from `~/northstar`, Tandem notes that in
`~/.tandem/folders.json`. A pane opened in `~/northstar`, in
`~/northstar/VRTeleop`, or in a worktree under `~/northstar/worktrees` finds
the boards used from `~/northstar`. There is nothing to link.

## Seeing and changing settings

| Where | What |
|---|---|
| `tandem-mcp repos` | The workspace's repos: name, path, checked-out branch. |
| `tandem-mcp repos show [REPO]` | Each setting, with `(default)` on those not set. |
| `tandem-mcp repos set REPO key=value ...` | Change settings. `key=` puts one back to its default. Shows the change and asks before saving. |
| `v` in the pane | The Repos view: each repo's settings, what Tandem has in it now (ticket worktrees, branches not yet merged, the push command), and Enter on a setting to change it. |

`repos set` and changing a setting in the pane only work when you type them
yourself in a real terminal, outside Claude Code. An agent cannot change a
repo's settings, and neither can a script without a terminal.

## Turning it on

Git handling is off wherever the gateway's MCP entry sets `TANDEM_VCS=0`. On
your machine the user-wide entry does. To turn it on for one workspace only,
add an entry with the same name for that folder; Claude Code uses a
local-scope entry over a user-scope one:

```bash
cd ~/northstar
claude mcp add --scope local tandem -e TANDEM_VCS=1 -- npx -y @jaximus/tandem-mcp
claude mcp get tandem        # run from ~/northstar: should show the local entry
```

Then start a new Claude Code session from `~/northstar`. Sessions started
anywhere else, including `~/northstar/VRTeleop`, still use the user-wide entry
and stay off.

Until a release carries this work, `npx -y @jaximus/tandem-mcp` is 3.3.0,
which does not have it. Use a build of this branch instead: run
`pnpm build` in `apps/mcp-gateway`, then use
`node <tandem checkout>/apps/mcp-gateway/dist/index.js` wherever this page
says `npx -y @jaximus/tandem-mcp` or `tandem-mcp`.

## Setting up a workspace like this one

For a folder `~/WS` holding `REL` (develops on the release branch `RELBRANCH`,
which is not the one checked out) and `APP` (develops on what it has checked
out), with every worktree in one shared folder, worktrees named after the
ticket, one branch per ticket, and no slow check at landing in `REL`.

In a terminal, outside Claude Code:

```bash
cd ~/WS
tandem-mcp repos                       # both repos are listed
tandem-mcp repos set REL base=RELBRANCH worktrees=~/WS/worktrees name=title land=ticket check=none
tandem-mcp repos set APP worktrees=~/WS/worktrees name=title land=ticket
tandem-mcp repos show                  # check what was saved
```

Leave out `land=ticket` for a repo whose tickets should collect on one branch
per epic. Leave out `check=none` for a repo whose ticket checks are quick.
Then turn git handling on for `~/WS` (above) and launch agents from `~/WS`.
Tickets that touch both say `Repo: REL, APP`.

### Worked example: northstar

`LARP` develops on `release-0.3.x` while its checkout sits on another branch;
`VRTeleop` develops on `main`; worktrees live in `~/northstar/worktrees`.

```bash
cd ~/northstar
tandem-mcp repos
tandem-mcp repos set LARP base=release-0.3.x worktrees=~/northstar/worktrees name=title land=ticket check=none
tandem-mcp repos set VRTeleop worktrees=~/northstar/worktrees name=title land=ticket
tandem-mcp repos show LARP
claude mcp add --scope local tandem -e TANDEM_VCS=1 -- npx -y @jaximus/tandem-mcp
```

A ticket with `Repo: VRTeleop, LARP` and the title "Stream the wrist camera"
then gets `~/northstar/worktrees/stream-the-wrist-camera` for VRTeleop (named
first) and `~/northstar/worktrees/stream-the-wrist-camera-larp` for LARP,
because both share the folder. LARP's part lands on
`tandem/stream-the-wrist-camera-larp`, one commit on top of
`release-0.3.x`'s tip, with no check run. VRTeleop's lands on
`tandem/stream-the-wrist-camera`, one commit on top of `main`, after the
ticket's `Check VRTeleop:` (or `Check:`) passes. Push each branch yourself
when you want the PR.

A rule for one repo is written with `--repo`, for example:

```bash
tandem-mcp rule "Robot talks to the broker through our own client, not paho-mqtt." \
  --deny --dep paho-mqtt --repo LARP --example "paho-mqtt==1.6.1" --example-file requirements.txt
```

## What the run showed

`cd apps/mcp-gateway && node scripts/workspace-run.mjs` builds everything in
one temp folder: a copy of the server binary and web bundle on a free port
(never 7891 or 7899) with its own data dir, and a workspace folder holding
`teleop` (on `main`, no settings) and `robot` (checked out on `v1`, developing
on `release-2`, set to `base=release-2`, a shared `worktrees` folder,
`name=title`, `land=ticket`, `check=none`). The shared folder already holds
two of the owner's own robot worktrees, one at the exact path ticket 1's title
gives. A rule denies `paho-mqtt` in robot. It drives one board through the
gateway's real tool routing and checks 54 things. It exits 0 only if all
match, and removes the temp folder. It needs the server binary and web bundle
(`scripts/build.sh` from the repo root); without them it says what is missing
and exits 3.

| Ticket | What happened |
|---|---|
| 1, `Repo: teleop, robot` | Two worktrees: `teleop-tandem/TDM-1`, and `worktrees/<slug>-robot` because `<slug>` was the owner's. Landed one commit on teleop's `tandem/gripper-telemetry` (parent: `main`'s tip) and one on robot's own branch (parent: `release-2`'s tip, not `v1`). Uncommitted files were included. The board shows it done with a line per repo and the push command for robot. |
| 2, a `teleop/...` path only | One worktree, in teleop. Landed on top of ticket 1's commit. Nothing in robot changed. |
| 3, adds `paho-mqtt` to robot | Warned at proposal and held back from the epic's approval. At landing: refused, naming robot and the rule; no branch moved in either repo. After the worker removed the dependency it landed on top of `release-2`. |
| 4, no repo, no path | Warned at proposal. Claim made no worktree and said to add `Repo:`. Completed on the board with "Nothing landed". No repo changed. |
| 5, both repos, teleop's check fails | Refused, naming teleop; robot's branch stayed at `release-2`'s tip. Landed in both after the fix. |

At the end: teleop's epic branch holds three commits, robot has three ticket
branches of one commit each on `release-2`, Tandem's worktrees and
`tandem-wip/` branches are gone, the owner's two worktrees have the same
HEAD, status and files as before, both main checkouts are clean and on the
branch they started on, and `tandem-mcp pane --once` finds the board from the
workspace folder and from inside `teleop`.

The run found one bug, fixed before it passed: in a workspace folder the
proposal check knew no repo, so a rule scoped to one repo never warned and
the dependency detectors never ran at proposal. An approved epic released the
ticket that the landing gate then refused.

## Limits

- **Putting back is not complete.** A branch checked out somewhere is moved by
  fast-forwarding that checkout and is never moved back, because that would
  reset someone's checkout. Such branches move last, so with one checked-out
  branch per ticket a failure cannot leave it moved. With two or more, a
  failure in a later repo can leave an earlier one moved; the answer then says
  `rolledBack: false` and tells the worker to tell you. Tandem's own branches
  (`tandem/...`) are not checked out anywhere unless you check them out.
- **A worker started inside one repo's worktree** lands only in that repo. A
  `Repo:` line naming others is ignored there.
- **The proposal checks read prose.** A dependency named in plain words with no
  backticks ("add stripe") can be missed at proposal. The landing gate reads
  the diff and still refuses it.
- **Tandem never pushes, pulls or fetches.** `base` is whatever your local
  branch points at. If it is behind its remote, new work starts from the older
  tip. The Repos view warns when git already knows that.
- **What the run did not cover:** the interactive pane (only `--once` was run),
  a real agent (the run plays the worker with scripted file edits), your real
  repos, a shared worktrees folder with hundreds of entries, `repos set` typed
  at a real terminal (the run wrote the settings through the functions it
  calls after its terminal check), and git older than 2.41 (the run used
  2.50.1; the Repos view needs 2.41 for its ahead/behind counts).
