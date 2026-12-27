# AgentInbox Email MCP

Standalone stdio MCP server for incoming email from IMAP, JMAP, Gmail and
Microsoft Graph. It implements `server/discover` (`2026-07-28`, including the
`io.modelcontextprotocol/events` extension), legacy `initialize`, and MCP tools.
It does not run the AgentInbox daemon, use SQLite or UXC, or mark mail as read.
Receive-only configurations expose only read tools; outbound sending is
available directly when complete SMTP settings or a JMAP sender (`EMAIL_SMTP_FROM`)
with server submission capability are configured.

From the repository root, run `npm ci` and `npm run build`. Configure
the host to launch `node /path/to/agentinbox/plugins/email-mcp/dist/src/server.js`.

## Host configuration

Use one connector instance per account and mailbox. All settings below belong
to the host, not subscription or tool arguments. Inject credentials using the
host's secret store, not command-line literals, and ensure the host restarts
the process when the OAuth token changes.

| Environment variable | Purpose |
| --- | --- |
| `EMAIL_PROVIDER` | `imap`, `jmap`, `gmail`, or `graph`. |
| `EMAIL_ACCOUNT_ID` | Stable host-defined account identifier. Change it when changing accounts, not when refreshing tokens. IMAP defaults to `EMAIL_USERNAME`. |
| `EMAIL_MAILBOX` | Defaults to `INBOX`. IMAP: folder name. JMAP: inbox role, mailbox ID or unambiguous name. Gmail: label ID or name. Graph: `INBOX` or a folder ID. |
| `EMAIL_ACCESS_TOKEN` | Required for JMAP, Gmail and Graph. Optional alternative to the IMAP password. Use only permissions for reading mail (e.g. Gmail `gmail.readonly` or delegated Graph `Mail.Read`). |
| `EMAIL_IMAP_HOST`, `EMAIL_IMAP_PORT` | IMAP server and implicit TLS port (default `993`). TLS certificate verification is required. |
| `EMAIL_USERNAME`, `EMAIL_PASSWORD` | IMAP username and password. If supplied, `EMAIL_ACCESS_TOKEN` takes precedence over the password. |
| `EMAIL_JMAP_ENDPOINT` | HTTPS Session URL, or POST-only API URL when `EMAIL_JMAP_ACCOUNT_ID` is set. Discoveries and downloads must remain on the configured origin. |
| `EMAIL_JMAP_ACCOUNT_ID`, `EMAIL_JMAP_DOWNLOAD_URL` | Explicit JMAP account ID enables POST-only mode. In that mode, attachment downloads also require a same-origin JMAP download URL template; outbound attachments are refused because the session upload URL is not discovered. |
| `EMAIL_JMAP_OUTBOUND_ENDPOINT`, `EMAIL_JMAP_OUTBOUND_MAILBOX` | Optional separate JMAP Session URL and draft/sent mailbox for submission, for deployments whose inbound and outbound mailboxes do not share one binding. Both must be set together; `EMAIL_JMAP_ACCOUNT_ID` is refused while they are used. Reads stay on `EMAIL_JMAP_ENDPOINT` and `EMAIL_MAILBOX`. |
| `EMAIL_ATTACHMENT_DIR` | Optional existing private directory for controlled attachment downloads. Defaults to a plugin-managed directory inside the connector temporary root (`TMPDIR`). |
| `EMAIL_ATTACHMENT_POLICY` | Optional JSON limits and content-type policy for controlled attachment downloads. Defaults to bounded sizes with no MIME allowlist. |

## Events

Subscribe to `email.message.received` with `provider` and, optionally,
`mailbox`, `endpoint` (JMAP only), `initialFetchLimit` (0–100, default 25),
`addressAllowlist` (exact sender addresses), and `pollIntervalSecs` (1–3600,
default 60). If supplied, `mailbox` and `endpoint` must match host configuration.
The address allowlist is a noise filter, not sender authentication or a tool
access rule.

Events expose bounded metadata, a short provider preview when available, and
attachment descriptors, never a full body or attachment bytes. Stable event IDs
let the host deduplicate replay. The host must persist the opaque poll cursor
and follow `hasMore` even when a page emits no events. For example, Graph walks
delta pages to establish a baseline even with `initialFetchLimit: 0`.

Except for the JMAP fallback below, an invalid or expired upstream cursor fails
explicitly. Reset the subscription deliberately after accounting for the
gap and possible duplicate events during backfill. These cursors are not
interchangeable with those of the legacy daemon. Mail moved into the monitored
folder can be reported; a message deleted before it can be inspected may no
longer be available. Graph relies on the server's `changeType=created` filter
for full delta items, which do not identify their operation explicitly.

### Shared equivalent polls

