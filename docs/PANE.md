# The terminal pane

`tdmcli pane` shows the board and the open decision questions in a terminal,
beside the agent's session, so the owner watches the fleet and answers it
without opening the web page. It runs in any terminal and works beside any
agent, because it reads Tandem, not the agent.

It is a viewer. It never starts the Tandem server: `tdmcli up` does. The only
things it writes are answers to decision questions (as rules), the undo of the
last one, a rule retired, brought back or switched between ask and deny from
Rules, a proposed or suggested rule saved or dismissed (and put back with
`u`), a proposed rule switched between ask and deny, a rule made from a
rejection or a send-back (`R`, below), and, in local mode, an approval, a
rejection or a move of a ticket, a task added, a document's note edited, the
board's approval policy, or a board made, renamed or deleted, once confirmed.
Hiding the offer of approve by exception for a board (below) writes one local
note, and so does opening a board from the list or home (it is then this
folder's), or forgetting one for a folder (`F`, below).
Watching an agent's session (`w`, below) writes nothing either, nor does
reading the board's documents (`d`, below) or its settings (`s`, below).
Listing and filtering the rules writes nothing, and so does the Board: reading
tickets, opening one in full and filtering them change nothing on the server.
Switching to another board (`b`, below) writes nothing on the server. The pane
writes `folders.json` when a board is opened from the list or home (once per
open, after the switch is in; never on a redraw or a board read), forgotten,
made or deleted.

## Sections

From the top. Each section has a number, `1` to `6`, the key that jumps to it
(Keys, below):

| Part | Holds |
|---|---|
| Header | `Tandem`, the canvas name and code, then the board's source when it was not passed (`this folder` or `picked`, below), then one dim word for the board's feed: `live` or `polling` (below), or `reading…` just after a switch to another board, until its first read is in. Or `no canvas for this folder`, with a line under it: `b` lists the boards, or start with `--code CODE`. On the live screen it is one bar with counts (The screen, below). |
| `OFFLINE` banner | Only when a canvas code was found but the board could not be read. It gives the reason, then `Showing local questions and rule fires only.` The pane keeps polling until the server is back. |
| Problems | One `!` entry per local file that could not be read (a malformed questions or rules file, a `.mcp.json` that is not JSON), wrapped over up to 4 lines so the bad rule's id is never cut off. |
| 1 Waiting | The open decision questions as cards (below), then the rules agents proposed for this repo, one row each (Proposed rules, below), then the proposed epics and the proposed tickets outside a proposed epic, one row each (8 tickets at most, then `and N more`). An epic's row has the start of its description under it (2 lines at most), and `i` on it opens it in full (below). When nothing but proposed epics waits there and the section has the focus, the first one's epic is drawn in the section's place without a key (An epic in full waiting for approval, below). Last, on a board on `strict` or `epic`, the offer of approve by exception (Approve by exception, below), until it is taken or hidden. Not in `--once`. |
| 2 Board | The epics with a ticket executing, then the owner's todos, then every other epic, each epic with its tickets (below). Without the focus: how many epics and tickets are done, one line per unfinished epic with a count per ticket state (on the live screen its bar and done out of total first, the bars in one column), a line counting the todos when there are any (under the epics with a ticket executing, first when there is none), and a count of the finished epics. In a `--once` snapshot a proposed epic's line also counts the decisions its epic has (`3 decisions`), from the ticket text the board read already holds. A board with no tickets (no canvas, offline, empty) leaves it out. |
| 3 Behaviour | Live screen only, and only on a board where an epic or one of its tickets carries a statechart: one machine of one epic, drawn as the epic in full draws it (Behaviour, below). Unless the selection is on another charted epic, the epic is the one an agent is working now, and the heading names the state the epic shown is in. `m` shows the next machine. From 150 columns the side column also shows the machine in flight in short (The side column, below). |
| 4 Working | Every claimed ticket: ref, holder, minutes held, minutes since its last report (from 5), `slow`, title and the newest progress line: `TDM-1  fleet-alpha  42m · quiet 11m · slow  Fleet ticket 1`. A claim past its lease with no heartbeat is marked `stalled`. On the live screen this is the Fleet instead: the board's keeper when it has one, one card per agent, and the processes `agent_launch` started (Fleet, below). |
| 5 Recent | The landings and checks the rules fired on, from the newest 20 rule fires, and the tickets the server stopped for going quiet, newest first: one row per landing, check or stopped ticket (below). |
| 6 Rules | Every rule the gate reads in this repo, deny first, then ask, then allow, then the retired ones (below). The proposals made for this repo are rows under Waiting, not here: the heading counts them (`2 proposed`) and one dim line says they are under Waiting. The rules file and the proposals file are one per machine: rules and proposals for other repos are counted on the heading (`7 in other repos`) and on one closing line, not listed. A pane outside a git repo lists them all. |

With nothing at all it reads `Nothing waiting, nothing in flight.` and names
the board and files it watches.

## The screen

The live screen is drawn in frames. At 80 by 24, with the Fleet focused:

```text
 Tandem  Shop · SHOPCODE        2 waiting · 3 working · 1 failed · 4 of 12 done
── 1 Waiting  1 epic to approve · 1 task to approve ────────────────────────────
── 2 Board  3 epics · 4/12 tickets done · 1 stalled ────────────────────────────
╭─ 4 Fleet  4 agents · 3 working · 1 on the queue ─────────────────────────────╮
│ ╭─ ■ fleet-planner · opus 5.5 ─────────────────────────────────── planner ─╮ │
│ │ ● fleet-charlie joined                                                   │ │
│ │ ⠋ queue_wait epic                                                        │ │
│ │   └ waiting 1m                                                           │ │
│ ╰──────────────────────────────────────────────────────────────────────────╯ │
│ ╭─ ● fleet-alpha · sonnet 5.5 ────────────── TDM-1 42m · quiet 11m · slow ─╮ │
│ │ ● task_claim TDM-1                                                       │ │
│ │   └ claimed                                                              │ │
│ │ ⠋ task_progress "step for 1"                                             │ │
│ ╰──────────────────────────────────────────────────────────────────────────╯ │
│ ╭─ ● fleet-bravo · sonnet 5.5 ───────────────────────────────────── TDM-2 ─╮ │
│ │ ● task_claim TDM-2                                                       │ │
│ │   └ claimed                                                              │ │
│ │ ⠋ task_progress "step for 2"                                             │ │
│ ╰──────────────────────────────────────────────────────────────────────────╯ │
│                                                                              │
╰─ and 1 more ─────────────────────────────────────────────────────────────────╯
── 5 Recent  3 landings · 1 stopped ────────────────────────────────────────────
── 6 Rules ─────────────────────────────────────────────────────────────────────
↑↓ move · tab/1-6 section · i details · w watch · b boards · d docs · c chart
```

- The header is one bar. On the left: `Tandem`, the board's name and code, and
  its source. On the right: the activity strip, a dot for the feed (green
  `live`, amber `polling`, red `offline`) and the counts: waiting, working,
  stalled, failed (every failed ticket, the ones the server stopped for going
  quiet among them), and tickets done out of all of them. On a narrow screen
  these go first, in this order: the activity strip, the board's source, the
  done count, the working count, the stalled count, the failed count, the
  feed's word.
- The activity strip is the board's last minute: 12 cells of 5 seconds, the
  newest on the right, each as tall as the board events in it (`▂` for one up
  to `█` for 7 or more; a dim `▁` for none). The events are the Fleet's facts
  (below), from the reads and from the socket; an agent waiting on the queue
  is not one. The cells are fixed to the clock, so they move left together
  every 5 seconds while the strip shows anything, and only then: an empty strip
  redraws when an event arrives.
- Each section is a box with rounded corners, its heading and counts set into
  the top border. Each heading starts with its number, dim (`4 Fleet`): the
  number key that jumps there. While a card with several lines is on screen
  the numbers pick the card's lines instead, and no heading shows one.
- The focused section's border is the accent colour; the other borders are
  grey. Nothing else marks the focus. The row cursor `›`, in the accent tone,
  is the only arrow on the screen: it marks the selected row of the focused
  section.
- A section shrunk to its heading is one rule line, so it still costs one row.
  Boxes need no blank line between them, so a framed screen holds at least as
  much as a flat one, and the same rules decide what gives way.
- A section that takes the screen (the Board, an epic, Rules) reaches down to
  the headings under it.
- When the screen is cut inside a box, its bottom border counts the lines cut:
  `╰─ … 6 more lines ───╯`.
- The key hint at the bottom is a bar of keys: each key on a small grey cap
  from 256 colours up, in bold at 16 colours, as plain text with no colour.
- Under 30 columns the screen is drawn flat, without frames.
- From 120 columns the screen is two columns, split in half: Waiting
  with the Board under it on the left, the Fleet on the right at the full
  height of the two, and Recent and Rules across the bottom. Each section
  is drawn for its column's width. The Board without the focus lists its epics
  and tickets there when it has the room (4 rows more than its summary), else
  its summary, else its heading. A section that takes the screen in one column
  takes its own column here: the Board and a ticket in full take the left one
  (Waiting shrinks to its heading line above them), the Fleet the right
  one, and Rules shrinks to its heading line, with the strip under the
  screen (The strip, below). A ticket reads fine in a column, and the Fleet
  beside it stays useful. Rules focused
  takes the whole screen, as in one column. An open epic does too: while it is
  open the screen is one column, the epic the whole width, Rules shrunk to its
  heading line under it and the strip under that, so its Flow diagram
  has the room; Esc closes it and the two columns come back. Behaviour is a
  band across the whole width, between the columns and Recent, so a machine has
  the columns to be drawn as a diagram (Behaviour, below). Recent shows at most
  4 rows across the bottom. Tab order and the keys are the same. When a
  decision card does not fit its column even with its blocks left out, the
  screen is one column for that frame, so the card has the whole width.
- From 150 columns the screen is a main column and a side column 48 wide at
  the right (The side column, below).
- Under 150 columns, with an epic, a ticket, the rules list or a question card
  open in full, a strip at the bottom keeps Behaviour, Recent and the Fleet on
  screen (The strip, below).

### The side column

From 150 columns the side column keeps the Fleet, the behaviour being shipped
and Recent on screen, whatever the main column holds: an epic, a ticket in
full, the Board, Rules. The main column is the screen as it is under 150
columns, drawn at the width less 49, and the two-column screen is not used in
it. At 160 by 40, with the Board focused:

```text
 Tandem  Shop · SHOPCODE                                                                                        2 waiting · 3 working · 1 failed · 4 of 12 done
── 1 Waiting  1 epic to approve · 1 task to approve ─────────────────────────────────────────────────────────── ╭─ 4 Fleet  4 agents · 3 working · 1 on the … ─╮
╭─ 2 Board  3 epics · 4/12 tickets done · 1 stalled ──────────────────────────────────────────────────────────╮ │ ╭─ ■ fleet-planner · opus 5.5 ─── planner ─╮ │
│   ▾ The board in the pane  in motion  ██▓▓▓▒▒░░▚ 1/6                                                        │ │ │ ● fleet-charlie joined                   │ │
│     1 proposed · 1 ready · 2 executing · 1 done · 1 failed                                                  │ │ │ ⠋ queue_wait epic                        │ │
│     TDM-31  ● done       The pane's state carries every ticket  commit 6cba4a5                              │ │ │   └ waiting 1m                           │ │
│ ›   TDM-32  ● executing  Board view: epics, their tickets, and a ticket opened in full                      │ │ ╰──────────────────────────────────────────╯ │
│                          board-view-worker · 12m                                                            │ │ ╭─ ● fleet-alpha ─ TDM-1 quiet 11m · slow ─╮ │
│     TDM-33  ● executing  Plan view for a proposed epic  plan-worker · 47m · STALLED                         │ │ │ ● task_claim TDM-1                       │ │
│     TDM-34  ● ready      Reject a ticket with a reason                                                      │ │ │   └ claimed                              │ │
│     TDM-35  ● proposed   Switch boards from the pane  needs its own approval                                │ │ │ ⠋ task_progress "step for 1"             │ │
│     TDM-9   ● failed     Send receipts                                                                      │ │ ╰──────────────────────────────────────────╯ │
│                                                                                                             │ │ ╭─ ● fleet-bravo · sonnet 5.5 ───── TDM-2 ─╮ │
│   ▾ Board export  proposed  ░░░░░░░░░░ 0/3                                                                  │ │ │ ● task_claim TDM-2                       │ │
│     3 proposed                                                                                              │ │ │   └ claimed                              │ │
│     TDM-40  ● proposed   Export piece 40                                                                    │ │ │ ⠋ task_progress "step for 2"             │ │
│     TDM-41  ● proposed   Export piece 41                                                                    │ │ ╰──────────────────────────────────────────╯ │
│     TDM-42  ● proposed   Export piece 42                                                                    │ │ ╭─ ● fleet-charlie · haiku 5.5 ──── TDM-3 ─╮ │
│                                                                                                             │ │ │ ● task_claim TDM-3                       │ │
│   ▹ Decision gate  finished  3/3  no summary                                                                │ │ │   └ claimed                              │ │
│                                                                                                             │ │ │ ⠋ task_progress "step for 3"             │ │
│                                                                                                             │ │ ╰──────────────────────────────────────────╯ │
│                                                                                                             │ ╰──────────────────────────────────────────────╯
│                                                                                                             │ ── 3 Behaviour  The board… · no state machine ──
│                                                                                                             │ ╭─ 5 Recent ───────────────────────────────────╮
│                                                                                                             │ │   3m ago   allowed  TDM-7  shop              │
│                                                                                                             │ │     allow-zod                                │
│                                                                                                             │ │   10m ago  TDM-9 stopped: no report for 30m… │
│                                                                                                             │ │   12m ago  asked    TDM-5  shop              │
╰─────────────────────────────────────────────────────────────────────────────────────────────────────────────╯ │     no-new-db                                │
── 4 Fleet  4 agents · 3 working · 1 on the queue ───────────────────────────────────────────────────────────── │   40m ago  refused  TDM-3  shop              │
── 5 Recent  3 landings · 1 stopped ─────────────────────────────────────────────────────────────────────────── │     factory-sdk                              │
── 6 Rules ──────────────────────────────────────────────────────────────────────────────────────────────────── ╰──────────────────────────────────────────────╯
↑↓ move · i open · p epic · M move · / filter · N add · tab/1-6 section · q quit
```

- The header runs across the whole width; the side column starts under it.
- Top to bottom the side column holds the Fleet, Behaviour and Recent, never
  focused, each heading with its number. The Fleet's cards are at their own
  size and its box reaches down. Behaviour is at most 12 rows: the newest epic
  in flight (a ticket executing) whose tickets carry a statechart, the machine
  its tickets build most of with `1/4 built · 2 being built`, then one line per
  state: `●` built, `◐` being built, `○` not built yet, `×` removed, and the legend
  when a row is left. Past its rows it keeps the states in motion and ends
  with `and N more`. With nothing in flight it is one line, `Behaviour
  nothing in flight`; an epic in flight with no chart, `Behaviour  <title> ·
  no state machine`. Recent is at most 10 rows, borders included.
- In the main column the Fleet and Recent are their heading lines, unless one
  of them has the focus: then it opens in the main column, as under 150
  columns. The main column's own Behaviour still draws the full machine of the
  epic the selection is on.
- `--once` at 150 columns or more prints both columns, flat.

### The strip

Under 150 columns there is no side column. In its place, whenever something is
open in full in the main area (an epic, a ticket, a question card on a screen of
one column, the rules list), the bottom of the screen keeps a strip that does
not scroll with the view. At 84 by 30, a split beside an agent, with an epic
open from the Board:

```text
 Tandem  Shop · SHOPCODE           2 waiting · 1 working · 1 stalled · 5 of 14 done
── Waiting  1 epic to approve · 1 task to approve ──────────────────────────────────
╭─ Board  epic in full ────────────────────────────────────────────────────────────╮
│   ┌ EPIC  Board export                                                           │
│   │ proposed by agent:planner · 2h ago                                           │
│   │ 3 tickets · 1 needs its own approval                                         │
│   │ Every ticket names a surface and states a done condition.                    │
│   │                                                                              │
│   │ No state machine in this epic.                                               │
│   │ TDM-40  proposed                                                             │
│   │ TDM-41  proposed                                                             │
│   │ TDM-42  proposed                                                             │
│   │ ↓ 33 more lines · j moves                                                    │
│   │                                                                              │
│   │ IF APPROVED                                                                  │
│   │   2 tickets go to agents now: TDM-40 and TDM-41.                             │
│   │   1 ticket still waits for its own approval: TDM-42.                         │
│   │   1 ticket with a deny hit is refused when it lands unless it is changed:    │
│   │   TDM-40.                                                                    │
│   │                                                                              │
│   │ A approves the epic, after a y · X rejects it, with a reason · j/k move      │
│   └ i opens a ticket · esc back                                                  │
╰──────────────────────────────────────────────────────────────────────────────────╯
── Rules ───────────────────────────────────────────────────────────────────────────
  Behaviour  app / refund an order  ● paid  ● refunding  ◐ refunded  ○ emailed
  Recent     3m ago   allowed  TDM-7  shop  allow-zod
             12m ago  asked    TDM-5  shop  no-new-db
             40m ago  refused  TDM-3  shop  factory-sdk
  Fleet      1 working · 1 stalled
j/k move · 1-3 block · i open · A approve · X reject · esc back · q quit
```

- `Behaviour`: the machine of the epic in flight on one line, the same epic and
  machine the side column shows: its name, then its states in order, `●` built,
  `◐` being built, `○` not built yet, `×` removed. When they do not fit, the states in
  motion are kept and `+3` counts the rest. No epic in flight, or one with no
  machine: the line is left out.
- `Recent`: the newest 3 entries, one line each, as Recent writes them, cut to
  the width.
- `Fleet`: one line: the count working (and stalled), `slow` with the refs held
  past the slow mark, `stopped` with the refs the server stopped for going
  quiet.
- At most 5 lines. Under 30 rows it is 2 lines, Behaviour and the newest Recent
  entry; under 16 rows there is none. The rows count the whole terminal, the
  key hint's included.
- The main view is that many rows shorter, and its cursor line stays inside it
  (j and k as before). Recent, and the Fleet's and Behaviour's heading lines,
  are not drawn there as well as the strip.
- Under a question card the card comes first: the strip is 5 lines, else 2,
  only while the card is drawn as fully as without it; else there is none and
  the screen is as before. A machine drawn whole under the card keeps its place.
- From 120 columns a ticket open in full keeps the Fleet's column beside it,
  with the strip under both; the question card's two-column screen has no strip,
  since Recent and the Fleet are already on it.
- From 150 columns the side column is drawn and there is no strip. On the board
  screen with nothing open in full nothing changes.

`--once`, `--line` and a run without a terminal print flat text with no colour,
the same as before frames: no bars by colour, no activity strip, no marked
rows.

When the live screen starts on a board it shows a splash until its first read
is in: the Tandem art, the version (`tdmcli 0.3.0`) and one dim line saying
what it reads (`reading SHOPCODE at 127.0.0.1:7891`). The art is the one home
shows (Home, below): from 140 by 40 or so the large mark over the six-row
TANDEM wordmark, at 80 by 24 a small mark beside the wordmark, in the logo's
green. It is drawn whole on the first frame. The first read ends it at once, so
it never holds the board back, and it waits for that read with no timer running. Any key skips it and does nothing else;
Ctrl-C still quits. On a screen smaller than 80 by 24 it is one line,
`○╱●  Tandem  0.3.0`, over the reading line. It is never shown for `--once`,
`--line` or without a terminal, and `--no-splash` or `TANDEM_PANE_SPLASH=0`
turns it off. With `NO_COLOR` it shows without colour. When the pane starts at
home instead, home is the intro and there is no splash.

Colour depth comes from the environment: truecolor when `COLORTERM` is
`truecolor` or `24bit`, 256 colours when `TERM` contains `256color`, else the 16
basic colours. `NO_COLOR` (or `TERM=dumb`) turns colour off; the frames and
the row cursor `›` stay, and the focused section no longer shows (its accent
border was its only mark). The palette is the landing page's: a grey ramp for
frames and quiet text, one amber accent for the focus, the row cursor and the
things that wait on the owner, and one colour per ticket state. At every depth a frame stays grey and the
accent amber. The pane never paints the screen's background; the only
background it draws is behind the keys in the footer.

On the two-column screen the same order holds inside the left column and across
the bottom: the card first, then Rules gives way to its heading, then
Recent loses rows, and the Board gives way to its heading before Recent does.

When the screen is too short for everything and a question card is on it, the
card comes first: Board, Working (the Fleet), Recent and Rules shrink to their heading line
with counts (while Waiting has the focus; Rules goes first when even
that is a line too many), then the card leaves out blocks, in this
order: RULES NEAR THIS, ALREADY IN THIS REPO, the reason down to its
first sentence, the reason, the blank lines between blocks, the navigation
line. The heading, NEW and the choices always stay.

Without a card on screen, Rules gives way to its heading line before
Recent loses rows, then the Board gives way to its heading line, then the
Fleet's cards lose lines and then cards, and then the Fleet is its heading
line too. Rows Recent has nothing for go to the Fleet's cards.

The board is read through the same computation as the `board_status` tool.
One board read is three requests: the task list, the epic rollup and the
epic list. The live screen adds a fourth for the Fleet, the agent roster
(`GET /api/canvas/agents`); `--once` and `--line` do not read it. The task list
is every task (`GET /api/canvas/actions?type=task`), split in the pane the way
the server's `assignee` filter splits it: the agent tickets (assignee `agent`, or
none) go to the same computation as `board_status`, which sees exactly the list
it would have asked for, and your own todos (assignee `human`) are kept apart,
so they cost no request of their own. Every ticket on the board, grouped under
its epic, and the proposed tickets you can approve come from that same list, so
a board with many tickets costs no more to read than a small one. A single ticket's body,
progress and review are read only when one is opened on the Board, one request
each, and read again while it stays open each time the server writes that
ticket (once the changes have been still for 300 ms). The board says when:
every row carries the time its ticket was last written, and a board read that
says the same of the open ticket asks nothing more. So a finished ticket left
open costs no request however long the pane runs, a ticket the board no longer
has is not asked for, and a read the server refused (401: the canvas token ran
out; 403; 404) is not repeated. A read that failed because the server was down
is tried again on the next board read. Opening an epic reads its epic and each
of its tickets, one request each, all at once, and only for that one epic; it
is read again while it stays open when the board shows its epic or one of its
tickets was written, not on every board read. An agent's session (`w` on a Fleet
card) is read only while it is open: one request every 1.5 seconds, none once
it is closed, and nothing added to a board read (Watching an agent, below).
The board's documents (`d`) are read only while they are open: the list of
tabs once when it opens, a tab's notes once when it opens and once more after
each board read while it stays open (300 ms after the board goes quiet), and
nothing added to a board read (Documents, below).
The app chart (`c`) is read only while it is open: the `App chart` tab once
when it opens (one request, the scoped notes endpoint) and once more after each
board read while it stays open (300 ms after the board goes quiet). The
tickets on it cost nothing more: the board read's task list already holds
every body and result, and a row keeps them when either says "statechart"
(The app chart, below). An epic whose tickets carry a chart reads the tab once
more when it opens, for HOW IT WILL BEHAVE.
Behaviour reads at most two things: the `App chart` tab (one request) when a
ticket of the epic the main view shows, or of the epic the side column and the
strip draw, carries a chart; and the epic shown itself (one request, no
ticket) when the epic's own body carries one. Each is read once, the tab again
when another epic is shown or a charted ticket of either epic changes state,
the epic again when another epic is shown or a charted ticket of it changes
state. The tab is the board's, so both machines are counted on it whichever
epic the main view picks, and it stays on screen across epics until the next
answer. The tickets' charts are already in the board read. A board with no
charted epic adds no request.
The board list (`b`) is read once when it opens, with the ticket counts of up
to 8 boards used from a folder, two requests each, and nothing while it is
closed (Switching boards, below).
When the live screen first has a board on screen (at start, after a switch),
it reads that board's approval policy once, `GET /api/canvases/<code>` with no
credential, for the offer under Waiting. It is not read again on a board
read; the settings (`s`) and a change made from the pane update it.
The questions, rule fires and rules are local files (see
[DECISIONS.md](DECISIONS.md)), so they show even with the server down and even
with no canvas.

## Live updates

The pane changes the moment something happens. There is no reload key.

| What | How it follows it |
|---|---|
| The local files (rules, questions, rule fires) | The folder that holds them is watched (`fs.watch`), since they are replaced by rename. A change is read 100 ms after the first event, so a landing that writes the questions file and the fires file a few milliseconds apart is one read and rings once. A safety read runs every 15 seconds. If the folder does not exist yet (it appears with the first rule or question) or watching fails, they are read every `--interval` seconds, and each time the pane tries to watch again. |
| A board made for this folder (`folders.json`) | The gateway rewrites the file on every connect and create, in the same data folder, so the same watch sees it (and the 15-second safety read, when `TANDEM_DECISIONS` puts the decision files elsewhere). A rewrite is read 100 ms after its event, and only when the file changed on disk; a rewrite that adds no board for this folder reads nothing else and redraws nothing. A new board for this folder (below) switches a pane with no board to it, or adds a footer note on a pane that has one. |
| The board, socket up (`live`) | The pane opens the server's websocket the way the web board does, `ws://<server>/ws?code=<CODE>`, and only listens: it sends nothing. A `state` push (every change to the canvas sends one) or a lifecycle `activity` fact (claimed, completed, approved and so on) reads the board 100 ms later. A lifecycle fact also goes on its agent's Fleet card at once, before that read, and marks its ticket's row on the Board (below); the read then finds it and does not add it twice. The bare `activity` read pulse is ignored, since the pane's own reads cause it. A safety read runs every 15 seconds. |
| The board, socket down (`polling`) | Read every 2 seconds, and the socket is retried after 1 second, then 2, 4 and so on up to 30, with some jitter. It is retried at once when the server comes back from offline. On open the board is read once, through the gateway, which renews its canvas token when it must. |
| The board, no `WebSocket` in the runtime (Node before 22) | Read every `--interval` seconds (`polling`). |

A local change never reads the board, and a board message never reads the
local files. Relative times (`2m ago`, `asked 4m ago`) advance by themselves:
the screen redraws every 10 seconds, and writes nothing when the frame did not
change. When you answer a card, the questions the answer closed leave the
screen in the same frame as the footer line, before any read; a refused or
failed line stays. The watcher's report of your own answer does not ring.

