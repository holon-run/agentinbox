# Feishu / Lark MCP plugin

A standalone MCP server that receives Feishu bot events over MCP Events Push (`events/stream`) and sends replies through the official Node SDK. It does not use AgentInbox's bundled Feishu connector, SQLite, UXC, or `lark-cli`.

## Run

From the repository root, install the workspace dependencies and run `npm run build`. Start `node plugins/feishu-mcp/dist/src/server.js` as a newline-delimited JSON-RPC stdio server. It supports `server/discover` (`2026-07-28`) and legacy `initialize`. Discovery (`server/discover`, `initialize`, `events/list`, `tools/list`) works without credentials and never opens a WebSocket.

Inject secrets via the MCP host's environment configuration; never put them in tool arguments, stream parameters, or command-line flags.

| Environment | Purpose |
| --- | --- |
| `FEISHU_APP_ID` + `FEISHU_APP_SECRET` | Required for live push events; also authenticates tools with an SDK-managed tenant token. In Holon, map these environment keys to the credential fields `{{app_id}}` and `{{app_secret}}`. |
| `FEISHU_TENANT_ACCESS_TOKEN` | Alternative for tools only, not for WebSocket events. Set either this token or the app pair. Replace the injected token when it expires. |
| `FEISHU_API_BASE` | Defaults to `https://open.feishu.cn/open-apis`. For Lark, use `https://open.larksuite.com/open-apis`. |
| `FEISHU_ATTACHMENT_DIR` | Existing absolute host-controlled directory. Required to upload local files or save attachments. Set it to a dedicated directory not writable by untrusted processes. |
| `FEISHU_LIVE_BUFFER_CAPACITY` | Optional in-process live ring buffer size (default `512`, range `1`–`10000`) for active-epoch resume catch-up. |
| `FEISHU_STREAM_QUEUE_CAPACITY` | Optional per-stream outbound event queue bound (default `512`, range `1`–`10000`). |
| `FEISHU_CURSOR_TTL_MS` | Optional live cursor expiration window in milliseconds (default `86400000` / 24h). |
| `FEISHU_HEARTBEAT_MS` | Optional default push heartbeat interval in milliseconds (default `30000`, range `20`–`300000`). |
| `FEISHU_STDOUT_DRAIN_TIMEOUT_MS` | Optional watchdog timeout in milliseconds (default `30000`, range `1`–`2147483647`) when shared stdio stdout remains backpressured without `drain`. |

Enable the app's bot, configure **Receive events through a persistent connection**, and subscribe to `im.message.receive_v1`. Add the bot to the target chats and grant the app permissions for the actions you use. History, message resources, wiki nodes and Drive exports also require access to the relevant messages or documents.

## Multi-Bot Topology

One installed package serves each Feishu Bot via **one dedicated plugin instance per Bot** with its own injected `FEISHU_APP_ID` / `FEISHU_APP_SECRET`:

```text
Bot A -> 1 WebSocket -> plugin instance A -> 1 MCP stdio connection -> streams 1, 2, 3
Bot B -> 1 WebSocket -> plugin instance B -> 1 MCP stdio connection -> streams 4, 5
```

- Do not pass account lists or an `accountId` argument to `events/stream`; identity comes solely from the instance's verified `(environment, appId, botOpenId)` via read-only `GET /open-apis/bot/v3/info`.
- A single Agent can subscribe to both Bot A and Bot B through separate host-managed instances. Buffers, source deduplication, cursors, and WebSocket connections are never shared across Bots.
- Within a single Bot instance, concurrent `events/stream` subscriptions share **one** Feishu WebSocket connection and one source-level normalization/deduplication pipeline, then fan out locally to every matching stream.

## Events (MCP Events Push, `live_only`)

`events/list` advertises `delivery: ["push"]` on both descriptors without `pollIntervalSecs` or legacy `io.holon.consumption` metadata:

- `feishu.mentions`: optional `openId` (defaults to the current bot's verified `open_id`; fails closed if bot identity cannot be resolved), optional `chatId` or `chatIds` (mutually exclusive, 1–128 unique IDs), optional `eventTypes: ["im.message.receive_v1"]`. Attaches `_meta["io.holon.inbox"].wakeClass = "immediate"`.
- `feishu.chat.messages`: requires **exactly one** of `chatId`, `chatIds` (1–128 unique IDs), or `allChats: true`, plus optional `eventTypes: ["im.message.receive_v1"]`. Omitted or empty selections fail closed and never widen to all chats. Direct messages (`p2p`) use `wakeClass: "immediate"`; group messages use `"windowed"`.

### Subscription Examples

Open a push stream via standard `events/stream(name, arguments, cursor?, maxAgeMs?, heartbeatMs?)`:

- `maxAgeMs` (optional non-negative integer): filters buffered catch-up events older than `now - maxAgeMs`. When one or more matching buffered events between `cursor` and the registration boundary are omitted by `maxAgeMs`, `notifications/events/active` sets `truncated: true` and keeps `cursor` at the submitted resume cursor without skipping over undelivered events.
- `heartbeatMs` (optional positive integer): suggested keepalive interval in milliseconds; the server clamps the granted interval to `20`–`300000` ms and reports the granted value in `notifications/events/active`.

```json
{"jsonrpc":"2.0","id":"sub-chat-x","method":"events/stream","params":{"name":"feishu.chat.messages","arguments":{"chatId":"oc_example_x"},"cursor":null}}
{"jsonrpc":"2.0","id":"sub-mentions","method":"events/stream","params":{"name":"feishu.mentions","arguments":{},"cursor":null}}
{"jsonrpc":"2.0","id":"sub-multi","method":"events/stream","params":{"name":"feishu.chat.messages","arguments":{"chatIds":["oc_example_x","oc_example_y"]},"cursor":null}}
```

Notifications are routed per stream using `_meta["io.modelcontextprotocol/subscriptionId"]` matching the original `events/stream` request `id`, while ordinary RPC responses (`tools/call`, `ping`, etc.) correlate by JSON-RPC response `id`:

1. Once the shared WebSocket is ready, each stream emits `notifications/events/active` first (`cursor`, `truncated`, `heartbeatMs`).
2. Matching occurrences emit `notifications/events/event` (`eventId`, `name`, `timestamp`, `data`, `cursor`, `_meta`) in sequence order—first replaying any in-window buffered events up to the registration boundary, then seamlessly delivering live events.
3. Periodic `notifications/events/heartbeat` notifications refresh safe cursors when idle.
4. Cancel any stream idempotently via `notifications/cancelled` (`{"requestId":"sub-chat-x"}`). Cancelling the last active stream closes the upstream WebSocket; closing stdio tears down all streams, timers, and the WebSocket.

### Live Reliability Boundaries & Terminal Errors

- **No upstream historical replay (`live_only`)**: Feishu persistent connections do not replay past messages after disconnects or process restarts. Writing a notification to stdout does not imply durable commit; the host advances checkpoints only after committing event + cursor transactionally.
- **In-process catch-up window**: Each cursor binds `(environment, appId, eventName, canonicalFilter, collectionEpoch, sequence, observedAtMs)`. Resuming within the same active collection epoch and inside the bounded ring buffer (default 512 events) replays missed matching events after the submitted cursor without skipping or duplicating live events.
- **Structured terminal errors**: Fatal stream rejections and active-stream terminations return one JSON-RPC error with the original `events/stream` request `id` and closed `error.data` (`schemaVersion: 1`, `code`, `scope`, `retryable`), with no residual notifications afterward:

| Condition | `code` / `scope` | `retryable` | Impact |
| --- | --- | --- | --- |
| Malformed, cross-Bot, cross-event, or filter-mismatched cursor | `INVALID_CURSOR` / `subscription` | `false` | Rejects that request without falling back to `cursor: null`. |
| Restart, reopen after last-stream idle stop, old epoch, TTL expiry, or out-of-window cursor | `CURSOR_EXPIRED` / `stream` | `false` | Rejects that cursor without silently skipping to live tail. |
| Active upstream WebSocket disconnect | `CURSOR_EXPIRED` / `stream` | `false` | Invalidates the collection epoch, closes the socket without silent reconnect masking the gap, and terminates affected streams. |
| Single-stream outbound queue overflow | `CURSOR_EXPIRED` / `subscription` | `false` | Explicitly terminates only the overflowing stream; sibling streams and the shared collection epoch remain intact. |

- **Backpressure & shared stdio failure**: Ordinary RPC responses and stream notifications share one serialized line writer (`src/writer.ts`) with round-robin fairness across streams, `write() === false` / `drain` handling, and bounded queues. A permanently blocked or broken stdout pipe tears down all streams and closes the WebSocket so the host can detect closure and recover.

### Version Isolation & Cutover Prerequisites

- This Push version exposes **only** standard `events/list` (`delivery: ["push"]`) and `events/stream` (plus `notifications/cancelled`) alongside all existing MCP tools. Legacy `events/resolve`, `events/collect`, `events/poll`, and non-standard `events/push` are not registered (`-32601 Method not found.`). There is no runtime toggle or fallback switch to re-enable Resolve/Collect in this version.
- Existing installations on earlier versions continue using Resolve/Collect. Do **not** replace the default version in production, auto-migrate checkpoints, or dual-read until host integration, multi-stream verification, and explicit cutover land in `holon-run/holon#5589`.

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

Run the offline build, unit/SDK/built-stdio test suite, and standalone tarball pack + smoke check without production credentials:

```sh
npm run build --workspace plugins/feishu-mcp
npm test --workspace plugins/feishu-mcp
npm pack --workspace plugins/feishu-mcp --dry-run
bash scripts/pack_mcp_plugin.sh feishu "$TMPDIR/feishu-plugin-pack"
```

The built-process stdio suite (`test/push_stdio.test.ts`), unit suite (`test/server.test.ts`), and official SDK loopback suite (`test/websocket.test.ts`) verify:

- 10 concurrent `events/stream` subscriptions on 1 plugin process / 1 MCP stdio connection -> 1 upstream WebSocket (`wsDiscoveries: 1`, `wsConnectionsTotal: 1`), 10 `notifications/events/active` frames before 10 `notifications/events/event` deliveries, interleaved `tools/call` + `ping` responses isolated by request ID, and 0 WebSockets opened during discovery/tools.
- Subscription routing across A (`oc_X`), B (default bot mentions), and C (`["oc_X", "oc_Y"]`): 3 deliveries for a bot-mention message in `oc_X` (deduplicated once on duplicate `event_id`), 1 delivery (C only) for a plain message in `oc_Y`, 0 deliveries for `oc_Z`, idempotent cancellation, and last-stream WebSocket closure.
- Multi-Bot isolation with 2 Bot processes and 5 streams (3 + 2) -> 2 upstream WebSockets (`1 + 1`), independent delivery of identical `event_id`s across Bots, and `INVALID_CURSOR` / `subscription` rejection on cross-Bot, cross-filter, and cross-event cursor swaps.
- Recovery and gap observability: in-window catch-up without missing or duplicating events, out-of-window / TTL / restart / disconnect `CURSOR_EXPIRED` (`scope: "stream"`, `retryable: false`), single-stream OS-pipe overflow `CURSOR_EXPIRED` (`scope: "subscription"`, `retryable: false`) without impacting sibling streams or the shared epoch, zero residual notifications after terminal errors, and clean resource teardown on stdin EOF.
