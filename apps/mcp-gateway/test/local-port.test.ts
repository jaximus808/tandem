/**
 * TDM-132: every command finds the local server on the port `up` started it
 * on. `up` records the port beside its pid in the data dir (tandem.port), and
 * `resolveApiUrl` is the one answer for every client: API_URL when set, else
 * the recorded port while the recorded pid is alive, else 7891. PORT is never
 * read by a client.
 *
 * A temp data dir and real files; the spawn, /healthz, kill and the API are
 * fakes. The fake spawn answers with this test's own pid, so "alive" is the
 * real check against a process that is running.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  PID_FILE,
  PORT_FILE,
  nodeDeps,
  nodeRecordDeps,
  parseUpArgs,
  recordedPort,
  recordedServer,
  resolveApiUrl,
  runDown,
  runUp,
  type UpDeps,
} from "../src/up.js";
import { MCP_SERVER_KEY, fsDeps, initNetDeps, parseInitArgs, runInit } from "../src/init.js";

const LOCAL_7977 = "http://127.0.0.1:7977";
const LOCAL_7891 = "http://127.0.0.1:7891";

/** A fresh data dir with a stand-in server binary in it (TANDEM_BIN). */
function dataDir(): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), "tdm132-data-"));
  const bin = join(dir, "tandem-stand-in");
  writeFileSync(bin, "");
  return { dir, env: { TANDEM_DATA_DIR: dir, TANDEM_BIN: bin } };
}

/** `up`'s deps over the real disk, with the spawn, health and kill faked. */
function upDeps(env: NodeJS.ProcessEnv, spawnedPid: number = process.pid) {
  const killed: number[] = [];
  const out: string[] = [];
  let started = false;
  const deps: UpDeps = {
    ...nodeDeps("latest"),
    env,
    which: () => null,
    fetch: async () => {
      throw new Error("no network in this test");
    },
    health: async () => ({ ok: started }),
    spawnDetached: () => {
      started = true;
      return spawnedPid;
    },
    spawnForeground: async () => 0,
    openBrowser: () => {},
    openPane: undefined,
    kill: (pid) => {
      killed.push(pid);
      return true;
    },
    sleep: async () => {},
    out: (line) => void out.push(line),
    err: (line) => void out.push(line),
  };
  return { deps, killed, out };
}

/** `tdmcli up --port 7977 --no-open` against the data dir. */
async function upOn7977(env: NodeJS.ProcessEnv) {
  const up = upDeps(env);
  assert.equal(await runUp(parseUpArgs(["--port", "7977", "--no-open"], env, "up"), up.deps), 0);
  return up;
}

/** A pid that has exited: a child that ran and ended. */
function deadPid(): number {
  const pid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.ok(pid && pid > 0);
  return pid;
}

const fromRecord = (d: string) => recordedPort(nodeRecordDeps(), d);

test("after `up` on 7977 the resolved URL is 127.0.0.1:7977; open and down find it there; after down it is 7891", async () => {
  const { dir, env } = dataDir();
  await upOn7977(env);

  assert.equal(readFileSync(join(dir, PID_FILE), "utf8"), `${process.pid}\n`, "tandem.pid keeps its old shape");
  assert.equal(readFileSync(join(dir, PORT_FILE), "utf8"), `7977\n${process.pid}\n`);
  assert.equal(resolveApiUrl(env), LOCAL_7977);
  assert.equal(resolveApiUrl({ TANDEM_DATA_DIR: dir }), LOCAL_7977);

  // `open` and `down` with no --port and no PORT take the recorded one.
  assert.equal(parseUpArgs([], env, "open", undefined, fromRecord).port, 7977);
  assert.equal(parseUpArgs([], { ...env, PORT: "7000" }, "open", undefined, fromRecord).port, 7000, "PORT still picks the port for up itself");
  assert.equal(parseUpArgs(["--port", "7100"], env, "open", undefined, fromRecord).port, 7100);

  const down = upDeps(env);
  assert.equal(await runDown(parseUpArgs([], env, "down", undefined, fromRecord), down.deps), 0);
  assert.deepEqual(down.killed, [process.pid]);
  assert.equal(existsSync(join(dir, PID_FILE)), false);
  assert.equal(existsSync(join(dir, PORT_FILE)), false);
  assert.equal(resolveApiUrl(env), LOCAL_7891);
});

