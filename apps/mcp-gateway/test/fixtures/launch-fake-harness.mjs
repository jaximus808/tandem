/**
 * A fake agent for test/launch-spawn.test.ts. It starts no agent and makes no
 * network call. Its arguments say what it does, in order:
 *
 *   --print <text>   write <text> and a newline to stdout
 *   --err <text>     write <text> and a newline to stderr
 *   --env <NAME>     write `NAME=<value>` to stdout (`NAME=` when it is not set)
 *   --child <ms>     start a child of its own that sleeps <ms>, and write `child=<pid>`
 *   --sleep <ms>     wait <ms> before the next argument
 *   --exit <code>    exit with <code> now
 *
 * Any other argument is written as `arg=<JSON string>`, so a test can see that
 * a prompt arrived as one argument, unchanged. With no `--exit` it exits 0
 * after the last argument.
 */
import { spawn } from "node:child_process";

const out = (line) => process.stdout.write(`${line}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  const value = () => argv[++i] ?? "";
  if (arg === "--print") out(value());
  else if (arg === "--err") process.stderr.write(`${value()}\n`);
  else if (arg === "--env") {
    const name = value();
    out(`${name}=${process.env[name] ?? ""}`);
  } else if (arg === "--child") {
    // Same process group as this script, like a tool an agent CLI starts.
    const child = spawn(process.execPath, ["-e", `setTimeout(() => {}, ${Number(value()) || 0})`], { stdio: "ignore" });
    out(`child=${child.pid}`);
  } else if (arg === "--sleep") await sleep(Number(value()) || 0);
  else if (arg === "--exit") process.exit(Number(value()) || 0);
  else out(`arg=${JSON.stringify(arg)}`);
}
