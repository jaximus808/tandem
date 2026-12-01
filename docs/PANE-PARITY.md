# The pane against the web board

What the web board does on a canvas, and whether `tandem-mcp pane` does it
today. Checked against the code on 2026-11-30: the web components in
`apps/web/src/components` and `apps/web/src/pages`, the pane in
`apps/mcp-gateway/src/pane`. "Being built" means a ticket for it is approved
and in progress. The endpoint is the one the web uses; where the web reads its
websocket state instead, the REST read the pane can use is named too.

| Feature (web component) | What the owner does with it | Pane today | Endpoint |
|---|---|---|---|
| Every epic and its tickets, by state (TaskBoard) | Sees where every ticket is | Yes: Board section (`tab` to it), `i` folds an epic. Being built: bars and state chips (TDM-45) | Web: websocket `state` push on `/ws?code=`. Pane: GET `/api/canvas/actions?type=task` (split by assignee in the pane), GET `/api/canvas/actions?type=epic` |
| Search and filter tickets (TaskBoard) | Finds a ticket by ref, title or holder | Yes: `/` on the Board. No state, assignee or commit chips | Client side |
| Approve or reject one epic or ticket (TaskBoard) | The gate | Yes: `A` and `X` under Waiting on you, `X` on the Board, both in a plan | POST `/api/canvas/actions/{id}/approve`, POST `/api/canvas/actions/{id}/reject` |
| Approve or reject a selection at once (TaskBoard) | Clears a pile of loose proposed tickets | Yes: space picks tickets under Waiting on you, then `A` or `X` | POST `/api/canvas/actions/approve-batch`, POST `/api/canvas/actions/reject-batch` |
| Move a ticket: start, mark done or failed, release a claim, re-queue, reopen, re-propose (TaskBoard, TicketView) | Frees a stalled claim, re-runs a failure | Yes: `M` on a ticket on the Board, in Working or the Fleet, or open in full | POST `/api/canvas/actions/{id}/move` |
| Take back an approval, reopen to the gate, retire or revive an epic (OwnerMoveControls) | Undoes an approval or a rejection | Yes: `M` on a ticket or an epic heading lists these with the moves above | POST `/api/canvas/tasks/{id}/move`, POST `/api/canvas/epics/{id}/move` |
| Your own todos, assignee human (TaskBoard) | Keeps his own tasks beside the agents' | Yes: `Your todos` at the top of the Board, from the same task read; `M` starts them and marks them done | Web: websocket state. Pane: the one GET `/api/canvas/actions?type=task`, split by assignee |
| Edit a ticket in place (TaskBoard InlineAmend) | Fixes a proposal before approving | No | PATCH `/api/canvas/actions/{id}` |
| Delete a ticket (TaskBoard) | Removes junk | No | DELETE `/api/canvas/actions/{id}` |
| The whole ticket: body, check, result, progress, links, review, holder (TicketView) | Reads what was asked and what was done | Yes: `i` on a ticket on the Board (A ticket in full) | Web: websocket state. Pane: GET `/api/canvas/actions/{id}` |
| Linked context and edit history (TicketView) | Reads the notes a ticket points at, sees changes after approval | Yes: the ticket in full shows LINKED and CHANGED blocks from the same read | GET `/api/canvas/actions/{id}` |
| New task: title, body, agent or human, epic (TaskComposer) | Adds work without asking an agent to propose it | Yes: `N` on the Board; the epic is the approved one selected. No linked notes | POST `/api/canvas/actions` |
| A proposed epic read as a plan (ProposedEpicReview) | Reviews a batch at once | Yes: `i` on a proposed epic opens its plan | Derived from websocket state |
| Plan digest: surfaces touched, quality warnings (ProposedEpicReview) | Spots vague or oversized tickets | Yes: the plan's heading names the packages and counts each warning; each ticket lists 2 surfaces then `+N` and its warnings | Derived (shared `ticketQuality`) |
| Finished epics in order, when each drained (EpicTimeline) | Sees what the project shipped | Yes: a finished epic's folded line on the Board says when it drained and its summary's first line (or `no summary`); unfolded, the whole summary | Pane: the epic list and task list the board read already makes |
| Done share, tickets by state, per-epic progress (SummaryPanel, CompletionStats) | "Where does this stand" | Partly: Board heading counts done and stalled, each epic counts its states. Being built: bars (TDM-45) | Derived from websocket state |
| Oldest open tickets (StaleTasksSection) | Finds what has sat longest | Partly: the Board heading names the oldest open ticket and its age (`oldest open TDM-12 3d`), not a list of ten | Pane: derived from the task list the board read already makes |
| Agents and what each holds (FleetView) | Watches the fleet | Partly: Working section lists every claim, holder, minutes, newest progress, `stalled`. Being built: Fleet section (TDM-44) | GET `/api/canvas/agents` |
| What the fleet did, newest first (ActivityFeed) | Reads completions and handoffs | Being built (TDM-44) | GET `/api/canvas/activity?limit=50`, websocket `activity` |
| One agent's live Claude Code session (AgentWatch) | Watches a subagent work | Yes: `w` on a Fleet card, in the Fleet's place, read only while open | GET `/api/canvas/agents/{agentId}/transcript?tail=100`, then `?after=&transcript=` |
| Read a document tab (DocumentTabs, DocumentExplorer) | Reads the thesis, specs, notes | Yes: `d` lists the tabs over the screen, Enter reads one, read only while open | Web: websocket state. REST: GET `/api/canvas/documents`, GET `/api/canvas/documents/{ref}/notes` |
| Edit a note | Writes or fixes a doc | Yes: `e` on a note in an open tab, in your own editor, saved after a `y` unless it changed on the server | Web: websocket op `note.update`. Pane: PATCH `/api/canvas/notes/{id}` through the owner path |
| Create, rename, reorder, delete, folder a document tab (DocumentTabs, DocumentExplorer) | Arranges docs | No | Websocket ops `document.add`, `document.update`, `document.reorder`, `document.delete` |
| Approval policy shown (SettingsPanel) | Knows what the gate does | Yes: `s` opens the settings, the policy and its sentence at the top | GET `/api/canvases/{code}` |
| Change the approval policy (SettingsPanel points to the ShareDialog control) | Sets strict, epic, auto or peer | Yes: `P` in the settings; auto and peer take the name typed out | PATCH `/api/canvases/{code}/approval-policy` through the owner path, cookie only |
| Gate record: share of proposals rejected, with the caveat (GateRecord) | Checks the gate is real | Yes: in the settings (`s`), plain, always with the server's caveat and definition | GET `/api/canvas/gate?days=30` |
| Webhooks summary (SettingsPanel) | Sees endpoints and failed deliveries | Yes: in the settings (`s`), `2 webhooks · 1 failed delivery`, read as the owner | GET `/api/canvases/{code}/webhooks`, GET `/api/canvases/{code}/webhooks/deliveries?status=dead` |
| Webhooks: add, edit, rotate secret, delete, retry a delivery (WebhooksModal) | Wires the board to his own server | No | POST, PATCH, DELETE `/api/canvases/{code}/webhooks[/{id}]`, POST `.../{id}/rotate`, POST `.../deliveries/{id}/retry` |
| Delete a board (SettingsPanel, MyCanvases) | Cleans up | Yes: `D` in the board list, after a fresh read of what it holds; refused while a ticket on it is executing; the code typed out | DELETE `/api/canvases/{code}` through the owner path, cookie only |
| List boards and open one, join by code (MyCanvases, CanvasLauncher) | Switches projects | Yes: `b`, Enter switches. Being built: this folder's board by itself (TDM-40 to TDM-42) | GET `/api/me/canvases` |
| Create a board (CanvasLauncher) | Starts a project | Yes: `N` in the board list, then the pane switches to it and records it for this folder | POST `/api/canvases` through the owner path, cookie only |
| Rename a board (CanvasNameEditor) | Names it | Yes: `R` in the board list, then `y` | PATCH `/api/canvases/{code}/name` through the owner path, cookie only |
| Bell, log of agent changes, mute (NotificationBell) | Hears that something happened | Partly: bell and OSC 9 for a new question, a deny, a stalled claim, a new plan, a new proposed ticket outside a plan, a failed ticket; `--quiet` mutes. Activity strip in the header. No log of past alerts | Websocket `activity` |
| Live GitHub status per link (TaskLinks) | Sees merged, open, checks failing | Partly: ticket in full lists the links, no status | GET `/api/canvas/github/status?url=` |

