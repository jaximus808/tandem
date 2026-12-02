/**
 * `tandem-mcp repos`: the repos of the workspace this terminal is in. Reads
 * the file system and git only; talks to no server.
 */
import path from "node:path";

import { launchDir, reposText } from "./workspace.js";

type Env = Record<string, string | undefined>;

export function reposHelp(): string {
  return (
    `Usage:\n` +
    `  tandem-mcp repos [-C <dir>]   The workspace's repos, one line each: name, path, checked-out branch.\n` +
    `\n` +
    `The workspace is the folder agents are launched from (here, or -C <dir>): the repo it is in,\n` +
    `or else every repo directly inside it. TANDEM_VCS_REPO, when set, names the one repo instead.\n`
  );
}

/** `tandem-mcp repos ...`. Returns the exit code. */
export async function runReposCli(args: string[], env: Env = process.env): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "help" || sub === "--help" || sub === "-h") {
    process.stdout.write(reposHelp());
    return 0;
  }
  if (sub === undefined || sub === "list" || sub === "-C") {
    const words = sub === "-C" ? args : rest;
    if (words.length && (words[0] !== "-C" || words.length !== 2)) {
      process.stderr.write(`tandem repos: list takes no arguments but -C <dir>\n${reposHelp()}`);
      return 2;
    }
    const dir = words.length ? path.resolve(words[1]) : launchDir(env);
    process.stdout.write(reposText(dir, words.length ? { ...env, TANDEM_VCS_REPO: undefined } : env));
    return 0;
  }
  process.stderr.write(`tandem repos: unknown subcommand "${sub}"\n${reposHelp()}`);
  return 2;
}
