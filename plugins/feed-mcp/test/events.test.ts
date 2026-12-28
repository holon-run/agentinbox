import { scopeFor } from "../src/config";
import { JsonRpcError, PluginEvent, PluginRpcError } from "../src/contract";
import { decodeState, descriptor, encodeState, FEED_ITEM_EVENT, pollFeedEvents } from "../src/events";
import { assert, configFor, document, items, NOW, rss, test, transport } from "./helpers";

const config = configFor();
const scope = scopeFor("news", config.sources.get("news")!);

async function poll(body: string | (() => string), options: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const served = transport(() => (typeof body === "function" ? document(body(), headers) : document(body, headers)));
  const params = { ...options, arguments: { feed: "news", ...((options.arguments as Record<string, unknown> | undefined) ?? {}) } };
  const outcome = await pollFeedEvents(served.api, config, params, () => NOW);
  const state = outcome.cursor ? decodeState(outcome.cursor, scope) : undefined;
  return { ...outcome, state, calls: served.calls };
}

function rejected(options: Record<string, unknown>, defaultFeed = true): Promise<PluginRpcError> {
  const served = transport(() => document(items(1)));
  const args = options.arguments as Record<string, unknown> | undefined;
  const params = { ...options, arguments: args ?? (defaultFeed ? { feed: "news" } : undefined) };
  return pollFeedEvents(served.api, config, params, () => NOW).then(
    () => { throw new Error("expected the poll to fail"); },
    (error: unknown) => {
      assert.ok(error instanceof PluginRpcError, `expected PluginRpcError, got ${String(error)}`);
      return error as PluginRpcError;
    },
  );
}

const titles = (events: PluginEvent[]) => events.filter((event) => !event.data.possibleGap).map((event) => String(event.data.title));
const gapReasons = (events: PluginEvent[]) => events.filter((event) => event.data.possibleGap).map((event) => event.data.reason);

test("the feed event descriptor is host-scoped and poll-only", () => {
  assert.equal(descriptor.name, "feed.item.published");
  assert.deepEqual(descriptor.delivery, ["poll"]);
  const schema = descriptor.inputSchema as { required?: string[]; additionalProperties?: boolean; properties?: Record<string, unknown> };
  assert.deepEqual(schema.required, ["feed"]);
  assert.equal(schema.additionalProperties, false);
  assert.equal((schema.properties?.initialFetchLimit as { default?: number }).default, 10);
});

test("a new subscription emits at most initialFetchLimit recent entries and never replays older ones", async () => {
  const first = await poll(items(12));
  assert.equal(first.events.length, 10);
  assert.deepEqual(titles(first.events), Array.from({ length: 10 }, (_, index) => `Item ${index + 3}`));
  assert.equal(first.state?.seen.length, 12, "entries skipped by the initial window are marked seen");
  assert.equal(first.hasMore, false);
  assert.equal(first.nextPollMs, 900_000);
  const second = await poll(items(12), { cursor: first.cursor });
  assert.equal(second.events.length, 0);
  const explicit = await poll(items(12), { arguments: { feed: "news", initialFetchLimit: 3 } });
  assert.deepEqual(titles(explicit.events), ["Item 10", "Item 11", "Item 12"]);
});

test("initialFetchLimit 0 starts at the tip without replay", async () => {
  const first = await poll(items(5), { arguments: { feed: "news", initialFetchLimit: 0 } });
  assert.equal(first.events.length, 0);
  assert.equal(first.state?.seen.length, 5);
  const second = await poll(items(6), { cursor: first.cursor });
  assert.deepEqual(titles(second.events), ["Item 6"]);
});

