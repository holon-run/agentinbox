import { createHash, randomBytes } from "node:crypto";
import { nonEmpty, record, type RecordValue } from "./common";
import { StructuredRpcError } from "./errors";
import {
  MESSAGE_EVENT,
  type ConnectionState,
  type LiveFeed,
  type VerifiedAppIdentity,
} from "./feishu";
import type { FrameDispatcher, PulledStreamFrame } from "./writer";

export const MENTIONS_EVENT = "feishu.mentions";
export const CHAT_MESSAGES_EVENT = "feishu.chat.messages";
export const SUBSCRIPTION_ID_META_KEY = "io.modelcontextprotocol/subscriptionId";
export const INBOX_HINTS_META_KEY = "io.holon.inbox";

const CURSOR_VERSION = 3;
const CURSOR_SCOPE_TAG = "feishu:push:v1";
const DEFAULT_BUFFER_CAPACITY = 512;
const MAX_BUFFER_CAPACITY = 10_000;
const DEFAULT_STREAM_QUEUE_CAPACITY = 512;
const MAX_STREAM_QUEUE_CAPACITY = 10_000;
const DEFAULT_CURSOR_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CURSOR_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_HEARTBEAT_MS = 30_000;
const MIN_HEARTBEAT_MS = 20;
const MAX_HEARTBEAT_MS = 300_000;
const MAX_CHAT_IDS = 128;
const MAX_MENTION_IDS = 128;
const MAX_ROUTING_VALUE_BYTES = 256;
const MAX_SOURCE_EVENT_ID_BYTES = 256;
const MAX_CURSOR_BYTES = 256;

const SAFE_MESSAGE_FALLBACK_EVENT_TYPES = new Set<string>([MESSAGE_EVENT]);
const STREAM_PARAM_KEYS = new Set(["name", "arguments", "cursor", "maxAgeMs", "heartbeatMs", "_meta"]);

const label = { type: "string", minLength: 1 };
const chatIdList = { type: "array", minItems: 1, maxItems: MAX_CHAT_IDS, uniqueItems: true, items: label };
const supportedEventTypes = { type: "array", minItems: 1, maxItems: 1, items: { const: MESSAGE_EVENT } };
const liveBoundary =
  "Live_only push stream backed by one shared Feishu WebSocket per bot instance. " +
  "No upstream historical replay; in-process recovery covers only the active collection epoch within the bounded memory window.";

const payloadSchema = {
  type: "object",
  required: ["eventType", "message"],
  properties: {
    eventType: { const: MESSAGE_EVENT },
    chatId: label,
    messageId: label,
    message: { type: "object" },
    sender: { type: "object" },
  },
};

export const eventDescriptors = [
  {
    name: MENTIONS_EVENT,
    description: `Live messages that mention the provided openId or the current bot. ${liveBoundary}`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        openId: label,
        chatId: label,
        chatIds: chatIdList,
        eventTypes: supportedEventTypes,
      },
    },
    payloadSchema,
    delivery: ["push"],
  },
  {
    name: CHAT_MESSAGES_EVENT,
    description: `Live messages in one chat, a chat allowlist, or explicitly all visible chats. ${liveBoundary}`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      oneOf: [{ required: ["chatId"] }, { required: ["chatIds"] }, { required: ["allChats"] }],
      properties: {
        chatId: label,
        chatIds: chatIdList,
        allChats: { const: true },
        eventTypes: supportedEventTypes,
      },
    },
    payloadSchema,
    delivery: ["push"],
  },
];

export type FeishuEventName = typeof MENTIONS_EVENT | typeof CHAT_MESSAGES_EVENT;
export type StreamRequestId = string | number;

export function isEventName(value: string): value is FeishuEventName {
  return value === MENTIONS_EVENT || value === CHAT_MESSAGES_EVENT;
}

export function requestIdKey(id: StreamRequestId): string {
  return `${typeof id}:${String(id)}`;
}

