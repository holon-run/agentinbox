import { createHash, randomBytes } from "node:crypto";
import { nonEmpty, record, type RecordValue } from "./common";
import { StructuredRpcError } from "./errors";
import {
  MESSAGE_EVENT,
  type AppIdentityApi,
  type ConnectionState,
  type LiveFeed,
  type VerifiedAppIdentity,
} from "./feishu";

export const MENTIONS_EVENT = "feishu.mentions";
export const CHAT_MESSAGES_EVENT = "feishu.chat.messages";
export const STREAM_ID = "live_events";
export const CONTRACT_VERSION = 1;
export const PRINCIPAL_KIND = "feishu_app";

const CURSOR_VERSION = 2;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_BUFFER_CAPACITY = 512;
const MAX_BUFFER_CAPACITY = 10_000;
const DEFAULT_CURSOR_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CURSOR_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CHAT_IDS = 128;
const MAX_MENTION_IDS = 128;
const MAX_ROUTING_VALUE_BYTES = 256;
const MAX_SOURCE_EVENT_ID_BYTES = 256;
const MAX_CURSOR_BYTES = 256;

const SAFE_MESSAGE_FALLBACK_EVENT_TYPES = new Set<string>([MESSAGE_EVENT]);
const RESOLVE_PARAM_KEYS = new Set(["schemaVersion", "name", "arguments", "installationScope", "_meta"]);
const COLLECT_PARAM_KEYS = new Set(["schemaVersion", "streamId", "intakeArguments", "cursor", "maxEvents", "maxAgeMs", "_meta"]);

const label = { type: "string", minLength: 1 };
const chatIdList = { type: "array", minItems: 1, maxItems: MAX_CHAT_IDS, uniqueItems: true, items: label };
const supportedEventTypes = { type: "array", minItems: 1, maxItems: 1, items: { const: MESSAGE_EVENT } };
const interval = { type: "integer", minimum: 1, maximum: 60, default: 10 };
const liveBoundary =
  "Exclusive single-consumer live_only stream shared per verified Feishu app. " +
  "No upstream historical replay; at-least-once delivery begins after durable host commit.";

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

const exclusiveConsumptionMeta = {
  "io.holon.consumption": {
    schemaVersion: CONTRACT_VERSION,
    mode: "exclusive_single_consumer",
    recovery: "live_only",
  },
} as const;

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
        pollIntervalSecs: interval,
      },
    },
    payloadSchema,
    delivery: ["poll"],
    _meta: exclusiveConsumptionMeta,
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
        pollIntervalSecs: interval,
      },
    },
    payloadSchema,
    delivery: ["poll"],
    _meta: exclusiveConsumptionMeta,
  },
];

export function isEventName(value: string): boolean {
  return value === MENTIONS_EVENT || value === CHAT_MESSAGES_EVENT;
}

export interface RoutePredicateTerm {
  key: string;
  op: "eq" | "in" | "not_in";
  values: string[];
}

export interface RoutePredicateBranch {
  allOf: RoutePredicateTerm[];
}

export interface RoutePredicate {
  schemaVersion: 1;
  mode: "filtered" | "match_all";
  anyOf?: RoutePredicateBranch[];
}

export interface ResolveEventOutput {
  result: {
    schemaVersion: 1;
    consumption: {
      mode: "exclusive_single_consumer";
      recovery: "live_only";
    };
    verifiedUpstream: {
      environment: string;
      principalKind: "feishu_app";
      principalId: string;
    };
    stream: {
      streamId: string;
      intakeScopeDigest: string;
      intakeArguments: Record<string, never>;
    };
    route: RoutePredicate;
  };
  identity: VerifiedAppIdentity;
}

export type FeishuGapKind = "live_disconnect" | "buffer_overflow" | "process_restart" | "cursor_expired";

export interface EventStreamGap {
  kind: FeishuGapKind;
  replayable: false;
  reason: string;
  sinceCursor: string | null;
  observedAt: string;
}

export interface EventInboxHints {
  subject: string;
  groupKey?: string;
  summary: string;
  wakeClass: "immediate" | "windowed";
}

