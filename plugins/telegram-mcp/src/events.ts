import { createHash } from "node:crypto";
import { BotApiError, record, type RecordValue, type TelegramBotApi } from "./bot_api";

export const EVENT_NAME = "telegram.bot.updates";

export class InvalidParams extends Error {}

export const EVENT_DESCRIPTOR = {
  name: EVENT_NAME,
  description: "Poll one Telegram bot's unconfirmed queue. A null cursor consumes the pending queue (not chat history). Use one shared collector per bot; only a persisted returned cursor may acknowledge upstream updates.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      allowedUpdates: { type: "array", items: { type: "string", minLength: 1 } },
      chatId: { anyOf: [{ type: "string", minLength: 1 }, { type: "integer" }] },
      botUsername: { type: "string", pattern: "^@?[A-Za-z0-9_]+$" },
      pollIntervalSecs: { type: "integer", minimum: 1, maximum: 60, default: 10 },
    },
  },
  payloadSchema: {
    type: "object",
    required: ["updateId", "updateType", "update"],
    properties: {
      updateId: { type: "integer" },
      updateType: { type: "string" },
      chatId: { type: "string" },
      messageId: { type: "integer" },
      messageThreadId: { type: "integer" },
      update: { type: "object" },
    },
  },
  delivery: ["poll"],
};

const RETENTION_MS = 24 * 60 * 60 * 1000;

export function isPositiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isChatId(value: unknown): value is string | number {
  return (typeof value === "string" && value.trim().length > 0) || Number.isSafeInteger(value);
}

export function nonNegative(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new InvalidParams(`${field} must be a non-negative integer.`);
  }
  return value;
}

function options(args: RecordValue) {
  const { allowedUpdates = [], chatId, botUsername, pollIntervalSecs = 10 } = args;
  if (Object.keys(args).some((key) => !Object.hasOwn(EVENT_DESCRIPTOR.inputSchema.properties, key))) {
    throw new InvalidParams("Unsupported event argument.");
  }
  if (!Array.isArray(allowedUpdates) || !allowedUpdates.every((kind) => typeof kind === "string" && /^[a-z][a-z0-9_]*$/.test(kind))) {
    throw new InvalidParams("allowedUpdates must contain Telegram update types.");
  }
  if (chatId !== undefined && !isChatId(chatId)) throw new InvalidParams("Invalid chatId.");
  if (botUsername !== undefined && (typeof botUsername !== "string" || !/^@?[A-Za-z0-9_]+$/.test(botUsername))) {
    throw new InvalidParams("Invalid botUsername.");
  }
  const secs = nonNegative(pollIntervalSecs, "pollIntervalSecs")!;
  if (secs < 1 || secs > 60) throw new InvalidParams("pollIntervalSecs must be between 1 and 60.");
  return {
    allowedUpdates: [...new Set<string>(allowedUpdates)].sort(),
    chatId: chatId === undefined ? undefined : String(chatId),
    botUsername: (botUsername as string | undefined)?.replace(/^@/, "").toLowerCase(),
    nextPollMs: secs * 1000,
  };
}

function checkpoint(raw: unknown, scope: string) {
  // An empty string is the "no checkpoint" cursor a legacy client echoes back, so accepting
  // it keeps that round trip symmetric; newer polls simply omit the cursor.
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || raw.length > 256 || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw new InvalidParams("Invalid Telegram cursor.");
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!Array.isArray(parsed)) throw new Error();
    const [version, cursorScope, id, observedAt] = parsed;
    if (version !== 1 || cursorScope !== scope || !isPositiveId(id) || id === Number.MAX_SAFE_INTEGER ||
        !Number.isSafeInteger(observedAt) || observedAt < 0 || parsed.length !== 4) {
      throw new Error();
    }
    return { id: id as number, observedAt: observedAt as number };
  } catch {
    throw new InvalidParams("Invalid Telegram cursor or cursor belongs to a different bot or filter.");
  }
}

