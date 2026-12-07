# Statecharts in tickets (experiment)

A ticket or epic that changes behavior can carry a small statechart: the states
a thing can be in, and the events that move it between them. You read it as
part of the plan, in seconds, instead of reading prose about how it will work.
After the work, the agent writes the chart of what it built, and the two are
compared.

This is an experiment with a stop rule. If the charts are not read, or never
change a decision, the feature is dropped (how to judge it is at the end of
this page).

This page is the format and what the checks catch. The code is
`apps/mcp-gateway/src/statechart.ts`: a pure module (no file, network, clock or
environment access). Nothing in it refuses a proposal or a landing. Each problem
carries a level and the caller decides what to do with it.

## Worked example

A ticket for sharing a note by email. The agent writes this in the ticket body,
next to its prose:

```text
Statechart: share a note by email
  idle -> sending : share [has a recipient]
  idle -> idle : share [no recipient]
  sending -> sent [final] : delivered
  sending -> failed : bounced
  sending -> failed : timed out
  failed -> sending : retry
  failed -> idle : give up
```

What you see in a pane 50 columns wide:

```text
Statechart: share a note by email
idle  (start)
  share [has a recipient]  → sending
  share [no recipient]     → idle
sending
  delivered                → sent
  bounced                  → failed
  timed out                → failed
sent  (final)
failed
  retry                    → sending
  give up                  → idle
```

One group per state, in the order the flow reads: the start state first, then
the states it leads to, then any state nothing leads to, marked
`(unreachable)`. Each group lists the events that leave the state and where
each one goes.

The same chart with three mistakes in it (a line that is not a transition, a
`retry` that goes two places, and a state nothing leads to):

```text
Statechart: share a note by email
  idle -> sending : share [has a recipient]
  idle -> idle : share [no recipient]
  sending -> sent [final] : delivered
  sending then sent when delivered
  sending -> failed : bounced
  sending -> failed : timed out
  failed -> sending : retry
  failed -> idle : retry
  failed -> idle : give up
  archived -> idle : restore
```

```text
Statechart: share a note by email
idle  (start)
  share [has a recipient]  → sending
  share [no recipient]     → idle
sending
  delivered                → sent
  bounced                  → failed
  timed out                → failed
sent  (final)
failed
  retry                    → sending
  retry                    → idle
  give up                  → idle
archived  (unreachable)
  restore                  → idle

3 problems
  line  7  error    cannot read "sending then sent
                    when delivered", no arrow
                    (write from -> to : event)
  line 11  warning  "retry" from "failed" goes to
                    "sending" (line 10) and to
                    "idle", with no guard to
                    choose
  line 13  warning  nothing leads to "archived"
                    from the start state "idle"
```

Line numbers count from the first line of the ticket body (here the body had a
sentence and a blank line above the chart).

## The format

| Line | Meaning |
|---|---|
| `Statechart: <name>` | Starts a chart. Also read: `statechart:`, `State chart:`, `state-chart:`, in bold (`**Statechart:**`), as a list item or a heading. |
| `from -> to : event` | One transition. Spaces around `->` and `:` do not matter. `→` and `-->` work as the arrow. |
| `from -> to : event [guard]` | A guard, in square brackets after the event, tells apart two transitions for the same event. |
| `to [final]` | After a state, anywhere it appears: the state is meant to have no way out. |
| `<state> [final]` | On a line by itself: marks a state final without a transition. |
| `start: <state>` | Names the start state. Without it, the start is the first transition's `from`. |
| `remove: from -> to : event [guard]` | As a change to a machine: takes that transition out. |
| `rename: old -> new` | As a change to a machine: renames a state everywhere it is used. |
| `# ...` or `// ...` | A comment, skipped. |

Indentation is optional: the lines can sit flush under the header, or be
indented under it (below, where a block ends). Also forgiven: indentation
depth, a list marker (`- `) before a line, backticks around names, and a
trailing period.

State and event names are free text without `->`, `:` or square brackets. They
are trimmed and compared case-sensitively, so `Sending` and `sending` are two
states (and a warning, below).

### Where a block ends

| The header is | The block is |
|---|---|
| Outside a fenced code block, first line indented deeper than the header | The lines below it indented deeper than the header. It ends at the first blank line or the first line not indented deeper. Blank lines between the header and its first line are skipped. |
| Outside a fenced code block, first line not indented | The lines below it that read as one of the forms above, plus any line indented deeper than the header. It ends at the first blank line or the first line not indented deeper that does not read as one (a line of prose, a `#` heading). Blank lines between the header and its first line are skipped. |
| Inside a fenced code block | Every line after it to the closing fence, indentation free, blank lines skipped. |
| Followed by a fence (blank lines allowed between) | Every line inside that fence. |

