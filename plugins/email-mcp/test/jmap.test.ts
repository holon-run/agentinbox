import assert from "node:assert/strict";
import test from "node:test";
import { Jmap } from "../src/jmap";
import { pollEvents } from "../src/events";
import { outboundPolicy, send, type submit } from "../src/outbound";
import type { Json } from "../src/provider";

const SESSION = "https://mail.example.test/.well-known/jmap";
const ENDPOINT = "https://mail.example.test/jmap/api";
const DOWNLOAD = "https://mail.example.test/download/{accountId}/{blobId}/{name}?type={type}";
const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const TOKEN = "mock-oauth-value";
const ACCOUNT = "acct1";
const ATTACHMENT = { blobId: "blob1", name: "../a&b.txt", type: "text/plain", size: 3 };

function harness() {
  const steps: ((url: URL, init: RequestInit) => Response)[] = [];
  // requestJson deliberately hides exceptions thrown by the transport. Retain
  // assertion diagnostics outside it so a failed assertion cannot pass a test.
  let assertion: unknown;
  const fetcher: typeof fetch = async (input, init) => {
    try {
      const step = steps.shift();
      assert.ok(step, "unexpected fetch");
      assert.ok(input instanceof URL);
      assert.ok(init);
      assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${TOKEN}`);
      assert.equal(init.redirect, "error");
      return step(input, init);
    } catch (error) {
      assertion ??= error;
      throw error;
    }
  };
  return {
    fetcher,
    session(overrides: Json = {}) {
      steps.push((url, init) => {
        assert.equal(init.method, "GET");
        assert.equal(url.href, SESSION);
        return Response.json({
          capabilities: { [CORE]: { maxObjectsInGet: 1 }, [MAIL]: {} },
          accounts: { [ACCOUNT]: { accountCapabilities: { [MAIL]: {} } } },
          primaryAccounts: { [MAIL]: ACCOUNT },
          apiUrl: ENDPOINT,
          downloadUrl: DOWNLOAD,
          ...overrides,
        });
      });
    },
    call(method: string, result: Json, argsCheck?: (args: Json) => void, responseMethod = method) {
      steps.push((url, init) => {
        assert.equal(init.method, "POST");
        assert.equal(url.href, ENDPOINT);
        assert.equal(new Headers(init.headers).get("content-type"), "application/json");
        const { using, methodCalls } = JSON.parse(String(init.body));
        assert.deepEqual(using, [CORE, MAIL]);
        assert.equal(methodCalls.length, 1);
        const [[actualMethod, args, callId]] = methodCalls;
        assert.equal(actualMethod, method);
        assert.equal(args.accountId, ACCOUNT);
        argsCheck?.(args);
        return Response.json({ methodResponses: [[responseMethod, { accountId: ACCOUNT, ...result }, callId]] });
      });
    },
    bytes(body: string, blobId = "blob1") {
      steps.push((url, init) => {
        assert.equal(init.method, "GET");
        assert.equal(url.href, `https://mail.example.test/download/acct1/${blobId}/attachment?type=application%2Foctet-stream`);
        return new Response(body);
      });
    },
    done() {
      if (assertion) throw assertion;
      assert.equal(steps.length, 0, "queued requests were not sent");
    },
  };
}

function message(id: string) {
  return {
    id, threadId: "thread1", from: [{ email: "sender@example.test", name: "Sender" }],
    to: [{ email: "inbox@example.test" }], cc: null, subject: "hello", receivedAt: "2026-01-02T03:04:05Z",
    preview: "Short preview", attachments: [ATTACHMENT], bodyValues: { "secret-body": { value: "Not event data" } },
  };
}

function inbox(mock: ReturnType<typeof harness>) {
  mock.call("Mailbox/get", { list: [{ id: "inbox1", name: "Localized Inbox", role: "inbox" }] });
}

