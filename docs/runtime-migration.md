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
| [Feed](../plugins/feed-mcp/README.md) | `feed.item.published` | Keep the same alias and URL, choose the initial window on purpose, and treat `possibleGap` advisories as a prompt to check the source. |

Recreate timers and wake rules in Holon, not as provider subscriptions.
There is no automatic conversion of local events, custom remote sources,
v1 webhooks, HTTP clients, delivery handles or historical inbox entries.
Map each dependency to a tested host feature or adapter first. Keep
history readable from the backup rather than importing it as new traffic.

## Check for v1 features that need a different design

This comparison uses Runtime `v1.15.0`, the plugins in this tree and Holon
`0.64.0` (`0fcaa3b80ed9`). It is a code and contract comparison, not a
live account certification. Check the installed plugin's descriptors;
an older published package may not have these options.

**Check collector ownership first.** Holon's shared poll path at this
revision is restricted to four GitHub events on the GitHub stdio binary.
Sharing a tool session is not the same as sharing an event collector.
Do not migrate a shared Feishu app or Telegram bot by creating a poller
per agent. Require one collector, verified routing to each authorized
inbox, independent acknowledgements and recovery after interruption.
If those are not available, keep that cutover on hold.

### Feishu / Lark

| Runtime task | Plugin equivalent and limits |
| --- | --- |
| Follow a chat or several chats | One `feishu.chat.messages` subscription with `chatId` or `chatIds`. Use `allChats: true` only if all visible messages, including DMs, are intended. Only `im.message.receive_v1` is supported. |
| Follow mentions in one chat or across chats | `feishu.mentions` with optional `chatId` and `openId`. Do not add a competing collector for a second mention target. |
| Find groups, read history and inspect a thread | `list_chats`, `search_chats`, `get_chat`, `list_recent_messages`, `get_message_context`. Context accepts up to 50 per side; inspect warnings and page history separately for gaps. |
| Send or reply | Use `send_text`, `send_post` or `send_file` with a chat ID or original message ID instead of a v1 delivery handle. Pass a localized post, not the old block shorthand. Thread replies and message UUIDs are optional. |
| Send, list or save files | `send_file` accepts a file key or a rooted local path. Use `list_message_attachments` and `save_attachment` with message and attachment IDs. Re-list rather than trusting a stored attachment object. Paths, size and overwrite rules are intentionally bounded. |

The plugin preserves provider message fields rather than v1's derived
metadata. A live cursor does not reconstruct the old stored stream.
Reconcile gaps with history; neither a successful poll nor a new cursor
proves that no messages were missed.

### Other sources and host behavior

- **GitHub:** pair `github.pr.activity` and `github.pr.checks_settled`
  for PR tracking with CI. Manage the two subscriptions separately.
  `github.repo.ci_runs` tracks runs, not a cross-workflow result for a
  push SHA. A repo feed plus a comment group filter is not the full
  `github.issue` lifecycle for one issue.
- **Email:** verify workflows depending on a versioned body cache,
  attachment reuse and expiry cleanup. A download directory is not a
  managed cache. New sends have one primary recipient and a configured
  sender; do not assume SMTP attachment support applies to JMAP.
- **Telegram:** use one bot poller. For several chats on one binding,
  use a receive filter such as `{"include":{"group_key":["chat:1","chat:2"]}}`.
  This limits retention, not what the poller receives upstream. Recheck
  formatting: `parseMode` accepts HTML or MarkdownV2.
- **ntfy** is an additional plugin, not a v1 replacement.
- **Feed** (`feed-mcp`) is also additional. The host configures public RSS,
  Atom, or JSON Feed URLs; the model only picks an alias. Choose
  `initialFetchLimit` deliberately: entries it skips are never replayed.
- **Host:** receive and wake filters match exact `group_key` and
  `event_name` values, not arbitrary v1 payload expressions. Filtering
  after inbox delivery is not an access boundary. Recreate local inputs,
  custom source modules, timers and external callbacks explicitly;
  v1 offsets, retention commands and delivery handles are not portable.
- **Retired plugin switches:** plugins do not rely on redundant feature-toggle
  environment variables (`GITHUB_REMOTE_MCP_ENABLED`, `GITHUB_REMOTE_MCP_URL`,
  `GITEA_ALLOW_COMMENTS`, `EMAIL_OUTBOUND_ENABLED`, `EMAIL_JMAP_SUBMIT`,
  `NTFY_ALLOW_INSECURE_HTTP`). Old explicit-off values are no longer
  permission controls: tighten host tool grants (`granted_tools`), provider
  token scopes, or outbound credentials before upgrading, and consult each
  plugin README's migration notes.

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
