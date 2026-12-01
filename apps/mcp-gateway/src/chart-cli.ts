/**
 * `tandem-mcp chart`: the board's app chart as text (appchart.ts).
 *
 *   tandem-mcp chart                  this folder's board
 *   tandem-mcp chart --code ABCD1234  that board
 *   tandem-mcp chart --check          also exit 1 when a stored machine has an error
 *
 * Regions in the tab's order, then each machine's Statechart: block with the
 * provenance the tab stores, then the problems of the notes themselves. One
 * read of the `App chart` tab; it writes nothing.
 *
 * Exit codes: 0 printed (with --check: no error-level problem), 1 --check
 * found an error-level problem, 3 the board could not be read, 64 usage.
 */
import { appChartProblemLines, appChartText, gatewayAppChartIO, readAppChart, type AppChartIO } from "./appchart.js";
import { paneGateway } from "./pane/index.js";
import { resolvePaneCodeSync } from "./pane/state.js";

type Env = Record<string, string | undefined>;

export const CHART_EXIT = { ok: 0, problems: 1, error: 3, usage: 64 } as const;

export function chartHelp(): string {
  return (
    `Usage: tandem-mcp chart [--code CODE] [--check]\n` +
    `\n` +
    `Prints the board's app chart (the "App chart" tab): regions, then each\n` +
    `machine as a Statechart: block with the tickets that changed it.\n` +
    `\n` +
    `  --code CODE  The board. Default: this folder's board.\n` +
    `  --check      Exit 1 when a stored machine has an error-level problem.\n` +
    `  --help, -h   Show this help.\n`
  );
}

export interface ChartCliDeps {
  env?: Env;
  cwd?: string;
  out?: (s: string) => void;
  err?: (s: string) => void;
  /** The board's reader; by default a quiet gateway connected to the board's code. */
  io?: (code: string) => Promise<AppChartIO>;
}

export async function runChartCli(argv: string[], deps: ChartCliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const out = deps.out ?? ((s: string) => process.stdout.write(s));
  const err = deps.err ?? ((s: string) => process.stderr.write(s));

  let code: string | undefined;
  let check = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      out(chartHelp());
      return CHART_EXIT.ok;
    }
    if (a === "--check") check = true;
    else if (a === "--code" && argv[i + 1] && !argv[i + 1].startsWith("-")) code = argv[++i];
    else if (a.startsWith("--code=")) code = a.slice("--code=".length);
    else {
      err(`tandem chart: unknown argument "${a}"\n${chartHelp()}`);
      return CHART_EXIT.usage;
    }
  }
  const board = (code ?? resolvePaneCodeSync({ cwd, env }).code ?? "").trim().toUpperCase();
  if (!board) {
    err("tandem chart: no board. Pass --code CODE, or run it in a folder set up with `tandem-mcp init`.\n");
    return CHART_EXIT.usage;
  }

  let app;
  try {
    const io = deps.io
      ? await deps.io(board)
      : await (async () => {
          const gateway = paneGateway(env, cwd, code);
          await gateway.connectWithCode(board);
          return gatewayAppChartIO(gateway);
        })();
    app = await readAppChart(io);
  } catch (e) {
    err(`tandem chart: could not read board ${board}: ${e instanceof Error ? e.message : String(e)}\n`);
    return CHART_EXIT.error;
  }

  const lines = appChartText(app);
  const problems = appChartProblemLines(app);
  out(`${[`App chart of ${board}`, "", ...lines].join("\n").replace(/\n+$/, "")}\n`);
  if (problems.length) out(`\n${problems.length === 1 ? "1 problem" : `${problems.length} problems`}\n${problems.map((p) => `  ${p}`).join("\n")}\n`);
  return check && app.problems.some((p) => p.level === "error") ? CHART_EXIT.problems : CHART_EXIT.ok;
}
