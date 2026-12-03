/**
 * The `tdm` command: `tandem-mcp`, except that with no subcommand it opens the
 * pane. It rewrites the arguments and then runs the same program, loaded from
 * the file beside it so the build does not carry two copies.
 *
 * It also names that file as the script this process was started from.
 * `selfCommand()` (pane/open.ts) reads `process.argv[1]` to start this program
 * again: as the Tandem MCP server of a worker a keeper launches, as the keeper
 * itself, as a hook. Left at `tdm`, each of those would run `tdm` with no
 * subcommand, which is the pane: a worker's MCP server then never answers and
 * the worker cannot reach the board.
 */
import { fileURLToPath } from "node:url";

import { tdmArgs } from "./tdm-args.js";

const program = new URL("./index.js", import.meta.url);
process.argv[1] = fileURLToPath(program);
process.argv.splice(2, process.argv.length, ...tdmArgs(process.argv.slice(2)));
await import(program.href);
