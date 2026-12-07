/**
 * Is the tdmcli running here behind the one on npm? (TDM-129)
 *
 * MCP configs run `npx -y tdmcli`, which resolves to a global install when
 * there is one, so a machine can run an old tdmcli for days with nothing
 * saying so. This asks https://registry.npmjs.org/tdmcli/latest for its
 * `version`, at most once a day, and keeps the answer in
 * `<dataDir>/update-check.json`. When npm's version is newer it is said in
 * three places: canvas_connect's `update` field, the pane's top line and a
 * second line of `tdmcli --version`. Same or newer here: nothing.
 *
 * Nothing waits on the request in a tool call or the pane's first paint: they
 * read the cached answer (`UpdateCheck.note`) and the refresh runs in the
 * background. Only `--version` waits, 2 s at most. A failed or slow request
 * says nothing and throws nothing. TANDEM_NO_UPDATE_CHECK=1 or CI: no request.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const UPDATE_URL = "https://registry.npmjs.org/tdmcli/latest";
export const UPDATE_FILE = "update-check.json";
export const UPDATE_TIMEOUT_MS = 2000;
export const UPDATE_EVERY_MS = 24 * 60 * 60 * 1000;

type Env = Record<string, string | undefined>;

/** The one fetch the check makes: GET with an abort signal. `globalThis.fetch` fits. */
export type UpdateFetch = (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

export type UpdateDeps = {
  /** The version running here (server.ts VERSION). */
  version: string;
  env: Env;
  /** TANDEM_DATA_DIR, else ~/.tandem: the cache file lives here. */
  dataDir: string;
  fetch: UpdateFetch;
  /** Default Date.now. */
  now?: () => number;
  /** Default UPDATE_TIMEOUT_MS. */
  timeoutMs?: number;
};

/** The cache file: when npm was last asked, and its answer (kept from before when that ask failed). */
export type UpdateCache = { checkedAt: string; latest?: string };

/** The running version is behind npm's. */
export type UpdateNote = { version: string; latest: string };

const OFF_WORDS = new Set(["", "0", "false", "no", "off"]);
const isSet = (v: string | undefined) => v !== undefined && !OFF_WORDS.has(v.trim().toLowerCase());

/** TANDEM_NO_UPDATE_CHECK=1, or CI set: no request, and nothing said. */
export function updateCheckOff(env: Env): boolean {
  return isSet(env.TANDEM_NO_UPDATE_CHECK) || isSet(env.CI);
}

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** a vs b as semver: -1, 0 or 1; undefined when either is not a version. A prerelease is below its release. */
export function compareVersions(a: string, b: string): number | undefined {
  const pa = SEMVER.exec(a.trim());
  const pb = SEMVER.exec(b.trim());
  if (!pa || !pb) return undefined;
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d) return Math.sign(d);
  }
  const [ra, rb] = [pa[4], pb[4]];
  if (!ra || !rb) return ra === rb ? 0 : ra ? -1 : 1;
  const xa = ra.split(".");
  const xb = rb.split(".");
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    if (xa[i] === undefined) return -1;
    if (xb[i] === undefined) return 1;
    const na = /^\d+$/.test(xa[i]);
    const nb = /^\d+$/.test(xb[i]);
    if (na && nb) {
      const d = Number(xa[i]) - Number(xb[i]);
      if (d) return Math.sign(d);
    } else if (na !== nb) return na ? -1 : 1;
    else if (xa[i] !== xb[i]) return xa[i] < xb[i] ? -1 : 1;
  }
  return 0;
}

/** The note when `latest` is newer than `version`; else undefined. */
export function behind(version: string, latest: string | undefined): UpdateNote | undefined {
  return latest !== undefined && compareVersions(latest, version) === 1 ? { version, latest } : undefined;
}

/** canvas_connect's `update` field. */
export function updateText(n: UpdateNote): string {
  return `tdmcli ${n.version} is running and ${n.latest} is on npm. Update: npm install -g tdmcli@${n.latest}, then restart open agent sessions and panes.`;
}

/** The pane's top line, dim: `tdmcli 0.5.4 · 0.5.5 on npm`. */
export function paneUpdateText(n: UpdateNote): string {
  return `tdmcli ${n.version} · ${n.latest} on npm`;
}

/** `tdmcli --version`: the version, then the npm line when behind. */
export function versionLines(version: string, note: UpdateNote | undefined): string[] {
  return [`tdmcli ${version}`, ...(note ? [`${note.latest} on npm: npm install -g tdmcli@${note.latest}`] : [])];
}

/** The cache file's answer; undefined when there is none or it cannot be read. */
export function readUpdateCache(dataDir: string): UpdateCache | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, UPDATE_FILE), "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return undefined;
    const { checkedAt, latest } = raw as Record<string, unknown>;
    if (typeof checkedAt !== "string" || !Number.isFinite(Date.parse(checkedAt))) return undefined;
    return { checkedAt, ...(typeof latest === "string" && SEMVER.test(latest.trim()) ? { latest: latest.trim() } : {}) };
  } catch {
    return undefined;
  }
}

