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
| `TELEGRAM_ATTACHMENT_DIR` | Optional existing absolute host-controlled directory for `send_photo`, `send_document`, and `download_file`. |
| `TELEGRAM_LONG_POLL_TIMEOUT_SECS` | Optional `getUpdates` long-poll `timeout` in seconds (default `25`, range `0`–`50`). |
| `TELEGRAM_GET_UPDATES_LIMIT` | Optional `getUpdates` batch limit (default `100`, range `1`–`100`). |
| `TELEGRAM_LIVE_BUFFER_CAPACITY` | Optional in-process ring buffer size for same-epoch catch-up (default `512`, range `1`–`10000`). |
| `TELEGRAM_STREAM_QUEUE_CAPACITY` | Optional per-stream outbound event queue bound (default `512`, range `1`–`10000`). |
| `TELEGRAM_CURSOR_TTL_MS` | Optional in-process cursor expiration window in milliseconds (default `86400000` / 24h). |
| `TELEGRAM_HEARTBEAT_MS` | Optional default push heartbeat interval in milliseconds (default `30000`, range `20`–`300000`). |
| `TELEGRAM_BACKOFF_INITIAL_MS` | Optional initial retry backoff in milliseconds for 429/5xx/transient failures (default `500`, range `1`–`60000`). |
| `TELEGRAM_BACKOFF_MAX_MS` | Optional maximum exponential retry backoff in milliseconds for 5xx/transient failures (default `30000`, range `1`–`300000`). Explicit Telegram 429 `Retry-After` / `parameters.retry_after` values take precedence up to 600000 ms. |
| `TELEGRAM_POST_ABORT_CONFLICT_DELAYS_MS` | Optional comma-separated bounded retry delays in milliseconds (default `1000,2000`, max 4 entries) used only on the first `getUpdates` after a local last-stream abort to tolerate upstream drain races before reporting `GET_UPDATES_CONFLICT`. |
| `TELEGRAM_PAYMENT_PROVIDER_TOKEN` | Optional host-configured third-party payment provider token (from `@BotFather`) used when `send_invoice` / `create_invoice_link` uses a non-`XTR` currency without `providerTokenRef`. Omit for Telegram Stars (`XTR`). Never passed through model arguments, tool responses, or logs. |
| `TELEGRAM_PAYMENT_PROVIDER_TOKENS` | Optional JSON object mapping safe reference names (`^[A-Za-z0-9_-]{1,64}$`) to third-party payment provider tokens for multi-provider installations (selected via `providerTokenRef`). Fails closed on invalid JSON or unsafe keys/values; never exposed to model arguments or logs. |
| `TELEGRAM_PRE_CHECKOUT_ORDER_SOURCE_URL` | Optional fixed `https://` endpoint for automatic read-only `pre_checkout_query` verification (no embedded credentials, no redirects, strict TLS certificate validation). Must be paired with `TELEGRAM_PRE_CHECKOUT_ORDER_SOURCE_TOKEN`; partial or invalid configuration fails closed. |
| `TELEGRAM_PRE_CHECKOUT_ORDER_SOURCE_TOKEN` | Optional independent read-only Bearer token for `TELEGRAM_PRE_CHECKOUT_ORDER_SOURCE_URL` (must differ from `TELEGRAM_BOT_TOKEN`). Never sent to Telegram, tool responses, or logs. |
| `TELEGRAM_STDOUT_DRAIN_TIMEOUT_MS` | Optional watchdog timeout in milliseconds (default `30000`, range `1`–`2147483647`) when stdout remains backpressured without `drain`. |

