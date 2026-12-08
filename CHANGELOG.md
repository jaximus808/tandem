# Changelog — Tandem server

Releases of the `tandem` binary (version: `apps/api/VERSION`, tag `v<version>`).
The MCP gateway (`tdmcli`) has its own log in
[`apps/mcp-gateway/CHANGELOG.md`](apps/mcp-gateway/CHANGELOG.md).

## v0.5.10 — 2026-12-08

No change to the server. Released to stay on tdmcli's version.

## v0.5.9 — 2026-12-07

No change to the server. Released to stay on tdmcli's version.

## v0.5.8 — 2026-12-07

No change to the server's behaviour. Released to stay on tdmcli's version.

- **The browser board's link preview and page description match tdmcli.dev.**
  The page head names the site's description and the picture at
  `https://tdmcli.dev/link-preview.png`; the old picture and an FAQ block that
  described the hosted product are gone.

## v0.5.7 — 2026-12-07

Launch-eve fixes (TDM-133, 137, 145..149). The first server change since v0.2.5.

- **The server listens on 127.0.0.1 in local mode** (TDM-133). It used to
  listen on every interface, and in local mode any browser that loads the
  board is given the owner's session, so anyone on the same network could
  open the board as owner. `TANDEM_AUTH=google` still listens on all
  interfaces. `TANDEM_BIND=<host>` sets the host in either mode. Upgrade.
- **The browser board loads no outside font** (TDM-137). JetBrains Mono is
  served from the binary; the page named Google Fonts before. Its tab title
  and site name are "Tandem".
- **Browser board wording and marks** (TDM-145..149). The dashboard says
  "Boards" and hides the Public/Private column in local mode; the welcome
  page and the connect dialog link to the setup docs on tdmcli.dev instead of
  a path local mode does not serve; a dot pulses only for work in flight.

## v0.5.6 — 2026-12-07

No server change since v0.2.5. The version follows tdmcli's (0.5.6).

## v0.5.5 — 2026-12-07

No server change since v0.2.5. The version follows tdmcli's (0.5.5); a v0.5.4
or v0.2.5 server needs nothing.

## v0.5.4 — 2026-12-07

No server change since v0.2.5: the same code, built again under the new number.
From this release the server's version follows `tdmcli`'s, so the binary that
`npx -y tdmcli setup` downloads carries the same number as the package that
downloaded it. A server already running v0.2.5 needs nothing.

## v0.2.5 — 2026-12-06

Pairs with `tdmcli` 0.5.0. No schema version change and no migration step:
replacing the binary and restarting is enough. Existing boards keep their
approval policy.

- **New boards start on `auto`.** The `approval_policy` column default is
  `auto`, and creating or copying a canvas sets it explicitly, so a database
  made before this release also gives new boards `auto`.
- **`plan` is accepted** by `PATCH /api/canvases/{code}/approval-policy` as the
  name for `epic`; it is stored and answered as `epic`.

## v0.2.4 — 2026-12-06

Pairs with `tdmcli` 0.4.0. No schema change and no migration: replacing the
binary and restarting is enough.

- **A ticket whose agent went quiet is failed.** Once a minute the server
  fails every `executing` ticket whose claim is older than the claim lease
  plus `TANDEM_STALE_GRACE` (a Go duration, default `15m`, so 30 minutes after
  the last report), with the error `no report from <holder> for <n> min:
  stopped by Tandem` and an audit entry by `tandem`. It sends the state push,
  the fleet line and the `task.completed` webhook as any failure does. A
  ticket a person holds is never failed this way. `TANDEM_STALE_GRACE=0` (or
  `CLAIM_TTL_MINUTES=0`) turns it off.
- **The task list says how long each ticket has been held, and which are
  slow.** Every executing ticket in `GET /api/canvas/actions` carries
  `heldMinutes`, `quietMinutes`, `slow`, `slowAfterMinutes` and, when it
  decided, `medianHeldMinutes`. Slow is held longer than twice the median of
  the epic's finished tickets (with 3 or more finished), else longer than 45
  minutes. `board_status` passes them through on its `inFlight` rows.
