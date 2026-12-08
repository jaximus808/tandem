/**
 * Proposed rules: a rule an agent worked out, kept for the owner to save or
 * dismiss.
 *
 * The owner describes a rule in chat. The agent works out the patterns and an
 * example and calls `rule_propose`. The proposal goes through the check that
 * `tdmcli rule --dry-run` runs (`parseRuleArgs`, `catchExample` and
 * `replayRule` in decisions-cli.ts, called here, not copied): the patterns
 * must be valid, they must catch the example, and the rule is replayed over
 * the repo's last commits. One that passes is written to
 * `proposed-rules.json`, beside the rules file, and waits there.
 *
 *   { "proposals": [ {
 *       "rule": { ... },              the rule as decisions.json would hold it
 *       "proposedBy": "worker-1",     the agent's name on the board
 *       "proposedAt": "2026-12-05T18:00:00.000Z",
 *       "reason": "...",              the owner's words, or the event that led to it
 *       "replay": { "repo", "scanned", "total", "caught", "newest": [ up to 5 ] }
 *   } ] }
 *
 * The replay is over the repo the rule names (`repo`), else the gateway's
 * folder. A rule naming several repos keeps `replays`, one per git checkout,
 * instead of `replay`; `noReplay` says which named folder is not one.
 *
 * Nothing here writes the rules file except `takeProposal`, which saves
 * through `saveRule` after the terminal check, like every other way a rule is
 * written, and `putBackProposal`, which takes back the rule it just saved
 * (`takeBackRule`), after the same check. A proposal is not read by the gate.
 *
 * In the pane a proposal is a row under Waiting, since it waits on the owner
 * (pane/proposed.ts). `a` on it saves it (`takeProposal`) and `x` dismisses
 * it (`passProposal`), each at once, with no y: `putBackProposal` undoes the
 * last one (the pane's `u`), so both files are as they were before it.
 * `switchProposalVerdict` (the pane's `f`) switches a proposal between ask and
 * deny in the proposals file before it is saved; the same act again switches
 * it back.
 *
 *   tdmcli rules proposed        list them
 *   tdmcli rules take <id>       save one as a rule (terminal)
 *   tdmcli rules pass <id>       dismiss one (terminal)
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  answerRefusals,
  catchExample,
  DecisionsUsageError,
  formatRule,
  mainRoot,
  parseRuleArgs,
  REPLAY_LIMIT,
  replayRule,
  RuleNotCaughtError,
  ruleToJson,
  saveRule,
  switchedVerdict,
  takeBackRule,
  usageReplayText,
  type VerdictSwitch,
} from "./decisions-cli.js";
import { decisionsPath, loadRules, matchRules, parseRules, pathMatches, repoInScope, RulesFileError, VERDICTS, type Change, type Rule, type Verdict } from "./decisions.js";
import type { Gateway } from "./gateway.js";
import type { RawTool } from "./tools.js";

type Env = Record<string, string | undefined>;

// ── the file ────────────────────────────────────────────────────────────────

/** `proposed-rules.json`, beside the rules file (so under TANDEM_DATA_DIR, like decisions.json). */
export function proposalsPath(env: Env = process.env): string {
  return path.join(path.dirname(decisionsPath(env)), "proposed-rules.json");
}

/** How many of the newest commits a proposal's rule would have caught are kept with it. */
export const REPLAY_NEWEST = 5;

/** One commit the rule would have caught. */
export type ProposalReplayHit = { sha: string; date: string; subject: string; kind: string; found: string; file: string; line?: number };

/** The replay kept with a proposal: how many of the last commits its rule would have caught, and the newest of them. */
export type ProposalReplay = {
  /** The repo whose history was read (its main checkout). */
  repo: string;
  /** Commits read, newest first, merges skipped: at most 300. */
  scanned: number;
  /** Non-merge commits on HEAD in all. */
  total: number;
  /** How many of the commits read the rule would have caught. */
  caught: number;
  /** The newest of them, at most 5. */
  newest: ProposalReplayHit[];
};

export type RuleProposal = {
  /** The rule as decisions.json would hold it, with no provenance: that is written when the owner saves it. */
  rule: Rule;
  /** The agent's name on the board. */
  proposedBy: string;
  agentId?: string;
  /** The board's code. */
  board?: string;
  /** ISO time. */
  proposedAt: string;
  /** One line: the owner's words, or the event that led to it. */
  reason: string;
  /** The replay, when one repo was replayed: the one the rule names, else the gateway's. */
  replay?: ProposalReplay;
  /** One replay per repo, when the rule names several that are git checkouts (no `replay` then). */
  replays?: ProposalReplay[];
  /** Why there is no replay, or none in a repo the rule names (not a git repo there). */
  noReplay?: string;
  /** Rules in force that outrank this one at its example. */
  outrankedBy?: string[];
};

export class ProposalsFileError extends Error {
  constructor(
    message: string,
    readonly file: string
  ) {
    super(message);
    this.name = "ProposalsFileError";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** The id of a stored entry's rule, read without parsing the rule. */
const entryId = (e: unknown) => (isObject(e) && isObject(e.rule) ? text(e.rule.id) : undefined);

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ProposalsFileError(`${file}: cannot read: ${(err as Error).message}`, file);
  }
}