function writeUpdateCache(dataDir: string, cache: UpdateCache): void {
  try {
    mkdirSync(dataDir, { recursive: true });
    const file = join(dataDir, UPDATE_FILE);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(cache)}\n`);
    renameSync(tmp, file);
  } catch {
    // A cache that cannot be written: asked again next time, nothing said.
  }
}

/** Asked less than a day ago (and not in the future, a clock that went back). */
export function cacheFresh(cache: UpdateCache | undefined, now: number): boolean {
  if (!cache) return false;
  const at = Date.parse(cache.checkedAt);
  return now >= at && now - at < UPDATE_EVERY_MS;
}

/** npm's latest version, or undefined on any failure or after `timeoutMs`. Never throws. */
export async function fetchLatest(fetch: UpdateFetch, timeoutMs: number = UPDATE_TIMEOUT_MS): Promise<string | undefined> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  timer.unref?.();
  try {
    const answer = await Promise.race([
      fetch(UPDATE_URL, { signal: abort.signal, headers: { accept: "application/json" } }).then(async (res) => (res.ok ? await res.json() : undefined)),
      new Promise<undefined>((resolve) => abort.signal.addEventListener("abort", () => resolve(undefined), { once: true })),
    ]);
    const version = answer && typeof answer === "object" ? (answer as { version?: unknown }).version : undefined;
    return typeof version === "string" && SEMVER.test(version.trim()) ? version.trim() : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

/**
 * The cache, asking npm first when it is a day old or missing. A failed ask is
 * recorded too (with the answer from before), so a machine offline asks once
 * a day, not on every connect. Off: undefined, no request. Never throws.
 */
export async function refreshUpdate(deps: UpdateDeps): Promise<UpdateCache | undefined> {
  try {
    if (updateCheckOff(deps.env)) return undefined;
    const now = (deps.now ?? Date.now)();
    const prior = readUpdateCache(deps.dataDir);
    if (cacheFresh(prior, now)) return prior;
    const latest = (await fetchLatest(deps.fetch, deps.timeoutMs)) ?? prior?.latest;
    const next: UpdateCache = { checkedAt: new Date(now).toISOString(), ...(latest ? { latest } : {}) };
    writeUpdateCache(deps.dataDir, next);
    return next;
  } catch {
    return undefined;
  }
}

export type UpdateCheck = {
  /**
   * Behind npm, by the cached answer, read now and never waited on. A cache a
   * day old (or none) starts one refresh in the background; `onChange` hears
   * when its answer changes the note. Off: undefined. Never throws.
   */
  note(): UpdateNote | undefined;
  /** The note after asking npm when the cache is stale: waits 2 s at most. For `--version`. Never throws. */
  fresh(): Promise<UpdateNote | undefined>;
  /** Resolves when the refresh in flight (if any) is done. For tests. */
  settle(): Promise<void>;
};

export function createUpdateCheck(deps: UpdateDeps & { onChange?: (note: UpdateNote | undefined) => void }): UpdateCheck {
  const now = deps.now ?? Date.now;
  /** null: the file is not read yet. */
  let cache: UpdateCache | undefined | null = null;
  let inFlight: Promise<UpdateNote | undefined> | undefined;
  const held = () => {
    if (cache === null) cache = readUpdateCache(deps.dataDir);
    return cache;
  };
  const refresh = (): Promise<UpdateNote | undefined> => {
    if (inFlight) return inFlight;
    const before = behind(deps.version, held()?.latest);
    inFlight = refreshUpdate(deps)
      .then((next) => {
        if (next) cache = next;
        const after = behind(deps.version, held()?.latest);
        if (after?.latest !== before?.latest) {
          try {
            deps.onChange?.(after);
          } catch {
            // a listener's failure is not the check's
          }
        }
        return after;
      })
      .catch(() => undefined)
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };
  return {
    note() {
      try {
        if (updateCheckOff(deps.env)) return undefined;
        const c = held();
        if (!cacheFresh(c, now())) void refresh();
        return behind(deps.version, c?.latest);
      } catch {
        return undefined;
      }
    },
    async fresh() {
      if (updateCheckOff(deps.env)) return undefined;
      return cacheFresh(held(), now()) ? behind(deps.version, held()?.latest) : refresh();
    },
    async settle() {
      await inFlight;
    },
  };
}

/**
 * The check as the stdio server, the pane and `--version` run it: the real
 * fetch and `dataDir`. Under the node test runner: none, so the suite never
 * asks npm or reads the real data dir (test/update-check.test.ts builds its
 * own with createUpdateCheck).
 */
export function defaultUpdateCheck(o: { version: string; env: Env; dataDir: string; onChange?: (note: UpdateNote | undefined) => void }): UpdateCheck | undefined {
  if (process.env.NODE_TEST_CONTEXT || o.env.NODE_TEST_CONTEXT) return undefined;
  if (typeof globalThis.fetch !== "function") return undefined;
  return createUpdateCheck({ ...o, fetch: (url, init) => globalThis.fetch(url, init) });
}
