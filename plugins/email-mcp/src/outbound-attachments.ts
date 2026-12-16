import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, join, parse } from "node:path";
import { fields } from "./events";
import { PluginError, record } from "./provider";

const filenamePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.(txt|json|pdf|png)$/;
const MiB = 1024 * 1024;
const pdfMagic = "%PDF-";
const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const attachmentSchema = {
  type: "array", minItems: 1, maxItems: 4, uniqueItems: true,
  description: "Host-approved filenames only; never supply a path, URL or file contents.",
  items: { type: "string", pattern: filenamePattern.source },
};

export function attachmentGrant(value: unknown, grants: string[]) {
  if (value === undefined) return;
  const { directory, tools, files } = fields(value, ["directory", "tools", "files"]);
  const entries = Object.entries(record(files));
  if (!constants.O_NOFOLLOW || typeof directory !== "string" || !isAbsolute(directory) ||
      directory === parse(directory).root || !Array.isArray(tools) || !tools.length ||
      !tools.every(tool => grants.includes(tool)) || !entries.length || entries.length > 100) throw new Error();
  const hashes = new Map<string, string>();
  for (const [filename, hash] of entries) {
    if (!filenamePattern.test(filename) || typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw new Error();
    hashes.set(filename, hash);
  }
  return { directory, tools, hashes };
}

export interface Attachment {
  filename: string; content: Buffer; contentType: string; contentTransferEncoding: "base64";
}

// Pin and bound the bytes before SMTP. Nodemailer never opens a caller-selected file.
async function snapshot(path: string, limit: number, hash: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > limit) throw new Error();
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error();
      offset += bytesRead;
    }
    if (createHash("sha256").update(bytes).digest("hex") !== hash) throw new Error();
    return bytes;
  } finally {
    await file.close();
  }
}

// Text types keep the strict UTF-8 checks. Binary types must open with their
// declared file signature, so a renamed text file cannot pass as a PDF or PNG.
function textContent(content: Buffer): string {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(content);
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw new Error();
  return text;
}

function attachmentType(filename: string, content: Buffer): string {
  if (filename.endsWith(".json")) {
    JSON.parse(textContent(content));
    return "application/json";
  }
  if (filename.endsWith(".txt")) {
    textContent(content);
    return "text/plain";
  }
  if (filename.endsWith(".pdf") && content.subarray(0, 5).toString("latin1") === pdfMagic) return "application/pdf";
  if (filename.endsWith(".png") && content.subarray(0, 8).equals(pngMagic)) return "image/png";
  throw new Error();
}

export async function loadAttachments(grant: ReturnType<typeof attachmentGrant>, names: unknown): Promise<Attachment[]> {
  try {
    if (!grant || !Array.isArray(names) || !names.length || names.length > attachmentSchema.maxItems ||
        new Set(names).size !== names.length || !names.every(name => grant.hashes.has(name)) ||
        await realpath(grant.directory) !== grant.directory) throw new Error();
    let remaining = 2 * MiB;
    const result: Attachment[] = [];
    for (const filename of names) {
      const content = await snapshot(join(grant.directory, filename), Math.min(MiB, remaining), grant.hashes.get(filename)!);
      const contentType = attachmentType(filename, content);
      result.push({ filename, content, contentType, contentTransferEncoding: "base64" });
      remaining -= content.length;
    }
    return result;
  } catch {
    throw new PluginError("Email attachments unavailable or not authorized.");
  }
}
