# Decision: one inbox, independent provider plugins

**Accepted for the [Runtime transition](https://github.com/holon-run/agentinbox/issues/354).**
This supersedes the standalone Runtime architecture for new integrations.
The [v1.15.0 tree](https://github.com/holon-run/agentinbox/tree/v1.15.0)
remains the reference for existing installations.

Running two delivery services would give each its own cursor, queue and
acknowledgements. Neither could tell whether the other had already
delivered a message. Instead, Holon owns durable delivery and AgentInbox
ships independent MCP servers. The protocol is the integration boundary:
another compatible host can run the same server without Holon internals.

| Concern | AgentInbox plugin | Holon host |
| --- | --- | --- |
| Source | Connect to the provider, validate provider arguments and manage provider sessions | Start and stop connectors, supply scoped credentials and schedule polls |
| Routing | Advertise events and preserve provider identifiers and payloads | Own subscriptions, match per-agent filters and route entries |
| Progress | Decode the incoming cursor, fetch bounded pages, encode the next cursor deterministically (canonical serialization; byte-identical iff recovery semantics are equivalent) and report gaps | Store opaque checkpoints at the correct scope, batch replayable streams only by full exact-match without parsing cursors, and resume after restart |
| Duplicates | Reconcile upstream representations of the same domain event and emit stable IDs | Ingest replayed events idempotently and track acknowledgements |
| Actions | Expose scoped provider tools and report delivery outcomes | Authorize calls, interpret results and decide follow-up, activation and timers |

For example, the GitHub plugin can recognize a PR opening in both a
repository feed and a pull request listing. Only the host knows which
agents subscribe to it. An agent acknowledging its entry must not advance
another agent's read state or trigger a provider write.

Keep the provider session shareable where the upstream permits it.
Do not share cursors across unrelated accounts or scopes. A poll can
advance a cursor even when it returns no matching events. The host must
durably accept the page before advancing past it and tolerate replay if
interrupted. A tool timeout after submission does not prove a write failed.

### Narrow Real-Time Protocol Callbacks (Telegram Payment Pre-Checkout)

Telegram requires `answerPreCheckoutQuery` within 10 seconds of emitting a
`pre_checkout_query`, which cannot wait on asynchronous Agent turns. As an
explicit, narrow protocol-callback boundary, `telegram-mcp` may answer live
`pre_checkout_query` updates directly when **both** of the following hold:

- The operator explicitly configures a fixed, read-only HTTPS order-source
  endpoint and independent credential for that bot instance.
- The host keeps an active bot-level payment subscription on
  `telegram.bot.updates` (`allowedUpdates` explicitly listing
  `pre_checkout_query`, with no `chatId`/`chatIds`).

This boundary only decides whether Telegram may proceed with collecting a
payment; it does not initiate payments, issue refunds, add an order database or
second inbox, start polling without an active subscription, or represent
payment settlement (`successful_payment` remains the settlement signal, and the
host still owns subscription lifecycle, durable event ingestion, and
fulfillment). Unconfigured instances stay in manual tool mode; configured
instances exclusively own `answerPreCheckoutQuery` and reject manual calls to
avoid duplicate responders.

## Consequences

- Test, pack and version each plugin independently. A published Runtime
  version says nothing about plugin availability.
- No migration of old SQLite rows, delivery handles or wake rules is
  implied. [Switch one source at a time](./runtime-migration.md).
- Keep legacy removal separate from this decision. Verify clean installs,
  discovery, event recovery and supported tools before removing the old
  implementation. Record missing capabilities and live checks in
  [connector acceptance](https://github.com/holon-run/agentinbox/issues/293).
