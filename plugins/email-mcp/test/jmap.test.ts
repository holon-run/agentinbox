import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Jmap } from "../src/jmap";
import { configuredMailbox } from "../src/config";
import { pollEvents } from "../src/events";
import { outboundPolicy, send, type submit } from "../src/outbound";
import type { Json } from "../src/provider";

const SESSION = "https://mail.example.test/.well-known/jmap";
const ENDPOINT = "https://mail.example.test/jmap/api";
const DOWNLOAD = "https://mail.example.test/download/{accountId}/{blobId}/{name}?type={type}";
const UPLOAD = "https://mail.example.test/upload/{accountId}";
const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const SUBMISSION = "urn:ietf:params:jmap:submission";
const TOKEN = "mock-oauth-value";
const ACCOUNT = "acct1";
const OUTBOUND_SESSION = "https://outbound.example.test/.well-known/jmap";
const OUTBOUND_API = "https://outbound.example.test/jmap/api";
const ATTACHMENT = { blobId: "blob1", name: "../a&b.txt", type: "text/plain", size: 3 };

function harness() {
  const steps: ((url: URL, init: RequestInit) => Response)[] = [];
  // requestJson deliberately hides exceptions thrown by the transport. Retain
  // assertion diagnostics outside it so a failed assertion cannot pass a test.
  let assertion: unknown;
  // A scripted transport failure is the test's expectation, not a bad assertion.
  let scriptedFailure = false;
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
      if (scriptedFailure) scriptedFailure = false;
      else assertion ??= error;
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
          uploadUrl: UPLOAD,
          ...overrides,
        });
      });
    },
    call(method: string, result: Json, argsCheck?: (args: Json) => void, responseMethod = method, submit = false) {
      steps.push((url, init) => {
        assert.equal(init.method, "POST");
        assert.equal(url.href, ENDPOINT);
        assert.equal(new Headers(init.headers).get("content-type"), "application/json");
        const { using, methodCalls } = JSON.parse(String(init.body));
        // Only a submission-capable mailbox may declare the submission capability.
      assert.deepEqual(using, submit ? [CORE, MAIL, SUBMISSION] : [CORE, MAIL]);
        assert.equal(methodCalls.length, 1);
        const [[actualMethod, args, callId]] = methodCalls;
        assert.equal(actualMethod, method);
        assert.equal(args.accountId, ACCOUNT);
        argsCheck?.(args);
        return Response.json({ methodResponses: [[responseMethod, { accountId: ACCOUNT, ...result }, callId]] });
      });
    },
    // Script a Session URL other than the default inbound one, e.g. a separate
    // outbound submission session on another origin.
    sessionAt(url: string, overrides: Json = {}) {
      steps.push((target, init) => {
        assert.equal(init.method, "GET");
        assert.equal(target.href, url);
        return Response.json({
          capabilities: { [CORE]: { maxObjectsInGet: 1 }, [MAIL]: {} },
          accounts: { [ACCOUNT]: { accountCapabilities: { [MAIL]: {} } } },
          primaryAccounts: { [MAIL]: ACCOUNT },
          apiUrl: OUTBOUND_API,
          downloadUrl: DOWNLOAD,
          uploadUrl: UPLOAD,
          ...overrides,
        });
      });
    },
    // Script a JMAP method call to an API URL other than the default inbound one.
    callAt(api: string, method: string, result: Json, argsCheck?: (args: Json) => void, submit = false) {
      steps.push((url, init) => {
        assert.equal(init.method, "POST");
        assert.equal(url.href, api);
        const { using, methodCalls } = JSON.parse(String(init.body));
        assert.deepEqual(using, submit ? [CORE, MAIL, SUBMISSION] : [CORE, MAIL]);
        const [[actualMethod, args, callId]] = methodCalls;
        assert.equal(actualMethod, method);
        assert.equal(args.accountId, ACCOUNT);
        argsCheck?.(args);
        return Response.json({ methodResponses: [[method, { accountId: ACCOUNT, ...result }, callId]] });
      });
    },
    // Script an HTTP response that carries no JMAP result, e.g. a gateway error
    // after the provider already applied the request.
    httpError(method: string, status: number) {
      steps.push((url, init) => {
        assert.equal(init.method, "POST");
        assert.equal(url.href, ENDPOINT);
        assert.equal(JSON.parse(String(init.body)).methodCalls[0][0], method);
        return new Response("upstream failure", { status });
      });
    },
    // Script a transport failure that happens after the request may have left
    // the client; requestJson hides it, so the caller must classify it.
    networkError(method: string) {
      steps.push((url, init) => {
        assert.equal(init.method, "POST");
        assert.equal(url.href, ENDPOINT);
        assert.equal(JSON.parse(String(init.body)).methodCalls[0][0], method);
        scriptedFailure = true;
        throw new TypeError("fetch failed");
      });
    },
    bytes(body: string, blobId = "blob1") {
      steps.push((url, init) => {
        assert.equal(init.method, "GET");
        assert.equal(url.href, `https://mail.example.test/download/acct1/${blobId}/attachment?type=application%2Foctet-stream`);
        return new Response(body);
      });
    },
    upload(blobId: string, type: string, body: string) {
      steps.push((url, init) => {
        assert.equal(init.method, "POST");
        assert.equal(url.href, UPLOAD.replace("{accountId}", ACCOUNT));
        assert.equal(new Headers(init.headers).get("content-type"), type);
        assert.equal(Buffer.from(init.body as Uint8Array).toString(), body);
        return Response.json({ accountId: ACCOUNT, blobId, type, size: Buffer.byteLength(body) });
      });
    },
    done() {
      if (assertion) throw assertion;
      assert.equal(steps.length, 0, "queued requests were not sent");
    },
    // Count, or optionally discard, scripted responses left unused.
    pending() {
      return steps.length;
    },
    discard() {
      steps.length = 0;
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
  // The configured INBOX accepts mail filed in it or in a folder nested inside it,
  // but never a message that belongs to another mailbox of the same account.
  for (const folder of ["inbox1", "sent1", "other"]) {
    mock.call("Email/get", { list: [{ id: "m", mailboxIds: { [folder]: true }, headers }], notFound: [] });
    mock.call("Mailbox/get", { list: [{ id: "inbox1", name: "Localized Inbox", role: "inbox" }] });
    mock.call("Mailbox/get", { list: [{ id: "inbox1", role: "inbox" }, { id: "sent1", role: "sent", parentId: "inbox1" }] });
  }
  assert.deepEqual((await api.replySource("m")).headers, headers);
  assert.deepEqual((await api.replySource("m")).headers, headers);
  await assert.rejects(api.replySource("m"));
  mock.done();
});

