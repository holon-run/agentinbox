import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { digest, fields, goodId, int, meta, type Mailbox } from "./events";
import { InvalidParams, PluginError, type Attachment } from "./provider";

const MiB = 1024 * 1024;
const messageId = { type: "string", minLength: 1, maxLength: 2048 };
const selector = messageId;
const readOnlyTool = { readOnlyHint: true, openWorldHint: true };
const read = {
  name: "read_message_body", description: "Read a bounded UTF-8 page of untrusted plain text or raw HTML.",
  annotations: readOnlyTool,
  inputSchema: { type: "object", additionalProperties: false, required: ["messageId"], properties: {
    messageId, cursor: { type: "string" }, format: { enum: ["text", "html"], default: "text" },
    maxBytes: { type: "integer", minimum: 4, maximum: MiB, default: 32768 },
  } },
};
const inspect = {
  name: "inspect_attachment", description: "Inspect attachment metadata and download eligibility; no content is fetched.",
  annotations: readOnlyTool,
  inputSchema: { type: "object", additionalProperties: false, required: ["messageId"], properties: {
    messageId, attachmentSelector: selector,
  } },
};
const download = {
  name: "download_attachment",
  description: "Write one selected attachment to the controlled directory and audit the result; verify the actual file type before parsing it.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: { type: "object", additionalProperties: false, required: ["messageId", "attachmentSelector"], properties: {
    messageId, attachmentSelector: selector,
  } },
};

interface Policy {
  directory: string;
  managedDirectory: boolean;
  tempRoot: string;
  maxAttachmentsPerMessage: number;
  maxBytesPerAttachment: number;
  maxBytesPerMessage: number;
  allow: string[];
  deny: string[];
}
const mime = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const mimePolicy = /^[a-z0-9!#$&^_.+-]+\/(?:[a-z0-9!#$&^_.+-]+|\*)$/i;
const DEFAULT_DIRECTORY_NAME = "agentinbox-email-mcp";

function hostTempRoot(env: NodeJS.ProcessEnv): string {
  for (const name of ["TMPDIR", "TMP", "TEMP"]) {
    const value = env[name]?.trim();
    if (value && isAbsolute(value)) return value;
  }
  return tmpdir();
}

/**
 * Transfers are transient staging, so the default lives in the temporary root the
 * host injects for this connector and is created lazily on the first download.
 */
export function defaultAttachmentDirectory(env: NodeJS.ProcessEnv): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const name = uid === undefined ? DEFAULT_DIRECTORY_NAME : `${DEFAULT_DIRECTORY_NAME}-${uid}`;
  return join(hostTempRoot(env), name);
}

export function attachmentPolicy(env: NodeJS.ProcessEnv): Policy {
  const directoryValue = env.EMAIL_ATTACHMENT_DIR;
  const configured = directoryValue === undefined || directoryValue === "" ? undefined : directoryValue;
  if (configured !== undefined) {
    if (!isAbsolute(configured) || normalize(configured).replace(/\/$/, "") !== configured) {
      throw new PluginError("EMAIL_ATTACHMENT_DIR must be an absolute normalized directory path.");
    }
  }
  const tempRoot = hostTempRoot(env);
  const directory = configured || defaultAttachmentDirectory(env);
  try {
    const raw = env.EMAIL_ATTACHMENT_POLICY;
    const config = raw === undefined || raw === "" ? {} : fields(JSON.parse(raw), [
      "maxAttachmentsPerMessage", "maxBytesPerAttachment", "maxBytesPerMessage", "allowContentTypes", "denyContentTypes",
    ]);
    function types(items: unknown): string[] {
      if (items === undefined) return [];
      if (!Array.isArray(items) || items.length > 100 || !items.every(s => typeof s === "string" && mimePolicy.test(s))) {
        throw new Error();
      }
      return items.map(s => s.toLowerCase());
    }
    return {
      directory,
      managedDirectory: !configured,
      tempRoot,
      maxAttachmentsPerMessage: int(config.maxAttachmentsPerMessage, 20, 1, 100),
      maxBytesPerAttachment: int(config.maxBytesPerAttachment, 25 * MiB, 1, 25 * MiB),
      maxBytesPerMessage: int(config.maxBytesPerMessage, 50 * MiB, 1, 100 * MiB),
      allow: types(config.allowContentTypes), deny: types(config.denyContentTypes),
    };
  } catch {
    throw new PluginError("EMAIL_ATTACHMENT_POLICY is invalid.");
  }
}

