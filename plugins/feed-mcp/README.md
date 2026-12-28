# agentinbox-feed-mcp

Standalone stdio MCP server for polling public [RSS 2.0](https://www.rssboard.org/rss-specification),
[Atom](https://datatracker.ietf.org/doc/html/rfc4287), and
[JSON Feed 1.x](https://jsonfeed.org/) documents. It implements
`server/discover` (`2026-07-28`, including the `io.modelcontextprotocol/events`
extension), the legacy `initialize` fallback, and one poll-based event plane.
It exposes no tools.

The plugin does not run the AgentInbox daemon, use SQLite or UXC, write files,
fetch pages linked from entries, or accept feed URLs from the model. It only
issues GET requests to the URLs the host configured in `FEED_SOURCES`. Parsing
uses [`feedsmith`](https://github.com/ADhumaning/feedsmith) with an explicit
well-formedness check in front of it.

## Run from source

Use Node.js `^22.23.4 || ^24.22.1 || >=26.12.1`, as declared in
[`package.json`](package.json). From the repository root:

```sh
npm ci
npm run build --workspace @holon-run/agentinbox-plugin-feed
node plugins/feed-mcp/dist/src/server.js
```

See [standalone plugin releases](../../docs/plugin-releases.md) for registry
checks, pinned launches, and rollback. The workspace version does not imply an
npm release.

## Host configuration

Configuration is read from the environment the host injects. Changing it
restarts the cursor scope: a cursor is bound to one alias and its normalized
URL, and is rejected for any other source.

| Variable | Meaning |
| --- | --- |
| `FEED_SOURCES` | Required JSON object mapping an alias to a public feed URL, for example `{"news":"https://example.test/feed.xml"}`. 1 to 50 entries. Aliases match `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`. |
| `FEED_ALLOW_INSECURE_HTTP` | Optional. Must be exactly `true` to accept `http://` URLs. The plugin logs a warning for each plaintext source. |

URL rules: `http` or `https` only; embedded credentials are rejected; the
fragment is dropped; the query string is kept, because public feeds commonly
key it. Query strings may be secret tokens, so source URLs never appear in
events, cursors, protocol errors, or logs.

## Event plane: `feed.item.new`

`events/poll` with `params.arguments`:

| Argument | Default | Meaning |
| --- | --- | --- |
| `feed` | required | One configured alias. |
| `initialFetchLimit` | `10` | `0` to `100`. On a new subscription, emit at most this many of the most recent entries. `0` starts at the feed tip without replay. |
| `pollIntervalSecs` | `900` | `60` to `86400`. Suggested cadence in `nextPollMs`. |

Unknown arguments are rejected with `-32602`. `maxAgeMs` is accepted and
ignored: feed entries are often old when first seen, so age says nothing about
novelty. Each poll returns at most `maxEvents` events (default and maximum
`100`). A backlog is drained with `hasMore: true` and `nextPollMs: 0`.

Entry payload: `feed`, `format` (`rss`, `atom`, `json`), `itemId`, and when
present `title`, `link`, `published`, `updated`, `summary`. `summary` is plain
text reduced from embedded HTML; nothing in it is fetched. Timestamps are
ISO 8601. `_meta["io.holon.inbox"]` carries `subject`, `groupKey`, `summary`,
and `wakeClass: "windowed"`.

### Identity, duplicates, and gaps

Novelty is decided by entry identity, never by order or timestamps.

1. RSS `guid`, Atom `id`, or JSON Feed `id`.
2. The entry link.
3. A deterministic SHA-256 digest of the entry's own content, prefixed
   `sha256:`. Position and timestamps are excluded, so a reordered or redated
   entry keeps its identity.

A digest of each delivered identity is kept in the cursor, oldest first, up to
`1000` entries; identities that leave the feed window are dropped first. The
cursor is opaque base64url and at most 48,000 characters.

- Replaying with the previous cursor reproduces identical `eventId` values, so
  the host can retry an interrupted commit safely.
- Entries skipped by `initialFetchLimit` are marked seen and are never emitted
  later.
- An upstream failure (`HTTP 5xx`, `4xx`, timeout, HTML page, DTD, malformed
  XML, unsupported version) is a JSON-RPC error with `data.kind: "feed_error"`.
  It never yields a cursor or an empty page, so the host keeps its previous
  cursor and retries instead of recording a false "nothing new".
- If no previously seen entry remains in the feed, or the feed becomes empty
  after delivering entries, the poll emits one advisory event with
  `data.possibleGap: true` and `data.reason` of `anchor_lost` or `feed_empty`,
  `wakeClass: "record_only"`. The advisory precedes the entries of that poll
  and is not repeated while the state persists. Treat it as a hint to check the
  source, not as proof of loss.
- Feeds with more than `1000` entries or entry identities that change on every
  edit can produce duplicates; both are inherent to identity-based polling.

Conditional requests: the cursor stores the response `ETag` and
`Last-Modified` and sends them as `If-None-Match` and `If-Modified-Since`. A
`304` returns no events and the unchanged cursor.

## Verification

From the repository root:

```sh
npm test --workspace @holon-run/agentinbox-plugin-feed
node scripts/run_plugin_tests.mjs feed
bash scripts/pack_mcp_plugin.sh feed "$(mktemp -d)"
```

The workspace suite uses an in-process transport and a loopback HTTP server;
no real feed is contacted. The pack step installs the tarball into a clean
directory and replays `events/poll` across fresh processes against a loopback
RSS document.

## Limits

| Concern | Limit |
| --- | --- |
| Configured sources | 50 |
| Redirects | 3, same origin only (an `https` to `http` redirect is another origin) |
| Request timeout | 30 s, including the body |
| Response size | 5 MiB |
| Entries per feed | 5,000 |
| `title` / `summary` / `itemId` | 512 / 2,000 / 512 characters |
| Poll interval | 60 s to 24 h |
