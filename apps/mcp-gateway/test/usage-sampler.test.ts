/**
 * launch/usage.ts (TDM-100): a launched worker's process tree is sampled, and
 * one line per ended worker lands in usage.jsonl, which `tdmcli usage` prints.
 *
 * The worker is test/fixtures/usage-alloc.mjs started through spawn.ts
 * `startProcess`, as agent_launch starts one: it fills 100 MB and starts a
 * grandchild that fills 100 MB more, and each writes its own RSS to a file.
 * The recorded peak must cover both, within 20% of their sum. TANDEM_DATA_DIR
 * is a temp dir, so the real ~/.tandem is never read or written.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { launchesDir, startProcess } from "../src/launch/spawn.js";
import { launchUsage } from "../src/launch/status.js";
import { formatUsage, lineForTicket, parseCpuTime, parsePs, processTree, readUsage, runUsageCli, usagePath, usageSampler, type UsageLine } from "../src/launch/usage.js";

const PKG_DIR_TDM100 = fileURLToPath(new URL("..", import.meta.url));
const ALLOC_TDM100 = fileURLToPath(new URL("./fixtures/usage-alloc.mjs", import.meta.url));
const sleepTdm100 = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("ps time and process table parse on macOS and Linux forms", () => {
  assert.equal(parseCpuTime("0:01.25"), 1.25);
  assert.equal(parseCpuTime("12:03:04.50"), 12 * 3600 + 3 * 60 + 4.5);
  assert.equal(parseCpuTime("00:00:07"), 7);
  assert.equal(parseCpuTime("1-02:03:04"), 26 * 3600 + 3 * 60 + 4);
  assert.equal(parseCpuTime("soon"), undefined);
  const rows = parsePs("  10     1  1024 0:01.00\n  11    10  2048 0:02.00\n  12    11   512 00:00:03\n  13    10  4096 0:00.50\n  20     1   100 0:00.00\nbad line\n");
  assert.equal(rows.length, 5);
  assert.deepEqual(processTree(rows, 10).map((r) => r.pid).sort(), [10, 11, 12, 13]);
  // A subtree left out is left out whole; the root never is.
  assert.deepEqual(processTree(rows, 10, new Set([11, 10])).map((r) => r.pid).sort(), [10, 13]);
  assert.deepEqual(processTree(rows, 99), []);
});

test("a launched worker's tree is sampled and its line lands in usage.jsonl", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-usage-")));
  const out = path.join(dir, "rss");
  fs.mkdirSync(out);
  const env = { TANDEM_DATA_DIR: dir, PATH: process.env.PATH };
  const sampler = usageSampler();
  sampler.setInterval(150);
  t.after(() => {
    sampler.setInterval(5_000);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const started = await startProcess({
    code: "USAGE100",
    target: { kind: "task", taskId: "task-uuid-100", ticketId: "TDM-100" },
    harnessName: "fake",
    harness: { command: process.execPath, args: [ALLOC_TDM100, out, "100", "child", "100"] },
    prompt: "allocate",
    model: "test-model",
    cwd: dir,
    self: [process.execPath, "/opt/tandem/dist/index.js"],
    depth: 0,
    maxProcesses: 3,
    env,
  });
  assert.equal(started.started, true, JSON.stringify(started));
  if (!started.started) return;
  const name = started.launch.name;
  const live = path.join(launchesDir("USAGE100", env) as string, `${name}.usage.json`);

  // While it runs: a live file, which board_status's `launched` reads.
  let seenLive = false;
  let line: UsageLine | undefined;
  for (let i = 0; i < 200 && !line; i++) {
    await sleepTdm100(100);
    if (!seenLive && fs.existsSync(live)) {
      const running = launchUsage("USAGE100", [{ ...started.launch, alive: true }], env).get(name);
      seenLive = running !== undefined && running.rssMb !== undefined;
    }
    line = readUsage(env).find((l) => l.launch === name);
  }
  assert.ok(line, `no line in ${usagePath(env)}`);
  assert.ok(seenLive, "the live file was never read back while the worker ran");

  const reported = fs.readdirSync(out).map((f) => Number(fs.readFileSync(path.join(out, f), "utf8")) / (1024 * 1024));
  assert.equal(reported.length, 2, "the worker and its grandchild each report their RSS");
  const sum = reported[0] + reported[1];
  assert.ok(line.peakRssMb >= sum * 0.8 && line.peakRssMb <= sum * 1.2, `peak ${line.peakRssMb} MB is not within 20% of ${sum.toFixed(1)} MB (${reported.map((r) => r.toFixed(1)).join(" + ")})`);
  assert.ok(line.peakRssMb > Math.max(...reported) * 1.2, "the peak covers the grandchild too");

  assert.equal(line.kind, "task");
  assert.equal(line.ticketId, "TDM-100");
  assert.equal(line.harness, "fake");
  assert.equal(line.model, "test-model");
  assert.equal(line.board, "USAGE100");
  assert.equal(line.exit, "exit 0");
  assert.equal(line.exitCode, 0);
  assert.ok(line.samples > 0);
  assert.ok(line.wallSec >= 2, `wall ${line.wallSec}`);
  assert.ok(line.cpuSec >= 0);
  assert.equal(fs.existsSync(live), false, "the live file is removed once the line is written");
  assert.equal((fs.statSync(usagePath(env)).mode & 0o777).toString(8), "600");

  // board_status reads the ended launch's numbers from the line.
  const ended = launchUsage("USAGE100", [{ ...started.launch, status: "exited", alive: false }], env).get(name);
  assert.deepEqual(ended, { peakRssMb: line.peakRssMb, cpuSec: line.cpuSec, wallSec: line.wallSec });

  // tdmcli usage, in process and as the command.
  let printed = "";
  assert.equal(runUsageCli(["tdm-100"], { env, out: (s) => (printed += s) }), 0);
  assert.match(printed, /TDM-100\s+fake\s+test-model\s+\d+\.\d/);
  assert.equal(runUsageCli(["TDM-7"], { env, out: () => {} }), 1);
  const cli = spawnSync(path.join(PKG_DIR_TDM100, "node_modules", ".bin", "tsx"), ["src/index.ts", "usage", "TDM-100"], {
    cwd: PKG_DIR_TDM100,
    env: { ...process.env, TANDEM_DATA_DIR: dir },
    encoding: "utf8",
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /peak MB/);
  assert.match(cli.stdout, /TDM-100\s+fake\s+test-model/);
});

test("ticket refs match by number under any prefix", () => {
  const line = { ticketId: "TDM-12" } as UsageLine;
  assert.ok(lineForTicket(line, "TDM-12"));
  assert.ok(lineForTicket(line, "tdm-12"));
  assert.ok(lineForTicket(line, "#12"));
  assert.ok(lineForTicket(line, "12"));
  assert.ok(!lineForTicket(line, "2"));
  assert.ok(!lineForTicket(line, "TDM-120"));
  const table = formatUsage([{ ...line, kind: "task", harness: "claude", pid: 5, peakRssMb: 812.4, rssMb: 0, cpuSec: 431.2, wallSec: 2530, processes: 0, samples: 3, startedAt: "", endedAt: "2026-12-06T21:40:00.000Z", exit: "exit 0" }]);
  assert.match(table, /2026-12-06 21:40\s+TDM-12\s+claude\s+-\s+812\.4\s+431\.2\s+42m10s\s+exit 0/);
});
