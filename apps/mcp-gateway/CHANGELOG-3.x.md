# Changelog — @jaximus/tandem-mcp (2.0.1 to 3.9.2)

This package is now `tdmcli`: see [CHANGELOG.md](CHANGELOG.md). These entries are
kept as they were written, so they use the old package name and the old
`tandem-mcp` command.

## 3.9.2 (2026-12-04)

No server release: it runs against v0.2.2. Gateway only: no schema change and
no change in behaviour. This release changes what Tandem says it is.

- The MCP server's instructions no longer open with "Tandem is a shared task
  board humans and agents co-edit." They open with "Tandem checks agent
  commits by script before they land." The rest of the instructions is
  unchanged.
- The pane's home screen shows "Trust the code your agents write." under the
  wordmark.
- The snippet `setup` appends to `CLAUDE.md` describes a Tandem board as the
  place that holds the agents' tickets, where a script checks each commit a
  ticket finishes against your rules before it lands. A snippet `setup`
  already wrote is not rewritten.
- The package and registry descriptions and this package's README say the
  same.
- The repo's [README](../../README.md) is rewritten around the landing page,
  and [MANIFESTO.md](../../MANIFESTO.md) is new.

## 3.9.1 (2026-12-04)

No server release: it runs against v0.2.2. Gateway only: no schema change.

- Fixed: a ticket could be marked done without landing. When two agents
  claimed in the same repo in the same second, one claim's write of the
  ticket's landing branch to the repo's git config could fail (git does not
  wait for its config lock) and the failure was ignored. The ticket then had
  a worktree and no record, and `task_complete` completed it without landing
  and without saying so. The write is now tried again while the lock is held,
  and a write that still fails is an error in the claim answer.
- `task_complete` no longer passes over a ticket's worktree. A ticket with
  its Tandem worktree and no record lands on its epic's branch, and the
  result says the record was missing. If no branch is recorded for the epic,
  or the repo has settings in `repos.json`, the completion is refused as
  `blocked` and the ticket stays executing. A ticket with a record and no
  worktree completes with `Nothing landed: ...` in its result.
- Fixed: an epic's first claims, made in the same second, could put one epic
  on two branches (`tandem/<epic>` and `tandem/<epic>-<id>`). The first claim
  now chooses the name under a lock folder in the repo's git dir
  (`tandem-first-use.lock`).
- Fixed: a claim ran `git worktree prune`, which could remove the entry
  another claim was in the middle of making, so that claim made no worktree.
  A claim now clears only its own ticket's stale entry, and only when git
  reports one.
- [docs/VCS.md](../../docs/VCS.md) has two new sections: "A ticket is never
  completed past its worktree" and "Claims at the same moment".

## 3.9.0 (2026-12-03)

No server release: it runs against v0.2.2. Gateway only: no schema change.
Pane changes only: the MCP tools answer as before.

### The pane says what an approved ticket is waiting for

- The pane no longer shows the word `approved` for where work stands. A
  ticket an agent can take now reads `ready`. One whose `After:` lines name a
  ticket that is not done reads `waits on TDM-n`, and `blocked by TDM-n` when
  that ticket failed, was rejected or is not on the board. An approved task
  of your own reads `todo`.
- An approved epic's heading reads `in motion` (a ticket of it is
  executing), `ready` (work left, nobody on it) or `finished` (every ticket
  is). Before, all three read `approved`.
- The counts under an epic use the same words (`1 ready · 2 waiting`), and
  so do a ticket open in full, a plan's heading and ticket list, the
  Behaviour heading, FLOW's chips and the app chart's legend.
- The server, the web board and the MCP tools keep the word `approved`. So
  do the pane's lines about what a key does: `A` approves, `M` sends back to
  proposed.

### The pane opens beside every session, not once per folder

- **Before:** when an agent connected, the pane was not opened if any live pane
  existed for the same folder, in any terminal tab. With several sessions in
  one folder, each in its own tab, only the first got a pane. The others got
  none, and the connect answer told the agent to say "the Tandem pane already
  open beside this session shows the board", which was not true.
- **Now:** only a pane in the session's own tab or window counts. A pane an
  opener starts is given `--beside KEY` (the opener's terminal, from its
  environment) and writes it to its presence file; a session looks for a pane
  with its own key. In tmux and Ghostty the terminal is also asked what is in
  the agent's window or tab, so a pane started there by hand counts and is
  not doubled. Two sessions in one folder in two tabs get a pane each.
- The same rule holds for `pane --open`, `up`, `open` and `setup`. `up` and
  `open` now say `already open beside this terminal`.
- The presence file has a new optional field, `beside`. Panes started by an
  older version have none; they are still found in tmux and Ghostty by their
  marker or title.

### The pane asks for a `y` only where an act is hard to put back

- `M` then a number moves the ticket at once. The note prompt and the `y`
  after it are gone from that path. `n` on the list of moves asks for a note
  first, and Enter there sends the move. A `y` is still asked for before
  three kinds of move: one on a ticket an agent holds, one on a done ticket
  (its result is cleared), and any move of an epic (its tickets move with
  it).
- `A` on one proposed ticket approves it at once, and so does `y` on a
  held-back ticket's card. An epic, several picked tickets, and `Y` (which
  also saves a rule) are still asked about.
- `X` on one proposed ticket: Enter on the typed reason rejects it. An epic,
  several picked tickets, and `N` on a held-back card (which also saves a
  rule) are still asked about.
- `R` in the board list: Enter on the new name renames the board.
- A note changed in your editor is saved when the editor closes. The check
  against the server stays: a note that changed there is not overwritten,
  and your text is kept in its file.

## 3.8.1 (2026-12-02)

No server release: it runs against v0.2.2.

- Fixed: a keeper started as `tdm keep` gave each worker `tdm` as its Tandem
  MCP server, which is the pane. No worker could reach the board, each ticket
  used its 3 starts in about two minutes and the keeper gave up on all of
  them. `tdm` now names `tandem-mcp`'s own file as the script to start again,
  so a worker's server, a keeper started from an agent and a hook written by
  `tdm init` all run the real program. `tandem-mcp keep` and `agent_launch`
  `keep` did not have the fault.

## 3.8.0 (2026-12-02)

No server release: it runs against v0.2.2. Gateway only: no schema change.

### The pane shows what is in motion first

- The Board lists the epics with a ticket executing first, then your own
  todos, then every other epic (proposed, approved with work left, finished,
  rejected), then the tickets outside an epic. An epic with some tickets done
  and none executing no longer ranks with the ones being worked. With nothing
  executing your todos are first, as before.
