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

import { answerQuestion, dropRule, type Answer } from "../decisions-cli.js";

type Env = Record<string, string | undefined>;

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
  /** The ticket's title (else its ref), which asks again if the answer is undone. */
  ticket: string;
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
        ticket: q.ticket?.title || q.ticket?.ticketId || q.ticket?.taskId || q.id,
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
const unique = (xs: string[]) => [...new Set(xs)];
/** The longest stretch of the owner's sentence the footer quotes. */
const QUOTE_MAX = 120;
const quote = (s: string) => {
  const t = oneLine(s);
  return `"${t.length > QUOTE_MAX ? `${t.slice(0, QUOTE_MAX - 1)}…` : t}"`;
};

/**
 * One line for the pane's footer: what was written ("Allowed STRIPE_SECRET_KEY
 * in notes-21."), with the owner's sentence in quotes when he typed one, or why
 * nothing was.
 */
export function describeOutcome(o: AnswerOutcome): string {
  if (o.refused.length) return `Not answered: ${o.refused.join(", and ")}.`;
  const verb = o.answer.use ? "Denied" : o.answer.verdict === "allow" ? "Allowed" : "Denied";
  const said = o.answer.say?.trim() ? `: ${quote(o.answer.say)}` : o.answer.use ? `: use ${oneLine(o.answer.use)} instead` : "";
  const parts: string[] = [];
  for (const repo of unique(o.written.map((w) => w.repo))) {
    const names = o.written.filter((w) => w.repo === repo).map((w) => oneLine(w.name));
    parts.push(`${verb} ${listJoin(names)} in ${oneLine(repo)}${said}.`);
  }
  if (o.written.length) parts.push("u undoes it.");
  for (const f of o.failed) parts.push(`${f.questionId}: ${f.error}`);
  return parts.join(" ") || "Nothing to answer.";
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
};

/**
 * Undo an answer: run `check`, and when it passes, retire every rule the answer
 * wrote with `dropRule`. The questions file is left alone: the gate asks again
 * by itself, because only an open question blocks a new one, so the ticket's
 * next landing parks with a fresh question.
 */
export function undoAnswer(last: AnswerOutcome, opts: { check: AnswerCheck; env?: Env; now?: Date }): UndoOutcome {
  const out: UndoOutcome = { refused: opts.check(), retired: [], failed: [], tickets: [] };
  if (out.refused.length) return out;
  const env = opts.env ?? process.env;
  for (const ruleId of last.ruleIds) {
    try {
      dropRule(ruleId, env, opts.now);
      out.retired.push(ruleId);
      const w = last.written.find((x) => x.ruleId === ruleId);
      if (w && !out.tickets.includes(w.ticket)) out.tickets.push(w.ticket);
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
    const who = listJoin(o.tickets.map((t) => `"${oneLine(t)}"`)) || "The ticket";
    parts.push(`${who} will ask again the next time ${o.tickets.length > 1 ? "they try" : "it tries"} to land.`);
  }
  for (const f of o.failed) parts.push(`${f.ruleId}: ${f.error}`);
  return parts.join(" ") || "Nothing to undo.";
}
