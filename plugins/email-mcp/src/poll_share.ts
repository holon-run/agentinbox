import { PluginError, type Page } from "./provider";

// Raw provider pages are shared only inside one account instance. Callers must
// validate their own arguments and cursor before calling `load`, and apply
// filters, cursors and paging to the returned page themselves.
export const PAGE_CACHE = Object.freeze({
  ttlMs: 2_000, maxEntries: 64, maxBytes: 8 << 20, maxPageBytes: 1 << 20,
});

export interface PageStoreOptions {
  ttlMs?: number; maxEntries?: number; maxBytes?: number; maxPageBytes?: number;
}

interface Entry { page: Page; expires: number; bytes: number }

function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const next of Object.values(value as object)) freeze(next);
    Object.freeze(value);
  }
  return value;
}

// One waiter may leave without affecting the shared request or other waiters.
function waitFor<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new PluginError("The email poll was cancelled."));
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    const settled = (done: (value: T) => void) => (value: T) => {
      signal.removeEventListener("abort", abort);
      done(value);
    };
    pending.then(settled(resolve), settled(reject));
  });
}

export class PageStore {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly maxPageBytes: number;
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Map<string, Promise<Page>>();
  private bytes = 0;

  constructor(
    private readonly now: () => number = Date.now,
    { ttlMs, maxEntries, maxBytes, maxPageBytes }: PageStoreOptions = {},
  ) {
    const limit = (value: number | undefined, fallback: number) =>
      value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
    this.ttlMs = limit(ttlMs, PAGE_CACHE.ttlMs);
    this.maxEntries = limit(maxEntries, PAGE_CACHE.maxEntries);
    this.maxBytes = limit(maxBytes, PAGE_CACHE.maxBytes);
    this.maxPageBytes = limit(maxPageBytes, PAGE_CACHE.maxPageBytes);
  }

  // Joins an equivalent in-flight request or replays a fresh immutable page.
  load(key: string, fetchPage: () => Promise<Page>, signal?: AbortSignal): Promise<Page> {
    this.prune();
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return Promise.resolve(hit.page);
    }
    return waitFor(this.pending.get(key) ?? this.start(key, fetchPage), signal);
  }

  private start(key: string, fetchPage: () => Promise<Page>): Promise<Page> {
    // A failed request is removed, so the next caller retries the provider.
    const request = fetchPage().then(page => {
      this.keep(key, freeze(page));
      return page;
    }).finally(() => { this.pending.delete(key); });
    this.pending.set(key, request);
    return request;
  }

  // A page that failed a caller's check must not be replayed.
  evict(key: string) {
    const entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      this.bytes -= entry.bytes;
    }
  }

  clear() {
    this.entries.clear();
    this.bytes = 0;
  }

  private prune() {
    const time = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expires <= time) {
        this.entries.delete(key);
        this.bytes -= entry.bytes;
      }
    }
  }

  private keep(key: string, page: Page) {
    const bytes = Buffer.byteLength(JSON.stringify(page));
    // An oversized page is returned to its waiters but never retained.
    if (bytes > this.maxPageBytes) return;
    while (this.entries.size && (this.entries.size >= this.maxEntries || this.bytes + bytes > this.maxBytes)) {
      const [oldest, entry] = this.entries.entries().next().value as [string, Entry];
      this.entries.delete(oldest);
      this.bytes -= entry.bytes;
    }
    if (this.maxEntries > 0 && this.maxBytes > 0) {
      this.entries.set(key, { page, bytes, expires: this.now() + this.ttlMs });
      this.bytes += bytes;
    }
  }
}
