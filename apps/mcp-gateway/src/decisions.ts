/**
 * The owner's decision rules: load them, validate them, match them against a diff.
 *
 * Rules live OUTSIDE every repo, in `~/.tandem/decisions.json` (or
 * `$TANDEM_DATA_DIR/decisions.json`; `TANDEM_DECISIONS` names the file directly,
 * for tests). A ticket can therefore never loosen a rule in its own diff.
 *
 * A missing file means "no owner rules" and is not an error. A file that exists
 * but is malformed IS an error, and it names the bad rule: a typo must never
 * read as an empty rulebook.
 *
 * Matching is a pure function of the rules and the change. No model call, no IO.
 * The built-in detectors at the end (`detectDecisions`) read git, nothing else.
 *
 * File shape:
 *
 *   { "rules": [ {
 *       "id": "factory-sdk",
 *       "say": "Use the Factory SDK, not the Claude API.",
 *       "verdict": "deny",                       // deny | ask | allow
 *       "scope": { "repos": ["hackathon"], "paths": ["src/**"], "except": ["scripts/**"] },
 *       "match": { "deps": ["@anthropic-ai/sdk"], "imports": [...], "hosts": [...],
 *                  "env": [...], "commands": [...], "paths": [...], "lines": [...], "blocks": [...] },
 *       "example": "import Anthropic from \"@anthropic-ai/sdk\"",   // or { "file", "text" }
 *       "provenance": { "by": "jaxon", "at": "2026-11-21", "ticket": "TDM-8" }
 *   } ] }
 *
 * `lines` is a regex run over each added line. `blocks` is a regex run over each
 * block: a run of added lines in one file with consecutive line numbers, joined
 * with "\n". `.` stops at a line end there as anywhere, so a pattern that spans
 * lines says so (`[\s\S]`). A block hit is placed at the line its match starts on.
 *
 * Which rule wins at one place (one added line, or one changed file):
 * the most specific scope wins first (a rule scoped to paths beats one scoped
 * to repos, which beats an unscoped one), then deny > ask > allow. So an allow
 * rule scoped to one path is an exception there and nowhere else, and among
 * equally scoped rules the stricter verdict holds.
 */
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";

import { readUsage } from "./launch/usage.js";
import { defaultDataDir } from "./up.js";

type Env = Record<string, string | undefined>;

// ── types ───────────────────────────────────────────────────────────────────

export type Verdict = "deny" | "ask" | "allow";
export const VERDICTS: readonly Verdict[] = ["deny", "ask", "allow"];

/**
 * `commands` is part of the rule shape but is never matched against a diff:
 * a command leaves no line in one. It is read by the tool-call hook (slice 2).
 * `models` is not matched against a diff either: it globs the model an agent
 * states (`matchModel`), read at agent_launch, at task_claim and at landing.
 */
export const MATCH_KINDS = ["deps", "imports", "hosts", "env", "commands", "paths", "lines", "blocks", "models"] as const;
export type MatchKind = (typeof MATCH_KINDS)[number];

/**
 * What a usage rule reads (TDM-104): a ticket's workers' totals across its
 * starts, from usage.jsonl (launch/usage.ts). `memoryMb` is the highest peak of
 * any start, `wallMinutes` and `cpuMinutes` are summed over the starts.
 */
export const USAGE_MEASURES = ["memoryMb", "wallMinutes", "cpuMinutes"] as const;
export type UsageMeasure = (typeof USAGE_MEASURES)[number];
/** The limits of a usage rule: the rule matches when a ticket's reading is past any of them. */
export type UsageLimits = Partial<Record<UsageMeasure, number>>;

/** `usage` is not one of MATCH_KINDS: it is an object of limits, not a list of patterns, and never read against a diff. */
export type RuleMatch = Partial<Record<MatchKind, string[]>> & { usage?: UsageLimits };

export type RuleScope = {
  /** Repo names (basename of the repo root) or full paths. Absent: every repo. */
  repos?: string[];
  /** Path globs the rule is limited to. Absent: every path. */
  paths?: string[];
  /** Path globs the rule never applies to. */
  except?: string[];
};

/** The one line the rule must catch. `file` matters for deps (a manifest) and paths. */
export type RuleExample = { file?: string; text: string };

/**
 * Who wrote a rule and when. An answer to a ticket's question names the
 * `ticket`; an answer to a question from `tdmcli check` names the `branch`
 * it was asked on and `from`, what that check compared, instead.
 */
export type Provenance = { by: string; at: string; ticket?: string; branch?: string; from?: "staged" | "worktree" | "range" };

const PROVENANCE_FROM: readonly string[] = ["staged", "worktree", "range"];

export type Rule = {
  id: string;
  say: string;
  verdict: Verdict;
  scope: RuleScope;
  match: RuleMatch;
  example: RuleExample;
  provenance?: Provenance;
};

/** One added line of a diff. `line` is its 1-based number in the new file. */
export type AddedLine = { file: string; line: number; text: string };

export type Change = {
  /** The repo root (or its name), for rules scoped to repos. */
  repo?: string;
  added: AddedLine[];
  /** Every file the change touches (added, modified, deleted, renamed). */
  files: string[];
};

export type Hit = {
  ruleId: string;
  verdict: Verdict;
  /** The owner's sentence. */
  say: string;
  /** `usage` only where a usage rule's example is caught (decisions-cli.ts `catchExample`): a diff never hits one. */
  kind: MatchKind | "usage";
  /** The rule's pattern that matched. */
  pattern: string;
  /** What in the change matched it: a dependency, an import, a host, a name, a path. */
  found: string;
  file: string;
  /** Absent for a `paths` hit, which is about the whole file. */
  line?: number;
  text?: string;
};

export class RulesFileError extends Error {
  constructor(
    message: string,
    readonly file: string,
    readonly ruleId?: string
  ) {
    super(message);
    this.name = "RulesFileError";
  }
}

// ── loading ─────────────────────────────────────────────────────────────────

export function decisionsPath(env: Env = process.env): string {
  const direct = env.TANDEM_DECISIONS?.trim();
  if (direct) return path.resolve(direct);
  return path.join(defaultDataDir(env as NodeJS.ProcessEnv), "decisions.json");
}

/** Read the owner's rules. A missing file is an empty rulebook; a bad one throws. */
export function loadRules(env: Env = process.env): { path: string; rules: Rule[] } {
  const file = decisionsPath(env);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { path: file, rules: [] };
    throw new RulesFileError(`${file}: cannot read: ${(err as Error).message}`, file);
  }
  return { path: file, rules: parseRules(raw, file) };
}

const RULE_KEYS = new Set(["id", "say", "verdict", "scope", "match", "example", "provenance"]);
const SCOPE_KEYS = new Set(["repos", "paths", "except"]);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** Parse and validate a rules file's text. Throws a RulesFileError naming the bad rule. */
export function parseRules(text: string, file = "decisions.json"): Rule[] {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new RulesFileError(`${file}: not valid JSON: ${(err as Error).message}`, file);
  }
  if (!isObject(doc) || !Array.isArray(doc.rules)) {
    throw new RulesFileError(`${file}: expected an object with a "rules" array`, file);
  }

  const seen = new Set<string>();
  return doc.rules.map((entry, i) => {
    const name = isObject(entry) && nonEmpty(entry.id) ? `rule "${entry.id}"` : `rule #${i + 1}`;
    const ruleId = isObject(entry) && nonEmpty(entry.id) ? entry.id : undefined;
    const bad = (msg: string): never => {
      throw new RulesFileError(`${file}: ${name}: ${msg}`, file, ruleId);
    };
    if (!isObject(entry)) return bad("must be an object");
    for (const key of Object.keys(entry)) if (!RULE_KEYS.has(key)) bad(`unknown key "${key}"`);

    if (!nonEmpty(entry.id)) bad(`"id" must be a non-empty string`);
    const id = (entry.id as string).trim();
    if (seen.has(id)) bad(`duplicate id`);
    seen.add(id);
    if (!nonEmpty(entry.say)) bad(`"say" must be the owner's sentence`);
    if (!VERDICTS.includes(entry.verdict as Verdict)) bad(`"verdict" must be deny, ask or allow`);

    const strings = (v: unknown, where: string): string[] => {
      if (!Array.isArray(v) || !v.every(nonEmpty)) bad(`${where} must be a list of non-empty strings`);
      return (v as string[]).map((s) => s.trim());
    };

    const scope: RuleScope = {};
    if (entry.scope !== undefined) {
      if (!isObject(entry.scope)) bad(`"scope" must be an object`);
      const s = entry.scope as Record<string, unknown>;
      for (const key of Object.keys(s)) if (!SCOPE_KEYS.has(key)) bad(`unknown scope key "${key}"`);
      if (s.repos !== undefined) scope.repos = strings(s.repos, "scope.repos");
      if (s.paths !== undefined) scope.paths = strings(s.paths, "scope.paths");
      if (s.except !== undefined) scope.except = strings(s.except, "scope.except");
    }

    if (!isObject(entry.match)) bad(`"match" must be an object`);
    const m = entry.match as Record<string, unknown>;
    const match: RuleMatch = {};
    for (const key of Object.keys(m)) {
      if (key === "usage") {
        if (!isObject(m.usage)) bad(`match.usage must be an object of limits, like { "wallMinutes": 30 }`);
        const limits: UsageLimits = {};
        for (const [measure, value] of Object.entries(m.usage as Record<string, unknown>)) {
          if (!(USAGE_MEASURES as readonly string[]).includes(measure)) bad(`unknown usage measure "${measure}" (use ${USAGE_MEASURES.join(", ")})`);
          if (typeof value !== "number" || !Number.isFinite(value) || value < 0) bad(`match.usage.${measure} must be a number, 0 or more`);
          limits[measure as UsageMeasure] = value as number;
        }
        if (!Object.keys(limits).length) bad(`match.usage names no limit`);
        match.usage = limits;
        continue;
      }
      if (!(MATCH_KINDS as readonly string[]).includes(key)) {
        bad(`unknown match kind "${key}" (use ${[...MATCH_KINDS, "usage"].join(", ")})`);
      }
      const list = strings(m[key], `match.${key}`);
      if (key === "lines" || key === "blocks") {
        for (const re of list) {
          try {
            new RegExp(re);
          } catch (err) {
            bad(`match.${key} has a bad regex ${JSON.stringify(re)}: ${(err as Error).message}`);
          }
        }
      }
      if (list.length) match[key as MatchKind] = list;
    }
    if (Object.keys(match).length === 0) bad(`"match" names nothing to match`);
    // A model rule is about who writes, not about a line or a file: it names models only, in every path.
    if (match.models) {
      if (Object.keys(match).length > 1) bad(`a "models" rule names models only; put the other patterns in a rule of their own`);
      if (scope.paths || scope.except) bad(`a "models" rule has no paths: it is read for an agent, not for a file`);
    }
    // A usage rule is about what a ticket's workers used, read at landing, not about a line or a file.
    if (match.usage) {
      if (Object.keys(match).length > 1) bad(`a "usage" rule names usage only; put the other patterns in a rule of their own`);
      if (scope.paths || scope.except) bad(`a "usage" rule has no paths: it is read for a ticket, not for a file`);
    }

    let example: RuleExample;
    if (nonEmpty(entry.example)) example = { text: entry.example };
    else if (isObject(entry.example) && nonEmpty(entry.example.text)) {
      if (entry.example.file !== undefined && !nonEmpty(entry.example.file)) {
        bad(`"example.file" must be a non-empty string`);
      }
      example = { text: entry.example.text, ...(entry.example.file ? { file: entry.example.file as string } : {}) };
    } else return bad(`"example" must be the one line this rule must catch`);

    let provenance: Provenance | undefined;
    if (entry.provenance !== undefined) {
      const p = entry.provenance;
      if (!isObject(p) || !nonEmpty(p.by) || !nonEmpty(p.at)) bad(`"provenance" needs "by" and "at"`);
      const pv = p as Record<string, unknown>;
      if (pv.ticket !== undefined && !nonEmpty(pv.ticket)) bad(`"provenance.ticket" must be a string`);
      if (pv.branch !== undefined && !nonEmpty(pv.branch)) bad(`"provenance.branch" must be a string`);
      if (pv.from !== undefined && !PROVENANCE_FROM.includes(pv.from as string)) bad(`"provenance.from" must be staged, worktree or range`);
      provenance = {
        by: pv.by as string,
        at: pv.at as string,
        ...(pv.ticket ? { ticket: pv.ticket as string } : {}),
        ...(pv.branch ? { branch: pv.branch as string } : {}),
        ...(pv.from ? { from: pv.from as Provenance["from"] } : {}),
      };
    }

    return {
      id,
      say: (entry.say as string).trim(),
      verdict: entry.verdict as Verdict,
      scope,
      match,
      example,
      ...(provenance ? { provenance } : {}),
    };
  });
}

