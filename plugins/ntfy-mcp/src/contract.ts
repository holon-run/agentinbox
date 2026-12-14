/**
 * MCP wire contract for the ntfy event plugin.
 *
 * The plugin is a standard MCP server (protocol revision 2026-07-28) that
 * advertises the MCP Events extension (`io.modelcontextprotocol/events`,
 * SEP-3415). It never implements a consumer ACK ledger, agent routing, or wake
 * scheduling: it pulls one ntfy topic's cache, converges it into stable events,
 * and emits advisory inbox hints via `_meta["io.holon.inbox"]`.
 */

export const PROTOCOL_VERSION = "2026-07-28";
export const LEGACY_PROTOCOL_VERSION = "2025-11-25";
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

export const SERVER_NAME = "agentinbox-ntfy-mcp";
export const SERVER_VERSION = "0.1.0";

/** JSON-RPC error codes used by the events extension and this server. */
export const JsonRpcError = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  /** SEP-3415: the named event does not exist on this server. */
  EventNotFound: -32023,
  /** SEP-3415: the event does not support the requested delivery mode. */
  UnsupportedDeliveryMode: -32026,
} as const;

export type Json = Record<string, unknown>;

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

/** A protocol-level failure; tool execution failures use an `isError` result. */
export class PluginRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
  }
}

/** `io.holon.inbox` advisory hint block attached to each event `_meta`. */
export interface HolonInboxMeta {
  subject: string;
  groupKey?: string;
  summary?: string;
  wakeClass?: "immediate" | "windowed" | "record_only";
}

/** One SEP-3415 delivered occurrence. */
export interface PluginEvent {
  eventId: string;
  /** Cross-subscription correlation, not an identifier for delivery or ack. */
  entityKey?: string;
  name: string;
  timestamp: string;
  data: Record<string, unknown>;
  _meta?: Record<string, unknown> & { "io.holon.inbox"?: HolonInboxMeta };
}

export type DeliveryMode = "poll" | "stream" | "webhook";

export interface EventDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  payloadSchema: Record<string, unknown>;
  delivery: DeliveryMode[];
  _meta?: Record<string, unknown>;
}

export interface PollEventsParams {
  name: string;
  arguments?: Record<string, unknown>;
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

export interface ToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface CallToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export function discoverResult(): Record<string, unknown> {
  return {
    resultType: "complete",
    supportedVersions: [PROTOCOL_VERSION],
    capabilities: { tools: {}, extensions: { [EVENTS_EXTENSION]: {} } },
    _meta: { "io.modelcontextprotocol/serverInfo": { name: SERVER_NAME, version: SERVER_VERSION } },
  };
}

export function initializeResult(protocolVersion: unknown): Record<string, unknown> {
  return {
    protocolVersion: protocolVersion === PROTOCOL_VERSION ? PROTOCOL_VERSION : LEGACY_PROTOCOL_VERSION,
    capabilities: { tools: {}, extensions: { [EVENTS_EXTENSION]: {} } },
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
  };
}
