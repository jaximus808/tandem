/**
 * `tandem-mcp shipped`: an epic's shipped map (shipped.ts), computed again
 * from git history and the board.
 *
 *   tandem-mcp shipped                 the epic that finished last, on this folder's board
 *   tandem-mcp shipped "Refunds"       the epic with that id or title
 *   tandem-mcp shipped --list          the finished epics, newest first
 *   tandem-mcp shipped --print         print the map and write nothing
 *   tandem-mcp shipped --code ABCD1234 that board
 *
 * Without --print the map is written to the board's `Shipped` tab: the epic's
 * note is rewritten in place, so its ship state is current after a push or a
 * release. It reads git in this folder and writes nothing to the repo.
 *
 * Exit codes: 0 done, 1 no such epic (or several), 3 the board or the repo
 * could not be read, 64 usage.
 */
import { makeShippedMap } from "./facade.js";
import type { Gateway } from "./gateway.js";
import { paneGateway } from "./pane/index.js";
import { resolvePaneCodeSync } from "./pane/state.js";
import { shipStateLine } from "./shipped.js";

type Env = Record<string, string | undefined>;

export const SHIPPED_EXIT = { ok: 0, noEpic: 1, error: 3, usage: 64 } as const;

export function shippedHelp(): string {
  return (
    `Usage: tandem-mcp shipped [EPIC] [--list] [--print] [--code CODE]\n` +
    `\n` +
    `Computes an epic's shipped map from git history and the board: its ship\n` +
    `state, its tickets' commits, what changed by area, the state machines its\n` +
    `tickets state, tests and docs, and checks. Writes it to the board's\n` +
    `"Shipped" tab, rewriting the epic's note in place.\n` +
    `\n` +
    `  EPIC         The epic, by id or title. Default: the one that finished last.\n` +
    `  --list       List the finished epics, newest first, and stop.\n` +
    `  --print      Print the map and write nothing.\n` +
    `  --code CODE  The board. Default: this folder's board.\n` +
    `  --help, -h   Show this help.\n`
  );
}

type EpicRow = { id: string; title: string; state: string; drained?: boolean; summary?: string; lastActivity?: string };

export interface ShippedCliDeps {
  env?: Env;
  cwd?: string;
  out?: (s: string) => void;
  err?: (s: string) => void;
  /** The board's gateway; by default a quiet one connected to the board's code. */
  gateway?: (code: string) => Promise<Gateway>;
}

/** The epic a word names: its id, its exact title, else the one title that contains it. */
export function pickShippedEpic(epics: EpicRow[], ref: string): { epic?: EpicRow; several: EpicRow[] } {
  const fold = (s: string) => s.trim().toLowerCase();
  const byId = epics.find((e) => e.id === ref.trim());
  if (byId) return { epic: byId, several: [] };
  const exact = epics.filter((e) => fold(e.title) === fold(ref));
  if (exact.length === 1) return { epic: exact[0], several: [] };
  const part = exact.length ? exact : epics.filter((e) => fold(e.title).includes(fold(ref)));
  return part.length === 1 ? { epic: part[0], several: [] } : { several: part };
}

export async function runShippedCli(argv: string[], deps: ShippedCliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const out = deps.out ?? ((s: string) => process.stdout.write(s));
  const err = deps.err ?? ((s: string) => process.stderr.write(s));

  let code: string | undefined;
  let print = false;
  let list = false;
  let ref: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      out(shippedHelp());
      return SHIPPED_EXIT.ok;
    }
    if (a === "--print") print = true;
    else if (a === "--list") list = true;
    else if (a === "--code" && argv[i + 1] && !argv[i + 1].startsWith("-")) code = argv[++i];
    else if (a.startsWith("--code=")) code = a.slice("--code=".length);
    else if (!a.startsWith("-") && ref === undefined) ref = a;
    else {
      err(`tandem shipped: unknown argument "${a}"\n${shippedHelp()}`);
      return SHIPPED_EXIT.usage;
    }
  }
  const board = (code ?? resolvePaneCodeSync({ cwd, env }).code ?? "").trim().toUpperCase();
  if (!board) {
    err("tandem shipped: no board. Pass --code CODE, or run it in a folder set up with `tandem-mcp init`.\n");
    return SHIPPED_EXIT.usage;
  }

  try {
    const gateway = deps.gateway
      ? await deps.gateway(board)
      : await (async () => {
          const g = paneGateway(env, cwd, code);
          await g.connectWithCode(board);
          return g;
        })();
    const res = (await gateway.get("/api/canvas/epics?full=1")) as { epics?: EpicRow[] };
    const epics = res.epics ?? [];
    const finished = epics.filter((e) => e.drained).sort((a, b) => String(b.lastActivity ?? "").localeCompare(String(a.lastActivity ?? "")));
    if (list) {
      out(finished.length ? `${finished.map((e) => `${String(e.lastActivity ?? "").slice(0, 10) || "          "}  ${e.title}`).join("\n")}\n` : "No epic on this board has finished.\n");
      return SHIPPED_EXIT.ok;
    }
    let epic: EpicRow | undefined;
    if (ref === undefined) {
      epic = finished[0];
      if (!epic) {
        err("tandem shipped: no epic on this board has finished. Name one to map it as it stands.\n");
        return SHIPPED_EXIT.noEpic;
      }
    } else {
      const picked = pickShippedEpic(epics, ref);
      if (!picked.epic) {
        err(picked.several.length ? `tandem shipped: "${ref}" names ${picked.several.length} epics:\n${picked.several.map((e) => `  ${e.title}`).join("\n")}\n` : `tandem shipped: no epic named "${ref}". --list shows the finished ones.\n`);
        return SHIPPED_EXIT.noEpic;
      }
      epic = picked.epic;
    }
    const made = await makeShippedMap(gateway, { id: epic.id, title: epic.title, ...(epic.summary ? { summary: epic.summary } : {}) }, cwd, { write: !print });
    if (print) out(`${made.text}\n`);
    else out(`${epic.title}\n  ${shipStateLine(made.map.state)}\n  ${made.map.totals.commits} commits, ${made.map.totals.files} files. The note in the Shipped tab was ${made.wrote === "unchanged" ? "already current" : made.wrote}.\n`);
    return SHIPPED_EXIT.ok;
  } catch (e) {
    err(`tandem shipped: ${e instanceof Error ? e.message : String(e)}\n`);
    return SHIPPED_EXIT.error;
  }
}
