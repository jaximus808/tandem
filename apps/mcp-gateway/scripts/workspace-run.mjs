#!/usr/bin/env node
// An end-to-end run of Tandem's git handling in a workspace that holds two
// repos, through a real Tandem server and the gateway's real tool routing.
// docs/WORKSPACES.md describes what it shows.
//
//   cd apps/mcp-gateway && node scripts/workspace-run.mjs [--binary PATH] [--web DIR] [--out FILE] [--keep]
//
// Everything happens under one temp folder this script makes and removes:
// a throwaway server (a COPY of the server binary and web bundle) on a free
// port with its own data dir and home folder, the two repos, and the Tandem
// data dir the gateway reads. It never uses port 7891 or 7899, never the real
// ~/.tandem, and never a repo outside the temp folder.
//
// This file starts and stops the server. The run itself is
// workspace-run.mts, run with this package's tsx so it imports the gateway's
// TypeScript sources directly (no build needed, and never a stale dist).
//
// Exit codes: 0 every step matched; 1 a step did not match; 2 usage;
// 3 the server binary or web bundle is missing; 4 refused for safety
// (port or data dir); 5 the server did not start or stop.
//
// The binary and web bundle default to the repo's main checkout:
// <main>/dist/tandem and <main>/apps/web/dist (TANDEM_RUN_BINARY and
// TANDEM_RUN_WEB override). Build them with `scripts/build.sh` from the repo
// root (it builds the web bundle first).
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(HERE, "..");
const FORBIDDEN_PORTS = new Set([7891, 7899]);

const say = (s) => process.stdout.write(`${s}\n`);
const fail = (code, s) => {
  process.stderr.write(`workspace-run: ${s}\n`);
  process.exit(code);
};

function args(argv) {
  const out = { binary: process.env.TANDEM_RUN_BINARY, web: process.env.TANDEM_RUN_WEB, out: undefined, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (!v) fail(2, `${a} needs a value`);
      return v;
    };
    if (a === "--binary") out.binary = val();
    else if (a === "--web") out.web = val();
    else if (a === "--out") out.out = val();
    else if (a === "--keep") out.keep = true;
    else if (a === "--help" || a === "-h") {
      say("Usage: node scripts/workspace-run.mjs [--binary PATH] [--web DIR] [--out FILE] [--keep]");
      process.exit(0);
    } else fail(2, `unknown argument ${a}`);
  }
  return out;
}

/** The repo's main checkout (a worktree's too), else the folder two levels up. */
function mainCheckout() {
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: PKG, encoding: "utf8" }).trim();
    return path.dirname(common);
  } catch {
    return path.resolve(PKG, "..", "..");
  }
}

