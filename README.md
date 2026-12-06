<p align="center">
  <img src="assets/png/icon/tandem-icon-256.png" width="112" alt="Tandem" />
</p>

<h1 align="center">Tandem</h1>

<p align="center">
  <strong>Trust the code agents write.</strong><br />
  Agents write code faster than you can read it. Tandem checks every commit by script before it lands, and keeps the result as proof.
</p>

<p align="center">
  <a href="https://tdmcli.dev">tdmcli.dev</a> ·
  <a href="MANIFESTO.md">Manifesto</a> ·
  <a href="docs/DECISIONS.md">How the gate works</a> ·
  <a href="https://github.com/jaximus808/tandem/releases">Releases</a> ·
  <a href="https://www.npmjs.com/package/tdmcli">npm: tdmcli</a>
</p>

```bash
npx -y tdmcli setup
```

<p align="center">
  <img src="assets/readme/gate.svg" width="100%" alt="A commit's path through the gate. An agent completes a ticket from its own git worktree. A script reads your rules over the commit: a deny rule refuses it and sends it back. If no rule is broken, the ticket's own check command runs on the exact commit that would land; if it fails, the commit is refused. If it passes, it lands as one commit, and Tandem records the commit, its size, the command and its result." />
</p>

<p align="center"><sub>The refusals and the landing line are Tandem's own wording. The ticket, the hash and the counts are an example.</sub></p>

## What Tandem is

Tandem is how one person's decisions hold across a fleet of coding agents.

You cannot read everything a fleet writes. You can answer "the agent wants a second database, and you already have one" in two seconds. So you make each decision once, as a rule, and a script checks every commit an agent finishes against your rules, then runs the ticket's own check on the exact commit that would land.

- **It passes:** it lands as one commit, and Tandem writes down the command and its result.
- **It breaks a rule:** it is refused. The agent is shown your sentence and fixes it. You are not asked, because you already decided.
- **It is something new:** that one ticket waits and asks you. The rest of the fleet keeps working. Your answer is saved as a rule, so it is asked once.

No model is called anywhere in the gate, and an agent's own report is never read to decide.

**Tandem is not a task board for agents.** It has a board, because a fleet needs one place for its tickets, claims and results, and you need one place to watch it. The board holds the work. The rules and checks decide what lands.

It all runs on your machine: one Go binary and one SQLite file in `~/.tandem`. No accounts. It works with any agent that speaks MCP: Claude Code, Codex, Cursor, or your own script.

The reasons are in the [manifesto](MANIFESTO.md).

## Stop shipping slop

What goes wrong when agents write faster than anyone reads:

| | |
|---|---|
| **A workaround becomes the pattern** | The next agent copies it. |
| **Written rules get skipped** | Nothing fails when an agent ignores one. |
| **The author grades its own work** | An agent passes its own review, and an advisory review blocks nothing. |
| **Agents lie** | It says it finished. The SDK you asked for was never used. |
| **More agents multiply it** | Ten copies of a faulty loop make ten times the repairs. |

## How a fleet runs

<p align="center">
  <img src="assets/readme/loop.svg" width="100%" alt="Four steps. One: set the rules once, suggested from what the repo already uses. Two: understand the build fast: a state machine shows how it will behave, at a glance, and work starts without you. Three: a rule trips, so that one ticket waits on you while the rest keep going. Four: answer once; your answer becomes a rule and the ticket lands. The answer is saved as a rule, so it is asked once." />
</p>

1. **Set the rules once.** `tdm` opens the pane in your terminal. It suggests rules from what the repo already uses, for example "This repo uses SQLite for storage. Ask before adding another datastore." Any other rule is described in chat: the agent calls `rule_propose` with the sentence, the narrowest patterns that catch it and an example line from the repo. The proposal waits in the pane's Rules, and nothing an agent proposes is in force until the owner saves it there, or with `tdmcli rules take <id>`. A rule can also be written by hand:

   ```bash
   tdmcli rule "Use the Factory SDK, not the Claude API." --deny \
     --dep @anthropic-ai/sdk --import @anthropic-ai/sdk --host api.anthropic.com \
     --example 'import Anthropic from "@anthropic-ai/sdk";'
   ```

   A rule is saved only if its own patterns catch the example, and only after it has been replayed over the repo's history so you see what it would have stopped.

