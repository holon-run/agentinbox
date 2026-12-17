#!/usr/bin/env node
import { createInterface } from "node:readline";
import {
  BotApiAuthError,
  BotApiError,
  BotApiHttpError,
  BotApiIdentityError,
  BotApiTransportError,
  GetUpdatesConflictError,
  record,
  TelegramBotApi,
  type RecordValue,
  type VerifiedBotIdentity,
} from "./bot_api";
import { AttachmentError, InvalidParams, StructuredRpcError, type StructuredErrorData } from "./errors";
import {
  collectEvents,
  DEFAULT_CONFLICT_RETRY_AFTER_MS,
  EVENT_DESCRIPTOR,
  EVENT_NAME,
  pollEvents,
  resolveEvent,
} from "./events";
import { AttachmentStore } from "./files";
import { callTool, TOOL_BY_NAME, TOOLS, type ToolName } from "./tools";

const VERSION = "2026-07-28";
const LEGACY_VERSION = "2025-11-25";
const capabilities = { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } };
const serverInfo = { name: "agentinbox-telegram-mcp", version: "0.1.0" };
// Modern discovery carries server identity in `_meta`; `initialize` keeps the top-level field.
const serverInfoMeta = { "io.modelcontextprotocol/serverInfo": serverInfo };

function errorText(error: unknown): string {
  // Only trusted, constant messages and HTTP status codes get propagated.
  return error instanceof BotApiError ||
    error instanceof InvalidParams ||
    error instanceof AttachmentError ||
    error instanceof StructuredRpcError
    ? error.message
    : "Internal Telegram plugin error.";
}

function classifyExclusiveError(
  method: "events/resolve" | "events/collect",
  error: unknown,
): { code: number; message: string; data?: StructuredErrorData } {
  if (error instanceof StructuredRpcError) {
    return { code: error.rpcCode, message: error.message, data: error.data };
  }
  if (error instanceof InvalidParams) {
    return {
      code: -32602,
      message: error.message,
      data: {
        schemaVersion: 1,
        code: "INVALID_ARGUMENTS",
        scope: method === "events/resolve" ? "subscription" : "stream",
        retryable: false,
      },
    };
  }
  if (error instanceof GetUpdatesConflictError) {
    return {
      code: -32000,
      message: error.message,
      data: {
        schemaVersion: 1,
        code: "GET_UPDATES_CONFLICT",
        scope: "host",
        retryable: true,
        retryAfterMs: DEFAULT_CONFLICT_RETRY_AFTER_MS,
      },
    };
  }
  if (error instanceof BotApiAuthError) {
    return {
      code: -32000,
      message: error.message,
      data: {
        schemaVersion: 1,
        code: "AUTHENTICATION_FAILED",
        scope: "host",
        retryable: false,
      },
    };
  }
  if (error instanceof BotApiIdentityError) {
    return {
      code: -32000,
      message: error.message,
      data: {
        schemaVersion: 1,
        code: "IDENTITY_UNAVAILABLE",
        scope: "host",
        retryable: false,
      },
    };
  }
  if (error instanceof BotApiHttpError) {
    if (error.status === 401) {
      return {
        code: -32000,
        message: error.message,
        data: {
          schemaVersion: 1,
          code: "AUTHENTICATION_FAILED",
          scope: "host",
          retryable: false,
        },
      };
    }
    if (error.status === 403) {
      return {
        code: -32000,
        message: error.message,
        data: {
          schemaVersion: 1,
          code: "PERMISSION_DENIED",
          scope: "host",
          retryable: false,
        },
      };
    }
    if (error.status === 429) {
      return {
        code: -32000,
        message: error.message,
        data: {
          schemaVersion: 1,
          code: "RATE_LIMITED",
          scope: "host",
          retryable: true,
          ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
        },
      };
    }
    if (error.status !== undefined && error.status >= 500) {
      return {
        code: -32000,
        message: error.message,
        data: {
          schemaVersion: 1,
          code: "UPSTREAM_UNAVAILABLE",
          scope: "host",
          retryable: true,
        },
      };
    }
    return { code: -32000, message: error.message };
  }
  if (error instanceof BotApiTransportError) {
    return {
      code: -32000,
      message: error.message,
      data: {
        schemaVersion: 1,
        code: "UPSTREAM_UNAVAILABLE",
        scope: "host",
        retryable: true,
      },
    };
  }
  if (error instanceof BotApiError) {
    // Unclassified Bot API errors (e.g. HTTP 200 ok:false or malformed JSON) intentionally
    // omit error.data so hosts never guess GET_UPDATES_CONFLICT from untrusted text.
    return { code: -32000, message: error.message };
  }
  return { code: -32603, message: "Internal Telegram plugin error." };
}

