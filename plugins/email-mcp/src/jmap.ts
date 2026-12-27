import { createHash } from "node:crypto";
import {
  type Attachment, type JmapSync, type Json, type Message, type OutboundAttachment, type Page, type Provider,
  PluginError, UnprovenRequestError, record, requestBytes, requestJson, secureUrl,
} from "./provider";

const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const SUBMISSION = "urn:ietf:params:jmap:submission";
// `from` is deliberately absent: the reply draft always uses the host sender.
// Threading headers are derived separately from the original message.
const COMPOSE_KEYS = ["cc", "bcc", "replyTo", "subject", "sentAt"];
const MAX_CHANGES = 1_000;
const MAX_QUERY_STATE_LENGTH = 4_096;
// Leave space for the common event cursor envelope and base64url expansion.
const MAX_CURSOR_STATE_BYTES = 32 * 1024;
const SORT = [{ property: "receivedAt", isAscending: false }];
const SUMMARY_PROPERTIES = ["id", "threadId", "from", "to", "cc", "subject", "receivedAt", "preview", "attachments"];
const REPLY_HEADERS = ["Message-ID", "References", "In-Reply-To", "From", "Reply-To", "Subject"];

interface Account {
  api: URL;
  id: string;
  downloadUrl?: string;
  uploadUrl?: string;
  maxObjectsInGet?: number;
  canSubmit?: boolean;
}

interface Cursor {
  version: 1;
  scope: string;
  queryState: string;
  pendingIds: string[];
  polling?: boolean;
  seen?: string[];
}

class CannotCalculateChanges extends PluginError {}

// Bound the cost of retaining long IDs alongside unconsumed Email/get work.
function fingerprint(key: string): string {
  return createHash("sha256").update(key).digest("base64url").slice(0, 22);
}

function remember(ids: string[], previous: string[] | undefined, limit: number): string[] {
  return [...new Set([...ids.map(fingerprint), ...(previous ?? [])])].slice(0, limit);
}

interface Part {
  blobId: string;
  attachment: Attachment;
}

// A response that does not parse cannot prove what the server did, so the
// shared response-shape failure keeps the outcome open rather than definite.
const malformed = () => new UnprovenRequestError("JMAP returned an invalid response.");
const invalidCursor = () => new PluginError("Invalid JMAP cursor for this mailbox.");

// A submission response decides whether a message left the mailbox; a shape
// surprise there stays unproven instead of turning into a definite failure.
function submissionObject(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw malformed();
  return value as Json;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw malformed();
  return value;
}

// Also accept Mailflare's URI-unreserved "~" separator in otherwise RFC 8620 IDs.
// JMAP Ids are opaque server-chosen strings; a shared mail server may build them
// from an address (an identity like `mbx_x~user@example.com`), so `@` and `.` must
// stay valid. Only whitespace, control characters and JSON delimiters are refused.
function isId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 255 && !/[\s"\\/?#%]/.test(value) && !/[\u0000-\u001f]/.test(value);
}

function id(value: unknown): string {
  if (!isId(value)) throw malformed();
  return value;
}

function isQueryState(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_QUERY_STATE_LENGTH;
}

function uint(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw malformed();
  return value;
}

