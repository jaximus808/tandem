# Changelog — tdmcli

## 0.3.0 (2026-12-04)

The package has a new name and a new version line. It was `@jaximus/tandem-mcp`,
last released as 3.9.2. It is now `tdmcli`, starting at 0.3.0. The product is
still called Tandem. The number went down on purpose: Tandem is early, and 3.x
said otherwise. Nothing else changed: same code as 3.9.2, same data in
`~/.tandem`, no schema change.

- The command `tandem-mcp` is now `tdmcli`. `tdm` is unchanged. There is no
  alias for the old command.
- The MCP entry `setup` and `init` write is `npx -y tdmcli`. An entry that
  names the old package still starts the old package, which gets no more
  releases. `setup` and `init` leave an existing entry as it is, so remove it
  first: `claude mcp remove tandem -s user`, then `npx -y tdmcli setup`. In a
  repo with its own `.mcp.json`, change the package name in its `args` line.
- A git hook written by `init --gate` holds the path of the program that wrote
  it. After you remove the old package, run `tdmcli init --gate` in each repo
  that has one, or its commits are let through unchecked with a warning.
- Release tags are `tdmcli-v<version>` (they were `mcp-v<version>`).
- The server release is v0.2.3: its web pages show the new install lines.

Earlier releases, under the old name: [CHANGELOG-3.x.md](CHANGELOG-3.x.md).
