import { open, realpath, rm, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { AttachmentError, InvalidParams } from "./errors";

/** Bot API: a bot may upload files up to 50 MiB and download files up to 20 MiB. */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

function isWithin(root: string, file: string): boolean {
  const rel = relative(root, file);
  return !!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function freeName(name: string, attempt: number): string {
  if (attempt === 0) return name;
  const extension = extname(name);
  return `${name.slice(0, name.length - extension.length)}-${attempt}${extension}`;
}

/** A single path component, no separators, no leading dot: it can only land in the directory itself. */
export function isSafeFileName(value: string): boolean {
  return value === basename(value) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(value);
}

/**
 * Confines every file transfer to one host-configured directory. Uploads must already be
 * regular files inside it; downloads always become new files directly inside it.
 */
export class AttachmentStore {
  readonly #root: string | undefined;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    const root = env.TELEGRAM_ATTACHMENT_DIR;
    this.#root = typeof root === "string" && isAbsolute(root) && root.length > 1 ? root : undefined;
  }

  async uploadPath(input: string): Promise<string> {
    if (this.#root === undefined) throw new InvalidParams("Local files require an absolute TELEGRAM_ATTACHMENT_DIR.");
    try {
      const base = await realpath(this.#root);
      const requested = resolve(this.#root, input);
      if (!isWithin(resolve(this.#root), requested)) throw new Error();
      const file = await realpath(requested);
      if (!isWithin(base, file)) throw new Error();
      const details = await stat(file);
      if (!details.isFile() || details.size === 0 || details.size > MAX_UPLOAD_BYTES) throw new Error();
      return file;
    } catch {
      throw new InvalidParams("File must be a non-empty regular file no larger than 50 MiB inside TELEGRAM_ATTACHMENT_DIR.");
    }
  }

  async checkDownloadDirectory(): Promise<void> {
    await this.#resolveDownloadDirectory();
  }

  async #resolveDownloadDirectory(): Promise<string> {
    if (this.#root === undefined) throw new InvalidParams("Local files require an absolute TELEGRAM_ATTACHMENT_DIR.");
    try {
      const base = await realpath(this.#root);
      if (!(await stat(base)).isDirectory()) throw new Error();
      return base;
    } catch {
      throw new InvalidParams("TELEGRAM_ATTACHMENT_DIR must be an existing directory.");
    }
  }

  async save(requestedName: string | undefined, suggestedPath: string, bytes: Uint8Array): Promise<string> {
    const base = await this.#resolveDownloadDirectory();
    let name: string;
    if (requestedName === undefined) {
      name = isSafeFileName(basename(suggestedPath)) ? basename(suggestedPath) : "telegram-file";
    } else {
      if (!isSafeFileName(requestedName)) throw new InvalidParams("Invalid fileName.");
      name = requestedName;
    }
    for (let attempt = 0; attempt < 100; attempt++) {
      const path = join(base, freeName(name, attempt));
      const handle = await open(path, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST") return undefined;
        throw new AttachmentError("Unable to save the downloaded Telegram file inside TELEGRAM_ATTACHMENT_DIR.");
      });
      if (handle === undefined) continue;
      try {
        await handle.writeFile(bytes);
      } catch {
        await handle.close().catch(() => undefined);
        await rm(path, { force: true }).catch(() => undefined);
        throw new AttachmentError("Unable to save the downloaded Telegram file inside TELEGRAM_ATTACHMENT_DIR.");
      }
      await handle.close().catch(() => {
        throw new AttachmentError("Unable to save the downloaded Telegram file inside TELEGRAM_ATTACHMENT_DIR.");
      });
      return path;
    }
    throw new AttachmentError("Unable to choose a free file name inside TELEGRAM_ATTACHMENT_DIR.");
  }
}
