import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { NAME, kinds, pollEvents, type Kind, type Mailbox } from "../src/events";
import { Gmail } from "../src/gmail";
import { Graph } from "../src/graph";
import { Imap } from "../src/imap";
import { PageStore } from "../src/poll_share";
import { type JmapSync, type Json, type Page, type Provider } from "../src/provider";
import { createServer, runStdio } from "../src/server";

const message = (id: string, from = "Sender <sender@example.org>") => ({
  messageId: id, from, subject: `subject ${id}`, snippet: "preview", date: "2026-12-01T00:00:00.000Z",
});

// A controlled mailbox whose provider records every poll and answers from `pages`.
function controlled(kind: Kind, pages: (state: Json | undefined, index: number) => Page | Promise<Page>, extra: Partial<Mailbox> = {}) {
  const polls: { state: Json | undefined; initial: number; maxEvents: number; sync: JmapSync | undefined }[] = [];
  const provider: Provider = {
    async poll(state, initial, maxEvents, sync) {
      const index = polls.length;
      polls.push({ state, initial, maxEvents, sync });
      return pages(state, index);
    },
    async inspect(messageId) { return { messageId }; },
    async body() { return ""; },
    async download() { return Buffer.alloc(0); },
  };
  const box: Mailbox = { kind, mailbox: "INBOX", scope: `scope-${kind}`, provider, ...extra };
  return { box, polls };
}

function server(source: Mailbox | (() => Mailbox), now = () => Date.UTC(2026, 11, 8), kind: Kind = typeof source === "function" ? source().kind : source.kind) {
  const factory = typeof source === "function" ? source : () => source;
  const handle = createServer({ PATH: process.env.PATH }, factory, now);
  const call = (value: object): Promise<any> => handle(value) as Promise<any>;
  const poll = (args: object = {}, rest: object = {}) =>
    call({ jsonrpc: "2.0", id: 1, method: "events/poll", params: { name: NAME, arguments: { provider: kind, ...args }, maxEvents: 100, ...rest } });
  return { handle: call, poll };
}
const tool = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "read_message_body", arguments: { messageId: "m1" } } });
const ids = (result: any) => {
  assert.equal(result.error, undefined, JSON.stringify(result.error));
  return result.result.events.map((event: any) => event.data.messageId);
};

const page = (state: Json, ...messages: object[]): Page => ({ messages: messages as Page["messages"], state, hasMore: false });

for (const kind of kinds) {
  test(`${kind}: ten concurrent equivalent requests share one provider poll`, async () => {
    const { box, polls } = controlled(kind, () => page({ checkpoint: "s1" }, message("m1"), message("m2")));
    const { poll } = server(box);
    const results = await Promise.all(Array.from({ length: 10 }, () => poll()));
    for (const result of results) {
      assert.equal(result.error, undefined);
      assert.deepEqual(ids(result), ["m1", "m2"]);
      assert.deepEqual(result.result, { ...results[0].result, events: results[0].result.events });
    }
    assert.equal(polls.length, 1);
  });
}

test("A request inside the TTL replays the page; after expiry new mail is visible", async () => {
  let time = 1_000_000;
  const { box, polls } = controlled("gmail", () => page({ checkpoint: "s1" }, message(`m${polls.length}`)));
  const { poll } = server(box, () => time);
  const first = await poll();
  time += 1_500;
  const inside = await poll();
  assert.deepEqual(ids(inside), ids(first));
  assert.equal(polls.length, 1, "a staggered equivalent request within the TTL is a hit");
  time += 1_000;
  const after = await poll();
  assert.deepEqual(ids(after), ["m2"], "the expired page shows mail that arrived since");
  assert.equal(polls.length, 2, "an expired page is fetched again");
});

test("Different filters on the same page stay independent and reject each other's cursors", async () => {
  const { box, polls } = controlled("graph", () => page({ checkpoint: "s1" }, message("a", "A <a@example.org>"), message("b", "B <b@example.org>")));
  const { poll } = server(box);
  const [all, onlyA, onlyB] = await Promise.all([
    poll(), poll({ addressAllowlist: ["a@example.org"] }), poll({ addressAllowlist: ["B@Example.org"] }),
  ]);
  assert.deepEqual(ids(all), ["a", "b"]);
  assert.deepEqual(ids(onlyA), ["a"]);
  assert.deepEqual(ids(onlyB), ["b"]);
  assert.equal(polls.length, 1);
  assert.notEqual(onlyA.result.cursor, onlyB.result.cursor);
  const crossed = await poll({ addressAllowlist: ["b@example.org"] }, { cursor: onlyA.result.cursor });
  assert.equal(crossed.error.code, -32602);
  assert.match(crossed.error.message, /different account, mailbox, or filter/);
  assert.equal(polls.length, 1, "a rejected cursor never reaches the provider");
});

