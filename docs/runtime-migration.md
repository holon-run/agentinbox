# Move a source from Runtime v1 to Holon Inbox

This is a manual cutover, not an in-place database upgrade. Keep the
[v1.15.0 instructions](https://github.com/holon-run/agentinbox/blob/v1.15.0/README.md)
for historical reference. A new installation can go straight to the
[plugin directory](../README.md#choose-a-plugin).

## Before switching

1. Assign an operator and a rollback window. Inventory each account,
   resource, receiving agent, filter, wake rule, reply destination,
   scheduled job and credential **reference**. Include shared users of
   the same feed. Never put secrets or message bodies in a migration log.
2. Record pending entries, unconfirmed sends and the last known upstream
   IDs and timestamps. Secure a consistent backup of configuration,
   database and required attachment files; verify that it can be restored
   in isolation. Do not copy a live SQLite main file without its WAL.
3. Pin a [plugin build](./plugin-releases.md). Use a separate test account
   to check discovery, least-privilege access, filters and reply routing.
   Prepare the Holon subscription without starting production polling.
   If any required behavior is missing, leave the source unswitched.

## Choose the event and recovery strategy

| Source | Event in Holon | Check before cutover |
| --- | --- | --- |
| [GitHub](../plugins/github-mcp/README.md) | `github.repo.events` or `github.pr.activity` | PR activity can include an initial snapshot. Compare upstream IDs; a bounded catch-up is not an unlimited archive. |
| [GitHub Actions](../plugins/github-mcp/README.md) | `github.repo.ci_runs` or `github.pr.checks_settled` | Use repository runs for push/scheduled workflows, settled checks for a specific PR. |
| [Feishu / Lark](../plugins/feishu-mcp/README.md) | `feishu.mentions` or `feishu.chat.messages` | Keep the process alive for the WebSocket. Reconcile missed messages from history separately; a history page token is not an event cursor. |
| [Email](../plugins/email-mcp/README.md) | `email.message.received` | Confirm provider, mailbox, first-poll baseline and attachment policy. Receiving mail does not authorize sending. |
| [Telegram](../plugins/telegram-mcp/README.md) | `telegram.bot.updates` | Coordinate all consumers of the bot. Never run competing pollers or a webhook alongside polling. The queue is not chat history. |
| [ntfy](../plugins/ntfy-mcp/README.md) | `ntfy.message.received` | Select the same instance and topic, choose an initial replay limit and investigate any gap advisory. |

Recreate timers and wake rules in Holon, not as provider subscriptions.
There is no automatic conversion of local events, custom remote sources,
v1 webhooks, HTTP clients, delivery handles or historical inbox entries.
Map each dependency to a tested host feature or adapter first. Keep
history readable from the backup rather than importing it as new traffic.

## Switch and verify one source

1. Stop the old subscription and associated forwarding/retry jobs for
   this source. Confirm no poll or send is in flight. Record the final
   boundary and reconcile pending work. Do not stop unrelated agents.
2. Enable the prepared Holon connector and subscriptions. Start with the
   plugin's documented initial poll, **not** a v1 cursor. Do not assume
   cross-system deduplication. Reconcile both sides of the cutover window
   against provider history and flag any unobservable interval.
3. With authorization, generate one matching and one nonmatching test
   event. Verify the intended agent gets one entry and the expected wake,
   unrelated agents get none, and acknowledging that entry affects only
   that recipient. Restart the test connector, verify checkpoint recovery
   without duplicate delivery and confirm that a new event still arrives.
4. For outbound workflows, confirm a controlled reply at the destination,
   including thread and attachment integrity where applicable. If the
   outcome is uncertain, check the destination before retrying.
5. Record versions, scope, timestamps, redacted IDs, replay/gap findings
   and operator sign-off. Repeat only after the current source passes.

## Stop or roll back

On missing events, wrong recipients, duplicate writes or failed recovery,
pause the new subscription and writes first. Save its checkpoint and
reconcile any actions already taken upstream; restoring a backup cannot
undo them or recover consumed bot updates. With operator approval, resume
only the former path using its own saved state if still supported.
Otherwise keep delivery paused and escalate for manual reconciliation.
Never restart a retired installation implicitly. Keep backups and old
credentials under the owner's retention policy; deletion and revocation
are separate decisions.
