/**
 * `tdm` is the short command for the owner. With nothing after it, it opens the
 * terminal pane, where `tandem-mcp` with nothing after it is the MCP stdio
 * server (MCP configs depend on that, so it stays).
 *
 *   tdm                  → tandem-mcp pane
 *   tdm --once           → tandem-mcp pane --once      (pane options pass through)
 *   tdm --code ABCD1234  → tandem-mcp pane --code ABCD1234
 *   tdm .                → tandem-mcp pane --dir .     (any word that is not a subcommand)
 *   tdm ~/code/shop -q   → tandem-mcp pane --dir ~/code/shop -q
 *   tdm rules            → tandem-mcp rules            (every subcommand as is)
 *   tdm ./rules          → tandem-mcp pane --dir ./rules
 *   tdm --help, -v       → tandem-mcp's own help and version
 *
 * A first word that is not a subcommand is taken as the folder to open the
 * pane for, like `nvim .`: `pane --dir` checks it is a directory and says so
 * in one line when it is not. A word that is both a subcommand and a folder's
 * name is the subcommand; `./name` is the folder.
 */
const OWN_FLAGS = new Set(["--help", "-h", "--version", "-v"]);

/** Every subcommand tandem-mcp has (index.ts, `cliArgs[0] === "..."`). */
export const SUBCOMMANDS: ReadonlySet<string> = new Set(["pane", "init", "listen", "setup", "up", "open", "down", "decisions", "rule", "rules", "check", "chart", "shipped", "repos", "keep"]);

export function tdmArgs(args: string[]): string[] {
  const first = args[0];
  if (first === undefined) return ["pane"];
  if (OWN_FLAGS.has(first)) return args;
  if (first.startsWith("-")) return ["pane", ...args];
  if (SUBCOMMANDS.has(first)) return args;
  return ["pane", "--dir", first, ...args.slice(1)];
}
