# Ticket worktrees and landing

On by default. Set `TANDEM_VCS=0` on the
gateway to turn it off. Each claimed ticket gets its own git worktree, and
completing a ticket lands it as one commit on a branch for its epic. An epic
then reads as one commit per ticket, with no merge commits, ready to open as a
PR.

It applies only where the gateway runs in a git repo that has at least one
commit and is not bare. Anywhere else, `task_claim` and `task_complete` answer
exactly as with `TANDEM_VCS=0`.

Only the gateway changes. The server, the schema and the board are untouched,
so it works against the Tandem you already run. See [PSTACK.md](PSTACK.md) for
why it has this shape.

## What changes when you upgrade

- Your next `task_claim` in a repo makes a worktree in `<repo>-tandem/`, beside
  the repo, on a branch `tandem-wip/<ticket>`. The claim answer carries its
  path as `workspace`.
- Your next `task_complete` squashes that worktree into one commit on
  `tandem/<epic>` (or `tandem/loose`). It does not touch your checked-out
  branch. Merge or push `tandem/<epic>` yourself when the epic is done.
- Proposals that name a new dependency, datastore or secret env var are held
  for your approval under every policy (see [DECISIONS.md](DECISIONS.md)).
- `After:` lines hold tickets back in `queue_next` and `queue_wait`.
- To keep the old behaviour, set `TANDEM_VCS=0` in the gateway's environment
  (for Claude Code: `claude mcp add ... -e TANDEM_VCS=0 ...`).

## What happens

| Call | With the gate on (the default) |
|---|---|
| `queue_next` | The handoff tells the worker to use its worktree if the claim returns one, and to work in the current checkout if not. For a parallel read the shared-checkout paragraph is kept for that case. A ticket whose `After:` line names a ticket that is not done is left out (see "Order"). |
| `queue_wait` | The same order applies. It does not answer `ready` with an empty list. |
| `task_claim` | After a won claim, creates the worktree and returns `workspace: { path, branch, integrationBranch }`. In a plain folder holding repos, one per repo the ticket touches, as `workspaces`. Anywhere else, nothing is added. |
| `task_complete` | Commits anything left in the worktree, squashes the ticket into one commit on top of the integration branch, runs the check, moves the branch, then completes the ticket on the board. |

The commit subject is the ticket title. The commit body is the `result` the
agent passed. The board's `result` gets a line such as:

```text
Landed 2ef29c3be7 on tandem/loose (1 file(s), +2 -0; check `test -f b.txt` passed).
```

### Who wrote it: the trailer block

The commit message ends with a block of git trailers, its own paragraph after
the result (so a result that ends in a `Key: value` line still gets a blank
line before it):

```text
Tandem-Ticket: TDM-81
Tandem-Agent: tdm-81-worker
Tandem-Model: claude-opus-5-5
Tandem-Planner: readme-manifesto
Tandem-Launch: tdm-81-claude-3f2a (claude)
```

| Trailer | Value | Left out when |
|---|---|---|
| `Tandem-Ticket` | The ticket ref. | The ticket has none. |
| `Tandem-Agent` | The name of the agent that holds the claim. | Never. |
| `Tandem-Model` | The `model` that agent stated on `canvas_connect`, from the board's roster. `unknown` when it stated none or the roster cannot be read. | Never. |
| `Tandem-Planner` | The name of the agent its `parentAgentId` names (the id itself when that agent is not on the roster). | It registered with no parent. |
| `Tandem-Launch` | The launch's name and, in parentheses, its harness. | The worker was not started by `agent_launch`. |

`agent_launch` gives a worker `TANDEM_LAUNCH_ID` (the launch's name, as
`board_status` lists it under `launched`) and `TANDEM_LAUNCH_HARNESS` in its
Tandem MCP entry and its environment; the worker's gateway reads them at
`task_complete`. A child orchestrator gets neither, so a Claude Code subagent
it spawns, which shares its gateway, carries no `Tandem-Launch`. A ticket
across several repos writes the same block in every repo.

The model is the one the agent stated, not a check of the model that ran. `git log` and
`git interpret-trailers --parse` read the block with no Tandem installed; in
the gateway, `readTrailers` in `src/vcs.ts` reads it back from a message.

### `tdmcli trace`: the chain for a ticket or a commit

