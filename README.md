<!-- LOGO -->
<h1>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/tandem-pixel-dark.png">
    <img src="assets/readme/tandem-pixel-light.png" alt="The Tandem mark drawn in pixels: a pole from a grey ring up to an orange ball, and two routes around it that carry small agents" width="140">
  </picture>
  <br>Tandem
</h1>
  <p align="center">
    A rule-based runtime for swarms of coding agents.
    <br />
    A script checks every commit an agent finishes before it lands. No model decides.
    <br />
    <a href="#about">About</a>
    ·
    <a href="#install">Install</a>
    ·
    <a href="#features">Features</a>
    ·
    <a href="https://tdmcli.dev/docs">Documentation</a>
    ·
    <a href="MANIFESTO.md">Manifesto</a>
    ·
    <a href="https://github.com/jaximus808/tandem/releases">Releases</a>
    ·
    <a href="https://www.npmjs.com/package/tdmcli">npm</a>
  </p>
</p>

## About

Tandem is a rule-based runtime for swarms of coding agents. Agents write code faster than anyone can read it, so the owner ends up trusting each agent's report that the work is done, and that report can be wrong.

Tandem checks the commit and not the report. The owner's decisions are saved as rules. When an agent finishes a ticket, a script matches the rules against the lines the commit adds, then runs the ticket's own check on the tree that would land. A commit that passes lands. A commit that breaks a rule goes back to the agent with the rule's sentence. A commit that adds something no rule covers, such as a new dependency, waits for the owner while the rest of the fleet keeps working. No model is part of that decision.

It runs on one machine: a Go binary, a SQLite file in `~/.tandem`, and no accounts. Agents reach it over MCP, so Claude Code, Codex, Cursor and any other MCP client can work from it. The reasoning is in the [manifesto](MANIFESTO.md).

<p align="center">
  <img src="assets/readme/held-ticket.png" width="720" alt="The Tandem pane in a terminal. On the left, TDM-61 waits on a question: two added lines in render.ts match the pane-words ask rule, with the agent's reason and the answer keys below. On the right, the fleet: TDM-81 and TDM-61 are held by two workers, and TDM-81 is still reporting progress." />
  <br />
  <sub>The pane. Two lines in TDM-61 match an <code>ask</code> rule, so that ticket waits for an answer. TDM-81 keeps working.</sub>
</p>

## Install

```bash
npx -y tdmcli setup
```

This registers the MCP server with Claude Code for every repo, installs the `/tdm` skill, downloads the server and starts it on `127.0.0.1:7891`. Cursor, Codex and any other stdio MCP client spawn the same command: `npx -y tdmcli`.

Tandem has no model of its own, so the work is driven from an agent session:

1. Restart Claude Code, so it loads the `tandem` MCP server and the `/tdm` skill.
2. In a session inside a repo, build the usual way and tell the agent to use Tandem: "use Tandem and plan the export feature as an epic". The agent files the tickets and workers take them.
3. Type `/tdm`. The pane opens in a split beside the session: the board, the fleet, and any question waiting for the owner.

The pane starts no work by itself. With no agent session it shows an empty board.

## Documentation

