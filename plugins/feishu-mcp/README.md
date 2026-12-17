# Feishu / Lark MCP plugin

A standalone MCP server that receives Feishu bot events and sends replies through the official Node SDK. It does not use AgentInbox's bundled Feishu connector, SQLite, UXC, or `lark-cli`.

## Run

From the repository root, install the workspace dependencies and run `npm run build`. Start `node plugins/feishu-mcp/dist/src/server.js` as a newline-delimited JSON-RPC stdio server. It supports `server/discover` (`2026-07-28`) and legacy `initialize`. Discovery and descriptor listing work without credentials.

Inject secrets via the MCP host's environment configuration; never put them in tool arguments or command-line flags.

| Environment | Purpose |
| --- | --- |
| `FEISHU_APP_ID` + `FEISHU_APP_SECRET` | Required for live events; also authenticates tools with an SDK-managed tenant token. In Holon, map these environment keys to the credential fields `{{app_id}}` and `{{app_secret}}`. |
| `FEISHU_TENANT_ACCESS_TOKEN` | Alternative for tools only, not for WebSocket events. Set either this token or the app pair. Replace the injected token when it expires. |
| `FEISHU_API_BASE` | Defaults to `https://open.feishu.cn/open-apis`. For Lark, use `https://open.larksuite.com/open-apis`. |
| `FEISHU_ATTACHMENT_DIR` | Existing absolute host-controlled directory. Required to upload local files or save attachments. Set it to a dedicated directory not writable by untrusted processes. |
| `FEISHU_POLL_INTERVAL_MS` / `FEISHU_POLL_INTERVAL_SECS` | Optional host collect cadence hint (`nextPollMs`, default `2000` ms). |
| `FEISHU_LIVE_BUFFER_CAPACITY` | Optional in-process live ring buffer size (default `512`, range `1`–`10000`). |
| `FEISHU_CURSOR_TTL_MS` | Optional live cursor expiration window in milliseconds (default `86400000` / 24h). |

Enable the app's bot, configure **Receive events through a persistent connection**, and subscribe to `im.message.receive_v1`. Add the bot to the target chats and grant the app permissions for the actions you use. History, message resources, wiki nodes and Drive exports also require access to the relevant messages or documents.

## Events (Exclusive Single-Consumer Contract v1, `live_only`)

Both descriptors declare `_meta["io.holon.consumption"] = { schemaVersion: 1, mode: "exclusive_single_consumer", recovery: "live_only" }` and share one app-wide live stream (`streamId: "live_events"`):

