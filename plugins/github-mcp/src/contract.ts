/**
 * MCP wire contract for the GitHub event plugin.
 *
 * The plugin is a standard MCP server (protocol revision 2026-07-28) that
 * advertises the MCP Events extension (`io.modelcontextprotocol/events`,
 * SEP-3415). Holon embeds `uxc::mcp::McpClient` as the host client, so the
 * shapes below deliberately mirror the frames exercised by that client
 * (modern `server/discover` handshake first, legacy `initialize` fallback).
 *
 * The plugin never implements a mailbox, consumer ACK ledger, agent routing,
 * or wake scheduling. It only pulls upstream GitHub data, converges it into
 * stable events, and emits advisory inbox hints via `_meta["io.holon.inbox"]`.
 */

export const PROTOCOL_VERSION = "2026-07-28";
export const LEGACY_PROTOCOL_VERSION = "2025-11-25";
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

export const SERVER_NAME = "agentinbox-github-mcp";
export const SERVER_VERSION = "0.2.0";

/** JSON-RPC error codes used by the events extension and this server. */
export const JsonRpcError = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  /** SEP-3415: the named event does not exist on this server. */
  EventNotFound: -32023,
  /** SEP-3415: the event does not support the requested delivery mode. */
  UnsupportedDeliveryMode: -32026,
} as const;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** `io.holon.inbox` advisory hint block attached to each event `_meta`. */
export interface HolonInboxMeta {
  subject: string;
  groupKey?: string;
  summary?: string;
  wakeClass?: "immediate" | "windowed" | "record_only";
  lifecycle?: { terminal: boolean; state?: string; result?: string; ref?: string };
}

/** One SEP-3415 delivered occurrence. */
export interface PluginEvent {
  eventId: string;
  /** Cross-subscription correlation, not an identifier for delivery or ack. */
  entityKey?: string;
  operationKey?: string;
  name: string;
  timestamp: string;
  data: Record<string, unknown>;
  _meta?: Record<string, unknown> & { "io.holon.inbox"?: HolonInboxMeta };
}

export type DeliveryMode = "poll" | "stream" | "webhook";

/**
 * Holon contract v1 consumption declaration for replayable cursor sources.
 *
 * Every poll is stateless: the opaque cursor carries the whole resume state,
 * so a restarted plugin process continues where the host checkpoint left off,
 * two subscriptions with different cursors never consume each other's data,
 * and event IDs derive from stable upstream identities.
 * Holon only coalesces `events/poll` fetches across same-digest subscriptions
 * after seeing this declaration on an audited GitHub descriptor (#376).
 */
export const REPLAYABLE_CONSUMPTION_META = {
  "io.holon.consumption": {
    schemaVersion: 1,
    mode: "replayable",
    recovery: "cursor_replay",
  },
} as const;

export interface EventDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  payloadSchema: Record<string, unknown>;
  delivery: DeliveryMode[];
  _meta?: Record<string, unknown>;
}

/** Descriptor `_meta` carrying the replayable consumption declaration. */
export function replayableConsumptionMeta(
  existing: Record<string, unknown> = {},
): Record<string, unknown> {
  // #376 review: never silently replace a caller's own consumption
  // declaration; conflicting values must fail loudly at build time.
  if (existing["io.holon.consumption"] !== undefined
    && JSON.stringify(existing["io.holon.consumption"]) !== JSON.stringify(REPLAYABLE_CONSUMPTION_META)) {
    throw new Error("descriptor already declares io.holon.consumption");
  }
  return { ...existing, ...REPLAYABLE_CONSUMPTION_META };
}

export interface EventsListResult {
  resultType: "complete";
  events: EventDescriptor[];
  nextCursor?: string;
}

export interface PollEventsParams {
  name: string;
  arguments?: Record<string, unknown>;
  /** Omitted or null starts from the subscription activation point. */
  cursor?: string | null;
  maxAgeMs?: number;
  maxEvents?: number;
}

export interface EventsPollResult {
  resultType: "complete";
  events: PluginEvent[];
  cursor: string | null;
  truncated: boolean;
  hasMore: boolean;
  nextPollMs: number;
}

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: ToolAnnotations;
}

export interface ToolsListResult {
  tools: ToolDescriptor[];
  nextCursor?: string;
}

export interface CallToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export class PluginRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "PluginRpcError";
  }
}

export function invalidParams(message: string, data?: unknown): PluginRpcError {
  return new PluginRpcError(JsonRpcError.InvalidParams, message, data);
}

export function eventNotFound(name: string): PluginRpcError {
  return new PluginRpcError(JsonRpcError.EventNotFound, `MCP event '${name}' does not exist`, {
    kind: "event",
  });
}

/**
 * Decode an opaque cursor. Cursors are base64url(JSON) and carry everything
 * the plugin needs to resume a poll loop without local durable state, so the
 * host can restart the plugin process at any time.
 */
export function decodeCursor<T>(cursor: string | null | undefined): T | null {
  if (cursor === null || cursor === undefined || cursor === "") {
    return null;
  }
  if (typeof cursor !== "string") {
    throw invalidParams("cursor must be a string or null");
  }
  try {
    const json = Buffer.from(cursor, "base64url").toString("utf8");
    const value = JSON.parse(json);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("not an object");
    }
    return value as T;
  } catch {
    throw invalidParams("cursor is not a valid opaque cursor", { field: "cursor", reason: "malformed" });
  }
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeJsonValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Deterministically encode an opaque cursor using recursively sorted object
 * keys and omitting undefined properties, so semantically identical states
 * always serialize to byte-identical cursor tokens.
 */
export function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(canonicalizeJsonValue(value)), "utf8").toString("base64url");
}

/** Modern (2026-07-28) discovery result advertising the events extension. */
export function discoverResult(): Record<string, unknown> {
  return {
    resultType: "complete",
    supportedVersions: [PROTOCOL_VERSION],
    capabilities: serverCapabilities(),
    // Modern discovery carries server identity in `_meta`; `initialize` keeps the top-level field.
    _meta: { "io.modelcontextprotocol/serverInfo": { name: SERVER_NAME, version: SERVER_VERSION } },
  };
}

/** Legacy initialize result for clients that never send server/discover. */
export function initializeResult(requestedProtocolVersion: unknown): Record<string, unknown> {
  const requested = typeof requestedProtocolVersion === "string" ? requestedProtocolVersion : null;
  const protocolVersion = requested === PROTOCOL_VERSION ? requested : LEGACY_PROTOCOL_VERSION;
  return {
    protocolVersion,
    capabilities: serverCapabilities(),
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
  };
}

export function serverCapabilities(): Record<string, unknown> {
  return {
    tools: {},
    extensions: {
      [EVENTS_EXTENSION]: {},
    },
  };
}

export function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.jsonrpc !== "2.0" || typeof record.method !== "string") {
    return false;
  }
  return (
    record.id === undefined ||
    typeof record.id === "number" ||
    typeof record.id === "string" ||
    record.id === null
  );
}

/** True when the message is a notification (no id) and must not be answered. */
export function isNotification(value: unknown): boolean {
  return isJsonRpcRequest(value) && (value as JsonRpcRequest).id === undefined;
}