> **Migration note (`TELEGRAM_BOT_API_TOOLS` / `TELEGRAM_BOT_API_TOOLS_WRITE`):** Both legacy environment switches have been removed. All reviewed Bot API tools (including payments, refunds, and subscription edits) are open by default with no environment switches required. If either variable is still present in the connector environment, the plugin emits a one-time secret-free migration warning on stderr and does **not** restrict tool visibility or calls; use host-level tool grants to restrict which tools an agent may call.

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
| `send_message` | `chatId`, `text`, optional `replyToMessageId`, `messageThreadId`, `parseMode`, `disableNotification`, and `replyMarkup` (`inlineKeyboard`, `keyboard`, `removeKeyboard`, or `forceReply`). |
| `edit_message` | `chatId`, `messageId`, `text`, optional `parseMode` and `replyMarkup` (`inlineKeyboard` only). Bots can edit only messages they sent. |
| `delete_message` | `chatId`, `messageId`. Deleting another user's message requires the bot to be a chat administrator with delete rights. |
| `get_chat` | `chatId` as a numeric ID or `@username`. Returns the chat type, title, username, description, forum flag, and member count when Telegram provides them. |
| `set_message_reaction` | `chatId`, `messageId`, optional `emoji` and `isBig`. Omitting `emoji` clears the bot's reactions; the Bot API allows non-premium bots one reaction per message. |
| `send_document` | `chatId`, `filePath`, optional `caption`, `replyToMessageId`, `messageThreadId`, `parseMode`, `disableNotification`, and `replyMarkup`. Uploads a local file as a multipart document. |
| `send_photo` | `chatId`, and exactly one of `photo` (an existing Telegram `file_id`; remote URLs are rejected) or `filePath` (a local PNG/JPEG file inside the attachment directory, uploaded via `multipart/form-data`), plus optional `caption`, `parseMode`, `messageThreadId`, `showCaptionAboveMedia`, `hasSpoiler`, `disableNotification`, `protectContent`, and `replyMarkup`. |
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

All reviewed generated tools are **open by default** with no environment
feature switches required: `tools/list` exposes them alongside the native tools
and `tools/call` invokes them directly after schema and invariant validation.
Access control belongs in host-level tool grants, while
`bot-api/reviewed-methods.json` remains the strict method and parameter
allowlist (no arbitrary Bot API passthrough; the 6 protected update/webhook/session
methods `getUpdates`, `setWebhook`, `deleteWebhook`, `getWebhookInfo`, `logOut`,
and `close` are never generated or callable).

| Tool | Kind | Arguments and behavior |
| --- | --- | --- |
| `send_invoice` | write | Sends a one-time Stars (`XTR`) or third-party fiat invoice (`chatId`, `title`, `description`, `payload`, `currency`, `prices`, optional `providerTokenRef`, shipping/tip/photo flags). Enforces single price item and positive integer amount for `XTR`, integer minor units for all currencies, and host-configured `provider_token` resolution for non-`XTR`. |
| `create_invoice_link` | write | Creates an invoice or 30-day Telegram Stars subscription link (`subscriptionPeriod: 2592000`, max `10000` XTR). Returns `{ result: "https://t.me/$..." }`. |
| `answer_shipping_query` | write | Replies to a flexible-shipping `shipping_query` with `ok: true` + `shippingOptions` (each with `id`, `title`, `prices`) or `ok: false` + `errorMessage`. |
| `answer_pre_checkout_query` | write | Replies to a `pre_checkout_query` within Telegram's **10-second** deadline (`ok: true` or `ok: false` + `errorMessage`). |
| `get_my_star_balance` | read | Returns the bot's current Telegram Stars `StarAmount` balance (`amount`, optional `nanostar_amount`). Accepts `{}` or omitted `arguments`. |
| `get_star_transactions` | read | Lists the bot's Telegram Star transactions in chronological order with optional `offset` (`>= 0`) and `limit` (`1`–`100`) for ledger reconciliation. |
| `refund_star_payment` | write | Refunds a settled Telegram Stars payment by `userId` and `telegramPaymentChargeId`. Sent once; never auto-retried on ambiguous failure. |
| `edit_user_star_subscription` | write | Cancels (`isCanceled: true`) or re-enables (`isCanceled: false`) renewal of a user's Telegram Stars subscription by `userId` and `telegramPaymentChargeId`. |
| `send_poll` | write | `chatId`, `question`, and `options` (1-12 items, each with `text`), optional `type` (`quiz` or `regular`), `isAnonymous`, `allowsMultipleAnswers`, `correctOptionIds`, `explanation`, `openPeriod`, `closeDate`, `isClosed`, `countryCodes`, `messageThreadId`, `disableNotification`, `protectContent`, and `replyMarkup`. |

