# Ticket worktrees and landing (dev build)

Off by default. With `TANDEM_VCS=1` set on the gateway, each claimed ticket gets
its own git worktree, and completing a ticket lands it as one commit on a branch
for its epic. An epic then reads as one commit per ticket, with no merge
commits, ready to open as a PR.

Only the gateway changes. The server, the schema and the board are untouched,
so this build works against the Tandem you already run. See
[PSTACK.md](PSTACK.md) for why it has this shape.

## What happens

| Call | With `TANDEM_VCS=1` |
|---|---|
| `queue_next` | The handoff tells the worker to use its worktree. The shared-checkout paragraph is dropped. |
| `task_claim` | After a won claim, creates the worktree and returns `workspace: { path, branch, integrationBranch }`. |
| `task_complete` | Commits anything left in the worktree, squashes the ticket into one commit on top of the integration branch, runs the check, moves the branch, then completes the ticket on the board. |

The commit subject is the ticket title. The commit body is the `result` the
agent passed. No ticket id is written into the commit. The board's `result`
gets a line such as:

```text
Landed 2ef29c3be7 on tandem/loose (1 file(s), +2 -0; check `test -f b.txt` passed).
```

### When landing refuses

`task_complete` answers `completed: false` with a `landing` block, the ticket
stays `executing`, and `_landing` says what to do.

| `landing.status` | Meaning | The agent's next move |
|---|---|---|
| `conflict` | The ticket conflicts with what already landed. Lists the files. | `git merge <integration branch>` in the worktree, resolve, commit, complete again. |
| `check_failed` | The check failed on the tree that would land. | Fix in the worktree, commit, complete again. |
| `blocked` | The integration branch is checked out somewhere with local changes, or kept moving. | Complete again, or clean that checkout. |

A merge commit the agent makes to resolve a conflict never reaches the
integration branch. The squash removes it.

## Names

| Thing | Name |
|---|---|
| Integration branch for an epic | `tandem/<slug of the epic title>` |
| Integration branch for tickets with no epic | `tandem/loose` |
| A ticket's private branch | `tandem-wip/<ticket>` (deleted after landing) |
| A ticket's worktree | `<repo>-tandem/<TICKET>` beside the repo (removed after landing) |

The integration branch is created at the repo's current `HEAD` the first time a
ticket in that epic is claimed. The epic to branch mapping is stored in the
repo's local git config under `tandem.*`.

## The check

A ticket states its done check as a line in its body:

```text
Check: `pnpm --filter mcp-gateway exec tsx --test test/vcs.test.ts`
```

The command runs with `sh` in the ticket's worktree, on the exact tree that
would land. A ticket with no `Check:` line uses `TANDEM_VCS_CHECK` if set, and
otherwise lands on a clean merge alone. The ticket author and the approver are
trusted here in the same way the worker already trusts the ticket text.

The worktree starts without installed dependencies. A check that needs them has
to install them, or the worker does as part of the ticket.

## Settings

| Variable | Default | Purpose |
|---|---|---|
| `TANDEM_VCS` | off | `1` turns the feature on. |
| `TANDEM_VCS_REPO` | the gateway's working directory | The repo to work in. |
| `TANDEM_VCS_WORKTREES` | `<repo>-tandem` beside the repo | Where worktrees go. |
| `TANDEM_VCS_CHECK` | none | Check for tickets with no `Check:` line. |
| `TANDEM_VCS_CHECK_TIMEOUT_MS` | `300000` | Check time limit. |
| `TANDEM_VCS_KEEP` | off | `1` keeps the worktree and branch after landing. |

## Try it

Build the gateway from this branch:

```bash
cd apps/mcp-gateway && pnpm build
```

In a test repo, point a second MCP entry at the build. Your normal `tandem`
entry keeps using the published gateway.

```json
{
  "mcpServers": {
    "tandem-dev": {
      "command": "node",
      "args": ["/absolute/path/to/apps/mcp-gateway/dist/index.js"],
      "env": { "TANDEM_VCS": "1" }
    }
  }
}
```

Run an epic as usual. When it drains:

```bash
git log --oneline main..tandem/<epic-slug>   # one commit per ticket
git push -u origin tandem/<epic-slug>        # then open the PR
```

To turn it off, remove `TANDEM_VCS` or the `tandem-dev` entry. Leftover
worktrees are listed by `git worktree list` and removed with
`git worktree remove`.

## Known limits

- **Landing is in the gateway.** Agents on other machines are not covered.
- **The board shows landing as text.** The sha, patch id and check result are
  returned to the agent and written into `result`. There is no structured field
  or UI for them yet.
- **An agent can ignore the worktree.** Work done in the main checkout does not
  land. The ticket then completes with "No code change landed" in its result.
- **A reopened ticket lands a second commit** on top of its first one.
- **Test numbers are reported, not enforced.** Landing counts test lines and new
  test files and returns them. Nothing fails on them.