function normalize(update: RecordValue, updateId: number, botId: string, username: string | undefined, now: number) {
  const updateType = Object.keys(update).find((key) => key !== "update_id" && record(update[key])) ?? "unknown";
  const payload = record(update[updateType]) ?? {};
  const message = record(payload.message) ?? payload;
  const chat = record(message.chat);
  const chatId = isChatId(chat?.id) ? String(chat.id) : undefined;
  const messageId = isPositiveId(message.message_id) ? message.message_id : undefined;
  const messageThreadId = isPositiveId(message.message_thread_id) ? message.message_thread_id : undefined;
  const text = typeof message.text === "string" ? message.text : typeof message.caption === "string" ? message.caption : undefined;
  const entities = message.text !== undefined ? message.entities : message.caption_entities;
  const mentioned = username !== undefined && text !== undefined && (
    Array.isArray(entities)
      ? entities.some((value) => {
        const entity = record(value);
        return entity?.type === "mention" && typeof entity.offset === "number" && typeof entity.length === "number" &&
          text.slice(entity.offset, entity.offset + entity.length).toLowerCase() === `@${username}`;
      })
      : new RegExp(`(^|[^A-Za-z0-9_@])@${username}(?![A-Za-z0-9_])`, "i").test(text)
  );
  // An old callback's embedded message is not the time of the callback.
  const date = updateType === "edited_message" || updateType === "edited_channel_post" || updateType === "edited_business_message"
    ? payload.edit_date : payload.date;
  const timestampMs = typeof date === "number" && Number.isFinite(date) && date > 0 && date < 8.64e12
    ? date * 1000 : now;
  return {
    eventId: `telegram:${botId}:${updateId}`,
    name: EVENT_NAME,
    timestamp: new Date(timestampMs).toISOString(),
    data: {
      updateId, updateType,
      ...(chatId === undefined ? {} : { chatId }),
      ...(messageId === undefined ? {} : { messageId }),
      ...(messageThreadId === undefined ? {} : { messageThreadId }),
      update,
    },
    _meta: {
      "io.holon.inbox": {
        subject: `Telegram ${updateType}`,
        ...(chatId === undefined ? {} : { groupKey: `chat:${chatId}` }),
        summary: text?.replace(/\s+/g, " ").trim().slice(0, 180) || `Telegram ${updateType}`,
        wakeClass: chat?.type === "private" || mentioned ? "immediate" : "windowed",
      },
    },
  };
}

export async function pollEvents(api: TelegramBotApi, params: RecordValue, now = Date.now()) {
  const args = params.arguments === undefined ? {} : record(params.arguments);
  if (!args) throw new InvalidParams("events/poll arguments must be an object.");
  const config = options(args);
  const scope = createHash("sha256").update(JSON.stringify([api.scope, config.allowedUpdates, config.chatId])).digest("base64url");
  const previous = checkpoint(params.cursor, scope);
  const limit = Math.min(nonNegative(params.maxEvents, "maxEvents") ?? 100, 100);
  const maxAgeMs = nonNegative(params.maxAgeMs, "maxAgeMs");
  const events: ReturnType<typeof normalize>[] = [];
  // A poll with nothing new keeps the caller's cursor by returning the very same value. An
  // absent checkpoint must stay absent: a resumed host sends "" for "no checkpoint", and
  // echoing "" back would replace its stored cursor with none on the next empty page. uxc's
  // PollEventsResult accepts null/absent (None) and preserves "" as an opaque value.
  let cursor: string | undefined = typeof params.cursor === "string" ? params.cursor : undefined;
  let hasMore = false;
  const truncated = limit > 0 && previous !== undefined && now - previous.observedAt >= RETENTION_MS;
  if (limit > 0) {
    // Never call a second page from inside this RPC: that would ACK uncommitted output.
    // Telegram can start a new random ID sequence after a week without updates.
    // After retention has passed, polling without an offset cannot replay the old batch.
    const offset = previous && !truncated ? previous.id + 1 : undefined;
    const batch = await api.getUpdates(offset, limit, config.allowedUpdates);
    let lastId: number | undefined;
    let consumed = 0;
    for (const update of batch) {
      if (consumed === limit) break;
      const id = update.update_id;
      if (!isPositiveId(id) || id === Number.MAX_SAFE_INTEGER || (lastId !== undefined && id <= lastId)) {
        throw new BotApiError("Telegram returned an invalid or unordered update ID.");
      }
      if (offset !== undefined && id < offset) {
        throw new BotApiError("Telegram returned an update below the requested offset.");
      }
      lastId = id;
      consumed++;
      const event = normalize(update, id, api.botId, config.botUsername, now);
      if (config.allowedUpdates.length && !config.allowedUpdates.includes(event.data.updateType)) continue;
      if (config.chatId !== undefined && config.chatId !== event.data.chatId) continue;
      if (maxAgeMs !== undefined && now - Date.parse(event.timestamp) > maxAgeMs) continue;
      events.push(event);
    }
    if (lastId !== undefined) cursor = Buffer.from(JSON.stringify([1, scope, lastId, now])).toString("base64url");
    hasMore = consumed === limit;
  }
  return {
    resultType: "complete",
    events,
    ...(cursor === undefined ? {} : { cursor }),
    truncated,
    hasMore,
    nextPollMs: hasMore ? 0 : config.nextPollMs,
  };
}