Of 34 rows, 24 are in the pane, 5 partly, 1 is being built (TDM-44), and 4
have no pane equivalent today.

Left out as browser only: landing and marketing pages, sign-in, account and
token settings, sharing (visibility, access list, copy, claim), OAuth consent,
theme, cursors and presence, and the follow-animation setting.

## Proposed tickets

Epic "Pane: everything the web board does", proposed on 2026-11-30, waiting on
the owner. Most used first:

1. TDM-49 Ring when a plan or ticket starts waiting on you, and when a ticket fails
2. TDM-50 Plan view names each ticket's surfaces and its quality warnings
3. TDM-51 Ticket in full shows its linked context and its edit history
4. TDM-52 Move a ticket: release a stalled claim, re-queue a failure, mark done or failed, reopen
5. TDM-53 Approve or reject several proposed tickets at once
6. TDM-54 Watch one agent's live session from its Fleet card (after TDM-44)
7. TDM-55 Add a task from the pane
8. TDM-56 Show the owner's own todos on the Board
9. TDM-57 Read the board's documents in the pane
10. TDM-58 Take back an approval, re-open finished work, revive a rejection
11. TDM-59 Board settings view: approval policy, gate record, webhooks count
12. TDM-60 Change the approval policy from the settings view
13. TDM-61 Finished epics say what they delivered, and the Board names the oldest open ticket
14. TDM-62 Edit a document's note in your own editor
15. TDM-63 Create a board from the board list
16. TDM-64 Rename and delete a board from the board list

None of them needs a server endpoint that does not exist.

## Not ticketed, with the reason

The owner decides. My recommendation for each:

- **Edit a ticket in place.** Reject with a reason (`X`) sends it back to the
  agent, which amends it with `task_amend`, and the reason stays on the ticket
  in the owner's words. Editing it himself skips that record.
- **Delete a ticket.** Rejecting covers it and keeps the audit trail.
- **Webhook management.** Set up once, a form with a URL, three events and a
  secret shown once. A `tandem-mcp webhooks` command would fit better than the
  pane. TDM-59 shows the count and the failed deliveries.
- **Document create, rename, reorder, folders, delete.** Rare. Agents create
  docs with `doc_write`.
- **Live GitHub link status.** Work on this branch is local, unpushed commits,
  which GitHub cannot resolve, so the lookup would mostly show nothing, at one
  request per link.
- **State, assignee and commit filter chips.** `/` already filters by ref,
  title and holder.
