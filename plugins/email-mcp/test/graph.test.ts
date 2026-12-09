import assert from "node:assert/strict";
import test from "node:test";
import { Graph } from "../src/graph";

const origin = "https://graph.microsoft.com";
const bearer = "graph-fake-secret";
const folder = "folder+id/=";
const encoded = encodeURIComponent(folder);
const original = `/v1.0/me/mailFolders/${encoded}/messages/delta`;
const slash = `${origin}${original}`;
const keyed = `${origin}/v1.0/me/mailfolders('${encoded}')/messages/delta`;
const delta = `${keyed}?$deltatoken=round%2B1`;
const msg = (id: string, day: number) => ({ id, receivedDateTime: `2026-03-${String(day).padStart(2, "0")}T07:00:00Z` });

function fake(handler: (url: URL, headers: Headers) => Response | object): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, origin);
    assert.equal(init?.redirect, "error");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${bearer}`);
    assert.match(headers.get("prefer") ?? "", /^IdType="ImmutableId"/);
    const result = handler(url, headers);
    return result instanceof Response ? result : Response.json(result);
  };
}

test("Graph completes a paged baseline, keeps only newest, and drains live pages without losing the delta checkpoint", async () => {
  const deltaRequests: string[] = [];
  const graph = new Graph(bearer, "INBOX", fake((url) => {
    if (url.pathname === "/v1.0/me/mailFolders/inbox") return { id: folder };
    if (!url.pathname.endsWith("/delta")) {
      const [, subject, child] = /^\/v1\.0\/me\/messages\/([^/]+)(\/attachments)?$/.exec(url.pathname)!;
      return child ? { value: [] } : { id: subject, subject };
    }
    deltaRequests.push(url.href);
    if (url.searchParams.get("changeType") === "created") {
      assert.equal(url.pathname, original);
      assert.equal(url.searchParams.get("$select"), "id,receivedDateTime");
      return { value: [msg("old", 2), msg("latest", 20)], "@odata.nextLink": `${keyed}?$skiptoken=base-next` };
    }
    if (url.searchParams.get("$skiptoken") === "base-next") {
      return { value: [msg("next-newest", 10), msg("oldest", 1)], "@odata.deltaLink": delta };
    }
    if (url.searchParams.get("$deltatoken") === "round+1") {
      return {
        value: [msg("live-a", 23), { id: "read-only", isRead: true }, msg("live-b", 24), { id: "removed", "@removed": { reason: "deleted" } }],
        "@odata.nextLink": `${slash}?%24skiptoken=live-next`,
      };
    }
    assert.equal(url.searchParams.get("$skiptoken"), "live-next");
    return { value: [msg("live-c", 24)], "@odata.deltaLink": `${slash}?$deltatoken=round-2` };
  }));
  const expected = [[], ["latest"], ["next-newest"], ["live-a"], ["live-b"], ["live-c"]];
  let state;
  for (const [index, ids] of expected.entries()) {
    const page = await graph.poll(state, 2, 1);
    assert.deepEqual(page.messages.map((value) => value.messageId), ids);
    assert.equal(page.hasMore, index !== 2 && index !== 5);
    assert.ok(!JSON.stringify(page.state).includes(bearer));
    state = JSON.parse(JSON.stringify(page.state));
  }
  assert.equal(deltaRequests.length, 4, "buffer-only calls do not replay server pages");
  assert.deepEqual(state, { folder, url: `${slash}?$deltatoken=round-2`, kind: "delta" });
});

test("Graph zero-backfill still consumes all baseline pages and reports an expired delta cursor", async () => {
  const graph = new Graph(bearer, folder, fake((url) => {
    if (url.pathname === `/v1.0/me/mailFolders/${encoded}`) return { id: folder };
    if (url.searchParams.has("changeType")) return { value: [msg("old", 2)], "@odata.nextLink": `${slash}?$skiptoken=seed` };
    if (url.searchParams.has("$skiptoken")) return { value: [msg("other", 3)], "@odata.deltaLink": delta };
    return new Response(bearer, { status: 410 });
  }));
  const first = await graph.poll(undefined, 0, 10);
  assert.deepEqual(first.messages, []);
  assert.equal(first.hasMore, true);
  const second = await graph.poll(first.state, 0, 10);
  assert.deepEqual(second.messages, []);
  assert.equal(second.hasMore, false);
  await assert.rejects(graph.poll(second.state, 0, 10), /expired.*reset/i);
});

test("Graph handles deleted messages between delta and inspection without swallowing other errors", async () => {
  let status = 429;
  const graph = new Graph(bearer, "INBOX", fake((url) => {
    if (url.pathname === "/v1.0/me/mailFolders/inbox") return { id: folder };
    if (url.pathname === "/v1.0/me/messages/gone") return new Response(null, { status });
    return { value: [msg("gone", 3)], "@odata.deltaLink": delta };
  }));
  await assert.rejects(graph.poll(undefined, 1, 1), /429/);
  status = 404;
  assert.deepEqual(await graph.poll(undefined, 1, 1), {
    messages: [], state: { folder, kind: "delta", url: delta }, hasMore: false,
  });
});

test("Graph rejects cross-origin, wrong-folder and other forged links before making an authorized request", async () => {
  const forged = [
    `https://graph.microsoft.com.attacker.test${original}?$skiptoken=x`,
    `https://graph.microsoft.com@attacker.test${original}?$skiptoken=x`,
    `http://graph.microsoft.com${original}?$skiptoken=x`,
    `${origin}/v1.0/me/mailFolders/wrong/messages/delta?$skiptoken=x`,
    `${origin}/v1.0/me/messages?$skiptoken=x`,
    `${origin}/beta/me/mailFolders/${encoded}/messages/delta?$skiptoken=x`,
    `${slash}?$skiptoken=x&access_token=${bearer}`,
    `${slash}?$skiptoken=${bearer}`,
    `${slash}?$skiptoken=pre-${bearer}-post`,
    `${slash}?$skiptoken=a&%24skiptoken=b`,
    `${slash}?$skiptoken=x#fragment`,
  ];
  for (const url of forged) {
    const calls: string[] = [];
    const graph = new Graph(bearer, "inbox", fake((request) => {
      calls.push(request.pathname);
      if (request.pathname === "/v1.0/me/mailFolders/inbox") return { id: folder };
      return { value: [], "@odata.nextLink": url };
    }));
    await assert.rejects(graph.poll(undefined, 0, 10), /invalid/i);
    assert.equal(calls.length, 2);
    await assert.rejects(graph.poll({ folder, url, kind: "next" }, 0, 10), /invalid/i);
    assert.equal(calls.length, 2, "forged saved URLs are never fetched");
  }
});

