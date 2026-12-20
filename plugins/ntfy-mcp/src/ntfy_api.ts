/**
 * Minimal ntfy HTTP client used by the plugin.
 *
 * Only the documented poll mode (`/topic/json?poll=1&since=...`) and the JSON
 * publish endpoint are used. Error bodies are never surfaced or logged: they
 * can echo publisher data and are not needed for diagnosis.
 *
 * Equivalent poll queries are coalesced and briefly cached per service URL and
 * credential boundary; see ntfy_requests.ts.
 */

import { NtfyRequests, ntfyRequests, pollKey } from "./ntfy_requests";

const REPLAY_BYTE_LIMIT = 12 * 1024 * 1024;
const PUBLISH_BYTE_LIMIT = 64 * 1024;
const MAX_LINES = 20_000;
const USER_AGENT = "agentinbox-ntfy-mcp/0.2.0";

export interface NtfyAttachment {
  name: string;
  type?: string;
  size?: number;
  expires?: number;
}

export interface NtfyMessage {
  id: string;
  time: number;
  event: string;
  topic: string;
  title?: string;
  message?: string;
  priority?: number;
  tags?: string[];
  click?: string;
  icon?: string;
  attachment?: NtfyAttachment;
  content_type?: string;
  encoding?: string;
  sequence_id?: string;
}

export interface PollReplay {
  messages: NtfyMessage[];
  truncated: boolean;
}

export interface PublishBody {
  message: string;
  title?: string;
  priority?: number;
  tags?: string[];
  cache?: boolean;
}

export class NtfyError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

export class NtfyRateLimitError extends NtfyError {
  constructor(readonly retryAfterMs: number) {
    super("ntfy rate limited the request.", 429);
  }
}

interface ApiOptions {
  base: URL;
  token?: string;
  fetchImpl?: typeof fetch;
}

interface RawResponse {
  bytes: Buffer;
  headers: Headers;
}

export class NtfyApi {
  private readonly base: URL;
  private readonly token?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly requests: NtfyRequests;

  constructor(options: ApiOptions) {
    this.base = new URL(options.base.toString());
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.requests = ntfyRequests(this.fetchImpl);
  }

  private endpoint(topic: string, suffix: string): URL {
    const url = new URL(this.base.toString());
    const prefix = this.base.pathname.replace(/\/+$/u, "");
    url.pathname = `${prefix}/${topic}${suffix}`;
    return url;
  }

  private headers(accept: string): Record<string, string> {
    const headers: Record<string, string> = { accept, "user-agent": USER_AGENT };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    return headers;
  }

  /**
   * Shared history read: identical (service, credential, topic, since) queries
   * within the process are fetched once and the verified replay is reused for
   * READ_TTL_MS. Each caller gets its own copy.
   */
  async poll(topic: string, since: string, now: () => number = Date.now, signal?: AbortSignal): Promise<PollReplay> {
    const url = this.endpoint(topic, "/json");
    url.searchParams.set("poll", "1");
    url.searchParams.set("since", since);
    return this.requests.read(
      pollKey(this.base, this.token, topic, since),
      now,
      async () => {
        const response = await this.request(url, { method: "GET", headers: this.headers("application/x-ndjson") }, REPLAY_BYTE_LIMIT);
        return {
          replay: {
            messages: parseReplay(response.bytes),
            truncated: response.headers.get("x-messages-truncated") === "1",
          },
          bytes: response.bytes.byteLength,
        };
      },
      signal,
    );
  }

  async publish(topic: string, body: PublishBody): Promise<{ id: string; time: number }> {
    const url = new URL(this.base.toString());
    url.pathname = this.base.pathname || "/";
    const payload = {
      topic,
      message: body.message,
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.priority !== undefined ? { priority: body.priority } : {}),
      ...(body.tags !== undefined ? { tags: body.tags } : {}),
      ...(body.cache === false ? { cache: "no" } : {}),
    };
    const response = await this.request(
      url,
      {
        method: "POST",
        headers: { ...this.headers("application/json"), "content-type": "application/json" },
        body: JSON.stringify(payload),
      },
      PUBLISH_BYTE_LIMIT,
    );
    const text = response.bytes.toString("utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new NtfyError("ntfy returned an invalid publish response.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new NtfyError("ntfy returned an invalid publish response.");
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.id !== "string" || !record.id || record.id.length > 128 ||
        typeof record.time !== "number" || !Number.isSafeInteger(record.time) || record.time <= 0) {
      throw new NtfyError("ntfy returned an invalid publish response.");
    }
    return { id: record.id, time: record.time };
  }

  private async request(url: URL, init: RequestInit, maxBytes: number): Promise<RawResponse> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(30_000) });
    } catch {
      throw new NtfyError("ntfy request failed (network or TLS error).");
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) {
        throw new NtfyRateLimitError(retryAfterMs(response.headers.get("retry-after")));
      }
      if (response.status === 401 || response.status === 403) {
        throw new NtfyError(
          `ntfy rejected the request (HTTP ${response.status}); check NTFY_ACCESS_TOKEN and topic permissions.`,
          response.status,
        );
      }
      if (response.status === 413) {
        throw new NtfyError("ntfy rejected the message because it exceeds the server message size limit.", 413);
      }
      throw new NtfyError(`ntfy returned HTTP ${response.status}.`, response.status);
    }
    if (Number(response.headers.get("content-length")) > maxBytes) {
      await response.body?.cancel();
      throw new NtfyError("ntfy response exceeds the byte limit.");
    }
    if (!response.body) return { bytes: Buffer.alloc(0), headers: response.headers };
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > maxBytes) throw new NtfyError("ntfy response exceeds the byte limit.");
      chunks.push(Buffer.from(chunk));
    }
    return { bytes: Buffer.concat(chunks, total), headers: response.headers };
  }
}

