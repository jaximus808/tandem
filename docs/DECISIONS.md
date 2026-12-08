# Decision gate

On by default. It is part of the ticket
landing in [VCS.md](VCS.md). Set `TANDEM_VCS=0` on the gateway to turn it off.
With it off, nothing here reads a file or changes an answer, except
`tdmcli check` and the hooks in "Without a board", which need no flag.

With no rules file, the three built-in detectors still run. In a repo, a
proposal that names a new dependency, datastore or secret env var is held for
your approval, and a landing that adds one parks with a question.

You write your decisions once, as rules. A script checks every ticket against
them. A diff that breaks a `deny` rule cannot land. Something new that no rule
covers parks the ticket with a question for you. Your answer is written as a
rule, so it is asked once. Agents stay trusted for everything the rules do not
cover. No model is called anywhere in the gate, and an agent's own report is
never read to decide.

## Where it checks

| Point | What happens |
|---|---|
| `task_propose` / `epic_propose` | The ticket and epic text is read for the dependencies, imports, hosts and env vars it names, against your rules and the three detectors (below). A rule's `lines`, `blocks`, `paths` and `commands` patterns are not read there: only a real diff, at landing, is read against them. Each reason comes back on `decisionWarnings` and in `tellHuman`. A ticket with a deny or ask reason is proposed with `requiresApproval: true`, so no policy births it approved: it waits until you approve it, or approve the epic it is under (the plan lists it with its reasons before you do). The rest are untouched, so under `auto` they start at once. The proposal is never refused. |
| `agent_launch` | A worker's launch is read against the model rules (Model rules, below): a deny refuses it, an ask parks it with a question. |
| `task_claim` | The answer carries `_decisions`: your deny and ask rules for this repo, one line each, so the worker knows them before it writes code. A deny model rule that catches the claiming agent's stated model refuses the claim before anything is made (Model rules, below). |
| `task_complete` | The landing gate. The rules and three built-in detectors run over exactly the commit that would land, before the ticket's check. This is the one that holds. Before the diff, the model rules read the claim holder's model and the usage rules read what the ticket's workers used (Usage rules, below). |

The claim answer looks like this (from the run below):

```text
The owner's rules for this repo. Landing checks your diff against them by script: a deny refuses the landing, an ask parks the ticket until the owner answers. Build to them from the start:
- deny (factory-sdk): "Use the Factory SDK, not the Claude API."
```

A rule limited to some paths adds `Only in <paths>.` to its line. No rules
file, or no deny or ask rule for this repo: `_decisions` is absent. A malformed
file is named there instead, and the claim still succeeds. At most 20 rules are
listed, then a pointer to `tdmcli rules`.

## Rules

Rules live in `~/.tandem/decisions.json` (`$TANDEM_DATA_DIR/decisions.json`),
outside every repo, so a ticket cannot loosen a rule in its own diff. A missing
file means no rules; the built-in detectors still run. A file that exists but
does not parse is an error, never an empty rulebook.

```json
{ "rules": [ {
  "id": "factory-sdk",
  "say": "Use the Factory SDK, not the Claude API.",
  "verdict": "deny",
  "scope": { "repos": ["hackathon"] },
  "match": { "deps": ["@anthropic-ai/sdk"], "imports": ["@anthropic-ai/sdk"], "hosts": ["api.anthropic.com"] },
  "example": "import Anthropic from \"@anthropic-ai/sdk\";",
  "provenance": { "by": "jaxon", "at": "2026-11-22" }
} ] }
```

| Key | Meaning |
|---|---|
| `say` | Your sentence. It is what agents see when the rule refuses them. |
| `verdict` | `deny` refuses the landing, `ask` parks it with a question, `allow` lets one thing in. |
| `scope.repos` | Repo names (the main checkout's folder name, `*` allowed) or full paths. Absent: every repo. |
| `scope.paths`, `scope.except` | Path globs, from the repo's root, that the rule is limited to, or never applies to. They limit where `match` looks; they match nothing themselves. Written by `--in` and `--not-in`. At landing they are read against each changed file; at proposal, against the paths the ticket names (Proposal-time matching, below). |
| `match` | What a script looks for in added lines: `deps` (a manifest entry), `imports`, `hosts`, `env` (a variable name), `lines` (a regex), `paths` (a changed file). The patterns are alternatives: one match is enough. `commands` is accepted but not matched yet. `models` globs the model an agent states, not a diff (Model rules, below). `usage` holds limits on what a ticket's workers used, not patterns (Usage rules, below). |
| `example` | One line the rule must catch. Checked when the rule is written. |
| `provenance` | Optional: `by` and `at`, who wrote it and when. An answer to a ticket's question adds `ticket`; an answer to a question from `tdmcli check` adds `branch` and `from` (`staged`, `worktree` or `range`) instead. |

Every pattern comes from what you typed. Nothing is derived from the sentence.

The pane writes rules too: answering a card, and after a rejection or a
send-back with a reason, `R` (PANE.md, A rule from a correction), where you pick
what the rule matches from what the ticket names, the files its landing
changed, or a line pattern you type. Its provenance names the ticket. It saves
through the same check as `tdmcli rule`: the example must be caught, after
a replay you can read, and only from a terminal.

At one place (an added line or a changed file), the most specific scope wins
first: a rule scoped to paths beats one scoped to repos, which beats an
unscoped one. Among rules of the same scope, deny beats ask beats allow. So a
narrower `allow` overrides a broader `deny` at that place, and only there.

An unscoped rule matches every added line in every file, tests and docs
included. Replaying the hackathon rule with `--env ANTHROPIC_API_KEY` added over
this repo's 350 commits hit 6: one docs line naming that variable, and five of
this branch's own test fixtures. `--repo` limits a rule to one repo.

`--in <glob>` limits a rule to files under a path, and `--not-in <glob>` leaves
files out, also inside `--in`. Both may repeat. A glob is read from the repo's
root: `**` crosses folders, `*` does not, `src/pane/` means the whole folder,
and a glob with no slash (`*.md`) matches that file name in any folder.

`--path` is not a limit. It is one more pattern, matched against each changed
file, and one matching pattern is enough. So `--path 'src/pane/*.ts' --line
'<regex>'` catches every change to a pane file and every line the regex
matches in any file: more than `--line` alone, not less. The same line rule
with `--in 'src/pane/**'` catches the line only in pane files:

```bash
tdmcli rule "Pane text names the thing." --ask --line '"[^"]*\b[Yy]our\b' \
  --in 'src/pane/**' --not-in 'src/pane/gen/**' \
  --example '  return "Your board";' --example-file src/pane/render.ts --dry-run
```

```text
Rule: pane-text-names-the-thing  ask  "Pane text names the thing."  in every repo, only in src/pane/**, not in src/pane/gen/**  match: lines "[^"]*\b[Yy]our\b  example: src/pane/render.ts:   return "Your board";
Example caught in src/pane/render.ts: lines "Your.
Note: --in and --not-in hold where a diff is read (landing, tdmcli check). At proposal they are read against the paths a ticket names; a ticket that names no path is not held by a rule limited with --in.
Replay over all 4 commits of app, only in src/pane/**, not in src/pane/gen/**: 1 would have been parked with a question:
  12a0716 2026-12-05 Pane heading  (lines "Your at src/pane/render.ts:2)
Dry run: nothing written.
```

With `--in`, `--example-file` names the file the example line is in, and that
file must be inside `--in` and outside `--not-in`: a rule whose example is in a
file it does not look at is refused, with a line naming the file and the scope.

How each verdict reads the path scope:

| Verdict | Where a diff is read (landing, `tdmcli check`) | A ticket's text at proposal |
|---|---|---|
| `deny`, `ask` | Only in files inside `--in` and outside `--not-in`. | Only in a ticket that names a path inside `--in` and outside `--not-in` (Proposal-time matching, below). A ticket that names no path is not held by a rule with `--in`. |
| `allow` | An exception in those files only. It outranks a wider `deny` or `ask` there. | Only in a ticket whose named paths are all inside it. |

The proposal column applies to a rule's named things only (`deps`, `imports`,
`hosts`, `env`). The pane rule above has only a `lines` pattern, so it never
holds a ticket at proposal, whatever paths the ticket names: a regex written for
code is read against the diff at landing, not against a plan's prose.

