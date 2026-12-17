#!/usr/bin/env node
import { createInterface } from "node:readline";
import { FeishuError, InvalidParams, record, type RecordValue } from "./common";
import { StructuredRpcError, type StructuredErrorData } from "./errors";
import {
  CONTRACT_VERSION,
  eventDescriptors,
  FeishuEvents,
  resolveEvent,
  type FeishuEventsOptions,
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
import { callOutbound, outboundTools } from "./tools";

const VERSION = "2026-07-28";
const LEGACY_VERSION = "2025-11-25";
const jsonrpc = "2.0";
const capabilities = { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } };
const serverInfo = { name: "agentinbox-feishu-mcp", version: "0.1.0" };
// Modern discovery carries server identity in `_meta`; `initialize` keeps the top-level field.
const serverInfoMeta = { "io.modelcontextprotocol/serverInfo": serverInfo };

export type FeishuPluginClient = AppIdentityApi & Outbound & LiveFeed & MessageApi;

function errorText(error: unknown): string {
  return error instanceof FeishuError || error instanceof InvalidParams || error instanceof StructuredRpcError
    ? error.message
    : "Feishu request failed.";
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

export function createServer(
  createClient: () => FeishuPluginClient = () => new FeishuClient(),
  attachmentRoot = process.env.FEISHU_ATTACHMENT_DIR,
  eventOptions: FeishuEventsOptions = {},
) {
  let client: FeishuPluginClient | undefined;
  let events: FeishuEvents | undefined;
  let verifiedIdentity: VerifiedAppIdentity | undefined;
  let collectChain: Promise<void> = Promise.resolve();
  const api = () => (client ??= createClient());

  function enqueueCollect<T>(task: () => Promise<T>): Promise<T> {
    const run = collectChain.then(task);
    collectChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async function ensureVerifiedIdentity(): Promise<VerifiedAppIdentity> {
    if (verifiedIdentity) return verifiedIdentity;
    verifiedIdentity = await api().verifyAppIdentity();
    return verifiedIdentity;
  }

  function ensureEvents(instance: FeishuPluginClient): FeishuEvents {
    return (events ??= new FeishuEvents(instance, instance.env, {
      onDiagnostic: defaultDiagnosticLogger,
      ...eventOptions,
    }));
  }

  async function handle(value: unknown) {
    const request = record(value);
    const id = request?.id;
    if (!request || request.jsonrpc !== jsonrpc || typeof request.method !== "string" ||
        !(id === undefined || id === null || typeof id === "string" || (typeof id === "number" && Number.isFinite(id)))) {
      return { jsonrpc, id: null, error: { code: -32600, message: "Invalid JSON-RPC request." } };
    }
    if (id === undefined) return null;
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
        case "events/resolve": {
          const resolveParams = params ?? {};
          if (typeof resolveParams.schemaVersion !== "number" || resolveParams.schemaVersion !== CONTRACT_VERSION) {
            throw new StructuredRpcError(
              -32602,
              "Unsupported exclusive event contract version.",
              "UNSUPPORTED_CONTRACT_VERSION",
              "protocol",
              false,
            );
          }
          // Strictly side-effect-free: never initializes or starts FeishuEvents/LiveFeed.
          const { result, identity } = await resolveEvent(api(), resolveParams);
          verifiedIdentity = identity;
          return ok(result);
        }
        case "events/collect": {
          const collectParams = params ?? {};
          if (typeof collectParams.schemaVersion !== "number" || collectParams.schemaVersion !== CONTRACT_VERSION) {
            throw new StructuredRpcError(
              -32602,
              "Unsupported exclusive event contract version.",
              "UNSUPPORTED_CONTRACT_VERSION",
              "protocol",
              false,
            );
          }
          return ok(
            await enqueueCollect(async () => {
              const identity = await ensureVerifiedIdentity();
              const collector = ensureEvents(api());
              return collector.collect(collectParams, identity);
            }),
          );
        }
        case "events/poll":
          throw new StructuredRpcError(
            -32602,
            "Feishu uses exclusive single-consumer contract v1; use events/resolve and events/collect.",
            "INVALID_ARGUMENTS",
            "protocol",
            false,
          );
        case "tools/list":
          return ok({ tools: [...outboundTools, ...queryTools] });
        case "tools/call":
          try {
            const args = record(params?.arguments);
            if (!args || typeof params?.name !== "string") throw new InvalidParams("tools/call requires name and arguments.");
            const result = queryTools.some((tool) => tool.name === params.name)
              ? await callQuery(params.name, args, api(), attachmentRoot)
              : await callOutbound(params.name, args, api(), attachmentRoot);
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
      if (error instanceof StructuredRpcError) {
        return fail(error.rpcCode, error.message, error.data);
      }
      return fail(error instanceof InvalidParams ? -32602 : error instanceof FeishuError ? -32000 : -32603, errorText(error));
    }
  }

  return {
    handle,
    diagnostics: () => events?.diagnostics() ?? null,
    close: () => {
      events?.close();
      client?.close();
    },
  };
}

export async function runStdio(input: NodeJS.ReadableStream, output: NodeJS.WritableStream) {
  const { handle, close } = createServer();
  const pending = new Set<Promise<void>>();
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
      write({ jsonrpc, id: null, error: { code: -32700, message: "Invalid JSON." } });
      return;
    }
    const task = handle(value).then(write).catch(() => undefined).finally(() => pending.delete(task));
    pending.add(task);
  });
  await new Promise<void>((complete) => listener.once("close", complete));
  close();
  await Promise.all(pending);
  output.off?.("error", onOutputError);
}

if (require.main === module) {
  void runStdio(process.stdin, process.stdout).catch(() => {
    process.stderr.write("agentinbox-feishu-mcp: stdio transport failed.\n");
    process.exitCode = 1;
  });
}
