/**
 * Answering decision questions from the pane, and undoing an answer.
 *
 * The write is `answerQuestion` in decisions-cli.ts, the same function
 * `tandem-mcp decisions answer` calls; the undo is `dropRule`, the same
 * function `tandem-mcp rules drop` calls. Nothing here writes or retires a rule
 * any other way. Before either, the function runs the terminal check it is
 * handed (the pane hands it `answerRefusals`, the check `decisions answer`
 * makes) and writes nothing when that check says no. The check is a required
 * argument: there is no default that skips it and no flag or env var that
 * turns it off.
 *
 * `applyAnswer` takes a LIST of question ids, so one key answers every
 * question on a card through the same write path as one question.
 *
 * An answer typed in the owner's own words is the same write: `Answer.say`
 * carries his sentence into the rule, and `verdictOfWords` reads the verdict
 * off its first words.
 */
import path from "node:path";

import { answerQuestion, dropRule, ruleForAnswer, type Answer } from "../decisions-cli.js";
import { matchRules, settleFinding, type Detector, type Rule, type RuleMatch } from "../decisions.js";
import { checkSubject, type DecisionQuestion } from "../vcs.js";

type Env = Record<string, string | undefined>;

// ── what an answer would write, before it is written ──

/** One question, and the rule an answer would write for it; no rule: an existing rule outranks any it could write. */
export type AnswerPreview = { question: DecisionQuestion; rule?: Rule };

/**
 * The rules `applyAnswer` would write for `questions`, without writing
 * anything: `ruleForAnswer`, the function `answerQuestion` calls, run in the
 * same order, each rule added to the ones the next question is checked
 * against, as the real writes would be. The card's choice lines are built
 * from this, so what the owner reads is what the key writes.
 */
export function previewAnswer(questions: DecisionQuestion[], answer: Answer, rules: Rule[], provenance = { by: "owner", at: "" }): AnswerPreview[] {
  let known = rules;
  return questions.map((question) => {
    const rule = ruleForAnswer(question, answer, known, provenance);
    if (rule) known = [...known, rule];
    return { question, rule };
  });
}

/** Where a rule applies, for "in <this> only": "notes-31", or "package.json in notes-31"; undefined: every repo. */
export function ruleScope(rule: Rule): string | undefined {
  const repos = (rule.scope.repos ?? []).map((r) => path.basename(r) || r);
  if (!repos.length) return undefined;
  const paths = rule.scope.paths?.length ? `${listJoin(rule.scope.paths)} in ` : "";
  return `${paths}${listJoin(repos)}`;
}

/** What a rule's patterns catch, in plain words, one entry per thing. */
export function matchWords(match: RuleMatch): string[] {
  const out: string[] = [];
  const imports = new Set(match.imports ?? []);
  for (const d of match.deps ?? []) out.push(imports.delete(d) ? `adding ${d} to a manifest or importing it` : `adding ${d} to a manifest`);
  for (const i of imports) out.push(`importing ${i}`);
  for (const e of match.env ?? []) out.push(`the env var ${e} in any added line`);
  for (const p of match.paths ?? []) out.push(`any change to ${p}`);
  for (const h of match.hosts ?? []) out.push(`calls to the host ${h}`);
  for (const l of match.lines ?? []) out.push(`added lines matching ${l}`);
  return out;
}

/**
 * The owner's rules that name the same thing as `q`, in any repo (scope set
 * aside), the rule that raised the question left out: what he decided about
 * it before, here or elsewhere.
 */
export function rulesNear(q: DecisionQuestion, rules: Rule[]): Rule[] {
  const { source, kind, name, file, line, text, ruleId } = q.about;
  return rules.filter((r) => {
    if (r.id === ruleId) return false;
    const anywhere = { ...r, scope: {} };
    if (source === "detector") return settleFinding([anywhere], q.repo, { detector: kind as Detector, name, file, reason: "" }).ruleId === r.id;
    return matchRules([anywhere], { repo: q.repo, files: [file], added: text !== undefined ? [{ file, line: line ?? 1, text }] : [] }).length > 0;
  });
}

/** Why this process may not answer; empty for a human at a terminal. */
export type AnswerCheck = () => string[];