// ── patterns ────────────────────────────────────────────────────────────────

const escape = (s: string) => s.replace(/[.+^${}()|[\]\\?*]/g, "\\$&");

/** A name pattern: `*` stands for any run of characters. */
function nameRe(pattern: string, flags = ""): RegExp {
  return new RegExp(`^${pattern.split("*").map(escape).join(".*")}$`, flags);
}

/**
 * A path glob: `**` crosses directories, `*` and `?` do not. A glob with no
 * slash matches the file's name in any directory; a trailing slash means the
 * whole directory.
 */
export function pathMatches(glob: string, file: string): boolean {
  let g = glob.replace(/^\.\//, "");
  if (g.endsWith("/")) g += "**";
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") {
      if (g[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += escape(c);
  }
  const rx = new RegExp(`^${re}$`);
  return rx.test(file) || (!g.includes("/") && rx.test(path.posix.basename(file)));
}

// What a line adds, per kind. Each extractor returns the names found in it.

/** Dependency names a line adds to a manifest, keyed by the manifest's file name. */
function depsIn(file: string, text: string): string[] {
  const base = path.posix.basename(file).toLowerCase();
  const one = (re: RegExp) => {
    const m = re.exec(text);
    return m ? [m[1]] : [];
  };
  if (base === "package.json") return one(/^\s*"([^"]+)"\s*:\s*"/);
  if (/^requirements.*\.(txt|in)$/.test(base)) return one(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/);
  if (base === "pyproject.toml") {
    return one(/^\s*"([A-Za-z0-9][A-Za-z0-9._-]*)/).concat(one(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*=/));
  }
  if (base === "go.mod") return one(/^\s*(?:require\s+)?([A-Za-z0-9._~-]+\.[A-Za-z]+\/\S+)\s+v\d/);
  if (base === "cargo.toml") return one(/^\s*([A-Za-z0-9_-]+)\s*=/);
  if (base === "gemfile") return one(/^\s*gem\s+["']([^"']+)["']/);
  return [];
}

/** Module specifiers a line imports, in JS/TS, Python and Go. */
function importsIn(file: string, text: string): string[] {
  const out: string[] = [];
  for (const re of [
    /\bfrom\s+["']([^"']+)["']/g,
    /\bimport\s*\(?\s*["']([^"']+)["']/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ]) {
    for (const m of text.matchAll(re)) out.push(m[1]);
  }
  const py = /^\s*import\s+([\w.]+(?:\s*,\s*[\w.]+)*)/.exec(text);
  if (py) out.push(...py[1].split(",").map((s) => s.trim()));
  const pyFrom = /^\s*from\s+([\w.]+)\s+import\b/.exec(text);
  if (pyFrom) out.push(pyFrom[1]);
  if (file.endsWith(".go")) {
    const go = /^\s*(?:import\s+)?(?:[\w.]+\s+)?"([^"]+)"\s*$/.exec(text);
    if (go) out.push(go[1]);
  }
  return out;
}

/** An import matches a pattern exactly, or as a subpath (`pkg/sub`, `pkg.sub`). */
function importMatches(pattern: string, spec: string): boolean {
  return nameRe(pattern).test(spec) || spec.startsWith(`${pattern}/`) || spec.startsWith(`${pattern}.`);
}

/** A host pattern found anywhere in the line, as a whole host name. `*.x.com` covers subdomains. */
function hostRe(pattern: string): RegExp {
  const p = pattern.toLowerCase();
  const body = p.startsWith("*.")
    ? `(?:[a-z0-9-]+\\.)+${escape(p.slice(2))}`
    : p.split("*").map(escape).join("[a-z0-9.-]*");
  return new RegExp(`(?<![a-z0-9.-])(${body})(?![a-z0-9-])(?!\\.[a-z0-9])`, "i");
}

/** An env var name found anywhere in the line, as a whole identifier. */
function envRe(pattern: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_])(${pattern.split("*").map(escape).join("[A-Za-z0-9_]*")})(?![A-Za-z0-9_])`);
}

/** One block of a change: a run of added lines in one file with consecutive line numbers, in order. */
export type AddedBlock = { file: string; lines: AddedLine[] };

/**
 * The blocks of a change's added lines. A line whose number does not follow the
 * one before it in the same file starts a new block, so two hunks with any line
 * between them are never one block.
 */
export function addedBlocks(added: readonly AddedLine[]): AddedBlock[] {
  const byFile = new Map<string, AddedLine[]>();
  for (const l of added) byFile.set(l.file, [...(byFile.get(l.file) ?? []), l]);
  const out: AddedBlock[] = [];
  for (const [file, lines] of byFile) {
    let run: AddedLine[] = [];
    for (const l of [...lines].sort((a, b) => a.line - b.line)) {
      if (run.length && l.line !== run[run.length - 1].line + 1) {
        out.push({ file, lines: run });
        run = [];
      }
      run.push(l);
    }
    if (run.length) out.push({ file, lines: run });
  }
  return out;
}

/** What a block match shows: its first line, and "…" when it goes on past it. */
const blockFound = (matched: string) => {
  const cut = matched.indexOf("\n");
  return cut < 0 ? matched : `${matched.slice(0, cut)}…`;
};

/**
 * Every place in the block where one of the rule's `blocks` patterns starts a
 * match, keyed by the line it starts on. At one line the first pattern wins.
 */
function matchBlock(rule: Rule, block: AddedBlock): Map<AddedLine, Pick<Hit, "kind" | "pattern" | "found">> {
  const out = new Map<AddedLine, Pick<Hit, "kind" | "pattern" | "found">>();
  const text = block.lines.map((l) => l.text).join("\n");
  const starts: number[] = [];
  let at = 0;
  for (const l of block.lines) {
    starts.push(at);
    at += l.text.length + 1;
  }
  const lineAt = (index: number) => {
    let i = 0;
    while (i + 1 < starts.length && starts[i + 1] <= index) i++;
    return block.lines[i];
  };
  for (const pattern of rule.match.blocks ?? []) {
    for (const m of text.matchAll(new RegExp(pattern, "g"))) {
      const l = lineAt(m.index ?? 0);
      if (!out.has(l)) out.set(l, { kind: "blocks", pattern, found: blockFound(m[0]) });
    }
  }
  return out;
}

/** The block hits of each rule with `blocks` patterns, in the files in its scope, by the added line each starts on. */
function blockHits(rules: Rule[], change: Change): Map<Rule, Map<AddedLine, Pick<Hit, "kind" | "pattern" | "found">>> {
  const out = new Map<Rule, Map<AddedLine, Pick<Hit, "kind" | "pattern" | "found">>>();
  const withBlocks = rules.filter((r) => r.match.blocks?.length);
  if (!withBlocks.length) return out;
  const blocks = addedBlocks(change.added);
  for (const rule of withBlocks) {
    const found = new Map<AddedLine, Pick<Hit, "kind" | "pattern" | "found">>();
    for (const b of blocks) {
      if (!inScope(rule, b.file, change.repo)) continue;
      for (const [l, m] of matchBlock(rule, b)) found.set(l, m);
    }
    if (found.size) out.set(rule, found);
  }
  return out;
}

/** The first thing on this line the rule's `kind` patterns match, if any. */
function matchLine(rule: Rule, l: AddedLine): Pick<Hit, "kind" | "pattern" | "found"> | undefined {
  const { match } = rule;
  for (const pattern of match.deps ?? []) {
    const found = depsIn(l.file, l.text).find((d) => nameRe(pattern, "i").test(d));
    if (found) return { kind: "deps", pattern, found };
  }
  for (const pattern of match.imports ?? []) {
    const found = importsIn(l.file, l.text).find((s) => importMatches(pattern, s));
    if (found) return { kind: "imports", pattern, found };
  }
  for (const pattern of match.hosts ?? []) {
    const m = hostRe(pattern).exec(l.text);
    if (m) return { kind: "hosts", pattern, found: m[1] };
  }
  for (const pattern of match.env ?? []) {
    const m = envRe(pattern).exec(l.text);
    if (m) return { kind: "env", pattern, found: m[1] };
  }
  for (const pattern of match.lines ?? []) {
    const m = new RegExp(pattern).exec(l.text);
    if (m) return { kind: "lines", pattern, found: m[0] };
  }
  return undefined;
}

// ── matching ────────────────────────────────────────────────────────────────

/** A rule scoped to repos applies only when the change names one of them. */
/** The rule applies in this repo: unscoped, or scoped to it by path or folder name. */
export function repoInScope(rule: Pick<Rule, "scope">, repo: string | undefined): boolean {
  const { repos } = rule.scope;
  if (!repos) return true;
  if (!repo) return false;
  const name = path.basename(repo);
  return repos.some((r) => r === repo || nameRe(r).test(name));
}

/** The deny and ask rules that apply in this repo (unscoped, or scoped to it), deny first. */
export function rulesForRepo(rules: Rule[], repo: string | undefined): Rule[] {
  const live = rules.filter((r) => r.verdict !== "allow" && repoInScope(r, repo));
  return [...live.filter((r) => r.verdict === "deny"), ...live.filter((r) => r.verdict === "ask")];
}

function inScope(rule: Rule, file: string, repo: string | undefined): boolean {
  const { paths, except } = rule.scope;
  if (!repoInScope(rule, repo)) return false;
  if (paths && !paths.some((g) => pathMatches(g, file))) return false;
  if (except && except.some((g) => pathMatches(g, file))) return false;
  return true;
}

/**
 * The rules a landing reads for this change: in scope for at least one file it
 * touches (repo, paths, except). A model rule is read for the agent, not the
 * diff, so it is not one of them, and neither is a usage rule, read for the ticket.
 */
export function rulesInScope(rules: Rule[], change: Change): Rule[] {
  return rules.filter((r) => !isModelRule(r) && !isUsageRule(r) && change.files.some((f) => inScope(r, f, change.repo)));
}

/** Higher is more specific: scoped to paths beats scoped to repos beats unscoped. */
const specificity = (rule: Rule) => (rule.scope.paths ? 2 : 0) + (rule.scope.repos ? 1 : 0);

const STRENGTH: Record<Verdict, number> = { deny: 3, ask: 2, allow: 1 };

/** The rules that win at one place: the most specific scope, then deny > ask > allow. */
function winners<T extends { rule: Rule }>(candidates: T[]): T[] {
  if (!candidates.length) return [];
  const top = Math.max(...candidates.map((c) => specificity(c.rule)));
  const level = candidates.filter((c) => specificity(c.rule) === top);
  const strongest = Math.max(...level.map((c) => STRENGTH[c.rule.verdict]));
  return level.filter((c) => STRENGTH[c.rule.verdict] === strongest);
}

/**
 * Match rules against a change. Pure: no IO, no model.
 *
 * Returns the winning hits at each place (an added line, or a changed file for
 * `paths` rules), in the order of the change. A `blocks` hit is at the line its
 * match starts on. At one place the most specific
 * scope wins, then deny > ask > allow; several rules that tie all come back.
 * An `allow` hit means an owner exception won there: the gate ignores it, and
 * a caller can use it to silence a built-in detector at the same place.
 */
export function matchRules(rules: Rule[], change: Change): Hit[] {
  const hits: Hit[] = [];
  const blocks = blockHits(rules, change);
  const settle = (candidates: { rule: Rule; hit: Hit }[]) => {
    for (const c of winners(candidates)) hits.push(c.hit);
  };

  for (const file of change.files) {
    const candidates: { rule: Rule; hit: Hit }[] = [];
    for (const rule of rules) {
      if (!inScope(rule, file, change.repo)) continue;
      const pattern = rule.match.paths?.find((g) => pathMatches(g, file));
      if (pattern) {
        candidates.push({
          rule,
          hit: { ruleId: rule.id, verdict: rule.verdict, say: rule.say, kind: "paths", pattern, found: file, file },
        });
      }
    }
    settle(candidates);
  }

  for (const l of change.added) {
    const candidates: { rule: Rule; hit: Hit }[] = [];
    for (const rule of rules) {
      if (!inScope(rule, l.file, change.repo)) continue;
      const m = matchLine(rule, l) ?? blocks.get(rule)?.get(l);
      if (m) {
        candidates.push({
          rule,
          hit: { ruleId: rule.id, verdict: rule.verdict, say: rule.say, ...m, file: l.file, line: l.line, text: l.text },
        });
      }
    }
    settle(candidates);
  }
  return hits;
}

/** The verdict a set of hits adds up to: deny > ask > allow. Undefined when there are none. */
export function strongestVerdict(hits: { verdict: Verdict }[]): Verdict | undefined {
  let best: Verdict | undefined;
  for (const h of hits) if (!best || STRENGTH[h.verdict] > STRENGTH[best]) best = h.verdict;
  return best;
}

// ── models ──────────────────────────────────────────────────────────────────
//
// A rule with `match.models` globs the model string an agent states (`*` is
// any run of characters, case ignored): the `model` of an agent_launch, the
// model the claiming agent gave canvas_connect, and at landing the same read
// for the claim holder. One function decides all three, so they never differ.
//
// Among the model rules that apply in the repo and match the model: a deny
// holds; else an allow lets it in (it answers an ask, and silences nothing
// else); else an ask. An agent that stated no model is `unknown`: any deny
// model rule in scope holds it (`model_unknown`), and no glob is matched
// against the word "unknown".

/** What the model rules make of one stated model. Undefined: no model rule applies. */
export type ModelCatch = {
  verdict: Verdict;
  /** Only on a deny: the model matched a deny rule, or no model was stated and a deny rule exists. */
  refusal?: "model_denied" | "model_unknown";
  rule: Rule;
  /** The rule's glob that matched; absent for `model_unknown`. */
  pattern?: string;
  /** The model as stated, or `unknown`. */
  model: string;
};

/** Is this a model rule? */
export const isModelRule = (rule: Rule) => !!rule.match.models?.length;

/** A model as stated, or undefined for none (empty, or the word `unknown` the trailers write). */
export function statedModelName(model: string | undefined | null): string | undefined {
  const m = (model ?? "").trim();
  return m && m.toLowerCase() !== "unknown" ? m : undefined;
}

/** The model rules' verdict for `model` in `repo` (its main checkout, for rules scoped to repos). Pure. */
export function matchModel(rules: Rule[], model: string | undefined | null, repo?: string): ModelCatch | undefined {
  const live = rules.filter((r) => isModelRule(r) && repoInScope(r, repo));
  if (!live.length) return undefined;
  const stated = statedModelName(model);
  if (!stated) {
    const deny = live.find((r) => r.verdict === "deny");
    return deny ? { verdict: "deny", refusal: "model_unknown", rule: deny, model: "unknown" } : undefined;
  }
  const hits = live
    .map((rule) => ({ rule, pattern: rule.match.models!.find((p) => nameRe(p, "i").test(stated)) }))
    .filter((h): h is { rule: Rule; pattern: string } => !!h.pattern);
  for (const verdict of ["deny", "allow", "ask"] as const) {
    const h = hits.find((x) => x.rule.verdict === verdict);
    if (h) return { verdict, ...(verdict === "deny" ? { refusal: "model_denied" as const } : {}), rule: h.rule, pattern: h.pattern, model: stated };
  }
  return undefined;
}

/** One plain line for a deny, the one an agent reads: the owner's sentence and what it caught. */
export function modelRefusalReason(c: ModelCatch, what: string): string {
  return c.refusal === "model_unknown"
    ? `The owner's rule ${c.rule.id} holds ${what}: "${c.rule.say}" No model was stated, so it cannot be shown to pass.`
    : `The owner's rule ${c.rule.id} refuses ${what} by model ${c.model}: "${c.rule.say}"`;
}

