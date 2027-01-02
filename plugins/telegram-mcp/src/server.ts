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
import {
  callGeneratedTool,
  GENERATED_TOOL_BY_NAME,
  GENERATED_TOOLS,
  legacyToolGrantWarnings,
} from "./bot_api_tools";
import { AttachmentError, InvalidParams, StructuredRpcError, type StructuredErrorData } from "./errors";
import {
  assertAllowedUpdatesWithinScope,
  bindSubscription,
  DEFAULT_CONFLICT_RETRY_AFTER_MS,
  EVENT_DESCRIPTOR,
  parseEnvAllowedUpdates,
  parseStreamRequest,
  requestIdKey,
  TelegramEvents,
  type StreamRequestId,
  type TelegramEventsOptions,
} from "./events";
import { AttachmentStore } from "./files";
import { parsePreCheckoutOrderSourceConfig } from "./pre_checkout";
import { callTool, TOOL_BY_NAME, TOOLS } from "./tools";
import {
  DirectFrameDispatcher,
  FairStdioWriter,
  MAX_DRAIN_TIMEOUT_MS,
  MIN_DRAIN_TIMEOUT_MS,
  type FairStdioWriterOptions,
  type FrameDispatcher,
} from "./writer";

const VERSION = "2026-07-28";
const LEGACY_VERSION = "2025-11-25";
const jsonrpc = "2.0";
const capabilities = { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } };
const serverInfo = { name: "agentinbox-telegram-mcp", version: "0.3.0" };
// Modern discovery carries server identity in `_meta`; `initialize` keeps the top-level field.
const serverInfoMeta = { "io.modelcontextprotocol/serverInfo": serverInfo };

export interface ServerRuntimeOptions {
  dispatcher?: FrameDispatcher;
  onStreamFrame?: (frame: RecordValue) => void;
  /** Environment read for legacy migration diagnostics; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Receives each secret-free legacy migration warning once; defaults to one stderr line per warning. */
  onInvalidToolGrant?: (message: string) => void;
}

export interface RunStdioOptions {
  apiFactory?: () => TelegramBotApi;
  filesFactory?: () => AttachmentStore;
  eventOptions?: TelegramEventsOptions;
  writerOptions?: Omit<FairStdioWriterOptions, "onFailure">;
}

function errorText(error: unknown): string {
  // Only trusted, constant messages and HTTP status codes get propagated.
  return error instanceof BotApiError ||
    error instanceof InvalidParams ||
    error instanceof AttachmentError ||
    error instanceof StructuredRpcError
    ? error.message
    : "Internal Telegram plugin error.";
}

function classifyStreamError(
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
        scope: "subscription",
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

function isStreamRequestId(value: unknown): value is StreamRequestId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

export function parseDrainTimeoutMs(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env.TELEGRAM_STDOUT_DRAIN_TIMEOUT_MS?.trim();
  if (!raw) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new StructuredRpcError(
      -32602,
      `TELEGRAM_STDOUT_DRAIN_TIMEOUT_MS must be an integer between ${MIN_DRAIN_TIMEOUT_MS} and ${MAX_DRAIN_TIMEOUT_MS}.`,
      "INVALID_ARGUMENTS",
      "host",
      false,
    );
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_DRAIN_TIMEOUT_MS || parsed > MAX_DRAIN_TIMEOUT_MS) {
    throw new StructuredRpcError(
      -32602,
      `TELEGRAM_STDOUT_DRAIN_TIMEOUT_MS must be an integer between ${MIN_DRAIN_TIMEOUT_MS} and ${MAX_DRAIN_TIMEOUT_MS}.`,
      "INVALID_ARGUMENTS",
      "host",
      false,
    );
  }
  return parsed;
}

export type RpcResponse = {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: RecordValue };
};