test("JMAP reply headers are retrieved only for a matching mailbox", async () => {
  const mock = harness();
  const api = new Jmap(TOKEN, "INBOX", { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: mock.fetcher });
  const headers = [{ name: "Message-ID", value: " <parent@example.test>" }];
  for (const folder of ["inbox1", "other"]) {
    mock.call("Email/get", { list: [{ id: "m", mailboxIds: { [folder]: true }, headers }], notFound: [] });
    inbox(mock);
  }
  assert.deepEqual((await api.replySource("m")).headers, headers);
  await assert.rejects(api.replySource("m"));
  mock.done();
});

test("JMAP named headers preserve reply threading and outbound validation when headers is absent", async () => {
  const mock = harness();
  const provider = new Jmap(TOKEN, "INBOX", { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: mock.fetcher });
  const policy = outboundPolicy({
    EMAIL_SMTP_HOST: "smtp.example.test", EMAIL_SMTP_USERNAME: "me", EMAIL_SMTP_PASSWORD: "synthetic",
    EMAIL_SMTP_FROM: "me@example.test",
    EMAIL_OUTBOUND_POLICY: JSON.stringify({ tools: ["reply_text"], recipients: ["peer@example.test"] }),
  });
  const sent: Parameters<typeof submit>[1][] = [];
  const reply = (overrides: Json) => {
    const raw = {
      "header:Message-ID": " <parent@example.test>", "header:References": null,
      "header:In-Reply-To": " <root@example.test>", "header:Subject": " Topic",
      "header:From": " other@example.test", "header:Reply-To": " peer@example.test",
    };
    const item = { id: "m~1", mailboxIds: { inbox1: true }, ...raw, ...overrides };
    mock.call("Email/get", { list: [item], notFound: [] }, args => {
      for (const key of Object.keys(raw)) assert.ok((args.properties as string[]).includes(key));
    });
    inbox(mock);
    return send(policy, "reply_text", { messageId: item.id, text: "Thanks" },
      () => ({ kind: "jmap", mailbox: "INBOX", scope: "test", provider }),
      async (_, letter) => { sent.push(letter); });
  };
  await reply({});
  assert.equal(sent[0].to, "peer@example.test");
  assert.equal(sent[0].subject, "Re: Topic");
  assert.equal(sent[0].inReplyTo, "<parent@example.test>");
  assert.deepEqual(sent[0].references, ["<root@example.test>", "<parent@example.test>"]);
  await reply({ "header:Reply-To": null, "header:From": " peer@example.test", "header:References": " <ref@example.test>" });
  assert.deepEqual(sent[1].references, ["<ref@example.test>", "<parent@example.test>"]);
  await assert.rejects(reply({ "header:Reply-To": null }), /recipient is not authorized/);
  await assert.rejects(reply({ "header:Reply-To": ["peer@example.test"] }));
  await assert.rejects(reply({ "header:Message-ID": null }));
  await assert.rejects(reply({ "header:Subject": "Topic\r\nCc: other@example.test" }));
  await assert.rejects(reply({ headers: [{ name: "From", value: "invalid" }] }));
  await assert.rejects(reply({ mailboxIds: { other: true } }));
  assert.equal(sent.length, 2);
  mock.done();
});

