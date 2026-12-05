import { createHash } from "node:crypto";

export type RecordValue = Record<string, unknown>;

export function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

export class BotApiError extends Error {}

/** Standalone Bot API adapter, derived from src/sources/telegram.ts. Never expose upstream error text. */
export class TelegramBotApi {
  readonly botId: string;
  readonly scope: string;
  readonly #base: string;
  readonly #token: string;

  constructor(env: NodeJS.ProcessEnv = process.env, private readonly transport: typeof fetch = fetch) {
    const token = env.TELEGRAM_BOT_TOKEN;
    const match = token?.match(/^([1-9]\d*):[A-Za-z0-9_-]+$/);
    if (!token || !match) {
      throw new BotApiError("TELEGRAM_BOT_TOKEN is missing or invalid.");
    }
    this.botId = match[1];
    this.#token = token;
    try {
      const base = new URL(env.TELEGRAM_API_BASE ?? "https://api.telegram.org");
      if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
        throw new Error();
      }
      this.#base = base.href.replace(/\/+$/, "");
    } catch {
      throw new BotApiError("TELEGRAM_API_BASE is invalid.");
    }
    this.scope = createHash("sha256").update(JSON.stringify([this.#base, this.botId])).digest("base64url");
  }

  async #request(method: "getUpdates" | "sendMessage", body: RecordValue): Promise<unknown> {
    let response: Response;
    try {
      response = await this.transport(`${this.#base}/bot${this.#token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new BotApiError(`Telegram ${method} transport failed.`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new BotApiError(`Telegram ${method} failed (HTTP ${response.status}).`);
    }
    let result: RecordValue | undefined;
    try {
      result = record(await response.json());
    } catch {
      throw new BotApiError(`Telegram ${method} returned invalid JSON.`);
    }
    if (result?.ok !== true) {
      throw new BotApiError(`Telegram ${method} was rejected.`);
    }
    return result.result;
  }

  async getUpdates(offset: number | undefined, limit: number, allowedUpdates: string[]): Promise<RecordValue[]> {
    const result = await this.#request("getUpdates", {
      ...(offset === undefined ? {} : { offset }),
      limit,
      timeout: 0,
      // An omitted value reuses the previous server-side selection, including a legacy poller's.
      allowed_updates: allowedUpdates,
    });
    if (!Array.isArray(result) || !result.every((item) => record(item))) {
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
}
