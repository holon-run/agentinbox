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

Run the full plugin build and test suite before submitting. These checks
exercise only the standalone MCP workspaces; use isolated test state and
never live accounts or production credentials.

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

## Plugin Configuration Design

- **Default to no feature switches.** Do not add environment-variable boolean
  toggles (or equivalent `enabled` fields) to activate a capability that can
  already be inferred from service configuration, upstream protocol
  capabilities, or host-level tool grants.
- **Credential injection is not a feature switch.** Supplying a token or
  complete transport configuration must not cause a plugin to send credentials
  to unrelated endpoints during startup or native operations, nor to perform
  unsolicited writes (such as commenting or sending mail).
- **Use explicit, validated instance policy only when needed.** When a plugin
  truly needs a local safety boundary (such as recipient allowlists, topic
  scopes, or remote tool filtering/read-only mode), express it as an explicit,
  validated setting that fails closed on invalid input—never silently widen
  access.
- **Keep migrations safe.** When retiring a switch whose legacy values could
  restrict behavior, document that old off-values are no longer permission
  controls, guide operators to tighten credentials or host tool grants before
  upgrading, and emit actionable, secret-free migration diagnostics rather than
  silently widening existing restrictions.

## Review Workflow

Review the diff, track follow-up comments and CI through Holon Inbox, and
merge only after blockers are resolved and CI is green.

## Releases

Follow [standalone plugin releases](./docs/plugin-releases.md). A merge
does not authorize publishing. Do not bump the root version or push a
root `v*` tag for a plugin change.
