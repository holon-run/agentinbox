import { type Attachment, type Json, type Message, type Page, type Provider, PluginError, record, requestBytes, requestJson } from "./provider";

const BASE = "https://gmail.googleapis.com/gmail/v1/users/me/";
const HISTORY_PAGE_SIZE = 100;
const INITIAL_MAX = 100;
const BODY_BYTES_MAX = 32 * 1024 * 1024;
const invalid = () => new PluginError("Invalid Gmail response or cursor.");

function id(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_=-]{1,2048}$/.test(value)) throw invalid();
  return value;
}

function historyId(value: unknown): string {
  if (typeof value !== "string" || !/^[1-9]\d{0,29}$/.test(value)) throw invalid();
  return value;
}

function list(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalid();
  return value;
}

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw invalid();
  return value;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function token(value: unknown, bearer: string): string | undefined {
  if (value === undefined) return;
  if (typeof value !== "string" || !/^[!-~]{1,8192}$/.test(value) ||
      value === bearer || (bearer.length >= 16 && value.includes(bearer))) throw invalid();
  return value;
}

function headers(part: Json, name: string): string[] {
  return list(part.headers)
    .map(record)
    .filter((header) => text(header.name)?.toLowerCase() === name)
    .map((header) => text(header.value) ?? "");
}

// Preserve display names and quoted local-parts when splitting address lists.
function addresses(values: string[]): string[] | undefined {
  if (values.length === 0) return;
  return values.flatMap((value) => {
    let start = 0;
    let quote = false;
    let comment = 0;
    let angle = false;
    const items: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const ch = value[i];
      if (ch === "\\" && (quote || comment)) { i++; continue; }
      if (ch === '"' && !comment) quote = !quote;
      if (quote) continue;
      if (ch === "(") comment++;
      if (ch === ")" && comment) comment--;
      if (comment) continue;
      if (ch === "<") angle = true;
      if (ch === ">") angle = false;
      if (ch === "," && !angle) {
        items.push(value.slice(start, i).trim());
        start = i + 1;
      }
    }
    items.push(value.slice(start).trim());
    return items.filter(Boolean);
  });
}

function parts(root: Json): Json[] {
  const pending = [root];
  const out: Json[] = [];
  while (pending.length) {
    const part = pending.pop()!;
    out.push(part);
    if (!text(part.filename)) {
      const children = list(part.parts);
      for (let i = children.length - 1; i >= 0; i--) pending.push(record(children[i]));
    }
  }
  return out;
}

function attachment(part: Json): Attachment | undefined {
  const filename = text(part.filename);
  if (!filename) return;
  const partId = text(part.partId);
  if (partId === undefined || !/^[0-9.]{0,256}$/.test(partId)) throw invalid();
  return {
    attachmentSelector: `part:${partId}`,
    filename,
    contentType: text(part.mimeType) || "application/octet-stream",
    size: integer(record(part.body).size, 0),
  };
}

function decode(data: unknown, maxBytes: number): Buffer {
  if (typeof data !== "string" || !/^[A-Za-z0-9_-]*={0,2}$/.test(data) || data.replace(/=+$/, "").length % 4 === 1) {
    throw invalid();
  }
  if (data.length > 4 * Math.ceil(maxBytes / 3)) {
    throw new PluginError("Gmail content exceeds the byte limit.");
  }
  const bytes = Buffer.from(data, "base64url");
  if (bytes.length > maxBytes) throw new PluginError("Gmail content exceeds the byte limit.");
  return bytes;
}

export class Gmail implements Provider {
  private label?: string;

  constructor(private readonly bearer: string, private readonly mailbox: string, private readonly fetcher = fetch) {}

  private url(path: string, params: Record<string, string> = {}): URL {
    const url = new URL(BASE + path);
    url.search = new URLSearchParams(params).toString();
    return url;
  }

  private init(): RequestInit {
    return { headers: { authorization: `Bearer ${this.bearer}` } };
  }

  private get(path: string, params?: Record<string, string>): Promise<Json> {
    return requestJson(this.url(path, params), this.init(), this.fetcher);
  }

