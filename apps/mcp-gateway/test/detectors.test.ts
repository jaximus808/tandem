/**
 * The three built-in detectors, against a real throwaway git repo. No network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { detectDecisions, parseRules } from "../src/decisions.js";

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** Write files (path -> content) and commit them. Returns the new commit. */
function commit(cwd: string, files: Record<string, string>): string {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), text);
  }
  sh(cwd, "add", "-A");
  sh(cwd, "commit", "-q", "-m", "change");
  return sh(cwd, "rev-parse", "HEAD");
}

const pkg = (deps: Record<string, string>) => JSON.stringify({ name: "web", dependencies: deps }, null, 2) + "\n";

function detectorsRepo() {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-detectors-")));
  sh(cwd, "init", "-q", "-b", "main");
  sh(cwd, "config", "user.email", "t@example.com");
  sh(cwd, "config", "user.name", "T");
  const base = commit(cwd, {
    "package.json": pkg({ react: "^18.0.0" }),
    "pnpm-lock.yaml": "lockfileVersion: 9\n",
    "src/app.ts": "export const port = process.env.PORT;\n",
  });
  return { cwd, base };
}

const found = (d: Awaited<ReturnType<typeof detectDecisions>>) =>
  d.findings.map((f) => `${f.detector}:${f.name}:${f.verdict}`);

test("a new dependency asks once; reusing it in a second ticket and a lockfile-only change do not", async () => {
  const { cwd, base } = detectorsRepo();
  const one = commit(cwd, {
    "package.json": pkg({ react: "^18.0.0", stripe: "^14.0.0" }),
    "pnpm-lock.yaml": "lockfileVersion: 9\nstripe: 14.0.0\n",
  });
  const first = await detectDecisions({ cwd, base, head: one, rules: [] });
  assert.deepEqual(found(first), ["dependency:stripe:ask"]);
  assert.equal(first.findings[0].file, "package.json");
  assert.match(first.findings[0].text ?? "", /"stripe"/);
  assert.equal(first.verdict, "ask");

  const two = commit(cwd, {
    "apps/api/package.json": JSON.stringify({ name: "api", dependencies: { stripe: "^14.0.0" } }),
    "src/billing.ts": 'import Stripe from "stripe";\n',
  });
  // apps/api is a new unit, so only the dependency is checked here.
  const second = await detectDecisions({ cwd, base: one, head: two, rules: [] });
  assert.deepEqual(
    second.findings.filter((f) => f.detector === "dependency"),
    []
  );

  const lock = commit(cwd, { "pnpm-lock.yaml": "lockfileVersion: 9\nstripe: 14.1.0\n" });
  const third = await detectDecisions({ cwd, base: two, head: lock, rules: [] });
  assert.deepEqual(found(third), []);
  assert.equal(third.verdict, undefined);
});

test("a first migration and a secret-shaped env var ask; a second migration and PORT do not", async () => {
  const { cwd, base } = detectorsRepo();
  const one = commit(cwd, {
    "db/migrations/0001_init.sql": "create table users (id int);\n",
    ".env.example": "PORT=3000\nSUPABASE_SERVICE_KEY=\n",
    "test/env.test.ts": "process.env.TEST_ONLY_TOKEN;\n",
  });
  const first = await detectDecisions({ cwd, base, head: one, rules: [] });
  assert.deepEqual(found(first), ["datastore:db/migrations:ask", "env:SUPABASE_SERVICE_KEY:ask"]);
  assert.equal(first.findings[1].file, ".env.example");
  assert.equal(first.findings[1].line, 2);

  const two = commit(cwd, {
    "db/migrations/0002_more.sql": "alter table users add name text;\n",
    "src/db.ts": "const key = process.env.SUPABASE_SERVICE_KEY;\n",
  });
  const second = await detectDecisions({ cwd, base: one, head: two, rules: [] });
  assert.deepEqual(found(second), []);
});

test("an owner rule naming the new thing settles it: allow silences, deny refuses", async () => {
  const { cwd, base } = detectorsRepo();
  const head = commit(cwd, {
    "package.json": pkg({ react: "^18.0.0", stripe: "^14.0.0", "@anthropic-ai/sdk": "^0.30.0" }),
  });
  const rules = parseRules(
    JSON.stringify({
      rules: [
        {
          id: "stripe-ok",
          say: "Stripe is our billing.",
          verdict: "allow",
          match: { deps: ["stripe"] },
          example: '"stripe": "1"',
        },
        {
          id: "factory-sdk",
          say: "Use the Factory SDK, not the Claude API.",
          verdict: "deny",
          match: { imports: ["@anthropic-ai/sdk"] },
          example: 'import Anthropic from "@anthropic-ai/sdk";',
        },
      ],
    })
  );
  const d = await detectDecisions({ cwd, base, head, rules });
  assert.deepEqual(found(d), ["dependency:stripe:allow", "dependency:@anthropic-ai/sdk:deny"]);
  assert.equal(d.findings[1].ruleId, "factory-sdk");
  assert.equal(d.verdict, "deny");
});