// ── usage ───────────────────────────────────────────────────────────────────
//
// A rule with `match.usage` reads what a ticket's workers used (TDM-104): the
// lines of usage.jsonl (launch/usage.ts) for that ticket, one per start, plus
// the start still running at landing when its live numbers can be found. Their
// totals are the reading: wall and CPU minutes summed over the starts, memory
// the highest peak of any start. The rule matches when the reading is past any
// of its limits (strictly more). Pure: the caller reads the files.
//
// Among the usage rules that apply in the repo and match: the most specific
// scope wins (scoped to repos beats unscoped), then deny > ask > allow, as for
// a diff. A ticket with no usage record is not held: there is no reading.

/** Is this a usage rule? */
export const isUsageRule = (rule: Rule) => !!rule.match.usage && Object.keys(rule.match.usage).length > 0;

/** One start of a ticket, as usage.jsonl (or a live file) records it. Only these fields are read. */
export type UsageRun = { kind?: string; ticketId?: string; taskId?: string; wallSec: number; cpuSec: number; peakRssMb: number };

/** A ticket's totals across its starts. */
export type UsageReading = {
  /** The ticket as a line names it: its ticket id, else the first 8 of its task id. */
  ticket: string;
  /** How many starts were added up. */
  starts: number;
  wallMinutes: number;
  cpuMinutes: number;
  /** The highest peak of any start. */
  memoryMb: number;
};

/** What the usage rules make of a reading. Undefined: no usage rule applies and matches. */
export type UsageCatch = {
  verdict: Verdict;
  rule: Rule;
  /** The first of the rule's limits the reading is past. */
  measure: UsageMeasure;
  limit: number;
  value: number;
  reading: UsageReading;
  /** One plain line: `TDM-41 ran 47 min, rule slow-ticket asks past 30 min`. */
  text: string;
};

const USAGE_NAMES: Record<string, UsageMeasure> = {
  wall: "wallMinutes",
  wallminutes: "wallMinutes",
  time: "wallMinutes",
  cpu: "cpuMinutes",
  cpuminutes: "cpuMinutes",
  memory: "memoryMb",
  memorymb: "memoryMb",
  mem: "memoryMb",
  rss: "memoryMb",
};

/** An amount in the measure's own unit: minutes for wall and CPU (`s`, `m`, `h`), MB for memory (`mb`, `gb`). Undefined: not one. */
function usageAmount(measure: UsageMeasure, number: string, unit: string): number | undefined {
  const n = Number(number);
  if (!Number.isFinite(n) || n < 0) return undefined;
  const u = unit.toLowerCase();
  if (measure === "memoryMb") {
    if (u === "" || u === "m" || u === "mb") return n;
    if (u === "g" || u === "gb") return n * 1024;
    return undefined;
  }
  if (u === "" || u === "m" || u === "min" || u === "mins") return n;
  if (u === "s" || u === "sec") return n / 60;
  if (u === "h" || u === "hr" || u === "hrs") return n * 60;
  return undefined;
}

const USAGE_TEXT = /^\s*([A-Za-z]+)\s*(>|=|:|\s)\s*(\d+(?:\.\d+)?)\s*([A-Za-z]*)\s*$/;

/**
 * A usage limit as the owner types it: `wall>30m`, `cpu>20m`, `memory>4g`,
 * `memory>4096mb`, `wallMinutes>30`. Wall and CPU default to minutes, memory
 * to MB. Undefined when the text is not one.
 */
export function parseUsageLimit(text: string): { measure: UsageMeasure; limit: number } | undefined {
  const m = USAGE_TEXT.exec(text);
  if (!m || m[2] !== ">") return undefined;
  const measure = USAGE_NAMES[m[1].toLowerCase()];
  if (!measure) return undefined;
  const limit = usageAmount(measure, m[3], m[4]);
  return limit === undefined ? undefined : { measure, limit };
}

/** A reading as a usage rule's example states it: `wall 47m`, `cpu=31m`, `memory 5g`. Undefined when the text is not one. */
export function parseUsageExample(text: string): { measure: UsageMeasure; value: number } | undefined {
  const m = USAGE_TEXT.exec(text);
  if (!m || m[2] === ">") return undefined;
  const measure = USAGE_NAMES[m[1].toLowerCase()];
  if (!measure) return undefined;
  const value = usageAmount(measure, m[3], m[4]);
  return value === undefined ? undefined : { measure, value };
}

/** A number with at most one decimal: 47, 30.5. */
const usageNumber = (n: number) => String(Math.round(n * 10) / 10);

/** A limit back as the owner types it: `wall>30m`, `cpu>20m`, `memory>4096mb`. */
export function usageLimitText(measure: UsageMeasure, limit: number): string {
  return measure === "memoryMb" ? `memory>${usageNumber(limit)}mb` : `${measure === "wallMinutes" ? "wall" : "cpu"}>${usageNumber(limit)}m`;
}

/** A reading as an example states it: `wall 47m`, `cpu 31m`, `memory 5120mb`. */
export function usageReadingText(measure: UsageMeasure, value: number): string {
  return measure === "memoryMb" ? `memory ${usageNumber(value)}mb` : `${measure === "wallMinutes" ? "wall" : "cpu"} ${usageNumber(value)}m`;
}

/** A rule's limits in plain words, one entry each: `more than 30 min of wall time in all`. */
export function usageWords(limits: UsageLimits): string[] {
  const out: string[] = [];
  for (const measure of USAGE_MEASURES) {
    const n = limits[measure];
    if (n === undefined) continue;
    if (measure === "wallMinutes") out.push(`a ticket's workers running more than ${usageNumber(n)} min in all`);
    else if (measure === "cpuMinutes") out.push(`a ticket's workers using more than ${usageNumber(n)} min of CPU in all`);
    else out.push(`a ticket's worker peaking above ${usageNumber(n)} MB of memory`);
  }
  return out;
}

const sameText = (a: string | undefined, b: string | undefined) => !!a?.trim() && !!b?.trim() && a.trim().toUpperCase() === b.trim().toUpperCase();

/**
 * A ticket's reading: the totals of its runs (lines of kind `task`, or with no
 * kind, whose task id or ticket id is the ticket's). Undefined when none is.
 */
export function ticketUsage(runs: readonly UsageRun[], ticket: { taskId?: string; ticketId?: string }): UsageReading | undefined {
  const mine = runs.filter(
    (r) => (r.kind === undefined || r.kind === "task") && ((!!ticket.taskId && r.taskId === ticket.taskId) || sameText(r.ticketId, ticket.ticketId))
  );
  if (!mine.length) return undefined;
  const ticketName = ticket.ticketId?.trim() || mine.find((r) => r.ticketId?.trim())?.ticketId?.trim() || (ticket.taskId ?? "").slice(0, 8) || "the ticket";
  return {
    ticket: ticketName,
    starts: mine.length,
    wallMinutes: mine.reduce((t, r) => t + Math.max(0, r.wallSec), 0) / 60,
    cpuMinutes: mine.reduce((t, r) => t + Math.max(0, r.cpuSec), 0) / 60,
    memoryMb: mine.reduce((t, r) => Math.max(t, r.peakRssMb), 0),
  };
}

const USAGE_VERB: Record<Verdict, string> = { deny: "refuses", ask: "asks", allow: "allows" };

/** `TDM-41 ran 47 min, rule slow-ticket asks past 30 min`. */
function usageSentence(rule: Rule, measure: UsageMeasure, value: number, limit: number, ticket: string): string {
  const verb = USAGE_VERB[rule.verdict];
  if (measure === "memoryMb") return `${ticket} peaked at ${usageNumber(value)} MB, rule ${rule.id} ${verb} past ${usageNumber(limit)} MB`;
  if (measure === "cpuMinutes") return `${ticket} used ${usageNumber(value)} min of CPU, rule ${rule.id} ${verb} past ${usageNumber(limit)} min`;
  return `${ticket} ran ${usageNumber(value)} min, rule ${rule.id} ${verb} past ${usageNumber(limit)} min`;
}

/** The first of the rule's limits the reading is past, in USAGE_MEASURES order. */
function pastLimit(rule: Rule, reading: Pick<UsageReading, UsageMeasure>): { measure: UsageMeasure; limit: number; value: number } | undefined {
  for (const measure of USAGE_MEASURES) {
    const limit = rule.match.usage?.[measure];
    if (limit !== undefined && reading[measure] > limit) return { measure, limit, value: reading[measure] };
  }
  return undefined;
}