Another `Statechart:` line always ends the block before it. A body can hold
several charts (an epic describing two flows); each is returned with its name.

## What the checks catch

Every line inside a block is read. A line that does not read as one of the forms
above is a problem with its line number, never skipped.

| Problem | Level | When |
|---|---|---|
| `unreadable` | error | A line in the block is not a transition, `start:`, a `[final]` line or a comment. The message says what is wrong with it. |
| `empty` | error | A block with no transitions, removals or renames. |
| `bad_start` | error | `start:` names a state no line uses. The first `from` is used instead. A second `start:` line is a warning; the first one counts. |
| `unreachable` | warning | No path from the start state leads to the state. |
| `dead_end` | warning | A state with no way out that is not marked `[final]`. |
| `final_exit` | warning | A state marked `[final]` that has a way out. |
| `duplicate` | warning | The same from, event, guard and to written twice. |
| `ambiguous` | warning | One event leaves one state for two targets, and at least one of them has no guard (or both have the same guard). |
| `case_only` | warning | Two states differ only by case or spacing (`Sending`, `sending`). Almost always a typo that splits one state in two. |
| `duplicate_name` | warning | Two charts in one body with the same name (case and spacing ignored). |
| `unnamed` | warning | `Statechart:` with nothing after it. |
| `large` | warning | More than 12 states or more than 30 transitions. One problem on the header line: split the chart. It is still read. |

Two more come only from applying a chart to a machine (next section):
`not_in_machine` (warning, a removal or rename of something the machine does
not have) and `too_large` (error, a change of more than 60 lines, not applied).

## Machines in an app, and a ticket's chart as a change

A chart's name is an address. `Statechart: checkout / payment` is the machine
`payment` in the region `checkout`. A name with no slash is a machine in the
region `app`. Region and machine names are compared trimmed, spaces collapsed
and case folded; the first spelling seen is the one shown.

A ticket's chart is a change to that machine, not a whole new chart:

| Line | Does |
|---|---|
| `from -> to : event` | Adds the transition, or keeps it when the machine has it. |
| `remove: from -> to : event` | Takes the transition out. A state left with no transition goes with it. |
| `rename: old -> new` | Renames the state everywhere. |
| `start: <state>` | Moves the start state. |
| `<state> [final]` | Marks the state final. |

A chart for a machine the app does not have yet creates it. A chart written
before this (a whole small chart of plain lines) is still valid: it means "this
machine has these transitions".

Inside the machine, state, event and guard names match after trimming and case
folding, and the machine keeps its own spelling. A transition line finds its
partner by from, event and guard, or by from and event when one of the two has
no guard. Same target and guard: kept. Anything else: changed. No partner:
added. Renames are applied first, then removals, then the transition lines.

Worked example. The app has this machine:

```text
Statechart: checkout / payment
  idle -> paying : pay
  idle -> cancelled [final] : cancel
  paying -> paid [final] : ok
  paying -> failed : declined
  failed -> idle : retry
```

TDM-5's chart:

```text
Statechart: Checkout / Payment
  remove: failed -> idle : retry
  paying -> idle : declined
  paying -> review : flagged
  review -> paid : cleared
```

The machine after it, with what each line records:

```text
Statechart: checkout / payment
  idle -> paying : pay
  idle -> cancelled [final] : cancel
  paying -> paid [final] : ok
  paying -> idle : declined        TDM-5 changed (was -> failed)
  paying -> review : flagged       TDM-5 added
  review -> paid : cleared         TDM-5 added
removed: failed -> idle : retry    TDM-5 removed
states: review added, failed removed (it lost its last transition)
```

and the one-line account: `adds 1 state and 2 transitions to Checkout /
Payment; changes paying -> idle : declined; removes failed -> idle : retry`.

### Checked against the app

The structural checks above run on the machine after the change, and only what
the change caused is reported, at the line of the ticket's own chart that
caused it. Removing `idle -> paying : pay` from the machine above reports
`nothing leads to "paying" from the start state "idle"` at the remove line.
A dead end the change adds is reported at the line that adds it.

### Collisions

Changes applied in order collide when two tickets send the same from and event
of one machine to different targets or guards, or when one removes what another
adds or changes. Each collision names both tickets, the from and the event.
Two tickets writing the same line agree, and changing what is already built is
just a change.

### Limits

| Limit | Value | What happens above it |
|---|---|---|
| A ticket's chart (`STATECHART_LIMITS`) | 12 states, 30 transitions | `large` warning on the ticket's chart, as before. |
| A ticket's change (`CHANGE_LIMITS`) | 60 lines (transitions, removals and renames together) | `too_large` error; the change is not applied, so one ticket cannot rewrite a machine. |
| A machine of the app (`MACHINE_LIMITS`) | 40 states, 100 transitions | `large` warning on the machine: split it into machines. |