test("Graph negotiates explicit body format and downloads only fixed raw file paths under a byte limit", async () => {
  const calls: string[] = [];
  const graph = new Graph(bearer, "inbox", fake((url, headers) => {
    calls.push(url.pathname);
    if (url.pathname.endsWith("/$value")) {
      assert.equal(url.pathname, "/v1.0/me/messages/msg/attachments/att%2F%2B%3D/$value");
      return new Response("abc");
    }
    if (url.pathname.endsWith("/attachments")) {
      return {
        value: url.searchParams.has("$skip") ? [] : [
          { "@odata.type": "#microsoft.graph.fileAttachment", id: "att/+=", name: "one.txt", contentType: "text/plain", size: 3 },
          { "@odata.type": "#microsoft.graph.referenceAttachment", id: "link", sourceUrl: "https://external.example/file" },
        ],
        ...(url.searchParams.has("$skip") ? {} : { "@odata.nextLink": `${origin}/v1.0/me/messages('msg')/attachments?$skip=1` }),
      };
    }
    assert.equal(url.pathname, "/v1.0/me/messages/msg");
    if (url.searchParams.get("$select") === "id,body") {
      assert.match(headers.get("prefer") ?? "", /outlook\.body-content-type="html"/);
      return { id: "msg", body: { contentType: "html", content: "<p>hello</p>" } };
    }
    return {
      id: "msg", conversationId: "thread",
      from: { emailAddress: { address: "from@example.test" } },
      toRecipients: [{ emailAddress: { address: "to@example.test" } }],
      bodyPreview: "snippet",
    };
  }));
  const message = await graph.inspect("msg");
  assert.deepEqual(message.to, ["to@example.test"]);
  assert.equal(message.threadId, "thread");
  assert.equal(await graph.body("msg", "html"), "<p>hello</p>");
  assert.equal(message.attachments?.length, 1);
  const selected = message.attachments![0];
  await assert.rejects(graph.download("msg", selected, 2), /byte limit/i);
  assert.ok(!calls.some((path) => path.endsWith("/$value")));
  await assert.rejects(graph.download("msg", { ...selected, size: 1 }, 2), /byte limit/i);
  assert.equal((await graph.download("msg", selected, 3)).toString(), "abc");
});