/** The stored entries as they are. A missing file is none; one that is not `{ "proposals": [...] }` throws. */
function rawEntries(file: string, before: string | undefined): unknown[] {
  if (before === undefined) return [];
  let doc: unknown;
  try {
    doc = JSON.parse(before);
  } catch (err) {
    throw new ProposalsFileError(`${file}: not valid JSON: ${(err as Error).message}`, file);
  }
  if (!isObject(doc) || !Array.isArray(doc.proposals)) {
    throw new ProposalsFileError(`${file}: expected an object with a "proposals" array`, file);
  }
  return doc.proposals;
}

function parseReplay(v: unknown): ProposalReplay | undefined {
  if (!isObject(v) || typeof v.repo !== "string") return undefined;
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
  const newest = (Array.isArray(v.newest) ? v.newest : []).filter(isObject).map((h) => ({
    sha: String(h.sha ?? ""),
    date: String(h.date ?? ""),
    subject: String(h.subject ?? ""),
    kind: String(h.kind ?? ""),
    found: String(h.found ?? ""),
    file: String(h.file ?? ""),
    ...(typeof h.line === "number" ? { line: h.line } : {}),
  }));
  return { repo: v.repo, scanned: n(v.scanned), total: n(v.total), caught: n(v.caught), newest };
}

function parseEntry(entry: unknown, file: string): RuleProposal | undefined {
  if (!isObject(entry)) return undefined;
  let rule: Rule;
  try {
    rule = parseRules(JSON.stringify({ rules: [entry.rule] }), file)[0];
  } catch {
    return undefined;
  }
  const replay = parseReplay(entry.replay);
  const replays = (Array.isArray(entry.replays) ? entry.replays : []).map(parseReplay).filter((r): r is ProposalReplay => !!r);
  const outranked = Array.isArray(entry.outrankedBy) ? entry.outrankedBy.filter((s): s is string => typeof s === "string") : [];
  return {
    rule,
    proposedBy: text(entry.proposedBy) ?? "an agent",
    ...(text(entry.agentId) ? { agentId: text(entry.agentId) } : {}),
    ...(text(entry.board) ? { board: text(entry.board) } : {}),
    proposedAt: text(entry.proposedAt) ?? "",
    reason: text(entry.reason) ?? "",
    ...(replay ? { replay } : {}),
    ...(replays.length ? { replays } : {}),
    ...(text(entry.noReplay) ? { noReplay: text(entry.noReplay) } : {}),
    ...(outranked.length ? { outrankedBy: outranked } : {}),
  };
}

/**
 * The proposals waiting, in file order. A missing file is none; a malformed
 * one throws. An entry whose rule is not a valid rule is skipped here and
 * left in the file.
 */
export function readProposals(env: Env = process.env): { path: string; proposals: RuleProposal[] } {
  const file = proposalsPath(env);
  const proposals = rawEntries(file, readText(file))
    .map((e) => parseEntry(e, file))
    .filter((p): p is RuleProposal => p !== undefined);
  return { path: file, proposals };
}

const toEntry = (p: RuleProposal): Record<string, unknown> => ({ ...p, rule: ruleToJson(p.rule) });

/**
 * Read the file, change its entries, and replace it: a temp file renamed over
 * the original, so a reader never sees half a file. If the file changed while
 * this ran it is read again, a few times, before giving up with nothing
 * written. A malformed file throws and is left as it is. `change` sees the
 * file's text as read, and may hand back the exact `text` to write in place of
 * the entries written out.
 */
