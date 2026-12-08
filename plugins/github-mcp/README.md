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
| `github.pr.activity` | one pull request | scoped from the repository feed; first poll delivers a baseline snapshot for PRs that predate the subscription (#221); closed/merged events carry `lifecycle.terminal` |
| `github.pr.checks_settled` | one pull request | converged CI outcome (#292): expected workflow set learned from observed run history (or explicit `expectedWorkflowIds` barrier); emits only settled outcomes — first actionable failure, all-terminal completion, hard timeout, or PR merged/closed with `lifecycle.terminal` — and stays silent on intermediate states |

Polling is resumable: each `events/poll` returns a stable `cursor`, and each
event carries a stable `eventId` so the host can deduplicate and persist
watermarks. Poll results include `nextPollMs` as the cadence hint.

The repository and PR feeds scan up to three pages per poll. Their v2 cursors
track a bounded set of processed IDs instead of treating numeric GitHub event
IDs as chronological. A new subscription snapshots the visible window without
replaying it (`github.pr.activity` still emits its initial PR snapshot).
Upgrading a v1 cursor rescans the visible window up to the normal poll budgets.
This can recover skipped events still visible in that window, and can replay
already delivered events with their original `eventId`. Verify that the host
persists deduplication for those IDs before upgrading existing subscriptions.
Events outside the visible window cannot be recovered by this rescan.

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