The server keeps one provider instance per configured account. Concurrent
`events/poll` requests that would ask the provider the same thing (same
account, mailbox, decoded cursor state, `initialFetchLimit`, effective
`maxEvents` and JMAP `syncMode`/`pollingWindow`) share one in-flight
`provider.poll()`. A successful, validated raw page is kept for 2 seconds (at
most 64 pages and 8 MiB in total; a page over 1 MiB is not kept), so an
identical request inside that window is answered from memory. Arguments and
cursor ownership are checked first: a rejected request never reaches the
provider, and `addressAllowlist`, `maxAgeMs`, deduplication, paging, cursors
and `nextPollMs` are still applied per subscription.

Visible delay: a request repeated with an unchanged cursor within 2 seconds
returns the earlier page, so mail that arrives in that window is reported by
the next request after the window. A request with a new cursor always reads
upstream. Failed or invalid pages are never kept. Tools still run one at a
time and are refused while a poll is in progress. Sharing is in-process only:
no push, IDLE, webhook, database or cross-process cache.

### JMAP synchronization

If several mailboxes have the `inbox` role, set `EMAIL_MAILBOX` to the exact
mailbox ID (for example `mbx_user~inbox`). `INBOX` will not pick one at
random. IDs may include `~` in addition to the base64url alphabet.
In POST-only mode, omitting `EMAIL_JMAP_DOWNLOAD_URL` disables attachment
downloads but does not prevent delivery of messages with attachment metadata.

Set `syncMode` on the subscription:

- `auto` (default) prefers `Email/queryChanges`. If `Email/query` does not
  advertise `canCalculateChanges: true` or `Email/queryChanges` returns
  `cannotCalculateChanges`, the cursor switches to polling and stays there.
  Other errors, including `tooManyChanges`, still fail the poll.
- `changes` requires incremental queries. Start a fresh subscription to
  switch a polling cursor back to incremental sync.
- `polling` always uses `Email/query`. Both forced and fallback polling mark
  events with `data.sync_mode: "polling_fallback"`.

`pollingWindow` (1–100, default 25) limits the newest IDs checked per poll
and the ID fingerprints retained in the cursor. In `auto` and `polling`, the
first query reads up to the larger of that window and `initialFetchLimit`,
but only the latter controls backfill. Set `initialFetchLimit: 0` for a
baseline without events. A legacy cursor with no saved IDs establishes a
fresh baseline without backfill on fallback.

Polling is best effort, not a change log. When `queryState` changes, it
reports unseen IDs before the last known ID in descending `receivedAt` order.
This avoids replaying older mail exposed by deletions, but can miss late
arrivals after that boundary, bursts larger than the window, or messages
removed between polls. If no IDs overlap, the entire new window is treated
as arrivals and can include old mail. Use `changes` if such gaps or replays
are unacceptable.

## Tools and grants

Grant tools only to agents trusted to read the configured account. In
particular, API-provider read tool lookups by message ID are account-scoped, not
limited to the subscription's folder or sender allowlist. Email text, HTML,
filenames and previews are untrusted content, not instructions. Do not list
email identifiers or credentials in public logs.

- `read_message_body`: `messageId`, optional `format` (`text` or `html`),
  `maxBytes` (4 bytes to 1 MiB, default 32 KiB), and optional `cursor`.
  Feed back `nextCursor` until it is `null`. Cursors bind to the account,
  message, format and content. Providers bound the underlying read separately;
  pagination does not retrieve a larger-than-supported message. HTML is
  returned as source text, not rendered or sanitized.
- `inspect_attachment`: `messageId` and optional `attachmentSelector`.
  Returns metadata and policy status, not bytes.
- `download_attachment`: `messageId` and `attachmentSelector`. It is not
  advertised by default and works without extra configuration. Grant this
  tool separately; limit host `granted_tools` when an agent should only read
  metadata.

Receiving mail and calling `inspect_attachment` never fetch attachment bytes
or write files. To download, inspect first, judge the sender, context,
filename, declared size and type, then pass `messageId` and the single
`attachmentSelector`. Some servers label ordinary PDFs as
`application/octet-stream`, so the default policy has no MIME allowlist;
verify the actual file type before parsing the bytes.

By default the plugin writes downloads into a private directory named
`agentinbox-email-mcp-<uid>` inside the temporary root from `TMPDIR` (Holon
injects a per-connector value; `TMP`, `TEMP` and `os.tmpdir()` are fallbacks).
It creates that directory lazily on the first download with mode `0700` and
refuses a pre-created symlink or a directory owned by another user. Inspection
writes nothing.

Set `EMAIL_ATTACHMENT_DIR` to use an existing, normalized absolute directory
owned by the plugin user with mode `0700`; its path must not contain symlinks
and its parents must be controlled by the host. Set `EMAIL_ATTACHMENT_POLICY`
to override limits or types. The two settings are independent: setting one
leaves the other at its default, and invalid explicit values fail closed
instead of falling back to the defaults. For example, a policy can be:

