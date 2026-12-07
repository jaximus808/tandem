# Tandem MCP tools — per-tool reference

The **intent facade** is Tandem's default MCP surface: 20 tools shaped like the
things an agent session actually does, in the order it does them. It is defined
in `apps/mcp-gateway/src/facade.ts` (`FACADE_RAW_TOOLS`, gated by
`FACADE_NAMES`); several tools borrow their schema and/or handler from the ~80-tool
CRUD surface in `apps/mcp-gateway/src/tools.ts`, so the two can never drift.

The CRUD surface is still callable but only *advertised* behind
`TANDEM_FULL_TOOLS=1` (or `tdmcli --full-tools`). Write against the 20 names
below.

The happy path:

```
canvas_connect (+ role: registers you) → context_get → queue_next → task_get
        → task_claim → (work, task_progress) → doc_write → task_complete
```

…and with subagents the same queue forks at `queue_next`: every ready task comes
back with a `handoff` block the orchestrator pastes into one subagent per task.
It dispatches; the workers claim. Waiting for approval is `queue_wait`, not
ending your turn.

Companion docs: `docs/ORCHESTRATION.md` (the live/webhook orchestration recipes,
the four approval policies, and the full refusal tables), `docs/LAUNCH.md`
(`agent_launch`: harnesses, limits, every refusal code, where its state is) and
the `tandem-watch` skill in `.claude/skills/tandem-watch/`.

## The 20 tools

