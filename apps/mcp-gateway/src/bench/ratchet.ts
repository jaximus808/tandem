/**
 * The token ratchet (TDM-91): a bench result against bench/baseline.json.
 *
 * Two bars, both in characters (the exact measure; tokens are chars/4 est):
 *   - the total may not be over the baseline total;
 *   - no single row may be more than 2% over its baseline row. A row is each
 *     call of each loop, plus the two fixed costs (instructions, tool list).
 *
 * test/token-ratchet.test.ts holds today's tree to these bars, and
 * scripts/token-round.ts uses the same comparison to keep or throw out a round.
 */
import type { BenchResult } from "./tokens.js";

/** A single row may grow by at most this fraction of its baseline. */
export const CALL_TOLERANCE = 0.02;

export type Baseline = BenchResult & { recorded: string; variant: string };

export type RowDelta = { row: string; baseline: number; now: number; delta: number };

export type RatchetReport = {
  baselineTotal: number;
  total: number;
  /** total - baselineTotal, in chars. Negative is a cut. */
  delta: number;
  /** Every row more than CALL_TOLERANCE over its baseline, or absent from it. */
  grown: RowDelta[];
  /** Plain reasons the result fails the ratchet; empty means it passes. */
  failures: string[];
};

/** Every measured row of a result, keyed "loop / call", in chars. */
export function rows(r: BenchResult): Map<string, number> {
  const out = new Map<string, number>();
  out.set("fixed / instructions", r.fixed.instructionsChars);
  out.set("fixed / tool list", r.fixed.toolsChars);
  for (const w of r.worker) for (const c of w.calls) out.set(`worker:${w.name} / ${c.call}`, c.chars);
  for (const c of r.orchestrator.calls) out.set(`${r.orchestrator.name} / ${c.call}`, c.chars);
  return out;
}

export function compareToBaseline(now: BenchResult, baseline: BenchResult): RatchetReport {
  const before = rows(baseline);
  const grown: RowDelta[] = [];
  for (const [row, chars] of rows(now)) {
    const was = before.get(row);
    if (was === undefined) {
      grown.push({ row, baseline: 0, now: chars, delta: chars });
    } else if (chars > was * (1 + CALL_TOLERANCE)) {
      grown.push({ row, baseline: was, now: chars, delta: chars - was });
    }
  }
  const delta = now.total.chars - baseline.total.chars;
  const failures: string[] = [];
  if (delta > 0) failures.push(`total ${now.total.chars} is ${delta} chars over the baseline ${baseline.total.chars}`);
  for (const g of grown) {
    failures.push(
      g.baseline === 0
        ? `${g.row} is not in the baseline`
        : `${g.row} grew ${pct(g.delta, g.baseline)} (${g.baseline} -> ${g.now} chars), over the ${CALL_TOLERANCE * 100}% limit`,
    );
  }
  return { baselineTotal: baseline.total.chars, total: now.total.chars, delta, grown, failures };
}

function pct(delta: number, of: number): string {
  return `${((delta / of) * 100).toFixed(1)}%`;
}