- **A ticket keeps its claim history.** Each claim is recorded in the
  ticket's `payload.claims` (holder, time, last report; the newest 50), which
  `tdmcli trace` reads. Tickets claimed before this release have none.

## v0.2.3 — 2026-12-04

Paired package release: `tdmcli` 0.3.0, the new name of the npm package (see
its changelog). No schema change and no migration: replacing the binary and
restarting is enough.

- The web pages show the new install lines (`npx -y tdmcli`). Nothing else in
  the server changed.

## v0.2.2 — 2026-12-02

Paired gateway release: 3.6.0. No schema change and no
migration: replacing the binary and restarting is enough.

- **Approving an epic releases its held tickets too.** Tickets proposed with
  `requiresApproval` under an epic stayed `proposed` after the epic was
  approved, and an epic that was already approved could not be approved again
  to release them. One approval of the epic now releases every proposed ticket
  under it, and approving an approved epic again releases the ones proposed
  into it later. (`2475560`)
- **On `auto`, an epic is born approved unless its plan holds something
  back.** A plan proposed on an `auto` board landed `proposed` and waited for
  an approval the policy says it does not need. It is now born approved, with
  its tickets. `requiresApproval` on the plan holds the whole plan; on one
  ticket it holds that ticket and the epic, and one approval of the epic
  releases both. (`a52dd4e`)

## v0.2.1 — 2026-12-02

Paired gateway release: 3.5.0. No schema change and no
migration: replacing the binary and restarting is enough.

- **`GET` of a task returns the notes linked on its epic.** The task answer
  now carries `epic.linked`: the notes and roadmap items linked on the
  ticket's epic, hydrated the same way as the ticket's own links. The
  gateway's `task_get` passes it through, so a worker reads the plan's design
  note without the planner pasting it into every ticket. (`233ef6f`)
- **The context bundle lists the board's document tabs.** `GET` of the
  context bundle, which is what the gateway's `context_get` reads, now
  includes each document tab by name. That is the name `doc_read` takes.
  (`233ef6f`)
- **The context hint names tools that exist on the default surface.** It
  pointed at `canvas_state_read`. It now points at `board_status` and
  `doc_read`. (`233ef6f`)
- **Web: the Features page says 19 tools** and lists `agent_launch`.
  (`398eda9`)

`agent_launch` itself is in the gateway only and runs against any server from
v0.2.0. See [`apps/mcp-gateway/CHANGELOG.md`](apps/mcp-gateway/CHANGELOG.md)
and `docs/LAUNCH.md`.

## No server release: gateway 3.4.0 (2026-12-02)

gateway 3.4.0 changes only the gateway. The server stays at
0.2.0. The board now opens in a terminal pane beside the agent's session by
default instead of the web page (`TANDEM_PANE_AUTO=0` turns that off), and the
git handling works from a folder holding several repos, with settings per repo.
See `apps/mcp-gateway/CHANGELOG.md` and `docs/WORKSPACES.md`.

## No server release: gateway 3.3.0 (2026-12-01)

gateway 3.3.0 changes only the gateway. The server stays at
v0.2.0 and needs no restart or migration. Nothing in `apps/api`, `apps/web`,
`internal/shared` or the schema changed.

The gateway release turns on ticket worktrees, landing and the decision gate
by default (`TANDEM_VCS=0` turns them off), and adds the terminal pane
(`tdmcli pane`, `tdm`), statecharts and the app chart. See
[`apps/mcp-gateway/CHANGELOG.md`](apps/mcp-gateway/CHANGELOG.md) for what
changes on upgrade and what has not yet been verified outside the tests.

## v0.2.0 — 2026-10-28

Paired gateway release: 3.2.0.

### Board redesign: DESIGN.md v3 "Tool"

