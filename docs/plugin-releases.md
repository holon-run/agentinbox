# Standalone MCP plugin releases

An MCP host can run a standalone plugin over stdio without the AgentInbox
daemon. The plugin's npm version comes from its own workspace `package.json`,
not from the daemon version. The current packages require Node.js
`^22.23.4 || ^24.22.1 || >=26.12.1`.

| Workspace | npm package | Installed executable | Release trigger |
| --- | --- | --- | --- |
| `plugins/github-mcp` | `@holon-run/agentinbox-plugin-github` | `agentinbox-github-mcp` | Manual dispatch on `main` for an existing `github-mcp-v<version>` tag |
| `plugins/email-mcp` | `@holon-run/agentinbox-plugin-email` | `agentinbox-email-mcp` | No publish workflow |
| `plugins/feishu-mcp` | `@holon-run/agentinbox-plugin-feishu` | `agentinbox-feishu-mcp` | No publish workflow |
| `plugins/telegram-mcp` | `@holon-run/agentinbox-plugin-telegram` | `agentinbox-telegram-mcp` | No publish workflow |
| `plugins/ntfy-mcp` | `@holon-run/agentinbox-plugin-ntfy` | `agentinbox-ntfy-mcp` | No publish workflow |

CI checks out one plugin at a time with the shared lockfile and scripts.
It installs only that workspace's dependencies, runs its tests, then
builds, packs and installs the tarball outside the checkout. The installed
binary must advertise events and tools and complete a stdio `tools/call`
against a loopback fixture. For GitHub repository events, Gmail history,
ntfy and Telegram, CI also starts a fresh installed process per `events/poll`.
Reusing the previous checkpoint must reproduce the same event ID; passing
the new checkpoint must drain the fixture without a duplicate. This tests
the plugin's cursor contract, not durable storage or delivery by the host.

For one write per plugin, CI simulates an acknowledgement, rejection and
connection loss after receiving the request. Each call must make exactly
one attempt. Both failure paths must return a tool error; that error alone
does **not** prove non-delivery. Check the destination before retrying an
ambiguous write. Email uses a stub in place of Nodemailer transport and
also checks that a blocked recipient never reaches it. This does not test
SMTP, TLS or delivery to a mailbox.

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

`v1.15.0` was the final standalone Runtime release. Do not push another
root `v*` tag: the legacy workflow can still publish the root package
until it is removed.

## Source, stable, and prerelease

For development or an unpublished version, follow the
[GitHub plugin's source instructions](../plugins/github-mcp/README.md#run-from-source).
An exact version returning `E404` on the public registry is not an install
path. A source build or manifest version is not proof of publication.

For a published stable version, set `PLUGIN_VERSION` to the exact approved
version and run:

```sh
package=@holon-run/agentinbox-plugin-github
version="${PLUGIN_VERSION:?Set PLUGIN_VERSION to an exact published version}"
npm view "$package@$version" version --registry=https://registry.npmjs.org &&
  npx --yes --registry=https://registry.npmjs.org \
    --package="$package@$version" -- agentinbox-github-mcp
```

In the MCP host's configuration, use `npx` as the command and keep the literal
`--package=@holon-run/agentinbox-plugin-github@<exact-version>` in the args.
The host provides GitHub credentials if needed. Stable releases use npm's
`latest` dist-tag; prereleases use `beta`, but use an exact prerelease version
in the same command rather than pinning to a moving tag. For example, use a
version of the form `0.2.0-beta.1` only if that exact version exists.

**Rollback:** replace only the version in the MCP launch arguments with the
last known-good published version and restart the plugin process. Keep the
same host configuration and credentials; verify discovery before resuming
event polling. This rolls back the plugin process, not host-side state or
registry dist-tags.

## Maintainer release checklist (GitHub plugin)

1. Get operator approval before creating a release tag, configuring
   credentials, or publishing. Land the approved workspace version and
   corresponding workspace lockfile update on `main` and verify CI.
2. Configure a dedicated GitHub `plugin-release` environment: allow only
   `main`, require a reviewer, and prevent self-review. Then set the
   GitHub Actions configuration variable `NPM_PLUGIN_RELEASE_ENABLED` to
   `true` in that environment, not at repository scope. For the first publish
   only, store `NPM_PLUGIN_BOOTSTRAP_TOKEN` there as a short-lived npm
   granular token with package write access to the `@holon-run` scope and
   npm's “Bypass 2FA” enabled for non-interactive publishing. Do not put it
   in repo-wide secrets. After the first publish, revoke and remove the
   token. Before the next release, configure npm trusted publishing for
   `holon-run/agentinbox`, `release-plugin.yml`, environment `plugin-release`,
   with direct `npm publish` allowed.
3. Give the green `main` commit the exact `github-mcp-v<version>` tag and push
   the tag. On the same `main` commit, manually dispatch `release-plugin.yml`
   with `tag` set to that tag. The workflow rejects a tag on a different commit
   so npm provenance refers to the source actually packed. If `main` moves
   after dispatch, rerun the original run if needed; do not move a tag to
   make a new dispatch pass.
4. Review the run before approving the protected publish job. This job
   publishes the tarball from the credential-free pack/smoke job. It skips
   fully published versions without changing their tags and fails on
   unexpected registry errors.
5. After publish, fetch and smoke-test the exact registry artifact from a
   checkout with supported Node.js. Then verify the pinned launch from a
   clean directory. If this is the first release, there may not yet be an
   earlier npm version to roll back to.

```sh
(
  set -eu
  package=@holon-run/agentinbox-plugin-github
  version="${PLUGIN_VERSION:?Set PLUGIN_VERSION to the version just published}"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  npm pack "$package@$version" --registry=https://registry.npmjs.org \
    --pack-destination "$tmp"
  node scripts/mcp_plugin_smoke.mjs github \
    "$tmp/holon-run-agentinbox-plugin-github-$version.tgz"
  cd "$tmp"
  npx --yes --registry=https://registry.npmjs.org \
    --package="$package@$version" -- agentinbox-github-mcp < /dev/null
)
```
