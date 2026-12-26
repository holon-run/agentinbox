#!/usr/bin/env node
import { createInterface } from "node:readline";
import { FeishuError, InvalidParams, record, type RecordValue } from "./common";
import { StructuredRpcError, type StructuredErrorData } from "./errors";
import {
  bindSubscription,
  eventDescriptors,
  FeishuEvents,
  parseStreamRequest,
  requestIdKey,
  type FeishuEventsOptions,
  type StreamRequestId,
  type UnidentifiableEventDiagnostic,
} from "./events";
import {
  FeishuAuthError,
  FeishuClient,
  FeishuIdentityError,
  FeishuPermissionError,
  FeishuRateLimitError,
  FeishuTransportError,
  type AppIdentityApi,
  type LiveFeed,
  type MessageApi,
  type Outbound,
  type VerifiedAppIdentity,
} from "./feishu";
import { callQuery, queryTools } from "./queries";
import { createOapiExtension, FeishuOapiError, type FeishuOapiOptions, type OapiCaller } from "./oapi";
import { callOutbound, outboundTools } from "./tools";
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
const serverInfo = { name: "agentinbox-feishu-mcp", version: "0.2.0" };
// Modern discovery carries server identity in `_meta`; `initialize` keeps the top-level field.
const serverInfoMeta = { "io.modelcontextprotocol/serverInfo": serverInfo };

export type FeishuPluginClient = AppIdentityApi & Outbound & LiveFeed & MessageApi & Partial<OapiCaller>;

const RESERVED_TOOL_NAMES = new Set<string>([
  ...outboundTools.map((tool) => tool.name),
  ...queryTools.map((tool) => tool.name),
]);

export interface ServerRuntimeOptions {
  dispatcher?: FrameDispatcher;
  onStreamFrame?: (frame: RecordValue) => void;
  env?: NodeJS.ProcessEnv;
  oapiOptions?: FeishuOapiOptions;
}

export interface RunStdioOptions {
  createClient?: () => FeishuPluginClient;
  attachmentRoot?: string;
  eventOptions?: FeishuEventsOptions;
  writerOptions?: Omit<FairStdioWriterOptions, "onFailure">;
  env?: NodeJS.ProcessEnv;
  oapiOptions?: FeishuOapiOptions;
}

