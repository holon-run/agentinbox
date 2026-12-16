# Contributing

## Development

Use Node.js `^22.23.4 || ^24.22.1 || >=26.12.1`. From the repository
root, install the locked dependencies and check the affected plugin
(GitHub here):

```bash
npm ci
npm run build --workspace plugins/github-mcp
npm test --workspace plugins/github-mcp
npm pack --workspace plugins/github-mcp --dry-run
```

Run the full build and test suite before submitting. During the transition
these also exercise the legacy Runtime; use an isolated checkout and test
state, never a live inbox or production credentials.

```bash
npm run build
npm test
```

Build the docs site indexes and bundle:

```bash
npm run docs:index
npm run docs:build
```

## Pull Requests

- keep changes scoped to one issue or behavior change
- add or update tests for behavioral changes
- update the plugin README for changed event, tool or credential requirements
- describe first-poll behavior, replay, cursor compatibility and rollback for event changes
- use deterministic fixtures; distinguish offline checks from authorized live acceptance
- follow the [plugin boundary](./docs/plugin-boundary.md); do not add a second inbox

## Review Workflow

Review the diff, track follow-up comments and CI through Holon Inbox, and
merge only after blockers are resolved and CI is green.

## Releases

Follow [standalone plugin releases](./docs/plugin-releases.md). A merge
does not authorize publishing. Do not bump the root version or push a
root `v*` tag for a plugin change.