`tdmcli trace TDM-81` and `tdmcli trace <sha>` print one fact per line, at
most 80 columns. `--code CODE` picks the board; the default is this folder's.

```text
ticket        TDM-81
title         Pane cursor mark
state         done
epic          Who wrote it
epic approval a person
proposed by   fable-planner, an agent
approved by   the epic policy, with its epic
planner       fable-planner
worker        tdm-81-worker
stated model  claude-opus-5-5
harness       claude
launch        tdm-81-claude-3f2a, pid 4242, exited 0
claim 1       tdm-81-worker, since 2026-12-05 04:00 UTC
landed        a823e14b95 on tandem/who-wrote-it
rule          keep-one-datastore: allow
check         pnpm exec tsx --test test/x.test.ts
check exit    0
trailers      Tandem-* block on a823e14b95
```

| Line | Read from |
|---|---|
| `ticket`, `title`, `state`, `epic` | The board's task and its epic. |
| `proposed by`, `approved by`, `epic approval` | The task's `authoredBy` (else `proposedBy`) and `approvedBy`: a person, a reviewer agent, or a policy. `epic approval` is printed when the epic policy approved the ticket. |
| `planner`, `worker`, `stated model` | The commit's trailers. With none (a ticket not landed yet, or a commit from before the trailers), the claim holder and its row in the board's roster. |
| `harness`, `launch` | The `Tandem-Launch` trailer, and the board's launch row (`launches/<CODE>/state.json`) for the pid and how it ended. |
| `worktree`, `branch` | The ticket's worktree in this repo, while it exists. A landing removes it. |
| `claim N` | The task's claim record (the current lease and its generation), contention events, and progress reports by earlier holders. A report is accepted only from the holder, so its author held a claim then. When the earlier holders found account for every earlier generation they are numbered; otherwise they print as `earlier claim`. |
| `landed` | The landing note Tandem adds to the board's result. For a commit with no trailer, that note is also how its ticket is found. |
| `rule` | The rules that fired on the ticket's landing (`decision-fires.jsonl`). A rule read that did not fire has no record. |
| `check`, `check exit` | The body's `Check:` line; `check exit 0` when the landing note says the check passed. |
| `trailers` | Whether the commit carries the block. A commit with none prints the board's facts and `none: commit <sha> carries no Tandem trailers`. |

A fact with no record prints no line. Exit codes: 0 printed, 1 nothing found
for the ref, 3 the board could not be read for a ticket, 64 usage.

### When landing refuses

`task_complete` answers `completed: false` with a `landing` block, the ticket
stays `executing`, and `_landing` says what to do.

| `landing.status` | Meaning | The agent's next move |
|---|---|---|
| `conflict` | The ticket conflicts with what already landed. Lists the files. | `git merge <integration branch>` in the worktree, resolve, commit, complete again. |
| `check_failed` | The check failed on the tree that would land. | Fix in the worktree, commit, complete again. |
| `check_failed` with `unchanged` | The worktree has no change over the landing branch, and the ticket's check fails on that branch as it is: the work was not done. | Do the work in the worktree, commit, complete again; or complete with `status: "failed"`. |
| `blocked` | The integration branch is checked out somewhere with local changes, or kept moving. | Complete again, or clean that checkout. |
| `blocked` | Tandem's worktree for the ticket is there, but its record of the landing branch is gone and no branch is recorded for its epic. | Tell the human. The work stays on `tandem-wip/<ticket>`. |
| `no_workspace` with `unlanded` | `tandem-wip/<ticket>` holds commits that are not on the landing branch, and no worktree has it checked out. | Tell the human. The work stays on that branch; once a worktree has it checked out again, complete again. |

A merge commit the agent makes to resolve a conflict never reaches the
integration branch. The squash removes it.

### A ticket is never completed past its worktree

`task_complete` marks a ticket done without landing only when there is nothing
of the ticket's to land from. These cases come close to that and are handled:

| Found at completion | What happens |
|---|---|
| Tandem's worktree for the ticket, and not at the recorded path (or Tandem's own folder) | It is found in `git worktree list` by its branch `tandem-wip/<ticket>` and lands from there. The result carries the note `record: this ticket's worktree was not at <path>; it landed from <path>`. |
| No worktree with `tandem-wip/<ticket>` checked out, and that branch holds commits not on the landing branch | Refused: `completed: false`, `landing.status` `no_workspace` with `unlanded` naming the branch. The ticket stays `executing` and the branch is left as it is. With no record, the landing branch is the one recorded for its epic. |
| Tandem's worktree for the ticket (on `tandem-wip/<ticket>`), and no record of its landing branch | It lands on the branch recorded for its epic (`tandem/loose` without one). The result carries the note `record: this ticket's record of its landing branch was missing`. In a repo with settings, or when no branch is recorded for the epic, it is refused as `blocked` instead. |
| A record of the landing branch, no worktree at its path, and nothing on `tandem-wip/<ticket>` that is not landed | The ticket completes, and its result ends with `Nothing landed: Tandem has no worktree for this ticket (<path> is not there).` |
| No record, and no Tandem worktree | The ticket completes as without git. This is a ticket claimed where no worktree could be made, or with `TANDEM_VCS=0`. |

### Claims at the same moment

An orchestrator dispatches a wave at once, so several gateway processes claim
in the same repo in the same second. Three things keep that safe:

- Every write to the repo's git config is tried again while another process
  holds git's config lock (git does not wait for it), for a few seconds at
  most. A write that still fails makes the claim answer say so in
  `workspace.error`. Before this fix a lost write was passed over, the ticket had a
  worktree and no record, and completing it marked it done without landing.
- The first claim of an epic chooses its branch name under a lock folder in the
  repo's git dir (`tandem-first-use.lock`, held for a few git calls, taken over
  after 30 seconds if its process died). Later claims read the recorded name.
- A claim never runs `git worktree prune`. It clears one stale entry, its own
  ticket's, and only when git reports it.

## A worktree the worker is already in

Orchestrators often make a worktree per piece of work and start the worker in
it. Tandem then lands from that worktree instead of making its own:

- **Passed.** `task_claim` takes `workspace`: the absolute path of a linked
  worktree of the repo (never the main checkout). For a ticket across several
  repos it takes a list of paths, and each path is matched to the repo it is a
  worktree of. A path that belongs to none of the ticket's repos is named in
  `_workspace` and ignored. The handoff's claim step says to pass it.
- **Started in.** With no `workspace`, when the gateway was started inside a
  linked worktree of the repo (`TANDEM_VCS_REPO` or its working directory), the
  claim adopts it and says so in `_workspace`, with `workspace.auto: true`. Not
  when it is the main checkout, a detached `HEAD`, the repo's `base` branch, or
  a Tandem branch (`tandem/...` or `tandem-wip/...`). This applies to a
  session inside one repo; a plain folder of repos is never a worktree.
- **Declined.** `workspace: "new"` always makes a fresh worktree.
- **`adopt: never`** in the repo's settings: a fresh worktree is made even when
  a path is passed or the session started in one, and `_workspace` says which
  path was not adopted and why (`workspace.notAdopted`).

An adopted worktree stays the worker's. Tandem never commits in it, never moves
or resets its branch, and never removes it or its branch after landing; only
Tandem's own record of it in git config is removed. Uncommitted changes there
block the landing (`blocked`, in every repo of the ticket), with what to do:
commit what belongs to the ticket, remove the rest, complete again. While the
check runs, the worktree is shown the tree that would land and put back after.

## Names

| Thing | Name |
|---|---|
| Integration branch for an epic | `tandem/<slug of the epic title>` |
| Integration branch for tickets with no epic | `tandem/loose` |
| A ticket's private branch | `tandem-wip/<ticket>` (deleted after landing) |
| A ticket's worktree | `<repo>-tandem/<TICKET>` beside the repo (removed after landing) |

The integration branch is created the first time a ticket in that epic is
claimed: at the repo's current `HEAD` (or its `base` setting), unless that
ticket waits on done tickets of another epic (see [Order](#order)), and then at
the branch they landed on. The epic to branch mapping is stored in the repo's
local git config under `tandem.*`. An existing epic branch is never moved.

## The check

A ticket states its done check as a line in its body:

```text
Check: `pnpm --filter mcp-gateway exec tsx --test test/vcs.test.ts`
```

The command runs with `sh` in the ticket's worktree, on the exact tree that
would land. A `Check <repo>:` line naming the repo's folder (its main
checkout's name) is used instead when there is one, in a session inside one
repo too. A ticket with no `Check:` line uses `TANDEM_VCS_CHECK` if set, and
otherwise lands on a clean merge alone. The ticket author and the approver are
trusted here in the same way the worker already trusts the ticket text.

A ticket with a check is never done on nothing. When its worktree has no
change over the landing branch, the check runs on the branch's tree as it is.
It passes: the ticket completes with `landing.status: "no_changes"`, and the
result says the check passed with no change. It fails or cannot run: nothing
completes, `landing.status` is `check_failed` with `unchanged: true` and the
output's tail, and `_landing` says the work was not done. A ticket with no check
still completes on no change, as before.

The worktree starts without installed dependencies. A check that needs them has
to install them, or the worker does as part of the ticket.

## Order

A ticket names what it waits on with one line, like `Check:`:

```text
After: TDM-41, TDM-42
```

`queue_next` and `queue_wait` then leave a ready ticket out of `tasks` until
every ticket it names is `done`, so an orchestrator that dispatches one worker
per row dispatches a wave at a time. The answer says what was left out:

| Field | Holds |
|---|---|
| `held` | Tickets waiting on one that can still finish (proposed, approved, executing), each with `waitsOn: [{ ref, state, title }]`. |
| `blocked` | Tickets waiting on one that failed, was rejected, names nothing on the board, or sits in a cycle (`cycle: true`), each with `blockedBy`. Waiting will not change these. |
| `_order` | One sentence naming each, for the agent to relay. |

`queue_wait` answers:

| Situation | Answer |
|---|---|
| Something can start | `ready`, with `held` and `blocked` alongside. |
| Everything approved is held on a ticket still in flight | It keeps waiting. The server answers at once while any ticket is approved, so the gateway re-reads the queue every 2 seconds (`TANDEM_ORDER_POLL_MS`) until one can start or the timeout runs out, then answers `timeout` with `held`. |
| Everything approved is blocked | `blocked` at once, telling the agent to tell the human instead of waiting. |

A ticket of an epic can also name its predecessors by position:

```text
After: 1, 2
```

`After: 1` means the first ticket of the same epic, `After: 2` the second, in
creation order (ticket number ascending, counting from 1). So one
`epic_propose` call can order its own tickets before any of them has a ref:
tickets `[a, b, c]` with `After: 1` on `b` and `After: 1, 2` on `c` run `a`,
then `b`, then `c`. Refs and positions mix on one line (`After: TDM-4, 2`).
The board keeps the body as written; the gateway resolves a position at every
read, so a ticket added to the epic later with `task_propose` counts too.

`task_propose` and `epic_propose` answer with `orderWarnings` when an `After:`
ref names nothing on the board, a position is past the epic's last ticket, a
position is on a ticket in no epic, or the lines form a cycle. A position past
the last ticket blocks the ticket like a ref that names nothing, and its
`blockedBy` row carries a `reason` (`its epic has 2 tickets`). A position on a
ticket in no epic names nothing and the queue ignores it.

A ref may point into another epic; a position never does.

This is the gateway's view. A session on a gateway with `TANDEM_VCS=0`,
or the web board, sees every approved ticket as ready.

### Epics stack

When an `After:` ref names a ticket of another epic, the epics stack. When the
claimed ticket's epic has no branch yet, the claim reads the board once for the
tickets its `After:` refs name and, for each one that is done, the branch it
landed on: the `Landed <sha> on <branch>` line of its result (when that branch
holds the commit here), else its epic's branch from the repo's `tandem.*` git
config. Branches the base already holds are left out. Then:

| The branches | The new epic branch starts at | The claim answer |
|---|---|---|
| None (no `After:` ref, nothing done, nothing landed here) | the base, as before | nothing new |
| One, or one that holds all the others | that branch's tip | `workspace.stackedOn` names it; `_workspace` says so |
| Several that diverge | the base | `workspace.note`, also in `_workspace`: one line naming the branches and their tickets, saying that work is not in the worktree |

So epic B's first ticket with `After: TDM-3`, where TDM-3 landed on `tandem/a`,
gets a worktree holding A's code, and its landing puts B's commit on top of A's
on `tandem/b`. Only the claim that makes the branch decides where it starts;
later tickets of B land on `tandem/b` wherever it is. The board read happens
only for a ticket with an `After:` ref whose epic has no branch yet.

## Workspaces

How to set up a folder of several repos, with the commands to type and an end-to-end run: [WORKSPACES.md](WORKSPACES.md).

The workspace is the folder agents are launched from (`TANDEM_VCS_REPO`, else
the gateway's working directory). It holds one repo or many:

- Inside a repo, the workspace is that one repo, as before.
- In a plain folder, it is every direct child that is a git main checkout with
  a commit. Linked worktrees (a `.git` file), bare repos, repos with no commits,
  dot-folders and `node_modules` are skipped. Only one level down is looked at.
- `TANDEM_VCS_REPO`, when set, is the whole workspace: that one repo.

`tdmcli repos` (or `repos -C <dir>`) prints the workspace's repos, one line
each: name, path, checked-out branch.

```text
larp      /Users/me/northstar/larp      release-0.3.x
VRTeleop  /Users/me/northstar/VRTeleop  main
```

A session started inside a repo (or a worktree of one) works with that repo
only, exactly as before. In a plain folder holding repos, claim and complete
work across them: see "Tickets across several repos".

The scan reads files only (`.git`, `HEAD`, the branch's ref) and is cached per
folder for 5 seconds. A git call is made only inside a repo, or where the files
do not settle a repo's `HEAD`.

### Which repos a ticket touches

In a workspace with several repos a ticket names its repos with one line in its
body, like `Check:` and `After:`:

```text
Repo: VRTeleop, LARP
```

Names match the workspace's repos ignoring case. The line may be bold or a list
item, names may be in backticks, and they are split on commas, semicolons,
"and" and spaces. Text in parentheses is dropped, and a path names the folder
it ends in (`Repo: ~/northstar/LARP` is LARP). `Repos:` works too.

Without that line the repos are inferred from paths in the body. These count:

- a path whose first segment is a repo's folder name: `LARP/larp/policy.py`,
  `` `VRTeleop/` ``, `(LARP/x)`;
- a path starting with a repo's absolute root: `/Users/me/northstar/LARP/x.py`.

These do not: the bare word `LARP` in prose, `src/LARP/x` (not the first
segment), `my-LARP/x`, `~/LARP/x`, and URLs. `LARP/VRTeleop` names LARP only.

In a workspace that is one repo, the ticket's repo is that repo, always. A
`Repo:` line there is ignored, whatever it names.

A check can be given per repo, falling back to the plain `Check:` for every
other repo:

```text
Check LARP: `pytest -q tests/test_policy.py`
Check: `make test`
```

When a ticket's repos cannot be determined (no line and no path, or a name that
is not one of the workspace's repos), `task_propose` and `epic_propose` answer
with `repoWarnings` naming the ticket, the problem and the workspace's repos,
and the ticket's handoff in `queue_next` says so. Nothing is refused. These
warnings appear only when the gateway runs in a plain folder holding two or
more repos, and not with `TANDEM_VCS=0`.

`ticketRepos(body, workspace)` in `src/ticket-repos.ts` returns the repos, how
each was determined (`stated`, `inferred` or `only`, with the line and its
number), each repo's check, and the problems. While there are problems the
repos it found are not used for work.

### Tickets across several repos

When the gateway runs in a plain folder holding repos, `task_claim` makes a
worktree in each repo the ticket touches, each under that repo's own settings
(see "Repo settings"). The answer lists them as `workspaces`, one entry per
repo:

| Field | Holds |
|---|---|
| `repo`, `mainRoot` | The repo's folder name and its main checkout. |
| `managed` | `false` for a repo with `land: off`: no worktree, nothing lands there. |
| `path`, `branch` | The worktree and its private branch. |
| `integrationBranch` | Where the ticket lands in this repo: the epic's branch, or with `land: ticket` its own. |
| `base` | The line the work builds on: the repo's `base` setting, else the branch checked out in its main checkout. |
| `notes` | Short words for what is special here: `land: ticket`, `gate: off`, `check: none`, `adopted`, `adopt: never`, `not managed (land: off)`. |
| `error` | No worktree could be made in this repo, and why. The others are kept. |

With exactly one worktree the answer also carries `workspace` and the
`_workspace` sentence a single repo gets. With several it carries only
`workspaces`, and `_workspace` tells the worker to do each repo's part in that
repo's worktree and nowhere else, and that completing lands every repo or none.
Two repos sharing one `worktrees` folder under the same name get `<name>` and
`<name>-<repo>`. With `TANDEM_VCS_WORKTREES` set, each repo gets its own folder
inside it.

A ticket whose repos cannot be determined gets no worktree. `_workspace` says
to put a `Repo:` line on the ticket (the worker cannot edit an approved ticket,
so it tells the human or the planner). Its `task_complete` goes to the board as
without git, with "Nothing landed: ..." and the reason added to the result.
Nothing is landed by guessing.

`task_complete` lands every repo or none:

1. In every repo: the squashed commit is built and the decision gate runs on it.
   No branch moves.
2. Only if every gate passed: each repo's check runs (its `Check <repo>:` line,
   else `Check:`, as its settings allow), stopping at the first failure.
3. Only if every check passed: the branches move one after another. Branches
   not checked out anywhere move first.
4. Only after every repo landed is the ticket completed on the board, with one
   line per repo in the result:

```text
VRTeleop: Landed 2ef29c3be7 on tandem/teleop (1 file(s), +1 -0).
LARP: Landed 81c0d4e2aa on tandem/gripper-calibration (1 file(s), +1 -0). It is this ticket's own branch. ...
```

A refusal in any repo refuses the whole landing. The answer is
`completed: false` with `landing: { status, repo, repos }`: `status` is the
most serious refusal (an unusable rules file, then a deny, a conflict, a
blocked branch, a failed check, a question), `repo` names the repo it came
from, and `repos` holds that repo's landing (plus any repo that was put back).
`_landing` starts "Nothing landed in any repo: LARP stopped it." and says what
to do in which worktree. A question in any repo parks the whole ticket. Each
question is asked per repo, says which repo in its text ("TDM-5 "Gripper" in
LARP"), and records that repo's main checkout in its `repo` field, as the rule
fire log already does.

If a branch moves underneath between steps 1 and 3 (another landing, or the
owner), its move fails and the branches already moved are put back with the
same compare-and-swap rollback a board refusal uses. The answer is `blocked`,
names the repo, and each repo put back has `rolledBack: true`. Worktrees are
left as they are, so `task_complete` can simply be called again.

What "put back" can and cannot do:

- A branch not checked out anywhere is put back exactly, unless something else
  landed on top of it in the moment between (the compare-and-swap then fails).
- A branch checked out somewhere was moved by fast-forwarding that checkout. It
  is never put back, because that would mean resetting someone's checkout.
  That is why such branches move last: when only one repo's branch is checked
  out, a failure can never leave it moved. With two or more checked out, a
  failure in the last can leave an earlier one moved. The answer then says
  `rolledBack: false` and tells the worker to tell the human.
- If the board refuses the completion after every repo landed, every repo is
  put back the same way, with the same limits, and `landing.repos[].rolledBack`
  says which were.

A repo the ticket names that has no Tandem worktree for it (`land: off`, or a
claim that failed there) is skipped, and its result line says nothing landed
there. When no repo has one, the completion goes to the board unchanged.

## Repo settings

Each repo can have its own settings, set by the owner and kept outside the
repos in `repos.json` in the Tandem data dir (`TANDEM_DATA_DIR`, default
`~/.tandem`). The key is the repo's main checkout root with symlinks resolved.
Every setting is optional. A repo with none behaves as described above.

```json
{
  "repos": {
    "/Users/me/northstar/larp": {
      "base": "release-0.3.x",
      "worktrees": "/Users/me/northstar/worktrees",
      "name": "title",
      "land": "ticket",
      "check": "none"
    }
  }
}
```

| Setting | Values | Default |
|---|---|---|
| `base` | a branch: the line finished work builds on | the branch checked out in the main checkout |
| `worktrees` | a folder (`~` allowed, stored expanded) | `<repo>-tandem` beside the repo |
| `name` | `ticket` (`TDM-5`) or `title` (a slug of the ticket title) | `ticket` |
| `land` | `epic` (squash onto the epic's branch), `ticket` (one branch per ticket), `off` (leave git alone) | `epic` |
| `check` | `ticket` (the ticket's `Check:`), `none`, or a command that replaces it | `ticket` |
| `checkTimeout` | whole seconds | `TANDEM_VCS_CHECK_TIMEOUT_MS`, else 300 |
| `gate` | `on` or `off`: the decision gate in this repo | `on` |
| `adopt` | `ask` (adopt a worktree the worker passes or was started in) or `never` (always a fresh one) | `ask` |
| `agent` | a harness and an optional model, written like an `Agent:` line (`claude opus`, `codex`): what a worker runs on when its ticket has no `Agent:` line and the launch names no harness | none: `claude` on its default model |

Validation is strict. An unknown key or value is an error that names the repo
and the key. A missing file is no settings.

```bash
tdmcli repos show [REPO]                   # effective settings, defaults marked
tdmcli repos set larp base=release-0.3.x land=ticket
tdmcli repos set larp land=                # back to the default
tdmcli repos set larp agent="claude opus"  # workers on Opus unless a ticket says otherwise
```

`REPO` is a repo's folder name (any case) or a path. `set` shows the change and
asks before it saves. It refuses unless stdin is a terminal, and inside a Claude
Code session, like `tdmcli rule`. It checks that the base branch exists
(and lists the ones that do), that the worktrees folder is not inside the
repo, and that `agent` names a harness that exists here, a built-in or one in
`harnesses.json` (and lists the ones that do). The write re-validates the whole
file and replaces it atomically. A malformed file is never rewritten. The
pane's repos view (`v`) shows the same settings and changes them through the
same checks.

### What the settings do

Settings are read when a ticket is claimed and recorded for that ticket in the
repo's local git config (`tandem.<ticket>.settings`). The ticket lands under
them even if the owner changes them before it completes.

- `base`: resolved to a commit at claim. A new epic branch (or, with
  `land: ticket`, the ticket's branch) starts at its tip. The base branch is
  never checked out or moved. If it does not exist at claim, the claim still
  succeeds, with no worktree and a note saying why. Nothing is rebased later:
  when the base has moved on, the landing note says how many commits the
  landed branch is behind it.
- `worktrees` and `name`: the worktree is `<folder>/<slug of the title>` (or
  `<folder>/TDM-5`), on the private branch `tandem-wip/<same name>`. If that
  folder or branch already exists for any reason, it is never reused or
  touched: the ticket key is appended (`<slug>-tdm-5`). If that is taken too,
  the claim makes no worktree and says so.
- `land: ticket`: completing squashes the ticket into one commit on its own
  branch `tandem/<name>`, off the base, checked and gated like any landing. No
  epic branch is made. The worktree is removed and the branch kept, and the
  result shows the command to push it. Tandem never runs it. A reopened ticket
  lands a second commit on the same branch.
- `land: off`: claim and complete do nothing with git in this repo, as with
  `TANDEM_VCS=0`.
- `check: none` skips the check and the landing note says so; a command runs
  instead of the ticket's `Check:`. `checkTimeout` sets its limit.
- `gate: off` skips the decision gate in this repo. The claim lists no rules
  and the landing note says the gate was off.
- `agent` is not read at claim and is not recorded for the ticket: it is read
  by `agent_launch` (and so by the keeper) when it starts a worker, and a repo
  with only `agent` set claims as a repo with no settings. The order is the
  launch's own `harness` and `model`, then the ticket's `Agent:` line, then
  this setting, then `claude`. A launch's `model` alone keeps the setting's
  harness. See `docs/LAUNCH.md`.

After a landing Tandem removes only what it recorded making for the ticket:
its worktree (only if git still lists it at that path on the ticket's private
branch) and that private branch. Other worktrees, folders and branches in the
same folder are never touched. Without settings, removal is as before.

A malformed `repos.json` never fails a claim: the claim succeeds without a
worktree, and the answer says the file cannot be used. A ticket already
claimed lands under the settings recorded at its claim, so a landing never
reads the file.

A claim in a repo with no settings file costs no extra git calls; reading the
missing file is the only added step. With settings a claim makes about 5 more
git calls than without (the base lookup, reading and writing the ticket's
record, and the name checks).

## Cleanup and shared caches

**After a landing.** Once `task_complete` lands a ticket, Tandem removes the
worktree it made for that ticket with `git worktree remove` and deletes the
ticket's `tandem-wip/` branch. Only that ticket's: other tickets' worktrees in
the same folder are never touched, and `git worktree prune` is never run (it
also drops the entry of a worktree another claim is in the middle of making).
A ticket that did not land (a failed check, a refusal, a parked question)
keeps its worktree and branch. An adopted worktree is never removed.
`TANDEM_KEEP_WORKTREES=1` keeps landed ones too (`TANDEM_VCS_KEEP=1` is the
older name and still works).

**`tdmcli gc`.** Worktrees left from before, or kept, are listed by `tdmcli gc`:
each Tandem worktree (one on a `tandem-wip/` branch) whose ticket is `done`
on the board, or no longer on the board, with the disk it holds. After `y` it
removes each with `git worktree remove`, deletes its branch and Tandem's record
of it, and prints the disk reclaimed. A worktree with uncommitted changes is
kept and named. A ticket in any other state keeps its worktree, and so does a
worktree whose branch names no ticket. When the board cannot be read nothing
is listed or removed.

```bash
tdmcli gc --dry-run   # list only
tdmcli gc             # list, ask, remove
tdmcli gc -C ~/code/shop --code ABCD1234
```

It reads the board of the folder it runs in (or `--code`). A repo whose
tickets come from two boards has its tickets matched against that one board.
Only the owner at a terminal removes; elsewhere it lists and stops.

**Shared caches.** A worker started by `agent_launch` (or `tdmcli keep`) gets
one build cache shared by every worktree, under `~/.tandem/cache`
(`TANDEM_DATA_DIR/cache`), instead of one per worktree:

| Variable | Folder |
|---|---|
| `PNPM_STORE_DIR`, `npm_config_store_dir` | `cache/pnpm-store` |
| `GOCACHE` | `cache/go-build` |
| `GOMODCACHE` | `cache/go-mod` |
| `PIP_CACHE_DIR` | `cache/pip` |

Each is set only when the owner has not set it; for pnpm the two names count
as one. `CARGO_TARGET_DIR` is not shared: two worktrees building into one
target folder collide. pnpm links packages from its store by hard link, which
only works on the same disk, so with the store and the worktrees on different
disks pnpm copies instead. A worker started some other way (a subagent, a
session typed by hand) gets no cache variables from Tandem.

## Settings

| Variable | Default | Purpose |
|---|---|---|
| `TANDEM_VCS` | on | `0` (or `false`, `off`, `no`) turns the feature off. |
| `TANDEM_VCS_REPO` | the gateway's working directory | The repo to work in. |
| `TANDEM_VCS_WORKTREES` | `<repo>-tandem` beside the repo | Where worktrees go. |
| `TANDEM_VCS_CHECK` | none | Check for tickets with no `Check:` line. |
| `TANDEM_VCS_CHECK_TIMEOUT_MS` | `300000` | Check time limit. |
| `TANDEM_KEEP_WORKTREES` | off | `1` keeps the worktree and branch after landing. `TANDEM_VCS_KEEP=1` is the older name. |
| `TANDEM_ORDER_POLL_MS` | `2000` | How often `queue_wait` re-reads the queue while everything approved is held. |

## Try it

It is already on. Run an epic as usual from a repo. When it drains:

```bash
git log --oneline main..tandem/<epic-slug>   # one commit per ticket
git push -u origin tandem/<epic-slug>        # then open the PR
```

To turn it off, set `TANDEM_VCS=0` in the gateway's environment. Leftover
worktrees of finished tickets are listed and removed by `tdmcli gc`.

## Known limits

- **Landing is in the gateway.** Agents on other machines are not covered.
- **The board shows landing as text.** The sha, patch id and check result are
  returned to the agent and written into `result`. There is no structured field
  or UI for them yet.
- **An agent can ignore the worktree.** Work done in the main checkout does not
  land. The ticket then completes with "No code change landed" in its result,
  unless it has a check that fails on the landing branch as it is.
- **A reopened ticket lands a second commit** on top of its first one.
- **Test numbers are reported, not enforced.** Landing counts test lines and new
  test files and returns them. Nothing fails on them.
- **The worktree is gone after `task_complete`, and the answer does not say
  so.** A completed landing removes the worktree Tandem made for the ticket
  and deletes its private branch (`TANDEM_KEEP_WORKTREES=1` keeps both; an adopted
  worktree is never removed). The answer's `_landing` gives the commit and
  the branch and nothing about the folder. A command a worker runs there
  afterwards runs in a folder that no longer exists, and what happens then is
  its harness's. One worker's shell went back to the main checkout and ran its
  next commands there (reported by that worker; not reproduced).
