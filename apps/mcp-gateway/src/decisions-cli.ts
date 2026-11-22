/**
 * `tandem-mcp decisions`: the owner's side of the decision gate.
 *
 *   tandem-mcp decisions                          list the open questions, one line each
 *   tandem-mcp decisions answer <id> allow        let that one thing in, in that repo
 *   tandem-mcp decisions answer <id> deny         refuse it from now on
 *   tandem-mcp decisions answer <id> use <text>   refuse it, and tell agents what to use instead
 *
 * An answer is written as a RULE in the rules file (decisions.ts), because the
 * landing gate never reads answers: it re-evaluates from the rules alone on the
 * next task_complete. So the answer is asked once, and holds for every ticket.
 *
 * Only a human at a terminal answers. `answer` refuses when stdin is not a TTY,
 * or when it runs inside a Claude Code session, and there is no flag or env var
 * that turns that off. There is no MCP tool for answering. This is an honesty
 * rail, not a sandbox: a process running as the owner can still edit the files.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  decisionsPath,
  loadRules,
  matchRules,
  parseRules,
  RulesFileError,
  settleFinding,
  strongestVerdict,
  type Detector,
  type Rule,
  type RuleMatch,
  type RuleScope,
  type Verdict,
} from "./decisions.js";
import { questionsPath, readQuestions, writeQuestions, type DecisionQuestion } from "./vcs.js";

type Env = Record<string, string | undefined>;

export class DecisionsUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecisionsUsageError";
  }
}

// ── appending a rule (shared with `tandem-mcp rule`) ────────────────────────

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
  const read = (): string | undefined => {
    try {
      return fs.readFileSync(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new RulesFileError(`${file}: cannot read: ${(err as Error).message}`, file);
    }
  };
  const before = read();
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

  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, text, { flag: "wx" });
  try {
    if (read() !== before) {
      throw new RulesFileError(`${file}: changed while the rule was being written; nothing was written, run it again`, file);
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return { path: file, rule: written };
}

// ── listing ─────────────────────────────────────────────────────────────────

export function openQuestions(env: Env = process.env): DecisionQuestion[] {
  return readQuestions(env).questions.filter((q) => q.status === "open");
}

const repoName = (q: DecisionQuestion) => path.basename(q.repo || "") || q.repo;

/** One line: id, repo, the question, what the repo already has, and what the agent said. */
export function formatQuestion(q: DecisionQuestion): string {
  const parts = [`${q.id}  [${repoName(q)}] ${q.question}`];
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
    `\n\nAnswer one from your terminal: tandem-mcp decisions answer <id> allow | deny | use <what to use instead>\n`
  );
}

// ── answering ───────────────────────────────────────────────────────────────

export type Answer = { verdict: "allow" | "deny"; use?: string };

/** `allow`, `deny`, or `use <text...>`. */
export function parseAnswer(words: string[]): Answer {
  const [word, ...rest] = words;
  const verb = (word ?? "").toLowerCase();
  if (verb === "allow" || verb === "deny") {
    if (rest.length) throw new DecisionsUsageError(`"${verb}" takes nothing after it (did you mean "use ${rest.join(" ")}"?)`);
    return { verdict: verb };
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

const slug = (s: string) =>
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
  const match = matchFor(q);
  const say = answer.use
    ? `Use ${answer.use} instead of ${thing(q)} in ${repoName(q)}.`
    : answer.verdict === "allow"
      ? `Allow ${thing(q)} in ${repoName(q)}.`
      : `Do not add ${thing(q)} in ${repoName(q)}.`;
  const taken = new Set(rules.map((r) => r.id));
  let id = `${answer.use ? "use" : answer.verdict}-${slug(q.about.name)}`;
  if (taken.has(id)) id = `${id}-${q.id.replace(/^q-/, "")}`;
  const ticket = q.ticket?.ticketId ?? q.ticket?.taskId;

  const scopes: RuleScope[] = [{ repos: [q.repo] }, { repos: [q.repo], paths: [q.about.file] }];
  for (const scope of scopes) {
    const rule: Rule = {
      id,
      say,
      verdict: answer.verdict,
      scope,
      match,
      example: exampleFor(q, match),
      provenance: { ...provenance, ...(ticket ? { ticket } : {}) },
    };
    if (verdictFor([...rules, rule], q) === answer.verdict) return rule;
  }
  return undefined;
}

/**
 * Turn the owner's answer into a rule, append it to the rules file, and close
 * the question (and any other open question that rule now settles the same
 * way). No TTY check here: `runDecisionsCli` does that before calling this.
 */
export function answerQuestion(
  id: string,
  answer: Answer,
  env: Env = process.env,
  opts: { by?: string; now?: Date } = {}
): { question: DecisionQuestion; rule: Rule; path: string; alsoClosed: string[] } {
  const doc = readQuestions(env);
  const wanted = id.startsWith("q-") ? id : `q-${id}`;
  const q = doc.questions.find((x) => x.id === wanted);
  if (!q) throw new Error(`no question ${wanted} in ${questionsPath(env)}`);
  if (q.status !== "open") throw new Error(`${q.id} is already ${q.status}`);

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

/** Why this process may not answer. Empty: a human at a terminal. */
function answerRefusals(): string[] {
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
    `  tandem-mcp decisions                          List open questions, one line each.\n` +
    `  tandem-mcp decisions answer <id> allow        Allow that one thing in that repo.\n` +
    `  tandem-mcp decisions answer <id> deny         Refuse it from now on.\n` +
    `  tandem-mcp decisions answer <id> use <text>   Refuse it, and say what to use instead.\n` +
    `\n` +
    `An answer is written as a rule to the rules file (${decisionsPath()}),\n` +
    `so it is asked once. Answering only works from your own terminal.\n`
  );
}

/** `tandem-mcp decisions ...`. Returns the exit code. */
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
    if (!id) throw new DecisionsUsageError(`answer needs a question id (run \`tandem-mcp decisions\` to see them)`);
    const answer = parseAnswer(words);
    const done = answerQuestion(id, answer, env);
    out(
      `Wrote rule ${done.rule.id} to ${done.path}:\n${JSON.stringify(ruleToJson(done.rule), null, 2)}\n\n` +
        `Closed ${[done.question.id, ...done.alsoClosed].join(", ")}. ` +
        (answer.verdict === "allow"
          ? `The ticket lands on its next task_complete.\n`
          : `The next task_complete is refused with: "${done.rule.say}"\n`)
    );
    return 0;
  } catch (e) {
    err(`tandem decisions: ${e instanceof Error ? e.message : String(e)}\n`);
    if (e instanceof DecisionsUsageError) err(decisionsHelp());
    return e instanceof DecisionsUsageError ? 2 : 1;
  }
}