function retryAfterMs(raw: string | null): number {
  const seconds = raw === null ? NaN : Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(Math.max(Math.round(seconds * 1000), 1_000), 3_600_000);
  }
  return 60_000;
}

function parseReplay(bytes: Buffer): NtfyMessage[] {
  const lines = bytes.toString("utf8").split("\n");
  if (lines.length > MAX_LINES) throw new NtfyError("ntfy replay exceeded the line limit.");
  const messages: NtfyMessage[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      throw new NtfyError("ntfy returned an invalid JSON stream.");
    }
    messages.push(messageOf(value));
  }
  return messages;
}

function messageOf(value: unknown): NtfyMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidMessage();
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || !record.id || record.id.length > 128 ||
      typeof record.time !== "number" || !Number.isSafeInteger(record.time) || record.time < 0 ||
      typeof record.event !== "string" || record.event.length > 64 ||
      typeof record.topic !== "string" || record.topic.length > 64) {
    throw invalidMessage();
  }
  const bounded = (key: string, max: number): string | undefined => {
    const item = record[key];
    if (item === undefined) return undefined;
    if (typeof item !== "string" || item.length > max) throw invalidMessage();
    return item;
  };
  const priority = record.priority;
  if (priority !== undefined && (typeof priority !== "number" || !Number.isInteger(priority) || priority < 0 || priority > 5)) {
    throw invalidMessage();
  }
  let tags: string[] | undefined;
  if (record.tags !== undefined) {
    if (!Array.isArray(record.tags) || record.tags.length > 100 ||
        record.tags.some((tag) => typeof tag !== "string" || !tag || tag.length > 128)) {
      throw invalidMessage();
    }
    tags = record.tags as string[];
  }
  let attachment: NtfyAttachment | undefined;
  if (record.attachment !== undefined) {
    if (!record.attachment || typeof record.attachment !== "object" || Array.isArray(record.attachment)) throw invalidMessage();
    const item = record.attachment as Record<string, unknown>;
    if (typeof item.name !== "string" || item.name.length > 256 ||
        (item.type !== undefined && (typeof item.type !== "string" || item.type.length > 128)) ||
        (item.size !== undefined && (typeof item.size !== "number" || !Number.isSafeInteger(item.size) || item.size < 0)) ||
        (item.expires !== undefined && (typeof item.expires !== "number" || !Number.isSafeInteger(item.expires)))) {
      throw invalidMessage();
    }
    attachment = {
      name: item.name,
      ...(item.type !== undefined ? { type: item.type as string } : {}),
      ...(item.size !== undefined ? { size: item.size as number } : {}),
      ...(item.expires !== undefined ? { expires: item.expires as number } : {}),
    };
  }
  return {
    id: record.id,
    time: record.time,
    event: record.event,
    topic: record.topic,
    ...(bounded("title", 4096) !== undefined ? { title: bounded("title", 4096) } : {}),
    ...(bounded("message", 65_536) !== undefined ? { message: bounded("message", 65_536) } : {}),
    ...(priority !== undefined ? { priority: priority as number } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(bounded("click", 4096) !== undefined ? { click: bounded("click", 4096) } : {}),
    ...(bounded("icon", 4096) !== undefined ? { icon: bounded("icon", 4096) } : {}),
    ...(bounded("content_type", 128) !== undefined ? { content_type: bounded("content_type", 128) } : {}),
    ...(bounded("encoding", 16) !== undefined ? { encoding: bounded("encoding", 16) } : {}),
    ...(bounded("sequence_id", 128) !== undefined ? { sequence_id: bounded("sequence_id", 128) } : {}),
    ...(attachment !== undefined ? { attachment } : {}),
  };
}

function invalidMessage(): NtfyError {
  return new NtfyError("ntfy returned an invalid message record.");
}
