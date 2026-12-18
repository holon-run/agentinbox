import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  BotApiAbortedError,
  BotApiAuthError,
  BotApiError,
  BotApiHttpError,
  GetUpdatesConflictError,
  MAX_RETRY_AFTER_MS,
  record,
  type RecordValue,
  type TelegramBotApi,
  type VerifiedBotIdentity,
} from "./bot_api";
import { StructuredRpcError } from "./errors";
import type { FrameDispatcher, PulledStreamFrame } from "./writer";

export const EVENT_NAME = "telegram.bot.updates";
export const SUBSCRIPTION_ID_META_KEY = "io.modelcontextprotocol/subscriptionId";
export const INBOX_HINTS_META_KEY = "io.holon.inbox";
export const DEFAULT_CONFLICT_RETRY_AFTER_MS = 2_000;

const CURSOR_VERSION = 3;
const CURSOR_SCOPE_TAG = "telegram:push:v1";
const DEFAULT_BUFFER_CAPACITY = 512;
const MAX_BUFFER_CAPACITY = 10_000;
const DEFAULT_STREAM_QUEUE_CAPACITY = 512;
const MAX_STREAM_QUEUE_CAPACITY = 10_000;
const DEFAULT_CURSOR_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CURSOR_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_HEARTBEAT_MS = 30_000;
const MIN_HEARTBEAT_MS = 20;
const MAX_HEARTBEAT_MS = 300_000;
const DEFAULT_LONG_POLL_TIMEOUT_SECS = 25;
const MAX_LONG_POLL_TIMEOUT_SECS = 50;
const DEFAULT_GET_UPDATES_LIMIT = 100;
const MAX_GET_UPDATES_LIMIT = 100;
const DEFAULT_BACKOFF_INITIAL_MS = 500;
const MAX_BACKOFF_INITIAL_MS = 60_000;
const DEFAULT_BACKOFF_MAX_MS = 30_000;
const MAX_BACKOFF_MAX_MS = 300_000;
const MAX_CHAT_IDS = 128;
const MAX_ROUTING_VALUE_BYTES = 256;
const MAX_CURSOR_BYTES = 256;
const UPDATE_TYPE_RE = /^[a-z][a-z0-9_]*$/;

const STREAM_PARAM_KEYS = new Set(["name", "arguments", "cursor", "maxAgeMs", "heartbeatMs", "_meta"]);

export const EVENT_DESCRIPTOR = {
  name: EVENT_NAME,
  description:
    "Best-effort MCP Events Push stream backed by one shared Telegram Bot API getUpdates " +
    "long-polling loop per bot instance. Installation-level TELEGRAM_ALLOWED_UPDATES fixes " +
    "the upstream update scope; subscriptions filter locally by chatId/chatIds and a subset " +
    "of allowedUpdates. Advances upstream offset after in-process buffering and queueing " +
    "without waiting for downstream durable commit; botUsername is not an identity credential " +
    "and legacy pollIntervalSecs does not control collection.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      allowedUpdates: { type: "array", items: { type: "string", minLength: 1 } },
      chatId: { anyOf: [{ type: "string", minLength: 1 }, { type: "integer" }] },
      chatIds: {
        type: "array",
        minItems: 1,
        maxItems: MAX_CHAT_IDS,
        items: { anyOf: [{ type: "string", minLength: 1 }, { type: "integer" }] },
      },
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
      chatType: { type: "string" },
      messageId: { type: "integer" },
      messageThreadId: { type: "integer" },
      update: { type: "object" },
    },
  },
  delivery: ["push"],
};

export type StreamRequestId = string | number;

export function requestIdKey(id: StreamRequestId): string {
  return `${typeof id}:${String(id)}`;
}

export interface CanonicalSubscriptionFilter {
  chatIds?: string[];
  allowedUpdates: string[];
}

export interface ParsedStreamRequest {
  name: typeof EVENT_NAME;
  chatIds?: string[];
  allowedUpdates: string[];
  rawCursor?: string;
  maxAgeMs?: number;
  heartbeatMs?: number;
}

export interface DecodedPushCursor {
  epoch: string;
  sequence: number;
  observedAtMs: number;
}

export interface EventInboxHints {
  subject: string;
  groupKey?: string;
  summary: string;
  wakeClass: "immediate" | "windowed";
}

export interface NormalizedTelegramEvent {
  sourceEventId: string;
  updateId: number;
  updateType: string;
  chatId?: string;
  chatType?: string;
  messageId?: number;
  messageThreadId?: number;
  timestampMs: number;
  timestamp: string;
  data: RecordValue;
  inboxHints: EventInboxHints;
}

export interface BoundSubscription {
  name: typeof EVENT_NAME;
  canonicalFilter: CanonicalSubscriptionFilter;
  scope: string;
  matches: (event: NormalizedTelegramEvent) => boolean;
  cursor?: DecodedPushCursor;
  maxAgeMs?: number;
  heartbeatMs?: number;
}

export interface TelegramEventsOptions {
  capacity?: number;
  streamQueueCapacity?: number;
  cursorTtlMs?: number;
  heartbeatMs?: number;
  longPollTimeoutSecs?: number;
  getUpdatesLimit?: number;
  backoffInitialMs?: number;
  backoffMaxMs?: number;
  now?: () => number;
  onBeforeProcessUpdate?: (update: RecordValue) => void;
}

