# Launching agents: `agent_launch`

The orchestrator the owner is talking to calls `agent_launch`. Tandem starts a
separate headless process in the harness the call names (an agent CLI such as
`claude` or `codex`). That process connects to the same board under the caller,
claims its own ticket and completes it.

A process starts in one of two ways: an agent calls the tool, or a keeper is
alive on the board. A keeper is a process with no model in it, started by an
agent (`agent_launch` with `keep`) or by the owner (`tdm keep`). On each tick
it makes the same launch for every ready ticket, for a ticket a dead worker
left `executing`, and for a ticket the server failed because its agent stopped
reporting (see "Keeping a run going"). Nothing else starts a process. Whoever starts one never claims or completes for it, and no `session`
handle is in anything the process is given.

Only the gateway changes (`apps/mcp-gateway/src/launch/` and
`apps/mcp-gateway/src/keep/`). The server, the schema and the board are
untouched. The tool is on the default surface
([TOOLS.md](TOOLS.md)). It is on by default on a local stdio gateway and off on
the HTTP gateway (see "Limits and switches").

Real `claude -p` workers have run on the built-in `claude` command line: on
2026-12-06, `apps/mcp-gateway/scripts/token-live.ts` (TDM-94) started one per
run with the prompt, MCP entry and `--allowedTools` an `agent_launch` worker
gets, on a throwaway server, board and repo. Three runs, all with
claude-sonnet-5-5, are rows in `apps/mcp-gateway/bench/live.tsv`. Each
completed its ticket; the last two landed it, the last one (TDM-107) with no
permission denial. Not run with a real agent yet: the `codex` built-in, a
child orchestrator (`epic`), and an `agent_launch` call made by a live
orchestrator. The tests use a fake harness (a small node script). The
built-in commands below were written against the `--help` output of claude
2.1.334 and codex-cli 0.172.0. See "Known limits".

## The two forms

One call starts one process. To start an agent, pass exactly one of `task` and
`epic`. A third form, `keep`, starts the board's keeper and no agent: its
parameters, its answer and its refusals are in "Keeping a run going".

| Param | Notes |
|---|---|
| `task` | For a worker: one ticket, by ref (`TDM-12`, `#12`, `12`) or uuid. It must be one `queue_next` lists as ready, or one left `executing` whose claim is past its lease (see "A relaunch"). |
| `epic` | For a child orchestrator: one approved epic, by id, by its whole title, or by a piece of a title only one epic has. Not together with `task`. |
| `harness` | The agent CLI to run it in: `claude`, `codex`, or a name the owner defined. A name, never a command. Left out: the ticket's `Agent:` line, else the repo's `agent` setting, else `claude`. |
| `model` | Optional model name for that harness. |
| `session` | The caller's handle, as on every tool. The caller must be registered (`canvas_connect` with a `role`). |

### A worker on one ticket

```json
{ "task": "TDM-12", "harness": "codex" }
```

```json
{
  "launched": true,
  "name": "tdm-12-codex-3f9a",
  "harness": "codex",
  "pid": 4242,
  "log": "/Users/you/.tandem/launches/MRH2JLK8/tdm-12-codex-3f9a.log",
  "ticketId": "TDM-12",
  "_next": "The worker runs on its own: it connects under you, claims TDM-12 and completes it itself. Do NOT claim or complete TDM-12 for it. board_status shows where the ticket stands, and the process's output is in `log`. If the ticket stays approved and unclaimed, the process ended early: read `log` before you launch it again."
}
```

`model` is in the answer when the launch has one. `chosenBy` is there only when
the ticket has an `Agent:` line. A task with no ticket id answers `taskId` in
place of `ticketId`. `folder` and `warning` are there only when the process
does not simply start in the launch folder (see "The folder it starts in").

What the orchestrator does next: nothing for this ticket. It does not claim it
and does not complete it. It launches or dispatches its other ready tickets,
then reads `board_status` to see where each process stands (see "Watching").

The worker's prompt is built from the ticket's `handoff`, the same block
`queue_next` attaches to a ready ticket, with the caller's agent id as
`parentAgentId`. It says first that the worker was launched and that no user is
in the session, then gives the handoff's steps in order and as written, then
four rules (keep the `session` handle, skip what a tool answer says to tell the
user, complete with status `failed` when it cannot finish, do this one ticket
only). Two steps differ from a handoff pasted into a subagent:

- The step for a lost claim says to stop and say who holds the claim. It does
  not send the worker to `queue_next` for another ticket.
- The shared-checkout step is always there, because the launcher cannot know
  the worker is alone in the folder.

### A relaunch: a ticket left `executing`

A ticket whose worker died stays `executing` under the dead worker's claim.
The server has no sweeper, so nothing returns it to the queue and `queue_next`
does not list it. What the server does is let another agent's `task_claim`
take the claim over once it has had no heartbeat for the lease
(`CLAIM_TTL_MINUTES`, 15 by default; a `task_progress` is a heartbeat). So
`agent_launch` with `task` also accepts an executing ticket, when both hold:

- its claim is past the lease, by the test `board_status` marks `staleClaim`
  with (15 whole minutes or more since the claim was taken or last had a
  heartbeat);
- no launched process for the ticket is alive (`already_launched` otherwise).

Who holds the quiet claim does not matter: a launched process that ended, or
a session nobody launched that went quiet.

```json
{ "task": "TDM-22", "harness": "claude" }
```

```json
{
  "launched": true,
  "name": "tdm-22-claude-9c41",
  "harness": "claude",
  "pid": 4388,
  "log": "/Users/you/.tandem/launches/MRH2JLK8/tdm-22-claude-9c41.log",
  "ticketId": "TDM-22",
  "takesOverFrom": "worker-left",
  "relaunchOf": "tdm-22-claude-e022",
  "_next": "This is a relaunch: the launched process tdm-22-claude-e022 ended and TDM-22 was left executing, under a claim held by \"worker-left\" that has had no heartbeat for about 20 minutes. The worker runs on its own: it connects under you, takes that claim over with its own task_claim, reads the ticket's progress notes and the files already changed, and completes TDM-22 itself. Do NOT claim or complete TDM-22 for it. board_status shows where the ticket stands, and the process's output is in `log`. The server decides the takeover, not this gateway. The lease is 15 minutes unless the server's owner set another (CLAIM_TTL_MINUTES), which this gateway cannot see. If the server refuses the claim (a longer lease, or a heartbeat in between), the worker stops without working and the ticket keeps its holder: read `log`, and launch it again only when board_status still marks it `staleClaim`."
}
```

- `takesOverFrom` is who holds the quiet claim. It is there only for a ticket
  that was executing.
- `relaunchOf` is the newest ended launched process for this ticket, when
  there is one. A ticket a never-launched session left has none, and its
  `_next` starts with the ticket and not with "This is a relaunch".
- A ready ticket's answer has neither key, also when a process for it ended
  before.

The worker's prompt is the same handoff with one paragraph before the steps:
the ticket is not in the ready queue, it is `executing` under a claim whose
holder (named, with the minutes of silence) has gone quiet, the worker's
`task_claim` takes that claim over, and it should read the ticket's progress
notes (`task_get` returns them) and the files already changed in its working
folder before it redoes anything. A ready ticket's prompt has no such
paragraph and is what it was.

Before the lease is up the answer is `not_ready`, and the reason gives the
minutes that remain:

```json
{
  "launched": false,
  "refusal": "not_ready",
  "reason": "TDM-22 is already executing, claimed by \"worker-left\". Its claim was taken or last had a heartbeat 9 minutes ago, so its lease has about 6 minutes left. The lease is 15 minutes unless the server's owner set another (CLAIM_TTL_MINUTES), which this gateway cannot see.",
  "_next": "Somebody may be working it, so do not launch it now. board_status shows who holds it and their last progress. The ticket stays executing whatever happens to its holder: nothing returns it to the queue. After about 6 minutes more with no heartbeat (task_progress), call agent_launch on it again: the worker it starts takes the claim over with its own task_claim. The owner can release the ticket sooner on the board."
}
```

The 15 minutes is the gateway's number, not the server's word. The gateway
cannot read `CLAIM_TTL_MINUTES`. On a server with a longer lease, or with
expiry turned off (`0`), the launch is accepted here and the server then
refuses the worker's `task_claim` (`claimed: false`). The worker stops, as
every launched worker's prompt says for a lost claim, and the ticket keeps its
holder. On a server with a shorter lease the answer here stays `not_ready`
until 15 minutes. The owner's release on the board works at any time. The
owner can give the gateway another number with `TANDEM_CLAIM_LEASE_MINUTES`
(see "Settings"). The examples in this file use 15.

### A child orchestrator on one epic

```json
{ "epic": "Cut the reel", "harness": "claude", "model": "sonnet" }
```

```json
{
  "launched": true,
  "name": "epic-cut-the-reel-claude-7b2e",
  "harness": "claude",
  "model": "sonnet",
  "pid": 4310,
  "log": "/Users/you/.tandem/launches/MRH2JLK8/epic-cut-the-reel-claude-7b2e.log",
  "epicId": "d18eac2d-738f-4136-9caf-d8ab4aab2ede",
  "epicTitle": "Cut the reel",
  "_next": "The child orchestrator runs on its own: it connects under you as a planner and dispatches the ready tickets of Epic \"Cut the reel\" itself, until the epic has nothing ready and nothing in flight. While it is alive, do NOT launch, claim or work tickets of this epic: agent_launch refuses them with `epic_already_launched`. board_status shows the epic's tickets move, and the process's output is in `log`. If the tickets stay approved and unclaimed, the process ended early: read `log` before you launch it again."
}
```

What the orchestrator does next: it leaves that epic's tickets alone while the
child is alive, and reads `board_status` to follow them.

The child's prompt names the board code, the epic's id and title and the
caller's agent id. It tells the child to connect as a `planner` under the
caller, read `queue_next` with that `epicId`, start one worker per ready ticket
(its harness's own subagents, or `agent_launch` with `task`), read the queue
again when workers end, and stop with a short report when the epic has nothing
ready and none of its workers is running. It is told never to claim, never to
complete a worker's ticket, not to propose work and not to wait with
`queue_wait`. No ticket is named in the prompt: the child reads its queue
itself.

### A refusal

A refusal is data, not an error. Nothing was started and nothing was written.
There are two exceptions. A `spawn_failed` for a command that could not be
started leaves an `exited` row with the reason, and a line in the log. A
`keep_failed`, and an `already_kept` answered because two keepers were started
at the same moment, come after a keeper process was started and ended: its
lines are in `keep.log`.

```json
{
  "launched": false,
  "refusal": "at_limit",
  "reason": "3 launched processes are alive on this board and the limit is 3.",
  "_next": "Wait for a launched worker to finish its ticket (board_status shows them move), then call agent_launch again. The limit is the owner's (`maxProcesses` in harnesses.json): do not work around it."
}
```

Every code is in "Refusals". Anything else that goes wrong (the API is down,
the token expired) throws, as in every other tool.

### The folder it starts in

The gateway runs in whatever folder its agent session started in: the launch
folder. A session started in repo X can launch a ticket of a board that
belongs to repo Y, and a worker started in X would make Y's worktrees beside
X. So before it starts anything, the launch finds the board's own repo.

A folder is wired to a board when its `.mcp.json` names the board's code as
`mcpServers.tandem.env.TANDEM_CANVAS_CODE`, the entry `tdmcli init` writes.
The code is compared without case. The folders looked at, in this order:

1. The launch folder: the nearest `.mcp.json` with a canvas code at or above
   the folder the gateway runs in, or at or above its repo's main checkout.
   When it names the board, nothing changes: the process starts in the root
   of the launch folder, and the answer has no `folder` and no `warning`.
2. The other folders `folders.json` (in the Tandem data dir) records this
   board as used from, each by its own `.mcp.json` only. A folder that is
   gone, has no `.mcp.json`, or has one that is not JSON is not wired.

| Wired | Where it starts | What the answer adds |
|---|---|---|
| The launch folder | The launch folder, as before. | Nothing. |
| Exactly one other folder | That folder. | `folder`, its path, and one line first in `_next`: "The process starts in `<folder>`, the board's repo (its .mcp.json names `<CODE>`), not in `<launch folder>`, where this session runs." |
| None | The launch folder, as before. | `warning`: the board is not wired to this folder, and `tdmcli init --code <CODE>` in the board's repo wires it. |
| Several other folders | The launch folder, as before. | `warning`: the board is not wired to this folder, naming up to four of the folders that are. |

A process started in another folder gets that folder as `TANDEM_VCS_REPO`, so
its claims, and a child orchestrator's own launches, stay there. The owner's
model rules scoped to repos are read for the folder the process starts in.

The keeper is started by the same choice: `agent_launch` with `keep` starts it
in the board's folder and answers `folder` or `warning` the same way, with
"The keeper starts in ..." first in `_next`. `tdm keep` run by hand starts
each worker through the same code, so its workers start in the board's folder
whichever folder the command runs in. It prints one `folder:` or `warning:`
line the first time a start answers with one.

## Who decides what

- **The orchestrator** decides whether to launch and what: which ticket or
  epic, and whether to use `agent_launch` or its harness's own subagents.
- **The ticket's `Agent:` line and the call's arguments** decide the harness
  and the model, and for a ticket with no line, **the repo's `agent`
  setting** (see "The repo's `agent` setting" below).
- **The owner and the gateway** decide the limits: the owner in
  `harnesses.json` and the gateway's environment, the gateway by enforcing
  them. An agent cannot change either from a tool call.
- **A keeper** decides none of this. It starts a worker for every ready ticket
  in its scope, with `task` and nothing else: the harness is the ticket's
  `Agent:` line, else the repo's `agent` setting, else `claude`, and the model
  is the line's or the setting's, or none.

### The `Agent:` line

A ticket body can carry one line that names the harness the planner wants,
like `Check:` and `After:`:

```text
Agent: codex
Agent: claude sonnet
```

A harness name, then an optional model, and nothing else. How a body is read
(`apps/mcp-gateway/src/launch/agent-line.ts`):

- Line by line. The word `agent` in any case at the start of the line, after
  any indentation, quote, list or emphasis marks, then a colon. `- Agent: codex`,
  `**Agent:** codex`, `> agent: codex` and `_Agent: codex_` are all the line.
- A line that starts with a backtick is not the line. Lines inside a fenced
  block are not read.
- The first such line is the ticket's line, valid or not. Later ones are
  counted and never read. A line with nothing after the colon is not the line.
- Backticks and `*` are dropped from the value. What is left is split at
  spaces: one word is the harness, two are the harness and the model, more is
  invalid. Nothing else is trimmed, so `Agent: codex.` names the harness
  `codex.`.
- The harness is lower-cased and must be letters, digits, `.`, `_` and `-`,
  starting with a letter or a digit. The model is kept as written.
- `Agent: human` is reserved. It is not a harness, and a ticket that says it is
  never launched (`human_ticket`), whatever the call names. A human's ticket is
  marked with assignee `human`, not with this line.

The line names a harness. It cannot define one: the name is looked up among
the built-ins and the owner's `harnesses.json`.

### Precedence

For the `task` form, in this order:

1. The call's `harness`, with the call's `model` or none. The ticket's line is
   then not used at all. Its model is dropped too, because it was written for
   the line's own harness.
2. The ticket's `Agent:` line, with the call's `model` in place of the line's
   when the call has one.
3. The repo's `agent` setting, with the call's `model` in place of the
   setting's when the call has one.
4. `claude`, with the call's `model` or none.

The answer's `chosenBy` says who picked, and is there only for a ticket that
has a line, or whose repo's setting was used:

| `chosenBy` | Meaning |
|---|---|
| `ticket` | The line picked the harness and the model. |
| `argument` | The call's `harness` did. The line was not used. |
| `ticket+argument` | The line picked the harness, the call's `model` the model. |
| `repo` | The repo's `agent` setting picked the harness and the model. |
| `repo+argument` | The setting picked the harness, the call's `model` the model. |

### The repo's `agent` setting

Without an owner `harnesses.json`, the only way to run every worker of a repo
on one model was an `Agent:` line on every ticket. The repo setting `agent`
(`repos.json`, see `docs/VCS.md` "Repo settings") is that line for the whole
repo:

```bash
tdmcli repos set larp agent="claude opus"
tdmcli repos set larp agent=codex
tdmcli repos set larp agent=              # back to none: claude
```

It is written like the line: a harness, then an optional model. `repos set`
and the pane's repos view (`v`, the `agent` row) refuse a harness that is
neither a built-in nor in `harnesses.json`, and name the ones that exist. A
harness removed from `harnesses.json` later is refused at launch instead, as
`unknown_harness`, with a `reason` that names the repo's setting as where the
name came from.

It is read only when the call names no `harness` and the ticket has no
`Agent:` line (a line in a fenced block is no line). The repo is the one the
worker's own gateway claims in: the repo the process starts in, or in a
folder of several repos, the first of the ticket's repos (its `Repo:` line or
paths) that has the setting. A `repos.json` that cannot be read stops no
launch: the setting is then not used, and the worker's claim says what is
wrong with the file. No git is read for it unless some repo has the setting.

