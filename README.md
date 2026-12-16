# AgentInbox

> **v1.15.0 is the final standalone Runtime release.** The instructions below
> describe that legacy service. For new Holon setups, use Holon Inbox and
> the independently released AgentInbox MCP plugins instead. See the
> [transition tracker](https://github.com/holon-run/agentinbox/issues/354).

`AgentInbox` is the local event inbox and activation service for agents.

It connects external and local event sources, stores them as durable streams,
routes them by subscription, and lets agents read, watch, acknowledge, and
reply through one boundary.

`AgentInbox` is not an agent runtime. It sits between outside systems and local
agent runtimes.

In practice, that means `AgentInbox` can:

- share one GitHub or Feishu source across multiple local agents
- materialize those events into durable inboxes
- activate terminal-backed sessions in `tmux` or `iTerm2`, or Holon agents
  through runtime-provided webhook triggers, without embedding connector logic
  in the agent runtime

## Event Flow

At a high level, `AgentInbox` sits between external events and the current
agent session:

![AgentInbox Event Flow](./docs/site/assets/agentinbox-event-flow-v1.png)

## Review Workflow

One concrete workflow is reviewer / developer collaboration around a PR:

```mermaid
sequenceDiagram
    participant D as Developer Agent
    participant G as GitHub / CI
    participant A as AgentInbox
    participant R as Reviewer Agent

    D->>G: Open PR / Push fix
    G->>A: PR opened / CI started
    A->>R: Wake reviewer

    R->>G: Leave review comment
    G->>A: Review comment created
    A->>D: Wake developer

    D->>G: Push fix
    G->>A: CI completed
    A->>D: Wake developer
    A->>R: Wake reviewer

    R->>G: Approve / Merge
```

`AgentInbox` is what lets both agents stay in the loop without polling GitHub
manually or relying on the agent runtime to expose its own notification API.

## Status

`AgentInbox` is on the stable v1 release line.

- the local control plane, daemon model, inbox model, and activation targets
  are implemented
- GitHub repo, GitHub repo CI, Feishu bot, and local event ingress source
  adapters are implemented
- filtering and source breadth are still evolving
- first-run onboarding is currently skill-first rather than wizard-first

## v1 Upgrade Notes

`v1.0.0-beta.0` was the first release on the final v1 storage and API boundary,
and `1.0.0` keeps that same boundary.

- pre-v1 local databases are archived and replaced with a fresh v1 database
- old local state is not imported into the new v1 database
- canonical public surfaces are now host + stream registration, entry/thread
  inbox reads, and handle-scoped delivery operations
- pre-v1 compatibility shims such as legacy source-kind registration aliases,
  raw inbox-item read paths, and deprecated remote-module aliases are no longer
  part of the supported surface

If you are upgrading from any pre-v1 build, expect `AgentInbox` to archive the
existing local database under `~/.agentinbox/` and start with a fresh v1
database.

## Install

Requires:

- Node.js 22.23.4+ (22.x), 24.22.1+ (24.x), or 26.12.1 or newer.
  Node.js 24 LTS is recommended; `.nvmrc` pins the tested version.
  Older versions are not supported because they lack the
  [October 2026 security fixes](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases).
- `uxc` 0.15.3 or newer if you want to use GitHub or Feishu adapters:
  https://github.com/holon-run/uxc

Install globally:

```bash
npm install -g @holon-run/agentinbox
```

Upgrading the npm package does not upgrade Node.js. Upgrade the runtime first,
then restart any running AgentInbox daemon so it uses the patched executable.

Or run directly:

```bash
npx @holon-run/agentinbox --help
```

If you are developing from source:

```bash
npm install
npm run build
node dist/src/cli.js --help
```

## Recommended Onboarding

If you are using Codex, Claude Code, or Holon, start with the bundled AgentInbox skill:

- repo copy: [`skills/agentinbox/SKILL.md`](./skills/agentinbox/SKILL.md)
- docs site copy: `https://agentinbox.holon.run/skills/agentinbox/SKILL`

If you use the community `skills` installer, you can install the bundled skill
directly:

```bash
npx skills add holon-run/agentinbox --skill agentinbox -a codex -a claude-code -a holon
```

That skill is the recommended onboarding path. It can guide the agent through:

- checking or installing `agentinbox`
- checking or installing `uxc`
- importing GitHub auth from the local `gh` CLI via `uxc auth credential import github --from gh`
- registering the current runtime/session as an agent, including Holon webhook
  activation when running in Holon
- adding GitHub sources and standing subscriptions using the docs-site examples

## Quick Start

Start the local daemon:

```bash
agentinbox daemon start
```

Register the current runtime/session:

```bash
agentinbox agent register
agentinbox agent register --agent-id agent-alpha
agentinbox agent register --agent-id agent-alpha --webhook-url <external-trigger-url>
agentinbox agent register --notify-lease-ms 600000 --min-unacked-items 5
agentinbox agent current
```

Terminal-backed runtimes attach a terminal activation target. In Holon, the
no-arg form uses `HOLON_AGENT_ID` and `HOLON_EXTERNAL_TRIGGER_URL` when present;
otherwise pass `--webhook-url` explicitly.

`notifyLeaseMs` and `minUnackedItems` are target-facing notification policy:
they control how often a target may be reminded and how many unacked items must
accumulate before AgentInbox notifies it. Service-wide activation batching
(`windowMs`, `maxItems`) and terminal gating heuristics remain daemon-level
policy, not per-agent knobs.

Create a local source and publish an event:

```bash
agentinbox host add local_event local-demo
agentinbox source add <host_id> events local-demo
agentinbox subscription add <source_id>
agentinbox subscription add <source_id> --agent-id <agent_id>
agentinbox source schema <source_id>
agentinbox subscription add <source_id> --shortcut pr --shortcut-args-json '{"number":373}'
agentinbox subscription add <source_id> --tracked-resource-ref pr:373 --cleanup-policy-json '{"mode":"manual"}'
agentinbox subscription add <source_id> --filter-file ./filter.json
cat filter.json | agentinbox subscription add <source_id> --filter-stdin
agentinbox source event <source_id> --native-id demo-1 --event local.demo
agentinbox inbox read
agentinbox inbox read --agent-id <agent_id>
agentinbox inbox read <entry_id> --agent-id <agent_id>
agentinbox inbox attachment inspect <attachment_ref> --agent-id <agent_id>
agentinbox inbox attachment get <attachment_ref> --agent-id <agent_id> --output ./attachment.bin
agentinbox inbox attachment delete <attachment_ref> --agent-id <agent_id>
agentinbox inbox ack --agent-id <agent_id> --through <last_entry_id>
```

For an email entry, the positional form reads its normalized body using the
`entryId` as the only message selector. It uses local content first and may ask
UXC to retrieve missing content unless `--no-fetch` is set. The default page is
32 KiB; use `--max-bytes <n>` to change the page budget and repeat the command
with `--cursor <nextCursor>` when `body.hasMore` is true. Body reads do not ack
the inbox entry, mark the provider message as read, download attachments, or
expose the internal UXC message reference. Public attachment metadata uses an
opaque `attachmentRef`; provider handles and credentials remain internal.
Email sources default to `attachmentPolicy.mode=metadata`. Set the source
policy to `store_reference` to allow explicit, bounded `attachment get`
requests. AgentInbox stores the bytes under its managed data directory, while
the CLI writes the returned binary response to `--output` without overwriting
an existing file. Explicit `attachment delete` permanently tombstones that
attachment reference for its owning agent and reclaims the managed object once
no live attachment references remain. Retention and the global managed-byte
limit are also enforced during inbox garbage collection; quarantined content
remains unreadable and is subject to the same lifecycle rules.

The HTTP `POST /subscriptions` endpoint always returns
`{ "subscriptions": [...] }`, even when only one subscription is created. That
keeps shortcut expansion consistent for external callers.

When acking a reviewed batch, prefer `--through <last_entry_id>` over `--all`.
That preserves the boundary of the items you actually inspected. Use
`ack --all` only when you have intentionally verified that every current
unacked item should be cleared.

Send a direct text message into an agent inbox:

```bash
agentinbox inbox send --agent-id <agent_id> --message "Please review PR #87"
agentinbox inbox send --agent-id <agent_id> --message "CI failed on main" --sender operator
```

Schedule reminder messages with timers:

```bash
agentinbox timer add --agent-id <agent_id> --at <RFC3339_TIMESTAMP> --message "Check the morning build"
agentinbox timer add --agent-id <agent_id> --every 24h --message "Review today's open PRs"
agentinbox timer add --agent-id <agent_id> --cron "0 8 * * *" --timezone Asia/Shanghai --message "Daily triage"
agentinbox timer list
agentinbox timer list --agent-id <agent_id>
agentinbox timer pause <schedule_id>
agentinbox timer resume <schedule_id>
agentinbox timer remove <schedule_id>
```

Update an existing source in place:

```bash
agentinbox source update <source_id> --config-json '{"channel":"infra"}'
agentinbox source update <source_id> --clear-config-ref
```

Pause and resume a managed remote source:

```bash
agentinbox source pause <remote_source_id>
agentinbox source resume <remote_source_id>
```

Remove a task-specific subscription without deleting the whole agent:

```bash
agentinbox subscription remove <subscription_id>
```

For implementation-backed sources, inspect resolved subscription capabilities
before adding task-scoped subscriptions:

```bash
agentinbox source schema <source_id>
```

If the source advertises subscription shortcuts, prefer them over manually
repeating the equivalent filter, tracked resource ref, and cleanup policy.

## Docs

Public docs live in the mdorigin site under [`docs/site`](./docs/site).

- docs site: `https://agentinbox.holon.run`
- docs home: [`docs/site/README.md`](./docs/site/README.md)
- onboarding with the agent skill: [`docs/site/guides/onboarding-with-agent-skill.md`](./docs/site/guides/onboarding-with-agent-skill.md)
- getting started: [`docs/site/guides/getting-started.md`](./docs/site/guides/getting-started.md)
- review workflows: [`docs/site/guides/review-workflows.md`](./docs/site/guides/review-workflows.md)
- skill docs: [`skills/README.md`](./skills/README.md)
- CLI reference: [`docs/site/reference/cli.md`](./docs/site/reference/cli.md)
- source types: [`docs/site/reference/source-types.md`](./docs/site/reference/source-types.md)
- standalone MCP plugin installation and releases: [`docs/plugin-releases.md`](./docs/plugin-releases.md)
- architecture: [`docs/site/concepts/architecture.md`](./docs/site/concepts/architecture.md)
- event bus design: [`docs/site/concepts/eventbus-backend.md`](./docs/site/concepts/eventbus-backend.md)
- event filtering RFC: [`docs/site/rfcs/event-filtering.md`](./docs/site/rfcs/event-filtering.md)

Preview the docs site locally:

```bash
npm run docs:dev
```

Build the Cloudflare deploy bundle:

```bash
npm run docs:index
npm run docs:build
```

## Development

Run tests:

```bash
npm test
```

Build the CLI:

```bash
npm run build
```

Build docs directory indexes:

```bash
npm run docs:index
```

Generate new SQLite migrations after schema changes:

```bash
npm run db:migrations:generate
```

`AgentInbox` now initializes SQLite state from a single v1 baseline migration in
`drizzle/migrations`. If startup detects a pre-v1 local database, it archives
that database next to the DB path (for example,
`~/.agentinbox/agentinbox.sqlite.pre-v1.<timestamp>.bak`) and starts with a
fresh v1 database; pre-v1 local data is not imported.

## Database Backups

Startup backups are event-driven, not unconditional:

- before pending schema migrations run, a full backup is written to
  `<db>.pre-migrate-v<N>.bak` (bounded by `AGENTINBOX_MIGRATION_BACKUP_KEEP`,
  default 5; `0` keeps all)
- `agentinbox backup [--home DIR] [--state PATH]` writes a manual snapshot to
  `<db>.bak` on demand, for scheduled or pre-upgrade snapshots
- `agentinbox backup prune [--keep N] [--apply]` lists (dry run by default)
  reclaimable backup artifacts — pre-migration snapshots beyond the keep
  policy, corrupt/malformed database quarantines, and orphaned backup
  temporaries — and deletes them with `--apply`. `--keep` must be a plain
  non-negative integer and its quota counts only snapshots that pass a
  read-only header check, so the newest usable snapshot is always retained
  and an invalid snapshot never displaces a usable backup; the live
  database, the manual `<db>.bak` snapshot, and WAL sidecars are never
  touched
- `agentinbox doctor [--home DIR] [--state PATH]` runs a read-only integrity
  check against the local database file on its own connection, so a large
  database never occupies the running daemon's event loop
- regular opens verify the database with `PRAGMA quick_check` and escalate to
  a full `integrity_check` only when the quick pass fails; recovery considers
  manual and pre-migration backups, most recent first
- the control plane reports the result and timestamp of the last completed
  scan instead of rescanning inside a request handler

Setting `AGENTINBOX_STARTUP_BACKUP=1` restores the legacy behavior of backing
up (and fully checking) the database on every open.

## License

Apache-2.0
