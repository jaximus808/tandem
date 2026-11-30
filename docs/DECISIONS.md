# Decision gate (dev build)

Off by default. It is part of the ticket landing in [VCS.md](VCS.md) and runs
only with `TANDEM_VCS=1` on the gateway. With the flag off, nothing here reads
a file or changes an answer.

You write your decisions once, as rules. A script checks every ticket against
them. A diff that breaks a `deny` rule cannot land. Something new that no rule
covers parks the ticket with a question for you. Your answer is written as a
rule, so it is asked once. Agents stay trusted for everything the rules do not
cover. No model is called anywhere in the gate, and an agent's own report is
never read to decide.

## Where it checks

| Point | What happens |
|---|---|
| `task_propose` / `epic_propose` | The ticket and epic text is matched against your rules. Hits come back as `decisionWarnings` and in `tellHuman`. A ticket with a deny hit is proposed with `requiresApproval: true`, so it needs its own approval and an approved epic does not release it. The proposal is never refused. |
| `task_claim` | The answer carries `_decisions`: your deny and ask rules for this repo, one line each, so the worker knows them before it writes code. |
| `task_complete` | The landing gate. Your rules and three built-in detectors run over exactly the commit that would land, before the ticket's check. This is the one that holds. |

The claim answer looks like this (from the run below):

```text
The owner's rules for this repo. Landing checks your diff against them by script: a deny refuses the landing, an ask parks the ticket until the owner answers. Build to them from the start:
- deny (factory-sdk): "Use the Factory SDK, not the Claude API."
```

A rule limited to some paths adds `Only in <paths>.` to its line. No rules
file, or no deny or ask rule for this repo: `_decisions` is absent. A malformed
file is named there instead, and the claim still succeeds. At most 20 rules are
listed, then a pointer to `tandem-mcp rules`.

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
| `scope.paths`, `scope.except` | Path globs the rule is limited to, or never applies to. |
| `match` | What a script looks for in added lines: `deps` (a manifest entry), `imports`, `hosts`, `env` (a variable name), `lines` (a regex), `paths` (a changed file). `commands` is accepted but not matched yet. |
| `example` | One line the rule must catch. Checked when the rule is written. |
| `provenance` | Optional: `by` and `at`, who wrote it and when. An answer to a ticket's question adds `ticket`; an answer to a question from `tandem-mcp check` adds `branch` and `from` (`staged`, `worktree` or `range`) instead. |

Every pattern comes from what you typed. Nothing is derived from the sentence.

At one place (an added line or a changed file), the most specific scope wins
first: a rule scoped to paths beats one scoped to repos, which beats an
unscoped one. Among rules of the same scope, deny beats ask beats allow. So a
narrower `allow` overrides a broader `deny` at that place, and only there.

An unscoped rule matches every added line in every file, tests and docs
included. Replaying the hackathon rule with `--env ANTHROPIC_API_KEY` added over
this repo's 350 commits hit 6: one docs line naming that variable, and five of
this branch's own test fixtures. `--repo` limits a rule to one repo.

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
file. It is a record for `tandem-mcp rules` and changes nothing.

## Commands

`tandem-mcp` here means the build from this branch:
`node /absolute/path/to/apps/mcp-gateway/dist/index.js`. Run `--help` on each
for every flag.

| Command | Does |
|---|---|
| `tandem-mcp rule "<sentence>" --deny\|--ask\|--allow <patterns> --example "<line>"` | Writes a rule. Patterns: `--dep`, `--import`, `--host`, `--env`, `--path`, `--line`. Also `--example-file`, `--repo`, `--id`, `--limit`, `-C`, `--dry-run`. |
| `tandem-mcp rules` | Lists the rules, with hit count and when each last fired, then (only when there are some) the retired ones under a `Retired` line, with the day each was retired. |
| `tandem-mcp rules drop <id>` | Retires a rule. It moves to a `retired` list in the same file, whole, with the day it was retired. |
| `tandem-mcp rules restore <id>` | Brings a retired rule back. Its newest `retired` entry moves to the end of `rules`, without the day, and the gate reads it again from the next landing. Refuses when an active rule already has that id. |
| `tandem-mcp decisions` | Lists open questions, one line each, with the repo, what it already has, and what the agent said. A question from `tandem-mcp check` opens with its repo and branch and what was checked where a ticket's names the ticket. |
| `tandem-mcp decisions answer <id> allow` | Lets that one thing in, in that repo. |
| `tandem-mcp decisions answer <id> deny` | Refuses it from now on. |
| `tandem-mcp decisions answer <id> use <text>` | Refuses it, with your text as what to use instead. |

### Without a ticket: `tandem-mcp check`

`tandem-mcp check` runs the same gate over any diff, with no board, ticket,
server or `TANDEM_VCS`. `--staged` (the default) checks the index against
HEAD, `--worktree` the working tree with untracked files that are not
ignored, `<base>..<head>` a range. `--json` prints one object, `-C <dir>`
runs elsewhere. It exits 0 and prints nothing when clean, 1 on a deny (each
rule's sentence and every `file:line`), 2 when it asked you (the question is
written once per repo, branch and thing, and resolved when a later check on
that branch no longer finds it), 3 when the gate cannot run (a malformed rules
file, not a git repo), 64 on a usage error. Notes go to stderr and never
change the exit code. It builds the trees in a scratch index outside the repo,
so the index, working tree, HEAD, refs and config are not changed. Its
questions carry `from` (the kind and branch) instead of `ticket`, and its
fires carry `branch` and `from` (and `range`, for a range) instead of
`taskId`.

