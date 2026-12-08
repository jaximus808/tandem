/**
 * Proposed rules in the pane: a rule an agent worked out with `rule_propose`
 * (proposals.ts), waiting in `proposed-rules.json` for the owner.
 *
 * A proposal waits on the owner, so it is a row under Waiting, after the
 * questions: `rule proposed  ask  "<sentence>"  by <agent>`, counted in the
 * section's heading and in the header's `N waiting`. The Rules section only
 * counts them, with one line saying they are under Waiting. `i` on the row
 * shows one in full: the sentence, the verdict, the keys that act on it, the
 * scope, what it matches, the example, the agent's reason, the replay and the
 * terminal command. `a` saves it at once
 * through `takeProposal`, the save path `tdmcli rules take` and `tdmcli rule`
 * use (`saveRule`, after the terminal check). `x` dismisses it at once
 * through `passProposal`: it leaves the proposals file and no rule is written.
 * Neither asks for a y: the footer says the act and that `u` puts it back,
 * and `u` does (`undoProposal`, through `putBackProposal`, after the same
 * check), so both files hold their bytes from before the act.
 * `f` (on the row or in the full view) switches it between ask and deny at
 * once, in the proposals file (`switchProposalVerdict`, after the same check),
 * so the row, the view and the replay's wording change with it and `a` saves
 * the verdict shown; `f` again switches it back. An allow proposal has no switch.
 * A proposal the check no longer passes (its example is not caught, or a rule
 * in force holds its id) says so on its row and `a` does nothing on it.
 *
 * Everything the pane draws or does for a proposal is here; render.ts,
 * keys.ts, state.ts and index.ts only call in.
 */
import path from "node:path";

import { catchExample, switchedVerdict, type VerdictSwitch } from "../decisions-cli.js";
import type { Rule, Verdict } from "../decisions.js";
import {
  passProposal,
  putBackProposal,
  readProposals,
  replaySentence,
  switchProposalVerdict,
  takeProposal,
  type ProposalOutcome,
  type ProposalUndo,
  type PutBackOutcome,
  type RuleProposal,
} from "../proposals.js";
import type { AnswerCheck } from "./answer.js";
import type { KeyResult, PaneUi } from "./keys.js";
import { VERDICT_KEY } from "./rules.js";
import type { PaneRule } from "./state.js";
import { fit, painter, visibleWidth, type Color, type Paint, type Tone } from "./theme.js";

type Env = Record<string, string | undefined>;

/** A proposal as the pane lists it: the stored proposal, the rule as a pane row, and why it can no longer be saved. */
export type PaneProposal = RuleProposal & {
  /** The rule as the Rules section shows a rule (scope, matches, example in plain words). */
  pane: PaneRule;
  /** Why `a` cannot save it: the example is no longer caught, or a rule in force holds its id. Absent: it can be saved. */
  stale?: string;
};

// ── reading ────────────────────────────────────────────────────────────────

/**
 * The proposals waiting, for the pane. Never throws: a proposals file that is
 * not valid comes back as `proposedError`, with none listed; with none waiting, neither field is
 * set. `toPane` turns a
 * rule into the pane's row (state.ts `paneRuleOf`); `rules` are the rules in
 * force, for the id check.
 */
export function loadPaneProposals(env: Env, rules: Rule[], toPane: (r: Rule) => PaneRule): { proposed?: PaneProposal[]; proposedError?: string } {
  let read: RuleProposal[];
  try {
    read = readProposals(env).proposals;
  } catch (err) {
    return { proposedError: (err as Error).message };
  }
  if (!read.length) return {};
  const ids = new Set(rules.map((r) => r.id));
  return {
    proposed: read.map((p) => {
      const stale = ids.has(p.rule.id) ? `a rule in force has the id ${p.rule.id}` : !catchExample(p.rule) ? "its patterns no longer catch its example" : undefined;
      return { ...p, pane: toPane(p.rule), ...(stale ? { stale } : {}) };
    }),
  };
}

// ── drawing ────────────────────────────────────────────────────────────────

