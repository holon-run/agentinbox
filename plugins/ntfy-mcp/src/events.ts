import { Config, scopeFor } from "./config";
import {
  EventDescriptor,
  HolonInboxMeta,
  JsonRpcError,
  PluginEvent,
  PluginRpcError,
} from "./contract";
import { NtfyApi, NtfyMessage } from "./ntfy_api";
import { cleanText, digest, fields, intOption, oneLine } from "./shared";

export const NTFY_MESSAGE_EVENT = "ntfy.message.received";

const CURSOR_LIMIT = 48_000;
const MAX_EVENTS = 100;
const SEEN_LIMIT = 200;
const DEFAULT_PRIORITY = 3;

const inputProperties = {
  topic: {
    type: "string",
    minLength: 1,
    maxLength: 64,
    description: "One of the host-configured NTFY_TOPICS values.",
  },
  initialFetchLimit: {
    type: "integer",
    minimum: 0,
    maximum: 100,
    default: 10,
    description: "On a new subscription, replay at most this many recent cached notifications. 0 starts at the current tip without replay.",
  },
  minPriority: {
    type: "integer",
    minimum: 1,
    maximum: 5,
    description: "Emit only messages whose effective ntfy priority is at least this value; ntfy's default is 3.",
  },
  pollIntervalSecs: {
    type: "integer",
    minimum: 1,
    maximum: 3600,
    default: 30,
    description: "Poll cadence hint in seconds.",
  },
} as const;

export const descriptor: EventDescriptor = {
  name: NTFY_MESSAGE_EVENT,
  description:
    "Poll one host-configured ntfy topic using the documented JSON poll API. Delivers new notifications with stable IDs; same-second replays and cache truncation are handled explicitly.",
  delivery: ["poll"],
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["topic"],
    properties: inputProperties,
  },
  payloadSchema: {
    oneOf: [
      {
        type: "object",
        required: ["messageId", "topic", "time"],
        additionalProperties: false,
        properties: {
          messageId: { type: "string", minLength: 1 },
          topic: { type: "string", minLength: 1 },
          time: { type: "string", minLength: 1 },
          title: { type: "string" },
          message: { type: "string" },
          priority: { type: "integer" },
          tags: { type: "array", items: { type: "string" } },
          click: { type: "string" },
          icon: { type: "string" },
          contentType: { type: "string" },
          encoding: { type: "string" },
          attachment: { type: "object" },
        },
      },
      {
        type: "object",
        required: ["topic", "possibleGap", "reason"],
        additionalProperties: false,
        properties: {
          topic: { type: "string", minLength: 1 },
          possibleGap: { const: true },
          reason: { type: "string", minLength: 1 },
        },
      },
    ],
  },
};

interface Anchor {
  id: string | null;
  time: number;
}

interface CursorState {
  v: 1;
  scope: string;
  anchor: Anchor;
  seen: Array<[string, number]>;
  gap?: string;
}

export interface PollOptions {
  arguments?: Record<string, unknown>;
  cursor?: string | null;
  maxEvents?: number;
  maxAgeMs?: number;
}

export interface PollOutcome {
  events: PluginEvent[];
  cursor: string | null;
  hasMore: boolean;
  nextPollMs: number;
}

