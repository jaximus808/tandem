/**
 * TDM-103: a launched worker gets the shared build caches under the Tandem
 * data dir, and a cache the owner set is kept. TANDEM_DATA_DIR is a temp dir;
 * the process is the fake harness, which prints the variables it was given.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_MAX_PROCESSES } from "../src/launch/harness.js";
import { readLaunches, sharedCacheEnv, startProcess } from "../src/launch/spawn.js";

const FAKE_TDM103 = fileURLToPath(new URL("./fixtures/launch-fake-harness.mjs", import.meta.url));
const CODE_TDM103 = "CACHE103";
const VARS_TDM103 = ["PNPM_STORE_DIR", "npm_config_store_dir", "GOCACHE", "GOMODCACHE", "PIP_CACHE_DIR", "CARGO_TARGET_DIR"];

test("sharedCacheEnv fills each cache under <data dir>/cache, leaves the owner's alone, and never sets CARGO_TARGET_DIR", () => {
  const dir = "/data/tandem";
  assert.deepEqual(sharedCacheEnv({ TANDEM_DATA_DIR: dir }), {
    PNPM_STORE_DIR: "/data/tandem/cache/pnpm-store",
    npm_config_store_dir: "/data/tandem/cache/pnpm-store",
    GOCACHE: "/data/tandem/cache/go-build",
    GOMODCACHE: "/data/tandem/cache/go-mod",
    PIP_CACHE_DIR: "/data/tandem/cache/pip",
  });
  const owned = sharedCacheEnv({ TANDEM_DATA_DIR: dir, GOCACHE: "/mine/go", npm_config_store_dir: "/mine/pnpm" });
  assert.equal(owned.GOCACHE, undefined, "the owner's GOCACHE is not replaced");
  assert.equal(owned.PNPM_STORE_DIR, undefined, "an owner-set pnpm store counts for both names");
  assert.equal(owned.npm_config_store_dir, undefined);
  assert.equal(owned.GOMODCACHE, "/data/tandem/cache/go-mod");
  assert.equal("CARGO_TARGET_DIR" in sharedCacheEnv({ TANDEM_DATA_DIR: dir }), false);
});

test("a launched worker's environment has the shared caches, and an owner-set GOCACHE is kept", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-cache-")));
  t.after(async () => {
    for (const l of readLaunches(CODE_TDM103, { TANDEM_DATA_DIR: dir })) {
      if (l.alive && l.pid) {
        try {
          process.kill(-l.pid, "SIGKILL");
        } catch {
          // gone
        }
      }
    }
    await new Promise((r) => setTimeout(r, 50));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const env = { TANDEM_DATA_DIR: dir, PATH: process.env.PATH, GOCACHE: "/owner/go-build" };
  const started = await startProcess({
    code: CODE_TDM103,
    target: { kind: "task", taskId: "task-uuid-103", ticketId: "TDM-103" },
    harnessName: "fake",
    harness: { command: process.execPath, args: [FAKE_TDM103, ...VARS_TDM103.flatMap((v) => ["--env", v])] },
    prompt: "Do TDM-103.",
    cwd: dir,
    self: ["/usr/local/bin/node", "/opt/tandem/dist/index.js"],
    parentAgentId: null,
    depth: 0,
    maxProcesses: DEFAULT_MAX_PROCESSES,
    env,
  });
  assert.equal(started.started, true);
  if (!started.started) return;
  let text = "";
  for (const end = Date.now() + 8000; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) {
    text = fs.existsSync(started.log) ? fs.readFileSync(started.log, "utf8") : "";
    if (text.includes("CARGO_TARGET_DIR=")) break;
  }
  const cache = path.join(dir, "cache");
  assert.ok(text.includes(`PNPM_STORE_DIR=${path.join(cache, "pnpm-store")}\n`), text);
  assert.ok(text.includes(`npm_config_store_dir=${path.join(cache, "pnpm-store")}\n`));
  assert.ok(text.includes("GOCACHE=/owner/go-build\n"), "the owner's GOCACHE is kept");
  assert.ok(text.includes(`GOMODCACHE=${path.join(cache, "go-mod")}\n`));
  assert.ok(text.includes(`PIP_CACHE_DIR=${path.join(cache, "pip")}\n`));
  assert.ok(text.includes("CARGO_TARGET_DIR=\n"), "per-worktree builds keep their own target folder");
});
