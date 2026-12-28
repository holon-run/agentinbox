import { Config, scopeFor } from "./config";
import {
  EventDescriptor,
  HolonInboxMeta,
  JsonRpcError,
  PluginEvent,
  PluginRpcError,
} from "./contract";
import { FeedApi, FeedError, FeedResponse, Validators } from "./feed_http";
import { FeedDocument, FeedEntry, parseFeedDocument } from "./feed_parse";
import { cleanText, digest, fields, intOption, oneLine } from "./shared";

export const FEED_ITEM_EVENT = "feed.item.published";

const CURSOR_VERSION = 1;
const CURSOR_LIMIT = 48_000;
const MAX_EVENTS = 100;
/** Hashed entry IDs remembered in the cursor; older ones are evicted. */
const SEEN_LIMIT = 1000;
/** 128-bit truncation of a SHA-256 digest is collision-safe for entry identity. */
const KEY_LENGTH = 22;
const DEFAULT_POLL_INTERVAL_SECS = 900;
const MIN_POLL_INTERVAL_SECS = 60;

export type GapReason = "anchor_lost" | "feed_empty" | "window_overflow";
/** Concurrent advisories are offered in this order; each is remembered on its own. */
const GAP_PRIORITY: Record<GapReason, number> = { window_overflow: 0, anchor_lost: 1, feed_empty: 2 };

const inputProperties = {
  feed: {
    type: "string",
    minLength: 1,
    maxLength: 64,
    description: "One of the host-configured FEED_SOURCES aliases.",
  },
  initialFetchLimit: {
    type: "integer",
    minimum: 0,
    maximum: 100,
    default: 10,
    description: "On a new subscription, emit at most this many of the most recent entries. 0 starts at the feed tip without replay; older entries are never emitted later.",
  },
  pollIntervalSecs: {
    type: "integer",
    minimum: MIN_POLL_INTERVAL_SECS,
    maximum: 86400,
    default: DEFAULT_POLL_INTERVAL_SECS,
    description: "Poll cadence hint in seconds.",
  },
} as const;

const entryData = {
  type: "object",
  required: ["feed", "format", "itemId"],
  additionalProperties: false,
  properties: {
    feed: { type: "string", minLength: 1 },
    format: { enum: ["rss", "atom", "json"] },
    itemId: { type: "string", minLength: 1 },
    title: { type: "string" },
    link: { type: "string" },
    published: { type: "string" },
    updated: { type: "string" },
    summary: { type: "string" },
  },
};

export const descriptor: EventDescriptor = {
  name: FEED_ITEM_EVENT,
  description:
    "Poll one host-configured public RSS, Atom, or JSON Feed URL. Emits entries whose stable identity has not been delivered before; ordering and timestamps are never used to decide novelty.",
  delivery: ["poll"],
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["feed"],
    properties: inputProperties,
  },
  payloadSchema: {
    oneOf: [
      entryData,
      {
        type: "object",
        required: ["feed", "possibleGap", "reason"],
        additionalProperties: false,
        properties: {
          feed: { type: "string", minLength: 1 },
          possibleGap: { const: true },
          reason: { enum: ["anchor_lost", "feed_empty", "window_overflow"] },
        },
      },
    ],
  },
};

export interface CursorState {
  v: 1;
  scope: string;
  /** Hashed entry IDs in canonical (sorted) order: equal states serialize to equal bytes. */
  seen: string[];
  etag?: string;
  lastModified?: string;
  /** Digests of the advisory gaps already emitted for this state, in canonical order. */
  gaps?: string[];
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

export function encodeState(state: CursorState): string {
  const encoded = Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
  if (encoded.length > CURSOR_LIMIT) throw new PluginRpcError(JsonRpcError.InternalError, "feed cursor exceeded the size limit.");
  return encoded;
}

export function decodeState(encoded: string | null | undefined, scope: string): CursorState | undefined {
  if (encoded === undefined || encoded === null || encoded === "") return undefined;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }
  const state = value as Partial<CursorState> | null;
  if (
    !state || typeof state !== "object" || state.v !== CURSOR_VERSION ||
    typeof state.scope !== "string" || !Array.isArray(state.seen) ||
    state.seen.some((key) => typeof key !== "string" || !key) ||
    (state.gaps !== undefined &&
      (!Array.isArray(state.gaps) || state.gaps.some((gap) => typeof gap !== "string" || !gap)))
  ) {
    throw invalidCursor();
  }
  if (state.scope !== scope) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "cursor was issued for a different feed source.", { kind: "cursor" });
  }
  return state as CursorState;
}

function invalidCursor(): PluginRpcError {
  return new PluginRpcError(JsonRpcError.InvalidParams, "cursor is not a valid feed cursor.", { kind: "cursor" });
}

