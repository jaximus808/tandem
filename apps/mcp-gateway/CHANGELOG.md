# Changelog — tdmcli

## 0.5.10 (2026-12-08)

`setup` installs `/tdm`, and an empty pane names the program that fills it.
Pairs with server v0.5.10.

- **`tdmcli setup` writes the `/tdm` skill** to `~/.claude/skills/tdm/SKILL.md`
  (`./.claude/skills/tdm` with `--project`). Typing `/tdm` in a Claude Code
  session in any repo opens the pane beside it, with nothing installed
  globally: the skill runs `npx -y tdmcli pane --open`. A `tdm` skill already
  there, the owner's own or one `init --pane` wrote, is left as it is.
  `--no-skill` skips it.
- **Setup's closing lines say the work is asked for in an agent session**:
  build the usual way, tell the agent to use Tandem, `/tdm` opens the pane.
- **A board with no tickets says an agent session files them.** The pane
  alone starts no work, and it used to show only "No tickets on this board
  yet."

## 0.5.9 (2026-12-07)

Rules in the pane: a proposed rule waits under Waiting, one key acts on it,
and one key makes a rule deny or ask (TDM-158..164). Pairs with server v0.5.9.

- **A proposed rule is a row under Waiting** (TDM-158), counted in Waiting's
  heading and the header's `N waiting`, since it waits on the owner. The Rules
  section only counts proposals, with one line saying they are under Waiting.
- **`a` saves a proposed rule and `x` dismisses it, at once** (TDM-159). No
  `y`, no confirm line. `u` puts the last save or dismiss back: both files
  hold their bytes from before the act. `tdmcli rules take` and `tdmcli rules
  pass` ask no `y` either.
- **Rules in force and suggested rules act on one key** (TDM-160). `x`
  retires a rule or brings a retired one back at once (`x` again undoes
  either); on a suggested rule `a` saves it and `x` dismisses it at once, and
  `u` puts a dismissal back.
- **`f` switches a rule between ask and deny** (TDM-161), on a proposed rule
  before it is saved and on a rule in force, at once; `f` again switches it
  back. An allow rule has no switch.
- **A proposal's full view names its keys at the top**, under the verdict
  (TDM-162), in place of the TO SAVE block at the bottom.
- **A rule in force's full view names its keys at the top** (TDM-164), in
  place of the TO RETIRE block at the bottom.
- **Help, tool answers and docs name the new keys** (TDM-163).
  `rule_propose`'s `tellHuman` now ends "It is not in force until the owner
  saves it: a on it under Waiting in the pane." `tdmcli pane --help`,
  `tdmcli rules --help`, `tdmcli rules proposed`, docs/DECISIONS.md,
  docs/PANE.md and both READMEs describe the same keys.

## 0.5.8 (2026-12-07)

One fix to the gate at proposal time. Pairs with server v0.5.8.

- **A line-regex rule no longer holds a plan** (TDM-165, TDM-166). Plan text
  (`epic_propose` and `task_propose`, on every approval policy) is read only
  for the dependencies, imports, hosts and env vars it names, against the
  owner's rules and the built-in detectors. A rule's `lines` patterns join
  `blocks`, `paths` and `commands` as patterns read only against a real diff,
  at landing, so a quoted sentence in a ticket's prose no longer matches a
  regex written for code. A rule whose only patterns are `lines` never holds
  a plan; the landing gate still reads it against every added line, so
  nothing lands that was stopped before. `docs/DECISIONS.md`, the
  `_decisionWarnings` answer and the `task_propose` / `epic_propose`
  descriptions say so.

## 0.5.7 (2026-12-07)

Launch-eve fixes from a fresh-install test and a claim audit (TDM-134..136,
140, 141, 150, 151). Pairs with server v0.5.7, which listens on 127.0.0.1
only in local mode: move to both.

