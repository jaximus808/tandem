/**
 * Going through the owner's rules in the pane: the one list the "Your rules"
 * section shows (active rules, then retired ones), the filter over it, and
 * retiring or bringing back the selected rule.
 *
 * Retiring is `dropRule` and bringing back is `restoreRule`, the functions
 * `tdmcli rules drop` and `tdmcli rules restore` call, so the rules
 * file is written the one checked, atomic way. Before either, `changeRule`
 * runs the terminal check it is handed (the pane hands it `answerRefusals`,
 * the check `decisions answer` makes) and writes nothing when that check says
 * no. The check is a required argument, as for `applyAnswer`: there is no
 * default that skips it and no flag or env var that turns it off.
 *
 * The words for what a change does are here too, so the rule's full view, the
 * question after `x` and the footer after `y` all say the same thing.
 */
import { dropRule, restoreRule } from "../decisions-cli.js";
import type { Verdict } from "../decisions.js";
import type { AnswerCheck } from "./answer.js";
import type { PaneRetiredRule, PaneRule, PaneRules } from "./state.js";
import type { Suggestion } from "../suggest.js";
import { proposalHaystack, type PaneProposal } from "./proposed.js";

type Env = Record<string, string | undefined>;

/** Suggested rules listed at most: a handful. */
export const SUGGESTIONS_SHOWN = 5;

/** One row of "Your rules": an active rule, or a retired one. */
export type RuleRow =
  | { kind: "active"; id: string; rule: PaneRule }
  /** A rule an agent proposed (proposed.ts): not in force; `a` then `y` saves it, `x` then `y` dismisses it. */
  | { kind: "proposed"; id: string; proposal: PaneProposal }
  /** A rule suggested from what the repo already has: not saved; `a` takes it, `x` dismisses it. */
  | { kind: "suggested"; id: string; suggestion: Suggestion }
  | {
      kind: "retired";
      id: string;
      retired: PaneRetiredRule;
      /** An active rule has the same id, so this one cannot come back until that one is retired. */
      clash: boolean;
    };

/**
 * The section's rows, top to bottom: the proposed rules (proposed.ts), in the
 * proposals file's order, then the active rules in the order the gate's
 * list is sorted (deny, ask, allow; newest first), then the suggested ones (at
 * most SUGGESTIONS_SHOWN), then the retired ones,
 * the most recently retired first. A rule retired more than once shows once,
 * as its newest retirement: the one `restoreRule` brings back. None when the
 * rules file cannot be read.
 */
export function ruleList(rules: PaneRules | undefined, suggestions: Suggestion[] = []): RuleRow[] {
  if (!rules || rules.error) return [];
  const active = new Set(rules.active.map((r) => r.id));
  const rows: RuleRow[] = (rules.proposed ?? []).map((proposal) => ({ kind: "proposed", id: proposal.rule.id, proposal }));
  for (const rule of rules.active) rows.push({ kind: "active", id: rule.id, rule });
  for (const suggestion of suggestions.slice(0, SUGGESTIONS_SHOWN)) rows.push({ kind: "suggested", id: suggestion.key, suggestion });
  const seen = new Set<string>();
  for (const retired of [...rules.retired].reverse()) {
    if (seen.has(retired.id)) continue;
    seen.add(retired.id);
    rows.push({ kind: "retired", id: retired.id, retired, clash: active.has(retired.id) });
  }
  return rows;
}

/** What the filter looks in: the sentence, the id, the repo names and what the rule matches. */
function haystack(row: RuleRow): string {
  if (row.kind === "proposed") return proposalHaystack(row.proposal);
  if (row.kind === "suggested") return [row.id, row.suggestion.rule.say, row.suggestion.found, ...(row.suggestion.rule.match.deps ?? []), ...(row.suggestion.rule.match.paths ?? [])].join("\n").toLowerCase();
  const r = row.kind === "active" ? row.rule : row.retired.rule;
  const parts = [row.id, r?.say, r?.scope, ...(r?.repos ?? []), ...(r?.matches ?? [])];
  if (row.kind === "retired") parts.push(row.retired.say, row.retired.scope);
  return parts.filter(Boolean).join("\n").toLowerCase();
}

/** The rows the filter leaves: those whose text contains it, ignoring case. An empty filter leaves them all. */
export function filterRules(rows: RuleRow[], filter: string | undefined): RuleRow[] {
  const f = (filter ?? "").trim().toLowerCase();
  return f ? rows.filter((r) => haystack(r).includes(f)) : rows;
}

// ── what a change does ──