export interface TelegramLiveDiagnostics {
  liveStatus: "idle" | "polling" | "backoff";
  activeStreams: number;
  epoch: string | null;
  sequence: number;
  nextOffset: number | null;
  bufferedEvents: number;
  bufferCapacity: number;
  streamQueueCapacity: number;
  inFlightPolls: number;
  maxInFlightPolls: number;
  pollCount: number;
  conflictCount: number;
  backoffCount: number;
}

interface StreamEntry {
  readonly key: string;
  readonly requestId: StreamRequestId;
  readonly subscriptionName: typeof EVENT_NAME;
  readonly scope: string;
  readonly epoch: string;
  readonly matches: (event: NormalizedTelegramEvent) => boolean;
  readonly heartbeatMs: number;
  pendingActive: RecordValue | null;
  readonly eventQueue: RecordValue[];
  heartbeatDue: boolean;
  heartbeatTimer?: ReturnType<typeof setInterval>;
  closed: boolean;
}

export function isPositiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isChatId(value: unknown): value is string | number {
  return (typeof value === "string" && value.trim().length > 0) || Number.isSafeInteger(value);
}

function normalizeChatIdValue(value: unknown, scope: "subscription" | "stream"): string {
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return String(value);
  }
  if (typeof value === "string") {
    if (
      value.length === 0 ||
      value !== value.trim() ||
      /[\x00-\x1f\x7f]/.test(value) ||
      Buffer.byteLength(value, "utf8") > MAX_ROUTING_VALUE_BYTES
    ) {
      throw new StructuredRpcError(-32602, "Invalid chatId.", "INVALID_ARGUMENTS", scope, false);
    }
    return value;
  }
  throw new StructuredRpcError(-32602, "Invalid chatId.", "INVALID_ARGUMENTS", scope, false);
}

function parseAllowedUpdatesList(
  value: unknown,
  scope: "host" | "stream" | "subscription",
  fieldName = "allowedUpdates",
): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > MAX_CHAT_IDS ||
    !value.every(
      (kind) =>
        typeof kind === "string" &&
        kind.length > 0 &&
        Buffer.byteLength(kind, "utf8") <= 128 &&
        UPDATE_TYPE_RE.test(kind),
    )
  ) {
    throw new StructuredRpcError(
      -32602,
      `${fieldName} must contain valid Telegram update types.`,
      "INVALID_ARGUMENTS",
      scope,
      false,
    );
  }
  return [...new Set<string>(value)].sort();
}

export function parseEnvAllowedUpdates(env: NodeJS.ProcessEnv): string[] {
  const raw = env.TELEGRAM_ALLOWED_UPDATES?.trim();
  if (!raw) return [];
  if (raw.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new StructuredRpcError(
        -32602,
        "TELEGRAM_ALLOWED_UPDATES is invalid.",
        "INVALID_ARGUMENTS",
        "host",
        false,
      );
    }
    return parseAllowedUpdatesList(parsed, "host", "TELEGRAM_ALLOWED_UPDATES");
  }
  const items = raw.split(",").map((part) => part.trim()).filter((part) => part.length > 0);
  if (items.length === 0) return [];
  return parseAllowedUpdatesList(items, "host", "TELEGRAM_ALLOWED_UPDATES");
}

function parseNonNegativeInt(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new StructuredRpcError(
      -32602,
      `${field} must be a non-negative integer.`,
      "INVALID_ARGUMENTS",
      "subscription",
      false,
    );
  }
  return value;
}

function parsePositiveInt(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new StructuredRpcError(
      -32602,
      `${field} must be a positive integer.`,
      "INVALID_ARGUMENTS",
      "subscription",
      false,
    );
  }
  return value;
}

function parseEnvInt(
  env: NodeJS.ProcessEnv,
  key: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new StructuredRpcError(
      -32602,
      `${key} must be an integer between ${min} and ${max}.`,
      "INVALID_ARGUMENTS",
      "host",
      false,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new StructuredRpcError(
      -32602,
      `${key} must be an integer between ${min} and ${max}.`,
      "INVALID_ARGUMENTS",
      "host",
      false,
    );
  }
  return value;
}

export function computeSubscriptionCursorScope(
  environment: string,
  botId: string,
  installAllowedUpdates: string[],
  eventName: typeof EVENT_NAME,
  canonicalFilter: CanonicalSubscriptionFilter,
): string {
  return createHash("sha256")
    .update(JSON.stringify([CURSOR_SCOPE_TAG, environment, botId, installAllowedUpdates, eventName, canonicalFilter]))
    .digest("base64url");
}

export function encodePushCursor(
  scope: string,
  epoch: string,
  sequence: number,
  observedAtMs: number,
): string {
  return Buffer.from(
    JSON.stringify([CURSOR_VERSION, scope, epoch, sequence, observedAtMs]),
  ).toString("base64url");
}

function decodePushCursor(raw: string, expectedScope: string): DecodedPushCursor {
  if (raw.length === 0 || raw.length > MAX_CURSOR_BYTES || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw new StructuredRpcError(
      -32602,
      "Invalid Telegram stream cursor.",
      "INVALID_CURSOR",
      "subscription",
      false,
    );
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length !== 5) throw new Error();
    const [version, scope, epoch, sequence, observedAtMs] = parsed;
    if (
      version !== CURSOR_VERSION ||
      scope !== expectedScope ||
      typeof epoch !== "string" ||
      epoch.length === 0 ||
      epoch.length > 64 ||
      typeof sequence !== "number" ||
      !Number.isSafeInteger(sequence) ||
      sequence < 0 ||
      typeof observedAtMs !== "number" ||
      !Number.isSafeInteger(observedAtMs) ||
      observedAtMs < 0
    ) {
      throw new Error();
    }
    return { epoch, sequence, observedAtMs };
  } catch {
    throw new StructuredRpcError(
      -32602,
      "Invalid Telegram stream cursor or subscription scope mismatch.",
      "INVALID_CURSOR",
      "subscription",
      false,
    );
  }
}