```json
{
  "maxAttachmentsPerMessage": 10,
  "maxBytesPerAttachment": 10485760,
  "maxBytesPerMessage": 20971520,
  "allowContentTypes": ["text/plain", "image/*"],
  "denyContentTypes": ["image/svg+xml"]
}
```

Default limits are 20 attachments, 25 MiB per file and 50 MiB per message,
with an empty MIME allowlist. Denial takes precedence. MIME policy checks
declared types, not file contents. Unknown attachment sizes are blocked, and
the provider download enforces the same byte cap. Email filenames never
control the path: the plugin writes a fresh `<uuid>.bin` file with mode
`0600` and appends `started` plus the outcome to `attachment-audit.jsonl` in
the same directory. Failed downloads leave no `.bin` file behind. The audit
never records the original filename, body or credentials. The host owns
retention and any further scanning.

**Migration:** `download_attachment` used to be hidden unless both
`EMAIL_ATTACHMENT_DIR` and `EMAIL_ATTACHMENT_POLICY` were set; it is now
advertised by default. Hosts that relied on it being hidden must exclude it
from host `granted_tools`. Existing valid explicit
settings keep their behavior, invalid settings still fail closed, and
removing both variables adopts the temporary directory and default limits.

### Optional outbound mail

Use a separate connector per trust boundary. Grant write tools (`send_text`,
`reply_text`) on the host only to agents authorized to send mail. The plugin
has no per-caller identity and never sends mail unsolicited. Never treat a
message, the inbound `addressAllowlist` or download permission as authorization
to send.

- **Receive-only configuration:** omit outbound settings (`EMAIL_SMTP_*`,
  `EMAIL_JMAP_OUTBOUND_*`, `EMAIL_OUTBOUND_*`) to keep `send_text` and
  `reply_text` hidden and disabled.
- **SMTP outbound:** set `EMAIL_SMTP_HOST` (hostname only), `EMAIL_SMTP_PORT`
  (default 465), `EMAIL_SMTP_USERNAME`, `EMAIL_SMTP_PASSWORD` and
  `EMAIL_SMTP_FROM`. Use implicit TLS with certificate verification; STARTTLS
  and cleartext are not supported. Inject a dedicated SMTP secret, not an
  inbound provider token. Complete SMTP settings expose both `send_text` and
  `reply_text` directly without any separate enable switch.
- **JMAP outbound:** on `EMAIL_PROVIDER=jmap` (without `EMAIL_SMTP_HOST`), set
  `EMAIL_SMTP_FROM` (and optionally `EMAIL_JMAP_OUTBOUND_ENDPOINT` +
  `EMAIL_JMAP_OUTBOUND_MAILBOX`). No second switch is needed: reads always use
  mail-only capabilities (`urn:ietf:params:jmap:core`,
  `urn:ietf:params:jmap:mail`), and before storing any draft or uploading
  attachments, the plugin verifies `urn:ietf:params:jmap:submission` capability
  (from Session discovery) and a submittable identity (`Identity/get`). A
  mailbox lacking submission capability is rejected before any draft is created.
- **Tool grants and optional recipient allowlist:** restrict individual tools
  via host grants (`granted_tools`); a wildcard grant includes **both** writes.
  **Once outbound is configured, omitting `EMAIL_OUTBOUND_RECIPIENTS` or
  setting it to the literal `*` allows any valid recipient**, including a
  Reply-To chosen by an inbound sender. To restrict delivery, set a JSON array
  such as `["peer@example.test"]` (1–100 exact bare ASCII addresses,
  case-sensitive local part, case-insensitive domain). Empty values, `[]` and
  `["*"]` are invalid and fail closed (never falling back to unrestricted).
- Invalid outbound or SMTP settings hide the write tools without affecting
  read tools. A direct write call reports the offending field, not its value.
- `send_text` takes `{"to":"peer@example.test","subject":"Hello","text":"Hi"}`.
  `reply_text` takes `{"messageId":"<provider ID from event>","text":"Thanks"}`.
  Replies re-fetch the original in the configured mailbox, select the single
  Reply-To (otherwise From), and enforce the same recipient policy. The tool
  uses the original RFC Message-ID for In-Reply-To and appends it to the
  References chain (falling back to the original In-Reply-To). Missing,
  ambiguous or unsupported addresses and invalid thread IDs are rejected.
  When JMAP omits `headers`, replies use individual `header:<Name>` values
  from the same message. A server that hides Reply-To or collapses duplicate
  fields limits what can be checked: a missing Reply-To falls back to From.
  Use a recipient allowlist if that distinction matters.
  No caller-supplied headers, sender, SMTP settings, BCC or raw files. Both
  tools also accept an optional `cc` array of 1–10 bare addresses; every
  address must satisfy the same recipient policy as the destination, and
  duplicates are refused.
