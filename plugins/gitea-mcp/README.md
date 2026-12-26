# Gitea MCP plugin

From the repository root run `npm ci` and `npm run build -w plugins/gitea-mcp`.
Configure a stdio connector with command `node` and the absolute path to
`plugins/gitea-mcp/dist/src/server.js`. Use one connector per instance and
account. Grant the connector only to agents allowed to access its repositories.

- Set `GITEA_URL` to the instance root, e.g. `https://forge.example.org/git`,
  without `/api/v1`. HTTP is limited to loopback tests. Redirects are rejected.
- Supply `GITEA_TOKEN` via host credentials for private reads. Scope it to the
  necessary repositories and issue read access. `get_pull_request` accepts
  `{repo,number}`. `add_comment` also requires a nonempty `body`, a token with
  issue write access and `GITEA_ALLOW_COMMENTS=true`. Check the thread before
  retrying an unknown write outcome; this plugin never retries writes.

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
