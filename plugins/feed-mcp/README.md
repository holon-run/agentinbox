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
uses [`feedsmith`](https://github.com/macieklamberski/feedsmith) with an explicit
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

Configuration is read from the environment the host injects. A minimal
configuration for two public sources:

```sh
export FEED_SOURCES='{"releases":"https://github.com/holon-run/agentinbox/releases.atom","hacker-news":"https://hnrss.org/frontpage"}'
node plugins/feed-mcp/dist/src/server.js
``` Changing it
restarts the cursor scope: a cursor is bound to one alias and its normalized
URL, and is rejected for any other source.

| Variable | Meaning |
| --- | --- |
| `FEED_SOURCES` | Required JSON object mapping an alias to a public feed URL, for example `{"news":"https://example.test/feed.xml"}`. 1 to 50 entries. Aliases match `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`. |
| `FEED_ALLOW_INSECURE_HTTP` | Optional. Must be exactly `true` to accept `http://` URLs. The plugin logs a warning for each plaintext source. |

To add a local source such as an RSS-Bridge instance on loopback, also set
`FEED_ALLOW_INSECURE_HTTP=true` and use its `http://127.0.0.1:...` URL.

URL rules: `http` or `https` only; embedded credentials are rejected; the
fragment is dropped; the query string is kept, because public feeds commonly
key it. Query strings may be secret tokens, so source URLs never appear in
events, cursors, protocol errors, or logs.

## Non-goals

- Feeds that need HTTP authentication. Only public sources are supported;
  no header or credential injection exists.
- On-demand tools such as `fetch_feed`. The plugin exposes no tools.
- Page discovery or HTML scraping, and fetching pages, enclosures, or other
  resources linked from entries. A site without a feed needs an external
  tool such as RSS-Bridge first.
- OPDS semantics. An OPDS 1.x Atom feed is read as an ordinary Atom feed
  without paging or link traversal; OPDS 2.0 is not evaluated.
- Writing back to any source.
- Events for content updates under an unchanged ID. Only first delivery of
  an identity produces an event.

## Event plane: `feed.item.published`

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
Advisories count against the same budget; an entry displaced by one is
returned by the next page.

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

On a new subscription the initial window is the most recent entries. Entries
are ranked by `published`, else `updated`; when the dates do not distinguish
them (including feeds without dates), document order is assumed to run from
oldest to newest, so the tail is taken as most recent. This only chooses the
initial window. Later polls decide novelty by identity alone and deliver in
document order.

A digest of each delivered identity is kept in the cursor, up to `1000`
entries, and only the `1000` most recent identities of a document are
tracked. Identities beyond that window are ignored until they re-enter it.
When the limit is exceeded, identities that have left the feed are dropped
first and then the smallest digests. The cursor is opaque base64url,
at most 48,000 characters, and canonical: identical seen sets, validators
and gap state always serialize to identical bytes, whatever order the
entries arrived in.

- Replaying with the previous cursor reproduces identical `eventId` values, so
  the host can retry an interrupted commit safely.
- Entries skipped by `initialFetchLimit` are marked seen and are never emitted
  later.
- An upstream failure (`HTTP 5xx`, `4xx`, timeout, HTML page, DTD, malformed
  XML, unsupported version) is a JSON-RPC error with `data.kind: "feed_error"`.
  It never yields a cursor or an empty page, so the host keeps its previous
  cursor and retries instead of recording a false "nothing new".
- The poll emits one advisory event with `data.possibleGap: true`,
  `wakeClass: "record_only"`, and `data.reason`:
  - `anchor_lost`: no previously seen entry remains in the feed, so entries
    may have scrolled past between polls.
  - `feed_empty`: the feed has no entries although entries were delivered
    before.
  - `window_overflow`: the feed holds more identities than the cursor can
    retain, so entries outside the tracked window may be delivered again if
    they re-enter it. A feed this large does not produce an endless backlog:
    a static source stops paging.

  The advisory precedes the entries of that poll and is not repeated while
  the state persists. It is a hint to check the source, not proof of loss,
  and the plugin does not promise to recover history that is no longer
  visible.
- Entry identities that change on every edit produce one event per edit;
  that is inherent to identity-based polling.

Conditional requests: the cursor stores the response `ETag` and
`Last-Modified` and sends them as `If-None-Match` and `If-Modified-Since`. A
`304` returns no events and the unchanged cursor. Validators are saved only
once paging has drained; while pages are outstanding the request is
unconditional, so a `304` can never hide entries that were not delivered yet.

## Verification

From the repository root:

```sh
npm run build --workspace @holon-run/agentinbox-plugin-feed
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