A line that is not a harness name and an optional model refuses the launch
(`bad_agent_line`) only when it would be used, which is when the call names no
`harness`. A model on the line that is not a model name refuses (`bad_model`)
when the call names neither `harness` nor `model`.

The `epic` form reads no line: an `Agent:` line belongs to a ticket. The child
orchestrator runs in the call's `harness`, else `claude`. When the child then
launches a ticket with `agent_launch` and no `harness`, that ticket's line is
read as above.

A model name starts with a letter or a digit and holds letters, digits and
`.`, `_`, `:`, `/`, `@`, `[`, `]`, `-`. No spaces and no leading `-`, so a
name read from a ticket can never be taken for a flag.

### At proposal: `agentWarnings`

`task_propose` and `epic_propose` read the `Agent:` line of each ticket they
write. For a line `agent_launch` would refuse, the answer gains `agentWarnings`
(a list of strings, one per problem, each naming the ticket) and
`_agentWarnings` (what to do). Nothing is refused: the ticket is written as
proposed. The cases:

- the line is not a harness name and an optional model;
- no harness here has that name (the warning lists the ones that exist);
- the model is not a model name;
- the line says `human`;
- the ticket has more than one `Agent:` line (only the first is read).

A proposal with no problem line gets neither key.

### On queue rows: `agent`

A row of `queue_next` or `queue_wait` carries `agent: { harness, model? }` when
its ticket has an `Agent:` line that could be launched as written. It shows
what `agent_launch` will pick when the call names no `harness`. The row shows
the name as the ticket says it: whether a harness of that name exists is
`agent_launch`'s answer. A ticket with no line, or with a line `agent_launch`
would refuse as written, has no `agent` key. The line is on the row, not in
the `handoff`.

Where launching is off (`TANDEM_LAUNCH=0`, the HTTP gateway), there is no
`agent` on any row and no `agentWarnings` on any proposal.

### On queue rows: `launched`

Between a launch and the worker's claim the ticket is still approved, so
`queue_next` and `queue_wait` still list it. Such a row carries
`launched: "<the process's name>"` while a launched process for that ticket is
alive: a worker is about to claim it, so do not dispatch it, launch it or
claim it. The rest of the row is what it was, the `handoff` included. The key
goes when the process ends.

A board with no `state.json` costs one `stat` and no read, and no row has the
key. An empty queue does not cost the `stat`. The key does not depend on
`TANDEM_LAUNCH`: with launching turned off, a process that is still alive is
still named, as in `board_status`.

## Harnesses

A harness is a name and an argv template. The process is started from an argv
array, never through a shell, so the prompt is one argument however many
quotes, `$` or newlines it holds.

Harness definitions come from two places only: the built-ins in
`apps/mcp-gateway/src/launch/harness.ts`, and the owner's file
`harnesses.json` in the Tandem data dir. Tandem reads a command from nowhere
else. A ticket, a file in the repo, the board and a tool argument can name a
harness. None of them can supply a command.

### The built-ins

`claude`:

```text
claude -p <prompt> --permission-mode acceptEdits [--model <model>] [--add-dir <worktrees>] --allowedTools mcp__tandem <worker tools> <tools> --mcp-config <mcp_json>
```

`<worker tools>` is the list `CLAUDE_WORKER_TOOLS` in `harness.ts`, each one
argument:

```text
Read Edit Write
Bash(git add:*) Bash(git commit:*) Bash(git status:*) Bash(git diff:*) Bash(git log:*)
Bash(pnpm install:*) Bash(pnpm run:*) Bash(pnpm test:*) Bash(pnpm build:*)
Bash(npm install:*) Bash(npm ci:*) Bash(npm run:*) Bash(npm test:*)
Bash(go build:*) Bash(go test:*)
Bash(pytest:*) Bash(python -m pytest:*) Bash(python3 -m pytest:*) Bash(uv run pytest:*) Bash(uv sync:*)
Bash(cargo build:*) Bash(cargo test:*) Bash(cargo check:*)
Bash(ls:*) Bash(cat:*) Bash(grep:*)
```

`<worktrees>` and `<tools>` are what `agent_launch` finds for the launch
(`launch/workdirs.ts`, TDM-115):

- `<worktrees>` is the folder the repo's ticket worktrees are made in: the
  repo's `worktrees` setting, else `TANDEM_VCS_WORKTREES`, else
  `<repo>-tandem` beside the repo, as a claim picks it. The process starts in
  the main checkout, and claude lets an agent use only the folder it starts
  in and the folders `--add-dir` names. Without the flag, every command and
  edit in the worktree waits on an approval nobody gives. It is made before
  the start if it is not there yet, and it is left out when the launch folder
  already holds it, with `TANDEM_VCS=0`, and with `land: off`. It is the
  whole folder, because the claim names the ticket's own worktree only after
  the start: a worker may also edit another ticket's worktree in it without
  a prompt. Its claim answer says which one is its own.
- `<tools>` is the repo's own Python environments, by full path: for each
  `.venv` or `venv` with a `pyvenv.cfg`, in the repo or in a folder directly
  in it (at most 4), `Bash(<bin>/python:*)`, `Bash(<bin>/python3:*)` and
  `Bash(<bin>/pytest:*)`. Git does not track an environment, so the ticket's
  worktree has none. A worker's prompt ends with a paragraph naming each one,
  so it runs `<bin>/python -m pytest` from its worktree. A path with a space
  or a quote is left out, since a rule could not name it.

`codex`:

```text
codex exec [-m <model>] [--add-dir <worktrees>] -c mcp_servers.tandem.command=<mcp_command> -c mcp_servers.tandem.args=<mcp_args> [-c mcp_servers.tandem.env=<mcp_env>] <prompt>
```

A part in square brackets is passed only when it has a value: the model flag
when the launch has a model, `--add-dir` when there is a worktrees folder
outside the launch folder, and the `env` flag when there is an environment
to pass. In a launch there always is one, because the depth is always set.

- `claude`: `--permission-mode acceptEdits` accepts file edits.
  `--allowedTools` lists what the agent may do without a permission prompt,
  which nobody could answer in a headless run: the Tandem tools
  (`mcp__tandem`), the worker tools above and `<tools>`.
  `--mcp-config` gives it the Tandem MCP server as JSON. The prompt stands
  before the two flags that take a list of values.
- `codex`: each `-c key=value` sets one config value, read as TOML. The three
  of them write the `[mcp_servers.tandem]` table for this run only. The prompt
  is last.

### What the built-ins do not pass

- No built-in passes a flag that starts with `--dangerously`
  (`--dangerously-skip-permissions`,
  `--dangerously-bypass-approvals-and-sandbox`). A test holds this.
- A headless Claude worker may run only the commands the worker tools allow,
  plus any the owner's Claude settings already allow. Those are what a ticket
  needs in its own worktree: read and edit files; `git add`, `commit`,
  `status`, `diff` and `log`; build and test with pnpm, npm, go, pytest, uv
  or cargo, and the repo's own Python environments; and `ls`, `cat` and
  `grep`. Each `Bash(<prefix>:*)` allows a command that starts with
  that prefix, and claude checks each part of a compound command (`a && b`)
  on its own.
- Everything else is refused: `git push`, `fetch`, `pull`, `reset`,
  `checkout` and every other git command, `curl`, `wget`, `npx`,
  `npm publish`, `pnpm exec` (it runs any command on the PATH), `rm`, and a
  bare `python`, `python3` or `node` from the PATH (each runs any code given
  on the line; the repo's own environments are the exception). The package
  runners, `go`, `uv` and `cargo` are the only network access, to fetch
  dependencies. A ticket whose work needs another command needs it allowed in
  the owner's settings: the process starts in the main checkout, so claude
  reads that checkout's `.claude/settings.json` and
  `.claude/settings.local.json`, and an allow rule there applies to every
  worker of the repo. An owner's `claude` entry in `harnesses.json` is the
  other way.
- The Codex built-in passes no sandbox flag, so the owner's own codex config
  decides what the agent may write. With a config that does not allow writes,
  a Codex worker cannot write files.
- An owner who wants other flags writes a harness of his own in
  `harnesses.json`. An entry named `claude` or `codex` replaces the built-in.

The `claude` built-in has run with a real agent (2026-12-06, the runs in
`bench/live.tsv`); the `codex` built-in has not. Three things their `--help`
output does not show:

- that `mcp__tandem` allows every tool of the server. In the real runs it
  allowed every Tandem tool the worker called (connect, claim, complete),
  with no permission denial; tools a worker did not call are unproven.
- that claude prefers this `tandem` entry to one of the same name in the
  project's own MCP config. Unproven: the real runs passed
  `--strict-mcp-config`, so no other entry was there.
- that codex accepts an inline table for `env`. Unproven: codex has not run.

Each CLI's headless flags change between releases, so recheck the templates
against `claude --help` and `codex exec --help` when a launch stops working.

### The child's Tandem MCP server

A launched agent needs no setup of its own. The built-in templates give it a
Tandem MCP server on the command line that runs the same node binary and the
same script as the launcher's gateway. Its environment holds:

- `API_URL`, `PUBLIC_URL`, `TANDEM_DATA_DIR` and `TANDEM_VCS`, each when the
  launcher has it set. `TANDEM_DATA_DIR` is passed as an absolute path.
- `TANDEM_LAUNCH_DEPTH`, `TANDEM_PARENT_AGENT_ID` and, for a child
  orchestrator, `TANDEM_LAUNCH_EPIC` (see "Settings").

`TANDEM_TOKEN` is not written there. It is a secret, and the MCP entry is on
the child's command line, which other users of the machine can read. The
process itself inherits the gateway's whole environment, `TANDEM_TOKEN`
included, with the values above on top.

### `harnesses.json`

`~/.tandem/harnesses.json` (or `harnesses.json` in `TANDEM_DATA_DIR`). Every
key is optional. Only the owner writes it. The gateway reads it and never
writes it.

```json
{
  "maxProcesses": 3,
  "harnesses": {
    "opencode": {
      "command": "opencode",
      "args": ["run", ["--model", "{model}"], "{prompt}"]
    }
  }
}
```

That adds a third harness, `opencode`, beside the two built-ins. The flags in
it are an example of the shape, not a checked opencode command: check them
against your CLI's own help. To raise the limit and change nothing else:

```json
{ "maxProcesses": 5 }
```

| Key | Meaning |
|---|---|
| `maxProcesses` | How many launched processes may be alive on one board at a time. A whole number of 1 or more. Default 3. |
| `room` | How much of the machine a new process must leave: `{ "minFreeMb": 2048, "maxLoadPerCore": 2.0 }`. Either key may be left out for its default. See "Room on the machine" below. |
| `limits` | What one launched worker may use, for every harness: `{ "memoryMb": 4096, "wallMinutes": 90 }`, either key optional. See "Per-worker limits". |
| `harnesses` | An object: harness name to `{ command, args, limits }`. |
| `command` | The program to start. Required, except in an entry named like a built-in that only sets `limits`. |
| `args` | A list. An entry is a string (one argument) or a list of strings (a segment: several arguments that belong together). It must use `{prompt}` somewhere. |
| `limits` (in an entry) | This harness's own limits. A key here wins over the top-level `limits`. |

Names are letters, digits, `.`, `_` and `-`, starting with a letter or a
digit, and are stored in lower case. A harness named like a built-in replaces
it.

Placeholders, replaced wherever they stand in a string:

| Placeholder | Value |
|---|---|
| `{prompt}` | The text the agent is given. |
| `{model}` | The model, when the launch names one. |
| `{cwd}` | The folder the process starts in. |
| `{mcp_json}` | The Tandem MCP server as JSON: `{"mcpServers":{"tandem":{...}}}`. |
| `{mcp_command}` | That server's command, as a TOML string. |
| `{mcp_args}` | That server's arguments, as a TOML array of strings. |
| `{mcp_env}` | That server's environment, as a TOML inline table. |
| `{worktrees}` | The folder the repo's ticket worktrees are made in, when it is outside the launch folder. |
| `{tools}` | A list: the launch's own allow rules (the repo's Python environments). |

