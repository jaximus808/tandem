# Publishing `tdmcli`

One-time setup, then a single command per release.

## One-time setup

### 1. Log in to npm

```bash
npm login
# username, password, OTP — uses your existing npm account
```

The package has no scope: it is `tdmcli`, owned by your npm account.
`publishConfig.access` is set to `public` in `package.json`.

### 2. Verify what will ship

```bash
cd apps/mcp-gateway
pnpm run build
npm pack --dry-run
```

You should see only `dist/`, `README.md`, `CHANGELOG.md`, `LICENSE`, and `package.json` in the tarball. If you see `src/` or `node_modules/`, fix the `files` field in `package.json` before publishing.

## Per-release workflow

Publishing is done from the owner's machine with `./publish.sh`: npm asks for
the account's 2FA in the browser, which a CI runner cannot give. GitHub
Actions does not publish; its **Tests** workflow (`.github/workflows/tests.yml`)
builds and tests the gateway and the server on every push to `main`, on pull
requests and on `tdmcli-v*` tags.

```bash
cd apps/mcp-gateway

# 1. Bump the version in package.json and src/server.ts (VERSION).
# 2. Write the changelog section: "## <version> (<YYYY-MM-DD>)" at the top of CHANGELOG.md.
# 3. Check the version, the changelog and the tag agree:
node scripts/check-release-version.mjs --tag tdmcli-v0.4.0
# 4. Commit to main and push.
# 5. Publish (builds, then npm publish; approve the 2FA prompt in the browser):
./publish.sh --no-bump
# 6. Tag the published commit; the Tests workflow runs the same checks on it:
git tag tdmcli-v0.4.0 && git push origin tdmcli-v0.4.0
```

After publish:

- The package is live at <https://www.npmjs.com/package/tdmcli>
- Users can immediately `npx -y tdmcli` or `npm i -g tdmcli`
- `pnpm dlx` and `yarn dlx` also work — npm publish covers all four install methods.

## Smoke test after publish

```bash
# In a scratch directory, NOT inside this repo:
cd /tmp
npx -y tdmcli
# should start and wait on stdin — kill with Ctrl-C
```

If that hangs cleanly waiting for input, you're good.

## Versioning

The package is 0.x while Tandem is early: the number says the interface can
still change.

- **Patch** (`0.3.0` → `0.3.1`): bug fixes, internal refactors, no tool surface change.
- **Minor** (`0.3.0` → `0.4.0`): new tools and options, and also renamed or removed tools and changed meanings. Say so at the top of the CHANGELOG entry.
- **1.0.0**: only when the tool surface and the commands are meant to stay as they are.

## Roadmap (future install paths)

| Method                   | Status   | Notes                                                                 |
| ------------------------ | -------- | --------------------------------------------------------------------- |
| `npx` / `npm i -g`       | Live     | Covered by `npm publish` above.                                       |
| Standalone binaries      | Planned  | `bun build --compile` per platform → GitHub Releases.                 |
| Homebrew tap             | Planned  | Wraps the standalone binary; auto-update via GoReleaser-style tool.   |
| Docker image             | Planned  | `ghcr.io/jaximus808/tdmcli`; published from GitHub Actions on tag.|
| Hosted HTTP MCP endpoint | Planned  | Streamable HTTP transport; zero install for users.                    |
