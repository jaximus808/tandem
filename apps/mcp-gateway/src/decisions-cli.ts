/**
 * `tdmcli decisions`: the owner's side of the decision gate.
 *
 *   tdmcli decisions                              list the open questions, one line each
 *   tdmcli decisions answer <id> allow            let that one thing in, in that repo
 *   tdmcli decisions answer <id> deny             refuse it from now on
 *   tdmcli decisions answer <id> use <text>       refuse it, and tell agents what to use instead
 *   tdmcli decisions answer <id> allow --once     let this one landing through; no rule is saved
 *   tdmcli decisions answer <id> deny --once      refuse this one landing; no rule is saved
 *
 * An answer is written as a RULE in the rules file (decisions.ts), and the
 * landing gate re-evaluates from the rules on the next task_complete. So the
 * answer is asked once, and holds for every ticket. A `--once` answer writes no
 * rule: it is kept on the question with the diff it was asked about, and only
 * that ticket's next landing of that same diff reads it (vcs.ts). A question
 * caught by a line or block pattern takes only a `--once` answer: a rule built
 * from a fragment of one line is not a rule worth keeping.
 *
 * `tdmcli rule` and `tdmcli rules`: the owner writes a rule directly.
 *
 *   tdmcli rule "<sentence>" --deny|--ask|--allow --dep X --import X --host X
 *                   --env X --path G --line RE --block RE --model G --usage wall>30m --example "<a line it must catch>"
 *                   [--in G] [--not-in G]    limit where those patterns look
 *   tdmcli rules                     list the rules, with hit count and last fired
 *   tdmcli rules drop <id>           retire one
 *   tdmcli rules suggest             rules suggested from what the repo has (read only)
 *   tdmcli rules restore <id>        bring a retired one back
 *
 * The patterns are the flags, as typed; nothing guesses them. A rule is saved
 * only when its own patterns catch its example, after a replay over the repo's
 * history shows which past commits it would have stopped.
 *
 * Only a human at a terminal answers or writes. `answer`, `rule` (unless
 * --dry-run, which writes nothing), `rules drop` and `rules restore` refuse when stdin is not a
 * TTY, or when they run inside a Claude Code session, and there is no flag or
 * env var that turns that off: a rule an agent could write is a gate it could
 * switch off. There is no MCP tool for any of them. This is an honesty rail,
 * not a sandbox: a process running as the owner can still edit the files.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";

import {
  decisionsPath,
  loadRules,
  matchRules,
  parseRules,
  pathMatches,
  RulesFileError,
  settleFinding,
  matchModel,
  parseUsageLimit,
  readUsageRuns,
  replayUsage,
  strongestVerdict,
  usageExampleCaught,
  usageLimitText,
  type Change,
  type Detector,
  type Hit,
  type MatchKind,
  type Rule,
  type RuleMatch,
  type RuleScope,
  type UsageLimits,
  type Verdict,
} from "./decisions.js";
import { checkSubject, questionsPath, readFires, readQuestions, writeQuestions, type DecisionQuestion } from "./vcs.js";

type Env = Record<string, string | undefined>;

export class DecisionsUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecisionsUsageError";
  }
}

// ── appending a rule (shared with `tdmcli rule`) ────────────────────────

/** A rule as it is written to the file: no empty scope, a plain-string example when it has no file. */
export function ruleToJson(rule: Rule): Record<string, unknown> {
  const scope = Object.keys(rule.scope).length ? { scope: rule.scope } : {};
  const example = rule.example.file ? { file: rule.example.file, text: rule.example.text } : rule.example.text;
  return {
    id: rule.id,
    say: rule.say,
    verdict: rule.verdict,
    ...scope,
    match: rule.match,
    example,
    ...(rule.provenance ? { provenance: rule.provenance } : {}),
  };
}

/**
 * Append one rule to the owner's rules file and return it as parsed back.
 *
 * The existing file must parse (a malformed one throws RulesFileError and is
 * left exactly as it is), the id must be new, and the whole new file is
 * re-validated with `parseRules` before it replaces the old one. The write is
 * a temp file renamed over the original, so a reader never sees half a file;
 * if the file changed while this ran, nothing is written.
 */
export function appendRule(rule: Rule, env: Env = process.env): { path: string; rule: Rule } {
  const file = decisionsPath(env);
  const before = readRulesText(file);
  let doc: Record<string, unknown> & { rules: unknown[] } = { rules: [] };
  if (before !== undefined) {
    const existing = parseRules(before, file); // throws on a malformed file: never clobber it
    if (existing.some((r) => r.id === rule.id)) {
      throw new RulesFileError(`${file}: a rule with id "${rule.id}" already exists`, file, rule.id);
    }
    doc = JSON.parse(before);
  }
  doc.rules = [...doc.rules, ruleToJson(rule)];
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  const written = parseRules(text, file).at(-1)!; // the whole file, re-validated
  replaceRulesFile(file, before, text);
  return { path: file, rule: written };
}

function readRulesText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new RulesFileError(`${file}: cannot read: ${(err as Error).message}`, file);
  }
}