#### Additional Reviewed Bot API 10.5 Tool Groups (Open by Default)

All 194 methods in the pinned Bot API 10.5 snapshot are audited in
`bot-api/reviewed-methods.json` and recorded in `bot-api/methods.generated.json`
(`10` native, `6` protected, `59` reviewed generated, `119` explicitly deferred,
`0` unreviewed; see the complete item-by-item table in
[bot-api/deferred-methods.md](./bot-api/deferred-methods.md)):

- **Monetization (3):** `send_paid_media` (`file_id`-only `photo`/`video`, `starCount` `1`–`25000`, optional `payload` & `replyMarkup`), `create_chat_subscription_invite_link` (`subscriptionPeriod: 2592000`, `subscriptionPrice: 1–10000`), `edit_chat_subscription_invite_link`. (Verified offline with mock Bot API only; live Star/monetization flows require separate authorization.)
- **Buttons & Interactive (4):** `answer_callback_query`, `edit_message_reply_markup` (supports `chatId`+`messageId` or `inlineMessageId`), `answer_inline_query` (`article` + cached `file_id` media + `InlineQueryResultsButton`), `answer_web_app_query`.
- **Delivery, Media & Operations (25):** `send_media_group` (2–10 `file_id` items), `send_video`, `send_audio`, `send_voice`, `send_animation`, `send_video_note`, `send_sticker` (all `file_id`-only, rejecting URLs/upload handles), `send_location`, `send_venue`, `send_contact`, `send_dice`, `copy_message`, `copy_messages` (`messageIds`: 1–100 strictly increasing), `forward_message`, `forward_messages` (`messageIds`: 1–100 strictly increasing), `edit_message_caption`, `stop_poll`, `pin_chat_message`, `unpin_chat_message`, `send_chat_action`, `get_chat_member`, `get_chat_administrators`, `get_my_commands`, `set_my_commands` (up to 100 commands), `delete_my_commands`.
- **Forum Topics (9):** `create_forum_topic`, `edit_forum_topic`, `edit_general_forum_topic`, `close_forum_topic`, `reopen_forum_topic`, `delete_forum_topic`, `close_general_forum_topic`, `reopen_general_forum_topic`, `hide_general_forum_topic`, `unhide_general_forum_topic` (plus `get_forum_topic_icon_stickers`).
- **Safe Reads (8):** `get_user_profile_photos`, `get_user_chat_boosts`, `get_sticker_set`, `get_custom_emoji_stickers`, `get_forum_topic_icon_stickers`, `get_my_name`, `get_my_description`, `get_my_short_description`.

#### Deferred Bot API 10.5 Methods

All 119 deferred methods are audited item-by-item (method name, group, deferral
reason, and review condition) in
[bot-api/deferred-methods.md](./bot-api/deferred-methods.md) and
`bot-api/reviewed-methods.json`. Deferred methods are never generated or
callable and high-risk capabilities are never opened by method-name prefix:

| Deferred group | Representative methods | Deferral reason |
| --- | --- | --- |
| `gifts-and-funds` | `transferBusinessAccountStars`, `sendGift`, `giftPremiumSubscription`, `convertGiftToStars`, `upgradeGift`, `transferGift`, `deleteBusinessAccountGift` | Irreversible Star spending or asset transfers require independent financial risk review. |
| `credentials-and-managed-bots` | `getManagedBotToken`, `replaceManagedBotToken`, `getManagedBotAccessSettings`, `setManagedBotAccessSettings` | Returns or rotates bot token secrets / delegation controls; must not traverse model outputs. |
| `group-admin` | `promoteChatMember`, `setMyDefaultAdministratorRights`, `banChatMember`, `restrictChatMember`, `setChatPermissions`, `deleteMessages`, `leaveChat`, `approveChatJoinRequest`, `createChatInviteLink`, `revokeChatInviteLink`, `unpinAll*` | Admin privilege escalation, bulk deletion, member moderation, and chat access-control mutations require separate authorization review. |
| `business` | `getBusinessConnection`, `getBusinessAccount*`, `readBusinessMessage`, `deleteBusinessMessages`, `setBusinessAccount*`, `sendChecklist`, `postStory`/`editStory`/`deleteStory` | Telegram Business delegation and Stories require dedicated `business_connection_id` scoping and threat modeling. |
| `stickers` | `uploadStickerFile`, `createNewStickerSet`, `addStickerToSet`, `setSticker*`, `deleteSticker*` | Sticker pack authoring requires multipart uploads and `InputSticker` authoring outside the `file_id`-only boundary. |
| `bot-settings`, `media-extended`, `interactive-extended`, `ephemeral`, `widgets-and-rich`, `games-and-passport` | `setMyName`/`setMyProfilePhoto`, `editMessageMedia`, `sendWidget`, `sendRichMessage`, `deleteEphemeralMessage`, `sendGame`, `setPassportDataErrors` | Bot-wide profile mutations, raw HTML widgets, ephemeral/rich/game/passport workflows require separate schema or compliance review. |

A generated tool returns the upstream Bot API result object unchanged (or
`{ result: <scalar> }` when Telegram returns a string or boolean). Any response
that echoes `TELEGRAM_BOT_TOKEN` or a configured payment provider token is
dropped as unsafe. A transport failure of a generated write tool reports that
delivery is unknown and is never retried automatically; this also covers a
response whose body cannot be read or parsed after Telegram has answered, and a
success response that lacks a result is rejected. Anything the document gains
later, such as new methods or parameters for paid broadcasts, business
connections, or reply targets, stays closed until a maintainer adds it to the
review record and regenerates the catalog.

## Payments & Telegram Stars

### Payment Events and Chat-Isolation Subscription Topology

All four payment update shapes flow through the existing `telegram.bot.updates`
stream and single shared `getUpdates` loop (no separate poller or webhook):

| Update | Location | `chatId` present? | Preserved fields (`data.payment` + `data.update`) |
| --- | --- | --- | --- |
| `shipping_query` | Top-level `update.shipping_query` | **No** | `queryId`, `fromUserId`, `invoicePayload`, `shippingAddress` |
| `pre_checkout_query` | Top-level `update.pre_checkout_query` | **No** | `queryId`, `fromUserId`, `currency`, `totalAmount`, `invoicePayload`, `shippingOptionId`, `orderInfo` |
| `successful_payment` | `update.message.successful_payment` | Yes | `fromUserId`, `currency`, `totalAmount`, `invoicePayload`, `telegramPaymentChargeId`, `providerPaymentChargeId`, `subscriptionExpirationDate`, `isRecurring`, `isFirstRecurring`, `shippingOptionId`, `orderInfo` |
| `refunded_payment` | `update.message.refunded_payment` | Yes | `fromUserId`, `currency`, `totalAmount`, `invoicePayload`, `telegramPaymentChargeId`, `providerPaymentChargeId` |
| `purchased_paid_media` | Top-level `update.purchased_paid_media` | **No** | `fromUserId`, `paidMediaPayload` |

All payment and monetization events emit `wakeClass: "immediate"` and non-PII summaries
(addresses, emails, phone numbers, and payloads are never placed into
`io.holon.inbox.summary`).

**Subscribing to chatless queries without leaking across chats:**
`shipping_query`, `pre_checkout_query`, and `purchased_paid_media` do not carry a
Telegram `chat_id`. The plugin deliberately keeps `data.chatId` unset rather than
synthesizing one from `from.id`, so chat-filtered streams (`chatId` / `chatIds`)
never receive unscoped queries and chat isolation stays intact. To ensure checkout
and paid-media events are never silently dropped, open a **dedicated bot-level
payment stream without `chatId`/`chatIds`**, narrowed to payment updates:

```json
{
  "jsonrpc": "2.0",
  "id": "payment-queries",
  "method": "events/stream",
  "params": {
    "name": "telegram.bot.updates",
    "arguments": {
      "allowedUpdates": ["shipping_query", "pre_checkout_query", "purchased_paid_media"]
    }
  }
}
```

