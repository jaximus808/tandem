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

export type Provenance = { by: string; at: string; ticket?: string };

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
      provenance = { by: pv.by as string, at: pv.at as string, ...(pv.ticket ? { ticket: pv.ticket as string } : {}) };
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

function inScope(rule: Rule, file: string, repo: string | undefined): boolean {
  const { repos, paths, except } = rule.scope;
  if (repos) {
    if (!repo) return false;
    const name = path.basename(repo);
    if (!repos.some((r) => r === repo || nameRe(r).test(name))) return false;
  }
  if (paths && !paths.some((g) => pathMatches(g, file))) return false;
  if (except && except.some((g) => pathMatches(g, file))) return false;
  return true;
}

/** Higher is more specific: scoped to paths beats scoped to repos beats unscoped. */
const specificity = (rule: Rule) => (rule.scope.paths ? 2 : 0) + (rule.scope.repos ? 1 : 0);

const STRENGTH: Record<Verdict, number> = { deny: 3, ask: 2, allow: 1 };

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
    if (!candidates.length) return;
    const top = Math.max(...candidates.map((c) => specificity(c.rule)));
    const level = candidates.filter((c) => specificity(c.rule) === top);
    const strongest = Math.max(...level.map((c) => STRENGTH[c.rule.verdict]));
    for (const c of level) if (STRENGTH[c.rule.verdict] === strongest) hits.push(c.hit);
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
export function strongestVerdict(hits: Hit[]): Verdict | undefined {
  let best: Verdict | undefined;
  for (const h of hits) if (!best || STRENGTH[h.verdict] > STRENGTH[best]) best = h.verdict;
  return best;
}
