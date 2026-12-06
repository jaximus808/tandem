# Launching agents: `agent_launch`

The orchestrator the owner is talking to calls `agent_launch`. Tandem starts a
separate headless process in the harness the call names (an agent CLI such as
`claude` or `codex`). That process connects to the same board under the caller,
claims its own ticket and completes it.

Tandem never launches on its own: a process starts only when an agent calls the
tool. The launcher never claims or completes for the process, and its `session`
handle is in nothing the process is given.

Only the gateway changes (`apps/mcp-gateway/src/launch/`). The server, the
schema and the board are untouched. The tool is on the default surface
([TOOLS.md](TOOLS.md)). It is on by default on a local stdio gateway and off on
the HTTP gateway (see "Limits and switches").

No real agent has been run through it yet. Every test uses a fake harness (a
small node script). The built-in commands below were written against the
`--help` output of claude 2.1.334 and codex-cli 0.172.0. See "Known limits".

## The two forms

One call starts one process. Pass exactly one of `task` and `epic`.

| Param | Notes |
|---|---|
| `task` | For a worker: one ticket, by ref (`TDM-12`, `#12`, `12`) or uuid. It must be one `queue_next` lists as ready, or one left `executing` whose claim is past its lease (see "A relaunch"). |
| `epic` | For a child orchestrator: one approved epic, by id, by its whole title, or by a piece of a title only one epic has. Not together with `task`. |
| `harness` | The agent CLI to run it in: `claude`, `codex`, or a name the owner defined. A name, never a command. Left out: the ticket's `Agent:` line, else `claude`. |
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
place of `ticketId`.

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
until 15 minutes. The owner's release on the board works at any time.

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
The one exception is a `spawn_failed` for a command that could not be started:
it leaves an `exited` row with the reason, and a line in the log.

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

## Who decides what

- **The orchestrator** decides whether to launch and what: which ticket or
  epic, and whether to use `agent_launch` or its harness's own subagents.
- **The ticket's `Agent:` line and the call's arguments** decide the harness
  and the model.
- **The owner and the gateway** decide the limits: the owner in
  `harnesses.json` and the gateway's environment, the gateway by enforcing
  them. An agent cannot change either from a tool call.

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
3. `claude`, with the call's `model` or none.

The answer's `chosenBy` says who picked, and is there only for a ticket that
has a line:

| `chosenBy` | Meaning |
|---|---|
| `ticket` | The line picked the harness and the model. |
| `argument` | The call's `harness` did. The line was not used. |
| `ticket+argument` | The line picked the harness, the call's `model` the model. |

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
claude -p <prompt> --permission-mode acceptEdits [--model <model>] --allowedTools mcp__tandem <worker tools> --mcp-config <mcp_json>
```

`<worker tools>` is the list `CLAUDE_WORKER_TOOLS` in `harness.ts`, each one
argument:

```text
Read Edit Write
Bash(git add:*) Bash(git commit:*) Bash(git status:*) Bash(git diff:*) Bash(git log:*)
Bash(pnpm install:*) Bash(pnpm run:*) Bash(pnpm test:*) Bash(pnpm build:*)
Bash(npm install:*) Bash(npm ci:*) Bash(npm run:*) Bash(npm test:*)
Bash(go build:*) Bash(go test:*)
Bash(ls:*) Bash(cat:*) Bash(grep:*)
```

`codex`:

```text
codex exec [-m <model>] -c mcp_servers.tandem.command=<mcp_command> -c mcp_servers.tandem.args=<mcp_args> [-c mcp_servers.tandem.env=<mcp_env>] <prompt>
```

A part in square brackets is passed only when it has a value: the model flag
when the launch has a model, and the `env` flag when there is an environment
to pass. In a launch there always is one, because the depth is always set.

- `claude`: `--permission-mode acceptEdits` accepts file edits.
  `--allowedTools` lists what the agent may do without a permission prompt,
  which nobody could answer in a headless run: the Tandem tools
  (`mcp__tandem`) and the worker tools above.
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
  `status`, `diff` and `log`; build and test with pnpm, npm or go; and `ls`,
  `cat` and `grep`. Each `Bash(<prefix>:*)` allows a command that starts with
  that prefix, and claude checks each part of a compound command (`a && b`)
  on its own.
- Everything else is refused: `git push`, `fetch`, `pull`, `reset`,
  `checkout` and every other git command, `curl`, `wget`, `npx`,
  `npm publish`, `pnpm exec` (it runs any command on the PATH), `rm`. The
  package runners and `go` are the only network access, to fetch
  dependencies. A ticket whose work needs another command needs it allowed in
  the owner's settings, or an owner's `claude` entry in `harnesses.json`.
- The Codex built-in passes no sandbox flag, so the owner's own codex config
  decides what the agent may write. With a config that does not allow writes,
  a Codex worker cannot write files.
- An owner who wants other flags writes a harness of his own in
  `harnesses.json`. An entry named `claude` or `codex` replaces the built-in.

Both built-ins are untested with a real agent. Three things their `--help`
output does not show, and so are unproven until a real run: that
`mcp__tandem` allows every tool of the server, that claude prefers this
`tandem` entry to one of the same name in the project's own MCP config, and
that codex accepts an inline table for `env`. Each CLI's headless flags change
between releases, so recheck the templates against `claude --help` and
`codex exec --help` when a launch stops working.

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
| `harnesses` | An object: harness name to `{ command, args }`. |
| `command` | The program to start. Required. |
| `args` | A list. An entry is a string (one argument) or a list of strings (a segment: several arguments that belong together). It must use `{prompt}` somewhere. |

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

- A segment is left out whole when a placeholder in it has no value. That is
  how `["--model", "{model}"]` disappears when no model was named. Outside a
  segment, a placeholder with no value becomes empty text.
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
  not a whole number of 1 or more is ignored and the limit is 3.
- What was not used is said in one line, and that line appears in one place:
  the `reason` of an `unknown_harness` refusal. Nothing else reports it.

## Limits and switches

The gateway enforces these. They count every gateway on the machine that uses
the same data dir, because a child orchestrator's gateway writes the same
`state.json`.

| Limit | Rule | Refusal |
|---|---|---|
| Live processes per board | At most `maxProcesses` (default 3). A process being started counts. | `at_limit` |
| One live process per ticket | A ticket with a live launched process is not launched again. | `already_launched` |
| One live orchestrator per epic | An epic with a live child orchestrator is not launched again. | `epic_already_launched` |
| One dispatcher per epic | While a child orchestrator is alive on an epic, only its own gateway launches that epic's tickets. Its launcher and every other gateway are refused. | `epic_already_launched` |
| A child orchestrator's own epic only | A child orchestrator launches tickets of the epic it was launched for. A ticket of another epic, and a ticket in no epic, are refused. | `outside_epic` |
| Depth | See below. | `too_deep` |

Depth is the launching process's own depth, read from `TANDEM_LAUNCH_DEPTH` in
its gateway's environment:

| Depth | Who | May launch |
|---|---|---|
| 0 | The main orchestrator (the variable is not set). | Both forms. |
| 1 | A child orchestrator. | Workers only (`task`), for its own epic's tickets. |
| 2 | Every launched worker. | Nothing. |

A worker is started at depth 2 whoever launches it. A child orchestrator is
started at its launcher's depth plus 1.

These limits stop runaway launching by mistake. They are not a security
boundary: an agent with a shell can already start any program.

### Turning it off

`TANDEM_LAUNCH=0` (or `false`, `off`, `no`) in the gateway's environment turns
launching off. For Claude Code:

```bash
claude mcp add --scope user tandem -e TANDEM_LAUNCH=0 -- npx -y @jaximus/tandem-mcp
```

With it off:

- `agent_launch` is not advertised. It is still routed, and a call answers
  `launch_off`.
- Queue rows carry no `agent`, and proposals no `agentWarnings`. A row still
  carries `launched` while a process for its ticket is alive.
- `board_status` still shows the `launched` block. Turning launching off does
  not end a process that is already running.

### The HTTP gateway

On the HTTP gateway (`apps/mcp-gateway/src/http.ts`) launching is off unless
the host's owner sets `TANDEM_LAUNCH=1` in its environment. A launch starts a
process on the machine the gateway runs on. For the stdio gateway that is the
caller's own machine. The HTTP gateway serves clients from other machines, so
launching there is the host owner's decision. When `TANDEM_LAUNCH` is not set,
the HTTP gateway gives it the value `http` at start, which reads as off.

### Settings

Every environment value the feature reads or sets.

| Variable | Who sets it | What it does |
|---|---|---|
| `TANDEM_LAUNCH` | The owner, in the gateway's environment. The HTTP gateway sets it to `http` when it is not set. | `0`, `false`, `off` or `no` turns launching off. `http` reads as off. Anything else, or not set, is on. |
| `TANDEM_LAUNCH_DEPTH` | The launching gateway, for the process it starts. | The process's depth: `2` for a worker, the launcher's depth plus 1 for a child orchestrator. The child's gateway reads it for the depth limit. Not set means 0. |
| `TANDEM_LAUNCH_EPIC` | The launching gateway, for a child orchestrator only. | The epic's id. The child's gateway reads it: it alone may launch that epic's tickets while it is alive, and it launches no ticket outside that epic (`outside_epic`). It is removed from a worker's environment. |
| `TANDEM_PARENT_AGENT_ID` | The launching gateway. | The agent id of the launcher. Nothing in the gateway reads it: the prompt carries the same id as `parentAgentId`. It is removed when the launcher has no agent id. |
| `TANDEM_DATA_DIR` | The owner. | Where `harnesses.json` and `launches/` are. Default `~/.tandem`. Passed on to the child. |
| `TANDEM_VCS_REPO` | The owner. | The launch folder, when set. Otherwise the gateway's working directory. The process starts in that folder's root (see "Where state lives"). |
| `API_URL`, `PUBLIC_URL`, `TANDEM_VCS` | The owner. | Copied into the child's Tandem MCP entry when set, so the child's gateway talks to the same server with the same settings. |
| `TANDEM_TOKEN` | The owner. | Never copied into the MCP entry. The child process inherits it with the rest of the gateway's environment. |

The three launch values are written in two places: the child's Tandem MCP
entry and the process's own environment. The MCP entry is the one that counts,
because the gateway that enforces the limits is the one the agent CLI starts.

## Refusals

Every refusal answers `{ launched: false, refusal, reason, _next }`. The codes
are stable. The rows are in the order the checks run: the first four for every
call, then the `task` rows or the `epic` rows, then the rest. The first check
that fails answers.

| `refusal` | When | What `_next` tells the caller |
|---|---|---|
| `launch_off` | `TANDEM_LAUNCH` is `0`, `false`, `off` or `no`, or this is the HTTP gateway without `TANDEM_LAUNCH=1`. | Do not retry. Dispatch with the harness's own subagents, or tell the user launching is off here. |
| `too_deep` | The caller is a launched worker (depth 2), or it is a child orchestrator (depth 1) and the call is the `epic` form. | Do not retry: nothing changes the depth. A worker does its own ticket. A child orchestrator launches its tickets one at a time with `task`, or uses its own subagents. |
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
| `unknown_harness` | No harness has that name, whether the call or the ticket's `Agent:` line gave it. The `reason` lists the harnesses that exist. | Call again with one of those names as `harness`, or with none for `claude`. A new harness is the owner's to define in `harnesses.json`. |
| `bad_board_code` | The session's board code is not a board code. | `canvas_connect` with the board's code again, then retry with the new `session`. |
| `already_launched` | A launched process for this ticket is still alive. | Do not launch it again while that process is alive. `board_status` shows where the ticket stands. The path of the live process's log follows. |
| `epic_already_launched` | `epic` form: a launched orchestrator for this epic is still alive. `task` form: the ticket's epic has a live orchestrator that is not the caller. | That orchestrator dispatches this epic's tickets. While it is alive, do not launch the epic again and do not launch, claim or work its tickets. The path of its log follows. |
| `at_limit` | As many launched processes are alive on this board as `maxProcesses` allows. | Wait for a launched worker to finish its ticket, then call again. The limit is the owner's: do not work around it. |
| `state_unavailable` | The board's `state.json` is not valid launch state, or the launch folder could not be read or written. | Tell the user: the file is the owner's to fix or move away. Until then dispatch with the harness's own subagents. |
| `spawn_failed` | The command could not be built or started (for example, the CLI is not installed or not on `PATH`). | Tell the user the command could not be started. Try another `harness`, or dispatch with the harness's own subagents. |

Notes on the order:

- `launch_off`, `too_deep` and `bad_target` answer before any read of the
  board.
- For a ticket, `outside_epic` answers first, before the ticket's state, its
  `After:` line or its harness is looked at. Then `human_ticket` answers
  before `not_ready`. A line that says `human` refuses whatever the call
  names.
- An executing ticket past its lease is not held against an `After:` line: it
  was already started once.
- `After:` lines hold a ticket back only with `TANDEM_VCS` on, as in
  `queue_next` ([VCS.md](VCS.md), "Order").
- At the start itself the order is `bad_board_code`, `bad_model`, `too_deep`,
  `outside_epic`, `already_launched`, `epic_already_launched`, `at_limit`,
  `state_unavailable`, `spawn_failed`. The limit check and the write of the new row are one write
  of `state.json`, so a start in progress counts against the limit.

## Where state lives

Per board, in the Tandem data dir (`~/.tandem`, or `TANDEM_DATA_DIR`):

```text
~/.tandem/launches/<CODE>/state.json    one row per launched process
~/.tandem/launches/<CODE>/<name>.log    that process's stdout and stderr
```

`state.json` is the only interface to `board_status` and to the pane. Both
files are created with mode `0600`. The folder is created with the process's
default mode.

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
  runs in, else the launch folder itself. With ticket worktrees on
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
stops a launched process.

## When a process dies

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

**One `agent_launch` call**: called, then `refused` (any row of "Refusals") or
`started`. Both are final. For the `epic` form the steps between are: the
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

## Known limits

- **No real agent run has been done yet.** Every test starts a fake harness.
  The built-in commands for `claude` and `codex` are unproven until the first
  real run, including the three points under "What the built-ins do not pass".
- **A launched agent runs headless.** It cannot ask the owner a question or
  wait for an approval, and it has the permissions its harness command gives
  it.
- **Tandem does not sandbox the process.** It runs as the owner's user, in the
  launch folder, with the gateway's environment.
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
  to 30 seconds before the server does.
- **A relaunched worker that never claims is not flagged.** Its row reads
  `running`, because the quiet claim is older than the process and so not its
  own. The ticket's `inFlight` row still says `staleClaim`, and
  `agent_launch` refuses a second process while that one is alive.
- **A child orchestrator's epic is enforced for `agent_launch` only.** Its
  gateway refuses a ticket outside its epic (`outside_epic`). Its prompt is
  what keeps it from dispatching such a ticket to its harness's own subagents.
- **A launched epic does not pick up a ticket left `executing`.** A child
  orchestrator reads `queue_next`, which does not list it. The ticket is
  launched again by name, with `task`.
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
- **There is no way to launch from the pane.** It shows, tails and stops.
- **No tool stops a launched process.** Stopping is the owner's, with `T` in
  the pane.
- **Launched processes are this machine's.** `state.json` is in this machine's
  data dir, so `board_status` and the pane on another machine do not show
  them.
- **A broken `harnesses.json` is quiet.** What was not used is reported only
  in an `unknown_harness` refusal.
- **Each CLI's headless flags change between releases.** The built-in
  templates are the part to recheck.