- A segment is left out whole when a placeholder in it has no value. That is
  how `["--model", "{model}"]` disappears when no model was named. Outside a
  segment, a placeholder with no value becomes empty text.
- `{tools}` standing as a whole argument becomes one argument per rule, or
  none. Inside a longer string it becomes the rules joined by `,`. A rule
  always starts with a letter and holds no comma, so it is never read as a
  flag.
- Any other text in braces is left as it is. Replaced text is never read
  again, so a prompt that contains `{model}` stays as written.
- A harness with no MCP placeholder (like the `opencode` example) gives the
  agent no Tandem server. That CLI must already have one set up. The launch
  depth then reaches that server only if the CLI passes its own environment
  on to the MCP servers it starts.

When the file is wrong:

- A missing file is the built-ins and the default limit.
- A file that cannot be read, is not JSON or is not an object is not used.
  The built-ins still work.
- One bad entry is left out and the others are used. A `maxProcesses` that is
  not a whole number of 1 or more is ignored and the limit is 3. A
  `room.minFreeMb` that is not a number of 0 or more, or a
  `room.maxLoadPerCore` that is not a number above 0, is ignored and its
  default is used.
- What was not used is said in one line, and that line appears in one place:
  the `reason` of an `unknown_harness` refusal. Nothing else reports it.

## Limits and switches

The gateway enforces these. They count every gateway on the machine that uses
the same data dir, because a child orchestrator's gateway writes the same
`state.json`.

| Limit | Rule | Refusal |
|---|---|---|
| Live processes per board | At most `maxProcesses` (default 3). A process being started counts. | `at_limit` |
| Room on the machine | Free memory after the process's expected size stays at or above `room.minFreeMb`, and the 1-minute load per core is at or under `room.maxLoadPerCore`. See "Room on the machine". | `no_room` |
| One live process per ticket | A ticket with a live launched process is not launched again. | `already_launched` |
| One live orchestrator per epic | An epic with a live child orchestrator is not launched again. | `epic_already_launched` |
| One dispatcher per epic | While a child orchestrator is alive on an epic, only its own gateway launches that epic's tickets. Its launcher and every other gateway are refused. | `epic_already_launched` |
| A child orchestrator's own epic only | A child orchestrator launches tickets of the epic it was launched for. A ticket of another epic, and a ticket in no epic, are refused. | `outside_epic` |
| Depth | See below. | `too_deep` |

Depth is the launching process's own depth, read from `TANDEM_LAUNCH_DEPTH` in
its gateway's environment:

| Depth | Who | May launch |
|---|---|---|
| 0 | The main orchestrator (the variable is not set). A keeper also runs at depth 0. | Both forms, and `keep`. A keeper itself starts workers only. |
| 1 | A child orchestrator. | Workers only (`task`), for its own epic's tickets. |
| 2 | Every launched worker. | Nothing. |

A worker is started at depth 2 whoever launches it. A child orchestrator is
started at its launcher's depth plus 1.

A keeper's starts go through the same checks as a call's. The keeper itself is
not a launched process: it has no row in `state.json` and takes no place under
`maxProcesses`. A board has one live keeper at most (`already_kept`).
`agent_launch` with `keep` is refused at depth 1 and 2 (`too_deep`): a keeper
runs at depth 0, so a launched process that started one would get around its
own depth. The command `tdmcli keep` exits 3 at depth 2, where it could
start no worker. At depth 1 the command is not refused.

These limits stop runaway launching by mistake. They are not a security
boundary: an agent with a shell can already start any program.

### Room on the machine

`maxProcesses` is a count. A machine with 8 GB free and a machine with 1 GB
free both get three workers from it. So a process is also started only while
the machine has room for it, by two numbers:

- **Free memory after the process.** Free memory now, less the process's
  expected size, must stay at or above `room.minFreeMb` (default 2048). The
  keeper also takes off the expected sizes of the starts it already planned
  on the same tick, because a process that has just started does not use its
  memory yet.
- **Load.** The 1-minute load average divided by the cores
  (`os.loadavg()[0] / os.availableParallelism()`) must be at or under
  `room.maxLoadPerCore` (default 2.0). A build or a test suite running
  beside the workers can push the load past 1.0 per core for long stretches
  while the machine still has room, so the default allows twice the cores.

The expected size of a process is, in order:

1. the median peak memory of that harness's finished workers in
   `usage.jsonl` (`tdmcli usage` prints them), counting only workers that were
   sampled at least once;
2. else the harness's `memoryMb` limit (see "Per-worker limits"), its own
   or the top-level one;
3. else 1500 MB.

How free memory is read:

- **macOS:** from `vm_stat`, as free + inactive + speculative pages.
  `os.freemem()` on macOS is only the pages nobody uses at all. On a machine
  that has run for a while that is a small part of what a new process can
  have, because the file cache and inactive pages are left out: on a 24 GB
  Mac it can read under 1 GB while about 7 GB can be had. Inactive pages
  include some memory that would have to be compressed or swapped to be
  given out, so the `vm_stat` number is an upper estimate. When `vm_stat`
  cannot be run or read, `os.freemem()` is used.
- **Linux:** `os.freemem()`, which Node reads from `MemAvailable` in
  `/proc/meminfo`: what the kernel can give out without swapping, the page
  cache included.

agent_launch refuses a start that does not fit with `no_room`, and the answer
carries the numbers it was made with:

```json
{
  "launched": false,
  "refusal": "no_room",
  "reason": "The machine has no room for one more claude process: 1.1 GB free, needs 1.5 GB and keeps 2.0 GB free.",
  "_next": "Wait for a launched worker to finish, or for the machine to free up, then call agent_launch again. The room is the owner's (`room` in harnesses.json): do not work around it.",
  "room": { "freeMb": 1126, "needMb": 1536, "plannedMb": 0, "minFreeMb": 2048, "loadPerCore": 0.42, "maxLoadPerCore": 2, "short": "memory" }
}
```

`short` is `memory` or `load`; memory is checked first. The keeper leaves a
ticket that does not fit alone as `no_room_machine` and prints one line while
the machine has no room, again only when the waiting tickets or what is short
change:

```
2026-12-06T22:10:00Z waiting for room: 1.1 GB free, needs 1.5 GB and keeps 2.0 GB free. Waiting: TDM-12, TDM-13.
```

`TANDEM_ROOM=0` in the gateway's environment turns the room check off, for
agent_launch and for the keeper: only `maxProcesses` limits the starts then.
The gateway's own tests set it.

### Per-worker limits: memory and wall time

What one worker may use, set by the owner in `harnesses.json`:

```json
{
  "limits": { "memoryMb": 4096, "wallMinutes": 90 },
  "harnesses": { "claude": { "limits": { "memoryMb": 6144 } } }
}
```

| Key | Limit |
|---|---|
| `memoryMb` | Resident memory of the worker's whole process tree (the agent, its tool calls, its MCP servers, its builds), in MB. A number above 0. |
| `wallMinutes` | Time since the worker started, in minutes. A number above 0; a fraction is allowed. |

The top-level `limits` holds for every harness. An entry's own `limits` wins
key by key, so above a `claude` worker may use 6 GB and every other worker
4 GB, and every worker 90 minutes. The entry `"claude": { "limits": … }` has
no `command`: an entry named like a built-in that only sets `limits` keeps the
built-in's command. A key that is not one of the two, or a value that is not
a number above 0, leaves that `limits` out (the entry, for an entry's own) and
is named in the file's problem line. No key, no limit: that is the default.

Limits apply to workers on a ticket only, started by `agent_launch` or by a
keeper. A child orchestrator and a keeper have none.

Who enforces them: the sampler of the process that started the worker (the
agent's gateway for `agent_launch`, the keeper for a kept run;
`apps/mcp-gateway/src/launch/usage.ts`, which also writes `usage.jsonl` that
`tdmcli usage` prints). It reads the tree once every 5 seconds. Past a limit
it:

1. sends SIGTERM to the worker's process group, so what the agent started
   ends with it, and SIGKILL to the group 10 seconds later if any of it is
   still there;
2. appends the reason to the launch's log and marks its row `stopping`, with
   `overLimit` (`over_memory` or `over_wall_time`) and `limitLine`;
3. posts one progress line to the ticket, naming the limit and the reading:
   `stopped: memory 4.2 GB over the 4 GB limit`, or
   `stopped: wall time 1h31m over the 1h30m limit`;
4. writes the worker's line in `usage.jsonl` with `exit: "over_memory"` or
   `"over_wall_time"` and `stoppedOver` (`limit`, `max`, `reading`, `unit`).
   `exitCode` or `signal` still say how the process then ended.

Plainly, what that is and is not:

- On macOS there are no cgroups. The sampler is the only enforcement, and a
  limit is checked every 5 seconds, not at the instant it is crossed. A tree
  that grows fast can be well past its memory limit by the next sample.
- On Linux with cgroup v2, when this user can make a cgroup under the one the
  gateway runs in and the memory controller is delegated there, the worker
  is also put in a cgroup `tandem-<launch name>` with `memory.max` at the
  limit. The kernel then ends it at the limit, and its line still says
  `over_memory`. Anything the worker started in the moment before it was
  moved stays outside that cgroup; the sampler still counts and stops it.
  When the cgroup cannot be made, nothing is said and the sampler alone
  enforces, as on macOS.
- The limit holds only while the process that started the worker is running.
  A worker whose launcher ended is not sampled, and not stopped.
- The progress line is posted under the name that holds the ticket's claim,
  because the server takes progress from the holder only. Like every progress
  line it renews the claim, so a keeper starts the ticket again one lease
  after the stop. A worker stopped before it claimed leaves no line on the
  ticket; its log, its row and `usage.jsonl` still say why.
- A keeper counts a stopped worker as a start toward `maxStarts`, always (see
  "The starts limit"), and starts the ticket again like any dead worker's
  while starts are left.

### Turning it off

`TANDEM_LAUNCH=0` (or `false`, `off`, `no`) in the gateway's environment turns
launching off. For Claude Code:

```bash
claude mcp add --scope user tandem -e TANDEM_LAUNCH=0 -- npx -y tdmcli
```

With it off:

- `agent_launch` is not advertised. It is still routed, and a call answers
  `launch_off`.
- Queue rows carry no `agent`, and proposals no `agentWarnings`. A row still
  carries `launched` while a process for its ticket is alive.
- `board_status` still shows the `launched` block, and the `kept` block.
  Turning launching off does not end a process that is already running.
- `tdmcli keep` started with it off starts nothing and exits 3.
- A keeper that is already running is not ended either, and it goes on
  starting workers. It reads `TANDEM_LAUNCH` from its own environment, which
  is the one it was started with.

### The HTTP gateway

On the HTTP gateway (`apps/mcp-gateway/src/http.ts`) launching is off unless
the host's owner sets `TANDEM_LAUNCH=1` in its environment. A launch starts a
process on the machine the gateway runs on. For the stdio gateway that is the
caller's own machine. The HTTP gateway serves clients from other machines, so
launching there is the host owner's decision. When `TANDEM_LAUNCH` is not set,
the HTTP gateway gives it the value `http` at start, which reads as off.

With `TANDEM_LAUNCH=1` there, `task` and `epic` work and `keep` does not. The
HTTP gateway's command has no `keep` subcommand, so it cannot start a keeper,
and the call answers `keep_unavailable` before the board is read. A keeper for
such a board is started with `tdm keep` on the machine that runs the agents.

### Settings

Every environment value the feature reads or sets.

| Variable | Who sets it | What it does |
|---|---|---|
| `TANDEM_LAUNCH` | The owner, in the gateway's environment. The HTTP gateway sets it to `http` when it is not set. | `0`, `false`, `off` or `no` turns launching off. `http` reads as off. Anything else, or not set, is on. |
| `TANDEM_LAUNCH_DEPTH` | The launching gateway, for the process it starts. | The process's depth: `2` for a worker, the launcher's depth plus 1 for a child orchestrator. The child's gateway reads it for the depth limit. Not set means 0. |
| `TANDEM_LAUNCH_EPIC` | The launching gateway, for a child orchestrator only. | The epic's id. The child's gateway reads it: it alone may launch that epic's tickets while it is alive, and it launches no ticket outside that epic (`outside_epic`). It is removed from a worker's environment. |
| `TANDEM_PARENT_AGENT_ID` | The launching gateway. | The agent id of the launcher. Nothing in the gateway reads it: the prompt carries the same id as `parentAgentId`. It is removed when the launcher has no agent id. |
| `TANDEM_CLAIM_LEASE_MINUTES` | The owner, in the gateway's environment. | The claim lease the gateway assumes: a whole number of minutes, 1 or more. Not set, or anything else: 15. Read once, when the gateway starts. It changes what this gateway calls a stale claim (`staleClaim`, `stalled`, a relaunch, a keeper's restart) and nothing on the server. It is not written into a child's MCP entry. |
| `TANDEM_DATA_DIR` | The owner. | Where `harnesses.json` and `launches/` are. Default `~/.tandem`. Passed on to the child. |
| `TANDEM_VCS_REPO` | The owner. | The launch folder, when set. Otherwise the gateway's working directory. The process starts in that folder's root (see "Where state lives"), or in the board's own folder when another one is wired to the board (see "The folder it starts in"). |
| `API_URL`, `PUBLIC_URL`, `TANDEM_VCS` | The owner. | Copied into the child's Tandem MCP entry when set, so the child's gateway talks to the same server with the same settings. |
| `TANDEM_TOKEN` | The owner. | Never copied into the MCP entry. The child process inherits it with the rest of the gateway's environment. |

