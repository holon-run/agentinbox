# Telegram Bot MCP plugin

This standalone stdio server exposes `telegram.bot.updates` through
`io.modelcontextprotocol/events` and Telegram message and file tools. It does
not require the AgentInbox daemon, SQLite, or UXC credentials.

Build from the repository root with `npm ci && npm run build`. Configure the
MCP host to run `node /path/to/agentinbox/plugins/telegram-mcp/dist/src/server.js`.
Inject `TELEGRAM_BOT_TOKEN` from the host's secret store, not from tool
arguments. `TELEGRAM_API_BASE` defaults to `https://api.telegram.org`; set it
only for a trusted Bot API server. The plugin connects directly to that
endpoint and never follows redirects.
File transfers work without configuration; see [File transfers](#file-transfers).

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
- When `getUpdates` still returns HTTP 409 after the poll's retries,
  `events/poll` returns JSON-RPC `-32000` with
  `error.data.code: "GET_UPDATES_CONFLICT"` and no cursor. This reports an
  upstream conflict, not its cause. Hosts should match the structured code,
  not the message; other errors (including interrupted retries) omit it.
  See the [sanitized JSON-RPC response fixture](test/fixtures/get-updates-conflict.json).

## Tools

Every tool calls the Bot API with the installed bot. Reply with the event's
`data.chatId` as `chatId`, `data.messageId` as `replyToMessageId`, and (for a
forum topic) `data.messageThreadId` as `messageThreadId`.

| Tool | Arguments and behavior |
| --- | --- |
| `send_message` | `chatId`, `text`, optional `replyToMessageId`, `messageThreadId`, `parseMode`, and `disableNotification`. |
| `edit_message` | `chatId`, `messageId`, `text`, optional `parseMode`. Bots can edit only messages they sent. |
| `delete_message` | `chatId`, `messageId`. Deleting another user's message requires the bot to be a chat administrator with delete rights. |
| `get_chat` | `chatId` as a numeric ID or `@username`. Returns the chat type, title, username, description, forum flag, and member count when Telegram provides them. |
| `set_message_reaction` | `chatId`, `messageId`, optional `emoji` and `isBig`. Omitting `emoji` clears the bot's reactions; the Bot API allows non-premium bots one reaction per message. |
| `send_document` | `chatId`, `filePath`, optional `caption`, `replyToMessageId`, `messageThreadId`, `parseMode`, and `disableNotification`. Uploads a local file as a multipart document. |
| `download_file` | `fileId`, optional `fileName`. Resolves `getFile` and saves the bytes into the attachment directory. Returns the absolute path, size, and file ID. |

The reply fails rather than falling back to a new message if Telegram cannot
resolve the reply target. Do not blindly retry an ambiguous send or upload
failure: Telegram may already have accepted it. Acknowledgements return the
sent message ID and chat ID.

## File transfers

File tools need no configuration. They share one attachment directory:

- `TELEGRAM_ATTACHMENT_DIR` when set: an absolute path to a directory the plugin
  may read and write. The plugin does not create it, so a typo fails closed.
- otherwise a plugin-owned directory under the OS temp directory
  (`$TMPDIR/agentinbox-telegram-mcp-<uid>`, or `%TEMP%\agentinbox-telegram-mcp`
  on Windows), which the plugin creates on first use with mode `0700`.

Transfers are transient staging, so the plugin writes nothing into your home
directory or a project tree unless you ask for it. The OS may delete these files
at any time: copy anything durable out of the directory, or point
`TELEGRAM_ATTACHMENT_DIR` at a durable path (for example a mounted volume on a
sandboxed host).

Where the temp directory is shared between users, the plugin proves the default
is really its own before transferring: the resolved path must stay inside the temp
root, belong to the current user, and be mode `0700`. A pre-created symlink or a
foreign directory is refused instead of followed.

Uploads must be regular files inside the directory: nonempty and at most 50 MiB.
Downloads create a new file directly inside it, never overwrite an existing file,
and stop at the Bot API's 20 MiB download limit; `fileName` must be a single path
component. Tool errors and download results report the resolved directory path.
The plugin rejects host paths outside this directory and never reports the bot
token in an error.

`npm run test --workspace @holon-run/agentinbox-plugin-telegram` covers the
wire contract and a loopback mock Bot API; no actual bot token is needed.
