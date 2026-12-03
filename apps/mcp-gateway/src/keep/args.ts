/**
 * The flags of `tandem-mcp keep`, and nothing else: no board, no network, no
 * file. They are apart from run.ts so launch/tool.ts can check agent_launch's
 * `for` and `maxStarts` with the command's own parser. run.ts imports
 * facade.ts, and facade.ts imports launch/tool.ts, so tool.ts cannot import
 * run.ts. run.ts exports everything here again under the same names.
 */

/** The time between two ticks when `--interval` is not given. */
export const DEFAULT_KEEP_INTERVAL_MS = 30_000;

/** Workers started per ticket at most, the first one included, when `--max-starts` is not given. */
export const DEFAULT_MAX_STARTS = 3;

export class KeepUsageError extends Error {}

const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * A duration as ms: one or more `<number><unit>` parts (`8h`, `90m`, `1h30m`,
 * `500ms`), or a bare number, which is seconds. undefined when the text is not
 * one, or is not more than zero.
 */
export function parseDuration(text: string): number | undefined {
  const t = text.trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t) > 0 ? Number(t) * 1000 : undefined;
  if (!/^(\d+(\.\d+)?(ms|s|m|h|d))+$/.test(t)) return undefined;
  let ms = 0;
  for (const part of t.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)) ms += Number(part[1]) * UNIT_MS[part[2]];
  return ms > 0 ? Math.round(ms) : undefined;
}

export type KeepArgs = {
  help: boolean;
  code?: string;
  /** `--epic` as written: an id or a title. */
  epic?: string;
  intervalMs: number;
  /** `--for`, in ms. */
  forMs?: number;
  maxStarts: number;
  once: boolean;
  /** `--continue`: go on from the counts of the run this one replaces (run.ts `carriedFrom`). */
  continue: boolean;
};

/** The flags of `tandem-mcp keep` (argv after the subcommand). Throws KeepUsageError. */
export function parseKeepArgs(argv: string[]): KeepArgs {
  const args: KeepArgs = { help: false, intervalMs: DEFAULT_KEEP_INTERVAL_MS, maxStarts: DEFAULT_MAX_STARTS, once: false, continue: false };
  const duration = (flag: string, value: string) => {
    const ms = parseDuration(value);
    if (ms === undefined) throw new KeepUsageError(`${flag} takes a duration like 30s, 90m or 8h, not "${value}"`);
    return ms;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const flag = eq > 0 ? a.slice(0, eq) : a;
    const value = () => {
      if (eq > 0) return a.slice(eq + 1);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) throw new KeepUsageError(`${flag} needs a value`);
      i += 1;
      return next;
    };
    if (flag === "--help" || flag === "-h") args.help = true;
    else if (flag === "--once") args.once = true;
    else if (flag === "--continue") args.continue = true;
    else if (flag === "--code") args.code = value().trim().toUpperCase();
    else if (flag === "--epic") args.epic = value().trim();
    else if (flag === "--interval") args.intervalMs = duration(flag, value());
    else if (flag === "--for") args.forMs = duration(flag, value());
    else if (flag === "--max-starts") {
      const text = value();
      const n = Number(text);
      if (!/^\d+$/.test(text.trim()) || n < 1) throw new KeepUsageError(`--max-starts takes a whole number of 1 or more, not "${text}"`);
      args.maxStarts = n;
    } else throw new KeepUsageError(`unknown argument "${a}"`);
  }
  if (args.code === "" || args.epic === "") throw new KeepUsageError(`${args.code === "" ? "--code" : "--epic"} needs a value`);
  if (args.intervalMs < 1000) throw new KeepUsageError("--interval is 1s at the least");
  return args;
}
