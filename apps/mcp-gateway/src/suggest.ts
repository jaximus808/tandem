/**
 * Rules suggested from what the repo already chose.
 *
 * Tandem ships no opinion about how an app should be built. What it can say
 * is what this repo already has, and offer to hold that line: for a few kinds
 * of thing where a second one is almost always a mistake (a second datastore,
 * a second test runner), when the repo has exactly one, it suggests an ask
 * rule: "This repo uses better-sqlite3 for storage. Ask before adding another
 * datastore." The rule asks on the other well-known names of that kind, never
 * denies, and is never saved without the owner: he accepts it (saved through
 * `saveRule`, after the terminal check) or dismisses it, and `u` in the pane
 * puts the last dismissed one back (`restoreSuggestion`).
 *
 * KINDS below is the whole list: each kind, the things of that kind by their
 * package names per ecosystem (or, for a deploy target, the files that mark
 * it), whether one-of-a-kind is counted per package or per repo, and the
 * sentence. Extending it is adding a row.
 *
 * No suggestion for a kind the repo has two or more of (it chose to), and none
 * for a kind an active rule already names. Pure reading: `manifestsAtHead`
 * (one ls-tree, one cat-file) and the rules and dismissed files.
 */
import fs from "node:fs";
import path from "node:path";

import { answerRefusals, ruleToJson, RuleNotCaughtError, saveRule, slug } from "./decisions-cli.js";
import { loadRules, manifestsAtHead, parseRules, type Rule } from "./decisions.js";
import { defaultDataDir } from "./up.js";

type Env = Record<string, string | undefined>;

/** A thing of a kind: its name, and the package names (or files) that mean the repo has it. `*` ends a scope: `@clerk/*`. */
type Thing = { name: string; npm?: string[]; go?: string[]; py?: string[]; rust?: string[]; files?: string[] };

type Kind = {
  id: string;
  /** Counted per package (each manifest's folder) or across the whole repo. */
  per: "package" | "repo";
  /** `{where} uses {found} for storage.` */
  uses: string;
  /** `Ask before adding another datastore.` */
  another: string;
  things: Thing[];
};

// ── the list ────────────────────────────────────────────────────────────────
//
// Per repo: what the repo as a whole talks to or ships on (one datastore, one
// identity provider, one deploy target). Per package: what each package is
// built and tested with, since a Go API and a TS web app rightly differ.

