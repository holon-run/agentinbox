#!/usr/bin/env node
/**
 * `agentinbox-feed-mcp` - standard MCP server for public feed polling events.
 *
 * Transport: stdio (newline-delimited JSON-RPC 2.0). Handshake: modern
 * `server/discover` (2026-07-28, advertising `io.modelcontextprotocol/events`)
 * with the legacy `initialize` fallback.
 *
 * Boundary: reads only the documented FEED_* environment the host injected.
 * It exposes one poll-only event and no tools. It never writes files, fetches
 * anything beyond the configured feed URLs, or follows links inside entries.
 */

import * as readline from "node:readline";
import { Config, loadConfig } from "./config";
import {
  discoverResult,
  EventsPollResult,
  initializeResult,
  JsonRpcError,
  JsonRpcRequest,
  JsonRpcResponse,
  PluginRpcError,
  PollEventsParams,
  SERVER_VERSION,
} from "./contract";
import { descriptor, FEED_ITEM_EVENT, pollFeedEvents } from "./events";
import { FeedApi } from "./feed_http";
import { asRecord, asString, digest, isJsonRpcRequest } from "./shared";

const MAX_SHARED_CLIENTS = 8;
const sharedClients = new Map<string, FeedApi>();

/** One HTTP client per configured URL; the map key is a digest, never the URL itself. */
function clientFor(url: URL): FeedApi {
  const key = digest(url.href);
  let client = sharedClients.get(key);
  if (!client) {
    while (sharedClients.size >= MAX_SHARED_CLIENTS) sharedClients.delete(sharedClients.keys().next().value!);
    client = new FeedApi();
    sharedClients.set(key, client);
  }
  return client;
}

export interface ServerOptions {
  config?: Config;
  api?: FeedApi;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

function defaultLog(message: string): void {
  process.stderr.write(`agentinbox-feed-mcp: ${message}\n`);
}

export function listEventDescriptors(): { resultType: "complete"; events: typeof descriptor[] } {
  return { resultType: "complete", events: [descriptor] };
}

/** Dispatch one parsed JSON-RPC message; returns null for notifications. */
export async function handleRpcMessage(value: unknown, options: ServerOptions = {}): Promise<JsonRpcResponse | null> {
  if (!isJsonRpcRequest(value)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: JsonRpcError.InvalidRequest, message: "request must be a JSON-RPC 2.0 object" },
    };
  }
  const request = value as JsonRpcRequest;
  if (request.id === undefined) return null;
  const env = options.env ?? process.env;
  const log = options.log ?? defaultLog;
  let loaded: Config;
  try {
    loaded = options.config ?? loadConfig(env);
    for (const warning of loaded.warnings ?? []) log(redact(warning, loaded));
  } catch (error) {
    return failure(request, error, options.config);
  }
  try {
    const result = await dispatchMethod(request, loaded, options);
    return { jsonrpc: "2.0", id: request.id ?? null, result };
  } catch (error) {
    return failure(request, error, loaded);
  }
}

function failure(request: JsonRpcRequest, error: unknown, config: Config | undefined): JsonRpcResponse {
  if (error instanceof PluginRpcError) {
    return {
      jsonrpc: "2.0",
      id: request.id ?? null,
      error: {
        code: error.code,
        message: config ? redact(error.message, config) : error.message,
        ...(error.data !== undefined ? { data: error.data } : {}),
      },
    };
  }
  return {
    jsonrpc: "2.0",
    id: request.id ?? null,
    error: { code: JsonRpcError.InternalError, message: "Internal feed plugin error." },
  };
}

/** Feed URLs may carry private query tokens; never let one reach the host or the log. */
function redact(value: string, config: Config): string {
  let output = value;
  for (const url of config.sources.values()) output = output.split(url.href).join("[feed url]");
  return output;
}