/**
 * Pure synchronous validation for `events/stream` before touching credentials,
 * `getMe`, or the shared `getUpdates` long-polling loop.
 */
export function parseStreamRequest(params: RecordValue): ParsedStreamRequest {
  for (const key of Object.keys(params)) {
    if (!STREAM_PARAM_KEYS.has(key)) {
      throw new StructuredRpcError(
        -32602,
        "Unsupported events/stream parameter.",
        "INVALID_ARGUMENTS",
        "subscription",
        false,
      );
    }
  }
  if (params._meta !== undefined && !record(params._meta)) {
    throw new StructuredRpcError(
      -32602,
      "events/stream _meta must be an object.",
      "INVALID_ARGUMENTS",
      "subscription",
      false,
    );
  }
  if (typeof params.name !== "string" || params.name.length === 0) {
    throw new StructuredRpcError(
      -32602,
      "events/stream requires params.name.",
      "INVALID_ARGUMENTS",
      "subscription",
      false,
    );
  }
  if (params.name !== EVENT_NAME) {
    throw new StructuredRpcError(
      -32023,
      "Unknown Telegram event.",
      "INVALID_ARGUMENTS",
      "subscription",
      false,
    );
  }

  const args = params.arguments === undefined ? {} : record(params.arguments);
  if (!args) {
    throw new StructuredRpcError(
      -32602,
      "events/stream arguments must be an object.",
      "INVALID_ARGUMENTS",
      "subscription",
      false,
    );
  }

  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(EVENT_DESCRIPTOR.inputSchema.properties, key)) {
      throw new StructuredRpcError(
        -32602,
        "Unsupported event argument.",
        "INVALID_ARGUMENTS",
        "subscription",
        false,
      );
    }
  }
  if (args.chatId !== undefined && args.chatIds !== undefined) {
    throw new StructuredRpcError(
      -32602,
      "Specify either chatId or chatIds, not both.",
      "INVALID_ARGUMENTS",
      "subscription",
      false,
    );
  }

  let chatIds: string[] | undefined;
  if (args.chatId !== undefined) {
    chatIds = [normalizeChatIdValue(args.chatId, "subscription")];
  } else if (args.chatIds !== undefined) {
    if (!Array.isArray(args.chatIds) || args.chatIds.length === 0 || args.chatIds.length > MAX_CHAT_IDS) {
      throw new StructuredRpcError(
        -32602,
        "chatIds must be a non-empty array of valid chat IDs.",
        "INVALID_ARGUMENTS",
        "subscription",
        false,
      );
    }
    chatIds = [...new Set(args.chatIds.map((entry) => normalizeChatIdValue(entry, "subscription")))].sort();
  }

  const allowedUpdates = parseAllowedUpdatesList(args.allowedUpdates, "subscription");

  // Validate legacy fields for input hygiene; never treat botUsername as identity
  // and never let pollIntervalSecs control shared collection.
  if (args.botUsername !== undefined) {
    if (typeof args.botUsername !== "string" || !/^@?[A-Za-z0-9_]+$/.test(args.botUsername)) {
      throw new StructuredRpcError(-32602, "Invalid botUsername.", "INVALID_ARGUMENTS", "subscription", false);
    }
  }
  if (args.pollIntervalSecs !== undefined) {
    if (
      typeof args.pollIntervalSecs !== "number" ||
      !Number.isSafeInteger(args.pollIntervalSecs) ||
      args.pollIntervalSecs < 1 ||
      args.pollIntervalSecs > 60
    ) {
      throw new StructuredRpcError(
        -32602,
        "pollIntervalSecs must be between 1 and 60.",
        "INVALID_ARGUMENTS",
        "subscription",
        false,
      );
    }
  }

  const maxAgeMs = parseNonNegativeInt(params.maxAgeMs, "maxAgeMs");
  const heartbeatMs = parsePositiveInt(params.heartbeatMs, "heartbeatMs");

  let rawCursor: string | undefined;
  if (params.cursor !== undefined && params.cursor !== null) {
    if (
      typeof params.cursor !== "string" ||
      params.cursor.length === 0 ||
      params.cursor.length > MAX_CURSOR_BYTES ||
      !/^[A-Za-z0-9_-]+$/.test(params.cursor)
    ) {
      throw new StructuredRpcError(
        -32602,
        "Invalid Telegram stream cursor.",
        "INVALID_CURSOR",
        "subscription",
        false,
      );
    }
    rawCursor = params.cursor;
  }

  return {
    name: EVENT_NAME,
    chatIds,
    allowedUpdates,
    rawCursor,
    maxAgeMs,
    heartbeatMs,
  };
}

export function assertAllowedUpdatesWithinScope(
  subscriptionAllowedUpdates: string[],
  installAllowedUpdates: string[],
): void {
  if (
    installAllowedUpdates.length > 0 &&
    subscriptionAllowedUpdates.some((kind) => !installAllowedUpdates.includes(kind))
  ) {
    throw new StructuredRpcError(
      -32602,
      "Subscription allowedUpdates exceeds installation scope.",
      "INVALID_ARGUMENTS",
      "subscription",
      false,
    );
  }
}

