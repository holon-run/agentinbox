# WeCom AI bot MCP plugin

`@holon-run/agentinbox-plugin-wecom` is a standalone stdio server. It uses
WeCom's AI bot long-connection mode, not a group webhook or a corporate
application secret. It does not need a public callback, a separate CLI, an
MCP capability URL or a running Holon installation.

## Run from source

Use the Node version in the repository `.nvmrc`. From the checkout root:

```sh
npm ci
npm run build --workspace plugins/wecom-mcp
npm test --workspace plugins/wecom-mcp
node plugins/wecom-mcp/dist/src/server.js
```

Configure the host to launch the last command (installed bin:
`agentinbox-wecom-mcp`). Inject `WECOM_BOT_ID` and `WECOM_BOT_SECRET` via
its credential store. Never supply them in tool arguments. Discovery works
without credentials, but subscriptions fail closed. Use a dedicated test bot
and only grant callers the tools they need, particularly outbound writes.

## Live events

Open `events/stream` with `{"name":"wecom.aibot.messages","cursor":null}`.
Optionally set `arguments.chatIds` to a nonempty array of group chat IDs or
`dm:<userid>` for direct messages and `heartbeatMs` to 1000–300000 (default
30000). A missing filter means all bot-visible traffic. The filter only
limits event delivery; it does not authorize or restrict sends.

- First subscription opens one WebSocket. After authentication, expect
  `notifications/events/active`, then event and heartbeat notifications.
  Cancel with `notifications/cancelled` and the stream request ID. The last
  cancellation closes the WebSocket. No polling, pagination or historical
  backfill is available; `maxAgeMs` cannot restore missed messages.
- Direct messages, group mentions and identifiable bot callbacks use the
  upstream `msgid` as event ID. The session suppresses the last 4096 IDs.
  Frames without usable message, chat or reply identity are skipped. The
  payload includes `chatid`, `sender`, `msgtype`, `text` (summary), optional
  `content` (text or voice transcript) and `reply.reqId`. Raw callbacks,
  attachment keys and response URLs are not forwarded. Treat data as untrusted.
- A disconnect terminates streams. Reopen with the last opaque v1 cursor;
  a different collection epoch (including restart) or sequence reports
  `truncated: true` rather than claiming replay. Invalid cursors are rejected.
  The host stores checkpoints and deduplicates replayed IDs. Do not copy
  cursors between bots or filters. On takeover, stop the other client first.

## Local tools

- `reply_stream`: pass `reqId` from `data.reply.reqId`, `content`, and
  `finish: true` for a single reply. For updates reuse the returned `streamId`.
- `send_markdown` and `send_text`: pass a WeCom destination `chatid` and
  `content`. The latter escapes Markdown. The `dm:` filter key is not a
  provider send address. Use the actual destination ID.
- `get_status`: inspect connection and stream counts. `probe_office`: list
  enabled gateway names without invoking business operations. Both take `{}`.

Chat writes need an active subscription. Run subscription and tool processes
under the same trusted Unix UID, sharing `/tmp` and credentials. Only the
subscription owns the socket; tool processes use a private local Unix socket
and a per-request challenge authenticated with the bot secret. Do not run
other clients for the same bot. A rejected write differs from a lost reply:
for `unknown`, verify delivery before taking further action. No automatic
chat write retry is performed.

## Optional office tools

Set `WECOM_GATEWAY_TOOLS` to an explicit comma-separated list such as
`identity_whoami`. Default: no office grants. To inspect available names
from the checkout without contacting WeCom:

```sh
node -e 'for (const p of Object.keys(require("./plugins/wecom-mcp/src/gateway-pins.json"))) console.log(p.slice(1).replaceAll("/", "_"))'
```

The adapter requests service metadata from `qyapi.weixin.qq.com`, generates
MCP descriptors and checks the path and descriptor digest against the
[reviewed catalog](./src/gateway-pins.json). Unknown, changed, ambiguous or
reserved names are not exposed. Refresh the host tool catalog after changing
grants; discovery failures leave local tools available. Business requests
use an in-memory bearer token. Only selected read operations can refresh
and retry once after explicit token expiry. Provider permissions still apply;
discovery does not prove a call will succeed. Review schema changes before
updating pins. Do not blindly enable the entire catalog: it includes writes.

## Cutover and rollback

Stop any existing bot client before starting this one. There is no migration
of historical data or legacy office MCP URLs. To roll back, stop this
subscription before restarting the previous client. Check the transition
window separately for missed messages; this is a live-only source.
