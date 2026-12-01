/**
 * Pins the flag-off path for one test file: TANDEM_VCS=0.
 *
 * Ticket worktrees, landing and the decision gate are ON by default (vcs.ts
 * `vcsEnabled`). A test of the behaviour without them imports this FIRST,
 * before anything from src/, because the facade's tool list reads the flag
 * when it is imported. Each test file runs in its own process, so this sets
 * the flag for that file only. A test that needs the gate sets TANDEM_VCS=1
 * itself.
 */
process.env.TANDEM_VCS = "0";