/**
 * Bind a validated `events/stream` request to the verified Bot identity and
 * installation-level `TELEGRAM_ALLOWED_UPDATES` scope, compile its local
 * matcher, compute its cursor scope, and decode/verify any incoming cursor.
 */
export function bindSubscription(
  parsed: ParsedStreamRequest,
  identity: VerifiedBotIdentity,
  environment: string,
  installAllowedUpdates: string[],
): BoundSubscription {
  assertAllowedUpdatesWithinScope(parsed.allowedUpdates, installAllowedUpdates);

  const effectiveAllowedUpdates =
    parsed.allowedUpdates.length > 0 ? parsed.allowedUpdates : installAllowedUpdates;
  const canonicalFilter: CanonicalSubscriptionFilter = {
    ...(parsed.chatIds === undefined ? {} : { chatIds: parsed.chatIds }),
    allowedUpdates: effectiveAllowedUpdates,
  };

  const chatSet = parsed.chatIds ? new Set(parsed.chatIds) : undefined;
  const allowedSet = effectiveAllowedUpdates.length > 0 ? new Set(effectiveAllowedUpdates) : undefined;
  const matches = (event: NormalizedTelegramEvent): boolean => {
    if (chatSet !== undefined && (event.chatId === undefined || !chatSet.has(event.chatId))) {
      return false;
    }
    if (allowedSet !== undefined && (event.updateType === "unknown" || !allowedSet.has(event.updateType))) {
      return false;
    }
    return true;
  };

  const scope = computeSubscriptionCursorScope(
    environment,
    identity.id,
    installAllowedUpdates,
    parsed.name,
    canonicalFilter,
  );
  const cursor = parsed.rawCursor === undefined ? undefined : decodePushCursor(parsed.rawCursor, scope);

  return {
    name: parsed.name,
    canonicalFilter,
    scope,
    matches,
    cursor,
    maxAgeMs: parsed.maxAgeMs,
    heartbeatMs: parsed.heartbeatMs,
  };
}

function safeRoutingValue(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0) return undefined;
  if (Buffer.byteLength(value, "utf8") > MAX_ROUTING_VALUE_BYTES) return undefined;
  return value;
}

export function extractUpdateFields(
  update: RecordValue,
  updateId: number,
  botId: string,
  username: string | undefined,
  now: number,
): NormalizedTelegramEvent {
  const updateTypeRaw = Object.keys(update).find((key) => key !== "update_id" && record(update[key])) ?? "unknown";
  const updateType =
    updateTypeRaw.length > 0 && Buffer.byteLength(updateTypeRaw, "utf8") <= 128 ? updateTypeRaw : "unknown";
  const payload = record(update[updateType]) ?? {};
  const message = record(payload.message) ?? payload;
  const chat = record(message.chat);
  const chatId = isChatId(chat?.id) ? safeRoutingValue(String(chat.id)) : undefined;
  const chatType = typeof chat?.type === "string" ? safeRoutingValue(chat.type) : undefined;
  const messageId = isPositiveId(message.message_id) ? message.message_id : undefined;
  const messageThreadId = isPositiveId(message.message_thread_id) ? message.message_thread_id : undefined;
  const text =
    typeof message.text === "string"
      ? message.text
      : typeof message.caption === "string"
        ? message.caption
        : undefined;
  const entities = message.text !== undefined ? message.entities : message.caption_entities;
  const mentioned =
    username !== undefined &&
    text !== undefined &&
    (Array.isArray(entities)
      ? entities.some((value) => {
          const entity = record(value);
          return (
            entity?.type === "mention" &&
            typeof entity.offset === "number" &&
            typeof entity.length === "number" &&
            text.slice(entity.offset, entity.offset + entity.length).toLowerCase() === `@${username}`
          );
        })
      : new RegExp(`(^|[^A-Za-z0-9_@])@${username}(?![A-Za-z0-9_])`, "i").test(text));
  // An old callback's embedded message is not the time of the callback.
  const date =
    updateType === "edited_message" || updateType === "edited_channel_post" || updateType === "edited_business_message"
      ? payload.edit_date
      : payload.date;
  const timestampMs = typeof date === "number" && Number.isFinite(date) && date > 0 && date < 8.64e12 ? date * 1000 : now;
  const timestamp = new Date(timestampMs).toISOString();
  const data: RecordValue = {
    updateId,
    updateType,
    ...(chatId === undefined ? {} : { chatId }),
    ...(chatType === undefined ? {} : { chatType }),
    ...(messageId === undefined ? {} : { messageId }),
    ...(messageThreadId === undefined ? {} : { messageThreadId }),
    update,
  };
  const inboxHints: EventInboxHints = {
    subject: `Telegram ${updateType}`,
    ...(chatId === undefined ? {} : { groupKey: `chat:${chatId}` }),
    summary: text?.replace(/\s+/g, " ").trim().slice(0, 180) || `Telegram ${updateType}`,
    wakeClass: chatType === "private" || mentioned ? "immediate" : "windowed",
  };
  return {
    sourceEventId: `telegram:${botId}:${updateId}`,
    updateId,
    updateType,
    chatId,
    chatType,
    messageId,
    messageThreadId,
    timestampMs,
    timestamp,
    data,
    inboxHints,
  };
}

function buildActiveNotification(
  requestId: StreamRequestId,
  cursor: string,
  heartbeatMs: number,
  truncated = false,
): RecordValue {
  return {
    jsonrpc: "2.0",
    method: "notifications/events/active",
    params: {
      cursor,
      truncated,
      heartbeatMs,
      _meta: {
        [SUBSCRIPTION_ID_META_KEY]: requestId,
      },
    },
  };
}