export function toolList() {
  return [read, inspect, download];
}

function sliceBody(text: string, key: string, cursor: unknown, limit: number) {
  const bytes = Buffer.from(text);
  if (bytes.length > 16 * MiB) throw new PluginError("Email body exceeds the source byte limit.");
  const revision = digest(bytes);
  let start = 0;
  if (cursor !== undefined) {
    if (typeof cursor !== "string" || cursor.length > 110) throw new InvalidParams("Invalid body cursor.");
    const [scope, hash, offset, extra] = cursor.split(".");
    start = Number(offset);
    if (scope !== key || hash !== revision || extra !== undefined || !Number.isSafeInteger(start) ||
        String(start) !== offset || start <= 0 || start >= bytes.length || (bytes[start] & 0xc0) === 0x80) {
      throw new InvalidParams("Body cursor is invalid or the message content changed.");
    }
  }
  let end = Math.min(start + limit, bytes.length);
  while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
  const hasMore = end < bytes.length;
  return { text: bytes.toString("utf8", start, end), bytes: end - start, hasMore, nextCursor: hasMore ? `${key}.${revision}.${end}` : null };
}

function policyStatus(items: Attachment[], item: Attachment, p: Policy): string {
  if (items.length > p.maxAttachmentsPerMessage) return "attachment_count_limit";
  if (items.some(a => !Number.isSafeInteger(a.size) || a.size < 0)) return "unknown_attachment_size";
  if (item.size > p.maxBytesPerAttachment) return "attachment_byte_limit";
  if (items.reduce((size, a) => size + a.size, 0) > p.maxBytesPerMessage) return "message_byte_limit";
  const type = item.contentType.toLowerCase();
  const matches = (entry: string) => entry === type || entry === `${type.split("/")[0]}/*`;
  if (!mime.test(type) || p.deny.some(matches) || (p.allow.length > 0 && !p.allow.some(matches))) return "content_type_blocked";
  return "allowed";
}

const nofollow = constants.O_NOFOLLOW;
async function safeDirectory(dir: string): Promise<void> {
  if (nofollow === undefined || !process.getuid) throw new PluginError("Controlled downloads require a POSIX private directory.");
  const st = await lstat(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0 || await realpath(dir) !== dir) {
    throw new PluginError("Attachment output directory must be private, owned by the plugin user and contain no symlinks.");
  }
}

async function prepareDirectory(p: Policy): Promise<string> {
  if (!p.managedDirectory) {
    await safeDirectory(p.directory);
    return p.directory;
  }
  if (nofollow === undefined || !process.getuid) {
    throw new PluginError("Controlled downloads require a POSIX private directory.");
  }
  try {
    await mkdir(p.directory, { recursive: true, mode: 0o700 });
  } catch {
    throw new PluginError("Unable to create the default attachment directory inside the host temporary directory.");
  }
  const details = await lstat(p.directory).catch(() => undefined);
  if (!details || !details.isDirectory() || details.uid !== process.getuid()) {
    throw new PluginError("Default attachment directory must be a directory owned by the plugin user.");
  }
  const root = await realpath(p.tempRoot);
  const base = await realpath(p.directory);
  if (dirname(base) !== root) {
    throw new PluginError("Default attachment directory must resolve directly inside the host temporary directory.");
  }
  await chmod(base, 0o700);
  await safeDirectory(base);
  return base;
}

