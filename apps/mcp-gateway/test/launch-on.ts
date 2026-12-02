/**
 * Leaves the agent_launch settings unset for one test file, so it runs the
 * DEFAULT: launching on, this process at depth 0, launched by nobody. Import it
 * first, before anything from src/, like vcs-off.ts: the facade's tool list
 * reads TANDEM_LAUNCH when it is imported. A test run started by a launched
 * agent has the others in its environment (launch/spawn.ts sets them).
 */
delete process.env.TANDEM_LAUNCH;
delete process.env.TANDEM_LAUNCH_DEPTH;
delete process.env.TANDEM_LAUNCH_EPIC;
delete process.env.TANDEM_PARENT_AGENT_ID;
