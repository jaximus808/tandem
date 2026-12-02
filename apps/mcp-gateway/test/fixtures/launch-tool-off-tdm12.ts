/**
 * For test/launch-tool.test.ts: what a gateway started with TANDEM_LAUNCH=0
 * advertises, and what it answers when agent_launch is called anyway. The flag
 * is read when facade.ts is imported, so this runs as its own process with the
 * flag in its environment. Writes one line of JSON. Makes no network call:
 * the refusal comes before the gateway is used.
 */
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
  })}\n`
);
