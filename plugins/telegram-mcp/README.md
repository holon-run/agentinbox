# Telegram Bot MCP plugin

This standalone stdio server exposes `telegram.bot.updates` over standard MCP
Events Push (`events/stream`, `delivery: ["push"]`) backed by one shared
Telegram Bot API `getUpdates` long-polling loop per bot instance, alongside
Telegram message and file tools. It does not require the AgentInbox daemon,
SQLite, or UXC credentials.

Build from the repository root with `npm ci && npm run build`, or inside
`plugins/telegram-mcp` with `npm run build`. Configure the MCP host to run
`node /path/to/agentinbox/plugins/telegram-mcp/dist/src/server.js`.
Discovery (`server/discover`, `initialize`, `events/list`, `tools/list`, `ping`)
works without credentials and never starts `getUpdates`; tool calls do not start
`getUpdates` either.

Inject `TELEGRAM_BOT_TOKEN` from the host's secret store, never from tool or
stream arguments. `TELEGRAM_API_BASE` defaults to `https://api.telegram.org`;
set it only for a trusted Bot API server. The plugin connects directly to that
endpoint and never follows redirects. File transfers work without configuration;
see [File transfers](#file-transfers).

## Environment

| Environment | Purpose |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Required for `events/stream` and tools. Identifies one Bot per plugin instance. |
| `TELEGRAM_API_BASE` | Optional trusted Bot API base URL (default `https://api.telegram.org`). |
| `TELEGRAM_ALLOWED_UPDATES` | Optional installation-level upstream `allowed_updates` scope (JSON array or comma-separated Telegram update types; default `[]`, which forwards `allowed_updates: []` for Telegram's default update set—excluding opt-in types like `chat_member`, `message_reaction`, and `message_reaction_count` unless explicitly listed). Fixed per instance; subscriptions can only narrow to a subset. |
| `TELEGRAM_ATTACHMENT_DIR` | Optional existing absolute host-controlled directory for `send_document` and `download_file`. |
| `TELEGRAM_LONG_POLL_TIMEOUT_SECS` | Optional `getUpdates` long-poll `timeout` in seconds (default `25`, range `0`–`50`). |
| `TELEGRAM_GET_UPDATES_LIMIT` | Optional `getUpdates` batch limit (default `100`, range `1`–`100`). |
| `TELEGRAM_LIVE_BUFFER_CAPACITY` | Optional in-process ring buffer size for same-epoch catch-up (default `512`, range `1`–`10000`). |
| `TELEGRAM_STREAM_QUEUE_CAPACITY` | Optional per-stream outbound event queue bound (default `512`, range `1`–`10000`). |
| `TELEGRAM_CURSOR_TTL_MS` | Optional in-process cursor expiration window in milliseconds (default `86400000` / 24h). |
| `TELEGRAM_HEARTBEAT_MS` | Optional default push heartbeat interval in milliseconds (default `30000`, range `20`–`300000`). |
| `TELEGRAM_BACKOFF_INITIAL_MS` | Optional initial retry backoff in milliseconds for 429/5xx/transient failures (default `500`, range `1`–`60000`). |
| `TELEGRAM_BACKOFF_MAX_MS` | Optional maximum exponential retry backoff in milliseconds for 5xx/transient failures (default `30000`, range `1`–`300000`). Explicit Telegram 429 `Retry-After` / `parameters.retry_after` values take precedence up to 600000 ms. |
| `TELEGRAM_POST_ABORT_CONFLICT_DELAYS_MS` | Optional comma-separated bounded retry delays in milliseconds (default `1000,2000`, max 4 entries) used only on the first `getUpdates` after a local last-stream abort to tolerate upstream drain races before reporting `GET_UPDATES_CONFLICT`. |
| `TELEGRAM_BOT_API_TOOLS` | Optional comma-separated Bot API method names from `bot-api/reviewed-methods.json` whose generated read-only tools are enabled. Unset enables none of them. |
| `TELEGRAM_BOT_API_TOOLS_WRITE` | Optional comma-separated reviewed method names whose generated write tools (currently `sendPhoto` and `sendPoll`) are enabled. Unset enables none of them. |
| `TELEGRAM_STDOUT_DRAIN_TIMEOUT_MS` | Optional watchdog timeout in milliseconds (default `30000`, range `1`–`2147483647`) when stdout remains backpressured without `drain`. |

## Multi-Bot Topology

Run **one dedicated plugin instance per Bot** with its own injected
`TELEGRAM_BOT_TOKEN`:

```text
Bot A -> 1 getUpdates long-poll loop -> plugin instance A -> 1 MCP stdio connection -> streams 1..N
Bot B -> 1 getUpdates long-poll loop -> plugin instance B -> 1 MCP stdio connection -> streams 1..M
```

- Identity comes solely from verified `getMe` (`(environment, botId)`), never
  from `botUsername` or tool/stream arguments.
- Within one Bot instance, the first valid `events/stream` starts the single
  `getUpdates` long-polling loop (at most one in-flight `getUpdates` request at
  any time). Never run competing pollers or a Telegram webhook for the same Bot.
- Cancelling the last active stream immediately aborts any in-flight
  `getUpdates` request, ignores late responses, and stops polling; closing stdio
  cleans up all streams, timers, and in-flight requests.

## Inbound Events (Standard MCP Events Push, Best-Effort)

`events/list` declares `telegram.bot.updates` with `delivery: ["push"]` only
(without legacy `io.holon.consumption` metadata). Open subscriptions with
standard `events/stream(name, arguments, cursor?, maxAgeMs?, heartbeatMs?)` and
cancel them idempotently with `notifications/cancelled`:

- **Installation scope vs. subscription filters:** `TELEGRAM_ALLOWED_UPDATES`
  fixes the upstream `getUpdates` `allowed_updates` list. When unset/empty,
  `getUpdates` sends `allowed_updates: []` (Telegram's default update set, which
  excludes opt-in types `chat_member`, `message_reaction`, and
  `message_reaction_count`). A subscription may omit `allowedUpdates`
  (inheriting installation scope) or specify a subset of the effective upstream
  scope; requesting an update type outside `TELEGRAM_ALLOWED_UPDATES`—or
  requesting an opt-in type while `TELEGRAM_ALLOWED_UPDATES` is empty—is
  rejected with `INVALID_ARGUMENTS` (`scope: "subscription"`, `retryable: false`)
  and never rewrites upstream `allowed_updates`.
- **Local fan-out & matching:** Each update is normalized once (`eventId`:
  `telegram:<botId>:<updateId>`), deduplicated through a bounded seen set,
  stored in a bounded ring buffer, and fanned out locally to every matching
  stream (never consumed by a single stream). `chatId` and `chatIds` (1–128
  unique IDs) are mutually exclusive; updates missing required routing fields
  (such as `chatId` for a chat-filtered stream) are not delivered. `botUsername`
  is not an identity credential, and legacy `pollIntervalSecs` is accepted as a
  deprecated/ignored option that does not control collection.
- **Notification order & routing:** Every stream receives
  `notifications/events/active` first, followed by `notifications/events/event`
  and periodic `notifications/events/heartbeat`, routed via
  `_meta["io.modelcontextprotocol/subscriptionId"]` matching the original
  `events/stream` request `id`. Existing payload fields, grouping
  (`groupKey: "chat:<chatId>"`), and wake hints (`private` chats and verified
  `@username` mentions -> `"immediate"`, others -> `"windowed"`) are preserved.
- **Serialized writer & backpressure:** Ordinary RPC responses, terminal stream
  errors, and stream notifications share one serialized line writer
  (`src/writer.ts`) with `write() === false` / `drain` handling and round-robin
  fairness across streams.

### Reliability Changes & Confirmation Boundary (Best-Effort)

Moving from host-driven Resolve/Collect to plugin-owned Push changes delivery
semantics explicitly:

- **No downstream commit wait:** A new loop starts without a negative offset.
  For each ordered batch, the plugin advances the contiguous handled prefix:
  once an update is buffered and queued to matching streams (or an overflowing
  stream is terminated, or no stream matches), the next `getUpdates` sends
  `offset = last_processed_update_id + 1`. A failing item mid-batch stops prefix
  advancement without skipping past it. **The plugin does not wait for Holon
  durable storage or Agent ACK** and adds no confirmation RPC, database, or
  persistent queue.
- **Unrecoverable loss window & duplicates:** **If the plugin or host crashes
  after an offset has been confirmed to Telegram and before Holon durably
  commits the event, those messages can be permanently lost.** Conversely, a
  crash before Telegram confirms an offset can cause duplicates on restart. This
  plugin provides **best-effort** delivery, **not** at-least-once delivery.
  Upstream Telegram `offset` is not the subscription `cursor` and is never
  rewound by a single subscription; Holon remains responsible for per-subscription
  inbox ingestion, deduplication, and checkpoint commit.
- **Cursor binding & recovery:** A stream opened with `cursor: null` receives
  updates collected after its registration boundary. Each cursor binds
  `(environment, botId, TELEGRAM_ALLOWED_UPDATES, eventName, canonicalFilter,
  collectionEpoch, sequence, observedAtMs)`. Resuming within the same active
  collection epoch and ring buffer window replays missed matching events up to
  the registration boundary before switching to live updates (supporting optional
  `maxAgeMs` truncation).
- **409 conflicts & transient backoff:** A replacement epoch drains any
  previous locally aborted `getUpdates` promise before issuing a new request
  (preserving single-flight `<= 1` in-flight polling and `nextOffset` across
  clean same-process cancel/reopen) and allows bounded post-abort grace retries
  (`TELEGRAM_POST_ABORT_CONFLICT_DELAYS_MS`, default `1000,2000`) on the first
  request only. On any steady-state HTTP 409 or exhausted conflict, the plugin
  stops polling immediately, never calls `deleteWebhook`, and terminates active
  streams with `GET_UPDATES_CONFLICT` (`scope: "host"`, `retryable: true`,
  `retryAfterMs: 2000`; see
  [the sanitized conflict fixture](test/fixtures/get-updates-conflict.json)).
  HTTP 429 (`Retry-After` / `parameters.retry_after`, honored up to 600s without
  truncation by `TELEGRAM_BACKOFF_MAX_MS`), 5xx, transport errors, and
  unclassified `ok: false` responses use bounded backoff while keeping at most
  one in-flight `getUpdates` request.

### Structured Terminal Errors

Stream rejections and active-stream terminations return one JSON-RPC error with
the original `events/stream` request `id` and closed `error.data`
(`schemaVersion: 1`, `code`, `scope`, `retryable`), with zero residual
notifications afterward:

| Condition | `code` / `scope` | `retryable` | Behavior |
| --- | --- | --- | --- |
| Malformed, ahead-of-sequence, cross-Bot, cross-scope, or filter-mismatched cursor | `INVALID_CURSOR` / `subscription` | `false` | Rejects the request without falling back to `cursor: null`. |
| Process restart, reopen after last-stream stop, old epoch, TTL expiry, or out-of-window cursor | `CURSOR_EXPIRED` / `stream` | `false` | Rejects the cursor without silently skipping gaps. |
| Single-stream outbound queue overflow | `CURSOR_EXPIRED` / `subscription` | `false` | Terminates only the overflowing stream; sibling streams and the shared loop continue. |
| Competing `getUpdates` consumer (HTTP 409) | `GET_UPDATES_CONFLICT` / `host` | `true` | Stops polling immediately without deleting webhooks; terminates active streams. |
| Invalid token / HTTP 401 or HTTP 403 | `AUTHENTICATION_FAILED` or `PERMISSION_DENIED` / `host` | `false` | Stops polling and terminates active streams without leaking secrets. |

### Version Isolation & Cutover Boundary

- This Push version registers **only** standard `events/list` (`delivery: ["push"]`),
  `events/stream`, and `notifications/cancelled` alongside the existing tools.
  Legacy `events/resolve`, `events/collect`, `events/poll`, and non-standard
  `events/push` are not registered (`-32601 Method not found.`).
- Host exclusivity, migration, and cross-repository integration are tracked in
  `holon-run/holon#5579`. During transition, isolate Resolve/Collect vs. Push
  installations strictly by plugin version; **never dual-read** the same Bot
  token from two versions or competing consumers simultaneously.

## Tools

Every tool calls the Bot API with the installed bot. Use the event's
`data.chatId` as `chatId`; where a tool accepts `replyToMessageId`, reply with
`data.messageId`, and (for a forum topic) `data.messageThreadId` as
`messageThreadId`.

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

### Generated Bot API tools

Additional Bot API methods are generated from the official Telegram Bot API
reference instead of being hand-written, so the long-polling subscription and
the native tools above stay untouched:

- `bot-api/telegram-bot-api.json` pins the reviewed document: the Bot API
  version and the SHA-256 of the reference page, plus every method parameter
  and object type.
- `bot-api/reviewed-methods.json` is the review record. It names each method
  that may become a tool and the exact parameters it exposes.
- `npm run bot-api:generate` turns those two files, offline and
  deterministically, into `src/generated/bot-api-tools.json`, the only thing
  the server reads. `npm run bot-api:check` fails when the catalog is out of
  date.

Generated tools are closed by default. An installation grants them by Bot API
method name: `TELEGRAM_BOT_API_TOOLS` lists reviewed read-only methods and
`TELEGRAM_BOT_API_TOOLS_WRITE` lists reviewed write methods, so sending media
and polls stays a separate opt-in. Unknown or misplaced entries are ignored
with a warning on stderr.

| Tool | Arguments and behavior |
| --- | --- |
| `send_photo` | `chatId`, `photo` as the `file_id` of a photo already on Telegram's servers (uploads and URLs are rejected), optional `caption`, `parseMode`, `messageThreadId`, `showCaptionAboveMedia`, `hasSpoiler`, `disableNotification`, and `protectContent`. |
| `send_poll` | `chatId`, `question`, and `options` (1-12 items, each with `text`), optional `type` (`quiz` or `regular`), `isAnonymous`, `allowsMultipleAnswers`, `correctOptionIds`, `explanation`, `openPeriod`, `closeDate`, `isClosed`, `countryCodes`, `messageThreadId`, `disableNotification`, and `protectContent`. |

A generated tool returns the upstream Bot API result object unchanged (for
example `message_id`). A transport failure of a generated write tool reports
that delivery is unknown and is never retried automatically; this also covers
a response whose body cannot be read or parsed after Telegram has answered,
and a success response that lacks a result is rejected. Anything the document
gains later, such as new methods or parameters for paid broadcasts, business
connections, or reply targets, stays closed until a maintainer adds it to the
review record and regenerates the catalog.

### Refreshing the pinned document

Maintainers refresh the snapshot with `npm run bot-api:update`, or with
`npm run bot-api:update -- --file <saved-page.html>` for an offline copy of the
reference page. The command pins the new document and regenerates the catalog;
review the differences in `bot-api/telegram-bot-api.json`,
`bot-api/methods.generated.json` (the status of every method and the parameters
that were not exposed), and `src/generated/bot-api-tools.json` before
committing.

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

## Verification

Run inside `plugins/telegram-mcp` (no live bot token required):

```sh
npm run build
npm test
```

`npm run bot-api:check` verifies that the generated catalog matches the pinned
document and review record.

The unit and built-process stdio suites (`test/server.test.ts`,
`test/push_stdio.test.ts`, `test/poll-conflict-stdio.test.ts`) verify the Push
wire contract, 10-stream shared long-polling, multi-Bot isolation, cross-filtering,
scope enforcement, deduplication, independent cancellation, slow-stream overflow,
last-stream abort, 409 stop without `deleteWebhook`, 429/5xx bounded backoff,
contiguous offset progression, same-epoch catch-up, invalid/expired cursors, the
best-effort unrecoverable crash window, and all message/file tools against a
loopback mock Bot API. `test/bot_api_tools.test.ts` verifies that the generator
exposes only reviewed methods and parameters, that document additions stay
closed, and that generated tools are granted, validated, and sent once.
