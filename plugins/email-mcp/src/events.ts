import { createHash } from "node:crypto";
import { type PageStore } from "./poll_share";
import { InvalidParams, PluginError, record, type Attachment, type JmapSync, type Json, type Message, type Provider } from "./provider";

export const NAME = "email.message.received";
export const kinds = ["imap", "jmap", "gmail", "graph"] as const;
export type Kind = typeof kinds[number];
export interface Mailbox {
  kind: Kind;
  mailbox: string;
  scope: string;
  endpoint?: string;
  provider: Provider;
  // Set by the server that owns this account instance; absent for one-off callers.
  pages?: PageStore;
}

export const descriptor = {
  name: NAME,
  description: "Poll one host-configured email account and mailbox. Events contain metadata and a short preview, never full bodies or attachment bytes.",
  delivery: ["poll"],
  inputSchema: {
    type: "object", additionalProperties: false, required: ["provider"],
    properties: {
      provider: { enum: kinds },
      endpoint: { type: "string", description: "Optional JMAP endpoint; must equal the host's configured URL." },
      mailbox: { type: "string", default: "INBOX", description: "If supplied, must equal the host's configured mailbox." },
      initialFetchLimit: { type: "integer", minimum: 0, maximum: 100, default: 25 },
      syncMode: { enum: ["auto", "changes", "polling"], description: "JMAP only. Default auto falls back to bounded polling." },
      pollingWindow: { type: "integer", minimum: 1, maximum: 100, description: "JMAP only. Head and seen-ID window (default 25)." },
      addressAllowlist: { type: "array", maxItems: 100, items: { type: "string" }, description: "Exact sender email addresses." },
      pollIntervalSecs: { type: "integer", minimum: 1, maximum: 3600, default: 60 },
    },
  },
  payloadSchema: {
    type: "object", required: ["messageId"],
    properties: {
      messageId: { type: "string" }, threadId: { type: "string" }, from: { type: "string" },
      sync_mode: { enum: ["polling_fallback"] },
      to: { type: "array", items: { type: "string" } }, cc: { type: "array", items: { type: "string" } },
      subject: { type: "string" }, date: { type: "string" }, snippet: { type: "string" },
      attachments: { type: "array", items: {
        type: "object", required: ["attachmentSelector", "filename", "contentType", "size"],
        properties: { attachmentSelector: { type: "string" }, filename: { type: "string" }, contentType: { type: "string" }, size: { type: "integer" } },
      } },
    },
  },
};

export function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("base64url");
}

export function int(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new InvalidParams("Integer option is out of range.");
  }
  return value;
}

export function fields(value: unknown, keys: readonly string[]): Json {
  const obj = record(value);
  if (Object.keys(obj).some(k => !keys.includes(k))) throw new InvalidParams("Unsupported argument.");
  return obj;
}

const unsafeChars = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const unsafeId = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
export function goodId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 2048 && !unsafeId.test(value);
}
export function short(value: unknown, max: number): string | undefined {
  return typeof value === "string" ? value.replace(unsafeChars, " ").replace(/\s+/gu, " ").trim().slice(0, max).replace(/[\uD800-\uDBFF]$/, "") : undefined;
}
export function meta(attachment: Attachment) {
  return {
    attachmentSelector: attachment.attachmentSelector,
    filename: short(attachment.filename, 256) || "attachment",
    contentType: short(attachment.contentType, 127) || "application/octet-stream",
    size: Number.isSafeInteger(attachment.size) && attachment.size >= 0 ? attachment.size : -1,
  };
}
function sender(value: string): string {
  return (value.match(/<([^<>]+)>$/u)?.[1] ?? value).trim().toLowerCase();
}

