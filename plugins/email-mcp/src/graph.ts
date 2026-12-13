import { type Attachment, type Json, type Message, type Page, type Provider, PluginError, record, requestBytes, requestJson } from "./provider";

const ORIGIN = "https://graph.microsoft.com";
const BASE = `${ORIGIN}/v1.0/me/`;
const ATTACHMENT_FIELDS = "id,name,contentType,size";
const MESSAGE_FIELDS = "id,conversationId,from,toRecipients,ccRecipients,subject,receivedDateTime,bodyPreview";
const DELTA_FIELDS = "id,receivedDateTime";
const INITIAL_MAX = 100;
const BUFFER_MAX = 1000;
const invalid = () => new PluginError("Invalid Microsoft Graph response or cursor.");

function id(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_+=/-]{1,2048}$/.test(value) || !/[A-Za-z0-9]/.test(value)) throw invalid();
  return value;
}

function pathId(value: unknown): string {
  return encodeURIComponent(id(value));
}

function rows(value: unknown): Json[] {
  if (!Array.isArray(value)) throw invalid();
  return value.map(record);
}

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw invalid();
  return value;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function recipient(value: unknown): string | undefined {
  if (value === undefined || value === null) return;
  return text(record(record(value).emailAddress).address);
}

function recipients(value: unknown): string[] | undefined {
  if (value === undefined) return;
  return rows(value).map(recipient).filter((address) => address !== undefined);
}

interface Candidate { id: string; date: number }

export class Graph implements Provider {
  private folder?: string;

  constructor(private readonly bearer: string, private readonly mailbox: string, private readonly fetcher = fetch) {}

  private headers(prefer?: string): Record<string, string> {
    return {
      authorization: `Bearer ${this.bearer}`,
      prefer: `IdType="ImmutableId"${prefer ? `, ${prefer}` : ""}`,
    };
  }

  private get(url: URL, prefer?: string): Promise<Json> {
    if (url.origin !== ORIGIN) throw invalid();
    return requestJson(url, { headers: this.headers(prefer) }, this.fetcher);
  }

  private url(path: string, query?: Record<string, string>): URL {
    const url = new URL(BASE + path);
    if (query) url.search = new URLSearchParams(query).toString();
    return url;
  }

  private async folderId(): Promise<string> {
    if (this.folder) return this.folder;
    // Graph accepts a well-known alias (e.g. inbox) or an opaque folder ID.
    // Resolve the canonical ID before authorizing any returned continuation.
    const configured = !this.mailbox || this.mailbox.toLowerCase() === "inbox" ? "inbox" : this.mailbox;
    const data = await this.get(this.url(`mailFolders/${pathId(configured)}`, { $select: "id" }));
    return this.folder = id(data.id);
  }

