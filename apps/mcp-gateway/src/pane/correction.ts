/**
 * A correction made a rule: after the owner rejects a ticket, an epic or a
 * batch, or sends work back, with a reason, the pane offers to turn that
 * reason into a rule the gate enforces, so the next agent is told before it
 * lands rather than after.
 *
 * Nothing here guesses. What the rule matches is the owner's pick: a name the
 * ticket text names (read by decisions.ts `proseNames`, the proposal check's
 * own reading, and the ticket-quality contract's `namedSurfaces` for paths), a
 * file the landing changed (for finished work sent back, read with git from
 * the commit its result names), or a line pattern he types. The rule is
 * checked against an example line built from that pick (`catchExample`), and
 * replayed over the repo's recent history (`replayRule`) so he sees what it
 * would have stopped before it is saved. It is saved through `saveRule`, which
 * refuses a rule whose patterns do not catch its example, after the terminal
 * check every rule write takes.
 */
import { execFile } from "node:child_process";
import path from "node:path";

import { namedSurfaces } from "@agentcanvas/shared/ticket-quality";

import { answerRefusals, catchExample, REPLAY_LIMIT, replayRule, ruleToJson, saveRule, slug, RuleNotCaughtError, type Replay } from "../decisions-cli.js";
import { parseRules, proseNames, type Rule, type RuleMatch } from "../decisions.js";
import { plain, type BatchOutcome } from "./approve.js";
import type { MoveOutcome } from "./move.js";
import type { RejectOutcome } from "./reject.js";

type Env = Record<string, string | undefined>;

/** What was rejected or sent back, and the owner's reason: what the offer is for. */
export type CorrectionSource = {
  /** `reject`: X on a ticket or an epic, or a batch. `send-back`: a move back with a reason (move.ts). */
  from: "reject" | "send-back";
  kind: "ticket" | "epic";
  /** One ticket or epic, or the tickets of a batch. */
  items: { id: string; ref: string; title: string }[];
  reason: string;
  /** Finished work sent back: the first line of its result, which names the landing's commit. */
  resultLine?: string;
};

/** The moves that send work back: their note is a correction (move.ts labels). */
const SEND_BACK = new Set(["send back to proposed", "reopen to proposed", "reopen to the queue", "reopen", "retire"]);

/** What a rejection offers to make a rule from: only one that went through. */
export function offerOfRejection(o: RejectOutcome): CorrectionSource | undefined {
  if (!o.rejected || !o.reason) return undefined;
  const t = o.target;
  return { from: "reject", kind: t.kind, items: [{ id: t.id, ref: t.kind === "ticket" ? t.ref : t.title, title: t.title }], reason: o.reason };
}

/** What a batch rejection offers: the tickets the server rejected, with the one reason. */
export function offerOfBatch(o: BatchOutcome): CorrectionSource | undefined {
  if (o.verb !== "reject" || !o.done.length || !o.reason) return undefined;
  return { from: "reject", kind: "ticket", items: o.done.map((t) => ({ id: t.id, ref: t.ref, title: t.title })), reason: o.reason };
}

/**
 * What a move offers: only a move that sends work back (to proposed, or
 * finished work reopened, or an epic retired), only once it went through,
 * and only with a note. `resultLine`: finished work's result, read before the
 * move cleared it, for the files its landing changed.
 */
export function offerOfMove(o: MoveOutcome, resultLine?: string): CorrectionSource | undefined {
  if (!o.moved || !o.note || !SEND_BACK.has(o.move.label)) return undefined;
  const t = o.target;
  return { from: "send-back", kind: t.kind, items: [{ id: t.id, ref: t.ref ?? t.title, title: t.title }], reason: o.note, ...(resultLine && t.state === "done" ? { resultLine } : {}) };
}

/** One thing a rule can match, offered by number. `landing`: a file the landing changed. */
export type RuleCandidate = { kind: "deps" | "env" | "hosts" | "paths"; name: string; from: "text" | "landing" };

/** The candidates for a correction, and what the form should say about where they came from. */
export type CandidateRead = { candidates: RuleCandidate[]; notes: string[] };

/** The most candidates offered: one digit each. */
export const CANDIDATES_SHOWN = 9;
/** A replay that would have stopped more commits than this gets a warning line. */
export const REPLAY_WARN = 3;

/** A host named in prose: a URL's host, or a bare domain with a common ending. */
const HOST_RE = /(?<![\w.@/-])(?:https?:\/\/)?((?:[a-z0-9-]+\.)+(?:com|io|dev|net|org|app|ai|co|sh|cloud))(?![\w.-])/gi;
/** A surface that is a file or a directory: no space, not an endpoint; or a bare file name. */
const FILE_EXT_RE = /\.(?:[cm]?[jt]sx?|go|sql|json|css|scss|md|py|rs|rb|java|kt|swift|sh|ya?ml|toml)$/i;
const isPath = (s: string) => !/\s/.test(s) && !s.startsWith("/") && !/^https?:/.test(s) && (s.includes("/") || FILE_EXT_RE.test(s));
/** The commit a landing note names: `Landed 1a2b3c4d5e on main (...)`. */
const LANDED_RE = /\bLanded ([0-9a-f]{7,40}) on\b/;