test("JMAP shared inboxes accept explicit tilde IDs; POST-only delivery needs no download URL", async () => {
  const mock = harness();
  const options = { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: mock.fetcher };
  const folder = "mbx_1~inbox";
  const boxes = () => mock.call("Mailbox/get", { list: [folder, "mbx_2~inbox"].map(id => ({ id, role: "inbox" })) });
  boxes();
  await assert.rejects(new Jmap(TOKEN, "INBOX", options).poll(undefined, 1, 1), /ambiguous/);
  const api = new Jmap(TOKEN, folder, options);
  const blobId = "att~att_x";
  const item = { ...message("msg~1"), attachments: [{ ...ATTACHMENT, blobId }] };
  boxes();
  mock.call("Email/query", { ids: [item.id], position: 0, queryState: "q", canCalculateChanges: false },
    args => assert.deepEqual(args.filter, { inMailbox: folder }));
  const get = () => mock.call("Email/get", { list: [item], notFound: [] });
  get();
  const page = await api.poll(undefined, 1, 1);
  assert.equal(page.messages[0].messageId, item.id);
  const [attachment] = page.messages[0].attachments!;
  assert.equal(attachment.size, 3);
  await assert.rejects(api.download(item.id, attachment, 3), /URL is not configured/);
  const configured = new Jmap(TOKEN, folder, { ...options, downloadUrl: DOWNLOAD });
  get();
  mock.bytes("abc", blobId);
  assert.deepEqual(await configured.download(item.id, attachment, 3), Buffer.from("abc"));
  for (const bad of ["a~/b", "a~%2f", "a~ b", "a~?b", "a~#b", "~".repeat(256)]) {
    await assert.rejects(api.inspect(bad), /Invalid JMAP message ID/);
  }
  mock.done();
});

test("JMAP POST-only mailbox uses server query state and drains limited event pages without replaying the delta", async () => {
  const mock = harness();
  const create = () => new Jmap(TOKEN, "INBOX", { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: mock.fetcher });
  let provider = create();
  inbox(mock);
  mock.call("Email/query", { ids: [], position: 0, queryState: "q0", canCalculateChanges: true }, (args) => {
    assert.equal(args.limit, 25);
    assert.deepEqual(args.filter, { inMailbox: "inbox1" });
    assert.deepEqual(args.sort, [{ property: "receivedAt", isAscending: false }]);
  });
  const baseline = await provider.poll(undefined, 0, 2);
  assert.deepEqual(baseline.messages, []);

  inbox(mock);
  mock.call("Email/queryChanges", {
    oldQueryState: "q0", newQueryState: "q1", removed: ["old"], added: [
      { id: "third", index: 4 }, { id: "first", index: 0 }, { id: "second", index: 2 },
    ],
  }, (args) => {
    assert.equal(args.sinceQueryState, "q0");
    assert.equal(args.maxChanges, 1_000);
    assert.deepEqual(args.filter, { inMailbox: "inbox1" });
    assert.deepEqual(args.sort, [{ property: "receivedAt", isAscending: false }]);
  });
  mock.call("Email/get", { list: [message("second"), message("first")], notFound: [] }, (args) => {
    assert.deepEqual(args.ids, ["first", "second"]);
    assert.ok(Array.isArray(args.properties));
    assert.ok(!args.properties.includes("bodyValues"));
  });
  const first = await provider.poll(baseline.state, 0, 2);
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.messages.map((item) => item.messageId), ["first", "second"]);
  const normalized = first.messages[0];
  assert.equal(normalized.threadId, "thread1");
  assert.equal(normalized.from, "sender@example.test");
  assert.deepEqual(normalized.to, ["inbox@example.test"]);
  assert.equal(normalized.date, "2026-01-02T03:04:05Z");
  assert.equal(normalized.snippet, "Short preview");
  assert.equal(normalized.attachments?.[0]?.filename, "../a&b.txt");
  assert.doesNotMatch(JSON.stringify(normalized), /blob1|secret-body|Not event data/);
  assert.doesNotMatch(JSON.stringify(first.state), /mock-oauth-value|https:/);

  provider = create();
  inbox(mock);
  mock.call("Email/get", { list: [], notFound: ["third"] }, (args) => assert.deepEqual(args.ids, ["third"]));
  const second = await provider.poll(JSON.parse(JSON.stringify(first.state)), 0, 2);
  assert.deepEqual(second.messages, []);
  assert.equal(second.hasMore, false);

  inbox(mock);
  mock.call("Email/queryChanges", { oldQueryState: "q1", newQueryState: "q1", added: [], removed: [] }, (args) => {
    assert.equal(args.sinceQueryState, "q1");
  });
  assert.deepEqual((await provider.poll(second.state, 0, 2)).messages, []);
  mock.done();
});