export const KINDS: Kind[] = [
  {
    id: "datastore",
    per: "repo",
    uses: "for storage",
    another: "another datastore",
    things: [
      { name: "PostgreSQL", npm: ["pg", "postgres", "@neondatabase/serverless", "@vercel/postgres"], go: ["github.com/jackc/pgx/v5", "github.com/jackc/pgx/v4", "github.com/lib/pq"], py: ["psycopg2", "psycopg2-binary", "psycopg", "asyncpg"], rust: ["tokio-postgres"] },
      { name: "SQLite", npm: ["better-sqlite3", "sqlite3", "@libsql/client"], go: ["modernc.org/sqlite", "github.com/mattn/go-sqlite3"], py: ["aiosqlite"], rust: ["rusqlite"] },
      { name: "MySQL", npm: ["mysql2", "mysql"], go: ["github.com/go-sql-driver/mysql"], py: ["pymysql", "mysqlclient"] },
      { name: "MongoDB", npm: ["mongodb", "mongoose"], go: ["go.mongodb.org/mongo-driver"], py: ["pymongo", "motor"] },
      { name: "Redis", npm: ["redis", "ioredis", "@upstash/redis"], go: ["github.com/redis/go-redis/v9"], py: ["redis"] },
      { name: "Supabase", npm: ["@supabase/supabase-js"], py: ["supabase"] },
      { name: "Firebase", npm: ["firebase", "firebase-admin"], py: ["firebase-admin"] },
    ],
  },
  {
    id: "http-client",
    per: "package",
    uses: "for HTTP requests",
    another: "another HTTP client",
    things: [
      { name: "axios", npm: ["axios"] },
      { name: "got", npm: ["got"] },
      { name: "ky", npm: ["ky"] },
      { name: "node-fetch", npm: ["node-fetch"] },
      { name: "superagent", npm: ["superagent"] },
      { name: "resty", go: ["github.com/go-resty/resty/v2"] },
      { name: "requests", py: ["requests"] },
      { name: "httpx", py: ["httpx"] },
      { name: "aiohttp", py: ["aiohttp"] },
      { name: "reqwest", rust: ["reqwest"] },
      { name: "ureq", rust: ["ureq"] },
    ],
  },
  {
    id: "test-runner",
    per: "package",
    uses: "for tests",
    another: "another test runner",
    things: [
      { name: "Vitest", npm: ["vitest"] },
      { name: "Jest", npm: ["jest", "ts-jest"] },
      { name: "Mocha", npm: ["mocha"] },
      { name: "AVA", npm: ["ava"] },
      { name: "Jasmine", npm: ["jasmine"] },
      { name: "pytest", py: ["pytest"] },
      { name: "nose2", py: ["nose2"] },
      { name: "Ginkgo", go: ["github.com/onsi/ginkgo/v2"] },
    ],
  },
  {
    id: "ui-framework",
    per: "package",
    uses: "for its UI",
    another: "another UI framework",
    things: [
      { name: "React", npm: ["react"] },
      { name: "Vue", npm: ["vue"] },
      { name: "Svelte", npm: ["svelte"] },
      { name: "Solid", npm: ["solid-js"] },
      { name: "Preact", npm: ["preact"] },
      { name: "Angular", npm: ["@angular/core"] },
    ],
  },
  {
    id: "styling",
    per: "package",
    uses: "for styling",
    another: "another styling library",
    things: [
      { name: "Tailwind", npm: ["tailwindcss"] },
      { name: "styled-components", npm: ["styled-components"] },
      { name: "Emotion", npm: ["@emotion/react", "@emotion/styled"] },
      { name: "Sass", npm: ["sass"] },
      { name: "vanilla-extract", npm: ["@vanilla-extract/css"] },
      { name: "UnoCSS", npm: ["unocss"] },
    ],
  },
  {
    id: "auth",
    per: "repo",
    uses: "for sign-in",
    another: "another auth library",
    things: [
      { name: "Auth.js", npm: ["next-auth", "@auth/core"] },
      { name: "Clerk", npm: ["@clerk/*"] },
      { name: "Auth0", npm: ["@auth0/*", "auth0"] },
      { name: "Lucia", npm: ["lucia"] },
      { name: "Passport", npm: ["passport"] },
      { name: "Better Auth", npm: ["better-auth"] },
      { name: "django-allauth", py: ["django-allauth"] },
      { name: "goth", go: ["github.com/markbates/goth"] },
    ],
  },
  {
    id: "deploy",
    per: "repo",
    uses: "to deploy",
    another: "another deploy target",
    things: [
      { name: "Vercel", files: ["vercel.json"] },
      { name: "Netlify", files: ["netlify.toml"] },
      { name: "Fly.io", files: ["fly.toml"] },
      { name: "Render", files: ["render.yaml"] },
      { name: "Cloudflare", files: ["wrangler.toml", "wrangler.json", "wrangler.jsonc"] },
      { name: "Railway", files: ["railway.json", "railway.toml"] },
      { name: "Heroku", files: ["Procfile"] },
    ],
  },
];

// ── reading the repo ────────────────────────────────────────────────────────

/** One suggestion: a complete ask rule, and what it was read from. */
export type Suggestion = {
  /** Stable across runs: the kind, where, and the thing found. What a dismissal records. */
  key: string;
  kind: string;
  /** The package folder it is for (per package), or "" for the whole repo. */
  where: string;
  /** What the repo has: the package name or the file. */
  found: string;
  /** The manifest (or file) it was found in. */
  foundIn: string;
  rule: Rule;
};

const ECO_OF = (base: string): keyof Omit<Thing, "name" | "files"> | undefined =>
  base === "package.json" ? "npm" : base === "go.mod" ? "go" : base === "Cargo.toml" ? "rust" : /^requirements.*\.(txt|in)$|^pyproject\.toml$/.test(base) ? "py" : undefined;

const namesOf = (t: Thing) => [...(t.npm ?? []), ...(t.go ?? []), ...(t.py ?? []), ...(t.rust ?? [])];
const nameMatches = (pattern: string, dep: string) => (pattern.endsWith("/*") ? dep.toLowerCase().startsWith(pattern.slice(0, -1).toLowerCase()) : dep.toLowerCase() === pattern.toLowerCase());