test("replaying with the previous cursor reproduces identical event IDs", async () => {
  const first = await poll(items(3));
  const replay = await poll(items(5), { cursor: first.cursor });
  const again = await poll(items(5), { cursor: first.cursor });
  assert.deepEqual(replay.events.map((event) => event.eventId), again.events.map((event) => event.eventId));
  assert.deepEqual(titles(replay.events), ["Item 4", "Item 5"]);
  assert.equal(replay.cursor, again.cursor, "an equivalent poll yields a byte-identical cursor");
  assert.ok(replay.events.every((event) => event.eventId.startsWith("feed:") && !event.eventId.includes("Item")));
  assert.ok(replay.events.every((event) => event.name === FEED_ITEM_EVENT));
});

test("novelty never depends on order or timestamps: backdated and reordered entries are delivered once", async () => {
  const first = await poll(rss([{ guid: "1", title: "One", published: "2026-03-01T00:00:00Z" }]));
  const second = await poll(rss([
    { guid: "9", title: "Nine, backdated", published: "2020-01-01T00:00:00Z" },
    { guid: "1", title: "One", published: "2026-03-01T00:00:00Z" },
  ]), { cursor: first.cursor });
  assert.deepEqual(titles(second.events), ["Nine, backdated"]);
  const third = await poll(rss([
    { guid: "1", title: "One", published: "2026-03-01T00:00:00Z" },
    { guid: "9", title: "Nine, backdated", published: "2020-01-01T00:00:00Z" },
  ]), { cursor: second.cursor });
  assert.equal(third.events.length, 0);
});

test("editing an entry keeps its identity and is not re-emitted", async () => {
  const first = await poll(items(2));
  const edited = items(2).replace("Item 2", "Item 2 (corrected)");
  const second = await poll(edited, { cursor: first.cursor });
  assert.equal(second.events.length, 0);
});

test("the same logic holds for Atom and JSON Feed", async () => {
  for (const format of ["atom", "json"] as const) {
    const first = await poll(items(3, 1, format), { arguments: { feed: "news", initialFetchLimit: 1 } });
    assert.deepEqual(titles(first.events), ["Item 3"], format);
    const second = await poll(items(4, 1, format), { cursor: first.cursor });
    assert.deepEqual(titles(second.events), ["Item 4"], format);
    assert.equal(second.events[0].data.format, format);
  }
});

test("duplicated identities inside one document are delivered once", async () => {
  const duplicated = items(1) .replace("</channel>", items(2).match(/<item>.*<\/item>(?=<item>)/u)![0].replace("</channel>", "") + "</channel>");
  const outcome = await poll(duplicated, { arguments: { feed: "news", initialFetchLimit: 10 } });
  assert.deepEqual(titles(outcome.events), ["Item 1"]);
});

test("maxEvents pages the window without duplicates and signals hasMore", async () => {
  let cursor: string | null = null;
  const delivered: string[] = [];
  const seenIds = new Set<string>();
  for (let round = 0; round < 6; round += 1) {
    const outcome = await poll(items(7), { cursor, maxEvents: 2 });
    delivered.push(...titles(outcome.events));
    for (const event of outcome.events) seenIds.add(event.eventId);
    if (!outcome.hasMore) {
      assert.equal(outcome.nextPollMs, 900_000);
      assert.equal(round, 3, "seven entries page as 2 + 2 + 2 + 1");
      cursor = outcome.cursor;
      break;
    }
    assert.equal(outcome.nextPollMs, 0, "a backlog is drained without waiting");
    cursor = outcome.cursor;
  }
  assert.deepEqual(delivered, ["Item 1", "Item 2", "Item 3", "Item 4", "Item 5", "Item 6", "Item 7"]);
  assert.equal(seenIds.size, 7);
  const idle = await poll(items(7), { cursor, maxEvents: 2 });
  assert.equal(idle.events.length, 0);
  assert.equal(idle.hasMore, false);
});

