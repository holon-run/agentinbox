import { createHash, randomUUID } from "node:crypto";
import { intArg, InvalidParams, nonEmpty, onlyKeys, record, stringArg, type RecordValue } from "./common";
import { MESSAGE_EVENT, type ConnectionState, type LiveFeed, type Outbound } from "./feishu";

const MENTIONS = "feishu.mentions";
const CHAT = "feishu.chat.messages";
const HOLON_INBOX = "io.holon.inbox";
const FEISHU_META = "io.holon.feishu";
const label = { type: "string", minLength: 1 };
const interval = { type: "integer", minimum: 1, maximum: 60, default: 10 };
const baseline = "A null cursor starts at the current live buffer tail. Non-null cursors resume within this process only; no upstream replay.";
const payloadSchema = {
  type: "object", required: ["eventType", "chatId", "messageId", "message"],
  properties: { eventType: { const: MESSAGE_EVENT }, chatId: label, messageId: label, message: { type: "object" }, sender: { type: "object" } },
};

export const eventDescriptors = [
  {
    name: MENTIONS,
    description: `Live messages that mention the provided openId or the current bot. ${baseline}`,
    inputSchema: { type: "object", additionalProperties: false, properties: { openId: label, chatId: label, pollIntervalSecs: interval } },
    payloadSchema,
    delivery: ["poll"],
  },
  {
    name: CHAT,
    description: `Live messages in one chat, a chat allowlist, or explicitly all visible chats. ${baseline}`,
    inputSchema: {
      type: "object", additionalProperties: false,
      oneOf: [{ required: ["chatId"] }, { required: ["chatIds"] }, { required: ["allChats"] }],
      properties: {
        chatId: label, chatIds: { type: "array", minItems: 1, uniqueItems: true, items: label }, allChats: { const: true },
        eventTypes: { type: "array", minItems: 1, maxItems: 1, items: { const: MESSAGE_EVENT } }, pollIntervalSecs: interval,
      },
    },
    payloadSchema,
    delivery: ["poll"],
  },
];

export function isEventName(value: string) {
  return value === MENTIONS || value === CHAT;
}

interface LiveMessage {
  eventId: string;
  chatId: string;
  messageId: string;
  message: RecordValue;
  sender?: RecordValue;
  mentionIds: string[];
  text: string;
  timestampMs: number;
}

function normalize(event: unknown, receivedAt: number): LiveMessage | undefined {
  const raw = record(event);
  const body = record(raw?.event) ?? raw;
  const message = record(body?.message);
  const chatId = nonEmpty(message?.chat_id);
  const messageId = nonEmpty(message?.message_id);
  if (!message || !chatId || !messageId) return undefined;
  const eventKey = nonEmpty(raw?.event_id) ?? nonEmpty(record(raw?.header)?.event_id);
  const mentionIds = (Array.isArray(message.mentions) ? message.mentions : []).flatMap((entry) => {
    const id = nonEmpty(record(record(entry)?.id)?.open_id);
    return id ? [id] : [];
  });
  let text: string | undefined;
  try {
    const parsed: unknown = JSON.parse(typeof message.content === "string" ? message.content : "");
    text = nonEmpty(record(parsed)?.text);
  } catch {
    // Not all upstream content is text.
  }
  const timestampMs = typeof message.create_time === "string" && /^\d+$/.test(message.create_time)
    ? new Date(Number(message.create_time)).getTime() : NaN;
  return {
    eventId: eventKey ? `feishu:event:${eventKey}` : `feishu:message:${messageId}`,
    chatId, messageId, message, sender: record(body?.sender), mentionIds,
    text: (text ?? `Feishu ${nonEmpty(message.message_type) ?? "chat"} message`).replace(/\s+/g, " ").trim().slice(0, 300),
    timestampMs: Number.isFinite(timestampMs) ? timestampMs : receivedAt,
  };
}

interface Cursor {
  epoch: string;
  scope: string;
  sequence: number;
  gap: number;
}

function parseCursor(value: unknown): Cursor | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new InvalidParams("Invalid Feishu cursor.");
  }
  try {
    const parsed = record(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
    const { epoch, scope, sequence, gap } = parsed ?? {};
    if (typeof epoch !== "string" || typeof scope !== "string" ||
        typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 0 ||
        typeof gap !== "number" || !Number.isSafeInteger(gap) || gap < 0) throw new Error();
    return { epoch, scope, sequence, gap };
  } catch {
    throw new InvalidParams("Invalid Feishu cursor.");
  }
}

export class FeishuEvents {
  private readonly epoch = randomUUID();
  private readonly buffer: Array<{ sequence: number; event: LiveMessage }> = [];
  private readonly ids = new Set<string>();
  private sequence = 0;
  private gap = 0;
  private status: ConnectionState = "connecting";
  private started = false;
  private closed = false;

  constructor(
    private readonly feed: LiveFeed,
    private readonly api: Pick<Outbound, "botOpenId">,
    private readonly capacity = 512,
    private readonly now = Date.now,
  ) {}

  private start() {
    if (this.started || this.closed) return;
    this.feed.start((raw) => {
      if (this.closed) return;
      const event = normalize(raw, this.now());
      if (!event || this.ids.has(event.eventId)) return;
      this.buffer.push({ sequence: ++this.sequence, event });
      this.ids.add(event.eventId);
      if (this.buffer.length > this.capacity) this.ids.delete(this.buffer.shift()!.event.eventId);
    }, (status) => {
      if (this.closed) return;
      if (status !== this.status && (status === "reconnecting" || status === "failed")) this.gap++;
      this.status = status;
    });
    this.started = true;
  }