async function dispatchMethod(request: JsonRpcRequest, config: Config, options: ServerOptions): Promise<unknown> {
  switch (request.method) {
    case "server/discover":
      return discoverResult();
    case "initialize":
      return initializeResult(request.params === undefined ? undefined : parseParams(request.params).protocolVersion);
    case "ping":
      return {};
    case "tools/list":
      // This plugin exposes no tools; the response keeps hosts that ask unconditionally happy.
      return { tools: [] };
    case "events/list":
      return listEventDescriptors();
    case "events/poll": {
      const params = parsePollEventsParams(request.params);
      if (params.name !== FEED_ITEM_EVENT) {
        throw new PluginRpcError(JsonRpcError.EventNotFound, `MCP event '${params.name}' does not exist`, { kind: "event" });
      }
      if (!descriptor.delivery.includes("poll")) {
        throw new PluginRpcError(JsonRpcError.UnsupportedDeliveryMode, "This event does not support polling.", {
          feature: "deliveryMode",
          value: "poll",
        });
      }
      const url = config.sources.get(String(params.arguments?.feed ?? ""));
      const outcome = await pollFeedEvents(options.api ?? (url ? clientFor(url) : new FeedApi()), config, params);
      const result: EventsPollResult = {
        resultType: "complete",
        events: outcome.events,
        cursor: outcome.cursor,
        truncated: false,
        hasMore: outcome.hasMore,
        nextPollMs: outcome.nextPollMs,
      };
      return result;
    }
    default:
      throw new PluginRpcError(JsonRpcError.MethodNotFound, `Method not found: ${request.method}`);
  }
}

function parseParams(raw: unknown): Record<string, unknown> {
  return raw === undefined ? {} : asRecord(raw);
}

function parsePollEventsParams(raw: unknown): PollEventsParams {
  const params = parseParams(raw);
  const name = asString(params.name);
  if (!name) throw new PluginRpcError(JsonRpcError.InvalidParams, "events/poll requires params.name");
  if (params.arguments !== undefined &&
      (typeof params.arguments !== "object" || Array.isArray(params.arguments) || params.arguments === null)) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "events/poll params.arguments must be an object");
  }
  if (params.cursor !== undefined && params.cursor !== null && typeof params.cursor !== "string") {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "events/poll params.cursor must be a string or null");
  }
  const maxEvents = params.maxEvents;
  if (maxEvents !== undefined && (typeof maxEvents !== "number" || !Number.isInteger(maxEvents) || maxEvents < 0)) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "events/poll params.maxEvents must be a non-negative integer");
  }
  const maxAgeMs = params.maxAgeMs;
  if (maxAgeMs !== undefined && (typeof maxAgeMs !== "number" || !Number.isInteger(maxAgeMs) || maxAgeMs < 0)) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "events/poll params.maxAgeMs must be a non-negative integer");
  }
  return {
    name,
    ...(params.arguments !== undefined ? { arguments: params.arguments as Record<string, unknown> } : {}),
    cursor: (params.cursor as string | null | undefined) ?? null,
    ...(maxEvents !== undefined ? { maxEvents } : {}),
    ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
  };
}

export async function runStdio(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  options: ServerOptions = {},
): Promise<void> {
  const logged = new Set<string>();
  const baseLog = options.log ?? defaultLog;
  const sharedOptions: ServerOptions = {
    ...options,
    log: (message: string) => {
      if (logged.has(message)) return;
      logged.add(message);
      baseLog(message);
    },
  };
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();
  const write = (response: JsonRpcResponse | null): void => {
    if (response !== null) output.write(`${JSON.stringify(response)}\n`);
  };
  rl.on("line", (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: JsonRpcError.ParseError, message: "invalid JSON" } });
      return;
    }
    const task = handleRpcMessage(value, sharedOptions)
      .then(write)
      .catch(() => {
        write({ jsonrpc: "2.0", id: null, error: { code: JsonRpcError.InternalError, message: "Internal feed plugin error." } });
      })
      .finally(() => pending.delete(task));
    pending.add(task);
  });
  await new Promise<void>((resolve) => {
    rl.on("close", resolve);
    rl.on("error", () => resolve());
  });
  await Promise.all([...pending]);
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.includes("--version")) {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }
  if (argv.includes("--help")) {
    process.stdout.write(
      [
        "agentinbox-feed-mcp - standard MCP server for public RSS, Atom, and JSON Feed events",
        "",
        "Runs a stdio MCP server (protocol 2026-07-28 + io.modelcontextprotocol/events).",
        "Exposes the poll-only event feed.item.published and no tools.",
        "",
        "Environment:",
        "  FEED_SOURCES               JSON object mapping aliases to public feed URLs (1-50 entries).",
        "  FEED_ALLOW_INSECURE_HTTP   Set to true to allow plaintext http:// feed URLs.",
        "",
      ].join("\n"),
    );
    return;
  }
  void runStdio(process.stdin, process.stdout).catch(() => process.exit(1));
}

if (require.main === module) {
  main();
}
