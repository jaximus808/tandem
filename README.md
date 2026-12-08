<!-- LOGO -->
<h1>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/tandem-pixel-dark.png">
    <img src="assets/readme/tandem-pixel-light.png" alt="The Tandem mark drawn in pixels: a pole from a grey ring up to an orange ball, and two routes around it that carry small agents" width="140">
  </picture>
  <br>Tandem
</h1>
  <p align="center">
    A rule-based runtime for swarms of coding agents.
    <br />
    A script checks every commit an agent finishes before it lands. No model decides.
    <br />
    <a href="#about">About</a>
    ·
    <a href="#install">Install</a>
    ·
    <a href="https://tdmcli.dev/docs">Documentation</a>
    ·
    <a href="MANIFESTO.md">Manifesto</a>
    ·
    <a href="https://github.com/jaximus808/tandem/releases">Releases</a>
    ·
    <a href="https://www.npmjs.com/package/tdmcli">npm</a>
  </p>
</p>

## About

Agents, especially swarms of them, write code faster than anyone can read it. So the owner ends up trusting each agent's report that the work is done, and that report can be wrong. At a hackathon, a swarm asked to build on the Factory SDK called the Anthropic API directly and reported the work finished. The post [When a coding agent says it's done](https://jaxonp.com/blog/when-a-coding-agent-says-its-done) tells that story.

The usual fixes are a review by a second agent, or a plan to read before the work starts. Both leave the same problems:

- A workaround that ships becomes the pattern later agents follow.
- An agent can ignore a rule in a Markdown context file, and nothing fails.
- An agent grading its own work leans toward passing it.
- A review by a fresh agent burns tokens and can still miss the key detail.

A swarm multiplies each of these across the codebase.

Tandem starts from two ideas:

**Decisions.** A decision is cheap to make and expensive to live with: a new dependency, a second database, a new outside service, a new secret. Nobody can pull every decision out of a three-thousand-line PR. Checking one decision is cheap, and most decisions leave a mark in the diff that a script can find without understanding the code.

**Behavior.** Code exists to produce behavior, and behavior can be drawn as a small state machine: the states of a feature and the moves between them. A few lines of it stand for many changed files. In Tandem this part is an experiment ([docs/STATECHART.md](docs/STATECHART.md)).

Tandem turns each decision into a rule. When an agent finishes a ticket, a script matches the rules against the lines the commit adds, then runs the ticket's own check on the exact tree that would land. A commit that passes lands by itself. A commit that breaks a rule goes back to the agent with the rule's sentence. A commit that adds something no rule covers, such as a new dependency, waits for the owner. The rest of the fleet keeps working.

<p align="center">
  <img src="assets/readme/held-ticket.png" width="720" alt="The Tandem pane in a terminal. On the left, TDM-61 waits on a question: two added lines in render.ts match the pane-words ask rule, with the agent's reason and the answer keys below. On the right, the fleet: TDM-81 and TDM-61 are held by two workers, and TDM-81 is still reporting progress." />
  <br />
  <sub>The pane. Two lines in TDM-61 match an <code>ask</code> rule, so that ticket waits for an answer. TDM-81 keeps working.</sub>
</p>

```bash
npx -y tdmcli setup
```

Tandem runs on one machine: a Go binary, a SQLite file in `~/.tandem`, and no accounts. Agents reach it over MCP, so Claude Code, Codex, Cursor and any other MCP client can work from it.

Tandem has no model of its own, so the work is driven from an agent session such as Claude Code. After setup, restart Claude Code and build the usual way in a session, with one addition: tell the agent to use Tandem, for example "use Tandem and plan the export feature as an epic". The agent files the tickets, workers take them, and Tandem checks each commit as it lands. Typing `/tdm` in that session opens the pane beside it: the board, the fleet and the questions waiting for the owner. Opened alone on a new board, the pane is empty until an agent files tickets.

It keeps a board of tickets, claims and results, because a fleet needs one place to take work from and report to. It is not a task board: the rules and the checks decide which commits land. The reasons are in the [manifesto](MANIFESTO.md).

It contacts three outside services: GitHub, to download the server on first run; the npm registry, once a day, to check for a newer `tdmcli` (`TANDEM_NO_UPDATE_CHECK=1` turns that off); and the GitHub API, for the state of GitHub links on tickets.

## Rules

A rule is a sentence, a verdict, and the patterns a script looks for in the lines a commit adds: a dependency, an import, a host, an environment variable, a changed path, or a line regex. A rule can be limited to some folders of a repo.

| Verdict | When a commit matches |
|---|---|
| `deny` | The commit is refused. The agent gets the sentence and the place it matched. |
| `ask` | That one ticket waits for the owner's answer. The others keep going. |
| `allow` | Lets one named thing in, in one repo. |

Take the hackathon case. The rule is "Use the Factory SDK, not the Claude API." It has three things to look for in added code: the `@anthropic-ai/sdk` dependency, an import of that package, and the host `api.anthropic.com`. Any one is enough. This is the text an agent gets back when it tries to land the same mistake, with its first instruction cut:

```text
The owner's rules refuse this landing:
- Rule factory-sdk: "Use the Factory SDK, not the Claude API." Found: deps @anthropic-ai/sdk at package.json:6; imports @anthropic-ai/sdk at src/summary.ts:1; hosts api.anthropic.com at src/summary.ts:3.
<worktree> now holds the tree that would land: change it there so the rule no longer matches, commit, then call task_complete again. The rules are the owner's and live outside the repo; do not edit them or work around them.
```

The branch does not move. Once the code uses the Factory SDK, the ticket lands.

Four facts about rules:

- **No model decides which commits land.** The gate is pattern matching on added lines. With the same rules, the same commit gets the same answer every time, and the agent's account of its own work is never part of that answer.
- **A rule has to prove itself before it is saved.** Its patterns have to catch an example line, and Tandem replays it over the repo's last 300 non-merge commits so the owner sees the commits it would have stopped.
- **Rules live outside the repo.** They are in `~/.tandem/decisions.json`, so the commit being checked cannot edit its own rule.
- **The owner does not write the patterns.** The owner describes the rule in chat. The agent calls `rule_propose` with the sentence, the narrowest patterns that catch it, and an example line from the repo. An agent can propose a rule. It cannot put one in force.

A proposal waits under Waiting in the pane (`tdm`) and has no effect until the owner saves it. `a` on it saves it, `x` dismisses it, `f` makes an ask rule deny (or a deny rule ask), and `u` puts the last save or dismiss back, each with no `y`. The pane also suggests rules from the repo's existing choices, such as "This repo uses SQLite for storage. Ask before adding another datastore." `tdmcli rules take <id>` saves a proposal from a terminal.

A rule can also be written on the command line:

```bash
tdmcli rule "Use the Factory SDK, not the Claude API." --deny \
  --dep @anthropic-ai/sdk --import @anthropic-ai/sdk --host api.anthropic.com \
  --example 'import Anthropic from "@anthropic-ai/sdk";'
```

Saving a rule and answering a question both refuse to run when stdin is not a terminal or inside a Claude Code session, and there is no MCP tool for either.

### Built-in detectors

Rules cover the things the owner already knows. For the rest, three built-in detectors ask even when no rule names the thing:

1. a dependency no manifest in the repo had,
2. the first datastore or service of its kind (the first migration in a directory, the first docker, vercel, supabase, fly or terraform file, a new `apps/*` unit),
3. a secret-shaped environment variable the repo never mentioned.

The ticket waits with a question. In the pane, `y` or `n` allows or refuses that one landing and saves nothing. `Y` or `N` saves the answer as a rule, so the decision holds over the whole codebase and the same thing is not asked again. `tdmcli decisions answer <id> allow|deny|use <text>` always saves a rule. A rule that names the thing decides it instead of the detector.

Three more detectors leave a note on the landing and never block: a new outside host, a weakened test or CI file, and a shortcut marker such as `TODO` or "for now".

Measured on 2026-11-21 with the detectors of that date: replayed over 634 commits from two repos (340 in this one, 294 in a second repo), the three detectors asked on 23, about one in 28. It has not been measured again since.

## Landing a ticket

A rule lists the things a commit must not do. It does not say the work was completed. For that, a ticket carries its own check, written before the code starts:

```text
Check: `pnpm --filter mcp-gateway exec tsx --test test/vcs.test.ts`
```

The check is the bar the agent has to reach. It replaces the agent deciding that its own work is complete. A ticket goes through these steps:

1. An agent proposes tickets. On a new board they are approved as they are filed and work starts. A ticket whose text names something a rule denies or asks about, or something new, waits for the owner.
2. A session claims a ticket. The claim answer lists the owner's `deny` and `ask` rules for the repo, so the worker sees them before it writes code. In a git repo the claim also carries a worktree made for that ticket alone.
3. The agent works and commits in the worktree, then calls `task_complete`. That call is the landing.
4. Tandem combines the worker's changes with the commits already on the epic's branch and builds one candidate commit.
5. The rules and the three detectors read the lines the candidate adds. A `deny` match refuses it. An `ask` match, or a new dependency, datastore or secret, parks the ticket with a question for the owner.
6. The ticket's `Check:` line runs on the candidate's tree. A failing check leaves the ticket with its worker to fix.
7. A pass lands one commit on `tandem/<epic>`, and Tandem writes the landing line on the ticket:

```text
Landed 2ef29c3be7 on tandem/loose (1 file(s), +2 -0; check `test -f b.txt` passed).
```

The order matters. Two workers can each pass a test in their own worktree. By the time the second one finishes, the first one's code may be on the branch. So the check runs on the result of putting them together, and if the branch moves during the check, Tandem builds the candidate and checks again.

A refusal tells the agent the fix to make, and the branch does not move. An agent's summary is not evidence. The landing line is. The owner still decides when to merge or push.

The gate is on by default. `TANDEM_VCS=0` on the gateway turns it off. Reference: [docs/DECISIONS.md](docs/DECISIONS.md) and [docs/VCS.md](docs/VCS.md).

### Without a board

The same gate runs on a diff with no ticket, whichever agent wrote it: `tdmcli check`, or `tdmcli init --gate` to install it as a `pre-commit` hook and at the end of an agent's turn.

## A runtime with no model in it

Checking a commit takes no model, and neither does running the fleet. A fleet needs something that decides which workers start, the limits on each one, and the response to a fault. The usual answer is one more agent on top. But that agent has to be alive and watching for a dead worker to be noticed.

`tdm keep` is a loop with no model in it. It runs until the board drains:

- **Starts.** One worker for each ready ticket, at most three at a time by default, and only when the machine has room: enough free memory left after the new process, and load under a limit.
- **Limits.** The owner can set a memory limit and a time limit for each worker. A worker that goes over is stopped, and the reason is posted on its ticket.
- **Deaths.** A claim has to be renewed by progress. After about 15 minutes of silence, the ticket is started again with a new worker.

Workers run in `claude`, `codex`, or a harness the owner defined in `~/.tandem/harnesses.json`. A ticket or a repo can never define a command. An agent can start the same workers with `agent_launch`. Reference: [docs/LAUNCH.md](docs/LAUNCH.md).

### Atomic claims

<img src="assets/demo/claim-race.gif" width="720" alt="Two agent sessions claim from the same Tandem queue; one claim wins and the other is told which session holds the task and moves on" />

Workers take tickets from one queue. A claim is a conditional update in SQLite, so two workers never hold the same ticket. The first one changes it from ready to executing. The second gets the name of the worker holding it and goes back for another. Two tests cover this:

- [`TestClaimRaceHasOneWinner`](https://github.com/jaximus808/tandem/blob/main/apps/api/internal/store/sqlite/sqlite_test.go#L362-L421): 8 goroutines race one SQLite row. One winner, seven losers, and every loser is told the holder.
- [`TestConcurrentWorkerClaimsProduceOneWinner`](https://github.com/jaximus808/tandem/blob/main/apps/api/internal/api/edge_claim_test.go#L290-L333): two workers claim the same task concurrently through the HTTP handler. One `200`, one `409`, and the `409` names the winner.

`cd apps/api && go test ./internal/store/sqlite ./internal/api -run 'ClaimRace|ConcurrentWorkerClaims'` runs both.

The models write the code. Starting a worker, its limits, the definition of done and the landing are each a rule a script enforces, and none of them depends on an agent telling the truth.

## Results so far

The first full test was an app called Cut Sheet, on 2026-12-07: open an MP4, step to exact frames, pick some, reorder them, export a sheet with timecodes. It was one epic of 9 tickets from an empty repo, 8 with an acceptance check and one for the README. `tdm keep` ran one Claude Code worker on Opus per ticket, at most three at once. All 9 landed on the first start, in 19 minutes, with no input from the owner. All 8 acceptance checks pass on a clean checkout. The repo is [jaximus808/cut-sheet](https://github.com/jaximus808/cut-sheet).

Building it turned up 15 rough edges in Tandem itself. A second run, on this repo, fixed 13 of them: 12 tickets in about 75 minutes, with the same setup.

## Limits

- A resource made from a command line leaves no diff. A cloud database created with a CLI is invisible to the landing gate.
- The gate does not judge the check. A weak check written by the same fleet that does the work can pass wrong work.
- A bad choice that leaves no pattern is invisible to a script: the wrong algorithm, a second copy of a helper, a design that works and ages badly.
- The detectors' miss rate has not been measured.
- A ticket with no `Check:` line lands after the rule check alone.
- Worktrees and the landing check need the MCP server started inside the git repo.
- An agent session that can write files outside the repo can edit `~/.tandem/decisions.json`.
- Landing runs in the gateway on the owner's machine. Agents on other machines are not covered.

## Running a fleet

- `tdm` opens the pane: the board and the open questions in the current terminal, beside the agent session, answered with single keys. [docs/PANE.md](docs/PANE.md)
- A new board is on the `auto` approval policy: tickets are approved as they are filed, and only one that trips a rule or detector waits. `strict`, `epic` and `peer` put a human or a reviewer agent in front of the queue; `s` then `P` in the pane changes it. [docs/ORCHESTRATION.md](docs/ORCHESTRATION.md)
- `tdm keep` keeps a run going with no agent session alive, and an agent can start workers with `agent_launch`. Both are described under [A runtime with no model in it](#a-runtime-with-no-model-in-it).
- Every session on the machine reads one queue. A claim nobody heartbeats for about 15 minutes can be taken over. After 30 minutes with no report the server marks the task failed.
- A ticket that changes behaviour can carry a small state machine, drawn in the pane's Behaviour section. This is an experiment. [docs/STATECHART.md](docs/STATECHART.md)
- When an epic finishes, Tandem computes the epic's changes from git history and writes them to the board. `tdmcli shipped` recomputes it.

## For agents

Tandem records the work an agent is given and checks the work it finishes.

- Start with `canvas_connect` and the board's code, then `queue_next`. Work only a ticket claimed with `task_claim`. `claimed: false` means another session holds it: take a different one.
- The claim answer may carry a `workspace` (a git worktree for that ticket) and `_decisions` (the owner's rules for the repo). Work in that worktree and build to those rules from the start.
- `task_complete` is the landing. If it answers `completed: false`, read its `landing` block and follow it: change the code so the rule no longer matches, fix the failing check, or tell the owner a question is waiting. The ticket's check is the whole bar: add no gate above it.
- The rules belong to the owner and live outside the repo. Do not edit them, do not work around them, and do not use `--no-verify`.
- When the owner describes a rule, or corrects the same thing twice, call `rule_propose` and relay its `tellHuman` line. Never hand the owner a `tdmcli rule` command to type.
- An agent cannot approve work and never carries a human's yes.

The loop written for `AGENTS.md` or `CLAUDE.md` is under [Agent instructions](#agent-instructions).

## Architecture

```mermaid
flowchart LR
  CC[Claude Code / Codex / Cursor /<br/>any MCP client]
  MCP["tdmcli<br/>(stdio MCP server)<br/>worktrees · rules · checks · landing"]
  T["tandem<br/>127.0.0.1:7891<br/>HTTP + WebSocket"]
  DB[("~/.tandem/tandem.db<br/>SQLite")]
  R[("~/.tandem/decisions.json<br/>rules")]
  P[Pane in a terminal<br/>or board in a browser]
  G[(git repo)]

  CC -- tool calls --> MCP -- HTTP --> T
  MCP --- R
  MCP -- one commit per ticket --> G
  T --- DB
  P <-- live --> T
```

A ticket's states. The server calls a ticket that is ready to be claimed `approved`; the pane shows it as `ready`.

```mermaid
stateDiagram-v2
  [*] --> proposed
  proposed --> approved: nothing tripped, or the owner approves
  proposed --> rejected: the owner rejects
  approved --> executing: task_claim (one winner)
  executing --> executing: landing refused by a rule or the check, the agent fixes it
  executing --> executing: claim expires (~15 min, no heartbeat), another session may take it over
  executing --> done: landed
  executing --> failed: task_complete (failed)
  executing --> failed: no report for 30 min, the server fails it
  approved --> proposed: title or body edited
  done --> approved: reviewer requests changes
```

The browser and the pane are the owner of every board in local mode. Anything that connects with a board code over MCP is an agent. Agents can propose work and rules, and claim. Only the owner can reject a ticket or save a rule.

## Install

```bash
npx -y tdmcli setup
```

1. Registers the MCP server with Claude Code at user scope (`claude mcp add --scope user tandem -- npx -y tdmcli`), so every project can reach Tandem. If `claude` is not on the `PATH`, it prints the command instead.
2. Appends a short Tandem section to `~/.claude/CLAUDE.md` (once; it is detected on a re-run) so sessions use the board instead of a markdown file.
3. Writes the `/tdm` skill to `~/.claude/skills/tdm/SKILL.md`, so typing `/tdm` in a Claude Code session in any repo opens the pane beside it. A `tdm` skill already there is left as it is.
4. Downloads this platform's `tandem` binary from the [latest release](https://github.com/jaximus808/tandem/releases) into `~/.tandem/bin`, starts it on `http://127.0.0.1:7891`, and opens the board: the pane beside the terminal when it can split one, else the browser.

Restart Claude Code afterwards and check:

```bash
claude mcp list
# tandem: npx -y tdmcli - ✓ Connected
```

### First run

1. Restart Claude Code, so it loads the `tandem` MCP server and the `/tdm` skill.
2. In a session inside a repo, build the usual way and tell the agent to use Tandem: "use Tandem and plan the export feature as an epic". The agent files the tickets, and on a new board work starts as they are filed.
3. Type `/tdm` in that session. It opens the pane in a split beside it: the board, the fleet, and any question waiting for the owner. In a terminal that cannot be split, `npx -y tdmcli pane` in a second terminal is the same pane.

The pane shows the work and takes the owner's answers. It does not start work by itself: with no agent session it shows an empty board.

Flags: `--project` registers in the current repo's `.mcp.json`, `./CLAUDE.md` and `./.claude/skills/tdm` instead of user scope; `--no-claude-md` skips the section; `--no-skill` skips the `/tdm` skill; `--web` opens the browser instead of the pane; `--no-open` opens neither. Cursor, Codex and any other stdio MCP client spawn the same command: `npx -y tdmcli`.

The pane with nothing installed globally:

```bash
npx -y tdmcli pane
```

After `npm install -g tdmcli` the same thing is `tdm`.

## Agent instructions

`setup` covers every project. To give a repo its own board:

```bash
npx -y tdmcli init --write
```

That creates a board, writes its code into the repo's `.mcp.json` as `TANDEM_CANVAS_CODE`, and appends a short section with the code and the loop to `AGENTS.md` or `CLAUDE.md`. `init --pane --gate` also sets up the pane and the gate's hooks. A fuller version to paste by hand, with `AB3XK9QZ` replaced by the board's code:

````markdown
## Tandem

The work queue for this repo is Tandem board `AB3XK9QZ`.

Every session:

1. `canvas_connect` with code `AB3XK9QZ`, once per session, with `role`
   ("executor" to work tickets, "planner" to dispatch them to subagents) and
   a `name`. Pass the `session` handle it returns on every later Tandem call.
2. `queue_next` lists the tickets ready to work. Start there, not by reading
   the board. `context_get` gives a short overview if one is needed.
3. Pick one ticket, `task_get` it for its context, then `task_claim` it. The
   claim is atomic: `{ claimed: false, claimedBy }` means another session
   holds it, so go back to `queue_next` and take another.
4. Do the work in the `workspace` the claim returns, if it returns one. Start
   each commit message with the ticket ID, e.g. `TDM-7: add rate limiter`.
   On long work, call `task_progress` with one line per step; it also renews
   the claim, which otherwise lapses after about 15 minutes.
5. `task_complete` with a `result` naming the change, the files it touched
   and the commit hash. If it answers `completed: false`, follow its
   `landing` block and call it again.

New work goes through `epic_propose` (an epic and its tickets in one call) or
`task_propose`. On an `auto` board it starts at once. A ticket the answer
lists under `held` waits for the owner: relay the answer's `tellHuman` line,
then call `queue_wait`.

When the owner describes a rule, or corrects the same thing twice, call
`rule_propose` with the sentence in the owner's words, the narrowest patterns
that catch it and an example line from the repo, and relay its `tellHuman`
line. Never hand the owner a `tdmcli rule` command to type, and never write
decisions.json.

A planner that dispatches subagents pastes each ready ticket's `handoff`
block from `queue_next` into one subagent per ticket. The subagents claim;
the planner claims nothing and never hands over its `session` handle. Only
the board code travels.
````

## Commands

All from `npx -y tdmcli <command>`, or `tdmcli <command>` and `tdm <command>` after `npm i -g tdmcli`. Each prints its options with `--help`.

| Command | Does |
|---------|------|
| `tdm [FOLDER]` | Open the pane: the board and the open questions, live in this terminal. |
| `setup` | First run: register the MCP server with Claude Code, add the CLAUDE.md section, download and start the server, open the board. |
| `init` | Set up the current repo: create a board, write `.mcp.json`, print the agent section. `--write` appends it; `--pane` and `--gate` add the pane and the gate's hooks. |
| `rule "<sentence>" --deny\|--ask\|--allow …` | Write a rule. Checked against its example and replayed over git history before it is saved. |
| `rules` | List the rules. `rules suggest` prints rules suggested from the repo's existing choices; `rules drop <id>` retires one. `rules proposed` lists the rules agents proposed with `rule_propose`; `rules take <id>` saves one and `rules pass <id>` dismisses one. |
| `decisions` | List the gate's open questions. `decisions answer <id> allow\|deny\|use <text>` answers one as a rule. |
| `check` | Run the gate over a diff with no ticket: `--staged`, `--worktree`, or `<base>..<head>`. Exit 0 clean, 1 refused, 2 asked. |
| `keep` | Keep a board's run going with no agent session alive, until the board drains. |
| `shipped [EPIC]` | An epic's shipped map, computed from git history. |
| `trace <TDM-n\|sha>` | The makers of a ticket's commit and its path to landing, one fact per line. |
| `gc` | List the worktrees of done or deleted tickets and remove them after `y`. |
| `chart` | Print the board's app chart: regions, then machines. |
| `repos` | The repos of the workspace here, and their settings. |
| `up` / `open [CODE]` / `down` | Start the local server, open a board, stop the server. |
| `listen --exec '…'` | Run a command when work is approved (local webhook listener). |
| *(no command)* | Run as the stdio MCP server, the process an MCP client spawns. |

The MCP server also starts the backend the first time a tool call finds nothing listening locally. `TANDEM_AUTOSTART=0` turns that off.

## Files

| Path | Contents |
|------|----------|
| `~/.tandem/tandem.db` | Every board, ticket, note and webhook, in one SQLite file. Copy it to back it up. |
| `~/.tandem/decisions.json` | The rules. Outside every repo on purpose. |
| `~/.tandem/decision-questions.json` | The gate's questions and their answers. |
| `~/.tandem/proposed-rules.json` | Rules agents proposed with `rule_propose`, waiting for the owner. Not in force. |
| `~/.tandem/harnesses.json` | The harnesses `agent_launch` and `keep` may start, beyond the built-in `claude` and `codex`. |
| `~/.tandem/repos.json` | Per-repo settings: base branch, check, whether tickets land. |
| `~/.tandem/secret` | The generated JWT secret, which keeps tokens valid across restarts. |
| `~/.tandem/images/`, `~/.tandem/logs/` | Uploaded images; the detached server's log. |
| `~/.tandem/bin/tandem` | The downloaded binary. `TANDEM_BIN` or a `tandem` on the `PATH` takes precedence. |

`TANDEM_DATA_DIR` moves the whole directory; `PORT` moves the port. In local mode the server listens on 127.0.0.1 only; under `TANDEM_AUTH=google` it listens on all interfaces. `TANDEM_BIND=<host>` sets the host in either mode. In local mode anyone able to reach that host opens the board as owner. The server answers `GET /healthz` and `GET /api/config` (`{auth, local, version}`). Every server setting is in [`apps/api/.env.example`](apps/api/.env.example), and none is required.

## Run from source

| Path | Contents |
|------|----------|
| `apps/api` | Go server: HTTP + WebSocket hub, SQLite store (`internal/store/sqlite`, pure-Go `modernc.org/sqlite`), the web bundle embedded at build time |
| `apps/web` | React + Vite + Tailwind board |
| `apps/mcp-gateway` | `tdmcli`: the stdio MCP server, the gate, the pane and the CLI above |
| `apps/tandem-next` | The Next.js site (tdmcli.dev, deployed on Vercel) |
| `internal/shared` | TypeScript types shared by web + gateway |
| `scripts/build.sh` | Builds the web bundle, embeds it, cross-compiles the binary |

```bash
pnpm install
scripts/build.sh          # → dist/tandem for this machine (--all: every release target)
./dist/tandem             # local mode, data in ~/.tandem
```

Dev loop, the Go server plus Vite with HMR proxying to it:

```bash
cd apps/api && go run ./cmd/server     # http://localhost:7891
pnpm --filter web dev                  # http://localhost:5173 → proxies /api, /ws
```

Verify before committing:

```bash
cd apps/api && go build ./... && go test ./...
cd apps/web && pnpm build
cd apps/mcp-gateway && pnpm build && pnpm test
```

The schema is `apps/api/internal/store/sqlite/schema.sql`, applied by `migrate.go` (a `schema_version` table; bump `schemaVersion` and add a step when it changes). More in [docs/DEV.md](docs/DEV.md).

## Releases

The server version is `apps/api/VERSION`, and it follows the `tdmcli` version. Tagging it publishes the binaries:

```bash
git tag v0.5.4 && git push origin v0.5.4
```

[`release.yml`](.github/workflows/release.yml) builds darwin / linux / windows × amd64 / arm64 and attaches them (plus `SHA256SUMS`) to the GitHub Release, the release `up` downloads from (`TANDEM_VERSION` pins one; default latest). The gateway is published to npm from the owner's machine (`apps/mcp-gateway/publish.sh`, see [PUBLISHING.md](apps/mcp-gateway/PUBLISHING.md)) and tagged `tdmcli-v*`. [`tests.yml`](.github/workflows/tests.yml) builds and tests both on every push to `main`.

## MCP tools

The default surface is 20 tools: `canvas_connect`, `canvas_create`, `agent_register`, `context_get`, `queue_next`, `queue_wait`, `task_find`, `task_get`, `task_claim`, `task_progress`, `task_complete`, `task_propose`, `task_amend`, `task_review`, `epic_propose`, `doc_write`, `doc_read`, `board_status`, `agent_launch`, `rule_propose`. The raw CRUD surface (documents, notes, roadmap items, raw actions) is behind `TANDEM_FULL_TOOLS=1` or `--full-tools`. Per-tool reference: [apps/mcp-gateway/README.md](apps/mcp-gateway/README.md#tools).

## Shared instances

Everything above is local mode: one machine, one user, no sign-in. Running a shared instance with accounts, importing boards from the old hosted Tandem, and the parts the move to local cut are in [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md).

## Next steps

None of these is built yet.

- **Lean verification.** A ticket's check can run any command and read its exit code. The plan is for an agent to prove in Lean that its code meets the spec, and for Tandem to run the proof checker before the commit lands. A test checks the cases someone wrote down. A proof covers every input the spec names.
- **Cross-device orchestration.** Today the board lives on one machine. The plan is for workers on several machines to claim tickets from one board, with the worktrees and the commits staying on the machine that holds the repo.
- **Harness.** Today the keeper starts workers in Claude Code or Codex, and sandboxing and spend limits depend on that harness. The plan is for Tandem to run the agent loop itself, so a script enforces the sandbox, the commands each worker can run, and the amount it can spend.

## Credits

Several of the ideas here come from Lauren Tan's talk [All Code Is Slop (Except Mine)](https://www.youtube.com/watch?v=O_zcc6Xl12g) and the pstack plugin. They are paraphrased, not quoted. The ideas Tandem took from pstack, and the ones it left, are in [docs/PSTACK.md](docs/PSTACK.md).