test("a dead pid or no record gives 7891, and PORT is never read", () => {
  const { dir, env } = dataDir();
  assert.equal(resolveApiUrl(env), LOCAL_7891, "no record");
  assert.equal(resolveApiUrl({ ...env, PORT: "7977" }), LOCAL_7891, "PORT is another app's variable");
  assert.equal(parseUpArgs([], env, "open", undefined, fromRecord).port, 7891);

  const pid = deadPid();
  writeFileSync(join(dir, PID_FILE), `${pid}\n`);
  writeFileSync(join(dir, PORT_FILE), `7977\n${pid}\n`);
  assert.equal(recordedServer(nodeRecordDeps(), dir), null);
  assert.equal(resolveApiUrl(env), LOCAL_7891, "dead pid");
  assert.equal(resolveApiUrl({ ...env, PORT: "7977" }), LOCAL_7891);
});

test("API_URL always wins over the record", async () => {
  const { env } = dataDir();
  await upOn7977(env);
  assert.equal(resolveApiUrl(env), LOCAL_7977);
  assert.equal(resolveApiUrl({ ...env, API_URL: "https://tandem.example.test:9000/" }), "https://tandem.example.test:9000");
  assert.equal(resolveApiUrl({ ...env, API_URL: LOCAL_7891 }), LOCAL_7891);
  assert.equal(resolveApiUrl({ ...env, API_URL: "  " }), LOCAL_7977, "an empty API_URL is unset");
});

test("an old pid file with no port still works: 7891, and down stops it", async () => {
  const { dir, env } = dataDir();
  writeFileSync(join(dir, PID_FILE), `${process.pid}\n`);
  assert.deepEqual(recordedServer(nodeRecordDeps(), dir), { pid: process.pid, port: null });
  assert.equal(resolveApiUrl(env), LOCAL_7891);

  // A port file left by another server is not this pid's port.
  writeFileSync(join(dir, PORT_FILE), `7977\n${deadPid()}\n`);
  assert.equal(resolveApiUrl(env), LOCAL_7891);

  const down = upDeps(env);
  assert.equal(await runDown(parseUpArgs([], env, "down", undefined, fromRecord), down.deps), 0);
  assert.deepEqual(down.killed, [process.pid]);
  assert.match(down.out.join("\n"), new RegExp(`Stopped Tandem \\(pid ${process.pid}\\)`));
  assert.equal(existsSync(join(dir, PID_FILE)), false);
});

test("init with PORT=7977 in its env and the server recorded on 7977 creates its board there", async () => {
  const { dir } = dataDir();
  await upOn7977({ TANDEM_DATA_DIR: dir, TANDEM_BIN: join(dir, "tandem-stand-in") });
  const env: NodeJS.ProcessEnv = { PORT: "7977", TANDEM_DATA_DIR: dir };
  const project = mkdtempSync(join(tmpdir(), "tdm132-project-"));

  const calls: Array<{ host: string; method: string; path: string }> = [];
  const realFetch = globalThis.fetch;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    calls.push({ host: url.host, method, path: url.pathname });
    if (method === "POST" && url.pathname === "/api/canvases") return json(201, { code: "PORTSEVN", claimToken: "claim-1" });
    if (method === "POST" && url.pathname === "/api/mcp/auth") {
      return json(200, { token: "jwt", canvasId: "c-1", canvasName: "shop", canvasCode: "PORTSEVN" });
    }
    if (url.pathname === "/api/canvases/PORTSEVN") return json(200, { approvalPolicy: "auto" });
    return json(404, { error: "not found" });
  }) as typeof fetch;

  const out: string[] = [];
  try {
    const code = await runInit(parseInitArgs(["--name", "shop"], project), {
      ...fsDeps(),
      out: (line) => void out.push(line),
      self: ["tdmcli"],
      ...initNetDeps(env),
    });
    assert.equal(code, 0);
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.ok(calls.some((c) => c.method === "POST" && c.path === "/api/canvases"), "init created a board");
  assert.deepEqual([...new Set(calls.map((c) => c.host))], ["127.0.0.1:7977"]);
  assert.match(out.join("\n"), /127\.0\.0\.1:7977\/c\/PORTSEVN/);
  const mcp = JSON.parse(readFileSync(join(project, ".mcp.json"), "utf8"));
  assert.equal(mcp.mcpServers[MCP_SERVER_KEY].env?.API_URL, undefined, "a local port is found from the record, never pinned");

  // The same env with no server recorded: PORT alone does not move init off 7891.
  const fresh = dataDir();
  assert.equal(initNetDeps({ PORT: "7977", TANDEM_DATA_DIR: fresh.dir }).webUrl, LOCAL_7891);
});
