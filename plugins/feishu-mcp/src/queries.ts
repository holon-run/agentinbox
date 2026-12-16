import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { link, lstat, mkdtemp, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { FeishuError, InvalidParams, intArg, nonEmpty, onlyKeys, record, stringArg, type RecordValue } from "./common";
import { isApiId, type ExportFormat, type MessageApi } from "./feishu";

const text = { type: "string", minLength: 1 };
const windowSize = { type: "integer", minimum: 0, maximum: 50 };
const formats = ["original", "markdown", "xlsx", "csv", "base"] as const;
const page = { limit: { type: "integer", minimum: 1, maximum: 50, default: 20 }, pageToken: text };
const readOnly = { readOnlyHint: true, openWorldHint: true };
export const queryTools = [
  {
    name: "list_chats", description: "List one page of groups joined by the bot.", annotations: readOnly,
    inputSchema: { type: "object", properties: page, additionalProperties: false },
  },
  {
    name: "search_chats", description: "Filter one page of joined groups. Follow hasMore even on empty pages; disambiguate by chatId.",
    annotations: readOnly,
    inputSchema: { type: "object", properties: { query: text, ...page }, required: ["query"], additionalProperties: false },
  },
  {
    name: "get_chat", description: "Look up bot-visible details for a chat ID.", annotations: readOnly,
    inputSchema: { type: "object", properties: { chatId: text }, required: ["chatId"], additionalProperties: false },
  },
  {
    name: "list_recent_messages", description: "Read a chat history page newest first, optionally before a Unix time in seconds.",
    annotations: readOnly,
    inputSchema: { type: "object", properties: { chatId: text, before: { type: "string", pattern: "^[0-9]{1,10}$" }, ...page },
      required: ["chatId"], additionalProperties: false },
  },
  {
    name: "get_message_context", description: "Fetch a message, nearby chat history and bounded thread history.",
    inputSchema: { type: "object", properties: { messageId: text, windowBefore: windowSize, windowAfter: windowSize },
      required: ["messageId"], additionalProperties: false },
  },
  {
    name: "list_message_attachments", description: "List Feishu message resources and cloud document references. Links are not fetched.",
    inputSchema: { type: "object", properties: { messageId: text }, required: ["messageId"], additionalProperties: false },
  },
  {
    name: "save_attachment", description: "Save a listed attachment inside FEISHU_ATTACHMENT_DIR or export it to Markdown, XLSX, CSV or Base (bitable only).",
    inputSchema: { type: "object", properties: {
      messageId: text, attachmentId: text, outputPath: text, outputDir: text,
      format: { type: "string", enum: formats }, subId: text, overwrite: { type: "boolean" },
    }, required: ["messageId", "attachmentId"],
    oneOf: [{ required: ["outputPath"] }, { required: ["outputDir"] }], additionalProperties: false },
  },
];

function messageIdArg(args: RecordValue): string {
  const id = args.messageId;
  if (!isApiId(id)) throw new InvalidParams("Invalid messageId.");
  return id;
}

export async function callQuery(name: string, args: RecordValue, api: MessageApi, root: string | undefined) {
  switch (name) {
    case "list_chats":
    case "search_chats": {
      const search = name === "search_chats";
      onlyKeys(args, search ? ["query", "limit", "pageToken"] : ["limit", "pageToken"]);
      const query = search ? stringArg(args, "query", true)!.trim().toLowerCase() : undefined;
      // Filter the entire joined-chat page locally; never discard matches before advancing the token.
      const data = await api.listChats(pageArgs(args));
      const chats = rows(data).flatMap((row) => isApiId(row.chat_id) ? [chatInfo(row, row.chat_id)] : [])
        .filter((chat) => !query || [chat.chatId, chat.name, chat.description, chat.type]
          .some((field) => field?.toLowerCase().includes(query)));
      return { chats, ...pageResult(data) };
    }
    case "get_chat": {
      onlyKeys(args, ["chatId"]);
      const chatId = chatIdArg(args);
      return { chat: chatInfo(await api.getChat(chatId), chatId) };
    }
    case "list_recent_messages": {
      onlyKeys(args, ["chatId", "before", "limit", "pageToken"]);
      const chatId = chatIdArg(args);
      const before = stringArg(args, "before");
      if (before && !/^[0-9]{1,10}$/.test(before)) throw new InvalidParams("before must be a Unix time in seconds.");
      const data = await api.listMessages({ container_id_type: "chat", container_id: chatId,
        sort_type: "ByCreateTimeDesc", ...(before ? { end_time: before } : {}), ...pageArgs(args) });
      return { chatId, messages: rows(data), ...pageResult(data) };
    }
    case "get_message_context":
      onlyKeys(args, ["messageId", "windowBefore", "windowAfter"]);
      return context(api, messageIdArg(args), windowArg(args.windowBefore), windowArg(args.windowAfter));
    case "list_message_attachments": {
      onlyKeys(args, ["messageId"]);
      const id = messageIdArg(args);
      return { messageId: id, attachments: attachments(await api.getMessage(id), id), warnings: [] };
    }
    case "save_attachment":
      return saveAttachment(api, messageIdArg(args), args, root);
    default:
      throw new InvalidParams("Unknown Feishu tool.");
  }
}

function chatIdArg(args: RecordValue): string {
  if (!isApiId(args.chatId)) throw new InvalidParams("Invalid chatId.");
  return args.chatId;
}

function chatInfo(row: RecordValue, chatId: string) {
  return { chatId, name: nonEmpty(row.name), description: nonEmpty(row.description),
    type: nonEmpty(row.chat_type) ?? nonEmpty(row.chat_mode), status: nonEmpty(row.chat_status),
    userCount: nonEmpty(row.user_count), external: typeof row.external === "boolean" ? row.external : undefined };
}

function pageArgs(args: RecordValue) {
  const token = stringArg(args, "pageToken");
  return { page_size: intArg(args.limit, "limit", 20, 50), ...(token ? { page_token: token } : {}) };
}

function pageResult(data: RecordValue) {
  const pageToken = nonEmpty(data.page_token);
  if (data.has_more === true && !pageToken) throw new FeishuError("Feishu omitted the next page token.");
  return data.has_more !== false && pageToken ? { hasMore: true, pageToken } : { hasMore: false };
}

function windowArg(value: unknown): number {
  if (value === undefined) return 5;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > windowSize.maximum) {
    throw new InvalidParams(`Window sizes must be integers from 0 to ${windowSize.maximum}.`);
  }
  return value;
}

