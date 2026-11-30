/**
 * Answering decision questions from the pane: what an answer would write, and
 * writing it.
 *
 * The write is `answerQuestion` in decisions-cli.ts, the same function
 * `tandem-mcp decisions answer` calls; nothing here writes a rule any other
 * way. Before writing, `applyAnswer` runs the terminal check it is handed (the
 * pane hands it `answerRefusals`, the check `decisions answer` makes) and
 * writes nothing when that check says no. The check is a required argument:
 * there is no default that skips it and no flag or env var that turns it off.
 *
 * Both functions take a LIST of question ids, so whatever keys ask for an
 * answer (one question, or every question on a ticket) share this write path.
 */
import { answerQuestion, formatRule, openQuestions, ruleForAnswer, type Answer } from "../decisions-cli.js";
import { loadRules, type Rule } from "../decisions.js";

type Env = Record<string, string | undefined>;

/** Why this process may not answer; empty for a human at a terminal. */
export type AnswerCheck = () => string[];

/** The rule one question would become (`rule` absent when it cannot become one), as one line. */
export type AnswerPreview = { questionId: string; rule?: Rule; line: string };

/**
 * The rule each question would become, one line each as `formatRule` prints
 * it, without writing anything. A question that cannot be answered this way
 * (closed already, or outranked by an existing rule) gets a line saying why.
 */
export function previewAnswer(ids: string[], answer: Answer, env: Env = process.env, now: Date = new Date()): AnswerPreview[] {
  let open: ReturnType<typeof openQuestions>;
  let rules: Rule[];
  try {
    open = openQuestions(env);
    rules = loadRules(env).rules;
  } catch (err) {
    return ids.map((questionId) => ({ questionId, line: `${questionId}: ${(err as Error).message}` }));
  }
  const at = now.toISOString().slice(0, 10);
  return ids.map((questionId) => {
    const q = open.find((x) => x.id === questionId);
    if (!q) return { questionId, line: `${questionId}: no longer open` };
    try {
      const rule = ruleForAnswer(q, answer, rules, { by: "owner", at });
      if (!rule) return { questionId, line: `${questionId}: an existing rule outranks any rule an answer can write` };
      rules = [...rules, rule];
      return { questionId, rule, line: formatRule(rule) };
    } catch (err) {
      return { questionId, line: `${questionId}: ${(err as Error).message}` };
    }
  });
}

export type AnswerWritten = { questionId: string; ruleId: string; path: string };

export type AnswerOutcome = {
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
  const out: AnswerOutcome = { refused: opts.check(), written: [], ruleIds: [], closed: [], failed: [] };
  if (out.refused.length) return out;
  const env = opts.env ?? process.env;
  for (const questionId of ids) {
    if (out.closed.includes(questionId)) continue;
    try {
      const done = answerQuestion(questionId, answer, env, { by: opts.by, now: opts.now });
      out.written.push({ questionId: done.question.id, ruleId: done.rule.id, path: done.path });
      out.ruleIds.push(done.rule.id);
      out.closed.push(done.question.id, ...done.alsoClosed);
    } catch (err) {
      out.failed.push({ questionId, error: (err as Error).message });
    }
  }
  return out;
}

/** One line for the pane's footer: what was written, or why not. */
export function describeOutcome(o: AnswerOutcome): string {
  if (o.refused.length) return `Not answered: ${o.refused.join(", and ")}.`;
  const parts: string[] = [];
  if (o.ruleIds.length) parts.push(`Wrote rule ${o.ruleIds.join(", ")}; closed ${o.closed.join(", ")}.`);
  for (const f of o.failed) parts.push(`${f.questionId}: ${f.error}`);
  return parts.join(" ") || "Nothing to answer.";
}