export async function pollNtfyEvents(
  api: NtfyApi,
  config: Config,
  options: PollOptions,
  now = Date.now(),
): Promise<PollOutcome> {
  const args = fields(options.arguments ?? {}, Object.keys(inputProperties));
  const topic = args.topic;
  if (typeof topic !== "string" || !config.topics.includes(topic)) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "topic must be one of the host-configured NTFY_TOPICS.");
  }
  const initialFetchLimit = intOption(args.initialFetchLimit, 10, 0, 100, "initialFetchLimit");
  const minPriority = args.minPriority === undefined ? undefined : intOption(args.minPriority, DEFAULT_PRIORITY, 1, 5, "minPriority");
  const pollIntervalSecs = intOption(args.pollIntervalSecs, 30, 1, 3600, "pollIntervalSecs");
  const maxEvents = Math.min(options.maxEvents ?? MAX_EVENTS, MAX_EVENTS);
  if (!Number.isSafeInteger(maxEvents) || maxEvents < 0) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "maxEvents must be a non-negative integer.");
  }
  const maxAgeMs = options.maxAgeMs ?? Number.MAX_SAFE_INTEGER;
  const scope = scopeFor(config, topic);
  const previous = decodeCursor(options.cursor, scope);
  const nextPollMs = pollIntervalSecs * 1000;

  if (maxEvents === 0) {
    return { events: [], cursor: options.cursor ?? null, hasMore: false, nextPollMs };
  }

  const initial = previous === undefined;
  const since = initial
    ? (initialFetchLimit === 0 ? "latest" : "all")
    : previous.anchor.id ?? String(previous.anchor.time);
  // The raw history read may be shared with equivalent polls; everything below
  // (filters, paging, deduplication, cursor progress) is per request. The
  // shared cache runs on the wall clock; `now` only timestamps events.
  const replay = await api.poll(topic, since);
  const ordered = replay.messages
    .filter((message) => message.event === "message" || message.event === "message_delete" || message.event === "message_clear")
    .map((message, index) => ({ message, index }))
    .sort((a, b) => a.message.time - b.message.time || a.index - b.index);

  if (initial) {
    const anchor = ordered.length ? anchorOf(ordered[ordered.length - 1].message) : { id: null, time: Math.floor(now / 1000) };
    const messages = ordered.filter((entry) => entry.message.event === "message").map((entry) => entry.message);
    const baselineLimit = Math.min(initialFetchLimit, maxEvents);
    const baseline = messages.slice(Math.max(0, messages.length - baselineLimit));
    // The replay window this poll is asked to consume is capped by maxEvents, so
    // a truncated cache only hides something requested when the retained window
    // is smaller than that window. Never let the advisory consume the budget of
    // a notification that is still inside the requested baseline.
    const initialGap = replay.truncated && baselineLimit > 0 && messages.length < baselineLimit;
    const budget = Math.max(0, maxEvents - (initialGap ? 1 : 0));
    const deliverable = baseline.filter((message) => withinFilters(message, minPriority, maxAgeMs, now));
    const delivered = budget > 0 ? deliverable.slice(-budget).map((message) => messageEvent(message, scope)) : [];
    const events: PluginEvent[] = [
      ...(initialGap ? [gapEvent(topic, scope, "initial_replay_truncated", anchor, now)] : []),
      ...delivered,
    ].slice(0, maxEvents);
    const state: CursorState = {
      v: 1,
      scope,
      anchor,
      seen: newestSeen(ordered.map((entry) => entry.message)),
    };
    return { events, cursor: encodeCursor(state), hasMore: false, nextPollMs };
  }

  const state: CursorState = {
    v: 1,
    scope,
    anchor: { ...previous.anchor },
    seen: previous.seen.map(([id, time]) => [id, time] as [string, number]),
    ...(previous.gap !== undefined ? { gap: previous.gap } : {}),
  };
  const seen = new Map<string, number>(state.seen);
  const events: PluginEvent[] = [];
  let advanced = false;

  // Resume strictly after the last consumed record by locating the anchor in the
  // replay. `since=<id>` is a request hint, not a contract every server honors,
  // so same-second pagination must not depend on the size of the `seen` ring.
  const anchorIndex = state.anchor.id === null
    ? -1
    : ordered.findIndex((entry) => entry.message.id === state.anchor.id);
  const gapReason = replay.truncated
    ? "replay_truncated"
    : state.anchor.id !== null && anchorIndex < 0 && ordered.some((entry) => entry.message.time < state.anchor.time)
      ? "anchor_expired"
      : undefined;

  if (gapReason === undefined) {
    if (state.gap !== undefined) {
      delete state.gap;
      advanced = true;
    }
  } else if (state.gap !== gapReason) {
    // Advisory gaps share the maxEvents budget and are reported once per
    // contiguous episode; the cursor remembers the reason already surfaced.
    events.push(gapEvent(topic, scope, gapReason, state.anchor, now));
    state.gap = gapReason;
    advanced = true;
  }

  let emitted = events.length;
  let cut = false;
  const start = anchorIndex >= 0
    ? anchorIndex + 1
    : ordered.findIndex(
        (entry) => entry.message.time > state.anchor.time || (entry.message.time === state.anchor.time && !seen.has(entry.message.id)),
      );
  for (let index = start < 0 ? ordered.length : start; index < ordered.length; index += 1) {
    if (emitted >= maxEvents) {
      cut = true;
      break;
    }
    const message = ordered[index].message;
    if (message.time < state.anchor.time) continue;
    if (message.time === state.anchor.time && seen.has(message.id)) continue;
    markSeen(seen, message);
    state.anchor = anchorOf(message);
    advanced = true;
    if (message.event !== "message") continue;
    if (!withinFilters(message, minPriority, maxAgeMs, now)) continue;
    events.push(messageEvent(message, scope));
    emitted += 1;
  }

  const cursor = advanced
    ? encodeCursor({
        v: 1,
        scope,
        anchor: state.anchor,
        seen: [...seen.entries()],
        ...(state.gap !== undefined ? { gap: state.gap } : {}),
      })
    : options.cursor ?? null;
  return { events, cursor, hasMore: cut, nextPollMs: cut ? 0 : nextPollMs };
}