function rows(data: RecordValue): RecordValue[] {
  return Array.isArray(data.items) ? data.items.map(record).filter((row): row is RecordValue => !!row) : [];
}

function timestamp(row: RecordValue): number {
  const value = Number(row.create_time);
  return Number.isSafeInteger(value) && value > 0 ? value : NaN;
}

async function context(api: MessageApi, id: string, before: number, after: number) {
  const anchorMessage = await api.getMessage(id);
  const warnings: { code: string; message: string }[] = [];
  const timestampMs = timestamp(anchorMessage);
  const chatId = nonEmpty(anchorMessage.chat_id);
  let chatWindowMessages: RecordValue[] = [];
  let threadMessages: RecordValue[] = [];
  if (before || after) {
    if (!chatId || !Number.isFinite(timestampMs)) {
      warnings.push({ code: "chat_window_unavailable", message: "The anchor has no chat ID or creation time." });
    } else {
      const second = Math.floor(timestampMs / 1000);
      async function side(limit: number, earlier: boolean) {
        if (!limit) return [];
        try {
          // Feishu's time filters use whole seconds; filter the boundary again in milliseconds.
          const data = await api.listMessages({ container_id_type: "chat", container_id: chatId!,
            sort_type: earlier ? "ByCreateTimeDesc" : "ByCreateTimeAsc",
            ...(earlier ? { end_time: String(second + 1) } : { start_time: String(second) }),
            page_size: 50 });
          const matched = rows(data).filter((row) => row.message_id && row.message_id !== id &&
            (earlier ? timestamp(row) <= timestampMs : timestamp(row) > timestampMs));
          if (matched.length < limit && data.has_more === true) {
            warnings.push({ code: "chat_window_truncated", message: "The history page was exhausted at the anchor boundary." });
          }
          return matched.slice(0, limit);
        } catch {
          warnings.push({ code: "chat_window_unavailable", message: "Could not read one side of the chat window." });
          return [];
        }
      }
      const previous = await side(before, true);
      const following = await side(after, false);
      chatWindowMessages = [...previous.reverse(), ...following];
    }
  }
  const threadId = nonEmpty(anchorMessage.thread_id);
  if (threadId) {
    try {
      const data = await api.listMessages({ container_id_type: "thread", container_id: threadId,
        sort_type: "ByCreateTimeDesc", page_size: 50 });
      threadMessages = rows(data).reverse();
      if (data.has_more === true) warnings.push({ code: "thread_truncated", message: "Only the latest thread page was read." });
    } catch {
      warnings.push({ code: "thread_unavailable", message: "Could not read Feishu thread history." });
    }
  }
  return { anchorMessage, chatWindowMessages, threadMessages, warnings };
}