- **`keep` says why a worker ended** (TDM-135). Each worker that ends with
  its ticket unfinished gets one `ended:` line: the ticket, the exit code and
  the last line of the worker's log (for example "Not logged in"). A ticket
  whose worker ends within 10 seconds twice in a row is given up instead of
  using every start. The closing line counts tickets landed and given up, a
  `landed on <branch>: TDM-1, TDM-3` line names where the work is, and the
  command exits 4 when any ticket was given up.
- **`setup`'s CLAUDE.md section matches a board on auto** (TDM-134). It no
  longer tells agents to wait for approval before starting; work starts at
  once, and only tickets listed under `held` wait.
- **A `Check:` line is a done condition** (TDM-136). A ticket with one no
  longer gets the `no_done_condition` warning.
- **`init` and `--help` say "board"** (TDM-141, TDM-151). `init` prints no
  `[tandem] POST ...` request lines unless `MCP_TRACE` is set, and ends with
  one line naming the files to commit so ticket worktrees carry them.
- **The pane draws no mark for a feed that is up** (TDM-150). The green dot
  and "live" are gone from the header and the home screen; amber "polling"
  and red "offline" are unchanged.
- **This README** (TDM-140): stale lines about a hosted service, approval
  before work and untested clients are corrected or cut.

## 0.5.6 (2026-12-07)

tdmcli says when a newer version is on npm. Pairs with server v0.5.6
(unchanged since v0.2.5).

- **A newer tdmcli is named** (TDM-129). tdmcli asks npm for its latest
  version at most once a day, cached in the data folder, and never makes a
  tool call or the pane wait on it. When the running version is behind,
  `canvas_connect` answers with an `update` field, the pane's header ends with
  `tdmcli 0.5.5 · 0.5.6 on npm`, and `tdmcli --version` prints the install
  command. `TANDEM_NO_UPDATE_CHECK=1` turns it off; CI never asks.

## 0.5.5 (2026-12-07)

Fixes from building Cut Sheet with Tandem (11 tickets, TDM-121..128 and
TDM-130..132). Pairs with server v0.5.5 (unchanged since v0.2.5).

- **Epics stack** (TDM-121). When a ticket's `After:` names a done ticket of
  another epic, the first claim in its epic starts the epic's branch at the
  tip of the branch that work landed on, so the worktree has it. Branches that
  diverge: the base, as before, with one line saying that work is not there.
  An existing epic branch is never moved.
- **`After: 1` names the first ticket of the same epic** (TDM-124), so one
  `epic_propose` call can order its own tickets. A position past the epic's
  last ticket blocks with a reason.
- **Workers start in the board's own repo** (TDM-126). `agent_launch` and the
  keeper find the folder whose `.mcp.json` names the board. A launch from
  another repo moves there and says so; with no such folder it warns.
- **A repo setting `agent`** (TDM-130) names the harness and model every
  worker of a repo runs on (`tdmcli repos set . agent="claude opus"`, or in
  the pane). A ticket's `Agent:` line and an explicit call still win.
- **The local server is found on the port it was started on** (TDM-132).
  `up` records its port in the data folder; every command uses it when
  `API_URL` is not set. Other commands still do not read `PORT`.
- **`init --write` reaches Claude Code** (TDM-127). With no agent file it
  writes `AGENTS.md` and a `CLAUDE.md` that imports it; with one, it adds the
  import. The section says work starts at once on an `auto` board.
- **Statechart lines need no indent** (TDM-123). The empty-chart error says
  where the lines go.
- **Answers say the right thing on an `auto` board** (TDM-122). Ticket
  warnings no longer tell an agent to amend tickets already approved;
  `rule_propose`'s line for the owner ends at the pane; `setup`'s last line
  says board, not canvas.
- **`rule_propose` replays a rule over the repo it names** (TDM-131), not the
  gateway's folder.
- **`task_propose` answers are compact** (TDM-128): each ticket is
  `{ id, ticketId, title, state }`, listed as `tasks` (was `actions`, the
  whole rows).
- **A held ticket's full view in the pane shows its worker's memory and CPU**
  (TDM-125), in the same colours as the Fleet.

