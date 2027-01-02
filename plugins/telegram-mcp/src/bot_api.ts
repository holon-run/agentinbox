import { openAsBlob } from "node:fs";
import { basename, extname } from "node:path";
import generatedCatalog from "./generated/bot-api-tools.json";
import { collectPaymentSecrets, resolvePaymentProviderToken } from "./payments";

const REQUEST_TIMEOUT_MS = 10_000;
const TRANSFER_TIMEOUT_MS = 120_000;
const DEFAULT_LONG_POLL_TIMEOUT_SECS = 25;
export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_RETRY_AFTER_MS = 600_000;

/** Reviewed methods callable through `callGenerated`; no other name can use that path. */
const GENERATED_METHODS: ReadonlySet<string> = new Set(generatedCatalog.tools.map((tool) => tool.method));

export type RecordValue = Record<string, unknown>;

export interface VerifiedBotIdentity {
  id: string;
  username?: string;
}

export function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

export class BotApiError extends Error {
  /** True when the request may have reached Telegram but no usable answer came back. */
  constructor(message: string, readonly status?: number, readonly deliveryUnknown = false) {
    super(message);
  }
}

export class BotApiAuthError extends BotApiError {
  constructor(message: string, status?: number) {
    super(message, status);
  }
}

export class BotApiTransportError extends BotApiError {
  constructor(message: string) {
    super(message, undefined, true);
  }
}

export class BotApiIdentityError extends BotApiError {
  constructor(message: string) {
    super(message);
  }
}

type BotMethod =
  | "getMe" | "getUpdates" | "sendMessage" | "editMessageText" | "deleteMessage"
  | "getChat" | "getChatMemberCount" | "setMessageReaction" | "sendDocument" | "sendPhoto" | "getFile"
  | "answerPreCheckoutQuery";

export class BotApiHttpError extends BotApiError {
  constructor(readonly method: BotMethod, status: number, readonly retryAfterMs?: number) {
    super(`Telegram ${method} failed (HTTP ${status}).`, status);
  }
}

/** Raised when a Telegram Bot API call is aborted by the caller's AbortSignal. */
export class BotApiAbortedError extends BotApiError {
  constructor(method: BotMethod) {
    super(`Telegram ${method} was aborted.`, undefined, true);
  }
}

/** Raised when getUpdates receives HTTP 409 conflict. */
export class GetUpdatesConflictError extends BotApiHttpError {
  constructor() {
    super("getUpdates", 409);
  }
}

function parseRetryAfterSeconds(seconds: number): number | undefined {
  if (!Number.isSafeInteger(seconds) || seconds < 0) return undefined;
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  return parseRetryAfterSeconds(Number(trimmed));
}

function composeSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return external ? AbortSignal.any([external, timeoutSignal]) : timeoutSignal;
}