export function createServer(
  apiFactory = () => new TelegramBotApi(),
  filesFactory = () => new AttachmentStore(),
  eventOptions: TelegramEventsOptions = {},
  runtimeOptions: ServerRuntimeOptions = {},
) {
  const dispatcher = runtimeOptions.dispatcher ?? new DirectFrameDispatcher(runtimeOptions.onStreamFrame);
  const openingStreams = new Map<string, { cancelled: boolean }>();
  let client: TelegramBotApi | undefined;
  let events: TelegramEvents | undefined;
  let verifiedIdentity: VerifiedBotIdentity | undefined;
  let verifyingIdentity: Promise<VerifiedBotIdentity> | undefined;
  let verifyingAbort: AbortController | undefined;
  let streamsClosed = false;
  let serverClosed = false;

  const api = () => (client ??= apiFactory());
  const warnLegacyEnv = runtimeOptions.onInvalidToolGrant
    ?? ((message: string) => process.stderr.write(`agentinbox-telegram-mcp: ${message}\n`));
  let legacyWarningsEmitted = false;
  const emitLegacyEnvWarningsOnce = () => {
    if (legacyWarningsEmitted) return;
    legacyWarningsEmitted = true;
    for (const warning of legacyToolGrantWarnings(runtimeOptions.env ?? process.env)) {
      warnLegacyEnv(warning);
    }
  };

  function abortPendingIdentityVerification(): void {
    if (!verifyingAbort) return;
    const controller = verifyingAbort;
    verifyingAbort = undefined;
    verifyingIdentity = undefined;
    controller.abort();
  }

  async function ensureVerifiedIdentity(botApi: TelegramBotApi): Promise<VerifiedBotIdentity> {
    if (verifiedIdentity) return verifiedIdentity;
    if (!verifyingIdentity) {
      const controller = new AbortController();
      verifyingAbort = controller;
      const abortPromise = new Promise<never>((_resolve, reject) => {
        if (controller.signal.aborted) {
          reject(new BotApiTransportError("Telegram identity verification aborted."));
          return;
        }
        controller.signal.addEventListener(
          "abort",
          () => reject(new BotApiTransportError("Telegram identity verification aborted.")),
          { once: true },
        );
      });
      const lookup = Promise.race([botApi.getMe(controller.signal), abortPromise]).then(
        (identity) => {
          verifiedIdentity = identity;
          if (verifyingIdentity === lookup) {
            verifyingIdentity = undefined;
            verifyingAbort = undefined;
          }
          return identity;
        },
        (error) => {
          if (verifyingIdentity === lookup) {
            verifyingIdentity = undefined;
            verifyingAbort = undefined;
          }
          throw error;
        },
      );
      // Avoid unhandled rejection if all callers cancel before the race settles.
      lookup.catch(() => undefined);
      verifyingIdentity = lookup;
    }
    return verifyingIdentity;
  }

  function ensureEvents(botApi: TelegramBotApi, installAllowedUpdates: string[]): TelegramEvents {
    return (events ??= new TelegramEvents(botApi, dispatcher, installAllowedUpdates, botApi.env, eventOptions));
  }

  function cancelStreamById(targetId: StreamRequestId): void {
    const key = requestIdKey(targetId);
    const opening = openingStreams.get(key);
    if (opening) {
      opening.cancelled = true;
      openingStreams.delete(key);
      if (openingStreams.size === 0 && !verifiedIdentity) {
        abortPendingIdentityVerification();
      }
    }
    events?.cancelStream(targetId);
  }

  function closeStreams(): void {
    streamsClosed = true;
    for (const opening of openingStreams.values()) {
      opening.cancelled = true;
    }
    openingStreams.clear();
    abortPendingIdentityVerification();
    events?.close();
  }

  async function handle(value: unknown): Promise<RpcResponse | null> {
    const request = record(value);
    const id = request?.id;
    const validId =
      id === undefined || id === null || isStreamRequestId(id);
    if (!request || request.jsonrpc !== jsonrpc || typeof request.method !== "string" || !validId) {
      return { jsonrpc, id: null, error: { code: -32600, message: "Invalid JSON-RPC request." } };
    }

    if (id === undefined) {
      if (request.method === "notifications/cancelled") {
        const cancelParams = record(request.params);
        if (cancelParams && isStreamRequestId(cancelParams.requestId)) {
          cancelStreamById(cancelParams.requestId);
        }
      }
      return null;
    }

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
        case "events/stream": {
          if (!isStreamRequestId(id)) {
            throw new StructuredRpcError(
              -32602,
              "events/stream requires a non-null request id.",
              "INVALID_ARGUMENTS",
              "protocol",
              false,
            );
          }
          if (streamsClosed || serverClosed || !dispatcher.isHealthy()) {
            throw new StructuredRpcError(
              -32000,
              "Telegram event server is closed.",
              "UPSTREAM_UNAVAILABLE",
              "host",
              true,
            );
          }
          const key = requestIdKey(id);
          if (openingStreams.has(key) || events?.hasStream(id)) {
            throw new StructuredRpcError(
              -32602,
              "Duplicate active events/stream request id.",
              "INVALID_ARGUMENTS",
              "protocol",
              false,
            );
          }
          const parsed = parseStreamRequest(params ?? {});
          const opening = { cancelled: false };
          openingStreams.set(key, opening);
          try {
            const botApi = api();
            const installAllowedUpdates = parseEnvAllowedUpdates(botApi.env);
            assertAllowedUpdatesWithinScope(parsed.allowedUpdates, installAllowedUpdates);
            parsePreCheckoutOrderSourceConfig(botApi.env);
            const identity = await ensureVerifiedIdentity(botApi);
            if (opening.cancelled || streamsClosed || serverClosed || !dispatcher.isHealthy()) {
              return null;
            }
            const bound = bindSubscription(parsed, identity, botApi.environment, installAllowedUpdates);
            ensureEvents(botApi, installAllowedUpdates).openStream(id, bound, identity);
            return null;
          } catch (error) {
            if (opening.cancelled || streamsClosed || serverClosed || !dispatcher.isHealthy()) {
              return null;
            }
            throw error;
          } finally {
            if (openingStreams.get(key) === opening) {
              openingStreams.delete(key);
            }
            if (openingStreams.size === 0 && !verifiedIdentity) {
              abortPendingIdentityVerification();
            }
          }
        }
        case "tools/list":
          emitLegacyEnvWarningsOnce();
          return ok({
            tools: [
              ...TOOLS,
              ...GENERATED_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
            ],
          });
        case "tools/call": {
          emitLegacyEnvWarningsOnce();
          if (typeof params?.name !== "string") throw new InvalidParams("Unknown Telegram tool.");
          const name = params.name;
          const native = TOOL_BY_NAME.get(name);
          const generated = native ? undefined : GENERATED_TOOL_BY_NAME.get(name);
          if (!native && !generated) {
            throw new InvalidParams("Unknown Telegram tool.");
          }
          try {
            const args = params.arguments === undefined ? {} : record(params.arguments);
            if (!args) throw new InvalidParams("Telegram tool requires arguments.");
            const botApi = api();
            if (name === "answer_pre_checkout_query") {
              const orderSourceConfig = parsePreCheckoutOrderSourceConfig(botApi.env);
              if (orderSourceConfig !== null) {
                throw new BotApiError(
                  "Manual answer_pre_checkout_query is disabled because automatic pre-checkout answering is configured for this bot instance.",
                );
              }
            }
            const result = native
              ? await callTool(native.name, args, botApi, filesFactory())
              : await callGeneratedTool(generated!, args, botApi);
            return ok({ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });
          } catch (error) {
            return ok({ isError: true, content: [{ type: "text", text: errorText(error) }] });
          }
        }
        default:
          return fail(-32601, "Method not found.");
      }
    } catch (error) {
      if (request.method === "events/stream") {
        const classified = classifyStreamError(error);
        return fail(classified.code, classified.message, classified.data);
      }
      if (error instanceof StructuredRpcError) {
        return fail(error.rpcCode, error.message, error.data);
      }
      return fail(
        error instanceof InvalidParams ? -32602 : error instanceof BotApiError ? -32000 : -32603,
        errorText(error),
      );
    }
  }

  return {
    handle,
    diagnostics: () => events?.diagnostics() ?? null,
    waitForPreCheckoutIdle: () => events?.waitForPreCheckoutIdle() ?? Promise.resolve(),
    closeStreams,
    close: () => {
      if (serverClosed) return;
      serverClosed = true;
      closeStreams();
    },
  };
}