Your existing per-chat streams (`{ "chatId": 42 }`) continue to receive
`message.successful_payment` and `message.refunded_payment` for that chat only.
(Both `shipping_query` and `pre_checkout_query` are included in Telegram's default
`allowed_updates: []` scope; if you set `TELEGRAM_ALLOWED_UPDATES` explicitly,
include `"message"`, `"pre_checkout_query"`, and—for physical goods—`"shipping_query"`.)

### Optional Automatic Pre-Checkout Responder (<10s, No Agent Queue)

Telegram requires `answerPreCheckoutQuery` within **10 seconds** of sending
`pre_checkout_query`. Waiting for an Agent turn or MCP consumer can miss that
deadline. `telegram-mcp` provides an optional in-process responder that reuses
the single shared `getUpdates` loop and validates orders against a fixed
read-only HTTPS order source without waiting for Agent consumption or stdout
drain.

#### Configuration & Subscription Activation

Configure both environment variables on the bot instance (leaving both unset
keeps the existing manual `answer_pre_checkout_query` mode; partial or invalid
configuration fails closed on `events/stream` and `answer_pre_checkout_query`):

```sh
TELEGRAM_BOT_TOKEN="<bot-token>"
TELEGRAM_PRE_CHECKOUT_ORDER_SOURCE_URL="https://orders.example.com/v1/telegram/pre-checkout"
TELEGRAM_PRE_CHECKOUT_ORDER_SOURCE_TOKEN="<readonly-order-source-bearer-token>"
```

The responder does **not** self-start polling. It accepts new live
`pre_checkout_query` updates only while the instance has at least one active
bot-level payment subscription on `telegram.bot.updates` that explicitly lists
`"pre_checkout_query"` in `allowedUpdates` and sets neither `chatId` nor
`chatIds` (see the `payment-queries` subscription above). Cancelling the last
eligible payment subscription stops accepting new queries immediately while
letting already-accepted in-flight queries finish within their original budget.

#### Read-Only Order Source Contract & Budgets

For each live `pre_checkout_query`, the plugin sends a read-only `POST` JSON
request to `TELEGRAM_PRE_CHECKOUT_ORDER_SOURCE_URL` with
`Authorization: Bearer <TELEGRAM_PRE_CHECKOUT_ORDER_SOURCE_TOKEN>` and strictly
three fields (`botId` and `environment` come from the verified `getMe` /
`TelegramBotApi` instance context, never from event data):

```json
{
  "botId": "123456",
  "environment": "api.telegram.org",
  "invoicePayload": "order:stars-1001"
}
```

- **Transport isolation:** Strict HTTPS certificate verification, redirects
  forbidden, URL credentials forbidden, response size capped (64 KiB), and
  neither `TELEGRAM_BOT_TOKEN` nor payer PII/shipping addresses are sent to the
  order source.
- **200 JSON response:** Must echo `botId`, `environment`, and `invoicePayload`
  and return `status` (`"pending" | "paid" | "canceled" | "expired"`),
  `expectedUserId` (positive safe integer), `currency` (3-letter ISO code or
  `"XTR"`), `amount` (positive safe integer in smallest currency units),
  `expiresAtMs` (epoch ms), and optional `shippingOptionAmounts` (map of
  shipping option ID to non-negative safe integer delta).
- **Fail-closed verification:** Reuses `src/payments.ts` to verify exact
  `botId`/`environment`/`invoicePayload` echo, `status === "pending"`, payer
  `from.id === expectedUserId`, currency, safe integer total including any
  matching shipping option, and `Date.now() < expiresAtMs` immediately before
  sending. Unknown (`404`), non-`200`, malformed, mismatched, expired, timed-out,
  or failing lookups are never approved; when time remains in the budget, the
  plugin rejects with fixed user-facing copy and never forwards upstream error
  text.
- **Monotonic 8-second total budget:** Measured on a monotonic clock from batch
  receipt: at most **3 seconds** for the order lookup, with the remaining budget
  for `answerPreCheckoutQuery`. In-flight I/O is cancelled on timeout; queuing
  does not reset the budget, and exhausted queries send no outbound request.
  Telegram's 10-second limit starts when Telegram emits the query, so network or
  disconnect backlog cannot guarantee delivery.
