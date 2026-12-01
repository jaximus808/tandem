/**
 * The `tdm` command: `tandem-mcp`, except that with no subcommand it opens the
 * pane. It rewrites the arguments and then runs the same program, loaded from
 * the file beside it so the build does not carry two copies.
 */
import { tdmArgs } from "./tdm-args.js";

process.argv.splice(2, process.argv.length, ...tdmArgs(process.argv.slice(2)));
await import(new URL("./index.js", import.meta.url).href);