/** A line that adds `name` to a manifest like `base`: the example a rule must catch. */
function manifestLine(base: string, name: string): string {
  const n = name.replace(/\*$/, "x");
  if (base === "go.mod") return `\t${n} v${/\/v(\d+)$/.exec(n)?.[1] ?? "1"}.0.0`;
  if (base === "Cargo.toml") return `${n} = "1"`;
  if (base === "pyproject.toml") return `"${n}>=1.0",`;
  if (/^requirements/.test(base)) return `${n}==1.0`;
  return `"${n}": "^1.0.0",`;
}

/** Dismissed suggestions, by key, per repo: `suggestions.json` in the data dir. */
function dismissedPath(env: Env): string {
  return path.join(defaultDataDir(env as NodeJS.ProcessEnv), "suggestions.json");
}

type Dismissed = { dismissed: { key: string; repo: string; at: string }[] };

function readDismissed(env: Env): Dismissed {
  try {
    const j = JSON.parse(fs.readFileSync(dismissedPath(env), "utf8")) as Partial<Dismissed>;
    return { dismissed: Array.isArray(j.dismissed) ? j.dismissed.filter((d) => d && typeof d.key === "string" && typeof d.repo === "string") : [] };
  } catch {
    return { dismissed: [] };
  }
}

/** A rule in force for `repo` that already names one of `names` (a dependency or a path). */
function covered(rules: Rule[], repo: string, names: string[]): boolean {
  const lower = new Set(names.map((n) => n.toLowerCase()));
  return rules.some((r) => {
    const inRepo = !r.scope.repos || r.scope.repos.some((x) => x === repo || x === path.basename(repo));
    return inRepo && [...(r.match.deps ?? []), ...(r.match.imports ?? []), ...(r.match.paths ?? [])].some((p) => lower.has(p.toLowerCase()));
  });
}

/** Tooling, vendored code and fixtures, not the app: a dot-folder, vendor, third_party, fixtures, testdata. */
const notTheApp = (file: string) => file.split("/").slice(0, -1).some((seg) => seg.startsWith(".") || /^(vendor|third_party|node_modules|fixtures|__fixtures__|testdata)$/.test(seg));

const cache = new Map<string, { at: number; read: ReturnType<typeof manifestsAtHead> }>();
const CACHE_MS = 30_000;

/**
 * The suggestions for the repo at `root` (its main checkout), at most `limit`:
 * per kind, where the repo (or a package) has exactly one thing of it, no
 * active rule names that kind, and it was not dismissed. `rules`: the rules in
 * force (default: the rules file). Never throws; none outside a git repo.
 */
export function suggestRules(root: string, opts: { env?: Env; rules?: Rule[]; limit?: number; now?: number } = {}): Suggestion[] {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  let hit = cache.get(root);
  if (!hit || now - hit.at > CACHE_MS) {
    hit = { at: now, read: manifestsAtHead(root) };
    cache.set(root, hit);
  }
  const repo = hit.read;
  if (!repo || !repo.manifests.length) return [];
  let rules = opts.rules;
  if (!rules) {
    try {
      rules = loadRules(env).rules;
    } catch {
      return [];
    }
  }
  const gone = new Set(readDismissed(env).dismissed.filter((d) => d.repo === root).map((d) => d.key));
  const out: Suggestion[] = [];
  const taken = new Set(rules.map((r) => r.id));

  for (const kind of KINDS) {
    const all = kind.things.flatMap((t) => [...namesOf(t), ...(t.files ?? [])]);
    if (covered(rules, root, all)) continue;
    // What each scope has of this kind: thing name to the name found and where.
    type Found = { thing: Thing; name: string; file: string };
    const scopes = new Map<string, Found[]>();
    const note = (where: string, f: Found) => {
      const list = scopes.get(where) ?? [];
      if (!list.some((x) => x.thing === f.thing)) list.push(f);
      scopes.set(where, list);
    };
    for (const m of repo.manifests.filter((x) => !notTheApp(x.file))) {
      const dir = path.posix.dirname(m.file);
      const where = kind.per === "repo" ? "" : dir === "." ? "" : dir;
      for (const t of kind.things) {
        const name = m.deps.find((d) => namesOf(t).some((p) => nameMatches(p, d)));
        if (name) note(where, { thing: t, name, file: m.file });
      }
    }
    if (kind.things.some((t) => t.files)) {
      for (const f of repo.files.filter((x) => !notTheApp(x))) {
        const t = kind.things.find((x) => x.files?.includes(path.posix.basename(f)));
        if (t) note("", { thing: t, name: path.posix.basename(f), file: f });
      }
    }
    // Per package: the root manifest's rule would cover every package, so it is offered only when no package differs.
    const things = new Set([...scopes.values()].flatMap((l) => l.map((f) => f.thing)));
    for (const [where, found] of scopes) {
      if (found.length !== 1) continue;
      if (kind.per === "package" && where === "" && things.size > 1) continue;
      const f = found[0];
      const key = `${kind.id}:${where || "."}:${f.thing.name}`;
      if (gone.has(key)) continue;
      const rule = suggestionRule(kind, f, where, root, taken);
      if (!rule) continue;
      taken.add(rule.id);
      out.push({ key, kind: kind.id, where, found: f.name, foundIn: f.file, rule });
    }
  }
  return out.slice(0, opts.limit ?? Infinity);
}