/** One rule written: the question it answered, and what that question was about, for the footer and the undo. */
export type AnswerWritten = {
  questionId: string;
  ruleId: string;
  path: string;
  /** The thing allowed or denied: AWS_SECRET_ACCESS_KEY, stripe. */
  name: string;
  /** The repo's folder name. */
  repo: string;
  /** The ticket's title (else its ref), which asks again if the answer is undone; for a ticketless question, its repo and branch. */
  ticket: string;
  /** Set for a question from `tandem-mcp check`: no ticket asks again, the next check does. */
  fromCheck?: true;
  /** The rule's verdict and sentence, as the rules file now holds them. */
  verdict: Rule["verdict"];
  say: string;
  /** Where it applies (ruleScope): "notes-31". */
  scope?: string;
};

export type AnswerOutcome = {
  answer: Answer;
  /** Why nothing was written; empty when the check passed. */
  refused: string[];
  /** One entry per rule written, in order. */
  written: AnswerWritten[];
  /** The ids of every rule written, for undoing this answer. */
  ruleIds: string[];
  /** Every question this answer closed, including ones a rule settled on the way. */
  closed: string[];
  /** Questions that could not be answered, and why. The others were still written. */
  failed: { questionId: string; error: string }[];
};

/**
 * Answer every question in `ids` the same way: run `check`, and when it passes,
 * `answerQuestion` each one in turn. A question an earlier rule in the same
 * call already closed is skipped, not answered twice.
 */
export function applyAnswer(
  ids: string[],
  answer: Answer,
  opts: { check: AnswerCheck; env?: Env; by?: string; now?: Date }
): AnswerOutcome {
  const out: AnswerOutcome = { answer, refused: opts.check(), written: [], ruleIds: [], closed: [], failed: [] };
  if (out.refused.length) return out;
  const env = opts.env ?? process.env;
  for (const questionId of ids) {
    if (out.closed.includes(questionId)) continue;
    try {
      const done = answerQuestion(questionId, answer, env, { by: opts.by, now: opts.now });
      const q = done.question;
      out.written.push({
        questionId: q.id,
        ruleId: done.rule.id,
        path: done.path,
        name: q.about.name,
        repo: path.basename(q.repo || "") || q.repo,
        ticket: q.ticket ? q.ticket.title || q.ticket.ticketId || q.ticket.taskId : checkSubject(q.repo, q.branch),
        ...(q.ticket ? {} : { fromCheck: true as const }),
        verdict: done.rule.verdict,
        say: done.rule.say,
        scope: ruleScope(done.rule),
      });
      out.ruleIds.push(done.rule.id);
      out.closed.push(q.id, ...done.alsoClosed);
    } catch (err) {
      out.failed.push({ questionId, error: (err as Error).message });
    }
  }
  return out;
}

// ── an answer in the owner's own words ──

/**
 * The words that decide a typed answer, and nothing else does: no model call,
 * no fuzzy match. An answer whose first word (or first two, for the two-word
 * entries) is one of these takes that verdict; any other answer is asked once,
 * y or n. Matched as whole words, case and leading punctuation ignored.
 */
export const ALLOW_WORDS = ["yes", "yeah", "yep", "ok", "okay", "sure", "fine", "allow", "go ahead"] as const;
export const DENY_WORDS = ["no", "nope", "deny", "don't", "do not", "never", "stop", "use", "instead"] as const;