/** The usage rules' verdict on a ticket's reading in `repo` (its main checkout, for rules scoped to repos). Pure. */
export function matchUsage(rules: Rule[], reading: UsageReading | undefined, repo?: string): UsageCatch | undefined {
  if (!reading) return undefined;
  const candidates = rules
    .filter((r) => isUsageRule(r) && repoInScope(r, repo))
    .flatMap((rule) => {
      const past = pastLimit(rule, reading);
      return past ? [{ rule, ...past }] : [];
    });
  const [c] = winners(candidates);
  if (!c) return undefined;
  return { verdict: c.rule.verdict, rule: c.rule, measure: c.measure, limit: c.limit, value: c.value, reading, text: usageSentence(c.rule, c.measure, c.value, c.limit, reading.ticket) };
}

/** Every line of usage.jsonl in the data dir `env` names, as runs. No file is none. Never throws. */
export function readUsageRuns(env: Env = process.env): UsageRun[] {
  return readUsage(env);
}

/** Does a usage rule catch its own example (`wall 47m`)? The reading it caught, or undefined. */
export function usageExampleCaught(rule: Rule): { measure: UsageMeasure; value: number } | undefined {
  const ex = parseUsageExample(rule.example.text);
  if (!ex) return undefined;
  const limit = rule.match.usage?.[ex.measure];
  return limit !== undefined && ex.value > limit ? ex : undefined;
}

/**
 * A usage rule over every ticket usage.jsonl records: how many it would have
 * held, and those tickets' lines, newest first. This is its replay: a usage
 * rule reads no diff, so there is no git history to read it over.
 */
export function replayUsage(rule: Rule, runs: readonly UsageRun[]): { tickets: number; caught: string[] } {
  const keys: string[] = [];
  for (const r of runs) {
    if (r.kind !== undefined && r.kind !== "task") continue;
    const key = r.ticketId?.trim().toUpperCase() || r.taskId;
    if (key && !keys.includes(key)) keys.push(key);
  }
  const caught: string[] = [];
  for (const key of [...keys].reverse()) {
    const reading = ticketUsage(runs, /^[0-9a-f-]{36}$/i.test(key) ? { taskId: key } : { ticketId: key });
    const c = reading ? matchUsage([{ ...rule, scope: {} }], reading) : undefined;
    if (c) caught.push(c.text);
  }
  return { tickets: keys.length, caught };
}

// ── ticket text ─────────────────────────────────────────────────────────────
//
// The same rules over a ticket's prose at proposal, before any code exists.
// This is an early warning; the landing gate is the one that holds. Prose has
// no manifest, no import statement and no file, so each kind reads as a name:
//
//   deps, imports  a whole name in the text (`@scope/pkg`, `supabase`,
//                  `github.com/x/y`), ignoring case and a trailing `@version`
//   hosts, env     the host or variable name anywhere in the text, as in a diff
//
// `paths` and `commands` are not read: a path a ticket mentions is not a file
// the change touches. Nor is `blocks`: prose is not a block of added code. Nor
// is `lines`: a regex written for code is not read against prose, where a quoted
// sentence or a word in a description matches it by accident. A rule whose only
// patterns are `lines` never holds a ticket; the landing gate still reads it
// against every added line of the diff.
//
// Where a rule is in force. A ticket has no diff, so the paths its text names
// (`pathsNamedIn`) stand in for the files it will change. Each line of the text
// is settled once per named path, as if it were a line added to that file: the
// rule's `scope.paths` and `scope.except` are read against the path, and
// precedence is the same as in a diff. A ticket that names no path is settled
// once with no file, where a rule that has `scope.paths` is not in force. So:
//
//   - a deny or ask rule limited to a folder is read only in a ticket that
//     names a path in that folder (and outside its `except`);
//   - a rule with `scope.except` and no `scope.paths` is read unless every
//     path the ticket names is inside `except`;
//   - an allow limited to a folder wins over a broader deny or ask only at the
//     named paths inside it, so it silences the broader rule only when every
//     path the ticket names is inside it, and never in a ticket that names none;
//   - a rule with neither is read in every ticket.
//
// The landing gate reads the diff and is not affected by any of this.

/** A rule hit in ticket text. `text` is the line of the ticket it was found in. */
export type TextHit = Omit<Hit, "file" | "line"> & { text: string };

const NAME_TOKEN = /[A-Za-z0-9@][A-Za-z0-9@/._-]*/g;

type Named = { name: string; at: number };

/** The package-like names in a line of prose, with where each starts. */
function namesIn(line: string): Named[] {
  return [...line.matchAll(NAME_TOKEN)]
    .map((m) => ({ name: m[0].replace(/(?<=.)@[^@/]*$/, "").replace(/[./_-]+$/, ""), at: m.index ?? 0 }))
    .filter((n) => n.name);
}

/**
 * A plain word such as `requests` or `redis` is also English. In prose it counts
 * as a package name only when the text treats it as one: in backticks, written
 * with a capital (`Supabase`), right after a verb that brings a thing in (`add`,
 * `install`, `use`, ...), in an install command, or in a sentence that names a
 * manifest. "failed requests" is none of these.
 */
function namedAsPackage(line: string, n: Named): boolean {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(n.name)) return true;
  if (line[n.at - 1] === "`" || /[A-Z]/.test(n.name)) return true;
  if (TRIGGER_BEFORE.test(line.slice(Math.max(0, n.at - 40), n.at))) return true;
  const clause = clauseAround(line, n.at);
  return MANIFEST_NAME.test(clause) || new RegExp(INSTALL_CMD.source, "i").test(clause);
}

function matchProse(rule: Rule, line: string, names: Named[]): Pick<Hit, "kind" | "pattern" | "found"> | undefined {
  const { match } = rule;
  // A thing named to take it out is not a thing being added; a `Check:` line is a command, not a plan.
  const adds = (at: number) => !removedAt(line, at);
  const prose = !notPlan(line);
  const named = prose ? names.filter((n) => adds(n.at) && namedAsPackage(line, n)) : [];
  for (const pattern of match.deps ?? []) {
    const found = named.find((n) => nameRe(pattern, "i").test(n.name));
    if (found) return { kind: "deps", pattern, found: found.name };
  }
  for (const pattern of match.imports ?? []) {
    const found = named.find((n) => importMatches(pattern.toLowerCase(), n.name.toLowerCase()));
    if (found) return { kind: "imports", pattern, found: found.name };
  }
  for (const pattern of match.hosts ?? []) {
    const m = new RegExp(hostRe(pattern).source, "gi");
    for (const hit of line.matchAll(m)) if (adds(hit.index ?? 0)) return { kind: "hosts", pattern, found: hit[1] };
  }
  for (const pattern of match.env ?? []) {
    const m = new RegExp(envRe(pattern).source, "g");
    for (const hit of line.matchAll(m)) if (adds(hit.index ?? 0)) return { kind: "env", pattern, found: hit[1] };
  }
  // `lines` is not read here: see the note above (a regex written for code).
  return undefined;
}

/** At most `max` characters of the line, centred on what was found. */
function excerpt(line: string, found: string, max = 200): string {
  if (line.length <= max) return line;
  const at = Math.max(0, line.toLowerCase().indexOf(found.toLowerCase()));
  const start = Math.max(0, Math.min(at - Math.floor(max / 2), line.length - max));
  return `${start > 0 ? "..." : ""}${line.slice(start, start + max).trim()}${start + max < line.length ? "..." : ""}`;
}

const PATH_TOKEN = /[A-Za-z0-9_.@~$*/-]+/g;

/**
 * The repo-relative paths a text names, in text order, each once. Pure: the
 * same text gives the same answer. A path is
 *
 *   - a run of letters, digits and `_ . - / @` with a `/` in it
 *     (`apps/api/internal/api/task_status_handler.go`, `apps/web/src/`), or
 *   - a file name with no directory that ends in a known extension or is a
 *     manifest (`decisions.ts`, `schema.sql`, `go.mod`).
 *
 * Backticks, quotes, brackets and a `:line` suffix end the run, so they are
 * never part of the path. A leading `./` and trailing full stops are dropped.
 * A glob keeps the directory before its first `*` (`test/pane*.test.ts` is
 * `test/`). Not a path: a run that starts with `/`, `~`, `$` or `@` (a URL's
 * rest, a route, a file outside the repo, a scoped package), and a run with
 * no letter (`1/8`). With `repo`, a path written from the folder that holds the
 * repo (`<repo's folder name>/src/x.ts`) or as an absolute path inside it is
 * also read from the repo root.
 *
 * Nothing checks that the path exists: `deny/ask` is a path here, and sits in
 * no folder a rule names.
 */
export function pathsNamedIn(text: string, repo?: string): string[] {
  const out: string[] = [];
  const add = (p: string) => {
    if (p && /[A-Za-z]/.test(p) && !out.includes(p)) out.push(p);
  };
  const root = repo && path.isAbsolute(repo) ? repo.replace(/\/+$/, "") : undefined;
  const folder = repo ? path.basename(repo) : undefined;
  for (const m of text.matchAll(PATH_TOKEN)) {
    let t = m[0];
    if (root && t.startsWith(`${root}/`)) t = t.slice(root.length + 1);
    if (/^[/~$@]/.test(t)) continue;
    t = t.replace(/^(?:\.\/)+/, "").replace(/\.+$/, "");
    const star = t.indexOf("*");
    if (star >= 0) t = t.slice(0, t.lastIndexOf("/", star) + 1);
    if (!t.includes("/") && !FILE_EXT.test(t) && !MANIFEST_NAME.test(t)) continue;
    add(t);
    if (folder && t.toLowerCase().startsWith(`${folder.toLowerCase()}/`)) add(t.slice(folder.length + 1));
  }
  return out;
}

/** A named path may be a file or a folder: `apps/web` is inside `apps/web/**`. */
function namedInside(glob: string, named: string): boolean {
  const p = named.replace(/\/+$/, "");
  return pathMatches(glob, p) || pathMatches(glob, `${p}/`);
}

/** Where ticket text is settled: each path it names, or once with no file when it names none. */
function placesOf(text: string, repo: string | undefined): Array<string | undefined> {
  const named = pathsNamedIn(text, repo);
  return named.length ? named : [undefined];
}

/** Is the rule in force at one place of a ticket? With no file, a rule that has `scope.paths` is not. */
function inScopeAt(rule: Rule, place: string | undefined, repo: string | undefined): boolean {
  if (!repoInScope(rule, repo)) return false;
  const { paths, except } = rule.scope;
  if (place === undefined) return !paths;
  if (paths && !paths.some((g) => namedInside(g, place))) return false;
  if (except && except.some((g) => namedInside(g, place))) return false;
  return true;
}

/**
 * Match rules against prose (a ticket's title and body). Pure: no IO, no model.
 * Each line is settled once per path the text names (see the note above), so a
 * rule limited to a folder is read only in text that names a path in it.
 * Returns the deny and ask hits only, at most one per rule, in text order.
 */
export function matchText(rules: Rule[], input: { repo?: string; text: string }): TextHit[] {
  const usable = rules.filter((r) => repoInScope(r, input.repo));
  const inForce = placesOf(input.text, input.repo).map((place) => new Set(usable.filter((r) => inScopeAt(r, place, input.repo))));
  const hits: TextHit[] = [];
  const seen = new Set<string>();
  for (const raw of input.text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const names = namesIn(line);
    const matched: { rule: Rule; hit: TextHit }[] = [];
    for (const rule of usable) {
      const m = matchProse(rule, line, names);
      if (m) {
        matched.push({
          rule,
          hit: { ruleId: rule.id, verdict: rule.verdict, say: rule.say, ...m, text: excerpt(line, m.found) },
        });
      }
    }
    if (!matched.length) continue;
    for (const rulesHere of inForce) {
      for (const c of winners(matched.filter((x) => rulesHere.has(x.rule)))) {
        if (c.rule.verdict === "allow" || seen.has(c.rule.id)) continue;
        seen.add(c.rule.id);
        hits.push(c.hit);
      }
    }
  }
  return hits;
}

// ── built-in detectors ──────────────────────────────────────────────────────
//
// Three things are new enough to ask about even when no owner rule names them:
// a new dependency, a new datastore or outside service, a new secret-shaped env
// var. "New" means absent at the base (parent) revision. These definitions are
// the tightened ones that measured about one question per ten tickets; adding
// a detector here moves that number, so measure before you do.

export type Detector = "dependency" | "datastore" | "env";

export type Finding = {
  detector: Detector;
  /** The new thing: a dependency, a migration directory, an infra kind, an `apps/*` unit, an env var. */
  name: string;
  /** One plain line saying what is new, for the question. */
  reason: string;
  file: string;
  line?: number;
  text?: string;
  /**
   * What the repo already has of this kind at the base, for the owner's question:
   * the manifest's dependencies, the datastores and services, the secret-shaped
   * env vars, the `apps/*` units. At most HAS_MAX names, then "+N more".
   */
  has?: string[];
  /** `ask` unless an owner rule names this thing; then that rule's verdict. */
  verdict: Verdict;
  ruleId?: string;
  say?: string;
};