interface RpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: RecordValue };
}

export interface PollCoordinator {
  /** Runs one poll per bot scope at a time, even if a caller stops waiting for its result. */
  enqueue<T>(scope: string, task: () => Promise<T>): Promise<T>;
}

export function createPollCoordinator(): PollCoordinator {
  const tails = new Map<string, Promise<void>>();
  return {
    enqueue<T>(scope: string, task: () => Promise<T>): Promise<T> {
      const run = (tails.get(scope) ?? Promise.resolve()).then(task);
      const tail = run.then(() => undefined, () => undefined);
      tails.set(scope, tail);
      void tail.then(() => {
        if (tails.get(scope) === tail) tails.delete(scope);
      });
      return run;
    },
  };
}

// A replacement server in this process must wait for the old server's poll to drain.
const processPollCoordinator = createPollCoordinator();

export function createServer(
  apiFactory = () => new TelegramBotApi(),
  now = Date.now,
  coordinator: PollCoordinator = processPollCoordinator,
  filesFactory = () => new AttachmentStore(),
) {
  // Per-server cache of verified bot identity for `events/collect` so each long-lived
  // Source Host connection verifies `getMe` once rather than on every collect cycle.
  const verifiedIdentities = new Map<string, VerifiedBotIdentity>();

  async function ensureVerifiedIdentity(api: TelegramBotApi): Promise<VerifiedBotIdentity> {
    const cached = verifiedIdentities.get(api.authScope);
    if (cached) return cached;
    const verified = await api.getMe();
    verifiedIdentities.set(api.authScope, verified);
    return verified;
  }

  return async (value: unknown): Promise<RpcResponse | null> => {
    const request = record(value);
    const id = request?.id;
    const validId =
      id === undefined || id === null || typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
    const jsonrpc = "2.0";
    if (!request || request.jsonrpc !== jsonrpc || typeof request.method !== "string" || !validId) {
      return { jsonrpc, id: null, error: { code: -32600, message: "Invalid JSON-RPC request." } };
    }
    if (id === undefined) return null;
    const params = record(request.params);
    const ok = (result: unknown): RpcResponse => ({ jsonrpc, id, result });
    const fail = (code: number, message: string, data?: RecordValue | StructuredErrorData): RpcResponse => ({
      jsonrpc,
      id,
      error: { code, message, ...(data === undefined ? {} : { data: data as RecordValue }) },
    });
    try {
      if (request.params !== undefined && !params) throw new InvalidParams("params must be an object.");
      switch (request.method) {
        case "server/discover":
          return ok({ resultType: "complete", supportedVersions: [VERSION], capabilities, _meta: serverInfoMeta });
        case "initialize":
          return ok({
            protocolVersion: params?.protocolVersion === VERSION ? VERSION : LEGACY_VERSION,
            capabilities,
            serverInfo,
          });
        case "ping":
          return ok({});
        case "events/list":
          return ok({ resultType: "complete", events: [EVENT_DESCRIPTOR] });
        case "events/resolve": {
          const resolveParams = params ?? {};
          if (typeof resolveParams.schemaVersion !== "number" || resolveParams.schemaVersion !== 1) {
            throw new StructuredRpcError(
              -32602,
              "Unsupported exclusive event contract version.",
              "UNSUPPORTED_CONTRACT_VERSION",
              "protocol",
              false,
            );
          }
          const api = apiFactory();
          const { result, identity } = await resolveEvent(api, resolveParams);
          verifiedIdentities.set(api.authScope, identity);
          return ok(result);
        }
        case "events/collect": {
          const collectParams = params ?? {};
          if (typeof collectParams.schemaVersion !== "number" || collectParams.schemaVersion !== 1) {
            throw new StructuredRpcError(
              -32602,
              "Unsupported exclusive event contract version.",
              "UNSUPPORTED_CONTRACT_VERSION",
              "protocol",
              false,
            );
          }
          const api = apiFactory();
          return ok(
            await coordinator.enqueue(api.scope, async () => {
              const identity = await ensureVerifiedIdentity(api);
              return collectEvents(api, collectParams, identity, now());
            }),
          );
        }
        case "events/poll": {
          if (typeof params?.name !== "string") throw new InvalidParams("events/poll requires params.name.");
          if (params.name !== EVENT_NAME) return fail(-32023, "Unknown Telegram event.", { kind: "event" });
          const api = apiFactory();
          return ok(await coordinator.enqueue(api.scope, () => pollEvents(api, params, now())));
        }
        case "tools/list":
          return ok({ tools: TOOLS });
        case "tools/call":
          if (typeof params?.name !== "string" || !TOOL_BY_NAME.has(params.name)) {
            throw new InvalidParams("Unknown Telegram tool.");
          }
          try {
            const args = record(params.arguments);
            if (!args) throw new InvalidParams("Telegram tool requires arguments.");
            const result = await callTool(params.name as ToolName, args, apiFactory(), filesFactory());
            return ok({ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });
          } catch (error) {
            return ok({ isError: true, content: [{ type: "text", text: errorText(error) }] });
          }
        default:
          return fail(-32601, "Method not found.");
      }
    } catch (error) {
      if (request.method === "events/resolve" || request.method === "events/collect") {
        const classified = classifyExclusiveError(request.method, error);
        return fail(classified.code, classified.message, classified.data);
      }
      if (request.method === "events/poll" && error instanceof GetUpdatesConflictError) {
        return fail(-32000, errorText(error), {
          schemaVersion: 1,
          code: "GET_UPDATES_CONFLICT",
          scope: "host",
          retryable: true,
          retryAfterMs: DEFAULT_CONFLICT_RETRY_AFTER_MS,
        });
      }
      if (error instanceof StructuredRpcError) {
        return fail(error.rpcCode, error.message, error.data);
      }
      return fail(
        error instanceof InvalidParams ? -32602 : error instanceof BotApiError ? -32000 : -32603,
        errorText(error),
      );
    }
  };
}

export async function runStdio(input: NodeJS.ReadableStream, output: NodeJS.WritableStream) {
  const handle = createServer();
  const pending = new Set<Promise<void>>();
  // A closed client surfaces an asynchronous EPIPE 'error' on the writable, which no promise
  // `.catch` can observe. Swallow it here so a dying client ends this process with code 0.
  let closed = false;
  const onOutputError = () => { closed = true; };
  output.on?.("error", onOutputError);
  function write(response: unknown) {
    if (response === null || closed) return;
    try {
      output.write(`${JSON.stringify(response)}\n`);
    } catch {
      closed = true;
    }
  }
  const listener = createInterface({ input, crlfDelay: Infinity });
  listener.on("line", (line) => {
    if (closed || !line.trim()) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON." } });
      return;
    }
    const task = handle(value).then(write).catch(() => undefined).finally(() => pending.delete(task));
    pending.add(task);
  });
  await new Promise<void>((resolve) => listener.once("close", resolve));
  await Promise.all(pending);
  output.off?.("error", onOutputError);
}

if (require.main === module) {
  void runStdio(process.stdin, process.stdout).catch(() => {
    process.stderr.write("agentinbox-telegram-mcp: stdio transport failed.\n");
    process.exitCode = 1;
  });
}
