# Gitea MCP plugin

From the repository root run `npm ci` and `npm run build -w plugins/gitea-mcp`.
Configure a stdio connector with command `node` and the absolute path to
`plugins/gitea-mcp/dist/src/server.js`. Use one connector per instance and
account. Grant the connector only to agents allowed to access its repositories.

- Set `GITEA_URL` to the instance root, e.g. `https://forge.example.org/git`,
  without `/api/v1`. HTTP is limited to loopback tests. Redirects are rejected.
- Supply `GITEA_TOKEN` via host credentials for private reads and comments.
  Scope the token to the necessary repositories and permissions.
  `get_pull_request` accepts `{repo,number}`. `add_comment` requires a nonempty
  `body`, host tool authorization, and a `GITEA_TOKEN` with server-side issue
  write permission; missing credentials or server rejections fail explicitly.
  Check the thread before retrying an unknown write outcome; this plugin never
  retries writes and never posts unsolicited comments.

**Migration:** `GITEA_ALLOW_COMMENTS` has been removed and is no longer a
permission control. Before upgrading a connector that relied on
`GITEA_ALLOW_COMMENTS=false` (or omitted it) to block writes, remove
`add_comment` from host tool grants (`granted_tools`) or scope `GITEA_TOKEN` to
read-only permissions. Legacy `GITEA_ALLOW_COMMENTS=true` logs a deprecation
reminder and can be deleted; legacy non-`true` values (such as `false`) fail
closed on `add_comment` with a migration diagnostic instead of silently
widening write access.

On a host supporting connector follow templates:

```sh
holon inbox follow gitea-work --list
holon inbox follow gitea-work pr demo/project#7 --dry-run
holon inbox follow gitea-work pr demo/project#7
```

`follow_list` and `follow_expand` are offline, read-only tools. The latter
returns a v1 plan, not subscriptions. On older hosts subscribe directly to
`gitea.pr.activity` and `gitea.pr.checks_settled` with the same arguments
`{"repo":"demo/project","number":7}`. Both support polling. Holon owns
checkpoints, coalescing and retirement on close/merge. Do not copy cursors
between instances or providers.

Activity is a snapshot plus polling of PR changes, conversation comments
and reviews, not a lossless audit log. Checks reflect observed commit
status contexts on the head SHA, not an expected Actions workflow set.
Changes between polls may not be observable. No webhook or GitHub-specific
shared stream is required.

The first activity poll baselines existing discussion without replaying it.
Issue comments are fetched once per poll (up to 500 comments). Reviews
and commit statuses are bounded to ten pages (requesting 50 items per
page). Preserve `X-Total-Count` through proxies: filtered review pages
can be empty even when later pages contain public reviews.
Overflow fails the poll without advancing the checkpoint. Resume with the
last accepted cursor on the same instance and target; invalid cursors fail
explicitly. To roll back, remove both subscriptions before disabling the
connector. Recreating them starts with a new baseline.
