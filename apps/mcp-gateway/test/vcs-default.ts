/**
 * Leaves TANDEM_VCS unset for one test file, so it runs the DEFAULT: ticket
 * worktrees and the decision gate on. Import it first, before anything from
 * src/, like vcs-off.ts.
 */
delete process.env.TANDEM_VCS;
