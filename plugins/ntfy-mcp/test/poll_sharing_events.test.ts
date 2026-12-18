import { pollNtfyEvents, type PollOptions, type PollOutcome } from "../src/events";
import { NtfyApi, NtfyError } from "../src/ntfy_api";
import { READ_TTL_MS } from "../src/ntfy_requests";
import { handleRpcMessage } from "../src/server";
import { decode } from "./cursors";
import { assert, config, message, replay, sinceOf, test, transport, type FakeTransport, type Route } from "./helpers";

const NOW = Date.parse("2026-12-14T12:00:00Z");
const TIP = Math.floor(NOW / 1000);
const ids = (outcome: PollOutcome): unknown[] =>
  outcome.events.map((event) => event.data.messageId ?? `gap:${String(event.data.reason)}`);

type ApiSource = () => NtfyApi;

/** A fresh coordinator per poll: the behavior the plugin had before poll sharing. */
function baseline(fake: FakeTransport): ApiSource {
  return () => {
    const fetchImpl: typeof fetch = (input, init) => fake.fetchImpl(input, init);
    return new NtfyApi({ base: new URL("https://ntfy.test"), fetchImpl });
  };
}

const backlog = (): Response => replay([
  message("ff", TIP - 60, { priority: 5 }),
  message("gg", TIP - 60),
  message("hh", TIP - 59, { priority: 2 }),
  message("ii", TIP - 30),
  message("jj", TIP - 27),
  message("kk", TIP - 27),
  message("ll", TIP - 27),
  message("mm", TIP - 27, { priority: 5 }),
]);

const cache: Route[] = [
  {
    match: (url) => sinceOf(url) === "all",
    respond: () => replay([
      message("aa", TIP - 104, { priority: 4 }),
      message("bb", TIP - 103, { priority: 1 }),
      message("cc", TIP - 102, { priority: 5 }),
      message("dd", TIP - 101),
      message("x1", TIP - 100, { event: "message_delete" }),
      message("ee", TIP - 100),
    ]),
  },
  // `ee` is the tip after the initial replay; `hh` and `kk` end its first two pages.
  { match: (url) => sinceOf(url) === "ee" || sinceOf(url) === "hh" || sinceOf(url) === "kk", respond: () => backlog() },
];

/** One shared page read by subscriptions with different filters, ages, and page sizes. */
async function play(api: ApiSource): Promise<PollOutcome[]> {
  const poll = (options: PollOptions): Promise<PollOutcome> => pollNtfyEvents(api(), config(), options, NOW);
  const init = await poll({ arguments: { topic: "alerts", initialFetchLimit: 2 } });
  const high = await poll({ arguments: { topic: "alerts", minPriority: 5 }, cursor: init.cursor });
  const page1 = await poll({ arguments: { topic: "alerts" }, cursor: init.cursor, maxEvents: 3 });
  const page2 = await poll({ arguments: { topic: "alerts" }, cursor: page1.cursor, maxEvents: 3 });
  const page3 = await poll({ arguments: { topic: "alerts" }, cursor: page2.cursor, maxEvents: 3 });
  const aged = await poll({ arguments: { topic: "alerts" }, cursor: init.cursor, maxAgeMs: 30_000 });
  const reread = await poll({ arguments: { topic: "alerts" }, cursor: page2.cursor, maxEvents: 3 });
  return [init, high, page1, page2, page3, aged, reread];
}

test("#384: filters, time boundaries, and paging on one shared page match the no-cache baseline", async () => {
  const fake = transport(cache);
  const shared = await play(() => fake.api);
  // One GET per distinct page: the initial cache, the backlog page read by three
  // subscriptions, and its two continuations.
  assert.deepEqual(fake.requests.map((request) => sinceOf(request.url)), ["all", "ee", "hh", "kk"]);
  const uncached = await play(baseline(fake));
  assert.equal(fake.requests.length, 11);
  assert.deepEqual(shared, uncached);
  assert.deepEqual(shared.map(ids), [
    ["dd", "ee"],
    ["ff", "mm"],
    ["ff", "gg", "hh"],
    ["ii", "jj", "kk"],
    ["ll", "mm"],
    ["ii", "jj", "kk", "ll", "mm"],
    ["ll", "mm"],
  ]);
  assert.deepEqual(shared.slice(2, 5).map((outcome) => [outcome.hasMore, outcome.nextPollMs]), [[true, 0], [true, 0], [false, 30_000]]);
  // Each request keeps its own progress: the high-priority and aged subscriptions
  // advanced on the same page without consuming anything for the paged one.
  assert.deepEqual(decode(shared[1].cursor).anchor, { id: "mm", time: TIP - 27 });
  assert.deepEqual(decode(shared[2].cursor).anchor, { id: "hh", time: TIP - 59 });
});

