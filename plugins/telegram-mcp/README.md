# Telegram Bot MCP plugin

This standalone stdio server exposes `telegram.bot.updates` through
`io.modelcontextprotocol/events` (Exclusive Single-Consumer Contract v1) and
Telegram message and file tools. It does not require the AgentInbox daemon,
SQLite, or UXC credentials.

Build from the repository root with `npm ci && npm run build`. Configure the
MCP host to run `node /path/to/agentinbox/plugins/telegram-mcp/dist/src/server.js`.
Inject `TELEGRAM_BOT_TOKEN` from the host's secret store, not from tool
arguments. `TELEGRAM_API_BASE` defaults to `https://api.telegram.org`; set it
only for a trusted Bot API server. The plugin connects directly to that
endpoint and never follows redirects.
File transfers work without configuration; see [File transfers](#file-transfers).

## Inbound events (Exclusive Contract v1)

- **Exclusive single-bot collection (`offset` recovery):** `events/list`
  declares `_meta["io.holon.consumption"] = { schemaVersion: 1, mode:
  "exclusive_single_consumer", recovery: "offset" }`. One bot has one upstream
  `getUpdates` queue. Never run competing pollers or a Telegram webhook
  alongside this collector.
- **Side-effect-free resolution (`events/resolve`):** Verifies bot identity
  against upstream `getMe` and normalizes `TELEGRAM_API_BASE` without calling
  `getUpdates` or advancing any offset. The exclusive host identity uses the
  verified upstream environment and numeric bot ID—never the token, connector
  alias, or chat ID.
- **Installation scope vs. subscription routing:** Configure installation-wide
  update types via `installationScope.allowedUpdates` or the
  `TELEGRAM_ALLOWED_UPDATES` environment variable (default: `[]`, Telegram's
  default set). Per-subscription `chatId`, `chatIds`, and `allowedUpdates`
  compile into a bounded downstream `RoutePredicate` (`chat_id`, `update_type`)
  evaluated by the host and never narrow upstream `getUpdates` for other
  subscriptions.
- **Transactional offset advancement (`events/collect`):** On the first collect
  (`cursor: null`), the plugin reads Telegram's unconfirmed queue (not chat
  history). Each `events/collect` issues at most one `getUpdates` call; it never
  prefetches a second page before the host commits the batch and cursor. The
  next request sends `offset = last_committed_update_id + 1` only after the host
  durably commits the source-ingest transaction.
- **Empty pages, retention expiry, and scope changes:**
  - An empty page with an active cursor returns `cursor: ""` (explicitly
    unchanged); with no cursor it returns `cursor: null`.
  - Cursors older than Telegram's 24-hour pending-update retention window omit
    the stale `offset` and return a structured non-replayable gap
    (`kind: "upstream_retention_exceeded"`, `replayable: false`), clearing the
    cursor to `null` when the queue is empty or advancing to a fresh update ID
    sequence when new updates arrive.
  - Legacy v1 per-chat cursors are rejected (`INVALID_CURSOR`) without
    migration, as are cursors whose installation `allowedUpdates`, bot ID, or
    upstream environment changed.
- **Structured errors & 409 conflicts:** `events/resolve` and `events/collect`
  return closed v1 `error.data` classifications (`GET_UPDATES_CONFLICT`,
  `AUTHENTICATION_FAILED`, `PERMISSION_DENIED`, `RATE_LIMITED`,
  `UPSTREAM_UNAVAILABLE`, `IDENTITY_UNAVAILABLE`, `INVALID_ARGUMENTS`,
  `INVALID_CURSOR`, `UNSUPPORTED_CONTRACT_VERSION`) without leaking tokens,
  URLs, or raw upstream bodies. On HTTP 409 from an external consumer,
  `events/collect` returns `GET_UPDATES_CONFLICT` with `scope: "host"`,
  `retryable: true`, and `retryAfterMs: 2000` so the host applies
  connection-level backoff and recovery. See
  [the sanitized conflict fixture](test/fixtures/get-updates-conflict.json).
- **Wake hints:** Verified `getMe().username` enables immediate wake hints for
  `@` mentions in groups. Private chats are immediate; other updates are
  windowed. Installation poll interval defaults to 2 seconds and can be tuned
  via `TELEGRAM_POLL_INTERVAL_SECS` (1–60) or `TELEGRAM_POLL_INTERVAL_MS`
  (0–60000); a full page returns `hasMore: true` and `nextPollMs: 0`.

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
