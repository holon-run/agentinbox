# Standalone MCP plugin releases

An MCP host can run a standalone plugin over stdio without the AgentInbox
daemon. The plugin's release version comes from its own workspace `package.json`,
not from the daemon version. The current packages require Node.js
`^22.23.4 || ^24.22.1 || >=26.12.1`.

| Workspace | npm package | Installed executable | Single-file bundle asset | Release trigger |
| --- | --- | --- | --- | --- |
| `plugins/github-mcp` | `@holon-run/agentinbox-plugin-github` | `agentinbox-github-mcp` | `agentinbox-github-mcp-v<version>.cjs` (+ `.sha256`) | Manual dispatch on `main` (`release-plugin.yml`, `plugin=github`, existing `github-mcp-v<version>` tag for publish) |
| `plugins/email-mcp` | `@holon-run/agentinbox-plugin-email` | `agentinbox-email-mcp` | `agentinbox-email-mcp-v<version>.cjs` (+ `.sha256`) | Manual dispatch on `main` (`release-plugin.yml`, `plugin=email`, existing `email-mcp-v<version>` tag for publish) |
| `plugins/feishu-mcp` | `@holon-run/agentinbox-plugin-feishu` | `agentinbox-feishu-mcp` | — | No publish workflow |
| `plugins/telegram-mcp` | `@holon-run/agentinbox-plugin-telegram` | `agentinbox-telegram-mcp` | — | No publish workflow |
| `plugins/ntfy-mcp` | `@holon-run/agentinbox-plugin-ntfy` | `agentinbox-ntfy-mcp` | — | No publish workflow |

CI checks out one plugin at a time with the shared lockfile and scripts.
It installs only that workspace's dependencies, runs its tests, then
builds, packs and installs the tarball outside the checkout. The installed
binary must advertise events and tools and complete a stdio `tools/call`
against a loopback fixture. For GitHub repository events, Gmail history,
ntfy and Telegram, CI also starts a fresh installed process per `events/poll`.
Reusing the previous checkpoint must reproduce the same event ID; passing
the new checkpoint must drain the fixture without a duplicate. This tests
the plugin's cursor contract, not durable storage or delivery by the host.

For `github` and `email`, CI additionally builds the self-contained single-file
CommonJS bundle (inlining runtime dependencies such as `imapflow` and
`nodemailer`), generates its `.sha256` checksum file, verifies the checksum,
and runs the bundle from an empty working directory with no `node_modules`
and no repository files. For Email, the single-file smoke exercises both
the bundled `imapflow` IMAP poller and bundled `nodemailer` SMTP transport
over loopback sockets.

For one write per plugin, CI simulates an acknowledgement, rejection and
connection loss after receiving the request. Each call must make exactly
one attempt. Both failure paths must return a tool error; that error alone
does **not** prove non-delivery. Check the destination before retrying an
ambiguous write. Email also checks that a blocked recipient never reaches
the transport. This does not test real SMTP, TLS certificates or delivery
to a live mailbox.

Feishu uses a live socket, not a replayable upstream queue. Its workspace
tests check reconnects and require a gap signal on restart instead of
claiming recovery of missed messages. The npm install needs registry
access; the provider checks use no live accounts. This does not publish
anything.

To reproduce a matrix entry in a clean checkout:

```bash
npm ci --workspace plugins/github-mcp --include-workspace-root=false --ignore-scripts
npm test --workspace plugins/github-mcp
bash scripts/pack_mcp_plugin.sh github "$(mktemp -d)"
node scripts/bundle_mcp_plugin.mjs github "$(mktemp -d)" --smoke
```

Replace `github` / `plugins/github-mcp` with `email` / `plugins/email-mcp` to
reproduce the Email plugin checks.

`v1.15.0` was the final standalone Runtime release. Do not push another
root `v*` tag: the legacy workflow can still publish the root package
until it is removed.

## Single-file bundle artifacts and SHA-256 verification

Each single-file plugin release produces two deterministic files whose names
match the workspace `package.json` version:

- `agentinbox-<plugin>-mcp-v<version>.cjs` — executable Node.js CommonJS bundle
  with all runtime dependencies inlined (`#!/usr/bin/env node`, mode `0755`).
- `agentinbox-<plugin>-mcp-v<version>.cjs.sha256` — standard `sha256sum`
  digest line (`<64-hex-sha256>  agentinbox-<plugin>-mcp-v<version>.cjs`).

To build, verify the checksum, and run the empty-directory smoke locally:

```bash
out="$(mktemp -d)"
node scripts/bundle_mcp_plugin.mjs github "$out" --smoke
node scripts/bundle_mcp_plugin.mjs email "$out" --smoke
(cd "$out" && sha256sum -c agentinbox-github-mcp-v0.1.0.cjs.sha256)
(cd "$out" && sha256sum -c agentinbox-email-mcp-v0.1.0.cjs.sha256)
```

To verify an existing bundle and `.sha256` file without rebuilding:

```bash
node scripts/bundle_mcp_plugin.mjs --verify \
  "$out/agentinbox-email-mcp-v0.1.0.cjs" \
  "$out/agentinbox-email-mcp-v0.1.0.cjs.sha256"
node scripts/mcp_plugin_smoke.mjs --bundle email \
  "$out/agentinbox-email-mcp-v0.1.0.cjs" \
  --sha256 "$out/agentinbox-email-mcp-v0.1.0.cjs.sha256"
```

## Source, stable, and prerelease

