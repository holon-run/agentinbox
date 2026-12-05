# Telegram Bot MCP plugin

This standalone stdio server exposes `telegram.bot.updates` through
`io.modelcontextprotocol/events` and `send_message` through MCP Tools. It does
not require the AgentInbox daemon, SQLite, or UXC credentials.

Build from the repository root with `npm ci && npm run build`. Configure the
MCP host to run `node /path/to/agentinbox/plugins/telegram-mcp/dist/src/server.js`.
Inject `TELEGRAM_BOT_TOKEN` from the host's secret store, not from tool
arguments. `TELEGRAM_API_BASE` defaults to `https://api.telegram.org`; set it
only for a trusted Bot API server. The plugin connects directly to that
endpoint and never follows redirects.

## Inbound events

- **Use one poll binding per bot.** A bot has one upstream queue. Do not run
  independent pollers for different chats or agents, or run this poller in
  parallel with the old AgentInbox source or a Telegram webhook. Fan out this
  source's events in the host, using `data.chatId` to route them. `chatId` in the
  event arguments filters the entire source, not a single agent subscription.
- On the first poll, a null cursor reads Telegram's unconfirmed queue, not
  chat history. Only pass a returned cursor back after durably committing the
  page **and** cursor, even when no events matched. A crash before commit can
  replay the page with the same event IDs. Never advance two independent
  cursors against the same bot.
- `allowedUpdates` controls the upstream update types (default: Telegram's
  default set); `botUsername` enables immediate wake hints for `@` mentions in
  groups. Private chats are immediate; other events are windowed. The poll
  interval defaults to ten seconds; a full page asks for an immediate poll.
- Telegram keeps pending updates for no more than 24 hours. An offset older
  than that is not sent upstream; a poll that drops the offset reports
  `truncated: true` to signal a possible replay gap, even if the queue is empty.
  Telegram can choose a new update-ID sequence after a week without updates.
  The plugin cannot backfill expired items.

## Replying

Use the event's `data.chatId` as `chatId` and `data.messageId` as
`replyToMessageId`. For a forum topic also pass `data.messageThreadId` as
`messageThreadId`. The reply uses the same installed bot and fails rather than
falling back to a new message if Telegram cannot find the reply target. Do not
blindly retry an ambiguous send failure: Telegram may already have accepted
the original send. Acknowledgements return the sent message ID and chat ID.

`npm run test --workspace @holon-run/agentinbox-plugin-telegram` covers the
wire contract and a loopback mock Bot API; no actual bot token is needed.