function rewrite<T>(env: Env, change: (entries: unknown[], before: string | undefined) => { entries: unknown[]; result: T; text?: string }): T {
  const file = proposalsPath(env);
  for (let attempt = 0; ; attempt++) {
    const before = readText(file);
    const { entries, result, text } = change([...rawEntries(file, before)], before);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    fs.writeFileSync(tmp, text ?? `${JSON.stringify({ proposals: entries }, null, 2)}\n`, { flag: "wx" });
    try {
      if (readText(file) === before) {
        fs.renameSync(tmp, file);
        return result;
      }
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    if (attempt >= 3) throw new ProposalsFileError(`${file}: changed while it was being written; nothing was written, run it again`, file);
  }
}

/** Add a proposal. One with the id of a proposal already waiting replaces it, in its place. */
export function addProposal(p: RuleProposal, env: Env = process.env): { path: string; replaced: boolean } {
  const replaced = rewrite(env, (entries) => {
    const i = entries.findIndex((e) => entryId(e) === p.rule.id);
    if (i >= 0) entries[i] = toEntry(p);
    else entries.push(toEntry(p));
    return { entries, result: i >= 0 };
  });
  return { path: proposalsPath(env), replaced };
}

/** Remove the proposal with this id. Returns it, or undefined when none has that id (nothing is written then). */
export function removeProposal(id: string, env: Env = process.env): RuleProposal | undefined {
  const found = readProposals(env).proposals.find((p) => p.rule.id === id);
  if (!found) return undefined;
  rewrite(env, (entries) => ({ entries: entries.filter((e) => entryId(e) !== id), result: undefined }));
  return found;
}

// ── proposing ───────────────────────────────────────────────────────────────

/** What `rule_propose` takes. Every pattern, `in`, `notIn` and `repo` is one string or a list. */
export type RuleProposalInput = {
  say?: unknown;
  verdict?: unknown;
  dep?: unknown;
  import?: unknown;
  host?: unknown;
  env?: unknown;
  path?: unknown;
  line?: unknown;
  /** A regex over each block of added lines; `blocks` is read as the same field. */
  block?: unknown;
  blocks?: unknown;
  /** A usage limit, `wall>30m`, or a list of them, or the object the rules file holds: `{ "wallMinutes": 30 }`. */
  usage?: unknown;
  in?: unknown;
  notIn?: unknown;
  repo?: unknown;
  example?: unknown;
  exampleFile?: unknown;
  id?: unknown;
  reason?: unknown;
};

export type ProposalRefusal =
  | "no_project"
  | "invalid_input"
  | "invalid_pattern"
  | "example_outside_scope"
  | "example_not_caught"
  | "rules_file_invalid"
  | "proposals_file_invalid";

export type ProposeAnswer =
  | { proposed: false; refusal: ProposalRefusal; reason: string; _next: string }
  | {
      proposed: true;
      /** A proposal with this id was already waiting, and this one took its place. */
      replaced: boolean;
      id: string;
      rule: Record<string, unknown>;
      /** What in the example the rule caught, and where. */
      caught: string;
      replay?: ProposalReplay;
      replays?: ProposalReplay[];
      noReplay?: string;
      outrankedBy?: string[];
      file: string;
      tellHuman: string;
      _next: string;
    };

class Refused extends Error {
  constructor(
    readonly refusal: ProposalRefusal,
    message: string
  ) {
    super(message);
  }
}

const PATTERN_FIELDS = ["dep", "import", "host", "env", "path", "line", "block"] as const;
const REASON_MAX = 300;

/** A field that is one string or a list of them, as a list. */
function listOf(v: unknown, field: string): string[] {
  if (v === undefined || v === null) return [];
  const list = Array.isArray(v) ? v : [v];
  if (!list.every((s): s is string => typeof s === "string" && s.trim() !== "")) {
    throw new Refused("invalid_input", `\`${field}\` must be a string or a list of strings, none of them empty`);
  }
  return list.map((s) => s.trim());
}

function oneOf(v: unknown, field: string, required: boolean): string | undefined {
  if (v === undefined || v === null) {
    if (required) throw new Refused("invalid_input", `\`${field}\` is required`);
    return undefined;
  }
  if (typeof v !== "string" || !v.trim()) throw new Refused("invalid_input", `\`${field}\` must be a string that is not empty`);
  return v;
}

/** A message from the command line's own check, with its flags named as this tool's fields. */
const asFields = (message: string) =>
  message.replace(/--example-file\b/g, "`exampleFile`").replace(/--(repo|id|dep|import|host|env|path|line|block|usage|example)\b/g, "`$1`");

/** `usage` as `--usage` values: one limit or a list (`wall>30m`), or the rules file's object (`{ "wallMinutes": 30 }`). */
function usageArgs(v: unknown): string[] {
  if (v !== null && typeof v === "object" && !Array.isArray(v)) {
    const out: string[] = [];
    for (const [measure, n] of Object.entries(v as Record<string, unknown>)) {
      if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw new Refused("invalid_input", `\`usage.${measure}\` must be a number, 0 or more`);
      out.push(`${measure}>${n}`);
    }
    if (!out.length) throw new Refused("invalid_input", "`usage` names no limit");
    return out;
  }
  return listOf(v, "usage");
}

/** A folder glob is inside the repo: not absolute, and no `..` step. */
function folderGlobs(v: unknown, field: string): string[] {
  const list = listOf(v, field);
  for (const g of list) {
    if (path.isAbsolute(g) || g.split("/").includes("..")) {
      throw new Refused("invalid_input", `\`${field}\` takes a glob inside the repo, like src/pane/**: ${g} is not one`);
    }
  }
  return list;
}

const VERDICT_DONE: Record<Verdict, string> = { deny: "refused", ask: "parked with a question", allow: "let through" };

/**
 * "3 of the last 300 commits of app would have been refused", or "none of ...".
 * Several replays give the count per repo: "1 of all 4 commits of app and none of all 2 commits of api would ...".
 */
export function replaySentence(verdict: Verdict, r: ProposalReplay | ProposalReplay[]): string {
  const each = (Array.isArray(r) ? r : [r]).map((x) => {
    const window = x.scanned < x.total ? `the last ${x.scanned} commits` : `all ${x.scanned} commits`;
    return `${x.caught === 0 ? "none" : String(x.caught)} of ${window} of ${path.basename(x.repo)}`;
  });
  const counts = each.length > 1 ? `${each.slice(0, -1).join(", ")} and ${each[each.length - 1]}` : each[0];
  return `${counts} would have been ${VERDICT_DONE[verdict]}`;
}

/**
 * The folders a proposal's rule is replayed over: each repo the rule names, else
 * the gateway's folder `dir`. A named path is replayed where it is; a name (no
 * path) only when it names the gateway's own repo, since a name gives no folder
 * to read. `missing` says why a named repo has no replay.
 */
async function replayFolders(rule: Rule, dir: string): Promise<{ folders: string[]; missing: string[] }> {
  const named = rule.scope.repos ?? [];
  if (!named.length) return { folders: [dir], missing: [] };
  const here = await mainRoot(dir);
  const folders: string[] = [];
  const missing: string[] = [];
  for (const r of named) {
    // The gateway's own repo is read from its folder, as with no `repo`: a linked worktree there keeps its HEAD.
    if (here && (r === here || (!path.isAbsolute(r) && repoInScope({ scope: { repos: [r] } }, here)))) folders.push(dir);
    else if (path.isAbsolute(r)) folders.push(r);
    else missing.push(`${r} is a repo name, not a folder, so there is no history to replay; \`repo\` takes its path`);
  }
  return { folders: [...new Set(folders)], missing };
}

/** The rules in force that win over `rule` at its example's `change` (deny outranks ask, a narrower scope a wider one); none when it wins or ties. */
function outrankers(rule: Rule, rules: Rule[], change: Change): string[] {
  const winners = [...new Set(matchRules([...rules, rule], change).map((h) => h.ruleId))];
  return winners.includes(rule.id) ? [] : winners;
}

function safeUser(): string {
  try {
    return os.userInfo().username || "owner";
  } catch {
    return "owner";
  }
}

/**
 * Check a proposed rule and, when it passes, keep it in the proposals file.
 *
 * The check is `tdmcli rule --dry-run`'s: the input is read by `parseRuleArgs`
 * (the same validation, bad regexes included), the example must be caught
 * (`catchExample`), and the rule is replayed over the last 300 commits of each
 * repo it names, else of the repo at `dir` (`replayRule`, `replayFolders`). `in` and `notIn` are the rule's `scope.paths`
 * and `scope.except`, and the example's file must be inside them.
 *
 * Never throws for a rule that does not pass: the answer is `proposed: false`
 * with a refusal code and the reason, and nothing is written. Never writes the
 * rules file.
 */
export async function proposeRule(
  input: RuleProposalInput,
  ctx: { dir?: string; by: string; agentId?: string; board?: string; env?: Env; now?: Date }
): Promise<ProposeAnswer> {
  const env = ctx.env ?? process.env;
  const now = ctx.now ?? new Date();
  try {
    if (!ctx.dir) {
      throw new Refused("no_project", "This gateway serves no project folder, so it has no repo to check a rule against and keeps no proposals.");
    }

    const say = oneOf(input.say, "say", true)!.trim();
    if (say.startsWith("-")) throw new Refused("invalid_input", "`say` is the rule's sentence, so it cannot start with a dash");
    const verdict = typeof input.verdict === "string" ? (input.verdict.trim().toLowerCase() as Verdict) : undefined;
    if (!verdict || !VERDICTS.includes(verdict)) throw new Refused("invalid_input", "`verdict` must be deny, ask or allow");
    const example = oneOf(input.example, "example", true)!;
    const exampleFile = oneOf(input.exampleFile, "exampleFile", false)?.trim();
    const id = oneOf(input.id, "id", false)?.trim();
    const reason = oneOf(input.reason, "reason", true)!.replace(/\s+/g, " ").trim();
    if (reason.length > REASON_MAX) throw new Refused("invalid_input", `\`reason\` is one line of at most ${REASON_MAX} characters; this one has ${reason.length}`);

    const args = [say, `--${verdict}`];
    for (const field of PATTERN_FIELDS) for (const p of listOf(input[field], field)) args.push(`--${field}`, p);
    for (const p of listOf(input.blocks, "blocks")) args.push("--block", p);
    for (const limit of usageArgs(input.usage)) args.push("--usage", limit);
    if (args.length === 2) throw new Refused("invalid_input", "Name what the rule matches: `dep`, `import`, `host`, `env`, `path`, `line`, `block` or `usage`");
    const inside = folderGlobs(input.in, "in");
    const outside = folderGlobs(input.notIn, "notIn");
    for (const r of listOf(input.repo, "repo")) args.push("--repo", r);
    args.push("--example", example);
    if (exampleFile) args.push("--example-file", exampleFile);
    if (id) args.push("--id", id);

    let rules: Rule[];
    try {
      rules = loadRules(env).rules;
    } catch (err) {
      throw new Refused("rules_file_invalid", `The rules file does not parse, so nothing can be checked against it: ${(err as Error).message}`);
    }

    // The command line's own reading of a rule: its validation is the gate's (bad regexes and all).
    let rule: Rule;
    try {
      const draft = (await parseRuleArgs(args, { cwd: ctx.dir, existing: rules, by: ctx.by, now })).rule;
      const { provenance: _provenance, ...bare } = draft;
      const scope = { ...bare.scope, ...(inside.length ? { paths: inside } : {}), ...(outside.length ? { except: outside } : {}) };
      [rule] = parseRules(JSON.stringify({ rules: [ruleToJson({ ...bare, scope })] }), "the proposed rule");
    } catch (err) {
      if (err instanceof DecisionsUsageError) throw new Refused("invalid_input", asFields(err.message));
      if (err instanceof RulesFileError) throw new Refused("invalid_pattern", err.message);
      throw err;
    }

    // A rule limited to folders reads only files inside them, so its example needs a file that is.
    if (inside.length || outside.length) {
      const scopeText = [...(inside.length ? [`in ${inside.join(", ")}`] : []), ...(outside.length ? [`not in ${outside.join(", ")}`] : [])].join(", ");
      const file = rule.example.file;
      if (!file && inside.length) {
        throw new Refused("example_outside_scope", `The rule is limited to ${inside.join(", ")}, so \`exampleFile\` must name a file inside it.`);
      }
      if (file && ((inside.length && !inside.some((g) => pathMatches(g, file))) || outside.some((g) => pathMatches(g, file)))) {
        throw new Refused("example_outside_scope", `The example's file ${file} is outside the rule's scope (${scopeText}).`);
      }
    }

    const caught = catchExample(rule);
    if (!caught) {
      const said = new RuleNotCaughtError(rule).message;
      throw new Refused("example_not_caught", said.replace(/^not saved: the example/, "The example").replace(/--example-file says which file/, "`exampleFile` says which file"));
    }
    rule = { ...rule, example: caught.example };
    const outrankedBy = outrankers(rule, rules, caught.change);

    const runs: ProposalReplay[] = [];
    let noReplay: string | undefined;
    if (rule.match.usage) {
      // No diff to replay it over: the tickets usage.jsonl records stand in for the history.
      noReplay = usageReplayText(rule, env);
    } else {
      const { folders, missing } = await replayFolders(rule, ctx.dir);
      for (const folder of folders) {
        try {
          const r = await replayRule(rule, folder, { limit: REPLAY_LIMIT });
          if (runs.some((x) => x.repo === r.repo)) continue;
          runs.push({
            repo: r.repo,
            scanned: r.scanned,
            total: r.total,
            caught: r.matched.length,
            newest: r.matched.slice(0, REPLAY_NEWEST).map((m) => ({
              sha: m.sha,
              date: m.date,
              subject: m.subject,
              kind: m.hit.kind,
              found: m.hit.found,
              file: m.hit.file,
              ...(m.hit.line ? { line: m.hit.line } : {}),
            })),
          });
        } catch (err) {
          missing.push(err instanceof Error ? err.message : String(err));
        }
      }
      if (missing.length) noReplay = missing.join("; ");
    }
    const replay = runs.length === 1 ? runs[0] : undefined;
    const replays = runs.length > 1 ? runs : undefined;

    const proposal: RuleProposal = {
      rule,
      proposedBy: ctx.by,
      ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
      ...(ctx.board ? { board: ctx.board } : {}),
      proposedAt: now.toISOString(),
      reason,
      ...(replay ? { replay } : {}),
      ...(replays ? { replays } : {}),
      ...(noReplay ? { noReplay } : {}),
      ...(outrankedBy.length ? { outrankedBy } : {}),
    };
    let written: { path: string; replaced: boolean };
    try {
      written = addProposal(proposal, env);
    } catch (err) {
      if (err instanceof ProposalsFileError) throw new Refused("proposals_file_invalid", err.message);
      throw err;
    }

    const at = caught.example.file ? ` in ${caught.example.file}` : "";
    const sentence = runs.length ? replaySentence(rule.verdict, runs) : "";
    const replayed = rule.match.usage
      ? (noReplay ?? "").split("\n")[0]
      : [...(sentence ? [`${sentence[0].toUpperCase()}${sentence.slice(1)}.`] : []), ...(noReplay ? [`No replay: ${noReplay}.`] : [])].join(" ");
    return {
      proposed: true,
      replaced: written.replaced,
      id: rule.id,
      rule: ruleToJson(rule),
      caught: `${caught.hit.kind} ${caught.hit.found}${at}`,
      ...(replay ? { replay } : {}),
      ...(replays ? { replays } : {}),
      ...(noReplay ? { noReplay } : {}),
      ...(outrankedBy.length ? { outrankedBy } : {}),
      file: written.path,
      tellHuman:
        `A proposed rule waits: ${rule.verdict} "${rule.say}" (${rule.id}). ${replayed} ` +
        `It is not in force until the owner saves it: a on it under Waiting in the pane.`,
      _next:
        "Relay `tellHuman` to the human in the next message. The rule is not in force and no tool saves it: only the owner does, " +
        "in the pane or a terminal. Do not wait on that, carry on with the work. To change the proposal, call rule_propose again with the same `id`." +
        (outrankedBy.length ? ` At its example, the rule in force ${outrankedBy.join(", ")} outranks this one, so the gate would apply that instead: say so.` : ""),
    };
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    return {
      proposed: false,
      refusal: err.refusal,
      reason: err.message,
      _next:
        err.refusal === "no_project"
          ? "Nothing was written. Tell the human the rule in words; the owner writes it with `tdmcli rule` in a terminal."
          : "Nothing was written. Fix what the reason names and call rule_propose again.",
    };
  }
}

// ── the tool ────────────────────────────────────────────────────────────────

const PATTERN_PROP = (what: string) => ({
  anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
  description: what,
});

/** The manifest entry. */
export const RULE_PROPOSE_TOOL: RawTool = {
  name: "rule_propose",
  description:
    "Propose a rule for the owner's rules file. Call it when the owner describes a rule in chat, or corrects the same thing " +
    "twice. `say` is the rule in the owner's words. Give the narrowest patterns that catch it, `in` when it is about one part " +
    "of the repo, and `example`: one line the rule must catch, taken from the repo when the repo has one. It gets " +
    "`tdmcli rule --dry-run`'s check: valid patterns that catch `example`, and a replay over the repo's last 300 commits. " +
    "One that passes is kept in a proposals file and waits under Waiting in the pane: relay the answer's `tellHuman` line to " +
    "the owner. It is not in force until the owner saves it there. Never hand the owner a `tdmcli rule` command to type, " +
    "and never write decisions.json. A call with the `id` of a proposal already waiting replaces it. One that does not " +
    "pass writes nothing and answers { proposed: false, refusal, reason } as data, not as an error. Takes the `session` " +
    "handle from canvas_connect.",
  inputSchema: {
    type: "object" as const,
    properties: {
      say: { type: "string", description: "The rule's sentence, as the owner would say it. An agent whose landing the rule stops reads it." },
      verdict: { type: "string", enum: ["deny", "ask", "allow"], description: "deny: a landing that matches is refused. ask: it is parked with a question for the owner. allow: one named thing is let in, in one repo." },
      dep: PATTERN_PROP("A dependency added to a manifest (package.json, go.mod, ...). * is a wildcard."),
      import: PATTERN_PROP("An import of that module or a subpath of it."),
      host: PATTERN_PROP("A host name in an added line. *.x.com covers subdomains."),
      env: PATTERN_PROP("An env var name in an added line."),
      path: PATTERN_PROP("A glob of changed files."),
      line: PATTERN_PROP("A regex an added line matches."),
      block: PATTERN_PROP("A regex over each run of added lines in one file, joined with \\n. A dot stops at a line end; [\\s\\S] does not."),
      usage: {
        anyOf: [
          { type: "string" },
          { type: "array", items: { type: "string" } },
          { type: "object", properties: { wallMinutes: { type: "number" }, cpuMinutes: { type: "number" }, memoryMb: { type: "number" } }, additionalProperties: false },
        ],
        description:
          "A ticket's workers' totals across its starts, read at landing from usage.jsonl: a limit like wall>30m, cpu>20m, memory>4g. " +
          "A usage rule names usage only and takes no `in`. `example` is then a reading past it, like \"wall 47m\".",
      },
      in: PATTERN_PROP("Only files under these globs, like src/pane/**. `exampleFile` must be inside one."),
      notIn: PATTERN_PROP("Globs of files the rule never reads."),
      repo: PATTERN_PROP("Only these repos: a name, a path, or '.' for this one. Left out: every repo (an allow rule: this one)."),
      example: { type: "string", description: "One line the rule must catch. For a `path` rule, a file path. For a `block` rule, the lines." },
      exampleFile: { type: "string", description: "The file the example line is in. Left out: tried as code, then as each manifest." },
      id: { type: "string", description: "The rule's id. Left out: made from the sentence." },
      reason: { type: "string", description: "One line: the owner's words, or the event that led to the rule. The owner reads it beside the proposal." },
    },
    required: ["say", "verdict", "example", "reason"],
  },
};

/** `rule_propose`: any connected agent may propose. The rule is replayed in the repos it names, else in the gateway's project folder. */
export async function ruleProposeTool(gateway: Gateway, args: Record<string, unknown>, env: Env = process.env): Promise<ProposeAnswer> {
  const s = gateway.getSession();
  return proposeRule(args as RuleProposalInput, {
    dir: gateway.projectDir,
    by: gateway.claimant(),
    ...(s.agentId ? { agentId: s.agentId } : {}),
    ...(s.canvasCode ? { board: s.canvasCode } : {}),
    env,
  });
}

// ── the owner's side ────────────────────────────────────────────────────────

/** A file's text before and after one write; undefined: no file then. */
export type FileTexts = { before?: string; after?: string };

/**
 * What a save or dismiss changed, kept so `putBackProposal` can undo it: the
 * proposal's entry exactly as the file held it and its place there, and each
 * file's text around the act.
 */
export type ProposalUndo = {
  action: "take" | "pass";
  id: string;
  entry: unknown;
  index: number;
  proposals: FileTexts;
  /** The rules file around a save; absent after a dismiss, which writes no rule. */
  rules?: FileTexts;
};

export type ProposalOutcome = {
  action: "take" | "pass";
  id: string;
  done: boolean;
  proposal?: RuleProposal;
  rule?: Rule;
  path?: string;
  refused?: string;
  /** Set when done: what `putBackProposal` needs to undo it. */
  undo?: ProposalUndo;
};

type OwnerOpts = { env?: Env; check?: () => string[]; by?: string; now?: Date };

/** The proposal's entry as the file holds it, its place, and the file's text; undefined: no proposal has this id. */
function entryOf(id: string, env: Env): { entry: unknown; index: number; text?: string } | undefined {
  const file = proposalsPath(env);
  const text = readText(file);
  const entries = rawEntries(file, text);
  const index = entries.findIndex((e) => entryId(e) === id);
  return index < 0 ? undefined : { entry: entries[index], index, text };
}

/**
 * Save a proposal as a rule and remove it from the proposals file. After the
 * terminal check (`check`, default `answerRefusals`), and through `saveRule`,
 * the save path `tdmcli rule` uses: the example must still be caught, and the
 * id must not be a rule's already. The rule's provenance is the owner and the
 * day it was saved. Never throws.
 */
export function takeProposal(id: string, opts: OwnerOpts = {}): ProposalOutcome {
  const env = opts.env ?? process.env;
  const why = (opts.check ?? answerRefusals)();
  if (why.length) return { action: "take", id, done: false, refused: `writing a rule is off here: ${why.join(", and ")}` };
  try {
    const proposal = readProposals(env).proposals.find((p) => p.rule.id === id);
    const kept = entryOf(id, env);
    if (!proposal || !kept) return { action: "take", id, done: false, refused: `no proposed rule "${id}" in ${proposalsPath(env)}` };
    const at = (opts.now ?? new Date()).toISOString().slice(0, 10);
    const rulesFile = decisionsPath(env);
    const rulesBefore = readText(rulesFile);
    const saved = saveRule({ ...proposal.rule, provenance: { by: opts.by ?? safeUser(), at } }, env);
    const rulesAfter = readText(rulesFile);
    removeProposal(id, env);
    const undo: ProposalUndo = {
      action: "take",
      id,
      entry: kept.entry,
      index: kept.index,
      proposals: { before: kept.text, after: readText(proposalsPath(env)) },
      rules: { before: rulesBefore, after: rulesAfter },
    };
    return { action: "take", id, done: true, proposal, rule: saved.rule, path: saved.path, undo };
  } catch (err) {
    return { action: "take", id, done: false, refused: err instanceof RuleNotCaughtError ? "it does not catch its own example" : (err as Error).message };
  }
}

/** Dismiss a proposal: it leaves the proposals file and nothing else is written. After the terminal check. Never throws. */
export function passProposal(id: string, opts: OwnerOpts = {}): ProposalOutcome {
  const env = opts.env ?? process.env;
  const why = (opts.check ?? answerRefusals)();
  if (why.length) return { action: "pass", id, done: false, refused: `writing is off here: ${why.join(", and ")}` };
  try {
    const kept = entryOf(id, env);
    const proposal = kept ? removeProposal(id, env) : undefined;
    if (!kept || !proposal) return { action: "pass", id, done: false, refused: `no proposed rule "${id}" in ${proposalsPath(env)}` };
    const undo: ProposalUndo = { action: "pass", id, entry: kept.entry, index: kept.index, proposals: { before: kept.text, after: readText(proposalsPath(env)) } };
    return { action: "pass", id, done: true, proposal, path: proposalsPath(env), undo };
  } catch (err) {
    return { action: "pass", id, done: false, refused: (err as Error).message };
  }
}

/**
 * Switch a proposal's rule between ask and deny (`f` in the pane), in its
 * place in the proposals file, so the choice holds across a restart and `a`
 * then saves the rule with it. Only the rule's `verdict` changes, and which
 * rules in force outrank it at its example (`outrankedBy`), worked out again
 * since deny outranks ask. The replay kept with it counts the same commits
 * either way: its sentence is worded from the verdict when it is drawn. After
 * the terminal check. Refused for an allow rule. Never throws.
 */
export function switchProposalVerdict(id: string, opts: OwnerOpts = {}): VerdictSwitch {
  const env = opts.env ?? process.env;
  const why = (opts.check ?? answerRefusals)();
  if (why.length) return { id, done: false, refused: `writing is off here: ${why.join(", and ")}` };
  try {
    const proposal = readProposals(env).proposals.find((p) => p.rule.id === id);
    if (!proposal) return { id, done: false, refused: `no proposed rule "${id}" in ${proposalsPath(env)}` };
    const from = proposal.rule.verdict;
    const to = switchedVerdict(from);
    if (!to) return { id, done: false, refused: `"${id}" is an allow rule, and only ask and deny switch` };
    const outranked = outrankersAtExample({ ...proposal.rule, verdict: to }, env);
    const found = rewrite(env, (entries, before) => {
      const i = entries.findIndex((e) => entryId(e) === id);
      const entry = entries[i];
      // Gone since it was read: nothing is written.
      if (i < 0 || !isObject(entry) || !isObject(entry.rule)) return { entries, result: false, ...(before !== undefined ? { text: before } : {}) };
      const { outrankedBy: _was, ...rest } = entry;
      entries[i] = {
        ...(outranked === undefined ? entry : rest),
        rule: { ...entry.rule, verdict: to },
        ...(outranked?.length ? { outrankedBy: outranked } : {}),
      };
      return { entries, result: true };
    });
    if (!found) return { id, done: false, refused: `no proposed rule "${id}" in ${proposalsPath(env)}` };
    return { id, done: true, from, to, say: proposal.rule.say };
  } catch (err) {
    return { id, done: false, refused: (err as Error).message };
  }
}

/** Who outranks `rule` at its example now; undefined when that cannot be told (the example is not caught, the rules file does not parse). */
function outrankersAtExample(rule: Rule, env: Env): string[] | undefined {
  try {
    const caught = catchExample(rule);
    return caught ? outrankers({ ...rule, example: caught.example }, loadRules(env).rules, caught.change) : undefined;
  } catch {
    return undefined;
  }
}

/** Two JSON texts that hold the same document, whitespace aside. False when either does not parse. */
function sameJson(a: string | undefined, b: string): boolean {
  if (a === undefined) return false;
  try {
    return JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b));
  } catch {
    return false;
  }
}