Such a question reads with its repo and branch where a ticket question names
the ticket:

```text
q-4deb39bb  shop on main, uncommitted work: new dependency stripe in package.json (package.json:4). Allow it?
```

`a commit being made` for a staged check, `the commits in main..feature` for a
range. `tandem-mcp decisions answer <id> ...` answers it exactly as it answers a
ticket's: the rule is scoped to the repo, and its provenance records the branch
and the kind of check where a ticket's records the ticket. After an allow the
next check there passes; after a deny the next check is refused with your
sentence. As for any answer, every other open question about the same thing in
the same repo that the new rule settles the same way is closed with it: the same
thing asked from another branch, or by a ticket, in that repo. The pane shows
these questions as one card per repo and branch (PANE.md).

#### Before every commit: `tandem-mcp init --gate`

`tandem-mcp init --gate`, run in a repo, installs a git `pre-commit` hook that
runs `check --staged --hook` with the same program that ran init. git is the
one thing every agent shares (Claude Code, Codex, Cursor, a person), so this is
how the gate reaches all of them. It needs no canvas, no server and no
`.mcp.json`, and changes nothing else. A second run changes nothing;
`init --gate --remove` takes it out. `git commit --no-verify` skips it, which
is the same honesty rail as the terminal check.

```text
  Wrote .git/hooks/pre-commit: the decision gate (check --staged) runs before every commit in this repo.
  Remove it with init --gate --remove. git commit --no-verify skips it for one commit.
```

The hook checks exactly what the commit is about to record: the index git
hands it, so `git commit -a` and `git commit <path>` are checked as committed,
and a file that is not in the commit is not checked. A deny stops the commit
with the rule's sentence and tells the agent to change the code, not the
rules, and not to use `--no-verify`. An ask stops it with the question and
tells the agent to tell you it is waiting on you and to commit again after you
answer. A malformed rules or questions file stops every commit, naming the bad
rule, as it refuses every landing. Anything else that goes wrong (the program
moved or was deleted, a crash, a git failure) prints one warning line and lets
the commit through: a broken tool never blocks every commit. The check adds
about 0.2 seconds (node starting) and makes no network call.

Where it goes: wherever git runs this repo's hooks (`git rev-parse --git-path
hooks`), so a linked worktree uses its main checkout's hook. A `core.hooksPath`
in the repo (`.githooks`, `.husky`) is written to, and init says so: a tool
that manages that folder may rewrite it. A `core.hooksPath` outside the repo
(a shared hooks folder) is refused with the line to add yourself. Git config is
only read, never written.

An existing `pre-commit` is kept byte for byte. A shell script gets the gate as
one block between `# >>> tandem gate >>>` and `# <<< tandem gate <<<`, right
after its first line, so the gate runs first and the rest of the hook still
runs and still decides; either one can stop the commit. Any other hook (a
binary, or a script for another interpreter) is not edited: it is renamed to
`pre-commit.local`, and a small shell `pre-commit` runs the gate, then it.
`--remove` puts back exactly what was there, with its mode. A symlinked or
non-executable `pre-commit` is refused with what to do.

What it does not see: git runs no `pre-commit` hook for a merge that resolves
cleanly, and runs it during a rebase only in some modes (not for commits a
rebase replays as they were), so those commits are not checked. For
`git commit --amend` it checks what the amend changes against the commit being
amended, not that commit's own changes, which its own commit already checked. A
ticket landing and `tandem-mcp check <base>..<head>` check all of these.

`rule` saves only if its own patterns catch the example, and only after it
replays the rule over the repo's last 300 non-merge commits, prints how many it
would have stopped, and you type `y`. `--dry-run` checks and replays without
writing. An `allow` rule is for one named thing in one repo: no wildcards, and
it defaults to the repo you run it in.

Answering, writing, dropping and restoring refuse unless stdin is a terminal, and refuse
inside a Claude Code session, so run them in a separate terminal. There is no
MCP tool for any of them. This is an honesty rail, not a guarantee: a process
running as you can fake a terminal or edit the JSON files directly.

### The hackathon rule

```bash
cd ~/hackathon
tandem-mcp rule "Use the Factory SDK, not the Claude API." --deny --id factory-sdk \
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

## Settings

| Variable | Default | Purpose |
|---|---|---|
| `TANDEM_VCS` | off | `1` turns the gate on, with the rest of [VCS.md](VCS.md). |
| `TANDEM_DATA_DIR` | `~/.tandem` | Where `decisions.json` lives. |
| `TANDEM_DECISIONS` | none | The rules file's path, overriding the above. Used by tests. |

The questions file `decision-questions.json` and the fire log
`decision-fires.jsonl` sit beside the rules file.

## Proposal-time matching

Ticket text has no manifest and no imports, so names are matched as words:
`deps` and `imports` as whole names, `hosts` and `env` anywhere, `lines` per
line. `paths` and `commands` are not read. It is a warning only.

- False positives: a ticket that names a thing in order to remove it, and
  dependency names that are common words.
- Misses: near names (a different package for the same service), and text
  changed later with `task_amend`, which is not checked.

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
