/**
 * Bounded HTTP access to one configured public feed URL.
 *
 * Every request is a GET with redirects followed manually, only within the
 * configured origin, at most three hops. Responses are capped in bytes and
 * time. Error messages never include the request URL or response body, because
 * feed URLs may carry private query tokens.
 */

export const MAX_FEED_BYTES = 5 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 3;
const USER_AGENT = "agentinbox-feed-mcp/0.1.0 (+https://github.com/holon-run/agentinbox)";
const ACCEPT = "application/rss+xml, application/atom+xml, application/feed+json, application/json;q=0.9, application/xml;q=0.8, text/xml;q=0.8";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type FetchImpl = (url: URL, init: RequestInit) => Promise<Response>;

/** An upstream failure. `status` is the HTTP status when one was received. */
export class FeedError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

/** Validators stored in the cursor and sent as conditional request headers. */
export interface Validators {
  etag?: string;
  lastModified?: string;
}

export type FeedResponse =
  | { kind: "not_modified" }
  | {
      kind: "document";
      bytes: Buffer;
      contentType: string | null;
      etag?: string;
      lastModified?: string;
    };

export interface FeedApiOptions {
  fetchImpl?: FetchImpl;
  timeoutMs?: number;
}

export class FeedApi {
  private readonly fetchImpl: FetchImpl;
  private readonly timeoutMs: number;

  constructor(options: FeedApiOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  async fetch(url: URL, validators?: Validators): Promise<FeedResponse> {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await this.request(current, validators);
      if (response.kind === "response" && REDIRECT_STATUSES.has(response.status)) {
        await response.raw.body?.cancel();
        const location = response.raw.headers.get("location");
        if (!location) throw new FeedError("feed redirected without a Location header.", response.status);
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          throw new FeedError("feed redirected to an invalid Location.", response.status);
        }
        if (next.origin !== url.origin || next.username || next.password) {
          throw new FeedError("feed redirected to another origin, which is not allowed.", response.status);
        }
        current = next;
        continue;
      }
      return response.kind === "response" ? document(response.raw, response.status) : response;
    }
    throw new FeedError("feed exceeded the redirect limit.");
  }

  private async request(url: URL, validators?: Validators): Promise<
    | { kind: "not_modified" }
    | { kind: "response"; raw: Response; status: number }
  > {
    const headers: Record<string, string> = { accept: ACCEPT, "user-agent": USER_AGENT };
    if (validators?.etag !== undefined) headers["if-none-match"] = validators.etag;
    if (validators?.lastModified !== undefined) headers["if-modified-since"] = validators.lastModified;
    let raw: Response;
    try {
      raw = await this.fetchImpl(url, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new FeedError("feed request failed (network or TLS error, or timed out).");
    }
    if (raw.status === 304) {
      await raw.body?.cancel();
      return { kind: "not_modified" };
    }
    return { kind: "response", raw, status: raw.status };
  }
}

function boundedHeader(raw: Response, name: string, max: number): string | undefined {
  const value = raw.headers.get(name);
  return value !== null && value.length <= max && /^[\x20-\x7e]*$/u.test(value) ? value : undefined;
}

async function document(raw: Response, status: number): Promise<FeedResponse> {
  if (status < 200 || status >= 300) {
    await raw.body?.cancel();
    throw new FeedError(`feed returned HTTP ${status}.`, status);
  }
  const declared = Number(raw.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_FEED_BYTES) {
    await raw.body?.cancel();
    throw new FeedError("feed response exceeds the byte limit.", status);
  }
  if (!raw.body) throw new FeedError("feed returned an empty response.", status);
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of raw.body) {
      total += chunk.byteLength;
      if (total > MAX_FEED_BYTES) throw new FeedError("feed response exceeds the byte limit.", status);
      chunks.push(Buffer.from(chunk));
    }
  } catch (error) {
    if (error instanceof FeedError) throw error;
    throw new FeedError("feed response could not be read completely.", status);
  }
  return {
    kind: "document",
    bytes: Buffer.concat(chunks, total),
    contentType: raw.headers.get("content-type"),
    ...(boundedHeader(raw, "etag", 512) !== undefined ? { etag: boundedHeader(raw, "etag", 512) } : {}),
    ...(boundedHeader(raw, "last-modified", 128) !== undefined ? { lastModified: boundedHeader(raw, "last-modified", 128) } : {}),
  };
}
