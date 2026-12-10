#!/usr/bin/env node
import { createInterface } from "node:readline";
import { BotApiError, record, TelegramBotApi, type RecordValue } from "./bot_api";
import { EVENT_DESCRIPTOR, EVENT_NAME, InvalidParams, isChatId, isPositiveId, pollEvents } from "./events";

const VERSION = "2026-07-28";
const LEGACY_VERSION = "2025-11-25";
const capabilities = { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } };
const serverInfo = { name: "agentinbox-telegram-mcp", version: "0.1.0" };
const SEND_TOOL = {
  name: "send_message",
  description: "Send with the installed Telegram bot. Use chatId, replyToMessageId, and (for forum topics) messageThreadId from the inbound event.",
  inputSchema: {
    type: "object",
    required: ["chatId", "text"],
    additionalProperties: false,
    properties: {
      chatId: { anyOf: [{ type: "string", minLength: 1 }, { type: "integer" }] },
      text: { type: "string", minLength: 1 },
      replyToMessageId: { type: "integer", minimum: 1 },
      messageThreadId: { type: "integer", minimum: 1 },
      parseMode: { enum: ["MarkdownV2", "HTML"] },
      disableNotification: { type: "boolean" },
    },
  },
};

function sendBody(args: RecordValue): RecordValue {
  if (Object.keys(args).some((key) => !Object.hasOwn(SEND_TOOL.inputSchema.properties, key))) {
    throw new InvalidParams("Unsupported send_message argument.");
  }
  const { chatId, text, replyToMessageId, messageThreadId, parseMode, disableNotification } = args;
  if (!isChatId(chatId)) throw new InvalidParams("send_message requires a valid chatId.");
  if (typeof text !== "string" || !text.trim()) throw new InvalidParams("send_message requires text.");
  if (replyToMessageId !== undefined && !isPositiveId(replyToMessageId)) throw new InvalidParams("Invalid replyToMessageId.");
  if (messageThreadId !== undefined && !isPositiveId(messageThreadId)) throw new InvalidParams("Invalid messageThreadId.");
  if (parseMode !== undefined && parseMode !== "MarkdownV2" && parseMode !== "HTML") throw new InvalidParams("Invalid parseMode.");
  if (disableNotification !== undefined && typeof disableNotification !== "boolean") {
    throw new InvalidParams("Invalid disableNotification.");
  }
  return {
    chat_id: chatId, text,
    ...(replyToMessageId === undefined ? {} : {
      reply_parameters: { message_id: replyToMessageId, allow_sending_without_reply: false },
    }),
    ...(messageThreadId === undefined ? {} : { message_thread_id: messageThreadId }),
    ...(parseMode === undefined ? {} : { parse_mode: parseMode }),
    ...(disableNotification === undefined ? {} : { disable_notification: disableNotification }),
  };
}

function errorText(error: unknown): string {
  // Only trusted, constant messages and HTTP status codes get propagated.
  return error instanceof BotApiError || error instanceof InvalidParams ? error.message : "Internal Telegram plugin error.";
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

export function createServer(apiFactory = () => new TelegramBotApi(), now = Date.now,
  coordinator: PollCoordinator = processPollCoordinator) {
  return async (value: unknown): Promise<RpcResponse | null> => {
    const request = record(value);
    const id = request?.id;
    const validId = id === undefined || id === null || typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
    const jsonrpc = "2.0";
    if (!request || request.jsonrpc !== jsonrpc || typeof request.method !== "string" || !validId) {
      return { jsonrpc, id: null, error: { code: -32600, message: "Invalid JSON-RPC request." } };
    }
    if (id === undefined) return null;
    const params = record(request.params);
    const ok = (result: unknown): RpcResponse => ({ jsonrpc, id, result });
    const fail = (code: number, message: string, data?: RecordValue): RpcResponse => ({
      jsonrpc, id, error: { code, message, ...(data === undefined ? {} : { data }) },
    });
    try {
      if (request.params !== undefined && !params) throw new InvalidParams("params must be an object.");
      switch (request.method) {
        case "server/discover":
          return ok({ resultType: "complete", supportedVersions: [VERSION], capabilities, serverInfo });
        case "initialize":
          return ok({ protocolVersion: params?.protocolVersion === VERSION ? VERSION : LEGACY_VERSION, capabilities, serverInfo });
        case "ping":
          return ok({});
        case "events/list":
          return ok({ resultType: "complete", events: [EVENT_DESCRIPTOR] });
        case "events/poll": {
          if (typeof params?.name !== "string") throw new InvalidParams("events/poll requires params.name.");
          if (params.name !== EVENT_NAME) return fail(-32023, "Unknown Telegram event.", { kind: "event" });
          const api = apiFactory();
          return ok(await coordinator.enqueue(api.scope, () => pollEvents(api, params, now())));
        }
        case "tools/list":
          return ok({ tools: [SEND_TOOL] });
        case "tools/call":
          if (params?.name !== SEND_TOOL.name) throw new InvalidParams("Unknown Telegram tool.");
          try {
            const args = record(params.arguments);
            if (!args) throw new InvalidParams("send_message requires arguments.");
            const body = sendBody(args);
            const result = await apiFactory().sendMessage(body);
            return ok({ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });
          } catch (error) {
            return ok({ isError: true, content: [{ type: "text", text: errorText(error) }] });
          }
        default:
          return fail(-32601, "Method not found.");
      }
    } catch (error) {
      return fail(error instanceof InvalidParams ? -32602 : error instanceof BotApiError ? -32000 : -32603, errorText(error));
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