test("the cursor is canonical: equal states reached by different paths serialize identically", async () => {
  const direct = await poll(items(3));
  const stepped = await poll(items(3), { cursor: (await poll(items(2))).cursor });
  assert.equal(stepped.cursor, direct.cursor);
  assert.equal(stepped.state?.seen.length, 3);
  assert.deepEqual(stepped.state?.seen, [...(stepped.state?.seen ?? [])].sort());
  const edited = await poll(items(3).replace("Item 1", "Item 1 edited"), { cursor: direct.cursor });
  assert.equal(edited.cursor, direct.cursor, "a same-ID edit changes neither state nor bytes");
});

test("a feed larger than the seen window raises one window_overflow advisory", async () => {
  const first = await poll(items(1001));
  const advisory = first.events[0];
  assert.equal(advisory.data.possibleGap, true);
  assert.equal(advisory.data.reason, "window_overflow");
  assert.equal(advisory._meta?.["io.holon.inbox"]?.wakeClass, "record_only");
  assert.equal(gapReasons(first.events).length, 1);
  assert.equal(first.events.length, 11, "the advisory precedes the default ten-entry window");
  assert.equal(first.state?.seen.length, 1000);
  const second = await poll(items(1001), { cursor: first.cursor });
  assert.equal(gapReasons(second.events).length, 0, "the advisory is not repeated for the same state");
});

test("a cursor is bound to its feed alias and URL and must be well formed", async () => {
  const first = await poll(items(2));
  assert.equal((await rejected({ cursor: first.cursor, arguments: { feed: "other" } })).code, JsonRpcError.InvalidParams);
  const otherScope = configFor({ news: "https://feeds.test/other.xml" });
  const served = transport(() => document(items(2)));
  await assert.rejects(
    pollFeedEvents(served.api, otherScope, { cursor: first.cursor, arguments: { feed: "news" } }, () => NOW),
    (error: unknown) => error instanceof PluginRpcError && /different feed source/u.test(error.message),
  );
  for (const cursor of ["!!!", Buffer.from("{}").toString("base64url"), encodeState({ v: 1, scope, seen: "x" as unknown as string[] })]) {
    const error = await rejected({ cursor });
    assert.equal(error.code, JsonRpcError.InvalidParams);
    assert.equal((error.data as { kind?: string } | undefined)?.kind, "cursor", cursor);
  }
});

test("304 and maxEvents 0 leave the cursor untouched", async () => {
  const served = transport(() => ({ status: 304, body: "" }));
  const cursor = encodeState({ v: 1, scope, seen: [] });
  const outcome = await pollFeedEvents(served.api, config, { cursor, arguments: { feed: "news" } }, () => NOW);
  assert.equal(outcome.cursor, cursor);
  assert.equal(outcome.events.length, 0);
  const idle = transport(() => document(items(3)));
  const zero = await pollFeedEvents(idle.api, config, { maxEvents: 0, arguments: { feed: "news" } }, () => NOW);
  assert.equal(idle.calls.length, 0, "a zero budget must not fetch");
  assert.equal(zero.cursor, null);
});

test("validators from the cursor are sent as conditional headers", async () => {
  const first = await poll(items(2), {}, { etag: '"abc"', "last-modified": "Mon, 01 Jan 2024 00:00:00 GMT" });
  assert.equal(first.state?.etag, '"abc"');
  assert.equal(first.calls[0].init.headers instanceof Headers, false);
  const second = await poll(items(3), { cursor: first.cursor });
  const headers = second.calls[0].init.headers as Record<string, string>;
  assert.equal(headers["if-none-match"], '"abc"');
  assert.equal(headers["if-modified-since"], "Mon, 01 Jan 2024 00:00:00 GMT");
  assert.equal(headers.accept.includes("atom"), true);
  assert.equal(second.calls[0].url.href, "https://feeds.test/news.xml");
});