- The selection starts on the first executing ticket of the first epic in
  motion. With none in motion it starts on the first unfinished epic.
- Behaviour draws the machine of the newest charted epic with a ticket
  executing when the selection names no charted epic. The selection still
  wins on a charted epic.
- Behaviour's heading names the state of the plan it shows: `in motion ·
  TDM-n`, `waiting on you`, `approved`, `finished` or `rejected`. On a plan
  that is not in motion it adds `in motion: <title>` for the epic that is.
- The machine is drawn whenever the Board can keep 8 rows of its list beside
  it, for any plan. A machine too tall for the rows left is cut at the bottom
  with `↓ N more lines · tab to Behaviour, then j/k scrolls`. Before, the
  machine gave way to its heading line unless the Board kept its whole list
  or half the free rows.

### Keeping a run going

- `tandem-mcp keep` (`tdm keep`) is the keeper of one board: a process with no
  model in it. On each tick it starts a worker for every ready ticket while
  there is room, and starts one again for a ticket whose launched worker
  exited and whose claim is a minute past the lease. It stops when nothing is
  ready and nothing is in flight (`drained`), at its time limit, or on SIGINT
  or SIGTERM. It claims, completes, fails and releases nothing. Flags:
  `--code`, `--epic`, `--for`, `--max-starts`, `--interval`, `--once`,
  `--continue`.
- A ticket is started 3 times at most (`--max-starts`), the first start
  included. After that the keeper leaves it as it is and reports it as
  needing its owner. A start whose command could not be started counts. A
  restart whose worker ended without the claim being taken over does not.
- `agent_launch` takes `keep: true`, with `epic`, `for` and `maxStarts`. It
  starts the keeper detached, with `--continue`, and answers `{ kept: true,
  pid, log, scope, _next }`, so the session that asked can end. Its lines go
  to `launches/<CODE>/keep.log`. New refusals: `keep_unavailable` (the HTTP
  gateway, whose command has no `keep`), `keep_with_task`, `bad_keep_args`,
  `already_kept` and `keep_failed`.
- The keeper's state is `launches/<CODE>/keep.json` in the data dir, mode
  0600: `{ pid, startedAt, scope, until?, starts, gaveUp, lastTickAt,
  stopped? }`. One live keeper per board.
- `board_status` carries `kept` and `_kept` for a board that has or had a
  keeper: whether it is alive, its scope, its last tick, why it stopped
  (`drained`, `time_up`, `signal`, `once`, or `died` for one that was killed)
  and the tickets it gave up on.
- The pane's Fleet shows the keeper as its first row and each ticket it gave
  up on as a red row under it. `T` on the keeper's row stops the keeper and
  nothing else, after asking.
- `TANDEM_CLAIM_LEASE_MINUTES` in the gateway's environment sets the claim
  lease the gateway assumes, in whole minutes. It was the constant 15, and
  that is still the default.
- `scripts/keep-run.mjs` is one repeatable run with a fake harness: three
  tickets, one worker killed with SIGKILL while it holds its claim, and the
  keeper starting that ticket again. No real agent has been run by a keeper.
- The keeper starts a ticket left `executing` again only when its claim has
  had no heartbeat for the lease and one whole minute more, as the gateway
  counts. The gateway counts a claim's age in whole minutes, rounded, so a
  claim reads as stale up to 30 seconds before the server lets it be taken,
  and a keeper that started a worker then lost that start to a refused claim.
  `board_status` and `agent_launch` call a claim stale as before.
- A worker the keeper started for a ticket left `executing` that ended with
  the claim as it was (the same holder, the same last heartbeat) is taken off
  the ticket's count again, with one `start not counted:` line. The keeper
  then waits one more lease before it starts that ticket again. So a server
  whose lease is longer than the gateway assumes does not get a ticket given
  up on. Known limit: a worker that ends before it asks for the claim looks
  the same, so such a ticket is restarted once per lease and `maxStarts` does
  not end it. `docs/LAUNCH.md`, "Known limits", has the rest.

## 3.7.0 (2026-12-02)

No server release: it runs against v0.2.2.

### The pane

- An epic that starts without you is announced by a pop-up over whatever is on
  screen: `NEW EPIC STARTED`, its title, who proposed it, what it does, its
  ticket counts and what it changes (the state machines its tickets plan, or
  its ticket titles). Enter opens the plan; any other key closes the pop-up.
  Several starts queue. The bell rings once (`--quiet` turns it off). This
  replaces the plan opening by itself, which happened only when nothing was
  waiting on you.

### Agents are told which epics started

- `queue_next`, `queue_wait`, `context_get` and `board_status` carry
  `started` for a registered agent: the epics in flight it has not been told
  of, each `{ epicId, title, by, tickets, intent, changes }`. A session's
  first read lists every epic in flight; later reads list the ones approved
  since. Once per session per epic; no key when nothing is new.
- `task_get` carries `alsoInFlight`: the other epics being worked on the
  board, 3 at most, so a worker knows what else is changing around its ticket.

### A finished epic gets a shipped map, computed from git

- The `task_complete` that finishes an epic computes the epic's shipped map
  and writes it as one note in the board's `Shipped` tab: its ship state (`not
  committed`, `committed, not pushed`, `pushed, in no release`, `released in
  <tags>`), each ticket's commits, what changed by area, the state machines
  the tickets state against the ones they planned, tests and docs, and checks.
  No agent writes it; the same history gives the same text. The epic's
  `epicSummary` is quoted last and labelled. The answer carries `shipped: {
  made, noteId, state, tickets, commits, files }`, or `made: false` with the
  reason (no project folder, no repo); the completion succeeds either way.
- `tandem-mcp shipped [EPIC]` computes it again and rewrites the same note, so
  the ship state is current after a push or a release. `--print` prints it and
  writes nothing; `--list` lists the finished epics.

## 3.6.0 (2026-12-02)

Paired server release: v0.2.2. The gateway runs against v0.2.1 too; the two
approval fixes below marked (server) need v0.2.2.

### What changes when you upgrade, and how to turn it off

Four answers are smaller, and one is a different form. `TANDEM_FULL_TOOLS=1`
gives the old answers back, all four.

- `task_claim` answers `{ claimed, ticketId, title, claim, session }` and
  `task_complete` answers `{ completed: true, ticketId, state, links? }` plus
  what the facade adds (the app chart update, the epic's counts). Neither
  repeats the ticket: its body comes from `task_get`. A refused completion
  answers `completed: false`, so one key reads both.
- `task_get` returns the brief whole (the ticket's body, the linked notes, the
  epic's body) and leaves provenance, timestamps and copies out of the
  ticket's row. A note linked from the ticket and from its epic is sent once.
- `canvas_connect` with `parentAgentId` (a worker's connect) answers
  `{ connected, agentId, name, session }`. A person's connect is unchanged.
- The stdio server's `session` handle is `s_` and 12 characters, kept in the
  process, where it was about 850 characters. The long form is still accepted.
  A short handle the process does not know (it restarted) is refused with the
  instruction to call `canvas_connect` again. `TANDEM_LONG_HANDLES=1` keeps
  the long form. The HTTP gateway is unchanged.

`tandem-mcp init` writes one more file when it sets a project up:
`.claude/agents/tandem-worker.md`. `--no-worker` skips it. A rerun on a
project already set up still changes nothing; `init --worker` adds the file
there.

### Approval

- (server) Approving an epic releases its held tickets, and approving an
  approved epic again releases tickets proposed into it later.
- (server) On an `auto` board a plan is born approved unless it holds
  something back with `requiresApproval`.
- `epic_propose` and `task_propose` ask for a `Statechart:` block on a ticket
  that changes behaviour, and a plan without one says so in its answer.

### The pane

- Held-back tickets of one epic are one decision: one card for the epic, and
  `y` approves the epic. A held-back ticket under no epic keeps its own card.
- An epic waiting on you is shown as its plan, with its description. `A`
  approves a proposed ticket on the Board, your own todos included.
- A plan born approved opens by itself, marked `STARTED`, when nothing waits
  on you.
- Behaviour, the selected plan's state machine, is drawn by each ticket's
  state: solid built, `╍` being built, `┄` planned, with a count
  (`7 of 12 transitions built · 2 being built`).
- Behaviour is inside the Board's box, under the list, and tab stops on it:
  Board, Behaviour, Fleet. Focused, the machine is drawn whole; `j`/`k` scroll
  it, `h`/`l`/`m` change machine, `p` opens the plan.
- The Board lists epics in progress first, then proposed, then approved with
  nothing started, then finished, then rejected.
- The pane reads an open ticket or plan again only when the board shows it
  was written. It read them every 15 seconds before.

### A worker agent for Claude Code

`.claude/agents/tandem-worker.md` is a subagent limited to `Read, Edit, Write,
Bash, Grep, Glob` and the five Tandem tools a ticket takes, so a worker starts
with fewer tool schemas in its context. When the project has the file,
`queue_next` and `queue_wait` put `spawnAs: "tandem-worker"` on each handoff
and `_dispatch` says to spawn workers as that agent type. How much it saves is
not measured: `docs/ORCHESTRATION.md` §9 says how to measure it, and what to
change if a worker comes up without its Tandem tools.

## 3.5.0 (2026-12-02)

### What changes when you upgrade, and how to turn it off

The default surface has a 19th tool, `agent_launch`. An agent that calls it
starts another agent as a separate process on your machine. Nothing starts by
itself: a process starts only when an agent calls the tool.

- Turn it off with `TANDEM_LAUNCH=0` (or `false`, `off`, `no`) in the MCP
  server's env. The tool is then not advertised and a call answers
  `launch_off`.
- On the HTTP gateway it is off unless the host's owner sets `TANDEM_LAUNCH=1`.
- On a board where nothing was launched and no ticket has an `Agent:` line,
  `queue_next`, `queue_wait` and `board_status` answer as in 3.4.1.

### Launching agents: `agent_launch`

Gateway only. It needs no server newer than v0.2.0. Every form, refusal and
limit: `docs/LAUNCH.md`.

- A worker: `agent_launch { task: "TDM-12", harness?, model? }` starts one
  process for one ready ticket. The process connects under the caller, claims
  the ticket itself and completes it. The caller claims nothing and completes
  nothing, and its `session` handle is in nothing the process is given. A
  launched worker that loses its claim stops. It takes no other ticket.
- A child orchestrator: `agent_launch { epic: "<id or title>" }` starts one
  process for one approved epic. It connects as a planner under the caller and
  dispatches that epic's ready tickets until none is ready and none is in
  flight. While it is alive, only its own gateway launches that epic's tickets.
- A relaunch: `agent_launch` with `task` also takes a ticket a dead process
  left `executing`, once its claim has had no heartbeat for 15 minutes and no
  launched process for it is alive. The new worker's own `task_claim` takes
  the claim over. The answer carries `takesOverFrom` and, when a launched
  process for the ticket ended before, `relaunchOf`. Before the 15 minutes the
  answer is `not_ready` with the minutes that remain.
- Harnesses: `claude` and `codex` are built in. Others, and replacements for
  the two, go in `~/.tandem/harnesses.json`, which only the owner writes. A
  call or a ticket names a harness and can never supply a command. A process
  is started from an argv array, never through a shell. The built-ins give the
  process the Tandem MCP server on its command line, so it needs no setup of
  its own. No built-in passes a `--dangerously` flag.
- An `Agent:` line in a ticket body (`Agent: codex`, `Agent: claude sonnet`)
  names the harness and an optional model for that ticket. The call's
  `harness` wins over it. `task_propose` and `epic_propose` answer
  `agentWarnings` for a line `agent_launch` would refuse, and a row of
  `queue_next` or `queue_wait` carries `agent` for a line it would take.
- Limits, enforced in the gateway: 3 live processes per board (`maxProcesses`
  in `harnesses.json`), one live process per ticket, one live orchestrator per
  epic. The main orchestrator launches both forms, a child orchestrator
  launches workers for its own epic only, and a launched worker launches
  nothing. Tickets assigned to a human are never launched.
- A refusal is data, not an error: `{ launched: false, refusal, reason, _next }`
  with a stable code.
- Each process's output goes to `~/.tandem/launches/<code>/<name>.log`, and
  `~/.tandem/launches/<code>/state.json` has one row per process.
- `board_status` gains a `launched` list: each process, what it was launched
  for, whether it is running, stalled or exited, and its ticket's state. A row
  that left work open carries `needsAttention`, a `note` and the `log` path. A
  row of `queue_next` or `queue_wait` carries `launched` while a process for
  its ticket is alive.
- The pane's Fleet shows launched processes, on the agent's card or as a row
  of their own. With one selected, `o` opens the tail of its log and `T`
  (capital) stops it after asking. Stop sends SIGTERM to the process and
  everything it started. See `docs/PANE.md`, "Launched processes".
- A process that dies is reported and nothing is closed for it. Its ticket
  stays `executing` until another agent's `task_claim` takes the claim over or
  the owner releases it. Nothing returns it to the queue by itself.

No real agent run has been done yet with the built-in `claude` and `codex`
templates. Every test starts a fake harness, and the templates were written
against the `--help` output of claude 2.1.334 and codex-cli 0.172.0. A
headless Claude worker is refused any shell command the owner's Claude
settings do not already allow, so a ticket that needs a build or a test run
needs those commands allowed first. The Codex built-in passes no sandbox flag,
so the owner's own codex config decides what the agent may write. Tandem does
not sandbox a launched process, and the limits above are not a security
boundary. The full list is in `docs/LAUNCH.md`, "Known limits".

### Added

- The pane's main view draws one statechart of one plan in a Behaviour
  section, on a board where an epic or one of its tickets carries a chart. `m`
  shows the plan's next machine. See `docs/PANE.md`, "Behaviour".

### Changed

- A worker's `canvas_connect` answer (one that carries `parentAgentId`) no
  longer has the `_surface_url_now` line that tells the agent to give the user
  the board URL. The session the user talks to still gets it.
- `task_get` describes `epic.linked`: the notes and roadmap items linked on
  the ticket's epic, hydrated like the ticket's own. Needs server v0.2.1:
  the server builds the list, and v0.2.0 does not send it.
- `context_get` lists the board's document tabs by name. Needs server
  v0.2.1: the change is in the server, not in this package.

### Fixed

- Escape did nothing in every view of the pane. It works again.
- In the pane, a plan left open on the Board gives way to a newer epic. When
  another epic arrives and the open plan is no longer proposed, the Board
  shows the new plan. A plan that is still proposed stays, and the footer says
  another is waiting.

## 3.4.1 (2026-12-02)

### Fixed

- In Ghostty, the pane opened in whichever tab was in front, not beside the
  session that asked. With several sessions open, one session's pane landed in
  another session's tab. `pane --open` now finds the session's own terminal by
  its tty and splits that one, and gives focus back to where you were. When it
  cannot tell which terminal is the session's, it opens nothing and says why.
  Run on Ghostty 1.4.0 with the session's tab in front; with another tab in
  front it has not been watched.

### Added

- `/tdm` in Claude Code. `tandem-mcp init --pane` now also writes
  `.claude/skills/tdm/SKILL.md`, a skill that opens the pane beside the
  session again after you closed it with `q`. A `tdm` skill of your own is
  kept. See `docs/PANE.md`, "Setup".

## 3.4.0 (2026-12-02)

### What changes when you upgrade, and how to turn it off

The board opens in the terminal by default, not the web page.

- When an agent session started in a terminal connects to a board
  (`canvas_connect` or `canvas_create`), its MCP server opens the pane on that
  board in a split beside the session. Once per session, not when a pane
  already shows for the folder, not for a subagent's connect, not in CI, not
  over SSH without tmux or Zellij. The connect answer gets a `pane` field and
  tells the agent to point you at the pane, with the web URL as the
  alternative.
- `tandem-mcp up`, `open` and `setup` open the pane beside the terminal they
  run in instead of the browser, and say so. `--web` opens the browser; where
  no split can be opened they open the browser as before.
- Turn it off with `TANDEM_PANE_AUTO=0` (or `false`, `off`, `no`) in the MCP
  server's env: no automatic pane, and `up`/`open`/`setup` open the browser.

Terminals: tmux, Zellij, WezTerm, kitty (remote control on), iTerm2, and
Ghostty on macOS. Zellij, WezTerm, kitty and iTerm2 have not been run; VS Code,
Cursor and Apple Terminal cannot be split and get a reason instead. A live pane
writes `panes/<key>-<pid>.json` in the Tandem data dir so other sessions in the
same folder open no second one. While a pane shows, the `tellHuman` line names
it before the board URL. See `docs/PANE.md`, "Opening by itself beside the
agent".

### Workspaces

Gateway only. Git handling for a folder holding several repos, set per repo.
With no settings a repo behaves exactly as in 3.3.0. Setup and limits:
`docs/WORKSPACES.md`.

- A workspace is the folder agents are launched from: one repo, or every repo
  directly inside a plain folder. `tandem-mcp repos` lists them.
- Per-repo settings in `repos.json` in the Tandem data dir: `base`,
  `worktrees`, `name`, `land` (`epic`, `ticket`, `off`), `check`,
  `checkTimeout`, `gate`, `adopt`. Set with `tandem-mcp repos set` or the
  pane's Repos view (`v`), from a real terminal only.
- A ticket names its repos with a `Repo:` line (or paths), and can give a
  check per repo (`Check LARP:`). The claim makes a worktree in each; the
  completion lands one commit in every repo or in none.
- `task_claim` takes `workspace`: a worktree the worker is already in (or a
  list, one per repo) is landed from instead of making one.
- A board belongs to the folder it was used from and is found from any folder
  below it, up to the workspace. There is nothing to link.
- In a workspace folder the proposal check now reads each ticket in the repos
  it names, so a rule scoped to one repo and the detectors apply at proposal.
- `scripts/workspace-run.mjs`: an end-to-end run of all of this against a
  throwaway server and two throwaway repos.

## 3.3.0 (2026-12-01)

Gateway only. It runs against Tandem server v0.2.0; there is no new server
release.

### What changes when you upgrade, and how to turn it off

Ticket worktrees, landing and the decision gate are now ON by default. When
the gateway runs in a git repo that has at least one commit:

- `task_claim` makes a git worktree for the ticket in `<repo>-tandem/`, beside
  the repo, on a branch `tandem-wip/<ticket>`, and returns its path as
  `workspace`. The agent is told to work there.
- `task_complete` squashes that worktree into one commit on `tandem/<epic>`
  (or `tandem/loose` for a ticket with no epic) and then completes the ticket.
  Your checked-out branch is not touched. Merge or push `tandem/<epic>`
  yourself.
- `task_propose` and `epic_propose` hold back a ticket whose text names a new
  dependency, datastore or secret env var, or trips one of your rules, for your
  approval under every policy, including `auto`.
- `queue_next` and `queue_wait` hold back a ticket whose `After:` line names a
  ticket that is not done.

Outside a git repo, in a bare repo, or in a repo with no commits, claim and
complete answer exactly as in 3.2.0.

To keep the 3.2.0 behaviour, set `TANDEM_VCS=0` (or `false`, `off`, `no`) in
the gateway's environment. For Claude Code:

```bash
claude mcp remove --scope user tandem
claude mcp add --scope user tandem -e TANDEM_VCS=0 -- npx -y @jaximus/tandem-mcp
```

### Ticket worktrees and landing (on unless `TANDEM_VCS=0`)

- A claimed ticket gets its own worktree and branch. A worker already in a
  linked worktree can pass it as `task_claim`'s new optional `workspace`
  argument to have it adopted instead.
- Completing a ticket commits what is left in the worktree, squashes it into
  one commit on top of the epic's branch, runs the ticket's `Check:` command
  (or `TANDEM_VCS_CHECK`), and moves the branch by compare-and-swap. An epic
  reads as one commit per ticket with no merge commits.
- A conflict, a failed check or a busy branch answers `completed: false` with a
  `landing` block and says what to do. The ticket stays `executing`.
- Settings: `TANDEM_VCS_REPO`, `TANDEM_VCS_WORKTREES`, `TANDEM_VCS_CHECK`,
  `TANDEM_VCS_CHECK_TIMEOUT_MS`, `TANDEM_VCS_KEEP`. See `docs/VCS.md`.

### Decision gate (on unless `TANDEM_VCS=0`)

- Owner rules live in `~/.tandem/decisions.json`: `deny`, `ask` or `allow`,
  each with a sentence and patterns. Three built-in detectors find a new
  dependency, a new datastore and a new secret-shaped env var.
- At landing, a `deny` refuses the ticket and an `ask` parks it with a question
  for you. Your answer is saved as a rule, so it is asked once.
- At proposal, the same rules and detectors read the ticket text. A ticket with
  a reason is proposed with `requiresApproval: true`. Nothing is refused.
- The claim answer lists your deny and ask rules for the repo as `_decisions`.
- A rejection or a send-back can be turned into a rule, and the pane suggests
  ask rules from what the repo already has.
- New commands: `tandem-mcp decisions` (list and answer questions),
  `tandem-mcp rule` (write a rule, checked against its example and replayed
  over git history), `tandem-mcp rules` (list, `drop`, `restore`).
- `tandem-mcp check` runs the gate over any diff with no ticket, board or
  server: `--staged` (default), `--worktree`, or `<base>..<head>`. It needs no
  flag. `tandem-mcp init --gate` installs a git pre-commit hook and a Claude
  Code Stop hook that run it.
- See `docs/DECISIONS.md`.

### Ticket order (on unless `TANDEM_VCS=0`)

- `After: TDM-41, TDM-42` in a ticket body keeps it out of the ready queue
  until those tickets are done. A ticket whose predecessor failed, was
  rejected, or sits in a cycle is reported as blocked. The propose answer warns
  about `After:` lines it cannot keep.

### Statecharts

- A `Statechart:` block in a ticket body plans a state machine. Proposals with
  a chart get `statechartWarnings` and, against the board's app chart, a note
  of what changes and where tickets collide (on unless `TANDEM_VCS=0`).
- The board keeps one app chart in an `App chart` document tab. A
  `task_complete` whose result states a built chart updates it. This runs with
  the flag on or off, and only for a result that carries a chart.
- `task_get` on a ticket whose body carries a chart also returns the machine as
  the app chart holds it (`appChart`). This runs with the flag on or off.
- New command: `tandem-mcp chart` prints the app chart; `--check` exits 1 on a
  stored machine with an error; `--html [FILE]` writes it as one HTML file.
- See `docs/STATECHART.md`.

### The terminal pane: `tandem-mcp pane` and `tdm`

- `tandem-mcp pane` shows the board in a terminal, live: a title screen, the
  boards on the server grouped by folder, Waiting on you, the Board, the Fleet,
  Recent, Your rules, documents, settings and the app chart. `--once` prints
  one snapshot and `--line` one summary line.
- New short command `tdm`. Bare `tdm` opens the pane, `tdm <folder>` opens it
  for that folder, and `tdm <subcommand>` is `tandem-mcp <subcommand>`.
- In local mode the owner can act from the pane after a confirmation: approve
  or reject one ticket or epic or several at once, move a ticket (release,
  re-queue, finish, reopen), take back an approval or revive a rejection, add a
  task, edit a document note in your editor (`$VISUAL` or `$EDITOR`), change the approval policy, and make,
  rename or delete a board.
- A proposed epic opens as one plan: the decisions in it first, the surfaces it
  touches, quality warnings, and its `After:` order drawn as waves.
- From a Fleet card, `w` watches one agent's Claude Code session.
- Answering decision questions as cards, filtering and retiring rules.
- Bell and OSC 9 notifications when a plan or ticket waits on you, a question
  is parked, a rule refuses a landing, a ticket fails or a claim stalls.
- `tandem-mcp init --pane` adds a SessionStart hook that opens the pane beside
  the agent's session (tmux or Ghostty).
- `docs/PANE-PARITY.md` lists what the web board does that the pane does not.

### Folder record (always on)

- After every successful `canvas_connect` or `canvas_create`, the gateway notes
  the folder it runs in against the board's code in `~/.tandem/folders.json`
  (`TANDEM_DATA_DIR`). It is not awaited, makes no network call, and never
  fails the call. The pane uses it to open this folder's board.

### Not yet verified

These have only been exercised by the automated tests (719 passing), never in
a real terminal or against a real server:

- the interactive pane: its keys, layout and live redraw in a real terminal,
  the title screen, and `init --pane` opening it beside a session;
- the owner actions from the pane (approve, reject, move, add, policy, board
  make, rename and delete);
- the editor hand-off for document notes;
- the app chart view in the pane and `tandem-mcp chart --html` in a browser;
- ticket worktrees and landing with a real agent on a real board.

## 3.2.0 — 2026-10-28

Pairs with Tandem server v0.2.0 (see the root [`CHANGELOG.md`](../../CHANGELOG.md)).

### Distinct agent names

- **`canvas_connect` / `agent_register` now use the name the server assigns.**
  A registration with no `name` gets `<role>-<4 chars>`. A name already held by
  a different agent gets a suffix, so same-role subagents no longer merge
  (TDM-22). When the server renames you, the result reports `renamedFrom`
  and a `nameNote`, and your claims and completions run under the returned
  `name`. On re-register the gateway sends the session's existing `agentId`, so
  the same session refreshes its own agent and never steals another's name.
  An older server that returns no name still gets the old default (name, else
  role).
- `--version` and the MCP server's self-identification report the package
  version again (the constant had been stuck at 3.0.0).

## 3.1.1 — 2026-10-14

### Repo moved to `jaximus808/tandem`

- `up` / `setup` download the server binary from `github.com/jaximus808/tandem`
  releases (was `jaximus808/tandam`, which only kept working through GitHub's
  rename redirect). `repository`, `homepage` and README links follow.
- Ships `server.json` for the official MCP registry
  (`io.github.jaximus808/tandem-mcp`).
- Author / copyright: Jaxon Poentis.

## 3.1.0 — 2026-09-15

### `tandem-mcp setup` — one-line onboarding

- **New `tandem-mcp setup`.** Registers this package as the `tandem` MCP server
  with Claude Code at USER scope (`claude mcp add --scope user tandem -- npx -y
  @jaximus/tandem-mcp`, so the tools exist in every repo; prints the command
  instead when `claude` isn't on PATH), appends a short idempotent Tandem
  section to `~/.claude/CLAUDE.md` (so "sprint board" / "task board" / "canvas"
  mean a Tandem canvas and sessions know the queue loop), then starts the
  server and opens the board exactly like `up`. `--project` does the same for
  one repo (`./.mcp.json`, merged, and `./CLAUDE.md`); `--no-claude-md`,
  `--no-open`, `--port`, `--data-dir` as you'd expect. Safe to re-run.
- README: the global-install section no longer claims a `tandem` alias
  (removed in 3.0.1); the command is `tandem-mcp`.

## 3.0.1 — 2026-09-15

### `up` no longer finds itself

- **Fixed: `npx @jaximus/tandem-mcp up` started the MCP server instead of the
  Tandem binary.** 3.0.0 still shipped a `tandem` bin alias for the stdio MCP
  server, and `up` looks for `tandem` on `PATH` before downloading — under
  `npx` its own shim was the first hit, so it spawned itself and timed out
  waiting for `/healthz`. The alias is gone (the command is `tandem-mcp`; the
  Go server is `tandem`), and PATH resolution now skips anything under
  `node_modules` or ending in `.js`.

## 3.0.0 — 2026-09-15

### Local-first: the gateway starts Tandem on your machine (BREAKING default)

- **`API_URL` now defaults to the LOCAL server, `http://127.0.0.1:7891`.** Tandem
  is a locally run tool — one Go binary with the web bundle embedded and a
  SQLite database in `~/.tandem` — and there is no hosted backend to default to
  any more. Set `API_URL` only to point at a self-hosted instance. Every help
  string, README line and error message that used to name the hosted domain now
  names the local server.