function anchorOf(message: NtfyMessage): Anchor {
  return { id: message.id, time: message.time };
}

function withinFilters(message: NtfyMessage, minPriority: number | undefined, maxAgeMs: number, now: number): boolean {
  if (message.time * 1000 < now - maxAgeMs) return false;
  if (minPriority !== undefined && effectivePriority(message) < minPriority) return false;
  return true;
}

function effectivePriority(message: NtfyMessage): number {
  return typeof message.priority === "number" && message.priority > 0 ? message.priority : DEFAULT_PRIORITY;
}

function markSeen(seen: Map<string, number>, message: NtfyMessage): void {
  seen.delete(message.id);
  seen.set(message.id, message.time);
  while (seen.size > SEEN_LIMIT) {
    const oldest = seen.keys().next().value;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
}

function newestSeen(messages: NtfyMessage[]): Array<[string, number]> {
  const seen = new Map<string, number>();
  for (const message of messages) markSeen(seen, message);
  return [...seen.entries()];
}

function messageEvent(message: NtfyMessage, scope: string): PluginEvent {
  const timestamp = new Date(message.time * 1000).toISOString();
  const title = cleanText(message.title, 256);
  const body = cleanText(message.message, 4096, true);
  const priority = effectivePriority(message);
  const tags = message.tags?.map((tag) => cleanText(tag, 64)).filter((tag): tag is string => Boolean(tag)).slice(0, 20);
  const attachment = message.attachment
    ? {
        name: cleanText(message.attachment.name, 256) ?? "attachment",
        ...(cleanText(message.attachment.type, 127) ? { type: cleanText(message.attachment.type, 127) } : {}),
        ...(message.attachment.size !== undefined ? { size: message.attachment.size } : {}),
        ...(message.attachment.expires !== undefined
          ? { expiresAt: new Date(message.attachment.expires * 1000).toISOString() }
          : {}),
      }
    : undefined;
  const subject = title ?? (body ? oneLine(body, 120) : undefined) ?? `ntfy: ${message.topic}`;
  const hint: HolonInboxMeta = {
    subject,
    groupKey: `ntfy:${digest(JSON.stringify([scope, message.topic]))}`,
    summary: oneLine(body ?? title ?? `New notification on ${message.topic}`, 280),
    wakeClass: priority >= 4 ? "immediate" : "windowed",
  };
  return {
    eventId: `ntfy:${digest(JSON.stringify([scope, message.id]))}`,
    entityKey: `ntfy:${digest(JSON.stringify([scope, message.topic]))}`,
    name: NTFY_MESSAGE_EVENT,
    timestamp,
    data: {
      messageId: message.id,
      topic: message.topic,
      time: timestamp,
      ...(title !== undefined ? { title } : {}),
      ...(body !== undefined ? { message: body } : {}),
      priority,
      ...(tags?.length ? { tags } : {}),
      ...(cleanText(message.click, 2048) !== undefined ? { click: cleanText(message.click, 2048) } : {}),
      ...(cleanText(message.icon, 2048) !== undefined ? { icon: cleanText(message.icon, 2048) } : {}),
      ...(cleanText(message.content_type, 127) !== undefined ? { contentType: cleanText(message.content_type, 127) } : {}),
      ...(cleanText(message.encoding, 16) !== undefined ? { encoding: cleanText(message.encoding, 16) } : {}),
      ...(attachment !== undefined ? { attachment } : {}),
    },
    _meta: { "io.holon.inbox": hint },
  };
}

function gapEvent(topic: string, scope: string, reason: string, anchor: Anchor, now: number): PluginEvent {
  const timestamp = new Date(now).toISOString();
  return {
    eventId: `ntfy:gap:${digest(JSON.stringify([scope, reason, anchor.id ?? anchor.time]))}`,
    name: NTFY_MESSAGE_EVENT,
    timestamp,
    data: { topic, possibleGap: true, reason },
    _meta: {
      "io.holon.inbox": {
        subject: `ntfy: possible replay gap on ${topic}`,
        groupKey: `ntfy:${digest(JSON.stringify([scope, topic]))}`,
        summary: "The server replay was truncated or fell back to older cache; notifications may be missing.",
        wakeClass: "record_only",
      } satisfies HolonInboxMeta,
    },
  };
}

function decodeCursor(raw: string | null | undefined, scope: string): CursorState | undefined {
  if (raw === undefined || raw === null) return undefined;
  try {
    if (typeof raw !== "string" || raw.length > CURSOR_LIMIT || !/^[\w-]+$/u.test(raw)) throw new Error();
    const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    const record = value as Record<string, unknown>;
    const anchor = record.anchor as Record<string, unknown> | undefined;
    const gap = record.gap;
    if (gap !== undefined && (typeof gap !== "string" || gap.length < 1 || gap.length > 32)) throw new Error();
    if (record.v !== 1 || record.scope !== scope || !anchor ||
        !(anchor.id === null || (typeof anchor.id === "string" && anchor.id.length <= 128 && !/[\p{Cc}]/u.test(anchor.id))) ||
        typeof anchor.time !== "number" || !Number.isSafeInteger(anchor.time) || anchor.time < 0 ||
        !Array.isArray(record.seen) || record.seen.length > SEEN_LIMIT ||
        record.seen.some((item) => !Array.isArray(item) || item.length !== 2 ||
          typeof item[0] !== "string" || item[0].length > 128 ||
          typeof item[1] !== "number" || !Number.isSafeInteger(item[1]))) {
      throw new Error();
    }
    return {
      v: 1,
      scope,
      anchor: { id: anchor.id as string | null, time: anchor.time as number },
      seen: record.seen as Array<[string, number]>,
      ...(typeof gap === "string" ? { gap } : {}),
    };
  } catch {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "ntfy cursor is invalid or belongs to a different instance or topic.");
  }
}

function encodeCursor(state: CursorState): string {
  const cursor = Buffer.from(JSON.stringify(state)).toString("base64url");
  if (cursor.length > CURSOR_LIMIT) throw new PluginRpcError(JsonRpcError.InvalidParams, "ntfy cursor exceeds the size limit.");
  return cursor;
}
