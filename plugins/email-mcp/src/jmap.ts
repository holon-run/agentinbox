import { createHash } from "node:crypto";
import {
  type Attachment, type JmapSync, type Json, type Message, type Page, type Provider,
  PluginError, record, requestBytes, requestJson, secureUrl,
} from "./provider";

const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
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
  maxObjectsInGet?: number;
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

const malformed = () => new PluginError("JMAP returned an invalid response.");
const invalidCursor = () => new PluginError("Invalid JMAP cursor for this mailbox.");

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw malformed();
  return value;
}

// Also accept Mailflare's URI-unreserved "~" separator in otherwise RFC 8620 IDs.
function isId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_~-]{1,255}$/.test(value);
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

export class Jmap implements Provider {
  private readonly endpoint: URL;
  private readonly headers: { authorization: string };
  private accountPromise?: Promise<Account>;

  constructor(
    token: string,
    private readonly mailbox: string,
    private readonly options: { endpoint: string; accountId?: string; downloadUrl?: string; fetcher?: typeof fetch },
  ) {
    this.endpoint = secureUrl(options.endpoint);
    this.headers = { authorization: `Bearer ${token}` };
    if (options.accountId !== undefined && !isId(options.accountId)) {
      throw new PluginError("Invalid configured JMAP account ID.");
    }
  }

  private getAccount(): Promise<Account> {
    this.accountPromise ??= this.discoverAccount().catch((error: unknown) => {
      this.accountPromise = undefined;
      throw error;
    });
    return this.accountPromise;
  }

  private async discoverAccount(): Promise<Account> {
    const { accountId, downloadUrl, fetcher } = this.options;
    // Explicit account + API URL supports deployments whose API accepts POST only.
    if (accountId !== undefined) return { api: this.endpoint, id: accountId, downloadUrl };

    // Otherwise the configured endpoint is the Session URL (often /.well-known/jmap).
    // The transport rejects redirects, and any discovered URL used with OAuth must match this origin.
    const session = await requestJson(this.endpoint, { method: "GET", headers: this.headers }, fetcher);
    const account = id(record(session.primaryAccounts)[MAIL]);
    const capabilities = record(record(record(session.accounts)[account]).accountCapabilities);
    if (!Object.hasOwn(capabilities, MAIL)) throw new PluginError("JMAP account does not support mail.");
    const maxObjects = record(record(session.capabilities)[CORE]).maxObjectsInGet;
    const maxObjectsInGet = uint(maxObjects);
    if (!maxObjectsInGet) throw malformed();
    return {
      api: pinnedUrl(session.apiUrl, this.endpoint.origin),
      id: account,
      maxObjectsInGet,
      downloadUrl: downloadUrl ?? optionalString(session.downloadUrl),
    };
  }

  private async call(account: Account, method: string, args: Json): Promise<Json> {
    const response = await requestJson(account.api, {
      method: "POST",
      headers: { ...this.headers, "content-type": "application/json" },
      body: JSON.stringify({ using: [CORE, MAIL], methodCalls: [[method, { ...args, accountId: account.id }, "a"]] }),
    }, this.options.fetcher);
    const responses = array(response.methodResponses);
    const entry = array(responses[0]);
    if (responses.length !== 1 || entry.length !== 3 || entry[2] !== "a") throw malformed();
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

  private async mailboxId(account: Account): Promise<string> {
    const result = await this.call(account, "Mailbox/get", { ids: null, properties: ["id", "name", "role"] });
    const mailboxes = array(result.list).map(record);
    const matches = this.mailbox.toUpperCase() === "INBOX"
      ? mailboxes.filter((item) => item.role === "inbox")
      : mailboxes.filter((item) => item.id === this.mailbox);
    if (!matches.length) matches.push(...mailboxes.filter((item) => item.name === this.mailbox));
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
    const folder = await this.mailboxId(await this.getAccount());
    if (record(data.mailboxIds)[folder] !== true) throw malformed();
    // Some servers expose only named raw fields. Never replace a present header
    // list: outbound validation must still see duplicates and malformed values.
    const headers = data.headers ?? REPLY_HEADERS.flatMap(name => {
      const value = data[`header:${name}`];
      return value == null ? [] : [{ name, value }];
    });
    return { headers, subject: optionalString(data.subject) };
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
