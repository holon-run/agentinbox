export type Json = Record<string, unknown>;

export interface Attachment {
  attachmentSelector: string;
  filename: string;
  contentType: string;
  size: number;
}

export interface Message {
  messageId: string;
  threadId?: string;
  from?: string;
  to?: string[];
  cc?: string[];
  subject?: string;
  date?: string;
  snippet?: string;
  attachments?: Attachment[];
}

export interface Page {
  messages: Message[];
  state: Json;
  hasMore?: boolean;
  syncMode?: "polling_fallback";
}

export interface JmapSync {
  syncMode: "auto" | "changes" | "polling";
  pollingWindow: number;
}

export interface OutboundAttachment {
  filename: string; content: Buffer; contentType: string;
}

export interface Provider {
  poll(state: Json | undefined, initialFetchLimit: number, maxEvents: number, sync?: JmapSync): Promise<Page>;
  replySource?(messageId: string): Promise<{ headers: unknown; subject?: string }>;
  // `from` is the host-configured sender and `to` the resolved reply target;
  // a server may require both on the draft it later submits.
  submissionSource?(messageId: string, from: string, to: string, cc?: string[], attachments?: OutboundAttachment[]): Promise<{ headers: unknown; subject?: string; draftId: string }>;
  submissionDraft?(letter: { from: string; to: string; subject: string; text: string; cc?: string[]; attachments?: OutboundAttachment[] }): Promise<string>;
  submit?(messageId: string, sender?: string): Promise<string>;
  inspect(messageId: string): Promise<Message>;
  body(messageId: string, format: "text" | "html"): Promise<string>;
  download(messageId: string, attachment: Attachment, maxBytes: number): Promise<Buffer>;
}

// Only construct these errors with trusted strings, never upstream response text.
export class PluginError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}
export class InvalidParams extends PluginError {}
// The request may have reached the provider, or the response may not prove what
// the provider did with it. A state-changing caller must keep the outcome open
// instead of reporting a definite failure that invites a duplicate retry.
export class UnprovenRequestError extends PluginError {}

export function record(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new PluginError("Expected an object.");
  }
  return value as Json;
}

export function secureUrl(input: string): URL {
  try {
    const url = new URL(input);
    if (url.protocol === "https:" && !url.username && !url.password && !url.hash) return url;
  } catch {
    // URL exceptions may contain credentials.
  }
  throw new PluginError("Email endpoint must use HTTPS without embedded credentials or fragments.");
}

export async function requestBytes(url: URL, init: RequestInit, maxBytes: number, fetcher = fetch): Promise<Buffer> {
  try {
    secureUrl(url.href);
    const res = await fetcher(url, { ...init, redirect: "error", signal: AbortSignal.timeout(25_000) });
    if (!res.ok) {
      await res.body?.cancel();
      // A gateway or server error may follow a request the provider already
      // applied; only a 4xx is a definite refusal.
      if (res.status >= 500) throw new UnprovenRequestError(`Email provider returned HTTP ${res.status}.`, res.status);
      throw new PluginError(`Email provider returned HTTP ${res.status}.`, res.status);
    }
    if (Number(res.headers.get("content-length")) > maxBytes) {
      await res.body?.cancel();
      throw new UnprovenRequestError("Email provider response exceeds the byte limit.");
    }
    if (!res.body) return Buffer.alloc(0);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of res.body) {
      total += chunk.byteLength;
      if (total > maxBytes) throw new UnprovenRequestError("Email provider response exceeds the byte limit.");
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    if (error instanceof PluginError) throw error;
    throw new UnprovenRequestError("Email provider request failed.");
  }
}

export async function requestJson(url: URL, init: RequestInit, fetcher = fetch): Promise<Json> {
  const bytes = await requestBytes(url, init, 40 * 1024 * 1024, fetcher);
  try {
    return record(JSON.parse(bytes.toString("utf8")));
  } catch {
    throw new UnprovenRequestError("Email provider returned an invalid JSON object.");
  }
}
