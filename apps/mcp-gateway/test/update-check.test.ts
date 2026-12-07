/**
 * TDM-129: say when the running tdmcli is behind the one on npm.
 *
 * `npx -y tdmcli` resolves to a global install when there is one, so a machine
 * ran 0.5.2 a day after 0.5.3 shipped and nothing said so. update-check.ts asks
 * npm once a day (cached in the data dir) and, when npm's version is newer,
 * says it in canvas_connect's `update` field, the pane's top line and a second
 * line of `tdmcli --version`. Pinned here, with a fake fetch and a temp data
 * dir (no network): behind gives all three; equal and ahead give none; a
 * failed or slow ask gives none and throws nothing; a cache younger than a day
 * makes no request; TANDEM_NO_UPDATE_CHECK=1 and CI make no request.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Gateway } from "../src/gateway.js";
import { handleTool } from "../src/tools.js";
import { headerBar, renderPane } from "../src/pane/render.js";
import { renderHome } from "../src/pane/home.js";
import { painter } from "../src/pane/theme.js";
import {
  UPDATE_FILE,
  UPDATE_URL,
  compareVersions,
  createUpdateCheck,
  defaultUpdateCheck,
  refreshUpdate,
  versionLines,
  type UpdateCheck,
  type UpdateFetch,
  type UpdateNote,
} from "../src/update-check.js";
import { NOW, paneRenderState } from "./pane-fixtures.js";

const T0 = Date.parse("2026-12-07T12:00:00Z");
const HOUR = 60 * 60 * 1000;

const tempDir = () => mkdtempSync(join(tmpdir(), "tdm129-update-"));

type NpmAnswer = string | Error | "slow" | { status: number } | { body: unknown };

/** A fake registry: answers every ask the same way and records each one. */
function fakeNpm(answer: NpmAnswer) {
  const asks: string[] = [];
  const fetch: UpdateFetch = async (url, init) => {
    asks.push(url);
    if (answer instanceof Error) throw answer;
    if (answer === "slow")
      return new Promise((_, reject) => {
        // A real request's socket keeps the event loop open until the abort; the
        // abort timer is unref'd, so without this Node 22 ends the file early.
        const socket = setTimeout(() => {}, 60_000);
        init.signal.addEventListener("abort", () => {
          clearTimeout(socket);
          reject(new Error("aborted"));
        });
      });
    if (typeof answer === "object" && "status" in answer) return { ok: false, json: async () => ({ error: "nope" }) };
    if (typeof answer === "object" && "body" in answer) return { ok: true, json: async () => answer.body };
    return { ok: true, json: async () => ({ name: "tdmcli", version: answer }) };
  };
  return { fetch, asks };
}

function checkOf(o: { version: string; npm: NpmAnswer; env?: Record<string, string | undefined>; dataDir?: string; now?: number; timeoutMs?: number }) {
  const npm = fakeNpm(o.npm);
  const dataDir = o.dataDir ?? tempDir();
  const check = createUpdateCheck({
    version: o.version,
    env: o.env ?? {},
    dataDir,
    fetch: npm.fetch,
    now: () => o.now ?? T0,
    ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
  });
  return { check, asks: npm.asks, dataDir };
}

function seedCache(dataDir: string, checkedAt: number, latest?: string) {
  writeFileSync(join(dataDir, UPDATE_FILE), JSON.stringify({ checkedAt: new Date(checkedAt).toISOString(), ...(latest ? { latest } : {}) }));
}