const clean = (s: string | undefined) => (s ?? "").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();
const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - visibleWidth(s)));
const VERDICT_TONE: Record<Verdict, Tone> = { deny: "deny", ask: "ask", allow: "allow" };
const day = (at: string) => (/^\d{4}-\d{2}-\d{2}/.test(at) ? at.slice(0, 10) : clean(at));

/** Words laid out on at most `max` lines of `width`; the last is cut when there is more. */
function wrapWords(text: string, width: number, max: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ").filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (visibleWidth(next) <= width || !line) line = next;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  if (lines.length <= max) return lines.map((l) => fit(l, width));
  return [...lines.slice(0, max - 1).map((l) => fit(l, width)), fit(`${lines.slice(max - 1).join(" ")}`, width)];
}

/** The word on a proposal's row after its sentence: who proposed it. */
const byWord = (p: PaneProposal) => `by ${fit(clean(p.proposedBy), 20)}`;
const STALE_WORD = "cannot be saved";
/** The kind of row, first on it: a rule, proposed, under Waiting. */
const ROW_WORD = "rule proposed";

/**
 * Proposal rows under Waiting: `rule proposed  ask  "<sentence>"  by <agent>`,
 * the sentence cut to fit, and `cannot be saved` on one the check no longer
 * passes. `selected` indexes `rows` (-1: none); `mark` draws the row cursor
 * (render.ts `rowMark`), `lead` columns wide.
 */
export function proposalRows(rows: PaneProposal[], selected: number, width: number, paint: Paint, mark: (on: boolean) => string, lead = 2): string[] {
  const byWidth = Math.max(0, ...rows.map((p) => visibleWidth(byWord(p))));
  const staleWidth = rows.some((p) => p.stale) ? 2 + STALE_WORD.length : 0;
  const longest = Math.max(0, ...rows.map((p) => visibleWidth(clean(p.rule.say)) + 2));
  const sayWidth = Math.min(longest, Math.max(8, width - lead - ROW_WORD.length - 2 - 5 - 2 - 2 - byWidth - staleWidth));
  return rows.map((p, i) => {
    const say = clean(p.rule.say);
    const quoted = visibleWidth(say) + 2 <= sayWidth ? `"${say}"` : `"${fit(say, sayWidth - 2)}"`;
    const line =
      `${paint("accent", ROW_WORD)}  ${paint(VERDICT_TONE[p.rule.verdict], pad(p.rule.verdict, 5))}  ${pad(quoted, sayWidth)}  ` +
      `${paint("dim", pad(byWord(p), byWidth))}${p.stale ? `  ${paint("yellow", STALE_WORD)}` : ""}`;
    return fit(`${mark(i === selected)}${line}`.trimEnd(), width);
  });
}

/**
 * The line under the Waiting rows while a proposal is selected there and the
 * section has the focus: the keys that act on it. Off in this process (the
 * terminal check): the reason instead.
 */
export function proposalKeys(p: PaneProposal, blocked: string | undefined, paint: Paint): string {
  if (blocked) return paint("dim", `Saving a rule here is off: ${clean(blocked)}.`);
  const key = (k: string, does: string) => `${paint("bold", k)} ${paint("dim", does)}`;
  const to = switchedVerdict(p.rule.verdict);
  const parts = [
    ...(p.stale ? [] : [key("a", "saves it")]),
    key("x", "dismisses it"),
    key("u", "puts either back"),
    key("i", "shows it in full"),
    ...(to ? [key(VERDICT_KEY, `makes it ${to}`)] : []),
  ];
  return parts.join(paint("dim", " · "));
}

/** The one line under the Rules heading while proposals wait: they are rows under Waiting, not here. */
export function proposalsElsewhere(count: number, paint: Paint): string {
  return paint("dim", count === 1 ? "1 proposed rule, not in force: under Waiting" : `${count} proposed rules, not in force: under Waiting`);
}

/** What each verdict does to a landing, beside the verdict in the full view. */
const VERDICT_DOES: Record<Verdict, string> = {
  deny: "would refuse a landing it matches, and show the agent this sentence",
  ask: "would park a landing it matches until the owner answers",
  allow: "would let a landing it matches through without a question",
};

