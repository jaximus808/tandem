# Tandem reference

The long form of the [README](../README.md): setup's steps, the agent loop, every command and file, building from source and releasing.

## Setup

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
## For agents

Tandem records the work an agent is given and checks the work it finishes.

- Start with `canvas_connect` and the board's code, then `queue_next`. Work only a ticket claimed with `task_claim`. `claimed: false` means another session holds it: take a different one.
- The claim answer may carry a `workspace` (a git worktree for that ticket) and `_decisions` (the owner's rules for the repo). Work in that worktree and build to those rules from the start.
- `task_complete` is the landing. If it answers `completed: false`, read its `landing` block and follow it: change the code so the rule no longer matches, fix the failing check, or tell the owner a question is waiting. The ticket's check is the whole bar: add no gate above it.
- The rules belong to the owner and live outside the repo. Do not edit them, do not work around them, and do not use `--no-verify`.
- When the owner describes a rule, or corrects the same thing twice, call `rule_propose` and relay its `tellHuman` line. Never hand the owner a `tdmcli rule` command to type.
- An agent cannot approve work and never carries a human's yes.

The loop written for `AGENTS.md` or `CLAUDE.md` is under [Agent instructions](#agent-instructions).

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

`TANDEM_DATA_DIR` moves the whole directory; `PORT` moves the port. In local mode the server listens on 127.0.0.1 only; under `TANDEM_AUTH=google` it listens on all interfaces. `TANDEM_BIND=<host>` sets the host in either mode. In local mode anyone able to reach that host opens the board as owner. The server answers `GET /healthz` and `GET /api/config` (`{auth, local, version}`). Every server setting is in [`apps/api/.env.example`](../apps/api/.env.example), and none is required.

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

## Running a fleet

- `tdm` opens the pane: the board and the open questions in the current terminal, beside the agent session, answered with single keys. [docs/PANE.md](PANE.md)
- A new board is on the `auto` approval policy: tickets are approved as they are filed, and only one that trips a rule or detector waits. `strict`, `epic` and `peer` put a human or a reviewer agent in front of the queue; `s` then `P` in the pane changes it. [docs/ORCHESTRATION.md](ORCHESTRATION.md)
- `tdm keep` keeps a run going with no agent session alive, and an agent can start workers with `agent_launch`. Both are described under [the README](../README.md#fleet).
- Every session on the machine reads one queue. A claim nobody heartbeats for about 15 minutes can be taken over. After 30 minutes with no report the server marks the task failed.
- A ticket that changes behaviour can carry a small state machine, drawn in the pane's Behaviour section. This is an experiment. [docs/STATECHART.md](STATECHART.md)
- When an epic finishes, Tandem computes the epic's changes from git history and writes them to the board. `tdmcli shipped` recomputes it.

## MCP tools

The default surface is 20 tools: `canvas_connect`, `canvas_create`, `agent_register`, `context_get`, `queue_next`, `queue_wait`, `task_find`, `task_get`, `task_claim`, `task_progress`, `task_complete`, `task_propose`, `task_amend`, `task_review`, `epic_propose`, `doc_write`, `doc_read`, `board_status`, `agent_launch`, `rule_propose`. The raw CRUD surface (documents, notes, roadmap items, raw actions) is behind `TANDEM_FULL_TOOLS=1` or `--full-tools`. Per-tool reference: [apps/mcp-gateway/README.md](../apps/mcp-gateway/README.md#tools).

## Shared instances

Everything above is local mode: one machine, one user, no sign-in. Running a shared instance with accounts, importing boards from the old hosted Tandem, and the parts the move to local cut are in [docs/SELF-HOSTING.md](SELF-HOSTING.md).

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

The schema is `apps/api/internal/store/sqlite/schema.sql`, applied by `migrate.go` (a `schema_version` table; bump `schemaVersion` and add a step when it changes). More in [docs/DEV.md](DEV.md).

## Releases

The server version is `apps/api/VERSION`, and it follows the `tdmcli` version. Tagging it publishes the binaries:

```bash
git tag v0.5.4 && git push origin v0.5.4
```

[`release.yml`](../.github/workflows/release.yml) builds darwin / linux / windows × amd64 / arm64 and attaches them (plus `SHA256SUMS`) to the GitHub Release, the release `up` downloads from (`TANDEM_VERSION` pins one; default latest). The gateway is published to npm from the owner's machine (`apps/mcp-gateway/publish.sh`, see [PUBLISHING.md](../apps/mcp-gateway/PUBLISHING.md)) and tagged `tdmcli-v*`. [`tests.yml`](../.github/workflows/tests.yml) builds and tests both on every push to `main`.