test("upstream failures are errors, never an empty source", async () => {
  const cases: Array<[ReturnType<typeof transport>, RegExp]> = [
    [transport(() => ({ status: 503, body: "later" })), /HTTP 503/u],
    [transport(() => ({ status: 200, headers: { "content-type": "text/html" }, body: "<!DOCTYPE html><html><body>login</body></html>" })), /HTML page/u],
    [transport(() => document(items(2).replace("</channel></rss>", "</rss>"))), /well-formed/u],
    [transport(() => document("")), /not a recognizable/u],
  ];
  for (const [served, pattern] of cases) {
    await assert.rejects(
      pollFeedEvents(served.api, config, { arguments: { feed: "news" } }, () => NOW),
      (error: unknown) => error instanceof PluginRpcError && pattern.test(error.message),
    );
  }
});

test("losing every known entry or emptying the feed raises a record-only gap advisory once", async () => {
  const first = await poll(items(3));
  const lost = await poll(items(3, 11), { cursor: first.cursor });
  assert.deepEqual(titles(lost.events), ["Item 11", "Item 12", "Item 13"]);
  assert.deepEqual(gapReasons(lost.events), ["anchor_lost"]);
  const advisory = lost.events.find((event) => event.data.possibleGap)!;
  assert.equal(advisory._meta?.["io.holon.inbox"]?.wakeClass, "record_only");
  const settled = await poll(items(3, 11), { cursor: lost.cursor });
  assert.equal(settled.events.length, 0, "the advisory is not repeated for the same state");
  const emptied = await poll(items(0), { cursor: lost.cursor });
  assert.deepEqual(gapReasons(emptied.events), ["feed_empty"]);
  assert.equal(emptied.events.length, 1);
  const stillEmpty = await poll(items(0), { cursor: emptied.cursor });
  assert.equal(stillEmpty.events.length, 0);
});

test("aging out of older entries while the anchor remains is not a gap", async () => {
  let body = items(3);
  const first = await poll(() => body, { arguments: { feed: "news", initialFetchLimit: 0 } });
  body = items(4, 2);
  const next = await poll(() => body, { cursor: first.cursor });
  assert.deepEqual(titles(next.events), ["Item 4", "Item 5"]);
  assert.equal(gapReasons(next.events).length, 0);
});

test("arguments are validated against the host configuration", async () => {
  const invalid = async (args: Record<string, unknown>) => (await rejected({ arguments: args }, false)).message;
  assert.match(await invalid({}), /FEED_SOURCES/u);
  assert.match(await invalid({ feed: "other" }), /FEED_SOURCES/u);
  assert.match(await invalid({ feed: "news", extra: 1 }), /Unsupported argument/u);
  assert.match(await invalid({ feed: "news", initialFetchLimit: 101 }), /initialFetchLimit/u);
  assert.match(await invalid({ feed: "news", pollIntervalSecs: 30 }), /pollIntervalSecs/u);
  assert.match(await invalid({ feed: "news", pollIntervalSecs: 0 }), /pollIntervalSecs/u);
  assert.match((await rejected({ maxEvents: -1 })).message, /maxEvents/u);
  const custom = await poll(items(1), { arguments: { feed: "news", pollIntervalSecs: 3600 } });
  assert.equal(custom.nextPollMs, 3_600_000);
});

test("event payloads and inbox hints are bounded and carry no source URL", async () => {
  const outcome = await poll(rss([{ guid: "tag:1", title: "Title", link: "https://example.test/1", published: "2026-05-06T07:08:09Z", summary: "<p>Body</p>" }]));
  const event = outcome.events[0];
  assert.equal(event.timestamp, "2026-05-06T07:08:09.000Z");
  assert.deepEqual(Object.keys(event.data).sort(), ["feed", "format", "itemId", "link", "published", "summary", "title"]);
  assert.equal(event.data.summary, "Body");
  assert.equal(event.data.feed, "news");
  const hint = event._meta?.["io.holon.inbox"];
  assert.equal(hint?.subject, "Title");
  assert.equal(hint?.wakeClass, "windowed");
  assert.ok(!JSON.stringify({ events: outcome.events, cursor: outcome.cursor }).includes("feeds.test"), "the configured source URL stays out of events and cursors");
  assert.equal(JSON.stringify(outcome.state).includes("feeds.test"), false);
});

