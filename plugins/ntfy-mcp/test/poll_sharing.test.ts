import { NtfyApi, type PollReplay } from "../src/ntfy_api";
import {
  MAX_CACHE_BYTES,
  MAX_CACHE_ENTRIES,
  NtfyRequests,
  READ_TTL_MS,
  ntfyRequests,
  pollKey,
} from "../src/ntfy_requests";
import { assert, message, replay, test, transport } from "./helpers";

type Route = (url: URL) => Response | Promise<Response> | undefined;

/** One fake transport whose routes can change between reads. */
function fake(options: { token?: string; base?: URL } = {}) {
  const requests: URL[] = [];
  let route: Route = () => undefined;
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = input instanceof URL ? input : new URL(String(input));
    requests.push(url);
    return route(url) ?? new Response("no fake route", { status: 404 });
  }) as typeof fetch;
  const clock = { time: 1_000 };
  const now = (): number => clock.time;
  return {
    requests,
    fetchImpl,
    clock,
    now,
    set(next: Route): void {
      route = next;
    },
    api: new NtfyApi({ base: options.base ?? new URL("https://ntfy.test"), token: options.token, fetchImpl }),
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("#384: ten equivalent concurrent polls share one GET and receive independent copies", async () => {
  const http = fake();
  const gate = deferred<Response>();
  http.set((url) => (url.searchParams.get("since") === "all" ? gate.promise : undefined));
  const poll = (): Promise<PollReplay> => http.api.poll("alerts", "all", http.now);
  const polls = Array.from({ length: 10 }, poll);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(http.requests.length, 1);
  gate.resolve(replay([message("aa", 100)]));
  const results = await Promise.all(polls);
  assert.equal(results.length, 10);
  assert.deepEqual(results.map((item) => item.messages.map((entry) => entry.id)), Array.from({ length: 10 }, () => ["aa"]));
  results[0].messages.push({ id: "injected", time: 1, event: "message", topic: "alerts" });
  results[0].truncated = true;
  const later = await poll();
  assert.deepEqual(later.messages.map((entry) => entry.id), ["aa"]);
  assert.equal(later.truncated, false);
  assert.equal(http.requests.length, 1);
});

test("#384: TTL bounds reuse; an expired read sees newly published messages", async () => {
  const http = fake();
  let clock = 10_000;
  const now = (): number => clock;
  http.set((url) => (url.searchParams.get("since") === "all" ? replay(http.requests.length === 1
    ? [message("aa", 100)]
    : [message("aa", 100), message("bb", 101)]) : undefined));
  await http.api.poll("alerts", "all", now);
  clock += READ_TTL_MS - 1;
  assert.deepEqual((await http.api.poll("alerts", "all", now)).messages.map((entry) => entry.id), ["aa"]);
  assert.equal(http.requests.length, 1);
  clock += 1;
  assert.deepEqual((await http.api.poll("alerts", "all", now)).messages.map((entry) => entry.id), ["aa", "bb"]);
  assert.equal(http.requests.length, 2);
  // A clock that moves backwards never revives an older answer.
  clock -= 1;
  await http.api.poll("alerts", "all", now);
  assert.equal(http.requests.length, 3);
});

test("#384: a slow read older than the TTL is served to its waiters but not cached", async () => {
  const http = fake();
  let clock = 0;
  const now = (): number => clock;
  const gate = deferred<Response>();
  http.set(() => gate.promise);
  const slow = http.api.poll("alerts", "all", now);
  await new Promise((resolve) => setImmediate(resolve));
  clock = READ_TTL_MS + 5;
  gate.resolve(replay([message("aa", 100)]));
  assert.deepEqual((await slow).messages.map((entry) => entry.id), ["aa"]);
  http.set(() => replay([message("bb", 101)]));
  assert.deepEqual((await http.api.poll("alerts", "all", now)).messages.map((entry) => entry.id), ["bb"]);
  assert.equal(http.requests.length, 2);
});

test("#384: service URL, credential, topic and the full since never share a query", async () => {
  const http = fake({ token: "token-a" });
  http.set((url) => replay([message(`${url.host}${url.pathname}-${url.searchParams.get("since")}`, 100)]));
  const base = new URL("https://ntfy.test");
  const sameBoundary = new NtfyApi({ base, token: "token-a", fetchImpl: ntfyRequestsFor(http) });
  const queries: Array<[NtfyApi, string, string]> = [
    [http.api, "alerts", "all"],
    [sameBoundary, "alerts", "all"],
    [http.api, "alerts", "latest"],
    [http.api, "alerts", "1700000000"],
    [http.api, "alerts", "1700000000000"],
    [http.api, "alerts", "aa"],
    [http.api, "other", "all"],
    [new NtfyApi({ base: new URL("https://ntfy.test/prefix"), token: "token-a", fetchImpl: ntfyRequestsFor(http) }), "alerts", "all"],
    [new NtfyApi({ base: new URL("https://other.test"), token: "token-a", fetchImpl: ntfyRequestsFor(http) }), "alerts", "all"],
    [new NtfyApi({ base, token: "token-b", fetchImpl: ntfyRequestsFor(http) }), "alerts", "all"],
    [new NtfyApi({ base, fetchImpl: ntfyRequestsFor(http) }), "alerts", "all"],
  ];
  const results = await Promise.all(queries.map(([api, topic, since]) => api.poll(topic, since)));
  assert.equal(http.requests.length, 10);
  // The fake answers credentials with the same body, so only the distinct
  // host/path/since combinations show up as distinct payloads.
  assert.equal(new Set(results.map((item) => item.messages[0].id)).size, 8);
  assert.notEqual(pollKey(base, "token-a", "alerts", "all"), pollKey(base, "token-b", "alerts", "all"));
  assert.equal(pollKey(base, undefined, "alerts", "all"), pollKey(base, undefined, "alerts", "all"));
});

function ntfyRequestsFor(http: ReturnType<typeof fake>): typeof fetch {
  return http.fetchImpl;
}

test("#384: a rotated credential never reuses a result read under the previous one", async () => {
  const http = fake();
  let token = "token-a";
  http.set((url) => replay([message(`${url.searchParams.get("since")}-${token}`, 100)]));
  const read = (): Promise<PollReplay> => new NtfyApi({
    base: new URL("https://ntfy.test"),
    token,
    fetchImpl: http.fetchImpl,
  }).poll("alerts", "all");
  assert.deepEqual((await read()).messages.map((entry) => entry.id), ["all-token-a"]);
  token = "token-b";
  assert.deepEqual((await read()).messages.map((entry) => entry.id), ["all-token-b"]);
  assert.equal(http.requests.length, 2);
});

test("#384: failures and malformed replays are not cached; the next poll retries", async () => {
  const http = fake();
  let failing = true;
  http.set(() => (failing ? new Response("boom", { status: 500 }) : replay([message("aa", 100)])));
  const failed = await Promise.allSettled(Array.from({ length: 5 }, () => http.api.poll("alerts", "all")));
  assert.equal(http.requests.length, 1);
  assert.ok(failed.every((item) => item.status === "rejected"));
  failing = false;
  http.set(() => new Response("not json\n", { status: 200 }));
  await assert.rejects(http.api.poll("alerts", "all"), /invalid JSON stream/);
  http.set(() => replay([message("aa", 100)]));
  assert.deepEqual((await http.api.poll("alerts", "all")).messages.map((entry) => entry.id), ["aa"]);
  assert.equal(http.requests.length, 3);
});

test("#384: cancelling one waiter leaves the shared read and other waiters intact", async () => {
  const http = fake();
  const gate = deferred<Response>();
  http.set(() => gate.promise);
  const controller = new AbortController();
  const cancelled = http.api.poll("alerts", "all", http.now, controller.signal);
  const kept = http.api.poll("alerts", "all", http.now);
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(http.requests.length, 1);
  gate.resolve(replay([message("aa", 100)]));
  assert.deepEqual((await kept).messages.map((entry) => entry.id), ["aa"]);
  const idle = new AbortController();
  idle.abort();
  await assert.rejects(http.api.poll("alerts", "all", http.now, idle.signal), { name: "AbortError" });
  assert.deepEqual((await http.api.poll("alerts", "all", http.now)).messages.map((entry) => entry.id), ["aa"]);
  assert.equal(http.requests.length, 1);
});

test("#384: the cache enforces the entry limit (128), the byte budget (16 MiB), and bypasses oversized reads", async () => {
  const requests = new NtfyRequests();
  const replayOf = (id: string): PollReplay => ({ messages: [{ id, time: 1, event: "message", topic: "alerts" }], truncated: false });
  let loads = 0;
  const load = (id: string, bytes: number) => async (): Promise<{ replay: PollReplay; bytes: number }> => {
    loads += 1;
    return { replay: replayOf(id), bytes };
  };
  const now = (): number => 0;
  for (let index = 0; index <= MAX_CACHE_ENTRIES; index += 1) await requests.read(`k${index}`, now, load(`k${index}`, 1));
  assert.equal(loads, MAX_CACHE_ENTRIES + 1);
  await requests.read(`k${MAX_CACHE_ENTRIES}`, now, load("unused", 1));
  assert.equal(loads, MAX_CACHE_ENTRIES + 1);
  await requests.read("k0", now, load("k0", 1));
  assert.equal(loads, MAX_CACHE_ENTRIES + 2);

  const sized = new NtfyRequests();
  let sizedLoads = 0;
  const sizedLoad = (id: string, bytes: number) => async (): Promise<{ replay: PollReplay; bytes: number }> => {
    sizedLoads += 1;
    return { replay: replayOf(id), bytes };
  };
  const half = MAX_CACHE_BYTES / 2;
  await sized.read("a", now, sizedLoad("a", half));
  await sized.read("b", now, sizedLoad("b", half));
  await sized.read("a", now, sizedLoad("a", half));
  assert.equal(sizedLoads, 2);
  await sized.read("c", now, sizedLoad("c", half));
  await sized.read("b", now, sizedLoad("b", half));
  assert.equal(sizedLoads, 3);
  await sized.read("a", now, sizedLoad("a", half));
  assert.equal(sizedLoads, 4);

  const big = new NtfyRequests();
  let bigLoads = 0;
  await big.read("big", now, async () => { bigLoads += 1; return { replay: replayOf("big"), bytes: MAX_CACHE_BYTES + 1 }; });
  await big.read("big", now, async () => { bigLoads += 1; return { replay: replayOf("big"), bytes: MAX_CACHE_BYTES + 1 }; });
  assert.equal(bigLoads, 2);
});

test("#384: separate transports never share responses", async () => {
  const route = (): Response => replay([message("aa", 100)]);
  const first = transport([{ match: () => true, respond: route }]);
  const second = transport([{ match: () => true, respond: route }]);
  assert.notEqual(ntfyRequests(first.fetchImpl), ntfyRequests(second.fetchImpl));
  await Promise.all([first.api.poll("alerts", "all"), second.api.poll("alerts", "all")]);
  assert.equal(first.requests.length, 1);
  assert.equal(second.requests.length, 1);
});