test("JMAP discovers the primary mail account; the initial snapshot observes query and Email/get limits", async () => {
  const mock = harness();
  mock.session();
  const provider = new Jmap(TOKEN, "Archive", { endpoint: SESSION, fetcher: mock.fetcher });
  const archive = () => mock.call("Mailbox/get", { list: [{ id: "archive1", name: "Archive" }] });
  archive();
  mock.call("Email/query", {
    ids: ["newest"], limit: 1, position: 0, queryState: "snap", canCalculateChanges: true,
  }, (args) => {
    assert.equal(args.limit, 3);
    assert.deepEqual(args.filter, { inMailbox: "archive1" });
  });
  mock.call("Email/query", { ids: ["newer", "new"], position: 1, queryState: "snap", canCalculateChanges: true }, (args) => {
    assert.equal(args.limit, 2);
    assert.equal(args.position, 1);
  });
  mock.call("Email/get", { list: [message("newest")], notFound: [] }, (args) => assert.deepEqual(args.ids, ["newest"]));
  mock.call("Email/get", { list: [message("newer")], notFound: [] }, (args) => assert.deepEqual(args.ids, ["newer"]));
  const first = await provider.poll(undefined, 3, 2, { syncMode: "auto", pollingWindow: 3 });
  assert.deepEqual(first.messages.map((item) => item.messageId), ["newest", "newer"]);
  assert.equal(first.hasMore, true);
  archive();
  mock.call("Email/get", { list: [message("new")], notFound: [] }, (args) => assert.deepEqual(args.ids, ["new"]));
  const rest = await provider.poll(first.state, 3, 2);
  assert.deepEqual(rest.messages.map((item) => item.messageId), ["new"]);
  assert.equal(rest.hasMore, false);
  mock.done();
});

test("JMAP rejects malformed, wrong-mailbox, expired and oversized delta cursors without falling back to baseline", async () => {
  const mock = harness();
  const provider = new Jmap(TOKEN, "INBOX", { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: mock.fetcher });
  await assert.rejects(() => provider.poll({}, 0, 1), /Invalid JMAP cursor/);
  inbox(mock);
  mock.call("Email/query", { ids: [], position: 0, queryState: "q0", canCalculateChanges: true });
  const { state } = await provider.poll(undefined, 0, 1);
  mock.call("Mailbox/get", { list: [{ id: "different", name: "Archive" }] });
  const other = new Jmap(TOKEN, "Archive", { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: mock.fetcher });
  await assert.rejects(() => other.poll(state, 0, 1), /Invalid JMAP cursor/);

  for (const [type, message] of [
    ["invalidArguments", /invalid or expired/],
    ["tooManyChanges", /change limit exceeded/],
  ] as const) {
    inbox(mock);
    mock.call("Email/queryChanges", { type, description: TOKEN }, undefined, "error");
    await assert.rejects(() => provider.poll(state, 0, 1), (error: Error) => {
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, /mock-oauth-value/);
      return true;
    });
  }
  inbox(mock);
  mock.call("Email/queryChanges", { oldQueryState: "not-q0", newQueryState: "q1", removed: [], added: [] });
  await assert.rejects(() => provider.poll(state, 0, 1), /Invalid JMAP cursor/);
  inbox(mock);
  mock.call("Email/queryChanges", {
    oldQueryState: "q0", newQueryState: "q1", removed: [],
    added: Array.from({ length: 140 }, (_, index) => ({ id: `${index}-${"a".repeat(250)}`, index })),
  });
  await assert.rejects(() => provider.poll(state, 0, 1), /cursor exceeds the size limit/);
  mock.done();
});