/** A temp file renamed over the original; nothing is written if the file changed since `before` was read. */
function replaceRulesFile(file: string, before: string | undefined, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, text, { flag: "wx" });
  try {
    if (readRulesText(file) !== before) {
      throw new RulesFileError(`${file}: changed while the rule was being written; nothing was written, run it again`, file);
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

// ── listing ─────────────────────────────────────────────────────────────────

export function openQuestions(env: Env = process.env): DecisionQuestion[] {
  return readQuestions(env).questions.filter((q) => q.status === "open");
}

const repoName = (q: DecisionQuestion) => path.basename(q.repo || "") || q.repo;

/**
 * One line: id, repo, the question, what the repo already has, and what the
 * agent said. A question from `tdmcli check` opens with its repo and branch
 * ("shop on main, uncommitted work: ..."), where a ticket's names the ticket
 * after the repo, so the repo is not said twice.
 */
export function formatQuestion(q: DecisionQuestion): string {
  const named = !q.ticket && q.question.startsWith(`${repoName(q)} `);
  const parts = [named ? `${q.id}  ${q.question}` : `${q.id}  [${repoName(q)}] ${q.question}`];
  if (q.has) parts.push(`Repo already has: ${q.has.length ? q.has.join(", ") : "none"}.`);
  if (q.reason) parts.push(`Agent said: "${q.reason}"`);
  return parts.join("  ");
}

export function listText(env: Env = process.env): string {
  const open = openQuestions(env);
  if (!open.length) return `No open questions. (${questionsPath(env)})\n`;
  return (
    `${open.length} open question${open.length === 1 ? "" : "s"}:\n\n` +
    open.map(formatQuestion).join("\n") +
    `\n\nAnswer one from your terminal: tdmcli decisions answer <id> allow | deny | use <what to use instead>\n` +
    `Once, saving no rule: tdmcli decisions answer <id> allow --once | deny --once\n`
  );
}

// ── answering ───────────────────────────────────────────────────────────────

/**
 * The owner's answer. `say`, when set, is the rule's sentence word for word
 * (the pane's typed answer); unset, the rule gets a generated one. The command
 * line never sets it.
 */
export type Answer = { verdict: "allow" | "deny"; use?: string; say?: string; once?: true };

/** `allow`, `deny`, or `use <text...>`; `allow --once` and `deny --once` save no rule. */
export function parseAnswer(words: string[]): Answer {
  const once = words.includes("--once");
  const [word, ...rest] = words.filter((w) => w !== "--once");
  const verb = (word ?? "").toLowerCase();
  if (once && verb !== "allow" && verb !== "deny") throw new DecisionsUsageError(`--once goes with allow or deny`);
  if (verb === "allow" || verb === "deny") {
    if (rest.length) throw new DecisionsUsageError(`"${verb}" takes nothing after it (did you mean "use ${rest.join(" ")}"?)`);
    return once ? { verdict: verb, once: true } : { verdict: verb };
  }
  if (verb === "use") {
    const use = rest.join(" ").trim();
    if (!use) throw new DecisionsUsageError(`"use" needs what to use instead, e.g. "use the Factory SDK"`);
    return { verdict: "deny", use };
  }
  throw new DecisionsUsageError(`the answer must be allow, deny, or use <text>`);
}

const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What the rule names, in words, for the owner's sentence. */
function thing(q: DecisionQuestion): string {
  const { kind, name } = q.about;
  const words: Record<string, string> = {
    dependency: "the dependency",
    deps: "the dependency",
    imports: "imports of",
    env: "the env var",
    hosts: "the host",
    paths: "changes to",
    lines: "lines matching",
    blocks: "blocks matching",
    models: "the model",
  };
  return words[kind] ? `${words[kind]} ${name}` : name;
}

/** The match patterns that name exactly this one thing. */
function matchFor(q: DecisionQuestion): RuleMatch {
  const { source, kind, name, file } = q.about;
  if (source === "detector") {
    if (kind === "dependency") return { deps: [name], imports: [name] };
    if (kind === "env") return { env: [name] };
    // Datastore: a migration directory or a new `apps/*` unit is the whole
    // directory; an infra kind (docker, vercel, ...) is the file that brought it.
    const dir = name.startsWith("apps/") || name === path.posix.dirname(file);
    return { paths: [dir ? `${name}/**` : file] };
  }
  if (kind === "lines") return { lines: [reEscape(name)] };
  if (kind === "models") return { models: [name] };
  if (kind === "deps" || kind === "imports" || kind === "hosts" || kind === "env" || kind === "paths") {
    return { [kind]: [name] };
  }
  throw new Error(`${q.id}: cannot write a rule for a "${kind}" question; edit the rules file by hand`);
}

/** The line the rule must catch: the line that raised the question, or one built from the name. */
function exampleFor(q: DecisionQuestion, match: RuleMatch): Rule["example"] {
  const { file, text, name } = q.about;
  if (text?.trim()) return { file, text };
  if (match.paths) return { file, text: file };
  if (match.imports) return { file: "example.ts", text: `import "${name}";` };
  return { file, text: name };
}

/** The verdict the rules give the thing a question is about, as the gate would see it. */
function verdictFor(rules: Rule[], q: DecisionQuestion): Verdict | undefined {
  const { source, kind, name, file, line, text } = q.about;
  if (kind === "models") return matchModel(rules, name, q.repo)?.verdict;
  if (source === "detector") {
    return settleFinding(rules, q.repo, { detector: kind as Detector, name, file, reason: "" }).verdict;
  }
  const hits = matchRules(rules, {
    repo: q.repo,
    files: [file],
    added: text !== undefined ? [{ file, line: line ?? 1, text }] : [],
  });
  return strongestVerdict(hits.filter((h) => (kind === "paths" ? h.kind === "paths" : h.kind !== "paths")));
}

/** A rule id from its sentence: lower case words joined by dashes, at most 40 characters. */
export const slug = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "rule";

/**
 * The rule an answer becomes. Scoped to the question's repo; when an owner
 * rule scoped to paths would still outrank that, scoped to the file as well.
 * Returns undefined when no rule this command can write settles the question.
 */
export function ruleForAnswer(
  q: DecisionQuestion,
  answer: Answer,
  rules: Rule[],
  provenance: { by: string; at: string }
): Rule | undefined {
  if (caughtUsage(q)) return undefined;
  const match = matchFor(q);
  // The owner's own words, when he typed some, are what an agent the rule refuses reads.
  const generated = answer.use
    ? `Use ${answer.use} instead of ${thing(q)} in ${repoName(q)}.`
    : answer.verdict === "allow"
      ? `Allow ${thing(q)} in ${repoName(q)}.`
      : `Do not add ${thing(q)} in ${repoName(q)}.`;
  const say = answer.say?.trim() || generated;
  const taken = new Set(rules.map((r) => r.id));
  let id = `${answer.use ? "use" : answer.verdict}-${slug(q.about.name)}`;
  if (taken.has(id)) id = `${id}-${q.id.replace(/^q-/, "")}`;
  const ticket = q.ticket?.ticketId ?? q.ticket?.taskId;
  // A ticketless question (from `tdmcli check`): the branch it was asked on, and what was checked.
  const where = ticket ? { ticket } : q.from ? { branch: q.branch, from: q.from.kind } : {};

  const scopes: RuleScope[] = [{ repos: [q.repo] }, { repos: [q.repo], paths: [q.about.file] }];
  for (const scope of scopes) {
    const rule: Rule = {
      id,
      say,
      verdict: answer.verdict,
      scope,
      match,
      example: exampleFor(q, match),
      provenance: { ...provenance, ...where },
    };
    if (verdictFor([...rules, rule], q) === answer.verdict) return rule;
  }
  return undefined;
}

/** A question a line or block pattern raised: its name is a fragment of one line, so no answer saves a rule from it. */
export const caughtLine = (q: DecisionQuestion) => q.about.source === "rule" && (q.about.kind === "lines" || q.about.kind === "blocks");

/** A question a usage rule raised: its reading is one ticket's, so no answer saves a rule from it. */
export const caughtUsage = (q: DecisionQuestion) => q.about.source === "rule" && q.about.kind === "usage";

function openQuestion(doc: { questions: DecisionQuestion[] }, id: string, env: Env): DecisionQuestion {
  const wanted = id.startsWith("q-") ? id : `q-${id}`;
  const q = doc.questions.find((x) => x.id === wanted);
  if (!q) throw new Error(`no question ${wanted} in ${questionsPath(env)}`);
  if (q.status !== "open") throw new Error(`${q.id} is already ${q.status}`);
  return q;
}

/**
 * Answer one question once: no rule is written. The answer is kept on the
 * question, and the gate reads it for that ticket's next landing of the same
 * diff only (`diff`, set when it was asked): allow lets it through, deny
 * refuses it. Only this question closes. No TTY check here, as `answerQuestion`.
 */
export function answerOnce(
  id: string,
  verdict: "allow" | "deny",
  env: Env = process.env,
  opts: { now?: Date } = {}
): { question: DecisionQuestion; path: string } {
  const doc = readQuestions(env);
  const q = openQuestion(doc, id, env);
  q.status = "answered";
  q.answer = { verdict, once: true, at: (opts.now ?? new Date()).toISOString() };
  writeQuestions(doc, env);
  return { question: q, path: questionsPath(env) };
}

/** Undo a once-answer: the question is open again, as it was before the answer. */
export function reopenQuestion(id: string, env: Env = process.env): DecisionQuestion {
  const doc = readQuestions(env);
  const q = doc.questions.find((x) => x.id === id);
  if (!q) throw new Error(`no question ${id} in ${questionsPath(env)}`);
  if (q.status !== "answered" || !q.answer?.once) throw new Error(`${q.id} has no once-answer to undo`);
  q.status = "open";
  delete q.answer;
  writeQuestions(doc, env);
  return q;
}

/**
 * Turn the owner's answer into a rule, append it to the rules file, and close
 * the question (and any other open question that rule now settles the same
 * way). No TTY check here: `runDecisionsCli` does that before calling this.
 * A once-answer is `answerOnce`; a question a line pattern raised takes only that.
 */
export function answerQuestion(
  id: string,
  answer: Answer,
  env: Env = process.env,
  opts: { by?: string; now?: Date } = {}
): { question: DecisionQuestion; rule: Rule; path: string; alsoClosed: string[] } {
  if (answer.once) throw new Error(`a once-answer saves no rule: answerOnce writes it`);
  const doc = readQuestions(env);
  const q = openQuestion(doc, id, env);
  if (caughtUsage(q)) {
    throw new Error(
      `${q.id} was raised by the usage rule ${q.about.ruleId}; a reading is one ticket's, so no rule is saved from it. ` +
        `Answer it once: tdmcli decisions answer ${q.id} allow --once (or deny --once).`
    );
  }
  if (caughtLine(q)) {
    throw new Error(
      `${q.id} was caught by the ${q.about.kind === "blocks" ? "block" : "line"} pattern of rule ${q.about.ruleId}; a rule built from a fragment of one line is not saved. ` +
        `Answer it once: tdmcli decisions answer ${q.id} allow --once (or deny --once).`
    );
  }

  const { rules } = loadRules(env);
  const now = opts.now ?? new Date();
  const by = opts.by ?? safeUser();
  const rule = ruleForAnswer(q, answer, rules, { by, at: now.toISOString().slice(0, 10) });
  if (!rule) {
    throw new Error(
      `${q.id}: an existing rule outranks any rule this command can write for ${q.about.name}, so the ` +
        `answer would not change the landing. Edit ${decisionsPath(env)} by hand.`
    );
  }
  const written = appendRule(rule, env);

  const after = [...rules, written.rule];
  const record = { verdict: answer.verdict, ruleId: written.rule.id, at: now.toISOString(), ...(answer.use ? { use: answer.use } : {}) };
  const alsoClosed: string[] = [];
  for (const other of doc.questions) {
    if (other.status !== "open") continue;
    if (other !== q) {
      if (other.repo !== q.repo || other.about.kind !== q.about.kind || other.about.name !== q.about.name) continue;
      if (verdictFor(after, other) !== answer.verdict) continue;
      alsoClosed.push(other.id);
    }
    other.status = "answered";
    other.answer = record;
  }
  writeQuestions(doc, env);
  return { question: q, rule: written.rule, path: written.path, alsoClosed };
}

function safeUser(): string {
  try {
    return os.userInfo().username || "owner";
  } catch {
    return "owner";
  }
}

// ── the command ─────────────────────────────────────────────────────────────

/**
 * Why this process may not answer or write a rule. Empty: a human at a
 * terminal. The one terminal check: `decisions answer`, `rule`, `rules drop`,
 * `rules restore`, the pane's answer keys and its retire and restore key all ask it.
 */
export function answerRefusals(): string[] {
  const why: string[] = [];
  if (process.stdin.isTTY !== true) why.push("stdin is not a terminal");
  if (process.env.CLAUDE_CODE_CHILD_SESSION === "1" || process.env.CLAUDECODE === "1") {
    why.push("it is running inside a Claude Code session");
  }
  return why;
}

export function decisionsHelp(): string {
  return (
    `Usage:\n` +
    `  tdmcli decisions                              List open questions, one line each.\n` +
    `  tdmcli decisions answer <id> allow            Allow that one thing in that repo.\n` +
    `  tdmcli decisions answer <id> deny             Refuse it from now on.\n` +
    `  tdmcli decisions answer <id> use <text>       Refuse it, and say what to use instead.\n` +
    `  tdmcli decisions answer <id> allow --once     Let this one landing through; no rule is saved.\n` +
    `  tdmcli decisions answer <id> deny --once      Refuse this one landing; no rule is saved.\n` +
    `\n` +
    `An answer is written as a rule to the rules file (${decisionsPath()}),\n` +
    `so it is asked once. A --once answer holds for that ticket and that diff only;\n` +
    `a question caught by a line pattern takes only a --once answer.\n` +
    `Answering only works from your own terminal.\n`
  );
}

/** `tdmcli decisions ...`. Returns the exit code. */
export async function runDecisionsCli(args: string[], env: Env = process.env): Promise<number> {
  const out = (s: string) => process.stdout.write(s);
  const err = (s: string) => process.stderr.write(s);
  const [sub, ...rest] = args;
  try {
    if (sub === undefined || sub === "list") {
      out(listText(env));
      return 0;
    }
    if (sub === "help" || sub === "--help" || sub === "-h") {
      out(decisionsHelp());
      return 0;
    }
    if (sub !== "answer") throw new DecisionsUsageError(`unknown subcommand "${sub}"`);

    // Before anything else, so an agent gets the same answer however it calls this.
    const refusals = answerRefusals();
    if (refusals.length) {
      err(
        `tandem decisions: refusing to answer: ${refusals.join(", and ")}.\n` +
          `Only the owner answers, by typing this command in their own terminal. An agent must ` +
          `not answer its own question; tell the human it is waiting on them.\n`
      );
      return 1;
    }

    const [id, ...words] = rest;
    if (!id) throw new DecisionsUsageError(`answer needs a question id (run \`tdmcli decisions\` to see them)`);
    const answer = parseAnswer(words);
    if (answer.once) {
      const done = answerOnce(id, answer.verdict, env);
      const q = done.question;
      const what = q.ticket ? `${q.ticket.ticketId ?? q.ticket.taskId.slice(0, 8)}'s next task_complete` : `the next check in ${checkSubject(q.repo, q.branch)}`;
      out(
        `Answered ${q.id} once: ${answer.verdict}. No rule was written.\n` +
          (answer.verdict === "allow"
            ? `${what} passes this question, while its diff is the same.\n`
            : `${what} is refused, while its diff is the same.\n`)
      );
      return 0;
    }
    const done = answerQuestion(id, answer, env);
    out(
      `Wrote rule ${done.rule.id} to ${done.path}:\n${JSON.stringify(ruleToJson(done.rule), null, 2)}\n\n` +
        `Closed ${[done.question.id, ...done.alsoClosed].join(", ")}. ` +
        (done.question.ticket
          ? answer.verdict === "allow"
            ? `The ticket lands on its next task_complete.\n`
            : `The next task_complete is refused with: "${done.rule.say}"\n`
          : answer.verdict === "allow"
            ? `The next check in ${checkSubject(done.question.repo, done.question.branch)} passes.\n`
            : `The next check in ${checkSubject(done.question.repo, done.question.branch)} is refused with: "${done.rule.say}"\n`)
    );
    return 0;
  } catch (e) {
    err(`tandem decisions: ${e instanceof Error ? e.message : String(e)}\n`);
    if (e instanceof DecisionsUsageError) err(decisionsHelp());
    return e instanceof DecisionsUsageError ? 2 : 1;
  }
}

// ── tdmcli rule ─────────────────────────────────────────────────────────

const PATTERN_FLAGS: Record<string, MatchKind> = {
  "--dep": "deps",
  "--import": "imports",
  "--host": "hosts",
  "--env": "env",
  "--path": "paths",
  "--line": "lines",
  "--block": "blocks",
  "--model": "models",
};
/** Scope, not a match: `--in` writes `scope.paths`, `--not-in` writes `scope.except`. */
const SCOPE_FLAGS = { "--in": "paths", "--not-in": "except" } as const;
const VALUE_FLAGS = new Set([
  ...Object.keys(PATTERN_FLAGS),
  "--usage",
  ...Object.keys(SCOPE_FLAGS),
  "--example",
  "--example-file",
  "--id",
  "--repo",
  "--limit",
  "-C",
]);
const VERDICT_FLAGS: Record<string, Verdict> = { "--deny": "deny", "--ask": "ask", "--allow": "allow" };

export const REPLAY_LIMIT = 300;

/** Said instead of a replay for a model rule: it reads who writes, and a diff does not say that. */
export const MODEL_NO_REPLAY =
  "a model rule reads the model an agent states at launch, claim and landing, not a diff, so there is no history to replay it over.";

/** Said in place of a git replay for a usage rule: it is replayed over usage.jsonl instead (`usageReplayText`). */
export const USAGE_NO_REPLAY = "a usage rule reads what a ticket's workers used, not a diff, so it is replayed over usage.jsonl, not the git history";

/** A usage rule's replay: the tickets usage.jsonl records that it would have held. One line, or a few. */
export function usageReplayText(rule: Rule, env: Env = process.env): string {
  const r = replayUsage(rule, readUsageRuns(env));
  if (!r.tickets) return `No replay: usage.jsonl records no ticket yet.`;
  const done = VERDICT_DONE[rule.verdict];
  const of = `${r.tickets} ticket${r.tickets === 1 ? "" : "s"} in usage.jsonl`;
  if (!r.caught.length) return `Replay over the ${of}: none would have been ${done}.`;
  const shown = r.caught.slice(0, SHOW_SHAS).map((t) => `  ${t}`);
  return [`Replay over the ${of}: ${r.caught.length} would have been ${done}${r.caught.length > SHOW_SHAS ? ` (newest ${SHOW_SHAS} shown)` : ""}:`, ...shown].join("\n");
}

/** `--usage wall>30m`, given once per limit, as the rule's `match.usage`. */
function usageLimitsOf(list: string[]): UsageLimits {
  const limits: UsageLimits = {};
  for (const text of list) {
    const l = parseUsageLimit(text);
    if (!l) throw new DecisionsUsageError(`--usage ${text}: give a limit like wall>30m, cpu>20m or memory>4g (wall and CPU in s, m or h; memory in mb or g)`);
    if (limits[l.measure] !== undefined) throw new DecisionsUsageError(`--usage names ${l.measure} more than once`);
    limits[l.measure] = l.limit;
  }
  return limits;
}

export type RuleDraft = {
  rule: Rule;
  /** Check and replay, write nothing. Needs no terminal. */
  dryRun: boolean;
  /** At most this many commits are replayed, newest first. */
  limit: number;
  /** The repo whose history is replayed. */
  dir: string;
};

/** `tdmcli rule ...` as a rule. Patterns are exactly the flags given. */
export async function parseRuleArgs(
  args: string[],
  opts: { cwd?: string; existing?: Rule[]; by?: string; now?: Date } = {}
): Promise<RuleDraft> {
  const words: string[] = [];
  const values = new Map<string, string[]>();
  const verdicts: Verdict[] = [];
  let dryRun = false;
  for (let i = 0; i < args.length; i++) {
    let flag = args[i];
    let value: string | undefined;
    const eq = flag.startsWith("--") ? flag.indexOf("=") : -1;
    if (eq > 0) {
      value = flag.slice(eq + 1);
      flag = flag.slice(0, eq);
    }
    if (flag in VERDICT_FLAGS) verdicts.push(VERDICT_FLAGS[flag]);
    else if (flag === "--dry-run") dryRun = true;
    else if (VALUE_FLAGS.has(flag)) {
      value ??= args[++i];
      if (value === undefined || value.trim() === "") throw new DecisionsUsageError(`${flag} needs a value`);
      values.set(flag, [...(values.get(flag) ?? []), value]);
    } else if (flag.startsWith("-") && flag !== "-") throw new DecisionsUsageError(`unknown flag ${flag}`);
    else words.push(args[i]);
  }
  const one = (flag: string) => {
    const v = values.get(flag);
    if (v && v.length > 1) throw new DecisionsUsageError(`${flag} is given more than once`);
    return v?.[0];
  };

  if (words.length !== 1 || !words[0].trim()) {
    throw new DecisionsUsageError(`give the rule as one quoted sentence, e.g. tdmcli rule "Use the Factory SDK, not the Claude API." --deny ...`);
  }
  const say = words[0].trim();
  if (verdicts.length !== 1) throw new DecisionsUsageError(`give exactly one of --deny, --ask, --allow`);
  const verdict = verdicts[0];

  const match: RuleMatch = {};
  for (const [flag, kind] of Object.entries(PATTERN_FLAGS)) {
    const list = values.get(flag);
    if (list) match[kind] = [...(match[kind] ?? []), ...list.map((s) => s.trim())];
  }
  const usage = values.get("--usage");
  if (usage) match.usage = usageLimitsOf(usage);
  if (!Object.keys(match).length) {
    const scoped = Object.keys(SCOPE_FLAGS).some((flag) => values.has(flag));
    throw new DecisionsUsageError(
      `name what the rule matches: --dep, --import, --host, --env, --path, --line, --block, --model or --usage` +
        (scoped ? `. --in and --not-in only limit where those look; to match a changed file itself, use --path` : "")
    );
  }
  if (verdict === "allow") {
    for (const kind of ["deps", "imports", "hosts", "env"] as const) {
      const wide = match[kind]?.find((p) => p.includes("*"));
      if (wide) throw new DecisionsUsageError(`an allow rule names one thing, so ${kind} cannot be a wildcard (${wide})`);
    }
  }

  let exampleText = one("--example");
  if (!exampleText?.trim()) throw new DecisionsUsageError(`--example "<a line it must catch>" is required`);
  // A block's example is several lines. Typed in a shell on one line, \n stands for each line break.
  if (match.blocks && !exampleText.includes("\n")) exampleText = exampleText.replace(/\\n/g, "\n");
  const exampleFile = one("--example-file");

  const dir = path.resolve(opts.cwd ?? process.cwd(), one("-C") ?? ".");
  const root = await mainRoot(dir);
  const repos = (values.get("--repo") ?? []).map((r) => {
    if (r === "." || r === "here") {
      if (!root) throw new DecisionsUsageError(`--repo ${r}: ${dir} is not in a git repo`);
      return root;
    }
    return r.includes("/") ? path.resolve(dir, r) : r;
  });
  // Allow is for one named thing in one repo: never every repo.
  if (verdict === "allow" && !repos.length) {
    if (!root) throw new DecisionsUsageError(`an allow rule is for one repo: give --repo, or run it inside that repo`);
    repos.push(root);
  }
  // --in and --not-in are globs from the repo's root, as the gate reads `scope.paths` and `scope.except`.
  const scope: RuleScope = repos.length ? { repos } : {};
  for (const [flag, key] of Object.entries(SCOPE_FLAGS)) {
    const globs = (values.get(flag) ?? []).map((g) => g.trim());
    const abs = globs.find((g) => path.isAbsolute(g) || g.startsWith("../"));
    if (abs) throw new DecisionsUsageError(`${flag} ${abs}: give a path glob from the repo's root, e.g. src/pane/**`);
    if (globs.length) scope[key] = globs;
  }

  const limitText = one("--limit");
  const limit = limitText === undefined ? REPLAY_LIMIT : Number(limitText);
  if (!Number.isInteger(limit) || limit < 1) throw new DecisionsUsageError(`--limit must be a whole number of commits`);

  const taken = new Set((opts.existing ?? []).map((r) => r.id));
  let id = one("--id")?.trim() ?? slug(say);
  if (one("--id") !== undefined) {
    if (taken.has(id)) throw new DecisionsUsageError(`a rule with id "${id}" already exists`);
  } else {
    for (let n = 2; taken.has(id); n++) id = `${slug(say)}-${n}`;
  }

  const now = opts.now ?? new Date();
  const draft: Rule = {
    id,
    say,
    verdict,
    scope,
    match,
    example: exampleFile ? { file: exampleFile, text: exampleText } : { text: exampleText },
    provenance: { by: opts.by ?? safeUser(), at: now.toISOString().slice(0, 10) },
  };
  // The same validation the gate applies when it loads the file (bad regexes and all).
  const [rule] = parseRules(JSON.stringify({ rules: [ruleToJson(draft)] }), "the new rule");
  return { rule, dryRun, limit, dir };
}

const EXAMPLE_CODE_FILES = ["example.ts", "example.go"];
const EXAMPLE_MANIFESTS = ["package.json", "go.mod", "requirements.txt", "pyproject.toml", "Cargo.toml", "Gemfile"];

/**
 * Does the rule's own patterns catch its example? The example is tried as an
 * added line in its `file`; with no file, in a code file and then in each
 * manifest (a dependency is only read from a manifest), and for a `paths` rule
 * as a file path. Returns the first hit and the example as it should be saved
 * (with the file it was caught in, when that file matters), or undefined.
 * For a rule with `blocks` patterns the example may hold "\n": each of its lines
 * is an added line, numbered from 1, so together they are one block.
 */
export function catchExample(rule: Rule): { hit: Hit; example: Rule["example"]; change: Change } | undefined {
  const repo = rule.scope.repos?.[0];
  const { file, text } = rule.example;
  // A usage rule's example is a reading, `wall 47m`: caught when it is past one of the rule's limits.
  if (rule.match.usage) {
    const ex = usageExampleCaught(rule);
    if (!ex) return undefined;
    const pattern = usageLimitText(ex.measure, rule.match.usage[ex.measure]!);
    const hit: Hit = { ruleId: rule.id, verdict: rule.verdict, say: rule.say, kind: "usage", pattern, found: text.trim(), file: "" };
    return { hit, example: { text }, change: { repo, files: [], added: [] } };
  }
  // A model rule's example is a model name: caught when one of its globs matches it.
  if (rule.match.models) {
    const c = matchModel([{ ...rule, verdict: "deny" }], text, repo);
    if (!c?.pattern) return undefined;
    const hit: Hit = { ruleId: rule.id, verdict: rule.verdict, say: rule.say, kind: "models", pattern: c.pattern, found: c.model, file: "" };
    return { hit, example: { text }, change: { repo, files: [], added: [] } };
  }
  const tries: { change: Change; example: Rule["example"] }[] = [];
  const added = (f: string): Change["added"] =>
    rule.match.blocks ? text.split("\n").map((t, i) => ({ file: f, line: i + 1, text: t })) : [{ file: f, line: 1, text }];
  if (file) {
    tries.push({ change: { repo, files: [file], added: added(file) }, example: { file, text } });
  } else {
    for (const f of EXAMPLE_CODE_FILES) tries.push({ change: { repo, files: [], added: added(f) }, example: { text } });
    for (const f of EXAMPLE_MANIFESTS) {
      tries.push({ change: { repo, files: [], added: added(f) }, example: { file: f, text } });
    }
    if (rule.match.paths) tries.push({ change: { repo, files: [text], added: [] }, example: { file: text, text } });
  }
  for (const t of tries) {
    const [hit] = matchRules([rule], t.change);
    if (hit) return { hit, ...t };
  }
  return undefined;
}

/**
 * Why a rule limited to paths cannot catch its example whatever its patterns
 * are: the example's file is outside `scope.paths` or inside `scope.except`, or
 * no file is named and the rule looks only in some paths. Undefined otherwise.
 */
export function exampleScopeProblem(rule: Rule): string | undefined {
  const { paths, except } = rule.scope;
  const file = rule.example.file;
  if (!file) {
    return paths
      ? `the rule looks only in ${paths.join(", ")}, so the example line must be in a file there: name one with --example-file`
      : undefined;
  }
  if (paths && !paths.some((g) => pathMatches(g, file))) {
    return `the example's file ${file} is outside the rule's scope (--in ${paths.join(", ")}): give --example-file a file inside it, or change --in`;
  }
  const out = except?.find((g) => pathMatches(g, file));
  return out ? `the example's file ${file} is left out of the rule by --not-in ${out}: give --example-file a file the rule looks at` : undefined;
}

export class RuleNotCaughtError extends Error {
  constructor(readonly rule: Rule) {
    const scope = exampleScopeProblem(rule);
    super(
      scope
        ? `not saved: ${scope}.`
        : `not saved: the example ${JSON.stringify(rule.example.text)} is not caught by the rule's own patterns ` +
            `(${matchSummary(rule)}). Fix the patterns or the example; --example-file says which file the line is in.`
    );
    this.name = "RuleNotCaughtError";
  }
}

/**
 * What the owner should know about a rule limited to paths before saving it.
 * The limit holds wherever a diff is read. At proposal a ticket has no diff,
 * so the paths its text names stand in for its files (decisions.ts,
 * `pathsNamedIn` / `matchText`, TDM-79).
 */
export function scopeNotes(rule: Rule): string[] {
  const { paths, except } = rule.scope;
  if (!paths && !except) return [];
  if (rule.verdict === "allow") {
    return paths
      ? [`--in holds where a diff is read (landing, tdmcli check). At proposal this allow rule is read only in a ticket whose named paths are all inside it.`]
      : [];
  }
  const readInText = (["deps", "imports", "hosts", "env", "lines"] as const).some((kind) => rule.match[kind]?.length);
  return readInText
    ? [`--in and --not-in hold where a diff is read (landing, tdmcli check). At proposal they are read against the paths a ticket names; a ticket that names no path is not held by a rule limited with --in.`]
    : [];
}

/**
 * Save a rule, only if its own patterns catch its example. Nothing is written
 * otherwise. No TTY check here: `runRuleCli` does that before calling this.
 */
export function saveRule(rule: Rule, env: Env = process.env): { path: string; rule: Rule } {
  const caught = catchExample(rule);
  if (!caught) throw new RuleNotCaughtError(rule);
  return appendRule({ ...rule, example: caught.example }, env);
}

// ── replay ──

export type ReplayHit = { sha: string; date: string; subject: string; hit: Hit };
export type Replay = {
  /** The repo's main checkout. */
  repo: string;
  /** Commits read (newest first, merges skipped), at most the limit. */
  scanned: number;
  /** Non-merge commits on HEAD in all. */
  total: number;
  /** The commits the rule would have hit, newest first. */
  matched: ReplayHit[];
  /** The rule is scoped to other repos; it was replayed here as if in scope. */
  outOfScope: boolean;
};

function gitIn(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, encoding: "utf8", maxBuffer: 1024 * 1024 * 1024 }, (err, stdout, stderr) => {
      const c = (err as { code?: unknown } | null)?.code;
      resolve({ code: !err ? 0 : typeof c === "number" ? c : 127, stdout, stderr: stderr || (err ? String(err) : "") });
    });
  });
}

