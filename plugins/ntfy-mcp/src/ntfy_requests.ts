import type { PollReplay } from "./ntfy_api";
import { digest } from "./shared";

// Only raw poll results are shared. Filtering, paging, deduplication, and cursor
// progress stay inside each events/poll request.
export const READ_TTL_MS = 1_000;
export const MAX_CACHE_ENTRIES = 128;
export const MAX_CACHE_BYTES = 16 * 1024 * 1024;

const coordinators = new WeakMap<typeof fetch, NtfyRequests>();

/** One coordinator per transport, so a server and its test doubles never share responses. */
export function ntfyRequests(fetchImpl: typeof fetch): NtfyRequests {
  let requests = coordinators.get(fetchImpl);
  if (!requests) {
    requests = new NtfyRequests();
    coordinators.set(fetchImpl, requests);
  }
  return requests;
}

/** Cache key for one history query. The digest keeps credentials out of in-memory keys. */
export function pollKey(base: URL, token: string | undefined, topic: string, since: string): string {
  return digest(JSON.stringify([base.href, token ?? null, topic, since]));
}

export function pollCancelled(): DOMException {
  return new DOMException("ntfy poll was cancelled.", "AbortError");
}

export interface PollRead {
  replay: PollReplay;
  bytes: number;
}

export class NtfyRequests {
  private readonly inFlight = new Map<string, Promise<PollReplay>>();
  private readonly cache = new Map<string, { startedAt: number; replay: PollReplay; bytes: number }>();
  private cacheBytes = 0;

  async read(key: string, now: () => number, load: () => Promise<PollRead>, signal?: AbortSignal): Promise<PollReplay> {
    if (signal?.aborted) throw pollCancelled();
    const startedAt = now();
    const cached = this.cache.get(key);
    if (cached) {
      if (startedAt >= cached.startedAt && startedAt - cached.startedAt < READ_TTL_MS) {
        return structuredClone(cached.replay);
      }
      this.evict(key);
    }
    let pending = this.inFlight.get(key);
    if (!pending) {
      pending = load()
        .then((read) => {
          const completedAt = now();
          const age = completedAt - startedAt;
          if (age >= 0 && age < READ_TTL_MS && read.bytes <= MAX_CACHE_BYTES) {
            this.evictExpired(completedAt);
            this.evict(key);
            while (this.cache.size >= MAX_CACHE_ENTRIES || this.cacheBytes + read.bytes > MAX_CACHE_BYTES) {
              this.evict(this.cache.keys().next().value!);
            }
            this.cache.set(key, { startedAt, replay: read.replay, bytes: read.bytes });
            this.cacheBytes += read.bytes;
          }
          return read.replay;
        })
        .finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, pending);
    }
    // Never hand the same mutable replay to two subscription processors.
    return structuredClone(await (signal ? raceAborted(pending, signal) : pending));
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

/** A waiter may give up without touching the shared load that other waiters still need. */
function raceAborted(pending: Promise<PollReplay>, signal: AbortSignal): Promise<PollReplay> {
  return new Promise<PollReplay>((resolve, reject) => {
    const onAbort = (): void => reject(pollCancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (replay) => {
        signal.removeEventListener("abort", onAbort);
        resolve(replay);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
    // The handler is attached first so `pending` can never reject unobserved.
    // A waiter that already gave up must not observe the shared result.
    if (signal.aborted) return onAbort();
  });
}