export type ProposalViewOptions = {
  width: number;
  color?: Color;
  level?: number;
  /** Key hints: false for a snapshot (`--once`), where the last block names the commands instead. Default true. */
  keys?: boolean;
  /** Why `a` and `x` do nothing in this process (the terminal check). */
  blocked?: string;
};

/**
 * The keys a proposal's full view names under its verdict line, one per line:
 * `a` saves it with the verdict shown, `f` makes it the other verdict, `x`
 * dismisses it, `u` puts the last act back. A proposal the check no longer
 * passes: the reason `a` cannot save it, and `x` alone. Off in this process:
 * the reason instead of the keys. A snapshot (`keys: false`): none.
 */
function viewKeys(p: PaneProposal, opts: ProposalViewOptions, paint: Paint, wrap: (text: string, indent: number, max?: number, tone?: Tone) => string[], inner: number): string[] {
  const lines = p.stale ? wrap(`Cannot be saved: ${clean(p.stale)}.`, 2, 3, "yellow") : [];
  if (opts.keys === false) return lines;
  const to = p.stale ? undefined : switchedVerdict(p.rule.verdict);
  if (opts.blocked) {
    const off = p.stale ? ["x"] : ["a", ...(to ? [VERDICT_KEY] : []), "x", "u"];
    const named = off.length === 1 ? `${off[0]} is` : `${off.slice(0, -1).join(", ")} and ${off.at(-1)} are`;
    return [...lines, ...wrap(`${named} off here: ${clean(opts.blocked)}.`, 2, 3, "yellow")];
  }
  const key = (k: string, does: string) => fit(`  ${paint("bold", k)} ${does}`, inner);
  if (p.stale) return [...lines, key("x", "dismisses it")];
  return [
    key("a", `saves it as ${aVerdict(p.rule.verdict)} rule`),
    ...(to ? [key(VERDICT_KEY, `makes it ${aVerdict(to)} rule`)] : []),
    key("x", "dismisses it"),
    key("u", "puts the last act back"),
  ];
}

/**
 * A proposal in full, in labelled blocks like a rule's: the sentence, the
 * verdict and that it is not in force, and under that the keys that act on it
 * (`viewKeys`); then APPLIES, MATCHES, EXAMPLE, PROPOSED (who, when, the reason
 * given), REPLAY (how many of the last commits it would have caught, the
 * newest 5), and last one dim line: the terminal command.
 */