- **New `tandem-mcp up`** — start the local server and open the board. Finds the
  binary via `TANDEM_BIN`, then `tandem` on `PATH`, then the cached download in
  `<data-dir>/bin`; otherwise downloads this platform's raw binary from the
  GitHub Release matching this package's version (falling back to `latest`),
  verifies it against the release's `SHA256SUMS`, and installs it with mode
  0755. A server already answering on the port is reused, never duplicated.
  Detached by default (`stdio` → `<data-dir>/logs/tandem.log`, pid in
  `<data-dir>/tandem.pid`); `--foreground` runs it attached. Flags: `--port`,
  `--data-dir`, `--code CODE` (open on that canvas), `--no-open`, `-f`.
- **New `tandem-mcp open [CODE]`** — the browser at the dashboard or one canvas,
  starting the server first if it isn't up. **New `tandem-mcp down`** — stop the
  server `up` started (refuses to kill something it did not start).
- **The MCP server auto-starts the backend.** When `API_URL` is loopback and a
  tool call finds nothing listening (`ECONNREFUSED`), the stdio server runs the
  same `up` logic ONCE, then retries the call — so an agent's first
  `canvas_connect` / `canvas_create` on a cold machine brings the board up rather
  than failing, and `init` works the same way. One line on stderr says so.
  `TANDEM_AUTOSTART=0` disables it; `TANDEM_AUTOSTART_OPEN=1` also opens the
  browser. Never wired for a non-loopback `API_URL`.