- **Single responder, bounded dedupe & redacted audit logs:** On a configured
  instance, the automatic responder exclusively owns `answerPreCheckoutQuery`—
  manual `answer_pre_checkout_query` tool calls return an explicit error without
  making outbound requests. Queries are reserved synchronously by
  `(environment, botId, queryId)` before async work in a bounded in-process
  table covering in-flight execution plus at least **60 seconds** after
  completion without evicting unexpired entries (full capacity drops new queries
  and logs overload). Ambiguous write failures (`unknown`) are never retried and
  never followed by a reverse answer. Structured JSON lines on `stderr` log only
  a salted correlation digest, decision, reason code, dedupe state, send outcome
  (`sent`, `failed`, `unknown`, `not_sent`), and durations—never raw IDs,
  payloads, payer PII, or credentials.

#### First-Poll, Replay, Limitations & Rollback

- **First poll & replay:** Live newly normalized updates trigger the responder
  once per update before per-stream fan-out without blocking subsequent updates
  or offset advancement. Ring-buffer cursor replay, reconnect catch-up, and
  downstream ACKs never trigger automatic answers.
- **Limitations:** Read-only lookup does not provide cross-query atomic
  inventory reservation or cross-restart deduplication. **Approving
  `pre_checkout_query` does NOT mean payment succeeded or funds settled**—always
  verify `successful_payment` and fulfill idempotently by payment charge ID.
- **Rollback to manual mode:** Cancel the payment subscription (or drain live
  traffic), inspect `stderr` audit logs for any in-flight `unknown` send
  outcomes and reconcile against `successful_payment` / `get_star_transactions`,
  remove `TELEGRAM_PRE_CHECKOUT_ORDER_SOURCE_URL` and
  `TELEGRAM_PRE_CHECKOUT_ORDER_SOURCE_TOKEN`, and restart the plugin instance.

#### Manual Fast Pre-Checkout Helper (Unconfigured Mode)

When no automatic order source is configured, you can still use
`evaluatePreCheckoutQuery` from an external subscriber on the `payment-queries`
stream and call the `answer_pre_checkout_query` tool manually:

```ts
import { evaluatePreCheckoutQuery } from "@holon-run/agentinbox-plugin-telegram/dist/src/payments";

// Runs directly in the host/order service on each `pre_checkout_query` notification,
// completely outside any LLM turn queue. Bounds lookup to the remaining budget and
// rejects on timeout or lookup failure instead of approving late.
async function onPreCheckoutNotification(eventParams: any, callMcpTool: (name: string, args: any) => Promise<any>) {
  const decision = await evaluatePreCheckoutQuery(
    eventParams.data.update.pre_checkout_query,
    (invoicePayload, signal) => orderStore.findByPayload(invoicePayload, { signal }),
    { observedAtMs: Date.parse(eventParams.timestamp), deadlineMs: 8_000 },
  );
  if (!decision) return;
  await callMcpTool("answer_pre_checkout_query", decision);
}
```

### Telegram Stars End-to-End Flow & Disconnect Reconciliation

1. **Create an invoice or subscription link** (`send_invoice` or
   `create_invoice_link`):
   - Set `currency: "XTR"` and **exactly one** `prices` entry with a positive
     integer Star amount; omit `providerTokenRef` (the plugin sends
     `provider_token: ""`).
   - For a 30-day Stars subscription link, call `create_invoice_link` with
     `subscriptionPeriod: 2592000` and `prices[0].amount <= 10000`.
   - Store the pending order keyed by your unique `payload` (1–128 bytes)
     alongside expected `userId`, `currency`, and `amount`.
2. **Verify `pre_checkout_query` in <10s** (fast path above):
   - Validate payload, pending order status, payer `from.id`, currency, and
     amount, then call `answer_pre_checkout_query`.
   - **Approving `pre_checkout_query` does NOT mean payment succeeded or funds
     settled.** Never deliver digital goods or mark an order paid on
     `pre_checkout_query` alone.
