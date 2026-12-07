/**
 * The shipped map of a finished epic (TDM-43): what changed, computed from git
 * history and the board, not written by an agent. The same history gives the
 * same map, and it can be made again at any time.
 *
 *   shippedMap(git, input)   git reads and ticket rows in, the map out
 *   renderShipped(map)       the map as the markdown note in the `Shipped` tab
 *   writeShipped(io, ...)    that note created, or rewritten in place
 *
 * Seven parts, in this order: the ship state, the tickets with their commits,
 * what changed by area, behaviour (the state machines the tickets' results
 * state against the ones their bodies planned), tests and docs, checks, and
 * last, labelled, the one paragraph an agent wrote (`epicSummary`).
 *
 * Nothing here writes to the repo. The only git commands are reads.
 */
import { pairStatecharts, parseStatecharts, type Statechart } from "./statechart.js";

export const SHIPPED_TAB = "Shipped";

/** One git command in the repo: its exit code and what it printed. */
export type GitRun = (args: string[]) => Promise<{ code: number; stdout: string }>;

export type ShippedTicket = {
  id: string;
  /** `TDM-45`. A ticket made before numbering has none, and then only its links find commits. */
  ref?: string;
  title: string;
  state: string;
  /** ISO. A commit older than its ticket is not the ticket's, whatever its subject says (another board may have used the number). */
  createdAt?: string;
  updatedAt?: string;
  body?: string;
  result?: string;
  /** The completion's links: a `/commit/<hash>` among them names a commit. */
  links?: string[];
};

export type ShippedInput = {
  epic: { id: string; title: string; summary?: string };
  tickets: ShippedTicket[];
};

type FileStatus = "added" | "changed" | "deleted";
type CommitFile = { path: string; added: number; removed: number; status: FileStatus; /** Test cases this commit adds to it, for a test file. */ cases: number };
export type ShippedCommit = { hash: string; date: string; subject: string; files: CommitFile[]; testCases: number };

export type ShipState =
  | { kind: "not committed" }
  | { kind: "committed, not pushed"; commits: number; pushed: number; remote?: string }
  | { kind: "pushed, in no release"; commits: number; remote: string }
  | { kind: "released"; commits: number; remote: string; tags: string[] };

export type ShippedMap = {
  epic: { id: string; title: string; summary?: string };
  /** The day its last ticket was written (ISO date), from the board. */
  finished?: string;
  state: ShipState;
  tickets: Array<{ ref: string; title: string; state: string; commits: Array<{ hash: string; subject: string }> }>;
  areas: Array<{ area: string; files: number; added: number; removed: number; filesAdded: number; filesDeleted: number; tickets: string[] }>;
  /** Files that commits of two or more tickets touched. */
  shared: Array<{ path: string; tickets: string[] }>;
  behaviour: Array<{ ticket: string; machine: string; verdict: string }>;
  tests: Array<{ path: string; status: FileStatus; cases: number }>;
  docs: string[];
  checks: Array<{ ticket: string; command: string; record: "passed" | "no record" }>;
  totals: { commits: number; files: number; added: number; removed: number; testCases: number };
};

/**
 * The trailer Tandem's landing writes into each commit it lands (vcs.ts
 * `landingProvenance`): `Tandem-Ticket: TDM-45`. Those commits' subjects do not
 * carry the ref, so without it an epic landed by Tandem finds no commit (TDM-116).
 */
export const TICKET_TRAILER = "Tandem-Ticket";

/** How far back the history is read for ticket refs. */
const LOG_LIMIT = 5000;
const SEP = "\x1f";
/** One commit as the log reads it: hash, committer date, its `Tandem-Ticket` values, then the subject last (it may hold anything). */
const COMMIT_FORMAT = `%H${SEP}%cI${SEP}%(trailers:key=${TICKET_TRAILER},valueonly,separator=%x2C)${SEP}%s`;

type LogEntry = { hash: string; date: string; tickets: string; subject: string };

const logEntry = (line: string): LogEntry | undefined => {
  const [hash, date, tickets, ...subject] = line.split(SEP);
  return hash ? { hash, date: date ?? "", tickets: tickets ?? "", subject: subject.join(SEP) } : undefined;
};