export type CanonicalSubscriptionFilter =
  | {
      kind: "all_chats";
      eventTypes: string[];
    }
  | {
      kind: "chats";
      chatIds: string[];
      eventTypes: string[];
    }
  | {
      kind: "mentions";
      openId: string;
      chatIds?: string[];
      eventTypes: string[];
    };

export interface ParsedStreamRequest {
  name: FeishuEventName;
  chatIds?: string[];
  allChats: boolean;
  openId?: string;
  eventTypes: string[];
  rawCursor?: string;
  maxAgeMs?: number;
  heartbeatMs?: number;
}

export interface BoundSubscription {
  name: FeishuEventName;
  canonicalFilter: CanonicalSubscriptionFilter;
  scope: string;
  matches: (event: NormalizedLiveEvent) => boolean;
  cursor?: DecodedCursor;
  maxAgeMs?: number;
  heartbeatMs?: number;
}

export interface EventInboxHints {
  subject: string;
  groupKey?: string;
  summary: string;
  wakeClass: "immediate" | "windowed";
}

export interface UnidentifiableEventDiagnostic {
  eventType: string;
  reason: string;
  observedAt: string;
}

export interface FeishuLiveDiagnostics {
  liveStatus: ConnectionState | "idle";
  activeStreams: number;
  epoch: string | null;
  unidentifiableEventCount: number;
  lastUnidentifiableEvent: UnidentifiableEventDiagnostic | null;
  bufferedEvents: number;
  bufferCapacity: number;
  streamQueueCapacity: number;
  disconnectCount: number;
}

export interface FeishuEventsOptions {
  capacity?: number;
  streamQueueCapacity?: number;
  cursorTtlMs?: number;
  heartbeatMs?: number;
  now?: () => number;
  onDiagnostic?: (entry: UnidentifiableEventDiagnostic) => void;
}

export interface NormalizedLiveEvent {
  sourceEventId: string;
  eventType: string;
  eligibleDescriptors: string[];
  chatId?: string;
  chatType?: string;
  messageId?: string;
  messageType?: string;
  message: RecordValue;
  sender?: RecordValue;
  mentionIds: string[];
  text: string;
  timestampMs: number;
}

type NormalizeOutcome =
  | { ok: true; event: NormalizedLiveEvent }
  | { ok: false; eventType: string; reason: string };

interface DecodedCursor {
  epoch: string;
  sequence: number;
  observedAtMs: number;
}

interface StreamEntry {
  readonly key: string;
  readonly requestId: StreamRequestId;
  readonly subscriptionName: FeishuEventName;
  readonly scope: string;
  readonly epoch: string;
  readonly matches: (event: NormalizedLiveEvent) => boolean;
  readonly heartbeatMs: number;
  ready: boolean;
  pendingActive: RecordValue | null;
  readonly eventQueue: RecordValue[];
  heartbeatDue: boolean;
  heartbeatTimer?: ReturnType<typeof setInterval>;
  closed: boolean;
}

function validateRoutingIdentifier(value: unknown, field: string, scope: "subscription" | "stream"): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value !== value.trim() ||
    /[\x00-\x1f\x7f]/.test(value) ||
    Buffer.byteLength(value, "utf8") > MAX_ROUTING_VALUE_BYTES
  ) {
    throw new StructuredRpcError(-32602, `Invalid ${field}.`, "INVALID_ARGUMENTS", scope, false);
  }
  return value;
}

function safeRoutingValue(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) return undefined;
  if (/[\x00-\x1f\x7f]/.test(value)) return undefined;
  if (Buffer.byteLength(value, "utf8") > MAX_ROUTING_VALUE_BYTES) return undefined;
  return value;
}

function safeIdentityPart(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) return undefined;
  if (/[\s\x00-\x1f\x7f]/.test(value)) return undefined;
  return value;
}

function parseChatIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CHAT_IDS) {
    throw new StructuredRpcError(
      -32602,
      "chatIds must be a non-empty array of unique chat IDs.",
      "INVALID_ARGUMENTS",
      "subscription",
      false,
    );
  }
  const unique = new Set<string>();
  for (const item of value) {
    const id = validateRoutingIdentifier(item, "chatId", "subscription");
    if (unique.has(id)) {
      throw new StructuredRpcError(
        -32602,
        "chatIds must contain unique, non-empty chat IDs.",
        "INVALID_ARGUMENTS",
        "subscription",
        false,
      );
    }
    unique.add(id);
  }
  return [...unique].sort();
}