test("JMAP submission uploads attachment blobs and references them from the draft", async t => {
  const dir = mkdtempSync(join(tmpdir(), "jmap-upload-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "notes.txt");
  writeFileSync(path, "attachment body");

  const mock = harness();
  const provider = new Jmap(TOKEN, "INBOX", { endpoint: SESSION, fetcher: mock.fetcher });
  const policy = outboundPolicy({
    EMAIL_PROVIDER: "jmap", EMAIL_SMTP_FROM: "me@example.test",
    EMAIL_OUTBOUND_POLICY: JSON.stringify({ tools: ["send_text"], recipients: ["peer@example.test"] }),
  });
  assert.equal(policy?.kind, "jmap");
  mock.session({
    capabilities: { [CORE]: { maxObjectsInGet: 1 }, [MAIL]: {}, [SUBMISSION]: {} },
    accounts: { [ACCOUNT]: { accountCapabilities: { [MAIL]: {}, [SUBMISSION]: {} } } },
  });
  mock.call("Identity/get", { list: [{ id: "identity1" }], primaryIdentityId: "identity1" }, undefined, "Identity/get", true);
  mock.call("Mailbox/get", { list: [{ id: "inbox1", name: "Localized Inbox", role: "inbox" }] });
  mock.call("Mailbox/get", { list: [
    { id: "inbox1", role: "inbox" }, { id: "drafts1", role: "drafts", parentId: "inbox1" },
  ] });
  mock.upload("upl1", "text/plain", "attachment body");
  mock.call("Email/set", { created: { d: { id: "draft1" } }, notCreated: {} }, (args) => {
    assert.deepEqual(args.create, { d: {
      from: [{ email: "me@example.test" }], to: [{ email: "peer@example.test" }], subject: "Hello",
      bodyValues: { b1: { value: "Hi there" } },
      textBody: [{ partId: "b1", type: "text/plain" }], htmlBody: [],
      attachments: [{ blobId: "upl1", type: "text/plain", name: "notes.txt", disposition: "attachment" }],
      mailboxIds: { drafts1: true }, keywords: { $seen: true },
    } });
  });
  mock.call("EmailSubmission/set", { created: { s: { id: "sub1" } }, notCreated: {} }, undefined, "EmailSubmission/set", true);
  mock.call("EmailSubmission/get", { list: [{ id: "sub1", emailId: "draft1", undoStatus: "final" }] },
    undefined, "EmailSubmission/get", true);
  const result = await send(policy, "send_text",
    { to: "peer@example.test", subject: "Hello", text: "Hi there", attachments: [path] },
    () => ({ kind: "jmap", mailbox: "INBOX", scope: "test", provider }),
    async () => { throw new Error("SMTP must not run"); });
  assert.deepEqual(result, { status: "accepted", submissionId: "sub1" });
  mock.done();
});

test("JMAP attachment uploads require a same-origin upload URL template", async () => {
  const attachment = { filename: "notes.txt", contentType: "text/plain", content: Buffer.from("notes") };
  const boxes = (mock: ReturnType<typeof harness>) => {
    mock.call("Identity/get", { list: [{ id: "identity1" }], primaryIdentityId: "identity1" }, undefined, "Identity/get", true);
    mock.call("Mailbox/get", { list: [{ id: "inbox1", name: "Localized Inbox", role: "inbox" }] });
    mock.call("Mailbox/get", { list: [
      { id: "inbox1", role: "inbox" }, { id: "drafts1", role: "drafts", parentId: "inbox1" },
    ] });
  };
  // Explicit account mode never fetches the session, so uploads fail clearly.
  const explicit = harness();
  const direct = new Jmap(TOKEN, "INBOX", { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: explicit.fetcher });
  boxes(explicit);
  await assert.rejects(direct.submissionDraft({
    from: "me@example.test", to: "peer@example.test", subject: "Hello", text: "Hi", attachments: [attachment],
  }), /upload URL is not configured/);
  explicit.done();

  for (const [uploadUrl, error] of [
    ["https://other.example.test/upload/{accountId}", /configured origin/],
    ["https://mail.example.test/upload/{blobId}", /upload URL template/],
    ["https://{accountId}.example.test/upload", /upload URL template/],
  ] as const) {
    const mock = harness();
    mock.session({
      uploadUrl,
      capabilities: { [CORE]: { maxObjectsInGet: 1 }, [MAIL]: {}, [SUBMISSION]: {} },
      accounts: { [ACCOUNT]: { accountCapabilities: { [MAIL]: {}, [SUBMISSION]: {} } } },
    });
    boxes(mock);
    const provider = new Jmap(TOKEN, "INBOX", { endpoint: SESSION, fetcher: mock.fetcher });
    await assert.rejects(provider.submissionDraft({
      from: "me@example.test", to: "peer@example.test", subject: "Hello", text: "Hi", attachments: [attachment],
    }), error);
    mock.done();
  }
});

test("JMAP keeps read calls on mail-only capabilities even when submission is supported", async () => {
  const mock = harness();
  const provider = new Jmap(TOKEN, "INBOX", { endpoint: SESSION, fetcher: mock.fetcher });
  mock.session({
    capabilities: { [CORE]: { maxObjectsInGet: 1 }, [MAIL]: {}, [SUBMISSION]: {} },
    accounts: { [ACCOUNT]: { accountCapabilities: { [MAIL]: {}, [SUBMISSION]: {} } } },
  });
  mock.call("Email/get", { list: [message("m")], notFound: [] });
  assert.equal((await provider.inspect("m")).messageId, "m");
  mock.done();
});

test("JMAP mail-only requests omit submission unless the mailbox supports it", async () => {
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

test("JMAP submission composes one draft per reply and never claims an unverified receipt", async () => {
  const original = {
    id: "msg~1", subject: "Topic", mailboxIds: { inbox1: true },
    cc: [{ email: "unsolicited-cc@example.test" }],
    bcc: [{ email: "unsolicited-bcc@example.test" }],
    replyTo: [{ email: "spoof@example.test" }],
    sentAt: "2026-01-01T00:00:00Z",
    bodyStructure: { partId: "p1", type: "text/plain", size: 23 },
    bodyValues: { p1: { value: "Sensitive original body" } },
    headers: [
      { name: "Message-ID", value: "<parent@example.test>" }, { name: "From", value: "Other <other@example.test>" },
      { name: "Reply-To", value: "peer@example.test" }, { name: "Subject", value: "Topic" },
      { name: "References", value: "<root@example.test>" },
      { name: "In-Reply-To", value: "<grandparent@example.test>" },
    ],
  };
  const policy = outboundPolicy({
    EMAIL_PROVIDER: "jmap", EMAIL_SMTP_FROM: "me@example.test",
    EMAIL_OUTBOUND_POLICY: JSON.stringify({ tools: ["reply_text"], recipients: ["peer@example.test"] }),
  });
  assert.equal(policy?.kind, "jmap");

  // Each scenario gets a fresh harness so no case can borrow another's responses.
  const reply = async (lookup: Json) => {
    const mock = harness();
    const provider = new Jmap(TOKEN, "INBOX", { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: mock.fetcher });
    mock.call("Email/get", { list: [original], notFound: [] }, (args) => {
      assert.equal(args.fetchTextBodyValues, undefined);
      assert.ok(!Array.isArray(args.properties) || (!args.properties.includes("bodyValues") && !args.properties.includes("bodyStructure")));
    });
    // The reply target comes from a header-only read, which also proves the
    // original belongs to the configured mailbox or a folder nested inside it.
    mock.call("Mailbox/get", { list: [{ id: "inbox1", name: "Localized Inbox", role: "inbox" }] });
    mock.call("Mailbox/get", { list: [{ id: "inbox1", role: "inbox" }, { id: "drafts1", role: "drafts", parentId: "inbox1" }] });
    // Verify submission capability/identity before storing any draft.
    mock.call("Identity/get", { list: [{ id: "identity1" }], primaryIdentityId: "identity1" }, undefined, "Identity/get", true);
    mock.call("Mailbox/get", { list: [{ id: "inbox1", name: "Localized Inbox", role: "inbox" }] });
    mock.call("Mailbox/get", { list: [{ id: "inbox1", role: "inbox" }, { id: "drafts1", role: "drafts", parentId: "inbox1" }] });
    // The draft must carry ONLY the caller's reply text, validated threading
    // headers, and authorized recipients — never the original body or upstream cc/bcc.
    mock.call("Email/set", { created: { d: { id: "draft1" } }, notCreated: {} }, (args) => {
      assert.deepEqual(args.create, { d: {
        from: [{ email: "me@example.test" }], to: [{ email: "peer@example.test" }], subject: "Re: Topic",
        inReplyTo: ["parent@example.test"],
        references: ["root@example.test", "parent@example.test"],
        bodyValues: { b1: { value: "Thanks" } },
        textBody: [{ partId: "b1", type: "text/plain" }], htmlBody: [],
        mailboxIds: { drafts1: true }, keywords: { $seen: true },
      } });
      assert.doesNotMatch(JSON.stringify(args.create), /Sensitive original body|unsolicited-cc|unsolicited-bcc|spoof/);
    });
    mock.call("EmailSubmission/set", { created: { s: { id: "sub1" } }, notCreated: {} }, (args) => {
      assert.deepEqual(args.create, { s: { emailId: "draft1", identityId: "identity1" } });
    }, "EmailSubmission/set", true);
    mock.call("EmailSubmission/get", lookup, undefined, "EmailSubmission/get", true);
    const result = send(policy, "reply_text", { messageId: "msg~1", text: "Thanks" },
      () => ({ kind: "jmap", mailbox: "INBOX", scope: "test", provider }),
      async () => { throw new Error("SMTP must not run"); });
    return { mock, result };
  };

  const accepted = await reply({ list: [{ id: "sub1", emailId: "draft1", undoStatus: "final" }] });
  // The submission object ID is exposed; it is not an RFC Message-ID.
  assert.deepEqual(await accepted.result, { status: "accepted", submissionId: "sub1" });
  accepted.mock.done();

  // A pending or vanished submission leaves delivery unproven and must not be
  // reported as accepted.
  for (const lookup of [{ list: [{ id: "sub1", emailId: "draft1", undoStatus: "pending" }] }, { list: [] }]) {
    const unverified = await reply(lookup);
    // The submission was attempted, so acceptance stays unproven and the precise
    // reason is reported instead of a generic transport message.
    await assert.rejects(unverified.result, /submission outcome is unknown/);
  }

  // A canceled submission is a settled failure, not an acceptance.
  const canceled = await reply({ list: [{ id: "sub1", emailId: "draft1", undoStatus: "canceled" }] });
  await assert.rejects(canceled.result, /JMAP submission failed/);
  // A stored submission without an undoStatus also stays unproven.
  const unlabeled = await reply({ list: [{ id: "sub1", emailId: "draft1" }] });
  await assert.rejects(unlabeled.result, /submission outcome is unknown/);
});

test("JMAP new mail creates one plain text draft and submits it once", async () => {
  const mock = harness();
  const provider = new Jmap(TOKEN, "INBOX", { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: mock.fetcher });
  const policy = outboundPolicy({
    EMAIL_PROVIDER: "jmap", EMAIL_SMTP_FROM: "me@example.test",
    EMAIL_OUTBOUND_POLICY: JSON.stringify({ tools: ["send_text"], recipients: ["peer@example.test"] }),
  });
  assert.equal(policy?.kind, "jmap");
  mock.call("Identity/get", { list: [{ id: "identity1" }], primaryIdentityId: "identity1" }, undefined, "Identity/get", true);
  // Sending from the configured mailbox must not pick another mailbox's drafts folder.
  mock.call("Mailbox/get", { list: [{ id: "inbox1", name: "Localized Inbox", role: "inbox" }] });
  mock.call("Mailbox/get", { list: [
    { id: "inbox1", role: "inbox" }, { id: "drafts1", role: "drafts", parentId: "inbox1" },
    { id: "shared-drafts", role: "drafts", parentId: "other" },
  ] });
  // A new message has no original to copy, so only the host sender, the approved
  // recipient, the subject and one plain text part may reach the server.
  // An explicit `$draft` keyword is omitted: the drafts role already marks the
  // message and a server that re-evaluates the keyword may refuse to submit it.
  mock.call("Email/set", { created: { d: { id: "draft1" } }, notCreated: {} }, (args) => {
    assert.deepEqual(args.create, { d: {
      from: [{ email: "me@example.test" }], to: [{ email: "peer@example.test" }], subject: "Hello",
      bodyValues: { b1: { value: "Hi there" } },
      textBody: [{ partId: "b1", type: "text/plain" }], htmlBody: [],
      mailboxIds: { drafts1: true }, keywords: { $seen: true },
    } });
  });
  mock.call("EmailSubmission/set", { created: { s: { id: "sub1" } }, notCreated: {} }, (args) => {
    assert.deepEqual(args.create, { s: { emailId: "draft1", identityId: "identity1" } });
  }, "EmailSubmission/set", true);
  mock.call("EmailSubmission/get", { list: [{ id: "sub1", emailId: "draft1", undoStatus: "final" }] },
    undefined, "EmailSubmission/get", true);
  const result = await send(policy, "send_text", { to: "peer@example.test", subject: "Hello", text: "Hi there" },
    () => ({ kind: "jmap", mailbox: "INBOX", scope: "test", provider }),
    async () => { throw new Error("SMTP must not run"); });
  assert.deepEqual(result, { status: "accepted", submissionId: "sub1" });
  mock.done();
});

test("JMAP drafts carry authorized Cc recipients and refuse unlisted ones", async () => {
  const mock = harness();
  const provider = new Jmap(TOKEN, "INBOX", { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: mock.fetcher });
  const policy = outboundPolicy({
    EMAIL_PROVIDER: "jmap", EMAIL_SMTP_FROM: "me@example.test",
    EMAIL_OUTBOUND_POLICY: JSON.stringify({
      tools: ["send_text"], recipients: ["peer@example.test", "copy@example.test"],
    }),
  });
  assert.equal(policy?.kind, "jmap");
  mock.call("Identity/get", { list: [{ id: "identity1" }], primaryIdentityId: "identity1" }, undefined, "Identity/get", true);
  mock.call("Mailbox/get", { list: [{ id: "inbox1", name: "Localized Inbox", role: "inbox" }] });
  mock.call("Mailbox/get", { list: [{ id: "inbox1", role: "inbox" }, { id: "drafts1", role: "drafts", parentId: "inbox1" }] });
  mock.call("Email/set", { created: { d: { id: "draft1" } }, notCreated: {} }, (args) => {
    assert.deepEqual(args.create, { d: {
      from: [{ email: "me@example.test" }], to: [{ email: "peer@example.test" }], cc: [{ email: "copy@example.test" }],
      subject: "Hello", bodyValues: { b1: { value: "Hi there" } },
      textBody: [{ partId: "b1", type: "text/plain" }], htmlBody: [],
      mailboxIds: { drafts1: true }, keywords: { $seen: true },
    } });
  });
  mock.call("EmailSubmission/set", { created: { s: { id: "sub1" } }, notCreated: {} }, undefined, "EmailSubmission/set", true);
  mock.call("EmailSubmission/get", { list: [{ id: "sub1", emailId: "draft1", undoStatus: "final" }] },
    undefined, "EmailSubmission/get", true);
  const providerLookup = () => ({ kind: "jmap" as const, mailbox: "INBOX", scope: "test", provider });
  const result = await send(policy, "send_text",
    { to: "peer@example.test", cc: ["copy@example.test"], subject: "Hello", text: "Hi there" },
    providerLookup, async () => { throw new Error("SMTP must not run"); });
  assert.deepEqual(result, { status: "accepted", submissionId: "sub1" });
  mock.done();
  await assert.rejects(send(policy, "send_text",
    { to: "peer@example.test", cc: ["outside@example.test"], subject: "Hello", text: "Hi there" },
    providerLookup, async () => { throw new Error("SMTP must not run"); }), /recipient is not authorized/);
  mock.done();
});

// A `send_text` run verifies submission capability/identity first, then resolves
// the drafts mailbox and stores the draft before submitting; only the submission
// exchange varies per case.
function newMailExchange(mock: ReturnType<typeof harness>) {
  mock.call("Identity/get", { list: [{ id: "identity1" }], primaryIdentityId: "identity1" }, undefined, "Identity/get", true);
  mock.call("Mailbox/get", { list: [{ id: "inbox1", role: "inbox" }] });
  mock.call("Mailbox/get", { list: [
    { id: "inbox1", role: "inbox" }, { id: "drafts1", role: "drafts", parentId: "inbox1" },
  ] });
  mock.call("Email/set", { created: { d: { id: "draft1" } }, notCreated: {} });
}

function sendNewMail(mock: ReturnType<typeof harness>) {
  const provider = new Jmap(TOKEN, "INBOX", { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: mock.fetcher });
  const policy = outboundPolicy({
    EMAIL_PROVIDER: "jmap", EMAIL_SMTP_FROM: "me@example.test",
    EMAIL_OUTBOUND_POLICY: JSON.stringify({ tools: ["send_text"], recipients: ["peer@example.test"] }),
  });
  assert.equal(policy?.kind, "jmap");
  return send(policy, "send_text", { to: "peer@example.test", subject: "Hello", text: "Hi there" },
    () => ({ kind: "jmap", mailbox: "INBOX", scope: "test", provider }),
    async () => { throw new Error("SMTP must not run"); });
}

test("JMAP submission reports an unproven outcome when its response is lost", async () => {
  // A gateway 5xx, a dropped connection or an unusable response all leave the
  // request in flight: the client must check Sent instead of retrying.
  for (const scenario of ["http", "network", "malformed"] as const) {
    const mock = harness();
    newMailExchange(mock);
    if (scenario === "http") mock.httpError("EmailSubmission/set", 502);
    else if (scenario === "network") mock.networkError("EmailSubmission/set");
    else mock.call("EmailSubmission/set", { created: {}, notCreated: {} }, undefined, "EmailSubmission/set", true);
    await assert.rejects(sendNewMail(mock), /submission outcome is unknown/);
    mock.done();
  }
});

test("JMAP submission keeps method errors and draft failures definite", async () => {
  // A method-level rejection is a proven refusal; nothing was delivered.
  const rejected = harness();
  newMailExchange(rejected);
  rejected.call("EmailSubmission/set", { type: "invalidArguments" }, undefined, "error", true);
  await assert.rejects(sendNewMail(rejected), /JMAP method failed/);
  rejected.done();

  // Draft creation happens before submission, so a transport failure there is a
  // definite failure that may be retried (at most a stray draft remains).
  const draft = harness();
  draft.call("Identity/get", { list: [{ id: "identity1" }], primaryIdentityId: "identity1" }, undefined, "Identity/get", true);
  draft.call("Mailbox/get", { list: [{ id: "inbox1", role: "inbox" }] });
  draft.call("Mailbox/get", { list: [
    { id: "inbox1", role: "inbox" }, { id: "drafts1", role: "drafts", parentId: "inbox1" },
  ] });
  draft.httpError("Email/set", 502);
  await assert.rejects(sendNewMail(draft), /HTTP 502/);
  draft.done();
});

test("JMAP submission treats a created submission without an id as unproven", async () => {
  // The response says a submission was created but gives no id to verify it;
  // that still cannot prove the send failed, so it must stay unproven.
  const mock = harness();
  newMailExchange(mock);
  mock.call("EmailSubmission/set", { created: { s: {} }, notCreated: {} }, undefined, "EmailSubmission/set", true);
  await assert.rejects(sendNewMail(mock), /submission outcome is unknown/);
  mock.done();
});

test("JMAP submission treats an unrecognized created undoStatus as unproven", async () => {
  // A conforming server only reports pending/final/canceled. Any other value
  // cannot prove the send failed, so it must stay unproven like a missing one;
  // a canceled submission is still a settled negative outcome.
  for (const scenario of ["bogus", "canceled"] as const) {
    const mock = harness();
    newMailExchange(mock);
    mock.call("EmailSubmission/set", { created: { s: { id: "sub1", undoStatus: scenario } }, notCreated: {} },
      undefined, "EmailSubmission/set", true);
    await assert.rejects(sendNewMail(mock), scenario === "canceled" ? /JMAP submission failed/ : /submission outcome is unknown/);
    mock.done();
  }
});

test("JMAP submission lookup keeps a lost response unproven", async () => {
  // The submission call itself succeeded but reported no status; every
  // confirming-read failure leaves the send unproven and unsafe to repeat.
  for (const scenario of ["gateway", "rate", "method"] as const) {
    const mock = harness();
    newMailExchange(mock);
    mock.call("EmailSubmission/set", { created: { s: { id: "sub1" } }, notCreated: {} }, undefined, "EmailSubmission/set", true);
    if (scenario === "gateway") mock.httpError("EmailSubmission/get", 502);
    else if (scenario === "rate") mock.httpError("EmailSubmission/get", 429);
    else mock.call("EmailSubmission/get", { type: "serverFail" }, undefined, "error", true);
    await assert.rejects(sendNewMail(mock), /submission outcome is unknown/);
    mock.done();
  }
});

test("JMAP outbound works without EMAIL_JMAP_SUBMIT and rejects missing submission capability before creating a draft", async () => {
  // Without EMAIL_OUTBOUND_ENABLED or EMAIL_JMAP_SUBMIT, EMAIL_SMTP_FROM configures JMAP outbound directly.
  const policy = outboundPolicy({ EMAIL_PROVIDER: "jmap", EMAIL_SMTP_FROM: "me@example.test" });
  assert.equal(policy?.kind, "jmap");
  assert.deepEqual(policy?.grants, ["send_text", "reply_text"]);

  // Receive-only JMAP (no EMAIL_SMTP_FROM) keeps outbound off.
  assert.equal(outboundPolicy({ EMAIL_PROVIDER: "jmap" }), undefined);

  // Legacy EMAIL_JMAP_SUBMIT=false fails closed with an actionable migration diagnostic.
  assert.throws(
    () => outboundPolicy({ EMAIL_PROVIDER: "jmap", EMAIL_SMTP_FROM: "me@example.test", EMAIL_JMAP_SUBMIT: "false" }),
    /EMAIL_JMAP_SUBMIT has been removed/,
  );

  // Session lacking urn:ietf:params:jmap:submission still serves reads but rejects send_text BEFORE any upload or draft.
  const noSubmitSession = harness();
  const sessionProvider = new Jmap(TOKEN, "INBOX", { endpoint: SESSION, fetcher: noSubmitSession.fetcher });
  noSubmitSession.session(); // mail-only capabilities (no SUBMISSION)
  await assert.rejects(
    send(policy, "send_text", { to: "peer@example.test", subject: "Hello", text: "Hi" },
      () => ({ kind: "jmap", mailbox: "INBOX", scope: "test", provider: sessionProvider }),
      async () => { throw new Error("SMTP must not run"); }),
    /does not support email submission/,
  );
  // Zero Identity/get, zero Mailbox/get, zero Email/set, zero EmailSubmission/set calls were made.
  noSubmitSession.done();

  // Session lacking urn:ietf:params:jmap:submission also rejects reply_text BEFORE creating a draft.
  const replyOriginal = {
    id: "msg~1", subject: "Topic", mailboxIds: { inbox1: true },
    headers: [{ name: "Message-ID", value: "<parent@example.test>" }, { name: "From", value: "peer@example.test" }],
  };
  noSubmitSession.call("Email/get", { list: [replyOriginal], notFound: [] });
  noSubmitSession.call("Mailbox/get", { list: [{ id: "inbox1", name: "Localized Inbox", role: "inbox" }] });
  noSubmitSession.call("Mailbox/get", { list: [{ id: "inbox1", role: "inbox" }] });
  await assert.rejects(
    send(policy, "reply_text", { messageId: "msg~1", text: "Thanks" },
      () => ({ kind: "jmap", mailbox: "INBOX", scope: "test", provider: sessionProvider }),
      async () => { throw new Error("SMTP must not run"); }),
    /does not support email submission/,
  );
  noSubmitSession.done();

  // POST-only mode (explicit accountId, no Session GET) rejects via Identity/get BEFORE any draft is created.
  const postOnly = harness();
  const postOnlyProvider = new Jmap(TOKEN, "INBOX", { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: postOnly.fetcher });
  postOnly.call("Identity/get", { type: "unknownCapability" }, undefined, "error", true);
  await assert.rejects(
    send(policy, "send_text", { to: "peer@example.test", subject: "Hello", text: "Hi" },
      () => ({ kind: "jmap", mailbox: "INBOX", scope: "test", provider: postOnlyProvider }),
      async () => { throw new Error("SMTP must not run"); }),
    /JMAP method failed/,
  );
  postOnly.done();
});

test("JMAP replies send caller text when original has no copyable plain text and never inherit upstream cc/bcc", async () => {
  const policy = outboundPolicy({
    EMAIL_PROVIDER: "jmap", EMAIL_SMTP_FROM: "me@example.test",
    EMAIL_OUTBOUND_POLICY: JSON.stringify({ tools: ["reply_text"], recipients: ["peer@example.test", "copy@example.test"] }),
  });
  const base = {
    id: "msg~1", subject: "Topic", mailboxIds: { inbox1: true },
    cc: [{ email: "leak-cc@example.test" }],
    bcc: [{ email: "leak-bcc@example.test" }],
    headers: [
      { name: "Message-ID", value: "<parent@example.test>" },
      { name: "References", value: "<root@example.test>" },
      { name: "From", value: "peer@example.test" },
    ],
  };
  const cases: Array<{ extra: Json; cc?: string[] }> = [
    { extra: { bodyStructure: { partId: "p1", type: "text/html", size: 20 }, bodyValues: { p1: { value: "<p>secret html</p>" } } } },
    { extra: { bodyStructure: { type: "multipart/alternative", parts: [] } } },
    { extra: { bodyStructure: { partId: "p1", type: "text/plain", isTruncated: true }, bodyValues: { p1: { value: "secret truncated" } } } },
    { extra: {}, cc: ["copy@example.test"] },
  ];
  for (const scenario of cases) {
    const mock = harness();
    const provider = new Jmap(TOKEN, "INBOX", { endpoint: ENDPOINT, accountId: ACCOUNT, fetcher: mock.fetcher });
    mock.call("Email/get", { list: [{ ...base, ...scenario.extra }], notFound: [] });
    mock.call("Mailbox/get", { list: [{ id: "inbox1", name: "Localized Inbox", role: "inbox" }] });
    mock.call("Mailbox/get", { list: [{ id: "inbox1", role: "inbox" }, { id: "drafts1", role: "drafts", parentId: "inbox1" }] });
    mock.call("Identity/get", { list: [{ id: "identity1" }], primaryIdentityId: "identity1" }, undefined, "Identity/get", true);
    mock.call("Mailbox/get", { list: [{ id: "inbox1", name: "Localized Inbox", role: "inbox" }] });
    mock.call("Mailbox/get", { list: [{ id: "inbox1", role: "inbox" }, { id: "drafts1", role: "drafts", parentId: "inbox1" }] });
    mock.call("Email/set", { created: { d: { id: "draft1" } }, notCreated: {} }, (args) => {
      assert.deepEqual(args.create, { d: {
        from: [{ email: "me@example.test" }], to: [{ email: "peer@example.test" }],
        ...(scenario.cc ? { cc: scenario.cc.map(email => ({ email })) } : {}),
        subject: "Re: Topic",
        inReplyTo: ["parent@example.test"],
        references: ["root@example.test", "parent@example.test"],
        bodyValues: { b1: { value: "Thanks" } },
        textBody: [{ partId: "b1", type: "text/plain" }], htmlBody: [],
        mailboxIds: { drafts1: true }, keywords: { $seen: true },
      } });
      assert.doesNotMatch(JSON.stringify(args.create), /secret html|secret truncated|leak-cc|leak-bcc/);
    });
    mock.call("EmailSubmission/set", { created: { s: { id: "sub1" } }, notCreated: {} }, undefined, "EmailSubmission/set", true);
    mock.call("EmailSubmission/get", { list: [{ id: "sub1", emailId: "draft1", undoStatus: "final" }] }, undefined, "EmailSubmission/get", true);
    const result = await send(
      policy, "reply_text",
      { messageId: "msg~1", text: "Thanks", ...(scenario.cc ? { cc: scenario.cc } : {}) },
      () => ({ kind: "jmap", mailbox: "INBOX", scope: "test", provider }),
      async () => { throw new Error("SMTP must not run"); },
    );
    assert.deepEqual(result, { status: "accepted", submissionId: "sub1" });
    mock.done();
  }
});


// Inbound and outbound bindings differ: reads stay on the mail endpoint while
// drafts, identity, uploads and submission use the outbound Session and mailbox.
test("JMAP outbound session and mailbox are independent of inbound reads", async () => {
  const mock = harness();
  const provider = new Jmap(TOKEN, "inbox~mbx", {
    endpoint: SESSION, fetcher: mock.fetcher,
    outboundEndpoint: OUTBOUND_SESSION, outboundMailbox: "outbox~mbx",
  });
  // Only the outbound session is discovered for a send: reads stay on the
  // configured inbound endpoint and never touch the outbound session.
  mock.sessionAt(OUTBOUND_SESSION, {
    capabilities: { [CORE]: { maxObjectsInGet: 1 }, [MAIL]: {}, [SUBMISSION]: {} },
    accounts: { [ACCOUNT]: { accountCapabilities: { [MAIL]: {}, [SUBMISSION]: {} } } },
  });
  mock.callAt(OUTBOUND_API, "Identity/get", { list: [{ id: "identity1" }], primaryIdentityId: "identity1" }, undefined, true);
  // Drafts/sent roles are resolved inside the configured outbound mailbox.
  mock.callAt(OUTBOUND_API, "Mailbox/get", { list: [
    { id: "outbox~mbx", name: "Outbox", role: "inbox" },
    { id: "outbound~drafts", role: "drafts", parentId: "outbox~mbx" },
  ] });
  // The drafts/sent role lookup reads the outbound mailbox's own folders.
  mock.callAt(OUTBOUND_API, "Mailbox/get", { list: [
    { id: "outbox~mbx", role: "inbox" },
    { id: "outbound~drafts", role: "drafts", parentId: "outbox~mbx" },
  ] });
  mock.callAt(OUTBOUND_API, "Email/set", { created: { d: { id: "draft1" } }, notCreated: {} }, (args) => {
    assert.deepEqual(args.create, { d: {
      from: [{ email: "me@example.test" }], to: [{ email: "peer@example.test" }], subject: "Hello",
      bodyValues: { b1: { value: "Hi" } }, textBody: [{ partId: "b1", type: "text/plain" }], htmlBody: [],
      mailboxIds: { "outbound~drafts": true }, keywords: { $seen: true },
    } });
  });
  mock.callAt(OUTBOUND_API, "EmailSubmission/set", { created: { s: { id: "sub1" } }, notCreated: {} }, undefined, true);
  mock.callAt(OUTBOUND_API, "EmailSubmission/get", { list: [{ id: "sub1", undoStatus: "final" }] }, undefined, true);
  assert.equal(await provider.submissionDraft({ from: "me@example.test", to: "peer@example.test", subject: "Hello", text: "Hi" }), "draft1");
  assert.equal(await provider.submit("draft1", "me@example.test"), "sub1");
  mock.done();
});

test("JMAP configuration rejects outbound settings that do not pair up", () => {
  const base = {
    EMAIL_PROVIDER: "jmap", EMAIL_ACCOUNT_ID: "acct1", EMAIL_JMAP_ACCOUNT_ID: ACCOUNT,
    EMAIL_MAILBOX: "inbox~mbx", EMAIL_ACCESS_TOKEN: TOKEN, EMAIL_JMAP_ENDPOINT: SESSION,
  };
  assert.throws(() => configuredMailbox({ ...base, EMAIL_JMAP_OUTBOUND_ENDPOINT: OUTBOUND_SESSION }),
    /EMAIL_JMAP_OUTBOUND_MAILBOX/);
  assert.throws(() => configuredMailbox({ ...base, EMAIL_JMAP_OUTBOUND_MAILBOX: "outbox~mbx" }),
    /EMAIL_JMAP_OUTBOUND_ENDPOINT/);
  assert.throws(() => configuredMailbox({
    ...base, EMAIL_JMAP_OUTBOUND_ENDPOINT: OUTBOUND_SESSION, EMAIL_JMAP_OUTBOUND_MAILBOX: "outbox~mbx",
  }), /EMAIL_JMAP_ACCOUNT_ID/);
  assert.throws(() => configuredMailbox({
    ...base, EMAIL_JMAP_ACCOUNT_ID: undefined,
    EMAIL_JMAP_OUTBOUND_ENDPOINT: "http://outbound.example.test/", EMAIL_JMAP_OUTBOUND_MAILBOX: "outbox~mbx",
  }), /HTTPS/);
  assert.doesNotThrow(() => configuredMailbox({
    ...base, EMAIL_JMAP_ACCOUNT_ID: undefined,
    EMAIL_JMAP_OUTBOUND_ENDPOINT: OUTBOUND_SESSION, EMAIL_JMAP_OUTBOUND_MAILBOX: "outbox~mbx",
  }));
});