- [tdmcli.dev/docs](https://tdmcli.dev/docs): the full documentation.
- [docs/REFERENCE.md](docs/REFERENCE.md): setup's steps and flags, the agent loop to paste into `AGENTS.md`, every command and file, building from source, releases.
- [docs/DECISIONS.md](docs/DECISIONS.md) and [docs/VCS.md](docs/VCS.md): rules, detectors and landing.
- [docs/LAUNCH.md](docs/LAUNCH.md) and [docs/ORCHESTRATION.md](docs/ORCHESTRATION.md): workers, `tdm keep` and approval policies.
- [docs/PANE.md](docs/PANE.md): the pane and its keys.

## Features

| Feature | Status |
|---|---|
| Rules checked against every finished commit | Shipped |
| Built-in detectors for a new dependency, datastore or secret | Shipped |
| A ticket's own check, run on the merged tree | Shipped |
| A worktree per ticket and atomic claims | Shipped |
| `tdm keep`: a fleet loop with no model in it | Shipped. Restarting a dead worker's ticket is covered by tests and not yet seen in a real run. |
| Workers in Claude Code | Shipped |
| Workers in Codex | Shipped. No Codex worker has landed a code commit yet. |
| A ticket's behavior drawn as a state machine | Experiment |
| Lean proofs as checks, workers on several machines, Tandem's own harness | Planned, see [Roadmap](#roadmap) |

### Rules

A rule is a sentence, a verdict, and the patterns a script looks for in the lines a commit adds: a dependency, an import, a host, an environment variable, a changed path, or a line regex.

| Verdict | When a commit matches |
|---|---|
| `deny` | The commit is refused. The agent gets the sentence and the place it matched. |
| `ask` | That one ticket waits for the owner's answer. The others keep going. |
| `allow` | Lets one named thing in, in one repo. |

An agent that breaks the rule "Use the Factory SDK, not the Claude API." gets this back, and the branch does not move:

```text
The owner's rules refuse this landing:
- Rule factory-sdk: "Use the Factory SDK, not the Claude API." Found: deps @anthropic-ai/sdk at package.json:6; imports @anthropic-ai/sdk at src/summary.ts:1; hosts api.anthropic.com at src/summary.ts:3.
```

- **No model decides.** The gate is pattern matching on added lines, so the same commit gets the same answer every time.
- **Rules live outside the repo**, in `~/.tandem/decisions.json`. The commit being checked cannot edit its own rule.
- **The owner does not write the patterns.** The owner describes the rule in chat, the agent proposes it, and it is in force only after the owner saves it in the pane. Before that, Tandem replays it over the repo's last 300 commits and shows the ones it would have stopped.

### Detectors

Rules cover the things the owner already knows. Three built-in detectors hold a ticket and ask about the rest: a dependency no manifest had, the first datastore or service of its kind, and a secret-shaped environment variable the repo never mentioned. One key in the pane answers once, another saves the answer as a rule.

### Checks

A rule lists the things a commit must not do. A ticket's check says the work was completed, and it is written before the code starts:

```text
Check: `pnpm --filter mcp-gateway exec tsx --test test/vcs.test.ts`
```

When the agent calls `task_complete`, Tandem combines its commits with the ones already on the epic's branch, reads the added lines against the rules, and runs the check on that combined tree. Two workers can each pass in their own worktree and still break each other, so the check runs on the result of putting them together. A pass lands one commit and writes the proof on the ticket:

```text
Landed 2ef29c3be7 on tandem/loose (1 file(s), +2 -0; check `test -f b.txt` passed).
```

The same gate runs on a diff with no ticket: `tdmcli check`, or `tdmcli init --gate` to install it as a `pre-commit` hook.

### Fleet

`tdm keep` is a loop with no model in it. It starts one worker for each ready ticket, at most three at a time by default and only when the machine has room, stops a worker that goes over the owner's memory or time limit, and starts a ticket again after about 15 minutes of silence. Workers run in `claude`, `codex`, or a harness the owner defined. An agent can start the same workers with `agent_launch`.

<img src="assets/demo/claim-race.gif" width="720" alt="Two agent sessions claim from the same Tandem queue; one claim wins and the other is told which session holds the task and moves on" />

A claim is one conditional update in SQLite, so two workers never hold the same ticket. The loser gets the name of the holder and takes another.

## Roadmap

- **Harness.** Today a resource made from a command line leaves no diff, so the gate does not see it, and an agent session that can write files outside the repo can edit `~/.tandem/decisions.json`. Next, Tandem runs the agent loop itself, so a script enforces the sandbox, the commands a worker can run, and the amount it can spend.
- **Lean verification.** Today the gate runs a ticket's check and does not judge it, so a weak check written by the same fleet that does the work can pass wrong work. Next, an agent proves in Lean that its code meets the spec, and Tandem runs the proof checker before the commit lands.
- **Behavior checks.** Today a bad choice that leaves no pattern is invisible to a script: the wrong algorithm, a design that works and ages badly. Next, an epic carries its behavior as a state machine, and Tandem compares it with the code that lands.
- **A measured miss rate.** Today the detectors' miss rate has not been measured. Next, the rules and the detectors are replayed over git histories with known bad commits, and the number is published.
- **Cross-device orchestration.** Today landing runs on the owner's machine, and agents on other machines are not covered. Next, workers on several machines claim tickets from one board.

## Developing

```bash
cd apps/api && go build ./... && go test ./...
cd apps/web && pnpm build
cd apps/mcp-gateway && pnpm build && pnpm test
```

Building the binary, the dev loop and releases are in [docs/REFERENCE.md](docs/REFERENCE.md#run-from-source) and [docs/DEV.md](docs/DEV.md).

## Credits

Several of the ideas here come from Lauren Tan's talk [All Code Is Slop (Except Mine)](https://www.youtube.com/watch?v=O_zcc6Xl12g) and the pstack plugin. They are paraphrased, not quoted. The ideas Tandem took from pstack, and the ones it left, are in [docs/PSTACK.md](docs/PSTACK.md).
