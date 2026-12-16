import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename, extname, isAbsolute } from "node:path";
import { PluginError } from "./provider";

const pdfMagic = "%PDF-";
const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const attachmentSchema = {
  type: "array", minItems: 1, uniqueItems: true,
  description: "Absolute paths to readable files; never supply URLs or file contents.",
  items: { type: "string", minLength: 1, maxLength: 4096 },
};

export interface Attachment {
  filename: string; content: Buffer; contentType: string; contentTransferEncoding: "base64";
}

// Read the complete file before SMTP. Nodemailer never opens a caller-selected file.
async function snapshot(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error();
    return await file.readFile();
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

export async function loadAttachments(paths: unknown): Promise<Attachment[]> {
  try {
    if (!Array.isArray(paths) || !paths.length || new Set(paths).size !== paths.length ||
        !paths.every(path => typeof path === "string" && isAbsolute(path) && path.length <= attachmentSchema.items.maxLength)) {
      throw new Error();
    }
    const result: Attachment[] = [];
    for (const path of paths) {
      const filename = basename(path);
      if (!filename || filename === "." || filename === "..") throw new Error();
      const content = await snapshot(path);
      const contentType = attachmentType(filename, content);
      result.push({ filename, content, contentType, contentTransferEncoding: "base64" });
    }
    return result;
  } catch {
    throw new PluginError("Email attachments unavailable.");
  }
}