- New env vars: `TANDEM_DATA_DIR` (default `~/.tandem`), `TANDEM_BIN`,
  `TANDEM_AUTOSTART`, `TANDEM_AUTOSTART_OPEN`. `TANDEM_TOKEN` is now documented
  as a self-hosting-with-sign-in concern: locally there are no accounts.
- A refused connection now says what to do (`Start Tandem with \`npx
  @jaximus/tandem-mcp up\``) instead of the generic "check API_URL".

### The artifact surfaces are gone from the tool surface

- Maps / pins / events (itinerary), sheets, charts, forms and the itinerary /
  sheets exports were removed from the CRUD manifest along with the server side
  of them; the product is the board + documents/notes + roadmap. The 18-tool
  intent facade is unchanged. `canvas_state_read`'s `fields` are now
  `documents|notes|roadmapItems|actions|agents`; `canvas_mode_set` takes
  `welcome|docs|roadmap`.

### `board_status` reads compact, expands one epic on demand (TDM-184)

- **The board read no longer ships the archive.** It used to quote one line per
  finished ticket for every batch on the canvas, so "where does this project
  stand?" grew with the project's whole history — on the Tandem board itself, 34
  batches and 256 tickets in, ~76KB of mostly-finished work with the live rows
  buried in it. The same read is now **~11KB**, and its size tracks the number of
  batches, not the number of tickets under them.