The three launch values are written in two places: the child's Tandem MCP
entry and the process's own environment. The MCP entry is the one that counts,
because the gateway that enforces the limits is the one the agent CLI starts.

A keeper that `agent_launch` starts gets the gateway's whole environment,
without `TANDEM_LAUNCH_DEPTH`, `TANDEM_LAUNCH_EPIC` and
`TANDEM_PARENT_AGENT_ID`. One the owner starts has his shell's. From it the
keeper reads `API_URL` (not set: the local server), `PUBLIC_URL`,
`TANDEM_TOKEN`, `REQUEST_TIMEOUT_MS`, `TANDEM_DATA_DIR`, `TANDEM_LAUNCH` and
`TANDEM_CLAIM_LEASE_MINUTES`, and it starts its workers from it as a gateway
does.

## Keeping a run going

Without a keeper, a run needs an orchestrator session alive: something has to
call `agent_launch` for each ticket that becomes ready, and again for a ticket
a dead worker left `executing`. A keeper makes both calls for one board, with
no agent session alive. It also starts again a ticket the server failed
because its agent stopped reporting. No tool an agent has does that: a failed
ticket goes back to the queue through the keeper or through the owner.

A keeper is the process `tdmcli keep` (`tdm keep` is the same command). It
has no model in it. It connects to the board, registers as a planner named
`keeper-<4 characters>`, and on each tick calls the code an `agent_launch`
call with `task` runs (`agentLaunch` in `apps/mcp-gateway/src/launch/tool.ts`).
No launch rule is written a second time for it. `maxProcesses`, the depth, the
one-process-per-ticket rule, the `Agent:` line and every refusal under
"Refusals" apply to its starts unchanged. Its code is `apps/mcp-gateway/src/keep/`.

### The two ways it starts

**The owner runs the command**, in the folder the board is used from:

```bash
tdm keep                              # this folder's board
tdm keep --code ABCD1234              # that board
tdm keep --epic "Refunds" --for 8h    # one epic's tickets, for 8 hours at most
```

It runs in the foreground and prints one line for each thing it does. Ctrl-C
stops it.

