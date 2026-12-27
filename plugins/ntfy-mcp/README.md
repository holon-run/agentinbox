# agentinbox-ntfy-mcp

Standalone stdio MCP server for [ntfy](https://github.com/binwiederhier/ntfy)
topics. It implements `server/discover` (`2026-07-28`, including the
`io.modelcontextprotocol/events` extension), the legacy `initialize` fallback,
one poll-based event plane, and an optional publish tool.

The plugin does not run the AgentInbox daemon, use SQLite or UXC, subscribe to
topics outside `NTFY_TOPICS`, or fetch attachments. It only reads the documented
JSON poll API (`/topic/json?poll=1&since=...`) and, when the host grants it, the
JSON publish endpoint.

## Run from source

Use Node.js `^22.23.4 || ^24.22.1 || >=26.12.1`, as declared in
[`package.json`](package.json). From the repository root:

```sh
npm ci
npm run build --workspace @holon-run/agentinbox-plugin-ntfy
node plugins/ntfy-mcp/dist/src/server.js
```

See [standalone plugin releases](../../docs/plugin-releases.md) for registry
checks, pinned launches, and rollback. The workspace version does not imply an
npm release.

## Host configuration

One connector instance talks to one ntfy server or reverse-proxy prefix and a
small topic allowlist. All settings are host environment variables; subscription
arguments can only choose a topic from that allowlist.

| Environment variable | Purpose |
| --- | --- |
| `NTFY_BASE_URL` | Required. Server base URL, e.g. `https://ntfy.example.com`, `https://example.com/ntfy` for a path prefix, or `http://...`. Both `http` and `https` are accepted without network-range checks; `http` logs a non-blocking plaintext risk warning (without secrets or message content). Other schemes, embedded credentials, queries, fragments, and redirects are rejected. |
| `NTFY_TOPICS` | Required. Comma-separated allowlist, 1-10 names matching ntfy's `[-_A-Za-z0-9]{1,64}` grammar. |
| `NTFY_ACCESS_TOKEN` | Optional bearer access token. The host must inject it from its secret store and restart the process when it rotates. |
| `NTFY_INSTANCE_ID` | Optional stable identifier for this server/account binding. Defaults to the normalized base URL. Changing it invalidates stored cursors. |
| `NTFY_PUBLISH_POLICY` | Optional JSON policy that enables the publish tool. Publishing is disabled when this is unset. |

**Migration:** `NTFY_ALLOW_INSECURE_HTTP` has been removed and is no longer a
transport gate. User-specified `http://` and `https://` URLs both work directly;
`http://` emits a non-blocking plaintext risk warning to stderr. Legacy
`NTFY_ALLOW_INSECURE_HTTP=true` logs a deprecation reminder and can be deleted.
A legacy non-`true` value (such as `false`) paired with an `http://` URL fails
closed with a migration diagnostic so existing HTTPS-only configurations are not
silently widened—switch `NTFY_BASE_URL` to `https://` or remove
`NTFY_ALLOW_INSECURE_HTTP`.

The plugin never reads `~/.uxc/`, Holon stores, or agent state. Credentials,
error bodies from ntfy, and attachment URLs are never echoed into events.

## Event plane: `ntfy.message.received`

Subscribe with these `arguments`:

| Argument | Behavior |
| --- | --- |
| `topic` | Required. Must be one of `NTFY_TOPICS`. |
| `initialFetchLimit` | Number of recent cached notifications replayed on a new subscription, default `10` (max `100`, and never more than the poll's `maxEvents`). `0` starts at the topic tip without replay. The first poll reads the topic cache once; the server caps a replay at 10 MB and sets `X-Messages-Truncated` when older messages were dropped. A truncated first replay only produces an advisory gap when the retained window is smaller than the number of notifications the poll is asked to replay (`min(initialFetchLimit, maxEvents)`); the requested baseline is always delivered, and the advisory never takes the place of a notification inside it. |
| `minPriority` | Optional 1-5 minimum effective priority; ntfy's default priority is 3. Filtered messages still advance the cursor. |
| `pollIntervalSecs` | Cadence hint, default `30` (1-3600). `nextPollMs` is `0` while a backlog is being drained. |

Each event carries a stable `eventId` derived from the instance, topic, and
ntfy message ID. The cursor is scoped to the instance and topic, so a cursor
cannot be replayed against another topic or server.

### Duplicates, gaps, and retention limits

ntfy resolves `since=<message-id>` by that message's second-resolution
timestamp, so a poll can replay messages from the same second. The plugin
resumes by locating the last consumed message ID inside the replay and
continuing strictly after it, so the cursor advances through a same-second
backlog of any size without relying on the size of a dedupe ring. A bounded
recent-ID ring stays in the cursor as a secondary guard for the case where the
anchor itself is no longer part of the replay (for example after cache
eviction), and the host's event deduplication ledger still drops repeated
`eventId` values.

With `initialFetchLimit: 0` (`since=latest`), the server returns only the tip,
so an immediately preceding notification from the same second can surface once
on the next poll. It was never delivered before, so the host accepts it as new.

When a replay is truncated (`X-Messages-Truncated: 1`) or the anchor is missing
from the replay while older messages are still returned, the poll emits an
advisory `ntfy.message.received` event with `data.possibleGap: true` and
`data.reason` (`replay_truncated`, `anchor_expired`, or
`initial_replay_truncated`). Its wake hint is `record_only`; it reports possible
loss but never proves that a specific message was lost. The advisory counts
against the poll's `maxEvents` budget and is reported once per contiguous
episode: the cursor remembers the surfaced reason, so a page that only has room
for the advisory is followed by pages that deliver the backlog rather than
repeating the advisory. The marker clears on the next complete replay.

The advisory payload is not a notification: it carries `topic`,
`possibleGap: true`, and `reason`, while a normal message carries `messageId`,
`topic`, and `time`. The advertised `payloadSchema` is a `oneOf` over those two
shapes, and both variants are exclusive (`additionalProperties: false`), so a
consumer validating against the descriptor accepts exactly the documented
outputs.

Delivery is at-least-once within the server's message-cache retention. ntfy's
default cache window is hours, not days; an agent that stays offline longer
than the cache retention cannot recover the missed messages. Raising
`cache-duration` and `cache-size` on the ntfy server extends that bound. The
plugin does not fall back to a live stream; a stream-based plane would need
separate reconnect and heartbeat semantics.

Only `message` cache events are delivered. `message_delete` and
`message_clear` events advance the cursor silently.

### Shared history reads and the short cache

`events/poll` stays the only delivery mode, and each subscription keeps its own
cursor and progress. Only the raw history GET behind a poll is shared, inside
one plugin process:

- Every request is validated on its own first (host configuration, topic
  allowlist, cursor scope). Polls that are in flight together and agree on the
  service URL, credential (`NTFY_ACCESS_TOKEN`), topic, and full `since` value
  (`latest`, `all`, a time anchor, or a message ID) are served by one GET.
- A successful replay that passed parsing is kept in memory and reused for 1
  second, counted from when its poll started. Each poll gets its own copy and
  applies its own clock, `minPriority`, `maxAgeMs`, `initialFetchLimit`, `maxEvents`,
  same-second deduplication, and anchor to it.
- Final subscription results, cursors, and advisory gaps are never shared or
  cached. Failed, malformed, and rate-limited reads are not cached, so the next
  poll retries them. `publish_message` is not affected.
- Neither the access token nor message content is written to logs or cache
  keys (keys are SHA-256 digests). A rotated token is a different credential
  boundary and never reuses a result read under the previous token.

Limits: a 1 second TTL, at most 128 entries, and 16 MiB of raw replays in
total; the oldest entry is evicted first. The server caps one replay at 12 MiB,
so a single read always fits the budget and the limit applies to the total
across entries. A read that completes 1 second or more after its poll started
is served but not cached.

Visible latency: a poll that starts within 1 second of an equivalent poll
returns the earlier replay, even if messages were published in between. Nothing
is lost, because a cursor only advances through replayed content and the next
poll reads the newer page. A notification can therefore arrive one poll later
(at most one `pollIntervalSecs`, 30 seconds by default) for subscriptions that
poll the same topic back to back.

## Tool: `publish_message`

Publishing is off unless the host sets `NTFY_PUBLISH_POLICY`, for example:

```json
{"tools":["publish_message"],"topics":["ops-alerts"],"maxMessageBytes":4096}
```

`topics` must be a subset of `NTFY_TOPICS`; `maxMessageBytes` defaults to 4096,
which matches ntfy's default server message limit, and can be raised to 65536
only if the server limit was raised too.

`publish_message` accepts `topic` (must be publish-authorized), `message`
(required UTF-8 text), `title`, `priority` (1-5), `tags` (1-20 ntfy tag names),
and `cache` (default `true`; `false` asks ntfy not to cache the message). It
posts the documented JSON publish body and returns the ntfy message ID and
timestamp. Publish failures become `isError` tool results; malformed arguments
stay JSON-RPC `InvalidParams` errors.

## Verification

The implementation follows the official `docs/subscribe/api.md` and
`model/model.go` message schema. Unit tests use a local fake transport; the
release process should also smoke-test a pinned build against a real ntfy
server, because the JSON stream, cache headers, and publish response are
server-side behavior.

## Limits

- One topic per subscription; run multiple subscriptions (or add adapters) for
  more topics.
- The first poll of a busy topic can replay up to the server's 10 MB replay cap;
  prefer `initialFetchLimit: 0` when only new notifications matter.
- Attachment bytes are never downloaded; events carry only bounded metadata
  (name, type, size, expiry), not signed URLs.
- History reads are shared per process for 1 second (128 entries, 16 MiB);
  back-to-back equivalent polls can see a page that is up to 1 second old, and
  the messages published in between arrive on their next poll.
- Message bodies are bounded to 4096 characters in events; the full text stays
  in ntfy and remains reachable there with host-side credentials.