test("paging a source that answers conditional requests with 304 still reaches every entry", async () => {
  const etag = '"v1"';
  const calls: Array<string | null> = [];
  const served = transport((_url, init) => {
    const sent = (init.headers as Record<string, string> | undefined)?.["if-none-match"] ?? null;
    calls.push(sent);
    return sent === etag ? { status: 304, body: "" } : document(items(3), { etag });
  });
  const step = (cursor: string | null) =>
    pollFeedEvents(served.api, config, { cursor, maxEvents: 1, arguments: { feed: "news" } }, () => NOW);
  const pages: Array<Awaited<ReturnType<typeof step>>> = [];
  let cursor: string | null = null;
  for (let round = 0; round < 5; round += 1) {
    const outcome = await step(cursor);
    pages.push(outcome);
    if (!outcome.hasMore) break;
    assert.equal(outcome.nextPollMs, 0);
    assert.equal(decodeState(outcome.cursor, scope)?.etag, undefined, "a validator is kept only once paging has drained");
    cursor = outcome.cursor;
  }
  assert.deepEqual(pages.map((page) => titles(page.events)), [["Item 1"], ["Item 2"], ["Item 3"]]);
  assert.deepEqual(calls, [null, null, null], "outstanding pages are requested unconditionally");
  assert.equal(decodeState(pages[2]!.cursor, scope)?.etag, etag, "the last page keeps the validator");
  const idle = await step(pages[2]!.cursor);
  assert.deepEqual(calls.slice(3), [etag]);
  assert.equal(idle.cursor, pages[2]!.cursor);
  assert.equal(idle.hasMore, false);
});

test("a source larger than the cursor window stops paging instead of replaying skipped entries", async () => {
  const first = await poll(items(1200), { maxEvents: 100, arguments: { feed: "news", initialFetchLimit: 0 } });
  assert.deepEqual(gapReasons(first.events), ["window_overflow"]);
  assert.equal(first.state?.seen.length, 1000);
  assert.equal(first.hasMore, false, "entries beyond the tracked window are not a backlog");
  assert.equal(first.nextPollMs, 900_000);
  let cursor = first.cursor;
  for (let round = 0; round < 3; round += 1) {
    const idle = await poll(items(1200), { cursor, maxEvents: 100, arguments: { feed: "news", initialFetchLimit: 0 } });
    assert.deepEqual(idle.events, []);
    assert.equal(idle.hasMore, false);
    assert.equal(idle.nextPollMs, 900_000);
    assert.deepEqual(idle.cursor, first.cursor, "a static source reaches a fixed state");
    cursor = idle.cursor;
  }
  const grown = await poll(items(1201), { cursor, maxEvents: 100, arguments: { feed: "news" } });
  assert.deepEqual(grown.events.map((event) => event.data.title), ["Item 1201"]);
});

function dated(ascending: boolean, count = 5): string {
  const list = Array.from({ length: count }, (_, index) => {
    const number = index + 1;
    // Item `count` is always the newest; it is written last or first depending on the feed's order.
    const order = ascending ? number : count + 1 - number;
    const published = new Date(Date.parse("2026-12-01T00:00:00Z") + order * 3_600_000).toISOString();
    return { guid: `tag:${number}`, title: `Item ${number}`, published };
  });
  return rss(list);
}