function parseEventTypes(value: unknown): string[] {
  if (value === undefined) return [MESSAGE_EVENT];
  if (!Array.isArray(value) || value.length !== 1 || value[0] !== MESSAGE_EVENT) {
    throw new StructuredRpcError(
      -32602,
      `eventTypes must be ["${MESSAGE_EVENT}"].`,
      "INVALID_ARGUMENTS",
      "subscription",
      false,
    );
  }
  return [MESSAGE_EVENT];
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
  appId: string,
  eventName: FeishuEventName,
  canonicalFilter: CanonicalSubscriptionFilter,
): string {
  return createHash("sha256")
    .update(JSON.stringify([CURSOR_SCOPE_TAG, environment, appId, eventName, canonicalFilter]))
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

function decodePushCursor(raw: string, expectedScope: string): DecodedCursor {
  if (raw.length === 0 || raw.length > MAX_CURSOR_BYTES || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw new StructuredRpcError(
      -32602,
      "Invalid Feishu stream cursor.",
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
      "Invalid Feishu stream cursor or subscription scope mismatch.",
      "INVALID_CURSOR",
      "subscription",
      false,
    );
  }
}

/**
 * Pure synchronous parameter validation for `events/stream` before touching
 * credentials, network identity lookup, or the shared WebSocket collector.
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
  if (!isEventName(params.name)) {
    throw new StructuredRpcError(
      -32023,
      "Unknown Feishu event.",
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

  const allowedArgKeys =
    params.name === MENTIONS_EVENT
      ? ["openId", "chatId", "chatIds", "eventTypes"]
      : ["chatId", "chatIds", "allChats", "eventTypes"];
  for (const key of Object.keys(args)) {
    if (!allowedArgKeys.includes(key)) {
      throw new StructuredRpcError(
        -32602,
        "Unsupported event argument.",
        "INVALID_ARGUMENTS",
        "subscription",
        false,
      );
    }
  }

  const eventTypes = parseEventTypes(args.eventTypes);
  const maxAgeMs = parseNonNegativeInt(params.maxAgeMs, "maxAgeMs");
  const heartbeatMs = parsePositiveInt(params.heartbeatMs, "heartbeatMs");

  let rawCursor: string | undefined;
  if (params.cursor !== undefined && params.cursor !== null) {
    if (typeof params.cursor !== "string" || params.cursor.length === 0 || params.cursor.length > MAX_CURSOR_BYTES || !/^[A-Za-z0-9_-]+$/.test(params.cursor)) {
      throw new StructuredRpcError(
        -32602,
        "Invalid Feishu stream cursor.",
        "INVALID_CURSOR",
        "subscription",
        false,
      );
    }
    rawCursor = params.cursor;
  }

  if (params.name === CHAT_MESSAGES_EVENT) {
    const selections = [args.chatId, args.chatIds, args.allChats].filter((v) => v !== undefined);
    if (selections.length !== 1 || (args.allChats !== undefined && args.allChats !== true)) {
      throw new StructuredRpcError(
        -32602,
        "Provide exactly one of chatId, chatIds, or allChats: true.",
        "INVALID_ARGUMENTS",
        "subscription",
        false,
      );
    }
    if (args.allChats === true) {
      return {
        name: CHAT_MESSAGES_EVENT,
        allChats: true,
        eventTypes,
        rawCursor,
        maxAgeMs,
        heartbeatMs,
      };
    }
    const chatIds =
      args.chatId !== undefined
        ? [validateRoutingIdentifier(args.chatId, "chatId", "subscription")]
        : parseChatIds(args.chatIds);
    return {
      name: CHAT_MESSAGES_EVENT,
      chatIds,
      allChats: false,
      eventTypes,
      rawCursor,
      maxAgeMs,
      heartbeatMs,
    };
  }

  // `feishu.mentions`
  if (args.chatId !== undefined && args.chatIds !== undefined) {
    throw new StructuredRpcError(
      -32602,
      "Specify either chatId or chatIds, not both.",
      "INVALID_ARGUMENTS",
      "subscription",
      false,
    );
  }
  const openId =
    args.openId === undefined ? undefined : validateRoutingIdentifier(args.openId, "openId", "subscription");
  const chatIds =
    args.chatId !== undefined
      ? [validateRoutingIdentifier(args.chatId, "chatId", "subscription")]
      : args.chatIds !== undefined
        ? parseChatIds(args.chatIds)
        : undefined;

  return {
    name: MENTIONS_EVENT,
    chatIds,
    allChats: false,
    openId,
    eventTypes,
    rawCursor,
    maxAgeMs,
    heartbeatMs,
  };
}

/**
 * Bind a validated `events/stream` request to the verified app identity,
 * compile its local matcher, compute the cursor scope, and decode/verify any
 * incoming cursor against that exact scope.
 */
export function bindSubscription(
  parsed: ParsedStreamRequest,
  identity: VerifiedAppIdentity,
): BoundSubscription {
  let canonicalFilter: CanonicalSubscriptionFilter;
  let matches: (event: NormalizedLiveEvent) => boolean;

  if (parsed.name === CHAT_MESSAGES_EVENT) {
    if (parsed.allChats) {
      canonicalFilter = { kind: "all_chats", eventTypes: parsed.eventTypes };
      matches = (event) => event.eventType === MESSAGE_EVENT;
    } else {
      const chatIds = parsed.chatIds!;
      const chatSet = new Set(chatIds);
      canonicalFilter = { kind: "chats", chatIds, eventTypes: parsed.eventTypes };
      matches = (event) =>
        event.eventType === MESSAGE_EVENT && event.chatId !== undefined && chatSet.has(event.chatId);
    }
  } else {
    let targetOpenId = parsed.openId;
    if (targetOpenId === undefined) {
      const verifiedBotOpenId = safeRoutingValue(identity.botOpenId);
      if (!verifiedBotOpenId) {
        throw new StructuredRpcError(
          -32000,
          "Could not resolve default Feishu bot open_id.",
          "IDENTITY_UNAVAILABLE",
          "host",
          false,
        );
      }
      targetOpenId = verifiedBotOpenId;
    }
    const chatIds = parsed.chatIds;
    const chatSet = chatIds ? new Set(chatIds) : undefined;
    canonicalFilter = {
      kind: "mentions",
      openId: targetOpenId,
      ...(chatIds === undefined ? {} : { chatIds }),
      eventTypes: parsed.eventTypes,
    };
    matches = (event) =>
      event.eventType === MESSAGE_EVENT &&
      event.mentionIds.includes(targetOpenId) &&
      (chatSet === undefined || (event.chatId !== undefined && chatSet.has(event.chatId)));
  }

  const scope = computeSubscriptionCursorScope(
    identity.environment,
    identity.appId,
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

export function normalizeLiveEvent(rawInput: unknown, receivedAt: number): NormalizeOutcome {
  const raw = record(rawInput);
  if (!raw) {
    return { ok: false, eventType: "unknown", reason: "malformed_event_envelope" };
  }
  const header = record(raw.header);
  const body = record(raw.event) ?? raw;
  const message = record(body.message);
  const explicitEventType = nonEmpty(header?.event_type) ?? nonEmpty(raw.event_type);
  const eventType = explicitEventType ?? (message ? MESSAGE_EVENT : undefined);
  if (!eventType || Buffer.byteLength(eventType, "utf8") > 128) {
    return { ok: false, eventType: "unknown", reason: "missing_or_invalid_event_type" };
  }

  const eventKey = safeIdentityPart(header?.event_id) ?? safeIdentityPart(raw.event_id);
  const messageId = safeIdentityPart(message?.message_id);

  let sourceEventId: string | undefined;
  if (eventKey) {
    const candidate = `feishu:event:${eventKey}`;
    if (Buffer.byteLength(candidate, "utf8") <= MAX_SOURCE_EVENT_ID_BYTES) {
      sourceEventId = candidate;
    } else {
      return { ok: false, eventType, reason: "source_event_id_too_long" };
    }
  } else if (SAFE_MESSAGE_FALLBACK_EVENT_TYPES.has(eventType)) {
    if (messageId) {
      const candidate = `feishu:message:${messageId}`;
      if (Buffer.byteLength(candidate, "utf8") <= MAX_SOURCE_EVENT_ID_BYTES) {
        sourceEventId = candidate;
      } else {
        return { ok: false, eventType, reason: "fallback_message_id_too_long" };
      }
    } else {
      return { ok: false, eventType, reason: "missing_event_and_message_id" };
    }
  } else {
    return { ok: false, eventType, reason: "missing_event_id_unsafe_fallback_type" };
  }

  if (eventType !== MESSAGE_EVENT) {
    return { ok: false, eventType, reason: "unsupported_event_type" };
  }

  const normalizedMessage = message ?? {};
  const chatId = safeRoutingValue(normalizedMessage.chat_id);
  const chatType = safeRoutingValue(normalizedMessage.chat_type);
  const messageType = safeRoutingValue(normalizedMessage.message_type);

  const mentionSet = new Set<string>();
  if (Array.isArray(normalizedMessage.mentions)) {
    for (const entry of normalizedMessage.mentions) {
      const id = safeRoutingValue(record(record(entry)?.id)?.open_id);
      if (id) {
        mentionSet.add(id);
        if (mentionSet.size >= MAX_MENTION_IDS) break;
      }
    }
  }
  const mentionIds = [...mentionSet];

  let text: string | undefined;
  try {
    const parsed: unknown = JSON.parse(typeof normalizedMessage.content === "string" ? normalizedMessage.content : "");
    text = nonEmpty(record(parsed)?.text);
  } catch {
    // Not all upstream content is JSON text.
  }

  const timestampMs =
    typeof normalizedMessage.create_time === "string" && /^\d+$/.test(normalizedMessage.create_time)
      ? new Date(Number(normalizedMessage.create_time)).getTime()
      : NaN;

  const eligibleDescriptors = mentionIds.length > 0 ? [CHAT_MESSAGES_EVENT, MENTIONS_EVENT] : [CHAT_MESSAGES_EVENT];
  const summary = (text ?? `Feishu ${messageType ?? "chat"} message`)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);

  return {
    ok: true,
    event: {
      sourceEventId,
      eventType,
      eligibleDescriptors,
      chatId,
      chatType,
      messageId,
      messageType,
      message: normalizedMessage,
      sender: record(body.sender),
      mentionIds,
      text: summary || "Feishu chat message",
      timestampMs: Number.isFinite(timestampMs) ? timestampMs : receivedAt,
    },
  };
}

function buildEventPayload(event: NormalizedLiveEvent): RecordValue {
  return {
    eventType: event.eventType,
    ...(event.chatId === undefined ? {} : { chatId: event.chatId }),
    ...(event.messageId === undefined ? {} : { messageId: event.messageId }),
    message: event.message,
    ...(event.sender === undefined ? {} : { sender: event.sender }),
  };
}

function buildInboxHints(subscriptionName: FeishuEventName, event: NormalizedLiveEvent): EventInboxHints {
  return {
    subject: event.chatId ? `Feishu message in ${event.chatId}` : "Feishu message",
    ...(event.chatId === undefined ? {} : { groupKey: `chat:${event.chatId}` }),
    summary: event.text,
    wakeClass: subscriptionName === MENTIONS_EVENT || event.chatType === "p2p" ? "immediate" : "windowed",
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
  subscriptionName: FeishuEventName,
  event: NormalizedLiveEvent,
  cursor: string,
): RecordValue {
  return {
    jsonrpc: "2.0",
    method: "notifications/events/event",
    params: {
      eventId: event.sourceEventId,
      name: subscriptionName,
      timestamp: new Date(event.timestampMs).toISOString(),
      data: buildEventPayload(event),
      cursor,
      _meta: {
        [SUBSCRIPTION_ID_META_KEY]: requestId,
        [INBOX_HINTS_META_KEY]: buildInboxHints(subscriptionName, event),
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
 * Shared single-bot live WebSocket event source + per-subscription matcher and
 * bounded push dispatcher.
 */
export class FeishuEvents {
  private readonly buffer: Array<{ sequence: number; event: NormalizedLiveEvent }> = [];
  private readonly seenIds = new Set<string>();
  private readonly streams = new Map<string, StreamEntry>();
  private readonly capacity: number;
  private readonly streamQueueCapacity: number;
  private readonly maxSeenIds: number;
  private readonly cursorTtlMs: number;
  private readonly defaultHeartbeatMs: number;
  private readonly now: () => number;
  private readonly onDiagnostic?: (entry: UnidentifiableEventDiagnostic) => void;

  private epoch: string | null = null;
  private liveGeneration = 0;
  private liveStatus: ConnectionState | "idle" = "idle";
  private sequence = 0;
  private disconnectCount = 0;
  private closed = false;
  private unidentifiableEventCount = 0;
  private lastUnidentifiableEvent: UnidentifiableEventDiagnostic | null = null;

  constructor(
    private readonly feed: LiveFeed,
    private readonly dispatcher: FrameDispatcher,
    env: NodeJS.ProcessEnv = process.env,
    options: FeishuEventsOptions = {},
  ) {
    this.capacity = options.capacity ?? parseEnvInt(env, "FEISHU_LIVE_BUFFER_CAPACITY", 1, MAX_BUFFER_CAPACITY, DEFAULT_BUFFER_CAPACITY);
    this.streamQueueCapacity =
      options.streamQueueCapacity ??
      parseEnvInt(env, "FEISHU_STREAM_QUEUE_CAPACITY", 1, MAX_STREAM_QUEUE_CAPACITY, DEFAULT_STREAM_QUEUE_CAPACITY);
    this.maxSeenIds = Math.max(this.capacity * 4, 2048);
    this.cursorTtlMs = options.cursorTtlMs ?? parseEnvInt(env, "FEISHU_CURSOR_TTL_MS", 1, MAX_CURSOR_TTL_MS, DEFAULT_CURSOR_TTL_MS);
    this.defaultHeartbeatMs =
      options.heartbeatMs ?? parseEnvInt(env, "FEISHU_HEARTBEAT_MS", MIN_HEARTBEAT_MS, MAX_HEARTBEAT_MS, DEFAULT_HEARTBEAT_MS);
    this.now = options.now ?? Date.now;
    this.onDiagnostic = options.onDiagnostic;
    this.dispatcher.setStreamPuller((streamKey) => this.pullStreamFrame(streamKey));
  }

  hasStream(requestId: StreamRequestId): boolean {
    return this.streams.has(requestIdKey(requestId));
  }

  /**
   * Register a validated push subscription on the shared live event source.
   * Starts the single WebSocket lazily on the first valid stream, replays
   * in-window buffered events up to the registration boundary, and delivers
   * live occurrences thereafter.
   */
  openStream(requestId: StreamRequestId, bound: BoundSubscription): void {
    if (this.closed || !this.dispatcher.isHealthy()) {
      throw new StructuredRpcError(
        -32000,
        "Feishu event server is closed.",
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
          "Feishu stream cursor is expired or belongs to a previous collection epoch.",
          "CURSOR_EXPIRED",
          "stream",
          false,
        );
      }

      const epoch = randomBytes(16).toString("hex");
      const generation = ++this.liveGeneration;
      this.epoch = epoch;
      this.sequence = 0;
      this.buffer.length = 0;
      this.seenIds.clear();
      this.liveStatus = "connecting";

      const entry: StreamEntry = {
        key,
        requestId,
        subscriptionName: bound.name,
        scope: bound.scope,
        epoch,
        matches: bound.matches,
        heartbeatMs: grantedHeartbeatMs,
        ready: false,
        pendingActive: null,
        eventQueue: [],
        heartbeatDue: false,
        closed: false,
      };
      this.streams.set(key, entry);

      try {
        this.feed.start(
          (raw) => this.onRawEvent(generation, raw),
          (status) => this.onFeedTransition(generation, status),
        );
      } catch (error) {
        this.cleanupStreamEntry(entry);
        this.stopEpoch();
        throw error;
      }
      return;
    }

    if (this.liveStatus === "connecting") {
      if (bound.cursor !== undefined) {
        if (bound.cursor.epoch !== this.epoch) {
          throw new StructuredRpcError(
            -32000,
            "Feishu stream cursor is expired or belongs to a previous collection epoch.",
            "CURSOR_EXPIRED",
            "stream",
            false,
          );
        }
        if (bound.cursor.sequence > this.sequence) {
          throw new StructuredRpcError(
            -32602,
            "Feishu stream cursor is ahead of this process.",
            "INVALID_CURSOR",
            "subscription",
            false,
          );
        }
        throw new StructuredRpcError(
          -32000,
          "Feishu stream cursor is expired.",
          "CURSOR_EXPIRED",
          "stream",
          false,
        );
      }

      const entry: StreamEntry = {
        key,
        requestId,
        subscriptionName: bound.name,
        scope: bound.scope,
        epoch: this.epoch,
        matches: bound.matches,
        heartbeatMs: grantedHeartbeatMs,
        ready: false,
        pendingActive: null,
        eventQueue: [],
        heartbeatDue: false,
        closed: false,
      };
      this.streams.set(key, entry);
      return;
    }

    // Active connected epoch: validate cursor (if present), freeze sequence
    // boundary, snapshot replay up to that boundary, then attach for live tail.
    let replayEntries: Array<{ sequence: number; event: NormalizedLiveEvent }> = [];
    const boundarySeq = this.sequence;
    let activeSeq = boundarySeq;
    let truncated = false;

    if (bound.cursor !== undefined) {
      if (bound.cursor.epoch !== this.epoch) {
        throw new StructuredRpcError(
          -32000,
          "Feishu stream cursor belongs to a previous collection epoch.",
          "CURSOR_EXPIRED",
          "stream",
          false,
        );
      }
      if (now - bound.cursor.observedAtMs >= this.cursorTtlMs) {
        throw new StructuredRpcError(
          -32000,
          "Feishu stream cursor has expired.",
          "CURSOR_EXPIRED",
          "stream",
          false,
        );
      }
      if (bound.cursor.sequence > boundarySeq) {
        throw new StructuredRpcError(
          -32602,
          "Feishu stream cursor is ahead of this process.",
          "INVALID_CURSOR",
          "subscription",
          false,
        );
      }
      const floor = (this.buffer[0]?.sequence ?? boundarySeq + 1) - 1;
      if (bound.cursor.sequence < floor) {
        throw new StructuredRpcError(
          -32000,
          "Feishu stream cursor fell outside the in-memory replay window.",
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
          "Feishu subscription queue overflowed during catch-up.",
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
      ready: true,
      pendingActive: buildActiveNotification(requestId, activeCursor, grantedHeartbeatMs, truncated),
      eventQueue: replayEntries.map((item) =>
        buildEventNotification(
          requestId,
          bound.name,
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
   * Idempotently cancel one stream, discard its pending queue, and stop the
   * shared WebSocket when the last active stream exits.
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

  diagnostics(): FeishuLiveDiagnostics {
    return {
      liveStatus: this.liveStatus,
      activeStreams: this.streams.size,
      epoch: this.epoch,
      unidentifiableEventCount: this.unidentifiableEventCount,
      lastUnidentifiableEvent: this.lastUnidentifiableEvent,
      bufferedEvents: this.buffer.length,
      bufferCapacity: this.capacity,
      streamQueueCapacity: this.streamQueueCapacity,
      disconnectCount: this.disconnectCount,
    };
  }

  private pullStreamFrame(streamKey: string): PulledStreamFrame | null {
    const entry = this.streams.get(streamKey);
    if (!entry || entry.closed || !entry.ready) return null;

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
      if (this.epoch === null || this.liveStatus !== "connected" || entry.epoch !== this.epoch) {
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

  private onRawEvent(generation: number, raw: unknown): void {
    if (this.closed || generation !== this.liveGeneration || this.epoch === null) return;
    const receivedAt = this.now();
    const normalized = normalizeLiveEvent(raw, receivedAt);
    if (!normalized.ok) {
      this.unidentifiableEventCount++;
      const diag: UnidentifiableEventDiagnostic = {
        eventType: normalized.eventType,
        reason: normalized.reason,
        observedAt: new Date(receivedAt).toISOString(),
      };
      this.lastUnidentifiableEvent = diag;
      this.onDiagnostic?.(diag);
      return;
    }

    const { event } = normalized;
    if (this.seenIds.has(event.sourceEventId)) return;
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

    if (this.liveStatus !== "connected") return;

    const currentEpoch = this.epoch;
    for (const entry of [...this.streams.values()]) {
      if (entry.closed || !entry.ready || entry.epoch !== currentEpoch) continue;
      if (!entry.matches(event)) continue;
      if (entry.eventQueue.length >= this.streamQueueCapacity) {
        this.terminateStream(
          entry,
          new StructuredRpcError(
            -32000,
            "Feishu subscription outbound queue overflowed; continuity lost for this stream.",
            "CURSOR_EXPIRED",
            "subscription",
            false,
          ),
        );
        continue;
      }
      const cursor = encodePushCursor(entry.scope, currentEpoch, seq, receivedAt);
      entry.eventQueue.push(buildEventNotification(entry.requestId, entry.subscriptionName, event, cursor));
      this.dispatcher.notifyStreamReady(entry.key);
    }

    if (this.streams.size === 0 && this.epoch !== null) {
      this.stopEpoch();
    }
  }

  private onFeedTransition(generation: number, status: ConnectionState): void {
    if (this.closed || generation !== this.liveGeneration || this.epoch === null) return;

    if (status === "connected") {
      if (this.liveStatus === "connecting") {
        this.liveStatus = "connected";
        const now = this.now();
        const boundarySeq = this.sequence;
        const currentEpoch = this.epoch;
        for (const entry of [...this.streams.values()]) {
          if (entry.closed || entry.ready || entry.epoch !== currentEpoch) continue;
          const cursor = encodePushCursor(entry.scope, currentEpoch, boundarySeq, now);
          entry.ready = true;
          entry.pendingActive = buildActiveNotification(entry.requestId, cursor, entry.heartbeatMs);
          this.armHeartbeat(entry);
          this.dispatcher.notifyStreamReady(entry.key);
        }
      } else {
        this.liveStatus = "connected";
      }
      return;
    }

    if (status === "connecting") {
      return;
    }

    // "reconnecting" or "failed"
    const wasConnected = this.liveStatus === "connected";
    this.disconnectCount++;
    const affected = [...this.streams.values()];
    this.stopEpoch();

    const terminalError = wasConnected
      ? new StructuredRpcError(
          -32000,
          "Feishu live stream disconnected; continuity cannot be guaranteed.",
          "CURSOR_EXPIRED",
          "stream",
          false,
        )
      : new StructuredRpcError(
          -32000,
          "Feishu upstream WebSocket failed to connect.",
          "UPSTREAM_UNAVAILABLE",
          "host",
          true,
        );

    for (const entry of affected) {
      this.cleanupStreamEntry(entry);
      this.dispatcher.sendControl(buildTerminalErrorFrame(entry.requestId, terminalError));
    }
  }

  private armHeartbeat(entry: StreamEntry): void {
    if (entry.closed || entry.heartbeatTimer !== undefined) return;
    entry.heartbeatTimer = setInterval(() => {
      if (entry.closed || this.closed || this.epoch !== entry.epoch || this.liveStatus !== "connected") {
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
    const hadEpoch = this.epoch !== null;
    this.liveGeneration++;
    this.epoch = null;
    this.liveStatus = "idle";
    this.sequence = 0;
    this.buffer.length = 0;
    this.seenIds.clear();
    if (hadEpoch) {
      this.feed.close();
    }
  }
}
