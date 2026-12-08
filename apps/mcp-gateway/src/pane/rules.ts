/**
 * Going through the owner's rules in the pane: the one list the "Rules"
 * section shows (active rules, then retired ones), the filter over it, and
 * retiring or bringing back the selected rule.
 *
 * `x` on a rule in force retires it at once and `x` on a retired rule brings
 * it back at once, with no `y`: each undoes the other, and the footer after
 * either says so.
 *
 * Retiring is `dropRule` and bringing back is `restoreRule`, the functions
 * `tdmcli rules drop` and `tdmcli rules restore` call, so the rules
 * file is written the one checked, atomic way. Before either, `changeRule`
 * runs the terminal check it is handed (the pane hands it `answerRefusals`,
 * the check `decisions answer` makes) and writes nothing when that check says
 * no. The check is a required argument, as for `applyAnswer`: there is no
 * default that skips it and no flag or env var that turns it off.
 *
 * The words for what a change does are here too, so the rule's full view and
 * the footer after `x` say the same thing, and the keys that act on a rule
 * (`ruleKeys`), so its full view (under the verdict line) and the hint line
 * name the same ones.
 *
 * `f` (VERDICT_KEY) on a rule in force switches it between ask and deny at
 * once, behind the same terminal check (`switchRule`); `f` again switches it
 * back. An allow rule has no such switch.
 */
import { dropRule, restoreRule, switchedVerdict, switchRuleVerdict, type VerdictSwitch } from "../decisions-cli.js";
import type { Verdict } from "../decisions.js";
import type { AnswerCheck } from "./answer.js";
import type { PaneRetiredRule, PaneRule, PaneRules } from "./state.js";
import type { Suggestion } from "../suggest.js";

type Env = Record<string, string | undefined>;

/** Suggested rules listed at most: a handful. */
export const SUGGESTIONS_SHOWN = 5;

/**
 * One row of "Rules": an active rule, or a retired one. A rule an agent
 * proposed is not one: it waits on the owner, so it is a row under Waiting
 * (render.ts `approvalRows`); the Rules heading only counts it.
 */
export type RuleRow =
  | { kind: "active"; id: string; rule: PaneRule }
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
 * The section's rows, top to bottom: the active rules in the order the gate's
 * list is sorted (deny, ask, allow; newest first), then the suggested ones (at
 * most SUGGESTIONS_SHOWN), then the retired ones,
 * the most recently retired first. A rule retired more than once shows once,
 * as its newest retirement: the one `restoreRule` brings back. None when the
 * rules file cannot be read.
 */
export function ruleList(rules: PaneRules | undefined, suggestions: Suggestion[] = []): RuleRow[] {
  if (!rules || rules.error) return [];
  const active = new Set(rules.active.map((r) => r.id));
  const rows: RuleRow[] = rules.active.map((rule) => ({ kind: "active", id: rule.id, rule }));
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

/** What `x` does at once: retire an active rule, or bring back a retired one. */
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
  if (row.kind === "suggested") return undefined;
  if (row.kind === "active") {
    const r = row.rule;
    return { action: "retire", id: r.id, verdict: r.verdict, say: r.say, ...(r.scope ? { scope: r.scope } : {}) };
  }
  const r = row.retired.rule;
  if (!r || row.clash) return undefined;
  return { action: "restore", id: r.id, verdict: r.verdict, say: r.say, ...(r.scope ? { scope: r.scope } : {}) };
}

const oneLine = (s: string | undefined) => (s ?? "").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();
const inRepo = (t: RuleTarget) => (t.scope ? `in ${oneLine(t.scope)}` : "in any repo");

/**
 * What the change does, as a sentence: for an allow rule, that the next ticket
 * adding what it matches asks again; for a deny rule, that it is no longer
 * refused; for an ask rule, that it no longer stops to ask; for a retired
 * rule, that it is enforced again.
 */