export async function runStdio(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  options: RunStdioOptions = {},
) {
  let closed = false;
  let listener: ReturnType<typeof createInterface> | undefined;
  let server: ReturnType<typeof createServer> | undefined;

  const envDrainTimeout = parseDrainTimeoutMs(process.env);
  const writer = new FairStdioWriter(output, {
    ...(envDrainTimeout === undefined ? {} : { drainTimeoutMs: envDrainTimeout }),
    ...options.writerOptions,
    onFailure: () => {
      closed = true;
      server?.close();
      listener?.close();
    },
  });

  server = createServer(
    options.apiFactory ?? (() => new TelegramBotApi()),
    options.filesFactory ?? (() => new AttachmentStore()),
    options.eventOptions ?? {},
    { dispatcher: writer },
  );

  const pending = new Set<Promise<void>>();
  listener = createInterface({ input, crlfDelay: Infinity });
  listener.on("line", (line) => {
    if (closed || !line.trim()) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      writer.sendControl({ jsonrpc, id: null, error: { code: -32700, message: "Invalid JSON." } });
      return;
    }
    const task = server!
      .handle(value)
      .then((response) => {
        if (response !== null && !closed) {
          writer.sendControl(response);
        }
      })
      .catch(() => undefined)
      .finally(() => pending.delete(task));
    pending.add(task);
  });

  await new Promise<void>((complete) => listener!.once("close", complete));
  server.closeStreams();
  await Promise.all(pending);
  await writer.flushAndClose();
  server.close();
}

if (require.main === module) {
  void runStdio(process.stdin, process.stdout).catch(() => {
    process.stderr.write("agentinbox-telegram-mcp: stdio transport failed.\n");
    process.exitCode = 1;
  });
}
