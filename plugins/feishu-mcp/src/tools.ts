import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { InvalidParams, onlyKeys, record, stringArg, type RecordValue } from "./common";
import { uploadTypes, type Destination, type Outbound } from "./feishu";

const text = { type: "string", minLength: 1 };
const destination = { chatId: text, replyToMessageId: text, replyInThread: { type: "boolean" }, uuid: text };
const exactlyOneDestination = [{ required: ["chatId"], not: { anyOf: [{ required: ["replyInThread"] }, { required: ["replyToMessageId"] }] } },
  { required: ["replyToMessageId"], not: { required: ["chatId"] } }];

export const outboundTools = [
  {
    name: "send_text", description: "Send text to a chat or reply to an existing message. Provide exactly one destination.",
    inputSchema: { type: "object", properties: { ...destination, text }, required: ["text"], oneOf: exactlyOneDestination, additionalProperties: false },
  },
  {
    name: "send_post", description: "Send a localized Feishu post object to a chat or as a reply (for example, { en_us: { title, content } }).",
    inputSchema: { type: "object", properties: { ...destination, post: { type: "object", minProperties: 1 } }, required: ["post"], oneOf: exactlyOneDestination, additionalProperties: false },
  },
  {
    name: "send_file", description: "Send an existing fileKey or upload a local file from the host-configured attachment directory and send it.",
    inputSchema: {
      type: "object", properties: { ...destination, fileKey: text, filePath: text,
        fileName: text, fileType: { type: "string", enum: uploadTypes } }, additionalProperties: false,
      allOf: [{ oneOf: exactlyOneDestination }, { oneOf: [
        { required: ["fileKey"], not: { anyOf: [{ required: ["filePath"] }, { required: ["fileName"] }, { required: ["fileType"] }] } },
        { required: ["filePath"], not: { required: ["fileKey"] } },
      ] }],
    },
  },
];

export async function callOutbound(name: string, args: RecordValue, api: Outbound, root: string | undefined) {
  const keys = Object.keys(destination);
  const chatId = stringArg(args, "chatId");
  const replyToMessageId = stringArg(args, "replyToMessageId");
  if (replyToMessageId && !/^[A-Za-z0-9_-]+$/.test(replyToMessageId)) {
    throw new InvalidParams("Invalid replyToMessageId.");
  }
  if ((!chatId && !replyToMessageId) || (chatId && replyToMessageId)) {
    throw new InvalidParams("Provide exactly one of chatId and replyToMessageId.");
  }
  const uuid = stringArg(args, "uuid");
  const { replyInThread } = args;
  if (replyInThread !== undefined && (!replyToMessageId || typeof replyInThread !== "boolean")) {
    throw new InvalidParams("replyInThread must be a boolean and requires replyToMessageId.");
  }
  const dest: Destination = chatId ? { chatId, uuid } : { replyToMessageId: replyToMessageId!, replyInThread, uuid };
  switch (name) {
    case "send_text":
      onlyKeys(args, [...keys, "text"]);
      return api.send(dest, "text", JSON.stringify({ text: stringArg(args, "text", true) }));
    case "send_post": {
      onlyKeys(args, [...keys, "post"]);
      const post = record(args.post);
      if (!post || !Object.keys(post).length) throw new InvalidParams("post must be a non-empty Feishu post object.");
      return api.send(dest, "post", JSON.stringify(post));
    }
    case "send_file": {
      onlyKeys(args, [...keys, "fileKey", "filePath", "fileName", "fileType"]);
      const fileKey = stringArg(args, "fileKey");
      const filePath = stringArg(args, "filePath");
      if ((!fileKey && !filePath) || (fileKey && filePath)) throw new InvalidParams("Provide exactly one of fileKey and filePath.");
      const fileName = stringArg(args, "fileName");
      const fileType = stringArg(args, "fileType");
      if (fileKey && (fileName || fileType)) throw new InvalidParams("Upload options require filePath.");
      if (fileName && (fileName === "." || fileName === ".." || /[/\\\x00-\x1f\x7f]/.test(fileName))) {
        throw new InvalidParams("fileName must be a single file name.");
      }
      const type = uploadTypes.find((value) => value === fileType);
      if (fileType && !type) throw new InvalidParams("Invalid fileType.");
      const key = fileKey ?? await api.upload(await attachmentInputPath(root, filePath!), fileName, type);
      return api.send(dest, "file", JSON.stringify({ file_key: key }));
    }
    default:
      throw new InvalidParams("Unknown Feishu tool.");
  }
}

function isWithin(root: string, file: string): boolean {
  const rel = relative(root, file);
  return !!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function attachmentInputPath(root: string | undefined, input: string): Promise<string> {
  if (!root || !isAbsolute(root)) throw new InvalidParams("Local files require an absolute FEISHU_ATTACHMENT_DIR.");
  try {
    const base = await realpath(root);
    const requested = resolve(root, input);
    if (!isWithin(resolve(root), requested)) throw new Error();
    const file = await realpath(requested);
    if (!isWithin(base, file)) throw new Error();
    const details = await stat(file);
    if (!details.isFile() || details.size === 0 || details.size > 30 * 1024 * 1024) throw new Error();
    return file;
  } catch {
    throw new InvalidParams("File must be a non-empty regular file no larger than 30 MiB inside FEISHU_ATTACHMENT_DIR.");
  }
}