export function ruleConsequence(t: RuleTarget): string {
  if (t.action === "restore") return "It is enforced again from the next landing.";
  if (t.verdict === "allow") return `The next ticket that adds something it matches ${inRepo(t)} will ask again.`;
  if (t.verdict === "deny") return `Anything it matches will no longer be refused ${inRepo(t)}, and may be asked about instead.`;
  return `Anything it matches will no longer stop to ask ${inRepo(t)}.`;
}

const quoted = (t: RuleTarget) => `"${oneLine(t.say) || t.id}"`;

/** One key that acts on a rule: the key, what it does in the rule's full view, and its few words in the hint line. */
export type RuleKey = { key: string; does: string; hint: string };

/**
 * The keys that act on a rule, in the order its full view names them under
 * the verdict line and the hint line lists them: on an ask or deny rule in
 * force, `f` (VERDICT_KEY) with the verdict it switches to and what that
 * verdict does; then `x`, which retires it (or, on a retired rule, brings it
 * back), with what then happens to what it matches. An allow rule and a
 * retired rule: `x` alone.
 */
export function ruleKeys(t: RuleTarget): RuleKey[] {
  const keys: RuleKey[] = [];
  const to = t.action === "retire" && t.verdict ? switchedVerdict(t.verdict) : undefined;
  if (to) keys.push({ key: VERDICT_KEY, does: `makes it ${to === "deny" ? "a deny" : "an ask"} rule: ${NOW_DOES[to]}`, hint: `${VERDICT_KEY} ${to}` });
  keys.push(
    t.action === "retire"
      ? { key: "x", does: `retires it. ${ruleConsequence(t)}`, hint: "x retire" }
      : { key: "x", does: `brings it back. ${ruleConsequence(t)}`, hint: "x bring back" }
  );
  return keys;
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
 * The footer after `x`: what was done, the rule's sentence in quotes, what that
 * means, and that `x` on it again takes it back. Or the reason nothing was written.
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

// ── ask or deny ──

/**
 * The key that switches a rule between ask and deny: on a rule in force here,
 * and on a proposed rule under Waiting. Not `v`, which opens the repos from
 * every section; not `t`, kept unbound beside `T` (stop), nor `r` (no reload
 * key). `f` sits beside `v` and flips, as it flips a ticket in the app chart.
 */
export const VERDICT_KEY = "f";

/**
 * `f` on a rule in force: switch it between ask and deny in the rules file
 * (`switchRuleVerdict`), after `check` (the pane hands it `answerRefusals`),
 * like `changeRule`: the check is required, and nothing is written when it
 * says no. Never throws: a write that fails comes back as `refused`, with the
 * file as it was.
 */
export function switchRule(id: string, opts: { check: AnswerCheck; env?: Env }): VerdictSwitch {
  const refused = opts.check();
  if (refused.length) return { id, done: false, refused: `writing is off here: ${refused.join(", and ")}` };
  try {
    const { rule, from } = switchRuleVerdict(id, opts.env ?? process.env);
    return { id, done: true, from, to: rule.verdict, say: rule.say };
  } catch (err) {
    return { id, done: false, refused: (err as Error).message };
  }
}

/** What a rule in force does once it is deny or ask, from the next landing. */
const NOW_DOES: Record<"ask" | "deny", string> = {
  deny: "a landing it matches is refused",
  ask: "a landing it matches parks with a question for the owner",
};

/** The footer after `f` on a rule in force: the verdict it has now, what that does, and that `f` switches it back. Or the reason nothing was written. */
export function describeRuleSwitch(o: VerdictSwitch): string {
  if (!o.done || (o.to !== "ask" && o.to !== "deny")) return `Not switched: ${oneLine(o.refused) || "unknown"}.`;
  return `Now ${o.to === "ask" ? "an ask" : "a deny"} rule: ${NOW_DOES[o.to]}, from the next landing. ${VERDICT_KEY} switches it back.`;
}
