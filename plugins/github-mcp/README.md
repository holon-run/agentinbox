# agentinbox-github-mcp

Standard MCP server plugin for GitHub events and reply tools.

This is the reference extraction from the AgentInbox daemon's built-in GitHub
connectors (`src/sources/github.ts` + `src/sources/github_ci.ts`) into a
stateless MCP Event + Tool plugin, per the pluginization plan in
[#293](https://github.com/holon-run/agentinbox/issues/293). It is the example
to follow when migrating the Feishu, Email, and Telegram connectors.

## Run

```sh
npx @holon-run/agentinbox-plugin-github
# or, from a checkout:
node plugins/github-mcp/dist/src/server.js
```

The server speaks newline-delimited JSON-RPC 2.0 over stdio. It answers the
modern `server/discover` handshake (MCP `2026-07-28`, advertising
`io.modelcontextprotocol/events`) and falls back to the legacy `initialize`
handshake, so any standard MCP client can drive it.

Credentials come only from the environment the host injected:

- `GITHUB_TOKEN` / `GH_TOKEN` — GitHub token (optional for public data)
- `GITHUB_API_URL` — base URL override for GitHub Enterprise

The plugin never reads `~/.uxc/`, Holon stores, or agent state.

## Event planes

`events/list` advertises three event planes, all delivered via `events/poll`:

| Event | Scope | Notable behavior |
| --- | --- | --- |
| `github.repo.events` | one repository | full 100-item `/events` page with bounded catch-up (#282); `/pulls` compensation for PR-opened events the feed dropped (#221); review/comment activity is windowed, lifecycle transitions immediate |
| `github.pr.activity` | one pull request | repository feed plus PR-specific comment/review reconciliation; first poll delivers a baseline snapshot (#221); closed/merged events carry `lifecycle.terminal` |
| `github.pr.checks_settled` | one pull request | converged CI outcome (#292): expected workflow set learned from observed run history (or explicit `expectedWorkflowIds` barrier); emits only settled outcomes — first actionable failure, all-terminal completion, hard timeout, or PR merged/closed with `lifecycle.terminal` — and stays silent on intermediate states |

Polling is resumable: each `events/poll` returns a stable `cursor`, and each
event carries a stable `eventId` so the host can deduplicate and persist
watermarks. Poll results include `nextPollMs` as the cadence hint.

Both feeds scan up to three repository event pages per poll. Cursors track
processed IDs rather than assuming numeric GitHub event IDs are chronological.
A new subscription snapshots the visible window without replaying it.
Upgrading a v1 cursor can replay still-visible events with their original
`eventId`; the host should retain its deduplication ledger.

`github.pr.activity` v3 also checkpoints a baseline time, PR-specific REST
pagination, and delivered comment/review keys. It checks conversation comments,
submitted reviews and inline review comments on the first follow-up poll,
roughly every two minutes after a completed scan, when a possible window gap is
detected, and before retiring a closed PR. Reconciliation honors `eventTypes`
and `maxAgeMs`, excludes records from the baseline second or earlier, and
deduplicates later feed copies. Existing v1/v2 cursors start reconciling from
the upgrade poll; they do not have a historical reconciliation watermark.

A non-overlapping window or attribution that stays unresolved for five minutes
produces an advisory `activity_gap` event with `data.possibleGap: true`.
It does not prove that an event was lost: REST can recover creations and
submissions, but not every edit, deletion, or transient lifecycle occurrence.
For reconciliation failures other than rate limits, `events/poll` returns
JSON-RPC error `-32001`; retry with the same cursor (after any supplied
`retryAfterMs`). The error does not advance the checkpoint.

Polls in one plugin process coalesce identical in-flight GitHub GETs and
reuse successful responses for up to one second from the start of the
upstream request (bounded cache). Reads are keyed by API base URL, exact
credential (or anonymous access), repository, endpoint, query, and page. PR
detail reads share only for the same PR. Subscription filters, event limits,
cursors, and terminal state are independent. Explicit rereads used to hydrate
incomplete events and tool calls bypass the cache.

On a GitHub rate limit, the plugin pauses upstream requests for that API base
URL and credential across repositories. It respects `Retry-After` and primary
rate-limit reset headers and waits at least 60 seconds when no usable retry
time is available. `events/poll` returns a JSON-RPC error with
`error.data.kind = "github_rate_limited"`, `status`, `retryAt` (UTC timestamp),
and `retryAfterMs`, with no new cursor. Hosts should retry the previous cursor
at or after that deadline. Cache and cooldown state are process-local: hosts
that spawn a fresh stdio process per poll or run multiple workers must retain
the retry deadline and coordinate shared credential budgets themselves.

## Inbox hints

Each event attaches an advisory block under `_meta["io.holon.inbox"]`:

```json
{
  "subject": "holon-run/agentinbox#293",
  "groupKey": "github:repo:holon-run/agentinbox:PullRequestEvent:293",
  "summary": "PR #293 opened: Tracker: ...",
  "wakeClass": "immediate",
  "lifecycle": { "terminal": true, "state": "merged" }
}
```

The host may use `wakeClass` (`immediate` | `windowed` | `record_only`) to
debounce wakeups, `groupKey` for digest grouping, and `lifecycle.terminal` to
retire task-scoped subscriptions. These are hints: the plugin has no opinion
on wake scheduling or agent routing.

## Tool plane

`tools/list` / `tools/call` expose the on-demand context queries and outbound
reply actions ported from the daemon's delivery operations:

- `get_pull_request` — fetch one PR with head/base refs, merge state, labels
- `add_comment` — comment on an issue or PR conversation
- `reply_to_review_comment` — reply in a PR review comment thread
- `update_issue_state` — close or reopen an issue or PR
- `merge_pull_request` — merge a PR

## What this plugin deliberately does not do

- no local mailbox storage or consumer ACK ledger
- no agent routing, wake scheduling, or debounce policy
- no private subscription state — a cursor is the only resumable token

Those belong to the host (the AgentInbox daemon today, Holon's
`crates/holon-inbox` MCP subscription host as it lands).

## Migrating another connector

Use this package as the template:

1. keep one `EventPlane` per upstream concern, each with `descriptor` +
   stateless `poll(api, args, cursor)` that converges upstream data into
   stable `eventId`s
2. expose query/reply operations as standard `tools/call`, never as private
   `source invoke` / `deliver invoke` RPC shapes
3. emit `subject` / `groupKey` / `summary` / `wakeClass` / `lifecycle` hints
   under `_meta["io.holon.inbox"]` and nothing else host-specific
4. accept credentials only from host-injected environment variables

Build and test from the repository root (`npm run build`, `npm test`); the
plugin is an npm workspace, so root scripts cover it.
