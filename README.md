# AgentInbox

AgentInbox is the official collection of MCP plugins for Holon Inbox.
Each plugin is a standalone stdio server. It translates provider activity
into events and exposes tools for actions such as replying to a message.
Holon runs the server, manages subscriptions and delivers events to agents.

**Migrating from the standalone Runtime?** Start with the
[cutover and rollback guide](./docs/runtime-migration.md).
[v1.15.0](https://github.com/holon-run/agentinbox/releases/tag/v1.15.0)
is the final Runtime release and is retained only as a historical rollback
reference. The retired root CLI, daemon and Skill are not part of this
source tree or prerequisites for these plugins.

## Choose a plugin

| Setup and permissions | Events and tools | Workspace package |
| --- | --- | --- |
| [GitHub](./plugins/github-mcp/README.md) | Repository events, PR activity, CI outcomes and replies | `@holon-run/agentinbox-plugin-github` |
| [Gitea](./plugins/gitea-mcp/README.md) | PR follow, activity, commit statuses and opt-in comments | `@holon-run/agentinbox-plugin-gitea` |
| [Feishu / Lark](./plugins/feishu-mcp/README.md) | Mentions, chat messages, history and replies | `@holon-run/agentinbox-plugin-feishu` |
| [Email](./plugins/email-mcp/README.md) | IMAP, JMAP, Gmail and Graph mail; controlled sends and replies | `@holon-run/agentinbox-plugin-email` |
| [Telegram](./plugins/telegram-mcp/README.md) | Bot updates, messages and files | `@holon-run/agentinbox-plugin-telegram` |
| [WeCom](./plugins/wecom-mcp/README.md) | AI bot live events, replies and optional office tools | `@holon-run/agentinbox-plugin-wecom` |
| [ntfy](./plugins/ntfy-mcp/README.md) | Topic notifications and optional publishing | `@holon-run/agentinbox-plugin-ntfy` |
| [Feed](./plugins/feed-mcp/README.md) | RSS, Atom and JSON Feed polling events; no tools | `@holon-run/agentinbox-plugin-feed` |

## Try GitHub from source

Use Node.js `^22.23.4 || ^24.22.1 || >=26.12.1`. From a checkout:

```sh
npm ci
npm run build --workspace plugins/github-mcp
npm test --workspace plugins/github-mcp
```

In the host's stdio connector settings, set the command to `node` and
pass the absolute path to `plugins/github-mcp/dist/src/server.js` as
its argument. Let the host start it. Public data can be read without a
token; grant only the permissions needed for the chosen repository.
Check that `events/list` includes `github.repo.events` before subscribing.
An MCP client with tools support alone cannot poll the events extension.

Packages are versioned independently. A workspace version does **not**
imply a published npm build. See [release availability and pinning](./docs/plugin-releases.md).

## Development

- [Plugin and host responsibilities](./docs/plugin-boundary.md)
- [Contributing and testing](./CONTRIBUTING.md)
- [Transition tracker](https://github.com/holon-run/agentinbox/issues/354)
  and [connector acceptance](https://github.com/holon-run/agentinbox/issues/293)

## License

[Apache-2.0](./LICENSE)