/** What `x` and then `y` would do: retire an active rule, or bring back a retired one. */
export type RuleTarget = {
  action: "retire" | "restore";
  id: string;
  verdict?: Verdict;
  /** The rule's sentence. */
  say?: string;
  /** Where it applies (answer.ts `ruleScope`); absent: every repo. */
  scope?: string;
};

/** The target `x` acts on for a row; none for a retired rule that cannot come back. */
export function ruleTarget(row: RuleRow): RuleTarget | undefined {
  if (row.kind === "suggested" || row.kind === "proposed") return undefined;
  if (row.kind === "active") {
    const r = row.rule;
    return { action: "retire", id: r.id, verdict: r.verdict, say: r.say, ...(r.scope ? { scope: r.scope } : {}) };
  }
  const r = row.retired.rule;
  if (!r || row.clash) return undefined;
  return { action: "restore", id: r.id, verdict: r.verdict, say: r.say, ...(r.scope ? { scope: r.scope } : {}) };
}

const oneLine = (s: string | undefined) => (s ?? "").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();
const where = (t: RuleTarget) => (t.scope ? `in ${oneLine(t.scope)}` : "in any repo");

/**
 * What the change does, as a sentence: for an allow rule, that the next ticket
 * adding what it matches asks again; for a deny rule, that it is no longer
 * refused; for an ask rule, that it no longer stops to ask; for a retired
 * rule, that it is enforced again.
 */
export function ruleConsequence(t: RuleTarget): string {
  if (t.action === "restore") return "It is enforced again from the next landing.";
  if (t.verdict === "allow") return `The next ticket that adds what it matches ${where(t)} will ask you again.`;
  if (t.verdict === "deny") return `What it matches will no longer be refused ${where(t)}, and may be asked about instead.`;
  return `What it matches will no longer stop to ask you ${where(t)}.`;
}

/** The same, as the end of a question: "so ... ?". */
function consequenceClause(t: RuleTarget): string {
  if (t.action === "restore") return "it is enforced again from the next landing";
  if (t.verdict === "allow") return `the next ticket that adds what it matches ${where(t)} asks you again`;
  if (t.verdict === "deny") return `what it matches is no longer refused ${where(t)} and may be asked about instead`;
  return `what it matches no longer stops to ask you ${where(t)}`;
}

const quoted = (t: RuleTarget) => `"${oneLine(t.say) || t.id}"`;

/** The question after `x`, one sentence with the rule's sentence in quotes. */
export function ruleQuestion(t: RuleTarget): string {
  return `${t.action === "retire" ? "Retire" : "Bring back"} ${quoted(t)} so ${consequenceClause(t)}?`;
}

/** The line under the question: what `y` does. */
export function ruleQuestionKeys(t: RuleTarget): string {
  return t.action === "retire" ? "y retires it" : "y brings it back";
}

// ── the write ──

export type RuleChangeOutcome = {
  target: RuleTarget;
  /** Why nothing was written; empty when the check passed. */
  refused: string[];
  /** The rules file was written. */
  done: boolean;
  /** Why the write failed (the rule is gone, an id clash, a malformed file). Nothing was written. */
  error?: string;
};

/**
 * Retire or bring back one rule: run `check`, and when it passes, `dropRule`
 * or `restoreRule`. Never throws: a write that fails comes back as `error`,
 * with the file as it was.
 */
export function changeRule(target: RuleTarget, opts: { check: AnswerCheck; env?: Env; now?: Date }): RuleChangeOutcome {
  const out: RuleChangeOutcome = { target, refused: opts.check(), done: false };
  if (out.refused.length) return out;
  const env = opts.env ?? process.env;
  try {
    if (target.action === "retire") dropRule(target.id, env, opts.now);
    else restoreRule(target.id, env);
    out.done = true;
  } catch (err) {
    out.error = (err as Error).message;
  }
  return out;
}

/** What it now does, after the change, in a few words. */
const AFTER: Record<Verdict, string> = {
  allow: "It will ask again.",
  deny: "It is no longer refused.",
  ask: "It no longer stops to ask.",
};

/**
 * The footer after `y`: what was done, the rule's sentence in quotes, what that
 * means, and how to undo it. Or why nothing was written.
 */
export function describeRuleChange(o: RuleChangeOutcome): string {
  const t = o.target;
  const verb = t.action === "retire" ? "retired" : "restored";
  if (o.refused.length) return `Not ${verb}: ${o.refused.join(", and ")}.`;
  if (o.error) return `Not ${verb}: ${oneLine(o.error)}`;
  if (t.action === "retire") {
    return `Retired: ${quoted(t)} ${t.verdict ? AFTER[t.verdict] : ""} x on it under Retired brings it back.`.replace(/ {2,}/g, " ");
  }
  return `Restored: ${quoted(t)} It is enforced again from the next landing. x on it retires it again.`;
}
