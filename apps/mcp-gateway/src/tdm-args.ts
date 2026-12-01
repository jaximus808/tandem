/**
 * `tdm` is the short command for the owner. With nothing after it, it opens the
 * terminal pane, where `tandem-mcp` with nothing after it is the MCP stdio
 * server (MCP configs depend on that, so it stays).
 *
 *   tdm                  → tandem-mcp pane
 *   tdm --once           → tandem-mcp pane --once      (pane options pass through)
 *   tdm --code ABCD1234  → tandem-mcp pane --code ABCD1234
 *   tdm rules            → tandem-mcp rules            (every subcommand as is)
 *   tdm --help, -v       → tandem-mcp's own help and version
 */
const OWN_FLAGS = new Set(["--help", "-h", "--version", "-v"]);

export function tdmArgs(args: string[]): string[] {
  const first = args[0];
  if (first === undefined) return ["pane"];
  if (OWN_FLAGS.has(first)) return args;
  return first.startsWith("-") ? ["pane", ...args] : args;
}
