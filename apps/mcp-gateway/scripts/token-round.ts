/**
 * `pnpm token-round "<hypothesis>"` (TDM-91): one round of the token loop.
 *
 * Runs the token bench on the tree as it stands, then `pnpm build` and
 * `pnpm test`, and decides by script:
 *
 *   kept       build and tests pass, the total is under bench/baseline.json,
 *              and no row is more than 2% over its baseline row
 *              (src/bench/ratchet.ts). bench/baseline.json is rewritten with
 *              this round's numbers, so the next round has to beat them.
 *   discarded  anything else. Nothing is changed; the `git checkout` that puts
 *              the changed files back is printed for the caller to run.
 *
 * Either way one row is appended to bench/results.tsv: date, commit,
 * hypothesis, fixed, per-ticket (small/typical/heavy), orchestrator, total,
 * delta, kept|discarded, note. Every number is characters, the exact measure
 * (tokens are chars/4 est). `commit` is HEAD, with "+dirty" when the round's
 * change is not committed yet.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { runTokenBench } from "../src/bench/tokens.js";
import { compareToBaseline, rows, type Baseline } from "../src/bench/ratchet.js";

const GATEWAY = dirname(dirname(fileURLToPath(import.meta.url)));
const BASELINE = join(GATEWAY, "bench", "baseline.json");
const RESULTS = join(GATEWAY, "bench", "results.tsv");
const HEADER = ["date", "commit", "hypothesis", "fixed", "per-ticket", "orchestrator", "total", "delta", "result", "note"];

/** `raw`: keep the leading space of `git status --porcelain`'s first line, whose path starts at column 3. */
function git(args: string[], raw = false): string {
  const r = spawnSync("git", args, { cwd: GATEWAY, encoding: "utf8" });
  if (r.status !== 0) return "";
  return raw ? r.stdout : r.stdout.trim();
}

function pnpm(script: string): boolean {
  console.log(`\n$ pnpm ${script}`);
  return spawnSync("pnpm", [script], { cwd: GATEWAY, stdio: "inherit" }).status === 0;
}

/** Tabs and newlines would break the row. */
function cell(s: string): string {
  return s.replace(/[\t\r\n]+/g, " ").trim();
}

function signed(n: number): string {
  return n > 0 ? `+${n}` : String(n);
}

async function main(): Promise<number> {
  const hypothesis = cell(process.argv.slice(2).join(" "));
  if (!hypothesis) {
    console.error('Usage: pnpm token-round "<hypothesis>"\n\nThe hypothesis is the one change this round tries, in a sentence.');
    return 2;
  }

  const baseline = JSON.parse(readFileSync(BASELINE, "utf8")) as Baseline;
  const result = await runTokenBench();
  const report = compareToBaseline(result, baseline);
  const benchBroken =
    result.unexpected.length > 0 || [...result.worker, result.orchestrator].some((l) => l.calls.some((c) => c.error));
  console.log(`bench: total ${result.total.chars} chars, baseline ${baseline.total.chars}, delta ${signed(report.delta)}`);

  const built = pnpm("build");
  const tested = built && pnpm("test");

  const notes: string[] = [];
  if (benchBroken) notes.push("bench call errored");
  if (!built) notes.push("pnpm build failed");
  else if (!tested) notes.push("pnpm test failed");
  if (report.delta === 0) {
    const before = rows(baseline);
    const same = [...rows(result)].every(([row, chars]) => before.get(row) === chars);
    notes.push(same ? "no change" : "total unchanged");
  } else if (report.delta > 0) {
    notes.push(`total ${signed(report.delta)} chars`);
  }
  for (const g of report.grown) {
    notes.push(g.baseline === 0 ? `${g.row} not in baseline` : `${g.row} ${signed(g.delta)} chars (over 2%)`);
  }
  const kept = notes.length === 0;
  if (kept) {
    notes.push(`total ${signed(report.delta)} chars (${((report.delta / report.baselineTotal) * 100).toFixed(1)}%)`);
  }

  const date = new Date().toISOString().slice(0, 10);
  const head = git(["rev-parse", "--short", "HEAD"]) || "unknown";
  const changed = git(["status", "--porcelain", "--untracked-files=all"], true)
    .split("\n")
    .filter(Boolean)
    .map((l) => ({ code: l.slice(0, 2), path: l.slice(3) }))
    .filter((f) => !f.path.endsWith("apps/mcp-gateway/bench/results.tsv"));
  const commit = changed.length ? `${head}+dirty` : head;

  const row = [
    date,
    commit,
    hypothesis,
    String(result.fixed.chars),
    result.worker.map((w) => w.chars).join("/"),
    String(result.orchestrator.chars),
    String(result.total.chars),
    signed(report.delta),
    kept ? "kept" : "discarded",
    notes.join("; "),
  ];
  if (!existsSync(RESULTS)) writeFileSync(RESULTS, HEADER.join("\t") + "\n");
  appendFileSync(RESULTS, row.join("\t") + "\n");

  console.log(`\n${kept ? "kept" : "discarded"}: ${notes.join("; ")}`);
  console.log(`logged to ${RESULTS}`);
  if (kept) {
    const next: Baseline = { recorded: date, variant: hypothesis, ...result };
    writeFileSync(BASELINE, JSON.stringify(next, null, 2) + "\n");
    console.log(`baseline rewritten: ${BASELINE}`);
  } else {
    const root = git(["rev-parse", "--show-toplevel"]);
    const tracked = changed.filter((f) => f.code !== "??").map((f) => f.path);
    const untracked = changed.filter((f) => f.code === "??").map((f) => f.path);
    if (tracked.length || untracked.length) {
      console.log("to throw the change out (not run):");
      if (tracked.length) console.log(`  git -C ${root} checkout -- ${tracked.join(" ")}`);
      if (untracked.length) console.log(`  (new files) rm ${untracked.map((p) => join(root, p)).join(" ")}`);
    } else {
      console.log("the tree has no changes to throw out");
    }
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
