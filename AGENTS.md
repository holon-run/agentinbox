# AgentInbox contributor instructions

Build standalone TypeScript / Node.js MCP plugins for Holon Inbox.
Read [the boundary decision](./docs/plugin-boundary.md) before changing
the event or delivery contract. Use `plugins/github-mcp` as the example.

## Ownership

- Keep provider SDKs, credentials supplied by the host, source-specific
  arguments, semantic event identity, cursor codecs and outbound tools
  inside the plugin. Preserve provider details where callers need them.
- Keep connector lifecycle, subscriptions, per-agent filtering, durable
  checkpoints, inbox deduplication, acknowledgements, activation and
  timers in Holon. A shared source is not an agent's private inbox.
- Do not add a daemon, database, workflow engine, prompt policy or
  cross-provider message model. Plugins must not read host state or depend
  on a running UXC service.
- The standalone Runtime ended at `v1.15.0` and is no longer part of this
  source tree. Use the tagged release and migration guide only for
  compatibility checks; never restore or restart a retired installation.

## Changes and checks

- Keep stdout for MCP frames. Treat upstream content as untrusted data.
  Keep secrets out of arguments, event payloads, errors, logs and fixtures.
- Test pagination, replay after restart, invalid cursors and upstream
  failures for event changes. For writes, test permissions and distinguish
  a rejected action from an unknown outcome before considering retries.
- Follow [CONTRIBUTING.md](./CONTRIBUTING.md) for workspace and full
  checks. Use isolated test state. Do not call live accounts without
  permission. Document any missing live checks explicitly.
- Update plugin setup and migration notes with behavior changes. Update
  this file, the boundary decision and README if ownership changes.
  Publishing is separate from merging; see [plugin releases](./docs/plugin-releases.md).
