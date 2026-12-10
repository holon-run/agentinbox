import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const REQUEST_TIMEOUT_MS = 10_000;
const POLL_CONFLICT_DELAYS_MS = [1_000, 2_000] as const;

export type RecordValue = Record<string, unknown>;

export function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

export class BotApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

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

  async #request(method: "getUpdates" | "sendMessage", body: RecordValue,
    signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS)): Promise<unknown> {
    let response: Response;
    try {
      response = await this.transport(`${this.#base}/bot${this.#token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal,
      });
    } catch {
      throw new BotApiError(`Telegram ${method} transport failed.`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new BotApiError(`Telegram ${method} failed (HTTP ${response.status}).`, response.status);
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
    const body = {
      ...(offset === undefined ? {} : { offset }),
      limit,
      timeout: 0,
      // An omitted value reuses the previous server-side selection, including a legacy poller's.
      allowed_updates: allowedUpdates,
    };
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let result: unknown;
    for (let attempt = 0; ; attempt++) {
      try {
        result = await this.#request("getUpdates", body, signal);
        break;
      } catch (error) {
        const delay = POLL_CONFLICT_DELAYS_MS[attempt];
        if (!(error instanceof BotApiError) || error.status !== 409 || delay === undefined) throw error;
        // A previous request may still be active upstream after a local abort. Keep the same
        // offset and deadline; an ongoing conflict (including a webhook) still surfaces as 409.
        await sleep(delay, undefined, { signal }).catch(() => { throw error; });
        if (signal.aborted) throw error;
      }
    }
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
