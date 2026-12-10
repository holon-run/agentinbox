#!/usr/bin/env node
import { createInterface } from "node:readline";
import { FeishuError, InvalidParams, record } from "./common";
import { eventDescriptors, FeishuEvents, isEventName } from "./events";
import { FeishuClient, type LiveFeed, type MessageApi, type Outbound } from "./feishu";
import { callQuery, queryTools } from "./queries";
import { callOutbound, outboundTools } from "./tools";

const VERSION = "2026-07-28";
const LEGACY_VERSION = "2025-11-25";
const jsonrpc = "2.0";
const capabilities = { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } };
const serverInfo = { name: "agentinbox-feishu-mcp", version: "0.1.0" };
// Modern discovery carries server identity in `_meta`; `initialize` keeps the top-level field.
const serverInfoMeta = { "io.modelcontextprotocol/serverInfo": serverInfo };

function errorText(error: unknown): string {
  return error instanceof FeishuError || error instanceof InvalidParams ? error.message : "Feishu request failed.";
}

export function createServer(
  createClient: () => Outbound & LiveFeed & MessageApi = () => new FeishuClient(),
  attachmentRoot = process.env.FEISHU_ATTACHMENT_DIR,
) {
  let client: (Outbound & LiveFeed & MessageApi) | undefined;
  let events: FeishuEvents | undefined;
  const api = () => client ??= createClient();
  async function handle(value: unknown) {
    const request = record(value);
    const id = request?.id;
    if (!request || request.jsonrpc !== jsonrpc || typeof request.method !== "string" ||
        !(id === undefined || id === null || typeof id === "string" || (typeof id === "number" && Number.isFinite(id)))) {
      return { jsonrpc, id: null, error: { code: -32600, message: "Invalid JSON-RPC request." } };
    }
    if (id === undefined) return null;
    const ok = (result: unknown) => ({ jsonrpc, id, result });
    const fail = (code: number, message: string, data?: object) => ({ jsonrpc, id, error: { code, message, data } });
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
        case "events/poll": {
          if (!params || typeof params.name !== "string") throw new InvalidParams("events/poll requires params.name.");
          if (!isEventName(params.name)) return fail(-32023, "Unknown Feishu event.", { kind: "event" });
          events ??= new FeishuEvents(api(), api());
          return ok(await events.poll(params.name, params));
        }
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
      return fail(error instanceof InvalidParams ? -32602 : error instanceof FeishuError ? -32000 : -32603, errorText(error));
    }
  }
  return { handle, close: () => events?.close() };
}

export async function runStdio(input: NodeJS.ReadableStream, output: NodeJS.WritableStream) {
  const { handle, close } = createServer();
  const pending = new Set<Promise<void>>();
  function write(response: unknown) {
    if (response !== null) output.write(`${JSON.stringify(response)}\n`);
  }
  const listener = createInterface({ input, crlfDelay: Infinity });
  listener.on("line", (line) => {
    if (!line.trim()) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      write({ jsonrpc, id: null, error: { code: -32700, message: "Invalid JSON." } });
      return;
    }
    const task = handle(value).then(write).finally(() => pending.delete(task));
    pending.add(task);
  });
  await new Promise<void>((complete) => listener.once("close", complete));
  close();
  await Promise.all(pending);
}

if (require.main === module) {
  void runStdio(process.stdin, process.stdout).catch(() => {
    process.stderr.write("agentinbox-feishu-mcp: stdio transport failed.\n");
    process.exitCode = 1;
  });
}