3. **Verify `successful_payment` and fulfill idempotently**:
   - Wait for `update.message.successful_payment` (surfaced in `data.payment`
     and `data.update`), re-verify `invoice_payload`, `currency`, and
     `total_amount`, and record `telegram_payment_charge_id` as the idempotency
     key before fulfilling.
   - If Telegram or a replay delivers the same `telegram_payment_charge_id`
     again, treat it as already fulfilled and do not double-deliver.
   - For recurring subscriptions, persist `subscription_expiration_date`,
     `is_recurring`, and `is_first_recurring`.
4. **Reconcile after a disconnect or crash**:
   - Because `telegram.bot.updates` is best-effort Push, a crash after offset
     advancement can lose an in-flight `successful_payment` notification.
   - On reconnect or periodic sweep, paginate `get_star_transactions` (`offset`,
     `limit`) and compare `get_my_star_balance` against your local order ledger.
     Match settled transactions by their `id` (`telegram_payment_charge_id`) and
     `source.invoice_payload` to backfill any unfulfilled paid orders idempotently.
5. **Refunds and subscription management**:
   - Refund via `refund_star_payment({ userId, telegramPaymentChargeId })`;
     cancel or re-enable subscription renewal via
     `edit_user_star_subscription({ userId, telegramPaymentChargeId, isCanceled })`.
   - If a refund or subscription write times out or drops mid-response, the tool
     reports unknown delivery and **does not retry automatically**. Check
     `get_star_transactions` / `refunded_payment` events before deciding whether
     to retry.

### Third-Party Fiat & Physical Shipping

For non-`XTR` currencies (for example `USD`):
- Configure `TELEGRAM_PAYMENT_PROVIDER_TOKEN` (single provider) or
  `TELEGRAM_PAYMENT_PROVIDER_TOKENS='{"stripe":"<token>"}'` (multi-provider) in
  the host secret store; pass only the safe key name `providerTokenRef` in tool
  arguments (raw tokens are rejected).
- Pass integer minor currency units (for example `$20.00` = `2000`). Multiple
  price line items and `isFlexible: true` + `needShippingAddress: true` are
  supported; respond to `shipping_query` updates via `answer_shipping_query`.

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

Uploads must be regular files inside the directory: nonempty and at most 50 MiB
for `send_document` (10 MiB for `send_photo`).
Downloads create a new file directly inside it, never overwrite an existing file,
and stop at the Bot API's 20 MiB download limit; `fileName` must be a single path
component. Download results report the resolved file path; tool errors never
expose local host paths or the bot token. The plugin rejects host paths outside
this directory.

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
loopback mock Bot API. `test/bot_api_tools.test.ts` verifies that the generator exposes only reviewed
methods and parameters, that document additions stay closed, that all reviewed
generated tools are open by default without env switches, and that generated
tools are validated and sent once. `test/payments.test.ts` exercises all 8
Bot API 10.5 payment methods, Stars (`XTR`) and fiat validation, host-configured
`provider_token` resolution and secret redaction, LLM-free pre-checkout
verification, write-timeout no-retry behavior, permission errors, and all 4
sanitized payment event shapes (`test/fixtures/payment-updates.json`) over the
shared `telegram.bot.updates` loop without live network calls or real charges.
`test/pre_checkout_auto_answer.test.ts` verifies the optional automatic
pre-checkout responder (config fail-closed rules, subscription eligibility and
cancellation drain, ring-buffer replay isolation, monotonic 8s/3s budgets with
controllable clocks, real HTTPS strict TLS/no-redirect/byte-cap checks,
mismatch/integer-safety rejections, single-responder exclusivity, bounded
non-evicting >=60s dedupe, overload handling, stderr redaction, and built-stdio
execution under paused Agent consumption and blocked stdout).
`test/p1_bot_api.test.ts` covers P1 monetization (`send_paid_media`,
`purchased_paid_media`, subscription invite links), `replyMarkup` on native and
generated tools, callback/inline/WebApp answers, media/delivery/commands/forum
tools, and enforcement that deferred high-risk methods remain closed.