Not covered: a rename collides with nothing (two tickets renaming one state
are applied in order), and a change cannot unmark a final state.

## The app chart

The app chart is what has been built, kept on the board in a document tab named
`App chart`, so every agent and the pane read the same one. It is ordinary
text: `doc_read` with `document: "App chart"` shows it, and so does the pane's
documents view. The code is `apps/mcp-gateway/src/appchart.ts`.

One note per region: a heading, then for each machine a heading, the tickets
that last changed it (newest first, at most five), and its `Statechart:` block
in a fence. The `  # ...` after a transition is its provenance: the last three
tickets that added, changed or renamed it.

~~~markdown
## checkout

### payment

Last changed by TDM-2, TDM-1.

```text
Statechart: checkout / payment
start: idle
idle -> paying : pay  # TDM-1 added
paying -> paid : ok  # TDM-1 added
paying -> idle : declined  # TDM-1 added; TDM-2 changed (was -> failed)
paid [final]
```
~~~

What is written parses back to the same machines and writes back to the same
text. Removed transitions and the line numbers of each mark are not stored.
The owner can edit the tab by hand; a line that no longer reads is an error
that `tdmcli chart --check` reports.

### A finished ticket updates it

When `task_complete` is called with a `Statechart:` block in the result (the
built chart, as in "After the work" below), that chart is applied to the
stored machine as a change, with `applyChange`, and the region's note is
written back: updated in place when it exists, created (and the tab with it)
when it does not. It runs once, after the board accepted the completion, as
the completing agent, with or without `TANDEM_VCS`. The answer gains
`appChart`:

| `appChart` | When |
|---|---|
| `{ updated: true, machines: [{ machine, summary, created?, problems? }], notes: [{ region, noteId, created? }] }` | The change was applied and written. `problems` are what the change leaves in the machine. |
| `{ updated: false, reason }` | The ticket plans a chart and the result states none, or every built chart has an error. Nothing is written. |
| `{ updated: false, error, note }`, or a note with `error` | A read or a write failed. The completion is done all the same. |

A ticket with no chart in its body or result gets no `appChart` field and
causes no read. A built chart with no name that pairs with the ticket's one
planned chart changes the planned chart's machine.

### Before the work

`task_get` on a ticket whose body carries a chart adds `appChart.machines`:
for each machine the chart names, the machine as the app chart holds it now
(`stored: true`, its block as text, `changedBy`), or `stored: false` when the
change will create it. One read of the tab, and only for a ticket with a chart.

### Two completions at once

Two tickets completing at the same moment for the same region can overwrite
each other's update. The update reads the tab, applies the change, reads it
again just before writing, and starts over from that second read when the tab
changed in between. What can still be lost: a write that lands between that
second read and this write (a few milliseconds), and two first notes for a new
region created at the same moment (the reader then warns of a second note for
the region, reads both, and writes the first). A lost update shows up as a
`Last changed by` line missing the ticket; completing it again does not
re-apply it, so re-state the chart in a `doc_write` or a follow-up ticket.

### From a terminal

`tdmcli chart [--code CODE] [--check]` prints the board's app chart:
`App chart of CODE`, then each region and its machines' blocks with their
provenance, then the notes' own problems by note line. The board is `--code`,
else this folder's. `--check` exits 1 when a stored machine has an error-level
problem (an unreadable line, an empty block, a bad start). One read, no write.

```text
App chart of ABCD1234

checkout

  Statechart: checkout / payment
  start: idle
  idle -> paying : pay  # TDM-1 added
  paying -> paid : ok  # TDM-1 added
  paying -> idle : declined  # TDM-1 added; TDM-2 changed (was -> failed)
  paid [final]
  Last changed by TDM-2, TDM-1.

auth

  Statechart: auth / session
  start: out
  out -> in : sign in  # TDM-4 added
  in -> out : sign out  # TDM-4 added
  Last changed by TDM-4.
```

## Plan against built

After the work, the agent writes the chart of what it built. That chart is the
agent's own report, not proof: it is something compact to compare, not a check
of the running app.

The comparison matches a transition by its from, event, guard and to, each
trimmed, spaces collapsed and case folded, so a built chart that capitalizes
differently is not reported as all different. It lists the transitions only in
the plan (missing), only in the built chart (added) and in both (kept), and
the states only one side has.

A plan of four transitions against a built chart of five:

```text
Plan against built: share
3 kept, 1 missing, 2 added
- missing  failed → sending : retry
+ added    failed → idle : dismiss
+ added    sending → idle : cancel
  kept     idle → sending : share
  kept     sending → sent : delivered
  kept     sending → failed : bounced
```