## 0.5.4 (2026-12-07)

Worker memory and CPU are colour-coded in the pane. Pairs with server v0.2.5
(unchanged).

- **Usage colours.** Each launched worker's memory and CPU, on its Fleet card
  and on its Fleet row, now carry their own colour. Memory with a limit in
  `harnesses.json`: green under 70% of the limit, yellow up to it, red at or
  over it. Memory with no limit: green under 1 GB, yellow under 3 GB, red from
  3 GB. CPU, in percent of one core: green under 50%, yellow under 100%, red
  from a full core.

## 0.5.3 (2026-12-07)

Rules can match across lines, `tdmcli shipped` finds every landed commit, and
the pane drops the word "plan". Pairs with server v0.2.5 (unchanged).

- **Block rules** (TDM-120). A rule can now match across a run of added lines
  in one file: `tdmcli rule "..." --deny --block '<regex>'`, and `block` in
  `rule_propose`. A block is consecutive added lines of one hunk, joined with a
  line break; two hunks or two files never join. A dot does not cross a line
  end, so a pattern that spans lines uses `[\s\S]`. Example, an `await` inside
  a loop written over several lines:
  `--block 'for\s*\([^)]*\)\s*\{[^}]*\bawait\b'`. A question raised by a
  block rule takes only a one-time answer, like a line pattern.
- **`tdmcli shipped` finds landed commits** (TDM-116, TDM-119): by the
  Tandem-Ticket trailer, and for commits older than the trailer, by the
  "Landed <sha> on <branch>" line in the ticket's result.
- **The pane says epic and ticket, not plan** (TDM-117). `p` opens the epic,
  the chart legend says "not built yet", and the epic row shows ready, in
  motion or finished. The approval policy is still named `plan`.
- **README** rewritten, with the two diagrams removed (TDM-118).

## 0.5.2 (2026-12-07)

Launched workers can run and test their own ticket, and the pane lists only
its own repo's rules. Pairs with server v0.2.5 (unchanged).

- **A launched worker can work in its worktree** (TDM-115). A worker starts in
  the main checkout, and its claim makes the worktree in `<repo>-tandem/`
  beside it: outside the folders claude lets it use. Every `cd`, git and Python
  call there waited on an approval nobody gives, so the five OneCopy workers
  landed code nobody had run. The `claude` and `codex` built-ins now pass
  `--add-dir` with that folder (new placeholder `{worktrees}`).
- **Python and Rust test runners are allowed**: `pytest`, `python -m pytest`,
  `python3 -m pytest`, `uv run pytest`, `uv sync`, `cargo build/test/check`. A
  bare `python` or `node` from the PATH still is not.
- **The repo's own Python environments come with the worker.** A `.venv` or
  `venv` at the repo root or one folder down is allowed by full path (new list
  placeholder `{tools}`), and the worker's prompt names each one, since git
  does not track them and the worktree has none.
- **The pane's Rules list only this repo's rules and proposals** (TDM-113,
  TDM-114). The heading and a closing line count the rules for other repos.
  Enforcement was already per repo and is unchanged.
- The live bench (`scripts/token-live.ts`) uses the built-in's `--add-dir`
  instead of adding its own, which had hidden the bug. LAUNCH.md documents the
  flags, the placeholders and the trade-off: a worker may also edit another
  ticket's worktree in that folder.

## 0.5.1 (2026-12-06)

What Tandem costs an agent is smaller, and the pane fixes three things found
while making the launch pictures. Pairs with server v0.2.5 (unchanged).

- **12.5% less fixed cost per session.** The first token-loop session (TDM-93):
  14 rounds, 12 kept, measured by `pnpm token-round`. The instructions plus the
  tool list went from 57,408 to 50,229 characters; the whole benched loop from
  269,026 to 238,726 (-11.3%). No rule, refusal, tool, parameter, enum or
  answer key changed. A real Sonnet worker on the shortened text landed its
  ticket on the first try (`bench/live.tsv`).