2. **Understand the build fast.** A change that alters behavior carries a small state machine, drawn in the pane, so you see how it will behave at a glance instead of reading prose about it ([experiment](docs/STATECHART.md)). Work starts without you: agents file tickets, and sessions claim them, one winner per ticket, each in its own git worktree.

3. **A rule trips.** That one ticket waits on you, with one question on screen: what the agent wants, its reason, and what the repo already has that does the same job. The rest keep going.

4. **Answer once.** Allow it, deny it, or say what to use instead. The answer becomes a rule and the ticket lands. The same thing is not asked again.

A new board starts on `auto`: an agent's plan is born approved and work starts at once, and a ticket waits for you only when it trips one of your rules or names something new. Plan mode (`plan`), where you approve an epic once before its tickets can be claimed, is the opt-in: `s` then `P` in the pane. The four policies are in [docs/ORCHESTRATION.md](docs/ORCHESTRATION.md).

## The gate

On by default. `TANDEM_VCS=0` on the gateway turns it off. Full reference: [docs/DECISIONS.md](docs/DECISIONS.md) and [docs/VCS.md](docs/VCS.md).

**Where it checks**

| Point | What happens |
|---|---|
| A ticket is proposed | Its text is matched against your rules. A ticket that names something denied or new is held for you before any code exists. |
| A ticket is claimed | The claim answer carries your rules for that repo, so the worker knows them before it writes code. |
| A ticket is completed | The landing gate. The rules and three built-in detectors run over exactly the commit that would land, then the ticket's check runs on it. This is the one that holds. |

**Rules** live in `~/.tandem/decisions.json`, outside every repo, so a ticket cannot loosen a rule in its own diff. Each is your sentence, a verdict, and what a script looks for in added lines: a dependency, an import, a host, an environment variable, a path, or a line pattern.

| Verdict | At landing |
|---|---|
| `deny` | Refuses the commit. The agent sees your sentence and where it matched. |
| `ask` | Parks the ticket with a question for you. |
| `allow` | Lets one named thing in, in one repo. |

**Three detectors ask even when no rule names the thing:** a dependency no manifest in the repo had, a first datastore or service of its kind, and a secret-shaped environment variable the repo never mentioned. Three more only leave a note on the landing: a new outside host, a weakened test or CI file, and a shortcut marker such as `TODO` or "for now".

**The check** is a line in the ticket:

```text
Check: `pnpm --filter mcp-gateway exec tsx --test test/vcs.test.ts`
```

It runs in the ticket's worktree on the exact tree that would land. When it passes, the ticket becomes one commit on `tandem/<epic>` and the board gets a line Tandem wrote:

```text
Landed 2ef29c3be7 on tandem/loose (1 file(s), +2 -0; check `test -f b.txt` passed).
```

<p align="center">
  <img src="assets/readme/asks.svg" width="100%" alt="A grid of 634 dots, one per commit, with 23 lit. The three built-in detectors, replayed over 634 commits from two repos, asked on 23: about one in 28." />
</p>

Replayed over 634 commits from two agent-built repos, the three detectors asked on 23, about one in 28.

**What it does not catch.** Stated plainly, because a gate you over-trust is worse than none:

- A resource made from a command line leaves no diff. A cloud database created with a CLI is invisible to the landing gate.
- The gate does not judge the check. A weak check written by the fleet that does the work can pass wrong work.
- A bad choice that leaves no mark is invisible to a script: the wrong algorithm, a second copy of a helper, a design that works and ages badly.
- How often it misses has not been measured.
- Landing runs in the gateway on your machine. Agents on other machines are not covered.