/** The main checkout of the repo `dir` is in (not a linked worktree), or undefined outside a repo. */
export async function mainRoot(dir: string): Promise<string | undefined> {
  if (!fs.existsSync(dir)) return undefined;
  const common = await gitIn(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (common.code === 0 && path.basename(common.stdout.trim()) === ".git") return path.dirname(common.stdout.trim());
  const top = await gitIn(dir, ["rev-parse", "--show-toplevel"]);
  return top.code === 0 ? top.stdout.trim() : undefined;
}

/**
 * Replay one rule over the newest `limit` non-merge commits of the repo at
 * `dir`, each commit against its parent, as the landing gate would see it.
 * One `git log` read, so it stays fast. Only this rule is matched: the point is
 * what it alone would have stopped.
 */
export async function replayRule(rule: Rule, dir: string, opts: { limit?: number } = {}): Promise<Replay> {
  const limit = opts.limit ?? REPLAY_LIMIT;
  const repo = await mainRoot(dir);
  if (!repo) throw new Error(`${dir} is not in a git repo, so there is no history to replay`);
  const counted = await gitIn(dir, ["rev-list", "--count", "--no-merges", "HEAD"]);
  if (counted.code !== 0) return { repo, scanned: 0, total: 0, matched: [], outOfScope: false };

  const inScope = !rule.scope.repos || rule.scope.repos.some((r) => r === repo || globName(r, path.basename(repo)));
  const asRule: Rule = inScope ? rule : { ...rule, scope: { ...rule.scope, repos: undefined } };

  const log = await gitIn(dir, [
    "-c", "core.quotePath=false",
    "log", "--no-merges", `-n${limit}`, "-M", "--unified=0", "--no-color", "--no-ext-diff", "--no-textconv",
    "--src-prefix=a/", "--dst-prefix=b/", "--raw", "-p", "--format=%x00%h%x09%cs%x09%s", "HEAD",
  ]);
  if (log.code !== 0) throw new Error(`git log failed: ${log.stderr.trim()}`);

  const matched: ReplayHit[] = [];
  let scanned = 0;
  for (const chunk of log.stdout.split("\0").slice(1)) {
    scanned++;
    const lines = chunk.split("\n");
    const [sha, date, ...subject] = lines[0].split("\t");
    const files: string[] = [];
    const added: Change["added"] = [];
    let file: string | null = null;
    let inHunk = false;
    let inPatch = false;
    let next = 0;
    for (const raw of lines.slice(1)) {
      if (raw.startsWith("diff --git ")) {
        inPatch = true;
        file = null;
        inHunk = false;
      } else if (!inPatch) {
        if (raw.startsWith(":")) files.push(...raw.split("\t").slice(1));
      } else if (!inHunk && raw.startsWith("+++ ")) {
        file = raw.startsWith("+++ b/") ? raw.slice(6).replace(/\t$/, "") : null;
      } else if (raw.startsWith("@@")) {
        const m = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
        inHunk = true;
        next = m ? Number(m[1]) : 0;
      } else if (inHunk && file !== null) {
        if (raw.startsWith("+")) added.push({ file, line: next++, text: raw.slice(1) });
        else if (raw.startsWith(" ")) next++;
      }
    }
    const [hit] = matchRules([asRule], { repo, files, added });
    if (hit) matched.push({ sha, date, subject: subject.join("\t"), hit });
  }
  return { repo, scanned, total: Number(counted.stdout.trim()) || scanned, matched, outOfScope: !inScope };
}

const globName = (pattern: string, name: string) =>
  new RegExp(`^${pattern.split("*").map((s) => s.replace(/[.+^${}()|[\]\\?]/g, "\\$&")).join(".*")}$`).test(name);

const VERDICT_DONE: Record<Verdict, string> = { deny: "refused", ask: "parked with a question", allow: "let through by it" };
const SHOW_SHAS = 5;

export function formatReplay(rule: Rule, r: Replay): string {
  const name = path.basename(r.repo);
  const window = r.scanned < r.total ? `the last ${r.scanned} of ${r.total} commits` : `all ${r.scanned} commits`;
  const lines: string[] = [];
  if (r.outOfScope) lines.push(`(The rule is scoped to ${rule.scope.repos!.join(", ")}; replayed in ${name} as if it were in scope.)`);
  const where = pathScope(rule).map((s) => `, ${s}`).join("");
  if (!r.matched.length) {
    lines.push(`Replay over ${window} of ${name}${where}: none would have been ${VERDICT_DONE[rule.verdict]}.`);
  } else {
    lines.push(
      `Replay over ${window} of ${name}${where}: ${r.matched.length} would have been ${VERDICT_DONE[rule.verdict]}` +
        (r.matched.length > SHOW_SHAS ? ` (newest ${SHOW_SHAS} shown):` : ":")
    );
    for (const m of r.matched.slice(0, SHOW_SHAS)) {
      const at = m.hit.line ? `${m.hit.file}:${m.hit.line}` : m.hit.file;
      lines.push(`  ${m.sha} ${m.date} ${m.subject.slice(0, 60)}  (${m.hit.kind} ${m.hit.found} at ${at})`);
    }
  }
  return `${lines.join("\n")}\n`;
}

// ── showing rules ──

function matchSummary(rule: Rule): string {
  return Object.entries(rule.match)
    .map(([kind, list]) =>
      kind === "usage"
        ? `usage ${Object.entries(list as UsageLimits).map(([m, n]) => usageLimitText(m as keyof UsageLimits, n as number)).join(", ")}`
        : `${kind} ${((list as string[] | undefined) ?? []).join(", ")}`
    )
    .join("; ");
}

/** The paths a rule is limited to, in words: `only in <globs>`, `not in <globs>`. Empty for a rule with no path scope. */
function pathScope(rule: Rule): string[] {
  return [
    ...(rule.scope.paths ? [`only in ${rule.scope.paths.join(", ")}`] : []),
    ...(rule.scope.except ? [`not in ${rule.scope.except.join(", ")}`] : []),
  ];
}

/** The rule on one line: id, verdict, the sentence, where, what it matches, its example. */
export function formatRule(rule: Rule): string {
  const where = [rule.scope.repos ? `in ${rule.scope.repos.join(", ")}` : "in every repo", ...pathScope(rule)].join(", ");
  // A block's example keeps to one line here: its line breaks are written \n.
  const text = rule.example.text.includes("\n") ? JSON.stringify(rule.example.text) : rule.example.text;
  const ex = rule.example.file ? `${rule.example.file}: ${text}` : text;
  return `${rule.id}  ${rule.verdict}  "${rule.say}"  ${where}  match: ${matchSummary(rule)}  example: ${ex}`;
}

/**
 * `tdmcli rules`: each rule with how often landings hit it and when one
 * last did; then, only when there are some, the retired ones, so `rules
 * restore <id>` has ids to take.
 */
export function rulesText(env: Env = process.env): string {
  const { path: file, rules } = loadRules(env);
  const retired = retiredRules(env);
  let text: string;
  if (!rules.length) text = `No rules. (${file})\n`;
  else {
    const fires = readFires(env);
    const rows = rules.map((r) => {
      const mine = fires.filter((f) => f.ruleId === r.id);
      const last = mine.map((f) => f.at).sort().at(-1);
      const hits = `${mine.length} hit${mine.length === 1 ? "" : "s"}`;
      return `${r.id}  ${r.verdict}  ${hits}, ${last ? `last fired ${last.slice(0, 10)}` : "never fired"}  "${r.say}"`;
    });
    text = `${rules.length} rule${rules.length === 1 ? "" : "s"} in ${file}:\n\n${rows.join("\n")}\n`;
  }
  if (!retired.length) return text;
  const rows = retired.map((r) => {
    const verdict = r.rule?.verdict ?? "?";
    const say = r.rule ? `"${r.rule.say}"` : "(not a valid rule; it cannot be restored as it is)";
    return `${r.id}  ${verdict}  retired ${r.retiredAt ?? "(no date)"}  ${say}`;
  });
  return `${text}\nRetired, not read by the gate (tdmcli rules restore <id> brings one back):\n\n${rows.join("\n")}\n`;
}

/**
 * Retire a rule: it leaves `rules` (so the gate stops reading it) and is kept
 * under `retired` with the date, so the file still says what was once decided.
 */
export function dropRule(id: string, env: Env = process.env, now: Date = new Date()): { path: string; rule: Rule } {
  const file = decisionsPath(env);
  const before = readRulesText(file);
  if (before === undefined) throw new Error(`no rules file at ${file}`);
  const rule = parseRules(before, file).find((r) => r.id === id);
  if (!rule) throw new Error(`no rule "${id}" in ${file} (run \`tdmcli rules\` to see them)`);
  const doc = JSON.parse(before) as Record<string, unknown> & { rules: Record<string, unknown>[] };
  const i = doc.rules.findIndex((r) => typeof r?.id === "string" && r.id.trim() === id);
  const [entry] = doc.rules.splice(i, 1);
  const retired = Array.isArray(doc.retired) ? doc.retired : [];
  doc.retired = [...retired, { ...entry, retiredAt: now.toISOString().slice(0, 10) }];
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  parseRules(text, file); // the whole file, re-validated
  replaceRulesFile(file, before, text);
  return { path: file, rule };
}

/** The verdict a switch turns a rule's into (`f` in the pane): ask and deny trade places. An allow rule has none. */
export function switchedVerdict(v: Verdict): "ask" | "deny" | undefined {
  return v === "ask" ? "deny" : v === "deny" ? "ask" : undefined;
}

/**
 * What a switch between ask and deny did: the rule's id, its verdict before
 * and after, its sentence; or the reason nothing was written.
 */
export type VerdictSwitch = { id: string; done: boolean; from?: Verdict; to?: Verdict; say?: string; refused?: string };

/**
 * Switch a rule in force between ask and deny (`f` in the pane): its entry
 * keeps its place in `rules` and every other field, provenance included, and
 * only `verdict` changes, so the same switch again puts the file back. The
 * same checked write as `dropRule`: a malformed file throws and is left as it
 * is, the new file is re-validated, and the write is atomic. Refuses an allow
 * rule. No TTY check here: the pane runs the terminal check before it calls this.
 */
export function switchRuleVerdict(id: string, env: Env = process.env): { path: string; rule: Rule; from: Verdict } {
  const file = decisionsPath(env);
  const before = readRulesText(file);
  if (before === undefined) throw new Error(`no rules file at ${file}`);
  const rule = parseRules(before, file).find((r) => r.id === id);
  if (!rule) throw new Error(`no rule "${id}" in force in ${file}`);
  const to = switchedVerdict(rule.verdict);
  if (!to) throw new Error(`"${id}" is an allow rule, and only ask and deny switch`);
  const doc = JSON.parse(before) as Record<string, unknown> & { rules: Record<string, unknown>[] };
  const i = doc.rules.findIndex((r) => typeof r?.id === "string" && r.id.trim() === id);
  doc.rules[i] = { ...doc.rules[i], verdict: to };
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  const written = parseRules(text, file).find((r) => r.id === id)!; // the whole file, re-validated
  replaceRulesFile(file, before, text);
  return { path: file, rule: written, from: rule.verdict };
}

/** Two JSON texts that hold the same document, whitespace aside. False when either does not parse. */
function sameJson(a: string, b: string): boolean {
  try {
    return JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b));
  } catch {
    return false;
  }
}