- **Plain held-plan messages.** The approval and held lines name what waits,
  then where to approve; no capitals, no em dash. `queue_next` says a plan on
  auto is born approved unless held.
- **Behaviour counts the machine it draws.** The side column and strip read the
  app chart for the epic they draw, so a finished plan shows `7/8 built`, not
  `0/7`.
- **A Fleet card shows the commit that landed**, taken from the `Landed` line,
  not the first hash-like word of the result.
- **Room default `maxLoadPerCore` is 2.0** (was 1.0): builds beside the fleet no
  longer hold every new worker back.
- **Board creation in the pane** reads `y create on auto · e create on plan`.
- **`token-round` prints whole paths** in its revert command for a discarded
  round.
- Docs: LAUNCH.md says real `claude -p` workers have run (2026-12-06) and what
  is still unrun; PANE.md agrees with itself on Ghostty.

## 0.5.0 (2026-12-06)

New boards run on auto: an agent's plan starts at once and waits for a person
only when one of the owner's rules or a built-in detector matches its text,
and the pane says exactly what matched. Tandem now runs the fleet inside the
machine's room: it measures what each launched worker uses, stops one past its
limit, starts workers only while there is room, shares build caches across
worktrees and cleans them up. A token bench measures what Tandem costs an
agent. Pairs with server v0.2.5, which starts new boards on `auto`.

- **Auto by default.** A board created by server v0.2.5 is on `auto`. Plan
  mode is the old `epic` gate, opt in with `tdmcli init --plan`, `P` in the
  pane, or web Settings (auto, plan, strict, peer, in that order). Plain
  `init` prints the board's policy and how to switch.
- **Only a rule or a detector holds a plan.** A match in the epic's own text
  holds the whole plan; a match in one ticket holds that ticket and the epic,
  and the rest start. On `auto`, an agent's own `requiresApproval` is ignored
  and the answer says so.
- **What tripped comes first.** The propose answer's `held` lists the ticket,
  the rule id or detector, the verdict, the sentence and the matched line.
  tellHuman ends `Tripped: TDM-n waits on rule <id> (ask): "..."`. A held plan
  in the pane opens with a HELD BY block.
- **Agents are told to propose and go.** The connect instructions, the
  propose and queue_wait descriptions, and the `_next` of a born-approved plan
  say to work it in the same turn and wait only for held tickets.
- **Usage.** Every worker started by `agent_launch` or `tdmcli keep` is sampled
  every 5 s across its process tree: memory, CPU, run time. `tdmcli usage
  [TDM-n]` prints the record (`~/.tandem/usage.jsonl`); `board_status` shows it.
- **Limits.** `harnesses.json` `limits: { memoryMb, wallMinutes }`, for every
  harness or one. Past a limit the worker is stopped (SIGTERM, SIGKILL after
  10 s), the ticket gets a line naming the limit and the reading, and the
  keeper starts it again within `maxStarts`. Linux also sets a cgroup
  `memory.max` when it can (not yet run on Linux).
- **Room.** The keeper and `agent_launch` start a worker only while free memory
  after its expected size stays above `minFreeMb` (2048) and load per core is
  at most `maxLoadPerCore` (1.0), set in `harnesses.json` `room`. On macOS free
  memory comes from `vm_stat`. `TANDEM_ROOM=0` turns it off.
- **Shared caches and cleanup.** Launched workers share pnpm, Go and pip caches
  in `~/.tandem/cache` unless the owner set them. A landed ticket's worktree is
  removed (`TANDEM_KEEP_WORKTREES=1` keeps it). `tdmcli gc` lists finished
  worktrees and removes them after `y`.
- **Usage rules.** `tdmcli rule "..." --ask --usage wall>30m`; also through
  `rule_propose`. Read at landing; `deny` refuses with `usage_denied`.
- **The pane shows the runtime.** Fleet rows carry memory and CPU, a room line
  sits under the Fleet heading, a worker near its limit is drawn in yellow.