function buildEventNotification(
  requestId: StreamRequestId,
  event: NormalizedTelegramEvent,
  cursor: string,
): RecordValue {
  return {
    jsonrpc: "2.0",
    method: "notifications/events/event",
    params: {
      eventId: event.sourceEventId,
      name: EVENT_NAME,
      timestamp: event.timestamp,
      data: event.data,
      cursor,
      _meta: {
        [SUBSCRIPTION_ID_META_KEY]: requestId,
        [INBOX_HINTS_META_KEY]: event.inboxHints,
      },
    },
  };
}

function buildHeartbeatNotification(
  requestId: StreamRequestId,
  cursor: string,
): RecordValue {
  return {
    jsonrpc: "2.0",
    method: "notifications/events/heartbeat",
    params: {
      cursor,
      _meta: {
        [SUBSCRIPTION_ID_META_KEY]: requestId,
      },
    },
  };
}

function buildTerminalErrorFrame(requestId: StreamRequestId, error: StructuredRpcError): RecordValue {
  return {
    jsonrpc: "2.0",
    id: requestId,
    error: {
      code: error.rpcCode,
      message: error.message,
      data: error.data,
    },
  };
}

/**
 * Shared single-bot Telegram `getUpdates` long-polling collector + per-subscription
 * matcher and bounded push dispatcher.
 */
export class TelegramEvents {
  private readonly buffer: Array<{ sequence: number; event: NormalizedTelegramEvent }> = [];
  private readonly seenIds = new Set<string>();
  private readonly streams = new Map<string, StreamEntry>();
  private readonly capacity: number;
  private readonly streamQueueCapacity: number;
  private readonly maxSeenIds: number;
  private readonly cursorTtlMs: number;
  private readonly defaultHeartbeatMs: number;
  private readonly longPollTimeoutSecs: number;
  private readonly getUpdatesLimit: number;
  private readonly backoffInitialMs: number;
  private readonly backoffMaxMs: number;
  private readonly now: () => number;
  private readonly onBeforeProcessUpdate?: (update: RecordValue) => void;

  private epoch: string | null = null;
  private liveGeneration = 0;
  private liveStatus: "idle" | "polling" | "backoff" = "idle";
  private sequence = 0;
  private nextOffset: number | undefined;
  private pollAbort: AbortController | null = null;
  private inFlightPolls = 0;
  private maxInFlightPolls = 0;
  private pollCount = 0;
  private conflictCount = 0;
  private backoffCount = 0;
  private backoffAttempt = 0;
  private closed = false;

  constructor(
    private readonly api: TelegramBotApi,
    private readonly dispatcher: FrameDispatcher,
    private readonly installAllowedUpdates: string[],
    env: NodeJS.ProcessEnv = api.env,
    options: TelegramEventsOptions = {},
  ) {
    this.capacity =
      options.capacity ??
      parseEnvInt(env, "TELEGRAM_LIVE_BUFFER_CAPACITY", 1, MAX_BUFFER_CAPACITY, DEFAULT_BUFFER_CAPACITY);
    this.streamQueueCapacity =
      options.streamQueueCapacity ??
      parseEnvInt(env, "TELEGRAM_STREAM_QUEUE_CAPACITY", 1, MAX_STREAM_QUEUE_CAPACITY, DEFAULT_STREAM_QUEUE_CAPACITY);
    this.maxSeenIds = Math.max(this.capacity * 4, 2048);
    this.cursorTtlMs =
      options.cursorTtlMs ??
      parseEnvInt(env, "TELEGRAM_CURSOR_TTL_MS", 1, MAX_CURSOR_TTL_MS, DEFAULT_CURSOR_TTL_MS);
    this.defaultHeartbeatMs =
      options.heartbeatMs ??
      parseEnvInt(env, "TELEGRAM_HEARTBEAT_MS", MIN_HEARTBEAT_MS, MAX_HEARTBEAT_MS, DEFAULT_HEARTBEAT_MS);
    this.longPollTimeoutSecs =
      options.longPollTimeoutSecs ??
      parseEnvInt(env, "TELEGRAM_LONG_POLL_TIMEOUT_SECS", 0, MAX_LONG_POLL_TIMEOUT_SECS, DEFAULT_LONG_POLL_TIMEOUT_SECS);
    this.getUpdatesLimit =
      options.getUpdatesLimit ??
      parseEnvInt(env, "TELEGRAM_GET_UPDATES_LIMIT", 1, MAX_GET_UPDATES_LIMIT, DEFAULT_GET_UPDATES_LIMIT);
    this.backoffInitialMs =
      options.backoffInitialMs ??
      parseEnvInt(env, "TELEGRAM_BACKOFF_INITIAL_MS", 1, MAX_BACKOFF_INITIAL_MS, DEFAULT_BACKOFF_INITIAL_MS);
    const configuredBackoffMax =
      options.backoffMaxMs ??
      parseEnvInt(env, "TELEGRAM_BACKOFF_MAX_MS", 1, MAX_BACKOFF_MAX_MS, DEFAULT_BACKOFF_MAX_MS);
    this.backoffMaxMs = Math.max(configuredBackoffMax, this.backoffInitialMs);
    this.now = options.now ?? Date.now;
    this.onBeforeProcessUpdate = options.onBeforeProcessUpdate;
    this.dispatcher.setStreamPuller((streamKey) => this.pullStreamFrame(streamKey));
  }

  hasStream(requestId: StreamRequestId): boolean {
    return this.streams.has(requestIdKey(requestId));
  }