- **Each epic row is bounded:** counts, state, the first line of the batch's
  `summary` (`summaryTruncated` when there was more), and `doneOmitted` — how many
  finished-ticket lines the row is holding back. Nothing is dropped silently, and
  `returned` (a ticket that came BACK, with the decider's reason) is never
  trimmed, because it is the most actionable thing on the read.
- **New `epic` argument expands exactly ONE batch** — its id, or enough of its
  title to name it ("E15", "token diet"). That batch comes back whole, with its
  per-ticket account; every other batch stays compact. Still one rollup call. A
  ref that matches nothing, or several, expands nothing and says so in
  `_epicNotExpanded` — as data, with the board read unaffected.
- Reads the API's compact rollup (`GET /api/canvas/epics`, TDM-183) by default and
  `?full=1` only when expanding. `task_get` / `task_complete`'s epic block is
  unchanged — it still reads the full shape, which is where its `summaryBy`
  attribution comes from.

### `doc_read` — read a document tab back without leaving the facade (TDM-179/180)

- **New `doc_read`** on the default surface: `doc_write`'s twin. `document` is the
  tab's NAME (case-insensitive, the one you gave `doc_write`) or its id, and you
  get that tab's notes in board order, each with its markdown and its `noteId`.
  `context_get` lists the tabs; an unknown name comes back naming the ones that
  exist rather than erroring blind.
- **It retires the workaround.** Reading canvas-hosted docs used to mean decoding
  the `session` handle for its token and hand-building a whole-canvas read against
  the raw API, then filtering by `documentId` client-side. That recipe is gone from
  the docs: the read is now scoped server-side (`GET
  /api/canvas/documents/{ref}/notes`, TDM-179), so one tab never drags the rest of
  the canvas along.
- Keep the `noteId` of anything you'll revise — `doc_write` without it appends a
  second note instead of updating the one you just read.
- The default manifest is now **17 tools**.

### `queue_wait` — wait for approval instead of ending your turn (TDM-149)

- **New `queue_wait`** on the default surface: ONE call that returns the moment
  approved work exists. An MCP agent has no sleep and no blocking call, so "poll
  the queue on a backing-off interval" is an instruction it cannot follow — it
  ends its turn instead, and the human has to prompt it a second time to notice
  an approval that already landed. The waiting now happens on the server (the
  API's `GET /api/canvas/queue/wait`), and this is the call that reaches it.
- **Answers on `status`, always 200-shaped:** `ready` (approved tasks, each
  already carrying the same paste-ready `handoff` block `queue_next` attaches, so
  the next step is claim or dispatch with nothing to compose), or `timeout`
  (nothing yet — stated plainly as *not* an error, with "call again" as the
  instruction, because a timeout that reads like a failure trains agents out of
  the one tool that keeps them alive).
- **Degrades instead of throwing.** Against an API older than the gateway it
  answers `status: "unsupported"`; against a canvas at its waiter cap,
  `status: "busy"`. Both read the queue for you first, so the answer still
  carries any work that was already there.
- `timeoutSeconds` defaults to 25, clamped 1–60 client-side; `epicId` narrows the
  wait to one batch (e.g. the epic you just proposed). The request's client
  deadline is derived from the wait, so a long wait can no longer be aborted by
  the shared 15s request budget.
- `epic_propose` and the server instructions now point at `queue_wait` rather
  than at interval polling. The default manifest is now **16 tools**.

### `task_find`, and a board read you can report from (TDM-95)

- **New `task_find`** on the default surface: find a task by NAME when you have
  no id ("the constraints task"). Matching is substring-then-all-words over
  titles, then bodies, with `matchedIn` saying which rule fired; `state` /
  `assignee` / `limit` narrow it. It returns only the matches, so turning a
  description into an id no longer costs a full board read. A ticket ref
  ("TDM-21", "#21") is resolved directly instead of searched — and an unknown one
  comes back as zero matches, not an error.
- **`board_status` in-flight rows are report lines**, not just names: each
  carries `ticketId`, the holder, `claimAgeMinutes`, the last progress note
  (`lastProgress`), and `staleClaim: true` once nothing has been reported for
  longer than the claim lease (~15 min), plus a `_staleClaims` summary. An
  orchestrator can now say where every worker stands from one read instead of
  `task_get`-ing each executing task.
- Requires nothing new from the API. The default manifest is now **14 tools**.

### `task_progress` is a heartbeat that extends your claim (TDM-67)

- `task_progress` now reports through the inbound status endpoint
  (`POST /api/canvas/{code}/tasks/{id}/status` with `state: "progress"`) under
  the caller's claimant identity, instead of client-side editing the task
  payload. Each report **refreshes the claim lease** server-side, so a worker
  that heartbeats through an hour of real work no longer has its ~15-minute
  claim expire and the task reclaimed underneath it.
- The "is this task mine?" check moves from this process to the server. A
  non-holder's report is rejected and comes back as **data** —
  `{ recorded: false, reason: "claimed_by_other", claimedBy, message }` (or
  `reason: "not_executing"` with the current `state`) — never a thrown error
  mid-work.
- Success now reflects what the server actually stored: `entries` counts the
  task's real progress log, and `claimedAt` / `leaseExtended` show the refreshed
  lease. `percent` is folded into the reported line, since the stored entry is
  `{at, agent, note}`.

### `canvas_connect` registers you too — one call (TDM-61)

- `canvas_connect` accepts `role` ('planner' | 'executor'), `name`, `model` and
  `parentAgentId`. With `role` present it ALSO registers the agent, and returns
  `agentId` plus a `session` handle **already carrying that identity** — so the
  very next `task_claim` runs under the registered name. A subagent handed only
  the canvas code can now come up under its planner in one call, which is what
  makes the fleet tree form; a separate registration call was a step it could
  (and did) skip.
- A `parentAgentId` the canvas rejects no longer kills the session: the
  registration is retried **unparented** and the problem comes back as data on
  `agent.problem`. Working unparented beats not working.
- `agent_register` is now on the DEFAULT (facade) surface — 12 tools instead of
  11 — for re-registration after connect: fixing a bad parent id, recording the
  model, switching role.

### `task_complete` carries evidence links (TDM-45)

- `task_complete` / `canvas_task_complete` accept `links: string[]` — the GitHub
  commit, pull request, and branch URLs the work produced. They ride the same
  PATCH as the completion (no extra round trip) and the API appends them to the
  task additively, exactly as the inbound status API's `links[]` does for a CI
  curl.
- The board resolves GitHub links live (merged / open / checks failing) through
  a read-only server-side proxy, so a human reads what HAPPENED rather than only
  the agent's summary of it. Non-GitHub URLs are kept as plain links.

### `MCP_TRACE` — per-tool-call latency and a session summary (TDM-43)

- **One stderr line per tool call**: tool name, total handler duration, the API
  time inside it, how many HTTP requests it made, and ok/error. `MCP_TRACE=1`
  for human-readable `key=value` lines, `MCP_TRACE=json` for one JSON object per
  line (scrapeable). Never stdout — that's the MCP wire.
- **Session summary on exit** (SIGINT / SIGTERM / stdin close): total calls and
  errors, session length, total API time vs handler overhead, and per-tool
  total/avg/max for the top 5 tools by total time. Prefixed
  `[tandem-mcp] summary` so the block greps out of an interleaved log.
- API time is attributed at `Gateway.safeFetch`, the single choke point every
  request goes through, via an `AsyncLocalStorage` accumulator — so a call's
  round-trips are counted even when tool dispatch overlaps.
- **Free when off**: no accumulators, no clock reads and no signal handlers are
  installed unless tracing is enabled. `TANDEM_MCP_TIMING` remains as an alias
  for `MCP_TRACE=1` (its old `[timing] <tool> <ms>ms` line is now the richer
  `[tandem-mcp] call …` line).
- The sidecar's existing `MCP_TRACE` per-request routing trace is unchanged (on
  by default, off with `MCP_TRACE=0`), and now also accepts `off`/`false`/`no`.

### `init` — one command from nothing to a connected canvas (TDM-33)

- **`npx @jaximus/tandem-mcp init`** creates a canvas, registers the MCP server
  in the project's `.mcp.json`, prints the share code + board URL (+ the
  private claim link for a canvas it just created), and prints an
  `AGENTS.md`/`CLAUDE.md` snippet that teaches the queue-first loop in the
  facade's vocabulary. `--write` appends the snippet; `--name`, `--code`,
  `--force`, `--dir` for the rest.