/**
 * Take back a rule just saved (`u` in the pane after a proposal was saved): its
 * entry leaves `rules` and nothing goes under `retired`. `was` is the file's
 * text before and after that save (undefined: no file). While the file is
 * still exactly the text after, and taking the rule out leaves the document
 * the text before held, the text before is written back byte for byte (no file
 * before: the file is removed). Otherwise only the rule's entry is taken out,
 * and every other change since stays. The same checked write as `dropRule`: a
 * malformed file throws and is left as it is, the new file is re-validated,
 * and the write is atomic.
 */
export function takeBackRule(id: string, env: Env = process.env, was?: { before?: string; after?: string }): { path: string; rule: Rule } {
  const file = decisionsPath(env);
  const current = readRulesText(file);
  if (current === undefined) throw new Error(`no rules file at ${file}`);
  const rule = parseRules(current, file).find((r) => r.id === id);
  if (!rule) throw new Error(`no rule "${id}" in force in ${file}`);
  const doc = JSON.parse(current) as Record<string, unknown> & { rules: Record<string, unknown>[] };
  doc.rules.splice(
    doc.rules.findIndex((r) => typeof r?.id === "string" && r.id.trim() === id),
    1
  );
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  parseRules(text, file); // the whole file, re-validated
  if (was && current === was.after) {
    if (was.before === undefined && sameJson(text, `{"rules":[]}`)) {
      if (readRulesText(file) !== current) throw new RulesFileError(`${file}: changed while the rule was being taken back; nothing was written, run it again`, file);
      fs.rmSync(file, { force: true });
      return { path: file, rule };
    }
    if (was.before !== undefined && sameJson(was.before, text)) {
      replaceRulesFile(file, current, was.before);
      return { path: file, rule };
    }
  }
  replaceRulesFile(file, current, text);
  return { path: file, rule };
}