  private async labelId(): Promise<string> {
    if (this.label) return this.label;
    const name = this.mailbox || "INBOX";
    if (name.toUpperCase() === "INBOX") return "INBOX";
    const labels = list((await this.get("labels")).labels).map(record);
    // Prefer an exact ID, then an exact display name (which can contain `/`).
    const match = labels.find((label) => label.id === name) ?? labels.find((label) => label.name === name);
    if (!match) throw new PluginError("Configured Gmail label was not found.");
    return this.label = id(match.id);
  }

  async poll(state: Json | undefined, initialFetchLimit: number, maxEvents: number): Promise<Page> {
    integer(maxEvents, 1);
    const label = await this.labelId();
    if (!state) {
      const initial = integer(initialFetchLimit, 0, INITIAL_MAX);
      // Capture the history checkpoint *before* listing the current snapshot.
      const start = historyId((await this.get("profile")).historyId);
      state = initial ? { label, start, remaining: initial } : { label, start };
      if (!initial) return { messages: [], state, hasMore: false };
    }
    if (state.label !== label) throw new PluginError("Gmail cursor does not match the configured label.");
    const start = historyId(state.start);
    const pageToken = token(state.pageToken, this.bearer);
    if (state.remaining !== undefined) {
      const remaining = integer(state.remaining, 1, INITIAL_MAX);
      const size = Math.min(remaining, maxEvents);
      const data = await this.get("messages", {
        labelIds: label,
        // A configured SPAM/TRASH label should work without including those
        // folders when watching INBOX or an ordinary label.
        ...(label === "SPAM" || label === "TRASH" ? { includeSpamTrash: "true" } : {}),
        maxResults: String(size),
        ...(pageToken ? { pageToken } : {}),
      });
      const entries = list(data.messages).map((value) => id(record(value).id));
      if (entries.length > size) throw invalid();
      const next = token(data.nextPageToken, this.bearer);
      if (next && next === pageToken) throw invalid();
      const pending = remaining - entries.length;
      return {
        messages: await this.inspectAll(entries),
        state: next && pending ? { label, start, remaining: pending, pageToken: next } : { label, start },
        hasMore: true, // Immediately catch up from the pre-snapshot checkpoint.
      };
    }
    const resumeId = state.resumeId === undefined ? undefined : historyId(state.resumeId);
    const consumed = resumeId ? integer(state.consumed, 0) : 0;
    let data: Json;
    try {
      data = await this.get("history", {
        startHistoryId: start, labelId: label, historyTypes: "messageAdded",
        maxResults: String(HISTORY_PAGE_SIZE), ...(pageToken ? { pageToken } : {}),
      });
    } catch (error) {
      if (error instanceof PluginError && error.status === 404) {
        throw new PluginError("Gmail history cursor expired. Reset the source cursor to resync.", 404);
      }
      throw error;
    }
    const next = token(data.nextPageToken, this.bearer);
    if (next && next === pageToken) throw invalid();
    const entries = list(data.history).map(record);
    const end = historyId(data.historyId);
    let previous = BigInt(start);
    for (const entry of entries) {
      const current = BigInt(historyId(entry.id));
      if (current <= previous || current > BigInt(end)) throw invalid();
      previous = current;
    }
    if (BigInt(end) < BigInt(start)) throw invalid();
    const first = resumeId ? entries.findIndex((entry) => entry.id === resumeId) : 0;
    if (first < 0) throw new PluginError("Gmail history continuation changed. Reset the source cursor to resync.");
    const ids: string[] = [];
    for (let i = first; i < entries.length; i++) {
      const entry = entries[i];
      const added = list(entry.messagesAdded);
      const offset = i === first ? consumed : 0;
      if (offset > added.length) throw invalid();
      for (let j = offset; j < added.length; j++) {
        if (ids.length === maxEvents) {
          // Keep the original start and page token until every member of this
          // history page is consumed, including when a single record spans calls.
          return {
            messages: await this.inspectAll(ids),
            state: { label, start, ...(pageToken ? { pageToken } : {}), resumeId: entry.id, consumed: j },
            hasMore: true,
          };
        }
        ids.push(id(record(record(added[j]).message).id));
      }
    }
    return {
      messages: await this.inspectAll(ids),
      state: next ? { label, start, pageToken: next } : { label, start: end },
      hasMore: Boolean(next),
    };
  }