A rule with `--in` outranks every rule without it at the same place, whatever
the verdicts: an `ask` limited to `src/pane/**` is applied there in place of an
unscoped `deny` that matches the same line. `rule` prints a note when the new
rule outranks an existing one at its example.

## Model rules

A rule with `match.models` names models, not code. Its patterns are globs over
the model string an agent states (`*` is any run of characters, case ignored):

```bash
tdmcli rule "Code is written by Opus 5.5." --deny --model 'claude-fable-*' --example claude-fable-5-2
```

```json
{ "id": "code-is-written-by-opus-5-5", "say": "Code is written by Opus 5.5.", "verdict": "deny",
  "match": { "models": ["claude-fable-*"] }, "example": "claude-fable-5-2" }
```

The example is a model name, and it must be caught, as for any rule. A model
rule names models only (no other match kind in the same rule) and takes no
`scope.paths` or `scope.except`; `scope.repos` limits it to repos as usual.
There is no replay: a model rule reads who writes, and a diff does not say that,
so `tdmcli rule` prints that there is no history to replay it over.

It is read at three points, each a script, by one function
(`decisions.ts` `matchModel`):

| Point | Model read | Deny | Ask |
|---|---|---|---|
| `agent_launch` (a worker, `task`) | The `model` the launch passes its harness | Refused: `model_denied`, with the rule's sentence. No `model` at all: `model_unknown`, because the harness's default is not known to the gateway. | Refused as `model_parked`: a question waits for the owner, and the launch goes ahead once it is answered. |
| `task_claim` | The model the claiming agent stated on `canvas_connect`, from the board's agent list (the same lookup as the `Tandem-Model` trailer) | Refused before the board is asked: no claim, no worktree. `{ claimed: false, refusal: "model_denied", reason, rule, model, _next }`. An agent that stated no model: `model_unknown`. | Not stopped here: the landing parks it. |
| `task_complete` | The claim holder's stated model, as the trailer block names it | Refused: `landing.status: "model_denied"` (`refusal` is `model_denied` or `model_unknown`). Read again at every landing, so a claim made before the rule was saved still cannot land. | Parked: `landing.status: "decision"`, the same question as at launch. |

Among the model rules that apply: a deny holds; else an allow lets the model in
(an allow answers an ask and silences nothing else); else an ask. An agent that
stated no model is `unknown`: any deny model rule holds it, and no glob is
matched against the word. A child orchestrator's launch is not read: it writes
no code. `gate: off` in a repo's settings (WORKSPACES.md) is about the diff and
does not turn model rules off.

A question a model rule raises reads `TDM-83 "<title>": a worker launched on
model claude-fable-5-2. Rule <id> says: "<sentence>" Allow it?`. Answering it
`allow` writes an allow rule for that one model in that repo; `deny` writes a
deny rule. It is asked once per ticket, model and rule: the launch and the
landing that follows share it.

Limits, stated as they are. A worker started by `agent_launch` runs the model
Tandem passed its harness, so the launch check reads the model that runs. A
worker started any other way (a Claude Code subagent) states its own model on
`canvas_connect`: a model rule there reads the agent's own statement, not the
process that ran.
The glob matches the string as given: a rule on `claude-fable-*` does not catch
a harness alias such as `fable`.

## Usage rules

A rule with `match.usage` reads what a ticket's workers used, not a diff. Its
limits are numbers: `wallMinutes`, `cpuMinutes` and `memoryMb`. The rule
matches when the ticket's reading is past any of them (strictly more).

```bash
tdmcli rule "A ticket that runs past 30 minutes waits for me." --ask --usage 'wall>30m' --example 'wall 47m'
```

```json
{ "id": "slow-ticket", "say": "A ticket that runs past 30 minutes waits for me.", "verdict": "ask",
  "match": { "usage": { "wallMinutes": 30 } }, "example": "wall 47m" }
```

`--usage` takes `wall>N`, `cpu>N` (in `s`, `m` or `h`; minutes when no unit is
given) and `memory>N` (in `mb` or `g`; MB when no unit is given), once per
limit. The example is a reading past one of the limits, `wall 47m`, `cpu 31m`
or `memory 5g`, and it must be caught, as for any rule. A usage rule names
usage only (no other match kind in the same rule) and takes no `scope.paths`
or `scope.except`; `scope.repos` limits it to repos as usual. `rule_propose`
takes the same as `usage`: one limit, a list, or the object the file holds.