test("JMAP auto snapshots a window without backfill and drains new arrivals across restarts", async () => {
  const mock = harness();
  const poll = (cursor?: string, extra: Json = {}) => pollEvents({
    kind: "jmap", mailbox: "INBOX", scope: "mail",
    provider: new Jmap(TOKEN, "INBOX", { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: mock.fetcher }),
  }, { arguments: { provider: "jmap", initialFetchLimit: 0, pollingWindow: 3, ...extra }, cursor, maxEvents: 1 });
  const head = (queryState: string, ids: string[]) => {
    inbox(mock);
    mock.call("Email/query", { ids, queryState, position: 0, canCalculateChanges: false }, args => {
      assert.equal(args.limit, 3);
      assert.deepEqual(args.filter, { inMailbox: "inbox1" });
      assert.deepEqual(args.sort, [{ property: "receivedAt", isAscending: false }]);
    });
  };
  await assert.rejects(poll(undefined, { syncMode: "invalid" }), /syncMode/);
  await assert.rejects(poll(undefined, { pollingWindow: 101 }));
  head("q0", ["old", "older", "oldest"]);
  const baseline = await poll();
  assert.deepEqual(baseline.events, []);
  head("q1", ["newest", "new", "old"]);
  mock.call("Email/get", { list: [message("newest")], notFound: [] });
  const first = await poll(baseline.cursor!);
  assert.equal(first.hasMore, true);
  inbox(mock);
  mock.call("Email/get", { list: [message("new")], notFound: [] });
  const second = await poll(first.cursor!);
  assert.equal(second.hasMore, false);
  assert.deepEqual([...first.events, ...second.events].map(e => [e.data.messageId, (e.data as Json).sync_mode]),
    [["newest", "polling_fallback"], ["new", "polling_fallback"]]);
  assert.equal(JSON.parse(Buffer.from(second.cursor!, "base64url").toString()).state.seen.length, 3);
  head("q1", ["newest", "new", "old"]);
  const same = await poll(second.cursor!);
  assert.deepEqual(same.events, []);
  assert.equal(same.cursor, second.cursor);
  head("q2", ["new", "old", "older"]);
  const deletion = await poll(same.cursor!);
  assert.deepEqual(deletion.events, []);
  head("q3", ["new", "tied", "old"]);
  mock.call("Email/get", { list: [message("tied")], notFound: [] });
  const inserted = await poll(deletion.cursor!);
  assert.deepEqual(inserted.events.map(e => e.data.messageId), ["tied"]);
  head("q4", ["x", "y", "z"]);
  mock.call("Email/get", { list: [message("x")], notFound: [] });
  const burst = await poll(inserted.cursor!);
  assert.deepEqual(burst.events.map(e => e.data.messageId), ["x"]);
  assert.equal(burst.hasMore, true);
  mock.done();
});

test("JMAP auto switches on cannotCalculateChanges only, remembering successful delta IDs", async () => {
  const mock = harness();
  const provider = new Jmap(TOKEN, "INBOX", { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: mock.fetcher });
  inbox(mock);
  mock.call("Email/query", { ids: ["a"], queryState: "q0", position: 0, canCalculateChanges: true });
  const start = await provider.poll(undefined, 0, 1);
  inbox(mock);
  mock.call("Email/queryChanges", { oldQueryState: "q0", newQueryState: "q1", removed: [], added: [{ id: "b", index: 0 }] });
  mock.call("Email/get", { list: [message("b")], notFound: [] });
  const changes = await provider.poll(start.state, 0, 1);
  assert.equal(changes.syncMode, undefined);
  inbox(mock);
  mock.call("Email/queryChanges", { type: "cannotCalculateChanges" }, undefined, "error");
  mock.call("Email/query", { ids: ["c", "b", "a"], queryState: "q2", position: 0 });
  mock.call("Email/get", { list: [message("c")], notFound: [] });
  const fallback = await provider.poll(changes.state, 0, 1);
  assert.equal(fallback.syncMode, "polling_fallback");
  assert.deepEqual(fallback.messages.map(m => m.messageId), ["c"]);
  assert.equal(fallback.hasMore, false);
  await assert.rejects(provider.poll({ ...fallback.state, seen: ["bad"] }, 0, 1), /Invalid JMAP cursor/);
  await assert.rejects(provider.poll(fallback.state, 0, 1, { syncMode: "changes", pollingWindow: 25 }), /Invalid JMAP cursor/);
  inbox(mock);
  mock.call("Email/queryChanges", { type: "cannotCalculateChanges" }, undefined, "error");
  mock.call("Email/query", { ids: ["c", "b", "a"], queryState: "q2", position: 0 });
  const legacy = { ...changes.state, seen: undefined, polling: undefined };
  assert.deepEqual((await provider.poll(legacy, 0, 1)).messages, []);
  mock.done();
});