export interface CollectedEvent {
  sourceEventId: string;
  eventType: string;
  eligibleDescriptors: string[];
  timestamp: string;
  routingKeys: Record<string, string[]>;
  payload: RecordValue;
  inboxHints: EventInboxHints;
  descriptorHints?: Record<string, Partial<EventInboxHints>>;
}

export interface CollectEventsResult {
  schemaVersion: 1;
  streamId: string;
  events: CollectedEvent[];
  cursor: string | null;
  hasMore: boolean;
  nextPollMs: number;
  gap: EventStreamGap | null;
}

export interface UnidentifiableEventDiagnostic {
  eventType: string;
  reason: string;
  observedAt: string;
}

export interface FeishuLiveDiagnostics {
  liveStatus: ConnectionState;
  unidentifiableEventCount: number;
  lastUnidentifiableEvent: UnidentifiableEventDiagnostic | null;
  bufferedEvents: number;
  bufferCapacity: number;
  disconnectCount: number;
}

export interface FeishuEventsOptions {
  capacity?: number;
  cursorTtlMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  onDiagnostic?: (entry: UnidentifiableEventDiagnostic) => void;
}

interface NormalizedLiveEvent {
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
  disconnectCount: number;
  observedAtMs: number;
}

function assertContractVersion(value: unknown): void {
  if (typeof value !== "number" || value !== CONTRACT_VERSION) {
    throw new StructuredRpcError(
      -32602,
      "Unsupported exclusive event contract version.",
      "UNSUPPORTED_CONTRACT_VERSION",
      "protocol",
      false,
    );
  }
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

function parseEventTypes(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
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

function parsePollIntervalSecsArg(value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 60) {
    throw new StructuredRpcError(
      -32602,
      "pollIntervalSecs must be an integer from 1 to 60.",
      "INVALID_ARGUMENTS",
      "subscription",
      false,
    );
  }
}

function parseNonNegativeInt(value: unknown, field: string, fallback?: number): number | undefined {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new StructuredRpcError(
      -32602,
      `${field} must be a non-negative integer.`,
      "INVALID_ARGUMENTS",
      "stream",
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

function resolvePollIntervalMs(env: NodeJS.ProcessEnv, override?: number): number {
  if (override !== undefined) return override;
  if (env.FEISHU_POLL_INTERVAL_MS?.trim()) {
    return parseEnvInt(env, "FEISHU_POLL_INTERVAL_MS", 0, 60_000, DEFAULT_POLL_INTERVAL_MS);
  }
  if (env.FEISHU_POLL_INTERVAL_SECS?.trim()) {
    return parseEnvInt(env, "FEISHU_POLL_INTERVAL_SECS", 1, 60, 2) * 1000;
  }
  return DEFAULT_POLL_INTERVAL_MS;
}

export function computeIntakeScopeDigest(): string {
  return `sha256:${createHash("sha256").update("{}").digest("hex")}`;
}

export function computeStreamCursorScope(environment: string, appId: string): string {
  return createHash("sha256")
    .update(JSON.stringify(["feishu:v2", environment, appId, STREAM_ID, {}]))
    .digest("base64url");
}

export function encodeStreamCursor(
  scope: string,
  epoch: string,
  sequence: number,
  disconnectCount: number,
  observedAtMs: number,
): string {
  return Buffer.from(
    JSON.stringify([CURSOR_VERSION, scope, epoch, sequence, disconnectCount, observedAtMs]),
  ).toString("base64url");
}

function decodeStreamCursor(raw: unknown, expectedScope: string): DecodedCursor | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || raw.length > MAX_CURSOR_BYTES || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw new StructuredRpcError(
      -32602,
      "Invalid Feishu stream cursor.",
      "INVALID_CURSOR",
      "stream",
      false,
    );
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length !== 6) throw new Error();
    const [version, scope, epoch, sequence, disconnectCount, observedAtMs] = parsed;
    if (
      version !== CURSOR_VERSION ||
      scope !== expectedScope ||
      typeof epoch !== "string" ||
      epoch.length === 0 ||
      epoch.length > 64 ||
      typeof sequence !== "number" ||
      !Number.isSafeInteger(sequence) ||
      sequence < 0 ||
      typeof disconnectCount !== "number" ||
      !Number.isSafeInteger(disconnectCount) ||
      disconnectCount < 0 ||
      typeof observedAtMs !== "number" ||
      !Number.isSafeInteger(observedAtMs) ||
      observedAtMs < 0
    ) {
      throw new Error();
    }
    return { epoch, sequence, disconnectCount, observedAtMs };
  } catch {
    throw new StructuredRpcError(
      -32602,
      "Invalid Feishu stream cursor or installation scope changed.",
      "INVALID_CURSOR",
      "stream",
      false,
    );
  }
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

function toCollectedEvent(event: NormalizedLiveEvent): CollectedEvent {
  const routingKeys: Record<string, string[]> = {
    event_type: [event.eventType],
    ...(event.chatId === undefined ? {} : { chat_id: [event.chatId] }),
    ...(event.chatType === undefined ? {} : { chat_type: [event.chatType] }),
    ...(event.messageType === undefined ? {} : { message_type: [event.messageType] }),
    ...(event.mentionIds.length === 0 ? {} : { mention_open_id: event.mentionIds }),
  };

  const payload: RecordValue = {
    eventType: event.eventType,
    ...(event.chatId === undefined ? {} : { chatId: event.chatId }),
    ...(event.messageId === undefined ? {} : { messageId: event.messageId }),
    message: event.message,
    ...(event.sender === undefined ? {} : { sender: event.sender }),
  };

  const inboxHints: EventInboxHints = {
    subject: event.chatId ? `Feishu message in ${event.chatId}` : "Feishu message",
    ...(event.chatId === undefined ? {} : { groupKey: `chat:${event.chatId}` }),
    summary: event.text,
    wakeClass: event.chatType === "p2p" ? "immediate" : "windowed",
  };

  const descriptorHints = event.eligibleDescriptors.includes(MENTIONS_EVENT)
    ? { [MENTIONS_EVENT]: { wakeClass: "immediate" as const } }
    : undefined;

  return {
    sourceEventId: event.sourceEventId,
    eventType: event.eventType,
    eligibleDescriptors: event.eligibleDescriptors,
    timestamp: new Date(event.timestampMs).toISOString(),
    routingKeys,
    payload,
    inboxHints,
    ...(descriptorHints === undefined ? {} : { descriptorHints }),
  };
}

/**
 * Side-effect-free resolution (`events/resolve`, Contract v1).
 * Verifies Feishu app credentials and upstream environment via read-only bot
 * info lookup without opening a WebSocket, and compiles subscription arguments
 * into a bounded generic `RoutePredicate`.
 */
export async function resolveEvent(api: AppIdentityApi, params: RecordValue): Promise<ResolveEventOutput> {
  for (const key of Object.keys(params)) {
    if (!RESOLVE_PARAM_KEYS.has(key)) {
      throw new StructuredRpcError(
        -32602,
        "Unsupported events/resolve parameter.",
        "INVALID_ARGUMENTS",
        "subscription",
        false,
      );
    }
  }
  assertContractVersion(params.schemaVersion);

  if (typeof params.name !== "string" || params.name.length === 0) {
    throw new StructuredRpcError(
      -32602,
      "events/resolve requires params.name.",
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
      "events/resolve arguments must be an object.",
      "INVALID_ARGUMENTS",
      "subscription",
      false,
    );
  }

  const installationScope = params.installationScope === undefined ? undefined : record(params.installationScope);
  if (params.installationScope !== undefined && !installationScope) {
    throw new StructuredRpcError(
      -32602,
      "events/resolve installationScope must be an object.",
      "INVALID_ARGUMENTS",
      "host",
      false,
    );
  }
  if (installationScope && Object.keys(installationScope).length > 0) {
    throw new StructuredRpcError(
      -32602,
      "Unsupported installationScope parameter.",
      "INVALID_ARGUMENTS",
      "host",
      false,
    );
  }

  const allowedArgKeys =
    params.name === MENTIONS_EVENT
      ? ["openId", "chatId", "chatIds", "eventTypes", "pollIntervalSecs"]
      : ["chatId", "chatIds", "allChats", "eventTypes", "pollIntervalSecs"];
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

  parsePollIntervalSecsArg(args.pollIntervalSecs);
  const explicitEventTypes = parseEventTypes(args.eventTypes);

  let route: RoutePredicate;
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
    const chatId = args.chatId === undefined ? undefined : validateRoutingIdentifier(args.chatId, "chatId", "subscription");
    const chatIds = args.chatIds === undefined ? undefined : parseChatIds(args.chatIds);

    if (args.allChats === true) {
      route =
        explicitEventTypes === undefined
          ? { schemaVersion: CONTRACT_VERSION, mode: "match_all" }
          : {
              schemaVersion: CONTRACT_VERSION,
              mode: "filtered",
              anyOf: [{ allOf: [{ key: "event_type", op: "eq", values: explicitEventTypes }] }],
            };
    } else {
      const terms: RoutePredicateTerm[] = [{ key: "event_type", op: "eq", values: [MESSAGE_EVENT] }];
      if (chatId !== undefined) {
        terms.push({ key: "chat_id", op: "eq", values: [chatId] });
      } else if (chatIds !== undefined) {
        terms.push({
          key: "chat_id",
          op: chatIds.length === 1 ? "eq" : "in",
          values: chatIds,
        });
      }
      route = {
        schemaVersion: CONTRACT_VERSION,
        mode: "filtered",
        anyOf: [{ allOf: terms }],
      };
    }

    const identity = await api.verifyAppIdentity();
    return {
      result: {
        schemaVersion: CONTRACT_VERSION,
        consumption: {
          mode: "exclusive_single_consumer",
          recovery: "live_only",
        },
        verifiedUpstream: {
          environment: identity.environment,
          principalKind: PRINCIPAL_KIND,
          principalId: identity.appId,
        },
        stream: {
          streamId: STREAM_ID,
          intakeScopeDigest: computeIntakeScopeDigest(),
          intakeArguments: {},
        },
        route,
      },
      identity,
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
  const openId = args.openId === undefined ? undefined : validateRoutingIdentifier(args.openId, "openId", "subscription");
  const chatId = args.chatId === undefined ? undefined : validateRoutingIdentifier(args.chatId, "chatId", "subscription");
  const chatIds = args.chatIds === undefined ? undefined : parseChatIds(args.chatIds);

  const identity = await api.verifyAppIdentity();
  const targetOpenId = openId ?? validateRoutingIdentifier(identity.botOpenId, "botOpenId", "subscription");
  const terms: RoutePredicateTerm[] = [{ key: "event_type", op: "eq", values: [MESSAGE_EVENT] }];
  if (chatId !== undefined) {
    terms.push({ key: "chat_id", op: "eq", values: [chatId] });
  } else if (chatIds !== undefined) {
    terms.push({
      key: "chat_id",
      op: chatIds.length === 1 ? "eq" : "in",
      values: chatIds,
    });
  }
  terms.push({ key: "mention_open_id", op: "eq", values: [targetOpenId] });

  route = {
    schemaVersion: CONTRACT_VERSION,
    mode: "filtered",
    anyOf: [{ allOf: terms }],
  };

  return {
    result: {
      schemaVersion: CONTRACT_VERSION,
      consumption: {
        mode: "exclusive_single_consumer",
        recovery: "live_only",
      },
      verifiedUpstream: {
        environment: identity.environment,
        principalKind: PRINCIPAL_KIND,
        principalId: identity.appId,
      },
      stream: {
        streamId: STREAM_ID,
        intakeScopeDigest: computeIntakeScopeDigest(),
        intakeArguments: {},
      },
      route,
    },
    identity,
  };
}

export class FeishuEvents {
  private readonly epoch = randomBytes(16).toString("hex");
  private readonly buffer: Array<{ sequence: number; event: NormalizedLiveEvent }> = [];
  private readonly seenIds = new Set<string>();
  private readonly capacity: number;
  private readonly maxSeenIds: number;
  private readonly cursorTtlMs: number;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;
  private readonly onDiagnostic?: (entry: UnidentifiableEventDiagnostic) => void;

  private sequence = 0;
  private disconnectCount = 0;
  private lastDisconnectAt?: number;
  private status: ConnectionState = "connecting";
  private started = false;
  private closed = false;
  private unidentifiableEventCount = 0;
  private lastUnidentifiableEvent: UnidentifiableEventDiagnostic | null = null;

  constructor(
    private readonly feed: LiveFeed,
    env: NodeJS.ProcessEnv = process.env,
    options: FeishuEventsOptions = {},
  ) {
    this.capacity = options.capacity ?? parseEnvInt(env, "FEISHU_LIVE_BUFFER_CAPACITY", 1, MAX_BUFFER_CAPACITY, DEFAULT_BUFFER_CAPACITY);
    this.maxSeenIds = Math.max(this.capacity * 4, 2048);
    this.cursorTtlMs = options.cursorTtlMs ?? parseEnvInt(env, "FEISHU_CURSOR_TTL_MS", 1, MAX_CURSOR_TTL_MS, DEFAULT_CURSOR_TTL_MS);
    this.pollIntervalMs = resolvePollIntervalMs(env, options.pollIntervalMs);
    this.now = options.now ?? Date.now;
    this.onDiagnostic = options.onDiagnostic;
  }

  private start() {
    if (this.started || this.closed) return;
    this.started = true;
    this.feed.start(
      (raw) => {
        if (this.closed) return;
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
        // Source-level deduplication happens once before buffering; matching
        // downstream subscriptions each receive their own host-projected copy.
        if (this.seenIds.has(event.sourceEventId)) return;
        this.seenIds.add(event.sourceEventId);
        if (this.seenIds.size > this.maxSeenIds) {
          const oldest = this.seenIds.values().next().value;
          if (oldest !== undefined) this.seenIds.delete(oldest);
        }
        this.buffer.push({ sequence: ++this.sequence, event });
        if (this.buffer.length > this.capacity) {
          this.buffer.shift();
        }
      },
      (status) => {
        if (this.closed) return;
        const enteredDisconnect =
          status !== this.status &&
          (status === "reconnecting" || (status === "failed" && this.status !== "reconnecting"));
        if (enteredDisconnect) {
          this.disconnectCount++;
          this.lastDisconnectAt = this.now();
        }
        this.status = status;
      },
    );
  }

  close() {
    this.closed = true;
    if (this.started) this.feed.close();
  }

  diagnostics(): FeishuLiveDiagnostics {
    return {
      liveStatus: this.status,
      unidentifiableEventCount: this.unidentifiableEventCount,
      lastUnidentifiableEvent: this.lastUnidentifiableEvent,
      bufferedEvents: this.buffer.length,
      bufferCapacity: this.capacity,
      disconnectCount: this.disconnectCount,
    };
  }

  /**
   * Exclusive single-app live event collection (`events/collect`, Contract v1).
   * Lazily opens at most one WebSocket receiver per process and reports
   * sanitized non-replayable gaps for disconnects, buffer overflow, process
   * restart, and expired cursors.
   */
  collect(params: RecordValue, identity: VerifiedAppIdentity): CollectEventsResult {
    for (const key of Object.keys(params)) {
      if (!COLLECT_PARAM_KEYS.has(key)) {
        throw new StructuredRpcError(
          -32602,
          "Unsupported events/collect parameter.",
          "INVALID_ARGUMENTS",
          "stream",
          false,
        );
      }
    }
    assertContractVersion(params.schemaVersion);

    if (typeof params.streamId !== "string" || params.streamId !== STREAM_ID) {
      throw new StructuredRpcError(
        -32602,
        "Unknown Feishu streamId.",
        "INVALID_ARGUMENTS",
        "stream",
        false,
      );
    }

    const intakeArgs = params.intakeArguments === undefined ? {} : record(params.intakeArguments);
    if (!intakeArgs || Object.keys(intakeArgs).length > 0) {
      throw new StructuredRpcError(
        -32602,
        "Feishu intakeArguments must be an empty object.",
        "INVALID_ARGUMENTS",
        "stream",
        false,
      );
    }

    const limit = Math.min(parseNonNegativeInt(params.maxEvents, "maxEvents", 100)!, 1000);
    const maxAgeMs = parseNonNegativeInt(params.maxAgeMs, "maxAgeMs");
    const streamScope = computeStreamCursorScope(identity.environment, identity.appId);
    const rawCursor = typeof params.cursor === "string" && params.cursor.length > 0 ? params.cursor : null;
    const previous = decodeStreamCursor(params.cursor, streamScope);

    if (
      previous &&
      previous.epoch === this.epoch &&
      (previous.sequence > this.sequence || previous.disconnectCount > this.disconnectCount)
    ) {
      throw new StructuredRpcError(
        -32602,
        "Feishu cursor is ahead of this process.",
        "INVALID_CURSOR",
        "stream",
        false,
      );
    }

    if (limit === 0) {
      return {
        schemaVersion: CONTRACT_VERSION,
        streamId: STREAM_ID,
        events: [],
        cursor: previous ? "" : null,
        hasMore: false,
        nextPollMs: this.pollIntervalMs,
        gap: null,
      };
    }

    const now = this.now();
    const cutoff = maxAgeMs === undefined ? -Infinity : now - maxAgeMs;
    this.start();

    const floor = (this.buffer[0]?.sequence ?? this.sequence + 1) - 1;
    const processRestart = previous !== undefined && previous.epoch !== this.epoch;
    const cursorExpired = !processRestart && previous !== undefined && now - previous.observedAtMs >= this.cursorTtlMs;
    const bufferOverflow = !processRestart && !cursorExpired && previous !== undefined && previous.sequence < floor;
    const liveDisconnect =
      !processRestart && !cursorExpired && previous !== undefined && previous.disconnectCount !== this.disconnectCount;

    let gap: EventStreamGap | null = null;
    if (processRestart) {
      gap = {
        kind: "process_restart",
        replayable: false,
        reason: "plugin_epoch_changed_no_upstream_replay",
        sinceCursor: rawCursor,
        observedAt: new Date(now).toISOString(),
      };
    } else if (cursorExpired) {
      gap = {
        kind: "cursor_expired",
        replayable: false,
        reason: "live_cursor_expired_no_upstream_replay",
        sinceCursor: rawCursor,
        observedAt: new Date(now).toISOString(),
      };
    } else if (bufferOverflow) {
      gap = {
        kind: "buffer_overflow",
        replayable: false,
        reason: "live_ring_buffer_overflow",
        sinceCursor: rawCursor,
        observedAt: new Date(now).toISOString(),
      };
    } else if (liveDisconnect) {
      const reason =
        this.status === "connected"
          ? "long_connection_reconnected"
          : this.status === "failed"
            ? "long_connection_failed"
            : "long_connection_disconnected";
      gap = {
        kind: "live_disconnect",
        replayable: false,
        reason,
        sinceCursor: rawCursor,
        observedAt: new Date(this.lastDisconnectAt ?? now).toISOString(),
      };
    }

    let sequence: number;
    if (processRestart) {
      sequence = floor;
    } else if (cursorExpired || previous === undefined) {
      sequence = this.sequence;
    } else {
      sequence = Math.max(previous.sequence, floor);
    }

    const events: CollectedEvent[] = [];
    let hasMore = false;
    for (const entry of this.buffer) {
      if (entry.sequence <= sequence) continue;
      if (entry.event.timestampMs >= cutoff) {
        if (events.length === limit) {
          hasMore = true;
          break;
        }
        events.push(toCollectedEvent(entry.event));
      }
      sequence = entry.sequence;
    }

    const needsCursorUpdate =
      previous === undefined ||
      gap !== null ||
      sequence !== previous.sequence ||
      this.disconnectCount !== previous.disconnectCount ||
      now - previous.observedAtMs >= Math.floor(this.cursorTtlMs / 2);

    const cursor = needsCursorUpdate
      ? encodeStreamCursor(streamScope, this.epoch, sequence, this.disconnectCount, now)
      : "";

    return {
      schemaVersion: CONTRACT_VERSION,
      streamId: STREAM_ID,
      events,
      cursor,
      hasMore,
      nextPollMs: hasMore ? 0 : this.pollIntervalMs,
      gap,
    };
  }
}
