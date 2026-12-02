/**
 * A stand-in for a gateway that starts a process and then ends, for
 * test/launch-spawn.test.ts. Its one argument is a `StartInput` as JSON. It
 * calls `startProcess`, writes the result as one line of JSON and returns. It
 * does not call `process.exit`: that it ends at all shows the started process
 * does not hold its launcher open.
 */
import { startProcess, type StartInput } from "../../src/launch/spawn.js";

const input = JSON.parse(process.argv[2] ?? "{}") as StartInput;
const result = await startProcess({ ...input, env: process.env });
process.stdout.write(`${JSON.stringify({ result, launcherPid: process.pid })}\n`);
