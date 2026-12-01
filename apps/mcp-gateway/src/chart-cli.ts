/**
 * `tandem-mcp chart`: the board's app chart as text (appchart.ts).
 *
 *   tandem-mcp chart                  this folder's board
 *   tandem-mcp chart --code ABCD1234  that board
 *   tandem-mcp chart --check          also exit 1 when a stored machine has an error
 *   tandem-mcp chart --html [FILE]    write the whole chart as one HTML file (charthtml.ts), print its path
 *   tandem-mcp chart --html --open    and open it with the platform's opener
 *
 * Regions in the tab's order, then each machine's Statechart: block with the
 * provenance the tab stores, then the problems of the notes themselves. One
 * read of the `App chart` tab; it writes nothing. `--html` also reads the
 * board's tasks once, to draw the open tickets on the chart, and writes only
 * the file.
 *
 * Exit codes: 0 printed (with --check: no error-level problem), 1 --check
 * found an error-level problem, 3 the board could not be read, 64 usage.
 */
import {
  appChartProblemLines,
  appChartText,
  appView,
  gatewayAppChartIO,
  readAppChart,
  type AppChartIO,
  type BoardTicket,
} from "./appchart.js";
import { openChartFile, writeChartHtml } from "./charthtml.js";
import { paneGateway } from "./pane/index.js";
import { resolvePaneCodeSync } from "./pane/state.js";

type Env = Record<string, string | undefined>;

export const CHART_EXIT = { ok: 0, problems: 1, error: 3, usage: 64 } as const;

export function chartHelp(): string {
  return (
    `Usage: tandem-mcp chart [--code CODE] [--check] [--html [FILE] [--open]]\n` +
    `\n` +
    `Prints the board's app chart (the "App chart" tab): regions, then each\n` +
    `machine as a Statechart: block with the tickets that changed it.\n` +
    `\n` +
    `  --code CODE    The board. Default: this folder's board.\n` +
    `  --check        Exit 1 when a stored machine has an error-level problem.\n` +
    `  --html [FILE]  Write the whole chart, with the open tickets drawn on it,\n` +
    `                 as one HTML file and print its path. Default: a new file\n` +
    `                 in the system temp dir.\n` +
    `  --open         With --html: also open the file.\n` +
    `  --help, -h     Show this help.\n`
  );
}

export interface ChartCliDeps {
  env?: Env;
  cwd?: string;
  out?: (s: string) => void;
  err?: (s: string) => void;
  /** The board's reader; by default a quiet gateway connected to the board's code. */
  io?: (code: string) => Promise<AppChartIO>;
  /** For --html: the board's tasks, oldest first, and its name. By default read through the same gateway. */
  board?: (code: string) => Promise<{ name: string; tickets: BoardTicket[] }>;
  /** For --html --open; by default the platform's opener. Resolves with a reason when it could not. */
  open?: (file: string) => Promise<string | undefined>;
  /** For --html: when the file is written. */
  now?: () => Date;
}

type TaskRow = { id?: string; ticketId?: string; ticket?: number; state?: string; result?: string; createdAt?: string; payload?: { title?: string; body?: string; result?: string } };

/** The board's tasks as the app chart view takes them, oldest first. */
export function boardTicketsOf(rows: TaskRow[]): BoardTicket[] {
  const text = (v: unknown) => (typeof v === "string" ? v : undefined);
  return [...rows]
    .sort((a, b) => (a.ticket ?? Infinity) - (b.ticket ?? Infinity) || String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")))
    .map((r) => {
      const title = text(r.payload?.title);
      const body = text(r.payload?.body);
      const result = text(r.result) ?? text(r.payload?.result);
      return {
        ref: r.ticketId ?? (r.ticket !== undefined ? `#${r.ticket}` : String(r.id ?? "")),
        state: String(r.state ?? ""),
        ...(title ? { title } : {}),
        ...(body ? { body } : {}),
        ...(result ? { result } : {}),
      };
    });
}

/** `2026-12-01 09:14 UTC`. */
const stamp = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;

export async function runChartCli(argv: string[], deps: ChartCliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const out = deps.out ?? ((s: string) => process.stdout.write(s));
  const err = deps.err ?? ((s: string) => process.stderr.write(s));

  let code: string | undefined;
  let check = false;
  let html = false;
  let open = false;
  let file: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      out(chartHelp());
      return CHART_EXIT.ok;
    }
    if (a === "--check") check = true;
    else if (a === "--open") open = true;
    else if (a === "--html") {
      html = true;
      if (argv[i + 1] && !argv[i + 1].startsWith("-")) file = argv[++i];
    } else if (a.startsWith("--html=")) {
      html = true;
      file = a.slice("--html=".length) || undefined;
    }
    else if (a === "--code" && argv[i + 1] && !argv[i + 1].startsWith("-")) code = argv[++i];
    else if (a.startsWith("--code=")) code = a.slice("--code=".length);
    else {
      err(`tandem chart: unknown argument "${a}"\n${chartHelp()}`);
      return CHART_EXIT.usage;
    }
  }
  if (open && !html) {
    err(`tandem chart: --open goes with --html\n${chartHelp()}`);
    return CHART_EXIT.usage;
  }
  const board = (code ?? resolvePaneCodeSync({ cwd, env }).code ?? "").trim().toUpperCase();
  if (!board) {
    err("tandem chart: no board. Pass --code CODE, or run it in a folder set up with `tandem-mcp init`.\n");
    return CHART_EXIT.usage;
  }

  let app;
  let onBoard: { name: string; tickets: BoardTicket[] } | undefined;
  try {
    let gateway: ReturnType<typeof paneGateway> | undefined;
    let name = board;
    const connected = async () => {
      if (!gateway) {
        gateway = paneGateway(env, cwd, code);
        name = (await gateway.connectWithCode(board)).canvasName || board;
      }
      return gateway;
    };
    const io = deps.io ? await deps.io(board) : gatewayAppChartIO(await connected());
    app = await readAppChart(io);
    if (html) {
      onBoard = deps.board
        ? await deps.board(board)
        : await (async () => {
            const g = await connected();
            const res = (await g.get("/api/canvas/actions?type=task")) as { actions?: TaskRow[] };
            return { name, tickets: boardTicketsOf(res.actions ?? []) };
          })();
    }
  } catch (e) {
    err(`tandem chart: could not read board ${board}: ${e instanceof Error ? e.message : String(e)}\n`);
    return CHART_EXIT.error;
  }

  if (html && onBoard) {
    let at: string;
    try {
      const view = appView(app, onBoard.tickets);
      at = writeChartHtml(view, { board: onBoard.name, code: board, writtenAt: stamp((deps.now ?? (() => new Date()))()) }, file);
    } catch (e) {
      err(`tandem chart: could not write the file: ${e instanceof Error ? e.message : String(e)}\n`);
      return CHART_EXIT.error;
    }
    out(`${at}\n`);
    if (open) {
      const why = await (deps.open ?? openChartFile)(at);
      if (why) err(`tandem chart: ${why}\n`);
    }
    return check && app.problems.some((p) => p.level === "error") ? CHART_EXIT.problems : CHART_EXIT.ok;
  }

  const lines = appChartText(app);
  const problems = appChartProblemLines(app);
  out(`${[`App chart of ${board}`, "", ...lines].join("\n").replace(/\n+$/, "")}\n`);
  if (problems.length) out(`\n${problems.length === 1 ? "1 problem" : `${problems.length} problems`}\n${problems.map((p) => `  ${p}`).join("\n")}\n`);
  return check && app.problems.some((p) => p.level === "error") ? CHART_EXIT.problems : CHART_EXIT.ok;
}