/** One entry of the rules file's `retired` list: the rule as it was, when it parses as one, and the day it was retired. */
export type RetiredRule = {
  id: string;
  /** The day `dropRule` wrote: "2026-11-29". */
  retiredAt?: string;
  /** The rule, parsed as the gate would parse it; absent when the entry is not a valid rule any more. */
  rule?: Rule;
  /** Its place in the `retired` list, from 0. */
  index: number;
};

const isEntry = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const entryId = (e: unknown) => (isEntry(e) && typeof e.id === "string" && e.id.trim() ? e.id.trim() : undefined);

/** A retired entry without its `retiredAt`: exactly the rule `dropRule` moved out of `rules`. */
function unretired(entry: Record<string, unknown>): Record<string, unknown> {
  const { retiredAt: _retiredAt, ...rule } = entry;
  return rule;
}

/**
 * The rules file's `retired` list, in file order. Reads only: a file that does
 * not parse throws as `loadRules` does, and an entry with no id is skipped.
 */
export function retiredRules(env: Env = process.env): RetiredRule[] {
  const file = decisionsPath(env);
  const before = readRulesText(file);
  if (before === undefined) return [];
  parseRules(before, file); // a malformed file throws: the same answer `loadRules` gives
  const list = (JSON.parse(before) as { retired?: unknown }).retired;
  if (!Array.isArray(list)) return [];
  const out: RetiredRule[] = [];
  list.forEach((entry, index) => {
    const id = entryId(entry);
    if (!id || !isEntry(entry)) return;
    let rule: Rule | undefined;
    try {
      rule = parseRules(JSON.stringify({ rules: [unretired(entry)] }), file)[0];
    } catch {
      rule = undefined;
    }
    const at = typeof entry.retiredAt === "string" && entry.retiredAt.trim() ? entry.retiredAt.trim() : undefined;
    out.push({ id, ...(at ? { retiredAt: at } : {}), ...(rule ? { rule } : {}), index });
  });
  return out;
}