  private async inspectAll(ids: string[]): Promise<Message[]> {
    const messages: Message[] = [];
    for (const messageId of ids) {
      try {
        messages.push(await this.inspect(messageId));
      } catch (error) {
        // A message can be permanently deleted after listing it or its history.
        if (!(error instanceof PluginError) || error.status !== 404) throw error;
      }
    }
    return messages;
  }

  private async full(messageId: string): Promise<Json> {
    const data = await this.get(`messages/${id(messageId)}`, { format: "full" });
    if (data.id !== messageId) throw invalid();
    return data;
  }

  async replySource(messageId: string) {
    const data = await this.get(`messages/${id(messageId)}`, { format: "metadata" });
    if (data.id !== messageId || !list(data.labelIds).includes(await this.labelId())) throw invalid();
    return { headers: record(data.payload).headers };
  }

  async inspect(messageId: string): Promise<Message> {
    const data = await this.full(messageId);
    const root = record(data.payload);
    const time = typeof data.internalDate === "string" && /^\d{1,15}$/.test(data.internalDate)
      ? new Date(Number(data.internalDate)) : undefined;
    return {
      messageId,
      threadId: text(data.threadId),
      from: headers(root, "from")[0],
      to: addresses(headers(root, "to")),
      cc: addresses(headers(root, "cc")),
      subject: headers(root, "subject")[0],
      date: time && Number.isFinite(time.getTime()) ? time.toISOString() : headers(root, "date")[0],
      snippet: text(data.snippet),
      attachments: parts(root).map(attachment).filter((value) => value !== undefined),
    };
  }

  private async content(messageId: string, part: Json, maxBytes: number): Promise<Buffer> {
    const body = record(part.body);
    const size = integer(body.size, 0);
    if (size > maxBytes) throw new PluginError("Gmail content exceeds the byte limit.");
    let encoded = body.data ?? (size === 0 ? "" : undefined);
    if (body.attachmentId !== undefined) {
      const url = this.url(`messages/${id(messageId)}/attachments/${id(body.attachmentId)}`);
      // Gmail returns base64url in JSON rather than a raw byte stream.
      const raw = await requestBytes(url, this.init(), 4 * Math.ceil(size / 3) + 4096, this.fetcher);
      let data: Json;
      try { data = record(JSON.parse(raw.toString("utf8"))); } catch { throw invalid(); }
      if (integer(data.size, 0) > maxBytes) throw new PluginError("Gmail content exceeds the byte limit.");
      if (data.size !== size) throw invalid();
      encoded = data.data ?? (size === 0 ? "" : undefined);
    }
    const bytes = decode(encoded, maxBytes);
    if (bytes.length !== size) throw invalid();
    return bytes;
  }

  async body(messageId: string, format: "text" | "html"): Promise<string> {
    const root = record((await this.full(messageId)).payload);
    const part = parts(root).find((candidate) =>
      !text(candidate.filename) &&
      candidate.mimeType === (format === "text" ? "text/plain" : "text/html") &&
      !headers(candidate, "content-disposition").some((value) => /^\s*attachment\b/i.test(value)));
    if (!part) return "";
    const bytes = await this.content(messageId, part, BODY_BYTES_MAX);
    const charset = headers(part, "content-type")[0]?.match(/;\s*charset\s*=\s*"?([^";\s]+)/i)?.[1];
    if (charset) {
      try { return new TextDecoder(charset).decode(bytes); } catch { /* Unknown charset: use UTF-8. */ }
    }
    return bytes.toString("utf8");
  }

  async download(messageId: string, selected: Attachment, maxBytes: number): Promise<Buffer> {
    integer(maxBytes, 0);
    const root = record((await this.full(messageId)).payload);
    const part = parts(root).find((candidate) => attachment(candidate)?.attachmentSelector === selected.attachmentSelector);
    if (!part) throw new PluginError("Gmail attachment was not found.");
    return this.content(messageId, part, maxBytes);
  }
}
