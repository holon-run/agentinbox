// Separate transports (including test doubles) cannot share upstream responses.
export const READ_TTL_MS = 1_000;
export const MAX_CACHE_ENTRIES = 128;
export const MAX_CACHE_BYTES = 16 * 1024 * 1024;
const DEFAULT_BACKOFF_MS = 60_000;

const coordinators = new WeakMap<typeof fetch, GithubRequests>();

export function githubRequests(fetchImpl: typeof fetch): GithubRequests {
  let requests = coordinators.get(fetchImpl);
  if (!requests) {
    requests = new GithubRequests();
    coordinators.set(fetchImpl, requests);
  }
  return requests;
}

export class GithubRateLimitError extends Error {
  readonly retryAfterMs: number;

  constructor(readonly status: number, readonly retryAtMs: number, now: number) {
    super("GitHub API rate limit reached");
    this.name = "GithubRateLimitError";
    this.retryAfterMs = Math.max(0, retryAtMs - now);
  }
}

export interface JsonRead {
  body: unknown;
  // Null for a malformed response. Estimate retention from the JSON text.
  bytes: number | null;
}

class GithubRequests {
  private readonly inFlight = new Map<string, Promise<JsonRead>>();
  private readonly cache = new Map<string, { startedAt: number; read: JsonRead; bytes: number }>();
  private cacheBytes = 0;
  private readonly rateLimits = new Map<string, { status: number; until: number }>();

  checkBudget(scope: string, now: number): void {
    const limit = this.rateLimits.get(scope);
    if (limit && now < limit.until) {
      throw new GithubRateLimitError(limit.status, limit.until, now);
    }
    this.rateLimits.delete(scope);
  }

  rateLimited(scope: string, status: number, headers: Headers, now: number): never {
    const retryAfter = headers.get("retry-after");
    const retryAt = retryAfter === null ? NaN : /^\d+$/.test(retryAfter)
      ? now + Number(retryAfter) * 1_000
      : Date.parse(retryAfter);
    const reset = headers.get("x-ratelimit-reset");
    const resetAt = headers.get("x-ratelimit-remaining") === "0" && reset !== null && /^\d+$/.test(reset)
      ? Number(reset) * 1_000 : NaN;
    const candidates = [retryAt, resetAt].filter((at) => Number.isFinite(at) && at <= 8.64e15 && at >= now);
    let until = Math.max(now + 1_000, ...(candidates.length ? candidates : [now + DEFAULT_BACKOFF_MS]));
    // Concurrent responses for one budget can extend, but not shorten, a cooldown.
    until = Math.max(until, this.rateLimits.get(scope)?.until ?? 0);
    for (const [key, limit] of this.rateLimits) {
      if (limit.until <= now) this.rateLimits.delete(key);
    }
    this.rateLimits.set(scope, { status, until });
    throw new GithubRateLimitError(status, until, now);
  }

  async read(key: string, now: () => number, load: () => Promise<JsonRead>): Promise<unknown> {
    const startedAt = now();
    const cached = this.cache.get(key);
    if (cached) {
      if (startedAt >= cached.startedAt && startedAt - cached.startedAt < READ_TTL_MS) {
        return structuredClone(cached.read.body);
      }
      this.evict(key);
    }
    let pending = this.inFlight.get(key);
    if (!pending) {
      pending = load().then((read) => {
        const completedAt = now();
        const age = completedAt - startedAt;
        if (age >= 0 && age < READ_TTL_MS && read.bytes !== null && read.bytes <= MAX_CACHE_BYTES) {
          this.evictExpired(completedAt);
          this.evict(key);
          while (this.cache.size >= MAX_CACHE_ENTRIES || this.cacheBytes + read.bytes > MAX_CACHE_BYTES) {
            this.evict(this.cache.keys().next().value!);
          }
          this.cache.set(key, { startedAt, read, bytes: read.bytes });
          this.cacheBytes += read.bytes;
        }
        return read;
      }).finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, pending);
    }
    // Never hand the same mutable object to two subscription processors.
    return structuredClone((await pending).body);
  }

  private evictExpired(currentNow: number): void {
    for (const [key, entry] of this.cache) {
      if (currentNow < entry.startedAt || currentNow - entry.startedAt >= READ_TTL_MS) {
        this.evict(key);
      }
    }
  }

  private evict(key: string): void {
    const entry = this.cache.get(key);
    if (entry) {
      this.cache.delete(key);
      this.cacheBytes -= entry.bytes;
    }
  }
}
