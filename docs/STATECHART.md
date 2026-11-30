# Statecharts in tickets (experiment)

A ticket or epic that changes behavior can carry a small statechart: the states
a thing can be in, and the events that move it between them. You read it as
part of the plan, in seconds, instead of reading prose about how it will work.
After the work, the agent writes the chart of what it built, and the two are
compared.

This is an experiment with a stop rule. If the charts are not read, or never
change a decision, the feature is dropped.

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
| `# ...` or `// ...` | A comment, skipped. |

Also forgiven: indentation depth, a list marker (`- `) before a line, backticks
around names, and a trailing period.

State and event names are free text without `->`, `:` or square brackets. They
are trimmed and compared case-sensitively, so `Sending` and `sending` are two
states (and a warning, below).

### Where a block ends

| The header is | The block is |
|---|---|
| Outside a fenced code block | The lines below it indented deeper than the header. It ends at the first blank line or the first line not indented deeper. Blank lines between the header and its first line are skipped. |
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
| `empty` | error | A block with no transitions. |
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

## Where a chart shows up

In the terminal pane (PANE.md), drawn by `renderStatechart`:

| Where | What |
|---|---|
| A plan, under its header | The epic's own chart, labelled `HOW IT WILL BEHAVE`, after the epic's first paragraph and before `DECISIONS IN THIS PLAN`. |
| A plan, under each ticket | The ticket's chart under its done condition and check, at the entry's indent. A chart with an error puts `chart error` in yellow on the ticket's line. |
| A plan's header | How many tickets carry a chart, and how many chart problems the plan has. |
| A ticket in full | A `STATECHART` block after the body. The block's lines also stay in the body text. |

Before the bodies are read, a board row knows only how many charts its body
carries (state.ts `chartCount`), so the plan says a chart is coming in one dim
line. A plan with no chart shows nothing about charts.

## What the proposing agent is told

With `TANDEM_VCS=1`, `task_propose` and `epic_propose` parse every body they
are given, the epic's and each ticket's. Each problem comes back on the answer
in `statechartWarnings`, one line each:

```text
TDM-41, chart "retry", line 6 of the body (warning): nothing leads to "archived" from the start state "failed"
```

The epic's own chart is named `the epic`. At most five lines, then `+N more`.
The proposal is written all the same: a problem is never a refusal. No rules
file is needed. With the flag off, with no chart, or with charts that have no
problem, the answer is exactly what it was without this.

## For callers

| Export | What it does |
|---|---|
| `parseStatecharts(body)` | Every chart in the body, in order. An empty list when there is none. |
| `parseStatechart(body)` | The first chart, or `undefined`. |
| `renderStatechart(chart, { width, color })` | Lines for a terminal. |
| `diffStatecharts(planned, built)` | `{ name, onlyPlanned, onlyBuilt, both, statesOnlyPlanned, statesOnlyBuilt }`. |
| `renderStatechartDiff(diff, { width, color })` | Lines for a terminal. |
| `STATECHART_LIMITS` | `{ states: 12, transitions: 30 }`, the `large` thresholds. |

A chart's `problems` are on the chart, ordered by line, each
`{ level, code, line, message }`. Every rendered line fits `width` in visible
columns (taken as at least 24): a long state name is cut with an ellipsis, a
long event or guard wraps under itself. With `color` off (the default) there
are no escape bytes. Names are agent text, so control characters, escape
sequences and bidi overrides are removed when a chart is parsed and again when
it is drawn.