  private continuation(
    value: unknown, scope: "delta" | "attachments", expectedId: string, kind?: "next" | "delta",
  ): URL {
    if (typeof value !== "string" || !/^https:\/\//i.test(value) || value.length > 16_384 || /[\u0000-\u0020\\]/.test(value)) throw invalid();
    let url: URL;
    try { url = new URL(value); } catch { throw invalid(); }
    if (url.origin !== ORIGIN || url.username || url.password || url.hash) throw invalid();
    const pattern = scope === "delta"
      ? /^\/v1\.0\/me\/mailfolders(?:\/([^/]+)|\('([^/']+)'\))\/messages\/delta$/i
      : /^\/v1\.0\/me\/messages(?:\/([^/]+)|\('([^/']+)'\))\/attachments$/i;
    const match = pattern.exec(url.pathname);
    if (!match) throw invalid();
    let entityId: string;
    try { entityId = decodeURIComponent(match[1] ?? match[2]); } catch { throw invalid(); }
    if (entityId !== expectedId) throw invalid();

    // Graph encodes the original delta query options (including changeType)
    // into the opaque state token. Carry the original URL, not a rebuilt token.
    const used = new Set<string>();
    for (const [key, val] of url.searchParams) {
      const option = key.toLowerCase();
      if (used.has(option) || !val || /[\u0000-\u001f]/.test(val) || val === this.bearer ||
          (this.bearer.length >= 16 && val.includes(this.bearer))) throw invalid();
      if (scope === "delta") {
        if (option !== (kind === "next" ? "$skiptoken" : "$deltatoken")) throw invalid();
      } else if (option !== "$skiptoken" &&
        !(option === "$skip" && /^\d+$/.test(val)) &&
        !(option === "$top" && /^\d+$/.test(val)) &&
        !(option === "$select" && val === ATTACHMENT_FIELDS)) {
        throw invalid();
      }
      used.add(option);
    }
    if (scope === "delta" ? used.size !== 1 : !used.has("$skip") && !used.has("$skiptoken")) throw invalid();
    return url;
  }

  async poll(state: Json | undefined, initialFetchLimit: number, maxEvents: number): Promise<Page> {
    integer(maxEvents, 1);
    const folder = await this.folderId();
    if (state && state.folder !== folder) throw new PluginError("Graph cursor does not match the configured folder.");
    if (state && state.kind !== "next" && state.kind !== "delta") throw invalid();
    const url = state
      ? this.continuation(state.url, "delta", folder, state.kind as "next" | "delta")
      : this.url(`mailFolders/${pathId(folder)}/messages/delta`, {
        $select: DELTA_FIELDS, changeType: "created",
      });

    if (state?.pending !== undefined) {
      if (state.initial !== undefined || !Array.isArray(state.pending) || state.pending.length > BUFFER_MAX) throw invalid();
      const pending = state.pending.map(id);
      if (!pending.length) throw invalid();
      return this.emit(folder, url, state.kind as "next" | "delta", pending, maxEvents);
    }

    const baseline = !state || state.initial !== undefined;
    let initial = 0;
    const newest = new Map<string, number>();
    if (!state) {
      initial = integer(initialFetchLimit, 0, INITIAL_MAX);
    } else if (baseline) {
      initial = integer(state.initial, 0, INITIAL_MAX);
      if (state.kind !== "next" || !Array.isArray(state.newest) || state.newest.length > initial) throw invalid();
      for (const candidate of rows(state.newest)) {
        newest.set(id(candidate.id), integer(candidate.date, -8_640_000_000_000_000, 8_640_000_000_000_000));
      }
    }
    let data: Json;
    try {
      data = await this.get(url, "odata.maxpagesize=100");
    } catch (error) {
      if (error instanceof PluginError && error.status === 410) {
        throw new PluginError("Graph delta cursor expired. Reset the source cursor to resync.", 410);
      }
      throw error;
    }
    const next = data["@odata.nextLink"];
    const delta = data["@odata.deltaLink"];
    if ((next === undefined) === (delta === undefined)) throw invalid();
    const kind = next === undefined ? "delta" : "next";
    const checkpoint = this.continuation(next ?? delta, "delta", folder, kind);
    if (kind === "next" && checkpoint.href === url.href) throw invalid();
    const added = new Set<string>();
    for (const change of rows(data.value)) {
      const messageId = id(change.id);
      if (change["@removed"] !== undefined) {
        newest.delete(messageId);
        added.delete(messageId);
        continue;
      }
      // Graph documents folder sync artifacts even with change filtering.
      // Ignore read/unread-only stubs. A full record has no operation marker;
      // for those the server's changeType=created contract is authoritative.
      const received = text(change.receivedDateTime);
      if (change.receivedDateTime === undefined) continue;
      const time = Date.parse(received ?? "");
      if (!Number.isFinite(time)) throw invalid();
      if (baseline) {
        if (initial) newest.set(messageId, time);
      } else {
        added.add(messageId);
      }
    }

    if (baseline) {
      // Delta pages are not guaranteed to be ordered. Keep only the N newest
      // candidates; emit the bounded snapshot once a full baseline is saved.
      const candidates: Candidate[] = [...newest]
        .map(([messageId, date]) => ({ id: messageId, date }))
        .sort((a, b) => b.date - a.date || a.id.localeCompare(b.id))
        .slice(0, initial);
      if (kind === "next") {
        return { messages: [], state: { folder, url: checkpoint.href, kind, initial, newest: candidates }, hasMore: true };
      }
      return this.emit(folder, checkpoint, kind, candidates.map((candidate) => candidate.id), maxEvents);
    }
    return this.emit(folder, checkpoint, kind, [...added], maxEvents);
  }

  private async emit(folder: string, checkpoint: URL, kind: "next" | "delta", ids: string[], maxEvents: number): Promise<Page> {
    const pending = ids.slice(maxEvents);
    if (pending.length > BUFFER_MAX) throw new PluginError("Graph delta page exceeds the continuation buffer limit.");
    const messages: Message[] = [];
    for (const messageId of ids.slice(0, maxEvents)) {
      try {
        messages.push(await this.inspect(messageId));
      } catch (error) {
        // An item deleted after the delta page was generated must not pin the cursor.
        if (!(error instanceof PluginError) || error.status !== 404) throw error;
      }
    }
    return {
      messages,
      state: { folder, url: checkpoint.href, kind, ...(pending.length ? { pending } : {}) },
      hasMore: pending.length > 0 || kind === "next",
    };
  }

  async replySource(messageId: string) {
    const data = await this.get(this.url(`messages/${pathId(messageId)}`, {
      $select: "id,parentFolderId,subject,internetMessageHeaders",
    }));
    if (data.id !== messageId || data.parentFolderId !== await this.folderId()) throw invalid();
    return { headers: data.internetMessageHeaders, subject: text(data.subject) };
  }

  async inspect(messageId: string): Promise<Message> {
    const data = await this.get(this.url(`messages/${pathId(messageId)}`, { $select: MESSAGE_FIELDS }));
    if (data.id !== messageId) throw invalid();
    return {
      messageId,
      threadId: text(data.conversationId),
      from: recipient(data.from),
      to: recipients(data.toRecipients),
      cc: recipients(data.ccRecipients),
      subject: text(data.subject),
      date: text(data.receivedDateTime),
      snippet: text(data.bodyPreview),
      // hasAttachments does not count inline attachments.
      attachments: await this.attachments(messageId),
    };
  }

  private async attachments(messageId: string): Promise<Attachment[]> {
    let url = this.url(`messages/${pathId(messageId)}/attachments`, { $select: ATTACHMENT_FIELDS });
    const found = new Map<string, Attachment>();
    const seen = new Set<string>();
    for (;;) {
      if (seen.has(url.href) || seen.size === 100) throw invalid();
      seen.add(url.href);
      const data = await this.get(url);
      for (const value of rows(data.value)) {
        // Reference attachments link out to another service. The raw content
        // tool supports contained file attachments, not linked URLs or items.
        if (value["@odata.type"] !== "#microsoft.graph.fileAttachment") continue;
        const attachmentSelector = id(value.id);
        found.set(attachmentSelector, {
          attachmentSelector,
          filename: text(value.name) || "attachment",
          contentType: text(value.contentType) || "application/octet-stream",
          size: integer(value.size, 0),
        });
      }
      if (data["@odata.nextLink"] === undefined) return [...found.values()];
      url = this.continuation(data["@odata.nextLink"], "attachments", messageId);
    }
  }

  async body(messageId: string, format: "text" | "html"): Promise<string> {
    const data = await this.get(this.url(`messages/${pathId(messageId)}`, { $select: "id,body" }),
      `outlook.body-content-type="${format}"`);
    if (data.id !== messageId) throw invalid();
    const body = record(data.body);
    const content = text(body.content);
    if (text(body.contentType)?.toLowerCase() !== format || content === undefined) throw invalid();
    return content;
  }

  async download(messageId: string, attachment: Attachment, maxBytes: number): Promise<Buffer> {
    integer(maxBytes, 0);
    if (integer(attachment.size, 0) > maxBytes) throw new PluginError("Graph attachment exceeds the byte limit.");
    const url = this.url(`messages/${pathId(messageId)}/attachments/${pathId(attachment.attachmentSelector)}/$value`);
    return requestBytes(url, { headers: this.headers() }, maxBytes, this.fetcher);
  }
}
