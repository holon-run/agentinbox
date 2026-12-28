# Standalone MCP plugin releases

An MCP host can run a standalone plugin over stdio without the retired
AgentInbox Runtime. The plugin's release version comes from its own workspace
`package.json`; there is no shared Runtime version. The current packages require Node.js
`^22.23.4 || ^24.22.1 || >=26.12.1`.

| Workspace | npm package | Installed executable | Release trigger |
| --- | --- | --- | --- |
| `plugins/github-mcp` | `@holon-run/agentinbox-plugin-github` | `agentinbox-github-mcp` | Manual dispatch on `main` (`release-plugin.yml`, `plugin=github`, existing `github-mcp-v<version>` tag for publish) |
| `plugins/gitea-mcp` | `@holon-run/agentinbox-plugin-gitea` | `agentinbox-gitea-mcp` | Manual dispatch on `main` (`release-plugin.yml`, `plugin=gitea`, existing `gitea-mcp-v<version>` tag for publish) |
| `plugins/email-mcp` | `@holon-run/agentinbox-plugin-email` | `agentinbox-email-mcp` | Manual dispatch on `main` (`release-plugin.yml`, `plugin=email`, existing `email-mcp-v<version>` tag for publish) |
| `plugins/feishu-mcp` | `@holon-run/agentinbox-plugin-feishu` | `agentinbox-feishu-mcp` | Manual dispatch on `main` (`release-plugin.yml`, `plugin=feishu`, existing `feishu-mcp-v<version>` tag for publish) |
| `plugins/telegram-mcp` | `@holon-run/agentinbox-plugin-telegram` | `agentinbox-telegram-mcp` | Manual dispatch on `main` (`release-plugin.yml`, `plugin=telegram`, existing `telegram-mcp-v<version>` tag for publish) |
| `plugins/ntfy-mcp` | `@holon-run/agentinbox-plugin-ntfy` | `agentinbox-ntfy-mcp` | Manual dispatch on `main` (`release-plugin.yml`, `plugin=ntfy`, existing `ntfy-mcp-v<version>` tag for publish) |
| `plugins/feed-mcp` | `@holon-run/agentinbox-plugin-feed` | `agentinbox-feed-mcp` | Manual dispatch on `main` (`release-plugin.yml`, `plugin=feed`, existing `feed-mcp-v<version>` tag for publish) |
| `plugins/wecom-mcp` | `@holon-run/agentinbox-plugin-wecom` | `agentinbox-wecom-mcp` | Manual dispatch on `main` (`release-plugin.yml`, `plugin=wecom`, existing `wecom-mcp-v<version>` tag for publish) |