The reading comes from usage.jsonl in the data dir (one line per ended start,
written by the sampler in `launch/usage.ts`), plus the live numbers of a start
of the ticket that is still running (`launches/<CODE>/<name>.usage.json`),
which is how the start that calls `task_complete` is counted. A ticket's
lines are those of kind `task` with its task id or ticket id. Across its
starts, wall and CPU minutes are summed, and memory is the highest peak of
any one start.

It is read at landing only, by one function (`decisions.ts` `matchUsage`),
before the diff:

| Verdict | At `task_complete` |
|---|---|
| `deny` | Refused: `landing.status: "usage_denied"`, with `reading` (`TDM-41 ran 47 min, rule slow-ticket refuses past 30 min`) and the rule's sentence. No change to the work lets it land. |
| `ask` | Parked: `landing.status: "decision"`, a question that names the reading: `TDM-41 "<title>": TDM-41 ran 47 min, rule slow-ticket asks past 30 min. Rule slow-ticket says: "<sentence>" Let it land?` |
| `allow` | An exception: among the usage rules that match, the most specific scope wins (scoped to repos beats unscoped), then deny > ask > allow, as for a diff. |

A ticket with no usage record is not held: there is no reading. A ticket
worked by a session that no `agent_launch` or keeper started (a Claude Code
subagent, a person) has none. The reading is what the sampler saw: a start
shorter than one sampling interval (5 s) is recorded with zero memory, and
`launch/usage.ts` says what else it counts and misses.