  /**
   * Register a validated push subscription on the shared `getUpdates` loop.
   * Starts the single long-polling loop lazily on the first valid stream,
   * replays in-window buffered events up to the registration boundary for
   * same-epoch resumes, and delivers subsequently collected updates thereafter.
   */
  openStream(requestId: StreamRequestId, bound: BoundSubscription, identity: VerifiedBotIdentity): void {
    if (this.closed || !this.dispatcher.isHealthy()) {
      throw new StructuredRpcError(
        -32000,
        "Telegram event server is closed.",
        "UPSTREAM_UNAVAILABLE",
        "host",
        true,
      );
    }

    const key = requestIdKey(requestId);
    if (this.streams.has(key)) {
      throw new StructuredRpcError(
        -32602,
        "Duplicate active events/stream request id.",
        "INVALID_ARGUMENTS",
        "protocol",
        false,
      );
    }

    const now = this.now();
    const grantedHeartbeatMs = Math.min(
      Math.max(bound.heartbeatMs ?? this.defaultHeartbeatMs, MIN_HEARTBEAT_MS),
      MAX_HEARTBEAT_MS,
    );

    if (this.epoch === null) {
      if (bound.cursor !== undefined) {
        throw new StructuredRpcError(
          -32000,
          "Telegram stream cursor is expired or belongs to a previous collection epoch.",
          "CURSOR_EXPIRED",
          "stream",
          false,
        );
      }

      const epoch = randomBytes(16).toString("hex");
      const generation = ++this.liveGeneration;
      this.epoch = epoch;
      this.sequence = 0;
      this.nextOffset = undefined;
      this.backoffAttempt = 0;
      this.buffer.length = 0;
      this.seenIds.clear();
      this.liveStatus = "polling";
      const controller = new AbortController();
      this.pollAbort = controller;

      const activeCursor = encodePushCursor(bound.scope, epoch, 0, now);
      const entry: StreamEntry = {
        key,
        requestId,
        subscriptionName: bound.name,
        scope: bound.scope,
        epoch,
        matches: bound.matches,
        heartbeatMs: grantedHeartbeatMs,
        pendingActive: buildActiveNotification(requestId, activeCursor, grantedHeartbeatMs, false),
        eventQueue: [],
        heartbeatDue: false,
        closed: false,
      };
      this.streams.set(key, entry);
      this.armHeartbeat(entry);
      this.dispatcher.notifyStreamReady(key);
      void this.runPollLoop(generation, identity, controller);
      return;
    }

    // Active polling epoch: validate cursor (if present), freeze sequence
    // boundary, snapshot matching replay up to that boundary, then attach live.
    let replayEntries: Array<{ sequence: number; event: NormalizedTelegramEvent }> = [];
    const boundarySeq = this.sequence;
    let activeSeq = boundarySeq;
    let truncated = false;

    if (bound.cursor !== undefined) {
      if (bound.cursor.epoch !== this.epoch) {
        throw new StructuredRpcError(
          -32000,
          "Telegram stream cursor belongs to a previous collection epoch.",
          "CURSOR_EXPIRED",
          "stream",
          false,
        );
      }
      if (now - bound.cursor.observedAtMs >= this.cursorTtlMs) {
        throw new StructuredRpcError(
          -32000,
          "Telegram stream cursor has expired.",
          "CURSOR_EXPIRED",
          "stream",
          false,
        );
      }
      if (bound.cursor.sequence > boundarySeq) {
        throw new StructuredRpcError(
          -32602,
          "Telegram stream cursor is ahead of this process.",
          "INVALID_CURSOR",
          "subscription",
          false,
        );
      }
      const floor = (this.buffer[0]?.sequence ?? boundarySeq + 1) - 1;
      if (bound.cursor.sequence < floor) {
        throw new StructuredRpcError(
          -32000,
          "Telegram stream cursor fell outside the in-memory replay window.",
          "CURSOR_EXPIRED",
          "stream",
          false,
        );
      }

      const cutoff = bound.maxAgeMs === undefined ? -Infinity : now - bound.maxAgeMs;
      const matchingSinceCursor = this.buffer.filter(
        (item) =>
          item.sequence > bound.cursor!.sequence &&
          item.sequence <= boundarySeq &&
          bound.matches(item.event),
      );
      replayEntries = matchingSinceCursor.filter((item) => item.event.timestampMs >= cutoff);
      truncated = replayEntries.length < matchingSinceCursor.length;
      if (replayEntries.length > this.streamQueueCapacity) {
        throw new StructuredRpcError(
          -32000,
          "Telegram subscription queue overflowed during catch-up.",
          "CURSOR_EXPIRED",
          "subscription",
          false,
        );
      }
      if (replayEntries.length > 0 || truncated) {
        activeSeq = bound.cursor.sequence;
      }
    }

    const activeCursor = encodePushCursor(bound.scope, this.epoch, activeSeq, now);
    const entry: StreamEntry = {
      key,
      requestId,
      subscriptionName: bound.name,
      scope: bound.scope,
      epoch: this.epoch,
      matches: bound.matches,
      heartbeatMs: grantedHeartbeatMs,
      pendingActive: buildActiveNotification(requestId, activeCursor, grantedHeartbeatMs, truncated),
      eventQueue: replayEntries.map((item) =>
        buildEventNotification(
          requestId,
          item.event,
          encodePushCursor(bound.scope, this.epoch!, item.sequence, now),
        ),
      ),
      heartbeatDue: false,
      closed: false,
    };
    this.streams.set(key, entry);
    this.armHeartbeat(entry);
    this.dispatcher.notifyStreamReady(key);
  }

