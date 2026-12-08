import assert from "node:assert/strict";
import test from "node:test";
import { Gmail } from "../src/gmail";

const root = "/gmail/v1/users/me/";
const bearer = "gmail-fake-secret";
const b64 = (value: string) => Buffer.from(value).toString("base64url");
const part = (partId: string, mimeType: string, data: string) => ({
  partId, mimeType, body: { size: Buffer.byteLength(data), data: b64(data) },
});
const full = (id: string) => ({
  id,
  threadId: "thread",
  snippet: "preview",
  internalDate: "1700000000000",
  payload: {
    mimeType: "multipart/mixed",
    headers: [
      { name: "From", value: "Sender <sender@example.test>" },
      { name: "To", value: '"Doe, Ada" <ada@example.test>, second@example.test' },
      { name: "Cc", value: "third@example.test" },
      { name: "Subject", value: "Sample" },
    ],
    parts: [
      {
        partId: "0", mimeType: "multipart/alternative",
        parts: [part("0.0", "text/plain", "plain body"), part("0.1", "text/html", "<p>body</p>")],
      },
      { ...part("1", "text/plain", "xyz"), filename: "inline.txt" },
      {
        partId: "2", mimeType: "application/pdf", filename: "letter.pdf",
        body: { size: 3, attachmentId: "a_2" },
        downloadUrl: "https://not-a-gmail-endpoint.example/file",
      },
    ],
  },
});

function fake(handler: (path: string, query: URLSearchParams) => Response | object): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://gmail.googleapis.com");
    assert.ok(url.pathname.startsWith(root));
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${bearer}`);
    const result = handler(url.pathname.slice(root.length), url.searchParams);
    return result instanceof Response ? result : Response.json(result);
  };
}

test("Gmail retains the pre-snapshot history checkpoint, paging and member offsets", async () => {
  const calls: string[] = [];
  const add = (id: string) => ({ message: { id } });
  const gmail = new Gmail(bearer, "Path/Custom", fake((path, query) => {
    calls.push(path);
    if (path === "labels") return { labels: [{ id: "Label_9", name: "Path/Custom" }] };
    if (path === "profile") return { historyId: "90071992547409930" };
    if (path === "messages") {
      assert.equal(query.get("labelIds"), "Label_9");
      assert.equal(query.get("maxResults"), "1");
      return query.has("pageToken")
        ? { messages: [{ id: "older" }] }
        : { messages: [{ id: "newest" }], nextPageToken: "snapshot-next" };
    }
    if (path.startsWith("messages/")) {
      assert.equal(query.get("format"), "full");
      return full(path.split("/")[1]);
    }
    assert.equal(path, "history");
    assert.equal(query.get("startHistoryId"), "90071992547409930");
    assert.equal(query.get("historyTypes"), "messageAdded");
    assert.equal(query.get("labelId"), "Label_9");
    if (query.has("pageToken")) {
      assert.equal(query.get("pageToken"), "history-next");
      return {
        historyId: "90071992547409955",
        history: [{ id: "90071992547409949", messagesAdded: [add("c"), add("d")] }],
      };
    }
    return {
      historyId: "90071992547409950", nextPageToken: "history-next",
      history: [
        { id: "90071992547409935", messages: [{ id: "not-an-add" }] },
        { id: "90071992547409940", messagesAdded: [add("a"), add("b")] },
      ],
    };
  }));
  let state;
  for (const [index, expected] of ["newest", "older", "a", "b", "c", "d"].entries()) {
    const page = await gmail.poll(state, 2, 1);
    assert.deepEqual(page.messages.map((value) => value.messageId), [expected]);
    assert.equal(page.hasMore, index < 5);
    assert.ok(!JSON.stringify(page.state).includes(bearer));
    state = JSON.parse(JSON.stringify(page.state));
  }
  assert.deepEqual(calls.slice(0, 3), ["labels", "profile", "messages"]);
  assert.deepEqual(state, { label: "Label_9", start: "90071992547409955" });
});

test("Gmail zero-backfill only seeds checkpoint; stale history and upstream errors fail closed", async () => {
  let status = 404;
  const calls: string[] = [];
  const gmail = new Gmail(bearer, "INBOX", fake((path) => {
    calls.push(path);
    if (path === "profile") return { historyId: "42" };
    assert.equal(path, "history");
    return new Response(bearer, { status });
  }));
  const page = await gmail.poll(undefined, 0, 5);
  assert.deepEqual(page, { messages: [], state: { label: "INBOX", start: "42" }, hasMore: false });
  assert.deepEqual(calls, ["profile"]);
  await assert.rejects(gmail.poll(page.state, 0, 5), /expired.*reset/i);
  status = 403;
  await assert.rejects(gmail.poll(page.state, 0, 5), { message: "Email provider returned HTTP 403." });
});

test("Gmail does not pin the snapshot when an item disappears; other errors remain retryable", async () => {
  let status = 403;
  const gmail = new Gmail(bearer, "INBOX", fake((path) => {
    if (path === "profile") return { historyId: "42" };
    if (path === "messages") return { messages: [{ id: "gone" }] };
    if (path === "history") return { historyId: "43" };
    assert.equal(path, "messages/gone");
    return new Response(null, { status });
  }));
  await assert.rejects(gmail.poll(undefined, 1, 1), /403/);
  status = 404;
  const result = await gmail.poll(undefined, 1, 1);
  assert.deepEqual(result, { messages: [], state: { label: "INBOX", start: "42" }, hasMore: true });
  assert.deepEqual(await gmail.poll(result.state, 1, 1), {
    messages: [], state: { label: "INBOX", start: "43" }, hasMore: false,
  });
});

test("Gmail inspects MIME metadata, reads requested body, and bounds local or detached attachment data", async () => {
  const calls: string[] = [];
  const gmail = new Gmail(bearer, "INBOX", fake((path) => {
    calls.push(path);
    if (path === "messages/m") return full("m");
    if (path === "messages/m/attachments/a_2") return { size: 3, data: b64("PDF") };
    throw new Error("Unexpected request");
  }));
  const inspected = await gmail.inspect("m");
  assert.deepEqual(inspected.to, ['"Doe, Ada" <ada@example.test>', "second@example.test"]);
  assert.equal(inspected.subject, "Sample");
  assert.equal(inspected.threadId, "thread");
  assert.equal(inspected.date, "2023-11-14T22:13:20.000Z");
  const [inline, detached] = inspected.attachments!;
  assert.deepEqual(detached, { attachmentSelector: "part:2", filename: "letter.pdf", contentType: "application/pdf", size: 3 });
  assert.equal(await gmail.body("m", "text"), "plain body");
  assert.equal(await gmail.body("m", "html"), "<p>body</p>");
  assert.equal((await gmail.download("m", inline, 3)).toString(), "xyz");
  await assert.rejects(gmail.download("m", detached, 2), /byte limit/i);
  assert.ok(!calls.includes("messages/m/attachments/a_2"));
  assert.equal((await gmail.download("m", detached, 3)).toString(), "PDF");
  await assert.rejects(gmail.inspect("../profile"), /invalid/i);
});
