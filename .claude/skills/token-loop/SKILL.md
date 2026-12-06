---
name: token-loop
description: Run one session of the token loop on the Tandem gateway — rounds of one hypothesis each, measured by `pnpm token-round`, kept with one commit or thrown out, until a stop rule holds. Use when the owner says to run the token loop, cut what Tandem costs an agent, or shrink the tool descriptions by experiment.
---

# Token loop

The full program is `docs/TOKEN-LOOP.md`. Read it first, all of it: the Settings
table at its top (target and no-gain limit) is the owner's and may have changed.
This skill is the short form you run from.

Work in `apps/mcp-gateway`. Start from a clean tree (`git status` shows nothing
but `bench/results.tsv` at most) on the branch the owner gave you. "Say it once"
means keep the place that already says a fact and cut the copies: moving text
into a short row fails the 2% bar, and `SERVER_INSTRUCTIONS` (1,585 of a 1,600
cap) has no room.

## Each round

1. Read `bench/results.tsv` and run `pnpm exec tsx src/index.ts bench tokens` for
   the per-call rows. Pick a change the log has not already thrown out.
2. Write one hypothesis: one sentence, one idea.
3. Change one thing, only in `src/facade.ts`, `src/tools.ts` or `src/server.ts`
   (tool descriptions and schemas, answer shaping, `decorateTools`,
   `SERVER_INSTRUCTIONS`). Keep every fact; say it shorter or once.
4. `pnpm token-round "<hypothesis>"`.
5. Keep or throw out:
   - **Keep rule:** the round is kept only when the script prints `kept`: build
     and tests pass, no bench call errored, the total is lower than
     `bench/baseline.json`, and no single row grew more than 2%. Then commit at
     once, by explicit path, the changed files plus `bench/baseline.json` and
     `bench/results.tsv` (and any test changed under the wording exception,
     named in the message), as `token-loop: <hypothesis> (-N tokens)`, where N
     is the char delta / 4, rounded to the nearest whole number (a half rounds up).
   - Anything else is `discarded`: run the `git checkout` / `rm` the script
     prints, leave the new row in `bench/results.tsv`, commit nothing.
   - A revision of a discarded idea is a new round with its own hypothesis.
6. Check the stop rule, then go to 1.

## Stop rule

Stop when any holds:

- the last rounds of THIS session were all discarded, as many in a row as the
  no-gain limit in the doc's Settings (default **3**; a kept round resets the
  count; earlier sessions' rows do not count);
- the `fixed` column of the newest kept row is under the target in the doc's
  Settings (default **25,000** characters);
- the harness looks wrong (`bench call errored`, numbers differ on the same tree,
  or a forbidden file would have to change for any round to pass): report it, do
  not fix it.

Then commit any uncommitted `bench/results.tsv` rows alone as
`token-loop: log of discarded rounds` and report rounds run, kept and discarded,
total and fixed before and after, and which stop rule held.

## Never change

- The harness: `src/bench/tokens.ts`, `src/bench/ratchet.ts`,
  `scripts/token-round.ts`, `test/fixtures/token-bench/`,
  `test/token-bench.test.ts`, `test/token-ratchet.test.ts`.
- `bench/baseline.json` and `bench/results.tsv` by hand.
- `docs/TOKEN-LOOP.md` and this skill.
- `package.json`, the lockfile, `tsconfig.json`, `tsup.config.ts`; any other file
  in `src/`; `apps/api/`, `apps/web/`, `internal/shared/`.
- What a test means: no deleted, skipped or loosened test, no raised size cap.
  The one exception: a test under `test/` that pins words the round shortened may
  take the new words, only if it still checks the same fact; commit it with the
  round and name it in the message.
- What a rule or a refusal says, refusal codes, and the contract: tool names,
  parameter names, required fields, enum values, answer keys a caller acts on.
- No moving text where the bench does not look (VCS-only blocks, CRUD-only
  tools, flags the bench does not set).

Do not push, branch or open a PR.
