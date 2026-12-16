import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, parse, relative, sep } from "node:path";
import { fields } from "./events";
import { PluginError } from "./provider";

const MiB = 1024 * 1024;
const pdfMagic = "%PDF-";
const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const attachmentSchema = {
  type: "array", minItems: 1, maxItems: 4, uniqueItems: true,
  description: "Absolute paths to files inside host-approved directories; never supply URLs or file contents.",
  items: { type: "string", minLength: 1, maxLength: 4096 },
};

export function attachmentGrant(value: unknown, grants: string[]) {
  if (value === undefined) return;
  const { directories, tools } = fields(value, ["directories", "tools"]);
  if (!Array.isArray(directories) || !directories.length || directories.length > 20 ||
      !Array.isArray(tools) || !tools.length || !tools.every(tool => grants.includes(tool)) ||
      !directories.every(path => typeof path === "string" && isAbsolute(path) && path !== parse(path).root)) throw new Error();
  const normalized = directories.map(path => path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path);
  return { directories: [...new Set(normalized)], tools };
}

export interface Attachment {
  filename: string; content: Buffer; contentType: string; contentTransferEncoding: "base64";
}

// Pin and bound the bytes before SMTP. Nodemailer never opens a caller-selected file.
async function snapshot(path: string, limit: number): Promise<Buffer> {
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
  const extension = extname(filename).toLowerCase();
  if (extension === ".json") {
    JSON.parse(textContent(content));
    return "application/json";
  }
  if (extension === ".txt") {
    textContent(content);
    return "text/plain";
  }
  if (extension === ".pdf" && content.subarray(0, 5).toString("latin1") === pdfMagic) return "application/pdf";
  if (extension === ".png" && content.subarray(0, 8).equals(pngMagic)) return "image/png";
  return "application/octet-stream";
}

async function inside(directory: string, path: string): Promise<boolean> {
  if (await realpath(directory) !== directory) return false;
  const target = await realpath(path);
  return target === path && target.startsWith(directory + sep) && !relative(directory, target).startsWith("..");
}

async function permitted(grant: ReturnType<typeof attachmentGrant>, path: string): Promise<boolean> {
  const directory = grant?.directories.find(item => path.startsWith(item + sep));
  return !!directory && await inside(directory, path);
}

export async function loadAttachments(grant: ReturnType<typeof attachmentGrant>, paths: unknown): Promise<Attachment[]> {
  try {
    if (!Array.isArray(paths) || !paths.length || paths.length > attachmentSchema.maxItems ||
        new Set(paths).size !== paths.length ||
        !paths.every(path => typeof path === "string" && isAbsolute(path) && path.length <= attachmentSchema.items.maxLength)) {
      throw new Error();
    }
    let remaining = 2 * MiB;
    const result: Attachment[] = [];
    for (const path of paths) {
      const filename = basename(path);
      if (!filename || filename === "." || filename === "..") throw new Error();
      if (!await permitted(grant, path)) throw new Error();
      const content = await snapshot(path, Math.min(MiB, remaining));
      const contentType = attachmentType(filename, content);
      result.push({ filename, content, contentType, contentTransferEncoding: "base64" });
      remaining -= content.length;
    }
    return result;
  } catch {
    throw new PluginError("Email attachments unavailable or not authorized.");
  }
}
