# agentinbox-github-mcp

Standard MCP server plugin for GitHub events and reply tools.

This is the reference extraction from the AgentInbox daemon's built-in GitHub
connectors (`src/sources/github.ts` + `src/sources/github_ci.ts`) into a
stateless MCP Event + Tool plugin, per the pluginization plan in
[#293](https://github.com/holon-run/agentinbox/issues/293). It is the example
to follow when migrating the Feishu, Email, and Telegram connectors.

## Run from source

Use Node.js `^22.23.4 || ^24.22.1 || >=26.12.1`, as declared in
[`package.json`](package.json). From the repository root:

```sh
npm ci
npm run build --workspace @holon-run/agentinbox-plugin-github
node plugins/github-mcp/dist/src/server.js
```

The workspace version does not imply an npm release. Use the source steps
above until the exact version you want is available on the public registry.
See [standalone plugin releases](../../docs/plugin-releases.md) for registry
checks, pinned launches, prereleases, and rollback.

The server speaks newline-delimited JSON-RPC 2.0 over stdio. It answers the
modern `server/discover` handshake (MCP `2026-07-28`, advertising
`io.modelcontextprotocol/events`) and falls back to the legacy `initialize`
handshake, so any standard MCP client can drive it.

Credentials come only from the environment the host injected:

- `GITHUB_TOKEN` / `GH_TOKEN` — GitHub token (optional for public data)
- `GITHUB_API_URL` — base URL override for GitHub Enterprise
- `GITHUB_REMOTE_MCP_*` — optional policy, timeout, and dedicated-token
  settings for the built-in official GitHub remote MCP proxy
  (`https://api.githubcopilot.com/mcp/`, see
  [Remote MCP proxy](#remote-mcp-proxy))

The plugin never reads `~/.uxc/`, Holon stores, or agent state.

## Event planes

`events/list` advertises four event planes, all delivered via `events/poll`:

| Event | Scope | Notable behavior |
| --- | --- | --- |
| `github.repo.events` | one repository | full 100-item `/events` page with bounded catch-up (#282); `/pulls` compensation for PR-opened events the feed dropped (#221); saturated windows that share no ID with the committed cursor emit a synthetic `possibleGap` diagnostic (#390); review/comment activity is windowed, lifecycle transitions immediate |
| `github.pr.activity` | one pull request | repository feed plus PR-specific comment/review reconciliation; first poll delivers a baseline snapshot (#221); closed/merged events carry `lifecycle.terminal` |
| `github.pr.checks_settled` | one pull request | converged CI outcome (#292): expected workflow set learned from observed run history (or explicit `expectedWorkflowIds` barrier); emits only settled outcomes — first actionable failure, all-terminal completion, hard timeout, or PR merged/closed with `lifecycle.terminal` — and stays silent on intermediate states |
| `github.repo.ci_runs` | one repository | GitHub Actions run states and attempts, including push and scheduled runs with no PR; never terminates on PR closure or run completion |

Polling is resumable: each `events/poll` returns a stable `cursor`, and each
event carries a stable `eventId` so the host can deduplicate and persist
watermarks. Poll results include `nextPollMs` as the cadence hint.

### Cursor replay declaration

Every descriptor in `events/list` carries Holon contract v1 replayable
consumption metadata alongside its other fields:

```json
"_meta": {
  "io.holon.consumption": {
    "schemaVersion": 1,
    "mode": "replayable",
    "recovery": "cursor_replay"
  }
}
```

Holon checks this declaration together with the audited server name, event
names and `poll` delivery before coalescing `events/poll` fetches across
subscriptions with the same collection configuration (see
[holon-run/holon#5554](https://github.com/holon-run/holon/issues/5554)).
Checkpoints, filters, dedup, delivery, ACK and wakes remain per subscription.
The declaration reflects actual plugin behavior:

- Polls are stateless. The opaque cursor carries the whole resume state (seen
  IDs, baselines, pending attribution, settlement markers), so a restarted
  process continues from the host checkpoint, and retrying an older cursor
  while the upstream state is unchanged re-emits the same `eventId`s. The
  snapshot planes (`github.repo.ci_runs`, `github.pr.checks_settled`)
  re-derive from the current upstream snapshot: once the upstream has
  advanced, a retried older cursor re-derives against that snapshot, and
  `maxAgeMs` may drop events that have aged out.
- No plugin-local cursor ledger exists. Subscriptions with different cursors
  never consume each other's data, and each cursor validates its event kind,
  repository and argument digest: every cursor embeds a digest of the
  subscription's scope-defining arguments (repository, PR number, filters;
  `pollIntervalSecs` is excluded as host scheduling tuning) and a cursor used
  with different arguments fails with InvalidParams (`wrong_scope`) instead
  of leaking another subscription's state. Cursors written by the initial
  0.1.0 release carry no digest; used with a different repository they fall
  back to a fresh activation snapshot rather than partial reuse.
- Event IDs derive from stable upstream identities (GitHub event ID, workflow
  run/attempt/status, PR resource ID, converged outcome fingerprint) rather
  than page positions. Synthetic gap and terminal IDs anchor on the current
  feed window, the last checkpointed feed position or upstream PR timestamps
  (falling back to `updated_at`), never the wall clock.
- **Deterministic canonical cursors (`holon-run/holon#5632`)**: The outer
  `cursor` field follows MCP Events while Holon keeps the cursor string
  strictly opaque and batches Replayable Source Streams by full exact-match.
  This plugin therefore encodes every cursor with recursively sorted JSON keys
  and canonical set ordering, deriving baseline timestamps strictly from
  upstream GitHub state (never creation-time `api.now()`):
  - `github.repo.events` derives `pullsBaseline`, `pullsWatermark`, and
    `issuesBaseline` from the newest upstream feed timestamp (and seeds `/pulls`
    deterministically on the first scan when the baseline feed is empty), with
    `seenPrOpened` / `seenIssueOpened` sorted numerically.
  - `github.pr.activity` derives `reconcile.since` from upstream PR timestamps,
    aligns `reconcile.nextScanAt` to deterministic 2-minute epoch buckets so
    staggered peers converge, and sorts `reconcile.keys`.
  - `github.pr.checks_settled` omits `startedAt` while no runs exist, clears
    `observedSuccess` once a green subset has settled, and sorts
    `notifiedFailures` and learned workflow lists.
  - `github.repo.ci_runs` sorts `seen` tuples and `pullRequests` deterministically.
- **Legacy cursor compatibility & rollback**: Cursors keep existing schema
  versions (`v: 2` for `repo.events`, `v: 3` for `pr.activity`, `v: 1` for
  `pr.checks` and `ci_runs`) so rolling back to an older plugin keeps cursors
  readable. Legacy cursors written by `0.1.0` or pre-fix candidates are read
  compatibly: when complete recovery equivalence cannot be proven (for example,
  legacy wall-clock `pullsBaseline`/`issuesBaseline` or `reconcile.since`), the
  plugin preserves the legacy values verbatim—keeping those bindings separate
  under host exact-match without guessed migration—and logs a sanitized
  compatibility diagnostic on stderr. Older plugins without
  `_meta["io.holon.consumption"]` (such as published `0.1.0`) remain
  per-binding fail-closed on the host.

Replay windows and limits: `github.repo.events` scans at most three repository
feed pages (300 items) and keeps up to 600 seen IDs, plus up to three `/pulls`
compensation pages and 200 delivered PR openings per cursor.
`github.pr.activity` shares that feed window, tracks up to 600 pending
unattributed entries, and reconciles PR comments/reviews on the first follow-up
poll, roughly every two minutes, on gap detection and before retiring a closed
PR. `github.pr.checks_settled` reads up to 100 runs for the PR head SHA and 100
repository runs to learn the expected workflow set. `github.repo.ci_runs`
scans the last `lookbackHours` (default 24, max 168) in pages of 100 and fails
when GitHub's 1000-result search cap is reached. New activations snapshot the
visible window rather than replaying history; events that have left GitHub's
visible window cannot be replayed. A poll with `maxEvents` returns `hasMore`
and must be drained with the returned cursor; `maxAgeMs` drops older events.
Upstream rate limits or errors return no new cursor, so retry the previous
one. The plugin's one-second GET cache and rate-limit cooldown are
process-local and never act as subscription checkpoints.

Both feeds scan up to three repository event pages per poll. Cursors track
processed IDs rather than assuming numeric GitHub event IDs are chronological.
A new subscription snapshots the visible window without replaying it.
Upgrading a v1 cursor can replay still-visible events with their original
`eventId`; the host should retain its deduplication ledger.

For new `github.repo.events` subscriptions, `/pulls` compensation records
the initial scan watermark (the later of poll time and newest feed timestamp)
as a fixed baseline. Only PRs with a valid `created_at` after the baseline
second qualify, even if already closed or merged. `updated_at` determines
which PRs to scan, not when they opened. This does not filter the events
feed. Older cursors lack the original baseline and keep their previous
compensation behavior until a fresh baseline is established.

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

`github.repo.events` reports its own saturated-window gap (#390): when a poll
scans the full three pages (300 items, no short page) and the raw visible
window shares no ID with this subscription's committed cursor (a v1
`lastEventId` anchor or v2 `seenEventIds`), it emits one synthetic advisory
event alongside the normal events. It carries `data.eventType:
"RepoEventsGap"`, `data.action: "events_gap"`, `data.reason:
"repository_window_no_overlap"`, `data.possibleGap: true` and
`data.synthetic: true`. Its `eventId` is
`github:<repo>:repo-gap:repository_window_no_overlap:<anchor>`, anchored on
the visible window (falling back to the last checkpointed feed ID, never the
wall clock): retrying the same cursor before the host commits replays the
same ID, and an already-committed cursor does not enqueue it again for the
same window.

The diagnostic reports possibility only. It does not guess how many events
were missed and does not promise they can be replayed, and it never advances
the cursor past undelivered business events. It is not emitted on the first
baseline poll, on an unsaturated scan, or when any committed ID overlaps the
raw window, including an overlap with an event that `eventTypes` filters out.
`eventTypes` filters business events only, so a subscription with:

```json
{"repo": "owner/name", "eventTypes": ["PullRequestEvent"]}
```

still receives the gap diagnostic when the saturated window contains no
committed ID. Recognize it by `data.synthetic === true` and
`data.eventType === "RepoEventsGap"` instead of the normal event payload
shape; like normal events it is delivered through `events/poll` and carries
`_meta["io.holon.inbox"]` hints (`subject: "repo:owner/name"`,
`wakeClass: "immediate"`).

Polls in one plugin process coalesce identical in-flight GitHub GETs and
reuse successful responses for up to one second from the start of the
upstream request (`READ_TTL_MS = 1000`, bounded to `128` entries and `16 MiB`
estimated JSON text retention). Reads are keyed by a SHA-256 digest of
`[baseUrl, token || null]` plus the exact REST path and query string
(repository, endpoint, query parameters, and page). PR detail reads share only
for the same PR. Subscription filters, cursors, `maxEvents` / `maxAgeMs`
limits, and terminal state remain completely independent per poll request; the
plugin shares only equivalent upstream reads, never poll results or
subscription progress.

Key boundaries and exceptions:

- **Equivalent GET matching only**: polls that change any upstream query
  parameter (such as `perPage`, `page`, PR `number`, `since`, `head_sha`,
  single `branch`/`event`, or `lookbackHours`) issue separate upstream GETs.
- **`github.repo.ci_runs` rolling `createdSince`**: `ci_runs` computes
  `created=>=<ISO-second>` at 1-second resolution from the lookback window.
  Polls in the same wall-clock second with identical upstream query parameters
  share one GET; polls that cross a second boundary (even `< 1s` apart) have
  different `created` query strings and intentionally perform separate GETs
  rather than stripping the time parameter.
- **No caching of failures or malformed bodies**: HTTP errors (4xx/5xx),
  transport failures, HTTP 204 on GET, invalid JSON, and unexpected JSON shapes
  are rejected before cache insertion and never turned into cached empty pages.
- **Cache bypasses**: explicit rereads used to hydrate incomplete events
  (`fresh: true`), `tools/call` `get_pull_request`, and all write tools
  (`add_comment`, `reply_to_review_comment`, `update_issue_state`,
  `merge_pull_request`) bypass the read cache and never coalesce.
- **Cache loss is transparent**: dropping the in-memory cache (for example on
  plugin restart) only increases upstream GET counts; each subscription resumes
  from its opaque host cursor within the documented replay windows above.

### Offline poll-sharing verification (#378)

The standalone plugin includes built-process stdio tests against an offline
countable mock GitHub HTTP server (no production credentials, no live GitHub
calls):

```sh
npm run build --workspace plugins/github-mcp
npm test --workspace plugins/github-mcp
npm pack --workspace plugins/github-mcp --dry-run
```

To run only the built-process stdio verification and controlled-clock cache
unit tests:

```sh
npm run build --workspace plugins/github-mcp
node --require ts-node/register --test --test-force-exit \
  plugins/github-mcp/test/github_requests.test.ts \
  plugins/github-mcp/test/poll_sharing_stdio.test.ts
```

Observed sanitized counts from the built `dist/src/server.js` stdio test suite:

| Scenario (cold plugin process, offline mock API) | Independent `events/poll` RPCs | Distinct responses | Upstream GETs | Notes |
| --- | --- | --- | --- | --- |
| `github.repo.events` single-page concurrent (first GET held) | 10 (`conc-1`..`conc-10`) | 10 | 1 | Post-expiry (`> 1s`) poll triggers GET #2 and reads injected event |
| `github.repo.events` single-page staggered (`< 1s` TTL) | 10 (`stag-1`..`stag-10`) | 10 | 1 | Post-expiry (`> 1s`) poll triggers GET #2 and reads injected event |
| `github.repo.ci_runs` same-second concurrent & staggered | 10 + 10 (two cold runs) | 10 + 10 | 1 + 1 | Identical `created=>=<sec>` query inside the same wall-clock second |
| `github.repo.ci_runs` cross-second staggered (`< 900ms` apart) | 2 (`ci-cross-1..2`) | 2 | 2 | `created` rolled by 1 second; distinct upstream queries are not conflated |
| All 4 planes multi-endpoint & multi-page in one process | 16 (4 per plane) | 16 | 8 (1 per unique GET) | `/events` p1 & p2 (2), `/pulls` (1), `/pulls/55` (1), `/actions/runs` head_sha (1), repo runs (1), `ci_runs` p1 & p2 (2) |
| Independent continuation (`E1, E2, E3`) + cold restart | A (`maxEvents: 1`) + B (`maxEvents: 2`) | A→`E1` then `E2,E3`; B→`E1,E2` then `E3` | 1 shared before restart | Pre-commit cursor replay returns `[E1, E2, E3]` with identical `eventId`s |

Real Holon host integration (1 process, 1 connection, multiple independent
polls reusing one poll plugin instance) is tracked separately under
[holon-run/holon#5579](https://github.com/holon-run/holon/issues/5579) (S4-A).

On a GitHub rate limit, the plugin pauses upstream requests for that API base
URL and credential across repositories. It respects `Retry-After` and primary
rate-limit reset headers and waits at least 60 seconds when no usable retry
time is available. `events/poll` returns a JSON-RPC error with
`error.data.kind = "github_rate_limited"`, `status`, `retryAt` (UTC timestamp),
and `retryAfterMs`, with no new cursor. Hosts should retry the previous cursor
at or after that deadline. Cache and cooldown state are process-local: hosts
that spawn a fresh stdio process per poll or run multiple workers must retain
the retry deadline and coordinate shared credential budgets themselves.

### Request tracing

Hosts can pass `AGENTINBOX_MCP_TRACE=<writable-file-path>` in the connector
environment to append one JSON line per JSON-RPC request (`ts`, `pid`,
`method`, and for `events/poll` the event name, opaque cursor and `repo`
scope) to that file. The trace never includes credentials or credential
material, and stdout stays reserved for MCP frames. A failing or missing path
is ignored. This supports connector debugging and coalescing verification
([#376](https://github.com/holon-run/agentinbox/issues/376)):
`node scripts/verify_holon_replay_coalescing.mjs --holon <holon-binary>`
drives a real `holon serve` daemon with this plugin against an offline GitHub
fixture and compares MCP call counts with upstream request counts.

### Repository CI runs

Select `github.repo.ci_runs` in your MCP event host and pass one of these
`arguments` objects (no PR number):

```json
{"repo":"owner/name","branches":["main"],"events":["push"],"conclusions":["failure"]}
```

```json
{"repo":"owner/name","events":["schedule"],"workflows":["Nightly",12345],"conclusions":["failure"]}
```

- Omitted filters match all values. Values within a filter are ORed, and
  different filters are ANDed. `branches` matches exact, case-sensitive head
  branch names (not `refs/heads/…`); `workflows` matches exact, case-sensitive
  display names or positive numeric workflow IDs. `events` matches the
  original GitHub Actions trigger (`push`, `schedule`, etc.).
- `conclusions` matches only completed runs with one of the selected GitHub
  conclusions. For example, `failure` does not also match `cancelled` or
  `timed_out`; list those separately if wanted. Omit the filter to observe
  in-progress and completed states. Empty arrays, unknown arguments, invalid
  array elements, and unsupported trigger or conclusion values return
  `InvalidParams`; `events/list` exposes the accepted argument values.
- `lookbackHours` defaults to 24 (integer, 1–168); the Actions query uses a
  rolling window based on **run creation**, not rerun or completion time.
  `pollIntervalSecs` defaults to 30 (integer, 5–86400). A null cursor seeds a
  baseline without sending historical snapshots. Later polls deliver observed
  changes, one occurrence per `(runId, attempt, status, conclusion)`; metadata
  edits alone do not resend it. GitHub lists snapshots, not a transition
  history, so states that start and end between scans and reruns of runs
  outside the lookback are not recovered.
- Keep the returned cursor across restarts. Buffered events survive delivery
  limits; drain `hasMore` using the returned cursor. `maxAgeMs`, if set, skips
  events older than that age by GitHub's last update time. Changing the
  repository, filters or lookback requires a fresh cursor and baseline.
  If the Actions query reaches GitHub's 1,000-result search limit, the poll
  fails without advancing the cursor. Shorten `lookbackHours` or narrow the
  query to a single branch or trigger (those can be applied on GitHub).
- The payload includes `runId`, `attempt`, `workflowId`, `workflowName`,
  `headSha`, `branch`, `event`, `status`, `conclusion`, `url`, and
  `pullRequests` as reported by Actions. `pullRequests: []` does not suppress
  delivery. The host-injected credential needs access to read Actions runs.

To migrate a repository watch from AgentInbox's legacy `github_repo_ci`
source / `ci_runs` stream, carry over the repository and translate branch,
trigger, workflow and conclusion predicates into the arguments above. For
legacy payload filters, `metadata.headBranch` maps to `branches`, and run
selection by `metadata.name` or `metadata.workflowId` maps to `workflows`;
`metadata.event` and `metadata.conclusion` map to `events` and `conclusions`.
Configure the credential on the MCP host, not via legacy
`uxcAuth` arguments. Start with a new MCP cursor; legacy stream cursors and
its `workflow_run:<id>` / `eventVariant` identities do not transfer. Validate
the MCP watch before retiring the legacy watch to avoid duplicate
notifications. For a PR-specific `withCi` watch that needs a converged
result and auto-retirement, use `github.pr.checks_settled` instead.

## Cross-subscription business keys

The GitHub plugin implements the v1 correlation contract shared by
holon-run/agentinbox#316 and holon-run/holon#5186. `entityKey` and
`operationKey` are optional siblings of `eventId`. The first identifies an
object; the second identifies one operation on that object. The plugin does
not use these fields for delivery, cursor deduplication, wakeups or acks.

An entity key is `v1:<provider>:<instance>:<scope>:<kind>:<id>`. An operation
key appends `:<action>:<revision>` to that exact entity key. Compare the
encoded strings byte-for-byte. Each segment is non-empty: ASCII letters,
digits and `-._~` stay literal, and other UTF-8 bytes use uppercase `%HH`
once. Neither key may exceed 512 encoded bytes. Controls and credentials
are not valid inputs.

GitHub keys use `github`, the lowercase web host (including any non-default
port, encoded as `%3A<port>`), and the immutable numeric repository ID.
The plugin derives the host from the configured API origin, not event
content. It uses `repo.id` from the event feed, or `base.repo.id` from the
PR API for PR and reconciled comment records. It does not derive keys from
the mutable repository slug or the fork's ID.

| GitHub operation (repository ID `42`) | `entityKey` | `operationKey` |
| --- | --- | --- |
| PR `7` first opened, from the feed or `/pulls` compensation | `v1:github:github.com:42:pr:7` | `v1:github:github.com:42:pr:7:opened:1` |
| Review comment `99` created, from the repo feed, PR feed or PR resource | `v1:github:github.com:42:review_comment:99` | `v1:github:github.com:42:review_comment:99:created:1` |
| Review comment `99` edited without a reliable revision | `v1:github:github.com:42:review_comment:99` | absent |

A consumer processing a verified GitHub webhook can build the same
`review_comment:99` keys from the trusted connector instance, `repository.id`,
`comment.id` and `action: created` of a `pull_request_review_comment` event.
A webhook delivery ID or an old source's transport ID alone cannot do this.
Individual completed workflow runs use `workflow_run:<run-id>:completed:<run_attempt>`
after the v1 repository prefix. In contrast, `github.pr.checks_settled` describes
the PR as a whole and carries only its PR entity key, never a run operation key.

If trustworthy instance, repository or object identity is missing, omit both
keys. If only the revision or operation is unknown, emit just the entity key.
For example, a PR baseline is a state observation, not a first-open
operation. The plugin does not guess revision from body text, timestamps,
subscription IDs or delivery IDs.

Holon validates and stores valid keys independently of delivery; invalid or
unsupported keys do not invalidate the delivery. Correlation is not
authorization. Consumers may deduplicate processing atomically within their
own scope and processing action using a trusted `operationKey`, but two
deliveries still need separate acks.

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

### PR checks and conditional workflows

For `github.pr.checks_settled`, explicit `expectedWorkflowIds` are a hard
barrier. Without them, the plugin learns workflow IDs by trigger event.
History can include path-filtered workflows that never start on this PR.
If only historical IDs are missing, the plugin waits for the same nonempty,
all-success run evidence across polls at least 30 seconds apart. A new run,
attempt, or head restarts that wait. A workflow already seen on this head
does not become optional if it disappears from a later listing, even when
its entire trigger event is absent or the expected set is unknown.

The resulting `settled` event reports **observed set only** (`complete: true`,
`expectedSetKnown: false`, `expectedWorkflowIds: null`). It counts only runs
actually observed, not missing IDs. This does not certify required checks or
mergeability. Late runs can still report failures or a new result. When all
expected workflows are present, normal completion needs no grace period.

### Per-subscription PR wake hints

When subscribing to **both** `github.pr.activity` and `github.pr.checks_settled`
for a PR, leave activity unchanged and use these arguments for the checks
subscription:

```json
{ "repo": "holon-run/agentinbox", "number": 326, "terminalWakeClass": "record_only" }
```

Only the CI subscription's merged/closed event becomes record-only. It still
has `lifecycle.terminal: true`, so hosts using `retire_on_terminal` can retire
both subscriptions independently. First failure and settled CI notifications
are unchanged. For a CI-only subscription, omit `terminalWakeClass` to keep
the default `immediate` terminal notification.

For activity, a subscriber that knows the IDs of comments it posted can supply
them before polling:

```json
{ "repo": "holon-run/agentinbox", "number": 326, "ownIssueCommentIds": [123], "ownReviewCommentIds": [456] }
```

Use the new `commentId` from a successful `add_comment` or
`reply_to_review_comment` result, respectively (for a reply, use the new reply
ID, not the parent ID). The subscriber supplies these IDs in its activity poll
arguments; there is no automatic coordination with the outbound tools.
Matching creation events from either the feed or reconciliation retain their
records, grouping, and deduplication but carry `wakeClass: "record_only"`.
Edits, unlisted IDs, and comments without a known ID keep their normal hints,
even when the GitHub login is shared. The consumer controls wake scheduling
and any aggregation window.

## Tool plane

`follow_list` and `follow_expand` are read-only, offline MCP tools.
`follow_expand` takes `{"template":"pr","target":"owner/repo#42"}` and
returns a v1 structured plan with `github.pr.activity` (60s quiet, 180s
maximum hold) and `github.pr.checks_settled`. Both use coalesced polling and
retire on terminal events. The host, not the plugin, manages subscriptions.

```sh
holon inbox follow github-work --list
holon inbox follow github-work pr owner/repo#42 --dry-run
holon inbox follow github-work pr owner/repo#42
```

Older hosts can keep using `holon inbox follow-pr owner/repo#42 --connector github-work`.
No event names, cursor formats or existing subscriptions change.

`tools/list` / `tools/call` expose the on-demand context queries and outbound
reply actions ported from the daemon's delivery operations:

- `get_pull_request` — fetch one PR with head/base refs, merge state, and labels
- `add_comment` — comment on an issue or PR conversation
- `reply_to_review_comment` — reply in a PR review comment thread
- `update_issue_state` — close or reopen an issue or PR
- `merge_pull_request` — merge a PR

### Remote MCP proxy

The plugin includes a built-in, on-demand Streamable HTTP proxy for GitHub's
official remote MCP server (`https://api.githubcopilot.com/mcp/`), so an agent
that receives PR events can inspect diffs, changed files, or review threads
through the same connector without binding a second MCP server or setting an
extra enable switch. The generic proxy transport/policy layer
(`src/remote_mcp_proxy.ts`) is separated from GitHub-specific endpoint, header,
and credential rules (`src/remote_mcp.ts`).

Remote discovery and forwarding happen **only on demand** (`tools/list` and
non-native `tools/call`). Starting the server, answering `server/discover`,
`initialize`, `events/list`, `events/poll`, or calling native tools makes
**zero** connections to `api.githubcopilot.com` and never sends tokens there.
When credentials are missing or inapplicable, or when the remote endpoint fails,
the plugin explains why while keeping all native tools and events available.

#### Minimal configuration (`pull_request_read` only)

To allow only `pull_request_read` (read-only PR diff/files/review-thread
inspection) alongside native events and tools:

```sh
GITHUB_TOKEN=<github-fine-grained-pat>
GITHUB_REMOTE_MCP_TOOLS=pull_request_read
```

`GITHUB_REMOTE_MCP_READONLY` defaults to `true` (you may also set
`GITHUB_REMOTE_MCP_READONLY=true` explicitly). If `GITHUB_TOKEN` is an
incompatible token type or belongs to a GitHub Enterprise Server, supply a
dedicated fine-grained PAT in `GITHUB_REMOTE_MCP_TOKEN` instead.

Example `tools/call` after receiving a PR event:

```json
{
  "name": "pull_request_read",
  "arguments": {
    "method": "get_diff",
    "owner": "holon-run",
    "repo": "agentinbox",
    "pullNumber": 401
  }
}
```

#### Configuration reference

The official endpoint `https://api.githubcopilot.com/mcp/` is built in and
cannot be overridden.

| Environment variable | Default | Description |
| --- | --- | --- |
| `GITHUB_REMOTE_MCP_TOKEN` | *(unset)* | Dedicated bearer token for `api.githubcopilot.com/mcp/` (recommended: fine-grained PAT `github_pat_*`). Overrides `GITHUB_TOKEN`/`GH_TOKEN` for remote MCP calls only. |
| `GITHUB_REMOTE_MCP_TOOLSETS` | *(unset)* | Comma-separated remote toolsets (e.g. `pull_requests,repos`), forwarded via `X-MCP-Toolsets`. |
| `GITHUB_REMOTE_MCP_TOOLS` | *(unset)* | Comma-separated remote tool names (e.g. `pull_request_read`), forwarded via `X-MCP-Tools` and enforced as a strict local allowlist when `GITHUB_REMOTE_MCP_TOOLSETS` is unset. |
| `GITHUB_REMOTE_MCP_EXCLUDE_TOOLS` | *(unset)* | Comma-separated remote tool names excluded both upstream (`X-MCP-Exclude-Tools`) and locally (always takes precedence). |
| `GITHUB_REMOTE_MCP_READONLY` | `true` | Restricts proxied remote tools to read-only (`X-MCP-Readonly: true` upstream + fail-closed local check). Set to `false` explicitly to permit remote write tools. |
| `GITHUB_REMOTE_MCP_DISCOVERY_TIMEOUT_MS` | `5000` | Timeout in ms for remote `initialize` and paginated `tools/list` discovery (clamped to `500`–`60000`). |
| `GITHUB_REMOTE_MCP_CALL_TIMEOUT_MS` | `15000` | Timeout in ms for remote `tools/call` forwarding (clamped to `500`–`120000`). |

#### Migration from `GITHUB_REMOTE_MCP_ENABLED` and `GITHUB_REMOTE_MCP_URL`

- **`GITHUB_REMOTE_MCP_ENABLED` removed:** it is no longer a feature switch or
  permission control. Before upgrading a connector that relied on
  `GITHUB_REMOTE_MCP_ENABLED=false` (or omitting it) to block remote tools,
  restrict host tool grants (`granted_tools`) or scope credentials. Legacy
  `GITHUB_REMOTE_MCP_ENABLED=true` logs a deprecation reminder and can be
  deleted; legacy non-truthy values (such as `false`, `0`, `no`, `off`) fail
  closed on remote MCP with an actionable migration diagnostic and zero
  upstream requests instead of silently widening access.
- **`GITHUB_REMOTE_MCP_URL` removed:** `https://api.githubcopilot.com/mcp/` is
  built in. If an older configuration used URL subpaths to limit scope—for
  example `https://api.githubcopilot.com/mcp/x/pull_requests/readonly` or
  `https://api.githubcopilot.com/mcp/readonly`—translate those limits into
  explicit filter variables before removing `GITHUB_REMOTE_MCP_URL`:
  - `/x/<toolset>` -> `GITHUB_REMOTE_MCP_TOOLSETS=<toolset>` (or exact tool
    names via `GITHUB_REMOTE_MCP_TOOLS`)
  - `/readonly` -> `GITHUB_REMOTE_MCP_READONLY=true` (already the default)
  Legacy `GITHUB_REMOTE_MCP_URL` set to a subpath or any non-default URL fails
  closed with zero upstream requests and an actionable migration diagnostic.
  Exact `https://api.githubcopilot.com/mcp/` logs a deprecation reminder and
  can be deleted.

#### Credential compatibility and sending boundary

GitHub's official remote MCP server requires authentication for every request
and is hosted for GitHub.com / GitHub Enterprise Cloud (not self-hosted GHES).
The plugin enforces these credential boundaries:

| Existing credential | Reused for remote MCP? | Behavior & guidance |
| --- | --- | --- |
| `GITHUB_REMOTE_MCP_TOKEN` (dedicated PAT) | Always (dedicated) | Preferred when isolating scopes or when `GITHUB_TOKEN` is incompatible/GHES-scoped. |
| Fine-grained PAT (`github_pat_*`) in `GITHUB_TOKEN`/`GH_TOKEN` | Yes (on `api.github.com`) | Recommended token type; subject to repository permissions and org PAT/SSO policies. |
| Classic PAT (`ghp_*`) in `GITHUB_TOKEN`/`GH_TOKEN` | Yes (on `api.github.com`) | Supported subject to scopes and org PAT/SSO policies; prefer fine-grained PATs. |
| OAuth / GitHub App user token (`gho_*`, `ghu_*`) in `GITHUB_TOKEN`/`GH_TOKEN` | Attempted (on `api.github.com`) | Availability depends on org OAuth/GitHub App and Copilot policies; on `401`/`403`, configure a dedicated PAT in `GITHUB_REMOTE_MCP_TOKEN`. |
| GitHub App installation / Actions token (`ghs_*`) in `GITHUB_TOKEN`/`GH_TOKEN` | **No** (blocked implicitly) | Not implicitly sent to `api.githubcopilot.com/mcp/`; returns a sanitized configuration error instructing you to configure `GITHUB_REMOTE_MCP_TOKEN`. |
| Custom `GITHUB_API_URL` (GHES) + `GITHUB_TOKEN`/`GH_TOKEN` | **No** (cross-domain blocked) | Enterprise tokens are never sent to `api.githubcopilot.com`; set `GITHUB_REMOTE_MCP_TOKEN` explicitly if targeting GitHub.com remote MCP. |
| No token | **No** | Remote MCP rejects anonymous access; returns a configuration error without making upstream requests. Native public-repo events remain unaffected. |

Additional credential safeguards:

- **Built-in official endpoint only**: credentials are only sent to
  `https://api.githubcopilot.com/mcp/` (HTTPS only, `redirect: "error"`).
- **No token leakage**: bearer tokens are redacted from stderr diagnostics,
  error responses, and upstream tool payloads, and are never written to
  `AGENTINBOX_MCP_TRACE`.

#### Permission boundaries and native tool preservation

- **Native tools win on name collision**: native tools (`follow_list`,
  `follow_expand`, `get_pull_request`, `add_comment`,
  `reply_to_review_comment`, `update_issue_state`, `merge_pull_request`) keep
  their exact names, schemas, and local/REST behavior.
  If the remote MCP server advertises a colliding name (for example,
  `merge_pull_request`), the remote entry is skipped and `tools/call` always
  routes to the native tool.
- **Local enforcement on both listing and direct calls**: in addition to
  sending `X-MCP-Toolsets`, `X-MCP-Tools`, `X-MCP-Exclude-Tools`, and
  `X-MCP-Readonly` upstream, the plugin enforces policy locally during both
  `tools/list` and direct `tools/call`:
  - When `GITHUB_REMOTE_MCP_TOOLS` is set without `GITHUB_REMOTE_MCP_TOOLSETS`,
    only those exact tool names are admitted; unauthorized direct calls fail
    with JSON-RPC `-32602` (`policy_denied`) and **zero** upstream requests.
  - When `GITHUB_REMOTE_MCP_READONLY` is `true` (default), local policy fails
    closed: only remote tools explicitly annotated with
    `annotations.readOnlyHint === true` and `annotations.destructiveHint !== true`
    are listed or callable, even if an upstream server ignores `X-MCP-Readonly`.
  - `GITHUB_REMOTE_MCP_EXCLUDE_TOOLS` always blocks listed remote tools locally
    and upstream.
  - When `GITHUB_REMOTE_MCP_TOOLSETS` is configured, upstream filters by
    `X-MCP-Toolsets` and local policy further enforces `readOnly`,
    `excludeTools`, native collision rules, `_meta.toolset` (when annotated),
    and discovered-catalog membership on `tools/call`.
- **Scope of `GITHUB_REMOTE_MCP_READONLY` vs native write tools**:
  `GITHUB_REMOTE_MCP_READONLY` applies **only to proxied remote MCP tools**.
  It does **not** disable the plugin's native write tools (`add_comment`,
  `reply_to_review_comment`, `update_issue_state`, `merge_pull_request`).
  Control native tool access through the host's per-agent tool grants (for
  example, Holon connector `granted_tools`).
- **Fault isolation and non-replay**: discovery and call requests are bounded
  by timeouts. Upstream outages, timeouts, auth failures, or invalid remote
  configuration never block `events/poll` or native tools (`tools/list`
  degrades to the native tools and logs a sanitized stderr diagnostic).
  Non-read-only remote calls are **never** automatically replayed after a
  timeout, transport error, HTTP error, or session expiry; they return
  `isError: true` with `structuredContent.outcome = "unknown"` and
  `retried = false` so callers verify state before retrying.

#### Verification (mock upstream vs live integration)

**Offline mock verification (automated in CI and local tests):**

```sh
npm run build --workspace plugins/github-mcp
npm test --workspace plugins/github-mcp
cd plugins/github-mcp && node --require ts-node/register --test --test-force-exit test/remote_mcp_proxy.test.ts
```

Offline mock tests cover:

- on-demand behavior (startup, `events/poll`, and native `tools/call` make zero
  remote MCP requests and never send tokens to `api.githubcopilot.com`)
- legacy `GITHUB_REMOTE_MCP_ENABLED=false` and `GITHUB_REMOTE_MCP_URL`
  subpath/untrusted refusal with actionable migration diagnostics and zero hits
- credential resolution boundaries (PAT reuse, GHES isolation, implicit `ghs_*`
  blocking, dedicated `GITHUB_REMOTE_MCP_TOKEN`, secret redaction on 401/403
  and tool output)
- multi-page `tools/list` pagination, cursor cycle detection, `MCP-Session-Id`
  reuse, and Streamable HTTP JSON + SSE responses
- native tool collision protection (`get_pull_request`, `merge_pull_request`)
  and reusable prefix name mapping
- minimal `pull_request_read` configuration (reading PR diff, locally rejecting
  unauthorized write calls, preserving native write tools and local
  `events/poll` during upstream outages)
- discovery/call timeouts and zero automatic replay for uncertain writes

**Live integration against `https://api.githubcopilot.com/mcp/` (not run in
automated tests):**

Automated verification in this repository does **not** call
`https://api.githubcopilot.com/mcp/` or use live credentials. To run an
authorized manual read-only check with your own least-privilege fine-grained
PAT (read-only Pull Requests permission on one test repository):

```sh
GITHUB_REMOTE_MCP_TOOLS=pull_request_read \
GITHUB_REMOTE_MCP_READONLY=true \
GITHUB_REMOTE_MCP_TOKEN=<fine-grained-pat> \
node plugins/github-mcp/dist/src/server.js <<'EOF'
{"jsonrpc":"2.0","id":1,"method":"tools/list"}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"pull_request_read","arguments":{"method":"get_diff","owner":"<owner>","repo":"<repo>","pullNumber":1}}}
EOF
```

Expect `tools/list` to return the native tools plus `pull_request_read`,
and request `2` to return the PR diff text. If GitHub rejects an existing
`GITHUB_TOKEN`/`GH_TOKEN` (`401`/`403`), check organization PAT/MCP policies or
supply a dedicated fine-grained PAT via `GITHUB_REMOTE_MCP_TOKEN`.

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
