#!/usr/bin/env node
import { createInterface } from "node:readline";
import { Bot } from "./bot";
import { eventDescriptors, toolDescriptors } from "./descriptors";
import { Fault, record, type Id, type Output } from "./events";
import { createGateway } from "./gateway";
import type { Data } from "./owner";

const version = "2026-07-28";
const serverInfo = { name: "agentinbox-wecom-mcp", version: "0.1.0" };
const capabilities = { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } };
const local = new Set(toolDescriptors.map(t => t.name));
const isId = (id: unknown): id is Id => typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
const result = (value: Data) => ({ content: [{ type: "text", text: JSON.stringify(value) }],
  structuredContent: value, isError: value.ok === false });

export function createServer(env: NodeJS.ProcessEnv, emit: Output) {
  const bot = new Bot(env, emit);
  const gateway = createGateway(env, local);
  const calls = new Map<Id, AbortController>();
  async function handle(input: unknown) {
    const request = record(input);
    if (!request || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
      return emit({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request." } });
    }
    const { id, method } = request;
    const params = request.params === undefined ? {} : record(request.params);
    if (id === undefined) {
      if (method === "notifications/cancelled" && isId(params?.requestId)) {
        calls.get(params.requestId)?.abort();
        bot.cancel(params.requestId);
      }
      return;
    }
    if (!isId(id)) return emit({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request id." } });
    const ok = (result: unknown) => emit({ jsonrpc: "2.0", id, result });
    try {
      if (!params) throw new Fault("Expected object parameters.");
      switch (method) {
        case "server/discover": return ok({ resultType: "complete", supportedVersions: [version], capabilities,
          _meta: { "io.modelcontextprotocol/serverInfo": serverInfo } });
        case "initialize": return ok({ protocolVersion: params.protocolVersion === version ? version : "2025-11-25", capabilities, serverInfo });
        case "ping": return ok({});
        case "events/list": return ok({ resultType: "complete", events: eventDescriptors });
        case "events/stream": await bot.subscribe(id, params); return;
        case "tools/list": {
          const extra = await gateway?.list().catch(() => []);
          return ok({ tools: [...toolDescriptors, ...extra ?? []] });
        }
        case "tools/call": {
          const name = params.name;
          const args = params.arguments === undefined ? {} : record(params.arguments);
          if (typeof name !== "string" || !args) throw new Fault("Invalid tool call.");
          if (name === "probe_office") {
            if (Object.keys(args).length) throw new Fault("Unexpected arguments.");
            return ok(result({ tools: (await gateway?.list() ?? []).map(t => t.name) }));
          }
          if (local.has(name)) return ok(result(await bot.tool(name, args)));
          const controller = new AbortController();
          calls.set(id, controller);
          try {
            const response = await gateway?.call(params, controller.signal);
            if (!response) throw new Fault("Unknown or disabled tool.");
            return ok(response);
          } finally { calls.delete(id); }
        }
        default: emit({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found." } });
      }
    } catch (error) {
      if (error instanceof Fault) return emit(error.frame(id));
      if (method === "tools/call") return ok(result({ ok: false, outcome: "unknown", message: "Verify before retrying." }));
      emit(new Fault("WeCom unavailable.", "UPSTREAM_UNAVAILABLE", true).frame(id));
    }
  }
  return { handle, close() { bot.close(); for (const c of calls.values()) c.abort(); return gateway?.close(); } };
}

async function run() {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  // write(false) has already accepted the frame. Pause input, never resubmit;
  // bound queued output even when live callbacks arrive during backpressure.
  const server = createServer(process.env, frame => {
    if (!process.stdout.write(JSON.stringify(frame) + "\n")) input.pause();
    if (process.stdout.writableLength > 16 * 1024 * 1024) process.exit(1);
  });
  process.stdout.on("drain", () => input.resume());
  process.stdout.on("error", () => process.exit(1));
  const pending = new Set<Promise<void>>();
  for await (const line of input) {
    if (!line.trim()) continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch {
      process.stdout.write('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error."}}\n');
      continue;
    }
    const task = server.handle(value).finally(() => pending.delete(task));
    pending.add(task);
    if (pending.size >= 128) await Promise.race(pending);
  }
  await Promise.all(pending);
  await server.close();
}
if (require.main === module) run().catch(() => process.exit(1));