test("#384: ten equivalent concurrent events/poll requests issue one GET for a single page", async () => {
  const fake = transport(cache);
  const options: PollOptions = { arguments: { topic: "alerts", initialFetchLimit: 10 } };
  const outcomes = await Promise.all(Array.from({ length: 10 }, () => pollNtfyEvents(fake.api, config(), options, NOW)));
  assert.equal(fake.requests.length, 1);
  for (const outcome of outcomes) assert.deepEqual(outcome, outcomes[0]);
  assert.deepEqual(ids(outcomes[0]), ["aa", "bb", "cc", "dd", "ee"]);
});

test("#384: staggered polls hit the cache inside the TTL and see new messages after expiry", async () => {
  let published = false;
  const fake = transport([
    {
      match: (url) => sinceOf(url) === "all" || sinceOf(url) === "aa",
      respond: () => replay([message("aa", TIP - 50), ...(published ? [message("bb", TIP - 1, { message: "new" })] : [])]),
    },
  ]);
  const options: PollOptions = { arguments: { topic: "alerts", initialFetchLimit: 10 } };
  const first = await pollNtfyEvents(fake.api, config(), options, NOW);
  published = true;
  const inside = await pollNtfyEvents(fake.api, config(), options, NOW + READ_TTL_MS - 1);
  assert.equal(fake.requests.length, 1);
  assert.deepEqual(ids(inside), ids(first));
  // The shared cache counts the TTL on the wall clock, so expiry needs real time.
  await new Promise((resolve) => setTimeout(resolve, READ_TTL_MS + 50));
  const expired = await pollNtfyEvents(fake.api, config(), options, NOW + READ_TTL_MS);
  assert.equal(fake.requests.length, 2);
  assert.deepEqual(ids(expired), ["aa", "bb"]);
  assert.equal(expired.events[1].data.message, "new");
  // The in-TTL reader only saw the older page; it catches up on its next poll.
  const caughtUp = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" }, cursor: inside.cursor }, NOW + READ_TTL_MS);
  assert.deepEqual(ids(caughtUp), ["bb"]);
});

test("#384: truncation, anchor expiry, and empty replays keep their semantics on a shared read", async () => {
  const routes: Route[] = [
    { match: (url) => sinceOf(url) === "all", respond: () => replay([message("aa", TIP - 50)], { truncated: true }) },
    { match: (url) => sinceOf(url) === "aa", respond: () => replay([message("bb", TIP - 40)], { truncated: true }) },
    { match: (url) => sinceOf(url) === "bb", respond: () => replay([message("cc", TIP - 30)]) },
    { match: (url) => sinceOf(url) === "cc", respond: () => replay([message("zz", TIP - 60)]) },
  ];
  const run = async (api: ApiSource): Promise<PollOutcome[]> => {
    const poll = async (options: PollOptions, count = 1): Promise<PollOutcome> => {
      const outcomes = await Promise.all(Array.from({ length: count }, () => pollNtfyEvents(api(), config(), options, NOW)));
      for (const outcome of outcomes) assert.deepEqual(outcome, outcomes[0]);
      return outcomes[0];
    };
    const wide = await poll({ arguments: { topic: "alerts", initialFetchLimit: 10 } });
    const narrow = await poll({ arguments: { topic: "alerts", initialFetchLimit: 1 } });
    const truncated = await poll({ arguments: { topic: "alerts" }, cursor: wide.cursor }, 5);
    const recovered = await poll({ arguments: { topic: "alerts" }, cursor: truncated.cursor }, 3);
    const expired = await poll({ arguments: { topic: "alerts" }, cursor: recovered.cursor }, 4);
    return [wide, narrow, truncated, recovered, expired];
  };
  const fake = transport(routes);
  const shared = await run(() => fake.api);
  assert.deepEqual(shared, await run(baseline(fake)));
  assert.deepEqual(shared.map(ids), [
    ["gap:initial_replay_truncated", "aa"],
    ["aa"],
    ["gap:replay_truncated", "bb"],
    ["cc"],
    ["gap:anchor_expired"],
  ]);
  assert.deepEqual(decode(shared[4].cursor).anchor, decode(shared[3].cursor).anchor);
  // One GET per distinct page: both initial subscriptions shared the first page.
  const pages = fake.requests.map((request) => sinceOf(request.url));
  assert.deepEqual(pages.slice(0, 4), ["all", "aa", "bb", "cc"]);
  // Without sharing the same steps need one GET per request.
  assert.deepEqual(pages.slice(4), ["all", "all", ...Array<string>(5).fill("aa"), ...Array<string>(3).fill("bb"), ...Array<string>(4).fill("cc")]);
});

