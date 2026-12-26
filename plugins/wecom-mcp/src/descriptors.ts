export const MESSAGES_EVENT = "wecom.aibot.messages";
export const SUBSCRIPTION_ID_META_KEY = "io.modelcontextprotocol/subscriptionId";
export const INBOX_HINTS_META_KEY = "io.holon.inbox";
export const CURSOR_VERSION = 1;
export const CURSOR_SCOPE_TAG = "wecom:push:v1";

export const DEFAULT_HEARTBEAT_MS = 30_000;
export const MIN_HEARTBEAT_MS = 1000;
export const MAX_HEARTBEAT_MS = 300_000;
export const MAX_CHAT_IDS = 128;
export const MAX_SEEN_IDS = 4096;
export const MAX_STREAMS = 64;
export const SUMMARY_MAX = 300;
export const MAX_TEXT_BYTES = 20480; // replyStream content limit enforced by WeCom.
export const STREAM_PARAM_KEYS = new Set(["name", "arguments", "cursor", "maxAgeMs", "heartbeatMs", "_meta"]);

export const liveBoundary = "Live-only push stream backed by the single official WeCom long connection " +
    "(wss) for this bot. No upstream historical replay; a cursor only detects gaps relative to the live " +
    "collection epoch. The same bot allows only one concurrent long connection, so run no other " +
    "client for this BotID while the stream is open.";
export const chatIdSchema = { type: "string", minLength: 1, maxLength: 256, description: "WeCom chat id (group chat) or `dm:<userid>` for direct chats." };
export const eventDescriptors = [
    {
        name: MESSAGES_EVENT,
        description: `Live WeCom AI-bot messages: group messages @-mentioning the bot and direct single chats, including bot events. ${liveBoundary}`,
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                chatIds: { type: "array", minItems: 1, maxItems: MAX_CHAT_IDS, uniqueItems: true, items: chatIdSchema, description: "Restrict delivery to these chat ids. Omit to receive all bot-visible traffic." },
            },
        },
        payloadSchema: {
            type: "object",
            required: ["eventId", "msgtype", "chatid", "chattype", "reply"],
            properties: {
                eventId: { type: "string" },
                msgtype: { type: "string" },
                chatid: { type: "string" },
                chattype: { type: "string", enum: ["single", "group"] },
                msgid: { type: "string" },
                sender: { type: "object" },
                text: { type: "string" },
                reply: { type: "object", required: ["reqId"], properties: { reqId: { type: "string" }, chatid: { type: "string" }, chattype: { type: "string" } } },
                content: { type: "string" },
            },
        },
        delivery: ["push"],
    },
];
export const textArg = { type: "string", minLength: 1, maxLength: MAX_TEXT_BYTES };
export const toolDescriptors = [
    {
        name: "reply_stream",
        description: "Reply to a WeCom bot message with streaming (Markdown-supported) text. Use the `reply` object from a wecom.aibot.messages event. Intermediate chunks set finish=false; the final chunk must set finish=true. Reuse one streamId across chunks of one reply.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["reqId", "content"],
            properties: {
                reqId: { type: "string", minLength: 1, maxLength: 256, description: "req_id from the event's reply object (routes the reply to the triggering message)." },
                streamId: { type: "string", minLength: 1, maxLength: 128, description: "Stable stream id for multi-chunk replies; generated when omitted." },
                content: textArg,
                finish: { type: "boolean", default: false, description: "Whether this chunk completes the stream reply." },
            },
        },
    },
    {
        name: "send_text",
        description: "Proactively send escaped text as Markdown to a WeCom chat (no triggering message required; group chats need the bot inside).",
        inputSchema: { type: "object", additionalProperties: false, required: ["chatid", "content"], properties: { chatid: { type: "string", minLength: 1, maxLength: 256 }, content: textArg } },
    },
    {
        name: "send_markdown",
        description: "Proactively send a Markdown message to a WeCom chat.",
        inputSchema: { type: "object", additionalProperties: false, required: ["chatid", "content"], properties: { chatid: { type: "string", minLength: 1, maxLength: 256 }, content: textArg } },
    },
    {
        name: "probe_office",
        description: "List enabled WeCom gateway tool names, without invoking business operations.",
        inputSchema: { type: "object", additionalProperties: false, properties: {} },
    },
    {
        name: "get_status",
        description: "Connector self-diagnostics: WeCom connection status, epoch, active streams, dedupe window, SDK settings. Read-only.",
        inputSchema: { type: "object", additionalProperties: false, properties: {} },
    },
];