const CURSOR_LIMIT = 48_000;
function checkpoint(raw: unknown, scope: string): Json | undefined {
  if (raw === undefined || raw === null) return undefined;
  try {
    if (typeof raw !== "string" || raw.length > CURSOR_LIMIT || !/^[\w-]+$/.test(raw)) throw new Error();
    const obj = record(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
    if (obj.v !== 1 || obj.scope !== scope) throw new Error();
    return record(obj.state);
  } catch {
    throw new InvalidParams("Email cursor is invalid or belongs to a different account, mailbox, or filter.");
  }
}

function eventMessage(item: Message) {
  const addresses = (values: string[] | undefined) => values?.slice(0, 25).flatMap(v => short(v, 254) || []);
  const date = typeof item.date === "string" ? Date.parse(item.date) : NaN;
  return {
    messageId: item.messageId,
    threadId: goodId(item.threadId) ? item.threadId : undefined,
    from: short(item.from, 254), to: addresses(item.to), cc: addresses(item.cc),
    subject: short(item.subject, 250), date: Number.isFinite(date) ? new Date(date).toISOString() : undefined,
    snippet: short(item.snippet, 280),
    attachments: item.attachments?.filter(a => goodId(a.attachmentSelector)).slice(0, 30).map(meta),
  };
}

export async function pollEvents(box: Mailbox, params: Json, now = Date.now()) {
  const args = fields(params.arguments ?? {}, Object.keys(descriptor.inputSchema.properties));
  if (args.provider !== box.kind || (args.mailbox !== undefined && args.mailbox !== box.mailbox) ||
      (args.endpoint !== undefined && (box.kind !== "jmap" || args.endpoint !== box.endpoint))) {
    throw new InvalidParams("Subscription must match the host-configured email provider, mailbox and endpoint.");
  }
  const initial = int(args.initialFetchLimit, 25, 0, 100);
  if (box.kind !== "jmap" && (args.syncMode !== undefined || args.pollingWindow !== undefined)) {
    throw new InvalidParams("syncMode and pollingWindow require JMAP.");
  }
  const syncMode = args.syncMode === undefined ? "auto" : args.syncMode;
  if (syncMode !== "auto" && syncMode !== "changes" && syncMode !== "polling") {
    throw new InvalidParams("Invalid JMAP syncMode.");
  }
  const pollingWindow = int(args.pollingWindow, 25, 1, 100);
  const nextPollMs = int(args.pollIntervalSecs, 60, 1, 3600) * 1000;
  const maxEvents = Math.min(int(params.maxEvents, 100, 0, Number.MAX_SAFE_INTEGER), 100);
  const maxAgeMs = int(params.maxAgeMs, Number.MAX_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER);
  const rawAllowlist = args.addressAllowlist ?? [];
  if (!Array.isArray(rawAllowlist) || rawAllowlist.length > 100 ||
      !rawAllowlist.every(a => typeof a === "string" && a.length <= 254 && /^[^\s<>@]+@[^\s<>@]+$/u.test(a))) {
    throw new InvalidParams("addressAllowlist must contain exact sender email addresses.");
  }
  const allow = [...new Set(rawAllowlist.map(a => a.toLowerCase()))].sort();
  const scope = digest(JSON.stringify([box.scope, allow]));
  const previous = checkpoint(params.cursor, scope);
  if (maxEvents === 0) return { resultType: "complete", events: [], cursor: typeof params.cursor === "string" ? params.cursor : null, hasMore: false, nextPollMs };
  const sync = (box.kind === "jmap" ? { syncMode, pollingWindow } : undefined) as JmapSync | undefined;
  const read = async () => {
    const page = await box.provider.poll(previous, initial, maxEvents, sync);
    // Only a page every equivalent caller can accept is shared.
    if (page.messages.length > maxEvents) throw new PluginError("Email provider exceeded the poll event limit.");
    for (const item of page.messages) {
      if (!goodId(item.messageId)) throw new PluginError("Email provider returned an invalid message ID.");
    }
    return page;
  };
  // Equivalent reads differ in nothing the provider observes. The digest keeps
  // raw cursors out of the key.
  const key = digest(JSON.stringify([box.kind, box.scope, box.mailbox, previous ?? null, initial, maxEvents, sync ?? null]));
  let page;
  try {
    page = await (box.pages ? box.pages.load(key, read) : read());
  } catch (error) {
    box.pages?.evict(key);
    throw error;
  }
  const cursor = Buffer.from(JSON.stringify({ v: 1, scope, state: page.state })).toString("base64url");
  if (cursor.length > CURSOR_LIMIT || (page.hasMore && cursor === params.cursor && !page.messages.length)) {
    box.pages?.evict(key);
    throw new PluginError("Email provider cursor exceeds limits or made no progress.");
  }
  const seen = new Set<string>();
  const events = page.messages.flatMap(item => {
    if (seen.has(item.messageId)) return [];
    seen.add(item.messageId);
    if (allow.length && (!item.from || !allow.includes(sender(item.from)))) return [];
    const data = eventMessage(item);
    if (data.date !== undefined && now - Date.parse(data.date) > maxAgeMs) return [];
    return [{
      name: NAME, eventId: `email:${box.kind}:${digest(JSON.stringify([box.scope, data.messageId]))}`,
      timestamp: data.date ?? new Date(now).toISOString(),
      data: page.syncMode ? { ...data, sync_mode: page.syncMode } : data,
      _meta: { "io.holon.inbox": {
        subject: data.subject || "New email",
        groupKey: `email:${digest(JSON.stringify([box.scope, data.threadId ?? data.messageId]))}`,
        summary: data.snippet || data.subject || "New email",
        wakeClass: "windowed",
      } },
    }];
  });
  return { resultType: "complete", events, cursor, hasMore: !!page.hasMore, nextPollMs: page.hasMore ? 0 : nextPollMs };
}