The websocket is the one the web board uses. Connecting announces nothing:
the server adds the pane to the canvas's list of sockets and sends the
current state to it alone, so the pane does not show as a viewer, a cursor or a
user on the web board.

Which canvas, at start:

1. `--code` if given;
2. else the nearest `.mcp.json` at or above the folder you run it in that has
   `mcpServers.tandem.env.TANDEM_CANVAS_CODE` (the entry `tdmcli init`
   writes);
3. else this folder's boards (Which boards are this folder's, below). One
   board: it opens, and the header says `this folder`. Several, or none: the
   pane opens at home (Home, below), which lists them, this folder's own first,
   or with none says so.

### Which boards are this folder's

A board is a folder's when it was used from that folder: an agent connected to
it or created it there (the gateway records each one), or you opened it in the
pane there. Each use is an entry in `folders.json` in the Tandem data dir
(folder, code, name, when it was last used). A worktree, or a folder inside a
repo, counts as the repo's main checkout. There is nothing to set up.

A folder also has the boards of the folders above it, up to and including its
workspace: the nearest folder that holds git repos, such as `~/northstar`
holding `VRTeleop` and `LARP`. Nearest first: the folder's own boards, then
each folder's above it. So a pane in `~/northstar/VRTeleop`, or in a git
worktree of it under `~/northstar/worktrees/`, has the boards agents used from
`~/northstar` as well as its own. It never climbs past the workspace, and never
to the home folder from below: a board used from `~` or from another project
is not this folder's. With no workspace above, a folder has only its own.

A board picked from home or the list shows `picked` in the header. When this
folder's one board is no longer on the server, the pane opens at home and the
line over its bottom line says why. When the server does not answer, that
board opens anyway and reads as offline until the server is back. When the
list cannot be read (the server is down or not in local mode), several boards
open the first of them, as `--once` does, and none opens home with `offline` (or `not
local`) on its bottom line.

While the pane runs, a new board for this folder that it has not seen (an
agent beside it ran `canvas_create`, or connected to a board for the first
time, from this folder or from a folder above it up to its workspace, such as
the `~/northstar` an agent was launched from while the pane is in
`~/northstar/VRTeleop`) is followed only by a pane with no board: one at home as it
started, or on the no-board screen. It switches to the new board the way a
pick from the list does (home closes), and the header says `this folder`. A pane on a
board (`--code`, `.mcp.json`, this folder's board, or one picked) is never
moved: the footer says `New board for this folder: <name> (<CODE>). b opens
it.` Nothing is written either way. A board you open yourself is not news.

`--once` and `--line` never open the list: several boards give the first of
them, this folder's own most recently used one, else that of the nearest folder
above it (`--once` says so under the header), none gives the screen
with no board. The server is `API_URL` if set, else the `.mcp.json` entry's
`API_URL`, else `http://127.0.0.1:7891`. `b` switches the pane to another
board on the same server for the rest of the run (Switching boards, below).

## Opening it

| How | What happens |
|---|---|
| By hand | Run `tdmcli pane` (or `tdm`) in any terminal. Without a terminal it prints one snapshot instead. |
| For a folder | `tdm PATH`: `tdm .`, `tdm ..`, `tdm ~/code/shop`, `tdm ./apps/web`. The pane runs as if started in that folder: its boards, its `.mcp.json`, its repo for the checks, the folder on home's bottom line. It is `tdmcli pane --dir PATH`. A word that is both a subcommand and a folder's name (`tdm rules`) is the subcommand; `tdm ./rules` is the folder. A path that does not exist or is not a folder prints one line saying so and exits 1, before any screen opens. |
| `--open` in tmux | Splits the agent's tmux pane: the pane goes on the right, 38% wide, started in the same folder, and the focus stays on the agent. If this tmux window already has a pane that `--open` started, it does nothing. Needs tmux 3.1 or later. |
| `--open` in Ghostty | On macOS, outside tmux, with `TERM_PROGRAM=ghostty`: splits the terminal the session runs in to the right through Ghostty's AppleScript, titles the split `tandem pane`, and gives the focus back. The session's terminal is found by its tty (asked of `ps`, for this process and then its parents), never by which tab is in front, so the pane lands beside the session that asked even while you look at another tab. If the session's tab already has a split with that title, it does nothing. If no tty or no terminal on it is found, nothing is split and the line says so. |
| `/tdm` in Claude Code | The skill `init --pane` writes (below): opens the pane beside that session again, for a pane you closed with `q`. |
| `--open` in Zellij, WezTerm, kitty or iTerm2 | Splits it to the right and gives the focus back (Opening by itself, below, has each command). |
| `--open` anywhere else | Prints the command to run, on stderr. |
| When an agent connects | The agent's MCP server opens it beside the agent's session (Opening by itself, below). |
| From the agent's session start | `tdmcli init --pane` (below) adds a hook that runs `pane --open`. |
| `tdmcli up`, `open`, `setup` | Open it beside the terminal they run in, instead of the browser. `--web` opens the browser. |

A multiplexer wins over the terminal it runs in: tmux first (tmux inside
Ghostty splits the tmux window), then Zellij, then the terminal. `--open`
prints nothing when it worked, one line on stderr when it did not, and exits 0
either way. Every command it runs has a short timeout (1 second in all for
tmux, 1.5 for the others).

## Opening by itself beside the agent

When an agent session started in a terminal connects to a board
(`canvas_connect` or `canvas_create`), the MCP server it started opens the pane
on that board beside the session, in the folder the session runs in: the same
as `tdm --code CODE --open` typed there. It is on by default.

It opens only when all of these hold:

- It is the stdio MCP server an agent CLI started. The hosted HTTP server never
  opens one.
- The connect is not a worker's (one carrying `parentAgentId`). Workers share
  the planner's server; the session's own first connect opens it.
- `TANDEM_PANE_AUTO` is not `0`, `false`, `off` or `no`, and `CI` is not set.
- It is the first connect of this MCP server process. After that it never
  opens again, so a pane you closed with `q` stays closed until the next
  session. Type `/tdm` in the session (after `init --pane`), or run `tdm` in
  a split, to bring it back.
- No pane is beside this session already: in its own tab (Ghostty), window
  (tmux) or split. A pane in another tab does not count, even one for the
  same folder, so two sessions in one folder, each in its own tab, get a pane
  each. A pane already beside the session is left alone, whatever board it
  is on. How it is found is below (Which pane is beside a session).
- A terminal it can split is found from the session's environment (the table
  below). Over SSH only tmux and Zellij count.
- The session has a controlling terminal. An agent started by an editor or an
  app has none.

### Which pane is beside a session

A pane counts as beside a session only when it is in that session's own
terminal tab or window. It is found two ways:

- A pane an opener started (an agent's connect, `--open`, `up`, `open`,
  `setup`) is started with `--beside KEY`, where the key names the opener's
  terminal from its environment (`ghostty:<GHOSTTY_SURFACE_ID>`,
  `tmux:<TMUX_PANE>`, and the same for WezTerm, kitty, iTerm2 and Zellij). The
  pane writes it to its presence file as `beside`. A session looks for a live
  pane whose `beside` is its own terminal's key. `--beside` is not in
  `--help`: nobody types it.
- In tmux and Ghostty the terminal is also asked what is in the agent's
  window or tab: a pane an earlier open started (tmux: its command carries a
  marker; Ghostty: the split is titled `tandem pane`), or a terminal that a
  live pane runs on (tmux: its pane id; Ghostty: its tty). So a pane you
  started by hand with `tdm` in a split of that tab counts too.

The rule used to be "a live pane for this folder, in any terminal". With
several sessions in one folder, each in its own tab, only the first got a
pane, and the others were told a pane was already beside them when it was in
another tab.

The open never fails, delays or changes the connect beyond two fields. The
answer gets `pane`: `{ opened: true, terminal }`, `{ opened: false, already:
true }`, or `{ opened: false, reason }`. Its `_surface_url_now` then tells the
agent to say in one line that the board is in the pane beside the session,
with the web `url` as the alternative; or, when it did not open, to give the
`url` as before and mention `tdm`. The `url` field is always there. The
terminal's command is not waited for: when it is still running as the answer
goes back (Ghostty and iTerm2 take a few hundred milliseconds), the answer
says `opened: true`, and a failure after that is one line on the MCP server's
log.

While a pane is showing for the folder, the ask an agent relays after
proposing (`tellHuman`) names the pane first: "waiting for YOUR approval in the
Tandem pane beside this session (A on it under Waiting, then y) or on
the board: URL".

| Terminal | Detected by | Command | Checked against |
|---|---|---|---|
| tmux | `TMUX` | `tmux split-window -h -d -l 38% -t $TMUX_PANE -c DIR ...` (`-d` keeps the focus) | tmux, here |
| Zellij | `ZELLIJ` | `zellij run --direction right --cwd DIR --name "tandem pane" --close-on-exit --near-current-pane --no-focus -- ...`; a Zellij without `--no-focus` gets the same without the last two flags, then `zellij action move-focus left` | its documentation only: untested |
| WezTerm | `WEZTERM_PANE` | `wezterm cli split-pane --right --percent 38 --pane-id $WEZTERM_PANE --cwd DIR -- ...`, then `wezterm cli activate-pane --pane-id $WEZTERM_PANE` | its documentation only: untested |
| kitty | `KITTY_WINDOW_ID` and `KITTY_LISTEN_ON` | `kitty @ --to $KITTY_LISTEN_ON launch --type=window --location=vsplit --keep-focus --bias=38 --match window_id:N --next-to id:N --cwd DIR --title "tandem pane" ...` | `kitty @ launch --help` of kitty 0.49.1; never run |
| iTerm2 | `TERM_PROGRAM=iTerm.app`, macOS | AppleScript: split the session named by `ITERM_SESSION_ID` vertically, type the command, select the agent's session again | its AppleScript documentation only: untested |
| Ghostty | `TERM_PROGRAM=ghostty`, macOS | AppleScript, as `--open` above: the terminal whose `tty` is the session's is split, then `focus agentTerm`, then focus goes back to the terminal that was in front when that was another one | Ghostty 1.4.0, run on 2026-12-02 with the session's tab in front; with another tab in front it has not been watched |
| VS Code, Cursor | `TERM_PROGRAM=vscode` | none: a program in their terminal cannot split it. The reason says so. | |
| Apple Terminal | `TERM_PROGRAM=Apple_Terminal` | none: it has no splits, and a new window is worse than the URL | |

kitty needs remote control: `allow_remote_control yes` and `listen_on
unix:/tmp/kitty` in `kitty.conf`. Without `KITTY_LISTEN_ON` it is not tried
(talking to kitty over the agent's own terminal would cross the agent's
screen), and the reason says how to turn it on. `--location=vsplit` places the
pane beside the agent only in kitty's splits layout.