test("Different previous states, paging and upstream limits are never merged", async () => {
  const { box, polls } = controlled("imap", state => state
    ? page({ checkpoint: "s2" }, message("next"))
    : { ...page({ checkpoint: "s1" }, message("first")), hasMore: true });
  const { poll } = server(box);
  const first = await poll();
  assert.equal(first.result.hasMore, true);
  assert.equal(first.result.nextPollMs, 0);
  const [second, again] = await Promise.all([poll({}, { cursor: first.result.cursor }), poll()]);
  assert.deepEqual(ids(second), ["next"]);
  assert.deepEqual(ids(again), ["first"]);
  assert.deepEqual(polls.map(call => call.state), [undefined, { checkpoint: "s1" }]);
  const [small, few, none] = await Promise.all([
    poll({ initialFetchLimit: 5 }), poll({}, { maxEvents: 1 }), poll({ initialFetchLimit: 25 }, { maxEvents: 100 }),
  ]);
  assert.ok(small.result && few.result && none.result);
  assert.deepEqual(polls.slice(2).map(call => [call.initial, call.maxEvents]), [[5, 100], [25, 1]]);
});

test("JMAP sync modes and windows are part of the key; other providers refuse them", async () => {
  const { box, polls } = controlled("jmap", () => page({ checkpoint: "s1" }, message("m1")), { endpoint: "https://mail.example/jmap" });
  const { poll } = server(box);
  const [auto, changes, narrow, wide] = await Promise.all([
    poll(), poll({ syncMode: "changes" }), poll({ syncMode: "polling", pollingWindow: 10 }), poll({ syncMode: "polling", pollingWindow: 25 }),
  ]);
  for (const result of [auto, changes, narrow, wide]) assert.deepEqual(ids(result), ["m1"]);
  assert.deepEqual(polls.map(call => call.sync), [
    { syncMode: "auto", pollingWindow: 25 }, { syncMode: "changes", pollingWindow: 25 },
    { syncMode: "polling", pollingWindow: 10 }, { syncMode: "polling", pollingWindow: 25 },
  ]);
  const other = controlled("jmap", () => page({ checkpoint: "s1" }), { endpoint: "https://mail.example/jmap" });
  const { poll: pollOther } = server(other.box);
  const [endpoint, badMode] = await Promise.all([
    poll({ endpoint: "https://mail.example/other" }), poll({ syncMode: "idle" }),
  ]);
  assert.equal(endpoint.error.code, -32602);
  assert.equal(badMode.error.code, -32602);
  await pollOther();
  assert.equal(other.polls.length, 1, "a second account instance has its own store");
  assert.equal(polls.length, 4);
});

test("Accounts, mailboxes and credential scopes sharing one store stay separate", async () => {
  const store = new PageStore(() => 1);
  const { box, polls } = controlled("gmail", () => page({ n: polls.length }, message("m1")), { scope: "account-a" });
  box.pages = store;
  const { box: twin } = controlled("gmail", () => page({ n: 9 }, message("m1")), { scope: "account-b" });
  twin.pages = store;
  const otherMailbox = { ...box, mailbox: "Work", pages: store, provider: { ...box.provider } };
  const params = { name: NAME, arguments: { provider: "gmail" }, maxEvents: 100 };
  const [a, b, work] = await Promise.all([pollEvents(box, params), pollEvents(twin, params), pollEvents(otherMailbox, params)]);
  const received = (result: { events: { data: { messageId: string } }[] }) => result.events.map(event => event.data.messageId);
  assert.deepEqual([a, b, work].map(received), [["m1"], ["m1"], ["m1"]]);
  assert.equal(polls.length, 2, "the account mailbox and its folder read separately");
});