/** canvas_connect on a gateway carrying `check`, against a recorder standing in for the API. */
async function connectWith(check: UpdateCheck | undefined): Promise<Record<string, unknown>> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/mcp/auth") {
      return new Response(JSON.stringify({ token: "jwt", canvasId: "canvas-1", canvasName: "Shop", canvasCode: "SHOPCODE" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected request: ${url.pathname}`);
  }) as typeof globalThis.fetch;
  try {
    const gateway = new Gateway({ apiUrl: "http://api.test", ...(check ? { updateCheck: check } : {}) });
    return (await handleTool(gateway, "canvas_connect", { code: "SHOPCODE" })) as Record<string, unknown>;
  } finally {
    globalThis.fetch = real;
  }
}

/** The pane's top line, flat and framed, with the note the live screen would put on the state. */
function topLines(note: UpdateNote | undefined, color: false | true = false): string[] {
  const state = paneRenderState(note ? { update: note } : {});
  return [renderPane(state, { width: 140, color, now: NOW })[0], headerBar(state, { width: 160, color })];
}

const homeLine = (version: string, latest?: string) =>
  renderHome({ width: 100, height: 30, color: false, boards: [], selected: 0, info: { version, ...(latest ? { latest } : {}), host: "127.0.0.1:7891", server: "live", folder: "~/shop" } }).join("\n");

test("behind npm: canvas_connect's `update`, the pane's top line and the --version line all say so", async () => {
  const { check, asks, dataDir } = checkOf({ version: "0.5.4", npm: "0.5.5" });

  // No cache yet: the answer is not waited on. One ask starts in the background.
  assert.equal(check.note(), undefined, "a tool call never waits on npm");
  await check.settle();
  assert.deepEqual(asks, [UPDATE_URL]);
  const cached = JSON.parse(readFileSync(join(dataDir, UPDATE_FILE), "utf8"));
  assert.equal(cached.latest, "0.5.5");
  assert.equal(cached.checkedAt, new Date(T0).toISOString());

  const note = check.note();
  assert.deepEqual(note, { version: "0.5.4", latest: "0.5.5" });

  // canvas_connect: one field naming both versions, the install command and the restart.
  const res = await connectWith(check);
  assert.equal(res.update, "tdmcli 0.5.4 is running and 0.5.5 is on npm. Update: npm install -g tdmcli@0.5.5, then restart open agent sessions and panes.");
  const keys = Object.keys(res);
  assert.ok(keys.indexOf("update") > keys.indexOf("session"), "after the session handle");

  // The pane's top line, flat (a snapshot) and framed (the live screen), dim.
  for (const line of topLines(note)) assert.match(line, /tdmcli 0\.5\.4 · 0\.5\.5 on npm/);
  const dim = painter(true)("dim", "tdmcli 0.5.4 · 0.5.5 on npm");
  for (const line of topLines(note, true)) assert.ok(line.includes(dim), "drawn dim");
  // Home names the version on its bottom line: the same fact there.
  assert.match(homeLine("0.5.4", "0.5.5"), /tdmcli 0\.5\.4 · 0\.5\.5 on npm/);

  // tdmcli --version: a second line with the same fact; fresh() asks nothing more within the day.
  assert.deepEqual(versionLines("0.5.4", await check.fresh()), ["tdmcli 0.5.4", "0.5.5 on npm: npm install -g tdmcli@0.5.5"]);
  assert.equal(asks.length, 1);
});

test("the same version or a newer one here: no field, no pane line, no second version line", async () => {
  for (const [version, latest] of [
    ["0.5.5", "0.5.5"],
    ["0.5.6", "0.5.5"],
    ["0.6.0-rc.1", "0.5.5"],
    ["0.10.0", "0.9.9"],
    ["1.0.0", "1.0.0-beta.3"],
  ]) {
    const { check, asks } = checkOf({ version, npm: latest });
    assert.equal(await check.fresh(), undefined, `${version} against npm's ${latest}`);
    assert.equal(asks.length, 1);
    assert.equal(check.note(), undefined);
    assert.equal("update" in (await connectWith(check)), false, `no update field for ${version}`);
    for (const line of topLines(check.note())) assert.doesNotMatch(line, /on npm/);
    assert.doesNotMatch(homeLine(version), /on npm/);
    assert.deepEqual(versionLines(version, check.note()), [`tdmcli ${version}`]);
  }
});