async function store(box: Mailbox, id: string, item: Attachment, p: Policy) {
  const reference = randomUUID();
  const identity = { reference, message: digest(JSON.stringify([box.scope, id])), selector: digest(item.attachmentSelector) };
  let created = false;
  try {
    const directory = await prepareDirectory(p);
    const path = join(directory, `${reference}.bin`);
    const auditPath = join(directory, "attachment-audit.jsonl");
    const audit = await open(auditPath, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | nofollow | constants.O_NONBLOCK, 0o600);
    try {
      const st = await audit.stat();
      if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0) {
        throw new PluginError("Attachment audit file is not a private regular file.");
      }
      const append = async (result: string, bytes?: number) => {
        await audit.writeFile(`${JSON.stringify({ timestamp: new Date().toISOString(), ...identity, result, bytes })}\n`);
        await audit.sync();
      };
      await append("started");
      try {
        const cap = Math.min(item.size, p.maxBytesPerAttachment);
        const data = await box.provider.download(id, item, cap);
        if (data.length > cap) throw new PluginError("Email attachment exceeds the permitted byte count.");
        await prepareDirectory(p);
        const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | nofollow, 0o600);
        created = true;
        try {
          await file.writeFile(data);
          await file.sync();
        } finally {
          await file.close();
        }
        await append("stored", data.length);
        return { reference, path, bytes: data.length, filename: meta(item).filename };
      } catch (error) {
        if (created) await unlink(path);
        await append("failed");
        throw error;
      }
    } finally {
      await audit.close();
    }
  } catch (error) {
    if (error instanceof PluginError) throw error;
    throw new PluginError("Controlled email attachment download or audit failed.");
  }
}

export async function callTool(box: Mailbox, name: unknown, args: unknown, policy: Policy, clean = (s: string) => s) {
  const tool = toolList().find(tool => tool.name === name);
  if (!tool) throw new InvalidParams("Unknown or disabled email tool.");
  const a = fields(args, Object.keys(tool.inputSchema.properties));
  if (!goodId(a.messageId) || clean(a.messageId) !== a.messageId) throw new InvalidParams("A valid messageId is required.");
  if (name === read.name) {
    const format = a.format === undefined ? "text" : a.format;
    if (format !== "text" && format !== "html") throw new InvalidParams("Unsupported email body format.");
    const maxBytes = int(a.maxBytes, 32 * 1024, 4, MiB);
    const key = digest(JSON.stringify([box.scope, a.messageId, format]));
    const text = clean(await box.provider.body(a.messageId, format));
    return { messageId: a.messageId, format, ...sliceBody(text, key, a.cursor, maxBytes) };
  }
  if (a.attachmentSelector !== undefined && !goodId(a.attachmentSelector)) throw new InvalidParams("Invalid attachmentSelector.");
  if (name === download.name && a.attachmentSelector === undefined) throw new InvalidParams("attachmentSelector is required.");
  const items = (await box.provider.inspect(a.messageId)).attachments ?? [];
  const selection = a.attachmentSelector === undefined ? items : items.filter(item => item.attachmentSelector === a.attachmentSelector);
  if (a.attachmentSelector !== undefined && selection.length !== 1) throw new PluginError("Email attachment was not found or is ambiguous.");
  if (name === inspect.name) return {
    messageId: a.messageId,
    attachments: selection.filter(item => goodId(item.attachmentSelector)).slice(0, 100)
      .map(item => {
        const data = meta(item);
        return { ...data, filename: clean(data.filename), contentType: clean(data.contentType),
          attachmentSelector: clean(data.attachmentSelector), policyStatus: policyStatus(items, item, policy) };
      }),
  };
  if (policyStatus(items, selection[0], policy) !== "allowed") {
    throw new PluginError("Email attachment is blocked by download policy.");
  }
  const stored = await store(box, a.messageId, selection[0], policy);
  return { ...stored, filename: clean(stored.filename) };
}
