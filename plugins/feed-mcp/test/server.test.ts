import { PassThrough } from "node:stream";
import { EVENTS_EXTENSION, JsonRpcError, JsonRpcResponse, PluginRpcError, SERVER_NAME, SERVER_VERSION } from "../src/contract";
import { FeedApi } from "../src/feed_http";
import { handleRpcMessage, listEventDescriptors, runStdio } from "../src/server";
import { assert, configFor, document, items, test, transport } from "./helpers";

const config = configFor({ news: "https://feeds.test/news.xml?token=secret-token" });

async function call(method: string, params?: unknown, options: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
  const served = transport(() => document(items(2)));
  const response = await handleRpcMessage({ jsonrpc: "2.0", id: 1, method, params }, { config, api: served.api, log: () => {}, ...options });
  assert.ok(response !== null);
  return response;
}

const pollParams = { name: "feed.item.published", arguments: { feed: "news", initialFetchLimit: 1 } };

test("the handshake advertises the events extension and no tools", async () => {
  const discover = (await call("server/discover")).result as Record<string, unknown>;
  assert.deepEqual(discover.capabilities, { extensions: { [EVENTS_EXTENSION]: {} } });
  assert.deepEqual((discover as { _meta?: Record<string, unknown> })._meta, {
    "io.modelcontextprotocol/serverInfo": { name: SERVER_NAME, version: SERVER_VERSION },
  });
  assert.deepEqual((discover as { supportedVersions?: unknown }).supportedVersions, ["2026-07-28"]);
  assert.deepEqual(listEventDescriptors().events.map((event) => event.name), ["feed.item.published"]);
  const modern = await call("initialize", { protocolVersion: "2026-07-28" });
  assert.equal((modern.result as Record<string, unknown>).protocolVersion, "2026-07-28");
  assert.deepEqual((modern.result as Record<string, unknown>).serverInfo, { name: SERVER_NAME, version: SERVER_VERSION });
  const legacy = await call("initialize", { protocolVersion: "2025-01-01" });
  assert.equal((legacy.result as Record<string, unknown>).protocolVersion, "2025-11-25");
});

test("tools are not part of this plugin", async () => {
  assert.deepEqual((await call("tools/list")).result, { tools: [] });
  const callTool = await call("tools/call", { name: "publish", arguments: {} });
  assert.equal(callTool.error?.code, JsonRpcError.MethodNotFound);
});

test("events/list and a poll round trip", async () => {
  const list = await call("events/list");
  assert.equal((list.result as { events: unknown[] }).events.length, 1);
  const polled = await call("events/poll", pollParams);
  const result = polled.result as { events: unknown[]; cursor: string | null; hasMore: boolean; resultType: string };
  assert.equal(result.resultType, "complete");
  assert.equal(result.events.length, 1);
  assert.ok(result.cursor);
  assert.equal(result.hasMore, false);
});

test("protocol errors use the documented codes", async () => {
  const unknown = await call("events/poll", { name: "nope" });
  assert.equal(unknown.error?.code, JsonRpcError.EventNotFound);
  assert.deepEqual(unknown.error?.data, { kind: "event" });
  for (const params of [{}, { ...pollParams, cursor: 5 }, { ...pollParams, maxEvents: -1 }, { ...pollParams, arguments: [] }]) {
    const error = (await call("events/poll", params)).error;
    assert.equal(error?.code, JsonRpcError.InvalidParams);
  }
  assert.equal((await call("no/such/method")).error?.code, JsonRpcError.MethodNotFound);
  const invalid = await handleRpcMessage({ jsonrpc: "1.0" });
  assert.equal(invalid?.error?.code, JsonRpcError.InvalidRequest);
  assert.equal(await handleRpcMessage({ jsonrpc: "2.0", method: "ping" }), null, "notifications get no response");
});

test("configuration problems are reported without a stack trace", async () => {
  const response = await handleRpcMessage({ jsonrpc: "2.0", id: "x", method: "events/list" }, { env: {}, log: () => {} });
  assert.equal(response?.error?.code, JsonRpcError.InvalidParams);
  assert.match(response?.error?.message ?? "", /FEED_SOURCES/u);
});

test("upstream failures are protocol errors that never leak the source URL", async () => {
  const served = transport(() => ({ status: 403, body: "denied" }));
  const response = await handleRpcMessage({ jsonrpc: "2.0", id: 1, method: "events/poll", params: pollParams }, {
    config,
    api: served.api,
    log: () => {},
  });
  assert.equal(response?.error?.code, JsonRpcError.InternalError);
  assert.deepEqual(response?.error?.data, { kind: "feed_error", status: 403 });
  assert.match(response?.error?.message ?? "", /HTTP 403/u);
  assert.ok(!JSON.stringify(response).includes("secret-token"));
  assert.ok(!JSON.stringify(response).includes("feeds.test"));
});

test("any source URL that reaches an error message is redacted", async () => {
  const leaky = {
    fetch: async (url: URL) => {
      throw new PluginRpcError(JsonRpcError.InternalError, `upstream rejected ${url.href}`);
    },
  } as unknown as FeedApi;
  const response = await handleRpcMessage({ jsonrpc: "2.0", id: 1, method: "events/poll", params: pollParams }, { config, api: leaky, log: () => {} });
  assert.equal(response?.error?.message, "upstream rejected [feed url]");
  const crash = await handleRpcMessage({ jsonrpc: "2.0", id: 1, method: "events/poll", params: pollParams }, {
    config,
    api: { fetch: async () => { throw new TypeError("boom secret-token"); } } as unknown as FeedApi,
    log: () => {},
  });
  assert.equal(crash?.error?.code, JsonRpcError.InternalError);
  assert.equal(crash?.error?.message, "Internal feed plugin error.");
});

test("stdio framing answers requests and ignores malformed lines", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk) => { text += String(chunk); });
  const served = transport(() => document(items(1)));
  const done = runStdio(input, output, { config, api: served.api, log: () => {} });
  const lines = [
    "{not json",
    JSON.stringify({ jsonrpc: "2.0", method: "ping" }),
    JSON.stringify({ jsonrpc: "2.0", id: "a", method: "server/discover" }),
    JSON.stringify({ jsonrpc: "2.0", id: "b", method: "events/poll", params: pollParams }),
    "",
  ];
  input.end(`${lines.join("\n")}\n`);
  await done;
  const responses = text.trim().split("\n").map((line) => JSON.parse(line) as JsonRpcResponse) as JsonRpcResponse[];
  assert.deepEqual(responses.map((response) => response.id), [null, "a", "b"]);
  assert.equal(responses[0].error?.code, JsonRpcError.ParseError);
  assert.equal((responses[1].result as { resultType?: string }).resultType, "complete");
  assert.equal((responses[2].result as { events: unknown[] }).events.length, 1);
  assert.ok(!text.includes("\n\n"), "one response per line");
});