const lines = (s: string) => s.split("\n").map((l) => l.replace(/\r$/, "")).filter(Boolean);
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** `TDM-9` before `TDM-10`, `v0.2.2` before `v0.10.0`: digits compared as numbers, the rest as text. */
export function byNatural(a: string, b: string): number {
  const split = (s: string) => s.match(/\d+|\D+/g) ?? [];
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const n = /^\d/.test(x[i]) && /^\d/.test(y[i]) ? Number(x[i]) - Number(y[i]) : byText(x[i], y[i]);
    if (n) return n;
  }
  return x.length - y.length;
}

/** A test file by its path: a `test`/`tests`/`__tests__` folder, `.test.`/`.spec.`, Go's `_test.go`, Python's `test_*.py`. */
export function isTestPath(path: string): boolean {
  return /(^|\/)(tests?|__tests__)\//.test(path) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(path) || /_test\.go$/.test(path) || /(^|\/)test_[^/]*\.py$/.test(path);
}

export const isDocPath = (path: string) => /\.mdx?$/i.test(path);

/** The area a file is counted under: its top two folders, the one folder of a file one level down, `(root)` for a file at the top. */
export function areaOf(path: string): string {
  const segs = path.split("/");
  return segs.length >= 3 ? `${segs[0]}/${segs[1]}` : segs.length === 2 ? segs[0] : "(root)";
}

/** Does the subject carry this ticket's ref before a colon (`TDM-45: …`, `launch/TDM-45: …`), and not a longer one (`TDM-450:`)? */
export function subjectNames(subject: string, ref: string): boolean {
  const esc = ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9-])${esc}:`, "i").test(subject);
}

/** Do a commit's `Tandem-Ticket` values (comma-separated, as the log reads them) name this ticket, and not a longer ref (`TDM-450`)? */
export function trailerNames(values: string, ref: string): boolean {
  const want = ref.trim().toLowerCase();
  return !!want && values.split(",").some((v) => v.trim().toLowerCase() === want);
}

/**
 * Every landing note in a board result: `Landed <sha> on <branch> (`, with its
 * repo when there are several (`repo: Landed ...`). Every landing writes one
 * (vcs.ts), also those made before commits carried the `Tandem-Ticket` trailer
 * (TDM-82). `tdmcli trace` reads them too (trace-cli.ts).
 */
export function landedFrom(result: string | undefined): { repo?: string; sha: string; branch: string; checkPassed: boolean }[] {
  const out: { repo?: string; sha: string; branch: string; checkPassed: boolean }[] = [];
  for (const line of (result ?? "").split("\n")) {
    const m = /^(?:([\w.-]+): )?Landed ([0-9a-f]{7,40}) on (\S+) \((.*)$/.exec(line.trim());
    if (m) out.push({ ...(m[1] ? { repo: m[1] } : {}), sha: m[2], branch: m[3], checkPassed: /check `[^`]*` passed/.test(m[4]) });
  }
  return out;
}