A live pane announces itself in the Tandem data dir, so other sessions can see
it: `panes/<key>-<pid>.json`, written when its screen starts and removed when
it exits. `<key>` is the first 12 hex digits of the SHA-1 of the folder (the
repo's main checkout, else the folder), the same folder `folders.json` uses.
The file holds `pid`, `folder`, `cwd`, `code` (the board it started on, or
null), `terminal` (`kind` and the terminal's own id, such as the tmux pane) and
`startedAt`. A file whose pid is gone is stale: it is ignored and removed.
While a session is opening a pane it holds `panes/<key>-opening.json` for up to
15 seconds, until the pane's own file replaces it.

`tdmcli up`, `open [CODE]` and `setup` open the pane the same way when run
from a terminal it can split, print `Pane    opened beside this terminal` with
how to get the web page, and keep the rest of their output. With `--web`, with
`TANDEM_PANE_AUTO=0`, or where no pane can be opened, they open the browser as
before. `up` and `setup` open the pane with no board, so it starts on this
folder's board or on home.

`init --pane`'s session-start hook still works alongside: the pane it opens
announces itself, so the connect that follows opens no second one.

| Flag | What it does |
|---|---|
| `--code CODE` | The canvas code. Default: the one in the nearest `.mcp.json`, else this folder's board (Live updates, Which canvas). |
| `--dir PATH` | The folder to run for, as if started there (`tdm PATH`). `--once`, `--line` and `--open` take it too. |
| `--interval SECONDS` | The fallback timer: how often to read what cannot be followed live (the board with no `WebSocket` in the runtime, the local files when their folder cannot be watched). Default 2, at least 0.5. |
| `--once` | Print one plain snapshot and exit. Works without a terminal. It has every block of the card but no key hints, since no key works there. |
| `--line` | Print one summary line and exit, for a status bar. |
| `--quiet` | No bell and no desktop notification. New things are still marked. |
| `--no-splash` | No splash before the board (The screen, above). Home still shows when there is no single board to open: it is a screen, not an animation. `TANDEM_PANE_SPLASH=0` does the same. |
| `--open` | Open the pane beside this terminal, then exit. `--code`, `--quiet` and `--interval` carry over. Not with `--once` or `--line`. |

`--line` prints something like `2 waiting on you · 3 working · 1 stalled`, or
`board offline`. Parts that are zero are left out, so it prints an empty line
when nothing needs you.

## Keys

The pane starts in browse mode. Ctrl-C quits from any mode.

Moving works the same way in every list and every scrolling view: the main
screen's sections, the Board, a ticket in full, an epic, the board list,
home's menu, the documents and an open one, the settings, the app chart, the
repos, an agent's session and Rules.

| Key | Moves |
|---|---|
| `j` / `k`, down / up | A row, or a line. |
| `gg`, Home | To the first row, or the top. |
| `G`, End | To the last row, or the end. |
| Ctrl-d / Ctrl-u | Half the rows the screen shows, down or up. |
| Ctrl-f / Ctrl-b, PageDown / PageUp | A page, down or up. |

`gg` is two `g` within 600 ms; one `g` does nothing else, except in an open
document and the settings, where one `g` goes to the top as before. On the main
screen the half-page and page keys move the selection as far as the edge of
the focused section, and the next press goes on into the next section, as down
does. A ticket open in full scrolls; an epic moves through its landmarks and
tickets. In an agent's session the top is the oldest line and `G` follows the
newest. Ctrl-d never quits. In a prompt (a reason, a name, a filter) none of
these move: letters type, and the control and page keys do nothing.

Browse:

| Key | What it does |
|---|---|
| down / up, `j` / `k` | Move over the rows of the focused section. In Waiting these are the epic and ticket rows under the card. On the Board, the epic headings and ticket rows. In the Fleet, its cards: the planner's, then the others as the grid reads. Past a section's last row, or in a section with no rows, down moves the focus to the next section in tab order, on its first row; up past the first row moves to the previous section, on its last row. At the first section's top and the last section's bottom they stop: no wrap. A section shrunk to its heading takes the focus and opens, as it does with tab. They never leave a ticket open in full on the Board (they scroll it a line), an epic (they move through it: its landmarks, then its tickets; a block taller than the view, the epic's top included, is scrolled through a line at a time before they move on; while the top scrolls its EPIC heading stays the first line), or a card with a picked line (they move over the rows under it). On the two-column screen the order is still the tab order. |
| tab / shift-tab | Next / previous section: Waiting, Board, Behaviour (while a machine is drawn there; Behaviour, below), Working (the Fleet on the live screen), Recent, Rules, and round again. The Board keeps its selected row (and an open ticket) while the focus is elsewhere, and the Fleet its selected card. Arrowing into the Board lands on its first or last row instead, unless a ticket or an epic is open there. |
| `1` to `6` | Jump to a section, by the number its heading shows: `1` Waiting, `2` Board, `3` Behaviour, `4` Fleet, `5` Recent, `6` Rules. The focus lands as tab would land it. `3` does nothing while Behaviour draws no machine; the others keep their numbers. The focused section's own number changes nothing. In an epic open in full, `1` to `n` are its blocks instead (An epic in full, below). On a card with several lines they pick a line (next row), and the policy list, a move's list, the rule form, home's board list and every view over the screen keep their own numbers. |
| left / right, `h` / `l` | Previous / next question card (wraps around). |
| `y` | Allow everything on the card, or the one picked line. |
| `n` | Deny everything on the card, or the one picked line. |
| `1` to `9` | On a card with several lines (Waiting focused, no epic open): pick that line, so `y`, `n` and Enter act on it alone. The same number again un-picks it. A number past the card's lines does nothing; it does not jump. While such a card is up no heading shows a number and the hint reads `tab section`. |
| Enter | Answer in the owner's own words (prompt mode). |
| `u` | Undo the last answer, the last proposed rule saved or dismissed, or the last suggested rule dismissed in this pane session, whichever came last. |
| `A` (capital) | Approve the selected epic or ticket under Waiting, or the open epic. One ticket is approved at once; an epic, which starts every ticket under it, after asking (approve mode). With tickets picked (space) under Waiting: all of them, after asking (batch mode). |
| `a` | Under Waiting, on a proposed rule: save it at once, with the verdict it shows, with no `y`; `u` puts it back. In Rules, on a suggested rule: save it at once, with no `y`. Elsewhere it does nothing. |
| `f` | Under Waiting, on a proposed ask or deny rule (its row or its full view): switch it to the other verdict at once, in the proposals file; `f` again switches it back. In Rules, on an ask or deny rule in force: the same, in the rules file. On an allow rule, a retired or suggested one, and elsewhere, it does nothing. |
| space | Under Waiting: pick the selected proposed ticket row, or un-pick it, so `A` and `X` act on every picked one. An epic row cannot be picked. Elsewhere it does nothing. |
| `X` (capital) | Reject a proposed epic or ticket, with your reason: the selected row under Waiting, the selected epic heading or ticket row on the Board (or the ticket open there in full), and in an epic its epic, or the epic's ticket open in full. It opens the prompt for the reason (prompt mode). For one ticket, Enter on the reason rejects it; for an epic it then asks (reject mode). With tickets picked under Waiting: all of them, with one reason (batch mode). On anything not proposed it does nothing. In Rules it does what `x` does. |
| `x` | In Rules: retire the selected rule at once, or bring back the selected retired one at once, with no `y`; `x` again on the same rule undoes either, and the footer says so. On a suggested rule: dismiss it in this repo at once; `u` puts it back. Under Waiting, on a proposed rule: dismiss it at once, with no `y`; `u` puts it back. Under Waiting with the offer of approve by exception on screen: hide the offer for this board for good. Elsewhere it does nothing. |
| `P` (capital) | Under Waiting with the offer of approve by exception on screen: change this board's policy to `auto`, after you type `auto` and Enter (prompt mode). In the settings: change the policy (below). Elsewhere it does nothing. |
| `M` (capital) | Move a ticket or an epic: the selected ticket row or epic heading on the Board (or the ticket open there in full), an open epic or its ticket open in full, the selected Working row, or the ticket the selected Fleet card holds. It lists the moves the server allows from its state (move mode, below). Under Waiting, in Recent and in Rules it does nothing. Lowercase `m` is another key (next row). |
| `m` | On the main view, from any section: the next machine of the epic Behaviour draws, back to the first after the last (Behaviour, below). With an epic open, or on a board with no charted epic, it does nothing. |
| `/` | In Rules or on the Board: filter the list (prompt mode). On the Board an open ticket closes first. Elsewhere it does nothing. |
| `p` | On the Board: open the selected epic heading's epic in full, or the selected ticket's epic, in any state (An epic in full, below). Under Waiting, on an epic row: that epic. Elsewhere it does nothing. |
| `b` | List the boards on this server, over the whole screen, from any section (Switching boards, below). |
| `d` | List the board's documents, over the whole screen, from any section (Documents, below). |
| `c` | Show the app chart, over the whole screen, from any section (The app chart, below). From an open epic, on the first machine its tickets change. |
| `s` | Show the board's settings, over the whole screen, from any section (Settings, below). |
| `H` (capital) | Open home over the whole screen, from any section (Home, below). Esc or `H` there comes back to everything as it was. Lowercase `h` still flips cards. |
| `R` (capital) | Right after a rejection, a batch rejection or a send-back with a reason, while its footer offers it: turn that reason into a rule (A rule from a correction, below). Elsewhere it does nothing. |
| `N` (capital) | On the Board: add a task, after its title, its body and a `y` or `h` (Adding a task, below). Elsewhere it does nothing. |
| `w` | In the Fleet: open the selected agent's Claude Code session in the Fleet's place (Watching an agent, below). On a launched process with no card, on the keeper line or a ticket the keeper gave up on, and elsewhere, it does nothing. |
| `o` | In the Fleet, on a launched process (a card that names one in its bottom border, or a process's own row): open the tail of its log in the Fleet's place (Launched processes, below). On the row of a ticket the keeper gave up on: the log of the last worker started for it, in the same view (The keeper, below). Elsewhere it does nothing. |
| `T` (capital) | In the Fleet, on a launched process that is still alive: stop it, after asking (stop mode). On the keeper line, while the keeper is alive: stop the keeper and nothing else, after asking (The keeper, below). On one that has ended, on a card with no process, and elsewhere, it does nothing. Lowercase `t` does nothing. |
| `i` | Show the selected row (or the card) in full. Again to hide it. In Rules, the selected rule is already in full under the list; `i` gives it its roomiest layout, the list shrinking to a few rows around it. On the Board: on a ticket, open it in full in place of the list; on a proposed epic's heading, open it in full; on any other epic heading, fold or unfold it; with a ticket open, back to the list. Under Waiting, on a proposed epic's row: open it in full; on a proposed rule's row: show it in full in Waiting's place (Proposed rules, below). In an epic: open the selected ticket in full; again, back to the epic. In the Fleet: open the ticket the selected card holds, in full on the Board (Esc there goes back to the Board's list); on a card that holds nothing, nothing. |
| Esc | Under Waiting, with tickets picked: drop every pick. Else un-pick the picked line and hide the details. When neither is showing, in Rules: clear the filter. So with `i` on and a filter kept, the first Esc closes `i` and the second brings every rule back. On the Board: close the open ticket, back on the same row; with none open, clear the filter. In an epic: close the ticket opened from it, back on the same ticket; then close the epic, back on the row it was opened from. |
| `q` | Quit. |

The answer keys (`y`, `n`, `Y`, `N`, Enter, `1` to `9`, and left / right or `h` / `l`) work
only while Waiting has the focus and a card is on screen. Arrowing away
from Waiting and back answers, picks and changes nothing. In any other
section they do nothing, nor while an epic is open in Waiting (it takes
the card's place), and a card drawn elsewhere shows no key letters and ends
`Tab here to answer it.`; `u` works in every section.

The browse hint at the bottom reads `↑↓ move · tab/1-6 section · i details ·
b boards · d docs · c chart · s settings · v repos · H home · q quit`, and
`tab section` while the number keys pick a card's lines. On a narrow screen it
drops `q quit` first, then `H home`, `v repos`, `m machine`, `s settings` and
`c chart`; the keys still work. At 80 columns it drops the last four. While
Behaviour draws an epic the hint has `m machine` before `b boards` (on the
Board, after `p epic`); a narrow screen drops it early, since the section's own
heading names the key. With a ticket selected that has a move, `M move` follows
`i details`; on a Fleet card, `w watch` comes before `b boards`. With a
launched process selected in the Fleet the hint has `o log` before `b boards`,
and `T stop` after it while the process is alive. On the keeper line it has
`T stop` while the keeper is alive, and on a ticket the keeper gave up on,
`o log` when there is a log. No other selection shows them. A narrow screen
then drops `d docs`, `b boards`, `w watch` and `tab/1-6 section` before
either.

Prompt (typing an answer, the filter for Rules or the Board, the reason to reject, a move's note or reason, a new task's title and body, a policy's name or a board's code typed to confirm, or a board's name):

| Key | What it does |
|---|---|
| Any printable key | Types it. 200 characters at most, 500 for a reason, a note or a new task's body, 100 for a board's name. The filter narrows the list as you type. |
| Backspace | Deletes the last character. |
| Enter | Submits. Empty text submits nothing, and the prompt stays open. For the filter: keeps it (an empty one is no filter). For a reason: asks before anything is sent (reject mode). For a note, which is optional, even empty: asks before anything is sent (move mode). For a new task's title: the prompt for its body. For its body, which is optional, even empty: asks before anything is sent (compose mode). |
| Esc | Cancels. Nothing is written. For the filter: clears it. |

Every confirm below is two lines at the bottom of the screen: the act, naming
only the parts not already on screen, then the keys, each with the verb of the
act, and the way out:

```text
Approve epic "Board export" and release its 3 proposed tickets
y approve · any key cancels
```

Forgetting a board and rejecting an epic take a third line, for the part left
alone. A rule's sentence is not said again in a confirm: it stays on the card
or under the list above. Pick lists (the policy list, a move's list, a repo
setting's list) and typed prompts are not confirms and keep their own lines.

Confirm (the typed answer did not say allow or refuse; `y allow · n refuse ·
esc cancels`):

| Key | What it does |
|---|---|
| `y` | Allow, with the typed sentence. |
| `n` | Refuse, with the typed sentence. |
| Esc | Cancels. Nothing is written. |
| Anything else | Nothing. |

Batch (after `A`, or `X`, a reason and Enter, with tickets picked):

| Key | What it does |
|---|---|
| `y` | Approves, or rejects with the reason, every picked ticket in one request. |
| Any other key | Cancels. Nothing is sent, and the picks stay. |

Compose (after `N`, a title and a body):

| Key | What it does |
|---|---|
| `y` | Adds it for agents. |
| `h` | Adds it as the owner's own todo. |
| Any other key | Cancels. Nothing is added. |

Approve (after `A` on an epic, or `y` or `Y` on a held-back ticket's card; `A` on one ticket asks nothing):

| Key | What it does |
|---|---|
| `y` | Approves. |
| Any other key | Cancels. Nothing is approved. |

Reject (after `X` on an epic, or `N` on a held-back ticket's card, then a reason and Enter; for one ticket Enter on the reason rejects it and nothing is asked):

| Key | What it does |
|---|---|
| `y` | Rejects, with the reason. |
| Any other key | Cancels. Nothing is rejected. |

Move (after `M`):

| Key | What it does |
|---|---|
| `1` to `9` | On the list: that move, sent at once with no note. After `n`: the prompt for its note or reason first, and Enter sends it. A move that asks first (Moving a ticket or an epic, below) goes to its question in place of being sent. |
| `n` | On the list: the next number takes a note first. `n` again: no note. |
| `y` | At the question of a move that asks first: moves it. On the list it cancels. |
| Any other key | Cancels. Nothing is moved. |

Watch (an agent's session open, after `w`). These are the only keys while it is open:

| Key | What it does |
|---|---|
| `k` / `j`, up / down | Scroll back a line, or forward. |
| `G` (capital), End | Jump to the newest line and follow it again. |
| Esc, `w` | Close it: back on the Fleet, on the same card. |
| `q` | Quit. |
| Anything else | Nothing. No answer, approve, reject or move key acts while it is open. |

Log (a launched process's log open, after `o`). These are the only keys while it is open:

| Key | What it does |
|---|---|
| `k` / `j`, up / down | Scroll back a line, or forward. The half-page, page and `gg` keys move it too. |
| `G` (capital), End | Jump to the newest line and follow it again. |
| `T` (capital) | Stop the process, after asking (stop mode), when it is still alive. The log stays open. |
| Esc, `o` | Close it: back on the Fleet, on the same card or row. |
| `q` | Quit. |
| Anything else | Nothing. No answer, approve, reject or move key acts while it is open. |

Stop (after `T`):

| Key | What it does |
|---|---|
| `y` | Stops the process named in the question. For the keeper: the keeper's own process only. |
| Any other key | Cancels. Nothing is stopped. |

Documents (after `d`). These are the only keys while they are open:

| Key | What it does |
|---|---|
| `j` / `k`, down / up | In the list: move over the tabs. In a tab: scroll a line; past the end, select the next note. |
| `/` | In the list: filter by name as you type (prompt mode: Enter keeps it, Esc clears it). |
| Enter | In the list: read the selected tab. |
| `g`, Home / `G` (capital), End | In a tab: to its top / to its end (the last note selected). |
| `e` | In a tab: edit the selected note in your own editor (Editing a note, below). |
| Esc | In a tab: back to the list, on the same tab. In the list: close it. |
| `d` | Close the documents, from the list or a tab. |
| `q` | Quit. |
| Anything else | Nothing. No answer, approve, reject or move key acts while they are open. |

Settings (after `s`). These are the only keys while they are open:

| Key | What it does |
|---|---|
| `j` / `k`, down / up | Scroll a line. The approval policy stays on screen; the rest scrolls under it. |
| `g`, Home / `G` (capital), End | To the top / to the end. |
| `P` (capital) | Change the approval policy, once it is read (policy mode, below). |
| Esc, `s` | Close them. Everything under them is as it was. |
| `q` | Quit. |
| Anything else | Nothing. No answer, approve, reject or move key acts while they are open. |

Policy (after `P` in the settings):

| Key | What it does |
|---|---|
| `1` to `4` | On the list: pick strict, epic, auto or peer. The one in force cancels. Strict and epic then ask for a `y`; auto and peer open the prompt for the policy's name. |
| `y` | Once strict or epic is picked: changes it. On the list it cancels. |
| Any other key | Cancels. Nothing is changed. |

Board (in the board list or on home, after `N` or `n` and a name, or after `F`; a rename asks nothing):

| Key | What it does |
|---|---|
| `y` | Makes the board on approve by exception (`auto`), then switches to it; forgets it for the folder. |
| `e` | Makes the board on plan (`epic`), then switches to it. Otherwise it cancels. |
| Any other key | Cancels. Nothing is sent, and the list stays open. |

To move to auto or peer you type the policy's name in the prompt and press
Enter (any case). Any other text sends nothing and the footer says what you
typed; Esc cancels.

Rule form (after `R` and the sentence; each step names its keys in the footer):

| Key | What it does |
|---|---|
| `1` to `9` | What to match: that candidate. A number past the list does nothing. |
| `l` | What to match: a typed line pattern, then the paths it is kept to, then a line it must catch (prompt mode, one after another). |
| `d` / `a` | Deny, or ask. |
| `h` / `e` | This repo only, or every repo. Outside a repo this step is skipped: every repo. |
| `y` | At the review: saves it. One that does not catch its example is not saved, and the footer says why. |
| Esc, any other key | Closes the form. Nothing is written. |

Retiring a rule, bringing one back, and taking or dismissing a suggested rule
open no mode: each is the one key in browse mode (`x`, `a`), carried out at
once behind the terminal check, with no confirm line.

## Home

Home is the pane's title screen. It is what the pane opens on when there is no
single board to open: no `--code`, no `.mcp.json` code, and none or several
boards for this folder (Which boards are this folder's, above). `H` brings it up from the board at any time,
and Esc (or `H`) goes back to everything as it was. On a terminal of 80 by 24:

```text
    ▄▄▀▀▀ ▄██▄    ████████╗  █████╗  ███╗   ██╗ ██████╗  ███████╗ ███╗   ███╗
  ▄▀      ▀██▀    ╚══██╔══╝ ██╔══██╗ ████╗  ██║ ██╔══██╗ ██╔════╝ ████╗ ████║
  █      ▄█▀ ▄       ██║    ███████║ ██╔██╗ ██║ ██║  ██║ █████╗   ██╔████╔██║
   ▀ ▄▄█▀▀    █      ██║    ██╔══██║ ██║╚██╗██║ ██║  ██║ ██╔══╝   ██║╚██╔╝██║
   ▄▀▀▄      ▄▀      ██║    ██║  ██║ ██║ ╚████║ ██████╔╝ ███████╗ ██║ ╚═╝ ██║
   ▀▄▄▀ ▄▄▄▀▀        ╚═╝    ╚═╝  ╚═╝ ╚═╝  ╚═══╝ ╚═════╝  ╚══════╝ ╚═╝     ╚═╝

                          Trust the code agents write.

                 ▸ Garden planner  GARD1234                   1
                   Kitchen remodel  KITC3456                  2

                   All boards                                 b
                   New board                                  n
                   Rules                                      r
                   Repos                                      v
                   Quit                                       q



           tdmcli 0.3.0  ·  127.0.0.1:7891  ● live  ·  ~/work/garden
                   ↑↓ move · enter open · esc close · q quit
```

- The art: from about 140 by 40 the large Tandem mark over the six-row TANDEM
  wordmark; at 80 columns a small mark beside it; narrower, the wordmark alone,
  then a three-row wordmark, then one line, `○╱●  Tandem  0.3.0`. The line
  saying what Tandem is goes before the menu does; the menu always shows. The
  wordmark is bright, shaded down the grey ramp from 256 colours up, its
  shadow dim grey; the mark is grey with the agent's bead in the accent.
- The menu: this folder's boards (`folders.json`), its own first, then those
  of the folders above it up to its workspace, each folder's most recently
  used first, 5 at most, numbered `1` to `5`, each with its code (the
  one on screen says `on screen`); then `b` all boards (the board list,
  Switching boards, below), `n` new board (the board list's `N`: its name,
  Enter, then `y` or `e`), `r` Rules (the pane with Rules focused, which
  works with no board), `v` the repos (Repos, below; over home, and it works
  with no board) and `q` quit. Documents and settings belong to a board, so
  they are not here.
- With no board for this folder, one dim line over the menu says so, naming
  the repo's main checkout (or the folder outside a repo), and the menu leads
  with `b` All boards and `n` New board. Opening one from there makes it this
  folder's:

```text
                  No board has been used from ~/code/shop yet.

                 ▸ All boards                                 b
                   New board                                  n

                   Rules                                      r
                   Repos                                      v
                   Quit                                       q
```

- When open decision questions wait, a line in the accent counts them, `3
  questions wait  ·  w shows them`, and `w` closes home onto Waiting.
- When the repo the pane runs in has rules suggested for it (Suggested rules,
  below), one dim line says how many: `3 suggested rules for this repo · r`.
- The bottom line: the version, the server, whether it answered (`live`,
  `offline`, or `not local` when it answered but is not in local mode) and the
  folder. With a board on screen it is that board's read; with none, the last
  read of the board list (at start, or `b`).
- Home is drawn whole on its first frame. It is never shown for `--once`,
  `--line` or without a terminal.
- It costs nothing idle: it redraws on a key, a resize, a change to this
  folder's boards, and a board read, and adds no timer of its own once it is
  shown. The Fleet's and the activity strip's frame timers do not run while
  it covers the screen.
- A board picked from home switches as Enter in the board list does, and is
  recorded for this folder the same way. Home stays until the switch is in, so
  a refusal shows on it. A new board for this folder (from it, or from a folder
  above it up to its workspace) while the pane started at home is followed:
  the pane switches to it (Live updates, above). Opened with `H` from a board, home lists
  it and the footer says so.

Home's keys are the only ones while it is open:

| Key | What it does |
|---|---|
| down / up, `j` / `k` | Move over the menu's rows. |
| Enter | Do what the selected row does. |
| `1` to `5` | Switch to that board; the board on screen just closes home. |
| `b` | The board list, over home. Esc there comes back to home. |
| `n` | A new board: its name (prompt mode), Enter, then `y` for auto (approve by exception) or `e` for plan (board mode). |
| `r` | Close home onto Rules. |
| `v` | The repos, over home. Esc there comes back to home. |
| `w` | Close home onto Waiting. |
| Esc, `H` | Close home. |
| `q` | Quit. |
| Anything else | Nothing. No answer, approve, reject or move key acts from home. |

## Switching boards

`b` lists the boards on the server the pane reads, over the whole screen above
the footer, from any section. It reads the list when it opens, showing
`reading the boards…` until the answer is in. The boards come in groups, each
under a heading rule with its count; a group with no board is left out:

1. `This folder`: the boards used from the folder the pane is in (its repo's
   main checkout inside a repo, and the board `.mcp.json` names), with the
   folder in the heading;
2. `Used from <folder>`: one group for each folder above it up to its
   workspace (Which boards are this folder's, above), nearest first, then one
   for each other folder boards were used from, the most recently used folder
   first. This comes from `folders.json`, with no request;
3. the boards used from no folder, by when anything on them last changed:
   `This week`, `This month`, `Older`. `Older` starts folded to its heading
   (`Older  9 boards`), unless the board on screen is in it or it is the only
   group.

Each board shows once, in the first group that has it, as two lines indented
from the left edge. The first is its name (`on screen` after the board on
screen) with its code against the right edge; the name takes the whole line
and is cut only when the screen is too narrow for it. The second, dim and
under the name, is its facts separated by ` · `:

1. for a board whose tickets are counted (used from a folder, below): a small
   bar of its tickets by state and `4/5 done`, then `2 waiting on you` (in the
   accent) and `1 working`, each only when not zero. While the counts are read
   a dotted bar stands in their place; `not read` where they could not be;
   `no tickets` for a board with none;
2. `changed 2h`: when anything on it last changed;
3. `used from ~/other`: another folder it is used from, besides the one its
   group lists (`+1` when there are more);
4. `made Nov 30`: when it was made (`made today`, or `made 3d ago` within a
   week; the year when it is not this one);
5. its approval policy in the pane's words: `approve by exception` (auto),
   `each epic needs approval` (epic, and a board with no policy set), `each
   ticket needs approval` (strict), `agents review` (peer).

All of it comes from the list the server already sends, except the counts.
When the line is too long for the screen it drops the policy first, then the
made date, then the folder; the counts and `changed` stay, and are cut at the
edge if they must be. The selected board has the mark `›` on its name line and
a bar `│` beside its facts, so its two lines read as one.

Each group heading has a blank row above and below it (a folded one, one line,
only above). On a screen of 30 rows or more a blank row also separates the
boards; under 30 rows the boards sit two lines each with nothing between, so a
24-row terminal still shows several. The list scrolls to keep the selected
board whole on screen, both lines; a heading only shows with its group's first
board under it; `↑ 3 more` and `↓ 22 more` count the boards out of view (those
in a folded group too), not rows. With no board open, the header names the
folder the pane is in (`Tandem  ~/northstar/VRTeleop  no board open`). At 80
by 24, in `~/northstar/VRTeleop`, with one board used from it, two used from
the workspace `~/northstar` and one from `~` (counts not shown):

```text
Tandem  ~/northstar/VRTeleop  no board open

  Boards  6 boards on this server

── This folder  ~/northstar/VRTeleop  1 board ──────────────────────────────────

  › VRTeleop latency                                                    VRTE0007
  │ changed 2h · made 1d ago · approve by exception

── Used from ~/northstar  2 boards ─────────────────────────────────────────────

    Teleop to LARP handoff                                              ROBO2026
    changed 12m · made 2d ago · each epic needs approval
    Gripper calibration                                                 GRIP0412
    changed 20h · made Nov 23 · approve by exception

── Used from ~  1 board ────────────────────────────────────────────────────────

    dotfiles                                                            DOTF0001
    changed 24m · made Oct 25 · approve by exception
  ↓ 2 more

  A board you open here is listed for this folder from then on. F forgets it.
j/k move · enter open · / filter · a this folder only · N new · esc back
```

The selection moves over the boards and the group headings as one list, and
starts on the board on screen (else the first board). Enter or `i` on a
heading folds the group or opens it. `/` filters every group by name, code or
folder as you type, leaves out the groups it empties and opens `Older`. When
this folder has boards, `a` shows only `This folder` and the `Used from`
groups of the folders above it, and `a` again every group. The last line says
what opening a board does and that `F` forgets one.

The server's list (`GET /api/me/canvases`) has each board's name, code and
times, and no counts. So the counts cost two requests per board: a canvas
handshake of its own (`POST /api/mcp/auth` with its code; the board on screen
is not touched) and its agent tickets (`GET
/api/canvas/actions?type=task&assignee=agent`). They are read only for the
boards used from a folder (This folder first, then the Used from groups), 8 at
most, all at once, once when the list is read; a dotted bar shows until each
answers, and `not read` where one could not be read (private, gone). A board
already counted is not read again while the list is open; a rename or a
delete reads the list again, and only a count that failed is read again. Nothing is read on a timer, and
nothing at all while the list is closed. At most 16 requests, then, besides
the list's own three.

On a narrow screen the hint drops `q quit`, then `D delete`, `R rename`,
`F forget` and `N new`; the keys still work.

The list is the one the web dashboard reads, and it is read the same way as
the owner, in local mode only. In this order:

1. `GET /api/config`. Anything but `local: true`, or a config that cannot be
   read, ends here with no other request;
2. `GET /`, the dashboard page, for the owner cookie the server hands to
   whoever loads a page;
3. `GET /api/me/canvases` with that cookie alone: no canvas token and no agent
   marker.

The cookie is held only for that one read. It is never stored, printed or
logged. Board names are shown with control characters taken out. Where the
server is not in local mode, or refuses the list, the view says so in one line
(`The server is not in local mode: boards are listed on the web page.`) and
offers nothing to pick. Opening the list needs no terminal check: it writes
nothing.

The list's keys are the only ones while it is open:

| Key | What it does |
|---|---|
| `j` / `k`, down / up | Move over the boards and the group headings, one at a time. |
| Ctrl-d / Ctrl-u, Ctrl-f / Ctrl-b, PageDown / PageUp | Half the boards the screen shows, or all of them, counting boards, not rows or headings. `gg` and `G` go to the first and last row. |
| `/` | Filter by name, code or folder as you type (prompt mode, as for the other filters: Enter keeps it, Esc clears it). |
| `a` | This folder's boards (with those of the folders above it) only, or every board. Only when it has some. |
| `i` | On a group heading: fold the group, or open it. On a board, nothing. |
| Enter | On a group heading: fold it or open it. On a board: switch to it, and record it for this folder; the list closes. It asks nothing. On the board already on screen: just close the list. |
| `F` (capital) | Forget the selected board for the folder it is listed under, after a `y` (board mode). Nothing on a board listed by age. |
| `N` (capital) | Make a board: its name (prompt mode, 100 characters), Enter, then `y` for auto (approve by exception) or `e` for plan (board mode). Only when the list was read. |
| `R` (capital) | Rename the selected board: the prompt holds its name, and Enter with a new one renames it. |
| `D` (capital) | Delete the selected board: the pane reads what it holds, then asks for its code typed out (Deleting a board, below). |
| Esc, `b` | Close the list. Everything under it is as it was. |
| `q` | Quit. |
| Anything else | Nothing. No answer, approve or reject key acts while the list is open. |

A switch connects to the board's code first, through the same canvas handshake
every board read starts with (`POST /api/mcp/auth` with `{"code": "..."}`). If
that fails (the board is gone, it is private, the server is down), the pane
stays on the board it was on and the footer says why. Once it is connected:

- everything tied to the old board goes: an open ticket, an open epic, the
  Board's selection, folds and filter, and an approval or rejection being asked
  about;
- the header shows the new board's name with `reading…`, and none of the old
  board's tickets, until the first read of the new board is in. A read of the
  old board still on its way when you switch is dropped;
- the websocket closes and opens again for the new board's code;
- the local half (questions, rules, rule fires) is not read again and does not
  change, and nothing rings: the new board's first read is a first read, so a
  claim already stalled there is not news.

The pane does not switch while an approval or rejection is on its way, and does
not approve or reject while a switch is. A switch writes nothing on the server
and does not touch `.mcp.json`. Once the new board is on screen it is recorded
for this folder in `folders.json` (Which boards are this folder's, above): the
same entry an agent's connect writes, with when it was used set to now; opening
it again only updates that. So the next time the pane starts here it opens that
board (the only one), or lists it at home first (several). `--code` and
`.mcp.json` still win.

### Forgetting a board for a folder

`F` in the board list asks about the selected board, naming the folder of the
group it is listed under (`This folder`, or a `Used from` group):

```text
Forget Teleop to LARP handoff (ROBO2026) for ~/northstar
tdm there stops listing it. The board itself is not touched.
y forget · any key cancels
```

`y` removes that folder's entry for that board in `folders.json`, and nothing
else: the board stays the board of any other folder it was used from, and
lists there. The footer says `Forgot Teleop to LARP handoff for ~/northstar.
The board itself is untouched.` Nothing is sent to the server, and no terminal
check is made: it is a local note, like hiding the offer of approve by
exception. A board listed by age (used from no folder) has nothing to forget:
`F` does nothing there. An agent that connects to the board from that folder
again makes it that folder's again.

A board opened from the pane is not followed as a new board for this folder
(Live updates, above): a pane with no board stays where it is.

### Making a board

`N` in the list (or `n` on home) asks for the new board's name. Enter says
the board to be made and asks which approval policy it starts on, auto first
(the policy a new board starts on):

```text
Create the board "Tax return 2027"
y create on auto · e create on plan · any key cancels
```

`y` makes it on auto (approve by exception), `e` on plan; any other key sends nothing
and the list stays as it was. The pane then switches to it, and `tdm` started
in this folder lists it. It is
sent as the owner, in this order: the terminal check (inside a Claude Code
session it refuses and sends nothing); a fresh `/api/config` that must say
`local: true`; `GET /`, the dashboard page, for the owner cookie; then `POST
/api/canvases` with `{"name": "..."}` and that cookie alone (no canvas token,
no agent marker), as the web's board launcher sends it. The cookie is what
makes the board yours. A refusal is the footer line and the list stays open.

A new board starts on `auto` (server v0.2.5 and later), the policy named in
the `POST`'s answer, so `y` makes only the `POST`. On `e` the pane then sets
the new board's policy to plan (`epic` on the wire) through the same steps as
`P` in the settings (Changing the approval policy, below): a fresh
`/api/config`, the policy read again, the board page for the cookie, then
`PATCH /api/canvases/<code>/approval-policy`. So the two writes are the `POST`
and then the `PATCH`. An older server that answers `epic` gets the `PATCH` on
`y` instead, and none on `e`. When the `PATCH` fails the board is kept and the
footer says so: `Created Tax return 2027 (TAXE2027). It is still on auto: its
policy was not changed to plan (the server said: ...). s then P changes it.`

Once the server answers with the new board's code, the pane switches to it the
way Enter on its row does, and then records it for this folder in
`folders.json`, as the gateway does for a board an agent makes with
`canvas_create`. So the next start opens it as this folder's board (with
others for this folder too, in this folder's list). Opening, forgetting,
making and deleting (below) are the only things the board list writes to disk.

### Renaming a board

`R` opens the prompt holding the selected board's name. Enter with a new one
renames it; there is no `y` after it, and `R` again puts the old name back.
Esc sends nothing, and so does the same name. It is sent as the owner: the
terminal check, a fresh `/api/config` that must say `local: true`, the board
page for the owner cookie, then `PATCH /api/canvases/<code>/name` with
`{"name": "..."}` and the cookie alone. The list is read again, and the header
shows the new name with the next board read.

### Deleting a board

Deleting is permanent. The server deletes the board and every row that names
it: its tickets and epics with their progress, results and history, its
documents and their notes, roadmap items, registered agents, access grants and
notifications, webhooks and their deliveries. Nothing of it is kept on the
server. What lives outside the server is not touched: git commits and
branches, files, Claude Code transcripts, and a `.mcp.json` that names the
code (a start there then finds the board gone and says so).

`D` first reads what the selected board holds, with a canvas token of its own
(`POST /api/mcp/auth` with its code; the board on screen is not touched): `GET
/api/canvas/actions?type=task`, `GET /api/canvas/actions?type=epic` and `GET
/api/canvas/documents` (folders are not counted). While any ticket on it is
executing it refuses and says who holds what:

```text
Not deleted: 1 ticket on it is being worked (TDM-12 held by agent-a): release it
with M on the Board, or let it finish.
```

Otherwise it says what goes, with the counts just read, and asks for the
board's code typed out:

```text
Delete "Shop" (SHOPCODE) and everything on it? This cannot be undone. The server
deletes the board with its 12 tickets, 3 epics and 4 documents, and with them
every note, progress line, result, registered agent and webhook on it: nothing
of it is kept. Git commits and files are not touched.
Type SHOPCODE to delete it: SHOP█  enter answers · esc cancels
```

The code (any case) and Enter sends it; anything else sends nothing and the
footer quotes the typed text; Esc cancels. Sending takes the owner's steps: the
terminal check (inside a Claude Code session `D` says it is off here and reads
nothing); a fresh `/api/config` that must say `local: true`; what the board
holds read again, and anything executing now refuses as above; the board page
for the owner cookie; then `DELETE /api/canvases/<code>` with the cookie alone.

After a delete the board's entries in `folders.json` are removed, for every
folder, so the next start, `--once` and `--line` do not open a board that is
gone. The list is read again. When the deleted board was the one on screen,
everything tied to it goes (as for a switch), the list stays open with no board
on screen, and nothing is read for the deleted board: the socket closes and no
board read is made until you pick one. The footer says what was deleted:

```text
Deleted Shop (SHOPCODE) with its 12 tickets, 3 epics and 4 documents. No board
is on screen: Enter on one opens it, N makes one.
```

## Documents

`d` lists the board's document tabs (the Thesis, specs, notes agents wrote with
`doc_write`) over the whole screen above the footer, from any section. Each tab
is two lines: its name and type, then the folder it is in and when it last
changed. Folders are not listed as tabs. `/` filters by name.

```text
 Tandem  Shop · SHOPCODE              ● live  2 waiting · 1 working · 1 stalled

  Documents  5 tabs on this board
  Thesis                                                                   notes
    changed 1d ago
› Strategy                                                                 notes
    in Planning · changed 3h ago
  Roadmap                                                                roadmap
    changed 30m ago
j/k move · enter read · / filter · esc back · q quit
```

Enter reads that tab: its notes in the order the board shows them, each under a
dim line saying which note it is, who wrote it and when it last changed. The
heading says where the view is (`line 13 of 38`, or `34 lines` when it all
fits).

```text
  Thesis  notes · 2 notes · line 1 of 38
  ── note 1 of 2 · agent:strategy-writer · changed 1d ago ──────────────────────
  Thesis

  Tandem is a shared task board that humans and AI agents co-edit in real time.
  It is a locally run tool: one Go binary with the web bundle embedded.

  - Agents need a queue they can claim from, with a human gate in front of it,
    so nothing starts that the owner did not approve.
j/k scroll · g top · G end · esc list · q quit
```

The notes are markdown, laid out for a terminal rather than rendered: headings
bold (with `NO_COLOR` their `#` marks stay), list items with their marker and
the lines under them indented, quotes behind a bar, fenced code and tables kept
line for line (code broken at the screen's width, tables cut to it), a rule as a
dim line, and the rest wrapped, at most 100 columns wide. Inline marks
(`**bold**`, links) are left as written. A roadmap tab has no notes: its items
are on the web page, and the view says so.

What it reads, with the canvas token, as `doc_read` does: `GET
/api/canvas/documents` when the list opens, and `GET
/api/canvas/documents/<id>/notes` when a tab opens, which returns that tab's
notes and nothing from any other. While a tab is open it is read again after
each board read (a change on the board, an edit to a note included, or the
15-second safety read), 300 ms after the board goes quiet; a read that fails
keeps the last good one on screen. Nothing is read once it is closed, and the
board read does not change. A note's text is untrusted: escape sequences and
control characters are taken out before it reaches the terminal. It is held in
memory only while open.

### Editing a note

In a tab one note is selected: the one the top line of the view is in, its
line marked `›` in the accent. Past the end of the tab `j` selects the next
note, so a short last note can be chosen, and `G` selects the last one. `e`
opens the selected note's markdown in your own editor: `$VISUAL`, else
`$EDITOR`, else `vi`. It is run as git runs it (`/bin/sh -c '<editor> "$1"'`),
so an editor with its own arguments (`code --wait`) works.

The note is written to a temp file only you can read: a new folder in the
system temp dir (mode 700) with the file in it (mode 600), named after the tab
and the note (`thesis-note-2.md`). The pane then gives the terminal to the
editor: its own timers stop, it stops reading keys, raw mode is off and the
main screen is back. While the editor runs nothing is drawn or rung; the
board's feed keeps reading underneath, and a Ctrl-C there stops the editor,
not the pane. When the editor exits the pane takes the terminal back as it was
and draws the whole screen at its size now, so a resize while away is picked
up. This happens on every path: a clean exit, a non-zero exit, an editor that
is not there, one stopped by Ctrl-C.

What the pane does with what comes back:

| The editor | The pane |
|---|---|
| Exits 0, the text unchanged | Removes the temp file. `No change to note 2 of 3 in "Thesis": nothing sent.` |
| Exits 0, the text changed | Saves it (below). Closing the editor with the text changed is the decision: no `y` follows. |
| Exits non-zero, is not found (`set $VISUAL or $EDITOR`), or is stopped by a signal | Sends nothing. With the text unchanged the file goes; changed, it is kept and the footer names it. |

The newline an editor puts at the end of a file is not a change.

The note is checked against the server first: if it changed there since you
opened it, nothing is sent, and the footer says `Not saved: the note changed
on the server since you opened it, so it was not overwritten. Your text is
kept in <path>. The pane does not remove it; your system's temp cleanup does.`
To leave the editor without saving anything, quit it without writing the file.

Saving takes approve's steps, in this order: the terminal check (inside a
Claude Code session `e` says it is off here and opens no editor); a fresh
`/api/config` that must say `local: true`; the canvas token; one read of the
tab's notes (`GET /api/canvas/documents/<id>/notes`), and when the note is gone,
or its text is no longer the text you opened, nothing is sent: `Not saved: the
note changed on the server since you opened it, so it was not overwritten.`,
with the temp file's path; the board page for the owner cookie; then `PATCH
/api/canvas/notes/<id>` with `{"body": "..."}`, the canvas token and the
cookie, without the agent marker. A step that refuses makes no later request,
and every refusal names the temp file. The file is removed once the server
says it is saved, and only then; the tab is read again.

## The app chart

`c` shows the app chart over the whole screen above the footer, from any
section: the board's state machines (docs/STATECHART.md "The app chart"),
grouped in regions, with what the open and recently finished tickets do to
them. On the left the machines, each region a heading, each machine with how
many open tickets change it and a red `!` when two of them collide there. On
the right the selected machine drawn as boxes and arrows, and under it its
tickets. Under 110 columns, or when the diagram would only fit as a list beside
the machines, the list is one line above the diagram instead (`‹ checkout /
payment ›  2 of 4`), and the diagram gets the whole width.

```text
  App chart  4 machines · 5 open tickets · 1 collision
  ‹ auth / session ›  3 of 4 · 3 states built · 1 open ticket
     ╭────────────╮                 ╭────────╮                   ╭┄┄┄┄┄(4)┄╮
●─┬─▶│ signed out ├── sign in ───┬─▶│ active ├─┬┄ too many ┄┄┄┄┄▶┆ locked  ├┄┄┄╮
  │  ╰────────────╯   [password  │  ╰────────╯ │  attempts (4)   ╰┄┄┄┄┄┄┄┄┄╯   ┆
  │                   ok]        │             │                               ┆
  │                              │             │                 ╭─────────╮   ┆
  │                              │             ├─ idle 30 ──────▶│ expired ├─╮ ┆
  │                              │             │  minutes        ╰─────────╯ │ ┆
  │                              │             │                             │ ┆
  │                              ╰─────────────│─────────◀ sign in ──────────╯ ┆
  │                                            │           again               ┆
  ├────────────────◀ sign out ─────────────────╯                               ┆
  ╰┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄◀ unlock by ┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄╯
                                     email (4)

  Tickets
› (4) TDM-42  ● ready     Lock the account after too many attempts
      adds state  locked
      adds        locked -> signed out : unlock by email
      changes     active -> locked : too many attempts  (was -> signed out)
  solid built · ┄ dashed not built yet · × removed · (n) ticket
j/k ticket · enter open · h/l machine · tab diagram · esc close · q quit
```

From 110 columns the machines sit in a list on the left instead, each region a
heading:

```text
  Machines               checkout / payment  4 states built
  checkout                  ╭──────────╮
    flow           1   ●─┬┄▶│ idle     ├── charge ──── …
  › payment      ! 3     ┆  ╰──────────╯
  auth                   ┆
    session        1     ┆
    signup         ·
```

What is on it:

| What | How it shows |
|---|---|
| Built | Solid, in the plain colour: the machine as the `App chart` tab holds it. |
| Not built yet | Dashed (`┄`): what an open ticket adds or changes, until it is built. |
| Removed | Dim, with `×`: what an open ticket takes out. |
| A number | `(3)` on a state's box and after a transition's label: the ticket that adds, changes, renames or removes it, in that ticket's state colour. Every ticket on the chart has one number, by ticket order, the same on every machine. |
| Several tickets | One number: the selected ticket's when it is one of them, else the lowest, with `+` (`2+`). The legend lists every ticket in full. |
| A collision | Both numbers, `6·7`, in red, on the transition two open tickets disagree about, and a line at the top of the legend saying how. |
| A finished ticket | Shown for a day after it is done, its number on what it built, solid. The tab keeps who changed each transition, not each state: a state counts as the ticket's when every line in and out of it is one it added. |
| Built differently | A finished ticket whose result states a chart for this machine that is not the chart its body has (statechart.ts `builtVerdict`): `built differently` in amber on its legend line, and the heading counts them. Selected, it lists what was built and not in the ticket and what was in the ticket and not built, and `f` flips the diagram between what it built (the default; what only the build has in amber) and what the ticket says (what only the build added taken out, what only the ticket has drawn dashed in amber). |
| Built chart not stated | A finished ticket whose body has a chart and whose result states none: `built chart not stated` in amber, counted in the heading as `not stated`. The app chart was never updated for it, so its chart is drawn dashed, as not built. |
| The legend | One entry per numbered ticket: its number, ref, state, title and what it does to this machine. The selected one lists it item by item instead, each transition in full (a label the diagram cut reads whole here). `no open ticket changes this machine` when none does. |
| A list | A machine the diagram cannot draw (over 16 states or 32 transitions, or too wide even at the full width) is drawn as an indented list that keeps the marks: `┄` before what is not built yet, `×` before what is removed, the number after. |

Keys while it is open (no other key acts):

| Key | What it does |
|---|---|
| tab / shift-tab | Move the focus between the machines, the tickets and the diagram. The footer says which keys do what there. |
| `j` / `k`, down / up | On the machines: the next or previous machine. On the tickets: the next or previous ticket; its marks keep their colour and the other tickets' go dim. On the diagram: scroll it, when it is taller than the room it has. The movement keys (`gg`, `G`, Ctrl-d and the rest) do the same. |
| `h` / `l`, left / right | The previous or next machine, whatever has the focus. |
| Enter | On the machines: to the tickets. On a ticket: open it in full (j/k scroll, Esc comes back to the same ticket). |
| `f` | On a ticket that built differently: draw what the ticket says, or again what it built. |
| `M` (capital) | On a ticket in the legend, or open from it: its moves, as on the Board (Moving a ticket, below), so a ticket that built something else can be sent back with a reason without leaving the chart. |
| `o` | Write the whole app chart to one HTML file (`tdmcli chart --html`'s page) in the system temp dir and open it. The footer names the file. |
| `S` (capital) | On a board with no `App chart` tab: start one from the code that exists (below). |
| Esc, `c` | Close the chart: everything under it is as it was. |
| `q` | Quit. |

A board with no `App chart` tab says `No app chart yet. S files tasks that
chart what is already built.`, and still draws any machine an open ticket
changes.
What the tab's own notes get wrong is counted under the heading in yellow, with
the first two lines; `tdmcli chart --check` lists them all. A read that
fails says why and Esc still closes the view; a later read that fails keeps the
last good one on screen.

### Starting the app chart of an app that exists

A chart made only from new tickets starts empty. `S` on a board with no `App
chart` tab asks an agent to chart what is already built, one task per region:

1. Your editor ($VISUAL, $EDITOR, else vi) opens a list of regions, one per
   line, `name: folder`. In a repo it is filled in from the top-level units:
   each folder under `apps/` and `packages/` (a name two of them share gets
   its parent in front, `packages-shared`), else the top-level folders that are
   not docs, tests, build output or dependencies. Outside a repo it is empty.
   Lines starting with `#` are left out. Save and quit to go on; an empty list
   adds nothing.
2. The footer lists the tasks, `Chart what is built: <region>  (<folder>)`, and
   asks. `y` adds them; any other key adds nothing.
3. Each is added through the add-a-task path (Adding a task, below) as a task
   for agents, born approved: one request per region, one after the other,
   stopping at the first refusal. The footer names the refs.

Every task's body is the same brief (`APP_CHART_SEED_BRIEF` in appview.ts,
quoted in STATECHART.md), with the region and folder filled in: read the code,
write one machine per flow as built charts in the result, named
`<region> / <flow>`, in the chart format, within the limits, marking what could
not be determined. Its check is `tdmcli chart --check`. When such a task is
completed, the completion stores its charts as that region of the app chart,
with the task as where they came from.

## Settings

`s` shows the board's settings over the whole screen above the footer, from
any section: its approval policy in one sentence, the gate record, and how many
webhooks it has. The policy stays at the top; on a short screen the rest
scrolls under it.

```text
 Tandem  Shop · SHOPCODE              ● live  2 waiting · 1 working · 1 stalled

  Settings  Shop · SHOPCODE · line 1 of 24
  Approval policy  epic
  Approve an epic once; its tasks flow without per-task approval.

  Gate record  last 30 days
  23.5%: 4 of 17 decided tickets were rejected or rewritten before an agent
  built them.
  all time 18% · 6 rejected · 3 amended · 50 decided · 2 rejections undone · 1
  sent back after the work

  This is a diagnostic, not a target. The thesis behind the board puts the
  break-even near 10% ...

  How this is counted:
  - Denominator: tasks the gate has ruled on ...

  Webhooks  2 webhooks · 1 failed delivery
  A failed delivery is one the server gave up on after its retries. Webhooks
  are added and fixed on the web page.
j/k scroll · esc back · q quit
```

The gate record is the share of the proposed work that was rejected or
rewritten before an agent built it, over the last 30 days, then all time. It is
a diagnostic, not a target: the figure is plain text, with no colour and no
bar, and it is always printed with the server's caveat and its definition of
each count, word for word. A gate answer that comes without its caveat is not
shown. A failed delivery is one the server gave up on after its retries (its
`dead` state); at 50 the count says `50 or more`. Webhooks are added, changed
and retried on the web page.

What it costs: nothing until `s` is pressed, and nothing on a board read. When
the view opens it makes these reads, once, at the same time:

- `GET /api/canvases/<code>`, the board's meta, for its policy. The route takes
  no credential, and none is sent;
- `GET /api/canvas/gate?days=30` with the canvas token, as the board is read;
- the webhooks as the owner, in local mode only, twice over (once for each
  list): `GET /api/config` (it must say `local: true`), the board page for the
  owner cookie, then `GET /api/canvases/<code>/webhooks` or `GET
  /api/canvases/<code>/webhooks/deliveries?status=dead&limit=50` with that
  cookie alone. Those routes take the session cookie and nothing else.

That is eight requests in all. They are not made again while the view is open:
close it and press `s` to read them again. A read that fails says so on its
own line (`Could not read the webhooks: the server is not in local mode: ...`)
and the others still show. With no board on screen nothing is read and the
view says so. A private board answers the policy read with `canvas not found`.

### Changing the approval policy

`P` in the settings lists the four policies, numbered, one sentence each, the
one in force marked `now`. The policy in force stays on screen above. `auto`,
the policy a new board starts on, comes first, marked `default`; then `plan`,
plan mode, which is the `epic` policy by its name (the pane sends `epic`, which
the server stores either way); then `strict` and `peer`. The web's picker
offers them in the same order.

```text
Approval policy now: plan. Change it to:
1 auto (default): Agents start at once. A ticket waits only when it trips a
rule or names something new.
2 plan (now): Approve an epic once; its tasks flow without per-task approval.
3 strict: Every agent-proposed task waits for approval.
4 peer: Agent tasks wait for approval, and another agent can give it, not only
the owner.
```

The list's last line names its keys, `1-4 pick one`; a key off the list
cancels. Plan and strict then take a `y`, on the two-line confirm (the server
stores the policy and moves no ticket):

```text
Change the approval policy from plan to strict. No ticket on the board moves.
y change · any key cancels
```

Auto and peer take the policy's name typed out and Enter, because both let
work reach an agent before the owner has seen it. Over the prompt the pane says
the change for work proposed from now on:

| To | The consequence over the prompt |
|---|---|
| auto | From now on agents start at once: each ticket an agent proposes is born approved, unless the proposal check holds it back for tripping a rule or naming a new dependency, datastore or secret. Then the part it does not cover (Approve by exception, below). |
| peer | From now on tickets agents propose wait for approval, and a reviewer agent other than the proposer can give it: work can reach an agent before the owner has seen it. Epics and rejecting stay with the owner, and approving an epic no longer releases its tickets. |

```text
Change this board's approval policy from epic to auto?
From now on agents start at once: each ticket an agent proposes is born
approved, unless the proposal check holds it back for tripping a rule or naming
a new dependency, datastore or secret. Not covered: a ticket proposed through a
gateway without that check (an older gateway, or one with TANDEM_VCS=0) is not
held back, so work can reach an agent before the owner has seen it; the landing
gate still checks its diff. Tickets already on the board keep the state they are
in now.
Type auto to confirm: au█  enter answers · esc cancels
```

Sending takes the owner's steps, in this order: the terminal check (inside a
Claude Code session it refuses and sends nothing); a fresh `/api/config` that
must say `local: true`; the policy read again (`GET /api/canvases/<code>`), and
when it is no longer the one the view showed nothing is sent (`Not changed: the
policy is strict on the server now, not epic: nothing was sent.`); the board
page for the owner cookie; then `PATCH /api/canvases/<code>/approval-policy`
with `{"approvalPolicy": "auto"}` and the cookie alone: no canvas token (the
route takes the session cookie and nothing else) and no agent marker. A step
that refuses makes no later request. The footer gives the server's answer
(`Approval policy changed from epic to auto. Agents start at once. A ticket
waits only when it trips a rule or names something new.`) and the view reads its settings again. The peer policy's
cross-model setting is not sent, so the server leaves it as it was.

### Approve by exception

The server's `auto` policy births every agent ticket approved, and a ticket
proposed with `requiresApproval` still waits. An epic an agent proposes is born
approved there too, so an epic with nothing held back is never under Waiting; an epic that holds a ticket back (or that its proposer held as a whole)
is born proposed, and approving it releases what it holds. The gateway's proposal check
(DECISIONS.md, Proposal-time matching, unless `TANDEM_VCS=0`) sets that on a
ticket that trips one of your rules or names a new dependency, datastore or
service, or secret. Together: agents start at once, and a ticket waits for you
only when it trips something. The pane calls `auto` that.

What it does not cover: a ticket proposed through a gateway without the
proposal check (`TANDEM_VCS=0` where the agent runs) is not held back, so
work can reach an agent without you seeing it first. The landing gate still
checks its diff when it lands.

A board on `strict` or `epic` shows one offer at the bottom of Waiting:

```text
◆ Approve by exception: agents start at once, and a ticket waits only when
  it trips a rule or names something new.
  P switches to it, after auto is typed · x hides this
```

`P` asks as a move to `auto` from the settings does (the question, what
changes, what it does not cover) and takes `auto` typed out and Enter; the
steps are the same. `x` hides the offer for this board from now on: the pane
writes the board's code to `pane-offers.json` in the Tandem data dir
(`TANDEM_DATA_DIR`, else `~/.tandem`) and does not offer it for that board
again. The policy can still be changed with `s` then `P`. A board on `auto` or
`peer` shows no offer, nor does `--once`.

## Repos

`v` shows the workspace's repos over the whole screen, from any section, with
or without a board on screen, and from home. The workspace is the repo the
pane runs in, or the repos directly inside the folder it runs in or the
nearest folder above that holds repos (workspace.ts; `TANDEM_VCS_REPO`, when
set, is the one repo). On the left each repo, the branch checked out and one
word: `default` (no settings), `set`, or `off` (`land: off`), with a `!` and
a few words under the row when something is wrong. On the right the selected
repo: its warnings in full, its settings, and what Tandem has in it now. On a
screen under 110 columns the list is one line instead, `‹ VRTeleop ›  main ·
set · 4 of 4`, and j/k move it. At 120 columns:

```text
  Repos  ~/northstar · 4 repos

  LARP               v1.2  ! default     VRTeleop  ~/northstar/VRTeleop
    on v1.2, no base set                 ! main is 2 commits behind origin/main as of the last fetch, so new work starts
  northstar-console  main    default     from the older tip. Tandem never fetches or pulls.
  sim                main        off
› VRTeleop           main      ! set     Settings
    main behind origin/main                base          main
                                           worktrees     ~/northstar/worktrees
                                           name          title
                                           land          ticket
                                           check         none
                                           checkTimeout  300s                   default
                                           gate          on                     default
                                           adopt         ask                    default

                                         In this repo now  3 worktrees · 1 branch to push
                                         Ticket worktrees
                                           TDM-12  held by worker-3
                                             ~/northstar/worktrees/stream-the-wrist-camera
                                           TDM-14  held by opus-executor-2
                                             ~/northstar/worktrees/add-haptics-to-the-left-glove
                                           TDM-16  missing: its folder was removed
                                             ~/northstar/worktrees/pin-the-ik-solver

                                         Branches not merged into main
                                           tandem/fix-the-login-redirect  3 ahead · one ticket
                                             Log dropped frames per second
                                             Retry the headset handshake
                                             Fix the login redirect
                                             $ git -C ~/northstar/VRTeleop push -u origin \
                                               tandem/fix-the-login-redirect
j/k repo · enter settings · tab next · esc close · q quit
```

- Settings: `base`, `worktrees`, `name`, `land`, `check`, `checkTimeout`,
  `gate` and `adopt`, as `tdmcli repos show` lists them (VCS.md). A value at its
  default is dim and says `default`, and says what the default is here (`v1.2,
  the checked-out branch`, `~/northstar/LARP-tandem`); a value that is set is
  plain. With the focus on the settings, the selected row says what its value
  does, in plain words (`land: ticket`: each ticket becomes its own branch off
  main, one commit, for its own PR).
- In this repo now: the ticket worktrees Tandem has open (the ticket, its
  folder, who holds the ticket when the board on screen says so; one whose
  folder is gone says `missing`, and nothing offers to clean it up), then
  Tandem's branches not merged into the base (epic branches and `land: ticket`
  branches): how many commits ahead and behind, one line per commit (each a
  ticket's title, 8 at most), and the command that pushes it, shown and never
  run. Tandem does not push. When this part is taller than the screen it
  scrolls under the settings (tab to it, then j/k).
- `TANDEM_VCS=0` in the pane's environment: one line at the top says `Git
  handling is off here: TANDEM_VCS=0. Settings are kept and take effect when
  it is on.` The settings still show and can still be changed.
- A folder with no repo says so, and that `tdm <path>` opens another folder.

The warnings, each one line under the repo's row and in full above its
settings (nothing is fetched: what git already knows):

| Under the row | In full |
|---|---|
| `on v1.2, no base set` | `Checked out: v1.2. Work will build on v1.2 unless you set the line this repo develops on.` Shown when no `base` is set and the branch checked out is not the repo's usual line: what `origin/HEAD` points at, else `main`, else `master`. A detached HEAD says `a detached HEAD`. |
| `release-0.3.x behind origin/release-0.3.x` | `release-0.3.x is 3 commits behind origin/release-0.3.x as of the last fetch, so new work starts from the older tip. Tandem never fetches or pulls.` |
| `base x is missing` | `The base branch x does not exist here, so a claim in this repo makes no worktree until base names a branch that does.` |
| `worktrees inside the repo` | `The worktrees folder ... is inside the repo; worktrees go outside it.` |
| `repos.json has an error` | `repos.json has an error, so no repo's settings can be shown or changed until it is fixed:` then the error, the file, the repo and the setting it names. Nothing can be changed from the view until the file reads. |

A repo with `land: off` shows none of the first three: Tandem does nothing
with git there.

### Changing a repo's setting

Tab to the settings, move to one, Enter. Its choices open in the footer, and
until they close no other key acts:

- `name`, `land`, `check`, `gate` and `adopt`: a numbered list, each choice
  with its meaning here. `1` to `3` picks; a key off the list cancels.
  `check` 3 is a typed command.
- `base`: the repo's local branches (read once, when the picker first opens),
  the checked-out branch first (picking it clears `base`), then the repo's
  usual line, then the rest. j/k move, Enter picks, `/` filters as you type
  (Enter keeps the filter, Esc clears it); a key off the list cancels.
- `worktrees` (a folder; `~` works, a relative path is taken from the
  workspace folder), `checkTimeout` (seconds) and a check command: a prompt.
  Enter with nothing puts the setting back to its default; Esc cancels.

Picking a value equal to the default removes the setting, so the row shows
`default` again. A value `repos set` would refuse (`checkTimeout=1x`, a
worktrees folder inside the repo) is refused here with the same reason and
nothing is written. Otherwise the change is asked once:

```text
VRTeleop · land now: ticket. Change it to:
1 epic (default): each ticket lands as one commit on its epic's branch, off main.
2 ticket: each ticket becomes its own branch off main, one commit, for its own PR.
3 off: Tandem leaves git alone in VRTeleop: no worktree, no branch, no landing.
```

The list's last line names its keys, `1-3 pick one`. A pick then asks, in two
lines:

```text
LARP · base: (default) -> release-0.3.x, for tickets claimed from now on
y save · any key cancels
```

`y` saves it the way `tdmcli repos set` does: refused inside a Claude Code
session and without a terminal; repos.json read again first, and refused if
the setting is no longer what the question showed; the value validated again
(the base branch must exist); then the file written whole (a temp file renamed
over it, never over a malformed one). The footer says `Saved to
~/.tandem/repos.json: LARP base: (default) -> release-0.3.x. Claims from now
on use them; a ticket already claimed lands under the settings it was claimed
with.`, or `Not saved: ... Nothing was written.`, and the view reads the file
and the repo again.

| Key | What it does |
|---|---|
| `v` | Open the repos; in them, close them. |
| j / k, down / up | The repo, the setting, or the scroll of In this repo now, by the focus. The movement keys (Keys, above) too. |
| tab, shift-tab | The focus: the repos, the settings, In this repo now. |
| Enter | On the repos, to the settings; on a setting, its choices. |
| Esc | Close the repos, back to what was under them. |
| `q` | Quit. |
| Anything else | Nothing. No answer, approve, reject or move key acts from here. |

What it costs: nothing while closed, and no timer while open. Settings are one
read of repos.json (no git). Git is read:

- when the view opens: one `git for-each-ref` per repo listed (the base, its
  upstream as last fetched, and the usual-line refs: `main`, `master`,
  `origin/HEAD`), and the full read of the selected repo;
- the full read of one repo: `git config --local --get-regexp ^tandem\.` (the
  records Tandem keeps there for each ticket and epic, VCS.md), one `git
  for-each-ref` over the base and Tandem's branches with how far each is
  ahead and behind, and one `git log` per branch not merged into the base:
  2 calls plus one per unmerged branch (one more, plus one per branch, on a
  git older than 2.41, which has no `ahead-behind`). Whether a ticket's
  worktree is still there is a file check. `git worktree list` is never run,
  so a repo with 300 linked worktrees of its own costs the same 3 calls as one
  with none (test/pane-repos.test.ts);
- again for a repo the selection moves to that was not read yet (each repo
  once while the view is open), for the selected repo after a board read
  while the view is open (a claim or a landing changes it), and for the repo
  just saved;
- `git for-each-ref` over the local branches once, when the base picker first
  opens for a repo.

An answer that arrives after the view closed is dropped.

## Board

The epics with a ticket executing first, then the owner's todos, then every other
epic on the board (the order is below), then the tickets outside an epic under
`Outside an epic`. Each epic has its tickets under it by ticket number. With no
ticket executing, the todos are first. Tab to it (or `2`) and it takes the screen:
Waiting shrinks to its heading line above it, and Working, Recent and
Rules to theirs below it.

```text
  2 Board  2 epics · 2/9 tickets done · 1 stalled
  ▾ Billing  in motion  ████▓▓▓▒▒▒ 2/6
    2 ready · 2 executing · 2 done
    TDM-11  ● done       Invoices as PDF
    TDM-12  ● done       Card fees on the invoice
›   TDM-13  ● executing  Receipts by email  worker-receipts · 12m
    TDM-14  ● executing  Refunds from the admin page
                         worker-refunds · 47m · STALLED
    TDM-15  ● ready      Tax lines
    TDM-16  ● ready      Dunning emails

    Todos  2 open · 1 finished · for the owner
  □ TDM-60  ● todo       Call the bank about the card fees
  □ TDM-61  ● executing  Renew the domain  human

  ▾ Exports  ready  ▒▒▒▒▒▒▒▒▒▒ 0/3
    1 ready · 2 waiting
    TDM-20  ● ready            Export the board as CSV
    TDM-21  ● waits on TDM-20  Export one epic
    TDM-22  ● waits on TDM-21  Export on a schedule
```

- **Where the selection starts.** On the first executing ticket of the first
  epic that has one (`TDM-13` above), or on that epic's heading when it is
  folded. With no ticket executing, on the first unfinished epic's heading, so not
  on a todo while an unfinished epic exists. With a filter, on the first ticket
  it lists.
- **Todos** are the tasks the owner wrote for the owner (assignee `human`: `h`
  when adding one, below, or `For me` on the web board). Their group is under
  the last epic with a ticket executing and above every other epic, so the work
  going on now is the first thing listed and the owner's own list is next; with no
  ticket executing it is first. A todo that is executing does not move
  an epic or the group: only the agents' tickets count. The group heading counts
  the open ones and the finished ones; each unfinished one is a row with a `□`
  before its ref, its state and its title, and the finished ones are only
  counted. They are kept out of everything counted for the agents: the Board's
  heading, the header's counts, Working and the Fleet, `--line` and the alerts,
  and out of Waiting unless one is proposed (below). `j`, `k`, `i` and `/` work on their rows as on any ticket, and
  `M` offers the server's moves for their state: an approved todo is started
  (`start`), then marked done (`mark done`). A todo an agent proposed for the
  owner (`assignee: human` on its ticket) is `proposed` until approved: `A` on
  its row approves it, `X` rejects it, and it is also a row under Waiting,
  marked `todo` and `for the owner`, counted with the tasks to approve there. There is no one-step done: the
  server moves a ticket to done only from executing. With none, there is no
  group.

```text
  2 Board  4 epics · 11/18 tickets done · 1 stalled
› ▾ The board in the pane: every ticket, managed
    from the terminal  in motion  ██▓▓▓▓▒▒░░ 1/5
    1 proposed · 1 ready · 2 executing · 1 done
    TDM-31  ● done       The pane's state carries every ticket …
    TDM-32  ● executing  Board view: epics, their tickets, and a
                         ticket opened in full
                         board-view-worker · 12m
    TDM-33  ● executing  Plan view for a proposed epic
                         plan-worker · 47m · STALLED

  ▹ Decision gate  finished  6/6
  ▹ Terminal pane  finished  4/4
```

- **The order of the epics.** What is being worked on now is at the top:

  | group | an epic is in it when |
  | --- | --- |
  | 1. in motion | it is approved, and a ticket of it is executing |
  | 2. proposed | it waits for approval |
  | 3. ready | it is approved, its work is not finished and no ticket of it is executing: nothing started, or some tickets done and nobody on the rest |
  | 4. finished | every ticket is done, rejected or failed (folded to one line) |
  | 5. rejected | the owner rejected it |

  Todos are listed between group 1 and group 2. Within a group the epics
  keep the board's own order, oldest first. The same order is used wherever the
  pane lists epics: the focused Board, its summary rows while another section
  has the focus, and two columns. When a board read moves an epic to another
  group (a worker takes a ticket of it, or finishes the only one executing),
  the selection stays on the row it was on, which moves with its epic.

- **The words for where work stands.** The pane shows the server's state
  words, except `approved`. On the server `approved` covers a ticket an agent
  can take now, one that still waits on another ticket, and every ticket of an
  epic whose work is over, so the pane says which it is:

  | The pane shows | It is |
  | --- | --- |
  | `ready` (a ticket) | approved, and an agent can take it now: it is in the ready queue |
  | `waits on TDM-20` | approved, but its `After:` lines name a ticket that is not done; with several, the first and `+1`. The gateway keeps it out of the queue until then (`TANDEM_VCS=0` turns that off, and an agent can then take it at once) |
  | `blocked by TDM-20` | approved, but a ticket it waits on failed, was rejected, is not on the board, or the order loops: waiting will not free it |
  | `todo` | approved, and the owner's: one of the Todos, which no agent takes |
  | `in motion` (an epic) | approved, and a ticket of it is executing |
  | `ready` (an epic) | approved, work left, nobody on it now |
  | `finished` (an epic) | approved, and every ticket is done, rejected or failed |

  The counts under an epic use the same words (`1 ready · 2 waiting`), and so
  do a ticket open in full (`READY`, `WAITS ON TDM-20`), an epic's heading and
  ticket list, the Behaviour heading, FLOW's chips (`ready`, `waiting`) and
  the app chart's legend. `proposed`, `executing`, `done`, `failed` and
  `rejected` are the server's words unchanged. What the keys do is still said
  in the server's terms: `A` approves, `M` sends back to proposed, and the
  footer after `M` names the state the server has (`now approved`). The web
  board and the MCP tools say `approved` as before.

- The heading counts the epics, the tickets done out of all of them, and the
  stalled claims, then names the oldest open ticket and how long it has been
  open: `oldest open TDM-12 3d`. Open is any state but done, failed and
  rejected, and the age is from when the ticket was created, as the web's
  Oldest open counts it: a ticket made a week ago and approved an hour ago reads
  `7d`. Your own todos are left out of it, as from the other counts. When the
  heading does not fit its line, the epic count gives way first. With a filter
  it says the filter and how many tickets it leaves: `filter: plan · 2 of 18
  tickets`.
- An epic heading has its title in bold, its state, a bar and done out of total,
  and the count of its tickets in each state. The bar is 10 cells, one run per
  state with tickets, in this order: done `█`, executing `▓`, approved `▒`,
  proposed `░`, failed `▚`, rejected `·` (a state the pane does not know: `?`,
  dim). Each run is in its state's colour, its width is in proportion to its
  tickets, the runs fill the bar exactly, and a state with any ticket gets at
  least one cell. The blocks tell the runs apart without colour. A finished epic (every ticket
  done, rejected or failed) folds to one line, unless the selection is on it or
  inside it, so what is unfolded is the work that is not finished. The line
  says, dim, when it drained and the first line of its summary (what the batch
  delivered, as its last worker or you wrote it), cut to the line, or `no
  summary`: `▹ Decision gate  finished  6/6  drained 2d ago · Shipped the gate…`.
  Unfolded, its counts end with `drained 2d ago` and the summary follows in
  full, 6 lines at most. When it drained is the newest update among its
  tickets, as the web's timeline counts it. Both come from the board read
  already made (the epic list carries the summary, the task list the times):
  no request of their own. `i` on a heading folds or unfolds it by hand, until the
  pane closes; on a proposed epic's heading it opens the epic in full instead
  (below). `p` opens the full view of any epic, from its heading or one of its
  tickets.
- A ticket row has its ref, its state as a chip (a dot and the word, both in
  the state's colour: `● executing`) and its title. An open ticket's
  title wraps over two lines; a finished one's is cut to one. An executing
  ticket adds its holder and how long it has been held, and `STALLED` when the
  claim outlived its lease; on a narrow screen the holder's name is cut before
  the age and `STALLED` are. A ticket that needs its own approval under an
  approved epic says `needs its own approval`. On a screen of 100 columns or
  more a done ticket adds the first line of its result, dim. A done ticket
  whose body carries a statechart says how the chart its result states compares:
  `chart matches` (dim), `chart differs` or `chart not stated` (yellow), so
  the ones to open are found without opening each. A ticket with no chart in
  its body shows nothing about it. When the title would have fewer than 16
  columns beside the ref and state, it goes on the lines under them.
- Each state has one colour everywhere in the pane: proposed amber, approved
  blue, executing bold teal, done green, rejected rose, failed bold red (at 16
  colours: yellow, blue, bold cyan, green, magenta, bold red). A state word the
  pane does not know is printed as the server sent it, plain.
- A ticket whose state changed is marked for 1.5 seconds: its ref and title in
  the new state's colour and a word against the right edge of its first line,
  so the row keeps its height: `claimed`, `landed` (done), `failed`,
  `refused` (rejected), `approved`, `released` (a claim let go or lapsed),
  `sent back` (reworked), `proposed` (new on the board), or `parked` (in the
  accent) for a ticket with a new decision question, which comes from the local
  questions file. A fact from the socket marks the row the moment it arrives,
  before the read it causes; that read changes the chip and the epic's bar,
  and does not mark the row again. Without the focus, the summary's line for
  the epic carries the newest marked ticket's ref and word the same way. The
  first read after start or after a switch marks nothing.
- `j` and `k` move over headings and tickets as one list; folded tickets are
  skipped. The selection is held by the epic or ticket it is on, so it stays
  there when the board changes; when that row is gone it moves to the row now
  in its place. A list taller than the screen scrolls with the selection and
  says `↑ N more` and `↓ N more`.
- `/` filters the tickets as you type, by text in the ref, the title or the
  holder, ignoring case. An epic with no matching ticket is left out, and under
  a filter nothing folds unless you fold it. Enter keeps the filter, Esc clears it.

### A ticket in full

`i` on a ticket opens it in place of the list, and the heading says which
(`Board  TDM-32 in full`). What the row knows shows at once, with `reading the
ticket…`; the rest comes from one read of the ticket. A read that fails says so
in its first sentence and the view stays usable. While the ticket is open, each
change on the board reads it again (after 300 ms of quiet), keeping the scroll
where it was; a read again that fails keeps the last good one on screen.

| Block | What is in it |
|---|---|
| Heading | The ref, the state in capitals and its colour, `needs its own approval` when it does, the title in bold, the epic. |
| Came back | Only when it was rejected (`REJECTED`) or sent back for rework (`SENT BACK FOR REWORK`): who and how long ago, and the reason in full, bold. |
| Held by | While executing: the holder and for how long, `STALLED` when the claim outlived its lease, and what the holder last said. |
| What it asks | The body, wrapped, its blank lines and list items kept, its `Done when` line in bold. The `Check:` line moves to Check. A statechart's lines stay here as the agent wrote them, so a problem's `line N` can be found in them. |
| Statechart | Only when the body carries a statechart (STATECHART.md): each chart drawn, its problems listed under it, `chart error` in yellow on the label when one is an error. |
| Ticket against built | Only when the ticket is done and its body carries a statechart, labelled `as the agent states it`: for each chart in the body, the transitions kept, missing and added against the chart its result states, or `The result states no chart for "name".` in yellow; then any chart the result states that the ticket does not name. It is worked out from the body and the result the read already holds, so it needs no other request and works whether or not `TANDEM_VCS` was on when the ticket landed. The built chart is what the agent says it built: nothing reads the code. |
| Linked | Only when the ticket links notes or roadmap items (`linkedIds`): each one's kind (`note`, `roadmap`), its title and status when it has them, and the first 3 lines of its body, wrapped (`…` when there is more). They come in the same read: the server hydrates them. |
| Changed | Only when the ticket has an edit history (the server's `audit` log): newest first, 8 at most (`and N older`), each with who and how long ago, `reverted` in yellow when the edit sent approved work back to proposed, and the server's one-line summary of what changed (`title: "old" → "new"`, or `state: "executing" → "approved"` for a move made on the web board). |
| Check | The command the gate runs. When the body has none, but has a backticked `Check:` after other text on its line, it says in yellow that the check must start its own line, so the gate will not run it. |
| Result | The whole result, when there is one. |
| Progress | The newest 12 entries, newest first, each with how long ago and who. |
| Links | The links the work produced. |
| Last line | Who proposed it and who approved it. |

`j` and `k` scroll a view taller than the screen (`↑ N more lines`, `↓ N more
lines`). Esc, or `i` again, goes back to the list on the same row. Approve its
epic from the epic in full, a loose ticket from Waiting (`A`), or either
on the web page. A proposed ticket open in full can be rejected with `X`, and
any other ticket moved with `M` (below).

## An epic in full

An epic in full is the epic read whole: its decisions, the code it touches,
the order it runs in, how far it has got, then its tickets. `i` on a proposed epic's heading on the
Board, or on its row under Waiting, opens it; `p` opens in full an
epic in any state, from its heading or from one of its tickets on the Board.
The epic takes the section's height; the other sections shrink to their
heading lines. It takes the whole width too: on the two-column screen the
screen is one column while the epic is open (and while one of its tickets is
open in full from it), the Fleet shrunk to its heading line.

```text
  ┌ EPIC  Billing · in motion
  │ proposed by agent:billing-planner · 1h ago
  │ 12 tickets · 1 needs its own approval
  │ 1 names no surface
  │
  │ No state machine in this epic.
  │ TDM-81  done
  │ TDM-82  done
  │ TDM-83  executing  billing-worker
  │ ...
  │
  │ DESCRIPTION
  │   Charge for the Pro plan: invoices, checkout, refunds and receipts,
  │   inside the existing app and its SQLite database.
  │
  │ 1 DECISIONS  1 waiting · 1 deny · 1 ask
  │   ◆ TDM-83  allowed  ASK names a new dependency: stripe
  │   ◆ TDM-90  waiting  DENY rule "Payments go through the billing
  │                      service, not a new retry loop."
  │
  │ 2 TOUCHES  3 packages · 12 files · 1 collision
  │   ◆ apps/api/internal/api/invoices.go TDM-82, TDM-86
  │   apps/api  7 files · 7 tickets
  │       internal/store/invoices.go   TDM-81
  │       internal/store/schema.sql    TDM-81
  │     ◆ internal/api/invoices.go     TDM-82, TDM-86
  │       internal/api/refunds.go      TDM-87
  │       ...
  │   apps/web  4 files · 4 tickets
  │   docs  1 file · 1 ticket
  │   no file named TDM-92
  │
  │ PROGRESS  ██▓▒▒▒▒▒▒░ 2/12
  │   1 proposed · 7 ready · 2 executing · 2 done
  │
  │ 3 TICKETS  in order · j/k move, the selected one open
  │ ›  1  TDM-81  Invoice table  done
  │               Done when an invoice survives a restart.
  │               check go test ./internal/store
  │               touches apps/api/internal/store/invoices.go
  │                       apps/api/internal/store/schema.sql +1
  │
  │    2  TDM-82  Invoice API  done
  │    3  TDM-83  Stripe checkout  ◆ ASK · executing
  │    ...
  └   10  TDM-90  Dunning  ◆ DENY · needs its own approval
```

The epic opens on its NOW block, right under the EPIC lines and before any of
the epic's text: one line per ticket (its ref, its state word, and the holder of
a ticket in flight), never wrapped, beside the epic's machine in short (its name,
how much is built, one line per state: `●` built, `◐` being built, `○` not built yet).
An epic with several machines shows the one being built most and counts the
rest. From 80 columns the two sit side by side; under 80 the machine comes
first and the ticket rows go under it. An epic with no machine says
`No state machine in this epic.` in one dim line, over the ticket rows at full
width. At 84 by 24, an approved epic in motion opened from the Board:

```text
 Tandem  Shop · SHOPCODE                                     1 failed · 1 of 6 done
── Waiting ─────────────────────────────────────────────────────────────────────────
╭─ Board  epic in full ────────────────────────────────────────────────────────────╮
│   ┌ EPIC  Billing · in motion                                                    │
│   │ proposed by agent:planner · 2h ago                                           │
│   │ 6 tickets · 3 carry a chart                                                  │
│   │                                                                              │
│   │ TDM-71  done                      app / the epic view  5/6 built             │
│   │ TDM-72  executing  tdm72-worker   ● idle                                     │
│   │ TDM-73  waits on TDM-72           ● loading                                  │
│   │ TDM-74  failed                    ● shown                                    │
│   │ TDM-75  ready                     ● failed                                   │
│   │ TDM-76  ready                     ● pinned                                   │
│   │                                   ◐ scrolled                                 │
│   │                                   1 more machine in this epic                │
│   │                                                                              │
│   │ DESCRIPTION                                                                  │
│   │   Charge for the Pro plan.                                                   │
│   └ ↓ 76 more lines · j moves                                                    │
╰──────────────────────────────────────────────────────────────────────────────────╯
── Rules ───────────────────────────────────────────────────────────────────────────
  Behaviour  app / the epic view  ● idle  ● loading  ● shown  ◐ scrolled  +2
  Recent     No rule has fired.
j/k move · 1-4 block · i open · esc back · q quit
```

The epic is a document of blocks, top to bottom:

Each block a number key reaches shows its number before its heading:
DECISIONS, TOUCHES, FLOW when the epic declares an order (it is a `j` stop
then), and TICKETS, in the order drawn. `1` to `n` jump there the way `j` lands
on a landmark, and the epic's hint reads `1-3 block`. With a ticket opened
from the epic the numbers do nothing.

| Block | Holds |
|---|---|
| Epic | The epic's title (and its state when it is not proposed), who proposed it and how long ago, how many tickets, how many of them carry a statechart and how many chart problems the epic has (in yellow), and how many need their own approval. A part with nothing to count is left out. Once the bodies are read: how many tickets carry each ticket-quality warning, in yellow (`1 names no surface · 1 bigger than one sitting`), or `Every ticket names a surface and states a done condition.` |
| Now | Under the EPIC lines, before the epic's text: each ticket's row beside the epic's machine in short, as drawn above. |
| Description | The epic's description, under the heading `DESCRIPTION`: every paragraph of its body, without its statechart blocks (the next block draws those) and without fenced code. At most 12 lines; a longer one ends with `… N more lines of the epic's text`. Until the epic is read it is the body's first paragraph, which the board read holds. An epic with no body says `The epic has no description.` |
| How it will behave | With no statechart on the epic or on any of its tickets, the block is left out: the NOW block already says so. Else, first the machines the epic's tickets change, each drawn as the app chart draws it (below): what is built (the `App chart` tab, read when the epic opens), with the epic's tickets composed on top in epic order and marked by their epic numbers, then one line per ticket saying what it does there, collisions in red, and a ticket whose chart has an error named in yellow. `c` opens the app chart on the first of them. Then the epic's own chart of the whole flow, drawn, with its problems under it. |
| Decisions | Each ticket that tripped something, one entry each: `◆`, the ticket, what its state means for the decision now (`waiting` while proposed, `allowed` once approved, `refused` when rejected), then the thing that tripped: `DENY` or `ASK` and `rule` with the rule's sentence, or the built-in detector's finding (`names a new dependency: stripe`, a new datastore or service, a new secret). These are the reasons the proposal check holds a ticket back (DECISIONS.md), worked out from the epic's text by the same function. A ticket that waits on its own approval with nothing found says it asked for it. The epic's own text comes first when it trips something. With none: `No decision found in this epic.` and one dim line saying this reads only the words, and the gate checks the real change when it lands or is committed. A rules file that cannot be read is said here. |
| Touches | A short tree of what the tickets name. First, every file two or more tickets name, in the accent with `◆` and the tickets: they may collide. Then each package with how many files and tickets name it, the most tickets first; each package a group head (bold, no arrow); the files only under the package the selected ticket touches, each with the tickets that name it, `◆` again on a collision; last, the tickets that name no file. Packages are `apps/x`, `internal/x`, `packages/x`, `services/x`, `libs/x` at the start of a path; a `src/` or `test/` path in a ticket that names one package is under that package; any other path is under its first folder. Endpoints and identifiers are not files. |
| Flow | The order the tickets' `After:` lines declare, as waves (Flow, below). With no `After:` line in the epic, one dim line: no order declared, everything can run at once. |
| Progress | The epic's bar (as on the Board), done out of total, and the count per state. |
| Tickets | One line each, in ticket order: the number, the ref, the title cut to fit, then `◆ DENY` or `◆ ASK` when it has a decision, `chart error` in yellow, `needs its own approval`, and its state when not proposed. The selected one is open under its line with everything the epic knows of it: the `Done when` sentence or `no done condition` in yellow; the check or `no check` in yellow (or why a `Check:` that does not start its line does not count); what it touches (2 surfaces, then `+N`) and its ticket-quality warnings in yellow; its statechart drawn with its problems. |
| If approved | Under the blocks, kept on screen, under the heading `IF APPROVED`. For a proposed epic: how many tickets go to agents now, how many still wait for their own approval, which tickets with a deny hit will be refused when they land unless changed, then the keys. Only on a proposed epic: in any other state there is no such row, and the keys are in the footer. |

From 100 columns inside the epic, Decisions and Touches sit side by side, each
half the width.

### An epic in full waiting for approval

A proposed epic is a decision about its description, its machine and its
tickets, so the pane shows those without a key. When Waiting has
the focus and nothing waits there but proposed epics (no question card, no
held-back card, no proposed ticket outside them), the epic of the
selected row, else of the first, is drawn in full in the section's place: the same epic
`i` opens, with the same keys. `A` then `y` approves it.

With several waiting, the heading says which one is on screen and `←`/`→`
(or `h`/`l`) show the others, wrapping at both ends:

```text
  1 Waiting  epic 1 of 3 · ←/→ the others · 3 epics to approve
```

`esc` gives the rows back. An epic closed that way does not show by itself
again while its epic waits; `i` on its row opens it. An epic that arrives later
still shows by itself. With a question or a held-back card waiting, or a
proposed ticket outside an epic, the rows stay as they are (the card comes
first, and the epic would hide the ticket's row), and each epic's row carries
the start of its description:

```text
› epic  Deployments  19 tasks
        A customer sets up a deployment in the console: a model, an
        instruction, robots and a schedule.
  task  TDM-60  Card payments
```

The epic shows at once from what the board read holds (titles, done
conditions, checks, how many statecharts each body carries), with Decisions and
Touches saying they are reading. The bodies come from one read of the epic and
one of each ticket, all at once (above), and then the decisions are worked out
over them: the rules, and the detectors against the repo the pane runs in. While
the epic is open the bodies are read again (300 ms after the board goes quiet),
and when the rules change the decisions are worked out again from the bodies
already held, with no request.

The surfaces and warnings come from the ticket-quality contract
(`@agentcanvas/shared/ticket-quality`, `reviewPlan`), the same code
`epic_propose` and the web board's epic review run, over every ticket of the
epic whose body is read. The `Done when` line is the pane's own reading (a line
that starts with `Done when`); the heading's `no done condition` count is the
contract's, which also accepts phrases such as `passes` or `returns`, so the
two can differ. Warnings are advice: they never stop `A`.

The epic reads as one document. Opened, it shows its top. `j` moves the view to
each landmark in turn (Decisions, then Touches, then Flow when the epic
declares an order), its heading at the top of the view and marked by a bold
`┃` in the box's edge, then to the first ticket, and from there over the
tickets, the selected one open; `k` goes back the same way. The line the
cursor is on is always on screen: a ticket carries the `›` only while the view
is on the tickets, and at the epic's top or at a landmark the selected ticket
stays open but unmarked. Up and down stay inside the epic. When the epic is
taller than the screen it says how many lines are above and below, and which
block the top of the view is in (`↑ 27 more lines · in PROGRESS`). A block
taller than the view (a long Flow diagram) is read through before `j` moves
on: at its landmark, `j` scrolls it down one line at a time, the `┃` on the
block's top line drawn, until its last line is on screen, then moves to the
next landmark; `k` scrolls back up to its heading first. A landmark reached by
`j` or by its number puts the block's head at the top. `i` opens the selected
ticket in full (as on the Board) and Esc comes back to the epic on the same
ticket. Esc closes the epic, back on the row it was opened from.

### Flow

A wave is every ticket whose predecessors in the epic (`After: TDM-41, TDM-42`,
read by the same code the queue holds tickets with) are all in earlier waves,
so the tickets of one wave can run at the same time. The heading counts the
waves, the most that can run at once, the blocked tickets and the predecessors
outside the epic.

```text
FLOW  3 waves · up to 3 at once · 1 blocked · 2 outside
outside              wave 1                  wave 2                  wave 3
                     ╭ TDM-81 ─────────╮     ╭ TDM-82 ─────────╮     ╭ TDM-86 ─────────╮
                     │ Invoice table   ├──┬──┤ Invoice API     ├──┬──┤ Invoice PDF     │
                     ╰ ● done ─────────╯  │  ╰ ● done ─────────╯  │  ╰ ● waiting ──────╯
                                          │                       │
                     ╭ TDM-88 ─────────╮  │  ╭ TDM-85 ─────────╮  │
  TDM-12 ● done──────┤ Billing settin… │  ╰──┤ Invoice list p… ├──╯
                     ╰ ● ready ────────╯     ╰ ● worker-list ──╯

                     ╭ TDM-90 ─────────╮
TDM-91 ● failed──────┤ Dunning         │
                     ╰ ● blocked ──────╯
```

- From 88 columns inside the epic (a screen of 96 or more; the epic has the
  whole width on any screen) the waves are columns left to right. Each ticket is a box: its ref in
  the top border, its title, and in the bottom border a dot in its state's
  colour and the state, or who holds it while it runs. A line runs from a
  ticket's right edge to each ticket that waits on it. Tickets fed by the same
  tickets share one vertical line. A line that skips a wave runs in a free row
  between boxes, never through one. A blocked ticket (behind a failed, rejected
  or missing ticket, or in a cycle: the queue's own word) says `blocked`, and
  it and the line that blocks it are red. A running ticket's box is in the
  executing colour.
- A predecessor outside the epic (another epic, a loose ticket, a ref that
  names nothing) is a label on the left, `TDM-12 ● done`, with its line in. It
  does not move its ticket to a later wave: waves count only the epic's own
  tickets.
- More waves than fit wrap into a band under the first. That band's left
  column (`earlier`) names the tickets above that it waits on. A wave of more
  than 6 tickets shows 5 and folds the rest into one box (`+3 more`).
- Under 88 columns the waves stack: `wave 1`, `wave 2`, each ticket on one
  line with its state and holder, and `waits on TDM-41, TDM-42` under each
  ticket that waits on something (the state too for one that failed, or is
  outside the epic).
- A Flow taller than the view: `j` at Flow scrolls through it before it moves
  to the tickets (above).

`A` then `y` approves a proposed epic, exactly as on its row under Waiting
(below). The epic stays open: once the board has been read again, `IF
APPROVED` becomes `APPROVED  as the server has it now`, one line per ticket with
the state the server now has and its meaning (`released to agents`, or
`still waits for its own approval`). A refusal (not local mode, the terminal
check, no canvas) is the footer line, as on the row.

An epic open on the Board gives way to a newer one. When another epic arrives
on the board and the epic open there is no longer proposed (it was approved,
finished or rejected), the Board shows the new epic in full and the footer says
`The Board shows the new epic: "…". esc for the list.` (an epic that arrived
already approved is shown as started, below). An epic that is still
proposed stays, and the footer says `Another epic is waiting: "…".` An epic
with one of its tickets open in full stays too, and so does an epic opened
under Waiting. Nothing changes on a board's first read.

**An epic that started with no approval asked.** An epic can start with
nothing having asked the owner: on `auto` an epic that holds nothing back is born approved
(ORCHESTRATION.md §6), and an epic may be approved in the browser between two
reads. Agents take its tickets at once. The pane announces it with a pop-up
over whatever is on screen, in any section and also when something waits:

```text
╭─ NEW EPIC STARTED ────────────────────────────────────────────── 1 of 2 ─╮
│ Refunds: a customer gets money back without a support ticket             │
│ proposed by planner-7 · 2 tickets · 1 being worked                       │
│                                                                          │
│ WHAT IT DOES                                                             │
│ A customer asks for a refund on the order page. Inside 30 days it is     │
│ paid back to the card by itself.                                         │
│                                                                          │
│ WHAT IT CHANGES                                                          │
│   refund an order  2 transitions                                         │
│                                                                          │
│ enter open the epic   any other key closes this                          │
╰──────────────────────────────────────────────────────────────────────────╯
```

The pop-up's two headings, `WHAT IT DOES` and `WHAT IT CHANGES`, are as the
pane draws them today.

| Part | Shows |
| --- | --- |
| `WHAT IT DOES` | The first lines of the epic's description, six at most. Left out when it has none. |
| `WHAT IT CHANGES` | The state machines its tickets change, each with its transition count. An epic whose tickets change none lists its ticket titles, five at most. |
| `1 of 2` | Several epics started: they are shown one after the other, oldest first. |

`Enter` or `i` opens the epic on the Board, marked started, and closes
whatever view was open over the pane. Any other key closes the pop-up and does
nothing else, so a key meant for the screen under it is not acted on. `Ctrl-C`
still quits. The terminal bell rings once and a desktop notification names the
epic; `--quiet` turns both off.

What is a start: an epic that is approved with work still open on this read,
and was not approved on the read before (it was not on the board, or was
proposed). Not announced: an epic approved in this pane, a finished or
rejected epic, and anything on a board's first read, where every epic is new.
While a prompt is open or a question is being answered the pop-up waits, and
shows after.

The opened epic's action block says what each ticket is doing:

```text
  STARTED  nothing waiting
    TDM-10  executing  taken by progress-worker
    TDM-11  ready      released to agents
    TDM-12  done       done
```

A ticket of it that was held back is still proposed: the block then reads
`STARTED  1 ticket waiting`, names it, and `A` approves it after a
`y` (with several, `A` approves them all, and `i` on one then `A` approves
that one alone). An epic left open on the Board still gives way to a started
epic by the rule above, with the footer line `Started on its own: "…". This
is its epic. esc for the list.`

`X` in an epic rejects its epic while it is proposed, after a reason and a
`y` (below); with one of its tickets open in full, `X` rejects that ticket
instead. The epic stays open. Once the board has been read again, a rejected
epic reads `EPIC  Billing · rejected`, and `IF APPROVED` becomes `REJECTED
as the server has it now`, naming the tickets still proposed: rejecting an epic
does not touch them.

## Behaviour

What an epic will do, on the main view, without opening the epic. The live
screen draws ONE machine of ONE epic, with the same drawing the epic's `How it
will behave` block uses (above), so nothing is drawn twice in two ways:

```
╭─ 3 Behaviour  La… · in motion · machine 2 of 3 · m next ─╮
│ pane / the launch prompt  0/3 built                      │
│      ╭┄┄┄┄(3)┄╮           ╭┄┄┄┄(3)┄╮                     │
│ ●─┬┄▶┆ closed ├┄┄ L (3) ┄▶┆ asking ├┄╮                   │
│   ┆  ╰┄┄┄┄┄┄┄┄╯           ╰┄┄┄┄┄┄┄┄╯ ┆                   │
│   ┆                                  ┆                   │
│   ╰┄┄┄┄┄┄┄┄┄┄┄┄◀ esc (3) ┄┄┄┄┄┄┄┄┄┄┄┄╯                   │
│                                                          │
│                     ╔┄┄┄┄┄┄(3)┄╗                         │
│  asking ┄┄┄ y (3) ┄▶┆ launched ┆                         │
│                     ╚┄┄┄┄┄┄┄┄┄┄╝                         │
│ (3) TDM-16  creates pane / the launch prompt with 3      │
│             states and 3 transitions                     │
│ solid built · ╍ being built · ┄ dashed not built yet · … │
╰──────────────────────────────────────────────────────────╯
```

**The machine being built.** What a ticket of the epic adds to a machine is
drawn by how far that ticket is, so the drawing fills in as the agents work:

| the ticket | its part of the machine | its line under the machine |
| --- | --- | --- |
| proposed or approved | dashed: `┄` `┆` | what it does there |
| executing | the heavy dash: `╍` `╏`, in the executing colour | `being built by <agent> · <n>m`, then what it does |
| done | solid | `done`, then what it does |

The three strokes differ without colour. Here TDM-1 is done, `send-worker` has
held TDM-2 for 12 minutes, and TDM-3 waits:

```text
app / the send form  2/5 built · 2 being built
     ╭────(1)─╮                       ╭──(1)─╮               ╭╍╍╍╍╍(2)╍╮
●─┬─▶│ closed ├── click Share (1) ─┬─▶│ open ├─┬╍ send (2) ╍▶╏ sending ├┄╮
  │  ╰────────╯                    │  ╰──────╯ │             ╰╍╍╍╍╍╍╍╍╍╯ ┆
  │                                │           │                         ┆
  ╰─────────◀ cancel (1) ──────────│───────────╯                         ┆
                                   ╰┄┄┄┄┄┄◀ the server refuses (3) ┄┄┄┄┄┄╯

                                      ╔╍╍(2)╍╗
 sending ╍╍╍ the server answers (2) ╍▶╏ sent ╏
                                      ╚╍╍╍╍╍╍╝
(1) TDM-1  done · creates app / the send form with 2 states and 2
           transitions
(2) TDM-2  being built by send-worker · 12m · adds 2 states and 2
           transitions to app / the send form
(3) TDM-3  adds 1 transition to app / the send form
solid built · ╍ being built · ┄ dashed not built yet · × removed · (n) the…
```

The count is of the transitions the epic's tickets add or change: each
machine's line has its own (`2/5 built · 2 being built`), and the section's
heading has the epic's over every machine, in words when the epic's title
still fits whole beside it (`7 of 12 transitions built · 2 being built`), else
short (`7/12 built`), else left to the machine's line. The epic view's `HOW IT
WILL BEHAVE` heading carries the same count. A transition two tickets touch is
built when both are done, and being built while an agent holds either.

A ticket's state is the only thing read, so the drawing moves on the board
read that follows a claim or a completion; nothing is asked of the agent. Two
cases say more on the ticket's line:

- `done, no chart stated`: the ticket finished and its completion note carried
  no `Statechart:` block. Its chart is drawn solid, because the ticket
  is done; the app chart was not updated for it.
- `done, its note states a different chart`: the app chart holds what the note
  stated. Of what the ticket's chart has, what the app chart holds is solid and
  what it does not hold stays dashed.

The app chart view (`c`) is not changed by this: there a done ticket is in the
stored chart, and an open ticket's change is dashed whatever its state.

**The heading** names the epic, the state of the epic, which machine this is,
how much of the epic's machines is built (above) and the key: `Behaviour
Launch agents from the board · in motion · TDM-14 · machine 2 of 3 · 0 of 11
transitions built · 5 being built · m next`. An epic with one machine names no
key.

The state is the Board's own grouping of the epic, in that state's colour:

| The epic shown | The heading says |
|---|---|
| A ticket of it is executing. | `in motion · TDM-14`: the refs of its executing tickets, the first two by name and the rest counted (`TDM-14, TDM-15 +2`). |
| Proposed. | `waiting` |
| Approved, work not finished, nobody on it now. | `approved` |
| Every ticket finished. | `finished` |
| Rejected. | `rejected` |

When the epic shown is not in motion and another charted epic is, the heading
names that one too, its title cut to 16 columns, so a machine drawn for a
selected epic is not taken for the work being done: `Behaviour  Share a note
by email · finished · in motion: Launch agents f… · machine 1 of 1`. With
several in motion it names the newest, the one Behaviour shows when the
selection is not on a charted epic.

What a narrow line loses, in order: the built count shortens, then goes,
before the epic's title is cut under 16 columns; then the title is cut down to
nothing (the selected row names the epic); then the epic in motion elsewhere,
then the executing refs, then the state word. The machine count and the key
are never cut. At 60 columns the heading of an epic in motion is `Behaviour
Laun… · in motion · machine 1 of 3 · m next`; the ref is there from 80.

**Tab stops on it.** Behaviour is a section in the tab order, between the
Board and the Fleet, whenever a machine is drawn there (the one line saying a
epic has no machine is not a stop, and the arrows pass the section by: it has
no rows). Tab moves the focus from the Board's list to the machine without
leaving the Board's box: the box keeps the focus colour, its list gives way to
one row for the epic the machine belongs to, the divider row carries the
heading, and the machine is drawn whole. `3` does the same from any section. This takes the screen over the whole
width, two columns or not, and the other sections are their heading lines.

```text
── 1 Waiting ───────────────────────────────────────────────────────────
╭─ 2 Board  1 epic · 1/3 tickets done ─────────────────────────────────╮
│     Share a note by email  in motion  ████▓▓▓▒▒▒ 1/3                 │
├─ 3 Behaviour  Share a note by… · in motion · TDM-2 · machine 1 of 1 ─┤
│ app / the send form  2/5 built · 2 being built                       │
│ …the machine, its tickets' lines and the legend, whole…              │
╰──────────────────────────────────────────────────────────────────────╯
── 4 Fleet  1 agent · 1 working ────────────────────────────────────────
── 5 Recent ────────────────────────────────────────────────────────────
── 6 Rules ─────────────────────────────────────────────────────────────
j/k scroll · h/l machine · p epic · tab/1-6 section · q quit
```

| key | with Behaviour focused |
| --- | --- |
| `j` `k` (and the arrows) | scroll a machine taller than the room left; the heading stays, and the last row says `… 6 more lines · j/k scroll`, or `the end · k scrolls back` |
| `l` `→` `m` | the next machine of the epic, wrapping |
| `h` `←` | the one before, wrapping |
| `p` | open the epic whole, on the Board |
| `tab` `shift-tab` | the Fleet, the Board |

The epic shown is the one that was on screen when the focus arrived, and it
stays while Behaviour has the focus, whatever a board read does to the
selection elsewhere. When that epic loses its machine or leaves the board, the
focus goes back to the Board.

**Which epic.** Only epics that carry a chart count (the epic's own body, or
one of its tickets). In order:

1. The epic the selection is on: an epic heading or one of its tickets on the
   Board while the Board has the focus (or the ticket open there in full), or
   an epic's row, or a ticket of an epic, under Waiting.
2. Else the newest epic in motion: a ticket of it is executing, which is what
   the Board means by it (Board, above).
3. Else the first epic waiting for approval (proposed), in board order.
4. Else the newest epic with work not finished.

A selection on a todo, on a ticket outside an epic or on an epic with no chart
picks nothing, so the next rule answers: while an agent is working a charted
epic, its machine is what is drawn. The Board's selection starts on that
epic's executing ticket, so the first rule gives the same epic until the
selection is moved to another charted epic. When no epic is left that carries
a chart and has open work, no machine is drawn; a finished one is drawn only
while the selection is on it, and its heading says `finished`.

**An epic with no state machine.** When the board has open work and none of its
open epics carries a chart, the section is one heading line that says so, for
the epic the four rules above pick among the open epics:

```text
── 3 Behaviour  Deployments · no state machine in this epic ──
```

It is there so that a missing machine is not taken for a missing section: the
epic's tickets were proposed with no `Statechart:` block (`epic_propose` tells
the agent that proposed them, STATECHART.md). The line gives way as the
heading line does (below), and on a screen under 20 rows it is left out. The
epic itself says the same: `no state machine` in its counts and under `HOW IT
WILL BEHAVE`. A board with no open epic shows nothing, as before.

**Which machines, in what order.** The machines the epic's tickets change, in
the epic's order, each on what is built (the `App chart` tab) with the epic's
ticket numbers on what each ticket adds, changes or removes, and under it one
line per ticket. Then the epic's own charts, one each, marked `the epic's own
chart`. Until the epic's text is read its charts are counted from the board
row and say `reading it…`. A ticket whose chart has an error is in no machine;
a yellow line under every machine of its epic names it.

**`m`** shows the next machine and goes back to the first after the last. The
position belongs to the epic: when another epic becomes the one shown (the
selection moved, an epic was proposed or finished), it starts at its first
machine, and so does the old epic when it is shown again. `m` works from every
section of the main view. With an epic open it does nothing: the epic draws all
of them.

**Where it is, and what gives way.** Under the Board. From 120 columns it is a
band across the whole width, between the two columns and Recent. The section
never costs the card anything, and the Board keeps 8 rows of its list beside
it. This is the same for every epic shown, in motion or not:

| The screen | What Behaviour is |
|---|---|
| The Board has the focus. | Inside the Board's box, under its list (below). The Board keeps its heading and 8 rows of list, or its whole list when that is shorter, scrolled so the selected row is among them; the machine has every row left. Whole when it fits there, and the Board's list then has the rows the machine does not use. The list is drawn in blocks (a ticket over two lines, a blank line above a heading), so when it shows fewer rows than it was given it gets up to two more, off the machine. |
| The Board has the focus and the machine is taller than the rows left. | Its first lines, cut at the bottom, with a last dim line counting the rest: `↓ 12 more lines · tab to Behaviour, then j/k scrolls`. Tab moves the focus to Behaviour, which takes the screen and scrolls (above). |
| Another section has the focus (Waiting, Recent). Room for the whole machine with the card at its fullest, the Fleet at its own size and one row of Recent. Rules and the Board's summary shrink to their heading lines for it; Recent's other rows and the Fleet's spare rows go to it. | The machine, whole. |
| The same, and the machine is taller than that room. | Its first lines and the counting line, as above. The Board's summary stays beside it while the summary is no more than its heading and 8 rows and four lines of the machine still fit; else the summary is its heading line. |
| Fewer than four lines of the machine would fit beside what the rows above keep. | Its heading line, which still names the epic, its state, the machine and the key; `m` still moves. |
| Not even one spare row: the heading line would cost the card a block, the sections under it their rows, or another heading its place. | Not drawn. The screen is exactly what it is without the section. |
| A ticket is open in full on the Board. | Its heading line: the ticket has the room. |
| In one column, the Fleet, a session or Rules has the screen. | Its heading line, with the other headings. (In two columns the Fleet takes only its own column, and the band is as above.) |
| An epic is open. | Not drawn: the epic draws every machine. |

In two columns the same rules size the band: with the Board focused its
column keeps the Board's heading and 8 rows of list, the Fleet's column is
never under the Fleet's own size, and a machine taller than the rows under
them is cut the same way.

**It belongs to the Board.** The machine drawn is the one of the epic selected
on the Board, so with the Board focused the two share one box and one focus
colour: the list, a divider row with Behaviour's heading, then the machine.

```text
╭─ 2 Board  2 epics · 2/4 tickets done ────────────────────────────────╮
│ › ▾ Share a note by email  in motion  ████▓▓▓▒▒▒ 1/3                 │
│     TDM-1  ● done       Open the form                                │
│     TDM-2  ● executing  Send it  send-worker · 12m                   │
│     TDM-3  ● ready      Retry a failure                              │
├─ 3 Behaviour  Share a note by… · in motion · TDM-2 · machine 1 of 1 ─┤
│ app / the send form  2/5 built · 2 being built                       │
│ …the machine of the selected epic…                                   │
╰──────────────────────────────────────────────────────────────────────╯
```

Move the selection to another epic and the machine under the divider is that
epic's. In two columns the machine stays a band over the whole width (half a
column would make most machines fall back to the list form); its frame takes
the focus colour while the Board has the focus, with no mark of its own. With
another section focused Behaviour is its own box or heading line, as the table
says.

A machine is never drawn narrower or smaller to fit: it is whole, or its first
lines with the rest counted, or its heading. In a narrow
split a large machine is drawn as a list (`Drawn as a list: the diagram does
not fit 56 columns.`), as the epic and the app chart draw it there.

A board with no charted epic draws nothing and is the screen it was before. A
`--once` snapshot does not have the section.

From 150 columns the side column also shows the machine in flight, in short,
one line per state (The side column, above). The main column keeps its full
drawing, so on the default screen the machine in flight shows both ways. Under
150 columns, with something open in full, the strip shows it on one line (The
strip, above).

## Fleet

On the live screen the Fleet takes Working's place: one card per agent, with
what it did on the board, one line per fact, newest at the bottom.

```text
╭─ ■ orchestrator · opus 5.5 ─ planner ─╮ ╭─ ● worker-receipts ─ TDM-13 ─╮
│ ● epic_propose "Billing"              │ │ ● task_claim TDM-13          │
│   └ 6 tickets                         │ │   └ claimed                  │
│ ● worker-receipts joined              │ │ ● task_progress "mailer wir… │
│ ⠋ queue_wait epic                     │ │ ⠋ task_progress "wired the … │
│   └ waiting 2m                        │ ╰──────────────────────────────╯
```

- **Who gets a card.** An agent holding a claim, holding the queue open
  (`queue_wait`), or with a fact or roster activity in the last 30 minutes.
  Registrations older than that, with nothing since, get none. When not all
  fit, live claims stay first, then stalled ones, then waits, then the most
  recent; the bottom border says `and N more`.
- **Layout.** From 100 columns: the planner's card on the left, 45% wide (the
  planner most agents registered under), the other cards two per row beside
  it, each row's cards the same height, the planner's as tall as the grid.
  With no planner, two per row, three from 140 columns. Under 100 columns,
  one card per row, 3 lines each. Focused, the Fleet takes the screen and its
  cards grow. On the two-column screen the Fleet's column is its width (under
  100 columns: one card per row) and the cards share its height, up to 12
  lines each.
- **A card.** The top border has a dot in the agent's colour (a square for the
  planner), its name and model, and on the right what it holds: a ticket ref,
  `stalled`, `planner`, `queue` (waiting on the queue) or `idle`. A ticket
  ref is followed by the minutes the claim has been held, the minutes since
  its last report (from 5) and `slow` in the warning colour, as the server
  sends them: `TDM-1 42m · quiet 11m · slow`. The server calls a ticket slow
  when it has been held longer than twice the median of its epic's finished
  tickets (with 3 or more finished), else longer than 45 minutes. On a narrow
  card these go in this order: the held minutes, the quiet minutes, `slow`,
  leaving the ref alone. A server too old to send them gives the ref alone.
  Each fact is
  the call that made it, with its result indented under it: `task_claim
  TDM-33` `└ claimed`, `task_progress "note"`, `task_complete TDM-29` `└
  b19f04e` (a commit hash in the result, else its first line), `task_claim`
  `└ claimed: false · held by …` (refused), `task_review` `└ pass` or `└
  changes requested`, `epic_propose "title"` `└ 6 tickets`, `task_propose
  TDM-9`, `canvas_connect executor` `└ under orchestrator`, `lease lapsed
  TDM-14`, `queue_wait` `└ waiting 4m`. A ticket the server stopped because
  its agent went quiet reads `stopped TDM-7` `└ no report for 30m` in red, in
  place of `task_complete TDM-7` `└ failed`. On the planner's card each agent that
  registered under it is a line in that agent's colour: `worker-pdf joined`.
- **Motion.** A new fact enters at the bottom in bright text and settles after
  1.5 seconds; the newest line is normal text and the older ones dim. When the
  card is full the oldest lines scroll off the top. A live agent (holding a
  claim still reporting, or waiting on the queue) has a spinner on its newest
  line. A stalled agent's card is dim, with no spinner. The screen draws again
  every 125 ms only while a spinner is on screen, a line is settling or a Board
  row is marked, and writes only the rows that changed; with no live agent and
  nothing settling there is no timer but the activity strip's, at its next
  5-second step while it shows anything.
- **Keys.** `j` and `k` move between cards; the selected card's border is the
  accent, with `›` before its name. `i` opens the ticket it holds. `w` opens
  the agent's own session (below). On a launched process, `o` opens its log
  and `T` stops it (Launched processes, below). With a keeper on the board its
  line is the first thing `j` and `k` reach, above the cards (The keeper,
  below).

What a card can show is what the server records. Per agent, the roster: name,
role, model, the agent it registered under, when it registered, its newest
activity, and an open `queue_wait`. Per fact, the task and epic rows the board
read already holds: proposed, approved (while still approved), rejected,
claimed (the claim's start), completed with its result or error, and every
progress note with who wrote it. From the websocket: the same facts as they
happen, plus the ones no row keeps (a refused claim, a lapsed lease, work sent
back, a release). Calls that change nothing on the board leave no fact with a
name on it, so no card shows `queue_next`, `board_status`, `context_get`,
`task_get` or `task_find`, and nothing the agent says. A wait that starts or
ends shows on the next board read.

### Watching an agent

`w` on a Fleet card opens that agent's Claude Code session in the Fleet's
place: over the whole screen under 120 columns (the other sections shrink to
their heading lines), in the right column from 120. One line per step, newest
at the bottom, following as it goes:

```text
╭─ Session  worker-receipts · following ─────────────────────────────────────╮
│   session · in shop · sonnet 5.5                                             │
│   ↑ 3 earlier lines · k scrolls back                                         │
│ ▸ Read apps/shop/src/mail.ts                                                 │
│   └ result · 43 lines  import { Resend } from 'resend';                      │
│ ▸ Bash pnpm --filter shop test                                               │
│   └ error · 2 lines  FAIL test/receipts.test.ts                              │
│   The webhook fires before the invoice row commits. Moving the send after t… │
│ ▸ mcp__tandem__task_progress TDM-13 · mailer wired, tests pass               │
╰──────────────────────────────────────────────────────────────────────────────╯
```

- The first line says which file it is (`session`, or `subagent` and its type
  and description), the project folder and the model it last named.
- Each step is one line: what the agent wrote, `prompt` and the prompt it was
  given, `▸` with a tool call and its target, or `└ result` (`└ error`, red)
  with the result's size and first line. Long lines are cut.
- `k` scrolls back and the heading says `scrolled back`; new steps then keep the
  view where it is, and the last line says how many are newer. `G` jumps to the
  newest and follows again. Esc goes back to the Fleet, on the same card.
- At most 2000 steps are held; `… earlier activity not shown` marks the cut.

What it reads: `GET /api/canvas/agents/<id>/transcript`, with the canvas token,
as the roster is read (the server answers it in local mode only, from the agent's
Claude Code file on the server's machine). It opens on the last 100 steps
(`?tail=100`), then asks for what is new (`?after=<offset>&transcript=<id>`)
every 1.5 seconds, one request at a time: the next waits for the answer. A page
that says there is more is read again at once. When the agent moved to a newer
file, it opens again on that file's last 100. The timer runs only while the
session is open and stops the moment it closes, on a board switch and on quit;
it adds nothing to a board read.

When there is nothing to show, it says why instead of an empty box:

| Case | It says |
|---|---|
| The agent is on another machine, runs in another tool, or has not connected from a Claude Code session | No Claude Code session on this machine names it, and that it looks again every 4 seconds while open. When the agent declared a model that is not Claude, that it is probably not a Claude Code session. |
| The card's agent is not in the roster (a holder that never registered) | It is not registered on this board, so there is no session to look up. No request is made. |
| The server is not in local mode (`transcripts_local_only`), has sessions turned off (`TANDEM_TRANSCRIPTS=off`, `transcripts_disabled`), or no longer has the agent (`agent_not_found`) | That, in one line. Nothing more is read. |
| A read failed (the server is down) | The failure, in yellow above the steps it already has, and it tries again after 5 seconds. |

A session can hold anything the agent read, secrets from files and tool output
included. The pane shows only what the server already serves to the local
owner, and keeps it in memory only: nothing of it is written to disk, to a log
or to the footer, and it goes when the view closes. Escape sequences and other
control characters are taken out before a line reaches the terminal.

### Launched processes

A process that `agent_launch` started on this board shows in the Fleet: on its
agent's card when the pane can tell which agent it is, else as a row of its
own under the cards. A board with no launches draws as it did before, and
costs one `stat` of `launches/<CODE>/state.json` per board read. The tool, its
limits and the state file are in [LAUNCH.md](LAUNCH.md).

```text
│ ╭─ ● tdm-13-worker · sonnet 5.5 ────── TDM-13 stalled ─╮ │
│ │ ● task_claim TDM-13                                  │ │
│ │   └ claimed                                          │ │
│ │ ● task_progress "reading order.ts"                   │ │
│ ╰─ claude · exit 1 · exited without completing ────────╯ │
│ ╭─ ● tdm-12-worker · gpt-5-codex ─────────── TDM-12 ─╮ │
│ │ ● task_claim TDM-12                                  │ │
│ │   └ claimed                                          │ │
│ │ ⠋ task_progress "wired the refusal codes"            │ │
│ ╰─ codex gpt-5-codex · alive 7m ───────────────────────╯ │
│   ◌ TDM-14  claude  starting  tdm-14-claude-9c1e         │
```

- **On a card.** The bottom border names the harness, the model it was
  launched with (dropped when the card is narrow) and the process's state. It
  takes no row from the card.
- **A row of its own.** `◌`, what it was launched for (the ticket ref, or
  `epic "title"`), the harness, the state, and the launch's name when it
  fits. `✗` in red when the process ended and left work open. At most 4 rows
  (8 with the Fleet focused); the ones that left work open first, then the
  live ones, and the selected row always. The rest are counted in `and N
  more`.
- **The state.** `starting` (no pid yet), `alive 7m` (since it started),
  `stopping` (stop was asked and it has not ended), `exit 0` / `exit 7`,
  `ended SIGKILL` (ended by a signal), `stopped` (ended after a stop, no exit
  code seen), `ended` (gone, exit code not seen), `not started` (it could not
  be started; the error follows).
- **Stalled.** `alive 26m · stalled`, in the accent tone: the process is
  running and the claim on its ticket has outlived its lease with no
  heartbeat. It is the flag the ticket's Working row calls `stalled` and
  `board_status` calls `staleClaim`. It is worked out on each read and is a
  label only: nothing is stopped or released. A heartbeat takes it away.
  `stopping` is in the accent tone too.
- **Ended with work open**, in red, and the card is drawn before the others:

  | It says | When |
  |---|---|
  | `exited without claiming` | The process ended and its ticket is still `approved`, with no claim or progress note from its agent. |
  | `exited without completing` | The process ended and its agent still holds the ticket, or the ticket is back to `approved` after that agent worked it. |
  | `ticket still executing` | The process ended, the ticket is `executing`, and the pane cannot tell which agent the process was. |
  | `exited with N tickets open` | A child orchestrator ended with tickets of its epic still `approved` or `executing`. |

  A newer launch for the same ticket or epic takes these over: the older one
  shows only how it ended. The heading counts them: `1 exited early`.
- **How long it shows.** A live process always. One that ended with work open,
  for 24 hours or until the work closes. One that could not be started, for 24
  hours. Any other, for 30 minutes after it ended.
- **Which agent a process is.** The state file does not record it, so it is
  worked out from the roster, by the one rule `board_status` also answers from
  (`launchStandings` in `launch/status.ts`). The pane shows a process on a card
  only when exactly one agent fits and that agent fits no other process, and
  `board_status` names its `agent` only then. For a ticket: the
  agent registered under the launcher, during the process's life (5 seconds'
  slack either side), that holds the ticket or has a claim, progress note,
  completion or release on it. For an epic: the planner registered under the
  launcher during the process's life; with several, the one whose own agents
  worked that epic's tickets. Anything less sure stays a row of its own. So a
  worker that has registered but not claimed yet is a row until its claim
  shows, and two child orchestrators launched together stay rows until their
  workers touch their tickets.

`o` opens the tail of the selected process's log in the Fleet's place, as `w`
does a session:

```text
╭─ Log  tdm-12-codex-3f9a · following ───────────────────╮
│   TDM-12 · codex gpt-5-codex · alive 7m · pid 4242       │
│   /Users/you/.tandem/launches/MRH2JLK8/tdm-12-codex-3f9… │
│   ↑ 22 earlier lines · k scrolls back                    │
│   reading src/gate/refusal.ts                            │
│   wired the refusal codes                                │
╰──────────────────────────────────────────────────────────╯
```

- The first line says what the process is for, its harness, its state and its
  pid (the model and the pid are dropped when the line is too narrow); the
  second, the log file.
- Only the end of the file is read: its last 64 KB, from the first whole
  line, and the newest 1000 lines of that are kept. `… earlier output not
  shown` marks the cut. The file is checked every second while the log is open
  (one `stat`; it is read again only when its size or change time moved), and
  the timer stops when the log closes, on a board switch and on quit.
- Escape sequences (colours, cursor moves, window titles, links) and control
  characters are taken out before a line reaches the terminal. A line
  redrawn with carriage returns shows its last state, a tab is two spaces, and
  a run of blank lines is one. Long lines are cut.
- `k` scrolls back and the heading says `scrolled back`; new lines then keep
  the view where it is. `G` follows the newest again. Esc goes back to the
  Fleet, on the same card or row.
- `No log file yet.`, `Nothing written to the log yet.` or `Could not read
  the log:` and the reason, when there is nothing to show.

`T` stops the selected process when it is alive. It asks first, in the footer:

```text
Stop tdm-12-codex-3f9a and the processes it started. No ticket is closed.
y stop · any key cancels
```

`y` sends it SIGTERM, and everything it started too; any other key, Esc
included, cancels. Nothing on the board is closed for it: a ticket it holds
stays executing until another agent claims it, which works once its claim has
had no heartbeat for about 15 minutes, or until the server fails it for going
quiet (Recent, below). The footer then says what
was done (`Not stopped:` and the reason when nothing was), the card or row
says `stopping`, and the next read shows how it ended. Stopping is an owner's
act like approving: it is refused where the terminal check fails (Limits,
below), and the hint then does not offer it.

A log can hold anything the process printed. It is read from this machine's
disk, kept in memory only while the view is open, and never sent anywhere.

### The keeper

A keeper is the process `tdmcli keep` runs for one board: it starts a
worker for each ready ticket and starts a dead worker's ticket again (three
starts per ticket at most, unless it was started with another limit), with no
agent session alive. When the board has one,
the Fleet's first row is its line, above the cards and the launched
processes. The pane only shows a keeper and stops one. Nothing in it starts
one.

```text
╭─ 4 Fleet  3 agents · 2 working · 2 launched · keeping ─────╮
│ › ◆ KEEPING  Keep: a run goes on wit…  2h 14m  until 06:00 │
│ ╭─ ■ keeper ─────────────────────────────────── planner ─╮ │
```

```text
╭─ 4 Fleet  keep stopped · 3 agents · 2 working · 2 launch… ─╮
│ › ◇ KEEP STOPPED  drained: nothing left to do  12m ago     │
│     ✗ TDM-52  needs you: started 3 times  o log            │
│ ╭─ ■ keeper ─────────────────────────────────── planner ─╮ │
```

- **`KEEPING`.** The keeper's file has no `stopped` and a process with its pid
  exists. Then what it covers (`the board`, or the epic's title, cut to the
  room the rest of the line leaves), how long it has run, and `until 06:00`
  when the run has a time limit: this machine's time, with the date (`until
  Dec 5 06:00`) when the limit is more than a day away. Right after you stop
  it the line ends in `stopping`, until the keeper has written why it
  stopped.
- **`KEEP STOPPED`.** Then why, and how long ago (dropped when the line is too
  narrow):

  | It says | When |
  |---|---|
  | `drained: nothing left to do` | Nothing was ready and nothing was in flight. |
  | `time limit reached` | Its `until` was reached. |
  | `stopped by you` | It got SIGINT or SIGTERM: `T` here, Ctrl-C in its terminal, or `kill`. |
  | `one tick` | It was started with `--once` and made its tick. |
  | `died: no reason recorded` | Its process is gone and its file does not say `stopped`: it was killed outright, or the machine went down. It says `last tick 12m ago`, the last sign of it. |

- **How long a stopped keeper shows.** For 24 hours after it stopped (one
  that died: after its last tick), and for as long as a ticket it gave up on
  still needs you. After that the line is not drawn.
- **A ticket it gave up on**, one red row under the line: `✗`, the ticket's
  ref and `needs you: started 3 times`. The keeper started a worker for it as
  often as it may, each one ended without finishing it, and it starts no
  more: the ticket is left as it is, for you. The row goes when the board has
  the ticket as done, failed or rejected. `o log` is named when the last
  worker's log is one of this board's launch logs: `o` on the row opens it in
  the log view a launched process has (above), and `i` opens the ticket on
  the Board. At most 4 rows (8 with the Fleet focused), the selected one
  always; the rest are counted in `and N more`.
- **The heading.** With the counts: `keeping`, or `keep stopped` for one that
  stopped and needs nothing from you. When it needs you, the heading says so
  first, in yellow, so a narrow heading keeps it: `keep stopped` for one that
  died or stopped with a ticket it gave up on, `1 needs you` for one still
  keeping that gave up on a ticket. The heading is what shows of the Fleet
  while another section has the focus.

Whether a stopped keeper is still shown, and which tickets still need you, is
the rule `board_status` reports its `kept` block by (`keptOf` in
`keep/status.ts`), read against the tickets the pane already holds.

What it reads: `launches/<CODE>/keep.json` in this machine's data directory,
where and when the launches are read (each board read, and the slow clock).
A board with no keep.json costs one `stat` and nothing is read. With one, the
file is read again only when its size or change time moved, and a keeper that
has not stopped has its pid probed (signal 0) each time, so one that died
says so within a tick. No request is made for it.

`T` on the line of a keeper that is alive stops it. It asks first, in the
footer:

```text
Stop the keeper (pid 4100). The workers it started keep running.
y stop · any key cancels
```

`y` sends it; any other key, Esc included, cancels. After that no ready ticket
is started and no dead worker's ticket is started again, until a keeper is
started with `tdmcli keep`. SIGTERM goes to the
keeper's pid and to nothing else: not to its process group, and not to a
worker. Before it is sent, keep.json is read again and must still name that
pid and not say `stopped`, a process with the pid must exist, and one `ps`
call must not show that the process started more than 10 seconds after the
keeper wrote when it started: a process that did got the pid after the keeper
ended, and is left alone (the line then reads `KEEP STOPPED  died: no reason
recorded`). When `ps` gives no answer the signal is sent, as for a launched
process. The footer says what was done, or `Not stopped:` and the reason. The
keeper writes `stopped` itself and the line reads `KEEP STOPPED  stopped by
you` on the next read. Stopping is an owner's act like approving: it is
refused where the terminal check fails (Limits, below), and the hint then
does not offer it.

## Recent

One row per landing or check: the fires one ticket's landing (or one
`tdmcli check`) made at one moment are one row. Each row reads as the outcome,
then the ticket, the repo, and the rule's sentence in quotes. A check has no
ticket: in the ticket's place the row names the thing the check refused or
asked about, and its branch: `commit on main` (a staged check), `uncommitted
work on main` (a working-tree check) or `range main..feature`.

The tickets the server stopped because their agent went quiet are rows too,
in the same list, newest first: `TDM-9 stopped: no report for 30m` and the
ticket's title. The server fails a ticket 30 minutes after its last report
(the 15-minute claim lease and 15 more, `TANDEM_STALE_GRACE`), and the keeper,
when one runs, can start it again.

```text
  2m ago   refused  commit on main            shop      "Use the Factory SDK, not the Claude API."
  8m ago   allowed  TDM-31                    notes-31  by 2 rules
  10m ago  TDM-9 stopped: no report for 30m  Send receipts
  40m ago  refused  TDM-29                    notes-29  "Use the Factory SDK, not the Claude API."
  1h ago   asked    TDM-27                    notes-27  (gone) ask-new-host
```

Shrunk to its heading, the section counts them: `5 Recent  3 landings`, or
`1 landing · 2 checks` once checks have fired, and `· 1 stopped` for the
stopped tickets.

- The word is the landing's outcome, from the strongest verdict among its fires:
  `refused` (a deny rule), `asked` (an ask rule), `allowed`.
- Several rules with that verdict: an allowed row says `by N rules`; a
  refused or asked row quotes the first and adds `and N more`. A rule with a
  weaker verdict that matched the same landing is counted after it, dim
  (`· also 1 allow rule`).
- A rule retired since shows `(retired)` and its sentence; one in
  neither list shows `(gone)` and its id. When the rules file cannot be read,
  the id alone.
- Refused and asked rows are bold, in red and yellow; allowed rows are green
  and dim.
- Below 80 columns the sentence goes on a second line, under the rest.

`i` on a row lists every rule that fired on that landing or check, with its
verdict, id and sentence; for a check it names the thing checked and its
branch. On a stopped ticket's row it shows the ticket and `Stopped  by Tandem,
<time>: no report from <agent> for 30m`. A row is marked `new` while any of its fires is (see Alerts).

## Rules

Every rule in the rules file that the gate reads. Deny rules first, then ask,
then allow; within each, the newest first by the date the rule was written. A
rule written by hand with no date comes after the dated ones, and rules with the
same date go by their place in the file, the later one first.

With the focus, the retired rules follow, under a dim heading of their own
with a count (`Retired  2 · not enforced`), the most recently retired first,
dim. `j` and `k` move through the active rules and on into the retired ones:
one selection covers both lists. A rule retired more than once shows once, as
its newest retirement.

The heading counts them by verdict, each in its colour, and the retired ones:
`6 Rules  2 deny · 2 allow · 1 retired`. One row per rule: the verdict, the
sentence in quotes (cut to fit), where it applies (`every repo`, or the repo,
blue) and how many times it has fired. Hits and the last fire are counted from
every recorded fire, the way `tdmcli rules` counts them, not only the 20
that Recent shows.

Without the focus the section is its heading and its first 3 rows, then `and N
more`. With the focus (tab to it) it takes the screen: the other sections
shrink to their heading lines, and the selected rule is shown in full under the
list without a key, in labelled blocks:

```text
  ┌ "Use the Factory SDK, not the Claude API."
  │ DENY  refuses a landing it matches, and the agent is shown this sentence
  │   f makes it an ask rule: a landing it matches parks with a question for
  │     the owner
  │   x retires it. Anything it matches will no longer be refused in any repo,
  │     and may be asked about instead.
  │
  │ APPLIES
  │   in every repo, for every agent
  │
  │ MATCHES
  │   adding @anthropic-ai/sdk to a manifest or importing it
  │
  │ EXAMPLE
  │   package.json
  │   + "@anthropic-ai/sdk": "^0.30.0",
  │
  │ WRITTEN
  │   by owner on 2026-11-29 (4h ago)
  │
  │ FIRED
  │   2 times, last 40m ago (2026-11-29)
  │   last stopped TDM-29 in notes-29
  │
  └ In a terminal: tdmcli rules drop factory-sdk
```

| Block | Holds |
|---|---|
| Sentence, verdict and keys | The rule's sentence in quotes, bold; the verdict in its colour and what it does to a landing; under it, one line per key that acts on the rule, the key in bold. |
| Applies | Every repo, or the repos by folder name, plus any paths it is limited to (`only to`) or kept off (`never to`). |
| Matches | Everything it catches, in plain words, one line each. |
| Example | The line the rule was tested against, with its file. |
| Written | Who wrote it, when, and the ticket it answered, or for an answer to a check the thing checked, its branch and repo (`answering a commit check on main in shop`). A rule written by hand says the file does not say. |
| Fired | How many times, when last, and the ticket it last stopped, asked about or let through, or the check (`last stopped a commit on main in shop`). |
| Last line, dim | The command that does the same as `x` from a terminal. |

The keys under the verdict line, in order:

| Rule | Keys |
|---|---|
| Active ask | `f makes it a deny rule: a landing it matches is refused`, then `x retires it. Anything it matches will no longer stop to ask.` |
| Active deny | `f makes it an ask rule: a landing it matches parks with a question for the owner`, then `x retires it. Anything it matches will no longer be refused, and may be asked about instead.` |
| Active allow | `x retires it. The next ticket that adds something it matches in that repo will ask again.` |
| Retired | `x brings it back. It is enforced again from the next landing.` |

None asks for a `y`: `f` again switches the verdict back, and `x` on a retired
rule brings it back, so no confirm line is drawn. The footer after each says
the act and the key that takes it back. The hint line on a selected rule lists
the same keys in the same order (`f deny · x retire`, `x bring back`).

A retired rule's view starts with `RETIRED on <day>. Not enforced: the gate
does not read it.` and the rule's old verdict (`was deny ...`), then its keys
and the same blocks as an active rule. Where no key acts, the keys' place
holds the reason instead: a retired rule whose id an active rule now has
cannot come back until that one is retired; a retired entry that is no longer
a valid rule (edited by hand) says so; where the terminal check refuses
(inside a Claude Code session), it says `f and x are off here` (or `x is off
here`) and the reason, and the hint lists neither. In a snapshot (`--once`)
there are no keys, and the last line names the command and the act
(`tdmcli rules drop factory-sdk retires it.`).

On a short screen the blank lines between blocks go first, then the list
shrinks to a window of rows around the selected one (`↑ N more`, `↓ N more`).

### Filtering

`/` opens the one-line prompt as `Filter:`. The list narrows as you type: a rule
stays when its sentence, its id, a repo it is limited to or something it
matches contains the text, ignoring case. It covers the retired rules too. The
heading shows the filter and the count it leaves: `6 Rules  filter: resend · 2 of
7`. Enter keeps the filter, Esc in the prompt clears it, and Esc while browsing
(after `i` is closed) clears a kept one. The selection stays on the same rule
when it is still listed.

### Suggested rules

When the pane runs inside a git repo, Rules also lists, under a dim
`Suggested` heading after the active rules, at most 5 rules worked out from
the things the repo already has (DECISIONS.md, Suggested rules): one ask rule per
kind of thing it has exactly one of, such as `"This repo uses better-sqlite3
for storage. Ask before adding another datastore."` They are not saved and the
gate does not read them. The heading counts them (`2 suggested`).

Selected, one shows in full: its sentence, `SUGGESTED ASK`, `REASON` (the
thing the repo has, and its manifest), the things it would match, its example,
and `KEYS`. Each key acts at once, with no `y` and no confirm line:

- `a` saves it through the same check as `tdmcli rule` (the terminal check,
  then its example must be caught). The footer says `Saved: ask "<sentence>"
  x on it in Rules retires it.` Once saved, the rule is an active rule like
  any other, and the kind is not suggested again while a rule names it.
- `x` records it in `suggestions.json` in the data dir, after the terminal
  check, and it is not suggested again in this repo. The footer says
  `Dismissed in this repo: "<sentence>" It is not suggested again. u puts it
  back.`
- `u`, while that dismissal is the last act of this pane session, takes it out
  of `suggestions.json` again (the same check) and the rule is listed under
  Suggested again.

They are worked out from the repo at HEAD (one `git ls-tree` and one `git
cat-file`, kept for 30 seconds) each time the local files are read, and add no
request to a board read.

### Retiring and bringing back

`x` on an active rule retires it at once, with no `y` and no confirm line,
through `dropRule`, the function `tdmcli rules drop` calls. `x` on a retired
rule brings it back at once through `restoreRule`, the function `tdmcli rules
restore` calls. Both run the terminal check first, as answering does, and
write nothing when it refuses.

After the write the list is read again, the selection stays on the same rule
(now in the other list), and the footer says it and names the key that takes
it back:

```text
Retired: "Allow the dependency resend in notes-31." It will ask again. x on it
under Retired brings it back.
```

`x` on the same rule again is the undo. `u` does not undo a retire or a
restore.

### Switching ask and deny

`f` on an ask or deny rule in force switches it to the other verdict at once,
with no `y`, behind the same terminal check. The entry in the rules file keeps
its place and every other field, its provenance included; only `verdict`
changes. The footer says the new verdict and that `f` switches it back:

```text
Now a deny rule: a landing it matches is refused, from the next landing. f
switches it back.
```

The hint line names the key while such a rule is selected (`f deny` or `f
ask`). An allow rule has no switch, and `f` on a retired or suggested rule
does nothing. `u` does not undo a switch; `f` again does.

### Proposed rules

A rule an agent proposed with `rule_propose` (DECISIONS.md, A rule an agent
proposes) waits on the owner, so it is a row under Waiting, after the
question cards and before the proposed epics and tickets, counted in
Waiting's heading and in the header's `N waiting`:

```text
› rule proposed  ask    "Use the Factory SDK, not the Claude API."  by worker-1
  a saves it · x dismisses it · u puts either back · i shows it in full · f makes it deny
```

The line under the rows names the keys while a proposal is selected and
Waiting has the focus. Each acts at once, with no `y` and no confirm line:

- `a` saves it with the verdict it shows, through `takeProposal`, the save
  path of `tdmcli rules take` and `tdmcli rule` (the terminal check, then its
  example must be caught). Its row leaves Waiting, and the footer says
  `Saved as an ask rule in every repo. u puts it back.`
- `x` dismisses it: it leaves the proposals file and no rule is written. The
  footer says `Dismissed the proposed ask rule. No rule was saved. u puts it
  back.`
- `u`, while that save or dismiss is the last act of this pane session, puts
  it back: the proposal waits under Waiting again and, after a save, the rule
  leaves the rules file with no entry under Retired.
- `f` switches a proposed ask rule to deny, or a deny one to ask, in the
  proposals file. The row, the full view and the replay's wording follow it,
  and `a` then saves the verdict shown. `f` again switches it back. An allow
  proposal has no switch.

`i` shows the selected proposal in full in Waiting's place. Its keys come
first, under the verdict line, then the blocks:

```text
"Use the Factory SDK, not the Claude API."
PROPOSED ASK  not in force: it would park a landing it matches until the owner answers
  a saves it as an ask rule
  f makes it a deny rule
  x dismisses it
  u puts the last act back

APPLIES
...
In a terminal: tdmcli rules take factory-sdk
```

A proposal the check no longer passes (its example is not caught, or a rule
in force has its id) says `cannot be saved` on its row, and its view names
the reason and `x` alone. Where the terminal check refuses (inside a Claude
Code session), one line in the keys' place names the keys it stops and the
reason. The Rules section does not list proposals: its heading counts them
and one dim line says they are under Waiting.

When the rules file cannot be read, the section says so and that every landing
is refused until the file is fixed; the fault, with the bad rule named, is at
the top. No key writes then. The pane never rewrites or repairs the file.

## Answering a question

Questions are grouped into cards, one ticket per card, in the order each ticket
first asked. A question from `tdmcli check` has no ticket: those form one
card per repo and branch (see Questions from a check, below). A card is built downward in blocks, each with an upper-case label:

```text
  ┌ CODE DECISION 1 of 1  TDM-31 Welcome email
  │ in notes-31 · asked 4m ago
  │
  │ NEW  2 things
  │   1  package  resend          package.json:11
  │               + "resend": "^4.0.0",
  │   2  secret   RESEND_API_KEY  .env.example:3
  │               + RESEND_API_KEY=
  │
  │ THE AGENT'S REASON
  │   Sends the welcome email through Resend, the simplest hosted mail API.
  │
  │ ALREADY IN THIS REPO
  │   packages (3): express, zod, better-sqlite3
  │   secrets: none yet
  │
  │ y  ALLOW
  │   Saves 2 rules:
  │     "Allow the dependency resend in notes-31."
  │     "Allow the env var RESEND_API_KEY in notes-31."
  │   Applies in notes-31 only, for every agent and every later ticket.
  │   Matches adding resend to a manifest or importing it; the env var
  │   RESEND_API_KEY in any added line.
  │   This ticket lands on its next try.
  │
  │ n  DENY
  │   Saves 2 rules:
  │     "Do not add the dependency resend in notes-31."
  │     "Do not add the env var RESEND_API_KEY in notes-31."
  │   Applies in notes-31 only, for every agent and every later ticket.
  │   This ticket is refused until the agent takes resend and
  │   RESEND_API_KEY out, and the agent is shown these sentences.
  │
  │ enter  OWN WORDS
  │   The typed text becomes the rule's sentence, word for word.
  │
  └ 1-2 pick one line · i details · u undo
```

| Block | Holds |
|---|---|
| Heading | `CODE DECISION n of m`, the ticket and its title, the repo, and how long ago it asked. |
| `NEW` | Each thing: its number (on a card with several), a kind word (package, secret, service or datastore, host, path, line), its name and `file:line`, and under it the line the diff added, as a `+` line. When a file does not fit beside its name it goes under it. A question an ask rule raised shows that rule's sentence, after `asked by rule`. |
| `THE AGENT'S REASON` | The whole reason the agent gave. One the landing cut mid-word ends at its last whole word with `…`. |
| `ALREADY IN THIS REPO` | The things the repo already has of each kind on the card, or `none yet`. |
| `RULES NEAR THIS` | Rules that name the same thing in any repo: verdict, where it applies, sentence. 4 at most. Only when there are some. |
| `ALLOW`, `DENY` | The rule each answer would save, in quotes, where it applies, and the outcome for this ticket. Allow also says what the rule matches. |
| `OWN WORDS` | The effect of Enter. |
| Last line | The navigation keys: `←/→ next decision` with more than one card, `1-n pick one line` on a card with several lines. |

The rules under Allow and Deny are worked out by the same function that writes
them (`ruleForAnswer`, before anything is written), so the sentence on the card
is the sentence that is saved. When an existing rule outranks any rule an
answer can write, the card says so for that thing instead of promising an
outcome. With a line picked (a number key), Allow and Deny speak of that thing
only, and say which others still wait. Where the terminal check refuses (see
Limits), the choices are replaced by `Answering is off here:` with the reason.

Colours: the name of each new thing is bold bright yellow, the repo is blue,
Allow is green and Deny red, added lines are green, and file paths and labels
are dim. With colour off (`NO_COLOR`, or a snapshot) the labels are still told
apart by being upper case.

`y` or `n` answers every line on the card at once. Press a number first to
answer one line alone. Each answer is written as a rule through the same code
as `tdmcli decisions answer`, so it is asked once. The footer then shows
each rule saved, one line each, with where it applies and its sentence in
quotes, as the rules file holds it:

```text
Allowed in notes-31 only: "Allow the dependency resend in notes-31."
Allowed in notes-31 only: "Allow the env var RESEND_API_KEY in notes-31." u undoes both.
```

Six footer lines at most; past that the last one counts the rest. If nothing
was written, the footer gives the reason.

Enter opens a prompt for an answer in the owner's own words. The typed text
becomes the rule's sentence, exactly as typed on one line: it is what an agent reads when
the rule refuses it. The first words decide the verdict:

| Verdict | First word (or first two) |
|---|---|
| Allow | yes, yeah, yep, ok, okay, sure, fine, allow, go ahead |
| Refuse | no, nope, deny, don't, do not, never, stop, use, instead |

They are matched as whole words, ignoring case and leading punctuation. No model
is called and nothing is matched loosely. When the first words are not on
either list, the pane asks once, in two lines, and keeps the sentence:

```text
Answer: "Payments go through the billing service, so no ticket adds a payment…"
y allow · n refuse · esc cancels
```

The leading yes or no stays in the sentence.

`u` undoes the last answer written since the pane opened, one level: it retires
the rules that answer wrote (as `tdmcli rules drop` does) and leaves the
questions file alone. The ticket asks again the next time it tries to land; for
a card from a check, the next check in that repo and branch asks again.
A second `u` says there is nothing to undo.

### Questions from a check

`tdmcli check` runs the same gate over a diff with no ticket (a commit being
made, uncommitted work, or a range of commits; see DECISIONS.md). The hooks
`init --gate` installs run it before every commit and at the end of every agent
turn, so questions about work done with no board appear here as cards, and the
pane rings for them as for a ticket's. Its questions are asked once per repo,
branch and thing, and the open ones of one repo and one branch are one card. Two repos with a branch of the same name are two cards.
The card has the same blocks, the same choices and the same keys as a ticket's,
with three differences:

- The heading names the repo and branch where a ticket card names the ticket,
  and names the kind of check where a ticket card names the repo.
- There is no agent's reason block: a diff carries no account of the work.
- Allow and Deny give the outcome for the next check, since no ticket lands. The
  rules they quote are the same `ruleForAnswer` rules, scoped to the repo.

```text
  ┌ CODE DECISION 1 of 2  shop on main
  │ uncommitted work · asked 4m ago
  │
  │ NEW  2 things
  │   1  package  stripe             package.json:4
  │               + "stripe": "^14.0.0",
  │   2  secret   STRIPE_SECRET_KEY  .env.example:1
  │               + STRIPE_SECRET_KEY=
  │
  │ ...
  │
  │ y  ALLOW
  │   Saves 2 rules:
  │     "Allow the dependency stripe in shop."
  │     "Allow the env var STRIPE_SECRET_KEY in shop."
  │   Applies in shop only, for every agent and every later
  │   check and ticket.
  │   ...
  │   The next check passes: the commit goes through, or the
  │   agent's turn can end.
  │
  │ n  DENY
  │   ...
  │   The check refuses it until stripe and STRIPE_SECRET_KEY
  │   are taken out, and whoever runs it is shown these
  │   sentences.
```

The kind of check reads `uncommitted work`, `a commit being made (staged)` or
`the commits in main..feature`; a card whose questions came from more than one
kind of check names each. For a card from range checks only, Allow says the
next check of that range passes. The rule an answer writes records the branch
and the kind of check in its provenance where a ticket's records the ticket.

## Approving from the pane

`A` on a proposed epic or ticket row under Waiting, in an open epic, or
on a proposed ticket on the Board, approves it. One ticket is approved at
once, with no question: `M` on it then sends it back to proposed, while nobody
has started it. An epic is asked about first, since approving it starts every
ticket under it:

```text
Approve epic "Board export" and release its 3 proposed tickets
y approve · any key cancels
```

`y` approves; another key cancels. On the Board it is the selected ticket, or the one open in full,
while it is proposed: one of the owner's todos an agent proposed, or a ticket
under an epic that is no longer proposed. A ticket under a proposed epic has
no `A` there: its epic is what is approved. With another section focused the
line under the Waiting rows reads `tab: approve one, or approve on the board`. Approving an epic releases every proposed ticket under it, a ticket
proposed with `requiresApproval` included: one approval per epic.

In an open epic `A` approves that epic while it is proposed. When the epic is
already approved and tickets under it are still proposed (held-back tickets
proposed into it later, or left by a server older than the one that releases
them with the epic, 0.2.1 and before), `A`
approves the epic again, which releases them; the confirm counts them. With
one of the epic's tickets open in full, `A` approves that ticket alone.

### Tickets held back under one epic

A ticket proposed with `requiresApproval` that is not under a proposed epic is
a card under Waiting (`TICKET DECISION`). Two or more of them under the
same epic are ONE card, for the epic, so an epic is one decision however many
of its tickets were held back:

```text
  ┌ EPIC DECISION 1 of 1  Deployments: scheduled policy runs
  │ 6 tickets held back before any work · the epic is approved · nothing is written yet
  │
  │ DESCRIPTION
  │   A customer sets up a deployment in the console: a model, an
  │   instruction, robots and a schedule.
  │
  │ HELD BACK  6 tickets
  │   TDM-29  Schema for groups, deployments and runs
  │           its proposer asked
  │   TDM-30  Control plane: robot group routes
  │           ask names a new dependency: croniter
  │   ...
  │
  │ y  APPROVE THE EPIC
  │   Approves the epic: all 6 go to the ready queue and agents can
  │   start them. No rule is saved.
  │   To approve or reject one ticket by itself, open the epic (i)
  │   and use A or X on it.
  │
  └ i the epic
```

| Block | Holds |
|---|---|
| Heading | `EPIC DECISION`, the card's place in the sequence, the epic's title; then how many tickets are held back and the epic's state. |
| `DESCRIPTION` | The first paragraph of the epic's body. Left out when the epic has no body or the screen is short. |
| `HELD BACK` | One line per ticket, and under it the reason it waits: the first thing that tripped (`ask` or `deny`, with `+n more`), or `its proposer asked`. A short screen lists the first few and names the rest by ref. |
| `y` | Asks `Approve epic "Deployments: scheduled policy…" and release its 6 proposed tickets` over `y approve · any key cancels`, then `y` approves the epic. The server releases every proposed ticket under it. `Y` is `y` here. |
| `i` | Opens the epic in full. There `A` or `X` on a ticket open in full approves or rejects that ticket alone. |

There is no `n` on this card: an epic is rejected one ticket at a time, each
with its own reason. The heading of Waiting counts it as `1 epic with 6
held back`. One held-back ticket under an epic, and any under no epic, keeps
the card it had (`y`, `n`, `Y`, `N`). Its `y` and `Y` ask first, in two
lines; `Y` counts the rules it saves, whose sentences stay on the card:

```text
Approve TDM-91 and save an allow rule in shop
y approve · any key cancels
```

`N` takes a reason, then asks `Reject TDM-90 and save its reason as 4 deny
rules in shop` over `y reject · any key cancels`.

It works only in local mode. After `y` the pane, in this order:

1. runs the terminal check (below). If it refuses, no request is made;
2. reads `/api/config` again. Anything but `local: true` refuses, with no
   other request;
3. loads the board page, `/c/<code>`, for the owner cookie the server hands to
   whoever loads it;
4. calls `POST /api/canvas/actions/<id>/approve` with the canvas token and that
   cookie, as the owner, and without the agent marker (`X-Tandem-Agent`) the
   gateway normally sends on every call.

The cookie is held only for that one call. It is never stored, printed or
logged. The server's answer, or its refusal, is the footer line, and the board
is read again to show the server's state.

The trade-off: in local mode any process on this machine can already get that
cookie by loading the board page, and so approve. This does not add that power.
It gives it a terminal command, behind the terminal check (and, for an epic, a `y`).

## Rejecting from the pane

`X` on a proposed epic or ticket (its row under Waiting, its heading or
row on the Board, the ticket open there in full, or in an epic) asks for a
reason first. The line over the prompt names the thing being rejected and the
reader of the reason. An empty reason does nothing and the prompt stays open; Esc
cancels.

For one ticket, Enter on the reason rejects it. Nothing is asked after it: the
agent that proposed it gets it back with the reason and can change it and
send it again, and `M` on it later re-proposes it.

For an epic, Enter on the reason asks first, in three lines: the epic and the
reason, the part left alone, then the keys:

```text
Reject epic "Billing", reason "Refunds first."
Only the epic is rejected: its 3 tickets stay proposed.
y reject · any key cancels
```

That is what the server does: rejecting an epic moves the epic alone, and its
proposed tickets then show under Waiting, one row each. `y` rejects;
another key cancels and nothing is sent.

The reason is sent as
typed, trimmed, with any control character replaced by a space, 500
characters at most. The server stores it on the epic or ticket and its audit
trail; for a ticket, an agent waiting on the queue is woken with it.

It takes the same steps as approving, in this order: the terminal check; a
fresh `/api/config` that must say `local: true`; the canvas token; one read of
`GET /api/canvas/actions/<id>`, and anything but `proposed` refuses (the
server would also reject an approved ticket nobody has claimed, and the pane
rejects proposals only); the board page for the owner cookie; then `POST
/api/canvas/actions/<id>/reject` with `{"reason": "..."}`, the canvas token and
the cookie, without the agent marker. A step that refuses makes no later
request, and the cookie is held only for that one call.

The pane stays where it was, and the board is read again. The footer names the
rejected epic or ticket and repeats the reason, or gives the server's refusal
in its own words. Only proposed work is offered: there is no reject of approved or claimed
work. `M` on a rejected ticket or epic re-proposes it (Moving, below).

## A rule from a correction

A reason typed with a rejection is read by one agent once. To make it hold
for every agent from now on, the footer after a rejection that went through
(one ticket, an epic, or a batch), or after a send-back with a note (`send back
to proposed`, `reopen to proposed`, `reopen to the queue`, an epic's `reopen`
or `retire`), ends with:

```text
R turns the reason into a rule the gate enforces: pick its match, and see the
commits it would have caught first.
```

The offer goes with that footer. It is not made after `N` on a held-back card,
which saves its rule already.

`R` opens a short form, one step at a time, in the footer:

1. The sentence, in the prompt, starting as the reason: an agent the rule
   stops reads it. Edit it, then Enter.
2. The thing to match, numbered, from the rejected or sent-back work: the
   dependency names and env names its text names (read the way the proposal
   check reads them), hosts, file paths, and for finished work sent back the
   files its landing changed (read with git from the commit its result names,
   when the pane runs inside that repo; when it cannot, the form says so and
   offers the text's only). Or `l`, a typed line pattern: a regular
   expression an added line must match (`useEffect\(`), then the paths it is
   kept to (`src/**/*.tsx`; Enter with none for every file), then a line it
   must catch, which starts as the pattern's literal text.
3. `d` deny (refuse a landing that has it) or `a` ask (stop and ask the owner).
4. `h` this repo only, or `e` every repo.
5. The review: the rule in full, whether it catches its example, and a replay
   over the repo's last 300 commits:

```text
Rule: "No more useEffect for data. Read it through the store's subscribe."
DENY in apps/**/*.tsx in agentcanvas only · matches added lines matching
useEffect\(
Example: apps/example.tsx: + useEffect(() => { · it catches this
35 of the last 300 commits of agentcanvas would have been refused, the newest:
  d6bb6c1 One-page landing with a live scheduler hero, plus /docs
  0a0d907 Live watch-agent pane in the Agents detail slot
  e5d636b Agents surface: fleet roster promoted from the header popover
That is more than a few. To catch fewer, Esc and narrow the pattern or its
paths.
```

The review is not a confirm: it keeps the replay, shown nowhere else, and its
last line is `y saves it` and the way out. More than 3 commits caught gets the
warning line above it; it does not stop the save.
A pattern that is not a valid regular expression says so and cannot be saved.

`y` saves it through the same path `tdmcli rule` takes: the terminal check
first, then `saveRule`, which refuses a rule whose own patterns do not catch its
example (`Not saved: it does not catch its own example ...`). Nothing is
derived by a model: every pattern is a pick or typed. Esc, or any key
a step does not take, closes the form and writes nothing. The rule shows in
Rules at once, and `x` there retires it.

What it reads: one request per ticket or epic it was made from, for its text,
when `R` is pressed; git, for a landing's files and for the replay. Nothing
else, and nothing while the form is not open.

## Several tickets at once

Under Waiting, space picks the selected proposed ticket row, and space
again un-picks it. An epic row cannot be picked: an epic is approved alone, as
above. While any are picked, the heading counts them first (`3 picked`), each
ticket row shows `●` (picked, in the accent) or `○`, and the lines under the
rows say what the keys do now:

```text
╭─ 1 Waiting  3 picked · 1 epic to approve · 8 tasks to approve ────────╮
│     epic  Product search  3 tasks                                            │
│   ● task  TDM-60  Send receipts by email                                     │
│   ● task  TDM-61  Refund page for the admin, with a reason field and a conf… │
│   ○ task  TDM-62  Invoice PDF download                                       │
│ › ● task  TDM-63  Dunning emails                                             │
│   A approves the 3 picked · X rejects them, with one reason                  │
│   space picks or un-picks · esc drops every pick                             │
╰──────────────────────────────────────────────────────────────────────────────╯
```

`A` then asks about all of them, by ref (past three the rest are counted,
`and N more`); the titles stay on the rows above:

```text
Approve 3 tickets: TDM-60, TDM-61 and TDM-63
y approve · any key cancels
```

`X` asks for one reason for all of them (an empty one does nothing), then asks
the same way, with the reason: `Reject 3 tickets: TDM-60, TDM-61 and TDM-63,
reason "..."` over `y reject · any key cancels`. `y` sends one request; another key cancels,
sends nothing and keeps the picks. Esc under Waiting drops every pick.

The steps are approve's and reject's: the terminal check; a fresh
`/api/config` that must say `local: true`; the canvas token; one read of each
picked ticket (`GET /api/canvas/actions/<id>`, all at once), and when any is no
longer proposed nothing is sent and the footer names it; the board page for
the owner cookie; then one POST without the agent marker:
`/api/canvas/actions/approve-batch` with `{"ids": [...], "approvedBy":
"human"}` (the web board's body; the server takes the approver from the
caller), or `/api/canvas/actions/reject-batch` with `{"ids": [...], "reason":
"..."}`.

The footer then names what the server approved or rejected, and each ticket it
did not, with why (`Not approved: TDM-63. The server skipped it; it was no
longer proposed.`, or the server's own words for a reject). Once the request is
sent the picks are dropped; a refusal before it (the terminal check, a ticket
that moved) keeps them. A pick also goes when its ticket leaves the list, and
on a board switch.

## Moving a ticket or an epic from the pane

`M` on a ticket (its row on the Board, the ticket open there in full or from a
epic, a Working row, or a Fleet card that holds it) or on an epic (its heading
on the Board, or an open epic) lists the moves the server allows from the
state it is in, numbered, in the server's order:

| Ticket state | Moves |
|---|---|
| approved | start, send back to proposed |
| executing | mark done, mark failed, release |
| failed | re-queue |
| done | reopen to the queue, reopen to proposed |
| rejected | re-propose |
| proposed | none: a proposed ticket leaves only by approval (`A`) or rejection (`X`), and `M` says so |

| Epic state | Moves |
|---|---|
| approved | send back to proposed |
| done | reopen, retire |
| rejected | re-propose |
| proposed | none, as for a ticket |

An executing ticket has no move back to proposed: release it first. A failed
one is re-queued, or rejected if it should not run again.

```text
Move TDM-15 "Invoices as PDF", now failed:
1 re-queue
```

The list is a pick list, not a confirm: its last line names the keys, `1
moves it now · n add a note`, and a key off it cancels. A number sends that
move at once, with no note: `M` then `1` re-queues the
failed ticket above. There is no `y` after it. To give a note (a reason, for
the moves back to proposed, retire and an epic's moves), press `n` on the list
before the number: the number then opens the prompt for it, and Enter sends
the move. On mark done the note becomes the ticket's result, on mark failed
the reason it failed; on the others it is kept word for word on the ticket's
or epic's history, for the next worker to read.

Three kinds of move ask before they are sent, and wait for a `y`:

| The move | Why it asks |
|---|---|
| Any move on an executing ticket that an agent holds (every holder but `human`, the owner) | It takes the work from the agent. |
| Any move on a done ticket | It clears the ticket's result. |
| Any move of an epic | The epic's tickets move with it. |

On their list the keys line reads `1-3 then y · n add a note`:

```text
Move TDM-14 "Refunds from the admin page", now executing:
1 mark done · 2 mark failed · 3 release
```

The number (or Enter in the note prompt, after `n`) opens the confirm, two
lines: the move and, for an executing ticket, its holder and whether its claim
is still live:

```text
Release TDM-13, held by worker-receipts, still live
y move · any key cancels
```

A stalled claim says `stalled` in place of `still live`. A note given with `n`
is quoted at the end of the first line.

What each move does, from the server's code: start claims the ticket as
`human`, the same atomic claim an agent makes (if an agent took it first, the
footer names it); mark done and mark failed finish it the way an agent's
completion does, ending the claim; release, re-queue and reopen to the queue
put it back in the ready queue, clearing the claim, the error or the result;
re-propose sends a rejected ticket back to proposed, or to approved when it
was rejected after its approval (the server puts it back where it was). Send
back to proposed takes an approved ticket out of the ready queue, and reopen to
proposed clears a done ticket's result and claim and puts it back at the gate:
either waits for approval again.

An epic's move moves the epic, and also sends back to proposed every ticket of
it that is approved because the epic was, and that nobody has started; a ticket
approved on its own, and executing and finished ones, are not touched. The
confirm counts the epic's approved tickets:

```text
Send epic "Billing" back to proposed, with its 2 approved tickets, reason "ref…"
y move · any key cancels
```

and the footer after it names the tickets the server sent back:
`Sent epic "Billing" back to proposed. 2 tickets left the ready queue: TDM-15
and TDM-16.` Retire archives a drained epic as rejected; re-propose brings it
back later.

At a question `y` moves it; another key cancels and nothing is sent. Every
move, asked about or not, takes the same steps as rejecting, in this order: the terminal check; a fresh `/api/config`
that must say `local: true`; the canvas token; one read of `GET
/api/canvas/actions/<id>`, which refuses unless the ticket is still in the
state the pane showed and, while executing, still held by the same holder; the board
page for the owner cookie; then the POST, with the canvas token and the
cookie, without the agent marker:

| Moves | Request |
|---|---|
| A ticket's start, mark done, mark failed, release, re-queue, reopen to the queue, re-propose | `POST /api/canvas/actions/<id>/move` with `{"to": "...", "note": "..."}` |
| A ticket's send back to proposed, reopen to proposed | `POST /api/canvas/tasks/<id>/move` with `{"to": "proposed", "reason": "..."}` |
| An epic's moves | `POST /api/canvas/epics/<id>/move` with `{"to": "...", "reason": "..."}` |

There is no `note` or `reason` field when there is none. A step that refuses
makes no later request.

The pane stays where it was, and the board is read again. The footer names what
was moved (`Released TDM-14 "Refunds from the admin page": back in the ready
queue.`) and repeats the note, or gives the server's refusal in its own words.
When the fresh read or the refusal says the ticket or epic is in another state
now, the footer says `Its moves now are below.` and the list opens again for
that state, the refusal above it.
The server's own fact over the websocket marks the row on the Board, as for a
move made anywhere else.

## Adding a task from the pane

`N` on the Board adds a task without asking an agent to propose it, as the web
board's composer does. It asks for the title (200 characters at most; an empty
one does nothing and the prompt stays open), then the body on one line (500 at
most; Enter with none goes on), then asks in two lines:

```text
Add "Refunds from the admin page" under the epic "Billing"
y add for agents · h add as a todo · any key cancels
```

`y` adds it for agents, born approved and in the ready queue now, so an agent
waiting on the queue takes it at once. `h` adds it as the owner's own todo,
under Todos on the Board, which no agent takes. Any other key cancels. Esc at
the title or the body cancels too. Nothing is sent before the last key.

When the Board's selection is on an approved epic's heading or one of its
tickets (or the ticket open in full is), the task goes under that epic and the
confirm says so. Anywhere else, a proposed or finished epic included, it goes
outside an epic (`Add "..." outside an epic`).

What the server does with it (`ProposeAction`): a task the owner adds is born
approved, with the owner as its approver, and gets the next ticket number. An
agent task is in the ready queue at once: an agent waiting on the queue
(`queue_wait`) takes it the moment it lands, with no further approval. A todo
(`assignee: human`) is never offered to an agent.

It takes approve's steps, in this order: the terminal check; a fresh
`/api/config` that must say `local: true`; the canvas token; the board page for
the owner cookie; then `POST /api/canvas/actions` with the web's body,
`{"type": "task", "state": "approved", "proposedBy": "human", "payload":
{"title": "...", "body": "...", "assignee": "agent", "epicId": "..."}}`, the
canvas token and the cookie, without the agent marker (the server refuses a
born-approved task from an agent). `body` is left out when empty, `epicId`
outside an epic. The title and body are sent as typed, trimmed, with control
characters replaced by a space. A step that refuses makes no later request.

The footer then names it, with the ref the server gave it: `Added TDM-61
"Refunds from the admin page" under "Billing" for agents: it is in the ready
queue now.`, or `Added your todo TDM-62 "Call the bank", under Your todos on
the Board. No agent takes it.`, or why it was not added. The board is read
again.

## Alerts

Each new state is compared with the one before. Six things ring:

- a new open question (an agent's landing, or a `tdmcli check`, parked
  with it);
- a new rule fire with verdict `deny` (one of your rules refused a landing, or
  a check);
- a claim that has just gone stalled;
- an epic: an epic that is proposed now and was not on the read before;
- a ticket outside a proposed epic that is proposed now and was not before. A
  ticket under a proposed epic rings with its epic, never on its own, so an
  epic proposed with four tickets is one alert;
- a ticket that has just moved to failed.

The first read is not an alert, nor is the first read of a board you switch to
(`b`) or of one coming back from offline, and nothing you do yourself is one:
approving or rejecting moves nothing to proposed or failed. The board's three
are found from the same comparison that marks its rows (`boardChanges`), so
they cost no request. A new state with any of these rings the bell once,
however many there are, and sends a desktop notification (OSC 9) per ticket, or
per repo and branch for a check: 3 at most, the last one counting the rest. A
check's question reads `Tandem: shop on main wants a new dependency and a new
secret.`; a refused check names what it refused, never a landing: `Tandem: shop
on main: commit refused by rule factory-sdk.` (`uncommitted work` for a
working-tree check, `range main..feature` for a range). An epic reads `Tandem:
epic "Billing" waits for approval, 4 tickets.`, a ticket `Tandem: TDM-53 "Send
receipts" waits for approval.` (several at once are one line: `Tandem: 2 tickets
wait for approval: TDM-53 and TDM-54.`), a failure `Tandem: TDM-52 failed.` Each starts
`Tandem:`, has control characters removed and is cut to 120 characters.
Ghostty, iTerm2, WezTerm and kitty show OSC 9. What rang is marked `new` on
screen until seen: the epic's and the ticket's rows under Waiting, and a
proposed or failed ticket's row on the Board (against the right
edge, once its state word has settled). A key press clears the marks on rows,
and a card's mark clears on a key press while that card is on screen.

In tmux the notification is wrapped for passthrough and only gets through with
`set -g allow-passthrough on`. The bell works anyway. `--quiet` turns off the
bell and the notification. `--once` and `--line` never ring.

## Setup: `tdmcli init --pane`

Run in the project folder. On top of what `init` always does, it adds a
`SessionStart` hook to the project's own `.claude/settings.json`, so starting
Claude Code there opens the pane. It writes nothing under your home folder.

- `.claude/` is created if missing. Every other key and every other hook in the
  file is kept, other `SessionStart` hooks included.
- The hook is recognized by its command, not by the file's text. A second run
  changes nothing and leaves the file byte for byte as it was. A hook written
  from another program path (after a Node upgrade) is updated in place, not
  added twice.
- If the file is not valid JSON, init changes nothing at all, not even
  `.mcp.json`, and says so.
- Without `--pane`, `init` writes and prints exactly what it did before.

It also writes a Claude Code skill, `.claude/skills/tdm/SKILL.md`, so typing
`/tdm` in a session opens the pane beside it again after you closed it.

- The skill runs one command, `pane --open` with the program that ran `init`,
  and its `allowed-tools` allows exactly that command. Claude Code runs it
  before Claude reads the skill, and Claude answers with one line: the pane is
  open, or the line `--open` printed when it could not open one.
- Claude can also use it when you ask in words for the pane.
- A second run changes nothing. A skill written from another program path is
  updated in place. A `tdm` skill of your own (one without the
  `<!-- tandem:tdm-skill -->` line) is kept, and init says so.
- It costs one short model turn. `! tdm --open` typed at the prompt opens the
  pane with no model turn, when `tdm` is on your PATH.

The hook runs the same program that ran `init` (the `node` binary and the
script path, as `pane --open` itself does), because the published
`tdmcli` may not have `pane` yet. It uses the matcher `startup|resume`: a
new or resumed session opens the pane, but `/clear`, compaction and fork do
not, so a pane you closed does not come back in the middle of a session.

The command first checks that the program is still there. A Node upgrade can
remove the `node` path (Homebrew's is versioned), and npm can clear its `npx`
cache. When it is gone, the hook prints one line,
`tandem pane: <path> is not there any more; run init --pane in this project
again`, and exits 2. For `SessionStart`, Claude Code shows that line to you as a
hook error notice, does not show it to Claude, and the session starts as
usual. When the program is there, the hook prints nothing on stdout (Claude Code
adds a `SessionStart` hook's stdout to Claude's context) and the pane opens.
`pane --open`'s own failure line goes to stderr with exit 0, which Claude Code
does not show; run `pane --open` by hand to see it.

### With the gate: `init --pane --gate`

`tdmcli init --pane --gate` sets up the pane and the decision gate in one
run, with no canvas and no `.mcp.json`: the pane's `SessionStart` hook and the
gate's turn-end `Stop` hook go into the same `.claude/settings.json`, merged as
above, and the git `pre-commit` hook into the repo (DECISIONS.md, "Without a
board"). Opening Claude Code in the project then opens the pane, and every
commit and every turn end is checked against your rules; their questions are
cards here. It prints one Codex block with both hooks, and the status line. A
second run changes nothing. `init --pane` and `init --gate` each still work
alone; `init --gate --remove` takes out the gate's two hooks and leaves the
pane's. The folder must be a git repo.

### Codex

`init --pane` prints a block for `.codex/hooks.json` and does not write it. The
block is the same hook, except that a missing program exits 0, because the
Codex docs do not say what exit 2 means for `SessionStart`. Status, from the
Codex hooks page as read on 2026-11-29: hooks are on by default
(`[features] hooks = false` turns them off), and a project's `.codex/hooks.json`
loads only in a trusted project, with each new or changed hook skipped until you
review it in `/hooks`. The page does not say which shell runs the command; the
block uses POSIX `sh` syntax and has not been run under Codex.

### Status line

`init --pane` also prints a `statusLine` setting that runs `pane --line`. It is
not written, because a project has one status line and you may have your own.
Paste it into `.claude/settings.json` to see what waits on you under the
Claude Code prompt. It sets `refreshInterval: 10`, so the count stays current
while the session is idle. When the program is gone it prints nothing. Each run
reads the board (a few local HTTP calls).

## Limits

- **The terminal check is an honesty rail, not a guarantee.** Answering, undo,
  retiring or bringing back a rule, approving, rejecting and moving a ticket, adding a task, editing a note, changing the approval policy, stopping a launched process or the keeper, and making, renaming and deleting a board work only when stdin is a terminal and the process is not
  inside a Claude Code session (`CLAUDECODE` or `CLAUDE_CODE_CHILD_SESSION`
  set). A process running as you can open its own terminal pane, type into one
  (`tmux send-keys`), or edit the rules file directly.
- **Ghostty has no plugin API.** `--open` uses its AppleScript interface, which
  Ghostty marks as a preview. `--help` says Ghostty 1.3 or later. The script
  ran on Ghostty 1.4.0 on 2026-12-02 with the session's tab in front; with
  another tab in front it has not been watched.
  Ghostty splits 50/50 (no size is set), and the duplicate check only covers
  the current tab.
- **A pane started by hand is found only in tmux and Ghostty**, where the
  terminal can be asked what is in the agent's window or tab. In Zellij,
  WezTerm, kitty and iTerm2 only a pane an opener started is found (by
  `beside` in its presence file), so a session connecting next to a pane you
  started by hand opens a second one there.
- **A pane you move to another tab still counts as beside the session it was
  opened for**, until it exits.
- **Zellij, WezTerm and iTerm2 were written from their documentation** and kitty
  from its `--help`; none is installed here, so none has been run. Only the
  commands they would run are tested.
- **The presence file names the board the pane started on.** A pane switched to
  another board with `b` still shows its first one there. Only `code` is
  affected; whether a pane is showing is still right.
- **Wide characters** (emoji, CJK) count as one column, so a line holding them
  can overflow. The frame characters and the `●` dot are one column in most
  terminals; a terminal set to draw East Asian ambiguous-width characters wide
  will push the right border out.
- **A pasted newline submits a typed answer early**: the pane reads it as Enter.
  A new task's body is one line for the same reason.
- **Status line and hook paths go stale.** They name the program path at the
  time of `init --pane`. Run it again after moving Node or the package.
- **A private canvas is not followed live.** The websocket is authorized by the
  web page's session cookie, not by the canvas token, and the pane has no
  cookie. On a private canvas the server refuses the socket, so the header
  stays `polling` and the board is read every 2 seconds, retrying the socket
  every 30 seconds or so. Local canvases are public by default.
- **Each board read pulses on the web board.** The server tells viewers that an
  agent read the canvas on every `board_status`, the pane's reads included.
  With the socket up that is once every 15 seconds and after each change; while
  polling, every 2 seconds.
- **The Fleet shows board facts, not every call.** See Fleet, above, for the
  calls no card can show. A fact the socket sent while it was down is shown
  only if a row still holds it.
- **Launched processes are this machine's.** The Fleet reads the launches
  folder of this machine's data directory, so a process launched on another
  machine is not shown, and a server too old to give agents an id in its
  roster puts every process on a row of its own. A launched worker that lost
  its claim and took another ticket stays a row: nothing the board keeps ties
  it to the ticket it was launched for.
- **The keeper is this machine's, and is alive by its pid.** The line is read
  from this machine's keep.json, so a keeper running on another machine is
  not shown. A keeper that was killed outright leaves a file with no
  `stopped`: if another process has its pid by then, the line reads `KEEPING`
  until that process ends or you press `T`, which checks the process's start
  time and then holds the keeper as died. A keeper that stopped as
  `stopped by you` says so whoever sent the signal.
- **Working minutes come from the board.** A claim's minutes held move on the
  next board read (a change, or the 15-second safety read), not with the clock.
  The same goes for the holder and age on the Board.
- **Board folds last for the run.** An epic folded or unfolded with `i` stays
  that way until the pane closes; it is not saved.
- **A board opened here is this folder's.** The board chosen with `b` or on
  home is recorded for this folder in `folders.json`, so the next start offers
  it (`--code` and `.mcp.json` still win); `F` in the list forgets it. The
  list needs local mode: under `TANDEM_AUTH=google` boards are listed on the
  web page.
- **Tested by script only.** As of this writing the live screen, the keys, the
  bell, the notification, every `--open` path and the automatic open on an
  agent's connect, the
  session-start hook in Claude Code and Codex, approving, rejecting, moving, adding a task and editing a note in a real editor against a real
  server, the Board and its ticket view against a real board, the epic view
  against a real board, the board list, switching, and making, renaming and deleting a board against a real server, the documents, the settings and a policy change against a real board, the Fleet against a real fleet, watching an agent's session against a real server, launched processes, their log and stop against a real process, the keeper's line and its stop against a real keeper, and the live updates (the folder watch and the websocket against a
  real server) have been tested only by scripts and unit tests with fakes.
  Nobody has run them at a real terminal yet.