/** The words of `text`, lowercased: runs of letters, digits and apostrophes, apostrophes at the edges dropped. */
function words(text: string): string[] {
  return (text.toLowerCase().replace(/[‘’]/g, "'").match(/[\p{L}\p{N}']+/gu) ?? [])
    .map((w) => w.replace(/^'+|'+$/g, ""))
    .filter(Boolean);
}

/** The verdict a typed answer's first words give, from ALLOW_WORDS and DENY_WORDS; undefined: ask. */
export function verdictOfWords(text: string): Answer["verdict"] | undefined {
  const head = words(text);
  const starts = (entry: string) => entry.split(" ").every((w, i) => head[i] === w);
  if (ALLOW_WORDS.some(starts)) return "allow";
  if (DENY_WORDS.some(starts)) return "deny";
  return undefined;
}

/**
 * The typed answer as the rule's sentence: exactly what was typed, on one line,
 * with control characters gone and the ends trimmed. Nothing is reworded, and
 * the leading yes or no stays.
 */
export function answerSentence(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim();
}

const oneLine = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();
const listJoin = (parts: string[]) =>
  parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
/** The longest stretch of the owner's sentence the footer quotes. */
const QUOTE_MAX = 120;
const quote = (s: string) => {
  const t = oneLine(s);
  return `"${t.length > QUOTE_MAX ? `${t.slice(0, QUOTE_MAX - 1)}…` : t}"`;
};

/**
 * The pane's footer after an answer, one line per rule saved: the verdict,
 * where it applies and the rule's sentence in quotes, as the rules file holds
 * it ('Allowed in notes-21 only: "Allow the env var STRIPE_SECRET_KEY in
 * notes-21."'), the last one saying that `u` undoes it. Or why nothing was
 * written. Lines are joined with "\n".
 */
export function describeOutcome(o: AnswerOutcome): string {
  if (o.refused.length) return `Not answered: ${o.refused.join(", and ")}.`;
  const lines = o.written.map((w) => {
    const where = w.scope ? ` in ${oneLine(w.scope)} only` : " in every repo";
    return `${w.verdict === "allow" ? "Allowed" : "Denied"}${where}: ${quote(w.say)}`;
  });
  const n = lines.length;
  if (n) lines[n - 1] += ` ${n === 1 ? "u undoes it." : n === 2 ? "u undoes both." : `u undoes all ${n}.`}`;
  for (const f of o.failed) lines.push(`${f.questionId}: ${f.error}`);
  return lines.join("\n") || "Nothing to answer.";
}

export type UndoOutcome = {
  /** Why nothing was retired; empty when the check passed. */
  refused: string[];
  /** The rules retired, in order. */
  retired: string[];
  /** Rules that could not be retired, and why. The others still were. */
  failed: { ruleId: string; error: string }[];
  /** The tickets whose answer was undone: each asks again the next time it tries to land. */
  tickets: string[];
  /** The repos and branches ("shop on main") of undone ticketless answers: the next check there asks again. */
  checks: string[];
};

/**
 * Undo an answer: run `check`, and when it passes, retire every rule the answer
 * wrote with `dropRule`. The questions file is left alone: the gate asks again
 * by itself, because only an open question blocks a new one, so the ticket's
 * next landing parks with a fresh question.
 */
export function undoAnswer(last: AnswerOutcome, opts: { check: AnswerCheck; env?: Env; now?: Date }): UndoOutcome {
  const out: UndoOutcome = { refused: opts.check(), retired: [], failed: [], tickets: [], checks: [] };
  if (out.refused.length) return out;
  const env = opts.env ?? process.env;
  for (const ruleId of last.ruleIds) {
    try {
      dropRule(ruleId, env, opts.now);
      out.retired.push(ruleId);
      const w = last.written.find((x) => x.ruleId === ruleId);
      const list = w?.fromCheck ? out.checks : out.tickets;
      if (w && !list.includes(w.ticket)) list.push(w.ticket);
    } catch (err) {
      out.failed.push({ ruleId, error: (err as Error).message });
    }
  }
  return out;
}

/** One line for the footer after `u`: what was retired and that the ticket will ask again, or why not. */
export function describeUndo(o: UndoOutcome): string {
  if (o.refused.length) return `Not undone: ${o.refused.join(", and ")}.`;
  const parts: string[] = [];
  if (o.retired.length) {
    parts.push(`Undone: retired ${o.retired.length === 1 ? "rule" : "rules"} ${listJoin(o.retired)}.`);
    if (o.tickets.length || !o.checks.length) {
      const who = listJoin(o.tickets.map((t) => `"${oneLine(t)}"`)) || "The ticket";
      parts.push(`${who} will ask again the next time ${o.tickets.length > 1 ? "they try" : "it tries"} to land.`);
    }
    if (o.checks.length) parts.push(`The next check in ${listJoin(o.checks.map(oneLine))} asks again.`);
  }
  for (const f of o.failed) parts.push(`${f.ruleId}: ${f.error}`);
  return parts.join(" ") || "Nothing to undo.";
}
