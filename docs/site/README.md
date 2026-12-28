# AgentInbox Docs

AgentInbox is the official collection of standalone MCP plugins for Holon
Inbox. Each plugin connects one external provider to an MCP host over stdio;
Holon owns connector lifecycle, subscriptions, filtering, checkpoints,
inbox delivery, acknowledgements and activation.

## Start Here

- [Plugin boundary](../plugin-boundary.md)
- [Plugin releases](../plugin-releases.md)
- [Runtime cutover and rollback](../runtime-migration.md)
- [GitHub plugin](../../plugins/github-mcp/README.md)
- [Feishu / Lark plugin](../../plugins/feishu-mcp/README.md)
- [Email plugin](../../plugins/email-mcp/README.md)
- [Telegram plugin](../../plugins/telegram-mcp/README.md)
- [WeCom AI bot plugin](../../plugins/wecom-mcp/README.md)
- [ntfy plugin](../../plugins/ntfy-mcp/README.md)
- [Feed plugin](../../plugins/feed-mcp/README.md)

## Development

From the repository root:

```sh
npm ci
npm run build
npm test
```

Each plugin can also be built, tested and packed independently with npm's
workspace commands. Do not add a daemon, database, workflow engine or shared
provider model to this repository. Provider credentials are supplied by the
host and must never be committed.

## Status

The standalone AgentInbox Runtime ended at `v1.15.0`. Runtime source, CLI,
daemon, database migrations, old Skill and root release workflow are no
longer part of this tree. The tagged release and migration guide remain the
historical rollback reference; retired installations must not be restarted
implicitly.
