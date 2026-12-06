# The token loop

A program an agent runs to cut what Tandem costs every agent that uses it. One
session of the loop is a run of **rounds**. Each round tries one change, measures
it with a fixed bench, and keeps it or throws it out by script. Every round is
logged. The agent runs it from the `token-loop` skill
(`.claude/skills/token-loop/SKILL.md`), which points back here.

The method is the one in the latency bench (`~/northstar/VRTeleop/cloud/bench`:
`run.py`, `variants.toml`, `metrics.py`) and the post
[Automating latency research](https://jaxonp.com/blog/automating-latency-research):
a fixed harness and frozen scenarios produce fixed numbers by script; the agent
forms one hypothesis, changes one thing, runs the whole matrix, reads the grid for
the outcome and the per-call rows for the cause, and keeps, revises or throws out
the change. The harness is never edited by the loop.

## Settings (the owner sets these; the loop never edits this file)

| Setting | Value | Meaning |
|---|---|---|
| Target | fixed cost under **25,000** characters | The loop stops when the `fixed` column of the newest kept row in `bench/results.tsv` is under this. |
| No-gain limit | **3** | The loop stops after this many rounds in a row with no gain, counted in this session only. |

## What is measured

Everything is in `apps/mcp-gateway`. Run every command below from there.

- `bench/baseline.json`: the numbers to beat. Only `pnpm token-round` rewrites it.
- `pnpm exec tsx src/index.ts bench tokens` (`tdmcli bench tokens` once
  installed): the bench as a table, one row per call. Add `--json` for one line.
  It measures:
  - **fixed**: `SERVER_INSTRUCTIONS` plus the JSON of the 20 facade tools
    (`FACADE_TOOLS`). Every session pays it once, before its first call.
  - **per ticket** (small, typical, heavy): one worker loop of canvas_connect,
    queue_next, task_get, task_claim, 3 x task_progress, task_complete.
  - **orchestrator**: canvas_connect, epic_propose of 3 tickets, queue_wait
    (ready), board_status.
  - **total** = 4 x fixed + small + typical + heavy + orchestrator.
- Characters are the exact measure. Tokens are an estimate (chars / 4).

Baseline on 2026-12-06 (tdmcli 0.4.0):

| Row | Chars |
|---|---|
| fixed (instructions 1,585 + tool list 55,489) | 57,074 |
| per ticket small / typical / heavy | 4,443 / 8,630 / 13,505 |
| orchestrator | 12,783 |
| total | 267,657 |

The fixed cost is about 85% of the total, and the tool list is almost all of the
fixed cost. The largest single call is queue_wait in the orchestrator loop (7,445
chars): every handoff repeats the shared-checkout paragraph.

## Before the first round

Work on the branch the owner gave you, in a clean tree: `git status` shows
nothing, or only `bench/results.tsv`. Do not push, branch or open a PR.

## One round

1. **Read the record.** Read `bench/results.tsv` (every earlier round, kept and
   discarded) and run the bench for the per-call table. Do not try a hypothesis
   the log already shows discarded, unless this round is a named revision of it.
2. **Write one hypothesis.** One sentence: the change and why it should cut
   characters. Example: "Drop the session-handle sentence each tool description
   repeats; SERVER_INSTRUCTIONS already says it once." One idea per round. One
   idea may touch several descriptions when it is the same idea in each place.
   "Say it once" means keep the place that already says it and cut the copies.
   Moving text into a short row fails the 2% bar, and `SERVER_INSTRUCTIONS` is
   1,585 characters against a 1,600 cap, so it has no room to take text.
3. **Change one thing, in the allowed files only** (list below).
4. **Run the round:** `pnpm token-round "<hypothesis>"`. It runs the bench, then
   `pnpm build`, then `pnpm test`, appends one row to `bench/results.tsv`, and
   prints `kept` or `discarded` with the reason.
5. **Keep or throw out** (the keep rule, below).
6. Go to 1, unless a stop rule holds.

### The keep rule

A round is **kept** only when the script prints `kept`, which it does only when
all of these hold:

- `pnpm build` passes and `pnpm test` passes;
- no bench call errored;
- the total is **lower** than the total in `bench/baseline.json` (equal is not a gain);
- no single row (each call of each loop, the instructions, the tool list) grew
  more than **2%** over its baseline row.

On `kept`, the script has already rewritten `bench/baseline.json`. Commit at once,
one commit per kept round, with the changed allowed files, `bench/baseline.json`
and `bench/results.tsv` (plus any test changed under the wording exception
below, named in the message), staged by explicit path:

    token-loop: <hypothesis> (-N tokens)

N is the cut in tokens: the printed delta in chars, divided by 4, rounded to the
nearest whole number (a half rounds up). Example: a delta of -1,240 chars is
`(-310 tokens)`; -1,242 is `(-311 tokens)`.

On `discarded`, run the `git checkout -- ...` (and `rm` for new files) the script
prints, so the tree is back to the last kept round. Leave the new row in
`bench/results.tsv`; it is committed with the next kept round, or in the session's
last commit (see Stopping). Never commit a discarded change.

**Revise** is a new round: a discarded idea tried again in a changed form gets a
new hypothesis that names the one it revises ("revise: ... , keeping the refusal
line"), and is decided by the same rule.

A kept round may never be judged by hand. The script decides. Do not edit the
2% tolerance, the baseline, or the log to make a round pass.

### The stop rule

Stop the session when any of these holds:

1. **No gain 3 times in a row.** The last 3 rounds of this session were all
   `discarded` (a kept round resets the count to 0; rounds of earlier sessions
   in the log do not count). The limit is the No-gain limit in Settings.
2. **Target reached.** The `fixed` column of the newest kept row is under the
   Target in Settings (default 25,000 characters).
3. **The harness looks wrong.** A round's note says `bench call errored`, or the
   bench gives a different number twice on the same tree, or a forbidden file
   would have to change for any round to pass. Stop and report it; do not fix the
   harness inside the loop.

On stopping: if `bench/results.tsv` has rows not yet committed, commit them alone
as `token-loop: log of discarded rounds`. Then report: rounds run, kept and
discarded, the total and fixed cost before and after, and which stop rule held.

## Allowed files

All under `apps/mcp-gateway/src/`:

- `facade.ts`: the 20 facade tool definitions (`FACADE_RAW_TOOLS`: descriptions
  and the descriptions inside their input schemas) and how the facade shapes its
  answers (the handoff block, `_next` lines, hints, repeated prose).
- `tools.ts`: `decorateTools` (the text it adds to every tool, such as the
  `session` property) and the CRUD tool text it shares with the facade.
- `server.ts`: `SERVER_INSTRUCTIONS` and how `FACADE_TOOLS` is built.

One more file may change, and only under the test-wording exception (see
"The meaning of the tests" below): a test file under `apps/mcp-gateway/test/`
that pins the exact words a round shortened. It is committed with that round.

Inside the three source files the loop may shorten, merge, deduplicate and reword text, and
drop answer prose or keys that repeat what the caller already has. Every change
must keep each fact an agent needs: say it shorter, or say it once instead of on
every call or every handoff, but do not drop it.

## Forbidden: never changed by the loop

The harness, its scenarios and its record:

- `apps/mcp-gateway/src/bench/tokens.ts` (the bench and its in-memory API)
- `apps/mcp-gateway/src/bench/ratchet.ts` (the keep comparison and the 2% tolerance)
- `apps/mcp-gateway/scripts/token-round.ts` (the round script)
- `apps/mcp-gateway/scripts/token-live.ts` and `apps/mcp-gateway/bench/live.tsv` (the real-agent check and its record)
- `apps/mcp-gateway/test/fixtures/token-bench/` (small, typical, heavy, orchestrator)
- `apps/mcp-gateway/test/token-bench.test.ts`, `apps/mcp-gateway/test/token-ratchet.test.ts`
- `apps/mcp-gateway/bench/baseline.json` and `apps/mcp-gateway/bench/results.tsv`
  by hand (only `pnpm token-round` writes them; never edit or delete a row)
- this file and `.claude/skills/token-loop/SKILL.md`

The build, and everything outside the allowed files:

- `apps/mcp-gateway/package.json`, the lockfile, `tsconfig.json`, the tsup config
  (no new dependency, a tokenizer included)
- every other file under `apps/mcp-gateway/src/` (the pane, keep, launch, vcs,
  decisions and the rest)
- `apps/api/` (the Go server's answers), `apps/web/`, `internal/shared/`

The meaning of the tests:

- Never delete, skip, loosen or add an exception to a test, and never raise a
  size cap (the 1,600-character cap on `SERVER_INSTRUCTIONS` in
  `test/instructions.test.ts`, the per-call ceilings in
  `test/connect-register.test.ts`, `test/edge-claim.test.ts`,
  `test/ticket-quality.test.ts`, `test/board-compact.test.ts`).
- One exception: when a test pins the exact words of a description or answer the
  round shortened, the round may change that string to the new words, if the
  test still checks the same fact. Commit the test with the round and name it
  in the commit message. If the
  fact is gone from the text, the change is wrong, not the test.

What Tandem says, even inside the allowed files:

- What a rule says: the `_decisions` lines, rule text, `rule_propose` and its
  `tellHuman`.
- What a refusal says: refusal codes, `tapOut`, `claimed: false` / `claimedBy`,
  `reviewed: false`, and the reason a reviewer or human gave (`review.reason` is
  passed on verbatim).
- The contract: tool names, parameter names, required fields, enum values and
  answer keys a caller acts on (`session`, `agentId`, `ticketId`, `claimed`,
  `workspace`, `landing` / `_landing`, `handoff` and its steps, `tellHuman`,
  `epicId`, `status`). A description may get shorter; a name may not change.
- No moving cost where the bench does not look. The bench runs its calls with
  `TANDEM_VCS=0`, so the `workspace`, `_decisions` and landing blocks of
  task_claim and task_complete are not measured. Do not move text into those
  blocks, into the CRUD-only tools, or behind any flag the bench does not set.

## What this loop does not prove

The ratchet proves that a change is shorter and that the tests still pass. It
does not prove an agent still understands the shorter text. A cut that makes
agents misuse a tool is not a gain, so prefer removing repetition over removing
the only place a fact is said. The real-agent check, below, is the test of that.

## The real-agent check

    pnpm exec tsx scripts/token-live.ts [--model NAME] [--dir PATH] [--keep]

One real `claude -p` worker works one tiny ticket through this tree's Tandem, and
the script appends one row to `bench/live.tsv`. Everything is throwaway, in one
temp folder it makes and removes: a server built from `apps/api` on a free port
(never 7891), its own data dir, a new board, and a git repo holding
`greeting.txt`. The ticket asks for one changed line and has a `Check:` line. The
worker gets the prompt and MCP entry an `agent_launch` worker gets (the built-in
`claude` harness, pointed at this tree's `dist/index.js`, built first), with the
fixture's own commands (file edits, git, grep) added to its allowed tools. The
model defaults to `claude-sonnet-5-5` and is written in the row. One run costs
about $0.10 and under a minute.

The row: `completed` (the ticket is `done`), `landed` (`tandem/loose` holds the
change), `tandem_calls`, `tool_calls`, `turns`, the tokens the agent's own JSON
reports (`input` is uncached + cache write + cache read), `cost_usd`, `seconds`,
and a note. A run **fails** when `completed` or `landed` is `no`.

**When to run it.** By hand, never in CI, because it is a paid model run:

- before every release of the gateway;
- at the end of a loop session that kept any round, before those rounds are
  released.

**A failure reverts.** A run that fails is run once more. If it fails again, the
kept round that made it fail is reverted with `git revert`, **even though the
bench went down**: run the check on the commits of the session's kept rounds to
find the first one that fails. Then report it, so the loop does not try that cut
again. A shorter description an agent cannot follow is not a gain.

Read `tandem_calls` and the tokens too. A round may pass the bench and still make
the worker call more, or pay more, than the row before it. That is not a failure
by itself (one run is one sample), but name it in the report.
