/**
 * Per-worker limits (TDM-101): a launched worker past its memory or wall-time
 * limit is stopped by the sampler that started it, its ticket gets one
 * progress line naming the limit and the reading, and usage.jsonl records the
 * exit reason.
 *
 * Each worker is a node process started through spawn.ts `startProcess`, as
 * agent_launch starts one, with agent_launch's own `limitReporter` posting the
 * line through a stand-in gateway. TANDEM_DATA_DIR is a temp dir, so the real
 * ~/.tandem is never read or written. The only processes signalled are the
 * ones these tests start.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Gateway } from "../src/gateway.js";
import { limitsFor, readHarnesses } from "../src/launch/harness.js";
import { readLaunches, startProcess } from "../src/launch/spawn.js";
import { limitReporter } from "../src/launch/tool.js";
import { limitLine, readUsage, usageSampler, type UsageLine } from "../src/launch/usage.js";

const sleepTdm101 = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Grows by 20 MB every 50 ms, every page written so it is resident, up to 600 MB, then holds. */
const GROW_TDM101 = "const k=[];setInterval(()=>{if(k.length<30)k.push(Buffer.alloc(20*1024*1024,1))},50);";
/** Holds, using nothing, until it is ended. */
const IDLE_TDM101 = "setInterval(()=>{},1000);";

type Posted = { path: string; body: Record<string, unknown> };

/** A gateway that reads the ticket as executing under `holder` and keeps what is posted. */
function fakeGatewayTdm101(holder: string, posted: Posted[]): Gateway {
  return {
    getIfAvailable: async () => ({ action: { id: "task-101", state: "executing", claimedBy: holder, proposedBy: "x", createdAt: "" } }),
    postWithConflict: async (p: string, body: Record<string, unknown>) => {
      posted.push({ path: p, body });
      return { data: {} };
    },
  } as unknown as Gateway;
}

async function runOverLimitTdm101(
  t: { after(fn: () => void): void },
  code: string,
  script: string,
  limits: { memoryMb?: number; wallMinutes?: number }
): Promise<{ line: UsageLine; posted: Posted[]; name: string; env: Record<string, string | undefined> }> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-limits-")));
  const env = { TANDEM_DATA_DIR: dir, PATH: process.env.PATH };
  const sampler = usageSampler();
  sampler.setInterval(100);
  let pid: number | null = null;
  t.after(() => {
    sampler.setInterval(5_000);
    // Only the process this test started, and only when it is still there.
    if (pid) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // already ended
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const posted: Posted[] = [];
  const started = await startProcess({
    code,
    target: { kind: "task", taskId: "task-101", ticketId: "TDM-101" },
    harnessName: "fake",
    harness: { command: process.execPath, args: ["-e", script] },
    prompt: "work",
    cwd: dir,
    self: [process.execPath, "/opt/tandem/dist/index.js"],
    depth: 0,
    maxProcesses: 3,
    env,
    limits,
    onLimit: limitReporter(fakeGatewayTdm101("worker-101", posted), code, "task-101"),
  });
  assert.equal(started.started, true, JSON.stringify(started));
  if (!started.started) throw new Error("not started");
  pid = started.launch.pid;
  const name = started.launch.name;

  let line: UsageLine | undefined;
  for (let i = 0; i < 300 && !(line && posted.length); i++) {
    await sleepTdm101(50);
    line = readUsage(env).find((l) => l.launch === name);
  }
  assert.ok(line, "the worker was not stopped: no usage line within 15 s");
  return { line, posted, name, env };
}

test("a worker that grows past a 150 MB limit is stopped, its ticket told, its line over_memory", async (t) => {
  const { line, posted, name, env } = await runOverLimitTdm101(t, "LIMIT101", GROW_TDM101, { memoryMb: 150 });

  assert.equal(line.exit, "over_memory");
  assert.equal(line.stoppedOver?.limit, "memory");
  assert.equal(line.stoppedOver?.max, 150);
  assert.ok((line.stoppedOver?.reading ?? 0) > 150, JSON.stringify(line));
  // Stopped well before it reached 600 MB.
  assert.ok(line.peakRssMb < 500, `peak ${line.peakRssMb} MB`);

  assert.equal(posted.length, 1);
  assert.equal(posted[0].path, "/api/canvas/LIMIT101/tasks/task-101/status");
  assert.equal(posted[0].body.state, "progress");
  assert.equal(posted[0].body.agent, "worker-101");
  assert.match(String(posted[0].body.summary), /^stopped: memory \d+(\.\d)? MB over the 150 MB limit$/);

  const row = readLaunches("LIMIT101", env).find((l) => l.name === name);
  assert.equal(row?.overLimit, "over_memory");
  assert.equal(row?.limitLine, posted[0].body.summary);
});

test("a worker past a 2 s wall-time limit is stopped, its ticket told, its line over_wall_time", async (t) => {
  const { line, posted, name, env } = await runOverLimitTdm101(t, "WALL0101", IDLE_TDM101, { wallMinutes: 2 / 60 });

  assert.equal(line.exit, "over_wall_time");
  assert.equal(line.stoppedOver?.limit, "wall_time");
  assert.equal(line.stoppedOver?.max, 2);
  assert.ok(line.wallSec >= 2 && line.wallSec < 8, `wall ${line.wallSec} s`);
  assert.equal(posted.length, 1);
  assert.match(String(posted[0].body.summary), /^stopped: wall time \d+(\.\d)?s over the 2s limit$/);
  assert.equal(readLaunches("WALL0101", env).find((l) => l.name === name)?.overLimit, "over_wall_time");
});

test("limits are read from harnesses.json, the top level's under a harness's own", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-limits-file-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, "harnesses.json"),
    JSON.stringify({ limits: { memoryMb: 4096, wallMinutes: 90 }, harnesses: { claude: { limits: { memoryMb: 2048 } }, bad: { command: "x", args: ["{prompt}"], limits: { cpu: 1 } } } })
  );
  const read = readHarnesses({ TANDEM_DATA_DIR: dir });
  assert.deepEqual(limitsFor(read, "claude"), { memoryMb: 2048, wallMinutes: 90 });
  assert.deepEqual(limitsFor(read, "codex"), { memoryMb: 4096, wallMinutes: 90 });
  // Limits only: the built-in command stays.
  assert.equal(read.harnesses.get("claude")?.command, "claude");
  assert.equal(read.harnesses.has("bad"), false);
  assert.match(read.problem ?? "", /harness "bad" has "limits"/);
  assert.equal(limitLine({ limit: "memory", max: 4096, reading: 4300.8, unit: "MB" }), "stopped: memory 4.2 GB over the 4 GB limit");
});