**Without a board.** For everyday work with no ticket, the same gate runs on the diff in the repo, whichever agent wrote it: `tdmcli check`, or `tdmcli init --gate` to install it as a `pre-commit` hook and at the end of an agent's turn.

## Running the fleet

| | |
|---|---|
| **The pane** | `tdm` opens the board and your open questions in the terminal you are in, beside your agent session. One decision on screen, single-key answers. [docs/PANE.md](docs/PANE.md) |
| **Unattended runs** | `tdm keep` keeps a run going with no agent session alive. It has no model in it: it starts a worker for each ready ticket, and again for one a dead worker left executing, until the board drains. [docs/LAUNCH.md](docs/LAUNCH.md) |
| **Any harness** | An agent can start workers with `agent_launch` in `claude`, `codex`, or a harness you define in `~/.tandem/harnesses.json`. A ticket or a repo can never define a command. |
| **One queue** | Every session on the machine reads one queue. A claim is atomic: one winner, and the loser is told who holds the ticket. A claim nobody heartbeats for about 15 minutes can be taken over. |
| **One commit per ticket** | Each claimed ticket gets its own git worktree. It lands as one commit on the epic's branch, in order, and never touches your checkout. |
| **What shipped** | When an epic finishes, Tandem computes what changed from git history and writes it to the board. `tdmcli shipped` recomputes it. |

## If you are an agent reading this

Tandem is where the work you are given is recorded and where what you finish is checked. It is not a place to write plans for their own sake, and it is not a file you edit.