export type Detection = {
  change: Change;
  /** Owner rule hits over the whole change (`matchRules`). */
  hits: Hit[];
  /** Built-in detector findings, each settled against the owner's rules. */
  findings: Finding[];
  /** Strongest of the hits and findings. `allow` or absent: nothing to stop. */
  verdict?: Verdict;
};

type Ran = { code: number; stdout: string; stderr: string };

function gitRun(cwd: string, args: string[]): Promise<Ran> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 }, (err, stdout, stderr) => {
      const errCode = (err as { code?: unknown } | null)?.code;
      const code = !err ? 0 : typeof errCode === "number" ? errCode : 127;
      resolve({ code, stdout, stderr: stderr || (err ? String(err) : "") });
    });
  });
}

async function gitText(cwd: string, args: string[]): Promise<string> {
  const r = await gitRun(cwd, args);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

/** Does the word occur anywhere in the tree at `rev`? */
async function presentAt(cwd: string, rev: string, word: string): Promise<boolean> {
  const r = await gitRun(cwd, ["grep", "-q", "-I", "-w", "-F", "-e", word, rev]);
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  throw new Error(`git grep ${word} ${rev} failed: ${r.stderr.trim()}`);
}

type Diff = { change: Change; addedFiles: string[] };

async function readDiff(cwd: string, base: string, head: string): Promise<Diff> {
  const repo = (await gitText(cwd, ["rev-parse", "--show-toplevel"])).trim();
  const files: string[] = [];
  const addedFiles: string[] = [];
  const parts = (await gitText(cwd, ["diff", "--name-status", "-z", "-M", "--no-ext-diff", base, head])).split("\0");
  for (let i = 0; i < parts.length && parts[i]; ) {
    const status = parts[i++];
    if (status.startsWith("R") || status.startsWith("C")) {
      files.push(parts[i], parts[i + 1]);
      i += 2;
    } else {
      if (status === "A") addedFiles.push(parts[i]);
      files.push(parts[i++]);
    }
  }

  const added: AddedLine[] = [];
  const patch = await gitText(cwd, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--unified=0",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "-M",
    base,
    head,
  ]);
  let file: string | null = null;
  let inHunk = false;
  let next = 0;
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      file = null;
      inHunk = false;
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
  return { change: { repo, files, added }, addedFiles };
}

/** Read the change between two revisions as the rule matcher sees it. */
export async function readChange(cwd: string, base: string, head: string): Promise<Change> {
  return (await readDiff(cwd, base, head)).change;
}

const LOCKFILE = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|go\.sum|uv\.lock|Cargo\.lock|poetry\.lock|bun\.lockb?)$/;
const TESTISH =
  /(_test\.go|\.test\.[cm]?[jt]sx?|\.spec\.[cm]?[jt]sx?|(^|\/)tests?\/|__tests__|(^|\/)e2e\/|test_[^/]*\.py$|_test\.py$|testdata|fixtures?\/|(^|\/)mocks?\/)/;
const DOCISH = /\.(md|mdx|txt|rst)$|^docs\/|(^|\/)LICENSE$/;

// ── dependency ──

type Dep = { name: string; local?: boolean; indirect?: boolean };
type Manifest = { deps: Dep[]; names: string[] };

const isManifest = (file: string) =>
  /(^|\/)(package\.json|go\.mod|pyproject\.toml|Cargo\.toml|requirements[^/]*\.(txt|in))$/.test(file);

/** PEP 503: Python names compare lowercased, with runs of - _ . as one dash. */
const pyName = (n: string) => n.toLowerCase().replace(/[-_.]+/g, "-");

type TomlEntry = { table: string; key?: string; value: string; strings: string[] };

/** Enough TOML for dependency tables: table headers, `key = value`, string arrays (multi-line). */
function tomlEntries(text: string): TomlEntry[] {
  const out: TomlEntry[] = [];
  const lines = text.split(/\r?\n/);
  let table = "";
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t || t.startsWith("#")) continue;
    const h = /^\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(t);
    if (h) {
      table = h[1].replace(/["'\s]/g, "");
      out.push({ table, value: "", strings: [] });
      continue;
    }
    const kv = /^("[^"]+"|'[^']+'|[A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(t);
    if (!kv) continue;
    const key = kv[1].replace(/^["']|["']$/g, "");
    const value = kv[2];
    const strings: string[] = [];
    if (value.startsWith("[")) {
      let depth = 0;
      let quote = "";
      let buf = "";
      let s = value;
      for (;;) {
        let done = false;
        for (let k = 0; k < s.length; k++) {
          const c = s[k];
          if (quote) {
            if (c === "\\" && quote === '"') buf += s[++k] ?? "";
            else if (c === quote) {
              if (depth === 1) strings.push(buf);
              quote = "";
            } else buf += c;
            continue;
          }
          if (c === "#") break;
          if (c === '"' || c === "'") {
            quote = c;
            buf = "";
          } else if (c === "[" || c === "{") depth++;
          else if (c === "]" || c === "}") {
            depth--;
            if (depth === 0) {
              done = true;
              break;
            }
          }
        }
        if (done || i + 1 >= lines.length) break;
        s = lines[++i];
      }
    }
    out.push({ table, key, value, strings });
  }
  return out;
}

const tomlString = (v: string) => /^["']([^"']+)["']/.exec(v)?.[1];

function parseManifest(file: string, text: string): Manifest {
  const base = path.posix.basename(file);
  const deps: Dep[] = [];
  const names: string[] = [];
  if (base === "package.json") {
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(text);
    } catch {
      return { deps, names };
    }
    if (!isObject(j)) return { deps, names };
    if (typeof j.name === "string") names.push(j.name);
    for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      const s = j[section];
      if (!isObject(s)) continue;
      for (const [name, spec] of Object.entries(s)) {
        deps.push({ name, local: typeof spec === "string" && /^(workspace|link|file|portal):/.test(spec) });
      }
    }
  } else if (base === "go.mod") {
    let block = "";
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/\/\/(?!\s*indirect).*$/, "").trim();
      const mod = /^module\s+(\S+)/.exec(line);
      if (mod) names.push(mod[1].replace(/^"|"$/g, ""));
      if (/^\)/.test(line)) {
        block = "";
        continue;
      }
      const open = /^(\w+)\s*\($/.exec(line);
      if (open) {
        block = open[1];
        continue;
      }
      const m = /^(?:require\s+)?(\S+)\s+(v\S+)(.*)$/.exec(line);
      if (m && (block === "require" || line.startsWith("require "))) {
        deps.push({ name: m[1], indirect: /\/\/\s*indirect/.test(m[3]) });
      }
    }
  } else if (base === "pyproject.toml") {
    for (const e of tomlEntries(text)) {
      if ((e.table === "project" || e.table === "tool.poetry") && e.key === "name") {
        const n = tomlString(e.value);
        if (n) names.push(pyName(n));
      }
      const arrays =
        (e.table === "project" && e.key === "dependencies") ||
        e.table === "project.optional-dependencies" ||
        e.table === "dependency-groups";
      if (arrays && e.key) {
        for (const s of e.strings) {
          const m = /^\s*([A-Za-z0-9][A-Za-z0-9_.-]*)/.exec(s);
          if (m) deps.push({ name: pyName(m[1]) });
        }
      }
      if (e.key && e.key !== "python" && /^tool\.poetry\.(group\.[^.]+\.)?(dev-)?dependencies$/.test(e.table)) {
        deps.push({ name: pyName(e.key), local: /\bpath\s*=/.test(e.value) });
      }
    }
  } else if (base === "Cargo.toml") {
    const table = /^((workspace|target\..+)\.)?(dev-|build-)?dependencies$/;
    for (const e of tomlEntries(text)) {
      if (e.table === "package" && e.key === "name") {
        const n = tomlString(e.value);
        if (n) names.push(n);
      }
      if (e.key && table.test(e.table)) deps.push({ name: e.key, local: /\bpath\s*=/.test(e.value) });
      const sub = /^(?:(?:workspace|target\..+)\.)?(?:dev-|build-)?dependencies\.([^.]+)$/.exec(e.table);
      if (sub && !e.key) deps.push({ name: sub[1] });
    }
  } else {
    // requirements*.txt / *.in
    for (const raw of text.split(/\r?\n/)) {
      const t = raw.trim();
      if (!t || t.startsWith("#") || t.startsWith("-")) continue;
      const m = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*([=<>~!\[;@]|$)/.exec(t);
      if (m) deps.push({ name: pyName(m[1]) });
    }
  }
  return { deps, names };
}

const HAS_MAX = 12;

/** A short, sorted list of names for a question, with "+N more" past HAS_MAX. */
function hasList(names: Iterable<string>): string[] {
  const all = [...new Set(names)].sort();
  return all.length > HAS_MAX ? [...all.slice(0, HAS_MAX), `+${all.length - HAS_MAX} more`] : all;
}

const sameDep = (file: string, a: string, b: string) =>
  /pyproject\.toml$|requirements[^/]*$/.test(file) ? pyName(a) === pyName(b) : a === b;

// ── datastore or service ──

/** Paths the datastore detector never asks about: dot-dirs, docs, assets, scripts, and tests. */
const notAService = (file: string) => /^(\.[^/]*\/|docs\/|assets\/|scripts\/)/.test(file) || TESTISH.test(file);

const MIGRATION =
  /(^|\/)(migrations?|migrate|schema)\/[^/]+\.(sql|go|ts|js|py)$|\.sql$|(^|\/)schema\.(sql|prisma)$|drizzle\//;
const isMigration = (file: string) => MIGRATION.test(file) && !/(^|\/)(meta|schema)\//.test(file);

const INFRA =
  /(^|\/)(docker-compose[^/]*\.ya?ml|compose\.ya?ml|Dockerfile[^/]*|fly[^/]*\.toml|vercel\.json|wrangler\.(toml|jsonc?)|netlify\.toml|render\.ya?ml|railway\.(json|toml)|Procfile|app\.ya?ml|[^/]+\.tf|[^/]+\.tfvars|modal[^/]*\.py|supabase\/config\.toml|\.vercelignore|\.dockerignore)$|(^|\/)(infra|terraform|k8s|helm|deploy|supabase|\.vercel)\//;