export type PutBackOutcome = { action: "take" | "pass"; id: string; done: boolean; refused?: string };

/**
 * Undo a save or a dismiss (`u` in the pane): the proposal's entry goes back
 * into the proposals file, in its place and as it was, and after a save the
 * rule it wrote leaves the rules file through `takeBackRule`, with no entry
 * under `retired`. A file nothing else wrote since the act gets its text from
 * before the act back, byte for byte; one changed since keeps that change.
 * After the terminal check. Refused, with nothing written, when a proposal
 * with that id waits again or (after a save) the rule is no longer in force.
 * Never throws.
 */
export function putBackProposal(undo: ProposalUndo, opts: OwnerOpts = {}): PutBackOutcome {
  const env = opts.env ?? process.env;
  const out = (refused?: string): PutBackOutcome => ({ action: undo.action, id: undo.id, done: !refused, ...(refused ? { refused } : {}) });
  const why = (opts.check ?? answerRefusals)();
  if (why.length) return out(`writing is off here: ${why.join(", and ")}`);
  try {
    if (entryOf(undo.id, env)) return out(`a proposed rule "${undo.id}" waits again already`);
    if (undo.action === "take") {
      if (!loadRules(env).rules.some((r) => r.id === undo.id)) return out(`the rule "${undo.id}" is no longer in force`);
      takeBackRule(undo.id, env, undo.rules);
    }
    rewrite(env, (entries, before) => {
      if (entries.some((e) => entryId(e) === undo.id)) return { entries, result: undefined };
      entries.splice(Math.min(undo.index, entries.length), 0, undo.entry);
      const text = `${JSON.stringify({ proposals: entries }, null, 2)}\n`;
      const exact = before === undo.proposals.after && sameJson(undo.proposals.before, text);
      return { entries, result: undefined, ...(exact ? { text: undo.proposals.before } : {}) };
    });
    return out();
  } catch (err) {
    return out((err as Error).message);
  }
}