- Start with `canvas_connect` and the board's code, then `queue_next`. Work only a ticket you claimed with `task_claim`. If the claim answers `claimed: false`, another session holds it: take a different one.
- The claim answer may carry a `workspace` (a git worktree for that ticket) and `_decisions` (the owner's rules for the repo). Work in that worktree and build to those rules from the start.
- `task_complete` is the landing. If it answers `completed: false`, read its `landing` block and do what it says: change the code so the rule no longer matches, fix the failing check, or tell the human a question is waiting. The ticket's check is the whole bar: add no gate above it.
- The rules are the owner's and live outside the repo. Do not edit them, do not work around them, and do not use `--no-verify`.
- When the owner describes a rule, or corrects the same thing twice, call `rule_propose` and relay its `tellHuman` line. Never hand the owner a `tdmcli rule` command to type.
- You cannot approve work, and you never carry a human's yes.

The full loop, written to paste into `AGENTS.md` or `CLAUDE.md`, is under [Teach your sessions the loop](#teach-your-sessions-the-loop).

## The stack

| | |
|---|---|
| **Board** | Epics, tickets and claims in one SQLite file. |
| **Worktrees** | One per claimed ticket, and one commit when it lands. |
| **Checks** | The ticket's own command, run on the commit. |
| **Rules** | `deny`, `ask`, `allow`. |
| **Pane** | `tdm`: the board in your terminal. |
| **MCP** | 20 tools for any MCP client: Claude Code, Codex, Cursor. |

```mermaid
flowchart LR
  CC[Claude Code / Codex / Cursor /<br/>any MCP client]
  MCP["tdmcli<br/>(stdio MCP server)<br/>worktrees · rules · checks · landing"]
  T["tandem<br/>127.0.0.1:7891<br/>HTTP + WebSocket"]
  DB[("~/.tandem/tandem.db<br/>SQLite")]
  R[("~/.tandem/decisions.json<br/>your rules")]
  P[Pane in your terminal<br/>or board in your browser]
  G[(your git repo)]

  CC -- tool calls --> MCP -- HTTP --> T
  MCP --- R
  MCP -- one commit per ticket --> G
  T --- DB
  P <-- live --> T
```

A ticket's life. The server's word for a ticket that is ready to be claimed is `approved`; the pane shows it as `ready`.

```mermaid
stateDiagram-v2
  [*] --> proposed
  proposed --> approved: nothing tripped, or you approve
  proposed --> rejected: you reject
  approved --> executing: task_claim (one winner)
  executing --> executing: landing refused by a rule or the check, the agent fixes it
  executing --> executing: claim expires (~15 min, no heartbeat), another session may take it over
  executing --> done: landed
  executing --> failed: task_complete (failed)
  approved --> proposed: title or body edited
  done --> approved: reviewer requests changes
```

Roles: the browser and the pane are the human, the owner of every board in local mode. Anything that connects with a board code over MCP is an agent. Agents can propose work and rules, and claim. Only the human can approve, reject, delete, or save a rule.

## The queue underneath

<p align="center">
  <img src="assets/demo/claim-race.gif" width="720" alt="Two agent sessions claim from the same Tandem queue; one claim wins and the other is told who holds the task and moves on" />
</p>

When two sessions go for the same ticket, exactly one wins and the other is told who holds it. Two tests hold that line:

- [`TestClaimRaceHasOneWinner`](https://github.com/jaximus808/tandem/blob/main/apps/api/internal/store/sqlite/sqlite_test.go#L362-L421): 8 goroutines race one real SQLite row. Exactly 1 winner, 7 losers, and every loser is told who holds it.
- [`TestConcurrentWorkerClaimsProduceOneWinner`](https://github.com/jaximus808/tandem/blob/main/apps/api/internal/api/edge_claim_test.go#L290-L333): two workers claim the same task concurrently through the HTTP handler. Exactly one `200`, one `409`, and the `409` names the winner.

Run them with `cd apps/api && go test ./internal/store/sqlite ./internal/api -run 'ClaimRace|ConcurrentWorkerClaims'`.

## Install

```bash
npx -y tdmcli setup
```

1. Registers the MCP server with Claude Code at **user scope** (`claude mcp add --scope user tandem -- npx -y tdmcli`), so every project can reach Tandem. If `claude` isn't on your `PATH`, it prints the command for you to run.
2. Appends a short **Tandem** snippet to `~/.claude/CLAUDE.md` (idempotent) so plain phrases such as "make me a sprint board" or "a task board" map to Tandem instead of a markdown file.
3. Downloads this platform's `tandem` binary from the [latest release](https://github.com/jaximus808/tandem/releases) into `~/.tandem/bin`, starts it on `http://127.0.0.1:7891`, and opens the board.

Restart Claude Code afterwards and check:

```bash
claude mcp list
# tandem: npx -y tdmcli - ✓ Connected
```

Flags: `--project` registers in the current repo's `.mcp.json` instead of user scope; `--no-claude-md` skips the snippet; `--no-open` leaves the browser alone. Cursor, Codex and any other stdio MCP client spawn the same command: `npx -y tdmcli`.

The board in the terminal you are in, with nothing installed globally:

```bash
npx -y tdmcli pane
```

After `npm install -g tdmcli` the same thing is `tdm`.

## Teach your sessions the loop

`setup` gives Claude the phrases. For a repo that has its own board, pin it once:

```bash
npx -y tdmcli init --write
```

That creates a board, writes its code into the repo's `.mcp.json` as `TANDEM_CANVAS_CODE`, and appends the snippet below to `AGENTS.md`/`CLAUDE.md`. `init --pane --gate` also sets up the pane and the gate's hooks for the repo. If you'd rather paste the snippet yourself, replace `AB3XK9QZ` with your board's code:

````markdown
## Tandem task queue

The shared work queue for this repo is Tandem canvas `AB3XK9QZ`.

Every session:

1. `canvas_connect` with code `AB3XK9QZ` — once per session. Pass `role`
   ("executor" if you'll work tasks yourself, "planner" if you'll dispatch
   them to subagents) and a `name`. Keep the `session` handle it returns and
   pass it as `session` on every later Tandem call.
2. `queue_next` — the approved, ready-to-work queue. That is the entry point
   for work; don't go looking for it by reading the canvas. (`context_get`
   once if you need to orient on what this canvas is.)
3. Pick one task, `task_get` for its hydrated context (linked notes, roadmap
   items, its epic), then `task_claim` to claim it. The claim is atomic: if
   it returns `{ claimed: false, claimedBy }`, another session won — do NOT
   work on that task; go back to `queue_next` and take the next one.
4. Do the work. Every commit message for the task starts with its ticket
   ID, e.g. `TDM-7: add rate limiter`. On long work, `task_progress` with
   one line per meaningful step — it doubles as a heartbeat, so a task that
   runs past ~15 minutes doesn't become reclaimable underneath you.
5. `task_complete` with a `result` saying what was done and where — always
   include the commit hash(es) — plus `links` to the commit or PR.

In a git repo with a commit, the claim answer also carries
a `workspace`: a git worktree for that ticket. The agent works and commits
there, and `task_complete` squashes it into one commit on `tandem/<epic>`
instead of leaving it in your checkout. `TANDEM_VCS=0` on the gateway turns
this off. See [docs/VCS.md](docs/VCS.md).

Planning from a spec: when asked to decompose SPEC.md (or any spec file)
into work, use `epic_propose` — one epic per spec section, with that
section's tasks passed in the SAME call via `tasks`. In the epic body, record the spec file path,
the section heading, and the current commit SHA of the spec file. On an
`auto` board (the default) the plan is born approved: work it in the same
turn. Tickets the answer lists under `held` (a rule tripped), or the whole
plan on a `plan` board, wait for the owner: relay the answer's `tellHuman`
line, then `queue_wait`. Add more tasks to an existing epic later with
`task_propose` and that `epicId`. Before working a claimed task that belongs to an epic, diff
the spec section against the SHA recorded in the epic body: if the section
changed since the epic was planned, do not proceed — flag the task back
with `task_complete` using `status: "failed"` and an `error` noting the spec
drift, so the plan gets redone against the current spec.

If a task needs to deviate from the plan, don't silently do it — ask the
owner in chat, or propose the deviation with `task_propose` (on a `plan`
board, `requiresApproval: true` holds it for the owner; on `auto` only a rule
does, so propose one with `rule_propose` if the call should always be his).

When the owner describes a rule, or corrects the same thing twice, call
`rule_propose` with the sentence in the owner's words, the narrowest patterns
that catch it and an example line from the repo, and relay its `tellHuman`
line. Never hand the owner a `tdmcli rule` command to type, and never write
decisions.json.

Dispatching subagents instead of working tasks yourself? Connect with
`role: "planner"` and paste each ready task's `handoff` block from
`queue_next` into one subagent per task — you dispatch, they claim. Never
claim a task you won't personally do, and never hand a subagent your
`session` handle; the canvas code is what travels.
````

## Commands

All from `npx -y tdmcli <command>`, or `tdmcli <command>` and `tdm <command>` after `npm i -g tdmcli`. Each prints its options with `--help`.

| Command | What it does |
|---------|--------------|
| `tdm [FOLDER]` | Open the pane: the board and your open questions, live in this terminal. |
| `setup` | First-run onboarding: register the MCP server with Claude Code, teach it the phrases, download and start the server, open the board. |
| `init` | Set up the current repo: create a board, write `.mcp.json`, print the agent snippet. `--write` appends it; `--pane` and `--gate` add the pane and the gate's hooks. |
| `rule "<sentence>" --deny\|--ask\|--allow …` | Write a rule. Checked against its example and replayed over git history before it is saved. |
| `rules` | List the rules. `rules suggest` prints rules suggested from what the repo already uses; `rules drop <id>` retires one. `rules proposed` lists the rules agents proposed with `rule_propose`; `rules take <id>` saves one and `rules pass <id>` dismisses one. |
| `decisions` | List the gate's open questions. `decisions answer <id> allow\|deny\|use <text>` answers one as a rule. |
| `check` | Run the gate over a diff with no ticket: `--staged`, `--worktree`, or `<base>..<head>`. Exit 0 clean, 1 refused, 2 asked. |
| `keep` | Keep a board's run going with no agent session alive, until the board drains. |
| `shipped [EPIC]` | An epic's shipped map, computed from git history. |
| `chart` | Print the board's app chart: regions, then machines. |
| `repos` | The repos of the workspace here, and their settings. |
| `up` / `open [CODE]` / `down` | Start the local server, open a board, stop the server. |
| `listen --exec '…'` | Run a command when work is approved (local webhook listener). |
| *(no command)* | Run as the stdio MCP server, which is what your MCP client spawns. |

Writing a rule and answering a question only work from your own terminal, and refuse inside an agent's session. There is no MCP tool for either. An agent proposes a rule with `rule_propose` instead, and it is not in force until the owner saves it.

The MCP server also starts the backend itself the first time a tool call finds nothing listening locally. `TANDEM_AUTOSTART=0` turns that off.

## Where things live

| Path | What it is |
|------|------------|
| `~/.tandem/tandem.db` | Every board, ticket, note and webhook, in one SQLite file. Back it up by copying it. |
| `~/.tandem/decisions.json` | The rules. Outside every repo on purpose. |
| `~/.tandem/proposed-rules.json` | Rules agents proposed with `rule_propose`, waiting for the owner. Not in force. |
| `~/.tandem/harnesses.json` | The harnesses `agent_launch` and `keep` may start, beyond the built-in `claude` and `codex`. |
| `~/.tandem/repos.json` | Per-repo settings: base branch, check, whether tickets land. |
| `~/.tandem/secret` | The auto-generated JWT secret (keeps tokens valid across restarts). |
| `~/.tandem/images/`, `~/.tandem/logs/` | Uploaded images; the detached server's log. |
| `~/.tandem/bin/tandem` | The downloaded binary. `TANDEM_BIN` or a `tandem` on your `PATH` wins over it. |

`TANDEM_DATA_DIR` moves the whole directory; `PORT` moves the port. The server answers `GET /healthz` and `GET /api/config` (`{auth, local, version}`). Every server setting is documented in [`apps/api/.env.example`](apps/api/.env.example), and none is required.

## Run from source

| Path | What it is |
|------|------------|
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

The schema is `apps/api/internal/store/sqlite/schema.sql`, applied by `migrate.go` (a `schema_version` table; bump `schemaVersion` and add a step when it changes). More in [docs/DEV.md](docs/DEV.md). The graphics in this README are written by `scripts/readme-graphics.py assets/readme`.

## Releases

The server version is `apps/api/VERSION`. Tagging it publishes the binaries:

```bash
git tag v0.2.3 && git push origin v0.2.3
```

[`release.yml`](.github/workflows/release.yml) builds darwin / linux / windows × amd64 / arm64 and attaches them (plus `SHA256SUMS`) to the GitHub Release, which is what `up` downloads (`TANDEM_VERSION` pins one; default latest). The gateway's npm release is separate: `tdmcli-v*` tags, [`release-mcp-gateway.yml`](.github/workflows/release-mcp-gateway.yml).

## MCP tool surface

The default surface is a **20-tool intent facade** shaped like the work loop: `canvas_connect`, `canvas_create`, `agent_register`, `context_get`, `queue_next`, `queue_wait`, `task_find`, `task_get`, `task_claim`, `task_progress`, `task_complete`, `task_propose`, `task_amend`, `task_review`, `epic_propose`, `doc_write`, `doc_read`, `board_status`, `agent_launch`, `rule_propose`. The raw CRUD surface (documents, notes, roadmap items, raw actions) is one opt-in away: `TANDEM_FULL_TOOLS=1` or `--full-tools`. Per-tool reference: [apps/mcp-gateway/README.md](apps/mcp-gateway/README.md#tools).

## Sharing one instance with a team

Everything above is local mode: one machine, one user, no sign-in. Running a shared instance with accounts, importing boards from the old hosted Tandem, and what the local-first move cut are in [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md).

## Credits

Several of the ideas here come from Lauren Tan's talk [All Code Is Slop (Except Mine)](https://www.youtube.com/watch?v=O_zcc6Xl12g) and the pstack plugin. They are paraphrased, not quoted. What Tandem took from pstack, and what it did not, is in [docs/PSTACK.md](docs/PSTACK.md).