test("A failed poll reaches every waiter and is retried instead of cached", async () => {
  let fail = true;
  const { box, polls } = controlled("gmail", () => {
    if (fail) return Promise.reject(new Error("upstream down"));
    return page({ checkpoint: "ok" }, message("m1"));
  });
  const { poll } = server(box);
  const failed = await Promise.all(Array.from({ length: 10 }, () => poll()));
  for (const result of failed) {
    assert.equal(result.error.code, -32603);
    assert.equal(result.error.message, "Internal email plugin error.");
  }
  assert.equal(polls.length, 1, "the failure is shared too");
  fail = false;
  assert.deepEqual(ids(await poll()), ["m1"]);
  assert.equal(polls.length, 2);
  assert.deepEqual(ids(await poll()), ["m1"]);
  assert.equal(polls.length, 2, "the successful retry is shared");
});

test("A page that fails validation is not cached", async () => {
  let broken = true;
  const { box, polls } = controlled("graph", () => page({ checkpoint: "s1" }, broken ? message("bad\u0001id") : message("good")));
  const { poll } = server(box);
  const bad = await poll();
  assert.equal(bad.error.code, -32000);
  assert.match(bad.error.message, /invalid message ID/);
  broken = false;
  assert.deepEqual(ids(await poll()), ["good"]);
  assert.equal(polls.length, 2);
  const over = controlled("imap", () => ({ ...page({ checkpoint: "s1" }, message("a"), message("b")), hasMore: true }));
  const { poll: pollOver } = server(over.box);
  const limited = await pollOver({}, { maxEvents: 1 });
  assert.match(limited.error.message, /exceeded the poll event limit/);
});

test("Cancelling one waiter leaves the shared request and other waiters intact", async () => {
  const { box, polls } = controlled("jmap", () => new Promise<Page>(resolve => setTimeout(() => resolve(page({ checkpoint: "s1" }, message("m1"))), 20)));
  const store = new PageStore();
  box.pages = store;
  const controller = new AbortController();
  const read = (signal?: AbortSignal) =>
    store.load("k", () => box.provider.poll(undefined, 25, 100, { syncMode: "auto", pollingWindow: 25 }), signal);
  const leaving = read(controller.signal);
  const staying = Promise.all([read(), read(), read()]);
  controller.abort();
  const cancelled = read(controller.signal);
  await assert.rejects(leaving, /cancelled/);
  await assert.rejects(cancelled, /cancelled/);
  const [one, two, three] = await staying;
  assert.equal(one, two);
  assert.equal(two, three);
  assert.ok(Object.isFrozen(one) && Object.isFrozen(one.messages) && Object.isFrozen(one.messages[0]), "the shared page is immutable");
  assert.equal(polls.length, 1);
  assert.equal(await read(), one, "the page stays cached for later callers");
  assert.equal(polls.length, 1);
});

test("Capacity evicts the oldest pages and oversized pages are never kept", async () => {
  const load = (store: PageStore, key: string, value: string, calls: string[]) =>
    store.load(key, async () => { calls.push(key); return page({ value }, message("m1")); });
  const calls: string[] = [];
  const bounded = new PageStore(() => 5, { maxEntries: 2 });
  await load(bounded, "a", "a", calls);
  await load(bounded, "b", "b", calls);
  await load(bounded, "c", "c", calls);
  await load(bounded, "a", "a2", calls);
  await load(bounded, "c", "c", calls);
  assert.deepEqual(calls, ["a", "b", "c", "a"], "the oldest entry is evicted, the newest is kept");
  const big: string[] = [];
  const narrow = new PageStore(() => 5, { maxPageBytes: 200 });
  await load(narrow, "big", "x".repeat(500), big);
  await load(narrow, "big", "x".repeat(500), big);
  await load(narrow, "small", "s", big);
  await load(narrow, "small", "s", big);
  assert.deepEqual(big, ["big", "big", "small"], "a page over the byte limit bypasses the cache; smaller pages are kept");
  const budget: string[] = [];
  const tight = new PageStore(() => 5, { maxBytes: 300 });
  await load(tight, "p", "y".repeat(60), budget);
  await load(tight, "q", "z".repeat(60), budget);
  await load(tight, "q", "z".repeat(60), budget);
  await load(tight, "p", "y".repeat(60), budget);
  assert.deepEqual(budget, ["p", "q", "p"], "the newest entry stays and the oldest is evicted to keep the byte budget");
  const disabled = new PageStore(() => 5, { maxEntries: 0 });
  const none: string[] = [];
  await load(disabled, "d", "d", none);
  await load(disabled, "d", "d", none);
  assert.deepEqual(none, ["d", "d"]);
});