- **A ticket with a check is never done on no changes alone.** With nothing to
  land, the check runs on the branch; it must pass or the ticket is not done.
- **The built-in claude harness can do a ticket.** It allows Read, Edit,
  Write, git add/commit/status/diff/log, the package runners' install, run,
  test and build, and ls, cat, grep. No push.
- **Token bench.** `tdmcli bench tokens` measures the instructions, the tool
  list and each call of a worker and an orchestrator loop over frozen
  fixtures. `pnpm token-round "<hypothesis>"` keeps or throws out a change by
  script; `docs/TOKEN-LOOP.md` is the loop's program; `scripts/token-live.ts`
  runs one real worker on a throwaway board.

## 0.4.0 (2026-12-06)

The pane says less and moves more plainly, a wide terminal keeps the fleet on
screen, and a ticket whose agent went quiet stops showing as in progress. Agents propose
rules and the owner accepts them in the pane, landed commits name who wrote them,
and a rule can name the models allowed. Pairs with server v0.2.4, which fails quiet tickets and says which are slow
(see the server changelog). docs/PANE.md describes all of it.

- **Fewer words.** The pane no longer says you, your, yours, what, where or
  why. Section names: Waiting (was Waiting on you), Board, Behaviour, Fleet,
  Recent, Rules (was Your rules); Todos (was Your todos). Card and plan labels:
  `NEW`, `OWN WORDS`, `TRIPPED`, `DESCRIPTION`, `REASON`, `KEYS`, `RULES NEAR
  THIS`, `IF APPROVED`. The tellHuman line after a proposal names the pane's
  Waiting section, and a saved suggested rule says `x on it in Rules retires
  it.`
- **Two-line confirms.** Every `y` confirm is two lines: the act, naming only
  the parts not on screen, then the keys with the verb of the act and `any key
  cancels` (`y approve · any key cancels`). Forgetting a board and rejecting an
  epic take a third line for the part left alone. A rule's sentence is no
  longer repeated in a confirm.
- **`y` on a held-back ticket's card asks first**, as `Y`, `N` and the held
  epic card's `y` already did. Its keys stay on screen on a short card, and
  `i` on it shows the ticket and the things that tripped.
- **One arrow.** The row cursor `›`, in the accent, is the only arrow on the
  board screen, in plans and in a ticket view. The focused section shows by
  its accent border alone. With no colour the focused section no longer shows.
- **The cursor line stays on screen in a plan.** A ticket carries the `›` only
  while the view is on the tickets; a block taller than the view scrolls one
  line at a time with its `┃` mark kept on screen.
- **Number keys jump.** `1` to `6` jump to Waiting, Board, Behaviour, Fleet,
  Recent and Rules, and each heading shows its number. Inside a plan `1` to
  `n` jump to its blocks. A question card with several lines, the policy list,
  a move's list and home's board list keep their own numbers.
- **A side column from 150 columns.** The Fleet, the behaviour being shipped
  (the machine of the epic in flight, one line per state: `●` built, `◐` being
  built, `○` planned, `×` removed) and Recent stay on screen at the right,
  whatever the main column holds. `--once` prints both columns.
- **Slow and quiet tickets.** A Fleet card and a Working row show how long the
  claim has been held, the minutes since its last report (from 5) and `slow`
  in the warning colour: `TDM-7 42m · quiet 11m · slow`. A ticket the server
  stopped for going quiet reads `stopped TDM-7 └ no report for 30m` on its
  card and is a row in Recent; the header counts `N failed`. An older server
  sends none of these and the pane draws as before.
- **The keeper starts a quiet ticket again.** `tdmcli keep` requeues a ticket
  the server failed as quiet and starts a worker for it, inside the same
  `--max-starts` count. A ticket failed for any other reason is left alone.
- **`tdmcli rule --in <glob>` and `--not-in <glob>`** limit the files a
  rule's patterns look in, so a line rule can hold for one folder (DECISIONS.md).