function git(cwd: string, args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      resolve({ code: err ? 1 : 0, stdout: stdout ?? "" });
    });
  });
}

/**
 * What a rule could match, from the texts of what was rejected or sent back:
 * dependency names, env names, hosts and file paths they name, then (for
 * finished work sent back) the files its landing changed, read from the
 * commit with git in `repo`. When those files cannot be read the notes say
 * why, and only the text's candidates are offered. Never throws.
 */
export async function correctionCandidates(texts: string[], opts: { repo?: string; resultLine?: string; sentBackDone?: boolean } = {}): Promise<CandidateRead> {
  const out: RuleCandidate[] = [];
  const notes: string[] = [];
  const add = (c: RuleCandidate) => {
    if (!out.some((x) => x.kind === c.kind && x.name === c.name)) out.push(c);
  };
  const text = texts.join("\n\n");
  const names = proseNames(text);
  for (const d of names.deps) add({ kind: "deps", name: d, from: "text" });
  for (const e of names.env) add({ kind: "env", name: e, from: "text" });
  for (const line of text.split("\n")) {
    if (/^\W*check\s*:/i.test(line)) continue;
    for (const m of line.matchAll(HOST_RE)) add({ kind: "hosts", name: m[1].toLowerCase(), from: "text" });
  }
  for (const s of namedSurfaces(text)) if (isPath(s) && !out.some((c) => c.kind === "hosts" && s.startsWith(c.name))) add({ kind: "paths", name: s.replace(/[.,;:]+$/, ""), from: "text" });

  if (opts.sentBackDone) {
    const sha = opts.resultLine ? LANDED_RE.exec(opts.resultLine)?.[1] : undefined;
    if (!sha) notes.push("Its result names no landing, so only the things its text names are offered.");
    else if (!opts.repo) notes.push(`The pane is not running inside a git repo, so the files landing ${sha} changed cannot be read: only the things its text names are offered.`);
    else {
      const files = await git(opts.repo, ["show", "--no-renames", "--name-only", "--format=", sha]);
      if (files.code !== 0) notes.push(`Commit ${sha} is not in this repo, so the files its landing changed cannot be read: only the things its text names are offered.`);
      else for (const f of files.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) add({ kind: "paths", name: f, from: "landing" });
    }
  }
  return { candidates: out, notes };
}

/** What the form's rule matches: a candidate, or a line pattern he typed with the paths it is kept to and a line it must catch. */
export type RuleFormMatch =
  | { kind: "candidate"; candidate: RuleCandidate }
  | { kind: "lines"; pattern: string; paths?: string; example: string };

/** Everything the form asked, once it is all given. */
export type RuleFormAnswers = { say: string; match: RuleFormMatch; verdict: "deny" | "ask"; everyRepo: boolean };