When nothing differs, the second line reads `Built as planned: N kept`.

## After the work

The chart of what was built is written by the agent that built it, in the
`result` of its `task_complete`, as a `Statechart:` block in the format above.
No new tool or argument. It is the agent's own account of what it did: nothing
here reads the code, runs the app or checks the chart against either. Treat it
as a short thing to compare with the plan, not as evidence.

### What the agent is asked

Unless `TANDEM_VCS=0`, when a claimed ticket's body plans a chart, the
`task_claim` answer carries `_statechart`, one sentence: the ticket plans a
statechart named X, so end the result with a `Statechart:` block in the same
format stating what was built (one block per chart, with the same names, when
the ticket plans several). A ticket with no chart gets no such line.

### Pairing

A planned chart and a built chart pair by name, trimmed, spaces collapsed and
case folded. When the ticket plans exactly one chart and the result states
exactly one, they pair whatever their names. A planned chart with no partner is
not stated. A built chart with no partner is extra and is named.

### What the landing notes

Unless `TANDEM_VCS=0`, the landing adds notes of kind `chart` where its other
notes go: on the answer's `landing.notes`, in `_landing`, and under `Notes for
the owner (these did not block):` in the result the board keeps. In order:

| Note | When |
|---|---|
| `"share" in the result, line 6 (warning): ...` | The built chart has a problem of its own, by line of the result. |
| `"share" planned, not in the built chart: failed → sending : retry` | One per planned transition the built chart lacks. |
| `"share" built, not planned: failed → idle : dismiss` | One per built transition the plan lacks. |
| `the ticket plans chart "share" and the result states none; ...` | A planned chart with no built partner. The note says a `Statechart:` block in the result is how to state it. |
| `the result states chart "export", which the ticket does not plan` | A built chart with no planned partner. |

At most five, then `+N more`. A note never stops a landing: a difference, a
missing chart or a broken one lands all the same, and the landing's rules,
detectors, questions, statuses and check are what they were. When the result
states the plan exactly, there is no note at all, not even a confirmation. A
ticket whose body plans no chart lands exactly as before, whatever its result
says. With the flag off, nothing here runs and `task_complete` answers as it
always has.

### What the owner sees

In the pane (PANE.md), worked out from the body and the result the board
already holds, so it needs no storage and no other request, and it works
whether or not `TANDEM_VCS` was on when the ticket landed:

| Where | What |
|---|---|
| A done ticket's row on the Board | `chart as planned` in dim, `chart differs` or `chart not stated` in yellow. Nothing for a ticket that planned no chart. |
| A done ticket in full | After its `STATECHART` block, a `PLAN AGAINST BUILT  as the agent states it` block: the diff above for each planned chart, or `The result states no chart for "share".`, then any chart the result states that the plan does not. |

The snapshots (`--once`, `--line`) and `tdmcli check` are unchanged.

### Judging the experiment

The epic that added this sets the stop rule: use charts on the next two real
epics. If the owner does not read them, or they do not change a decision (a
plan rejected or amended for what its chart showed, or a landed ticket opened
because its row said `chart differs` or `chart not stated`), drop the feature.
Whether a chart should ever block a proposal or a landing is decided after
that, and checking a built chart against the running app is a later step only
if the experiment earns it.

## Where a chart shows up

In the terminal pane (PANE.md), drawn by `renderStatechart`:

| Where | What |
|---|---|
| A plan, under its header | `HOW IT WILL BEHAVE`: the machines the plan's tickets change, drawn as diagrams with each ticket's number on what it touches, then the epic's own chart. After the epic's first paragraph and before the decisions. |
| A plan, under each ticket | The ticket's chart under its done condition and check, at the entry's indent. A chart with an error puts `chart error` in yellow on the ticket's line. |
| A plan's header | How many tickets carry a chart, and how many chart problems the plan has. |
| A ticket in full | A `STATECHART` block after the body. The block's lines also stay in the body text. |

Before the bodies are read, a board row knows only how many charts its body
carries (state.ts `chartCount`), so the plan says a chart is coming in one dim
line. A plan with no chart shows nothing about charts.

## What the proposing agent is told

Unless `TANDEM_VCS=0`, `task_propose` and `epic_propose` parse every body they
are given, the epic's and each ticket's. Each problem comes back on the answer
in `statechartWarnings`, one line each:

```text
TDM-41, chart "retry", line 6 of the body (warning): nothing leads to "archived" from the start state "failed"
```

The epic's own chart is named `the epic`. At most five lines, then `+N more`.
The proposal is written all the same: a problem is never a refusal. No rules
file is needed. With the flag off, or with charts that have no problem, the
answer is exactly what it was without this.

A plan with no chart at all is told so, with the flag on or off. When
`epic_propose` writes an epic and its tickets and neither the epic's body nor
any ticket's carries a `Statechart:` block, `statechartWarnings` is one line:

```text
No statechart in this plan: neither the epic nor a ticket carries a `Statechart:` block, so the owner's pane draws no state machine for it. If the plan changes how something behaves, task_amend the ticket that changes it and add `Statechart: region / machine`, then one `from -> to : event` line per transition. A plan that changes no behaviour needs none.
```

It is a warning like the others: the plan is written, and a plan that changes
no behaviour is right to carry none. `task_propose` and an `epic_propose` with
no tickets are not told. The two tools' descriptions also say, in a sentence or
two each (463 characters together), that a change in behaviour is stated as a
`Statechart: region / machine` block with one `from -> to : event` line per
transition; before that nothing an agent read named the format.

### Against the app chart

Also unless `TANDEM_VCS=0`, each ticket in the call that carries a chart is
composed on top of the app chart, together with the other tickets of the same
call and the tickets already open on the board (proposed, approved,
executing) that change the same machine: board tickets first, then the call,
in order. The answer gains `appChart`:

```json
{
  "tickets": [
    { "ticket": "TDM-20", "machine": "checkout / payment",
      "summary": "changes paying -> idle : declined in checkout / payment; removes failed -> idle : retry" },
    { "ticket": "TDM-21", "machine": "checkout / payment",
      "summary": "adds 2 states and 2 transitions to checkout / payment; changes paying -> review : declined",
      "problems": ["line 6 of the body (warning): in \"checkout / payment\", \"held\" has no way out and is not marked [final]"] }
  ],
  "collisions": [
    { "machine": "checkout / payment", "from": "paying", "event": "declined", "a": "TDM-20", "b": "TDM-21",
      "message": "in checkout / payment, TDM-20 sends \"declined\" from \"paying\" to \"idle\" and TDM-21 sends it to \"review\"" }
  ]
}
```

| Field | What |
|---|---|
| `tickets` | Per ticket and machine: the one-line account, and the problems the change leaves in the composed machine at lines of the ticket's body. A machine the ticket creates has no problems here: `statechartWarnings` already says them. |
| `collisions` | Each with at least one side in the call: the machine, the from and event, both refs, one sentence. |
| `prose` | A ticket with no chart whose title or body names a machine or region of the app chart (whole word, case ignored; not the region `app`, not names under 3 letters): one line suggesting it say what it changes. At most one line per ticket. |

A collision between two tickets of the same call also adds one sentence to
`tellHuman`, since the owner decides which is right. None of this refuses a
proposal or sets `requiresApproval`. With the flag off the answer is what it
was. A read that fails costs only these warnings.

What it costs: a call with no chart reads the app chart tab once with the
scoped read and stops there when the board has none. A call with a chart reads
the tab once and the board's tasks once. Nothing else.

## For callers

| Export | What it does |
|---|---|
| `parseStatecharts(body)` | Every chart in the body, in order. An empty list when there is none. |
| `parseStatechart(body)` | The first chart, or `undefined`. |
| `renderStatechart(chart, { width, color })` | Lines for a terminal. |
| `diffStatecharts(planned, built)` | `{ name, onlyPlanned, onlyBuilt, both, statesOnlyPlanned, statesOnlyBuilt }`. |
| `renderStatechartDiff(diff, { width, color })` | Lines for a terminal. |
| `builtAsPlanned(diff)` | True when nothing differs. |
| `pairStatecharts(planned, built)` | `{ pairs, extra }`: each planned chart with its built partner and their diff, or neither; the built charts with no partner. |
| `builtVerdict(pairing)` | `"same"`, `"differs"`, `"not_stated"`, or `undefined` when nothing was planned. |
| `STATECHART_LIMITS` | `{ states: 12, transitions: 30 }`, the `large` thresholds for a ticket's chart. |
| `machineAddress(name)` | `{ region, machine, label, key }` for a chart's name. |
| `toMachine(chart)` | A plain chart as an `AppMachine`: a `Statechart` plus `region`, `machine`, `key`, `marks` on each transition, `stateMarks`, `removed`, `removedStates`. |
| `applyChange(machine, change, ref)` | One change applied: the new machine, what was `added`, `changed`, `kept`, `removed`, `renamed`, the states added and removed, the `problems` it causes in the machine, and a one-line `summary`. The machine passed in is not touched. |
| `composeApp(base, changes)` | Changes `{ ref, chart }[]` applied in order on top of `base`: `{ machines, applied, collisions }`. |
| `MACHINE_LIMITS`, `CHANGE_LIMITS` | `{ states: 40, transitions: 100 }` and `{ lines: 60 }`. |

`appchart.ts`, for the board side:

| Export | What it does |
|---|---|
| `parseAppChartNotes(notes)`, `renderRegionNote(region)` | The tab's notes to `{ regions, problems, exists }` and back. |
| `readAppChart(io)`, `gatewayAppChartIO(gateway)` | One read of the tab through a gateway. |
| `updateAppChart(io, ref, charts)` | Apply built charts and write the regions they touch. |
| `appView(stored, tickets)` | Per machine: the built form, the open tickets' planned changes composed on top with their marks, each finished ticket's planned and built charts, and the collisions. What the pane and the export draw. |

A chart's `problems` are on the chart, ordered by line, each
`{ level, code, line, message }`. Every rendered line fits `width` in visible
columns (taken as at least 24): a long state name is cut with an ellipsis, a
long event or guard wraps under itself. With `color` off (the default) there
are no escape bytes. Names are agent text, so control characters, escape
sequences and bidi overrides are removed when a chart is parsed and again when
it is drawn.

## Drawing one machine as a diagram

`apps/mcp-gateway/src/pane/chartdraw.ts` draws one machine as boxes and
arrows for a terminal. It is pure: a chart, options and a width in, lines out.

```text
       ╭─╮ share [no recipient]
     ╭─┴─▼──╮                               ╭─────────╮                          ╔════════╗