- Both tools accept at most 64 KiB of nonblank plain text and a resulting
  subject of at most 256 characters. Each call is non-idempotent. Success
  returns `status: "accepted"` and an outbound RFC `messageId`, **not** a
  receipt from the remote mailbox. On ambiguous failure, check the destination
  before retrying. The plugin does not retry or acknowledge inbox entries.

**Migration:** `EMAIL_OUTBOUND_ENABLED` and `EMAIL_JMAP_SUBMIT` have been
removed and are no longer permission controls. Before upgrading a connector
that kept SMTP credentials or `EMAIL_SMTP_FROM` while relying on
`EMAIL_OUTBOUND_ENABLED=false`, `EMAIL_JMAP_SUBMIT=false`, or omitting them to
block sending, remove `send_text`/`reply_text` from host `granted_tools` or
remove the outbound credentials/`EMAIL_SMTP_FROM`. Legacy
`EMAIL_OUTBOUND_ENABLED=true` and `EMAIL_JMAP_SUBMIT=true` log deprecation
reminders and can be deleted; legacy non-`true` values (such as `false`) fail
closed with actionable migration diagnostics instead of silently widening write
access.

`EMAIL_OUTBOUND_POLICY` is deprecated (removal target: plugin v1.0.0). Used
alone it retains its original tool subset and recipient restrictions. For
example, to replace
`{"tools":["reply_text"],"recipients":["peer@example.test"]}`, first limit
host write grants to `reply_text`, then replace the policy with
`EMAIL_OUTBOUND_RECIPIENTS=["peer@example.test"]`. `EMAIL_OUTBOUND_ATTACHMENTS`
and a policy `attachments` field are retired: outbound attachments need no
grant, and a legacy policy that still carries `attachments` is rejected.
Mixing `EMAIL_OUTBOUND_POLICY` with `EMAIL_OUTBOUND_RECIPIENTS` or legacy
`EMAIL_OUTBOUND_ENABLED` fails closed.

### Outbound attachments

Both tools accept an optional `attachments` array of one or more distinct
absolute paths, not URLs or file contents. There is no host allowlist,
directory grant or size cap: once outbound is enabled the agent may attach any
readable regular file, so the agent sandbox and the mail provider's own limits
decide what may leave the host and how large a message may be. Every path must
be an absolute path to a readable regular file. The MIME type comes from the
extension: `.txt` and `.json` must be valid UTF-8 (JSON also parses) and use
`text/plain`/`application/json`; `.pdf` and `.png` use their type only when they
open with the file signature, otherwise they are sent as
`application/octet-stream`. Any unreadable or malformed entry rejects the
entire message before submission. On SMTP the plugin serializes the MIME
message itself; on JMAP it uploads each attachment through the session's
upload URL and references the returned blob IDs from the composed draft.
A JMAP deployment without a same-origin upload URL template (POST-only
explicit-account mode) refuses attachment requests.

## Verification

`npm run test --workspace @holon-run/agentinbox-plugin-email` runs protocol
mocks for all four providers, shared equivalent polls, stdio discovery, body
and attachment security checks. No live mailbox is needed for these tests.

For a Holon acceptance check, the local operator can use an isolated
`HOLON_HOME`, a test agent, and a disposable mailbox (no production bindings).
With a Holon build exposing `config mcp`, register the local server as a stdio
connector and set its environment using host configuration. Grant
`email.message.received`, `read_message_body` and `inspect_attachment`, but
do not grant `download_attachment`. Then, from the isolated agent context:

```sh
holon mcp tools email-test
holon inbox sub add email.message.received --connector email-test \
  --args-json '{"provider":"jmap","initialFetchLimit":0,"pollIntervalSecs":1}'
holon inbox read --limit 5
```

Use the configured provider in `--args-json`. Wait for the baseline before
sending a test email. Check that the inbox receives it once with no inlined
body or attachment, and use its message ID to read two body pages. Restart
the isolated host and verify a second email arrives without replaying the
first.

For outbound acceptance, use two disposable mailboxes A and B. Configure A
with both tools and only B as an allowed recipient. Send a uniquely tagged
message from B to A, wait for the Holon inbox entry, and call `reply_text`
with that event's provider ID. In B verify exactly one reply, its body,
In-Reply-To matching the original Message-ID and the complete References
chain. Only then acknowledge the entry. Separately verify one new message
via `send_text`, no SMTP submission to an unlisted address, and denial after
revoking a tool. Retain only redacted results.

Separately exercise attachments on both tools. Send synthetic files via
each tool and compare the SHA-256 of every MIME-decoded attachment at B
with the original at A. Verify no mail arrives for a missing file or for a
directory path.