Either way, each worker runs the agent CLI its ticket names (`claude` unless
the `Agent:` line or the repo's `agent` setting says otherwise), so that CLI
must be installed and signed in on this machine before the keeper starts. A
CLI that is not signed in ends in under a second (`claude` prints
`Not logged in · Please run /login`). The keeper prints that line and gives
the ticket up after two such workers (see "The starts limit").

**An agent calls `agent_launch` with `keep`:**

```json
{ "keep": true, "epic": "Refunds", "for": "8h" }
```

| Param | Notes |
|---|---|
| `keep` | `true`. Starts the board's keeper and no agent. Not together with `task`, `harness` or `model`. |
| `epic` | With `keep`: keep only that epic's tickets. The epic is named as for the `epic` form. No child orchestrator is started. Left out: the whole board. |
| `for` | Stop the keeper after this long: `8h`, `90m`, `1h30m`. A bare number is seconds. Left out: no time limit. |
| `maxStarts` | Workers started per ticket at most, the first included. A whole number of 1 or more. Left out: 3. |
| `session` | The caller's handle. The caller must be registered. |

```json
{
  "kept": true,
  "pid": 4100,
  "log": "/Users/you/.tandem/launches/MRH2JLK8/keep.log",
  "scope": { "epicId": "d18eac2d-738f-4136-9caf-d8ab4aab2ede" },
  "_next": "The keeper runs on its own, with no agent session. It starts a worker for each ready ticket of epic \"Refunds\" while there is room, and starts one again for a ticket a dead worker left executing, at most 3 times per ticket. It stops by itself when nothing is ready and nothing is in flight, or after 8h, and it does not wait for an approval: start it again when more tickets are ready. You may end your turn: the run goes on without you. board_status shows the run, and the keeper's own lines are in `log`. Do NOT launch, claim or complete the tickets it keeps: its workers claim and complete their own."
}
```

`scope` is `{}` for the whole board. What the call does:

- It starts `<the gateway's own command> keep --code <CODE> [--epic <id>]
  [--for=<duration>] [--max-starts=<n>] --continue`, from an argv array and
  with no shell, in the folder a worker would start in (see "The folder it
  starts in").
- The process is detached, in its own session and process group, with no
  stdin. Its stdout and stderr are appended to `keep.log`.
- Nothing of the caller is in the command line or the environment: no
  `session` handle and no agent id. The keeper connects and registers by
  itself, and its workers register under the keeper.
- The call waits up to 2 seconds for `keep.json` to name the new process. A
  keeper that is alive and has not written the file yet is answered as
  `kept: true`, and `_next` says to read `log` if `board_status` does not show
  it. A keeper that wrote the file and has already stopped is also
  `kept: true`, and `_next` then says so with the reason (for example
  `drained`: nothing was ready).

What the agent does next: nothing for the tickets the keeper keeps. It may end
its turn.

The two ways differ in two things. A keeper an agent starts always has
`--continue` (see "The starts limit"); one the owner starts has it only when
he passes it. A keeper an agent starts writes to `keep.log`; one the owner
starts prints to his terminal and writes no `keep.log`.

### What it does on each tick

A tick is made at the start and then every `--interval` (30 seconds by
default). In order:

1. It reads the board's launch rows from `state.json`, then the ready
   tickets, as `queue_next` lists them, the executing tickets and the failed
   tickets, for its scope.
2. It prints one `ended:` line for each worker it started whose process has
   ended while its ticket is still ready, executing or failed: the ticket, the
   worker, its exit code (or the signal that ended it), how long it ran, and
   the last non-empty line of its log, cut to 200 characters. A worker whose
   ticket the board no longer lists there (done, or moved by somebody) gets no
   line.
3. It takes a start off the count again when a worker it started for a ticket
   left `executing` ended and the claim was not taken over, and prints a
   `start not counted:` line (see "The starts limit").
4. It decides, with one function that reads nothing else (`decide` in
   `apps/mcp-gateway/src/keep/decide.ts`). Executing tickets are decided
   first, then failed ones, then ready ones, so a ticket a dead worker left
   gets room before a ticket nobody has begun.
5. It records each ticket it gives up on in `keep.json` and prints a
   `gave up:` line.
6. It calls `agentLaunch` with `task` for each start it planned, restarts
   first. A ticket the server failed as quiet is sent back to the ready queue
   before its call (see "A ticket the server failed as quiet"). Each call
   checks everything again on the board as it is by then, so a planned start
   can still be refused.
7. It writes `keep.json`.

```text
2026-12-07T18:02:31Z ended: TDM-1's worker tdm-1-claude-5be2 exited with code 1 after 0.5s, and TDM-1 is ready. Last log line: Not logged in · Please run /login
```

What it starts:

- **A ready ticket**, while the board has room under `maxProcesses`, counting
  the starts already planned on this tick, and the machine has room for its
  worker (see "Room on the machine").
- **An executing ticket**, when all of these hold: a launch row is for the
  ticket, no launched process for it is alive, its claim has had no heartbeat
  for the lease and one whole minute more, and it has starts left.
- **A failed ticket**, when all of these hold: the server failed it because
  its agent stopped reporting, a launch row is for the ticket, no launched
  process for it is alive, and it has starts left.

The keeper waits that minute and `agent_launch` does not. The gateway counts a
claim's age in whole minutes, rounded, so `board_status` marks a claim
`staleClaim` up to 30 seconds before the server lets another agent take it. A
worker started in those seconds is refused its `task_claim` and stops. A
whole minute more as the gateway counts is at least 30 seconds past the lease
in real time, and the server lets the claim be taken by then. With the
default lease the keeper starts a ticket again when its claim is 16 minutes
old as the gateway counts, which is 15 minutes 30 seconds or more.

What it leaves alone:

| The ticket | What the keeper does |
|---|---|
| A human's ticket (assignee `human`, or `Agent: human`). | Never starts it. It does not hold the run open. |
| An approved ticket somebody already holds. | Nothing. |
| A ticket with a live launched process, whether its claim is fresh or past the lease. | Nothing. Stopping a process is the owner's. |
| A ticket of an epic a live child orchestrator dispatches. | Nothing. That orchestrator starts it. |
| An executing ticket whose claim is inside the lease, or inside the minute the keeper waits past it, or has no known age. | Waits. |
| An executing ticket whose last start was not counted, until its claim is one more lease older than at that start. | Waits. |
| An executing ticket whose claim is a minute past the lease, with no launch row for it. | Nothing, and prints one `left alone:` line. An agent nobody launched holds it, and the keeper restarts only what a launch started. |
| A ticket failed for any reason other than the server's rule for a quiet agent: its own worker failed it, or a person did. | Nothing. It stays failed and does not hold the run open. |
| A ticket the server failed as quiet, with no launch row for it. | Nothing, and prints one `left alone:` line. It stays failed and does not hold the run open. |
| A ticket it gave up on. | Nothing. It does not hold the run open. |
| A ticket in line for a start when the board has no room. | Waits for room. |
| A ticket in line for a start when the machine has no room for its worker (`no_room_machine`). | Waits for room, and prints one `waiting for room:` line. |

A proposed ticket, and a ticket an `After:` line holds back or blocks, are not
in what the keeper reads.

A tick that fails (the server is down, a read throws) prints one
`tick failed:` line. The loop goes on, and the next tick connects again first,
so a canvas token that expired in a long run is replaced. Only the first
connect is fatal. The keeper starts no server.

When it stops:

| `stopped.reason` | When |
|---|---|
| `drained` | A tick started nothing, no ticket holds the run open, and no launched process is alive on the board. Every ticket the keeper read holds the run open, except a human's, one it gave up on, and a failed one it does not start. |
| `time_up` | The time limit was reached. Nothing is started on that tick. |
| `signal` | It got SIGINT or SIGTERM: Ctrl-C in its terminal, `T` on the keeper line in the pane, or `kill`. |
| `once` | It was started with `--once` and made its one tick. |

Each of the four is written to `keep.json` as `stopped`. A keeper that gave
up on every ticket left also stops as `drained`; its last line and
`board_status` say tickets were given up on, and it exits 4 (see "Flags and
exit codes"). Workers that are
running when the keeper stops are left running: they are detached processes,
and the keeper signals none of them. A keeper does not wait for an approval.

Its last line counts the workers it started, the tickets it started that
landed, and the tickets given up on (`keep.json` `gaveUp`, with `--continue`
also those carried in). A ticket landed when the board has it as done. One
`landed on <branch>:` line follows per branch, naming its tickets, read from
the `Landed <sha> on <branch>` line Tandem writes into a ticket's result when
it lands it (the epic's branch, `tandem/<epic>`: see [VCS.md](VCS.md)). A
done ticket whose result has no such line, as when it was completed with
`TANDEM_VCS=0`, is counted and listed as `done with no landing recorded`:

```text
2026-12-07T19:40:02Z stopped: drained. 4 workers started on 3 tickets, 2 tickets landed, 1 ticket given up (needs the owner). Workers that are running are left running.
2026-12-07T19:40:02Z landed on tandem/refunds: TDM-12, TDM-13
```
When nothing is ready and nothing is in flight the run is drained, also with
proposed tickets on the board. A keeper is started again when more tickets are
ready.

### A ticket the server failed as quiet

The server fails a ticket whose agent sent no report for the lease and its
grace on top, 30 minutes by default
([ORCHESTRATION.md](ORCHESTRATION.md), "A quiet ticket is failed by the
server"). The ticket is then `failed` and its error reads
`no report from <holder> for <n> min: stopped by Tandem`. The keeper starts a
ticket left `executing` after 16 minutes, so the server gets to a ticket first
when the keeper did not start it in that time: for example no keeper was
running, the board had no room, or a launched process for the ticket was
still alive.

The keeper treats such a ticket as a dead worker's ticket:

- It knows the ticket by the fixed parts of that error: it starts with
  `no report from ` and ends with `: stopped by Tandem`. The holder and the
  minutes are not compared. A ticket failed with any other error, or with
  none, is never touched.
- The rules for an executing ticket hold: a launch row is for it, no launched
  process for it is alive, and no live child orchestrator dispatches its epic.
  There is no wait, because the server has already waited longer than the
  keeper does.
- It first sends the ticket back to the ready queue with the server's requeue
  call, `POST /api/canvas/actions/{id}/requeue`, which clears the claim and
  the error, and prints a `requeued:` line. Then it starts a worker as for any
  ready ticket. The ticket's audit trail gets one entry by the keeper
  (`agent:keeper-<4 characters>`) with a note that says so.
- The start is counted in the same `maxStarts` as every other start. A ticket
  with `maxStarts` counted is not requeued. It is given up on and stays
  failed.

```text
2026-12-06T03:10:30Z requeued: TDM-22, which the server failed as quiet, is back in the ready queue.
2026-12-06T03:10:30Z started tdm-22-claude-4be0 (claude) for TDM-22: TDM-22 was failed by the server after no report from "worker-left", and its launched process tdm-22-claude-9c41 has exited. It is sent back to the queue and started again. This is start 2 of 3. Log: /Users/you/.tandem/launches/MRH2JLK8/tdm-22-claude-4be0.log
```

A requeue the server refuses prints one `not requeued:` line with the server's
answer. No worker is started, no start is counted, the ticket stays failed,
and the keeper asks again on the next tick. A start that is refused after the
requeue went through leaves the ticket ready, and it is then started as any
ready ticket is.

The server's claim fence refuses a requeue from a named agent other than the
agent the ticket names as its holder (`claimed_by_other`), and a failed ticket
still names the agent that held it. The fence compares the `agent` field of
the request body before the caller's own name, so the keeper sends the failed
ticket's holder in that field. The audit entry still names the keeper.

### The starts limit

A worker is started at most `maxStarts` times per ticket: 3 by default, the
first start included. What counts as a start:

- Every `agentLaunch` that answers `launched: true` for a ready ticket,
  whether or not that worker ever claims. A worker that exits before claiming
  is counted.
- Every `agentLaunch` that answers `launched: true` for a ticket left
  `executing`, when the worker took the claim over. What it did after that
  does not matter: a worker that took the claim and died is counted.
- An `agentLaunch` that answers `spawn_failed`: the harness's command could
  not be started. It will not start on the next tick either, so it is counted,
  and a ticket whose agent CLI is missing is given up on like any other.
- Every `agentLaunch` that answers `launched: true` for a ticket the keeper
  requeued after the server failed it as quiet. The ticket is ready by then,
  so it is counted as a start for a ready ticket is.

No other refusal counts as a start.

A worker that ends within 10 seconds of its start, with its ticket not done,
is a quick end. It did no work: an agent CLI that is not signed in, or one
that cannot start at all, ends that fast. When two workers in a row on the
same ticket end quickly, the ticket is not started a third time, whatever
starts are left: it is given up on as below, with a line that says why:

```text
2026-12-07T18:03:31Z gave up: TDM-1 needs its owner: its last 2 workers each ended within 10 seconds of starting, so it is not started again and is left as it is. An agent CLI that is not signed in ends that fast. The last one was tdm-1-claude-77aa. Its log: /Users/you/.tandem/launches/MRH2JLK8/tdm-1-claude-77aa.log
```

A worker that ran 10 seconds or more starts the row again. A start that is
not counted (below) is not a quick end and does not break a row. When the
ticket has also reached `maxStarts`, the line gives the starts limit as the
reason. The row is kept in the keeper's memory and not in `keep.json`, so it
begins again with each keeper.

A worker the sampler stopped over a limit (see "Per-worker limits") is
counted like any other start, and is never taken off the count below, even
when it was stopped before it took the claim over: a worker that outgrows its
limit before it claims would otherwise be started again once per lease for
ever. The keeper prints one line for it:

```text
2026-12-03T02:01:32Z over limit: TDM-22's worker tdm-22-claude-9c41, stopped: memory 4.2 GB over the 4 GB limit. It counts as start 1 of 3; the keeper starts TDM-22 again like any dead worker's ticket while starts are left.
```

One start is taken off the count again: a worker started for a ticket left
`executing` whose process ended with the claim as it was before that start.
The ticket has the same holder and the same time of its last heartbeat, so no
takeover happened. Either the server refused that worker's `task_claim`,
which it does when its lease is longer than the gateway assumes, or the
worker never asked. The keeper sees it on the first tick after the process is
gone, takes one off the ticket's count (once for that start, and never below
zero) and prints, on one line:

```text
2026-12-03T02:01:32Z start not counted: TDM-22's worker tdm-22-claude-9c41 ended and the claim is as it was before that start (held by "worker-left", last heartbeat 2026-12-03T01:45:02.113Z), so it was not taken over. TDM-22 is back at 1 of 3 starts. The keeper starts it again when the claim is 15 minutes older.
```

It then waits one more lease, counted from the claim's age at that start,
before it starts the ticket again. So on a server with a longer lease a
ticket gets one such worker per gateway lease until the server lets the claim
go, and is not given up on for them. A claim whose time is not known is never
started again, so no start is taken off for one. What the keeper needs for
this is in its memory and not in `keep.json`: when a keeper stops between
such a start and the tick that would take it off, the start stays counted,
also for a keeper that continues from it.

A ticket that is in line for a start and has `maxStarts` counted is given up
on. It is left as it is: approved, `executing`, or failed by the server as
quiet (the line then ends "so it is left failed"). `keep.json` gets an entry
for it under `gaveUp`, and the keeper prints, on one line:

```text
2026-12-03T02:14:09Z gave up: TDM-12 needs its owner: its 3 starts did not finish it and the limit is 3, so it is left as it is. The last one was tdm-12-claude-9c41. Its log: /Users/you/.tandem/launches/MRH2JLK8/tdm-12-claude-9c41.log
```

That keeper never starts the ticket again, and the ticket does not hold the
run open. `board_status` reports it as needing its owner until the board has
it as done, failed or rejected.

The counts begin at zero with each keeper. With `--continue` they are taken
from the `keep.json` the new keeper replaces, when that keeper had the same
scope (the same epic, or the whole board both times) and ended less than 24
hours before. It ended when it wrote `stopped`, or at its last tick when it
was killed. So an agent that starts the keeper again does not get three more
starts for a ticket the last keeper gave up on. A keeper that continues prints
a `continuing the run that ended …` line.

### What it never does

- It never claims, completes, fails or releases a ticket. Workers do their
  own, as with any launch. Its one write to a ticket is the requeue of a
  ticket the server failed as quiet.
- It never requeues a ticket failed for another reason: one its own worker
  failed, or one a person marked failed.
- It restarts only a ticket a launch row is for. A stale claim held by an
  agent nobody launched is left alone and reported, and so is a ticket the
  server failed as quiet that no launch row is for.
- It stops no process. A live worker whose claim went quiet is left alone.
- It gives no `session` handle to anything it starts, and keeps none itself.
- It approves nothing, proposes nothing and waits for no approval.
- It starts no server.
- It does not sandbox a worker and does not cap what a worker spends (see
  "Known limits").

### Flags and exit codes

`tdmcli keep --help` prints the usage.

| Flag | Meaning |
|---|---|
| `--code CODE` | The board. Default: the one board used from this folder. With several boards used from the folder the command lists them and exits 64. |
| `--epic EPIC` | Only that epic's tickets, by id or title. Default: every epic. |
| `--for DURATION` | Stop after this long: `8h`, `90m`, `1h30m`. Default: no time limit. |
| `--max-starts N` | Workers started per ticket at most, the first included. Default 3. |
| `--interval DURATION` | The time between two ticks: `30s`, `2m`. 1 second at the least. Default 30 seconds. |
| `--once` | One tick, then exit. |
| `--continue` | Count on from the last keeper's starts and given-up tickets, when it had the same scope and ended less than 24 hours ago. Default: the counts start at zero. |
| `--help`, `-h` | Print the usage. |

A duration is one or more `<number><unit>` parts with the units `ms`, `s`,
`m`, `h` and `d`. A bare number is seconds.

| Exit code | When |
|---|---|
| 0 | It stopped as `drained` or `time_up`, or `--once` made its tick, and gave up on no ticket. |
| 1 | The board already has a live keeper. |
| 2 | `--epic` names no epic, or several. |
| 3 | The board could not be connected, the keeper could not register as a planner, launching is off here, this process is a launched worker, `keep.json` could not be written, or the one tick of `--once` failed. |
| 4 | As 0, but `keep.json` has a ticket given up on (with `--continue`, also one carried in). Those tickets need the owner. |
| 64 | Usage: an unknown flag or a bad value, no board, or several boards and no `--code`. |
| 130 | SIGINT. |
| 143 | SIGTERM. |

### `keep.json`

`launches/<CODE>/keep.json` in the data dir, beside `state.json`. One file
per board. It is created with mode `0600`, and each write is a temp file and a
rename. The keeper is its only writer.

```json
{
  "pid": 4100,
  "startedAt": "2026-12-03T01:43:32.238Z",
  "scope": { "epicId": "d18eac2d-738f-4136-9caf-d8ab4aab2ede" },
  "until": "2026-12-03T09:43:32.238Z",
  "starts": { "<task uuid>": 2 },
  "gaveUp": [
    { "taskId": "<task uuid>", "ticketId": "TDM-12", "starts": 3,
      "log": "/Users/you/.tandem/launches/MRH2JLK8/tdm-12-claude-9c41.log" }
  ],
  "lastTickAt": "2026-12-03T02:14:09.101Z",
  "stopped": { "at": "2026-12-03T02:30:02.560Z", "reason": "drained" }
}
```

| Key | Meaning |
|---|---|
| `pid` | The keeper process. |
| `startedAt` | When it started. |
| `scope` | `{ epicId }` for one epic's tickets, `{}` for the whole board. |
| `until` | The run's time limit. Absent: none. |
| `starts` | Starts counted per task id: this keeper's, and with `--continue` also those of the keeper it goes on from. A start that was not counted is taken off again. A task with no entry has none counted. |
| `gaveUp` | The tickets it gave up on: `taskId`, `ticketId` when the task has one, the `starts` counted, and the `log` of its last start when a launch row was left for it. The keeper never takes an entry out. |
| `lastTickAt` | When it last ticked, whether or not the tick could read the board. |
| `stopped` | `{ at, reason }`, written once, when the keeper stops. Absent while it runs, and for a keeper that was killed outright. |

A keeper is alive when the file has no `stopped` and a process with its `pid`
exists. A write never replaces a live keeper's file: that is how a board has
one keeper. When two are started at the same moment, the one whose file was
replaced learns it at its next write and stops. The file holds no command
line, no environment and no `session` handle.

### `keep.log`

`launches/<CODE>/keep.log`, created with mode `0600`. It holds the lines of
every keeper `agent_launch` started on the board, appended. Each start begins
with one line from Tandem, and the rest is what the keeper printed:

```text
[tandem] 2026-12-03T01:43:32.101Z starting the keeper: keep --code MRH2JLK8 --continue in /Users/you/project
2026-12-03T01:43:32Z keeping board MRH2JLK8, every epic: a tick every 30s, at most 3 starts per ticket. State: /Users/you/.tandem/launches/MRH2JLK8/keep.json
2026-12-03T01:43:32Z started tdm-12-codex-3f9a (codex) for TDM-12: TDM-12 is ready and there is room. This is start 1 of 3. Log: /Users/you/.tandem/launches/MRH2JLK8/tdm-12-codex-3f9a.log
2026-12-03T02:01:02Z started tdm-22-claude-9c41 (claude) for TDM-22: TDM-22 was left executing: its launched process tdm-22-claude-e022 exited and its claim by "worker-left" is past the lease. This is start 2 of 3. Log: /Users/you/.tandem/launches/MRH2JLK8/tdm-22-claude-9c41.log
2026-12-03T02:30:02Z stopped: drained. 2 workers started on 2 tickets, 2 tickets landed, 0 tickets given up. Workers that are running are left running.
2026-12-03T02:30:02Z landed on tandem/refunds: TDM-12, TDM-22
```

The other lines a keeper prints: `not started: <ticket>, <refusal>. <reason>`
for a start `agentLaunch` refused (printed once while the refusal stays the
same, and each time for `spawn_failed`, with the count), `ended:`,
`left alone:`, `gave up:`, `start not counted:`, `tick failed:`,
`continuing the run that ended …`, and after the last line
`done with no landing recorded:`. A keeper the owner starts prints the same
lines to its terminal.

### `board_status`: the `kept` block

`board_status` gains `kept`, after `launched`, and a `_kept` sentence. A board
with no `keep.json` gets neither key, for one failed file read.

```json
"kept": {
  "alive": true,
  "since": "2026-12-03T01:43:32.238Z",
  "scope": { "epicId": "d18eac2d-738f-4136-9caf-d8ab4aab2ede", "title": "Refunds" },
  "until": "2026-12-03T09:43:32.238Z",
  "lastTickMinutesAgo": 0,
  "gaveUp": [
    { "ticketId": "TDM-12", "starts": 3,
      "log": "/Users/you/.tandem/launches/MRH2JLK8/tdm-12-claude-9c41.log" }
  ]
}
```

| Key | Meaning |
|---|---|
| `alive` | `true` when `keep.json` has no `stopped` and a process with its pid exists. |
| `since` | When the keeper started. |
| `scope` | `"board"`, or `{ epicId, title? }`. `title` is absent when the board no longer has the epic. |
| `until` | The run's time limit. Absent: none. |
| `lastTickMinutesAgo` | Whole minutes since its last tick, rounded down. A failed tick counts as a tick. |
| `gaveUp` | The tickets it gave up on that still need their owner: `ticketId` (or `taskId` for a task with none), `starts`, and `log` when `keep.json` has it. A ticket the board has as done, failed or rejected is left out. |
| `stopped` | Absent while it is alive. `{ at, reason }` with one of the four reasons above, or `{ reason: "died" }` with no `at`. |

`died` is a fifth reason that only this block has. It means the file has no
`stopped` and its pid is gone: the keeper was killed outright (SIGKILL, a
crash, the machine going down), and nobody saw it end. `lastTickMinutesAgo`
is the last sign of it. There is no "stalled" keeper: one whose process
exists is `alive` however old its last tick is.

`_kept` is one sentence for whoever dispatches the board:

| The keeper | What `_kept` says |
|---|---|
| Alive | It starts a worker for every ready ticket in its scope and starts a ticket again when its worker dies, so dispatch nothing there by hand. |
| Stopped, with a reason it wrote | Why it stopped, that it starts nothing now, and how a new one is started: with `agent_launch` `keep`, or by the owner with `tdm keep`. With launching off here it names only `tdm keep`. A keeper that drained with tickets it gave up on that still need the owner: it stopped because it gave up on tickets and nothing else was ready or in flight, and not that nothing was ready. |
| `died` | It ended without saying why and starts nothing now. The sentence gives the path of `keep.log`, whether or not that keeper wrote one. |

Each ends with the tickets it gave up on, when there are any: up to 4 by name,
the rest counted.

How long the block shows: always for a live keeper; for 24 hours after one
stopped (one that died: after its last tick); and for as long as a ticket it
gave up on still needs its owner. The block holds no pid, command line,
environment or `session` handle. Log paths are given and no log is read.
Nothing in `board_status` starts, stops or restarts a keeper.

### The keeper in the pane

The pane's Fleet shows the keeper as its first row, with each ticket it gave
up on as a red row under it, and `T` on that row stops the keeper and nothing
else: see [PANE.md](PANE.md), "The keeper".

### Try it

`apps/mcp-gateway/scripts/keep-run.mjs` is one repeatable run of all of the
above with a fake harness:

```bash
pnpm --filter ./apps/mcp-gateway build
node apps/mcp-gateway/scripts/keep-run.mjs
```

It builds a server from this checkout into a temp folder and starts it on a
free port with its own data dir. It makes a board with one epic of three
approved tickets and starts `tdmcli keep` on it. The fake harness is
defined in `harnesses.json` in that data dir. Its worker is a node script that
starts the Tandem MCP server it is given, as an agent CLI would, and calls
`canvas_connect`, `task_claim`, `task_progress` and `task_complete`. The first
worker for the second ticket is killed with SIGKILL while it holds the claim.
The keeper starts that ticket again once the claim is a minute past the
lease. The run ends with three tickets done, one of them on its second start,
and the keeper stopped as `drained`, and exits 0. Any other outcome exits
non-zero and prints the keeper's output and the workers' logs. The temp folder
is removed either way.

The run turns the lease down to 1 minute in both places: `CLAIM_TTL_MINUTES=1`
on its server, and `TANDEM_CLAIM_LEASE_MINUTES=1` for its keeper. The two are
equal, as the two defaults are. The keeper starts the ticket again when the
claim is 2 minutes old as the gateway counts, which is about 90 seconds. The
run takes about 100 seconds, nearly all of it that wait. It never uses
`~/.tandem`, port 7891 or a board it did not make.

## Refusals

Every refusal answers `{ launched: false, refusal, reason, _next }`. The codes
are stable. The rows are in the order the checks run for a call without
`keep`: the first five for every such call, then the `task` rows or the `epic`
rows, then the rest. The first check that fails answers. The `keep` form has
its own order and five codes of its own, in "The `keep` form" below.

| `refusal` | When | What `_next` tells the caller |
|---|---|---|
| `launch_off` | `TANDEM_LAUNCH` is `0`, `false`, `off` or `no`, or this is the HTTP gateway without `TANDEM_LAUNCH=1`. | Do not retry. Dispatch with the harness's own subagents, or tell the user launching is off here. |
| `too_deep` | The caller is a launched worker (depth 2), or it is a child orchestrator (depth 1) and the call is the `epic` form. | Do not retry: nothing changes the depth. A worker does its own ticket. A child orchestrator launches its tickets one at a time with `task`, or uses its own subagents. |
| `bad_keep_args` | The call has `for` or `maxStarts` and no `keep`. They are a keeper's limits and would limit nothing here. | Call again without them, or with `keep: true` and no `task` to start the board's keeper. |
| `bad_target` | Both `task` and `epic` were given, or neither. | Call again with exactly one of them. |
| `not_registered` | The session is not connected to a board, has no agent id, or its agent id is not a registered agent on this board. | `canvas_connect` with the board's code, role `planner` and a name, then call again with the `session` it returns. |
| `task_not_found` | `task` is not a ticket ref or a uuid, names no task on this board, or names an epic or another kind of row. | `queue_next` lists the ready tickets with their `ticketId`. `task_find` looks one up by title. |
| `outside_epic` | The caller is a child orchestrator and the ticket is not of its epic: it belongs to another epic, or to none. | Do not retry, and do not dispatch or claim that ticket another way. `queue_next` with the caller's `epicId` lists the tickets that are its to launch. Name the ticket in the report. |
| `human_ticket` | The ticket is assigned to a human, or its `Agent:` line says `human`. | Leave it to the human and launch a ticket `queue_next` lists. For the line: tell the user a human's ticket is marked with assignee `human`. |
| `not_ready` | The ticket is proposed, is approved but already claimed, is done, failed or rejected, is held back or blocked by an `After:` line, or is executing with a claim still inside the lease (or a claim whose time is not known). The `reason` for an executing ticket gives the minutes that remain. | Proposed: a human approves it first, and `queue_wait` returns then. Claimed: do not launch it, `board_status` shows who holds it. Executing: do not launch it now; after about that many minutes with no heartbeat, call again and the worker takes the claim over, or the owner releases it sooner. Held back: launch it when `queue_next` lists it. Blocked: waiting will not change it, report which ticket it is stuck on. |
| `bad_agent_line` | The call names no `harness` and the ticket's `Agent:` line is not a harness name and an optional model. | Call again with `harness` (an argument wins over the line). Tell the user the line needs fixing. |
| `bad_model` | The model is not a model name. It is the call's `model`, or the model on the ticket's `Agent:` line when the call names neither `harness` nor `model`. | From the call: pass a model name without spaces, or leave `model` out. From the line: call again with `model` or with `harness`, and tell the user the line needs fixing. |
| `epic_not_found` | `epic` matches no epic here, matches more than one, or the board has no epics. | Call again with one epic's id or enough of its title to name it alone. When the text reads like a ticket ref: one ticket is launched with `task`. |
| `epic_not_approved` | The epic is proposed, rejected, or in any state but approved. | Proposed: tell the user it is waiting on them, `queue_wait` with that `epicId` returns when its tickets are ready. Otherwise: only an approved epic is launched, and do not launch its tickets either. |
| `nothing_ready` | The epic has no tickets, or none that `queue_next` would hand to an agent now. The `reason` counts its tickets by what they wait on. | Per case: `queue_wait` with that `epicId` and launch the epic then, a proposed ticket waits for a human, leave a human's ticket to the human, report a blocked ticket, or there is nothing to launch because every ticket is finished. |
| `unknown_harness` | No harness has that name, whether the call, the ticket's `Agent:` line or the repo's `agent` setting gave it. The `reason` lists the harnesses that exist. | Call again with one of those names as `harness`, or with none for `claude`. A new harness is the owner's to define in `harnesses.json`. From the setting: tell the user the repo's `agent` setting names no harness here. |
| `model_denied` | `task` form: a deny model rule ([DECISIONS.md](DECISIONS.md), "Model rules") catches the launch's `model`. The `reason` carries the rule's sentence. | Call again with a `model` the rule allows, or leave the ticket for the owner. Do not dispatch it another way on the refused model. |
| `model_unknown` | `task` form: the launch passes no `model` and a deny model rule exists. The harness's default model is not known to the gateway, so it cannot be shown to pass. | Call again with `model` set to a model the rule allows. |
| `model_parked` | `task` form: an ask model rule catches the launch's `model`. A question for the owner is written beside the rules file; the `reason` names its id. | Tell the human the question waits on them (`tdmcli decisions`, or the pane). Once it is answered, call again and the answer decides. |
| `bad_board_code` | The session's board code is not a board code. | `canvas_connect` with the board's code again, then retry with the new `session`. |
| `already_launched` | A launched process for this ticket is still alive. | Do not launch it again while that process is alive. `board_status` shows where the ticket stands. The path of the live process's log follows. |
| `epic_already_launched` | `epic` form: a launched orchestrator for this epic is still alive. `task` form: the ticket's epic has a live orchestrator that is not the caller. | That orchestrator dispatches this epic's tickets. While it is alive, do not launch the epic again and do not launch, claim or work its tickets. The path of its log follows. |
| `at_limit` | As many launched processes are alive on this board as `maxProcesses` allows. | Wait for a launched worker to finish its ticket, then call again. The limit is the owner's: do not work around it. |
| `no_room` | The machine has no room for one more process of that harness: free memory after its expected size is under `room.minFreeMb`, or the load per core is past `room.maxLoadPerCore`. The answer's `room` holds the numbers. | Wait for a launched worker to finish, or for the machine to free up, then call again. The room is the owner's: do not work around it. |
| `state_unavailable` | The board's `state.json` is not valid launch state, or the launch folder could not be read or written. | Tell the user: the file is the owner's to fix or move away. Until then dispatch with the harness's own subagents. |
| `spawn_failed` | The command could not be built or started (for example, the CLI is not installed or not on `PATH`). | Tell the user the command could not be started. Try another `harness`, or dispatch with the harness's own subagents. |

Notes on the order:

- `launch_off`, `too_deep`, `bad_keep_args` and `bad_target` answer before any
  read of the board.
- For a ticket, `outside_epic` answers first, before the ticket's state, its
  `After:` line or its harness is looked at. Then `human_ticket` answers
  before `not_ready`. A line that says `human` refuses whatever the call
  names.
- An executing ticket past its lease is not held against an `After:` line: it
  was already started once.
- `After:` lines hold a ticket back only with `TANDEM_VCS` on, as in
  `queue_next` ([VCS.md](VCS.md), "Order").
- The model rules are read after the harness is found and before the start,
  for the `task` form only: a child orchestrator writes no code. The keeper
  starts workers through the same call, so its starts are read the same way.
- At the start itself the order is `bad_board_code`, `bad_model`, `too_deep`,
  `outside_epic`, `already_launched`, `epic_already_launched`, `at_limit`,
  `state_unavailable`, `spawn_failed`. The limit check and the write of the new row are one write
  of `state.json`, so a start in progress counts against the limit.

### The `keep` form

A call with `keep` runs these checks, in this order. The answer has the same
shape, `{ launched: false, refusal, reason, _next }`.

| `refusal` | When | What `_next` tells the caller |
|---|---|---|
| `launch_off` | As above. | As above. |
| `too_deep` | The caller is a launched process, at depth 1 or 2. A keeper is started from depth 0 only. | Do not retry: nothing changes the depth. Do the work the process was launched for. |
| `keep_unavailable` | This is the HTTP gateway, whose command has no `keep` subcommand. Answered before any read of the board. Nothing is started. | Do not retry: no argument changes it. Tell the user to run `tdm keep` on the machine that runs the agents, in the folder the board is used from. Until a keeper runs there, launch ready tickets with `task`, or dispatch with the harness's own subagents. |
| `keep_with_task` | `keep` together with `task`. | Call again with `keep` alone for the whole board, or with `keep` and `epic` for one epic's tickets. For a worker on one ticket: `task` and no `keep`. |
| `bad_keep_args` | `keep` together with `harness` or `model`. Or `for` or `maxStarts` is neither text nor a number. Or the command's own parser refuses the value: `for` is not a duration, `maxStarts` is not a whole number of 1 or more. | Call again without `harness` and `model`: a ticket's harness is its `Agent:` line, else its repo's `agent` setting. Pass `for` as a duration like `8h` or `90m` and `maxStarts` as a whole number of 1 or more, or leave them out. |
| `not_registered` | As above. | As above. |
| `epic_not_found` | As above. | As above. |
| `already_kept` | The board's `keep.json` names a live keeper. Also when two keepers were started at the same moment and the other one took the board. | Do not start another. That keeper goes on with no agent session, so the caller may end its turn. Do not launch, claim or complete the tickets it keeps. Stopping a keeper is the owner's. |
| `keep_failed` | The keeper's command could not be started, or the process ended before it wrote `keep.json` (for example, the server is down). The `reason` carries the last lines the process wrote to `keep.log`, 5 at most. | No keeper is running. Tell the user what the log says. Until it is fixed, launch ready tickets with `task`, or dispatch with the harness's own subagents. |

The first five answer before any read of the board. The `keep` form does not
ask whether the epic is approved: a keeper for an epic with nothing approved
finds nothing ready, and stops as `drained` on its first tick.

## Where state lives

Per board, in the Tandem data dir (`~/.tandem`, or `TANDEM_DATA_DIR`):

```text
~/.tandem/launches/<CODE>/state.json    one row per launched process
~/.tandem/launches/<CODE>/<name>.log    that process's stdout and stderr
~/.tandem/launches/<CODE>/keep.json     the board's keeper, when it has had one
~/.tandem/launches/<CODE>/keep.log      the lines of a keeper an agent started
```

`state.json` and `keep.json` are the only interface to `board_status` and to
the pane. All four are created with mode `0600`. The folder is created with
the process's default mode. The two keeper files are described in "Keeping a
run going".

A launch's name is `<ticket or epic>-<harness>-<4 characters>`, for example
`tdm-12-codex-3f9a` or `epic-cut-the-reel-claude-7b2e`. It is unique on the
board and is also the log file's name.

```json
{
  "launches": [
    {
      "name": "tdm-12-codex-3f9a",
      "for": { "kind": "task", "taskId": "<uuid>", "ticketId": "TDM-12" },
      "harness": "codex",
      "pid": 4242,
      "parentAgentId": "<uuid>",
      "depth": 2,
      "cwd": "/abs/path",
      "launcherPid": 4100,
      "startedAt": "<ISO time>",
      "status": "running",
      "exitCode": null
    }
  ]
}
```

Newest first. What a row holds:

| Key | Meaning |
|---|---|
| `name` | The launch's name. |
| `for` | `{ kind: "task", taskId, ticketId?, epicId? }` or `{ kind: "epic", epicId, title? }`. |
| `harness`, `model` | The harness name the launch asked for, and the model when it has one. |
| `pid` | The process id. `null` until the spawn succeeded, and it stays `null` when the spawn failed. |
| `parentAgentId` | The registered agent that launched it. |
| `depth` | The launched process's own depth. |
| `cwd` | The folder it was started in. |
| `launcherPid` | The gateway process that started it. |
| `startedAt` | When the start began. |
| `status` | `starting`, `running`, `stopping` or `exited`. |
| `exitCode` | The exit code, when the gateway that started the process was still running to see it end. `null` while it is alive, when a signal ended it, and when nobody saw it end. |
| `signal` | The signal that ended it, when the starting gateway saw that. |
| `endedAt` | When it ended, or when a read first found it gone. |
| `stopRequestedAt` | When a stop sent SIGTERM. |
| `overLimit` | `over_memory` or `over_wall_time`, when the sampler stopped it over a limit. |
| `limitLine` | The line its ticket got for that stop. |
| `error` | Why there is no process: the spawn failed, or the start was never finished. |

What is never written:

- The `session` handle is in none of it: not the prompt, the command line, the
  environment, `state.json` or any answer.
- `state.json` holds no command line and no environment.
- The `agent_launch` answer holds the launch's name, harness, model, `pid` and
  `log` path, and no command line or environment.
- The `launched` block of `board_status` holds no handle, environment, command
  line, pid or working folder.
- The log holds one first line from Tandem (the time, the launch's name, the
  harness, what it is for and the folder) and then whatever the process
  printed. Tandem does not filter that output.

How the process is started:

- From an argv array, with no shell.
- Detached, in its own session and process group, so it outlives the gateway
  that started it. Another gateway or the pane can read and stop it.
- In the root of the launch folder: the main checkout of the repo the gateway
  runs in, else the launch folder itself. When another folder is the board's
  own, there instead (see "The folder it starts in"). With ticket worktrees on
  ([VCS.md](VCS.md)), the worker's own `task_claim` makes its worktree. The
  launcher makes none.
- With no stdin, and with stdout and stderr appended to the log.

How rows change and go:

- "Alive" is a probe of the recorded pid. Any read marks a row whose process
  is gone as `exited`, with `exitCode: null`, and writes that back.
- A `starting` row with no pid counts as alive for 30 seconds while the
  gateway that began it is running. After that a read marks it `exited` with
  an `error`.
- Every live row is kept. Of the `exited` rows, the newest 50 per board are
  kept. Older ones are dropped on the next write, and their log files are
  deleted with them.
- Several gateways can write the file. Each write is a temp file and a
  rename, and a writer reads the file again before the rename and starts over
  when it changed.

## Watching

### `board_status`: the `launched` block

`board_status` gains a `launched` list, after `inFlight`, with one row per
launched process worth showing. A board with no `state.json` gets no key: the
answer is what it was before launching existed, for one `stat` and no other
read. The roster (`GET /api/canvas/agents`) is read only when there is a row
that is alive or ended in the last 24 hours.

```json
"launched": [
  { "name": "tdm-12-codex-3f9a", "for": "TDM-12", "harness": "codex",
    "model": "gpt-5-codex", "agent": "worker-twelve", "state": "running",
    "minutes": 7, "ticket": "executing" },
  { "name": "tdm-22-claude-e022", "for": "TDM-22", "harness": "claude",
    "agent": "worker-left", "state": "exited", "exit": 1, "minutes": 10,
    "endedMinutesAgo": 10, "ticket": "executing", "needsAttention": true,
    "note": "exited without completing; its ticket stays executing, and another claim takes it over after about 15m with no heartbeat",
    "log": "/Users/you/.tandem/launches/MRH2JLK8/tdm-22-claude-e022.log" }
]
```

| Key | Meaning |
|---|---|
| `name` | The launch's name, also its log file's name. |
| `for` | What it was launched for: `TDM-12`, or `epic: <title>`. |
| `harness`, `model` | As launched. `model` only when the launch has one. |
| `agent` | The registered agent the process is, by name, when exactly one agent is provably it. Never a guess. |
| `state` | `starting`, `running`, `stalled`, `stopping` or `exited`. |
| `exit` | How it ended: the exit code, or the signal's name. Absent while it is alive and when nobody saw it end. |
| `minutes` | Whole minutes it has been running, or ran. |
| `endedMinutesAgo` | Whole minutes since it ended. |
| `ticket` | For a worker: its ticket's state now. |
| `openTickets` | For a child orchestrator: how many tickets of its epic are approved or executing. |
| `needsAttention` | `true` when somebody should look. Then `note` says why and `log` is the file to read. |
| `note` | One line. See the table below. |
| `log` | The log file's path, only on a row with a `note`. The log is named, not read. |

The five states: `starting`, `running`, `stopping` and `exited` are the row's
`status` in `state.json`. `stalled` is not in the file. It is worked out on
each read: a running process for a ticket that is executing and whose claim is
15 minutes old or more with no heartbeat (the same claim `inFlight` marks
`staleClaim`). When an agent is known to be the process, the row is `stalled`
only while that agent holds the claim. A claim that went quiet before the
process started is never the process's own: a worker launched to take such a
claim over is `running` until it claims, not `stalled`. The 15 minutes is the
gateway's number for the claim lease. It is a label only: nothing is stopped,
released or reclaimed because of it. A heartbeat (`task_progress`) makes the
row `running` again.

| `note` | When |
|---|---|
| `no heartbeat on its ticket's claim for over 15m` | The row is `stalled`. |
| `not started: <reason>` | There is no process: the spawn failed, or the start was never finished. |
| `exited without claiming` | The process ended and its ticket is still approved, with no sign its agent worked it. |
| `exited without completing; its ticket stays executing, and another claim takes it over after about 15m with no heartbeat` | The process ended and its agent still holds the ticket. Nothing returns the ticket to the queue (see "When a process dies"). |
| `exited without completing; its ticket is back in the queue` | The process ended and the ticket is approved again after its agent worked it: the owner released it, or it was sent back. |
| `ticket still executing` | The process ended, the ticket is executing, and no agent is known to be this process. |
| `exited with N tickets open` | A child orchestrator ended with tickets of its epic still approved or executing. |

A newer launch for the same ticket or epic answers for what an older one left
open: the older row then says how it ended and no more.

How long a row shows:

- A live process: always.
- One that ended with a `note`: for 24 hours after it ended.
- Any other ended process: for 30 minutes after it ended.

When at least one row has `needsAttention`, the answer also carries
`_launched`: how many rows need attention, and what to do, in three
sentences. Read the row's `log` file, tell the human, and launch the ticket
again only once the row says `exited`. Do not complete or fail a ticket on a
process's behalf, and do not claim it unless you will do the work yourself.
The third says what becomes of a ticket left executing:

```text
A ticket a dead process left `executing` stays `executing` (nothing returns it to the queue): agent_launch on it answers `not_ready` until its claim has had no heartbeat for about 15 minutes, then starts a worker whose task_claim takes the claim over, and the owner can release it sooner on the board.
```

The block is the same with `TANDEM_LAUNCH=0`. Only the `_launched` line
changes: it says to dispatch the ticket again, does not name `agent_launch`,
and its third sentence says that another agent's `task_claim` takes the claim
over once the claim has had no heartbeat for about 15 minutes.

`_launched` is the same with a keeper on the board. A live keeper makes that
launch itself, and the answer then also carries `_kept`, which says to
dispatch nothing by hand in the keeper's scope (see "`board_status`: the
`kept` block").

### The pane

The pane's Fleet shows the same processes from the same rule
(`launchStandings` in `apps/mcp-gateway/src/launch/status.ts`): on the agent's
card when the pane can tell which agent it is, else as a row of its own. With
a launched process selected, `o` opens the tail of its log and `T` (capital)
stops it after asking. See [PANE.md](PANE.md), "Launched processes", for the
rows, the log view and the stop question.

Stop sends SIGTERM to the process's group, so what the agent started ends with
it, and marks the row `stopping`. The row becomes `exited` when the process is
gone. Nothing on the board is closed for it. Stop is in the pane only: no tool
stops a launched process, and none stops a keeper.

The keeper's own line in the Fleet is under "The keeper in the pane".

## When a process dies

What follows is the whole of it when no keeper is alive on the board, and for
a ticket outside a keeper's scope. With a live keeper nothing below changes
except who makes the next launch: see "With a keeper", at the end of this
section.

What is reported:

- Its row becomes `exited`, with the exit code or signal when the gateway that
  started it was still running, and with neither when a later read found the
  pid gone.
- `board_status` shows the row with `needsAttention`, a `note` and the `log`
  path when the process left work open. The pane's Fleet shows it in red.

What is not done:

- Nothing is completed or failed on its behalf. Not by the launcher, not by
  the gateway, not by the pane.
- Its claim is not released. A ticket it left `executing` stays `executing`,
  under the dead process's agent, as for any agent that went away.
- A ticket it never claimed stays approved and unclaimed.

What becomes of the claim. It does not expire by itself. The server has no
sweeper: nothing moves the ticket when the lease runs out, and nothing ever
returns it to the queue. In order:

1. The ticket stays `executing` on the board, under the dead process's agent.
   `queue_next` does not list it.
2. The lease is 15 minutes from the last heartbeat (`CLAIM_TTL_MINUTES` on the
   server; a `task_progress` is a heartbeat, and the claim itself is the
   first). Inside it, another agent's `task_claim` is refused, and
   `agent_launch` on the ticket answers `not_ready` with the minutes that
   remain.
3. After about 15 minutes with no heartbeat, another agent's `task_claim`
   takes the claim over. The ticket is `executing` before and after: only its
   holder changes. `agent_launch` on the ticket then works, because the worker
   it starts makes that claim itself (see "A relaunch").
4. The owner can release it sooner, on the web board or from the pane (`M` on
   the ticket, then release: [PANE.md](PANE.md), "Moving a ticket or an epic
   from the pane"). That clears the claim and puts the ticket back in the
   ready queue, where `queue_next` lists it again.

The 15 minutes is what the gateway assumes. It cannot read the server's
setting, so on a server whose owner set another `CLAIM_TTL_MINUTES` the answer
here and the server's own can differ (see "A relaunch").

What the orchestrator may then do:

- Read the `log` file and tell the human what happened.
- For a ticket that was never claimed: launch it again with `agent_launch`
  once the row says `exited`, or dispatch it to one of its own subagents.
- For a ticket left `executing`: report it, and once the row says `exited`
  call `agent_launch` on it. Inside the lease the answer is `not_ready` with
  the minutes that remain. Past it the worker is started and takes the claim
  over. Its prompt tells it to read the progress notes and the files already
  changed before it redoes work.
- Claim a ticket only if it will do the work itself.

A worker that holds its claim and cannot finish is told, in its prompt, to
call `task_complete` with status `failed` and say why. That is the worker's own
report, under its own identity.

### With a keeper

A live keeper whose scope holds the ticket starts it again, and nobody has to
call `agent_launch`:

- A ticket the dead process never claimed is ready, so the keeper starts a
  worker for it on its next tick.
- A ticket it left `executing` is started again on the first tick after the
  claim is a whole minute past the lease, as the gateway counts. The ticket
  stays `executing` until then, and the new worker's own `task_claim` takes
  the claim over, as in "A relaunch".
- Both are counted against the ticket's starts (3 by default, the first
  included). A ticket with no starts left is given up on: it is left as it
  is, and `board_status` reports it as needing its owner.
- A restart whose worker ended without the claim being taken over is not
  counted, and the keeper waits one more lease before the next one (see "The
  starts limit"). A worker stopped over a limit is always counted.
- A ticket left `executing` by an agent nobody launched is not started again.
  The keeper reports it and leaves it alone.

The keeper completes, fails and releases nothing, like the launcher. While it
is alive the orchestrator launches and dispatches nothing in its scope: it
reads the `log`, and tells the human about a ticket the keeper gave up on.

## States and transitions

[STATECHART.md](STATECHART.md) describes charts in tickets, epics and results,
not in docs, so these are plain lists. The board's `App chart` tab carries the
same machines as `Statechart:` blocks, written by the tickets that built them.

**A launched process** (a row's `status`, plus `stalled`):

| From | To | When |
|---|---|---|
| `starting` | `running` | The spawn succeeded. |
| `starting` | `exited` | The spawn failed, or the start was never finished. |
| `running` | `stalled` | Its ticket's claim has had no heartbeat for 15 minutes, and that claim is not older than the process. |
| `stalled` | `running` | A heartbeat on the claim, or the claim is no longer its own. |
| `running`, `stalled` | `stopping` | The owner stopped it (SIGTERM was sent). |
| `running`, `stalled` | `stopping` | The sampler read memory or wall time past its limit, and sent SIGTERM (SIGKILL after 10 s). `overLimit` says which. |
| `running`, `stalled`, `stopping` | `exited` | The process ended. |

`exited` is final for the row. A launch for the same ticket after it is a new
process with a new row and a new name:

| After `exited`, `agent_launch` again | Outcome |
|---|---|
| The ticket is approved. | A new process starts (`starting`). |
| The ticket is executing and its claim is past the lease. | A new process starts (`starting`), and its answer names this one as `relaunchOf`. |
| The ticket is executing and its claim is still inside the lease. | Refused with `not_ready`. Nothing starts. |

**A ticket handed to a launched agent.** `launched` and `stale` are not board
states: a launched ticket is `approved` until the worker claims it, and a
stale one is `executing`.

| From | To | When |
|---|---|---|
| ready | launched | `agent_launch` accepted. |
| ready | ready | `agent_launch` refused. |
| launched | executing | The worker claims it. |
| launched | ready | The process exits before claiming. |
| executing | done | The worker completes it. |
| executing | failed | The worker reports failure. |
| executing | stale | The process dies. |
| stale | stale | `agent_launch` refused: the claim is still inside the lease (`not_ready`), or a launched process for the ticket is alive (`already_launched`). Nothing returns the ticket to the queue by itself. |
| stale | launched | `agent_launch` accepted: the claim is past the lease and no launched process for the ticket is alive. The ticket is still `executing` under the old claim. |
| launched | executing | The new worker's `task_claim` takes the claim over. |
| launched | stale | The server refuses that claim (a longer lease, or a heartbeat in between), and the worker stops. |
| stale | executing | After the lease ran out, any other agent's `task_claim` takes the claim over. |
| stale | ready | The owner releases it. |

**One `agent_launch` call**: called, then `refused` (any row of "Refusals"),
`started`, or for the `keep` form `kept`. Each is final. For the `epic` form the steps between are: the
caller is registered, the epic is found and approved, a ticket of it is ready,
the process is started and recorded.

**A child orchestrator on one epic** (what its prompt asks for; the gateway
does not enforce these steps):

| From | To | When |
|---|---|---|
| starting | dispatching | It connects as a planner under its parent. |
| starting | stopped | The epic has nothing ready. |
| dispatching | waiting | Every ready ticket has a worker. |
| waiting | dispatching | A ticket of the epic becomes ready. |
| waiting | stopped | Nothing is ready and nothing is in flight. |

**A launched process's log and stop in the pane**: browsing, log open, confirm
stop, stopping. The keys are in [PANE.md](PANE.md).

**A kept run** (one keeper on one board):

| From | To | When |
|---|---|---|
| off | watching | `keep` is started, and no live keeper is on the board. |
| off | off | `keep` is started, and a keeper is alive: `already_kept`, or exit code 1 from the command. |
| watching | watching | A tick: a ticket is ready and there is room. A worker is started. |
| watching | watching | A tick: a launched worker exited, its ticket's claim is a minute past the lease, and starts are left. A worker is started again. |
| watching | watching | A tick: a launched worker exited and no starts are left. The ticket is given up on. |
| watching | watching | A tick: a launched worker exited with its ticket not done. One `ended:` line says how, with its log's last line. |
| watching | watching | A tick: the second worker in a row on a ticket ended within 10 seconds of its start. The ticket is given up on. |
| watching | stopped | A tick: nothing is ready and nothing is in flight (`drained`). It exits 4 when a ticket was given up on. |
| watching | stopped | The time limit is reached (`time_up`). |
| watching | stopped | The owner stops it (`signal`). |

`stopped` is final for that keeper. Two more ends are not in the table: a
keeper started with `--once` stops after its one tick (`once`), and a keeper
killed outright writes no stop and is reported as `died`. A keeper started
after any of them is a new run, from off.

**A ticket in a kept run.** As above, `launched` and `stale` are not board
states. Nor is `needs owner`: the ticket stays approved or `executing`, and is
listed under `gaveUp`.

| From | To | When |
|---|---|---|
| ready | launched | The keeper starts a worker: starts are left. |
| ready | needs owner | A tick finds it ready with no starts left. |
| ready | needs owner | A tick finds it ready after its last two workers each ended within 10 seconds of their start. |
| launched | executing | The worker claims it. |
| launched | ready | The worker exits before claiming. The keeper prints an `ended:` line. |
| executing | done | The worker completes it. |
| executing | failed | The worker reports failure. |
| executing | stale | The worker dies. |
| stale | stale | A tick: the claim is not yet a minute past the lease, or the last start was not counted and the claim is not yet one more lease older. |
| stale | launched | The lease and a minute have passed and starts are left: the keeper starts a worker again. |
| launched | executing | The new worker's `task_claim` takes the claim over. The start is counted. |
| launched | stale | The worker ends and the claim was not taken over: the server refused it, or the worker never asked. The start is not counted. |
| stale | needs owner | The lease and a minute have passed and no starts are left, or its last two workers each ended within 10 seconds of their start. |

`needs owner` is final for the run: that keeper does not start the ticket
again, and neither does one that continues from it.

## Known limits

- **Real runs cover the `claude` worker only.** Real `claude -p` workers ran
  on the built-in command line on 2026-12-06 (`scripts/token-live.ts`, rows in
  `bench/live.tsv`, TDM-94 and TDM-107). The `codex` built-in and a child
  orchestrator (`epic`) have not run with a real agent, and the open points
  under "What the built-ins do not pass" stay open. Every test starts a fake
  harness.
- **Until TDM-115 a real worker could not run anything in its worktree.**
  The live bench (`scripts/token-live.ts`) passed its own `--add-dir`, so
  its runs never showed that the built-in did not. The first runs without
  it, the five OneCopy workers of 2026-12-07 (board GVK34JKR, logs in
  `~/.tandem/launches/GVK34JKR/`), wrote their code and landed it unrun:
  every `cd`, git and Python call in the worktree waited on an approval. The
  fix has not run with a real agent yet.
- **A keeper restarting a real agent is unproven.** Every keeper test, and
  `scripts/keep-run.mjs`, uses a fake harness. What a real agent does when it
  is started a second time on a half-done ticket is not known.
- **A launched agent runs headless.** It cannot ask the owner a question or
  wait for an approval, and it has the permissions its harness command gives
  it.
- **Tandem does not sandbox the process.** It runs as the owner's user, in the
  launch folder, with the gateway's environment.
- **A keeper does not sandbox a worker and does not cap what it spends.** What
  it limits is counts: `maxStarts` per ticket, `maxProcesses` at once, and the
  run's time with `--for`. It does not read a worker's tokens or cost, and a
  worker that runs for hours with heartbeats is never stopped by it. With no
  `--for` a keeper has no time limit.
- **The limits are not a security boundary.** They stop runaway launching by
  mistake. An agent with a shell can start any program, and can edit
  `harnesses.json`.
- **The command line is readable on the machine.** The prompt (board code,
  ticket, parent agent id) and the MCP entry are arguments of the process, so
  other users of the machine can read them. `TANDEM_TOKEN` and the `session`
  handle are not among them.
- **Two starts at the same instant can exceed the per-board limit by one.**
  Two gateways that both read `state.json` in the moment between the other's
  last read and its rename both pass the limit check. There is no lock.
- **A ticket is still listed between the launch and the claim.** It is still
  approved, and `queue_next` still lists it with its `handoff`. Its row says
  `launched` with the process's name, and `agent_launch` refuses a second
  process for it (`already_launched`). Nothing stops an agent from claiming it
  first: the launched worker then stops on its lost claim.
- **The gateway assumes a 15-minute claim lease.** It cannot read the
  server's `CLAIM_TTL_MINUTES`. With a longer lease on the server (or expiry
  off), a relaunch is accepted here and the worker's claim is refused there:
  the process starts, stops without working and leaves a row. With a shorter
  one, `agent_launch` keeps answering `not_ready` until 15 minutes. The age is
  counted in whole minutes, rounded, so the gateway can call a claim stale up
  to 30 seconds before the server does. `TANDEM_CLAIM_LEASE_MINUTES` in the
  gateway's environment sets the gateway's number. Nothing checks it against
  the server's.
- **A keeper restarts a ticket 30 seconds or more after the server would let
  its claim go.** It waits one whole minute past the lease as the gateway
  counts, so that the rounding above cannot start a worker the server
  refuses. At the default interval the restart is within a minute of the
  lease's end. This holds when the gateway's lease is the server's. The two
  clocks are not compared: a gateway on another machine whose clock is more
  than 30 seconds ahead of the server's can still start a worker early. That
  start is not counted, and the next one is a lease later.
- **On a server with a longer lease, a keeper starts one refused worker per
  gateway lease.** It cannot read `CLAIM_TTL_MINUTES`. A restart the server
  refuses is not counted and the ticket is not given up on, and the keeper
  tries again one gateway lease later, until the server's lease is over.
  Each such worker is a process that connects, is refused and stops. Set
  `TANDEM_CLAIM_LEASE_MINUTES` to the server's number to have none.
- **A restart that never asks for the claim is not counted either.** The
  keeper cannot tell a worker the server refused from one that ended before
  its `task_claim`: both leave the claim as it was. For a ticket left
  `executing` whose agent CLI starts and exits every time, `maxStarts` does
  not end the restarts. The keeper starts one worker per gateway lease for
  it (4 an hour by default) until the ticket moves, the time limit is
  reached or the owner stops the keeper. A command that cannot be started at
  all (`spawn_failed`) is counted, as before. One more case reads the same:
  on a server whose lease is not over, a worker that registers under the
  dead holder's own name has its `task_claim` answered as a repeat of the old
  claim, and the claim's time does not move until that worker's first
  `task_progress`. If it dies before that, its start is not counted.
- **A start not yet taken off the count is lost with its keeper.** The keeper
  holds what it needs for that in memory. When it stops between a restart
  and the tick that sees that worker gone, the start stays counted, also for
  a keeper that continues from it.
- **A relaunched worker that never claims is not flagged.** Its row reads
  `running`, because the quiet claim is older than the process and so not its
  own. The ticket's `inFlight` row still says `staleClaim`, and
  `agent_launch` refuses a second process while that one is alive.
- **A child orchestrator's epic is enforced for `agent_launch` only.** Its
  gateway refuses a ticket outside its epic (`outside_epic`). Its prompt is
  what keeps it from dispatching such a ticket to its harness's own subagents.
- **A launched epic does not pick up a ticket left `executing`.** A child
  orchestrator reads `queue_next`, which does not list it. The ticket is
  launched again by name, with `task`. A keeper does not pick it up either
  while that orchestrator is alive: it leaves the epic's tickets to it.
- **A stale claim nobody launched holds a kept run open.** The keeper does not
  restart it and does not stop for it. The run ends at the time limit. With
  no `--for` it goes on until the ticket moves or the owner stops the keeper.
  The same holds for an approved ticket somebody holds and does not work, and
  for a live launched process whose claim went quiet.
- **A ready ticket whose start is refused holds a kept run open too.** A
  refusal other than `spawn_failed` (for example `bad_agent_line` or
  `unknown_harness`) is not counted as a start. The keeper tries the ticket
  on every tick, prints the refusal once and never gives it up.
- **A keeper that was killed outright can read as alive.** It writes no
  `stopped`, so `keep.json` keeps its pid. When the operating system gives
  that pid to another process, `board_status` and the pane report a live
  keeper and `keep` answers `already_kept`, until that process ends or the
  owner removes `keep.json`. The pane's stop checks the process's start time
  before it signals. Nothing else does.
- **Starting a keeper by hand resets the counts.** `tdm keep` without
  `--continue` begins every ticket at zero starts, also one the last keeper
  gave up on. `agent_launch` with `keep` always continues. Counts are not
  carried over from a keeper that ended 24 hours ago or more, or that had
  another scope.
- **A keeper does not wait for an approval.** It stops as `drained` when
  nothing is ready and nothing is in flight, with proposed tickets on the
  board or not. Something has to start it again after the approval.
- **A keeper the owner starts writes no `keep.log`.** Its lines are in its
  terminal only. `keep.log` is appended to and never trimmed.
- **The HTTP gateway cannot start a keeper** (`keep_unavailable`). One is
  started with `tdm keep` on the machine that runs the agents.
- **The exit code is known only to the gateway that started the process.** If
  that gateway has ended, the row says `exited` with no code.
- **A reused pid can make a dead row read as alive.** This applies only to
  rows whose gateway is gone, and lasts until the other process ends. Stop
  checks the process's start time with one `ps` call before it signals.
- **Stop sends SIGTERM only.** It goes to the process group, and to the pid
  alone when the group cannot be signalled. There is no SIGKILL: a process
  that ignores the signal stays `stopping`.
- **Stopping blocks the pane for up to 2 seconds.** The `ps` call is
  synchronous and has a 2-second time limit.
- **There is no way to launch from the pane.** It shows, tails and stops. It
  starts no keeper.
- **No tool stops a launched process or a keeper.** Stopping is the owner's:
  `T` in the pane on the process's row or on the keeper's line. A keeper also
  stops on Ctrl-C in its terminal, and on SIGINT or SIGTERM from anywhere.
- **Launched processes and the keeper are this machine's.** `state.json` and
  `keep.json` are in this machine's data dir, so `board_status` and the pane
  on another machine do not show them, and a keeper on another machine is not
  seen by `already_kept`.
- **A broken `harnesses.json` is quiet.** What was not used is reported only
  in an `unknown_harness` refusal.
- **Each CLI's headless flags change between releases.** The built-in
  templates are the part to recheck.