  close() {
    this.closed = true;
    if (this.started) this.feed.close();
  }

  async poll(name: string, params: RecordValue) {
    const args = params.arguments === undefined ? {} : record(params.arguments);
    if (!args) throw new InvalidParams("events/poll arguments must be an object.");
    onlyKeys(args, name === MENTIONS ? ["openId", "chatId", "pollIntervalSecs"] : ["chatId", "chatIds", "allChats", "eventTypes", "pollIntervalSecs"]);
    const chatId = stringArg(args, "chatId");
    const { chatIds, allChats } = args;
    if (name === CHAT && ([chatId, chatIds, allChats].filter(v => v !== undefined).length !== 1 ||
        (allChats !== undefined && allChats !== true))) {
      throw new InvalidParams("Provide exactly one of chatId, chatIds or allChats: true.");
    }
    let allowed: Set<string> | undefined;
    if (chatIds !== undefined) {
      if (!Array.isArray(chatIds) || !chatIds.length) throw new InvalidParams("chatIds must be a non-empty array.");
      allowed = new Set();
      for (const value of chatIds) {
        const id = nonEmpty(value);
        if (!id || allowed.has(id)) throw new InvalidParams("chatIds must contain unique, non-empty chat IDs.");
        allowed.add(id);
      }
    }
    const openId = stringArg(args, "openId");
    const types = args.eventTypes;
    if (types !== undefined && (!Array.isArray(types) || types.length !== 1 || types[0] !== MESSAGE_EVENT)) {
      throw new InvalidParams(`eventTypes must be ["${MESSAGE_EVENT}"].`);
    }
    const limit = intArg(params.maxEvents, "maxEvents", 100, 1000);
    const maxAgeMs = params.maxAgeMs;
    if (maxAgeMs !== undefined && (typeof maxAgeMs !== "number" || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0)) {
      throw new InvalidParams("maxAgeMs must be a non-negative integer.");
    }
    const cutoff = maxAgeMs === undefined ? -Infinity : this.now() - maxAgeMs;
    const delay = 1000 * intArg(args.pollIntervalSecs, "pollIntervalSecs", 10, 60);
    const previous = parseCursor(params.cursor);
    // Keep the original cursor scope for single-chat and mention subscriptions.
    const selection = allowed ? [...allowed].sort() : allChats ?? chatId;
    const scope = createHash("sha256").update(JSON.stringify([name, selection, openId])).digest("base64url");
    if (previous && previous.scope !== scope) throw new InvalidParams("Feishu cursor belongs to a different event or filter.");
    if (previous?.epoch === this.epoch && (previous.sequence > this.sequence || previous.gap > this.gap)) {
      throw new InvalidParams("Feishu cursor is ahead of this process.");
    }
    this.start();
    const baselineSequence = this.sequence;
    const baselineGap = this.gap;
    const bot = name === MENTIONS ? openId ?? await this.api.botOpenId() : undefined;
    const floor = (this.buffer[0]?.sequence ?? this.sequence + 1) - 1;
    const warnings: string[] = [];
    if (this.status !== "connected") warnings.push(`live_${this.status}`);
    const reset = !!previous && previous.epoch !== this.epoch;
    if (reset) warnings.push("cursor_reset_process_restart");
    const disconnected = !reset && (previous?.gap ?? baselineGap) !== this.gap;
    if (disconnected) warnings.push("possible_disconnect_gap");
    const last = reset ? floor : previous?.sequence ?? baselineSequence;
    const overflow = last < floor;
    if (overflow) warnings.push("buffer_overflow");
    const events = [];
    let sequence = Math.max(last, floor);
    let hasMore = false;
    for (const entry of this.buffer) {
      if (entry.sequence <= sequence) continue;
      const event = entry.event;
      const mentioned = bot !== undefined && event.mentionIds.includes(bot);
      const selected = allowed ? allowed.has(event.chatId) : !chatId || event.chatId === chatId;
      if (event.timestampMs >= cutoff && selected && (name !== MENTIONS || mentioned)) {
        if (events.length === limit) {
          hasMore = true;
          break;
        }
        events.push({
          eventId: event.eventId,
          name,
          timestamp: new Date(event.timestampMs).toISOString(),
          data: { eventType: MESSAGE_EVENT, chatId: event.chatId, messageId: event.messageId, message: event.message, sender: event.sender },
          _meta: { [HOLON_INBOX]: {
            subject: `Feishu message in ${event.chatId}`, groupKey: `chat:${event.chatId}`, summary: event.text,
            wakeClass: mentioned || event.message.chat_type === "p2p" ? "immediate" : "windowed",
          } },
        });
      }
      sequence = entry.sequence;
    }
    const cursor = Buffer.from(JSON.stringify({ epoch: this.epoch, scope, sequence, gap: this.gap })).toString("base64url");
    return {
      resultType: "complete", events, cursor, hasMore, truncated: reset || disconnected || overflow, nextPollMs: hasMore ? 0 : delay,
      _meta: { [FEISHU_META]: { liveStatus: this.status, warnings } },
    };
  }
}
