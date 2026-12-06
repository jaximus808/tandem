/**
 * Leaves the agent_launch settings unset for one test file, so it runs the
 * DEFAULT: launching on, this process at depth 0, launched by nobody. Import it
 * first, before anything from src/, like vcs-off.ts: the facade's tool list
 * reads TANDEM_LAUNCH when it is imported. A test run started by a launched
 * agent has the others in its environment (launch/spawn.ts sets them).
 *
 * The one setting turned OFF: the machine's room (keep/room.ts, TDM-102), so
 * a launch here is not refused because the machine running the tests is busy.
 * test/keep-decide.test.ts covers that check with numbers of its own.
 */
delete process.env.TANDEM_LAUNCH;
delete process.env.TANDEM_LAUNCH_DEPTH;
delete process.env.TANDEM_LAUNCH_EPIC;
delete process.env.TANDEM_PARENT_AGENT_ID;
process.env.TANDEM_ROOM = "0";