/**
 * Bring a retired rule back: the newest `retired` entry with this id moves to
 * the end of `rules`, without its `retiredAt`, so the gate reads it again from
 * the next landing. The same checked write as `appendRule` and `dropRule`: a
 * malformed file throws and is left as it is, the new file is re-validated
 * with `parseRules`, and the write is atomic. Refuses when an active rule
 * already has that id (two rules cannot share one), and when the retired entry
 * is no longer a valid rule; either way the file is not touched.
 */
export function restoreRule(id: string, env: Env = process.env): { path: string; rule: Rule } {
  const file = decisionsPath(env);
  const before = readRulesText(file);
  if (before === undefined) throw new Error(`no rules file at ${file}`);
  const active = parseRules(before, file); // throws on a malformed file: never clobber it
  const doc = JSON.parse(before) as Record<string, unknown> & { rules: unknown[] };
  const retired = Array.isArray(doc.retired) ? [...doc.retired] : [];
  let i = -1;
  for (let j = retired.length - 1; j >= 0 && i < 0; j--) if (entryId(retired[j]) === id) i = j;
  if (i < 0) throw new Error(`no retired rule "${id}" in ${file} (run \`tdmcli rules\` to see them)`);
  if (active.some((r) => r.id === id)) {
    throw new RulesFileError(`${file}: an active rule already has the id "${id}"; retire that one first, or edit the file by hand`, file, id);
  }
  const [entry] = retired.splice(i, 1) as Record<string, unknown>[];
  doc.rules = [...doc.rules, unretired(entry)];
  if (retired.length) doc.retired = retired;
  else delete doc.retired;
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  const rule = parseRules(text, file).at(-1)!; // the whole file, re-validated
  replaceRulesFile(file, before, text);
  return { path: file, rule };
}