export async function pollFeedEvents(
  api: FeedApi,
  config: Config,
  options: PollOptions,
  now = Date.now,
): Promise<PollOutcome> {
  const args = fields(options.arguments ?? {}, Object.keys(inputProperties));
  const alias = typeof args.feed === "string" ? args.feed : undefined;
  const url = alias !== undefined ? config.sources.get(alias) : undefined;
  if (alias === undefined || !url) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "feed must be one of the host-configured FEED_SOURCES aliases.");
  }
  const initialFetchLimit = intOption(args.initialFetchLimit, 10, 0, 100, "initialFetchLimit");
  const pollIntervalSecs = intOption(args.pollIntervalSecs, DEFAULT_POLL_INTERVAL_SECS, MIN_POLL_INTERVAL_SECS, 86400, "pollIntervalSecs");
  const maxEvents = Math.min(options.maxEvents ?? MAX_EVENTS, MAX_EVENTS);
  if (!Number.isSafeInteger(maxEvents) || maxEvents < 0) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "maxEvents must be a non-negative integer.");
  }
  const scope = scopeFor(alias, url);
  const previous = decodeState(options.cursor, scope);
  const nextPollMs = pollIntervalSecs * 1000;
  if (maxEvents === 0) return { events: [], cursor: options.cursor ?? null, hasMore: false, nextPollMs };

  let response: FeedResponse;
  let document: FeedDocument;
  try {
    response = await api.fetch(url, validatorsOf(previous));
    if (response.kind === "not_modified") {
      return { events: [], cursor: options.cursor ?? null, hasMore: false, nextPollMs };
    }
    document = parseFeedDocument(response.bytes, response.contentType);
  } catch (error) {
    // Upstream failures never yield a cursor: the host keeps the previous one and retries.
    rethrow(error);
  }
  const entries = dedupe(document.entries.map((entry) => ({ entry, key: itemKey(scope, entry.id) })));
  // Only the most recent identities up to the cursor capacity are tracked. Novelty never
  // depends on this order; later polls deliver in document order.
  const ranked = recentFirst(entries).slice(0, SEEN_LIMIT);
  const tracked = new Set(ranked.map((item) => item.key));
  const ordered = entries.filter((item) => tracked.has(item.key));
  const current = new Set(ordered.map((item) => item.key));
  const seen = new Set(previous?.seen ?? []);
  const events: PluginEvent[] = [];
  // Identities beyond the tracked window are ignored, so a static source always stops paging;
  // entries that leave and re-enter the window may be delivered again. The test is the
  // document size, never the number of remembered keys, so stale keys cannot raise it.
  const reasons: GapReason[] = [];
  if (entries.length > SEEN_LIMIT) reasons.push("window_overflow");

  let deliverable: typeof entries;
  if (previous === undefined) {
    // The initial window is the most recent entries. Entries older than the window are
    // marked seen here so they are never emitted by a later poll.
    const window = new Set(ranked.slice(0, Math.min(initialFetchLimit, MAX_EVENTS)).map((item) => item.key));
    deliverable = initialFetchLimit === 0 ? [] : ordered.filter((item) => window.has(item.key));
    for (const item of ranked) if (!deliverable.includes(item)) seen.add(item.key);
  } else {
    deliverable = ordered.filter((item) => !seen.has(item.key));
    const reason: GapReason | undefined =
      ordered.length === 0 && seen.size > 0
        ? "feed_empty"
        : ordered.length > 0 && seen.size > 0 && !ordered.some((item) => seen.has(item.key))
          ? "anchor_lost"
          : undefined;
    if (reason !== undefined) reasons.push(reason);
  }

  // Advisories precede this poll's entries.
  // Every distinct gap is remembered on its own, so concurrent advisories never replace
  // each other's record, and none is repeated while its key survives in the cursor. An
  // advisory that does not fit the budget stays due on the next page.
  const gaps = new Set(previous?.gaps ?? []);
  let deferred = false;
  for (const reason of [...reasons].sort((a, b) => GAP_PRIORITY[a]! - GAP_PRIORITY[b]!)) {
    const event = gapEvent(alias, scope, reason, now);
    if (gaps.has(event.eventId)) continue;
    if (events.length >= maxEvents) {
      deferred = true;
      continue;
    }
    events.push(event);
    gaps.add(event.eventId);
  }
  const budget = Math.max(0, maxEvents - events.length);
  const page = deliverable.slice(0, budget);
  const hasMore = deliverable.length > page.length || deferred;
  for (const item of page) {
    seen.add(item.key);
    events.push(entryEvent(alias, scope, document.format, item.entry, item.key, now));
  }
  // Bound the retained identities: drop first those no longer in the feed, then the
  // smallest keys, so the result depends only on the state and not on arrival order.
  if (seen.size > SEEN_LIMIT) {
    for (const key of [...seen].sort()) {
      if (seen.size <= SEEN_LIMIT) break;
      if (!current.has(key)) seen.delete(key);
    }
    for (const key of [...seen].sort()) {
      if (seen.size <= SEEN_LIMIT) break;
      seen.delete(key);
    }
  }

  // Validators are kept only once paging has drained. A conditional request made while
  // pages are still outstanding would answer 304 for a document whose remainder was not
  // delivered yet, and those entries would never be reached.
  const settled = !hasMore;
  const state: CursorState = {
    v: CURSOR_VERSION,
    scope,
    seen: [...seen].sort(),
    ...(settled && response.etag !== undefined ? { etag: response.etag } : {}),
    ...(settled && response.lastModified !== undefined ? { lastModified: response.lastModified } : {}),
    ...(gaps.size > 0 ? { gaps: [...gaps].sort() } : {}),
  };
  return { events, cursor: encodeState(state), hasMore, nextPollMs: hasMore ? 0 : nextPollMs };
}