test("the initial window is the most recent entries in either document order", async () => {
  const newestFirst = await poll(dated(false), { arguments: { feed: "news", initialFetchLimit: 1 } });
  const oldestFirst = await poll(dated(true), { arguments: { feed: "news", initialFetchLimit: 1 } });
  const undated = await poll(items(5), { arguments: { feed: "news", initialFetchLimit: 1 } });
  assert.deepEqual(titles(newestFirst.events), ["Item 1"], "newest first by date, not by document tail");
  assert.deepEqual(titles(oldestFirst.events), ["Item 5"]);
  assert.deepEqual(titles(undated.events), ["Item 5"], "without dates the document tail is taken as most recent");
  for (const first of [newestFirst, oldestFirst, undated]) {
    assert.equal(first.state?.seen.length, 5, "the rest is marked seen");
    const source = first === undated ? items(6) : dated(first === oldestFirst, 6);
    const later = await poll(source, { cursor: first.cursor });
    assert.deepEqual(titles(later.events), ["Item 6"], "later polls still decide by identity");
  }
  const two = await poll(dated(false), { arguments: { feed: "news", initialFetchLimit: 2 } });
  assert.deepEqual(titles(two.events).sort(), ["Item 1", "Item 2"]);
});

test("an advisory and the entries share the maxEvents budget and the deferred entry is still delivered", async () => {
  const args = { feed: "news", initialFetchLimit: 1 };
  const first = await poll(items(1001), { maxEvents: 1, arguments: args });
  assert.equal(first.events.length, 1, "the poll never exceeds maxEvents");
  assert.deepEqual(gapReasons(first.events), ["window_overflow"]);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextPollMs, 0);
  const second = await poll(items(1001), { cursor: first.cursor, maxEvents: 1, arguments: args });
  assert.deepEqual(titles(second.events), ["Item 1001"]);
  assert.equal(second.hasMore, false);
  assert.equal(second.nextPollMs, 900_000);
  assert.equal(decodeState(second.cursor, scope)?.seen.length, 1000);
  const rolled = await poll(items(1001, 2), { cursor: second.cursor, maxEvents: 1, arguments: args });
  assert.deepEqual(rolled.events.map((event) => String(event.data.title) ?? event.data.reason), ["Item 1002"]);
  assert.equal(rolled.hasMore, false);
});

test("concurrent advisories each keep their record and a fully replaced source still pages to its end", async () => {
  for (const maxEvents of [1, 2]) {
    // The source holds one entry, then every identity is replaced by more entries than the
    // cursor can track, and the document stays unchanged from then on.
    let body = items(1);
    const first = await poll(() => body, { maxEvents });
    assert.equal(first.state?.seen.length, 1);
    body = items(1001, 2);

    const pages: PluginEvent[][] = [];
    let outcome = await poll(body, { cursor: first.cursor, maxEvents });
    for (let polls = 0; outcome.hasMore && polls < 1100; polls++) {
      pages.push(outcome.events);
      outcome = await poll(body, { cursor: outcome.cursor, maxEvents });
    }
    pages.push(outcome.events);

    const label = `maxEvents ${maxEvents}`;
    assert.equal(outcome.hasMore, false, `${label}: the static source stops paging`);
    assert.equal(outcome.nextPollMs, 900_000);
    assert.equal(pages.length, Math.ceil(2 / maxEvents) + Math.ceil(1000 / maxEvents));
    for (const page of pages) assert.ok(page.length <= maxEvents, `${label}: a page never exceeds the budget`);
    assert.deepEqual(gapReasons(pages.flat()), ["window_overflow", "anchor_lost"]);
    assert.deepEqual(pages[0].map((event) => event.data.title ?? event.data.reason),
      maxEvents === 1 ? ["window_overflow"] : ["window_overflow", "anchor_lost"]);
    const delivered = titles(pages.flat());
    assert.equal(delivered.length, 1000, `${label}: every tracked entry is delivered`);
    assert.equal(new Set(delivered).size, 1000, `${label}: no entry is delivered twice`);
    assert.equal(decodeState(outcome.cursor, scope)?.gaps?.length, 2);

    const settled = await poll(body, { cursor: outcome.cursor, maxEvents });
    assert.equal(settled.events.length, 0, "neither advisory is repeated for the same state");
    assert.equal(settled.hasMore, false);
  }
});