// ── the commands ──

function refuseWrite(what: string, dryRunHint: boolean): number | undefined {
  const refusals = answerRefusals();
  if (!refusals.length) return undefined;
  process.stderr.write(
    `tandem ${what}: refusing to write: ${refusals.join(", and ")}.\n` +
      `Only the owner changes the rules, by typing this command in their own terminal. An agent ` +
      (what === "rule"
        ? `does not write a rule and does not ask the owner to type this command: it calls the MCP tool ` +
          `\`rule_propose\`, and the proposal waits for the owner under Waiting in the pane.\n`
        : `must not write or drop a rule; tell the human what rule you think is needed.\n`) +
      (dryRunHint ? `\`--dry-run\` checks the example and replays history without writing, from anywhere.\n` : "")
  );
  return 1;
}

async function confirm(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

export function ruleHelp(): string {
  return (
    `Usage:\n` +
    `  tdmcli rule "<your sentence>" --deny|--ask|--allow <patterns> --example "<a line it must catch>"\n` +
    `\n` +
    `Patterns (each may repeat; * is a wildcard in names). One match is enough:\n` +
    `  --dep <name>      a dependency added to a manifest (package.json, go.mod, ...)\n` +
    `  --import <name>   an import of that module or a subpath of it\n` +
    `  --host <host>     a host name in an added line (*.x.com covers subdomains)\n` +
    `  --env <NAME>      an env var name in an added line\n` +
    `  --path <glob>     a changed file. A match of its own: it does not limit the other patterns.\n` +
    `  --line <regex>    an added line\n` +
    `  --block <regex>   a block: a run of added lines in one file, joined with a line break.\n` +
    `                    A dot stops at a line end; [\\s\\S] crosses one. --example is the lines,\n` +
    `                    with \\n between them when typed on one line\n` +
    `  --model <glob>    the model an agent states (launch, claim, landing); --example is a model name\n` +
    `  --usage <limit>   what a ticket's workers used, read at landing: wall>30m, cpu>20m, memory>4g;\n` +
    `                    --example is a reading past it, like "wall 47m"\n` +
    `\n` +
    `Scope (each may repeat). It limits where every pattern above looks:\n` +
    `  --in <glob>            only in files under this glob, from the repo's root (src/pane/**, or src/pane/ for the folder)\n` +
    `  --not-in <glob>        never in files under this glob, also inside --in\n` +
    `  --repo <name|path|.>   only in that repo. An allow rule defaults to this repo.\n` +
    `\n` +
    `Options:\n` +
    `  --example-file <file>  the file the example line is in (default: tried as code, then as each manifest).\n` +
    `                         With --in, name it: the file must be inside --in and outside --not-in.\n` +
    `  --id <id>              the rule's id (default: from the sentence)\n` +
    `  --limit <n>            replay at most n commits (default ${REPLAY_LIMIT})\n` +
    `  -C <dir>               replay the history of the repo at <dir> (default: here)\n` +
    `  --dry-run              check and replay, write nothing (works without a terminal)\n` +
    `\n` +
    `  tdmcli rules                  List the rules with hit count and last fired.\n` +
    `  tdmcli rules drop <id>        Retire a rule.\n` +
    `  tdmcli rules suggest [-C dir]      Rules suggested from what the repo already has. Saves nothing.\n` +
    `  tdmcli rules restore <id> Bring a retired rule back.\n` +
    `  tdmcli rules proposed         List the rules agents proposed. None is in force.\n` +
    `  tdmcli rules take <id>        Save a proposed rule. Asks no y.\n` +
    `  tdmcli rules pass <id>        Dismiss a proposed rule. Asks no y.\n` +
    `\n` +
    `A rule is saved to ${decisionsPath()} only when its patterns catch the example.\n` +
    `tdmcli rule, rules drop and rules restore ask for a y first. Writing, dropping,\n` +
    `restoring, taking and passing only work from your own terminal.\n` +
    `\n` +
    `In the pane (tdm) a proposed rule is a row under Waiting: a saves it, x dismisses it,\n` +
    `f switches an ask or deny one to the other, and u puts the last save or dismiss back.\n` +
    `None of these asks for a y.\n`
  );
}

/** `tdmcli rule ...`. Returns the exit code. */
export async function runRuleCli(args: string[], env: Env = process.env): Promise<number> {
  const out = (s: string) => process.stdout.write(s);
  const err = (s: string) => process.stderr.write(s);
  try {
    if (!args.length || args.includes("--help") || args.includes("-h") || args[0] === "help") {
      out(ruleHelp());
      return 0;
    }
    // Before anything else, so an agent gets the same answer however it calls this.
    if (!args.includes("--dry-run")) {
      const refused = refuseWrite("rule", true);
      if (refused !== undefined) return refused;
    }
    const { rules } = loadRules(env);
    const draft = await parseRuleArgs(args, { existing: rules });
    const { rule } = draft;
    out(`Rule: ${formatRule(rule)}\n`);

    const caught = catchExample(rule);
    if (!caught) {
      err(`tandem rule: ${new RuleNotCaughtError(rule).message}\n`);
      return 1;
    }
    const at = caught.example.file ? ` in ${caught.example.file}` : "";
    out(`Example caught${at}: ${caught.hit.kind} ${caught.hit.found}${caught.hit.found.endsWith("…") ? "" : "."}\n`);
    const winners = [...new Set(matchRules([...rules, rule], caught.change).map((h) => h.ruleId))];
    if (!rule.match.models && !rule.match.usage && !winners.includes(rule.id)) {
      out(`Note: at the example, existing rule ${winners.join(", ")} outranks this one, so the gate would apply that instead.\n`);
    } else {
      // A rule limited to paths wins over a wider one at the same place, whatever the verdicts.
      const beaten = [...new Set(matchRules(rules, caught.change).map((h) => h.ruleId))].filter((id) => !winners.includes(id));
      if (beaten.length) {
        out(`Note: at the example, this rule outranks existing rule ${beaten.join(", ")}, so the gate would apply this one instead.\n`);
      }
    }
    for (const note of scopeNotes(rule)) out(`Note: ${note}\n`);

    try {
      out(
        rule.match.models
          ? `No replay: ${MODEL_NO_REPLAY}\n`
          : rule.match.usage
            ? `${usageReplayText(rule, env)}\n`
            : formatReplay(rule, await replayRule(rule, draft.dir, { limit: draft.limit }))
      );
    } catch (e) {
      out(`No replay: ${e instanceof Error ? e.message : String(e)}\n`);
    }

    if (draft.dryRun) {
      out(`Dry run: nothing written.\n`);
      return 0;
    }
    if (!(await confirm(`Save this rule to ${decisionsPath(env)}? [y/N] `))) {
      out(`Not saved.\n`);
      return 1;
    }
    const saved = saveRule(rule, env);
    out(
      `Saved rule ${saved.rule.id} to ${saved.path}.\n` +
        (rule.match.models
          ? `A launch, claim or landing by a model it matches is ${rule.verdict === "deny" ? `refused with: "${rule.say}"` : rule.verdict === "ask" ? "parked with a question for you" : "let in"}.\n`
          : rule.match.usage
          ? `A landing whose ticket's workers used more than it allows is ${rule.verdict === "deny" ? `refused with: "${rule.say}"` : rule.verdict === "ask" ? "parked with a question for you" : "let through"}.\n`
          : rule.verdict === "deny"
          ? `A landing that matches it is refused with: "${rule.say}"\n`
          : rule.verdict === "ask"
            ? `A landing that matches it parks with a question for you.\n`
            : `It lets that one thing in, in ${[rule.scope.repos!.join(", "), ...pathScope(rule)].join(", ")}.\n`)
    );
    return 0;
  } catch (e) {
    err(`tandem rule: ${e instanceof Error ? e.message : String(e)}\n`);
    if (e instanceof DecisionsUsageError) err(ruleHelp());
    return e instanceof DecisionsUsageError ? 2 : 1;
  }
}

/** `tdmcli rules [drop <id>]`. Returns the exit code. */
export async function runRulesCli(args: string[], env: Env = process.env): Promise<number> {
  const [sub, ...rest] = args;
  try {
    if (sub === undefined || sub === "list") {
      process.stdout.write(rulesText(env));
      return 0;
    }
    if (sub === "help" || sub === "--help" || sub === "-h") {
      process.stdout.write(ruleHelp());
      return 0;
    }
    if (sub === "suggest") {
      // Reads only: needs no terminal and writes nothing. -C picks the repo.
      const at = rest[0] === "-C" ? rest[1] : rest.length ? undefined : ".";
      if (!at || rest.length > 2) throw new DecisionsUsageError(`suggest takes no arguments but -C <dir>`);
      const root = await mainRoot(path.resolve(at));
      if (!root) throw new Error(`${path.resolve(at)} is not in a git repo, so there is nothing to suggest from`);
      const { suggestText } = await import("./suggest.js");
      process.stdout.write(suggestText(root, env));
      return 0;
    }
    if (sub === "proposed" || sub === "take" || sub === "pass") {
      // Rules an agent proposed (proposals.ts). Listing reads only; taking or passing one is the owner's, at a terminal.
      const refusedHere = sub === "proposed" ? undefined : refuseWrite(`rules ${sub}`, false);
      if (refusedHere !== undefined) return refusedHere;
      const { runProposedCli } = await import("./proposals.js");
      return await runProposedCli(sub, rest, env, {});
    }
    if (sub !== "drop" && sub !== "restore") throw new DecisionsUsageError(`unknown subcommand "${sub}"`);
    const refused = refuseWrite(`rules ${sub}`, false);
    if (refused !== undefined) return refused;
    const [id, ...extra] = rest;
    if (!id || extra.length) throw new DecisionsUsageError(`${sub} takes one rule id (run \`tdmcli rules\` to see them)`);
    if (sub === "restore") {
      const entry = retiredRules(env).filter((r) => r.id === id).at(-1);
      if (!entry) throw new Error(`no retired rule "${id}" in ${decisionsPath(env)} (run \`tdmcli rules\` to see them)`);
      if (!entry.rule) throw new Error(`retired rule "${id}" is not a valid rule any more; edit ${decisionsPath(env)} by hand`);
      if (loadRules(env).rules.some((r) => r.id === id)) {
        throw new Error(`an active rule already has the id "${id}"; retire that one first, or edit ${decisionsPath(env)} by hand`);
      }
      process.stdout.write(`Retired rule: ${formatRule(entry.rule)}\n`);
      if (!(await confirm(`Bring this rule back? The gate applies it again from the next landing. [y/N] `))) {
        process.stdout.write(`Not changed.\n`);
        return 1;
      }
      const restored = restoreRule(id, env);
      process.stdout.write(`Restored rule ${restored.rule.id} in ${restored.path}.\n`);
      return 0;
    }
    const rule = loadRules(env).rules.find((r) => r.id === id);
    if (!rule) throw new Error(`no rule "${id}" in ${decisionsPath(env)} (run \`tdmcli rules\` to see them)`);
    process.stdout.write(`Rule: ${formatRule(rule)}\n`);
    if (!(await confirm(`Retire this rule? The gate stops applying it. [y/N] `))) {
      process.stdout.write(`Not changed.\n`);
      return 1;
    }
    const dropped = dropRule(id, env);
    process.stdout.write(`Retired rule ${dropped.rule.id} in ${dropped.path}.\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`tandem rules: ${e instanceof Error ? e.message : String(e)}\n`);
    if (e instanceof DecisionsUsageError) process.stderr.write(ruleHelp());
    return e instanceof DecisionsUsageError ? 2 : 1;
  }
}
