#!/usr/bin/env node
import { createInterface } from "node:readline";
import { gitea, RequestFailure } from "./api";
import { follow, followTools, validRepo } from "./follow";
import { InvalidCursorError, poll } from "./events";

const serverInfo = { name: "agentinbox-gitea-mcp", version: "0.1.0" };
const modern = "2026-07-28";
const capabilities = { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } };
const properties = { repo: { type: "string" }, number: { type: "integer", minimum: 1 } };
const inputSchema = { type: "object", properties, additionalProperties: false, required: ["repo", "number"] };
const tools = [
  ...followTools,
  { name: "get_pull_request", description: "Read a Gitea pull request", inputSchema },
  { name: "add_comment", description: "Post one issue or PR comment (requires explicit write opt-in)",
    inputSchema: { ...inputSchema, properties: { ...properties, body: { type: "string" } }, required: ["repo", "number", "body"] } },
];
const events = [
  { name: "gitea.pr.activity", description: "PR changes, comments, reviews and terminal state" },
  { name: "gitea.pr.checks_settled", description: "Converged head commit statuses and PR terminal state" },
].map(event => ({ ...event, inputSchema, outputSchema: { type: "object" }, delivery: ["poll"] }));

type Obj = Record<string, unknown>;
function object(v: unknown): v is Obj {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function target(args: Obj, comment = false) {
  const { repo, number } = args;
  if (!validRepo(repo) || typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 ||
    Object.keys(args).length !== (comment ? 3 : 2)) throw new Error("Invalid PR");
  return { repo, number };
}
function success(data: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
}
async function call(name: string, args: Obj, api: () => ReturnType<typeof gitea>) {
  try {
    if (name.startsWith("follow_")) return success(follow(name, args));
    const { repo, number } = target(args, name === "add_comment");
    if (name === "get_pull_request") {
      const pr = await api().get(`/repos/${repo}/pulls/${number}`);
      if (!object(pr)) throw new Error();
      return success(pr);
    }
    if (typeof args.body !== "string" || !args.body.trim()) throw new Error();
    const reply = await api().comment(`/repos/${repo}/issues/${number}/comments`, args.body);
    if (!object(reply) || !Number.isSafeInteger(reply.id)) throw new RequestFailure("unknown");
    return success({ status: "sent", commentId: reply.id });
  } catch (error) {
    const text = error instanceof RequestFailure ? error.message :
      name.startsWith("follow_") ? "Expected pr OWNER/REPO#NUMBER" : "Invalid arguments or Gitea configuration";
    return { isError: true, content: [{ type: "text", text }] };
  }
}

export async function handle(frame: unknown, api = () => gitea(process.env)) {
  const id = object(frame) && (typeof frame.id === "string" || typeof frame.id === "number") ? frame.id : null;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
  if (!object(frame) || frame.jsonrpc !== "2.0" || typeof frame.method !== "string") return fail(-32600, "Invalid request");
  if (frame.id === undefined) return null;
  if (id === null || (frame.params !== undefined && !object(frame.params))) return fail(-32602, "Invalid parameters");
  const params = frame.params ?? {};
  const { name, arguments: args = {} } = params;
  switch (frame.method) {
    case "server/discover":
      return ok({ resultType: "complete", supportedVersions: [modern], capabilities,
        _meta: { "io.modelcontextprotocol/serverInfo": serverInfo } });
    case "initialize":
      return ok({ protocolVersion: params.protocolVersion === modern ? modern : "2025-11-25", capabilities, serverInfo });
    case "ping": return ok({});
    case "events/list": return ok({ resultType: "complete", events });
    case "tools/list": return ok({ resultType: "complete", tools });
    case "tools/call":
      if (typeof name !== "string" || !tools.some(t => t.name === name) || !object(args)) return fail(-32602, "Invalid tool");
      return ok(await call(name, args, api));
    case "events/poll": {
      if (typeof name !== "string" || !events.some(e => e.name === name)) return fail(-32023, "Unknown event");
      const { cursor = null, maxEvents = 100 } = params;
      if (!object(args) || (cursor !== null && typeof cursor !== "string") ||
        typeof maxEvents !== "number" || !Number.isSafeInteger(maxEvents) || maxEvents < 1) return fail(-32602, "Invalid poll");
      let pr;
      try { pr = target(args); } catch { return fail(-32602, "Invalid PR"); }
      try {
        return ok(await poll(name, pr, cursor, Math.min(maxEvents, 100), api()));
      } catch (error) {
        if (error instanceof InvalidCursorError) return fail(-32602, error.message);
        return fail(-32000, "Gitea poll failed; check configuration, access and history size");
      }
    }
    default: return fail(-32601, "Method not found");
  }
}

async function main() {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let response;
    try { response = await handle(JSON.parse(line)); }
    catch { response = { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }; }
    if (response) process.stdout.write(JSON.stringify(response) + "\n");
  }
}
if (require.main === module) void main();