/** The ask rule for one finding: the other things' names (or files), this repo, the package's paths, an example. */
function suggestionRule(kind: Kind, f: { thing: Thing; name: string; file: string }, where: string, root: string, taken: Set<string>): Rule | undefined {
  const others = kind.things.filter((t) => t !== f.thing);
  const base = path.posix.basename(f.file);
  const isFile = !!f.thing.files;
  const match = isFile ? { paths: others.flatMap((t) => t.files ?? []) } : { deps: others.flatMap(namesOf) };
  if (!(match.paths ?? match.deps)?.length) return undefined;
  // The example: another thing of the kind, added where this one is.
  let example: Rule["example"];
  if (isFile) {
    const file = others.flatMap((t) => t.files ?? [])[0];
    example = { file, text: file };
  } else {
    const eco = ECO_OF(base);
    const other = (eco ? others.flatMap((t) => t[eco] ?? []) : [])[0];
    example = other ? { file: f.file, text: manifestLine(base, other) } : { file: where ? `${where}/package.json` : "package.json", text: manifestLine("package.json", others.flatMap((t) => t.npm ?? [])[0] ?? others.flatMap(namesOf)[0]) };
  }
  const subject = where ? where : "This repo";
  const say = isFile ? `${subject} deploys with ${f.thing.name} (${f.name}). Ask before adding ${kind.another}.` : `${subject} uses ${f.name} ${kind.uses}. Ask before adding ${kind.another}.`;
  let id = `keep-one-${kind.id}${where ? `-${slug(where)}` : ""}`;
  for (let n = 2; taken.has(id); n++) id = `keep-one-${kind.id}${where ? `-${slug(where)}` : ""}-${n}`;
  const draft: Rule = {
    id,
    say,
    verdict: "ask",
    scope: { repos: [root], ...(where ? { paths: [`${where}/**`] } : {}) },
    match,
    example,
    provenance: { by: "suggested", at: new Date().toISOString().slice(0, 10) },
  };
  try {
    return parseRules(JSON.stringify({ rules: [ruleToJson(draft)] }), "a suggested rule")[0];
  } catch {
    return undefined;
  }
}

// ── taking or leaving one ──

/** `restore`: a dismissal taken back (`u` in the pane), so it is suggested again. */
export type SuggestionOutcome = { action: "accept" | "dismiss" | "restore"; suggestion: Suggestion; done: boolean; refused?: string };

/**
 * Accept: save its rule through `saveRule` (its example must be caught), after
 * the terminal check. The rule then names the kind, so it is not suggested
 * again. Never throws.
 */
export function acceptSuggestion(s: Suggestion, opts: { env?: Env; check?: () => string[] } = {}): SuggestionOutcome {
  const why = (opts.check ?? answerRefusals)();
  if (why.length) return { action: "accept", suggestion: s, done: false, refused: `writing a rule is off here: ${why.join(", and ")}` };
  try {
    saveRule(s.rule, opts.env ?? process.env);
    return { action: "accept", suggestion: s, done: true };
  } catch (err) {
    return { action: "accept", suggestion: s, done: false, refused: err instanceof RuleNotCaughtError ? "it does not catch its own example" : (err as Error).message };
  }
}