CI checks out one plugin at a time with the shared lockfile and scripts.
It installs only that workspace's dependencies, runs its tests, then
builds, packs and installs the tarball outside the checkout. The installed
binary must advertise events and tools and complete a stdio `tools/call`
against a loopback fixture. `feed` is the exception: it exposes events only,
returns an empty `tools/list`, and is checked through `events/poll` alone.
For GitHub repository events, Gmail history, ntfy, Telegram, and feed, CI
also starts a fresh installed process per `events/poll`.
Reusing the previous checkpoint must reproduce the same event ID; passing
the new checkpoint must drain the fixture without a duplicate. This tests
the plugin's cursor contract, not durable storage or delivery by the host.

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
```

Replace `github` / `plugins/github-mcp` with another plugin pair (`email`,
`feed`, `feishu`, `gitea`, `ntfy`, `telegram`, or `wecom`) to reproduce that plugin's checks.

`v1.15.0` was the final standalone Runtime release. Do not push another
root `v*` tag: the legacy workflow can still publish the root package
until it is removed.

## Source, stable, and prerelease

For development or an unpublished version, follow the plugin's source
instructions (for example
[GitHub plugin's source instructions](../plugins/github-mcp/README.md#run-from-source)).
An exact version returning `E404` on the public registry is not an install
path. A source build or manifest version is not proof of publication.

For a published stable npm version, set `PLUGIN_VERSION` to the exact approved
version and run (example for GitHub; substitute `email`, `feed`, `feishu`,
`gitea`, `ntfy`, `telegram`, or `wecom` for that plugin):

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

**Rollback:** replace only the pinned version in the MCP launch configuration
with the last known-good published version and restart the plugin process. Keep
the same host configuration and credentials; verify discovery before resuming
event polling. This rolls back the plugin process, not host-side state or
registry dist-tags.

## First publish of a new npm package

A brand-new plugin package has no npm Trusted Publisher entry yet. From a clean
`main` checkout, reserve the package name, publish its first version, and
configure its npm Trusted Publisher in the same run:

```sh
scripts/first_publish_mcp_plugin.sh <plugin>   # add --dry-run to stop before publishing
```

The script publishes a `0.0.0-stage` placeholder when the package does not
exist yet, installs only that plugin workspace, runs its tests, builds, packs,
and smoke-tests the tarball, publishes the workspace version with a manual
`npm publish` (no provenance), verifies the exact registry artifact, and then
configures npm Trusted Publisher for the package via `npm trust github`
(`holon-run/agentinbox`, workflow `release-plugin.yml`, environment
`plugin-release`, direct `npm publish` allowed). The trust step needs a recent
npm CLI with `npm trust` support and a logged-in maintainer account with 2FA;
expect the two-factor challenge during the run. Use the tag and workflow flow
below for later versions.

The script only serves a package's first real version. Before publishing it
queries the npm registry: a missing package (404) or one that only has the
`0.0.0-stage` placeholder may proceed; a package with any other published
version is rejected with a non-zero exit and a pointer to the protected
`release-plugin.yml` workflow, and a registry query failure also exits non-zero
without publishing. When the target version already exists, the script keeps
its verify-only path and does not call `npm publish`; it also skips Trusted
Publisher setup because the entry should already exist.

If the first publish succeeded but the Trusted Publisher step failed or was
skipped, rerun only the trust step (it accepts any plugin package that already
exists on npm):

```sh
scripts/first_publish_mcp_plugin.sh <plugin> --configure-trust-only
npm trust list "@holon-run/agentinbox-plugin-<plugin>"
```

When a newly published plugin should also appear in Holon's official connector
catalog, open a follow-up issue in `holon-run/holon` to add
`connectors/agentinbox-<plugin>-mcp/<version>/` alongside the existing
`agentinbox-*-mcp` definitions.

## Maintainer release checklist (all MCP plugins)

1. Get explicit operator approval before creating a release tag, configuring
   credentials, or publishing. Land the approved workspace version,
   corresponding lockfile update, and the version reported by the plugin
   (`serverInfo`/`SERVER_VERSION`, plus the ntfy `User-Agent`) on `main` and
   verify CI is green. `scripts/mcp_plugin_smoke.mjs` compares the reported
   version with `package.json`, so a mismatch fails the MCP Plugin Pack
   checks.
2. Configure the dedicated GitHub `plugin-release` environment: allow only
   `main`, require a reviewer, and prevent self-review.
   - To allow publishing npm packages, set `NPM_PLUGIN_RELEASE_ENABLED` to
     `true` in `plugin-release` (not at repository scope).
   - For the first npm publish of a package only, either use the manual
     `scripts/first_publish_mcp_plugin.sh <plugin>` flow above (which also
     configures npm Trusted Publisher) or store `NPM_PLUGIN_BOOTSTRAP_TOKEN` in
     `plugin-release` as a short-lived npm granular token with package write
     access to `@holon-run` and npm's “Bypass 2FA” enabled. Do not put it in
     repo-wide secrets. After a bootstrap publish, revoke and remove the token
     and configure npm trusted publishing for `holon-run/agentinbox`,
     `release-plugin.yml`, environment `plugin-release`, with direct
     `npm publish` allowed. The manual first-publish script does this with
     `--configure-trust-only`; otherwise configure it in the npmjs.com package
     settings.
   - The trusted-publishing step publishes with an empty npm user config and a
     blank `NODE_AUTH_TOKEN` so the npm CLI performs the OIDC exchange. A
     placeholder token in `.npmrc` makes npm publish anonymously and the
     registry rejects it with `E404`.
   - The publish job verifies the OIDC exchange with npm before running
     `npm publish`, logging the resolved trusted-publisher claims; a refused
     exchange fails with the registry response so the trusted-publisher
     configuration can be corrected before any publish attempt.
3. Optional dry run before tagging: manually dispatch `release-plugin.yml` on
   `main` with `plugin` set to one of `github`, `email`, `feishu`, `gitea`,
   `ntfy`, `telegram`, `wecom`, or `feed` and `mode` left at the default `pack-only`
   (leaving `tag` empty).
   The workflow runs isolated workspace tests, builds, packs, and smoke-tests
   the npm tarball, and uploads the tarball artifact without creating tags or
   publishing anything.
4. When authorized to publish, tag the green `main` commit with the exact
   `<plugin>-mcp-v<version>` tag (`github-mcp-v<version>`,
   `gitea-mcp-v<version>`, `email-mcp-v<version>`, `feishu-mcp-v<version>`,
   `ntfy-mcp-v<version>`, `telegram-mcp-v<version>`,
   `wecom-mcp-v<version>`, or `feed-mcp-v<version>`) matching `plugins/<plugin>-mcp/package.json`,
   and push the tag. On the same `main` commit, manually dispatch
   `release-plugin.yml` with `plugin` (`github`, `gitea`, `email`, `feishu`,
   `ntfy`, `telegram`, `wecom`, or `feed`), `tag` set to that exact tag, and `mode` set
   to `npm`.
   - The workflow never creates or moves tags. It rejects missing tags when
     `mode=npm`, mismatched plugin/tag prefixes, version mismatches against
     `plugins/<plugin>-mcp/package.json`, or tags pointing to a different
     commit.
   - If `main` moves after dispatch, rerun the original run if needed; do not
     move a tag to make a new dispatch pass.
5. Review the credential-free `pack` job summary before approving the protected
   `publish-npm` job in `plugin-release`:
   - `publish-npm` publishes the exact tarball from the `pack` job, skipping
     already-published versions without changing dist-tags and failing on
     unexpected registry errors.
6. After publish, fetch and smoke-test the exact registry artifact and verify
   pinned `npx` launch from a clean directory on a supported Node.js version:

```sh
(
  set -eu
  plugin=github # or email, feed, feishu, gitea, ntfy, telegram, or wecom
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

## Smoke install retries

`scripts/mcp_plugin_smoke.mjs` installs the packed tarball, with its
dependencies resolved from the public npm registry, into a clean temporary
directory. When npm fails on a transient registry condition — a dependency
tarball 404 right after an upstream release, or `ETIMEDOUT`, `ECONNRESET`,
`EAI_AGAIN` — `scripts/mcp_plugin_install.mjs` clears `node_modules` and the
lockfile and retries up to 3 times with a short backoff. Each attempt's npm
stderr is replayed into the log; if retries are exhausted, the failure reports
the attempt count and the last npm error. Other npm failures still fail
immediately.