test("JMAP auto keeps baseline IDs at their query positions across in-window and deeper additions", async () => {
  const mock = harness();
  const provider = new Jmap(TOKEN, "INBOX", { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: mock.fetcher });
  const options = { syncMode: "auto", pollingWindow: 3 } as const;
  inbox(mock);
  mock.call("Email/query", { ids: ["a", "b", "c"], queryState: "q0", position: 0, canCalculateChanges: true });
  const start = await provider.poll(undefined, 0, 3, options);
  inbox(mock);
  mock.call("Email/queryChanges", { oldQueryState: "q0", newQueryState: "q1", removed: [],
    added: [{ id: "y", index: 3 }, { id: "x", index: 2 }] });
  mock.call("Email/get", { list: [message("x"), message("y")], notFound: [] });
  const delta = await provider.poll(start.state, 0, 3, options);
  assert.deepEqual(delta.messages.map(m => m.messageId), ["x", "y"]);
  inbox(mock);
  mock.call("Email/queryChanges", { type: "cannotCalculateChanges" }, undefined, "error");
  mock.call("Email/query", { ids: ["a", "b", "x"], queryState: "q2", position: 0 });
  // Only y disappeared. There must be no Email/get for the old baseline message b.
  const fallback = await provider.poll(delta.state, 0, 3, options);
  assert.deepEqual(fallback.messages, []);
  assert.equal(fallback.syncMode, "polling_fallback");
  mock.done();
});

test("JMAP changes stays strict and polling never requests queryChanges, even if supported", async () => {
  const mock = harness();
  const provider = new Jmap(TOKEN, "INBOX", { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: mock.fetcher });
  const strict = { syncMode: "changes", pollingWindow: 2 } as const;
  inbox(mock);
  mock.call("Email/query", { ids: [], position: 0, queryState: "q", canCalculateChanges: false });
  await assert.rejects(provider.poll(undefined, 0, 1, strict), /does not support incremental queries/);
  inbox(mock);
  mock.call("Email/query", { ids: [], position: 0, queryState: "q", canCalculateChanges: true },
    args => assert.equal(args.limit, 0));
  const baseline = await provider.poll(undefined, 0, 1, strict);
  inbox(mock);
  mock.call("Email/queryChanges", { type: "cannotCalculateChanges" }, undefined, "error");
  await assert.rejects(provider.poll(baseline.state, 0, 1, strict), /invalid or expired/);
  const forced = { syncMode: "polling", pollingWindow: 2 } as const;
  inbox(mock);
  mock.call("Email/query", { ids: ["a", "b"], position: 0, queryState: "q", canCalculateChanges: true });
  mock.call("Email/get", { list: [message("a")], notFound: [] });
  const first = await provider.poll(undefined, 1, 2, forced);
  assert.equal(first.syncMode, "polling_fallback");
  assert.deepEqual(first.messages.map(m => m.messageId), ["a"]);
  inbox(mock);
  mock.call("Email/query", { ids: ["a", "b"], position: 0, queryState: "q2", canCalculateChanges: true });
  assert.deepEqual((await provider.poll(first.state, 1, 2, forced)).messages, []);
  mock.done();
});