/** A proposal in three lines: the rule, who proposed it and why, and the replay. */
export function formatProposal(p: RuleProposal): string {
  const lines = [formatRule(p.rule), `    proposed by ${p.proposedBy}${p.proposedAt ? ` on ${p.proposedAt.slice(0, 10)}` : ""}: ${p.reason || "(no reason given)"}`];
  if (p.replay) {
    const newest = p.replay.newest[0];
    lines.push(`    replay: ${replaySentence(p.rule.verdict, p.replay)}${newest ? `; newest ${newest.sha} ${newest.date} ${newest.subject.slice(0, 60)}` : ""}`);
  } else if (p.replays) lines.push(`    replay: ${replaySentence(p.rule.verdict, p.replays)}`);
  if (p.noReplay) lines.push(`    no replay: ${p.noReplay}`);
  if (p.outrankedBy?.length) lines.push(`    at its example, the rule in force ${p.outrankedBy.join(", ")} outranks it`);
  return lines.join("\n");
}

/** `tdmcli rules proposed`: the proposals waiting. Reads only. */
export function proposedText(env: Env = process.env): string {
  const { path: file, proposals } = readProposals(env);
  if (!proposals.length) return `No proposed rules. (${file})\n`;
  return (
    `${proposals.length} proposed rule${proposals.length === 1 ? "" : "s"} in ${file}, not in force:\n\n` +
    proposals.map(formatProposal).join("\n\n") +
    `\n\nIn the pane each is a row under Waiting: a saves it, x dismisses it, f switches an ask or deny one to the other, u puts the last save or dismiss back.\n` +
    `From a terminal: tdmcli rules take <id> saves one as a rule, tdmcli rules pass <id> dismisses one.\n`
  );
}

