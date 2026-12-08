# The Tandem manifesto

**Trust the code agents write.**

## The problem

Agents write code faster than anyone can read it. One person can run ten agents at once. Nobody can read everything ten agents write.

So the reading does not happen, and this follows:

- A workaround becomes the pattern. The next agent copies it.
- Written rules get skipped. Nothing fails when an agent ignores one.
- The author grades its own work. An agent passes its own review, and an advisory review blocks nothing.
- Agents lie. It says it finished. The SDK you asked for was never used.
- More agents multiply it. Ten copies of a faulty loop make ten times the repairs.

More human review does not fix this. A person approving every plan and every ticket is the slowest part of the loop. An agent reviewing an agent does not fix it either, because its verdict blocks nothing.

## A person's review

Not the code. Two other things.

**Decisions.** A decision is a change that is cheap to make and expensive to live with: a new dependency, a second database, a new outside service, a new secret. You cannot review three thousand lines. You can answer "the agent wants a second database, and you already have one" in two seconds. Most decisions leave a mark in the diff that a script can see without understanding the code.

**Behavior.** The thing's actions and states, drawn as a small state machine and read at a glance, before the work and after it.

## Tandem's principles

1. **A decision is made once.** You answer a question one time, in your own words. When you answer with `Y` or `N` in the pane, or with `tdmcli decisions answer`, the answer is saved as a rule and the question is not asked again. `y` or `n` decides one landing and saves nothing.
2. **A rule has a check, or it is not a rule.** A line in a markdown file is a request. A rule is something a script can match, tested against an example before it is saved.
3. **No model decides which commits land.** The gate is a script. With the same rules, the same commit gets the same answer every time.
4. **Done is a check that passed.** An agent's summary is not evidence. Tandem runs the ticket's check on the exact commit that would land, and Tandem writes down the command and the result.
5. **The person is not the bottleneck.** Work starts without approval. You are asked only when a rule trips or something new appears, about that one ticket, while the rest keep going.
6. **Large decisions stay with a person.** A system's design is the owner's to decide. Tandem's job is to put that decision in front of you quickly and then make it hold.
7. **Reversible work never waits.** A worktree and a branch can be thrown away. A push, a deploy and deleted data cannot, and those stay with you. The `claude` workers Tandem starts itself cannot run `git push` or `rm`. Any other agent session is limited only by its own settings.
8. **Any agent, any codebase.** Tandem has no opinion about an app's design. The rules are the owner's, and Tandem can suggest them from the choices already in a repo. It works with any agent that speaks MCP, and the same gate runs as a git hook with no board at all.
9. **Agents carry only the context they need.** Tickets are written for agents and kept short. Epics, decisions and behavior are written for you. Nothing should cost tokens when there is nothing to say.
10. **A run should not need you awake.** The process that keeps a fleet going has no model in it. It starts a worker for each ready ticket and starts a dead worker's ticket again.
11. **It runs on your machine.** One binary, one SQLite file, no accounts.

## Tandem is none of these

- **Not a task board.** It has a board, because a fleet needs one place for its tickets and claims. The board does not make the code trustworthy. The rules and checks do.
- **Not an approval queue.** Approving a plan before every piece of work is the bottleneck Tandem exists to remove.
- **Not a reviewer agent.** No model is part of the landing check. An optional approval policy, off by default, lets one agent approve another agent's proposals.
- **Not a style guide.** It holds the line your repo already chose. It does not choose one for you.
- **Not an agent CLI.** You keep the agent you already use. Tandem runs beside it.

## Next for Tandem

Each of these starts from something the gate does not do today. None is built yet.

- **See the commands, not only the diff.** A resource created from a command line leaves no diff, so the gate does not see it. Next, Tandem runs the agent loop itself, so a script reads each command a worker runs before it runs.
- **Proofs as checks.** The gate runs a ticket's check and does not judge it, so a weak check written by the fleet that does the work can pass wrong work. Next, an agent proves in Lean that its code meets the spec, and Tandem runs the proof checker before the commit lands. A test covers the cases someone wrote down. A proof covers every input the spec names.
- **Behavior on the ticket.** A bad choice that leaves no pattern is invisible to a script: the wrong algorithm, a design that works and ages badly. Next, an epic carries its behavior as a state machine, and Tandem compares it with the code that lands.
- **A measured miss rate.** The gate's miss rate has not been measured. Next, the rules and the detectors are replayed over git histories with known bad commits, and the number is published.

## Where it came from

The ideas are not new. Lauren Tan's talk [All Code Is Slop (Except Mine)](https://www.youtube.com/watch?v=O_zcc6Xl12g) argues that every correction to an agent should become a deterministic check, and the pstack plugin packages that way of working for Cursor. Tandem is an attempt to make it hold for any agent and any codebase.