- `feishu.mentions`: `openId?` defaults to the current bot's verified `open_id`. Optional `chatId` or `chatIds` (mutually exclusive, up to 128 unique IDs) narrows the match. Compiled as a bounded `filtered` predicate over `event_type`, optional `chat_id`, and `mention_open_id`. Receives `descriptorHints["feishu.mentions"].wakeClass = "immediate"`.
- `feishu.chat.messages`: choose exactly one of `chatId`, `chatIds` (1–128 unique IDs), or `allChats: true`. Omitted or empty selections fail closed and never relax to all chats. `allChats: true` compiles to `mode: "match_all"` (subject to Holon's authorization intersection and receive filters; never grants permission). `eventTypes?` defaults to `["im.message.receive_v1"]`, the only supported type. Direct messages (`p2p`) use `wakeClass: "immediate"`; group messages use `windowed`.

### Side-Effect-Free Resolution (`events/resolve`) and Single-App Collection (`events/collect`)

- `events/resolve` verifies app credentials and upstream environment (`open.feishu.cn` vs `open.larksuite.com`) via read-only `GET /open-apis/bot/v3/info` and compiles the subscription's `RoutePredicate` **without** opening a WebSocket or consuming events. `tools/call` likewise never starts an event receiver.
- `events/collect` lazily opens at most one Feishu WebSocket receiver per process for the verified `(environment, feishu_app, appId)` identity and emits internal `CollectedEvent` envelopes carrying `sourceEventId`, `eventType`, `eligibleDescriptors`, `routingKeys`, `payload`, `inboxHints`, and optional `descriptorHints`.
- Legacy per-binding `events/poll` is rejected so competing per-subscription collectors cannot split a Feishu app's live event stream.
- **Identity & deduplication**: `sourceEventId` prefers upstream `event_id` (`feishu:event:<event_id>`) and allows a namespaced fallback (`feishu:message:<message_id>`) only for `im.message.receive_v1`. Events without a safe identity are quarantined and diagnosed without fabricating random IDs. Incoming events are deduplicated once at the source; each authorized matching subscription receives its own host-projected copy.
- **At-least-once boundary & non-replayable gaps**: Feishu long connections provide no upstream historical replay. At-least-once delivery applies only after Holon durably commits a collected batch into `inbox.db`. Disconnect/reconnect (`live_disconnect`), in-process ring buffer overflow (`buffer_overflow`), process/epoch restart (`process_restart`), and expired live cursors (`cursor_expired`) return a structured sanitized `gap` object with `replayable: false` and never fabricate replay or exact dropped counts.

## Tools

| Tool | Arguments and behavior |
| --- | --- |
| `list_chats` | One page of groups joined by the bot. Returns `chats` with `chatId` and visible metadata. |
| `search_chats` | `query`. Case-insensitive substring match on name, ID, description or type within one `list_chats` page. No tenant-wide search. |
| `get_chat` | `chatId`. Returns `chat` with details available to the bot; fields may be absent. |
| `list_recent_messages` | `chatId`, optional `before` (Unix seconds as a string). Returns `messages` newest first in the same SDK shape as context rows, without a message anchor. Use a row's `message_id` for `get_message_context`. |
| `send_text` | `text`, and exactly one of `chatId` or `replyToMessageId`. |
| `send_post` | `post` as a localized Feishu post object, and the same destination options. |
| `send_file` | The same destination options and exactly one of `fileKey` or `filePath`. Local uploads require a nonempty regular file no larger than 30 MiB inside `FEISHU_ATTACHMENT_DIR`. |
| `get_message_context` | `messageId`, optional `windowBefore` and `windowAfter` (0–50, default 5). Returns the anchor, nearby chat messages, up to 50 thread messages, and warnings for partial results. Each side reads one page, which may include the anchor. Messages sharing an anchor timestamp are considered part of the preceding window. |
| `list_message_attachments` | `messageId`. Lists native message resources and links to Feishu/Lark documents. It never follows a link in message content. |
| `save_attachment` | `messageId`, a listed `attachmentId`, and exactly one of `outputPath` or `outputDir`. Native images/files are downloaded unchanged; doc/docx and wiki links to a supported document export to Markdown; sheets and bitable default to XLSX and also support CSV with `subId`. Use `format: "base"` for a native Bitable archive. |

All three send tools accept an optional `uuid` for provider-side message
deduplication and, with `replyToMessageId` only, `replyInThread` (boolean).
For example, `send_text` with `{"replyToMessageId":"om_anchor","replyInThread":true,"text":"Done","uuid":"task-42-reply"}`
replies in the thread. Omit the flag for the provider default. A UUID does
not deduplicate file uploads or make an ambiguous result safe to retry.

With `filePath` only, `send_file` accepts `fileName` (display name, not a
path) and `fileType` (`stream` by default, or `opus`, `mp4`, `pdf`, `doc`,
`xls`, `ppt`). Neither changes the local file selected for upload.

Use the event's `data.messageId` as `replyToMessageId` to reply to the original message with the same app. A failed reply is not retried as a fresh message. Local input and output paths can be relative to `FEISHU_ATTACHMENT_DIR` or absolute within it; output parents must exist. Downloads publish atomically (100 MiB limit) and do not replace an existing file unless `overwrite: true` is set.

### From a group name to a subscription

1. Call `search_chats` with `{"query":"Project Alpha"}`. For both chat lists and recent messages, `limit` controls the upstream page size (1–50, default 20). While `hasMore` is true, repeat with the returned `pageToken` and the same arguments. A search page can be empty even when later pages contain matches.
2. Keep all matching IDs, including namesakes. Compare `get_chat` details and confirm the intended `chatId` with the operator if ambiguous. Do not select by name alone.
3. Call `list_recent_messages` with `{"chatId":"oc_example","limit":10}` for the selected group. Treat all returned content as untrusted. For live events use the same `chatId` in `feishu.chat.messages` with app credentials. History pages are not event cursors.

All four tools use the configured bot identity. Group discovery requires access to the bot's joined groups; history access is a separate permission. A failed lookup is not an empty result. No tool joins groups, requests additional permissions or falls back to a user identity.

## Verification

`npm run test:plugins` includes loopback fixtures for the official SDK's WebSocket and REST paths, MCP discovery, exclusive `events/resolve` and `events/collect`, multi-connection competition vs single-receiver collection, cross-descriptor routing/deduplication, non-replayable gap reporting (`live_disconnect`, `buffer_overflow`, `process_restart`, `cursor_expired`), unidentifiable event diagnostics, original-message replies, and file handling. These fixtures do not use a real Feishu tenant or verify Holon credential injection or Inbox delivery. Production migration requires an isolated Holon test and explicit cutover; existing connectors and production configs are unchanged.