const real = (p) => fs.realpathSync(p);
const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep);

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForServer(url, child, ms = 20000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (child.exitCode !== null) return undefined;
    try {
      const res = await fetch(`${url}/api/config`);
      if (res.ok) return await res.json();
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  return undefined;
}

/** The command line of a running PID, or "" when it is gone. */
function commandOf(pid) {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

async function main() {
  const opts = args(process.argv.slice(2));
  const main = mainCheckout();
  const binary = path.resolve(opts.binary ?? path.join(main, "dist", "tandem"));
  const web = path.resolve(opts.web ?? path.join(main, "apps", "web", "dist"));
  const missing = [];
  if (!fs.existsSync(binary) || !fs.statSync(binary).isFile()) missing.push(`the server binary: no file at ${binary}`);
  if (!fs.existsSync(path.join(web, "index.html"))) missing.push(`the web bundle: no index.html in ${web}`);
  if (missing.length) {
    fail(
      3,
      `missing ${missing.join("; and ")}.\n` +
        `Build both with \`scripts/build.sh\` from the repo root, or pass --binary PATH and --web DIR ` +
        `(env TANDEM_RUN_BINARY, TANDEM_RUN_WEB).`
    );
  }
  const tsx = path.join(PKG, "node_modules", ".bin", "tsx");
  if (!fs.existsSync(tsx)) fail(3, `missing tsx at ${tsx}: run \`pnpm install\` in the repo first.`);

  // Checked before anything is made: the data dir lives in the temp folder, never under the real home.
  const home = real(os.homedir());
  const tmpRoot = real(os.tmpdir());
  if (inside(tmpRoot, home)) {
    fail(4, `refusing: the temp folder ${tmpRoot} is under the home folder ${home}, so the data dir would be too. Set TMPDIR elsewhere.`);
  }
  const tmp = real(fs.mkdtempSync(path.join(tmpRoot, "tandem-workspace-run-")));
  const dataDir = path.join(tmp, "data");
  let port = await freePort();
  for (let i = 0; FORBIDDEN_PORTS.has(port) && i < 5; i++) port = await freePort();
  if (FORBIDDEN_PORTS.has(port)) fail(4, `refusing: the free port found was ${port}, which is reserved for a real server.`);

  const bin = path.join(tmp, "bin", "tandem");
  const webCopy = path.join(tmp, "web");
  const fakeHome = path.join(tmp, "home");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
  fs.copyFileSync(binary, bin);
  fs.chmodSync(bin, 0o755);
  fs.cpSync(web, webCopy, { recursive: true });

  const url = `http://127.0.0.1:${port}`;
  const baseEnv = { ...process.env };
  for (const k of Object.keys(baseEnv)) {
    if (/^(TANDEM_|API_URL$|PUBLIC_URL$|PORT$|WEB_DIST_PATH$|GOOGLE_|JWT_)/.test(k)) delete baseEnv[k];
  }
  const serverEnv = {
    ...baseEnv,
    PORT: String(port),
    TANDEM_DATA_DIR: dataDir,
    HOME: fakeHome,
    TANDEM_CLAUDE_DIR: path.join(fakeHome, ".claude"),
    WEB_DIST_PATH: webCopy,
  };

  const lines = [];
  const print = (s) => {
    lines.push(s);
    say(s);
  };
  print(`== Setup: throwaway server`);
  print(`temp folder   ${tmp}`);
  print(`server        copy of ${binary}`);
  print(`web bundle    copy of ${web}`);
  print(`port          ${port} (free; never 7891 or 7899)`);
  print(`data dir      ${dataDir}`);

  const log = fs.openSync(path.join(tmp, "server.log"), "a");
  const server = spawn(bin, [], { env: serverEnv, cwd: tmp, stdio: ["ignore", log, log] });
  let code = 1;
  try {
    const config = await waitForServer(url, server);
    if (!config) {
      print(`the server did not answer on ${url}; its log:\n${fs.readFileSync(path.join(tmp, "server.log"), "utf8").slice(-2000)}`);
      code = 5;
      return;
    }
    if (config.local !== true) {
      print(`the server is not in local mode: ${JSON.stringify(config)}`);
      code = 5;
      return;
    }
    print(`server        pid ${server.pid}, local mode, version ${config.version ?? "?"}`);

    const runEnv = {
      ...baseEnv,
      HOME: fakeHome,
      TANDEM_DATA_DIR: dataDir,
      TANDEM_VCS: "1",
      GIT_CONFIG_NOSYSTEM: "1",
      RUN_TMP: tmp,
      RUN_API: url,
      RUN_PKG: PKG,
      RUN_TSX: tsx,
    };
    code = await new Promise((resolve) => {
      const child = spawn(tsx, [path.join(HERE, "workspace-run.mts")], { env: runEnv, cwd: tmp, stdio: ["ignore", "pipe", "inherit"] });
      child.stdout.on("data", (d) => {
        process.stdout.write(d);
        lines.push(String(d).replace(/\n$/, ""));
      });
      child.on("exit", (c) => resolve(c ?? 1));
    });
  } finally {
    // Stop the server: only the PID this script started, and only while its command line is our copy.
    const cmd = commandOf(server.pid);
    if (server.exitCode === null && cmd.includes(bin)) {
      server.kill("SIGTERM");
      for (let i = 0; i < 50 && server.exitCode === null && server.signalCode === null; i++) await sleep(100);
      if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
    } else if (server.exitCode === null) {
      print(`not stopping pid ${server.pid}: its command line is not this run's server (${cmd || "gone"})`);
      code = code || 5;
    }
    await sleep(200);
    const free = await portFree(port);
    print(`== Teardown`);
    print(`server pid ${server.pid} stopped; port ${port} ${free ? "is free again" : "is STILL TAKEN"}`);
    if (!free) code = code || 5;
    if (opts.out) {
      fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
      fs.writeFileSync(opts.out, `${lines.join("\n")}\n`);
    }
    if (opts.keep) print(`kept ${tmp}`);
    else {
      fs.rmSync(tmp, { recursive: true, force: true });
      print(`removed ${tmp}`);
    }
    if (opts.out) fs.appendFileSync(opts.out, `exit ${code}\n`);
    process.exitCode = code;
  }
}

main().catch((err) => {
  process.stderr.write(`workspace-run: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