export function proposalView(p: PaneProposal, opts: ProposalViewOptions): string[] {
  const paint = painter(opts.color);
  const inner = Math.max(1, opts.width - 4);
  const wrap = (text: string, indent: number, max = 4, tone?: Tone) =>
    wrapWords(text, Math.max(1, inner - indent), max).map((l) => `${" ".repeat(indent)}${tone ? paint(tone, l) : l}`);
  const label = (text: string) => paint("dim", text);
  const r = p.pane;
  const verdict = p.rule.verdict;

  const word = `PROPOSED ${verdict.toUpperCase()}`;
  const head = wrapWords(`not in force: it ${VERDICT_DOES[verdict]}`, Math.max(1, inner - word.length - 2), 3).map(
    (l, i) => `${i === 0 ? paint(VERDICT_TONE[verdict], word) : " ".repeat(word.length)}  ${paint("dim", l)}`
  );
  const blocks: string[][] = [[...wrap(`"${clean(r.say)}"`, 0, 6, "bold"), ...head, ...viewKeys(p, opts, paint, wrap, inner)]];

  const applies = wrap(r.repos.length ? `in ${r.repos.map(clean).join(", ")} only` : "in every repo", 2);
  if (r.paths.length) applies.push(...wrap(`only to files under ${r.paths.map(clean).join(", ")}`, 2, 3));
  if (r.except.length) applies.push(...wrap(`never to ${r.except.map(clean).join(", ")}`, 2, 3));
  blocks.push([label("APPLIES"), ...applies]);

  blocks.push([label("MATCHES"), ...r.matches.flatMap((m) => wrap(clean(m), 2, 3))]);
  blocks.push([label("EXAMPLE"), ...(r.example.file ? wrap(clean(r.example.file), 2, 2, "dim") : []), ...wrap(`+ ${clean(r.example.text)}`, 2, 3, "green")]);

  const when = p.proposedAt ? ` on ${day(p.proposedAt)}` : "";
  blocks.push([label("PROPOSED"), ...wrap(`by ${clean(p.proposedBy)}${when}`, 2, 2), ...wrap(p.reason ? `"${clean(p.reason)}"` : "No reason given.", 2, 4, p.reason ? undefined : "dim")]);

  const replay: string[] = [label("REPLAY")];
  const runs = p.replay ? [p.replay] : (p.replays ?? []);
  for (const run of runs) {
    const said = replaySentence(verdict, run);
    replay.push(...wrap(`${said[0].toUpperCase()}${said.slice(1)}.`, 2, 3));
    for (const h of run.newest) replay.push(fit(`  ${paint("dim", clean(h.sha).slice(0, 7))}  ${paint("dim", day(h.date))}  ${clean(h.subject)}`, inner));
    if (run.caught > run.newest.length) replay.push(...wrap(`and ${run.caught - run.newest.length} older`, 2, 1, "dim"));
  }
  if (!runs.length || p.noReplay) replay.push(...wrap(`No replay: ${clean(p.noReplay) || "none was run"}.`, 2, 3, "dim"));
  if (p.outrankedBy?.length) replay.push(...wrap(`At its example the rule in force ${p.outrankedBy.map(clean).join(", ")} outranks it, so the gate would apply that one.`, 2, 3, "yellow"));
  blocks.push(replay);

  // The terminal command, one dim line: a snapshot names both, since it has no keys.
  const id = clean(p.rule.id);
  const take = `tdmcli rules take ${id}`;
  const pass = `tdmcli rules pass ${id}`;
  const command =
    opts.keys === false ? (p.stale ? `In a terminal: ${pass} dismisses it.` : `In a terminal: ${take} saves it, ${pass} dismisses it.`) : `In a terminal: ${p.stale ? pass : take}`;
  blocks.push(wrap(command, 0, 3, "dim"));

  const level = Math.max(0, Math.min(1, opts.level ?? 0));
  const body = blocks.flatMap((b, i) => (i > 0 && level < 1 ? ["", ...b] : b));
  return body.map((l, i) => fit(`  ${paint("dim", i === 0 ? "┌ " : i === body.length - 1 ? "└ " : "│ ")}${l}`.trimEnd(), opts.width));
}

// ── the keys ───────────────────────────────────────────────────────────────

/** The intent `a` or `x` sends at once: save or dismiss the proposal with this id. */
export type ProposalIntent = { type: "proposal"; action: "take" | "pass"; id: string; say: string };

/**
 * The browse hint on a proposed rule under Waiting: the keys its full view
 * names, with the verdict `f` makes it, when it has one. One the check no
 * longer passes: `x` alone, as its view.
 */
export function proposedHint(p: PaneProposal): string {
  if (p.stale) return "↑↓ move · x dismiss · i in full · tab section · q quit";
  const to = switchedVerdict(p.rule.verdict);
  return `↑↓ move · a save · x dismiss · u put back · i in full${to ? ` · ${VERDICT_KEY} ${to}` : ""} · tab section · q quit`;
}

/**
 * `a` (take) or `x` (pass) on a proposed rule: the intent that saves or
 * dismisses it, at once, with no y (`u` puts it back). Its row leaves
 * Waiting, so the view `i` opened on it closes. Nothing when this process may
 * not write, and `a` does nothing on a proposal the check no longer passes.
 */
export function actOnProposal(ui: PaneUi, proposal: PaneProposal, action: ProposalIntent["action"]): KeyResult {
  if (ui.answerBlocked || (action === "take" && proposal.stale)) return { ui };
  return { ui: { ...ui, expanded: false }, intent: { type: "proposal", action, id: proposal.rule.id, say: proposal.rule.say } };
}

/**
 * `f` on a proposed rule, on its row or in its full view: the intent that
 * switches it between ask and deny, at once. Its row stays, so a view `i`
 * opened stays open and shows the new verdict. Nothing when this process may
 * not write, or on an allow proposal.
 */