test("JMAP body reads native parts and checks for upstream truncation", async () => {
  const mock = harness();
  const provider = new Jmap(TOKEN, "INBOX", { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: mock.fetcher });
  mock.call("Email/get", { list: [{
    id: "m", textBody: [{ partId: "1.1", type: "text/plain" }, { partId: "image", type: "image/png" }],
    bodyValues: { "1.1": { value: "Hello 😺", isTruncated: false } },
  }], notFound: [] }, (args) => {
    assert.equal(args.fetchTextBodyValues, true);
    assert.deepEqual(args.ids, ["m"]);
    assert.deepEqual(args.properties, ["id", "textBody", "bodyValues"]);
  });
  assert.equal(await provider.body("m", "text"), "Hello 😺");
  mock.call("Email/get", { list: [{
    id: "m", htmlBody: [{ partId: "2", type: "text/html" }, { partId: "3", type: "text/plain" }],
    bodyValues: { "2": { value: "<p>Hello</p>" }, "3": { value: "<untrusted> & text" } },
  }], notFound: [] }, (args) => assert.equal(args.fetchHTMLBodyValues, true));
  assert.equal(await provider.body("m", "html"), "<p>Hello</p>\n<pre>&lt;untrusted&gt; &amp; text</pre>");
  mock.call("Email/get", { list: [{
    id: "m", textBody: [{ partId: "1", type: "text/plain" }], bodyValues: { "1": { value: "Hi", isTruncated: true } },
  }], notFound: [] });
  await assert.rejects(() => provider.body("m", "text"), /truncated/);
  mock.done();
});

test("JMAP download validates attachment metadata, re-resolves the selector and enforces the byte cap", async () => {
  const mock = harness();
  const provider = new Jmap(TOKEN, "INBOX", { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: mock.fetcher, downloadUrl: DOWNLOAD });
  mock.call("Email/get", { list: [message("m")], notFound: [] });
  const [attachment] = (await provider.inspect("m")).attachments!;
  const verify = () => mock.call("Email/get", { list: [message("m")], notFound: [] }, (args) => {
    assert.deepEqual(args.properties, ["id", "attachments"]);
  });
  verify();
  await assert.rejects(() => provider.download("m", { ...attachment, size: 1 }, 3), /selection no longer matches/);
  verify();
  await assert.rejects(() => provider.download("m", attachment, 2), /byte limit/);
  verify();
  mock.bytes("1234");
  await assert.rejects(() => provider.download("m", attachment, 3), /byte limit/);
  verify();
  mock.bytes("123");
  assert.deepEqual(await provider.download("m", attachment, 3), Buffer.from("123"));
  mock.done();
});

test("JMAP never sends OAuth to cross-origin discovery or download URLs", async () => {
  const badApi = harness();
  badApi.session({ apiUrl: "https://other.example.test/api" });
  const p = new Jmap(TOKEN, "INBOX", { endpoint: SESSION, fetcher: badApi.fetcher });
  await assert.rejects(() => p.poll(undefined, 0, 1), /configured origin/);
  badApi.done();

  for (const [downloadUrl, error] of [
    ["https://other.example.test/{accountId}/{blobId}", /configured origin/],
    ["https://{accountId}.example.test/{blobId}", /URL template/],
    ["https://mail.example.test/{accountId}/{blobId}/{+name}", /URL template/],
  ] as const) {
    const mock = harness();
    mock.session({ downloadUrl });
    mock.call("Email/get", { list: [message("m")], notFound: [] });
    const p = new Jmap(TOKEN, "INBOX", { endpoint: SESSION, fetcher: mock.fetcher });
    const [attachment] = (await p.inspect("m")).attachments!;
    mock.call("Email/get", { list: [message("m")], notFound: [] });
    await assert.rejects(() => p.download("m", attachment, 3), error);
    mock.done();
  }
});
