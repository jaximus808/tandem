/**
 * Imported by http.ts before anything else, for its effect: on the HTTP
 * gateway agent_launch is off unless the host's owner turned it on.
 *
 * http.ts routes the same facade as the stdio gateway, and a launch starts a
 * process on the machine the gateway runs on. For the stdio gateway that is
 * the caller's own machine. For the HTTP gateway it is a host that serves
 * clients from anywhere, so launching there is the owner's decision: he sets
 * TANDEM_LAUNCH=1 in its environment. When TANDEM_LAUNCH is not set, it is
 * given the value "http" here, which launch/tool.ts `launchEnabled` reads as
 * off: the tool is not advertised, and a call answers `launch_off` with a
 * reason that names this surface.
 *
 * It must run before facade.ts is imported, because the advertised list reads
 * `launchEnabled()` at import. An ES module's imports run in the order they
 * are written, so this is the first import in http.ts, and
 * test/launch-epic.test.ts runs the real http.ts to hold it there.
 */
if (!(process.env.TANDEM_LAUNCH ?? "").trim()) process.env.TANDEM_LAUNCH = "http";