export function switchOnProposal(ui: PaneUi, proposal: PaneProposal): KeyResult {
  if (ui.answerBlocked || !switchedVerdict(proposal.rule.verdict)) return { ui };
  return { ui, intent: { type: "verdict", of: "proposal", id: proposal.rule.id } };
}

// ── the write ──────────────────────────────────────────────────────────────

type WriteOpts = { check: AnswerCheck; env?: Env; now?: Date };
const ownerOpts = (opts: WriteOpts) => ({ check: opts.check, ...(opts.env ? { env: opts.env } : {}), ...(opts.now ? { now: opts.now } : {}) });

/**
 * Save or dismiss the proposal the intent names, after `check` (the pane
 * hands it `answerRefusals`), and the footer that says the act. The outcome's
 * `undo` goes to `undoProposal` on `u`. Never throws.
 */
export function applyProposal(intent: ProposalIntent, opts: WriteOpts): { outcome: ProposalOutcome; notice: string } {
  const outcome = intent.action === "take" ? takeProposal(intent.id, ownerOpts(opts)) : passProposal(intent.id, ownerOpts(opts));
  return { outcome, notice: describeProposal(outcome) };
}

/**
 * Switch the proposal with this id between ask and deny in the proposals file
 * (`switchProposalVerdict`, after `check`), and the footer that says it. Never throws.
 */
export function applyProposalSwitch(id: string, opts: WriteOpts): { outcome: VerdictSwitch; notice: string } {
  const outcome = switchProposalVerdict(id, ownerOpts(opts));
  return { outcome, notice: describeProposalSwitch(outcome) };
}

/** The footer after `f` on a proposal: the verdict it has now, that it is still not in force, and that `f` switches it back. Or the reason nothing was written. */
export function describeProposalSwitch(o: VerdictSwitch): string {
  if (!o.done || !o.to) return `Not switched: ${clean(o.refused) || "unknown"}.`;
  return `Now a proposed ${o.to} rule, not in force: a saves it as ${aVerdict(o.to)} rule. ${VERDICT_KEY} switches it back.`;
}

/** A rule's reach in a few words: "in every repo", "in agentcanvas", "in shop, under src/pane/**". */
function reachWords(r: Rule): string {
  const repos = (r.scope.repos ?? []).map((x) => clean(path.basename(x) || x));
  const reach = repos.length ? `in ${repos.join(", ")}` : "in every repo";
  return r.scope.paths?.length ? `${reach}, under ${r.scope.paths.map(clean).join(", ")}` : reach;
}

const aVerdict = (v: Verdict) => `${v === "ask" || v === "allow" ? "an" : "a"} ${v}`;

/** The footer after `a` or `x`: the act and that `u` puts it back, or the reason nothing was written. */
export function describeProposal(o: ProposalOutcome): string {
  if (!o.done) return `${o.action === "take" ? "Not saved" : "Not dismissed"}: ${clean(o.refused) || "unknown"}.`;
  const rule = o.rule ?? o.proposal?.rule;
  if (o.action === "pass") return `Dismissed the proposed ${rule ? `${rule.verdict} ` : ""}rule. No rule was saved. u puts it back.`;
  return `Saved as ${rule ? `${aVerdict(rule.verdict)} rule ${reachWords(rule)}` : "a rule"}. u puts it back.`;
}

/**
 * `u` after `a` or `x`: the proposal back under Waiting as it was and, after a
 * save, the rule out of the rules file with nothing under Retired
 * (`putBackProposal`, after `check`), and the footer. Never throws.
 */
export function undoProposal(undo: ProposalUndo, opts: WriteOpts): { outcome: PutBackOutcome; notice: string } {
  const outcome = putBackProposal(undo, ownerOpts(opts));
  return { outcome, notice: describePutBack(outcome) };
}

/** The footer after `u` put a proposal back, or the reason it did not. */
export function describePutBack(o: PutBackOutcome): string {
  if (!o.done) return `Not put back: ${clean(o.refused) || "unknown"}.`;
  return o.action === "take" ? "Put back: the rule left the rules file, and its proposal waits under Waiting again." : "Put back: the proposal waits under Waiting again.";
}