test("a failed, refused, malformed or slow ask says nothing and throws nothing", async () => {
  const answers: [string, NpmAnswer][] = [
    ["network error", new Error("getaddrinfo ENOTFOUND registry.npmjs.org")],
    ["HTTP 503", { status: 503 }],
    ["no version", { body: { name: "tdmcli" } }],
    ["not a version", { body: { version: "latest-and-greatest" } }],
    ["not JSON", { body: null }],
    ["slow", "slow"],
  ];
  for (const [what, npm] of answers) {
    const { check, asks } = checkOf({ version: "0.5.4", npm, timeoutMs: 40 });
    assert.doesNotThrow(() => check.note(), what);
    const started = Date.now();
    await assert.doesNotReject(check.fresh(), what);
    assert.ok(Date.now() - started < 1500, `${what}: bounded by the timeout`);
    assert.equal(await check.fresh(), undefined, what);
    assert.equal(check.note(), undefined, what);
    assert.equal("update" in (await connectWith(check)), false, what);
    // The failed ask is recorded: an offline machine asks once a day, not on every connect.
    assert.equal(asks.length, 1, `${what}: asked once`);
  }
  // A fetch that throws before it returns a promise is a failure like any other.
  const throwing = createUpdateCheck({
    version: "0.5.4",
    env: {},
    dataDir: tempDir(),
    fetch: () => {
      throw new Error("boom");
    },
    now: () => T0,
  });
  assert.equal(throwing.note(), undefined);
  await assert.doesNotReject(throwing.fresh());
  // An unreadable cache file is no cache.
  const dataDir = tempDir();
  writeFileSync(join(dataDir, UPDATE_FILE), "{ not json");
  const { check: unreadable } = checkOf({ version: "0.5.4", npm: new Error("offline"), dataDir });
  assert.equal(unreadable.note(), undefined);
  await unreadable.settle();
});

test("a cache younger than a day makes no request; a day-old one is asked again in the background", async () => {
  // 23 hours old, saying 0.5.5: the note comes from it and nothing is asked.
  const young = tempDir();
  seedCache(young, T0 - 23 * HOUR, "0.5.5");
  const fromCache = checkOf({ version: "0.5.4", npm: "0.5.9", dataDir: young });
  assert.deepEqual(fromCache.check.note(), { version: "0.5.4", latest: "0.5.5" });
  assert.deepEqual(await fromCache.check.fresh(), { version: "0.5.4", latest: "0.5.5" });
  await fromCache.check.settle();
  assert.equal(fromCache.asks.length, 0, "no request inside the day");
  const direct = fakeNpm("0.5.9");
  assert.equal((await refreshUpdate({ version: "0.5.4", env: {}, dataDir: young, fetch: direct.fetch, now: () => T0 }))?.latest, "0.5.5");
  assert.equal(direct.asks.length, 0);

  // 25 hours old: the cached answer is used right now, and one ask refreshes it.
  const old = tempDir();
  seedCache(old, T0 - 25 * HOUR, "0.5.5");
  const changes: (UpdateNote | undefined)[] = [];
  const npm = fakeNpm("0.5.9");
  const stale = createUpdateCheck({ version: "0.5.4", env: {}, dataDir: old, fetch: npm.fetch, now: () => T0, onChange: (n) => changes.push(n) });
  assert.deepEqual(stale.note(), { version: "0.5.4", latest: "0.5.5" }, "the cached answer, not waited on");
  assert.deepEqual(stale.note(), { version: "0.5.4", latest: "0.5.5" });
  await stale.settle();
  assert.equal(npm.asks.length, 1, "one ask for both reads");
  assert.deepEqual(stale.note(), { version: "0.5.4", latest: "0.5.9" });
  assert.deepEqual(changes, [{ version: "0.5.4", latest: "0.5.9" }], "the pane hears the new answer and draws again");
  assert.equal(JSON.parse(readFileSync(join(old, UPDATE_FILE), "utf8")).latest, "0.5.9");

  // A failed ask keeps the answer from before.
  const kept = tempDir();
  seedCache(kept, T0 - 30 * HOUR, "0.5.5");
  const failing = checkOf({ version: "0.5.4", npm: new Error("offline"), dataDir: kept });
  assert.deepEqual(await failing.check.fresh(), { version: "0.5.4", latest: "0.5.5" });

  // A cache stamped in the future (the clock went back) is not trusted.
  const future = tempDir();
  seedCache(future, T0 + 2 * HOUR, "0.5.5");
  const ahead = checkOf({ version: "0.5.4", npm: "0.5.6", dataDir: future });
  assert.deepEqual(await ahead.check.fresh(), { version: "0.5.4", latest: "0.5.6" });
  assert.equal(ahead.asks.length, 1);
});