- The site's terminal recording is generated again from this pane.
- **A plan opens with NOW.** A plan in full starts with its tickets beside
  its state machine in short (the machine first under 80 columns; "No state
  machine in this plan." when there is none). `j` scrolls the top of a plan
  taller than the view one line at a time, with the PLAN heading kept first.
- **A strip under 150 columns.** With a plan, a ticket, the rules list or a
  question card open in full, up to 5 lines pinned at the bottom keep the
  Behaviour (one line), the newest Recent entries and the Fleet counts on
  screen: 2 lines under 30 rows, none under 16.
- **A landing question names its line.** A card raised by a line pattern lists
  each caught line as `file:line`, the whole added line and the rule's
  sentence. `y` lets that one landing through after a confirm and `n` refuses
  it; neither saves a rule. `Y` / `N` save a rule only where one can be saved.
  From a terminal: `tdmcli decisions answer <id> allow --once` (or `deny
  --once`).
- **Agents propose rules.** The MCP tool `rule_propose` checks a rule the way
  `tdmcli rule --dry-run` does (its patterns must catch its example) and keeps
  it in `~/.tandem/proposed-rules.json`, not in force. Proposals head the
  pane's Rules section: `i` shows one in full, `a` then `y` saves it, `x` then
  `y` dismisses it. From a terminal: `tdmcli rules proposed`, `take <id>`,
  `pass <id>`. A rule limited to a folder is read at proposal only in tickets
  that name a path in it.
- **Commits name who wrote them.** A landed commit ends with trailers:
  `Tandem-Ticket`, `Tandem-Agent`, `Tandem-Model` (the model the agent stated),
  `Tandem-Planner` and `Tandem-Launch`. `tdmcli trace <TDM-n|sha>` prints who
  made a ticket's commit, the worktree, the claims, the check's exit code and
  the rules read.
- **Model rules.** `tdmcli rule ... --model <glob>` names models: a deny
  refuses `agent_launch`, the claim and the landing for a model it catches
  (`model_denied`, or `model_unknown` for an agent that stated none); an ask
  parks a question. Child orchestrator launches are not read.
- **Merges are checked too.** `tdmcli init --gate` also installs a
  pre-merge-commit hook that reads the rules over every commit a merge brings
  in; `tdmcli check <base>..<head>` does the same by hand.
- **A ticket is never done past an unlanded commit.** A lost worktree record is
  found again by the ticket's `tandem-wip/<ref>` branch; with no worktree and
  commits not landed, `task_complete` answers `completed: false` with a
  `landing` block and the ticket stays in progress.
- The headline everywhere is "Trust the code agents write."

## 0.3.0 (2026-12-04)

The package has a new name and a new version line. It was `@jaximus/tandem-mcp`,
last released as 3.9.2. It is now `tdmcli`, starting at 0.3.0. The product is
still called Tandem. The number went down on purpose: Tandem is early, and 3.x
said otherwise. Nothing else changed: same code as 3.9.2, same data in
`~/.tandem`, no schema change.

- The command `tandem-mcp` is now `tdmcli`. `tdm` is unchanged. There is no
  alias for the old command.
- The MCP entry `setup` and `init` write is `npx -y tdmcli`. An entry that
  names the old package still starts the old package, which gets no more
  releases. `setup` and `init` leave an existing entry as it is, so remove it
  first: `claude mcp remove tandem -s user`, then `npx -y tdmcli setup`. In a
  repo with its own `.mcp.json`, change the package name in its `args` line.
- A git hook written by `init --gate` holds the path of the program that wrote
  it. After you remove the old package, run `tdmcli init --gate` in each repo
  that has one, or its commits are let through unchecked with a warning.
- Release tags are `tdmcli-v<version>` (they were `mcp-v<version>`).
- The server release is v0.2.3: its web pages show the new install lines.

Earlier releases, under the old name: [CHANGELOG-3.x.md](CHANGELOG-3.x.md).
