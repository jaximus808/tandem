/**
 * For test/launch-epic.test.ts: what the HTTP gateway advertises and what it
 * answers when agent_launch is called. It imports the real src/http.ts first,
 * as `node dist/http.js` runs it, so the order of that file's imports is what
 * is under test. http.ts starts listening when it is imported: the test sets
 * PORT=0 (any free port), and this script ends the process when it has
 * written its one line of JSON. Makes no network call: the gateway below is
 * not connected, and every answer here comes before a request.
 */
import "../../src/http.js";
import { Gateway } from "../../src/gateway.js";
import { handleFacadeTool, isFacadeTool } from "../../src/facade.js";
import { manifestFor } from "../../src/server.js";

const gateway = new Gateway({ apiUrl: "http://api.invalid" });
const answer = await handleFacadeTool(gateway, "agent_launch", { task: "TDM-1" });
process.stdout.write(
  `${JSON.stringify({
    flag: process.env.TANDEM_LAUNCH,
    advertised: manifestFor(false).map((t) => t.name),
    full: manifestFor(true).map((t) => t.name),
    routed: isFacadeTool("agent_launch"),
    answer,
  })}\n`,
  () => process.exit(0)
);