The web UI now looks like a working tool rather than generic AI-generated UI.
(TDM-10 `cef8b2b`, TDM-11 `6ef6e5c`, TDM-12 `85ea607`, TDM-13 `31e59cc`,
TDM-23 `c7164b9`)

- Primary buttons are ink, not indigo. The accent is a desaturated blue.
- Radii are capped at 6px. No more pills or `rounded-full` chips.
- Muted `state-*` tokens, so `executing` is teal instead of violet. A state
  reads as a dot plus a word on cards and chips.
- Borders instead of shadows. Lane headers are quieter, and the bulk bar is
  restyled.
- The dashboard defaults to a dense canvas list/table.
- Polish: one-off chips use the state-chip ground, the local-mode empty state
  drops account copy, and no label or badge is smaller than 10px.

### Bulk reject of approved work

- **API: reject approved, unclaimed tasks.** `RejectAction` used to accept only
  `proposed` tasks. It now also takes `approved` tasks that nobody has claimed.
  Claimed or finished tasks are refused with coded 409s (`reject_claimed`,
  `reject_finished`), and rejecting is still human-only. (TDM-14 `a6e3361`)
- **New `POST /api/canvas/actions/reject-batch`** with `{ ids, reason }`. It
  returns an outcome for each id.
- **Undo restores the prior state.** Undoing a rejection reads the origin from
  the audit trail, so a task that was rejected from `approved` goes back to
  `approved`, not `proposed`. `task.rejected` events and `queue_wait` carry
  `from: "approved"` when that applies.
- **Board: multi-select + bulk reject in the Ready lane**, with the same
  triage the Proposed lane already had. Selection is scoped to its lane. The
  board shows the reason for each refusal and offers a batch Undo.
  (TDM-15 `a0c52f5`)

### Agent monitor

- **Attribution keyed by agent id.** Claims used to be keyed by the claimant's
  name, so subagents that shared a name, or one agent holding several claims,
  overwrote each other. Tasks now record `actions.claimed_by_agent_id`, and
  every claim an agent holds is shown. **Schema change (schemaVersion 2): the
  database migrates at boot**, so restarting the server is enough.
  (TDM-16 `308dfa1`)
- **Distinct default agent names.** A registration with no name gets
  `<role>-<4 chars>`. A name already held by a different agent (another
  planner's worker, or a live sibling under the same parent) gets a suffix, so
  same-role subagents no longer merge into one agent. The same session
  re-registering its own name still refreshes that agent. (TDM-22 `d6c81be`)
- **Agents surface in the rail.** The fleet roster moved from a header popover
  to its own surface (Board / Agents / Documents / Summary). Each live agent is
  a row nested under its orchestrator, showing every ticket it holds, its
  newest progress line, time held, and lease state (with a stale-lease warning). The header
  shrinks to an avatar stack + count. (TDM-17 `e5d636b`)
- **Live "watch agent".** In local mode the server links each Tandem agent to
  its Claude Code transcript under `~/.claude/projects`, matched by the
  `agentId` its `canvas_connect` / `agent_register` result returned. It is served
  from `GET /api/canvas/agents/{agentId}/transcript` and streamed into the
  Agents surface's detail pane. The pane auto-scrolls, has a jump-to-latest
  button, collapses tool results, and pauses while hidden.
  (TDM-18 `4225f0c`, TDM-19 `0a0d907`)

#### Privacy: agent transcripts

The watch pane reads your Claude Code session files from disk. Limits:

- **Local mode only.** Under `TANDEM_AUTH=google` the endpoint always refuses
  (`403 transcripts_local_only`), because a self-hosted server must never expose
  its operator's files.
- **Opt out with `TANDEM_TRANSCRIPTS=off`** (or `0` / `false`).
- **`TANDEM_CLAUDE_DIR`** overrides the root it reads from. The default is
  `CLAUDE_CONFIG_DIR` if that is set, otherwise `~/.claude`.
- `/api/config` reports whether transcripts are available.

## v0.1.1 and earlier

The first local-first releases (2026-09-15) predate this file. See the git
history and the GitHub Releases.