function errorText(error: unknown): string {
  return error instanceof FeishuError || error instanceof InvalidParams || error instanceof StructuredRpcError
    ? error.message
    : "Feishu request failed.";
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
  if (error instanceof FeishuAuthError) {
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
  if (error instanceof FeishuPermissionError) {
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
  if (error instanceof FeishuIdentityError) {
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
  if (error instanceof FeishuRateLimitError) {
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
  if (error instanceof FeishuTransportError) {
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
  if (error instanceof FeishuError) {
    return { code: -32000, message: error.message };
  }
  return { code: -32603, message: "Feishu request failed." };
}

function defaultDiagnosticLogger(entry: UnidentifiableEventDiagnostic): void {
  try {
    process.stderr.write(`${JSON.stringify({ component: "agentinbox-feishu-mcp", event: "unidentifiable_event", ...entry })}\n`);
  } catch {
    // Ignore stderr write errors during shutdown.
  }
}

function isStreamRequestId(value: unknown): value is StreamRequestId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

export function parseDrainTimeoutMs(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env.FEISHU_STDOUT_DRAIN_TIMEOUT_MS?.trim();
  if (!raw) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new StructuredRpcError(
      -32602,
      `FEISHU_STDOUT_DRAIN_TIMEOUT_MS must be an integer between ${MIN_DRAIN_TIMEOUT_MS} and ${MAX_DRAIN_TIMEOUT_MS}.`,
      "INVALID_ARGUMENTS",
      "host",
      false,
    );
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_DRAIN_TIMEOUT_MS || parsed > MAX_DRAIN_TIMEOUT_MS) {
    throw new StructuredRpcError(
      -32602,
      `FEISHU_STDOUT_DRAIN_TIMEOUT_MS must be an integer between ${MIN_DRAIN_TIMEOUT_MS} and ${MAX_DRAIN_TIMEOUT_MS}.`,
      "INVALID_ARGUMENTS",
      "host",
      false,
    );
  }
  return parsed;
}

export function createServer(
  createClient: () => FeishuPluginClient = () => new FeishuClient(),
  attachmentRoot = process.env.FEISHU_ATTACHMENT_DIR,
  eventOptions: FeishuEventsOptions = {},
  runtimeOptions: ServerRuntimeOptions = {},
) {
  const dispatcher = runtimeOptions.dispatcher ?? new DirectFrameDispatcher(runtimeOptions.onStreamFrame);
  const env = runtimeOptions.env ?? process.env;
  const oapi = createOapiExtension(env, RESERVED_TOOL_NAMES, runtimeOptions.oapiOptions);
  const openingStreams = new Map<string, { cancelled: boolean }>();
  let client: FeishuPluginClient | undefined;
  let events: FeishuEvents | undefined;
  let verifiedIdentity: VerifiedAppIdentity | undefined;
  let verifyingIdentity: Promise<VerifiedAppIdentity> | undefined;
  let verifyingAbort: AbortController | undefined;
  let streamsClosed = false;
  let serverClosed = false;
  const api = () => (client ??= createClient());
  const oapiApi = (): OapiCaller => {
    const instance = api();
    if (
      typeof instance.callOapi !== "function" ||
      typeof instance.hasTenantAuth !== "function" ||
      typeof instance.hasUserAuth !== "function"
    ) {
      throw new FeishuOapiError(
        "Configured Feishu client does not support OAPI office tool requests.",
        "upstream_unavailable",
      );
    }
    return instance as OapiCaller;
  };

  function abortPendingIdentityVerification(): void {
    if (!verifyingAbort) return;
    const controller = verifyingAbort;
    verifyingAbort = undefined;
    verifyingIdentity = undefined;
    controller.abort();
  }

  async function ensureVerifiedIdentity(): Promise<VerifiedAppIdentity> {
    if (verifiedIdentity) return verifiedIdentity;
    if (!verifyingIdentity) {
      const controller = new AbortController();
      verifyingAbort = controller;
      const abortPromise = new Promise<never>((_resolve, reject) => {
        if (controller.signal.aborted) {
          reject(new FeishuTransportError("Feishu identity verification aborted."));
          return;
        }
        controller.signal.addEventListener(
          "abort",
          () => reject(new FeishuTransportError("Feishu identity verification aborted.")),
          { once: true },
        );
      });
      const lookup = Promise.race([api().verifyAppIdentity(controller.signal), abortPromise]).then(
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

  function ensureEvents(instance: FeishuPluginClient): FeishuEvents {
    return (events ??= new FeishuEvents(instance, dispatcher, instance.env, {
      onDiagnostic: defaultDiagnosticLogger,
      ...eventOptions,
    }));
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

  async function handle(value: unknown) {
    const request = record(value);
    const id = request?.id;
    if (
      !request ||
      request.jsonrpc !== jsonrpc ||
      typeof request.method !== "string" ||
      !(id === undefined || id === null || isStreamRequestId(id))
    ) {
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

    const ok = (result: unknown) => ({ jsonrpc, id, result });
    const fail = (code: number, message: string, data?: RecordValue | StructuredErrorData) => ({
      jsonrpc,
      id,
      error: { code, message, ...(data === undefined ? {} : { data: data as RecordValue }) },
    });
    const params = record(request.params);
    try {
      if (request.params !== undefined && !params) throw new InvalidParams("params must be an object.");
      switch (request.method) {
        case "server/discover":
          return ok({ resultType: "complete", supportedVersions: [VERSION], capabilities, _meta: serverInfoMeta });
        case "initialize":
          return ok({ protocolVersion: params?.protocolVersion === VERSION ? VERSION : LEGACY_VERSION, capabilities, serverInfo });
        case "ping":
          return ok({});
        case "events/list":
          return ok({ resultType: "complete", events: eventDescriptors });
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
              "Feishu event server is closed.",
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
            const identity = await ensureVerifiedIdentity();
            if (opening.cancelled || streamsClosed || serverClosed || !dispatcher.isHealthy()) {
              return null;
            }
            const bound = bindSubscription(parsed, identity);
            ensureEvents(api()).openStream(id, bound);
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
          return ok({ tools: [...outboundTools, ...queryTools, ...oapi.list()] });
        case "tools/call":
          try {
            const args = record(params?.arguments);
            if (!args || typeof params?.name !== "string") throw new InvalidParams("tools/call requires name and arguments.");
            let result: RecordValue;
            if (queryTools.some((tool) => tool.name === params.name)) {
              result = await callQuery(params.name, args, api(), attachmentRoot);
            } else if (outboundTools.some((tool) => tool.name === params.name)) {
              result = await callOutbound(params.name, args, api(), attachmentRoot);
            } else {
              result = await oapi.call(params.name, args, oapiApi);
            }
            return ok({ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });
          } catch (error) {
            if (error instanceof FeishuOapiError) {
              return ok({
                isError: true,
                content: [{ type: "text", text: error.message }],
                structuredContent: error.toStructuredError(),
              });
            }
            return ok({ isError: true, content: [{ type: "text", text: errorText(error) }] });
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
      return fail(error instanceof InvalidParams ? -32602 : error instanceof FeishuError ? -32000 : -32603, errorText(error));
    }
  }

  return {
    handle,
    diagnostics: () => events?.diagnostics() ?? null,
    closeStreams,
    close: () => {
      if (serverClosed) return;
      serverClosed = true;
      closeStreams();
      client?.close();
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
    options.createClient ?? (() => new FeishuClient(options.env ?? process.env)),
    options.attachmentRoot ?? (options.env ?? process.env).FEISHU_ATTACHMENT_DIR,
    options.eventOptions ?? {},
    { dispatcher: writer, env: options.env ?? process.env, oapiOptions: options.oapiOptions },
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
    process.stderr.write("agentinbox-feishu-mcp: stdio transport failed.\n");
    process.exitCode = 1;
  });
}