  /**
   * Idempotently cancel one stream, discard its pending queue, and abort the
   * shared `getUpdates` long-polling loop when the last active stream exits.
   */
  cancelStream(requestId: StreamRequestId): boolean {
    const key = requestIdKey(requestId);
    const entry = this.streams.get(key);
    if (!entry) return false;
    this.cleanupStreamEntry(entry);
    if (this.streams.size === 0 && this.epoch !== null) {
      this.stopEpoch();
    }
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of [...this.streams.values()]) {
      this.cleanupStreamEntry(entry);
    }
    this.stopEpoch();
  }

  diagnostics(): TelegramLiveDiagnostics {
    return {
      liveStatus: this.liveStatus,
      activeStreams: this.streams.size,
      epoch: this.epoch,
      sequence: this.sequence,
      nextOffset: this.nextOffset ?? null,
      bufferedEvents: this.buffer.length,
      bufferCapacity: this.capacity,
      streamQueueCapacity: this.streamQueueCapacity,
      inFlightPolls: this.inFlightPolls,
      maxInFlightPolls: this.maxInFlightPolls,
      pollCount: this.pollCount,
      conflictCount: this.conflictCount,
      backoffCount: this.backoffCount,
    };
  }

  private pullStreamFrame(streamKey: string): PulledStreamFrame | null {
    const entry = this.streams.get(streamKey);
    if (!entry || entry.closed) return null;

    if (entry.pendingActive !== null) {
      const frame = entry.pendingActive;
      entry.pendingActive = null;
      return { frame, hasMore: entry.eventQueue.length > 0 || entry.heartbeatDue };
    }
    if (entry.eventQueue.length > 0) {
      const frame = entry.eventQueue.shift()!;
      return { frame, hasMore: entry.eventQueue.length > 0 || entry.heartbeatDue };
    }
    if (entry.heartbeatDue) {
      entry.heartbeatDue = false;
      if (this.epoch === null || entry.epoch !== this.epoch) {
        return null;
      }
      const cursor = encodePushCursor(entry.scope, this.epoch, this.sequence, this.now());
      return {
        frame: buildHeartbeatNotification(entry.requestId, cursor),
        hasMore: false,
      };
    }
    return null;
  }

  private isGenerationActive(generation: number, signal: AbortSignal): boolean {
    return !this.closed && !signal.aborted && generation === this.liveGeneration && this.epoch !== null && this.streams.size > 0;
  }

  private async runPollLoop(
    generation: number,
    identity: VerifiedBotIdentity,
    controller: AbortController,
  ): Promise<void> {
    const { signal } = controller;
    while (this.isGenerationActive(generation, signal)) {
      this.liveStatus = "polling";
      this.pollCount++;
      this.inFlightPolls++;
      if (this.inFlightPolls > this.maxInFlightPolls) {
        this.maxInFlightPolls = this.inFlightPolls;
      }

      let batch: unknown[];
      try {
        batch = await this.api.getUpdates(
          this.nextOffset,
          this.getUpdatesLimit,
          this.installAllowedUpdates,
          { timeoutSecs: this.longPollTimeoutSecs, signal },
        );
      } catch (error) {
        this.inFlightPolls--;
        if (!this.isGenerationActive(generation, signal) || error instanceof BotApiAbortedError) {
          return;
        }
        const fatalError = this.classifyFatalPollError(error);
        if (fatalError) {
          if (fatalError.data.code === "GET_UPDATES_CONFLICT") {
            this.conflictCount++;
          }
          this.failEpoch(generation, fatalError);
          return;
        }
        const delayMs = this.nextBackoffDelayMs(error);
        this.backoffCount++;
        this.liveStatus = "backoff";
        await sleep(delayMs, undefined, { signal }).catch(() => undefined);
        continue;
      }

      this.inFlightPolls--;
      if (!this.isGenerationActive(generation, signal)) {
        return;
      }

      const batchOk = this.processBatch(generation, identity, batch);
      if (!this.isGenerationActive(generation, signal)) {
        return;
      }

      if (!batchOk) {
        const delayMs = this.nextBackoffDelayMs(undefined);
        this.backoffCount++;
        this.liveStatus = "backoff";
        await sleep(delayMs, undefined, { signal }).catch(() => undefined);
        continue;
      }

      this.backoffAttempt = 0;
      // Yield a macrotask on empty 0-second polls so inbound cancellations stay responsive.
      if (batch.length === 0 && this.longPollTimeoutSecs === 0) {
        await sleep(1, undefined, { signal }).catch(() => undefined);
      }
    }
  }

  /**
   * Process an ordered batch strictly by contiguous handled prefix:
   * each update is validated, deduplicated, normalized once, buffered, and
   * fanned out to all matching streams (terminating any overflowing stream)
   * before `nextOffset` advances to `update_id + 1`. Stops immediately at any
   * failing item without skipping past it.
   */
  private processBatch(generation: number, identity: VerifiedBotIdentity, batch: unknown[]): boolean {
    let lastBatchUpdateId: number | undefined;
    for (const rawItem of batch) {
      if (this.closed || generation !== this.liveGeneration || this.epoch === null || this.streams.size === 0) {
        return true;
      }
      const item = record(rawItem);
      const id = item?.update_id;
      if (
        !item ||
        !isPositiveId(id) ||
        id === Number.MAX_SAFE_INTEGER ||
        (lastBatchUpdateId !== undefined && id < lastBatchUpdateId)
      ) {
        return false;
      }

      const sourceEventId = `telegram:${identity.id}:${id}`;
      if (this.seenIds.has(sourceEventId)) {
        lastBatchUpdateId = id;
        this.nextOffset = Math.max(this.nextOffset ?? 0, id + 1);
        continue;
      }

      const receivedAt = this.now();
      let event: NormalizedTelegramEvent;
      try {
        this.onBeforeProcessUpdate?.(item);
        event = extractUpdateFields(item, id, identity.id, identity.username, receivedAt);
      } catch {
        return false;
      }

      this.seenIds.add(event.sourceEventId);
      if (this.seenIds.size > this.maxSeenIds) {
        const oldest = this.seenIds.values().next().value;
        if (oldest !== undefined) this.seenIds.delete(oldest);
      }

      const seq = ++this.sequence;
      this.buffer.push({ sequence: seq, event });
      if (this.buffer.length > this.capacity) {
        this.buffer.shift();
      }

      const currentEpoch = this.epoch;
      for (const entry of [...this.streams.values()]) {
        if (entry.closed || entry.epoch !== currentEpoch) continue;
        if (!entry.matches(event)) continue;
        if (entry.eventQueue.length >= this.streamQueueCapacity) {
          this.terminateStream(
            entry,
            new StructuredRpcError(
              -32000,
              "Telegram subscription outbound queue overflowed; continuity lost for this stream.",
              "CURSOR_EXPIRED",
              "subscription",
              false,
            ),
          );
          continue;
        }
        const cursor = encodePushCursor(entry.scope, currentEpoch, seq, receivedAt);
        entry.eventQueue.push(buildEventNotification(entry.requestId, event, cursor));
        this.dispatcher.notifyStreamReady(entry.key);
      }

      lastBatchUpdateId = id;
      this.nextOffset = Math.max(this.nextOffset ?? 0, id + 1);

      if (this.streams.size === 0 && this.epoch !== null) {
        this.stopEpoch();
        return true;
      }
    }
    return true;
  }

  private classifyFatalPollError(error: unknown): StructuredRpcError | null {
    if (error instanceof GetUpdatesConflictError || (error instanceof BotApiHttpError && error.status === 409)) {
      return new StructuredRpcError(
        -32000,
        "Telegram getUpdates failed (HTTP 409).",
        "GET_UPDATES_CONFLICT",
        "host",
        true,
        DEFAULT_CONFLICT_RETRY_AFTER_MS,
      );
    }
    if (error instanceof BotApiAuthError || (error instanceof BotApiHttpError && error.status === 401)) {
      return new StructuredRpcError(
        -32000,
        error.message,
        "AUTHENTICATION_FAILED",
        "host",
        false,
      );
    }
    if (error instanceof BotApiHttpError && error.status === 403) {
      return new StructuredRpcError(
        -32000,
        error.message,
        "PERMISSION_DENIED",
        "host",
        false,
      );
    }
    return null;
  }

  private nextBackoffDelayMs(error: unknown): number {
    this.backoffAttempt++;
    const expDelay = Math.min(
      this.backoffInitialMs * 2 ** Math.min(this.backoffAttempt - 1, 20),
      this.backoffMaxMs,
    );
    if (
      error instanceof BotApiHttpError &&
      error.status === 429 &&
      error.retryAfterMs !== undefined &&
      error.retryAfterMs > 0
    ) {
      return Math.min(error.retryAfterMs, MAX_RETRY_AFTER_MS, this.backoffMaxMs);
    }
    return expDelay;
  }

  private failEpoch(generation: number, terminalError: StructuredRpcError): void {
    if (this.closed || generation !== this.liveGeneration || this.epoch === null) return;
    const affected = [...this.streams.values()];
    this.stopEpoch();
    for (const entry of affected) {
      this.cleanupStreamEntry(entry);
      this.dispatcher.sendControl(buildTerminalErrorFrame(entry.requestId, terminalError));
    }
  }

  private armHeartbeat(entry: StreamEntry): void {
    if (entry.closed || entry.heartbeatTimer !== undefined) return;
    entry.heartbeatTimer = setInterval(() => {
      if (entry.closed || this.closed || this.epoch !== entry.epoch) {
        return;
      }
      entry.heartbeatDue = true;
      this.dispatcher.notifyStreamReady(entry.key);
    }, entry.heartbeatMs);
  }

  private terminateStream(entry: StreamEntry, error: StructuredRpcError): void {
    if (entry.closed) return;
    this.cleanupStreamEntry(entry);
    this.dispatcher.sendControl(buildTerminalErrorFrame(entry.requestId, error));
  }

  private cleanupStreamEntry(entry: StreamEntry): void {
    entry.closed = true;
    entry.pendingActive = null;
    entry.eventQueue.length = 0;
    entry.heartbeatDue = false;
    if (entry.heartbeatTimer !== undefined) {
      clearInterval(entry.heartbeatTimer);
      entry.heartbeatTimer = undefined;
    }
    this.streams.delete(entry.key);
    this.dispatcher.removeStream(entry.key);
  }

  private stopEpoch(): void {
    this.liveGeneration++;
    this.epoch = null;
    this.liveStatus = "idle";
    this.sequence = 0;
    this.nextOffset = undefined;
    this.backoffAttempt = 0;
    this.buffer.length = 0;
    this.seenIds.clear();
    if (this.pollAbort !== null) {
      const controller = this.pollAbort;
      this.pollAbort = null;
      controller.abort();
    }
  }
}

export { BotApiError };