test("After the cache is dropped a cursor re-reads from its own position", async () => {
  const { box, polls } = controlled("imap", state => page({ checkpoint: state ? "s2" : "s1" }, message(state ? "second" : "first")));
  const { poll } = server(box);
  const first = await poll();
  box.pages!.clear();
  const again = await poll({}, { cursor: first.result.cursor });
  assert.deepEqual(ids(again), ["second"]);
  assert.deepEqual(polls.map(call => call.state), [undefined, { checkpoint: "s1" }]);
  box.pages!.evict("unknown-key");
  const third = await poll({}, { cursor: again.result.cursor });
  assert.deepEqual(ids(third), ["second"]);
  assert.equal(polls.length, 3);
});

test("maxEvents=0 reads nothing and keeps the cursor", async () => {
  const { box, polls } = controlled("gmail", () => page({ checkpoint: "s1" }, message("m1")));
  const { poll } = server(box);
  const first = await poll();
  assert.equal(polls.length, 1);
  const zero = await poll({}, { maxEvents: 0, cursor: first.result.cursor });
  assert.deepEqual(zero.result, { resultType: "complete", events: [], cursor: first.result.cursor, hasMore: false, nextPollMs: 60_000 });
  assert.equal(polls.length, 1, "a zero limit never reads, even with a valid cursor");
  const invalid = await poll({}, { maxEvents: 0, cursor: "not-a-cursor" });
  assert.equal(invalid.error.code, -32602);
  assert.equal(polls.length, 1);
});

