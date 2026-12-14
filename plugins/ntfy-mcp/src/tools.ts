import { Config, PUBLISH_TOOL } from "./config";
import { CallToolResult, JsonRpcError, PluginRpcError, ToolDescriptor } from "./contract";
import { NtfyApi, NtfyError, NtfyRateLimitError } from "./ntfy_api";
import { fields, intOption } from "./shared";

export { PUBLISH_TOOL };

const TAG_PATTERN = /^[-_A-Za-z0-9]{1,64}$/u;

export const publishDescriptor: ToolDescriptor = {
  name: PUBLISH_TOOL,
  description: "Publish one plain-text notification to a host-authorized ntfy topic.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["topic", "message"],
    properties: {
      topic: { type: "string", minLength: 1, maxLength: 64, description: "One of the host-authorized publish topics." },
      message: {
        type: "string",
        minLength: 1,
        maxLength: 65_536,
        description: "UTF-8 notification text. ntfy's server default message limit is 4096 bytes.",
      },
      title: { type: "string", minLength: 1, maxLength: 256 },
      priority: { type: "integer", minimum: 1, maximum: 5 },
      tags: { type: "array", maxItems: 20, items: { type: "string", maxLength: 64 } },
      cache: { type: "boolean", default: true, description: "Ask ntfy to cache the message for replay; false sends X-Cache: no semantics." },
    },
  },
};

export function listNtfyTools(policy: Config["publish"]): ToolDescriptor[] {
  return policy?.tools.includes(PUBLISH_TOOL) ? [publishDescriptor] : [];
}

export async function callNtfyTool(
  api: NtfyApi,
  config: Config,
  name: string,
  rawArguments: unknown,
): Promise<CallToolResult> {
  if (name !== PUBLISH_TOOL) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, `Unknown tool '${name}'.`);
  }
  const policy = config.publish;
  if (!policy || !policy.tools.includes(PUBLISH_TOOL)) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "Publishing is not enabled by the host (set NTFY_PUBLISH_POLICY).");
  }
  const args = fields(rawArguments, ["topic", "message", "title", "priority", "tags", "cache"]);
  const topic = args.topic;
  if (typeof topic !== "string" || !policy.topics.includes(topic)) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "topic must be one of the host-authorized publish topics.");
  }
  const message = publishMessage(args.message, policy.maxMessageBytes);
  const title = args.title === undefined ? undefined : publishTitle(args.title);
  const priority = args.priority === undefined ? undefined : intOption(args.priority, 3, 1, 5, "priority");
  const tags = args.tags === undefined ? undefined : tagList(args.tags);
  if (args.cache !== undefined && typeof args.cache !== "boolean") {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "cache must be a boolean.");
  }

  try {
    const sent = await api.publish(topic, { message, title, priority, tags, cache: args.cache as boolean | undefined });
    const structured = { topic, messageId: sent.id, time: new Date(sent.time * 1000).toISOString() };
    return { content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured };
  } catch (error) {
    if (error instanceof PluginRpcError) throw error;
    if (error instanceof NtfyRateLimitError) {
      return failure(`ntfy rate limited the publish; retry after ${Math.ceil(error.retryAfterMs / 1000)} seconds.`);
    }
    if (error instanceof NtfyError) return failure(error.message);
    throw error;
  }
}

function publishMessage(value: unknown, maxBytes: number): string {
  if (typeof value !== "string" || !value.length || value.length > 65_536 || value.includes("\u0000")) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "message must be non-empty UTF-8 text without NUL bytes.");
  }
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes > maxBytes) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, `message exceeds the host publish limit of ${maxBytes} bytes.`);
  }
  return value;
}

function publishTitle(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256 || /[\p{Cc}]/u.test(value)) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "title must be 1-256 characters without control characters.");
  }
  return value;
}

function tagList(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 20 ||
      value.some((tag) => typeof tag !== "string" || !TAG_PATTERN.test(tag))) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "tags must be 1-20 ntfy tag names ([A-Za-z0-9_-], max 64 each).");
  }
  return value as string[];
}

function failure(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}