/** `suggestions.json` written whole, through a temp file and a rename. */
function writeDismissed(env: Env, doc: Dismissed): void {
  const file = dismissedPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/** Dismiss it in this repo: its key goes in `suggestions.json` in the data dir, and it is not suggested again until `restoreSuggestion`. Never throws. */
export function dismissSuggestion(s: Suggestion, root: string, opts: { env?: Env; check?: () => string[]; now?: Date } = {}): SuggestionOutcome {
  const env = opts.env ?? process.env;
  const why = (opts.check ?? answerRefusals)();
  if (why.length) return { action: "dismiss", suggestion: s, done: false, refused: `writing is off here: ${why.join(", and ")}` };
  try {
    const doc = readDismissed(env);
    if (!doc.dismissed.some((d) => d.key === s.key && d.repo === root)) doc.dismissed.push({ key: s.key, repo: root, at: (opts.now ?? new Date()).toISOString().slice(0, 10) });
    writeDismissed(env, doc);
    return { action: "dismiss", suggestion: s, done: true };
  } catch (err) {
    return { action: "dismiss", suggestion: s, done: false, refused: (err as Error).message };
  }
}

/**
 * Take a dismissal back: its key leaves `suggestions.json` for this repo, so
 * it is suggested again, after the terminal check. The other entries stay as
 * they are. Never throws.
 */
export function restoreSuggestion(s: Suggestion, root: string, opts: { env?: Env; check?: () => string[] } = {}): SuggestionOutcome {
  const env = opts.env ?? process.env;
  const why = (opts.check ?? answerRefusals)();
  if (why.length) return { action: "restore", suggestion: s, done: false, refused: `writing is off here: ${why.join(", and ")}` };
  try {
    const doc = readDismissed(env);
    const left = doc.dismissed.filter((d) => !(d.key === s.key && d.repo === root));
    if (left.length !== doc.dismissed.length) writeDismissed(env, { ...doc, dismissed: left });
    return { action: "restore", suggestion: s, done: true };
  } catch (err) {
    return { action: "restore", suggestion: s, done: false, refused: (err as Error).message };
  }
}

/** The footer after `a`, `x` or `u` on a suggested rule: the act and the key that takes it back, or the reason nothing was written. */
export function describeSuggestion(o: SuggestionOutcome): string {
  const said = `"${o.suggestion.rule.say}"`;
  if (!o.done) return `Not ${o.action === "accept" ? "saved" : o.action === "dismiss" ? "dismissed" : "put back"}: ${o.refused ?? "unknown"}.`;
  if (o.action === "accept") return `Saved: ask ${said} x on it in Rules retires it.`;
  if (o.action === "dismiss") return `Dismissed in this repo: ${said} It is not suggested again. u puts it back.`;
  return `Put back: ${said} is suggested again under Rules.`;
}

/** What it matches, in a few words: "pg, postgres, mysql2 and 14 more". */
export function suggestionMatches(s: Suggestion, shown = 4): string {
  const list = s.rule.match.deps ?? s.rule.match.paths ?? [];
  return list.length > shown ? `${list.slice(0, shown).join(", ")} and ${list.length - shown} more` : list.join(", ");
}

/** `tdmcli rules suggest`: the list, plain, for a repo. Saves nothing and needs no terminal. */
export function suggestText(root: string, env: Env = process.env): string {
  const list = suggestRules(root, { env });
  const name = path.basename(root);
  if (!list.length) return `No suggestions for ${name}: no kind it has exactly one of is left without a rule.\n`;
  const rows = list.map((s) => `${s.rule.id}  ask  "${s.rule.say}"\n    found ${s.found} in ${s.foundIn}; asks on ${suggestionMatches(s, 6)}\n    example ${s.rule.example.file ? `${s.rule.example.file}: ` : ""}${s.rule.example.text.trim()}`);
  return `${list.length} suggested ${list.length === 1 ? "rule" : "rules"} for ${name} (nothing is saved; take or dismiss them in the pane's Rules):\n\n${rows.join("\n\n")}\n`;
}