test("The stdio server answers concurrent polls with one upstream request", async () => {
  const { box, polls } = controlled("jmap", () => page({ checkpoint: "s1" }, message("m1")));
  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  output.on("data", chunk => { text += chunk; });
  const done = runStdio(input, output, createServer({ PATH: process.env.PATH }, () => box));
  input.end(Array.from({ length: 10 }, (_, id) => JSON.stringify({ jsonrpc: "2.0", id, method: "events/poll", params: { name: NAME, arguments: { provider: "jmap" }, maxEvents: 100 } })).join("\n") + "\n");
  await done;
  const lines = text.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(lines.length, 10);
  assert.deepEqual(lines.map(line => line.id), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  for (const line of lines) assert.deepEqual(line.result?.events.map((event: any) => event.data.messageId), ["m1"], text);
  assert.equal(polls.length, 1);
});

test("One server keeps one account instance; tools stay exclusive", async () => {
  const source = controlled("gmail", () => page({ checkpoint: "s1" }, message("m1")));
  let built = 0;
  const { handle, poll } = server(() => { built++; return source.box; }, undefined, source.box.kind);
  const polls = await Promise.all([poll(), poll(), poll()]);
  for (const result of polls) assert.deepEqual(ids(result), ["m1"]);
  assert.equal(source.polls.length, 1);
  assert.equal(built, 1, "the provider instance is built once per account");
  await handle(tool(4));
  assert.equal(built, 1, "tools use the same account instance");

  let release!: () => void;
  const slow = controlled("gmail", () => new Promise<Page>(resolve => { release = () => resolve(page({ checkpoint: "s1" }, message("m1"))); }));
  const busy = server(slow.box);
  const pending = busy.poll();
  assert.match(JSON.stringify(await busy.handle(tool(5))), /already in progress/);
  release();
  assert.deepEqual(ids(await pending), ["m1"]);
  assert.doesNotMatch(JSON.stringify(await busy.handle(tool(6))), /already in progress/);
});

// The real providers over simulated upstreams: ten equivalent polls cost exactly
// what one poll costs. Protocol requests per poll are not the sharing count.
const receivedOn = (day: number) => `2026-03-${String(day).padStart(2, "0")}T07:00:00Z`;

test("Gmail makes one upstream round for ten equivalent polls", async () => {
  const b64 = (value: string) => Buffer.from(value).toString("base64url");
  const run = async (requests: string[]) => {
    const provider = new Gmail("gmail-fake-secret", "INBOX", async (input, init) => {
      assert.equal(init?.redirect, "error");
      const path = new URL(String(input)).pathname.replace("/gmail/v1/users/me/", "");
      requests.push(path.split("/")[0]);
      if (path === "labels") return Response.json({ labels: [{ id: "Label_1", name: "INBOX" }] });
      if (path === "profile") return Response.json({ historyId: "100" });
      if (path === "messages") return Response.json({ messages: [{ id: "m1" }] });
      return Response.json({
        id: "m1", threadId: "t1", snippet: "preview", internalDate: "1700000000000",
        payload: { mimeType: "text/plain", headers: [{ name: "From", value: "A <a@example.org>" }], body: { size: 0, data: b64("") } },
      });
    });
    const { poll } = server({ kind: "gmail", mailbox: "INBOX", scope: "gmail-account", provider });
    const results = await Promise.all(Array.from({ length: 10 }, () => poll()));
    for (const result of results) assert.deepEqual(ids(result), ["m1"]);
  };
  const single: string[] = [];
  const shared: string[] = [];
  await run(shared);
  await run(single);
  assert.ok(single.length > 0);
  assert.deepEqual(shared, single);
});

test("Graph makes one upstream round for ten equivalent polls", async () => {
  const run = async () => {
    const requests: string[] = [];
    const provider = new Graph("graph-fake-secret", "INBOX", async (input, init) => {
      assert.equal(init?.redirect, "error");
      const url = new URL(String(input));
      requests.push(url.pathname);
      const keyed = "https://graph.microsoft.com/v1.0/me/mailfolders('folder%2Bid%2F%3D')/messages/delta";
      if (url.pathname === "/v1.0/me/mailFolders/inbox") return Response.json({ id: "folder+id/=" });
      if (url.searchParams.get("changeType") === "created") {
        return Response.json({ value: [{ id: "m1", receivedDateTime: receivedOn(20) }], "@odata.nextLink": `${keyed}?$skiptoken=base-next` });
      }
      if (url.searchParams.get("$skiptoken") === "base-next") {
        return Response.json({ value: [], "@odata.deltaLink": `${keyed}?$deltatoken=round%2B1` });
      }
      if (url.pathname.endsWith("/attachments")) return Response.json({ value: [] });
      const [, id] = /^\/v1\.0\/me\/messages\/([^/]+)$/.exec(url.pathname) ?? [];
      assert.ok(id, `unexpected Graph request ${url.pathname}`);
      return Response.json({ id, subject: "subject", receivedDateTime: receivedOn(20) });
    });
    const { poll } = server({ kind: "graph", mailbox: "INBOX", scope: "graph-account", provider });
    const first = await Promise.all(Array.from({ length: 10 }, () => poll()));
    const afterFirst = requests.length;
    const second = await Promise.all(Array.from({ length: 10 }, () => poll({}, { cursor: first[0].result.cursor })));
    for (const result of first) assert.deepEqual([ids(result), result.result.hasMore], [[], true], "the baseline is buffered");
    for (const result of second) assert.deepEqual(ids(result), ["m1"], "the next cursor emits it");
    assert.deepEqual(new Set(first.map(result => result.result.cursor)).size, 1);
    assert.deepEqual(new Set(second.map(result => result.result.cursor)).size, 1);
    assert.notEqual(first[0].result.cursor, second[0].result.cursor);
    assert.ok(afterFirst < requests.length, "the next cursor reads upstream again");
    return requests;
  };
  const shared = await run();
  const single = await run();
  assert.ok(single.length > 0);
  assert.deepEqual(shared, single);
});

test("IMAP opens one connection for ten equivalent polls", async () => {
  const run = async (connections: number[]) => {
    const create = () => {
      connections.push(1);
      return {
        on() {}, async connect() {}, close() {},
        mailbox: { uidValidity: 10n, uidNext: 5 },
        async getMailboxLock(_name: string, options: { readOnly: boolean }) {
          assert.equal(options.readOnly, true);
          return { release() {} };
        },
        async search({ uid }: { uid: string }) {
          const [start, end] = uid.split(":").map(Number);
          return [2, 4].filter(id => id >= start && id <= end);
        },
        async fetchAll(uids: number[]) { return uids.map(uid => ({ uid, envelope: { subject: String(uid) } })); },
      } as any;
    };
    const provider = new Imap({}, "INBOX", create);
    const { poll } = server({ kind: "imap", mailbox: "INBOX", scope: "imap-account", provider });
    const results = await Promise.all(Array.from({ length: 10 }, () => poll()));
    for (const result of results) assert.deepEqual(ids(result), ["10:2", "10:4"]);
  };
  const single: number[] = [];
  const shared: number[] = [];
  await run(shared);
  await run(single);
  assert.equal(single.length, 1);
  assert.deepEqual(shared, single);
});
