# tdmcli

MCP server, gate and terminal pane for [Tandem](https://github.com/jaximus808/tandem). Agents write code faster than you can read it. Tandem checks every commit an agent finishes by script before it lands: against rules you wrote once, and by the ticket's own check. It keeps the result as proof. Underneath is one queue any session can claim from without colliding, and a board you watch in your terminal or browser.

This is a standard [Model Context Protocol](https://modelcontextprotocol.io) stdio server. It is **not Claude-specific**. Claude Code, Codex and Cursor spawn it with `npx -y tdmcli`, and so can any other MCP client that runs a stdio server. An agent connects to a board by its code and works from the same board the owner watches in the pane or the browser.

## Ticket worktrees are on by default

When the gateway runs in a git repo with at least one commit:

- `task_claim` makes a git worktree for the ticket in `<repo>-tandem/`, beside the repo, and returns its path as `workspace`. The agent works there.
- `task_complete` squashes that worktree into one commit on a `tandem/<epic>` branch (or `tandem/loose`). Your checked-out branch is not touched. You merge or push `tandem/<epic>` yourself.
- Proposals that name a new dependency, datastore or secret env var wait for your approval under every policy, and `After:` lines hold tickets back in the queue.

Outside a git repo, in a bare repo, or in a repo with no commits, claim and complete work as before. To turn all of it off, set `TANDEM_VCS=0` in the gateway's environment:

```bash
claude mcp remove --scope user tandem
claude mcp add --scope user tandem -e TANDEM_VCS=0 -- npx -y tdmcli
```

Details: [`docs/VCS.md`](https://github.com/jaximus808/tandem/blob/main/docs/VCS.md) and [`docs/DECISIONS.md`](https://github.com/jaximus808/tandem/blob/main/docs/DECISIONS.md).

## The board and the task queue

`canvas_connect` binds the MCP session to one board by its code. From then on every tool call works on that board, and every write is sent over WebSocket to the pane, the browser and every other session on the same board.

The core loop is the **task queue**: a session proposes work as tickets, grouped into epics. On a new board (the `auto` policy) a ticket is approved as it is filed, unless it trips a rule or a built-in detector; that ticket waits for the owner. Any number of parallel sessions pull the ready queue, claim tickets atomically (exactly one winner per ticket; a loser is told the holder's name and moves on), and complete them. `task_complete` is the landing: the rules and the ticket's `Check:` line decide whether the commit lands. Every ticket carries a per-board ID (`TDM-7`) for commit messages, and every claim shows the claimant's name on the board.

## Run it locally

Tandem is a locally run tool: one binary with the web UI embedded and a SQLite database in `~/.tandem`. This package is both the MCP server your agent talks to **and** the launcher for that binary.

```bash
npx -y tdmcli setup                    # registers the MCP server with Claude Code (every repo),
                                       # teaches ~/.claude/CLAUDE.md the board vocabulary,
                                       # downloads the binary, starts it, opens the board
```

That's the whole install — restart Claude Code once so it picks up the new server. `setup` is safe to re-run, `--project` scopes it to one repo (`./.mcp.json` + `./CLAUDE.md` + `./.claude/skills/tdm`), `--no-claude-md` skips the snippet. It also writes the `/tdm` skill to `~/.claude/skills/tdm` (`--no-skill` skips it): typing `/tdm` in a Claude Code session opens the pane beside it. Tandem has no model in it, so the work is asked for in an agent session: build the usual way and tell the agent to use Tandem. The pieces are also available separately:

```bash
npx -y tdmcli up                       # just the server: downloads the binary on first run, starts it, opens the board
claude mcp add --scope user tandem -- npx -y tdmcli                # just the registration
```

`up` finds the server via `TANDEM_BIN`, then `tandem` on your `PATH`, then its own cached download in `~/.tandem/bin` — otherwise it fetches this platform's binary from the latest [GitHub release](https://github.com/jaximus808/tandem/releases) (pin one with `TANDEM_VERSION=0.1.0`) and verifies it against the release's `SHA256SUMS`. A server already running on the port is reused, never duplicated.

| Command                      | Effect                                                                                  |
| ---------------------------- | --------------------------------------------------------------------------------------- |
| `tdmcli setup`               | Register with Claude Code (user scope) + CLAUDE.md snippet + `up`. `--project` for one repo. |
| `tdmcli up`                  | Start the server (detached; logs in `~/.tandem/logs/tandem.log`) and open the board: the pane beside this terminal, else the browser. |
| `tdmcli up --code AB3XK9QZ` | Same, opening on that canvas. `--web` opens the browser instead of the pane, `--no-open` opens neither, `-f` runs attached. |
| `tdmcli open [CODE]`         | Open the board (or one canvas) in the pane beside this terminal, or with `--web` in the browser, starting the server first if needed. |
| `tdmcli down`                | Stop the server `up` started.                                                           |
| `tdmcli pane`                | The board, the fleet and your open decision questions, live in this terminal. `--once` prints one snapshot, `--line` one summary line. |
| `tdm [FOLDER]`               | The short command. With no subcommand it opens the pane (for `FOLDER` when given). `tdm <subcommand>` is `tdmcli <subcommand>`. |
| `tdmcli shipped [EPIC]`      | Compute a finished epic's shipped map from git history (ship state, each ticket's commits, the changes by area, behaviour, tests, docs, checks) and write it to the board's `Shipped` tab. `--print` writes nothing, `--list` lists the finished epics. |
| `tdmcli chart`               | Print the board's app chart. `--check` exits 1 on a stored machine with an error, `--html [FILE]` writes it as one HTML file. |
| `tdmcli decisions`           | List the decision gate's open questions. `decisions answer <id> allow\|deny\|use <text>` answers one as a rule. |
| `tdmcli rule "<sentence>" --deny\|--ask\|--allow ...` | Write a rule, checked against its example and replayed over git history before it is saved. |
| `tdmcli rules`               | List your rules. `rules drop <id>` retires one, `rules restore <id>` brings it back.     |
| `tdmcli check`               | Run the decision gate over a diff with no ticket: `--staged` (default), `--worktree`, or `<base>..<head>`. Exit 0 clean, 1 refused, 2 asked. |

**The pane opens beside the agent by itself.** When an agent session started in a terminal connects to a board, the MCP server opens `tdmcli pane` on that board in a split beside the session: tmux, Zellij, WezTerm, kitty (remote control on), iTerm2, or Ghostty on macOS. Once per session, never a second pane for the same folder, never for a subagent, never in CI or over SSH without tmux or Zellij. The agent is told to point you at it, with the web URL as the alternative. `TANDEM_PANE_AUTO=0` turns it off. Details: `docs/PANE.md`, "Opening by itself beside the agent".

You don't even have to run `up` yourself: the MCP server **auto-starts the backend** the first time a tool call finds nothing listening on the local port, then retries the call — so an agent's first `canvas_connect` on a cold machine brings the board up. Set `TANDEM_AUTOSTART=0` to turn that off, `TANDEM_AUTOSTART_OPEN=1` to have it open the browser too.

## Quick start

From inside your project directory:

```bash
npx tdmcli init
```

One command takes you from nothing to a wired-up project. It:

1. creates a canvas (named after the folder, or `--name "My board"`),
2. merges a `tandem` entry into the project's `.mcp.json` — other MCP servers are left exactly as they were — pinning the canvas code as `TANDEM_CANVAS_CODE`,
3. prints the share code, the board URL, and (for a canvas it just created) the private claim link that makes it yours,
4. prints an `AGENTS.md` / `CLAUDE.md` snippet teaching agents the queue-first loop — `--write` appends it for you,
5. writes `.claude/agents/tandem-worker.md`: the Claude Code agent an orchestrator spawns each worker as, limited to `Read, Edit, Write, Bash, Grep, Glob` and the five Tandem tools a ticket takes. A file already there is never overwritten.

Then restart your agent CLI so it picks up the new server.

| Flag           | Effect                                                            |
| -------------- | ----------------------------------------------------------------- |
| `--name <name>` | Name for the new canvas. Default: the folder's name.              |
| `--code <CODE>` | Wire up an **existing** canvas instead of creating one.           |
| `--write`       | Append the queue snippet to `AGENTS.md` / `CLAUDE.md`.            |
| `--force`       | Create a new canvas even if this project is already wired.        |
| `--dir <path>`  | Project directory to configure. Default: cwd.                     |
| `--worker`      | On a project already set up: write the worker agent, and nothing else. |
| `--no-worker`   | Do not write the worker agent.                                    |
| `--plan`        | Put the new board on plan mode: an agent's epic waits for approval, then its tickets start. Without it the board is on `auto` and `init` prints one line saying so; `s` then `P` in `tdmcli pane` switches it later. |

**Re-running is safe.** If `.mcp.json` already points the `tandem` server at a canvas, `init` prints that code and URL, changes nothing, and exits `0`. Use `--force` to create a fresh canvas, or `--code` to repoint.

## Install

### npx (recommended)

No install. Drop this into your MCP client config:

```json
{
  "mcpServers": {
    "tandem": {
      "command": "npx",
      "args": ["-y", "tdmcli"]
    }
  }
}
```

This talks to the local server at `http://127.0.0.1:7891` out of the box — no `API_URL` needed, and it starts the server itself if nothing is listening (see [Run it locally](#run-it-locally)). To point at a self-hosted instance instead, add `"env": { "API_URL": "https://tandem.example.com" }`.

### Global install

```bash
npm install -g tdmcli
# then in MCP config:
#   "command": "tdmcli"
# and on the CLI:
#   tdmcli setup / up / open / down / init
```

tdmcli asks npm for its latest version once a day and says when the one running is behind (in `canvas_connect`'s answer, the pane's top line and `tdmcli --version`); `TANDEM_NO_UPDATE_CHECK=1` turns it off.

The command is deliberately `tdmcli`, not `tandem`: the Go server binary is called `tandem`, and `up` must not mistake a same-named npm shim on the PATH for it. (`npx tandem …` will **not** work either — `tandem` is an unrelated package on npm.)

### From source

```bash
git clone https://github.com/jaximus808/tandem.git
cd tandem
pnpm install
pnpm --filter tdmcli build
# point your client at apps/mcp-gateway/dist/index.js
```

## Configuration

| Env var             | Default                    | Purpose                                                                                                                                             |
| ------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `API_URL`           | `http://127.0.0.1:7891`    | Tandem HTTP API base URL — the local server. Only set this for a self-hosted instance.                                                            |
| `TANDEM_DATA_DIR`   | `~/.tandem`                | Where the local server keeps its database, images, logs, the cached binary (`bin/`) and the pid file `up` writes.                                  |
| `TANDEM_VERSION`    | `latest`                   | Server release `up` downloads when nothing is cached (the gateway and the server are separate version lines).                                     |
| `TANDEM_BIN`        | _(unset)_                  | Path to a `tandem` binary to run instead of the downloaded one (e.g. one you built with `scripts/build.sh`).                                      |
| `TANDEM_AUTOSTART`  | _(unset = on)_             | Set to `0` to stop the MCP server from starting the local backend itself when a tool call finds nothing listening. Only ever applies to a loopback `API_URL`. |
| `TANDEM_AUTOSTART_OPEN` | _(unset)_              | Set to `1` to also open the browser when the MCP server auto-starts the backend.                                                                   |
| `TANDEM_PANE_AUTO`  | _(unset = on)_             | Set to `0` (or `false`, `off`, `no`) to stop the pane opening beside an agent's session when it connects to a board, and to make `up`, `open` and `setup` open the browser. |
| `TANDEM_TOKEN`      | _(unset)_                  | Personal access token, for a **self-hosted** Tandem running with sign-in (`TANDEM_AUTH=google`) — lets the agent act as **you** on private and shared canvases. Mint one at `<API_URL>/me`. Locally there are no accounts and it is never needed. |
| `TANDEM_VCS`        | _(unset = on)_             | Ticket worktrees, landing and the decision gate. Set to `0` (or `false`, `off`, `no`) to turn them off. See the upgrade note above.                  |
| `TANDEM_LAUNCH`     | _(unset = on)_             | The `agent_launch` tool. Set to `0` (or `false`, `off`, `no`) to turn it off: it is then not advertised and a call answers `launch_off`. On the HTTP gateway it is off unless set to `1`. Harnesses and the per-board process limit are in `~/.tandem/harnesses.json`. See [`docs/LAUNCH.md`](https://github.com/jaximus808/tandem/blob/main/docs/LAUNCH.md). |
| `TANDEM_FULL_TOOLS` | _(unset)_                  | Set to `1` to also advertise the full CRUD surface (documents, notes, roadmap items, raw actions, …) alongside the default intent facade. Same as `--full-tools`.    |
| `TANDEM_LONG_HANDLES` | _(unset)_                  | Set to `1` to make the stdio server answer with the long `session` handle (the whole signed binding, about 850 characters) in place of the short one (`s_` and 12 characters, kept in the process). |
| `TANDEM_NO_UPDATE_CHECK` | _(unset)_             | Set to `1` to stop tdmcli asking npm, once a day, for its latest version. Off when `CI` is set.                                                     |
| `TANDEM_CANVAS_CODE` | _(unset)_                 | This project's canvas code, written by `init`. Named in the `canvas_connect` tool description so the agent knows which canvas it belongs to, and used as the default when it calls `canvas_connect` without one. |
| `MCP_TRACE`         | _(unset)_                  | Per-tool-call timing on stderr, plus a session summary on exit. `1` for human-readable lines, `json` for one JSON object per line. See [Tracing](#tracing). |
| `REQUEST_TIMEOUT_MS` | `15000`                   | Per-request timeout for calls to the Tandem API. `queue_wait` is exempt — its deadline is derived from the wait it asked for, so a long wait is never cut short by this budget. |

On a self-hosted instance with sign-in, mint a token under **Access tokens** at `<API_URL>/me` and add it to your MCP client config:

```json
{
  "mcpServers": {
    "tandem": {
      "command": "npx",
      "args": ["-y", "tdmcli"],
      "env": { "TANDEM_TOKEN": "tdm_pat_…" }
    }
  }
}
```

## Tracing

When a session feels slow, `MCP_TRACE` answers *which tool, and was it us or the network*. Everything it emits goes to **stderr** — stdout carries the MCP protocol frames — so it is safe to leave on and read from your client's MCP log.

```json
{
  "mcpServers": {
    "tandem": {
      "command": "npx",
      "args": ["-y", "tdmcli"],
      "env": { "MCP_TRACE": "1" }
    }
  }
}
```

### `MCP_TRACE=1` — human-readable

One line per tool call, then a summary block when the session ends:

```text
[tdmcli] call tool=canvas_connect ms=312.4 api=298.1 api_calls=1 ok
[tdmcli] call tool=queue_next ms=141.7 api=132.9 api_calls=1 ok
[tdmcli] call tool=task_claim ms=96.2 api=88.0 api_calls=1 error
[tdmcli] summary session=94.2s calls=3 errors=1 handler=550.3ms api=519.0ms(94%) overhead=31.3ms http=3
[tdmcli] summary tool=canvas_connect calls=1 total=312.4ms avg=312.4ms max=312.4ms api=298.1ms errors=0
[tdmcli] summary tool=queue_next calls=1 total=141.7ms avg=141.7ms max=141.7ms api=132.9ms errors=0
[tdmcli] summary tool=task_claim calls=1 total=96.2ms avg=96.2ms max=96.2ms api=88.0ms errors=1
```

| Field       | Meaning                                                                                  |
| ----------- | ---------------------------------------------------------------------------------------- |
| `ms`        | Total time inside the tool handler.                                                        |
| `api`       | Sum of the HTTP round-trips to the Tandem API made during that call.                       |
| `api_calls` | The number of HTTP requests the call made. A `2` on a "single" operation is worth a look. |
| `ok`/`error`| Whether the tool returned a result or an error payload.                                    |
| `overhead`  | (summary) `handler − api`: everything that wasn't waiting on the API.                      |
| `session`   | (summary) Wall-clock length of the whole session.                                          |

The summary shows the **top 5 tools by total time**; anything past that collapses into a `+N more tools` line. Every line is prefixed `[tdmcli] summary`, so `grep 'tdmcli. summary'` pulls the whole block out of an interleaved log.

### `MCP_TRACE=json` — machine-readable

Same fields, one JSON object per line, so the numbers can be scraped straight out of the log:

```text
{"t":"call","ts":"2026-07-29T05:25:47.373Z","tool":"canvas_connect","ms":312.4,"apiMs":298.1,"apiCalls":1,"overheadMs":14.3,"ok":true}
{"t":"call","ts":"2026-07-29T05:25:52.118Z","tool":"queue_next","ms":141.7,"apiMs":132.9,"apiCalls":1,"overheadMs":8.8,"ok":true}
{"t":"summary","sessionMs":94200,"calls":2,"errors":0,"handlerMs":454.1,"apiMs":431,"overheadMs":23.1,"apiPct":95,"apiCalls":2,"tools":[{"tool":"canvas_connect","calls":1,"errors":0,"totalMs":312.4,"avgMs":312.4,"maxMs":312.4,"apiMs":298.1,"apiCalls":1},{"tool":"queue_next","calls":1,"errors":0,"totalMs":141.7,"avgMs":141.7,"maxMs":141.7,"apiMs":132.9,"apiCalls":1}],"hiddenTools":0,"hiddenMs":0}
```

### Notes

- **Off by default, and free when off.** Unset (or `0` / `off` / `false`) allocates no timers, no accumulators and no clock reads, and installs no signal handlers. `TANDEM_MCP_TIMING` still works as an alias for `MCP_TRACE=1`.
- **`api` measures the round-trip**, request sent → response headers received (including the full wait on a timeout or a connection failure). Reading and parsing the JSON body happens in the handler, so it lands in `overhead`.
- **The summary prints on the way out**: `SIGINT`, `SIGTERM`, or the client closing stdin — the normal end of an MCP stdio session. A session that made no tool calls prints nothing.
- The HTTP gateway (`dist/http.js`) honours the same variable; it also keeps its own per-request routing trace, which is on by default there and silenced with `MCP_TRACE=0`.

## Tools

The default surface is a **20-tool intent facade** shaped like the work loop, not like the API:

| Tool             | Purpose                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------- |
| `canvas_connect` | Bind the session to a canvas by 8-char code. Required first; returns the `session` handle and the share URL. Pass `role` (+ `name`, `model`, `parentAgentId`) to **register in the same call** — you get an `agentId` and a handle already carrying it. |
| `canvas_create`  | The other entry point: CREATE a canvas and bind to it in one step, when the user gave no code. Returns the share `url` (surface it immediately) plus, for agent-created canvases, a private `claimUrl` the user opens to take ownership. |
| `agent_register` | Register or re-register this session's identity after connect — fix a rejected `parentAgentId`, record the model, switch role. |
| `context_get`    | The canvas briefing in one cheap call — identity, mode, document tabs, per-kind counts, queue state.        |
| `queue_next`     | The approved tasks ready to work, compact. The entry point for work.                                        |
| `queue_wait`     | Wait for work instead of ending your turn: one call that returns the moment something is approved, with the same dispatch-ready `handoff` blocks. `status: "timeout"` means "nothing yet, call again" — not an error. Optional `timeoutSeconds` (default 25, max 60) and `epicId`. |
| `task_find`      | Find a task by NAME when you have no id — substring/word match over titles (then bodies), optional `state` filter. Returns just the matches, so a description never costs a board read. A ticket ref is resolved directly. |
| `task_get`       | One task with its linked context hydrated — all a session needs to start.                                   |
| `task_claim`     | Atomic claim (`approved` → `executing`). Losers get `{ claimed: false, claimedBy }` and move on.             |
| `task_progress`  | Mid-flight progress on a task you claimed; stored on the task, returned by `task_get`. Also a heartbeat — each report extends your claim, so long work keeps its task. |
| `task_complete`  | Finish with a `result` (include commit hashes) plus `links` (commit / PR / branch URLs), or `status: "failed"` + `error`. |
| `task_propose`   | Propose one task or a whole plan (`tasks: [...]`). On an `auto` board it is approved as it is filed unless it trips a rule or a detector; under the other policies it lands `proposed`. Answers each created ticket as `{ id, ticketId, title, state }`, never its body: a plan's list is `tasks`, as on `epic_propose` (it was `actions`, the whole rows). |
| `task_amend`     | Correct or withdraw a task YOU proposed — only while it is still `proposed`, unclaimed, and yours.            |
| `task_review`    | The reviewer's one verb, two outcomes: `pass` approves a task a DIFFERENT agent proposed; `changes_requested` (with a required `reason`) sends a DIFFERENT agent's finished work back to the ready queue. Only on a canvas whose owner turned on the `peer` approval policy. Never your own work, never an epic, and never a rejection — killing work stays human. |
| `epic_propose`   | Propose an epic, optionally with its whole plan (`tasks: [...]`) in one call. On an `auto` board the plan is approved as it is filed unless it trips a rule or a detector; in plan mode the owner approves the epic once and that releases every ticket under it. |
| `doc_write`      | Leave context behind as a markdown note; names a tab and creates it if new.                                  |
| `doc_read`       | Read one document tab back — `document` is the tab's name (case-insensitive) or id; returns its notes with their markdown and `noteId`s, scoped server-side so it never pulls the rest of the canvas. Never creates a tab; an unknown name comes back naming the ones that exist. |
| `board_status`   | Board-shaped overview — counts by state, epics, and every in-flight task as a report line (holder, claim age, last progress note, `staleClaim` past the lease) — without dumping the canvas. Compact by default: each epic is counts plus the first line of its summary, and `doneOmitted` gives the count of finished-ticket lines it is holding back. Pass `epic` (id, or enough of the title to name it) to expand exactly ONE batch into its per-ticket account. |
| `agent_launch`   | Start one agent process in a named harness (`claude`, `codex`, or one the owner defined in `~/.tandem/harnesses.json`): `task` for a worker on one ready ticket, `epic` for a child orchestrator on one approved epic. The process connects under the caller and claims its own ticket; the caller claims and completes nothing. A refusal comes back as data: `{ launched: false, refusal, reason, _next }`. Not advertised with `TANDEM_LAUNCH=0` or on the HTTP gateway. See [`docs/LAUNCH.md`](https://github.com/jaximus808/tandem/blob/main/docs/LAUNCH.md). |
| `rule_propose`   | Propose a rule the owner described in chat: the sentence, the narrowest patterns, a folder scope, an example line. Checked as `tdmcli rule --dry-run` checks one, then kept in `proposed-rules.json` until the owner saves it in the pane: `a` on it under Waiting, with no `y`. Never writes `decisions.json`; never hand the owner a `tdmcli rule` command to type. |

The loop: `canvas_connect` → `queue_next` → `task_get` → `task_claim` → work (`task_progress`, `doc_write`) → `task_complete`.

Every tool but the two connectors (`canvas_connect`, `canvas_create`) takes the `session` handle. Pass it on every call, since the MCP connection can reset between calls. The connectors RETURN it.

Reading a tab is `doc_read`, not a hand-built HTTP call: `context_get` lists the tabs, `doc_read` returns one tab's notes. Keep the `noteId` of anything you plan to revise — `doc_write` without it appends a second note instead of updating the one you read.

`task_review` **replaced** `task_approve` on this manifest (it cost the surface no slot). `task_approve` stays **callable** with its old behaviour and response shape, so sessions and prompts that learned it keep working — it is just no longer advertised, and it only ever did the approve half. New work uses `task_review`. The review loop itself, including the moves it deliberately refuses to make, is documented in [`docs/ORCHESTRATION.md` §5](https://github.com/jaximus808/tandem/blob/main/docs/ORCHESTRATION.md).

### The full CRUD surface

Behind `TANDEM_FULL_TOOLS=1` (or `tdmcli --full-tools`) the gateway **also** advertises the ~40-tool CRUD surface — documents, notes, roadmap items, agent registration, epics — each with `add` / `update` / `delete` and `_batch` variants, plus `canvas_state_read`. It is additive: you get the facade *and* CRUD. Full schemas come back from the MCP `tools/list` request, or see [`src/tools.ts`](https://github.com/jaximus808/tandem/blob/main/apps/mcp-gateway/src/tools.ts).

Those tools stay **callable** either way. The flag decides which tools are *advertised*, so existing prompts that name `canvas_task_list` keep working against the default manifest.

## Example session

```text
agent: canvas_connect { "code": "AB3XK9QZ" }
  → { connected: true, canvasName: "acme-api", url: "http://127.0.0.1:7891/c/AB3XK9QZ", session: "…" }

agent: queue_next { "session": "…" }
  → [{ id: "…", ticketId: "TDM-7", title: "Add rate limiter", state: "approved" }, …]

agent: task_get { "id": "…", "session": "…" }
  → { action: {…}, linked: [ …notes / roadmap items with the real brief… ] }

agent: task_claim { "id": "…", "session": "…" }
  → { claimed: true, action: { ticketId: "TDM-7", … } }
    # another session got { claimed: false, claimedBy: "exec-1" } and took the next task

  …work happens; commits start with "TDM-7: …"…

agent: task_complete { "id": "…", "result": "Rate limiter added — commit a1b2c3d",
                       "links": ["https://github.com/acme/api/pull/214"], "session": "…" }
```

The human watches the board move in the browser — cards flip to *executing* with the claimant's name, results land as tasks complete — in real time, no refresh. GitHub links passed to `task_complete` show a live status on the card (merged, open, checks failing), read straight from GitHub.

## Multi-agent

Any number of sessions connect to the same board and pull the same queue; claims are atomic, so each ticket has exactly one winner. An agent that dispatches others registers as role `planner` and puts its returned `agentId` in each subagent's prompt; each subagent registers as role `executor` with `parentAgentId` set to that id, so the board shows the workers grouped under the agent that dispatched them.

Hand-offs go through the board, not a shared prompt, so sessions in different clients and on different models can work the same queue.

## `listen` — approval-triggered orchestration

The other direction: instead of an agent polling the queue, the **board launches the agent**. `tdmcli listen` is a local HTTP listener for Tandem's outbound webhooks. You approve tasks in the browser, Tandem POSTs a signed `task.approved`, and the listener runs the command you gave it — with the approved tickets in its environment.

```bash
tdmcli listen --exec 'claude -p "Connect to canvas $TANDEM_CANVAS_CODE, run queue_next, claim and complete the approved tasks"'
```

The listener binds `127.0.0.1:8787` and never anything else. Against the local server that is all you need: add the webhook on your canvas (**Settings → Webhooks**) pointing at `http://127.0.0.1:8787/webhook` — in local mode the server's SSRF guard allows loopback targets. A self-hosted instance keeps the guard on, so put a **tunnel** in front of the listener there (e.g. `cloudflared tunnel --url http://127.0.0.1:8787`, then `https://<tunnel-host>/webhook`) or set `TANDEM_WEBHOOKS_ALLOW_PRIVATE=1` on that server. Copy the `whsec_…` secret when it's shown — it is shown once.

```bash
export TANDEM_WEBHOOK_SECRET=whsec_…
tdmcli listen --exec ./on-approval.sh --port 8787 --debounce 5000
```

### Flags

| Flag | Default | |
| --- | --- | --- |
| `--exec <command>` | *required* | Command run **via the shell** when work is approved. |
| `--port <n>` | `8787` | Bound to `127.0.0.1` only. Path is `/webhook`, method `POST`. |
| `--secret <whsec_…>` | `$TANDEM_WEBHOOK_SECRET` | The canvas webhook's signing secret. The flag wins over the env var; without either, startup fails. |
| `--events <csv>` | `task.approved` | Which events trigger. Others are acked `200` and ignored. Vocabulary: `task.approved`, `task.completed`, `task.claim_expired`. |
| `--debounce <ms>` | `5000` | Trailing-edge quiet period: each event restarts the timer, and one run fires once the burst stops. `0` disables coalescing. |
| `--help`, `-h` | | Print this contract. |

`--flag value` and `--flag=value` both work. An unknown flag is a usage error — the listener refuses to start rather than run with a typo'd flag at its default.

### Environment given to the command

On top of your own environment:

| Var | |
| --- | --- |
| `TANDEM_EVENT` | The distinct event types in this run, comma-joined — usually just `task.approved`. |
| `TANDEM_CANVAS_CODE` | Canvas code for `canvas_connect`: the payload's `canvas_code` if it ever has one, else the listener's own `$TANDEM_CANVAS_CODE` (the one `tdmcli init` writes into `.mcp.json`), else empty. In practice the second — the payload carries the canvas **id**, not the code. |
| `TANDEM_CANVAS_ID` | Canvas UUID straight from the event payload. Empty if absent. |
| `TANDEM_TICKETS` | Every ticket coalesced into this run, comma-separated — `TDM-56,TDM-57`. Empty string when none of the events carried one. |

### Guarantees

- **Verified.** `Tandem-Signature` is recomputed as HMAC-SHA256 over the **raw** `"<timestamp>.<body>"` bytes and compared in constant time. A missing, malformed, or stale `Tandem-Timestamp` (±60s replay window) is `400`; a missing, malformed, or mismatched signature is `401`. Everything that gets past verification is acked `200` — including duplicates and filtered-out event types — because a non-2xx would only earn a retry. An unsigned POST can never start a Claude on your machine.
- **One run per approval.** Retries reuse `Tandem-Delivery-Id`, and a repeated id is acked without re-running.
- **One run per epic.** Approving an epic fans out one webhook per task; they're coalesced by the debounce window into a single trigger whose `TANDEM_TICKETS` lists them all.
- **Never two at once.** Single-flight: approvals arriving while a command is running merge into exactly one follow-up run that starts when it exits. Nothing is dropped, nothing stacks up.
- Webhooks are acked immediately — the orchestrator runs detached — and logs (`received` / `ignored` / `deduped` / `triggered` / `exec exited`) go to stderr. `Ctrl-C` shuts down cleanly.

`tdmcli listen --help` prints the same contract. End-to-end wiring (creating the webhook on a board, tunnelling, and the prompt for the agent it starts) is in `docs/ORCHESTRATION.md` in the repo.

## License

MIT © Jaxon Poentis
