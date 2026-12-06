# Changelog — tdmcli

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