test("TANDEM_NO_UPDATE_CHECK=1 and CI make no request and say nothing", async () => {
  for (const env of [{ TANDEM_NO_UPDATE_CHECK: "1" }, { TANDEM_NO_UPDATE_CHECK: "true" }, { CI: "true" }, { CI: "1" }, { CI: "github-actions" }]) {
    const dataDir = tempDir();
    // Even a cache saying npm is ahead says nothing with the check off.
    seedCache(dataDir, T0 - 48 * HOUR, "0.9.0");
    const { check, asks } = checkOf({ version: "0.5.4", npm: "0.9.0", env, dataDir });
    assert.equal(check.note(), undefined, JSON.stringify(env));
    assert.equal(await check.fresh(), undefined, JSON.stringify(env));
    assert.equal(await refreshUpdate({ version: "0.5.4", env, dataDir, fetch: fakeNpm("0.9.0").fetch, now: () => T0 }), undefined);
    await check.settle();
    assert.equal(asks.length, 0, `no request with ${JSON.stringify(env)}`);
    assert.equal("update" in (await connectWith(check)), false);
  }
  // The switch's off words leave the check on.
  for (const env of [{ TANDEM_NO_UPDATE_CHECK: "0" }, { CI: "false" }, { CI: "" }]) {
    const { check, asks } = checkOf({ version: "0.5.4", npm: "0.5.5", env });
    assert.deepEqual(await check.fresh(), { version: "0.5.4", latest: "0.5.5" }, JSON.stringify(env));
    assert.equal(asks.length, 1);
  }
  // No cache file is written when nothing is asked.
  const untouched = tempDir();
  const off = checkOf({ version: "0.5.4", npm: "0.5.5", env: { CI: "1" }, dataDir: untouched });
  await off.check.fresh();
  assert.equal(existsSync(join(untouched, UPDATE_FILE)), false);
});

test("under the test runner the default check is off: the suite never asks npm", () => {
  assert.ok(process.env.NODE_TEST_CONTEXT, "the node test runner marks its children");
  assert.equal(defaultUpdateCheck({ version: "0.0.1", env: {}, dataDir: tempDir() }), undefined);
});

test("versions compare as semver", () => {
  assert.equal(compareVersions("0.5.5", "0.5.4"), 1);
  assert.equal(compareVersions("0.5.4", "0.5.5"), -1);
  assert.equal(compareVersions("0.5.4", "0.5.4"), 0);
  assert.equal(compareVersions("0.10.0", "0.9.0"), 1, "numerically, not as text");
  assert.equal(compareVersions("1.0.0", "1.0.0-rc.1"), 1, "a release is above its prerelease");
  assert.equal(compareVersions("1.0.0-rc.2", "1.0.0-rc.10"), -1);
  assert.equal(compareVersions("1.0.0-alpha", "1.0.0-alpha.1"), -1);
  assert.equal(compareVersions("1.0.0-beta", "1.0.0-alpha"), 1);
  assert.equal(compareVersions("v1.2.3", "1.2.3+build.5"), 0);
  assert.equal(compareVersions("latest", "0.5.4"), undefined);
});