function addresses(value: unknown): string[] | undefined {
  if (value === null || value === undefined) return undefined;
  return array(value).map(record).flatMap(({ email }) => typeof email === "string" && email ? [email] : []);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

// Plain text is the only outbound body the plugin composes, so requiring a single
// text/* or message/* part rejects HTML-only and multipart bodies by construction.
// Transport JSON is untrusted: read every field defensively instead of relying on
// a narrowed helper type that assumes the server respects the requested shape.
// Rebuild every field from untyped transport JSON: a mis-tagged body must never be
// copied into an outbound draft, and a truncated or multi-part body cannot be one.
function textPart(message: Json): boolean {
  const type = message.type;
  if (typeof type !== "string") return false;
  if (message.isEncodingProblem === true || message.isTruncated === true) return false;
  if (message.parts !== undefined) return false;
  if (message.disposition === "attachment") return false;
  const kind = type.toLowerCase().trim();
  return kind !== "text/html" && (kind.startsWith("text/") || kind.startsWith("message/"));
}

// Some servers expose only named raw fields. Never replace a present header
// list: outbound validation must still see duplicates and malformed values.
// Reply threading values, taken from the same defensive header fields as the
// routing headers; anything malformed is dropped rather than guessed.
function replyThreadHeaders(data: Json): { inReplyTo: string[]; references: string[] } {
  const headers = replyThread(data);
  if (!Array.isArray(headers)) return { inReplyTo: [], references: [] };
  // `References` is a space-separated list inside one header, so it must be split
  // before validating message IDs; only well-formed `<id>` tokens are kept.
  const value = (name: string) => headers
    .map(record)
    .filter(entry => typeof entry.name === "string" && entry.name.toLowerCase() === name && typeof entry.value === "string")
    .flatMap(entry => String(entry.value).trim().split(/\s+/))
    .filter(entry => /^<[^<>\s]+>$/.test(entry));
  return { inReplyTo: value("in-reply-to"), references: value("references") };
}

function replyThread(data: Json): unknown {
  return data.headers ?? REPLY_HEADERS.flatMap((name) => {
    const value = data[`header:${name}`];
    return value == null ? [] : [{ name, value }];
  });
}

function parts(message: Json): Part[] {
  return array(message.attachments).map((value, ordinal) => {
    const part = record(value);
    const blobId = id(part.blobId);
    return {
      blobId,
      attachment: {
        attachmentSelector: createHash("sha256").update(JSON.stringify([blobId, ordinal])).digest("base64url"),
        filename: optionalString(part.name) || "attachment",
        contentType: optionalString(part.type) || "application/octet-stream",
        size: uint(part.size),
      },
    };
  });
}

function summary(message: Json): Message {
  return {
    messageId: id(message.id),
    threadId: optionalString(message.threadId),
    from: addresses(message.from)?.[0],
    to: addresses(message.to),
    cc: addresses(message.cc),
    subject: optionalString(message.subject),
    date: optionalString(message.receivedAt),
    snippet: optionalString(message.preview),
    attachments: parts(message).map((part) => part.attachment),
  };
}

function pinnedUrl(value: unknown, origin: string): URL {
  if (typeof value !== "string") throw malformed();
  const url = secureUrl(value);
  if (url.origin !== origin) throw new PluginError("JMAP URLs must stay on the configured origin.");
  return url;
}

function downloadTarget(template: string, origin: string, accountId: string, blobId: string): URL {
  // Only accept level-1 URI Template variables in path/query. Never interpolate
  // sender-controlled filenames or media types; the tool uses the inspected metadata.
  const authority = /^https:\/\/([^/?#\\]+)/i.exec(template)?.[1];
  if (!authority || /[{}]/.test(authority) || /[\\\s]/.test(template) || /%(?![A-Fa-f0-9]{2})/.test(template)) {
    throw new PluginError("Invalid JMAP download URL template.");
  }
  const seen = new Set<string>();
  const expanded = template.replace(/\{(accountId|blobId|type|name)\}/g, (_match, variable: string) => {
    seen.add(variable);
    switch (variable) {
      case "accountId": return accountId;
      case "blobId": return blobId;
      case "type": return "application%2Foctet-stream";
      default: return "attachment";
    }
  });
  if (!seen.has("accountId") || !seen.has("blobId") || /[{}]/.test(expanded)) {
    throw new PluginError("Invalid JMAP download URL template.");
  }
  return pinnedUrl(expanded, origin);
}

function uploadTarget(template: string, origin: string, accountId: string): URL {
  // The upload URL is a URI Template that only needs the account ID substituted.
  // Reject any other variable or cross-origin target before sending blob content.
  const authority = /^https:\/\/([^/?#\\]+)/i.exec(template)?.[1];
  if (!authority || /[{}]/.test(authority) || /[\\\s]/.test(template) || /%(?![A-Fa-f0-9]{2})/.test(template)) {
    throw new PluginError("Invalid JMAP upload URL template.");
  }
  let substituted = false;
  const expanded = template.replace(/\{accountId\}/g, () => {
    substituted = true;
    return accountId;
  });
  if (!substituted || /[{}]/.test(expanded)) throw new PluginError("Invalid JMAP upload URL template.");
  return pinnedUrl(expanded, origin);
}

export class Jmap implements Provider {
  private readonly endpoint: URL;
  private readonly headers: { authorization: string };
  private readonly outboundEndpoint?: URL;
  private readonly outboundMailbox?: string;
  private accountPromise?: Promise<Account>;
  private outboundAccountPromise?: Promise<Account>;
  // Maps a just-verified draft to its resolved submission identity so `submit()`
  // reuses the pre-draft capability/identity check without a redundant round-trip.
  private readonly draftIdentities = new Map<string, string>();

  constructor(
    token: string,
    private readonly mailbox: string,
    private readonly options: {
      endpoint: string; accountId?: string; downloadUrl?: string; fetcher?: typeof fetch;
      // A separate submission endpoint (Session URL) and drafts/sent mailbox for
      // servers whose inbound and outbound mailboxes do not share one binding.
      outboundEndpoint?: string; outboundMailbox?: string;
    },
  ) {
    this.endpoint = secureUrl(options.endpoint);
    this.headers = { authorization: `Bearer ${token}` };
    if (options.accountId !== undefined && !isId(options.accountId)) {
      throw new PluginError("Invalid configured JMAP account ID.");
    }
    this.outboundEndpoint = options.outboundEndpoint === undefined ? undefined : secureUrl(options.outboundEndpoint);
    this.outboundMailbox = options.outboundMailbox;
    if (this.outboundEndpoint && options.accountId !== undefined) {
      throw new PluginError("Remove EMAIL_JMAP_ACCOUNT_ID before using EMAIL_JMAP_OUTBOUND_ENDPOINT.");
    }
  }

  private getAccount(): Promise<Account> {
    this.accountPromise ??= this.discoverAccount().catch((error: unknown) => {
      this.accountPromise = undefined;
      throw error;
    });
    return this.accountPromise;
  }

  // The outbound submission may live on another Session URL than inbound reads.
  // Discover it separately and cache it; without a configured outbound endpoint
  // both directions share the inbound account.
  private getOutboundAccount(): Promise<Account> {
    if (!this.outboundEndpoint) return this.getAccount();
    this.outboundAccountPromise ??= this.discoverSession(this.outboundEndpoint).catch((error: unknown) => {
      this.outboundAccountPromise = undefined;
      throw error;
    });
    return this.outboundAccountPromise;
  }

  private async discoverAccount(): Promise<Account> {
    const { accountId, downloadUrl } = this.options;
    // Explicit account + API URL supports deployments whose API accepts POST only.
    if (accountId !== undefined) return { api: this.endpoint, id: accountId, downloadUrl };
    // Otherwise the configured endpoint is the Session URL (often /.well-known/jmap).
    // The transport rejects redirects, and any discovered URL used with OAuth must match this origin.
    const account = await this.discoverSession(this.endpoint);
    return { ...account, downloadUrl: downloadUrl ?? account.downloadUrl };
  }

  private async discoverSession(endpoint: URL): Promise<Account> {
    const { fetcher } = this.options;
    const session = await requestJson(endpoint, { method: "GET", headers: this.headers }, fetcher);
    const serverCapabilities = record(session.capabilities);
    const account = id(record(session.primaryAccounts)[MAIL]);
    const capabilities = record(record(record(session.accounts)[account]).accountCapabilities);
    if (!Object.hasOwn(capabilities, MAIL)) throw new PluginError("JMAP account does not support mail.");
    const canSubmit = Object.hasOwn(serverCapabilities, SUBMISSION) && Object.hasOwn(capabilities, SUBMISSION);
    const maxObjects = record(serverCapabilities[CORE]).maxObjectsInGet;
    const maxObjectsInGet = uint(maxObjects);
    if (!maxObjectsInGet) throw malformed();
    return {
      api: pinnedUrl(session.apiUrl, endpoint.origin),
      id: account,
      maxObjectsInGet,
      canSubmit,
      downloadUrl: optionalString(session.downloadUrl),
      uploadUrl: optionalString(session.uploadUrl),
    };
  }

  private async call(account: Account, method: string, args: Json, useSubmission = false): Promise<Json> {
    const response = await requestJson(account.api, {
      method: "POST",
      headers: { ...this.headers, "content-type": "application/json" },
      body: JSON.stringify({
        using: useSubmission ? [CORE, MAIL, SUBMISSION] : [CORE, MAIL],
        methodCalls: [[method, { ...args, accountId: account.id }, "a"]],
      }),
    }, this.options.fetcher);
    const responses = array(response.methodResponses);
    const entry = array(responses[0]);
    // A server may append its own calls after the one sent (Mailflare adds an
    // `Email/set` that destroys the submitted draft), so require a well-formed
    // first response for this call tag rather than exactly one response.
    if (!responses.length || entry.length !== 3 || entry[2] !== "a") throw malformed();
    const result = record(entry[1]);
    if (entry[0] === "error") {
      if (method === "Email/queryChanges") {
        if (result.type === "cannotCalculateChanges") {
          throw new CannotCalculateChanges("JMAP cursor is invalid or expired; reset the subscription explicitly.");
        }
        if (result.type === "invalidArguments") {
          throw new PluginError("JMAP cursor is invalid or expired; reset the subscription explicitly.");
        }
        if (result.type === "tooManyChanges") {
          throw new PluginError("JMAP change limit exceeded; reset the subscription explicitly.");
        }
      }
      throw new PluginError("JMAP method failed.");
    }
    if (entry[0] !== method || result.accountId !== account.id) throw malformed();
    return result;
  }

  // A mailbox may be named by an ID, by a display name, or by an address that is
  // wrapped in display text (`jolestar <jolestar@holon.run>`), so a configured
  // address resolves against the address embedded in the name as a fallback.
  private async mailboxId(account: Account, name: string = this.mailbox): Promise<string> {
    const result = await this.call(account, "Mailbox/get", { ids: null, properties: ["id", "name", "role"] });
    const mailboxes = array(result.list).map(record);
    const wanted = name.toLowerCase();
    const matches = name.toUpperCase() === "INBOX"
      ? mailboxes.filter((item) => item.role === "inbox")
      : mailboxes.filter((item) => id(item.id) === name || optionalString(item.name)?.toLowerCase() === wanted);
    if (!matches.length) {
      matches.push(...mailboxes.filter((item) => optionalString(item.name)?.toLowerCase().includes(`<${wanted}>`)));
    }
    if (matches.length !== 1) throw new PluginError("JMAP mailbox is unavailable or ambiguous.");
    return id(matches[0].id);
  }

  private async emails(account: Account, ids: string[], properties: string[], options: Json = {}): Promise<Json[]> {
    const found: Json[] = [];
    // Use a conservative batch size for POST-only endpoints with no Session limits.
    const batchSize = Math.min(account.maxObjectsInGet ?? 32, 100);
    for (let i = 0; i < ids.length; i += batchSize) {
      const batch = ids.slice(i, i + batchSize);
      const expected = new Set(batch);
      const result = await this.call(account, "Email/get", { ids: batch, properties, ...options });
      const byId = new Map<string, Json>();
      for (const item of array(result.list).map(record)) {
        const key = id(item.id);
        if (!expected.delete(key)) throw malformed();
        byId.set(key, item);
      }
      for (const missing of array(result.notFound).map(id)) {
        if (!expected.delete(missing)) throw malformed();
      }
      if (expected.size) throw malformed();
      for (const key of batch) {
        const item = byId.get(key);
        if (item) found.push(item);
      }
    }
    return found;
  }

  private async requireEmail(messageId: string, properties: string[], options?: Json): Promise<Json> {
    if (!isId(messageId)) throw new PluginError("Invalid JMAP message ID.");
    const [item] = await this.emails(await this.getAccount(), [messageId], properties, options);
    if (!item) throw new PluginError("JMAP message not found.");
    return item;
  }

  async poll(state: Json | undefined, initialFetchLimit: number, maxEvents: number,
    { syncMode, pollingWindow }: JmapSync = { syncMode: "auto", pollingWindow: 25 }): Promise<Page> {
    if (!Number.isSafeInteger(maxEvents) || maxEvents <= 0 ||
        !Number.isSafeInteger(pollingWindow) || pollingWindow < 1 || pollingWindow > 100 ||
        !Number.isSafeInteger(initialFetchLimit) || initialFetchLimit < 0 || initialFetchLimit > 100) {
      throw new PluginError("Invalid JMAP poll limits.");
    }
    // Validate the cursor's shape before dispatching requests, and its binding before use.
    const cursor = state === undefined ? undefined : this.readCursor(state);
    if (cursor?.polling && syncMode === "changes") throw invalidCursor();
    const account = await this.getAccount();
    const mailboxId = await this.mailboxId(account);
    const scope = createHash("sha256").update(JSON.stringify([
      this.endpoint.href, account.api.href, account.id, this.mailbox, mailboxId,
    ])).digest("base64url");
    if (cursor && cursor.scope !== scope) throw invalidCursor();
    const query = { filter: { inMailbox: mailboxId }, sort: SORT };
    let queryState: string;
    let ids: string[];
    let polling = cursor?.polling;
    let seen = cursor?.seen;
    if (!cursor) {
      // Even with backfill disabled, auto needs an anchor if queryChanges later fails.
      const strict = syncMode === "changes";
      const limit = strict ? initialFetchLimit : Math.max(initialFetchLimit, pollingWindow);
      const snapshot = await this.snapshot(account, query, limit, strict);
      queryState = snapshot.queryState;
      ids = snapshot.ids.slice(0, initialFetchLimit);
      polling = syncMode === "polling" || !snapshot.incremental;
      if (!strict) seen = remember(snapshot.ids, undefined, pollingWindow);
    } else if (cursor.pendingIds.length) {
      ({ queryState, pendingIds: ids } = cursor);
    } else {
      let delta: Json | undefined;
      if (!polling && syncMode !== "polling") {
        try {
          delta = await this.call(account, "Email/queryChanges", {
            ...query, sinceQueryState: cursor.queryState, maxChanges: MAX_CHANGES,
          });
        } catch (error) {
          if (syncMode !== "auto" || !(error instanceof CannotCalculateChanges)) throw error;
        }
      }
      if (delta) {
        if (delta.oldQueryState !== cursor.queryState || !isQueryState(delta.newQueryState)) throw invalidCursor();
        queryState = delta.newQueryState;
        const removed = array(delta.removed).map(id);
        const added = array(delta.added).map(record).map((entry) => ({ id: id(entry.id), index: uint(entry.index) }));
        if (removed.length + added.length > MAX_CHANGES ||
            (queryState === cursor.queryState && (removed.length || added.length))) throw malformed();
        // Preserve reinsertions for the host's stable event-ID dedup.
        ids = added.sort((a, b) => a.index - b.index).map((item) => item.id);
        if (new Set(ids).size !== ids.length) throw malformed();
        if (syncMode === "auto" && seen) {
          // Maintain a contiguous query prefix, not a history of recent deliveries.
          // Apply removals first, then insert at ascending final result positions.
          const dropped = new Set(removed.map(fingerprint));
          const prefix = seen.filter(key => !dropped.has(key));
          for (const entry of added) {
            // Deletions can expose an unknown tail. Never bridge that gap with
            // a deeper addition or evict a known baseline ID for it.
            if (entry.index >= pollingWindow || entry.index > prefix.length) break;
            prefix.splice(entry.index, 0, fingerprint(entry.id));
          }
          seen = prefix.slice(0, pollingWindow);
        }
      } else {
        polling = true;
        const head = await this.snapshot(account, query, pollingWindow, false);
        queryState = head.queryState;
        ids = [];
        // A legacy cursor without an anchor must establish a baseline, not replay
        // the mailbox. Include insertions between known IDs (e.g. tied dates),
        // but ignore a newly exposed tail after deletions.
        if (seen && queryState !== cursor.queryState) {
          const known = new Set(seen);
          let boundary = head.ids.length;
          for (let i = head.ids.length - 1; i >= 0; i--) {
            if (known.has(fingerprint(head.ids[i]))) {
              boundary = i;
              break;
            }
          }
          ids = head.ids.slice(0, boundary).filter(key => !known.has(fingerprint(key)));
        }
        seen = remember(head.ids, seen, pollingWindow);
      }
    }

    // RFC 8620 queryChanges does not offer server-side partial pages. Keep the
    // unconsumed additions alongside newQueryState and drain them before querying again.
    // Email/get can mark messages deleted in the meantime as notFound.
    const pendingIds = ids.slice(maxEvents);
    const next = { version: 1, scope, queryState, pendingIds, polling, seen };
    if (Buffer.byteLength(JSON.stringify(next)) > MAX_CURSOR_STATE_BYTES) {
      throw new PluginError("JMAP cursor exceeds the size limit; reset the subscription explicitly.");
    }
    const messages = (await this.emails(account, ids.slice(0, maxEvents), SUMMARY_PROPERTIES)).map(summary);
    return { messages, state: next, hasMore: pendingIds.length > 0, syncMode: polling ? "polling_fallback" : undefined };
  }

  private readCursor(state: Json): Cursor {
    if (!state || state.version !== 1 || typeof state.scope !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(state.scope) || !isQueryState(state.queryState) ||
        !Array.isArray(state.pendingIds) || state.pendingIds.length > MAX_CHANGES ||
        Array.from(state.pendingIds).some((item) => !isId(item)) ||
        new Set(state.pendingIds).size !== state.pendingIds.length) throw invalidCursor();
    const { polling, seen } = state;
    if ((polling !== undefined && typeof polling !== "boolean") || (polling && !seen) ||
        (seen !== undefined && (!Array.isArray(seen) || seen.length > 100 ||
          seen.some(key => typeof key !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(key)) ||
          new Set(seen).size !== seen.length))) throw invalidCursor();
    return { version: 1, scope: state.scope, queryState: state.queryState, pendingIds: state.pendingIds, polling, seen };
  }

  private async snapshot(account: Account, query: Json, limit: number, strict: boolean) {
    const ids: string[] = [];
    let incremental = true;
    let queryState: string | undefined;
    do {
      const requested = limit - ids.length;
      const result = await this.call(account, "Email/query", { ...query, limit: requested, position: ids.length });
      incremental &&= result.canCalculateChanges === true;
      if (strict && !incremental) throw new PluginError("JMAP mailbox does not support incremental queries.");
      if (!isQueryState(result.queryState) || (queryState !== undefined && queryState !== result.queryState)) {
        throw new PluginError("JMAP query changed during polling; retry the poll.");
      }
      queryState = result.queryState;
      const position = uint(result.position);
      const responseIds = array(result.ids).map(id);
      const effectiveLimit = result.limit === undefined ? requested : uint(result.limit);
      if (position !== ids.length || effectiveLimit > requested || responseIds.length > effectiveLimit ||
          (requested > 0 && effectiveLimit === 0)) throw malformed();
      ids.push(...responseIds);
      if (new Set(ids).size !== ids.length) throw malformed();
      if (responseIds.length < effectiveLimit) break;
    } while (ids.length < limit);
    return { queryState, ids, incremental };
  }

  async replySource(messageId: string) {
    const data = await this.requireEmail(messageId, [
      "id", "headers", "subject", "mailboxIds", ...REPLY_HEADERS.map(name => `header:${name}`),
    ]);
    // A message may sit anywhere inside the configured mailbox: a configured
    // account root holds its folders as children, while a configured sub-mailbox
    // (INBOX, Sent) is itself the folder. Either way only that mailbox qualifies.
    const account = await this.getAccount();
    const mailboxes = record(data.mailboxIds);
    if (!(await this.folderIds(account)).some(folder => mailboxes[folder] === true)) throw malformed();
    return { headers: replyThread(data), subject: optionalString(data.subject) };
  }

  // The configured mailbox plus any mailboxes nested inside it, by ID.
  private async folderIds(account: Account): Promise<string[]> {
    const home = await this.mailboxId(account);
    const result = await this.call(account, "Mailbox/get", { ids: null, properties: ["id", "parentId"] });
    const owned = array(result.list).map(record).filter(item => item.parentId === home).map(item => id(item.id));
    return [home, ...owned];
  }

  // A JMAP account can hold several mailboxes that each expose drafts and sent
  // roles (a shared Mailflare account does), so a role alone is ambiguous. Restrict
  // the search to this provider's configured mailbox and only fall back to a
  // unique account-wide role when that mailbox exposes none.
  private async sendMailbox(account: Account): Promise<string> {
    // A separate outbound mailbox may be a root mailbox (not necessarily the
    // inbound folder), so resolve its drafts/sent roles around that mailbox.
    const home = await this.mailboxId(account, this.outboundMailbox ?? this.mailbox);
    const result = await this.call(account, "Mailbox/get", { ids: null, properties: ["id", "role", "parentId"] });
    const mailboxes = array(result.list).map(record);
    const owned = mailboxes.filter(item => item.parentId === home);
    for (const role of ["drafts", "sent"]) {
      const scoped = owned.filter(item => item.role === role);
      const matches = scoped.length ? scoped : mailboxes.filter(item => item.role === role);
      if (matches.length > 1) throw new PluginError("JMAP mailbox is unavailable or ambiguous.");
      if (matches.length === 1) return id(matches[0].id);
    }
    throw new PluginError("JMAP account has no drafts or sent mailbox.");
  }

  // A shared account exposes one identity per address; sending from the wrong one
  // would spoof another mailbox, so prefer the identity matching the sender.
  private async sendIdentity(account: Account, sender?: string): Promise<string> {
    const result = await this.call(account, "Identity/get", { ids: null }, true);
    const identities = array(result.list).map(record).filter(item => item.maySubmit !== false);
    const defaultId = optionalString(result.primaryIdentityId);
    const wanted = sender?.toLowerCase();
    const selected = (wanted === undefined ? undefined : identities.find(item => optionalString(item.email)?.toLowerCase() === wanted))
      ?? identities.find(item => item.id === defaultId) ?? identities[0];
    if (!selected) throw new PluginError("JMAP account has no submission identity.");
    return id(selected.id);
  }

  // Verify submission capability and a submittable identity before uploading
  // attachments or storing a draft, so a mail-only server fails cleanly with
  // zero stray drafts.
  private async requireSubmissionCapability(account: Account, sender?: string): Promise<string> {
    if (account.canSubmit === false) {
      throw new PluginError("JMAP account does not support email submission.");
    }
    return this.sendIdentity(account, sender);
  }

  private rememberDraftIdentity(accountId: string, draftId: string, sender: string | undefined, identityId: string): void {
    const key = JSON.stringify([accountId, draftId, sender?.toLowerCase() ?? null]);
    while (this.draftIdentities.size >= 16) {
      this.draftIdentities.delete(this.draftIdentities.keys().next().value!);
    }
    this.draftIdentities.set(key, identityId);
  }

  private takeDraftIdentity(accountId: string, draftId: string, sender: string | undefined): string | undefined {
    const key = JSON.stringify([accountId, draftId, sender?.toLowerCase() ?? null]);
    const value = this.draftIdentities.get(key);
    if (value !== undefined) this.draftIdentities.delete(key);
    return value;
  }

  // A JMAP server accepts raw blobs through the session's upload URL; the
  // returned blob IDs can then be referenced from a draft's attachment parts.
  private async uploadAttachments(account: Account, attachments: OutboundAttachment[]): Promise<Json[]> {
    if (!account.uploadUrl) throw new PluginError("JMAP attachment upload URL is not configured.");
    const url = uploadTarget(account.uploadUrl, this.endpoint.origin, account.id);
    const uploaded: Json[] = [];
    for (const attachment of attachments) {
      const result = await requestJson(url, {
        method: "POST",
        headers: { ...this.headers, "content-type": attachment.contentType },
        body: new Uint8Array(attachment.content),
      }, this.options.fetcher);
      if (result.accountId !== undefined && id(result.accountId) !== account.id) throw malformed();
      uploaded.push({
        blobId: id(result.blobId), type: attachment.contentType, name: attachment.filename, disposition: "attachment",
      });
    }
    return uploaded;
  }

  // The server composes the MIME message from a draft, so the plugin copies only
  // routing fields, a plain text body and uploaded attachment parts. A returned draftId means the mailbox
  // still holds that draft; outbound retry paths can destroy it instead of
  // duplicating the message, and it never appears in the user's Sent folder as a
  // duplicate copy.
  async submissionSource(messageId: string, from: string, to: string, cc?: string[], attachments?: OutboundAttachment[]): Promise<{ headers: unknown; subject?: string; draftId: string }> {
    // Body values are only materialized when the call asks for them; without this
    // option the server returns an empty `bodyValues` map and no text can be copied.
    const data = await this.requireEmail(messageId, ["id", "headers", "subject", "mailboxIds", "bodyStructure",
      "bodyValues", ...REPLY_HEADERS.map(name => `header:${name}`)], { fetchTextBodyValues: true });
    // Copying an original into a draft is a write path, so it must stay inside the
    // mailbox this provider is configured for. The caller already resolved that
    // mailbox for the reply target, so reuse it instead of re-reading the folders.
    const account = await this.getAccount();
    const mailboxes = record(data.mailboxIds);
    if (!(await this.folderIds(account)).some(folder => mailboxes[folder] === true)) throw malformed();
    // A server may refuse a draft without an explicit `from` (Mailflare reports
    // `invalidProperties: ["from"]`), so the host-configured sender is always set;
    // the original message's own From is never copied into the reply.
    // The resolved reply target is set explicitly: a server may send the draft it
    // already holds instead of the routing fields, and it requires a recipient.
    const compose: Json = { from: [{ email: from }], to: [{ email: to }] };
    for (const key of COMPOSE_KEYS) {
      const value = data[key];
      if (value !== undefined && value !== null) compose[key] = value;
    }
    // An explicit Cc list overrides anything copied from the original message:
    // the caller has already checked every address against the recipient policy.
    if (cc?.length) compose.cc = cc.map(email => ({ email }));
    // Threading is carried by the reply headers, not by any keyword: a server that
    // accepts them on a draft keeps the reply in the original's conversation, and
    // a server that ignores them simply sends an unthreaded message.
    const thread = replyThreadHeaders(data);
    if (thread.inReplyTo.length) compose.inReplyTo = thread.inReplyTo;
    if (thread.references.length) compose.references = thread.references;
    const structure = record(data.bodyStructure);
    if (!textPart(structure)) throw new PluginError("Original email body is not plain text.");
    const partId = optionalString(structure.partId);
    const values = record(data.bodyValues);
    const value = partId === undefined ? undefined : record(values[partId]).value;
    if (typeof value !== "string") throw new PluginError("Original email body is unavailable.");
    const outbound = await this.getOutboundAccount();
    const identityId = await this.requireSubmissionCapability(outbound, from);
    compose.bodyValues = { b1: { value } };
    compose.textBody = [{ partId: "b1", type: optionalString(structure.type) ?? "text/plain" }];
    compose.htmlBody = [];
    if (attachments?.length) compose.attachments = await this.uploadAttachments(outbound, attachments);
    const drafts = await this.sendMailbox(outbound);
    compose.mailboxIds = { [drafts]: true };
    // The drafts mailbox's role already marks the message; a server that keeps an
    // explicit `$draft` keyword may refuse to submit a draft it re-evaluates.
    compose.keywords = { $seen: true };
    const draft = await this.call(outbound, "Email/set", { create: { d: compose } });
    const created = record(record(draft.created).d);
    if (Object.keys(record(draft.notCreated)).length || !created.id) throw new PluginError("JMAP draft creation failed.");
    const draftId = id(created.id);
    this.rememberDraftIdentity(outbound.id, draftId, from, identityId);
    return { headers: replyThread(data), subject: optionalString(data.subject), draftId };
  }

  // New mail has no original to copy, so the plugin supplies only routing fields,
  // the plain text body and uploaded attachments; the server still owns MIME composition and the RFC Message-ID.
  async submissionDraft(letter: { from: string; to: string; subject: string; text: string; cc?: string[]; attachments?: OutboundAttachment[] }): Promise<string> {
    const account = await this.getOutboundAccount();
    const identityId = await this.requireSubmissionCapability(account, letter.from);
    const compose: Json = {
      from: [{ email: letter.from }],
      to: [{ email: letter.to }],
      subject: letter.subject,
      bodyValues: { b1: { value: letter.text } },
      textBody: [{ partId: "b1", type: "text/plain" }],
      htmlBody: [],
      mailboxIds: { [await this.sendMailbox(account)]: true },
      keywords: { $seen: true },
    };
    if (letter.cc?.length) compose.cc = letter.cc.map(email => ({ email }));
    if (letter.attachments?.length) compose.attachments = await this.uploadAttachments(account, letter.attachments);
    const draft = await this.call(account, "Email/set", { create: { d: compose } });
    const created = record(record(draft.created).d);
    if (Object.keys(record(draft.notCreated)).length || !created.id) throw new PluginError("JMAP draft creation failed.");
    const draftId = id(created.id);
    this.rememberDraftIdentity(account.id, draftId, letter.from, identityId);
    return draftId;
  }

  // The outbound RFC Message-ID is chosen by the server, so it stays unknown here.
  // `onSuccessDestroyOriginal` destroys the draft, so the server may report the
  // submission's own replacement email rather than the draft it replaced; matching
  // the draft ID would then reject a real submission. Only existence, identity and
  // a final undoStatus can be verified, and anything else stays unproven.
  async submit(messageId: string, sender?: string): Promise<string> {
    const account = await this.getOutboundAccount();
    // The identity lookup happens before the submission exists, so a failure
    // here is still definite and retrying cannot duplicate a delivery.
    const identityId = this.takeDraftIdentity(account.id, messageId, sender)
      ?? await this.requireSubmissionCapability(account, sender);
    // Once `EmailSubmission/set` leaves the client, a timeout, TLS reset, gateway
    // error or unparsable response cannot prove whether the server accepted it.
    // Keep that outcome open instead of reporting a definite failure whose retry
    // would create a second delivery.
    const unknownOutcome = () => new PluginError("JMAP submission outcome is unknown; check the Sent mailbox.");
    let submissionId: string;
    let undoStatus: unknown;
    try {
      const result = await this.call(account, "EmailSubmission/set", {
        create: { s: { emailId: messageId, identityId } },
        onSuccessDestroyOriginal: true,
      }, true);
      const created = submissionObject(submissionObject(result.created).s);
      // An explicit notCreated entry is a proven refusal; a created object that
      // carries no id still cannot prove the submission was not delivered.
      if (Object.keys(submissionObject(result.notCreated)).length) throw new PluginError("JMAP submission failed.");
      if (!created.id) throw unknownOutcome();
      submissionId = id(created.id);
      undoStatus = created.undoStatus;
    } catch (error) {
      if (error instanceof UnprovenRequestError) throw unknownOutcome();
      throw error;
    }
    if (undoStatus === "final") return submissionId;
    if (undoStatus === "canceled") throw new PluginError("JMAP submission failed.");
    // A conforming server only reports pending/final/canceled; any other value
    // cannot prove the send failed either, so it stays unproven like a missing one.
    if (undoStatus !== undefined && undoStatus !== "pending") throw unknownOutcome();
    // A server that returns no undoStatus, or reports a pending send, is confirmed
    // only by a later read; servers that drop finished submissions stay unproven.
    let item: Json | undefined;
    try {
      const stored = await this.call(account, "EmailSubmission/get", {
        ids: [submissionId], properties: ["id", "undoStatus"],
      }, true);
      [item] = array(stored.list).map(submissionObject);
    } catch {
      // The submission already exists at this point, so no confirmation-read
      // failure (gateway error, method-level error, oversized response) can
      // prove it was not delivered.
      throw unknownOutcome();
    }
    if (item === undefined || item.id !== submissionId) throw unknownOutcome();
    // `canceled` is a settled negative outcome; only `final` proves the send.
    if (item.undoStatus === "canceled") throw new PluginError("JMAP submission failed.");
    if (item.undoStatus !== "final") throw unknownOutcome();
    return submissionId;
  }

  async inspect(messageId: string): Promise<Message> {
    return summary(await this.requireEmail(messageId, SUMMARY_PROPERTIES));
  }

  async body(messageId: string, format: "text" | "html"): Promise<string> {
    const key = format === "html" ? "htmlBody" : "textBody";
    const message = await this.requireEmail(messageId, ["id", key, "bodyValues"], {
      [format === "html" ? "fetchHTMLBodyValues" : "fetchTextBodyValues"]: true,
    });
    const values = record(message.bodyValues);
    return array(message[key]).map(record).map((part) => {
      // JMAP may include non-text inline parts (e.g. images) in these lists.
      if (part.type !== "text/plain" && part.type !== "text/html") return "";
      const partId = part.partId;
      if (typeof partId !== "string" || !partId || !Object.hasOwn(values, partId)) throw malformed();
      const value = record(values[partId]);
      if (value.isTruncated === true) throw new PluginError("JMAP returned a truncated message body.");
      if (typeof value.value !== "string") throw malformed();
      // The htmlBody representation may contain plain text; do not treat it as markup.
      if (format === "html" && part.type === "text/plain") {
        return `<pre>${value.value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</pre>`;
      }
      if (format === "text" && part.type !== "text/plain") return "";
      return value.value;
    }).filter(Boolean).join("\n");
  }

  async download(messageId: string, attachment: Attachment, maxBytes: number): Promise<Buffer> {
    const account = await this.getAccount();
    if (!account.downloadUrl) throw new PluginError("JMAP attachment download URL is not configured.");
    const item = await this.requireEmail(messageId, ["id", "attachments"]);
    const part = parts(item).find((candidate) => candidate.attachment.attachmentSelector === attachment.attachmentSelector);
    if (!part || part.attachment.filename !== attachment.filename ||
        part.attachment.contentType !== attachment.contentType || part.attachment.size !== attachment.size) {
      throw new PluginError("JMAP attachment selection no longer matches the message.");
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || part.attachment.size > maxBytes) {
      throw new PluginError("JMAP attachment exceeds the byte limit.");
    }
    const url = downloadTarget(account.downloadUrl, this.endpoint.origin, account.id, part.blobId);
    return requestBytes(url, { method: "GET", headers: this.headers }, maxBytes, this.options.fetcher);
  }
}