| Tool | One line |
|---|---|
| [`canvas_connect`](#canvas_connect) | Bind the session to a canvas by code — and register your identity in the same call. |
| [`canvas_create`](#canvas_create) | Create a NEW canvas and bind to it, when the human gave you no code. |
| [`agent_register`](#agent_register) | Re-register: fix a rejected parent, record your model, switch role. |
| [`context_get`](#context_get) | The cheap one-call briefing: what this canvas is, its tabs, its queue. |
| [`queue_next`](#queue_next) | The approved, ready-to-work queue — with a paste-ready `handoff` per task. |
| [`queue_wait`](#queue_wait) | The same queue, but it WAITS on the server until work is approved. |
| [`task_find`](#task_find) | Turn a name ("the constraints task") into an id, without reading the board. |
| [`task_get`](#task_get) | One task with its linked context, its epic, and why it came back. |
| [`task_claim`](#task_claim) | Atomically claim a task you will personally do. |
| [`task_progress`](#task_progress) | One line of progress — and the heartbeat that keeps your claim. |
| [`task_complete`](#task_complete) | Finish a task with a result and evidence links. |
| [`task_propose`](#task_propose) | Propose one task, or a whole batch, for approval. |
| [`task_amend`](#task_amend) | Correct, retract, or resubmit a proposal YOU authored. |
| [`task_review`](#task_review) | The reviewer's one verb, two outcomes (`peer` canvases only). |
| [`epic_propose`](#epic_propose) | Propose the container AND its tickets in one call. |
| [`doc_write`](#doc_write) | Leave markdown context on a document tab. |
| [`doc_read`](#doc_read) | Read one document tab back, budgeted and paged. |
| [`board_status`](#board_status) | Where the project stands: counts, epics, who holds what. |
| [`agent_launch`](#agent_launch) | Start one agent process: a worker on one ticket, or a child orchestrator on one epic. With `keep`: start the board's keeper, which starts the workers itself. |
| [`rule_propose`](#rule_propose) | Propose a rule the owner described. It waits in the pane until the owner saves it. |

`agent_launch` is the one tool that can be missing from the manifest: it is not
advertised with `TANDEM_LAUNCH=0` or on the HTTP gateway (`docs/LAUNCH.md`). It
is still routed there, and a call answers `launch_off`.

---

## Two conventions that apply to (almost) everything

### 1. The `session` handle

`canvas_connect` (and `canvas_create`) returns a `session` string. **Pass it back
as the `session` argument on every later call.** The hosted MCP connection can
reset between calls; the handle re-binds you without reconnecting, which is why
every facade description repeats the line. Two handles supersede the connect-time
one:

- `agent_register` returns an **updated** handle carrying your agent identity.
- A winning `task_claim` returns an **updated** handle carrying the claim's
  fencing token (`claimGeneration`) — later `task_progress` / `task_complete`
  calls present it, so a superseded lease is refused by generation, not just by
  name.

Switch to the newest handle you were given. `session` is omitted from the
per-tool parameter lists below; assume it on all of them.

**Two forms.** The stdio server (`npx tdmcli`, one process per
client) answers with a short handle: `s_` and 12 random characters, 14 in all.
The binding itself stays in that process, so the model carries 14 characters on
each call where the long form is about 850. The hosted HTTP sidecar answers
with the long form, which is the whole signed binding: there a call can land
on a gateway that has never seen the session, and only a handle that *is* the
session survives that.

| handle | accepted by | when it is not known |
| --- | --- | --- |
| `s_…` (short) | the stdio process that handed it out | Refused: `This session handle is not known to this gateway process…`. The gateway restarted, or the handle is another process's. Call `canvas_connect` again with the code and the same `name` and `role`; a task you hold is claimed again under that name. |
| `eyJ…` (long) | every gateway, the stdio one included | Refused as an invalid handle when its signature does not match. |

A binding that changes (an identity registered, a claim's fencing token) gets
its own short handle; the older one keeps meaning what it meant. A process
keeps 2,000 of them and forgets the oldest past that. `TANDEM_LONG_HANDLES=1`
makes the stdio server answer with the long form.

### 2. Task ids accept ticket refs

Everywhere a task `id` is taken — `task_get`, `task_claim`, `task_progress`,
`task_complete`, `task_amend`, `task_review`, `task_find` — the argument is the
task's uuid **or** its ticket ref. `TDM-21`, `tdm-21`, `#21` and `21` all resolve
to the same task (`TASK_ID_PROP` in `tools.ts`). Told "take on TDM-21", pass
`TDM-21` straight through: no lookup call, no board read.

A ref that names nothing on this canvas answers **404 `task_not_found`**, not
"invalid id". A missing or empty `id` is rejected in the gateway before any
request (`requireTaskId`), with a message naming both accepted forms.

---

<a id="canvas_connect"></a>
## `canvas_connect`

**Purpose** — Step 1 of every session: bind this session to a canvas by its
8-char code, and register your agent identity in the same call.

**Key parameters** (schema borrowed from the CRUD `canvas_connect`)

| Param | Notes |
|---|---|
| `code` | **Required.** The canvas code the human gave you, e.g. `TEGLQFXR`. |
| `role` | `planner` \| `executor`. Passing it is what REGISTERS you — `planner` if you dispatch to subagents, `executor` if you claim and work tasks yourself. |
| `name` | Agent name shown on the board, e.g. `opus-executor-3`. Omit it and you get a distinct `<role>-<4 chars>` one, so nameless subagents never merge. A name already held by a different agent (another planner's worker, or a live sibling under your parent) gets a suffix; the result's `name` is the one you claim under. |
| `model` | Self-asserted model id. Matters only on canvases with cross-model review turned on. |
| `parentAgentId` | The orchestrator's `agentId`, so the fleet view nests you under it. |

**Returns** — `{ connected: true, canvasId, canvasName, canvasCode, url,
agentId?, agent?, session, _surface_url_now, _session_note }`. Give `url` to the
user immediately, before you start work, so they can watch changes land.

**A worker's answer.** A connect that carries `parentAgentId` is a worker's: it
was handed the code by its planner, tells no user anything and opens no pane.
It gets what it acts on and nothing else:

```json
{ "connected": true, "agentId": "…", "name": "docs-executor", "session": "s_…" }
```

| also in it | when |
| --- | --- |
| `renamedFrom`, `nameNote` | The canvas gave it another name than the one it asked for. `name` is the one to claim under. |
| `agent: { registered, problem }` | The registration failed, or the parent was refused and it came up unparented. |

The canvas's id, name, code and url, the pane's status, the registration
record, `_surface_url_now` and `_session_note` are left out: 1,266 characters
to 380 on the same call, 303 of them a long session handle (14 from the stdio
server). With `TANDEM_FULL_TOOLS=1` a worker gets the whole answer, still
without `_surface_url_now`.

**Refusals / edges**

- A rejected `parentAgentId` **never fails the connect**: registration is retried
  without the parent and the result carries `agent.problem` (and, in the whole
  answer, `agent.parentAgentId: null`). You come up unparented and working.
- There is no `orchestrator` role. An orchestrator connects as `planner`; its
  subagents connect as `executor` with `parentAgentId` set to the planner's
  `agentId`.
- Calling it again switches the session to a different canvas.

```json
{ "code": "TEGLQFXR", "role": "executor", "name": "docs-executor",
  "parentAgentId": "ffbd2b1a-093c-4233-abf2-dcf44164b2dc" }
```

---

<a id="canvas_create"></a>
## `canvas_create`

**Purpose** — Create a NEW canvas and bind this session to it in one step, for
when the user wants a plan on a canvas and gave no code.

**Key parameters**

| Param | Notes |
|---|---|
| `name` | The CANVAS name (the project or plan title). Optional; defaults to "Untitled canvas". |
| `role` | Same enum as `canvas_connect` — registers you in the same call. |
| `agentName` | YOUR agent name, kept distinct from `name` because that one names the canvas. |
| `model`, `parentAgentId` | As `canvas_connect`. |

**Returns** — `{ created: true, canvasId, canvasName, canvasCode, url, agentId?,
agent?, session, … }`, plus `claimUrl` + `claimHint` on an anonymous create.

**Refusals / edges**

- `url` is the ownership-free share link; `claimUrl` is a **private** link that
  lets the user claim the canvas as their own. Keep the two distinct in what you
  tell them — never use `claimUrl` as the share link.
- Registration happens here, so `_session_note` tells you **not** to call
  `agent_register` afterwards: the exported handle already carries the identity.

```json
{ "name": "Q3 launch plan", "role": "planner", "agentName": "opus-orchestrator" }
```

---

<a id="agent_register"></a>
## `agent_register`

**Purpose** — Register, or (mainly) **re-**register, this session's agent
identity when `canvas_connect` / `canvas_create` didn't do it or got it wrong.

**Key parameters** — `role` (**required**, `planner` \| `executor`), plus `name`,
`model`, `parentAgentId` — the same identity block `canvas_connect` takes.

**Returns** — the registration result (`agentId`, and the id recorded as author
/ provenance of anything this session proposes) plus an **UPDATED `session`
handle**. `_session_note` says it plainly: pass THIS handle, not the
connect-time one, on every later call.

**Refusals / edges**

- Prefer registering in `canvas_connect`. A separate registration call is a step
  a subagent can skip, and then the fleet tree never forms.
- Re-registering from the same session refreshes the SAME agent (same `agentId`)
  — it is the fix for a rejected `parentAgentId`, a wrong `model`, or a role
  switch. "Same session" is the agent the session handle already carries; a
  fresh `canvas_connect` carries none, so a second connect with the same `name`
  under the same parent, while the first is still live, comes back suffixed
  (`renamedFrom` says so). Don't reconnect: keep passing your `session` handle.
- Skipping registration entirely still works (pass `agentName` on `task_claim` /
  `task_complete`), but you lose fleet grouping and `queue_next`'s handoffs ship
  a placeholder parent instead of your id.

```json
{ "role": "executor", "name": "docs-executor",
  "parentAgentId": "ffbd2b1a-093c-4233-abf2-dcf44164b2dc" }
```

---

<a id="context_get"></a>
## `context_get`

**Purpose** — The canvas briefing: what this canvas IS and what is on it, in one
cheap call that never pulls the full board.

**Key parameters** — none.

**Returns** — the server-built briefing when the API has it
(`source: "api"`), otherwise a composed one (`source: "composed"`):

```
{ source, canvas, mode, version,
  contents: { counts, names },      // names capped at 20 per kind, "…(+N more)"
  documents: [{ id, type, name, parentId? }],
  queue: { byState, ready: [≤10 compact tasks], readyTruncated? },
  _next }
```

**Refusals / edges**

- It is an orientation read, not an enumeration: counts and capped names only.
- This is how you learn the **document tab names** `doc_read` / `doc_write` take.
- If you already know the canvas and just want work, skip it — call `queue_next`.

```json
{}
```

---

<a id="queue_next"></a>
## `started`: the epics that started since your last read

`queue_next`, `queue_wait`, `context_get` and `board_status` all carry it, for
a session that registered an agent:

```
started: [{ epicId, title, by?, tickets, intent?,
            changes: { machines: [...] } | { tickets: [...] } }],
_started
```

| Field | What it is |
| --- | --- |
| `intent` | The first sentence of the epic's body, 200 characters at most. |
| `changes.machines` | The names of the state machines the epic and its tickets plan, 5 at most. |
| `changes.tickets` | For an epic that plans no machine: its ticket titles, 5 at most. |
| `by` | Who proposed it. |

An epic is in it when it is approved and has unfinished tickets, and this
session has not been told of it. So a session's first read lists every epic
in flight, and a later read lists only the ones approved since: born approved
on an `auto` board, or approved by the owner. Each epic is listed once per
session, over all four tools. Nothing new: no key. Agents are changing the
code under those plans now, so read `intent` and `changes` before you touch
the same surface. The memory is in the gateway process: a session that
connects again is told again.

Cost: with nothing new, one light read (the epic rollups; `board_status` uses
the one it already made). The epics' bodies and the board's tickets are read
only when there is an epic to announce. A failed read leaves the key out and
the answer as it was. `TANDEM_FULL_TOOLS=1` does not remove it.

## `queue_next`

**Purpose** — The entry point for work: the approved tasks ready to be picked up
right now, each with a paste-ready dispatch `handoff`.

**Key parameters** — `limit` (max tasks, default 10), `epicId` (only ready tasks
under one batch).

**Returns**

```
{ tasks: [{ id, ticketId?, title, state, claimedBy?, epicId?,
            agent?: { harness, model? }, launched?,
            handoff: { canvasCode, taskId, ticketId?, title,
                       parentAgentId, spawnAs?, steps: [...] } }],
  truncated?, lostByYou?, _lostByYou?, _warning?, _dispatch | _next }
```

The `handoff.steps` are the literal instructions a worker follows: connect +
register as an `executor` under you, claim ITS task, `task_get` for the brief,
`task_progress`, `task_complete`. On a parallel batch (2+ dispatchable rows) the
steps also carry the shared-checkout conventions.

`handoff.spawnAs` is there when the project has the worker agent `tdmcli
init` writes (`.claude/agents/tandem-worker.md`): spawn that ticket's worker as
that agent type, and `_dispatch` says so. It is for the orchestrator; the
worker's steps are the same either way. The stdio server reads the file from
its working folder on each queue read, so writing or deleting it takes effect
on the next read.

**Refusals / edges**

- **Dispatching means you do not claim.** With subagents, spawn one per ready
  task and paste its `handoff` verbatim. Never pass on your `session` handle —
  the canvas **code** is what travels.
- A row marked `lostByYou: true` carries **no handoff**: you raced for it and
  lost, so it is neither yours to claim nor to dispatch. `queue_next` clears that
  record the moment the server reports the task ready and unheld again.
- `_warning` means the `parentAgentId` on your session matches no registered
  agent on this canvas (ghost parent, TDM-201): the handoffs ship *unparented*
  rather than pointing at nothing. The check fails **open** — an unreadable agent
  list ships the handoff as-is.
- An empty answer means nothing is approved; `_next` says who can open the gate,
  and it differs on a `peer` canvas (a reviewer agent is also a way through).
- **`agent`** is on a row only when its ticket's body has an `Agent:` line that
  could be launched as written (`Agent: codex`, `Agent: claude sonnet`). It is
  the harness and model `agent_launch` picks when the call names no `harness`.
  The row shows the name as the ticket says it: whether that harness exists is
  `agent_launch`'s answer. The line is on the row, not in the `handoff`. A
  ticket with no line has no `agent` key, and no row has one where launching is
  off. See `docs/LAUNCH.md`, "The `Agent:` line".
- **`launched`** is on a row only while a process `agent_launch` started for
  that ticket is alive: the process's name. A worker is about to claim the
  ticket, so do not dispatch, launch or claim it. The rest of the row is what
  it was, the `handoff` included. A board with no launch state costs one
  `stat` and no row has the key. It is shown with `TANDEM_LAUNCH=0` too.

```json
{ "limit": 5, "epicId": "d18eac2d-738f-4136-9caf-d8ab4aab2ede" }
```

---

<a id="queue_wait"></a>
## `queue_wait`

**Purpose** — The call you make **instead of ending your turn**: one request that
returns the moment approved work exists. You are parked on the server, not
polling.

**Key parameters** — `timeoutSeconds` (default 25, clamped 1–60), `epicId` (wake
only for one batch — e.g. the id `epic_propose` just returned), `limit`
(default 10).

**Returns** — always a `status`, one of five:

| `status` | Meaning |
|---|---|
| `ready` | Approved tasks, each with the same `handoff` block `queue_next` gives, the same `agent` field on a ticket that has an `Agent:` line, and the same `launched` field on a ticket a launched process is alive for. Claim (alone) or dispatch (with subagents). |
| `rejected` | Nothing approved, but tickets you proposed came BACK, each with the decider's `reason` **verbatim and uncapped**. Work, not an error. |
| `timeout` | Nothing approved inside the window. **Not an error and not a failure** — call `queue_wait` again immediately. |
| `busy` | Canvas is at its waiter cap; the call read the queue instead of waiting. Try again. |
| `unsupported` | The API predates the long poll; the call read the queue instead. Tell the human the API needs updating. |

Plus `tasks`, `count`, `waited`, `waitedMs`, `timeoutSeconds`, `_next`, and —
on the FIRST timeout for a given scope only — `_tell_human`.

**Refusals / edges**

- **Tell the human before you wait.** Waiting is the second beat: relay the
  `tellHuman` line from `epic_propose` / `task_propose` first. `_tell_human` is
  the backstop for having skipped it, and it comes once per batch, not per round.
- A rejection **wakes this call** — so a `timeout` means nobody has decided yet,
  not that a "no" went unheard. Do not keep waiting on a rejected ticket:
  `task_amend` it (with a `note`) instead.
- Don't poll on an interval and don't end your turn on a timeout.

```json
{ "epicId": "d18eac2d-738f-4136-9caf-d8ab4aab2ede", "timeoutSeconds": 60 }
```

---

<a id="task_find"></a>
## `task_find`

**Purpose** — Find a task by NAME when you don't have its id ("the constraints
task"), without reading the whole board.

**Key parameters**

| Param | Notes |
|---|---|
| `query` | **Required.** Part of the title, or a ticket ref. |
| `state` | `proposed` \| `approved` \| `executing` \| `done` \| `failed`. Omit to search every state. |
| `assignee` | `agent` \| `human` \| `any` (default). |
| `limit` | Max matches, default 10. |

**Returns** — `{ query, matches: [{ id, ticketId?, title, state, claimedBy?,
epicId?, assignee, claimedAt?, matchedIn? }], truncated?, searched, _next }`.
`matchedIn` is `title` or `body` and says which rule fired.

Matching is deliberately dumb and predictable, best rule first then newest: the
query as a **substring of the title**, then **all its words in the title**, then
**all its words in title-or-body**. Confirm the title is the task you meant
before acting on it.

**Refusals / edges**

- A ticket ref is **resolved, not searched**: the answer carries `resolvedAs` and
  either the one row or an empty `matches`. **No match is an answer, not an
  error** — the API 404s an unknown ref and the gateway turns that into `[]`.
- An empty `query` is rejected in the gateway.
- You rarely need this for a ref at all — pass the ref straight to `task_get` /
  `task_claim` as `id`.

```json
{ "query": "constraints", "state": "approved" }
```

---

<a id="task_get"></a>
## `task_get`

**Purpose** — Read ONE task with its context hydrated. This is all the brief you
need to start; you never have to read the canvas.

**Key parameters** — `id` (**required**; uuid or ticket ref).

**Returns** — `{ action, linked, epic? }` where:

- `linked[]` carries the referenced roadmap items and notes (title, body,
  status) — where the real brief usually lives.
- `epic` is deepened into the batch rollup: `{ id, title, state, summary?,
  tasks: { total, byState }, drained, summaryNeeded, returned?, review?, body,
  openTasks }`. **`epic.body` is where the contracts shared by every ticket in
  the batch are written once instead of copied into each one — read it before you
  start.**
- Progress reported via `task_progress` comes back here too.

**`alsoInFlight`.** The other epics being worked on this board, the ticket's
own left out: `[{ title, intent? }]`, 3 at most, `intent` 120 characters at
most, and `alsoInFlightMore: n` when there are more. Absent when the ticket's
epic is the only one in flight, and for a session that registered no agent. A
worker has no queue read, so this is where it learns what else is changing
while it works: a file another plan is rewriting is worth a `git pull` and a
second look before the commit.

**What is not in it.** The brief is returned whole: the ticket's body, every
linked note's body, the epic's body. Measured over 42 answers real workers got
(11k characters each), those are 59%, 13% and 17% of the answer, and none of
that text repeats inside one answer, so nothing of it is cut. The rest of the
ticket's row is trimmed to what a worker acts on:

| left out | why |
| --- | --- |
| `kind`, `type`, `ticket`, `proposedBy`, `approvedBy`, `authoredBy`, `createdAt`, `updatedAt`, `claimedAt`, `claimedByAgentId` on `action` | Provenance and timestamps. `ticketId`, `state`, `claimedBy` and `payload.claim` stay. |
| `payload.epicId`, `payload.linkedIds`, `payload.assignee: "agent"` | Copies of what the answer already holds: `epic.id`, the hydrated `linked`. `linkedIds` stays when one of its notes did not come back. |
| a second copy of a note | A note linked from the ticket and from its epic is sent once, under `epic.linked`; the ticket's `linked` holds `{ id, see: "epic.linked" }` in its place. |

About 420 characters an answer on the measured shape; the whole of a shared
note when there is one. With `TANDEM_FULL_TOOLS=1` the server's answer is
returned as it is. The cost a ticket's author controls is the linked notes: a
note linked from many tickets is read whole by every worker that takes one.

Two conditional blocks:

- **`review` + `_review`** — a ticket a human rejected, or finished work a
  reviewer bounced, answers with `{ outcome: "rejected" | "rework", reason, by,
  at, state }`, the reason **verbatim**. `_review` says what to do: a rejection
  is a correction to the PLAN (amend this ticket AND its condemned neighbours);
  a bounce is the brief for the next attempt at the same ticket.
- **`quality` + `_quality`** — on a still-open ticket (proposed / approved /
  executing), the ticket-quality contract's **non-blocking** warnings (names no
  surface, states no done condition, reads like more than one sitting), re-derived
  from the row's current text. They block nothing; settle them before you write
  code rather than guessing quietly.

`_epic` appears when this is the LAST unfinished task in its batch: your cue to
pass `epicSummary` to `task_complete`.

**Refusals / edges** — unknown ref → `task_not_found` (404); empty `id` is
rejected before any request.

```json
{ "id": "TDM-208" }
```

---

<a id="task_claim"></a>
## `task_claim`

**Purpose** — Claim a task you are about to do **yourself** (`approved` →
`executing`), so parallel sessions skip it.

**Key parameters** — `id` (**required**), `agentName` (claimant name; a
*registered* session always claims under its registered name, so this override
only applies to unregistered sessions).

**Returns on success** — `{ claimed: true, ticketId, title, claim: { generation
}, session, _session_note }`. Put `ticketId` (e.g. `TDM-142`) in your commit
messages. Switch to the returned `session` — it carries the fencing token. The
ticket itself is not in the answer: its body comes from `task_get`, and a copy
here was paid for in context on every claim. With `TANDEM_FULL_TOOLS=1` the
answer is the raw one, `{ claimed, action, claim: { generation, holder,
claimedAt }, session }`.

**Returns on a loss** — and **losing is normal**:

```
{ claimed: false, claimedBy,
  tapOut: true, reason, next: "queue_next", taskId, holder?, fenced?,
  claimGeneration?, attempts, message }
```

`tapOut: true` is the one thing to branch on, and it means **stop touching this
task**, not retry. `reason` is one of `already_claimed`, `already_lost`,
`not_your_claim`, `already_finished`, `fenced`.

**Refusals / edges**

- **If you are dispatching subagents, do not claim here.** A task claimed by an
  orchestrator that never touches it reads on the board as in-flight work nobody
  is doing.
- Asking a **second** time for a task you already lost is refused in the gateway
  without reaching the API (`reason: "already_lost"`, with `attempts`) — re-racing
  a lost claim is a loop, not a strategy.
- Never work a task you did not claim.

```json
{ "id": "TDM-208", "agentName": "docs-executor" }
```

---

<a id="task_progress"></a>
## `task_progress`

**Purpose** — One line of progress mid-flight — and the **heartbeat** that keeps
your claim alive.

**Key parameters**

| Param | Notes |
|---|---|
| `id` | **Required.** The task you claimed. |
| `note` | **Required.** One line: what you just did, found, or got blocked on. |
| `percent` | Optional 0–100. Folded into the stored line as `note (NN%)` — there is no percent field on the wire. |
| `agentName` | Report as the identity you claimed with. Defaults to the session's. |

**Returns** — `{ recorded: true, id, by, entries, percent?, claimedAt?,
leaseExtended, note }`. The fresh `claimedAt` IS the lease extension;
`leaseExtended` is true only when the server refreshed it for you as holder.

**Refusals / edges**

- The claim lease is **~15 minutes** from `claimedAt`. On work longer than that,
  report as you go or the task becomes reclaimable underneath you. The server
  only refreshes the lease for the holder reporting through this endpoint.
- A rejected heartbeat is an **answer, not a crash**: `{ recorded: false, id, by,
  apiError?, claimedBy?, state?, message }`. When the rejection is *contention*
  (another agent holds it, your claim was fenced, the work is already over) it
  also carries the full `tapOut` block and the loss is remembered, so you cannot
  follow it with a claim attempt.
- A task that is merely **not claimed** is not a tap-out — the answer there is
  `task_claim`, not `queue_next`.
- This is not the finish line. Call `task_complete`.

```json
{ "id": "TDM-208", "note": "Audited facade.ts; writing the doc now", "percent": 55 }
```

---

<a id="task_complete"></a>
## `task_complete`

**Purpose** — Finish a task with a result summary and evidence; the last step of
every task you claim. Leaving one `executing` blocks the queue.

**Key parameters**

| Param | Notes |
|---|---|
| `id` | **Required.** uuid or ticket ref. |
| `result` | **Required.** What was done and where — files, commit hashes, PR. It shows on the board and is the human's whole view of your work. |
| `links` | GitHub commit / PR / branch URLs. The board resolves them live (merged, open, checks failing). |
| `status` | `done` (default) \| `failed`. |
| `error` | Failure detail when `status: "failed"` — better than leaving it hanging. |
| `agentName` | Complete under the SAME identity you claimed with. |
| `epicSummary` | Facade-only addition: what the whole BATCH achieved. |

**Returns** — `{ completed: true, ticketId, state, links }`, plus `appChart`
(what the result's `Statechart:` block did to the app chart, or why nothing
changed), `epic: { …snapshot, openTasks }` and an `_epic` line saying how many
tasks are left (or that the batch has drained with no summary). When
`epicSummary` was passed it echoes `epicSummary: { written: true, epicId, title
}`. The ticket's body and the result you just wrote are not echoed back. With
`TANDEM_FULL_TOOLS=1` the server's whole `action` is in the answer instead of
`completed`, `ticketId`, `state` and `links`. The completion that finishes an
epic also carries `shipped` (next section).

**Refusals / edges**

- A refused completion (someone else holds it, your lease was fenced, the work is
  already over) comes back **untouched** as the tap-out shape — `completed:
  false`. Route on it; do not read past it.
- `epicSummary` on a task with **no epic** answers `{ written: false, reason:
  "This task belongs to no epic, so there was no batch to summarize." }` —
  honesty over silence.
- If the summary write fails but the task completed, you get `{ written: false,
  epicId, error, note: "The task completed; only the epic summary failed to
  save." }`. The task is still done.
- Pass `epicSummary` when this is the last unfinished task in the batch —
  `task_get`'s `_epic` tells you in advance, and after this completion there is
  no call left to put it on.

```json
{ "id": "TDM-208",
  "result": "Wrote docs/TOOLS.md — per-tool reference for all 18 facade tools. Commit abc1234.",
  "links": ["https://github.com/jaximus808/tandem/commit/abc1234"] }
```

---

<a id="shipped"></a>
## `shipped`: a finished epic's map, computed from git

The completion that finishes an epic (no open ticket left in it) computes the
epic's **shipped map** and writes it as one note in the board's `Shipped`
document tab. No agent writes it. Every line is read from git history in the
folder the gateway runs in and from the board's ticket rows, so the same
history gives the same text, and it can be computed again at any time.

`task_complete` then answers with:

```json
"shipped": {
  "made": true, "noteId": "…", "wrote": "created", "linkedOnEpic": true,
  "document": "Shipped",
  "state": "committed, not pushed: 0 of 2 commits on origin/main",
  "tickets": 2, "commits": 2, "files": 13
}
```

Tell the human the `state` line. `doc_read` with `document: "Shipped"` reads
the note. When no map was made the completion still succeeds and says why:
`{ "made": false, "reason": "…" }` (the gateway runs in no project folder, as
the HTTP gateway does; the folder is in no git repository; a read failed).

**The note's parts, in this order**

| Part | Computed from |
|---|---|
| Ship state | One of `not committed`, `committed, not pushed`, `pushed, in no release`, `released in <tags>`. Pushed means every commit is an ancestor of the remote's default branch as this checkout last fetched it. Released means one tag contains every commit. |
| Tickets | Ref, title, state, commits. A commit is a ticket's when its subject carries the ref before a colon (`TDM-45: …`, `launch/TDM-45: …`) or its `Tandem-Ticket` trailer names the ticket (a commit Tandem landed), and it is not older than the ticket; or when the result's `Landed <sha>` line names it and HEAD's history has it (or nothing else found a commit, as for a landing not merged yet); or when one of the completion's `links` names it (`…/commit/<hash>`). A done ticket with none reads `no commit found`. |
| What changed, by area | `git show --numstat` of those commits. An area is a file's top two folders. Files, lines added and removed, new and deleted files, and the tickets that touched the area. A file that two or more tickets changed is listed by itself. |
| Behaviour | The `Statechart:` blocks in each ticket's result against the ones in its body: `built as planned`, `built, differs from the plan` with the counts, `built, not in the plan`, or `planned, not stated as built`. |
| Tests and docs | Test files changed, with the test cases the commits add (added lines that open `test(`, `it(`, `func Test…` or `def test_…`). Doc files changed (`.md`, `.mdx`), as paths. |
| Checks | For each ticket with a `Check:` line: whether its result records that the gate ran the check and it passed. |
| In the agent's words | The epic's `epicSummary`, quoted, last, and labelled as the one part that is not computed. Left out when there is none. |

The note is found again by a marker on its last line, so a second run rewrites
it in place and never adds a copy. It is also linked on the epic
(`linkedIds`).

**Computing it again: `tdmcli shipped`**

```
tdmcli shipped                      the epic that finished last, on this folder's board
tdmcli shipped "Refunds"            the epic with that id or title
tdmcli shipped --list               the finished epics, newest first
tdmcli shipped --print              print the map and write nothing
tdmcli shipped --code ABCD1234      that board
```

Run it after a push or a release and the note's ship state is current. It
reads git and writes nothing to the repo. Exit codes: 0 done, 1 no such epic
(or the name fits several), 3 the board or the repo could not be read, 64
usage.

**What the map does not know**

- Work that was never committed, and commits whose subject does not carry the
  ticket's ref and that no completion link names.
- A push made from another checkout: it reads `origin/<default>` as this
  checkout last fetched it, and does not fetch.
- A repo other than the one the gateway (or the command) runs in. A ticket's
  `Repo:` lines are not followed yet.
- Whether the behaviour works. It reports what the tickets state and what the
  history holds.

---

<a id="task_propose"></a>
## `task_propose`

**Purpose** — Propose work for LATER sessions: one task, or a whole plan at once
via `tasks`.

**Key parameters**

| Param | Notes |
|---|---|
| `title` | Short imperative title. Required unless you pass `tasks`. |
| `body` | Tight brief: what to do, acceptance criteria. |
| `linkedIds` | Ids of notes / roadmap items carrying the heavy context — `task_get` hydrates them for whoever picks the ticket up. |
| `epicId` | The batch this belongs to. As a **call-level** field it applies to every item in `tasks` (an item's own `epicId` wins). |
| `assignee` | `agent` (default) \| `human`. |
| `requiresApproval` | Force the human gate even under an auto-approving policy — how an agent flags its own deviation. |
| `tasks` | Propose MANY at once, same item shape. One write instead of N. |

**Returns** — each created ticket as `{ id, ticketId, title, state }` (one task:
those fields on the answer itself; a batch: the list `tasks`, the same shape as
`epic_propose`'s; never the body just written) plus **`tellHuman`**: a paste-ready line naming
what is waiting, the ticket range and the board URL. Relay it in your very next
message. When a proposed ticket has an `Agent:` line `agent_launch` would
refuse, also `agentWarnings` and `_agentWarnings` (below).

**Refusals / edges**

- **`agentWarnings`** is a list of strings, one per problem, each naming the
  ticket: an `Agent:` line that is not a harness name and an optional model, a
  harness that does not exist here (the warning lists the ones that do), a
  model that is not a model name, `Agent: human`, or a second `Agent:` line.
  Nothing is refused: the ticket is written as proposed. `_agentWarnings` says
  to fix the line with `task_amend` while the ticket is still proposed, or tell
  the human. Neither key is there when no line has a problem, or where
  launching is off. See `docs/LAUNCH.md`.
- Every item in `tasks` needs a non-empty `title` — `tasks[i] needs a \`title\``
  is thrown before any write. Neither `title` nor `tasks`? Also rejected.
- Proposals land `proposed` and a **human** approves them on the board before any
  session can claim them (except: under the default `epic` policy a task added to
  an **already-approved** epic is born approved; under `auto` everything is; under
  `peer` nothing is — see `docs/ORCHESTRATION.md` §5).
- For a whole plan, prefer `epic_propose`: one approval instead of N.
- After proposing: **tell the human, then `queue_wait`.**

```json
{ "epicId": "d18eac2d-…", "tasks": [
  { "title": "docs/TOOLS.md — per-tool facade reference",
    "body": "Surface: NEW file docs/TOOLS.md. DONE: 20/20 tools covered.",
    "linkedIds": ["note-uuid"] }
] }
```

---

<a id="task_amend"></a>
## `task_amend`

**Purpose** — Correct or retract a task **you** proposed — and the way to answer
a rejection.

**Key parameters**

| Param | Notes |
|---|---|
| `id` | **Required.** uuid or ticket ref. |
| `title` / `body` / `epicId` / `linkedIds` | The fields to change. Omit to keep the current value. |
| `note` | **Required when the ticket is `rejected`**: one line saying what you CHANGED in response to the reason ("scoped it to the gateway; the API half is now TDM-9"). "Please reconsider" is not one. Ignored on a still-`proposed` task. |
| `withdraw` | `true` retracts (deletes) the proposal instead of editing it. |

**Returns** — one of `{ amended: true, id, url }`, `{ withdrawn: true, id, url }`,
or, for a rejected ticket, `{ resubmitted: true, id, ticketId?, state:
"proposed", note, url, _next }`.

**Refusals / edges**

Deliberately narrow — the guards are checked against the SERVER's view, never
anything self-reported. These throw:

- The task is not `proposed` or `rejected` (approved / executing / done are no
  longer yours: propose a follow-up, or ask the human to reject it).
- Someone else holds the claim.
- You did not author it — `authoredBy` is server-derived provenance. (A task
  predating provenance has none and is allowed rather than stranded.)
- `withdraw` on a **rejected** ticket: it is already off the queue, and deleting
  it would erase the human's reason.
- A `note` alone on a still-`proposed` ticket: there is no rejection to answer.
- Nothing to amend at all.

Resubmit refusals come back as **data** — `{ resubmitted: false, id, refusal,
message, _next }` with `refusal` one of `task_not_found`, `resubmit_wrong_state`,
`resubmit_not_author`, `resubmit_note_required`.

A resubmit is **not** an approval: the ticket is back at `proposed` behind the
human gate, with the original rejection reason and your note preserved on its
audit trail. Tell the human, then `queue_wait`. Never file a fresh near-duplicate
instead — it arrives with no memory of the rejection and lands the same way.

```json
{ "id": "TDM-208", "body": "Scoped to the gateway only.",
  "note": "Dropped the API half; it is now its own ticket." }
```

---

<a id="task_review"></a>
## `task_review`

**Purpose** — The reviewer's one verb, with two outcomes. Usable only on a canvas
whose owner turned on the **`peer`** approval policy (off by default).

**Key parameters**

| Param | Notes |
|---|---|
| `id` | **Required.** uuid or ticket ref. One task per call — there is no bulk review for agents, on purpose. |
| `outcome` | **Required.** `pass` approves a still-`proposed` task into the ready queue. `changes_requested` sends a `done` task back. Nothing else is a review outcome. |
| `reason` | **Required on `changes_requested`** — the only thing the author gets. Name what is wrong AND what "fixed" looks like. Kept verbatim on the audit trail. Ignored on `pass`. |

**Returns** — `{ reviewed: true, outcome, id, ticketId?, title?, state,
approvedBy? | reason, url, _next }`. On `changes_requested` the task leaves
`done`, loses its claim and its now-stale result, and returns to the ready queue
as `approved` with your reason attached — `task_get` on it then answers with a
`review` block carrying it verbatim.

**Refusals / edges** — refusals are **data, not errors**: `{ reviewed: false,
outcome, id, refusal, message, …extra, _next }`. Read `_next`; it is written for
the case you actually hit, including codes newer than this table.

| `refusal` | Means |
|---|---|
| `human_approval_only` | Not a `peer` canvas (on `pass`). |
| `rework_policy_required` | Not a `peer` canvas (on `changes_requested`). |
| `peer_self_approval` | You proposed this task. |
| `rework_self_review` | You finished this task. |
| `peer_epic_human_only` / `rework_task_only` | It is an epic. Human-only everywhere. |
| `peer_identity_required` / `rework_identity_required` | The session has no agent identity the server can see. |
| `peer_agent_unregistered` / `rework_agent_unregistered` | Your identity is not on this canvas's roster. |
| `peer_proposer_unknown` / `rework_completer_unknown` | The server cannot tell who proposed / finished it. **Fails closed** — a human decides. |
| `peer_same_model` / `rework_same_model` | The canvas requires cross-model review and you report the same model as the author. |
| `rework_not_finished` | The task is not `done`; the answer carries the state it is actually in. |
| `rework_reason_required` | Empty reason (the gateway stops this before the round trip). |
| `not_reviewable` | Uncoded state-machine refusal on `pass` — nothing is waiting on your yes. |

What it deliberately does **not** do:

1. **Killing work stays human.** There is no third outcome. Both agent moves are
   reversible with one human click; rejection is not. Saying no to a *proposal*
   means leaving it alone and reporting why.
2. **No self-review, ever.** Both doors compare you to server-derived provenance
   you cannot forge, and unknown either side fails closed.
3. **The `model` is self-asserted.** Cross-model review raises the cost of
   accidental same-model review; it is an honesty rail, not a guarantee.

Reviewing means **reading the work** — `task_get` the task, its result, and the
commit it links. A reviewer that passes everything is a slower `auto`. And having
reviewed a task, hand it on: don't claim it yourself.

```json
{ "id": "TDM-208", "outcome": "changes_requested",
  "reason": "Three tools are missing their refusal codes — cover queue_wait, doc_write and task_amend." }
```

---

<a id="epic_propose"></a>
## `epic_propose`

**Purpose** — Propose an EPIC (the named container a plan hangs off) **and** its
tickets in the same call, so the human approves once instead of task by task.

**Key parameters**

| Param | Notes |
|---|---|
| `title` | **Required.** Short name for the batch. |
| `body` | What the batch achieves; scope and intent. This is where the contracts shared by every ticket go — `task_get` projects it to each worker. |
| `linkedIds` | Notes / roadmap items carrying the detailed context. |
| `tasks` | The plan, created under the new epic in one write. Same item shape as `task_propose` (`title` required, `body`, `linkedIds`, `assignee`, `requiresApproval`); any item `epicId` is overridden with the new epic's id. **Two or more.** |

**Returns** — `{ created: true, epicId, state: "proposed", tasks: [{ id,
ticketId?, title, state }], warnings?, _warnings?, agentWarnings?,
_agentWarnings?, url, tellHuman, _next }`.
Pass `epicId` to later `task_propose` calls to add work to the same batch.

**Refusals / edges**

- **The hard half of the ticket-quality contract runs before any write**, so a
  refused plan leaves nothing behind — no epic, no tickets — and every failure is
  collected so you fix them in one pass. It refuses: a ticket with no real body, a
  ticket whose title just restates the epic's, and **an epic with exactly one
  ticket** (that is a task — use `task_propose`).
- The soft half rides back as non-blocking `warnings`, each naming a ticket
  (`taskId` / `ticketId`) and what it is missing. Amend with `task_amend` while
  they are still `proposed`. Warnings never block approval.
- **`agentWarnings`** is the same list `task_propose` answers with: one string
  per ticket whose `Agent:` line `agent_launch` would refuse. Nothing is
  refused, and the key is absent when no line has a problem.
- The epic lands `proposed` and **a human approves it** — epics stay human-only
  on every policy, `peer` included, and the server refuses agent approval of an
  epic. Under the default `epic` policy that one approval **cascades** to every
  task under it; under `peer` the cascade is deliberately **off** and each task
  needs its own `task_review` pass.
- **When to reach for it**: could you write the ticket — name the surface, state
  a checkable done condition, one sitting of work — out of what the human
  actually said? If **no** for any part, `epic_propose` first, before a line of
  code. If **yes** for every part, just do the work; an epic there charges the
  human an approval for a decision they made when they asked.
- After proposing: relay `tellHuman`, then `queue_wait` with the returned
  `epicId`.

```json
{ "title": "MCP docs pass",
  "body": "Repo-side reference docs for the facade. Markdown only, no code changes.",
  "tasks": [
    { "title": "docs/TOOLS.md — per-tool reference for the 20-tool facade",
      "body": "Surface: NEW docs/TOOLS.md. DONE: 20/20 tools, each with params, returns, refusals, example." },
    { "title": "docs/FEATURES.md — what Tandem does, by surface",
      "body": "Surface: NEW docs/FEATURES.md. DONE: board, queue, docs and fleet view each documented." }
  ] }
```

---

<a id="doc_write"></a>
## `doc_write`

**Purpose** — Leave context behind: write a markdown note onto the canvas, as you
go rather than only at the end.

**Key parameters**

| Param | Notes |
|---|---|
| `body` | **Required.** Markdown. |
| `title` | Optional heading, prepended to the body as `## title`. |
| `document` | The notes tab to write into — an existing name or id, **or a NEW name, which creates that tab**. Omit for the canvas's default notes tab. |
| `noteId` | Rewrite this existing note instead of adding another. |

**Returns** — `{ created: true, noteId, documentId, url }` or `{ updated: true,
noteId, documentId?, url }`. **Keep the `noteId`** if you will revise the note.

**Refusals / edges**

- **`noteId` is append-vs-update.** Without it, a second `doc_write` appends a
  **second copy** of the note rather than updating the first. With it, the note
  is rewritten in place.
- A `noteId` that does not exist on this canvas **throws**, and says so plainly:
  your content was NOT saved. (The underlying note PATCH 200s for any id, so the
  gateway confirms the note exists first rather than reporting a silent drop as
  `updated: true`.)
- Product and strategy docs live on the canvas, not in the repo. Task outcomes go
  in `task_complete`'s `result`, not here.

```json
{ "document": "Findings", "title": "Facade audit",
  "body": "FACADE_NAMES is exactly 20; rule_propose is the newest name." }
```

---

<a id="doc_read"></a>
## `doc_read`

**Purpose** — Read one document tab back — the read side of `doc_write`.

**Key parameters**

| Param | Notes |
|---|---|
| `document` | **Required.** The tab's NAME (case-insensitive, the one you gave `doc_write`) or its id. Unlike `doc_write`, this never creates one. |
| `noteCursor` | Continue a truncated read: `nextCursor.noteCursor` from the previous page. |
| `offset` | Byte offset into that note: `nextCursor.offset`. Don't compute one by hand. |

**Returns**

```
{ document: { id, name, type? }, noteCount,
  notes: [{ noteId, body, partial?, resumedAtByte?, bytesReturned?,
            bytesRemaining?, createdBy?, updatedAt? }],
  url, _next }
```

…and, when the tab did not fit: `truncated: true`, `budgetBytes`,
`bytesReturned`, `totalBytes`, `bytesRemaining`, `notesRemaining`, and
`nextCursor: { document, noteCursor, offset }`.

**Refusals / edges**

- **Budgeted at ~20KB of markdown per call**, so a huge tab can never blow your
  context in one answer. A tab that fits comes back whole with no paging fields
  at all; otherwise pass `nextCursor`'s two values straight back and repeat until
  the answer has no `truncated` flag.
- A note marked **`partial` is a FRAGMENT**: never `doc_write` it back under its
  `noteId` — that would replace the whole note with the piece you happen to hold.
- A `noteCursor` that is no longer in the tab **throws** (the note was deleted or
  replaced) rather than silently restarting from note 0.
- An unknown `document` comes back naming the tabs that DO exist. `context_get`
  lists them too.
- The read is scoped server-side: reading one tab never drags the rest of the
  canvas along. There is no reason to reach past the facade at the raw API.

```json
{ "document": "Thesis" }
```

---

<a id="board_status"></a>
## `board_status`

**Purpose** — A compact read of the BOARD, not the canvas: where the project
stands and who holds what. The orchestrator's report.

**Key parameters** — `epic` (optional): expand exactly ONE batch into its
per-ticket account — its id, or enough of its title to name it alone ("E15",
"token diet"). Everything else stays compact.

**Returns**

```
{ canvas,
  tasks: { total, byState },
  inFlight: [{ id, ticketId?, title, state, claimedBy, claimedAt?,
               claimAgeMinutes?, staleClaim?, lastProgress? }],
  launched?: [{ name, for, harness, model?, agent?, state, exit?, minutes?,
                endedMinutesAgo?, ticket?, openTickets?,
                needsAttention?, note?, log? }],
  epics: [ compact rows | one expanded ],
  unassignedTasks, expandedEpic?, unsummarizedEpics?,
  _epicNotExpanded?, _staleClaims?, _launched?, _kept?, _unsummarizedEpics?,
  _returned?, _epics?, _next }
```

Each compact epic row carries `{ id, title, state, tasks: { total, byState },
summary (first line, capped at 200 chars), summaryTruncated?, doneOmitted,
returned?, … }`.

**Refusals / edges**

- **`staleClaim: true`** means nothing has been reported on an in-flight task for
  over the ~15-minute claim lease: the holder has probably gone dark and the task
  is reclaimable. Report it as at risk — do NOT complete it on the holder's
  behalf. The task stays `executing`: no sweeper returns it to the queue. What
  changes at the lease is that another agent's `task_claim` then takes the
  claim over, and `agent_launch` on the ticket starts a worker that does. The
  15 minutes is the gateway's number; the server's is `CLAIM_TTL_MINUTES`.
- **`summaryNeeded` / `_unsummarizedEpics`** — batches that drained with nobody
  recording what they delivered. `unsummarizedEpics` lists at most 6; the rest are
  the rows flagged `summaryNeeded`.
- **`_returned`** — tickets that came back, inline on each epic's `returned`,
  with the reason and who said so. Reasons are **excerpted** here; `task_get` on
  the ticket has the whole thing.
- **`doneOmitted` / `_epics`** — the per-ticket account is one argument away, not
  something every read pays for. Each row says how many lines it is holding back.
- **`launched`** is one row per process `agent_launch` started on this board:
  every live one, one that ended with a `note` for 24 hours, any other for 30
  minutes after it ended. `state` is `starting`, `running`, `stalled`,
  `stopping` or `exited`. `stalled` is a running process whose ticket's claim
  is marked `staleClaim`; it is worked out on the read and is a label only. A
  row with `needsAttention: true` carries a `note` (why) and `log` (the file to
  read), and the answer then carries `_launched`: read the log, tell the human,
  and do NOT complete or fail a ticket on a process's behalf. It also says what
  becomes of a ticket a dead process left `executing`: it stays `executing`,
  `agent_launch` on it answers `not_ready` until its claim has had no heartbeat
  for about 15 minutes and then starts a worker whose `task_claim` takes the
  claim over, and the owner can release it sooner on the board. The block holds
  no session handle, environment, command line, pid or working folder. A board
  with no launch state gets no `launched` key, for one `stat` and no other
  read. It is shown with `TANDEM_LAUNCH=0` too. Every key and note is in
  `docs/LAUNCH.md`, "Watching".
- **`kept`** is the board's keeper, when it has or had one: `{ alive, since,
  scope, until?, lastTickMinutesAgo, gaveUp, stopped? }`. `scope` is `"board"`
  or `{ epicId, title? }`. `gaveUp` lists the tickets the keeper started as
  often as it may and then left for their owner. `stopped.reason` is
  `drained`, `time_up`, `signal` or `once`, or `died` for a keeper whose
  process is gone and that recorded no stop. The answer then carries `_kept`,
  one sentence: with a live keeper, dispatch nothing by hand in its scope. A
  stopped keeper is shown for 24 hours, and for as long as a ticket it gave up
  on still needs its owner. The block holds no pid, command line, environment
  or session handle. A board with no `keep.json` gets no `kept` key. Every key
  is in `docs/LAUNCH.md`, "`board_status`: the `kept` block".
- An `epic` ref matching nothing (or several batches) expands nothing and says so
  in `_epicNotExpanded`; the rest of the board read still answers.
- Cheap by default, and it never dumps canvas contents. For work you can start,
  use `queue_next`; to find one task by name, `task_find`.

```json
{ "epic": "MCP docs pass" }
```

---

<a id="agent_launch"></a>
## `agent_launch`

**Purpose:** Start one agent process in a named harness (an agent CLI): a
worker on ONE ready ticket, or a child orchestrator that dispatches ONE
approved epic's tickets. The process connects under the caller, and a worker
claims and completes its own ticket. With `keep` it starts no agent: it starts
the board's keeper, a process with no model that makes these launches itself
until nothing is ready and nothing is in flight. The full reference is
`docs/LAUNCH.md`.

**Key parameters**

| Param | Notes |
|---|---|
| `task` | For a worker: the ticket's ref (`TDM-12`, `#12`, `12`) or uuid. It must be one `queue_next` lists as ready, or one left `executing` whose claim `board_status` marks `staleClaim`. |
| `epic` | For a child orchestrator: the epic's id, or enough of its title to name it alone. Not together with `task`. |
| `harness` | `claude`, `codex`, or a name the owner defined in `~/.tandem/harnesses.json`. A name, never a command. Left out: the ticket's `Agent:` line, else `claude`. |
| `model` | Optional model name for that harness. |
| `keep` | `true`: start this board's keeper instead of an agent. Alone for the whole board, or with `epic` for that epic's tickets only. Not with `task`, `harness` or `model`. |
| `for` | With `keep`: stop the keeper after this long, like `8h` or `90m`. Left out: no time limit. |
| `maxStarts` | With `keep`: workers started per ticket at most, the first included. Left out: 3. |

Exactly one of `task` and `epic`, or `keep`. The schema requires none of them,
and the call checks it.

**Returns**

```
{ launched: true, name, harness, model?, chosenBy?, pid, log,
  ticketId? | taskId? | epicId + epicTitle,
  takesOverFrom?, relaunchOf?, _next }
```

`name` is the launch's name on this board and its log file's name. `log` is
the file the process's stdout and stderr are appended to. `chosenBy` (`ticket`,
`argument` or `ticket+argument`) is there only for a ticket that has an
`Agent:` line. `takesOverFrom` (who holds the quiet claim) is there only for a
ticket that was `executing`, and `relaunchOf` (the newest ended launched
process for that ticket) only when there is one.

With `keep`:

```
{ kept: true, pid, log, scope: { epicId? }, _next }
```

`log` is `launches/<CODE>/keep.log` in the data dir, where the keeper's own
lines go. `scope` is `{}` for the whole board. After this answer the caller
may end its turn: the keeper runs detached, with no agent session.

**Refusals / edges**

- **Launching is dispatching.** The caller claims nothing and completes
  nothing, and its `session` handle is in nothing the process is given. Never
  claim or complete a launched worker's ticket, and leave a launched epic's
  tickets to its orchestrator. `board_status` shows where each process stands
  (`launched`).
- You need a registered `session`: `canvas_connect` with a `role`.
- A refusal is data: `{ launched: false, refusal, reason, _next }`. The codes:
  `launch_off`, `too_deep`, `bad_target`, `not_registered`, `task_not_found`,
  `outside_epic`, `human_ticket`, `not_ready`, `bad_agent_line`, `bad_model`, `epic_not_found`,
  `epic_not_approved`, `nothing_ready`, `unknown_harness`, `bad_board_code`,
  `already_launched`, `epic_already_launched`, `at_limit`, `state_unavailable`,
  `spawn_failed`. The `keep` form adds `keep_unavailable` (this is the HTTP
  gateway, which cannot start a keeper), `keep_with_task`, `bad_keep_args`,
  `already_kept` (one live keeper per board) and `keep_failed`.
  `bad_keep_args` also answers a call with `for` or `maxStarts` and no `keep`.
  `docs/LAUNCH.md`, "Refusals", has the condition and the `_next` of each.
- **A keeper dispatches and nothing else.** It never claims, completes, fails
  or releases a ticket, and it restarts only a ticket a launch started. It
  starts a ticket 3 times at most (`maxStarts`), then leaves it as it is and
  reports it in `board_status`'s `kept.gaveUp`. While it is alive, launch,
  claim and complete nothing in its scope. Stopping it is the owner's.
- The gateway enforces the limits: 3 live processes per board unless the owner
  set another number, one live process per ticket, one live orchestrator per
  epic, and depth (a child orchestrator launches workers only and only for its
  own epic's tickets, a launched worker launches nothing).
- A process that dies is reported, not closed. Nobody completes or fails its
  ticket for it, and nothing returns it to the queue: a ticket it left
  `executing` stays `executing`.
- **A ticket left `executing` can be launched again** once its claim has had no
  heartbeat for the lease (about 15 minutes: the test behind `staleClaim`) and
  no launched process for it is alive. The worker's own `task_claim` takes the
  claim over, and its prompt tells it to read the progress notes and the files
  already changed first. Before that the answer is `not_ready`, and the
  `reason` gives the minutes that remain. The gateway cannot see a server
  whose owner set another `CLAIM_TTL_MINUTES`: there the server may refuse the
  worker's claim, and the worker stops. The owner can release the ticket
  sooner on the board.
- Not advertised with `TANDEM_LAUNCH=0` or on the HTTP gateway without
  `TANDEM_LAUNCH=1`. A call there answers `launch_off`.
- No real agent has been run through it yet, by a call or by a keeper. The
  built-in `claude` and `codex` commands pass no `--dangerously-*` flag
  (`docs/LAUNCH.md`, "Harnesses").

```json
{ "task": "TDM-12", "harness": "codex" }
```

```json
{ "epic": "MCP docs pass", "harness": "claude", "model": "sonnet" }
```

```json
{ "keep": true, "epic": "MCP docs pass", "for": "8h" }
```

---

<a id="rule_propose"></a>
## `rule_propose`

**Purpose**: propose a rule for the owner's rules file. Call it when the owner
describes a rule in chat, or corrects the same thing twice. Never hand the owner
a `tdmcli rule` command to type, and never write `decisions.json`.

**Key parameters**

| Param | Notes |
|---|---|
| `say` | **Required.** The rule's sentence, in the owner's words. |
| `verdict` | **Required.** `deny` \| `ask` \| `allow`. |
| `example` | **Required.** One line the rule must catch, from the repo when it has one. A file path for a `path` rule. |
| `reason` | **Required.** One line, at most 300 characters: the owner's words, or the event that led to the rule. |
| `dep`, `import`, `host`, `env`, `path`, `line` | The patterns, as for `tdmcli rule`. Give the narrowest that catch it. |
| `in`, `notIn` | Folder globs the rule is limited to, or never reads. With `in`, `exampleFile` must be inside one. |
| `repo` | Repos the rule is limited to. |
| `exampleFile` | The file the example is in. |
| `id` | The rule's id. The id of a proposal already waiting replaces it. |

**Returns**: `{ proposed: true, replaced, id, rule, caught, replay, file,
tellHuman, _next }`. Relay `tellHuman` to the owner. The rule is not in force
until the owner saves it in the pane or with `tdmcli rules take <id>`; no tool
saves it.

**Refusals / edges**: `{ proposed: false, refusal, reason, _next }`, as data.
Codes: `example_not_caught`, `invalid_pattern`, `invalid_input`,
`example_outside_scope`, `no_project` (the HTTP gateway has no repo to replay
in), `rules_file_invalid`, `proposals_file_invalid`. Nothing is written. The
check and the files are in `docs/DECISIONS.md`, "A rule an agent proposes".

```json
{ "say": "Use the Factory SDK, not the Claude API.", "verdict": "deny",
  "import": "@anthropic-ai/sdk", "example": "import Anthropic from \"@anthropic-ai/sdk\";",
  "reason": "The owner: we use the Factory SDK here." }
```

---

## Coverage

20/20 of `FACADE_NAMES` (`apps/mcp-gateway/src/facade.ts`) documented above, in
manifest order: `canvas_connect`, `canvas_create`, `agent_register`,
`context_get`, `queue_next`, `queue_wait`, `task_find`, `task_get`, `task_claim`,
`task_progress`, `task_complete`, `task_propose`, `task_amend`, `task_review`,
`epic_propose`, `doc_write`, `doc_read`, `board_status`, `agent_launch`,
`rule_propose`.

Not documented, on purpose:

- **`task_approve`** — routed but no longer advertised (`FACADE_LEGACY_NAMES`).
  It only ever did the `pass` half of `task_review`. Write `task_review`.
- **The ~80-tool CRUD surface** in `tools.ts`, advertised only behind
  `TANDEM_FULL_TOOLS=1`.
- **Webhooks.** There is deliberately no webhook tool on any manifest: outbound
  HTTP configured through an agent-facing tool is a prompt-injection exfiltration
  primitive, and canvas content is attacker-influenced. Webhooks are configured by
  a human in the web UI only.