function normalizeEnvironment(base: URL): string {
  const host = base.host.toLowerCase();
  const path = base.pathname.replace(/\/+$/, "");
  const schemePrefix = base.protocol === "http:" && base.port === "" ? "http:" : "";
  const environment = `${schemePrefix}${host}${path}`;
  if (!environment || Buffer.byteLength(environment, "utf8") > 128 || /[\s@?#\x00-\x1f\x7f]/.test(environment)) {
    throw new BotApiError("TELEGRAM_API_BASE is invalid.");
  }
  return environment;
}

export interface TelegramBotApiOptions {
  /** Timeout in milliseconds for each JSON Bot API request (default `10000`). */
  requestTimeoutMs?: number;
}

/** Standalone Bot API adapter, derived from src/sources/telegram.ts. Never expose upstream error text. */
export class TelegramBotApi {
  readonly botId: string;
  readonly environment: string;
  readonly env: NodeJS.ProcessEnv;
  readonly #base: string;
  readonly #token: string;
  readonly #secrets: Set<string>;
  readonly #requestTimeoutMs: number;

  constructor(
    env: NodeJS.ProcessEnv = process.env,
    private readonly transport: typeof fetch = fetch,
    options: TelegramBotApiOptions = {},
  ) {
    this.env = env;
    const token = env.TELEGRAM_BOT_TOKEN;
    const match = token?.match(/^([1-9]\d*):[A-Za-z0-9_-]+$/);
    if (!token || !match) {
      throw new BotApiAuthError("TELEGRAM_BOT_TOKEN is missing or invalid.");
    }
    this.botId = match[1];
    this.#token = token;
    this.#secrets = new Set([token, ...collectPaymentSecrets(env)]);
    const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs <= 0) {
      throw new BotApiError("Telegram request timeout is invalid.");
    }
    this.#requestTimeoutMs = requestTimeoutMs;
    try {
      const base = new URL(env.TELEGRAM_API_BASE ?? "https://api.telegram.org");
      if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
        throw new Error();
      }
      this.#base = base.href.replace(/\/+$/, "");
      this.environment = normalizeEnvironment(base);
    } catch {
      throw new BotApiError("TELEGRAM_API_BASE is invalid.");
    }
  }

  async #post(method: BotMethod, body: string | FormData, contentType: string | undefined,
    signal: AbortSignal, callerSignal?: AbortSignal): Promise<unknown> {
    let response: Response;
    try {
      response = await this.transport(`${this.#base}/bot${this.#token}/${method}`, {
        method: "POST",
        ...(contentType === undefined ? {} : { headers: { "content-type": contentType } }),
        body,
        redirect: "error",
        signal,
      });
    } catch {
      if (callerSignal?.aborted) {
        throw new BotApiAbortedError(method);
      }
      throw new BotApiTransportError(`Telegram ${method} transport failed.`);
    }
    if (!response.ok) {
      let retryAfterMs = response.status === 429 ? parseRetryAfterMs(response.headers.get("retry-after")) : undefined;
      if (response.status === 429 && retryAfterMs === undefined) {
        try {
          const parsed = record(await response.json());
          const params = record(parsed?.parameters);
          if (typeof params?.retry_after === "number") {
            retryAfterMs = parseRetryAfterSeconds(params.retry_after);
          }
        } catch {
          // Ignore malformed 429 bodies; never leak upstream text.
        }
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
      throw new BotApiHttpError(method, response.status, retryAfterMs);
    }
    let result: RecordValue | undefined;
    try {
      result = record(await response.json());
    } catch (error) {
      if (callerSignal?.aborted) {
        throw new BotApiAbortedError(method);
      }
      // The status line already arrived, so a write may have been applied. Only a JSON syntax error is a
      // parse failure; any other failure means the body itself could not be read.
      if (error instanceof SyntaxError) {
        throw new BotApiError(`Telegram ${method} returned invalid JSON.`, undefined, true);
      }
      throw new BotApiTransportError(`Telegram ${method} response body could not be read.`);
    }
    if (result?.ok !== true) {
      throw new BotApiError(`Telegram ${method} was rejected.`);
    }
    return result.result;
  }

  async #request(method: BotMethod, body: RecordValue,
    signal = AbortSignal.timeout(this.#requestTimeoutMs), callerSignal?: AbortSignal): Promise<unknown> {
    return this.#post(method, JSON.stringify(body), "application/json", signal, callerSignal);
  }

  /**
   * Resolves a third-party payment provider token from host env and tracks it in the redaction set.
   */
  resolvePaymentProviderToken(ref?: string): string {
    const secret = resolvePaymentProviderToken(this.env, ref);
    this.#secrets.add(secret);
    return secret;
  }

  /**
   * Calls one reviewed method of the generated catalog. The method name is checked here as well as in
   * the server, so no arbitrary method can reach the network, and a result that echoes any configured
   * secret (bot token or payment provider token) is dropped. The request is sent exactly once: a
   * timed-out write is never repeated automatically.
   */
  async callGenerated(method: string, body: RecordValue): Promise<RecordValue> {
    if (!GENERATED_METHODS.has(method)) {
      throw new BotApiError(`Telegram ${method} is not an available Bot API method.`);
    }
    const raw = await this.#request(method as BotMethod, body);
    if (raw === undefined || raw === null) {
      throw new BotApiError(`Telegram ${method} returned a success response without a result.`);
    }
    const result = record(raw) ?? { result: raw };
    const serialized = JSON.stringify(result);
    for (const secret of this.#secrets) {
      if (serialized.includes(secret)) {
        throw new BotApiError(`Telegram ${method} returned an unsafe result.`);
      }
    }
    return result;
  }

  /**
   * Sends `answerPreCheckoutQuery` once with an explicit caller-controlled AbortSignal
   * so automatic pre-checkout responses strictly cancel I/O when the remaining budget expires.
   */
  async answerPreCheckoutQuery(body: RecordValue, signal?: AbortSignal): Promise<void> {
    const requestSignal = signal ?? AbortSignal.timeout(this.#requestTimeoutMs);
    const raw = await this.#request("answerPreCheckoutQuery", body, requestSignal, signal);
    if (raw !== true) {
      throw new BotApiError("Telegram answerPreCheckoutQuery returned an unexpected result.", undefined, true);
    }
  }

  /** Side-effect-free upstream identity verification against Telegram Bot API `getMe`. */
  async getMe(signal?: AbortSignal): Promise<VerifiedBotIdentity> {
    let raw: unknown;
    try {
      raw = await this.#request("getMe", {}, composeSignal(REQUEST_TIMEOUT_MS, signal), signal);
    } catch (error) {
      if (error instanceof BotApiAbortedError || error instanceof BotApiHttpError || error instanceof BotApiTransportError) {
        throw error;
      }
      throw new BotApiIdentityError("Telegram getMe did not return a verified bot identity.");
    }
    const result = record(raw);
    const id = result?.id;
    if (!result || result.is_bot !== true || typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      throw new BotApiIdentityError("Telegram getMe returned an invalid bot identity.");
    }
    const username = typeof result.username === "string" && /^[A-Za-z0-9_]+$/.test(result.username)
      ? result.username.toLowerCase()
      : undefined;
    return {
      id: String(id),
      ...(username === undefined ? {} : { username }),
    };
  }

  async getUpdates(
    offset: number | undefined,
    limit: number,
    allowedUpdates: string[],
    options?: { timeoutSecs?: number; signal?: AbortSignal },
  ): Promise<unknown[]> {
    const timeoutSecs = options?.timeoutSecs ?? DEFAULT_LONG_POLL_TIMEOUT_SECS;
    const body = {
      ...(offset === undefined ? {} : { offset }),
      limit,
      timeout: timeoutSecs,
      // Always send allowed_updates explicitly so Telegram does not reuse a stale server-side selection.
      allowed_updates: allowedUpdates,
    };
    const httpTimeoutMs = Math.max(REQUEST_TIMEOUT_MS, (timeoutSecs + 10) * 1000);
    const signal = composeSignal(httpTimeoutMs, options?.signal);
    let result: unknown;
    try {
      result = await this.#request("getUpdates", body, signal, options?.signal);
    } catch (error) {
      if (error instanceof BotApiHttpError && error.method === "getUpdates" && error.status === 409) {
        throw new GetUpdatesConflictError();
      }
      throw error;
    }
    if (!Array.isArray(result)) {
      throw new BotApiError("Telegram getUpdates returned an invalid batch.");
    }
    return result;
  }

  async sendMessage(body: RecordValue): Promise<RecordValue> {
    const result = record(await this.#request("sendMessage", body));
    if (!result || !Number.isSafeInteger(result.message_id)) {
      throw new BotApiError("Telegram sendMessage returned an invalid message acknowledgement.");
    }
    return {
      chatId: record(result.chat)?.id ?? body.chat_id,
      messageId: result.message_id,
      ...(Number.isSafeInteger(result.message_thread_id) ? { messageThreadId: result.message_thread_id } : {}),
    };
  }

  async editMessageText(body: RecordValue): Promise<RecordValue> {
    const result = record(await this.#request("editMessageText", body));
    if (!result || !Number.isSafeInteger(result.message_id)) {
      throw new BotApiError("Telegram editMessageText returned an invalid message acknowledgement.");
    }
    return { chatId: record(result.chat)?.id ?? body.chat_id, messageId: result.message_id };
  }

  async deleteMessage(chatId: string | number, messageId: number): Promise<RecordValue> {
    if (await this.#request("deleteMessage", { chat_id: chatId, message_id: messageId }) !== true) {
      throw new BotApiError("Telegram deleteMessage was rejected.");
    }
    return { chatId, messageId, deleted: true };
  }

  async getChat(chatId: string | number): Promise<RecordValue> {
    const result = record(await this.#request("getChat", { chat_id: chatId }));
    const id = result?.id;
    if (!result || typeof id !== "number" || !Number.isSafeInteger(id)) throw new BotApiError("Telegram getChat returned an invalid chat.");
    const summary: RecordValue = { chatId: id };
    const copy = (from: string, to: string) => {
      if (result[from] !== undefined) summary[to] = result[from];
    };
    copy("type", "type");
    copy("title", "title");
    copy("username", "username");
    copy("first_name", "firstName");
    copy("last_name", "lastName");
    copy("description", "description");
    if (typeof result.is_forum === "boolean") summary.isForum = result.is_forum;
    try {
      // Use the resolved ID so the count refers to the same chat even if a username changes.
      const count = await this.#request("getChatMemberCount", { chat_id: id });
      if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) summary.memberCount = count;
    } catch (error) {
      // The count is optional; a Bot API failure must not discard the chat details.
      if (!(error instanceof BotApiError)) throw error;
    }
    return summary;
  }

  async setMessageReaction(body: RecordValue): Promise<RecordValue> {
    if (await this.#request("setMessageReaction", body) !== true) {
      throw new BotApiError("Telegram setMessageReaction was rejected.");
    }
    return { chatId: body.chat_id, messageId: body.message_id };
  }

  async sendDocument(filePath: string, body: RecordValue): Promise<RecordValue> {
    const form = new FormData();
    for (const [key, value] of Object.entries(body)) {
      if (value === undefined) continue;
      form.set(key, typeof value === "string" ? value : JSON.stringify(value));
    }
    let blob: Blob;
    try {
      blob = await openAsBlob(filePath);
    } catch {
      throw new BotApiError("Telegram sendDocument could not read the attachment.");
    }
    form.set("document", blob, basename(filePath));
    const result = record(await this.#post("sendDocument", form, undefined, AbortSignal.timeout(TRANSFER_TIMEOUT_MS)));
    if (!result || !Number.isSafeInteger(result.message_id)) {
      throw new BotApiError("Telegram sendDocument returned an invalid message acknowledgement.");
    }
    const document = record(result.document);
    return {
      chatId: record(result.chat)?.id ?? body.chat_id,
      messageId: result.message_id,
      ...(Number.isSafeInteger(result.message_thread_id) ? { messageThreadId: result.message_thread_id } : {}),
      ...(typeof document?.file_id === "string" ? { documentFileId: document.file_id } : {}),
    };
  }

  #containsSecret(text: string): boolean {
    for (const secret of this.#secrets) {
      if (text.includes(secret)) return true;
    }
    return false;
  }

  #parseSendPhotoResult(raw: unknown, chatId: unknown): RecordValue {
    const result = record(raw);
    if (!result || !Number.isSafeInteger(result.message_id)) {
      throw new BotApiError("Telegram sendPhoto returned an invalid message acknowledgement.", undefined, true);
    }
    if (this.#containsSecret(JSON.stringify(result))) {
      throw new BotApiError("Telegram sendPhoto returned an unsafe result.");
    }
    const chat = record(result.chat);
    const resolvedChatId = typeof chat?.id === "number" || typeof chat?.id === "string" ? chat.id : chatId;
    let photoFileId: string | undefined;
    if (Array.isArray(result.photo)) {
      for (let index = result.photo.length - 1; index >= 0; index -= 1) {
        const candidate = record(result.photo[index])?.file_id;
        if (typeof candidate === "string" && candidate.length > 0) {
          photoFileId = candidate;
          break;
        }
      }
    }
    return {
      ...result,
      chatId: resolvedChatId,
      messageId: result.message_id,
      ...(Number.isSafeInteger(result.message_thread_id) ? { messageThreadId: result.message_thread_id } : {}),
      ...(photoFileId === undefined ? {} : { photoFileId }),
    };
  }

  #rethrowUnknownDelivery(error: unknown): never {
    if (error instanceof BotApiError && error.deliveryUnknown) {
      throw new BotApiError(
        `${error.message.replace(/\.$/, "")}; delivery is unknown and the request was not retried.`,
        error.status,
        true,
      );
    }
    throw error;
  }

  async sendPhoto(body: RecordValue): Promise<RecordValue> {
    let raw: unknown;
    try {
      raw = await this.#request("sendPhoto", body);
    } catch (error) {
      this.#rethrowUnknownDelivery(error);
    }
    return this.#parseSendPhotoResult(raw, body.chat_id);
  }

  async sendPhotoFile(filePath: string, body: RecordValue): Promise<RecordValue> {
    const form = new FormData();
    for (const [key, value] of Object.entries(body)) {
      if (value === undefined) continue;
      form.set(key, typeof value === "string" ? value : JSON.stringify(value));
    }
    const contentType = photoContentType(filePath);
    let blob: Blob;
    try {
      blob = await openAsBlob(filePath, contentType === undefined ? undefined : { type: contentType });
    } catch {
      throw new BotApiError("Telegram sendPhoto could not read the attachment.");
    }
    form.set("photo", blob, basename(filePath));
    let raw: unknown;
    try {
      raw = await this.#post("sendPhoto", form, undefined, AbortSignal.timeout(TRANSFER_TIMEOUT_MS));
    } catch (error) {
      this.#rethrowUnknownDelivery(error);
    }
    return this.#parseSendPhotoResult(raw, body.chat_id);
  }

  async getFile(fileId: string): Promise<RecordValue> {
    const result = record(await this.#request("getFile", { file_id: fileId }));
    const filePath = result?.file_path;
    if (typeof filePath !== "string" || !safeRemotePath(filePath)) {
      throw new BotApiError("Telegram getFile returned an invalid file path.");
    }
    const details: RecordValue = { fileId, filePath };
    const uniqueId = result?.file_unique_id;
    const size = result?.file_size;
    if (typeof uniqueId === "string") details.fileUniqueId = uniqueId;
    if (Number.isSafeInteger(size)) details.fileSize = size;
    return details;
  }

  async downloadFile(filePath: string): Promise<Uint8Array> {
    if (!safeRemotePath(filePath)) throw new BotApiError("Telegram file path is invalid.");
    let response: Response;
    try {
      response = await this.transport(`${this.#base}/file/bot${this.#token}/${filePath}`, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
      });
    } catch {
      throw new BotApiTransportError("Telegram file download transport failed.");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new BotApiError(`Telegram file download failed (HTTP ${response.status}).`, response.status);
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new BotApiError("Telegram file download exceeded the 20 MiB limit.");
    }
    let bytes: ArrayBuffer;
    try {
      bytes = await response.arrayBuffer();
    } catch {
      throw new BotApiTransportError("Telegram file download failed.");
    }
    if (bytes.byteLength > MAX_DOWNLOAD_BYTES) throw new BotApiError("Telegram file download exceeded the 20 MiB limit.");
    return new Uint8Array(bytes);
  }
}

function photoContentType(filePath: string): string | undefined {
  switch (extname(filePath).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    default:
      return undefined;
  }
}

function safeRemotePath(filePath: string): boolean {
  // Telegram returns a server-relative path. Reject anything that could escape the file
  // endpoint when interpolated into its URL.
  return filePath.length > 0 && filePath.length <= 256 && !filePath.startsWith("/") && !filePath.includes("\\") &&
    filePath.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}