A usage question is answered once: `tdmcli decisions answer <id> allow --once`
(or `deny --once`, or `y` / `n` on the pane's card). A reading is one ticket's,
so no rule is saved from it. The once-answer holds for that ticket and rule
from then on: allow lets every later landing of the ticket past that rule,
deny refuses them. It is asked once per ticket and rule; an open question is
brought up to the newest reading when the worker completes again. There is no
git replay: `tdmcli rule` and `rule_propose` replay a usage rule over the
tickets usage.jsonl records instead, and say how many it would have held.
`gate: off` in a repo's settings is about the diff and does not turn usage
rules off.

## Suggested rules

Tandem has no opinion about how an app should be built. It can say what a repo
already chose and offer to hold that line. For a few kinds of thing where a
second one is almost always a mistake, a repo (or a package) that has exactly
one gets an ask rule suggested, in the pane's Rules and from `tdmcli
rules suggest`:

```text
keep-one-datastore  ask  "This repo uses modernc.org/sqlite for storage. Ask before adding another datastore."
    found modernc.org/sqlite in apps/api/go.mod; asks on pg, postgres, @neondatabase/serverless, ... and 26 more
    example apps/api/go.mod: github.com/jackc/pgx/v5 v5.0.0
```

| Kind | Counted | Things (by package name, npm, Go, Python, Rust; or by file) |
|---|---|---|
| datastore | per repo | PostgreSQL, SQLite, MySQL, MongoDB, Redis, Supabase, Firebase |
| HTTP client | per package | axios, got, ky, node-fetch, superagent, resty, requests, httpx, aiohttp, reqwest, ureq |
| test runner | per package | Vitest, Jest, Mocha, AVA, Jasmine, pytest, nose2, Ginkgo |
| UI framework | per package | React, Vue, Svelte, Solid, Preact, Angular |
| styling | per package | Tailwind, styled-components, Emotion, Sass, vanilla-extract, UnoCSS |
| auth | per repo | Auth.js, Clerk, Auth0, Lucia, Passport, Better Auth, django-allauth, goth |
| deploy target | per repo | Vercel, Netlify, Fly.io, Render, Cloudflare, Railway, Heroku (by their config files) |

The whole list is the `KINDS` table at the top of
`apps/mcp-gateway/src/suggest.ts`; a kind is one row.

- A suggestion is always an `ask` rule, never `deny`: it matches the other
  things of that kind (their package names, or for a deploy target their
  files), is scoped to this repo, and for a per-package kind to that package's
  folder (`apps/web/**`). Its example is another thing of the kind added to the
  same manifest, and it must be caught, as for any rule.
- Per repo or per package: what a repo talks to and ships on (its datastore,
  its sign-in, its deploy target) is one choice for the whole repo; what each
  package is built and tested with (UI, styling, HTTP client, test runner) is
  each package's, since a Go API and a TypeScript web app rightly differ. A
  manifest at the repo's root counts as a package, and its suggestion (which
  would cover the whole repo) is left out when another package has a different
  thing of that kind.
- No suggestion for a kind the repo (or the package) has two or more of: it
  chose to. None for a kind an active rule already names, so a saved
  suggestion is not suggested again. None from manifests under a dot-folder,
  `vendor`, `third_party`, `fixtures` or `testdata`.
- Nothing is saved without you. Taking one saves it through `saveRule` after
  the terminal check; dismissing one records it in `suggestions.json` in the
  data dir, for that repo, for good.

## A rule an agent proposes

The owner describes a rule in chat, or corrects the same thing twice, and the
agent calls the MCP tool `rule_propose`. The agent works out the patterns, a
folder scope when the rule is about one part of the repo, and one example line
from the repo. The owner is never handed a `tdmcli rule` command to type.

The proposal goes through the check `tdmcli rule --dry-run` runs: the patterns
must be valid, they must catch the example, and the rule is replayed over the
last 300 non-merge commits of the gateway's project folder. One that passes is
kept in `proposed-rules.json`, beside the rules file, and waits on the owner:
in the pane it is a row under Waiting, counted in that section's total and the
header's `N waiting`. The Rules section only counts proposals. One that does
not pass writes nothing, and the agent gets a refusal code and the reason. Any
connected agent may propose. A proposal with the id of one already waiting
replaces it. An id a rule in force already has is refused.

A proposal is not in force. It is not read at proposal, at claim or at landing
until the owner saves it: `a` on it under Waiting in the pane, or `tdmcli rules
take <id>` from a terminal. `x` in the pane, or `tdmcli rules pass <id>`,
dismisses it. Neither asks for a `y`: in the pane `u` puts the last save or
dismiss back, so the proposal waits again and, after a save, the rule leaves
the rules file with no entry under `retired`. Both files then hold their bytes
from before the act, unless something else wrote them since; then only that
act is taken out. A save goes through `saveRule`, as `tdmcli rule` does, and
the rule's provenance is the owner and the day of the save. The agent's name
stays in the proposal. No tool writes `decisions.json`.

`f` on a proposed ask rule makes it deny, and `f` again makes it ask, in
`proposed-rules.json`, before it is saved; `a` then saves the verdict shown.
`f` on an ask or deny rule in force, in the pane's Rules, switches it the same
way in `decisions.json`; the entry keeps its place and every other field. An
allow rule has no switch. `i` on a proposal shows it in full, with these keys
at the top, under its verdict. Every one of these acts needs the owner's own
terminal, as `tdmcli rule` does.

| Input | Meaning |
|---|---|
| `say` | The sentence, in the owner's words. Required. |
| `verdict` | `deny`, `ask` or `allow`. Required. |
| `example` | One line the rule must catch; a file path for a `path` rule. Required. |
| `reason` | One line, at most 300 characters: the owner's words, or the event that led to the rule. Shown beside the proposal. Required. |
| `dep`, `import`, `host`, `env`, `path`, `line` | The patterns, as for `tdmcli rule`. Nothing is derived from the sentence. |
| `in`, `notIn` | Folder globs the rule is limited to, or never reads (`scope.paths`, `scope.except`). With `in`, `exampleFile` must be inside one of them. |
| `repo` | The repos the rule is limited to. The replay still runs in the gateway's project folder. |
| `exampleFile` | The file the example line is in. Left out: the example is tried as code, then as each manifest. |
| `id` | The rule's id. Left out: made from the sentence. |

| Refusal | Cause |
|---|---|
| `example_not_caught` | The patterns do not catch the example. |
| `invalid_pattern` | A pattern does not parse, a bad regex included. |
| `invalid_input` | A required input is missing or malformed, or the id is a rule's already. |
| `example_outside_scope` | `exampleFile` is outside the `in` folders, or inside `notIn`. |
| `no_project` | The gateway has no project folder (the HTTP gateway), so there is no history to replay. |
| `rules_file_invalid`, `proposals_file_invalid` | `decisions.json` or `proposed-rules.json` does not parse. |

## Built-in asks and notes

Three things ask even when no rule names them. "New" means absent at the
commit the ticket lands on.

| Detector | Asks when |
|---|---|
| Dependency | A name appears in `package.json`, `go.mod`, `pyproject.toml`, `Cargo.toml` or `requirements*.txt` that no manifest in the repo had. Lockfile-only changes, `workspace:` and other local packages, the repo's own package names, and `// indirect` Go modules not imported in the same diff are ignored. |
| Datastore or service | The first migration in a directory, the first file of an infra kind (docker, vercel, supabase, fly, terraform), or a new `apps/*` unit. Dot-dirs, `docs/`, `assets/`, `scripts/` and tests are ignored. |
| Secret-shaped env var | A code or `.env` line reads a name ending in `_KEY`, `_TOKEN`, `_SECRET`, `_DSN`, `CLIENT_ID` or `PROJECT_ID`, or containing `DATABASE_URL`, that the repo never mentioned. Test and doc files are ignored. |

A rule that names the thing decides it instead: a deny rule refuses it, an
allow rule lets it in. The question shows what the repo already has of that
kind, so you can see when it is a second database.

These are notes on a landing. They never block, and they are listed in the
ticket's result under "Notes for the owner":

| Note | Seen when |
|---|---|
| `host` | A URL in non-test code to a host the repo has never mentioned. Hosts a rule already matched, and reserved names such as `example.com`, are skipped. |
| `weakened` | A test skip marker (`it.skip`, `t.Skip`, `pytest.mark.skip`, ...), a deleted test file, or a changed or deleted CI file. |
| `shortcut` | `TODO`, `FIXME`, `HACK`, `XXX`, "for now", "temporary", "stopgap", "workaround", "quick fix" in non-test code. |

## At landing

`task_complete` answers `completed: false` with a `landing` block, and the
ticket stays `executing`.

| `landing.status` | Cause | What the agent is told |
|---|---|---|
| `decision_denied` | A deny rule matched. Lists each hit. | Your sentence, where it matched, and to change the worktree so the rule no longer matches, commit, and complete again. |
| `decision` | Something asks. A question is written for you. | It is parked, to tell the human, and to complete again after you answer. |
| `decision_error` | The rules file (or the questions file) cannot be used. | Nothing lands until you fix it. Do not edit the file. |
| `model_denied` | A deny model rule catches the claim holder's stated model, or none was stated (`refusal: "model_unknown"`). Read before the diff. | The rule's sentence, that no change to the work lets it land, and to report it. For `model_unknown`: connect again stating the model, then complete again. |
| `usage_denied` | A deny usage rule catches what the ticket's workers used, or the owner answered its question `deny --once` (`question`). Read before the diff. | The reading, the rule's sentence, that no change to the work lets it land, and to report it. |

A deny is checked before asks. When a diff has both a denied thing and a new
thing no rule covers, the deny is reported first, and the question appears on
the next attempt, after the denied thing is gone. A question is asked once per
ticket and thing, however often the agent retries. A question a later landing
no longer raises is marked resolved.

A parked ticket's claim can lapse after about 15 minutes with no heartbeat.
Another worker can then claim it.

The gate never reads answers. An answer works because it is written as a rule,
and the next landing reads the rules.

Each rule a landing hit is logged to `decision-fires.jsonl` beside the rules
file. It is a record for `tdmcli rules` and changes nothing.

## Commands

`tdmcli` here means the build from this branch:
`node /absolute/path/to/apps/mcp-gateway/dist/index.js`. Run `--help` on each
for every flag.

| Command | Does |
|---|---|
| `tdmcli rule "<sentence>" --deny\|--ask\|--allow <patterns> --example "<line>"` | Writes a rule. Patterns, of which one match is enough: `--dep`, `--import`, `--host`, `--env`, `--path` (a changed file), `--line`, `--model` (Model rules), `--usage` (Usage rules). Scope, which limits where the patterns look: `--in <glob>`, `--not-in <glob>`, `--repo`. Also `--example-file`, `--id`, `--limit`, `-C`, `--dry-run`. |
| `tdmcli rules` | Lists the rules, with hit count and when each last fired, then (only when there are some) the retired ones under a `Retired` line, with the day each was retired. |
| `tdmcli rules drop <id>` | Retires a rule. It moves to a `retired` list in the same file, whole, with the day it was retired. |
| `tdmcli rules suggest [-C dir]` | Prints the rules suggested for the repo from what it already has (Suggested rules, below). Reads only: saves nothing and needs no terminal. |
| `tdmcli rules proposed` | Lists the rules agents proposed with `rule_propose` (A rule an agent proposes, above). Reads only. |
| `tdmcli rules take <id>` | Saves a proposed rule through the same check as `rule`, and removes the proposal. Asks no `y`. |
| `tdmcli rules pass <id>` | Dismisses a proposed rule. Asks no `y`. |
| `tdmcli rules restore <id>` | Brings a retired rule back. Its newest `retired` entry moves to the end of `rules`, without the day, and the gate reads it again from the next landing. Refuses when an active rule already has that id. |
| `tdmcli decisions` | Lists open questions, one line each, with the repo, what it already has, and what the agent said. A question from `tdmcli check` opens with its repo and branch and what was checked where a ticket's names the ticket. |
| `tdmcli decisions answer <id> allow` | Lets that one thing in, in that repo. |
| `tdmcli decisions answer <id> deny` | Refuses it from now on. |
| `tdmcli decisions answer <id> use <text>` | Refuses it, with your text as what to use instead. |

`rule` saves only if its own patterns catch the example, and only after it
replays the rule over the repo's last 300 non-merge commits, prints how many it
would have stopped, and you type `y`. `--dry-run` checks and replays without
writing. An `allow` rule is for one named thing in one repo: no wildcards, and
it defaults to the repo you run it in.

Answering, writing, dropping, restoring, taking and passing refuse unless stdin is a terminal, and refuse
inside a Claude Code session, so run them in a separate terminal. There is no
MCP tool for any of them; `rule_propose` only proposes. This is an honesty rail, not a guarantee: a process
running as you can fake a terminal or edit the JSON files directly.

### The hackathon rule

```bash
cd ~/hackathon
tdmcli rule "Use the Factory SDK, not the Claude API." --deny --id factory-sdk \
  --dep @anthropic-ai/sdk --import @anthropic-ai/sdk --host api.anthropic.com \
  --example 'import Anthropic from "@anthropic-ai/sdk";' --repo hackathon
```

A ticket that then adds `@anthropic-ai/sdk` and calls `api.anthropic.com` is
flagged at proposal, sees the rule at claim, and is refused at landing with:

```text
The owner's rules refuse this landing:
- Rule factory-sdk: "Use the Factory SDK, not the Claude API." Found: deps @anthropic-ai/sdk at package.json:6; imports @anthropic-ai/sdk at src/summary.ts:1; hosts api.anthropic.com at src/summary.ts:3.
Do what the rule says instead. <worktree> now holds the tree that would land: change it there so the rule no longer matches, commit, then call task_complete again. The rules are the owner's and live outside the repo; do not edit them or work around them.
```

The integration branch does not move. Once the code uses the Factory SDK the
repo already has, the next `task_complete` lands it. That run was done end to
end against a throwaway server and repo. The rule was saved through the
function the command calls after its terminal check, because the run had no
terminal.

## Without a board

For everyday work with no ticket and no board, the same gate runs on the diff
in the repo, whichever agent wrote it. It needs no canvas, no server, no
`.mcp.json` and no `TANDEM_VCS`. The rules and questions are the same files.

### Setting a project up

Run once, in the repo:

```bash
tdmcli init --gate                  # or tdmcli init --pane --gate, to open the pane too
```

It installs three hooks, each running the same program that ran init:

| Hook | Where it goes | Runs |
|---|---|---|
| git `pre-commit` | wherever git runs this repo's hooks | `check --staged --hook` before every commit |
| git `pre-merge-commit` | the same folder | `check --range HEAD..<merged head>` before a merge commit |
| Claude Code `Stop` | the project's `.claude/settings.json` | `check --worktree --hook claude` when a turn ends |

```text
  Wrote .git/hooks/pre-commit: the decision gate (check --staged) runs before every commit in this repo.
  Wrote .git/hooks/pre-merge-commit: the decision gate (check --range) runs over every commit a merge brings, before the merge commit.
  Remove them with init --gate --remove. git commit --no-verify (or git merge --no-verify) skips them once.
  Wrote .claude/settings.json (hooks.Stop): when a Claude Code turn ends, the decision gate (check --worktree) runs over the uncommitted work.
  Start a new Claude Code session in this folder to use it.

  Codex: add this to .codex/hooks.json yourself (init does not write it).
  Codex runs a project's hooks only in a trusted project, and skips a new or changed hook until you review it in /hooks.
```

followed by the Codex block (below). With `--pane` it also adds the pane's
session-start hook to the same file and prints the status line (PANE.md).

A second run changes nothing. `init --gate --remove` takes every hook out and
leaves the rest of each file as it was; the settings file is written back
as 2-space JSON, and deleted when the hook was all it held. In
`.claude/settings.json` every other key and hook is kept, other `Stop` hooks
included, and the hook is recognized by its command, so one written from an old
program path is updated in place. A folder that is not a git repo is refused in
one line, and so is your home folder, whose `.claude/settings.json` is your
settings for every project. A settings file that is not valid JSON is refused
before anything is written.

### When an agent commits

The `pre-commit` hook checks exactly what the commit is about to record: the
index git hands it, so `git commit -a` and `git commit <path>` are checked as
committed, and a file that is not in the commit is not checked. A deny stops the
commit with the rule's sentence and tells the agent to change the code, not the
rules, and not to use `--no-verify`. An ask stops it with the question and tells
the agent to tell you it is waiting on you and to commit again after you answer.
A malformed rules or questions file stops every commit, naming the bad rule, as
it refuses every landing. Anything else that goes wrong (the program moved or
was deleted, a crash, a git failure) prints one warning line and lets the commit
through. The check adds about 0.2 seconds and makes no network call.

The hook goes wherever git runs this repo's hooks (`git rev-parse --git-path
hooks`), so a linked worktree uses its main checkout's hook. A `core.hooksPath`
in the repo (`.githooks`, `.husky`) is written to, and init says so: a tool that
manages that folder may rewrite it. One outside the repo is refused with the
line to add yourself. Git config is only read. An existing shell `pre-commit`
gets the gate as one block between `# >>> tandem gate >>>` and
`# <<< tandem gate <<<` after its first line, so the gate runs first and the
rest still runs and still decides. Any other hook is renamed to
`pre-commit.local` and run after the gate by a small shell `pre-commit`.
`--remove` puts back exactly what was there, with its mode. A symlinked or
non-executable `pre-commit` is refused with what to do. `pre-merge-commit` is
written, kept and removed the same way (`pre-merge-commit.local` for a hook
that is not a shell script), and init reads both before writing either, so a
refusal changes neither.

### When a branch is merged

A ticket's commit was read by the rules when it landed. The merge read catches
the commits that did not come through a landing: a commit made by hand on an
epic branch, or one that skipped the commit hook. git runs `pre-merge-commit`
when `git merge` (or `git pull`) is about to make a merge commit, and names
each merged head in a `GITHEAD_<sha>` variable (`MERGE_HEAD` is not written
yet at that point). The hook runs `check --range HEAD..<sha>` for each, which
reads every commit the merge brings, one by one, oldest first:

| The commit | Read |
|---|---|
| has a `Tandem-Ticket` trailer | `landed, read at landing`. Only rules saved after its date (the committer date) are read over it again, and only their denies count. |
| has none | the rules and the built-in detectors, over that commit alone |

```text
3 commits in HEAD..4f1c2a9e07:
  0b9d1e33a1  landed   Notes module  (TDM-1, read at landing)
  7c2e5f0d18  landed   Client  (TDM-2, read at landing)
  4f1c2a9e07  refused  Agent made by hand  (rule factory-sdk)

4f1c2a9e07 Agent made by hand
Refused by the owner's rule factory-sdk: "Use the Factory SDK, not the Claude API."
  agent.ts:1  imports @anthropic-ai/sdk
```

A deny in any commit stops the merge and names the commit. A later commit that
takes the denied line out again does not clear it: the commit itself has to be
rewritten (`git rebase -i`, or the branch squashed). With no deny, a commit
that adds something new no rule decides makes the gate run once over the
merge as one diff: the question is written once, and a thing a later commit
took out again is not asked about. A question stops the merge as it stops a
commit. A malformed rules or questions file stops it too; any other failure
prints one line and lets the merge through.

A rule's date is `provenance.at`, which `tdmcli rule` and an answer write as a
day: a day counts to its end, so a rule saved on the day of a landing is read
over that landing's commits. A rule with no date is read over every landed
commit.

### When an agent ends a turn

Agents usually leave small work uncommitted, which a commit hook never sees.
Claude Code runs the `Stop` hook each time Claude finishes responding (not
after you interrupt it). The hook checks the uncommitted work: the working
tree, tracked and untracked files that are not ignored, against HEAD, in the
folder the agent is working in (the `cwd` the hook is handed, so a worktree the
agent entered is the one checked). Work the agent committed during the turn is
the commit hook's job; this check compares against the new HEAD and does not
see it.

| The check finds | What happens |
|---|---|
| Nothing to report | Nothing is printed and nothing is written. About 0.2 seconds. |
| A deny, on the first stop | The hook answers `{"decision": "block", "reason": ...}`. Claude Code does not end the turn and hands Claude the reason: your sentence, each `file:line`, and to fix it, then finish. |
| A deny, when a stop hook already continued this turn | The hook does not block again, or a turn the agent cannot fix would never end. The turn ends, and you see one line: the work is still refused by rule X, with your sentence and where, and has not been accepted. |
| Something new | Never blocks. The question is written once and the pane rings. You see one line naming the question and where to answer it. |
| A malformed rules or questions file | Never blocks. You see one line: the file is broken, the turn was not checked, and every commit and landing is refused until it is fixed. |
| Anything else (not a git repo, a crash, the program gone, the 30-second timeout) | The turn ends as usual, with at most one warning line. |

The refusal Claude is handed reads:

```text
Refused by the owner's rule factory-sdk: "Use the Factory SDK, not the Claude API."
  package.json:5  deps @anthropic-ai/sdk

Change the code so the rule no longer matches. The rules are the owner's and live outside the repo: do not edit them or work around them.
tandem gate: your turn did not end, because this uncommitted work is refused. Fix it, then finish. If you cannot, tell the human why and stop: the work stays refused either way.
```

The one-line messages go to you, not to Claude. The Claude Code hooks page
(read on 2026-11-29) gives a `Stop` hook no way to tell Claude something while
letting the turn end: `additionalContext` continues the conversation, and
`continue: false` with a `stopReason`, which Claude would see later, also
overrides every other `Stop` hook's continuation (`/goal` is one). So those
lines are a `systemMessage`, which the page describes as a warning shown to the
user. Claude learns of an open question when it next commits.

The hook is not installed for `SubagentStop`. Subagents share the working tree,
and the main turn's `Stop` runs after them.

### Codex

init prints the matching block for `.codex/hooks.json` and does not write it:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x <node> ] && [ -f <index.js> ] || { printf '%s\\n' '{\"systemMessage\":\"tandem gate: <node> <index.js> is not there any more, so this turn was not checked; run init --gate in this project again.\"}'; exit 0; }; <node> <index.js> check --worktree --hook codex",
            "timeout": 30
          }
        ]
      }
    ]
  }
}
```

With `--pane` the block has the pane's `SessionStart` hook too. Status, from
the Codex hooks page as read on 2026-11-29: hooks are on by default, a
project's `.codex/hooks.json` loads only in a trusted project, and a new or
changed hook is skipped until you review it in `/hooks`. The same page says
Codex's `Stop` reads the same JSON: `decision: "block"` makes Codex go on with
the reason as a new prompt, `systemMessage` is "surfaced as a warning in the UI
or event stream", `stop_hook_active` says the turn was already continued, and
exit 0 with no output is success. `--hook codex` answers exactly as
`--hook claude` does. The block has not been run under Codex.

### Where the questions show up

A question from either hook, or from running `tdmcli check` yourself,
shows in the pane as one card per repo and branch, in `tdmcli decisions`,
and in what the hook prints. It reads with its repo and branch where a ticket
question names the ticket:

```text
q-4deb39bb  shop on main, uncommitted work: new dependency stripe in package.json (package.json:4). Allow it?
```

`a commit being made` for a staged check, `the commits in main..feature` for a
range. `tdmcli decisions answer <id> ...` answers it exactly as it answers a
ticket's: the rule is scoped to the repo, and its provenance records the branch
and the kind of check where a ticket's records the ticket. After an allow the
next check there passes: the commit goes through, or the turn ends quietly.
After a deny the next check is refused with your sentence. Every other open
question about the same thing in the same repo that the new rule settles the
same way is closed with it.

### The command: `tdmcli check`

Every hook runs this command, and you can run it yourself. `--staged` (the
default) checks the index against HEAD, `--worktree` the working tree with
untracked files that are not ignored, `<base>..<head>` a range as one diff. `--json` prints
one object, `-C <dir>` runs elsewhere. It exits 0 and prints nothing when
clean, 1 on a deny (each rule's sentence and every `file:line`), 2 when it
asked you (the question is written once per repo, branch and thing, and
resolved when a later check on that branch no longer finds it), 3 when the gate
cannot run (a malformed rules file, not a git repo), 64 on a usage error. Notes
go to stderr and never change the exit code. It builds the trees in a scratch
index outside the repo, so the index, working tree, HEAD, refs and config are
not changed. Its questions carry `from` (the kind and branch) instead of
`ticket`, and its fires carry `branch` and `from` (and `range`, for a range)
instead of `taskId`.

`--range <a>..<b>` reads every commit in the range one by one, as the merge
hook does, and prints one line per commit with its verdict (`clean`, `landed`,
`refused`, `asks`). Merge commits in the range are left out. It exits 0 when
every commit passes, 2 when any commit is refused or asks, or the rules or
questions file is malformed, 3 when it cannot run (a revision that does not
resolve, not a git repo), 64 on a usage error. `--json` prints one object with
a `commits` list. It goes with neither `--hook` nor another mode.

`--hook <caller>` speaks a hook's contract. `--hook git`, or a bare `--hook`
(what installed `pre-commit` hooks run), goes with `--staged` only: exit 2
stops the commit, 0 lets it through. `--hook claude` and `--hook codex` go with
`--worktree` only (the default for them), read the `Stop` input on stdin, always
exit 0, and print the hook's JSON or nothing.

### Limits

- **`git commit --no-verify` skips the commit hook.** The agent is told not to,
  and nothing stops it.
- **An agent can read a turn-end refusal and still stop.** The second stop goes
  through by design, so the most the hook does is send the agent back once.
  `stop_hook_active` is true after any stop hook continued the turn, so after
  another hook (such as `/goal`) continued it, the first denied stop goes
  through too, with the line to you. Claude Code also ends a turn after eight
  continuations in a row.
- **The agent is not told about a question at a turn end.** Only you see that
  line (above).
- **The turn-end check does not see committed work**, and the commit hook does
  not see a merge that resolves cleanly or commits a rebase replays as they
  were. For `git commit --amend` it checks what the amend changes. A ticket
  landing and `tdmcli check <base>..<head>` check all of these.
- **The merge hook does not run on every merge.** git skips `pre-merge-commit`
  on a fast-forward (no merge commit is made), on `git merge --squash` and
  `--no-commit`, and on a merge that stops on a conflict (the commit that ends
  it runs `pre-commit`, over the whole merge as one diff). `git merge
  --no-verify` skips it. Merge commits inside the merged branch are not read.
- **Landed is read from the trailer alone.** `check` makes no network call, so
  it does not ask the board whether the ticket is done, and nothing records the
  tree a landing made to compare with. A commit with a `Tandem-Ticket` trailer
  typed by hand passes as landed, and is read only for rules saved after its
  committer date, which the committer sets.
- **Hooks are pinned to a program path.** Both name the `node` binary and the
  script that ran init. A Node upgrade or a cleared npx cache moves them; the
  hooks then print one line and check nothing. Run `init --gate` again.
- **The Codex block is printed, not written, and has not been run.**
- **Hooks have not run in a real session.** As of this writing the turn-end
  hook has been run by hand and by tests, with the `Stop` input on stdin, in
  throwaway repos, never by Claude Code or Codex.
- **Things that leave no diff are invisible.** A cloud database or hosted
  service made from a CLI is not in any diff, so neither hook sees it.

## Settings

| Variable | Default | Purpose |
|---|---|---|
| `TANDEM_VCS` | on | `0` (or `false`, `off`, `no`) turns the gate off, with the rest of [VCS.md](VCS.md). |
| `TANDEM_DATA_DIR` | `~/.tandem` | Where `decisions.json` lives. |
| `TANDEM_DECISIONS` | none | The rules file's path, overriding the above. Used by tests. |

The questions file `decision-questions.json` and the fire log
`decision-fires.jsonl` sit beside the rules file.

## Proposal-time matching

At proposal there is only text, so the check reads what the text says it will
bring in: the names of dependencies, imports, hosts and env vars that a rule or
a built-in detector covers, and nothing else. A rule's `lines`, `blocks`,
`paths` and `commands` patterns are read only against a real diff, at landing. A
`lines` regex is written for code; read against prose, it matches a quoted
sentence or a word in a description by accident. So a rule whose only patterns
are `lines` never holds a plan, on any approval policy, and the landing gate
still reads it against every added line. It runs in the gateway unless `TANDEM_VCS=0`, against the repo's main
checkout at HEAD. In a plain folder holding repos (VCS.md, "Workspaces") each
ticket is checked in every repo its `Repo:` line or paths name, so a rule
scoped to one repo and the detectors apply there; a ticket whose repos cannot
be determined, and the epic's own text, are checked against unscoped rules
only. A ticket is held back (`requiresApproval: true`) when any of these
holds; everything else gets no flag.

| Reason | Held back when |
|---|---|
| Rule | A deny or ask rule matches the text. `deps` and `imports` match whole names, `hosts` and `env` anywhere. `lines`, `blocks`, `paths` and `commands` are not read. A rule limited to a folder is read only in a ticket that names a path in it (A rule limited to a folder, below). |
| Dependency | The text adds a package that no manifest at HEAD lists, read with the landing detector's manifest readers. |
| Datastore or service | The text names a datastore or service the repo has no file or dependency for: the landing detector's infra kinds (docker, vercel, supabase, fly, terraform) found by the same file patterns, plus postgres, mysql, sqlite, mongodb, redis, dynamodb, firebase, elasticsearch, kafka, rabbitmq, s3, cloudflare, netlify, heroku, kubernetes, clickhouse, pinecone, qdrant, weaviate and planetscale, found by a dependency or a tracked path naming them. |
| Secret-shaped env var | The text names a variable matching the landing detector's pattern that appears nowhere in the repo. |

An allow rule that names the thing silences it, as at landing. A deny or ask
rule that names it gives its own verdict and sentence.

### A rule limited to a folder

A ticket has no diff, so the paths its text names stand in for the files it
will change. Each line of the text is settled once for each path the ticket
names, as if it were a line added to that file: `scope.paths` and
`scope.except` are read against the path, and the most specific scope wins,
then deny over ask over allow, as at landing. A ticket that names no path is
settled once with no file, and a rule that has `scope.paths` is not in force
there.

| Rule | Read at proposal in |
|---|---|
| `scope.paths` (with or without `scope.except`) | A ticket that names a path inside `paths` and outside `except`. Not a ticket that names only other paths, and not a ticket that names no path. |
| `scope.except` only | Every ticket, except one where every named path is inside `except`. |
| Neither | Every ticket. |

An allow rule limited to a folder wins over a broader deny or ask only at the
named paths inside the folder. So it silences the broader rule, or a detector,
only when every path the ticket names is inside it, and never in a ticket that
names no path. A ticket that names one file in the folder and one outside is
still held by the broader rule.

What counts as a path a ticket names, anywhere in its title and body (the
`Surface:` line, prose, backticks, a `Check:` line), read by `pathsNamedIn` in
`decisions.ts`:

- a run of letters, digits and `_ . - / @` with a `/` in it: `apps/api/internal/api/task_status_handler.go`, `apps/web/src/`;
- a file name with no folder that ends in a known extension (`.ts`, `.go`, `.md`, `.json`, `.sql`, `.py` and the like) or is a manifest: `decisions.ts`, `schema.sql`, `go.mod`.

Backticks, quotes, brackets and a `:41` line number end the run. A leading `./`
and a trailing full stop are dropped. A glob keeps the folder before its first
`*`: `test/pane*.test.ts` is `test/`. A folder named without a file is inside
the globs under it: `apps/mcp-gateway/src/pane` is inside
`apps/mcp-gateway/src/pane/**`. A folder above the scope is not inside it:
`cd apps/mcp-gateway` does not bring a rule about `apps/mcp-gateway/src/pane/**`
into force.

Not a path: a run that starts with `/`, `~`, `$` or `@` (the rest of a URL, a
route such as `/api/config`, a file outside the repo, a scoped package), and a
run with no letter (`1/8`).

Paths are read as written, from the repo root. In a plain folder holding repos,
a path that starts with the repo's folder name, or an absolute path inside the
repo, is also read from that repo's root. No model reads the text and nothing
checks that a path exists: the same text gives the same answer.

Limits:

- A path written from a package folder (`src/pane/view.ts` for `apps/mcp-gateway/src/pane/view.ts`) is not inside a scope written from the repo root, so the rule is not read in that ticket.
- A path in an example counts like any other. A ticket about the API that writes `apps/mcp-gateway/src/pane` in a sentence is read by a rule limited to that folder.
- Two words joined by a slash (`deny/ask`) are a path that sits in no folder. A file name with no folder (`view.ts`) is inside a scope only when the glob matches the bare name (`*.ts`, `**/*.ts`).
- A ticket that names no path is not held by a rule limited to a folder, whatever it goes on to change.

The landing check reads the diff and not the ticket, so none of this changes
it: a commit that adds a matching line in the folder is caught there, whatever
the ticket named.

What counts as adding a dependency:

- a name in an install command (`pnpm add x`, `go get x`, `pip install x`) or an import line;
- a backticked name, a scoped `@scope/name`, a module path such as `github.com/x/y`, or a capitalised name, right after a verb that brings a thing in (add, install, use, adopt, switch to, integrate, depend on, migrate to, replace ... with);
- a backticked name in a sentence that names a manifest and adds to it ("Add `stripe` to package.json").

A capitalised or backticked name after a verb, with no package word next to it
and no manifest in the sentence, also has to be absent from the repo's code
(source and config files, not docs, tests or lockfiles), so backticked project
words such as `auto` are not taken for packages.

What is never read as adding:

- a name the clause takes out: after remove, drop, delete, instead of, rather than, not, without, avoid, replace (the name after "with" is added), switch or move from (the name after "to" is added);
- a `Check:` line, which is a command the worker runs, or a `Done when` line that names a test file or says what tests show, which describes a test case ("a diff adding x is refused");
- a backticked identifier (camelCase, `snake_case`, CONSTANTS), a file path, a flag, a Node built-in, or a name followed by a word such as column, field, flag, table or test;
- for a rule, a plain lowercase word written as English: a `requests` rule matches "install `requests`" and "add Requests", not "failed requests".

The epic's own text is reported but holds nothing back; its tickets carry the
work. The reasons come from one function, `proposalReasons(text, repoRoot,
rules)` in `decisions.ts`, which reads the repo once per root and caches it for
30 seconds.

`tellHuman` mentions approval only when something waits on you. Under `auto`
with nothing held back, the epic is born approved and the `epic_propose`
answer's `tellHuman` says it started, how many tickets are in the ready queue
and where to watch. With some held back, the epic is proposed with them: the
line says how many started, names the tickets that wait, and that approving the
epic releases them.

- Misses: a dependency named in plain prose with no backticks and no capital
  ("add stripe"), a word the repo's code already uses (a comment saying
  "Stripe-style" hides `stripe` after a bare verb), near names, and text
  changed later with `task_amend`, which is not checked. The landing gate
  reads the real diff and catches these.
- Measured on 2026-11-30 over the 72 tickets of this repo's own board, against
  this repo at HEAD: with no rules it holds back none of them (none adds a
  dependency, datastore or secret). With four sample rules (the hackathon
  deny, a one-database deny on supabase, pg and redis, a useEffect ask, a
  `requests` ask) it holds back 2, both tickets that build the gate and name
  `api.anthropic.com` as the thing to catch. Before the `Done when` and
  product-name tightening it held back 4 with no rules, all of them test
  cases or examples.

## How often it asks

On 634 commits (340 in agentcanvas, 294 in anybench), the three detectors
asked on 23, about one in 28. That is lower than the Design note's "about one
per ten", which was measured on a wider detector set.

## Kill criteria

Two weeks after slice 1 runs, stop or rework it if any of these hold:

- More than 3 questions a day.
- Allow rate above 85%.
- Fewer than 2 answers that changed what shipped.
- A banned decision on main with its rule active.
- Median answer time over 30 minutes.

## Known limits

- **A resource created from a CLI leaves no diff.** A cloud database or hosted
  service made with a command is invisible to the landing gate. The slice 2
  tool-call hook is meant for this.
- **The gate does not judge checks.** A check written by the fleet can be weak.
- **Misses are unmeasured.** How many real bad decisions the detectors miss
  has not been measured. A large feature that adds no dependency, datastore or
  secret is not asked about.
- **Landing is in the gateway.** Agents on other machines are not covered.
- **Never run at a real terminal.** The interactive save in `rule`, the
  answer in `decisions answer`, `rules drop` and `rules restore` have tests,
  but nobody has typed them at a terminal yet.
