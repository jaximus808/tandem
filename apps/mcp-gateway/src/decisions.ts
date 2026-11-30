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
 *                  "env": [...], "commands": [...], "paths": [...], "lines": [...] },
 *       "example": "import Anthropic from \"@anthropic-ai/sdk\"",   // or { "file", "text" }
 *       "provenance": { "by": "jaxon", "at": "2026-11-21", "ticket": "TDM-8" }
 *   } ] }
 *
 * Which rule wins at one place (one added line, or one changed file):
 * the most specific scope wins first (a rule scoped to paths beats one scoped
 * to repos, which beats an unscoped one), then deny > ask > allow. So an allow
 * rule scoped to one path is an exception there and nowhere else, and among
 * equally scoped rules the stricter verdict holds.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { defaultDataDir } from "./up.js";

type Env = Record<string, string | undefined>;

// ── types ───────────────────────────────────────────────────────────────────

export type Verdict = "deny" | "ask" | "allow";
export const VERDICTS: readonly Verdict[] = ["deny", "ask", "allow"];

/**
 * `commands` is part of the rule shape but is never matched against a diff:
 * a command leaves no line in one. It is read by the tool-call hook (slice 2).
 */
export const MATCH_KINDS = ["deps", "imports", "hosts", "env", "commands", "paths", "lines"] as const;
export type MatchKind = (typeof MATCH_KINDS)[number];
export type RuleMatch = Partial<Record<MatchKind, string[]>>;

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
 * `ticket`; an answer to a question from `tandem-mcp check` names the `branch`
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
  kind: MatchKind;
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
      if (!(MATCH_KINDS as readonly string[]).includes(key)) {
        bad(`unknown match kind "${key}" (use ${MATCH_KINDS.join(", ")})`);
      }
      const list = strings(m[key], `match.${key}`);
      if (key === "lines") {
        for (const re of list) {
          try {
            new RegExp(re);
          } catch (err) {
            bad(`match.lines has a bad regex ${JSON.stringify(re)}: ${(err as Error).message}`);
          }
        }
      }
      if (list.length) match[key as MatchKind] = list;
    }
    if (Object.keys(match).length === 0) bad(`"match" names nothing to match`);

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
function repoInScope(rule: Rule, repo: string | undefined): boolean {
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
 * `paths` rules), in the order of the change. At one place the most specific
 * scope wins, then deny > ask > allow; several rules that tie all come back.
 * An `allow` hit means an owner exception won there: the gate ignores it, and
 * a caller can use it to silence a built-in detector at the same place.
 */
export function matchRules(rules: Rule[], change: Change): Hit[] {
  const hits: Hit[] = [];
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
      const m = matchLine(rule, l);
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

// ── ticket text ─────────────────────────────────────────────────────────────
//
// The same rules over a ticket's prose at proposal, before any code exists.
// This is an early warning; the landing gate is the one that holds. Prose has
// no manifest, no import statement and no file, so each kind reads as a name:
//
//   deps, imports  a whole name in the text (`@scope/pkg`, `supabase`,
//                  `github.com/x/y`), ignoring case and a trailing `@version`
//   hosts, env     the host or variable name anywhere in the text, as in a diff
//   lines          the regex, over each line of the text
//
// `paths` and `commands` are not read: a path a ticket mentions is not a file
// the change touches. A ticket has no file either, so a deny or ask rule scoped
// to paths applies to every ticket in its repo, and an allow scoped to paths
// silences nothing here. Precedence per line is the same as in a diff.

/** A rule hit in ticket text. `text` is the line of the ticket it was found in. */
export type TextHit = Omit<Hit, "file" | "line"> & { text: string };

const NAME_TOKEN = /[A-Za-z0-9@][A-Za-z0-9@/._-]*/g;

/** The package-like names in a line of prose. */
function namesIn(line: string): string[] {
  return [...line.matchAll(NAME_TOKEN)]
    .map((m) => m[0].replace(/(?<=.)@[^@/]*$/, "").replace(/[./_-]+$/, ""))
    .filter(Boolean);
}

function matchProse(rule: Rule, line: string, names: string[]): Pick<Hit, "kind" | "pattern" | "found"> | undefined {
  const { match } = rule;
  for (const pattern of match.deps ?? []) {
    const found = names.find((n) => nameRe(pattern, "i").test(n));
    if (found) return { kind: "deps", pattern, found };
  }
  for (const pattern of match.imports ?? []) {
    const found = names.find((n) => importMatches(pattern.toLowerCase(), n.toLowerCase()));
    if (found) return { kind: "imports", pattern, found };
  }
  for (const pattern of match.hosts ?? []) {
    const m = hostRe(pattern).exec(line);
    if (m) return { kind: "hosts", pattern, found: m[1] };
  }
  for (const pattern of match.env ?? []) {
    const m = envRe(pattern).exec(line);
    if (m) return { kind: "env", pattern, found: m[1] };
  }
  for (const pattern of match.lines ?? []) {
    const m = new RegExp(pattern).exec(line);
    if (m) return { kind: "lines", pattern, found: m[0] };
  }
  return undefined;
}

/** At most `max` characters of the line, centred on what was found. */
function excerpt(line: string, found: string, max = 200): string {
  if (line.length <= max) return line;
  const at = Math.max(0, line.toLowerCase().indexOf(found.toLowerCase()));
  const start = Math.max(0, Math.min(at - Math.floor(max / 2), line.length - max));
  return `${start > 0 ? "..." : ""}${line.slice(start, start + max).trim()}${start + max < line.length ? "..." : ""}`;
}

/**
 * Match rules against prose (a ticket's title and body). Pure: no IO, no model.
 * Returns the deny and ask hits only, at most one per rule, in text order.
 */
export function matchText(rules: Rule[], input: { repo?: string; text: string }): TextHit[] {
  const usable = rules.filter((r) => repoInScope(r, input.repo) && !(r.verdict === "allow" && r.scope.paths));
  const hits: TextHit[] = [];
  const seen = new Set<string>();
  for (const raw of input.text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const names = namesIn(line);
    const candidates: { rule: Rule; hit: TextHit }[] = [];
    for (const rule of usable) {
      const m = matchProse(rule, line, names);
      if (m) {
        candidates.push({
          rule,
          hit: { ruleId: rule.id, verdict: rule.verdict, say: rule.say, ...m, text: excerpt(line, m.found) },
        });
      }
    }
    for (const c of winners(candidates)) {
      if (c.rule.verdict === "allow" || seen.has(c.rule.id)) continue;
      seen.add(c.rule.id);
      hits.push(c.hit);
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