/** A file inside `glob`, for an example line: `src/**\/*.tsx` gives `src/example.tsx`. */
export function fileInGlob(glob: string): string {
  let f = glob.trim().replace(/\*\*\/?/g, "").replace(/\*/g, "example").replace(/\/{2,}/g, "/");
  if (!f || f.endsWith("/")) f += "example.ts";
  return f.replace(/^\//, "");
}

/** The literal text a pattern stands for, when it is one (`useEffect\(` gives `useEffect(`); else the pattern itself. */
export function literalOf(pattern: string): string {
  return pattern.replace(/\\([^A-Za-z0-9])/g, "$1");
}

/** The match and example for a candidate, as the landing gate reads that kind of thing. */
function candidateMatch(c: RuleCandidate): { match: RuleMatch; example: Rule["example"] } {
  switch (c.kind) {
    case "deps":
      return { match: { deps: [c.name], imports: [c.name] }, example: { file: "package.json", text: `"${c.name}": "*",` } };
    case "env":
      return { match: { env: [c.name] }, example: { file: ".env.example", text: `${c.name}=` } };
    case "hosts":
      return { match: { hosts: [c.name] }, example: { file: "src/example.ts", text: `fetch("https://${c.name}/");` } };
    case "paths":
      return { match: { paths: [c.name] }, example: { file: c.name, text: c.name } };
  }
}

/**
 * The rule the form's answers make, validated as the gate validates the file
 * (a bad pattern is an `error`). Scoped to `repo` unless every repo was
 * chosen; a typed pattern's paths become the rule's paths. Its id is the
 * sentence's slug, made unique against `existing`.
 */
export function correctionRule(a: RuleFormAnswers, ctx: { repo?: string; existing: Rule[]; by?: string; at: string; ticket?: string }): { rule?: Rule; error?: string } {
  const say = a.say.trim();
  if (!say) return { error: "the sentence is empty" };
  const paths = a.match.kind === "lines" && a.match.paths?.trim() ? [a.match.paths.trim()] : undefined;
  const repos = !a.everyRepo && ctx.repo ? [ctx.repo] : undefined;
  if (!a.everyRepo && !ctx.repo) return { error: "the pane is not running inside a git repo, so there is no repo to keep it to" };
  const { match, example } =
    a.match.kind === "lines" ? { match: { lines: [a.match.pattern] } as RuleMatch, example: { file: paths ? fileInGlob(paths[0]) : "src/example.ts", text: a.match.example } } : candidateMatch(a.match.candidate);
  const taken = new Set(ctx.existing.map((r) => r.id));
  let id = slug(say);
  for (let n = 2; taken.has(id); n++) id = `${slug(say)}-${n}`;
  const draft: Rule = {
    id,
    say,
    verdict: a.verdict,
    scope: { ...(repos ? { repos } : {}), ...(paths ? { paths } : {}) },
    match,
    example,
    provenance: { by: ctx.by ?? "owner", at: ctx.at, ...(ctx.ticket ? { ticket: ctx.ticket } : {}) },
  };
  try {
    const [rule] = parseRules(JSON.stringify({ rules: [ruleToJson(draft)] }), "the new rule");
    return { rule };
  } catch (err) {
    return { error: plain((err as Error).message).replace(/^the new rule:\s*/, "") };
  }
}

/** Whether the rule catches its own example, and where. */
export function exampleCheck(rule: Rule): { caught: boolean; file?: string } {
  const c = catchExample(rule);
  return c ? { caught: true, ...(c.example.file ? { file: c.example.file } : {}) } : { caught: false };
}

/** The rule replayed over the newest `limit` commits of the repo at `dir`; a failure is a `why`. Never throws. */
export async function correctionReplay(rule: Rule, dir: string | undefined, limit = REPLAY_LIMIT): Promise<{ ok: true; replay: Replay } | { ok: false; why: string }> {
  if (!dir) return { ok: false, why: "the pane is not running inside a git repo, so there is no history to replay" };
  try {
    return { ok: true, replay: await replayRule(rule, dir, { limit }) };
  } catch (err) {
    return { ok: false, why: plain((err as Error).message) };
  }
}

/** What the replay says, in plain lines: how many it would have stopped, up to three by subject, a warning past REPLAY_WARN. */
export function replayLines(rule: Rule, r: Replay): string[] {
  const did = rule.verdict === "deny" ? "refused" : "stopped to ask about";
  const window = r.scanned < r.total ? `the last ${r.scanned} commits` : `all ${r.scanned} commits`;
  const name = path.basename(r.repo);
  if (!r.matched.length) return [`None of ${window} of ${name} would have been ${did}.`];
  const out = [`${r.matched.length} of ${window} of ${name} would have been ${did}${r.matched.length > 3 ? ", the newest:" : ":"}`];
  for (const m of r.matched.slice(0, 3)) out.push(`  ${m.sha} ${m.subject}`);
  if (r.matched.length > REPLAY_WARN) out.push(`That is more than a few. To catch fewer, Esc and narrow the pattern or its paths.`);
  return out;
}

/** What saving came to. */
export type CorrectionSaved = { saved?: Rule; refused?: string };

/**
 * Save the rule, after the terminal check every rule write takes, through
 * `saveRule` (a rule whose patterns do not catch its example is not saved,
 * and the refusal says why). Never throws.
 */
export function saveCorrection(rule: Rule, opts: { env?: Env; check?: () => string[] } = {}): CorrectionSaved {
  const why = (opts.check ?? answerRefusals)();
  if (why.length) return { refused: `writing a rule is off here: ${why.join(", and ")}` };
  try {
    return { saved: saveRule(rule, opts.env).rule };
  } catch (err) {
    if (err instanceof RuleNotCaughtError) return { refused: `it does not catch its own example ${JSON.stringify(rule.example.text)}, so it was not saved. Fix the pattern or the example` };
    return { refused: plain((err as Error).message) };
  }
}

/** The footer after saving, or why nothing was saved. */
export function describeCorrection(o: CorrectionSaved): string {
  if (!o.saved) return `Not saved: ${o.refused ?? "unknown"}.`;
  const where = o.saved.scope.repos ? `in ${o.saved.scope.repos.map((r) => path.basename(r)).join(", ")}` : "in every repo";
  return `Saved: ${o.saved.verdict === "deny" ? "deny" : "ask"} ${where}, "${o.saved.say}" The gate reads it from the next landing; x in Rules retires it.`;
}

/** The footer line that offers it, under the rejection or the move. */
export const CORRECTION_OFFER = "R turns the reason into a rule the gate enforces: pick its match, and see the commits it would have caught first.";
