import { randomBytes } from "node:crypto";
import { z } from "zod";
import * as d from "./descriptors";
import type { Data } from "./owner";

export type Id = string | number;
export type Output = (frame: Data) => void;
export const record = (value: unknown): Data | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Data : undefined;
export const identifier = z.string().min(1).max(256).refine(s => Buffer.byteLength(s) <= 256);
const streamParams = z.strictObject({
  name: z.literal(d.MESSAGES_EVENT),
  arguments: z.strictObject({
    chatIds: z.array(identifier).min(1).max(d.MAX_CHAT_IDS).refine(ids => new Set(ids).size === ids.length).optional(),
  }).optional(),
  cursor: z.string().max(256).regex(/^[A-Za-z0-9_-]+$/).nullish(),
  heartbeatMs: z.int().min(d.MIN_HEARTBEAT_MS).max(d.MAX_HEARTBEAT_MS).default(d.DEFAULT_HEARTBEAT_MS),
  maxAgeMs: z.int().nonnegative().optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});
const cursorSchema = z.tuple([z.literal(d.CURSOR_VERSION), z.literal(d.CURSOR_SCOPE_TAG),
  z.string().regex(/^[0-9a-f]{32}$/), z.int().nonnegative(), z.int().nonnegative()]);

export class Fault extends Error {
  constructor(message: string, readonly code = "INVALID_ARGUMENTS", readonly retryable = false) { super(message); }
  frame(id: Id) {
    const invalid = this.code === "INVALID_ARGUMENTS";
    return { jsonrpc: "2.0", id, error: { code: invalid ? -32602 : -32000, message: this.message,
      data: { schemaVersion: 1, code: this.code, retryable: this.retryable, scope: invalid ? "subscription" : "host" } } };
  }
}

function decode(cursor: string) {
  try {
    const bytes = Buffer.from(cursor, "base64url");
    const value = cursorSchema.parse(JSON.parse(bytes.toString()));
    if (Buffer.from(JSON.stringify(value)).toString("base64url") === cursor) return value;
  } catch { /* malformed or incompatible */ }
  throw new Fault("Invalid WeCom cursor.");
}

type Stream = { chatIds?: string[]; heartbeatMs: number; due?: number; previous?: z.infer<typeof cursorSchema> };

export class Streams {
  private epoch = randomBytes(16).toString("hex");
  private sequence = 0;
  private readonly seen = new Set<string>();
  private readonly streams = new Map<Id, Stream>();
  constructor(private readonly emit: Output) {}
  get size() { return this.streams.size; }
  diagnostics() { return { epoch: this.epoch, streams: this.size, seenWindow: this.seen.size, messageCount: this.sequence }; }
  add(id: Id, params: Data) {
    const result = streamParams.safeParse(params);
    if (!result.success || this.size >= d.MAX_STREAMS || this.streams.has(id)) throw new Fault("Invalid or duplicate stream.");
    const { arguments: args, heartbeatMs, cursor } = result.data;
    this.streams.set(id, { chatIds: args?.chatIds, heartbeatMs, previous: cursor ? decode(cursor) : undefined });
  }
  cancel(id: Id) { this.streams.delete(id); }
  fail(error: Fault) {
    for (const id of this.streams.keys()) this.emit(error.frame(id));
    this.streams.clear();
  }
  private notify(id: Id, kind: string, data: Data, hints?: Data) {
    const cursor = Buffer.from(JSON.stringify([d.CURSOR_VERSION, d.CURSOR_SCOPE_TAG, this.epoch, this.sequence, Date.now()])).toString("base64url");
    this.emit({ jsonrpc: "2.0", method: `notifications/events/${kind}`, params: { ...data, cursor,
      _meta: { [d.SUBSCRIPTION_ID_META_KEY]: id, ...(hints && { [d.INBOX_HINTS_META_KEY]: hints }) } } });
  }
  activate() {
    for (const [id, stream] of this.streams) {
      if (stream.due !== undefined) continue;
      const p = stream.previous;
      stream.due = Date.now() + stream.heartbeatMs;
      this.notify(id, "active", { heartbeatMs: stream.heartbeatMs, truncated: !!p && (p[2] !== this.epoch || p[3] !== this.sequence) });
    }
  }
  tick(now = Date.now()) {
    for (const [id, stream] of this.streams) {
      if (stream.due === undefined || stream.due > now) continue;
      stream.due = now + stream.heartbeatMs;
      this.notify(id, "heartbeat", {});
    }
  }
  receive(frame: unknown) {
    const body = record(record(frame)?.body);
    const msgid = identifier.safeParse(body?.msgid).data;
    const reqId = identifier.safeParse(record(record(frame)?.headers)?.req_id).data;
    if (!body || !msgid || !reqId || this.seen.has(msgid)) return;
    const userid = identifier.safeParse(record(body.from)?.userid).data;
    const chattype = body.chattype === "group" ? "group" : "single";
    const chatid = identifier.safeParse(body.chatid).data ?? (chattype === "single" && userid ? `dm:${userid}` : undefined);
    const msgtype = identifier.safeParse(body.msgtype === "event" ? record(body.event)?.eventtype : body.msgtype).data;
    if (!chatid || !msgtype) return;
    this.seen.add(msgid);
    if (this.seen.size > d.MAX_SEEN_IDS) this.seen.delete(this.seen.values().next().value!);
    this.sequence++;
    // Do not forward callback URLs, AES keys, media download URLs or the bot identifier.
    const value = record(body.text)?.content ?? record(body.voice)?.content;
    const content = typeof value === "string" ? value : undefined;
    const text = content?.replace(/\s+/g, " ").trim().slice(0, d.SUMMARY_MAX) || `WeCom ${msgtype}`;
    const date = new Date(typeof body.create_time === "number" ? body.create_time * 1000 : Date.now());
    const timestamp = Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
    const data = { eventId: msgid, msgid, msgtype, chatid, chattype, sender: { userid }, content, text,
      reply: { reqId, chatid, chattype } };
    for (const [id, stream] of this.streams) {
      if (stream.due === undefined || (stream.chatIds && !stream.chatIds.includes(chatid))) continue;
      this.notify(id, "event", { eventId: msgid, name: d.MESSAGES_EVENT, timestamp, data },
        { subject: `WeCom message in ${chatid}`, groupKey: `chat:${chatid}`, summary: text, wakeClass: "immediate" });
    }
  }
}
