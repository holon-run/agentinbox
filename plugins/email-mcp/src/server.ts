#!/usr/bin/env node
import { createInterface } from "node:readline";
import { configuredMailbox } from "./config";
import { descriptor, NAME, pollEvents, type Mailbox } from "./events";
import { PageStore } from "./poll_share";
import { InvalidParams, PluginError, record } from "./provider";
import { outboundMigrationWarnings, outboundPolicy, outboundTools, send, submit } from "./outbound";
import { attachmentPolicy, callTool, toolList } from "./tools";

const VERSION = "2026-07-28";
const LEGACY_VERSION = "2025-11-25";
const capabilities = { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } };
const serverInfo = { name: "agentinbox-email-mcp", version: "0.3.0" };
// Modern discovery carries server identity in `_meta`; `initialize` keeps the top-level field.
const serverInfoMeta = { "io.modelcontextprotocol/serverInfo": serverInfo };
const jsonrpc = "2.0";
type Response = {
  jsonrpc: "2.0"; id: string | number | null;
  result?: unknown; error?: { code: number; message: string; data?: { kind: string } };
};
const rawError = (error: unknown) => error instanceof PluginError ? error.message : "Internal email plugin error.";

const defaultLog = (message: string) => { process.stderr.write(`agentinbox-email-mcp: ${message}\n`); };

export function createServer(
  env = process.env,
  mailboxFactory: () => Mailbox = () => configuredMailbox(env),
  now = Date.now,
  deliver = submit,
  log: (message: string) => void = defaultLog,
) {
  let busy = false;
  let reading = 0;
  let mailbox: Mailbox | undefined;
  const logged = new Set<string>();
  const logOnce = (message: string) => {
    const safe = clean(message);
    if (logged.has(safe)) return;
    logged.add(safe);
    log(safe);
  };
  // One account has one provider instance and one page store; a failed
  // configuration is retried on the next request.
  function account(): Mailbox {
    if (!mailbox) {
      const box = mailboxFactory();
      box.pages ??= new PageStore(now);
      mailbox = box;
    }
    return mailbox;
  }
  // Polls read concurrently and share equivalent upstream requests; tools
  // still use one operation at a time (especially for attachment downloads).
  async function shared<T>(work: () => Promise<T>): Promise<T> {
    if (busy) throw new PluginError("An email operation is already in progress; retry later.");
    reading++;
    try { return await work(); } finally { reading--; }
  }
  async function exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (busy || reading) throw new PluginError("An email operation is already in progress; retry later.");
    busy = true;
    try { return await work(); } finally { busy = false; }
  }
  const secrets = [env.EMAIL_ACCESS_TOKEN, env.EMAIL_PASSWORD, env.EMAIL_SMTP_PASSWORD].filter((s): s is string => !!s);
  const clean = (s: string) => secrets.reduce((value, secret) => value.replaceAll(secret, "[redacted]"), s);

  return async (value: unknown): Promise<Response | null> => {
    const badRequest: Response = { jsonrpc, id: null, error: { code: -32600, message: "Invalid JSON-RPC request." } };
    let request;
    try { request = record(value); } catch { return badRequest; }
    const id = request.id;
    if (request.jsonrpc !== jsonrpc || typeof request.method !== "string" ||
        (id !== undefined && id !== null && typeof id !== "string" && !(typeof id === "number" && Number.isFinite(id)))) return badRequest;
    if (id === undefined) return null;
    const ok = (result: unknown): Response => ({ jsonrpc, id, result });
    const fail = (code: number, message: string, kind?: string): Response => ({
      jsonrpc, id, error: { code, message: clean(message), ...(kind ? { data: { kind } } : {}) },
    });
    let params;
    try { params = request.params === undefined ? {} : record(request.params); } catch {
      return fail(-32602, "params must be an object.");
    }
    try {
      switch (request.method) {
        case "server/discover":
          return ok({ resultType: "complete", supportedVersions: [VERSION], capabilities, _meta: serverInfoMeta });
        case "initialize":
          return ok({ protocolVersion: params.protocolVersion === VERSION ? VERSION : LEGACY_VERSION, capabilities, serverInfo });
        case "ping":
          return ok({});
        case "events/list":
          return ok({ resultType: "complete", events: [descriptor] });
        case "events/poll": {
          if (typeof params.name !== "string") throw new InvalidParams("An event name is required.");
          if (params.name !== NAME) return fail(-32023, "Unknown email event.", "event");
          const result = await shared(() => pollEvents(account(), params, now()));
          const decoded = typeof result.cursor === "string" ? Buffer.from(result.cursor, "base64url").toString("utf8") : "";
          if (secrets.some(s => s.length >= 8 && decoded.includes(s))) {
            throw new PluginError("Email provider returned an unsafe cursor.");
          }
          // Events may contain user-originated text; redact any exact credential occurrences.
          const events = JSON.parse(JSON.stringify(result.events, (_key, v) => typeof v === "string" ? clean(v) : v));
          return ok({ ...result, events });
        }
        case "tools/list": {
          for (const warning of outboundMigrationWarnings(env)) logOnce(warning);
          // Invalid outbound settings hide writes only. Direct calls report the bad field.
          let policy;
          try { policy = outboundPolicy(env); } catch (error) {
            if (!(error instanceof PluginError)) throw error;
            if (/EMAIL_OUTBOUND_ENABLED|EMAIL_JMAP_SUBMIT/.test(error.message)) logOnce(error.message);
          }
          // Explicit attachment settings fail closed here as well as on tool calls.
          attachmentPolicy(env);
          return ok({ tools: [...toolList(), ...outboundTools(policy)] });
        }
        case "tools/call":
          try {
            const name = params.name;
            if (name === "send_text" || name === "reply_text") {
              for (const warning of outboundMigrationWarnings(env)) logOnce(warning);
            }
            const result = await exclusive(async () => name === "send_text" || name === "reply_text"
              ? send(outboundPolicy(env), name, params.arguments, account, deliver)
              : callTool(account(), name, params.arguments, attachmentPolicy(env), clean));
            const text = JSON.stringify(result);
            return ok({ content: [{ type: "text", text }], structuredContent: result });
          } catch (error) {
            return ok({ isError: true, content: [{ type: "text", text: clean(rawError(error)) }] });
          }
        default:
          return fail(-32601, "Method not found.");
      }
    } catch (error) {
      return fail(error instanceof InvalidParams ? -32602 : error instanceof PluginError ? -32000 : -32603, rawError(error));
    }
  };
}

export async function runStdio(
  input: NodeJS.ReadableStream, output: NodeJS.WritableStream,
  handle: (value: unknown) => Promise<Response | null> = createServer(),
) {
  const rl = createInterface({ input, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();
  function write(response: Response | null) {
    if (response !== null) output.write(`${JSON.stringify(response)}\n`);
  }
  rl.on("line", (line: string) => {
    if (!line.trim()) return;
    let value;
    try { value = JSON.parse(line); } catch {
      write({ jsonrpc, id: null, error: { code: -32700, message: "Invalid JSON." } });
      return;
    }
    const task = handle(value).then(write).finally(() => pending.delete(task));
    pending.add(task);
  });
  await new Promise<void>(resolve => rl.once("close", resolve));
  await Promise.all(pending);
}

if (require.main === module) {
  void runStdio(process.stdin, process.stdout).catch(() => {
    process.stderr.write("agentinbox-email-mcp: stdio transport failed.\n");
    process.exitCode = 1;
  });
}