test("#384: an empty page is read once and leaves every waiter's cursor byte-identical", async () => {
  const fake = transport([
    { match: (url) => sinceOf(url) === "all", respond: () => replay([message("aa", TIP - 50)]) },
    { match: (url) => sinceOf(url) === "aa", respond: () => replay([]) },
  ]);
  const first = await pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" } }, NOW);
  const options: PollOptions = { arguments: { topic: "alerts" }, cursor: first.cursor };
  const outcomes = await Promise.all(Array.from({ length: 3 }, () => pollNtfyEvents(fake.api, config(), options, NOW)));
  assert.equal(fake.requests.length, 2);
  for (const outcome of outcomes) {
    assert.deepEqual(outcome.events, []);
    assert.equal(outcome.cursor, first.cursor);
    assert.equal(outcome.hasMore, false);
  }
});

test("#384: failed pages are retried by the next poll instead of being served from a cache", async () => {
  let failing = true;
  const fake = transport([
    {
      match: () => true,
      respond: () => (failing ? new Response("boom", { status: 500 }) : replay([message("aa", TIP - 5)])),
    },
  ]);
  const options: PollOptions = { arguments: { topic: "alerts" } };
  const failed = await Promise.allSettled(Array.from({ length: 3 }, () => pollNtfyEvents(fake.api, config(), options, NOW)));
  assert.ok(failed.every((item) => item.status === "rejected" && item.reason instanceof NtfyError && item.reason.status === 500));
  assert.equal(fake.requests.length, 1);
  failing = false;
  assert.deepEqual(ids(await pollNtfyEvents(fake.api, config(), options, NOW)), ["aa"]);
  assert.equal(fake.requests.length, 2);
});

test("#384: invalid authorization, topic, or cursor is rejected before any shared read", async () => {
  const fake = transport(cache);
  const valid = pollNtfyEvents(fake.api, config(), { arguments: { topic: "alerts" } }, NOW);
  const invalid: PollOptions[] = [
    { arguments: { topic: "other" } },
    { arguments: { topic: "alerts" }, cursor: "not-a-cursor" },
    { arguments: { topic: "alerts" }, maxEvents: 1.5 },
  ];
  const rejected = await Promise.allSettled(invalid.map((options) => pollNtfyEvents(fake.api, config(), options, NOW)));
  assert.ok(rejected.every((item) => item.status === "rejected"));
  await valid;
  assert.equal(fake.requests.length, 1);
});

test("#384: continuation survives a total cache loss and replays keep stable event IDs", async () => {
  const first = transport(cache);
  const [, , , page2, before] = await play(() => first.api);
  const restarted = transport(cache);
  const after = await pollNtfyEvents(restarted.api, config(), { arguments: { topic: "alerts" }, cursor: page2.cursor, maxEvents: 3 }, NOW);
  assert.deepEqual(after, before);
  assert.equal(restarted.requests.length, 1);
  assert.deepEqual(
    after.events.map((event) => event.eventId),
    before.events.map((event) => event.eventId),
  );
  const foreign = transport(cache);
  await assert.rejects(
    pollNtfyEvents(foreign.api, config({ instanceId: "other-instance" }), { arguments: { topic: "alerts" }, cursor: page2.cursor }, NOW),
    /cursor is invalid/,
  );
  assert.equal(foreign.requests.length, 0);
});

test("#384: the stdio server reuses one client per service and credential boundary", async () => {
  const seen: Array<{ since: string | null; authorization: string | undefined }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof URL ? input : new URL(String(input));
    seen.push({ since: sinceOf(url), authorization: (init?.headers as Record<string, string> | undefined)?.authorization });
    return Promise.resolve(replay([message("aa", TIP - 5)]));
  }) as typeof fetch;
  try {
    const env: NodeJS.ProcessEnv = { NTFY_BASE_URL: "https://ntfy.test", NTFY_TOPICS: "alerts", NTFY_ACCESS_TOKEN: "token-a" };
    const request = { jsonrpc: "2.0", method: "events/poll", params: { name: "ntfy.message.received", arguments: { topic: "alerts" } } } as const;
    const responses = await Promise.all(Array.from({ length: 10 }, (_, index) => handleRpcMessage({ ...request, id: index }, { env })));
    assert.ok(responses.every((response) => response?.error === undefined));
    assert.deepEqual(seen, [{ since: "all", authorization: "Bearer token-a" }]);
    env.NTFY_ACCESS_TOKEN = "token-b";
    const rotated = await handleRpcMessage({ ...request, id: 11 }, { env });
    assert.equal(rotated?.error, undefined);
    assert.deepEqual(seen[1], { since: "all", authorization: "Bearer token-b" });
  } finally {
    globalThis.fetch = original;
  }
});
