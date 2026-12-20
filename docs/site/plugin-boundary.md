# Plugin boundary

AgentInbox plugins are provider adapters, not an inbox runtime. They connect
to external systems, preserve provider event semantics, encode cursors and
expose provider-specific tools over MCP stdio.

Holon owns connector lifecycle, subscriptions, per-agent filtering, durable
checkpoints, idempotent inbox ingestion, acknowledgements, activation and
timers. A plugin must not add a daemon, database, workflow engine, prompt
policy or cross-provider message model.

See the repository [boundary decision](../plugin-boundary.md) for the full
ownership table and compatibility rationale.