/** The commit hashes a completion's links name: the hex after `/commit/`. */
export function linkedHashes(links: string[] | undefined): string[] {
  return (links ?? []).flatMap((l) => /\/commits?\/([0-9a-f]{7,40})(?:[/?#]|$)/i.exec(l)?.[1].toLowerCase() ?? []);
}

async function out(git: GitRun, args: string[]): Promise<string | undefined> {
  const r = await git(args);
  return r.code === 0 ? r.stdout : undefined;
}

/** One commit's files and the test cases it adds. */
async function readCommit(git: GitRun, hash: string, date: string, subject: string): Promise<ShippedCommit> {
  const status = new Map<string, FileStatus>();
  for (const l of lines((await out(git, ["show", "--format=", "--name-status", "--no-renames", hash])) ?? "")) {
    const [s, path] = l.split("\t");
    if (path) status.set(path, s === "A" ? "added" : s === "D" ? "deleted" : "changed");
  }
  const files: CommitFile[] = [];
  for (const l of lines((await out(git, ["show", "--format=", "--numstat", "--no-renames", hash])) ?? "")) {
    const [a, d, path] = l.split("\t");
    // A binary file's counts are `-`.
    if (path) files.push({ path, added: Number(a) || 0, removed: Number(d) || 0, status: status.get(path) ?? "changed", cases: 0 });
  }
  files.sort((x, y) => byText(x.path, y.path));
  const tests = files.filter((f) => isTestPath(f.path) && f.status !== "deleted");
  if (tests.length) {
    // An added line that opens a test case, counted under the file the diff says it is in.
    // The paths are from the repo's top, wherever in it this runs.
    const diff = (await out(git, ["show", "--format=", "--unified=0", "--no-renames", hash, "--", ...tests.map((f) => `:(top,literal)${f.path}`)])) ?? "";
    let at: CommitFile | undefined;
    for (const l of lines(diff)) {
      if (l.startsWith("+++ ")) at = tests.find((f) => l === `+++ b/${f.path}`);
      else if (at && (/^\+\s*(?:test|it)(?:\.[a-z]+)?\(/.test(l) || /^\+func Test[A-Z_]/.test(l) || /^\+\s*def test_/.test(l))) at.cases++;
    }
  }
  return { hash, date, subject, files, testCases: tests.reduce((n, f) => n + f.cases, 0) };
}

/** The remote's default branch as this checkout last saw it: `origin/main`. Undefined with no remote. */
async function remoteDefault(git: GitRun): Promise<string | undefined> {
  const head = (await out(git, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]))?.trim();
  if (head) return head;
  for (const name of ["main", "master"]) {
    if ((await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${name}`])).code === 0) return `origin/${name}`;
  }
  return undefined;
}

async function shipState(git: GitRun, hashes: string[]): Promise<ShipState> {
  if (!hashes.length) return { kind: "not committed" };
  const remote = await remoteDefault(git);
  if (!remote) return { kind: "committed, not pushed", commits: hashes.length, pushed: 0 };
  let pushed = 0;
  for (const h of hashes) if ((await git(["merge-base", "--is-ancestor", h, remote])).code === 0) pushed++;
  if (pushed < hashes.length) return { kind: "committed, not pushed", commits: hashes.length, pushed, remote };
  // A release holds the epic when one tag contains every commit of it.
  let tags: Set<string> | undefined;
  for (const h of hashes) {
    const has = new Set(lines((await out(git, ["tag", "--contains", h])) ?? "").map((t) => t.trim()));
    tags = tags ? new Set([...tags].filter((t) => has.has(t))) : has;
    if (!tags.size) break;
  }
  const names = [...(tags ?? [])].sort(byNatural);
  return names.length ? { kind: "released", commits: hashes.length, remote, tags: names } : { kind: "pushed, in no release", commits: hashes.length, remote };
}

const chartsIn = (text: string | undefined): Statechart[] => (text && /state[\s-]?chart/i.test(text) ? parseStatecharts(text) : []);

/** What one ticket's result states it built, against what its body planned. */
function behaviourOf(t: ShippedTicket, ref: string): ShippedMap["behaviour"] {
  const planned = chartsIn(t.body);
  const built = chartsIn(t.result);
  if (!planned.length && !built.length) return [];
  const count = (n: number) => `${n} transition${n === 1 ? "" : "s"}`;
  const pairing = pairStatecharts(planned, built);
  const rows = pairing.pairs.map((p) => {
    if (!p.built || !p.diff) return { ticket: ref, machine: p.planned.name, verdict: "planned, not stated as built" };
    const more = p.diff.onlyBuilt.length;
    const less = p.diff.onlyPlanned.length;
    return {
      ticket: ref,
      machine: p.built.name,
      verdict: more || less ? `built, differs from the plan: ${count(more)} added, ${count(less)} of the plan left out (${count(p.built.transitions.length)} in all)` : `built as planned (${count(p.built.transitions.length)})`,
    };
  });
  return [...rows, ...pairing.extra.map((c) => ({ ticket: ref, machine: c.name, verdict: `built, not in the plan (${count(c.transitions.length)})` }))];
}

/** The ticket's `Check:` command: a line that starts with it, backticks or not. */
function checkOf(body: string | undefined): string | undefined {
  const m = /^[ \t]*Check:[ \t]*`?([^`\n]+?)`?[ \t]*$/im.exec(body ?? "");
  return m?.[1].trim() || undefined;
}

/**
 * The map. Commits are found four ways and only these four: in HEAD's history
 * and not older than the ticket, a subject that carries the ticket's ref or a
 * `Tandem-Ticket` trailer that names it (a commit Tandem landed); a completion
 * link that names a commit this repo has; and the result's `Landed <sha>` line
 * (TDM-119), when HEAD's history has that commit, or when nothing else found
 * one. That last condition keeps a landing that was later cherry-picked from
 * counting twice, and still shows a landing that is not merged yet.
 */
export async function shippedMap(git: GitRun, input: ShippedInput): Promise<ShippedMap> {
  const tickets = [...input.tickets].sort((a, b) => byNatural(a.ref ?? a.id, b.ref ?? b.id));
  const log = lines((await out(git, ["log", `--max-count=${LOG_LIMIT}`, `--format=${COMMIT_FORMAT}`, "HEAD"])) ?? "").flatMap((l) => logEntry(l) ?? []);
  const known = new Map(log.map((c) => [c.hash, c]));
  const commits = new Map<string, ShippedCommit>();
  const ofTicket = new Map<string, string[]>();

  for (const t of tickets) {
    const ref = t.ref ?? t.id;
    const mine: LogEntry[] = [];
    const since = t.createdAt ? Date.parse(t.createdAt) : NaN;
    if (t.ref) {
      const ref = t.ref;
      for (const c of log) if ((subjectNames(c.subject, ref) || trailerNames(c.tickets, ref)) && !(Date.parse(c.date) < since)) mine.push(c);
    }
    for (const short of linkedHashes(t.links)) {
      const full = (await out(git, ["rev-parse", "--verify", "--quiet", `${short}^{commit}`]))?.trim();
      if (!full || mine.some((c) => c.hash === full)) continue;
      const meta = known.get(full) ?? (await out(git, ["show", "-s", `--format=${COMMIT_FORMAT}`, full]).then((s) => logEntry((s ?? "").trim())));
      if (meta) mine.push(meta);
    }
    const before = mine.length;
    for (const { sha } of landedFrom(t.result)) {
      const full = (await out(git, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]))?.trim();
      if (!full || mine.some((c) => c.hash === full)) continue;
      const inHistory = known.get(full);
      if (inHistory) mine.push(inHistory);
      else if (!before) {
        const meta = await out(git, ["show", "-s", `--format=${COMMIT_FORMAT}`, full]).then((s) => logEntry((s ?? "").trim()));
        if (meta) mine.push(meta);
      }
    }
    mine.sort((a, b) => byText(a.date, b.date) || byText(a.hash, b.hash));
    for (const c of mine) if (!commits.has(c.hash)) commits.set(c.hash, await readCommit(git, c.hash, c.date, c.subject));
    ofTicket.set(ref, mine.map((c) => c.hash));
  }

  const ordered = [...commits.values()].sort((a, b) => byText(a.date, b.date) || byText(a.hash, b.hash));
  type FileRoll = { added: number; removed: number; first: FileStatus; last: FileStatus; tickets: Set<string>; cases: number };
  const files = new Map<string, FileRoll>();
  for (const c of ordered) {
    const refs = [...ofTicket].filter(([, hashes]) => hashes.includes(c.hash)).map(([ref]) => ref);
    for (const f of c.files) {
      const roll = files.get(f.path) ?? { added: 0, removed: 0, first: f.status, last: f.status, tickets: new Set<string>(), cases: 0 };
      roll.added += f.added;
      roll.removed += f.removed;
      roll.last = f.status;
      for (const r of refs) roll.tickets.add(r);
      roll.cases += f.cases;
      files.set(f.path, roll);
    }
  }

  const areas = new Map<string, ShippedMap["areas"][number] & { set: Set<string> }>();
  for (const [path, f] of files) {
    const area = areaOf(path);
    const a = areas.get(area) ?? { area, files: 0, added: 0, removed: 0, filesAdded: 0, filesDeleted: 0, tickets: [], set: new Set<string>() };
    a.files++;
    a.added += f.added;
    a.removed += f.removed;
    if (f.first === "added" && f.last !== "deleted") a.filesAdded++;
    if (f.last === "deleted" && f.first !== "added") a.filesDeleted++;
    for (const r of f.tickets) a.set.add(r);
    areas.set(area, a);
  }

  const paths = [...files.keys()].sort(byText);
  const finished = tickets.map((t) => t.updatedAt ?? "").filter(Boolean).sort(byText).pop()?.slice(0, 10);
  return {
    epic: { id: input.epic.id, title: input.epic.title, ...(input.epic.summary?.trim() ? { summary: input.epic.summary.trim() } : {}) },
    ...(finished ? { finished } : {}),
    state: await shipState(git, ordered.map((c) => c.hash)),
    tickets: tickets.map((t) => ({
      ref: t.ref ?? t.id,
      title: t.title,
      state: t.state,
      commits: (ofTicket.get(t.ref ?? t.id) ?? []).map((h) => ({ hash: h, subject: commits.get(h)?.subject ?? "" })),
    })),
    areas: [...areas.values()].sort((a, b) => byText(a.area, b.area)).map(({ set, ...a }) => ({ ...a, tickets: [...set].sort(byNatural) })),
    shared: paths.filter((p) => files.get(p)!.tickets.size > 1).map((p) => ({ path: p, tickets: [...files.get(p)!.tickets].sort(byNatural) })),
    behaviour: tickets.flatMap((t) => behaviourOf(t, t.ref ?? t.id)),
    tests: paths.filter((p) => isTestPath(p)).map((p) => ({ path: p, status: files.get(p)!.last === "deleted" ? "deleted" : files.get(p)!.first === "added" ? "added" : "changed", cases: files.get(p)!.cases })),
    docs: paths.filter((p) => isDocPath(p) && files.get(p)!.last !== "deleted"),
    checks: tickets.flatMap((t) => {
      const command = checkOf(t.body);
      return command ? [{ ticket: t.ref ?? t.id, command, record: /check `[^`]*` passed/i.test(t.result ?? "") ? ("passed" as const) : ("no record" as const) }] : [];
    }),
    totals: {
      commits: ordered.length,
      files: files.size,
      added: [...files.values()].reduce((n, f) => n + f.added, 0),
      removed: [...files.values()].reduce((n, f) => n + f.removed, 0),
      testCases: ordered.reduce((n, c) => n + c.testCases, 0),
    },
  };
}

/** The one line that answers "is it shipped". */
export function shipStateLine(s: ShipState): string {
  const n = (k: number) => `${k} commit${k === 1 ? "" : "s"}`;
  switch (s.kind) {
    case "not committed":
      return "not committed: no commit carries a ticket of this epic";
    case "committed, not pushed":
      return s.remote ? `committed, not pushed: ${s.pushed} of ${n(s.commits)} on ${s.remote}` : `committed, not pushed: ${n(s.commits)}, and this repo has no remote`;
    case "pushed, in no release":
      return `pushed, in no release: ${n(s.commits)} on ${s.remote}, in no tag`;
    case "released":
      return `released in ${s.tags.map((t) => `\`${t}\``).join(", ")}: ${n(s.commits)} on ${s.remote}`;
  }
}

/** The marker that makes a note this epic's: `writeShipped` finds the note by it. */
export const shippedMarker = (epicId: string) => `<!-- tandem:shipped ${epicId} -->`;

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
const short = (hash: string) => hash.slice(0, 7);

/** The map as the note in the `Shipped` tab. The same map gives the same text. */
export function renderShipped(map: ShippedMap): string {
  const o: string[] = [];
  o.push(`## Shipped: ${map.epic.title}${map.finished ? ` (finished ${map.finished})` : ""}`, "");
  o.push("Computed from git history and the board, not written by an agent. `tdmcli shipped` computes it again.", "");
  o.push(`**Ship state:** ${shipStateLine(map.state)}`, "");
  const t = map.totals;
  o.push(`${t.commits} commit${t.commits === 1 ? "" : "s"}, ${t.files} file${t.files === 1 ? "" : "s"}, +${t.added} −${t.removed} lines, ${t.testCases} test case${t.testCases === 1 ? "" : "s"} added.`, "");

  o.push("### Tickets", "", "| Ticket | State | Commits |", "| --- | --- | --- |");
  for (const k of map.tickets) {
    const commits = k.commits.length ? k.commits.map((c) => `\`${short(c.hash)}\``).join(", ") : k.state === "done" ? "no commit found" : "";
    o.push(`| ${cell(`${k.ref} ${k.title}`)} | ${cell(k.state)} | ${commits} |`);
  }
  o.push("");

  o.push("### What changed, by area", "");
  if (map.areas.length) {
    o.push("| Area | Files | Added | Removed | New files | Deleted files | Tickets |", "| --- | --- | --- | --- | --- | --- | --- |");
    for (const a of map.areas) o.push(`| \`${cell(a.area)}\` | ${a.files} | +${a.added} | −${a.removed} | ${a.filesAdded} | ${a.filesDeleted} | ${a.tickets.join(", ")} |`);
    if (map.shared.length) {
      o.push("", "Files that more than one ticket changed:", "");
      for (const s of map.shared) o.push(`- \`${s.path}\`: ${s.tickets.join(", ")}`);
    }
  } else o.push("No commit, so no file.");
  o.push("");

  o.push("### Behaviour", "");
  if (map.behaviour.length) for (const b of map.behaviour) o.push(`- ${b.ticket} \`${cell(b.machine)}\`: ${b.verdict}`);
  else o.push("No ticket of this epic plans or states a state machine.");
  o.push("");

  o.push("### Tests and docs", "");
  if (map.tests.length) {
    o.push(`Test files (${t.testCases} case${t.testCases === 1 ? "" : "s"} added):`, "");
    for (const f of map.tests) o.push(`- \`${f.path}\` (${f.status === "added" ? "new" : f.status})${f.cases ? `: +${f.cases}` : ""}`);
  } else o.push("No test file changed.");
  o.push("");
  if (map.docs.length) {
    o.push("Docs changed, which is where how to use it is written:", "");
    for (const d of map.docs) o.push(`- \`${d}\``);
  } else o.push("No doc changed.");
  o.push("");

  o.push("### Checks", "");
  if (map.checks.length) for (const c of map.checks) o.push(`- ${c.ticket} \`${cell(c.command)}\`: ${c.record === "passed" ? "passed, recorded by the gate" : "no record that the gate ran it"}`);
  else o.push("No ticket of this epic has a `Check:` line.");
  o.push("");

  if (map.epic.summary) {
    o.push("### In the agent's words", "", "The one part that is not computed:", "");
    for (const l of map.epic.summary.split("\n")) o.push(`> ${l}`.trimEnd());
    o.push("");
  }
  o.push(shippedMarker(map.epic.id));
  return o.join("\n");
}

/** The `Shipped` tab, read and written. */
export interface ShippedIO {
  /** The tab's notes; empty when there is no such tab yet. */
  read(): Promise<Array<{ noteId: string; body: string }>>;
  update(noteId: string, body: string): Promise<void>;
  /** Add a note to the tab, creating the tab when it does not exist. */
  create(body: string): Promise<{ noteId: string }>;
}

type ShippedGateway = {
  getIfAvailable<T>(path: string): Promise<T | null>;
  patch(path: string, body: unknown): Promise<unknown>;
};

export function gatewayShippedIO(gateway: ShippedGateway, create: (body: string) => Promise<{ noteId: string }>): ShippedIO {
  return {
    async read() {
      const served = await gateway.getIfAvailable<{ document?: unknown; notes?: Array<{ id?: string; body?: string }> }>(`/api/canvas/documents/${encodeURIComponent(SHIPPED_TAB)}/notes`);
      return (served?.notes ?? []).map((n) => ({ noteId: String(n.id ?? ""), body: n.body ?? "" }));
    },
    async update(noteId, body) {
      await gateway.patch(`/api/canvas/notes/${encodeURIComponent(noteId)}`, { body });
    },
    create,
  };
}

/** The epic's note written: created the first time, rewritten in place after, left alone when the text is the same. */
export async function writeShipped(io: ShippedIO, epicId: string, text: string): Promise<{ noteId: string; wrote: "created" | "updated" | "unchanged" }> {
  const marker = shippedMarker(epicId);
  const hit = (await io.read()).find((n) => n.body.includes(marker));
  if (!hit) return { noteId: (await io.create(text)).noteId, wrote: "created" };
  if (hit.body.trim() === text.trim()) return { noteId: hit.noteId, wrote: "unchanged" };
  await io.update(hit.noteId, text);
  return { noteId: hit.noteId, wrote: "updated" };
}

/** A board's task rows as the map takes them: the tickets of one epic. */
export function shippedTicketsOf(rows: unknown[], epicId: string): ShippedTicket[] {
  const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  return (rows as Array<Record<string, any>>)
    .filter((r) => r?.payload?.epicId === epicId)
    .map((r) => {
      const links = Array.isArray(r.payload?.links) ? (r.payload.links as unknown[]).filter((l): l is string => typeof l === "string") : [];
      return {
        id: String(r.id ?? ""),
        ...(text(r.ticketId) ? { ref: r.ticketId as string } : {}),
        title: text(r.payload?.title) ?? "",
        state: String(r.state ?? ""),
        ...(text(r.createdAt) ? { createdAt: r.createdAt as string } : {}),
        ...(text(r.updatedAt) ? { updatedAt: r.updatedAt as string } : {}),
        ...(text(r.payload?.body) ? { body: r.payload.body as string } : {}),
        ...(text(r.result) ?? text(r.payload?.result) ? { result: (text(r.result) ?? text(r.payload?.result)) as string } : {}),
        ...(links.length ? { links } : {}),
      };
    });
}