const linkKinds = new Map([
  ["doc", "doc"], ["docx", "docx"], ["wiki", "wiki"], ["sheets", "sheet"], ["sheet", "sheet"],
  ["base", "bitable"], ["bitable", "bitable"], ["file", "drive_file"],
] as const);
type LinkType = "doc" | "docx" | "wiki" | "sheet" | "bitable" | "drive_file";
type Attachment =
  | { kind: "image" | "file"; fileKey: string; name?: string; attachmentId: string; messageId: string }
  | { kind: LinkType; token: string; name?: string; url: string; attachmentId: string; messageId: string };

function attachments(message: RecordValue, id: string): Attachment[] {
  const all = new Map<string, Attachment>();
  const content = record(message.body)?.content;
  if (typeof content !== "string") return [];
  let parsed: unknown;
  try { parsed = JSON.parse(content); } catch { parsed = content; }
  function key(kind: string, ref: string): string {
    return `att_${createHash("sha256").update(JSON.stringify([id, kind, ref])).digest("hex").slice(0, 20)}`;
  }
  function addResource(kind: "image" | "file", ref: unknown, name?: string) {
    if (!isApiId(ref)) return;
    const attachmentId = key(kind, ref);
    if (!all.has(attachmentId)) all.set(attachmentId, { attachmentId, kind, fileKey: ref, name, messageId: id });
  }
  const queue = [parsed];
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i];
    if (typeof node === "string") {
      for (const match of node.matchAll(/https:\/\/[^\s"'<>]+/g)) {
        try {
          const url = new URL(match[0].replace(/[),.;，。]+$/, ""));
          if (url.username || url.password || !/(^|\.)(feishu\.cn|larksuite\.com)$/i.test(url.hostname)) continue;
          const [, section, token] = url.pathname.split("/");
          const kind = linkKinds.get(section as Parameters<typeof linkKinds.get>[0]);
          if (!kind || !isApiId(token)) continue;
          const attachmentId = key(kind, token);
          if (!all.has(attachmentId)) all.set(attachmentId, {
            attachmentId, kind, token, name: token, url: url.href, messageId: id,
          });
        } catch {
          // Invalid or non-Feishu URL.
        }
      }
    } else if (Array.isArray(node)) {
      for (const value of node) queue.push(value);
    } else {
      const fields = record(node);
      if (!fields) continue;
      addResource("image", fields.image_key);
      addResource("file", fields.file_key, nonEmpty(fields.file_name));
      for (const value of Object.values(fields)) queue.push(value);
    }
  }
  return [...all.values()];
}