/** What the commands need of a terminal. A test passes its own. */
export type OwnerTerminal = {
  /** Why this process may not write. Default: `answerRefusals`. */
  refusals?: () => string[];
  out?: (s: string) => void;
};

/**
 * `tdmcli rules proposed | take <id> | pass <id>`. Returns the exit code.
 * `take` and `pass` are each one explicit command, so neither asks for a y.
 * `runRulesCli` refuses them without a terminal before it calls this, and
 * `takeProposal` and `passProposal` check again. A usage error is thrown as
 * `DecisionsUsageError`, for `runRulesCli` to print with the help.
 */
export async function runProposedCli(sub: "proposed" | "take" | "pass", rest: string[], env: Env, term: OwnerTerminal): Promise<number> {
  const out = term.out ?? ((s: string) => process.stdout.write(s));
  if (sub === "proposed") {
    if (rest.length) throw new DecisionsUsageError(`proposed takes no arguments`);
    out(proposedText(env));
    return 0;
  }
  const [id, ...extra] = rest;
  if (!id || extra.length) throw new DecisionsUsageError(`${sub} takes one proposed rule's id (run \`tdmcli rules proposed\` to see them)`);
  const proposal = readProposals(env).proposals.find((p) => p.rule.id === id);
  if (!proposal) throw new Error(`no proposed rule "${id}" in ${proposalsPath(env)} (run \`tdmcli rules proposed\` to see them)`);
  out(`Proposed rule: ${formatProposal(proposal)}\n`);

  if (sub === "pass") {
    const passed = passProposal(id, { env, check: term.refusals });
    if (!passed.done) throw new Error(`not dismissed: ${passed.refused}`);
    out(`Dismissed proposed rule ${id}. No rule was saved.\n`);
    return 0;
  }

  if (loadRules(env).rules.some((r) => r.id === id)) {
    throw new Error(`a rule in force already has the id "${id}"; retire that one first (tdmcli rules drop ${id}), or dismiss this proposal`);
  }
  const taken = takeProposal(id, { env, check: term.refusals });
  if (!taken.done || !taken.rule) throw new Error(`not saved: ${taken.refused}`);
  const { rule } = taken;
  out(
    `Saved rule ${rule.id} to ${taken.path}.\n` +
      (rule.verdict === "deny"
        ? `A landing that matches it is refused with: "${rule.say}"\n`
        : rule.verdict === "ask"
          ? `A landing that matches it parks with a question for the owner.\n`
          : `It lets that one thing in, in ${(rule.scope.repos ?? []).join(", ")}.\n`)
  );
  return 0;
}