const INFRA_KINDS: [string, RegExp][] = [
  ["docker", /Dockerfile|docker-compose|compose\.ya?ml|\.dockerignore/],
  ["vercel", /vercel\.json|\.vercelignore|\.vercel\//],
  ["supabase", /supabase\//],
  ["fly", /fly[^/]*\.toml/],
  ["terraform", /\.tf/],
];
function infraKind(file: string): string | undefined {
  if (!INFRA.test(file)) return undefined;
  const kind = INFRA_KINDS.find(([, re]) => re.test(file))?.[0];
  if (kind === "supabase" && /\/migrations\//.test(file)) return undefined; // counted as a migration
  return kind;
}

/** `apps/<name>` for a file inside one. */
const unitOf = (file: string) => {
  const m = /^apps\/([^/.][^/]*)\/./.exec(file);
  return m ? `apps/${m[1]}` : undefined;
};

// ── secret-shaped env var ──

const SECRET_ENV = /(_KEY|_TOKEN|_SECRET|_DSN|CLIENT_ID|PROJECT_ID)$|DATABASE_URL/;
const ENV_READS = [
  /process\.env\.([A-Z_][A-Z0-9_]*)/g,
  /process\.env\[['"]([A-Z_][A-Z0-9_]*)['"]\]/g,
  /import\.meta\.env\.([A-Z_][A-Z0-9_]*)/g,
  /os\.(?:Getenv|LookupEnv|Setenv)\(\s*"([A-Z_][A-Z0-9_]*)"/g,
  /os\.environ(?:\.get)?[[(]\s*['"]([A-Z_][A-Z0-9_]*)['"]/g,
  /os\.getenv\(\s*['"]([A-Z_][A-Z0-9_]*)['"]/g,
  /[Ee][Nn][Vv]\w*\(\s*['"]([A-Z][A-Z0-9]*_[A-Z0-9_]+)['"]/g,
  /\benv\.([A-Z][A-Z0-9]*_[A-Z0-9_]+)\b/g,
];
const ENV_FILE_LINE = /^#?\s*(?:export\s+)?([A-Z][A-Z0-9_]{2,})=/;

function envNamesIn(file: string, text: string): string[] {
  const names = new Set<string>();
  for (const re of ENV_READS) for (const m of text.matchAll(re)) names.add(m[1]);
  if (path.posix.basename(file).startsWith(".env")) {
    const m = ENV_FILE_LINE.exec(text);
    if (m) names.add(m[1]);
  }
  return [...names];
}

/** The secret-shaped names the tree at `rev` already mentions. One git grep. */
async function secretNamesAt(cwd: string, rev: string): Promise<string[]> {
  const r = await gitRun(cwd, [
    "grep", "-h", "-o", "-I", "-E", "-e", "[A-Z0-9_]*(_KEY|_TOKEN|_SECRET|_DSN|CLIENT_ID|PROJECT_ID|DATABASE_URL)", rev,
  ]);
  if (r.code !== 0) return [];
  return hasList(r.stdout.split("\n").filter((n) => /^[A-Z][A-Z0-9_]{2,}$/.test(n) && SECRET_ENV.test(n)));
}

// ── settling a finding against the owner's rules ──

function namesThing(rule: Rule, f: Pick<Finding, "detector" | "name" | "file">): boolean {
  const m = rule.match;
  if (f.detector === "dependency") {
    return (
      (m.deps ?? []).some((p) => nameRe(p, "i").test(f.name)) ||
      (m.imports ?? []).some((p) => importMatches(p, f.name))
    );
  }
  if (f.detector === "env") return (m.env ?? []).some((p) => nameRe(p).test(f.name));
  return (m.paths ?? []).some((p) => pathMatches(p, f.file));
}

/**
 * The verdict the owner's rules give one built-in finding: the winning rule
 * that is in scope for its file and names the thing, else `ask`.
 */
export function settleFinding(rules: Rule[], repo: string | undefined, f: Omit<Finding, "verdict">): Finding {
  const [win] = winners(
    rules.filter((rule) => inScope(rule, f.file, repo) && namesThing(rule, f)).map((rule) => ({ rule }))
  );
  return win ? { ...f, verdict: win.rule.verdict, ruleId: win.rule.id, say: win.rule.say } : { ...f, verdict: "ask" };
}

/**
 * Run the owner's rules and the three built-in detectors over the change from
 * `base` (the parent) to `head` (the candidate) in the repo at `cwd`.
 *
 * Reads git only. `rules` defaults to the owner's file (`loadRules`), which
 * throws on a malformed file rather than reading it as no rules.
 */
export async function detectDecisions(input: {
  cwd: string;
  base: string;
  head: string;
  rules?: Rule[];
  env?: Env;
}): Promise<Detection> {
  const { cwd, base, head } = input;
  const rules = input.rules ?? loadRules(input.env).rules;
  const { change, addedFiles } = await readDiff(cwd, base, head);
  const repo = change.repo;
  const findings: Finding[] = [];
  const seen = new Set<string>();
  const add = (f: Omit<Finding, "verdict">) => {
    const key = `${f.detector}:${f.name}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(settleFinding(rules, repo, f));
  };

  const baseTree = (await gitText(cwd, ["ls-tree", "-r", "--name-only", "-z", base])).split("\0").filter(Boolean);
  const changed = new Set(change.files);

  // Dependency: a name absent from every manifest at the base.
  const changedManifests = change.files.filter((f) => isManifest(f) && !LOCKFILE.test(f));
  const headManifests: [string, Manifest][] = [];
  for (const f of changedManifests) {
    const r = await gitRun(cwd, ["show", `${head}:${f}`]);
    if (r.code === 0) headManifests.push([f, parseManifest(f, r.stdout)]);
  }
  if (headManifests.some(([, m]) => m.deps.length)) {
    const known = new Set<string>();
    const local = new Set<string>();
    const baseDeps = new Map<string, string[]>();
    for (const f of baseTree.filter(isManifest)) {
      const m = parseManifest(f, await gitText(cwd, ["show", `${base}:${f}`]));
      for (const d of m.deps) known.add(d.name);
      baseDeps.set(f, m.deps.filter((d) => !d.local).map((d) => d.name));
      // A manifest the change rewrote declares its names from the head version.
      if (!changed.has(f)) for (const n of m.names) local.add(n);
    }
    for (const [, m] of headManifests) for (const n of m.names) local.add(n);

    const goImports = change.added.filter((l) => l.file.endsWith(".go")).flatMap((l) => importsIn(l.file, l.text));
    for (const [file, m] of headManifests) {
      for (const d of m.deps) {
        if (d.local || local.has(d.name) || known.has(d.name)) continue;
        if (d.indirect && !goImports.some((s) => s === d.name || s.startsWith(`${d.name}/`))) continue;
        const at =
          change.added.find((l) => l.file === file && depsIn(file, l.text).some((x) => sameDep(file, x, d.name))) ??
          change.added.find((l) => l.file === file && l.text.includes(d.name));
        add({
          detector: "dependency",
          name: d.name,
          reason: `new dependency ${d.name} in ${file}`,
          file,
          ...(at ? { line: at.line, text: at.text } : {}),
          // This manifest's dependencies at the base; a new manifest shows the repo's.
          has: hasList(baseDeps.get(file) ?? [...known].filter((n) => !local.has(n))),
        });
      }
    }
  }

  // Datastore or service: a first migration directory, a first infra kind, a new apps/* unit.
  const services = addedFiles.filter((f) => !notAService(f));
  if (services.length) {
    const baseServices = baseTree.filter((f) => !notAService(f));
    const migrationDirs = new Set(baseServices.filter(isMigration).map((f) => path.posix.dirname(f)));
    const kinds = new Set(baseServices.map(infraKind).filter((k): k is string => !!k));
    const stores = hasList([...migrationDirs, ...kinds]);
    for (const f of services) {
      if (isMigration(f) && !migrationDirs.has(path.posix.dirname(f))) {
        const dir = path.posix.dirname(f);
        add({ detector: "datastore", name: dir, reason: `first migration in ${dir}/: ${f}`, file: f, has: stores });
      }
      const kind = infraKind(f);
      if (kind && !kinds.has(kind)) {
        add({ detector: "datastore", name: kind, reason: `first ${kind} file: ${f}`, file: f, has: stores });
      }
    }
    const units = hasList(baseServices.map(unitOf).filter((u): u is string => !!u));
    for (const f of [...services].sort()) {
      const unit = unitOf(f);
      if (unit && !baseTree.some((b) => b.startsWith(`${unit}/`))) {
        add({ detector: "datastore", name: unit, reason: `new unit ${unit}/`, file: f, has: units });
      }
    }
  }

  // Env var: an added secret-shaped name, in a non-test file, that the base never mentions.
  const asked = new Set<string>();
  let secrets: string[] | undefined;
  for (const l of change.added) {
    if (TESTISH.test(l.file) || DOCISH.test(l.file) || LOCKFILE.test(l.file)) continue;
    for (const name of envNamesIn(l.file, l.text)) {
      if (asked.has(name) || !SECRET_ENV.test(name)) continue;
      asked.add(name);
      if (await presentAt(cwd, base, name)) continue;
      secrets ??= await secretNamesAt(cwd, base);
      add({
        has: secrets,
        detector: "env",
        name,
        reason: `new secret-shaped env var ${name} in ${l.file}`,
        file: l.file,
        line: l.line,
        text: l.text,
      });
    }
  }

  const hits = matchRules(rules, change);
  const verdict = strongestVerdict([...hits, ...findings]);
  return { change, hits, findings, ...(verdict ? { verdict } : {}) };
}

// ── proposal text: what a ticket says it will bring in ──────────────────────
//
// The landing detectors read a diff. At proposal there is only prose, so the
// same three questions are asked of the text, with the same definitions of
// "new": a dependency that no manifest of the repo lists (the manifest readers
// above), a datastore or service kind the repo has no file or dependency for
// (the infra kinds above, plus common datastores), a secret-shaped env var
// (SECRET_ENV) the repo never mentions. "The repo" is its main checkout at HEAD.
//
// Prose is noisy, so each detector reads only what the text says it ADDS:
//   - a name after a verb that brings a thing in (add, install, use, adopt,
//     switch to, integrate, ...), in an install command (`pnpm add x`), in an
//     import line, or in a sentence that names a manifest;
//   - never a name the clause takes out ("remove x", "instead of x", "not x");
//   - never a `Check:` line, which is a command the worker runs, not a plan;
//   - a backticked identifier, a file path or a command is not a package name.
// A missed mention costs little (the landing gate reads the real diff); a false
// alarm puts the owner back to approving everything. So when in doubt, no.

/** A detector's finding in its own words: its `reason` without the rule clause `proposalReasons` appends when a rule settles it. */
export const findingWords = (reason: string): string => reason.replace(/\s*Your rule [\s\S]*$/, "");

/** Why a proposal is held back: a rule hit, or a built-in detector's finding. */
export type ProposalReason = {
  source: "rule" | "detector";
  /** A rule's match kind (`deps`, `hosts`, ...) or the detector (`dependency`, `datastore`, `env`). */
  kind: MatchKind | Detector | "usage";
  /** The thing: a dependency, a datastore kind, an env var, or what the rule caught. */
  name: string;
  /** The line of the ticket text it was found in (an excerpt). */
  text: string;
  verdict: "deny" | "ask";
  /** One plain sentence for the owner. */
  reason: string;
  ruleId?: string;
  say?: string;
  pattern?: string;
  /** What the repo already has of this kind, for a detector finding. */
  has?: string[];
};

const CHECK_LINE = /^\W*check\s*:/i;
/** A done condition that names a test file describes a test case ("a diff adding x is refused"), not the plan. */
const TEST_CASE_LINE = /^\W*done when\b.*(\btests?\/|\.(?:test|spec)\.[cm]?[jt]sx?\b|_test\.(?:go|py)\b|\btests?\s+(?:show|prove|cover|pin|check)s?\b)/i;
const notPlan = (line: string) => CHECK_LINE.test(line) || TEST_CASE_LINE.test(line);
const MANIFEST_NAME = /(?<![\w.-])(package\.json|go\.mod|pyproject\.toml|Cargo\.toml|requirements[\w.-]*\.(?:txt|in)|Gemfile)(?![\w-])/;
const INSTALL_CMD =
  /\b(?:(?:npm|pnpm|yarn|bun)(?:\s+--?[\w=./-]+)*\s+(?:add|install|i)|go\s+get|pip3?\s+install|uv\s+(?:add|pip\s+install)|poetry\s+add|cargo\s+add|gem\s+install|bundle\s+add)((?:\s+[^\s`'"|;&)]+)+)/g;
const TRIGGER =
  "(?:add(?:s|ed|ing)?|install(?:s|ed|ing)?|use[sd]?|using|adopt(?:s|ed|ing)?|switch(?:es|ed|ing)?\\s+to|integrat(?:e|es|ed|ing)(?:\\s+with)?|depend(?:s|ing)?\\s+on|pull(?:s|ing)?\\s+in|bring(?:s|ing)?\\s+in|migrat(?:e|es|ed|ing)\\s+to|mov(?:e|es|ed|ing)\\s+to|introduc(?:e|es|ed|ing)|replac\\w*\\s+.{1,40}?\\s+with)";
/** Up to three filler words between the verb and the name: "add the npm package `x`". */
const FILLER = "(?:\\s+(?:a|an|the|new|our|its|their|npm|go|python|pip|rust|package|library|lib|dependency|dep|module|crate|gem|sdk|client|on|in))*";
const TRIGGER_BEFORE = new RegExp(`\\b${TRIGGER}${FILLER}\\s+\`?$`, "i");
const TRIGGER_AT = new RegExp(`\\b${TRIGGER}${FILLER}\\s+`, "gi");
/** A word after the name that says it is a package, or that it is not. */
const PACKAGE_NOUN = /^\W{0,2}\s*(package|library|lib|dependency|dep|module|crate|gem|sdk|client|driver)s?\b/i;
const NOT_PACKAGE_NOUN =
  /^\W{0,2}\s*(column|field|key|flag|option|section|table|line|test|file|function|method|type|tab|state|block|rule|command|prop|param|parameter|argument|arg|hook|button|card|row|event|value|variable|setting|policy|mode|status|label|key|case|branch|tool|step|answer|call|route|endpoint|handler|component|view|page|screen|panel|pane|entry|list|array|map|set|object|string|check|helper|ref|id)s?\b/i;
/** package.json keys a ticket names next to the manifest, which are not dependencies. */
const MANIFEST_KEYS = new Set([
  "name", "version", "scripts", "bin", "main", "exports", "files", "type", "engines", "workspaces", "private",
  "dependencies", "devdependencies", "peerdependencies", "optionaldependencies", "module", "types", "license",
  "description", "repository", "keywords", "author", "publishconfig", "packagemanager", "overrides", "pnpm",
  "resolutions", "require", "replace", "tool", "project", "build-system",
]);

/** The clause around `at`: split at sentence ends and semicolons, not at the dot in `package.json`. */
function clauseAround(line: string, at: number): string {
  const ends = /[.;!?](?=\s|$)|;/g;
  let start = 0;
  let end = line.length;
  for (const m of line.matchAll(ends)) {
    const i = m.index ?? 0;
    if (i < at) start = i + 1;
    else {
      end = i;
      break;
    }
  }
  return line.slice(start, end);
}

/** Words that take a thing out (or keep it out) of the clause after them. */
const REMOVAL = /\b(remov\w*|drop(?:s|ped|ping)?|delet\w*|rip(?:s|ped)?\s+out|get(?:s|ting)?\s+rid\s+of|no\s+longer|instead\s+of|rather\s+than|not|never|without|avoid\w*|stop(?:s|ped)?\s+using|deprecat\w*|retir\w*|replac\w*|away\s+from|off\s+of)\b|n't\b|\b(?:switch\w*|mov\w*|migrat\w*|port\w*)\b[^.;]*\bfrom\b/gi;
/** Words that bring the next thing back in after a removal word: "replace x WITH y", "switch from x TO y". */
const REENTRY = /\b(with|to|by|for)\b/gi;

/** Is the thing at `at` named in order to take it out? */
function removedAt(line: string, at: number): boolean {
  const clause = clauseAround(line, at);
  const offset = line.indexOf(clause);
  const before = clause.slice(0, Math.max(0, at - offset));
  let lastRemoval = -1;
  for (const m of before.matchAll(REMOVAL)) lastRemoval = (m.index ?? 0) + m[0].length;
  if (lastRemoval < 0) return false;
  const after = before.slice(lastRemoval);
  // "replace x with y", "switch from x to y", "instead of x, use y": the later name is the one added.
  if (/\b(replac|switch|mov|migrat|port)/i.test(before) && new RegExp(REENTRY.source, "i").test(after)) return false;
  // "remove x and add y": an adding verb after the removed name starts over. "do not add y" and
  // "not to use y" do not: nothing but the verb follows the removal word.
  const verb = new RegExp(`\\b${TRIGGER}`, "i").exec(after);
  if (verb) {
    const between = after.slice(0, verb.index).replace(/\b(to|be|ever|even|also|just|need(?:s|ed)?|should|must|will|we|you|it)\b/gi, "");
    if (/[A-Za-z0-9`@]/.test(between)) return false;
  }
  return true;
}

const BUILTINS = new Set(builtinModules.map((m) => m.toLowerCase()));
const FILE_EXT = /\.(?:[cm]?[jt]sx?|go|md|mdx|json|jsonc|sql|py|rs|toml|ya?ml|txt|css|scss|html|sh|lock|env|svg|png|csv)$/i;

/** A token as a package name, or undefined when it is an identifier, a path, a command or a word. */
function asPackage(raw: string, backticked: boolean): string | undefined {
  let t = raw.trim().replace(/^["'(]+|["'),:.]+$/g, "");
  t = t.replace(/(?<=.)@[\^~<>=]*[\w.*-]*$/, ""); // a trailing @version
  if (t.length < 2 || /[\s()=:;,<>{}[\]"'$#!?*|\\+]/.test(t)) return undefined;
  if (!/^[@A-Za-z]/.test(t)) return undefined;
  if (FILE_EXT.test(t) || t.includes("_")) return undefined;
  if (t.startsWith("@")) {
    if (!/^@[a-z0-9][\w.~-]*\/[a-z0-9][\w.~-]*$/.test(t)) return undefined;
  } else if (t.includes("/")) {
    // A Go module path names a host first: github.com/x/y. Anything else with a slash is a path.
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+\/[\w.~-]+(\/[\w.~-]+)*$/.test(t)) return undefined;
  } else if (backticked && /[A-Z]/.test(t)) {
    return undefined; // camelCase or CONSTANT: an identifier
  }
  const name = t.startsWith("@") || t.includes("/") ? t : t.toLowerCase();
  if (BUILTINS.has(name) || name.startsWith("node:")) return undefined;
  if (/^v?\d/.test(name)) return undefined;
  return name;
}

// ── the repo at HEAD, read once per root for a short while ──

type RepoInventory = {
  root: string;
  /** Every dependency a manifest at HEAD lists, lowercased, and its Python form. */
  deps: Set<string>;
  depNames: string[];
  /** The repo's own package and module names. */
  local: Set<string>;
  /** Datastore and service kinds the repo has a file or dependency for. */
  kinds: Set<string>;
  /** Secret-shaped names mentioned anywhere at HEAD. */
  secrets: Set<string>;
  /** Whole words looked up in the repo's code (not docs, tests or lockfiles): present or not. */
  words: Map<string, boolean>;
};

const INVENTORY_TTL_MS = 30_000;
const inventories = new Map<string, { at: number; inv: RepoInventory | undefined }>();

function gitSync(root: string, args: string[], input?: string): string | undefined {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["pipe", "pipe", "ignore"],
      ...(input !== undefined ? { input } : {}),
    });
  } catch (err) {
    // git grep answers 1 for "no match": that is an empty answer, not a failure.
    const e = err as { status?: number; stdout?: string };
    if (e.status === 1 && typeof e.stdout === "string") return e.stdout;
    return undefined;
  }
}

/** Every file's text at HEAD, in one `git cat-file --batch`. */
function showAll(root: string, files: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (!files.length) return out;
  let buf: Buffer;
  try {
    buf = execFileSync("git", ["-C", root, "cat-file", "--batch"], {
      input: files.map((f) => `HEAD:${f}`).join("\n") + "\n",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["pipe", "pipe", "ignore"],
    });
  } catch {
    return out;
  }
  let pos = 0;
  for (const f of files) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) break;
    const header = buf.subarray(pos, nl).toString("utf8");
    const m = /^\S+ \S+ (\d+)$/.exec(header);
    if (!m) {
      pos = nl + 1; // "<ref> missing"
      continue;
    }
    const size = Number(m[1]);
    out.set(f, buf.subarray(nl + 1, nl + 1 + size).toString("utf8"));
    pos = nl + 1 + size + 1;
  }
  return out;
}

type StoreKind = { kind: string; text: RegExp; deps?: RegExp; infra?: true };

/**
 * Datastores and outside services a ticket can name. The first five are the
 * landing detector's infra kinds, recognised in the repo by the same file
 * patterns; the rest by a dependency, or a tracked path naming them.
 */
const STORE_KINDS: StoreKind[] = [
  { kind: "docker", text: /\bdocker(?:file)?\b|\bdocker-compose\b/i, infra: true },
  { kind: "vercel", text: /\bvercel\b/i, deps: /^(vercel|@vercel\/.+)$/, infra: true },
  { kind: "supabase", text: /\bsupabase\b/i, deps: /supabase/, infra: true },
  { kind: "fly", text: /\bfly\.io\b|\bflyctl\b|\bfly\.toml\b/i, infra: true },
  { kind: "terraform", text: /\bterraform\b/i, infra: true },
  { kind: "postgres", text: /\bpostgres(?:ql)?\b|\bpsql\b|\bpgvector\b/i, deps: /^(pg|pg-promise|postgres|psycopg2?(-binary)?|psycopg|asyncpg|@neondatabase\/.+|@vercel\/postgres|github\.com\/jackc\/pgx.*|github\.com\/lib\/pq)$|postgres/ },
  { kind: "mysql", text: /\bmysql\b|\bmariadb\b/i, deps: /mysql|mariadb/ },
  { kind: "sqlite", text: /\bsqlite3?\b/i, deps: /sqlite/ },
  { kind: "mongodb", text: /\bmongo(?:db|ose)?\b/i, deps: /mongo/ },
  { kind: "redis", text: /\bredis\b|\bvalkey\b|\bupstash\b/i, deps: /redis|valkey|upstash/ },
  { kind: "dynamodb", text: /\bdynamo(?:db)?\b/i, deps: /dynamodb/ },
  { kind: "firebase", text: /\bfirebase\b|\bfirestore\b/i, deps: /firebase/ },
  { kind: "elasticsearch", text: /\belasticsearch\b|\bopensearch\b/i, deps: /elastic|opensearch/ },
  { kind: "kafka", text: /\bkafka\b/i, deps: /kafka/ },
  { kind: "rabbitmq", text: /\brabbitmq\b/i, deps: /amqp|rabbit/ },
  { kind: "s3", text: /\bS3\b/, deps: /client-s3|aws-sdk|boto3|minio/ },
  { kind: "cloudflare", text: /\bcloudflare\b|\bwrangler\b/i, deps: /wrangler|@cloudflare\// },
  { kind: "netlify", text: /\bnetlify\b/i, deps: /netlify/ },
  { kind: "heroku", text: /\bheroku\b/i },
  { kind: "kubernetes", text: /\bkubernetes\b|\bk8s\b/i },
  { kind: "clickhouse", text: /\bclickhouse\b/i, deps: /clickhouse/ },
  { kind: "pinecone", text: /\bpinecone\b/i, deps: /pinecone/ },
  { kind: "qdrant", text: /\bqdrant\b/i, deps: /qdrant/ },
  { kind: "weaviate", text: /\bweaviate\b/i, deps: /weaviate/ },
  { kind: "planetscale", text: /\bplanetscale\b/i, deps: /planetscale/ },
];

function readInventory(root: string): RepoInventory | undefined {
  const listed = gitSync(root, ["ls-tree", "-r", "--name-only", "-z", "HEAD"]);
  if (listed === undefined) return undefined;
  const tree = listed.split("\0").filter(Boolean);

  const deps = new Set<string>();
  const local = new Set<string>();
  const texts = showAll(root, tree.filter((f) => isManifest(f) && !LOCKFILE.test(f)));
  for (const [file, text] of texts) {
    const m = parseManifest(file, text);
    for (const d of m.deps) {
      deps.add(d.name.toLowerCase());
      deps.add(pyName(d.name));
    }
    for (const n of m.names) local.add(n.toLowerCase());
  }

  const services = tree.filter((f) => !notAService(f));
  const kinds = new Set<string>(services.map(infraKind).filter((k): k is string => !!k));
  for (const k of STORE_KINDS) {
    if (kinds.has(k.kind)) continue;
    const inPath = services.some((f) => f.toLowerCase().includes(k.kind));
    const inDeps = k.deps ? [...deps].some((d) => k.deps!.test(d)) : false;
    if (inPath || inDeps) kinds.add(k.kind);
  }

  const grep = gitSync(root, [
    "grep", "-h", "-o", "-I", "-E", "-e", "[A-Z0-9_]*(_KEY|_TOKEN|_SECRET|_DSN|CLIENT_ID|PROJECT_ID|DATABASE_URL)", "HEAD",
  ]);
  const secrets = new Set((grep ?? "").split("\n").filter((n) => /^[A-Z][A-Z0-9_]{2,}$/.test(n) && SECRET_ENV.test(n)));

  const depNames = [...new Set([...texts].flatMap(([f, t]) => parseManifest(f, t).deps.filter((d) => !d.local).map((d) => d.name)))];
  return { root, deps, depNames, local, kinds, secrets, words: new Map() };
}

/**
 * The repo's tracked files at HEAD and each manifest's dependencies (not the
 * repo's own packages, not lockfiles), read the way the proposal check reads
 * them: one `git ls-tree`, one `git cat-file --batch`. Undefined outside a git
 * repo or with no commit.
 */
export function manifestsAtHead(root: string): { files: string[]; manifests: { file: string; deps: string[] }[] } | undefined {
  const listed = gitSync(root, ["ls-tree", "-r", "--name-only", "-z", "HEAD"]);
  if (listed === undefined) return undefined;
  const files = listed.split("\0").filter(Boolean);
  const texts = showAll(root, files.filter((f) => isManifest(f) && !LOCKFILE.test(f)));
  const manifests = [...texts].map(([file, text]) => ({ file, deps: [...new Set(parseManifest(file, text).deps.filter((d) => !d.local).map((d) => d.name))] }));
  return { files, manifests };
}

/** The repo's inventory at HEAD, cached per root for INVENTORY_TTL_MS. Undefined outside a git repo. */
function inventoryOf(root: string, now: number): RepoInventory | undefined {
  const hit = inventories.get(root);
  if (hit && now - hit.at < INVENTORY_TTL_MS) return hit.inv;
  const inv = readInventory(root);
  inventories.set(root, { at: now, inv });
  return inv;
}

/** Forget cached inventories (tests, or after the repo moved). */
export function clearProposalCache(): void {
  inventories.clear();
}

/** The code files a word is looked up in: source and config, not docs, tests, lockfiles or dot-dirs. */
const CODE_PATHSPEC = [
  "*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.go", "*.py", "*.rs", "*.rb", "*.java", "*.kt",
  "*.swift", "*.vue", "*.svelte", "*.json", "*.toml", "*.yaml", "*.yml",
  ":(exclude,glob).*/**", ":(exclude,glob)**/.*/**", ":(exclude,glob)docs/**", ":(exclude,glob)**/test/**",
  ":(exclude,glob)**/tests/**", ":(exclude,glob)**/__tests__/**", ":(exclude,glob)**/*.test.*",
  ":(exclude,glob)**/*.spec.*", ":(exclude,glob)**/*_test.go", ":(exclude,glob)**/*lock*",
];

/** Which of `words` the repo's code already uses as a whole word. One git grep for the ones not cached. */
function knownWords(inv: RepoInventory, words: string[]): Set<string> {
  const ask = [...new Set(words.filter((w) => !inv.words.has(w)))];
  if (ask.length) {
    const out = gitSync(inv.root, [
      "grep", "-o", "-h", "-I", "-i", "-w", "-F", ...ask.flatMap((w) => ["-e", w]), "HEAD", "--", ...CODE_PATHSPEC,
    ]);
    const found = new Set((out ?? "").split("\n").map((s) => s.trim().toLowerCase()).filter(Boolean));
    for (const w of ask) inv.words.set(w, out === undefined ? true : found.has(w.toLowerCase()));
  }
  return new Set(words.filter((w) => inv.words.get(w)));
}

function knownDep(inv: RepoInventory, name: string): boolean {
  const n = name.toLowerCase();
  if (inv.deps.has(n) || inv.deps.has(pyName(n)) || inv.local.has(n)) return true;
  for (const d of inv.deps) {
    if (n.startsWith(`${d}/`) || d.startsWith(`${n}/`)) return true; // a subpath, or a Go module's parent
  }
  return false;
}

type Candidate = { name: string; at: number; strong: boolean };

/**
 * The dependency names a line says it adds. Strong: an install command, an
 * import, a scoped or module-path name, a name with a package noun next to it,
 * or one in a sentence naming a manifest. Weak: a backticked or capitalised
 * word right after an adding verb, which is checked against the repo's code.
 */
function dependencyCandidates(line: string): Candidate[] {
  const out: Candidate[] = [];
  const push = (raw: string, at: number, strong: boolean, backticked: boolean) => {
    const name = asPackage(raw, backticked);
    if (!name || MANIFEST_KEYS.has(name) || removedAt(line, at)) return;
    const after = line.slice(at + raw.length + (backticked ? 1 : 0));
    if (NOT_PACKAGE_NOUN.test(after)) return;
    // "the `zod` package" is a package; "the Claude SDK" names a product, so a bare word stays weak.
    const s = strong || (backticked && PACKAGE_NOUN.test(after)) || /^@|\//.test(name) || MANIFEST_NAME.test(clauseAround(line, at));
    out.push({ name, at, strong: s });
  };

  for (const m of line.matchAll(INSTALL_CMD)) {
    let at = (m.index ?? 0) + m[0].length - m[1].length;
    for (const tok of m[1].split(/\s+/)) {
      if (tok && !tok.startsWith("-")) push(tok, line.indexOf(tok, at), true, true);
      at += tok.length + 1;
    }
  }
  for (const spec of importsIn("x.ts", line)) push(spec, Math.max(0, line.indexOf(spec)), true, true);

  for (const m of line.matchAll(TRIGGER_AT)) {
    let at = (m.index ?? 0) + m[0].length;
    for (;;) {
      const rest = line.slice(at);
      const tick = /^`([^`]+)`/.exec(rest);
      const bare = tick ? null : /^(@?[A-Za-z0-9][A-Za-z0-9@/._~-]*)/.exec(rest);
      if (tick) push(tick[1], at + 1, false, true);
      else if (bare) {
        const word = bare[1];
        // A bare word is a name only when scoped, a module path, or written as a proper noun.
        if (/^@|^[a-z0-9-]+\.[a-z]+\//.test(word) || /^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)*$/.test(word.replace(/[.,]$/, ""))) {
          push(word, at, false, false);
        }
      }
      const len = tick ? tick[0].length : bare ? bare[0].length : 0;
      if (!len) break;
      const more = /^\s*(?:,\s*(?:and\s+|or\s+)?|\s+(?:and|or|plus)\s+)(?=`)/.exec(line.slice(at + len));
      if (!more) break;
      at += len + more[0].length;
    }
  }

  if (MANIFEST_NAME.test(line)) {
    for (const m of line.matchAll(/`([^`]+)`/g)) {
      const at = (m.index ?? 0) + 1;
      const clause = clauseAround(line, at);
      if (MANIFEST_NAME.test(clause) && /\b(add|install|declare|list|depend|pull)\w*/i.test(clause) && !MANIFEST_NAME.test(m[1])) {
        push(m[1], at, true, true);
      }
    }
  }
  return out;
}

/** A rule names a detector's thing: the same test the landing gate settles a finding with, read for prose. */
function namesProseThing(rule: Rule, detector: Detector, name: string): boolean {
  if (detector !== "datastore") return namesThing(rule, { detector, name, file: "" });
  const m = rule.match;
  return [...(m.deps ?? []), ...(m.imports ?? []), ...(m.hosts ?? []), ...(m.paths ?? [])].some((p) =>
    p.toLowerCase().includes(name)
  );
}

/** Lines of a body, with fenced code marked. */
function textLines(text: string): { line: string; fenced: boolean }[] {
  let fenced = false;
  const out: { line: string; fenced: boolean }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (line) out.push({ line, fenced });
  }
  return out;
}

/**
 * The dependency and env names ticket text names as things it adds, read the
 * way `proposalReasons` reads them (the same lines skipped, the same names a
 * clause takes out left out), but without asking the repo whether they are
 * new: for the owner to choose from when he turns a correction into a rule.
 * Weak dependency names (a proper noun after "add") are kept. In text order.
 */
export function proseNames(text: string): { deps: string[]; env: string[] } {
  const deps: string[] = [];
  const env: string[] = [];
  const add = (list: string[], name: string) => {
    if (!list.includes(name)) list.push(name);
  };
  for (const { line, fenced } of textLines(text)) {
    if (notPlan(line)) continue;
    for (const c of fenced ? dependencyCandidates(line).filter((x) => x.strong) : dependencyCandidates(line)) add(deps, c.name);
    if (fenced) continue;
    for (const hit of line.matchAll(/(?<![A-Za-z0-9_])([A-Z][A-Z0-9]*_[A-Z0-9_]+)(?![A-Za-z0-9_])/g)) {
      if (!removedAt(line, hit.index ?? 0)) add(env, hit[1]);
    }
  }
  return { deps, env };
}

/**
 * Why this ticket text would be held back for the owner, if at all: the
 * owner's deny and ask rules over the text (`matchText`), and the three
 * built-in detectors read from prose against the repo at `repoRoot`'s HEAD.
 * An allow rule that names a detector's thing silences it, as at landing; one
 * limited to a folder does so only when every path the text names is in it.
 *
 * Synchronous and cheap: the repo is read once per root (manifests, tracked
 * paths, secret-shaped names) and cached for 30 seconds; a weak dependency
 * name costs one `git grep` the first time it is seen. `repoRoot` undefined,
 * or not a git repo: rule hits only. Never throws on a repo problem.
 */
export function proposalReasons(
  text: string,
  repoRoot: string | undefined,
  rules: Rule[],
  opts: { now?: number } = {}
): ProposalReason[] {
  const reasons: ProposalReason[] = [];
  for (const h of matchText(rules, { repo: repoRoot, text })) {
    if (h.verdict === "allow") continue;
    reasons.push({
      source: "rule",
      kind: h.kind,
      name: h.found,
      text: h.text,
      verdict: h.verdict,
      reason: `Your rule ${h.ruleId} ${h.verdict === "deny" ? "denies" : "asks about"} ${h.found}: "${h.say}"`,
      ruleId: h.ruleId,
      say: h.say,
      pattern: h.pattern,
    });
  }
  const inv = repoRoot ? inventoryOf(repoRoot, opts.now ?? Date.now()) : undefined;
  if (!inv) return reasons;

  const repoName = path.basename(inv.root);
  const usable = rules.filter((r) => repoInScope(r, inv.root));
  const places = placesOf(text, inv.root);
  const seen = new Set<string>();
  const found: { detector: Detector; name: string; line: string }[] = [];
  const weak: { name: string; line: string }[] = [];
  const note = (detector: Detector, name: string, line: string) => {
    const key = `${detector}:${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ detector, name, line });
  };

  for (const { line, fenced } of textLines(text)) {
    if (notPlan(line)) continue;
    for (const c of fenced ? dependencyCandidates(line).filter((x) => x.strong) : dependencyCandidates(line)) {
      if (knownDep(inv, c.name)) continue;
      if (c.strong) note("dependency", c.name, line);
      else weak.push({ name: c.name, line });
    }
    if (fenced) continue;
    for (const k of STORE_KINDS) {
      if (inv.kinds.has(k.kind)) continue;
      const m = new RegExp(k.text.source, k.text.flags.includes("g") ? k.text.flags : `${k.text.flags}g`);
      for (const hit of line.matchAll(m)) {
        if (!removedAt(line, hit.index ?? 0)) {
          note("datastore", k.kind, line);
          break;
        }
      }
    }
    for (const hit of line.matchAll(/(?<![A-Za-z0-9_])([A-Z][A-Z0-9]*_[A-Z0-9_]+)(?![A-Za-z0-9_])/g)) {
      const name = hit[1];
      if (SECRET_ENV.test(name) && !inv.secrets.has(name) && !removedAt(line, hit.index ?? 0)) note("env", name, line);
    }
  }
  if (weak.length) {
    const inCode = knownWords(inv, weak.map((w) => w.name));
    for (const w of weak) if (!inCode.has(w.name)) note("dependency", w.name, w.line);
  }

  const has = {
    dependency: () => hasList(inv.depNames),
    datastore: () => hasList(inv.kinds),
    env: () => hasList(inv.secrets),
  };
  const what = {
    dependency: (n: string) => `New dependency ${n}: no manifest in ${repoName} lists it.`,
    datastore: (n: string) => `New datastore or service ${n}: ${repoName} has no file or dependency for it.`,
    env: (n: string) => `New secret-shaped env var ${n}: ${repoName} never mentions it.`,
  };
  const ruled = new Set(reasons.map((r) => r.ruleId));
  for (const f of found) {
    // The rule that wins at each path the ticket names (or with no file): as in `matchText`.
    const naming = usable.filter((r) => namesProseThing(r, f.detector, f.name));
    const wins = places.map((place) => winners(naming.filter((r) => inScopeAt(r, place, inv.root)).map((rule) => ({ rule })))[0]?.rule);
    if (wins.every((w) => w?.verdict === "allow")) continue; // the owner let this one in, everywhere the ticket names
    const holding = wins.filter((w): w is Rule => !!w && w.verdict !== "allow");
    const win = holding.find((w) => w.verdict === "deny") ?? holding[0];
    if (win && ruled.has(win.id)) continue; // the rule's own hit already says it
    reasons.push({
      source: "detector",
      kind: f.detector,
      name: f.name,
      text: excerpt(f.line, f.name),
      verdict: win ? (win.verdict as "deny" | "ask") : "ask",
      reason: win ? `${what[f.detector](f.name)} Your rule ${win.id} says: "${win.say}"` : what[f.detector](f.name),
      ...(win ? { ruleId: win.id, say: win.say } : {}),
      has: has[f.detector](),
    });
  }
  return reasons;
}
