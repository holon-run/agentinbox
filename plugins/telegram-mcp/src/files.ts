import { chmod, mkdir, open, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { AttachmentError, InvalidParams } from "./errors";

/** Bot API: a bot may upload files up to 50 MiB (10 MiB for photos) and download files up to 20 MiB. */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_PHOTO_UPLOAD_BYTES = 10 * 1024 * 1024;

/**
 * Transfers are transient staging, so the plugin-owned default lives in the OS temp
 * directory instead of the user's home: nothing to discover, configure, or clean up.
 */
export const DEFAULT_ATTACHMENT_DIRNAME = "agentinbox-telegram-mcp";

/** The OS temp directory, resolved from the same variables Node's `tmpdir()` consults. */
function tempRoot(env: NodeJS.ProcessEnv): string {
  for (const name of ["TMPDIR", "TMP", "TEMP"]) {
    const value = env[name]?.trim();
    if (value && isAbsolute(value)) return value;
  }
  return tmpdir();
}

/** The plugin owns this directory and creates it on first use, so file tools need no configuration. */
export function defaultAttachmentDir(env: NodeJS.ProcessEnv = process.env): string {
  // On POSIX the temp root may be shared by every user, so the directory is per-uid.
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const name = uid === undefined ? DEFAULT_ATTACHMENT_DIRNAME : `${DEFAULT_ATTACHMENT_DIRNAME}-${uid}`;
  return join(tempRoot(env), name);
}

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
 * Confines every file transfer to one directory: the host's `TELEGRAM_ATTACHMENT_DIR` when
 * set, otherwise a plugin-managed default created on first use. Uploads must be regular files
 * inside it; downloads always become new files directly inside it.
 */
export class AttachmentStore {
  readonly #root: string;
  readonly #tempRoot: string;
  readonly #configured: string | undefined;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    const configured = env.TELEGRAM_ATTACHMENT_DIR?.trim();
    this.#configured = configured ? configured : undefined;
    this.#tempRoot = tempRoot(env);
    this.#root = this.#configured ?? defaultAttachmentDir(env);
  }

  async uploadPath(input: string, maxBytes = MAX_UPLOAD_BYTES): Promise<string> {
    const base = await this.#resolveDirectory();
    try {
      // Resolve first, then confine: the input may reach the directory through a symlinked
      // prefix (`/var` -> `/private/var` on macOS), while a file that really lives outside
      // the directory still resolves outside it and is refused.
      const file = await realpath(resolve(base, input));
      if (!isWithin(base, file)) throw new Error();
      const details = await stat(file);
      if (!details.isFile() || details.size === 0 || details.size > maxBytes) throw new Error();
      return file;
    } catch {
      const limitLabel = maxBytes % (1024 * 1024) === 0 ? `${maxBytes / (1024 * 1024)} MiB` : `${maxBytes} bytes`;
      throw new InvalidParams(`File must be a non-empty regular file no larger than ${limitLabel} inside the attachment directory.`);
    }
  }

  async checkDownloadDirectory(): Promise<void> {
    await this.#resolveDirectory();
  }

  async #resolveDirectory(): Promise<string> {
    if (this.#configured !== undefined && (!isAbsolute(this.#configured) || this.#configured.length <= 1)) {
      throw new InvalidParams("TELEGRAM_ATTACHMENT_DIR must be an absolute path.");
    }
    try {
      // A host-chosen directory must already exist: a typo fails closed. The plugin's own
      // default is created lazily, so file tools work without any configuration.
      const base = this.#configured === undefined ? await this.#prepareDefault() : await realpath(this.#root);
      if (!(await stat(base)).isDirectory()) throw new Error();
      return base;
    } catch {
      throw new InvalidParams(this.#configured === undefined
        ? "Unable to use the default attachment directory; set TELEGRAM_ATTACHMENT_DIR to an existing directory to choose another location."
        : "TELEGRAM_ATTACHMENT_DIR must be an existing directory.");
    }
  }

  /**
   * Creates the plugin-owned default lazily, then proves it is really ours: it must resolve
   * inside the temp root, belong to this user, and be mode 0700. A pre-created symlink or a
   * foreign directory in a shared `/tmp` is refused instead of followed.
   */
  async #prepareDefault(): Promise<string> {
    await mkdir(this.#root, { recursive: true, mode: 0o700 });
    const root = await realpath(this.#tempRoot);
    const base = await realpath(this.#root);
    if (!isWithin(root, base)) throw new Error();
    const details = await stat(base);
    if (!details.isDirectory()) throw new Error();
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (uid !== undefined && details.uid !== uid) throw new Error();
    await chmod(base, 0o700);
    return base;
  }

  async save(requestedName: string | undefined, suggestedPath: string, bytes: Uint8Array): Promise<string> {
    const base = await this.#resolveDirectory();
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