async function saveAttachment(api: MessageApi, id: string, args: RecordValue, root: string | undefined) {
  onlyKeys(args, ["messageId", "attachmentId", "outputPath", "outputDir", "format", "subId", "overwrite"]);
  const attachmentId = stringArg(args, "attachmentId", true);
  const path = stringArg(args, "outputPath");
  const dir = stringArg(args, "outputDir");
  if ((!path && !dir) || (path && dir)) throw new InvalidParams("Provide exactly one of outputPath and outputDir.");
  const subId = stringArg(args, "subId");
  const overwrite = args.overwrite ?? false;
  if (typeof overwrite !== "boolean") throw new InvalidParams("overwrite must be boolean.");
  const requested = args.format;
  if (requested !== undefined && !formats.some((value) => value === requested)) throw new InvalidParams("Invalid format.");
  const attachment = attachments(await api.getMessage(id), id).find((item) => item.attachmentId === attachmentId);
  if (!attachment) throw new FeishuError("Attachment was not found on the requested message.");
  const kind = attachment.kind;
  const supported = kind === "bitable" ? ["xlsx", "csv", "base"] : kind === "sheet" ? ["xlsx", "csv"] :
    kind === "doc" || kind === "docx" || kind === "wiki" ? ["markdown"] : ["original"];
  const format = (requested ?? supported[0]) as "original" | ExportFormat;
  if (!supported.includes(format)) throw new InvalidParams("That format is not supported for this attachment.");
  if (format === "csv" ? !subId : !!subId) {
    throw new InvalidParams("CSV requires subId; other formats do not accept it.");
  }
  const target = await outputPath(root, path ?? join(dir!, defaultFileName(attachment, format)));
  await writeAttachment(target, overwrite, async () => {
    if ("fileKey" in attachment) return api.messageResource(id, attachment.fileKey, attachment.kind);
    if (attachment.kind === "drive_file") return api.driveFile(attachment.token);
    const resolved = attachment.kind === "wiki" ? await api.wikiDocument(attachment.token) :
      { type: attachment.kind, token: attachment.token };
    return api.exportDocument(resolved.type, resolved.token, format as ExportFormat, subId);
  });
  return { attachmentId, kind, messageId: id, path: target, format };
}

function defaultFileName(attachment: Attachment, format: "original" | ExportFormat): string {
  let name = (attachment.name ?? ("fileKey" in attachment ? attachment.fileKey : attachment.token))
    .replace(/[/\\:\x00-\x1f\x7f]/g, "_").replace(/^\.+/, "").trim().slice(0, 80);
  if (!name || name === "." || name === "..") name = attachment.attachmentId;
  if (format === "original") return name;
  return `${name}.${format === "markdown" ? "md" : format}`;
}

function within(root: string, path: string, allowRoot = false): boolean {
  const rel = relative(root, path);
  return (allowRoot || !!rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function outputPath(root: string | undefined, input: string): Promise<string> {
  if (!root || !isAbsolute(root)) throw new InvalidParams("Local files require an absolute FEISHU_ATTACHMENT_DIR.");
  try {
    const base = await realpath(root);
    const requested = resolve(root, input);
    if (!within(resolve(root), requested) || input.includes("\0")) throw new Error();
    const parent = await realpath(dirname(requested));
    if (!within(base, parent, true) || !(await stat(parent)).isDirectory()) throw new Error();
    return join(parent, basename(requested));
  } catch {
    throw new InvalidParams("Output must have an existing parent directory inside FEISHU_ATTACHMENT_DIR.");
  }
}

async function writeAttachment(target: string, overwrite: boolean, getStream: () => Promise<Readable>) {
  let staging: string | undefined;
  try {
    const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (existing && (!overwrite || !existing.isFile())) {
      throw new InvalidParams("Output exists; only regular files can be replaced with overwrite.");
    }
    staging = await mkdtemp(join(dirname(target), ".feishu-"));
    const temp = join(staging, "download");
    let bytes = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        callback(bytes > 100 * 1024 * 1024 ? new FeishuError("Feishu download exceeds 100 MiB.") : null, chunk);
      },
    });
    await pipeline(await getStream(), limit, createWriteStream(temp, { flags: "wx", mode: 0o600 }));
    // Atomically publish without following an output symlink or truncating a file in place.
    if (overwrite) await rename(temp, target);
    else await link(temp, target);
  } catch (error) {
    if (error instanceof FeishuError || error instanceof InvalidParams) throw error;
    throw new FeishuError("Feishu attachment could not be saved.");
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}