●─┬─▶│ idle ├── share [has a recipient] ─┬─▶│ sending ├─┬─ delivered ───────────▶║ sent   ║
  │  ╰──────╯                            │  ╰─────────╯ │                        ╚════════╝
  │                                      │              │
  │                                      │              │                        ╭────────╮
  │                                      │              ╰─ bounced · timed out ─▶│ failed ├─╮
  │                                      │                                       ╰────────╯ │
  │                                      │                                                  │
  │                                      ╰─────────────────────◀ retry ─────────────────────┤
  ╰───────────────────────────────────────◀ give up ────────────────────────────────────────╯
```

| What | How it is drawn |
|---|---|
| A state | A box with its name. The start state has a `●─▶` lead-in, a final state a double border. |
| Columns | Left to right by the longest path from the start state, lines back left out of the count. Inside a column, ordered to cross as little as a few barycentre sweeps allow. |
| A line to a later column | Out of the source's right side, into the target's left side, the label set into the line between the two columns. Each line there has a row of its own, so no label sits on another line. A line that skips columns runs through a free row of each. |
| A line back | Down from the source to a channel row under the boxes, left along it with `◀` and its label, up into the target. |
| A self-loop | A hook over the box, its label beside it. |
| Two lines between one pair | One line, the labels joined with ` · `, or stacked when that is too wide. |
| A marker | `(1)` in the box's top border by its right corner; right after a transition's label. Up to 3 characters. |
| `planned` | Dashed: `┄` and `┆`. |
| `removed` | Dim, and the name or label starts with `×`. |

Labels wrap before they are cut: lines are tried at 28, 22, 16 and 12 columns,
up to 4 lines a label. A label still too long is cut with an ellipsis, and the
result says which. The layout with the fewest cut labels wins, then the fewest
bands, then the widest labels.

A machine wider than the width wraps its columns into bands, one under the
other, at most 3. A line with an end in another band is drawn once, in the
band of its other end, to or from a ghost: the far state's name, without a
box, in a column on the left.

Every layout is drawn into a grid and checked cell by cell. A label, box or
line that would land on another is refused and the next layout is tried.

### When it draws the list instead

`renderStatechart`'s list comes back, with a one-line reason as its first line
(`Drawn as a list: 20 states, more than the diagram draws (16).`), when:

| Limit | Value |
|---|---|
| States | More than 16 |
| Transitions | More than 32 |
| Width | Under 44 columns |
| Fit | No layout of at most 3 bands fits the width without overlap |

These were picked by rendering. A shallow 15-state machine draws in one band at
120 columns; a 12-state machine that runs in a long chain needs 3 bands at 160
and falls back at 120; a 9-state checkout with long guards draws in 3 bands at
100 to 140 and falls back at 80. A shallow 21-state machine still draws, but
49 rows tall.

### For callers

`drawStatechart(chart, options)` returns
`{ lines, form, reason?, height, tall, bands, cut }`.

| Option | Meaning |
|---|---|
| `width` | Visible columns every line fits in. |
| `maxHeight` | Rows the caller shows. A taller diagram comes back whole with `tall: true`; the caller scrolls. |
| `color` | `false` or absent for no escape codes, else a depth as theme.ts takes it. |
| `states` | `{ [name]: { marker?, tone?, style? } }`. |
| `transitions` | The same per transition, in the order of `chart.transitions`. |

`cut` lists every transition in chart order: `{ index, from, to, event, guard?,
text, cut, marker?, style }`, `text` the full label, `cut` true when the drawing
ends it in an ellipsis. `CHART_DRAW_LIMITS` holds the limits above.

## The app chart as one HTML file

A terminal shows one machine at a time. `tdmcli chart --html` writes the
whole app chart as one HTML file: every region a titled frame, every machine
in it drawn as boxes and arrows, each open or recent ticket numbered on what it
adds, changes or removes, and the tickets listed under the drawing. The code
is `apps/mcp-gateway/src/charthtml.ts`.

```text
tdmcli chart --html                     a new file in the system temp dir; prints its path
tdmcli chart --html chart.html          that file
tdmcli chart --html --open              and opens it (`open` on macOS, `xdg-open` elsewhere)
tdmcli chart --code ABCD1234 --html another board
```

On success it prints the path and nothing else. A failed open is one line on
stderr and still exits 0. A board that cannot be read exits 3, as `chart` does.
It reads the `App chart` tab and the board's tasks once each, and writes only
the file. The default file is new each time, named
`tandem-chart-<CODE>-<random>.html`, readable by its owner only.

### What the page shows

| Part | What it shows |
|---|---|
| Header | The board's name and code, when the file was written, how many regions, machines, open tickets and collisions, and that the page is a snapshot that does not update. |
| Key | One line of samples: built, planned, removed, start, final. |
| Drawing | One SVG. Regions are frames packed into rows; machines are packed inside them, each with its title, and `not built yet` beside a machine only open tickets name. |
| A state | A rounded box. The start state has a dot and an arrow in; a final state a double border. A state an open ticket adds is dashed in that ticket's state colour; a removed state is dim, dotted and struck through. |
| A transition | A line with an arrowhead and its label (`event [guard]`). Built is solid grey; planned by an open ticket is dashed in that ticket's state colour; removed is dim, dotted, struck through and starts with `×`. A transition an open ticket changed says where it went before (`was → failed`). |
| A ticket's number | A small square in the ticket's state colour (the pane's palette) on each state and after each label the ticket touches. One sequence for the page, in ref order, so a ticket has the same number everywhere. Clicking one jumps to its row. |
| Collisions | First under the drawing: both tickets with their numbers, the machine, the from and the event, and the sentence `composeApp` gives. |
| Tickets | A table: number, ref, state, title, and what it does to each machine it touches (an open ticket's one-line account and the problems it leaves; a finished ticket's marks on the machine as built). |

The tickets are the board's: open ones (proposed, approved, executing) and the
last 5 finished ones per machine, as `appView` keeps them.

### Layout

The columns are the terminal diagram's: states by the longest path from the
start state, lines back left out of the count, each column ordered by
barycentre sweeps. What differs from `chartdraw.ts`:

- Every label is a node of its own in the gutter next to its source, and a
  line that skips columns has a slot of its own in each column it crosses.
  Nodes in one column never overlap, so a label can never sit on a box or on
  another label: the space is reserved by the layout, not checked after.
- A line back runs right to left through the same gutters, with its arrowhead
  on the target's right side, instead of in a channel under the boxes.
- Lines are smooth curves between columns, labels wrap at 30 characters (5
  lines, then an ellipsis; the full label is the hover title), and there is no
  band wrapping and no fallback to a list: a large machine is drawn whole and
  the page scrolls.
- A state nothing leads to (a removed one, say) sits one column before the
  state it leads to, not in the first column.

Text widths are reckoned for a monospace font at 0.62 of the font size per
character, above what the usual monospace fonts take, so text fits its box.

At a realistic size (6 regions, 20 machines, 144 states, 10 open tickets) the
file is about 110 KB and renders in under 10 ms.

### Safety

The file has no script, no `on...` attribute, no external font, image or
stylesheet, no `url(` and no `http` reference; the only links are `#t<n>`
jumps to legend rows. Every name from the board (states, events, guards,
titles, accounts, region and machine names, the board's name) is escaped as
HTML text, and none is ever placed in a style, a URL or an id.

### For callers

```ts
renderChartHtml(view: AppView, meta: { board: string; code: string; writtenAt: string }): string
writeChartHtml(view: AppView, meta, file?: string): string   // the absolute path written
openChartFile(file: string): Promise<string | undefined>     // a reason when it could not open
```

`renderChartHtml` is pure: the same view and meta give the same bytes, and
`writtenAt` is printed as given. `writeChartHtml` writes to `file`, or to a new
owner-only file in the system temp dir.

## The app chart in the pane

`c` in the pane (PANE.md "The app chart") shows the app chart: the machines by
region, the selected one drawn as boxes and arrows (above), and on it every
open ticket and every ticket finished in the last day that changes it, by
number. What a number marks, how a state touched by several tickets shows one
number, and the keys are in PANE.md. It reads the `App chart` tab (one request)
when it opens and after a board read while it is open; the tickets' charts come
from the task list the board read already holds.

A plan's `HOW IT WILL BEHAVE` block now draws the machines its tickets change
the same way, scoped to the plan: the built machine with the plan's tickets
composed on top in plan order, marked by their plan numbers. The epic's own
chart follows it, drawn as a diagram. This replaces the indented list the
table under "Where a chart shows up" names for that block.

### Planned against built, on the app chart

For each finished ticket on a machine, the chart its body plans for that
machine is paired with the chart its result states for it (`pairStatecharts`)
and judged by `builtVerdict`, the same comparison as "Plan against built"
above:

| Verdict | What the chart shows |
|---|---|
| `same` | Nothing more: its number on what it built. |
| `differs` | `built differently` on its legend line, counted in the heading. Selected, the transitions only the build has and only the plan has, each in full. `f` flips the diagram: as built (the app chart as it is, what only the build has in the accent) or as planned (what only the build added taken out, what only the plan has drawn dashed in the accent). A transition the build changed rather than added stays in both. |
| `not_stated` | `built chart not stated` on its legend line, counted in the heading as `not stated`. Its result states no chart, so the completion never updated the app chart: its plan is composed on top like an open ticket's and drawn dashed, as not built. |

`M` on the selected legend ticket offers its moves, as on the Board, so a
ticket that built something else can be sent back with a reason from the chart.
The verdict is the agent's own account against its own plan; nothing reads the
code.

### Starting the app chart of an app that exists

A chart made only from new tickets starts empty. `S` in the pane's app chart,
on a board with no `App chart` tab, adds one task per region of the repo
(PANE.md "Starting the app chart of an app that exists"). Each task asks an
agent to chart what is already built there, and its result does the rest: the
completion path stores the result's built charts as that region of the app
chart (`appChartOnComplete`), with the task as the provenance.

The brief is one constant, `APP_CHART_SEED_BRIEF` in
`apps/mcp-gateway/src/pane/appview.ts`, with `{region}` and `{path}` filled in
per task. Its example is quoted behind `> `, so the task carries no chart of
its own (a quoted line is not read as a chart), and a test parses that example
with `parseStatecharts`, so the brief cannot drift from the parser. A region's
name has no slash, since a machine's address splits at the first one: a folder
`apps/api` is the region `api`. The brief as it stands:

````text
Chart what is already built in the region "{region}" ({path}), so the board's app chart starts from the app as it is. Add no code and change no file.

Read the code for this region. Find each flow a user or another system drives: signing in, a checkout, an upload, a job that retries. Write one state machine per flow, of what the code does now.

Put the charts in your task_complete result, not in this ticket. They are BUILT charts: the result is what stores them in the app chart, as the region "{region}", with this ticket named as where they came from. Name each one "{region} / <flow>".

The format (docs/STATECHART.md), one line each:
- `Statechart: {region} / <flow>` starts a chart. Its lines go under it, indented two spaces, or the whole chart goes in a ``` fence.
- `start: <state>` names the state it starts in.
- `<from> -> <to> : <event>` is a transition.
- `<from> -> <to> : <event> [<guard>]` is a transition taken only when the guard holds; it tells apart two transitions for one event.
- `<state> [final]` on its own line marks a state with no way out.
- `# <text>` is a comment, skipped.

Rules:
- Name a state by what is true in it (signed out, waiting for payment), an event by what happens (submit, payment declined).
- One machine per flow. A machine holds at most 40 states and 100 transitions; over 12 states or 30 transitions it is hard to read, so split it.
- One chart is applied only if it has at most 60 lines (transitions, removes and renames together); a longer one is skipped whole.
- Names hold no "->", ":" or square brackets.
- Every state is reached from the start state; a state with no way out is marked [final].
- What you could not determine from the code, write as a comment ("# not determined: what happens when the link expires") instead of guessing a transition.

An example, for a region "web":

> Statechart: web / sign in
>   start: signed out
>   signed out -> checking : submit [email and password filled]
>   checking -> signed in : accepted
>   checking -> signed out : rejected
>   signed in -> signed out : sign out
>   # not determined: whether a locked account has a state of its own

Write yours like that, without the "> " at the start of each line.

Done when the result states one built chart per flow this region drives, each named "{region} / <flow>", and none of them has a problem.
Check: `tdmcli chart --check`
````