/**
 * Most recent first, to choose the initial window and the tracked window. Entries are
 * ranked by date (published, else updated). When the dates do not distinguish the
 * entries, document order is assumed to run from oldest to newest, so the tail is the
 * most recent. This never decides novelty.
 */
function recentFirst<T extends { entry: FeedEntry }>(entries: T[]): T[] {
  const dates = entries.map((item) => entryDate(item.entry));
  const distinguishing = dates.some((date) => date !== dates[0]);
  if (!distinguishing) return [...entries].reverse();
  return entries
    .map((item, index) => ({ item, index, date: dates[index]! }))
    .sort((a, b) => b.date - a.date || a.index - b.index)
    .map((pair) => pair.item);
}

/** Usable entry date; an absent or unparseable date ranks as oldest. */
function entryDate(entry: FeedEntry): number {
  const time = Date.parse(entry.published ?? entry.updated ?? "");
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

function rethrow(error: unknown): never {
  if (error instanceof FeedError) {
    throw new PluginRpcError(JsonRpcError.InternalError, error.message, { kind: "feed_error", ...(error.status !== undefined ? { status: error.status } : {}) });
  }
  throw error;
}

function validatorsOf(state: CursorState | undefined): Validators | undefined {
  if (!state) return undefined;
  return {
    ...(state.etag !== undefined ? { etag: state.etag } : {}),
    ...(state.lastModified !== undefined ? { lastModified: state.lastModified } : {}),
  };
}

function itemKey(scope: string, id: string): string {
  return digest(JSON.stringify([scope, id])).slice(0, KEY_LENGTH);
}

function dedupe<T extends { key: string }>(items: T[]): T[] {
  const keys = new Set<string>();
  return items.filter((item) => (keys.has(item.key) ? false : (keys.add(item.key), true)));
}

function entryEvent(alias: string, scope: string, format: FeedDocument["format"], entry: FeedEntry, key: string, now: () => number): PluginEvent {
  const timestamp = entry.published ?? entry.updated ?? new Date(now()).toISOString();
  const title = cleanText(entry.title, 512);
  const hint: HolonInboxMeta = {
    subject: title ?? (entry.link ? oneLine(entry.link, 120) : `feed ${alias}: new entry`),
    groupKey: `feed:${digest(scope).slice(0, KEY_LENGTH)}`,
    summary: oneLine(entry.summary ?? title ?? entry.link ?? `New entry in feed ${alias}`, 280),
    wakeClass: "windowed",
  };
  return {
    eventId: `feed:${key}`,
    entityKey: `feed:${key}`,
    name: FEED_ITEM_EVENT,
    timestamp,
    data: {
      feed: alias,
      format,
      itemId: oneLine(entry.id, 512),
      ...(title !== undefined ? { title } : {}),
      ...(entry.link !== undefined ? { link: entry.link } : {}),
      ...(entry.published !== undefined ? { published: entry.published } : {}),
      ...(entry.updated !== undefined ? { updated: entry.updated } : {}),
      ...(entry.summary !== undefined ? { summary: entry.summary } : {}),
    },
    _meta: { "io.holon.inbox": hint },
  };
}

function gapEvent(alias: string, scope: string, reason: GapReason, now: () => number): PluginEvent {
  return {
    eventId: `feed:gap:${digest(JSON.stringify([scope, reason])).slice(0, KEY_LENGTH)}`,
    name: FEED_ITEM_EVENT,
    timestamp: new Date(now()).toISOString(),
    data: { feed: alias, possibleGap: true, reason },
    _meta: {
      "io.holon.inbox": {
        subject: `feed ${alias}: possible gap`,
        groupKey: `feed:${digest(scope).slice(0, KEY_LENGTH)}`,
        summary: reason === "feed_empty"
          ? "The feed has no entries although items were delivered before."
          : reason === "window_overflow"
            ? "The feed holds more entries than the cursor can track; some may be delivered again."
            : "No previously seen entry remains in the feed; entries may have been missed.",
        wakeClass: "record_only",
      },
    },
  };
}