For development or an unpublished version, follow the plugin's source
instructions (for example
[GitHub plugin's source instructions](../plugins/github-mcp/README.md#run-from-source)).
An exact version returning `E404` on the public registry is not an install
path. A source build or manifest version is not proof of publication.

For a published stable npm version, set `PLUGIN_VERSION` to the exact approved
version and run (example for GitHub; substitute `email` for Email):

```sh
package=@holon-run/agentinbox-plugin-github
version="${PLUGIN_VERSION:?Set PLUGIN_VERSION to an exact published version}"
npm view "$package@$version" version --registry=https://registry.npmjs.org &&
  npx --yes --registry=https://registry.npmjs.org \
    --package="$package@$version" -- agentinbox-github-mcp
```

In the MCP host's configuration, use `npx` as the command and keep the literal
`--package=@holon-run/agentinbox-plugin-<plugin>@<exact-version>` in the args.
The host provides credentials if needed. Stable releases use npm's
`latest` dist-tag; prereleases use `beta`, but use an exact prerelease version
in the same command rather than pinning to a moving tag. For example, use a
version of the form `0.2.0-beta.1` only if that exact version exists.

**Rollback:** replace only the version (or pinned single-file artifact and
SHA-256) in the MCP launch configuration with the last known-good published
version and restart the plugin process. Keep the same host configuration and
credentials; verify discovery before resuming event polling. This rolls back
the plugin process, not host-side state, GitHub Releases, or registry dist-tags.

## Maintainer release checklist (GitHub and Email plugins)

1. Get explicit operator approval before creating a release tag, configuring
   credentials, or publishing. Land the approved workspace version and
   corresponding lockfile update on `main` and verify CI is green.
2. Configure the dedicated GitHub `plugin-release` environment: allow only
   `main`, require a reviewer, and prevent self-review.
   - To allow publishing single-file GitHub Release assets, set the environment
     variable `GITHUB_PLUGIN_RELEASE_ENABLED` to `true` in `plugin-release`
     (not at repository scope).
   - To allow publishing npm packages, set `NPM_PLUGIN_RELEASE_ENABLED` to
     `true` in `plugin-release` (not at repository scope). For the first npm
     publish of a package only, store `NPM_PLUGIN_BOOTSTRAP_TOKEN` in
     `plugin-release` as a short-lived npm granular token with package write
     access to `@holon-run` and npm's “Bypass 2FA” enabled. Do not put it in
     repo-wide secrets. After the first publish, revoke and remove the token
     and configure npm trusted publishing for `holon-run/agentinbox`,
     `release-plugin.yml`, environment `plugin-release`, with direct
     `npm publish` allowed.
3. Optional dry run before tagging: manually dispatch `release-plugin.yml` on
   `main` with `plugin` set to `github` or `email` and `mode` left at the
   default `pack-only` (leaving `tag` empty). The workflow runs isolated
   workspace tests, packs the npm tarball, builds and empty-dir smoke-tests
   the single-file `.cjs` bundle + `.sha256`, and uploads the artifacts
   without creating tags or publishing anything.
4. When authorized to publish, tag the green `main` commit with the exact
   `<plugin>-mcp-v<version>` tag (`github-mcp-v<version>` or
   `email-mcp-v<version>`) matching `plugins/<plugin>-mcp/package.json`, and
   push the tag. On the same `main` commit, manually dispatch
   `release-plugin.yml` with `plugin` (`github` or `email`), `tag` set to that
   exact tag, and `mode` set to `github-release`, `npm`, or `both`.
   - The workflow never creates or moves tags. It rejects missing tags in
     publish modes, mismatched plugin/tag prefixes, version mismatches against
     `plugins/<plugin>-mcp/package.json`, or tags pointing to a different
     commit.
   - If `main` moves after dispatch, rerun the original run if needed; do not
     move a tag to make a new dispatch pass.
5. Review the credential-free `pack` job summary (including the SHA-256
   digest) before approving the protected publish job(s) in `plugin-release`:
   - `publish-github-release` verifies `sha256sum -c` on the downloaded bundle,
     refuses to overwrite an existing release with mismatched assets, skips if
     the exact release already contains both assets, and creates the release
     with `--verify-tag --latest=false` (so the frozen `v1.15.0` Runtime
     release is never replaced as Latest).
   - `publish-npm` publishes the exact tarball from the `pack` job, skipping
     already-published versions without changing dist-tags and failing on
     unexpected registry errors.
6. After publish, verify the published assets from a clean directory on a
   supported Node.js version:
   - For GitHub Release single-file assets: download
     `agentinbox-<plugin>-mcp-v<version>.cjs` and its `.sha256`, run
     `sha256sum -c`, and run `node scripts/mcp_plugin_smoke.mjs --bundle <plugin> <bundle> --sha256 <checksum>`.
   - For npm packages: fetch and smoke-test the exact registry artifact and
     verify pinned `npx` launch from a clean directory.

```sh
(
  set -eu
  plugin=github # or email
  package="@holon-run/agentinbox-plugin-$plugin"
  bin="agentinbox-$plugin-mcp"
  version="${PLUGIN_VERSION:?Set PLUGIN_VERSION to the version just published}"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  npm pack "$package@$version" --registry=https://registry.npmjs.org \
    --pack-destination "$tmp"
  node scripts/mcp_plugin_smoke.mjs "$plugin" \
    "$tmp/holon-run-agentinbox-plugin-$plugin-$version.tgz"
  cd "$tmp"
  npx --yes --registry=https://registry.npmjs.org \
    --package="$package@$version" -- "$bin" < /dev/null
)
```
