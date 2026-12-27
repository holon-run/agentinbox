#!/usr/bin/env node
/**
 * `agentinbox-ntfy-mcp` - standard MCP server for ntfy events and publish tool.
 *
 * Transport: stdio (newline-delimited JSON-RPC 2.0). Handshake: modern
 * `server/discover` (2026-07-28, advertising `io.modelcontextprotocol/events`)
 * with the legacy `initialize` fallback.
 *
 * Credential boundary: reads only the documented NTFY_* environment the host
 * injected. It never writes files, starts the AgentInbox daemon, or subscribes
 * to topics outside NTFY_TOPICS.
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
} from "./contract";
import { descriptor, NTFY_MESSAGE_EVENT, pollNtfyEvents } from "./events";
import { NtfyApi, NtfyError, NtfyRateLimitError } from "./ntfy_api";
import { asRecord, asString, digest, isJsonRpcRequest } from "./shared";
import { callNtfyTool, listNtfyTools } from "./tools";

const MAX_SHARED_CLIENTS = 8;
const sharedClients = new Map<string, NtfyApi>();

/**
 * One HTTP client per service URL and credential boundary, so equivalent polls
 * share one coordinator. The key is a digest; a rotated token maps to a new
 * client and never reuses results read under the previous credential.
 */
function clientFor(loaded: Config): NtfyApi {
  const key = digest(JSON.stringify([loaded.base.href, loaded.token ?? null]));
  let client = sharedClients.get(key);
  if (!client) {
    while (sharedClients.size >= MAX_SHARED_CLIENTS) sharedClients.delete(sharedClients.keys().next().value!);
    client = new NtfyApi({ base: loaded.base, token: loaded.token });
    sharedClients.set(key, client);
  }
  return client;
}

export interface ServerOptions {
  config?: Config;
  api?: NtfyApi;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

function defaultLog(message: string): void {
  process.stderr.write(`agentinbox-ntfy-mcp: ${message}\n`);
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
  const config = (): Config => {
    const loaded = options.config ?? loadConfig(env);
    for (const warning of loaded.warnings ?? []) {
      log(redact(warning, env));
    }
    return loaded;
  };
  const api = (loaded: Config): NtfyApi => options.api ?? clientFor(loaded);
  try {
    const result = await dispatchMethod(request, config, api);
    return { jsonrpc: "2.0", id: request.id ?? null, result };
  } catch (error) {
    if (error instanceof PluginRpcError) {
      return {
        jsonrpc: "2.0",
        id: request.id ?? null,
        error: {
          code: error.code,
          message: redact(error.message, env),
          ...(error.data !== undefined ? { data: error.data } : {}),
        },
      };
    }
    if (error instanceof NtfyRateLimitError) {
      return {
        jsonrpc: "2.0",
        id: request.id ?? null,
        error: {
          code: -32000,
          message: error.message,
          data: {
            kind: "ntfy_rate_limited",
            retryAt: new Date(Date.now() + error.retryAfterMs).toISOString(),
            retryAfterMs: error.retryAfterMs,
          },
        },
      };
    }
    if (error instanceof NtfyError) {
      return {
        jsonrpc: "2.0",
        id: request.id ?? null,
        error: {
          code: -32000,
          message: error.message,
          data: { kind: "ntfy_http_error", ...(error.status !== undefined ? { status: error.status } : {}) },
        },
      };
    }
    return {
      jsonrpc: "2.0",
      id: request.id ?? null,
      error: { code: JsonRpcError.InternalError, message: "Internal ntfy plugin error." },
    };
  }
}

function redact(value: string, env: NodeJS.ProcessEnv): string {
  const token = env.NTFY_ACCESS_TOKEN;
  return token && token.length >= 8 ? value.split(token).join("[redacted]") : value;
}

async function dispatchMethod(
  request: JsonRpcRequest,
  config: () => Config,
  api: (loaded: Config) => NtfyApi,
): Promise<unknown> {
  switch (request.method) {
    case "server/discover":
      return discoverResult();
    case "initialize":
      return initializeResult(request.params === undefined ? undefined : parseParams(request.params).protocolVersion);
    case "ping":
      return {};
    case "tools/list": {
      const loaded = config();
      return { tools: listNtfyTools(loaded.publish) };
    }
    case "tools/call": {
      const params = parseParams(request.params);
      const name = asString(params.name);
      if (!name) throw new PluginRpcError(JsonRpcError.InvalidParams, "tools/call requires params.name");
      const loaded = config();
      const args = params.arguments === undefined ? {} : params.arguments;
      return callNtfyTool(api(loaded), loaded, name, args);
    }
    case "events/list":
      return listEventDescriptors();
    case "events/poll": {
      const params = parsePollEventsParams(request.params);
      if (params.name !== NTFY_MESSAGE_EVENT) {
        throw new PluginRpcError(JsonRpcError.EventNotFound, `MCP event '${params.name}' does not exist`, { kind: "event" });
      }
      if (!descriptor.delivery.includes("poll")) {
        throw new PluginRpcError(JsonRpcError.UnsupportedDeliveryMode, "This event does not support polling.", {
          feature: "deliveryMode",
          value: "poll",
        });
      }
      const loaded = config();
      const outcome = await pollNtfyEvents(api(loaded), loaded, params);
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
      .finally(() => pending.delete(task));
    pending.add(task);
  });
  await new Promise<void>((resolve) => rl.once("close", resolve));
  await Promise.all(pending);
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.includes("--version")) {
    process.stdout.write(`${require("./contract").SERVER_VERSION}\n`);
    return;
  }
  if (argv.includes("--help")) {
    process.stdout.write(
      [
        "agentinbox-ntfy-mcp - standard MCP server for ntfy events and publish tool",
        "",
        "Runs a stdio MCP server (protocol 2026-07-28 + io.modelcontextprotocol/events).",
        "",
        "Environment:",
        "  NTFY_BASE_URL              ntfy server base URL (http or https; path prefixes supported; https recommended).",
        "  NTFY_TOPICS                Comma-separated topic allowlist.",
        "  NTFY_ACCESS_TOKEN          Optional bearer access token injected by the host.",
        "  NTFY_INSTANCE_ID           Optional stable instance identifier for cursor scoping.",
        "  NTFY_PUBLISH_POLICY        Optional JSON publish policy; publishing is disabled without it.",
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
