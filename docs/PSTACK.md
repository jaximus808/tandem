# pstack: what it believes, and what Tandem should take from it

A study of [pstack](https://github.com/cursor/plugins/tree/main/pstack), the
Cursor plugin by Lauren Tan (poteto). It covers what the plugin is, the beliefs
underneath it, where Tandem agrees and disagrees, and what changes in Tandem as
a result.

Source: `cursor/plugins` at commit `0b46ec3` (2026-11-19), plugin version
0.15.46. I read the mode skill, the worker rules, 14 of the 22 playbooks (the
ones on building, verifying and shipping), 9 of the 24 principles in full (the
ones on tests, history and parallel work), the workflow skills, and 8 of the 10
guide pages. I did not run it.

On "is it successful": the author says the Cursor engineering team used these
skills about 10,000 times in one week. That number is hers and I could not
check it. Community ports exist for Claude Code, Codex and pi. I found guides
and walkthroughs, and no independent measurement of results.

## What it is

pstack is 58 skills, 2 subagent definitions and a few scripts. All of it is
text an agent reads. There is no server, no queue and no database.

| Part | What it does |
|---|---|
| `poteto-mode` | The front door. Reads the request, picks one of 22 playbooks, copies its steps into the todo list. |
| Playbooks | Short numbered procedures: bug fix, feature, refactoring, prototype, opening a PR, shipping, autopilot, and so on. Each opens with one line that says what the agent owns. |
| 24 principles | One short rule each. The agent must name which ones changed a decision. |
| Workflow skills | `architect`, `arena` (N attempts, pick and graft), `swarm` (N slices, one report), `interrogate` (adversaries must prove findings by running them). |
| `worker.md` | Nine rules every spawned agent reads first. |
| Maintenance skills | `correct`, `reflect`, `automate-me`, and a blinded `eval` playbook for testing skill changes. |

## The philosophy

The README states the thesis in one line: "if you want to go fast, go deep
first." The goal is less code, and parallelism is something you earn after one
agent can be trusted alone. Ten beliefs follow from that.

### 1. Done is a predicate, stated before the work

Every prompt carries a check that can pass or fail. "Make it better" and "work
for four hours" are rejected as finish conditions. A long run states its exit
condition before the first iteration and never relaxes it to declare victory.

### 2. Evidence, never a self-report

"It compiles" is not evidence, and neither is a green build. The agent runs the
real command, drives the real UI, or reads back the stored value, and pastes the
output. "Inconclusive" is a valid verdict and is not a pass.

### 3. The author does not judge its own work

"Only a verdict from an agent that did not write the code counts, because an
author checks what it meant to build." Verifiers are fresh agents. A verdict
covers one patch, tracked by `git patch-id`, so it survives a rebase that
changes nothing and dies when the patch changes.

### 4. Plan through code, and write the plan last

pstack ships no planning skill on purpose: "the best spec is code." Open
questions are settled by throwaway prototypes. A written plan comes only after
the design settles, and it is a checklist of PRs where each has its own proof.
Reviewing an abstract plan "invents risks that will never happen."

### 5. Structure beats instructions

A mistake made twice gets fixed in the repo, in this order: architecture that
makes it impossible, then types or a lint or CI check, then a test, then docs.
Docs come last because "nothing fails when an agent skips them." The repo keeps
a table pairing each rule with what enforces it.

### 6. Separate first, serialize only for a real invariant

"Instructions are not concurrency control." Each actor gets its own file,
branch or worktree, and results merge where they are read. A lock is "a smell to
check first." When one shared target is real, serialize structurally with a
single writer or compare-and-swap.

### 7. History is the proof

Work is ordered as small units that each end in a check. The failing test lands
before the fix. The deletion lands before the reshape. "Each commit lands on its
own." PR bodies are capped at 40 lines with fixed headings, and long evidence is
linked, not pasted.

### 8. Tests assert behavior, and no test beats a bad test

A test must fail when behavior breaks and keep passing when only internals
change. Anything else is rewritten or deleted. The `tdd` skill says to prefer no
new test over one that tests mocks or needs heavy setup. Tests alone never
verify a PR; a live check on the real surface is required.

### 9. The human audits after, and is asked only about what cannot be undone

Reversible work proceeds without asking. The agent pauses for deploys, deleted
data, force-pushes to shared branches and outside messages. The human reads a
decision log afterwards: one TSV row per decision, each with an evidence
pointer, reviewed by a different model before hand-back.

### 10. The bar in the kickoff is the whole bar

From `worker.md`: "Add no check, gate, sign-off or review round above it. With
no bar stated, the change must be no worse than its base and pass its own
tests." Kickoffs stay short: the goal, the task, and a pointer to the rules
file. Roles are stated as ownership ("You own the verdicts, never the PRs").

## Why this plausibly works

These are my inferences from the text, not measurements.

- **Agent mistakes compound.** A wrong claim that passes becomes the base for
  the next agent. Proof at every unit stops the compounding where it is cheap.
- **Authors are blind to their own gaps.** A model reviewing its own diff checks
  what it meant to build. A fresh agent on another model checks what is there.
- **Text does not hold under load.** Agents skim long instructions. A check that
  fails cannot be skimmed.
- **Short procedures get followed.** A playbook is 6 to 8 steps copied into a
  todo list. A plan is a prediction, and predictions about code are often wrong.
- **Workers over-deliver when the bar is vague.** Rule 10 removes the reason an
  agent writes fifty tests nobody asked for.

## Tandem against the same ten beliefs

| # | pstack | Tandem today |
|---|---|---|
| 1 | Done predicate required | A missing one is a soft warning (`no_done_condition` in `ticketQuality.ts`). Nothing runs it. |
| 2 | Evidence | `task_complete` takes a free-text `result` and optional `links`. |
| 3 | Non-author verdict | The claimant completes its own task. Under the `peer` policy a reviewer reads the result and the linked commit; it is not required to run anything. |
| 4 | Plan last | Plan first. An epic of tickets is proposed and a human approves the text before any code exists. |
| 5 | Structure over text | Mixed. Claim fencing, the loss ledger and server-owned audit are structural. The handoff and the tool descriptions in `facade.ts` (4,066 lines) are text. |
| 6 | Separate first | Parallel workers share one checkout, and `SHARED_CHECKOUT_CONVENTIONS` asks them to behave. |
| 7 | History is proof | No link between a ticket and a commit beyond a URL the agent chooses to paste. |
| 8 | Behavior tests | No position. Nothing limits or inspects the tests a worker adds. |
| 9 | Audit after | The opposite default: approve before. The `auto` policy exists but then nothing is checked at all. |
| 10 | Kickoff bar is the whole bar | The handoff states no bar. |

Two of these are the root of the problems that started this work. Row 6 is why
commits interleave and fixtures collide. Rows 1, 8 and 10 are why workers
over-test inside their own bubble.

Row 4 and row 9 are the deepest disagreement. Tandem spends the human's
attention at the moment there is least to look at, the ticket text. pstack
spends it at the moment there is most, a verified change with evidence. This is
the overplanning cost.

## What Tandem has that pstack lacks

pstack keeps its state in a chat, a todo list, a TSV and the PRs themselves. It
has no durable shared queue, no atomic claim across sessions, no board, and no
provenance for who approved what. Its autopilot playbook rebuilds some of this
by hand each run: it records agent ids and "stuck-after" runtimes so a parent
can probe a dead child.

So the two fit together. pstack describes how one agent should work. Tandem is
where a fleet's state lives. Tandem should enforce pstack's beliefs in the
queue, where they cannot be skimmed.

## What to take

| Take | Why |
|---|---|
| A worktree per claimed ticket | Belief 6. Removes the conventions paragraph entirely. |
| One commit per ticket, landed in order | Belief 7. An epic becomes a readable PR. |
| A `check` on the ticket, run at landing | Beliefs 1 and 2. The done predicate stops being a regex smell and becomes a command. |
| Evidence stored on the task | Belief 2. The command, exit code and output tail, written by Tandem, not by the agent. |
| A stated bar in the handoff | Belief 10. One sentence that says the ticket's check is the whole bar. |
| Review that must run something | Belief 3. A `task_review` pass carries the command the reviewer ran. |
| Approval at landing as a canvas policy | Beliefs 4 and 9. The human approves a verified change. Reversible work stops waiting on ticket text. |
| A rule table in `CLAUDE.md` | Belief 5. Each rule paired with what enforces it, so a text-only rule is visible as a gap. |

## What not to take

- **The 24 principles as Tandem features.** They are one person's engineering
  style. Tandem is infrastructure and should stay neutral on style. Install
  pstack beside Tandem if you want them.
- **Model routing.** Tandem already leaves model choice to the launcher.
- **Cloud agents as the default isolation.** Tandem is local-first, so
  worktrees are the answer here.
- **Formal verification and statecharts.** Useful, unrelated to the queue.

## What this changes in the ticket-worktree build

The build on this branch was designed before this study. Five changes follow.

1. **Land with compare-and-swap, no lock.** The epic branch is a real single
   target, so it is serialized by `git update-ref` with the expected old value.
   A landing that loses the race recomputes on the new tip and tries again.
2. **The check is the ticket's bar.** If a check is configured it runs on the
   exact tree that will land. If none is configured, landing requires only a
   clean merge.
3. **Test numbers are reported, not gated.** A line count is a proxy, and
   belief 2 rejects proxies. The landing records test lines added and new test
   files as evidence for the reviewer.
4. **The handoff gets shorter.** With a worktree per ticket the shared-checkout
   paragraph is dropped, and one sentence stating the bar replaces it.
5. **Each landing computes its patch id.** It is returned to the agent today.
   Storing it on the task, so a review verdict can be tied to the patch and
   survive a rebase, is a follow-up.

Three follow-ups are decisions for the owner and are not in this build: review
that must run something, the approve-at-landing policy, and the rule table.