- **The `.mcp.json` write is a merge, never a clobber**: other MCP servers and
  unknown top-level keys survive verbatim, and an existing `tandem` entry keeps
  its own `command`/`args`/`env` (a local-dev entry pointing at `node
  dist/index.js` isn't overwritten) — only the canvas code is authoritative.
- **Re-running is a no-op**: if `.mcp.json` already pins a canvas code, `init`
  reprints it, touches neither disk nor network, and exits `0`. `--force`
  creates a fresh canvas; `--code` repoints at an existing one.
- New env var **`TANDEM_CANVAS_CODE`** (what `init` writes): named inside the
  `canvas_connect` tool description so the agent knows which canvas the project
  belongs to without the human repeating the code, and used as the default when
  `canvas_connect` is called without one.
- `tandem` is now a bin alias for `tandem-mcp`, so a global install gets
  `tandem init`. (`npx tandem` still resolves to an unrelated npm package — use
  the scoped name with npx.)
- No change to the default behaviour: no args (or any flag) still starts the
  stdio MCP server; `init` is the only subcommand.

### Intent facade replaces CRUD as the default manifest (TDM-32)

- **The default surface is now 10 tools**, shaped like the work loop instead
  of the API: `canvas_connect`, `context_get`, `queue_next`, `task_get`,
  `task_claim`, `task_progress`, `task_complete`, `task_propose`, `doc_write`,
  `board_status`. The ~80-tool CRUD manifest cost a large slice of a session's
  context window before it did anything, and left the model to invent the
  workflow; the facade encodes it — connect → queue_next → task_get →
  task_claim → work → task_complete.
- **The full CRUD surface is one opt-in away**: `TANDEM_FULL_TOOLS=1` (or
  `tandem-mcp --full-tools`) advertises it *alongside* the facade. The flag
  only controls what's **advertised** — every CRUD tool stays callable by name
  either way, so existing prompts and older clients don't break.
- New composed behaviour, not just renames: `context_get` returns a canvas
  briefing in one call (identity + tabs + counts + queue state, never the full
  board); `doc_write` creates the notes tab you name if it doesn't exist yet;
  `board_status` answers "where does this stand" without a canvas read;
  `task_progress` records mid-flight progress on the task itself, so
  `task_get` returns it.
- No webhook tool exists in any manifest, and none may be added — an
  agent-facing tool that configures outbound HTTP turns attacker-influenced
  canvas content into a data-exfiltration channel. Webhooks are configured by a
  human in the web UI only. Pinned by a test.

## 2.3.0 — 2026-07-28

The pivot release: Tandem is the shared state layer for parallel agent
sessions, and the gateway's core surface is now a durable task queue.
(2.2.1 was an interim patch publish of an early cut of this surface; 2.3.0
is the properly versioned release — new tools = minor bump.)

Everything user-visible since 2.2.0 (2026-07-17):

### Task queue & epics

- **Epics + approve-once fan-out** — `canvas_epic_add` proposes a named batch
  of tasks approved as ONE unit. Canvas approval policy `strict | epic | auto`
  (default `epic`): tasks added under an already-approved epic are born
  approved; tasks added while the epic is proposed are batch-approved the
  moment the human approves the epic.
- **Per-canvas ticket IDs** — every task gets a `TDM-n` ticket, returned as
  `ticketId` from `canvas_task_add` / `canvas_task_start`, for commit
  messages and chat. Results should include commit hashes (the tools now say
  so).
- **Atomic claiming with attribution** — `canvas_task_start` claims are
  atomic; the loser gets `{ claimed: false, claimedBy }` and moves on. The
  claimant's name shows on the board; humans can release a stuck claim from
  the web UI. `canvas_task_complete` must present the same identity that
  claimed (`agentName`), and supports `status: "failed"` + `error`.
- `canvas_task_list` returns a compact queue (ticketId, state, claimedBy,
  epicId/epicState) — no bodies; `canvas_task_get` hydrates one task's
  linked context.

### Agent identity & swarms

- **Session-handle identity** — `agent_register` returns an UPDATED `session`
  handle carrying the agent's identity; passing it on every call keeps
  claims/completions attributed even when the hosted MCP connection resets
  between calls.
- **Swarm registration** — `agent_register` takes `parentAgentId`, so an
  orchestrator (role `planner`) can thread its agentId into subagents (role
  `executor`) and the web presence view nests the swarm under it. Registering
  the same name upserts (refreshes) the same agent instead of duplicating;
  claims create presence.

### Everything else

- Repositioned package copy: shared state layer / task queue for parallel
  agent sessions (package description + README, including a task-queue tool
  table and example session).
- Batch tools: per-type `*_update_batch` and `*_delete_batch` across pins,
  events, notes, documents, roadmap items, sheets, charts, forms — one write
  and one live update instead of a round trip per item; tool descriptions
  steer bulk edits to them.
- Gateway proxy: request timeouts, latency logging, and per-tool timing.
- `mcpName` field (`io.github.jaximus808/tandem-mcp`) in package.json, so this
  npm publish doubles as the ownership proof for the official MCP registry
  (registry.modelcontextprotocol.io) — no separate republish needed.
- MCP behaviour annotations (`readOnlyHint` etc.) on every tool so clients
  such as the claude.ai connector can auto-approve reads instead of prompting
  per call.

## 2.2.1 — 2026-07-28

Interim publish of an early cut of the 2.3.0 surface above. Superseded by
2.3.0.

## 2.2.0 — 2026-07-17

- Documents, sheets, charts, forms tool surface; `*_add_batch` tools; UI
  sync improvements.

## 2.0.x — 2026-05/06

- Initial public releases: stdio MCP gateway with canvas connect, pins,
  events, notes, roadmap, pending edits.
