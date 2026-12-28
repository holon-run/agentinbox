import { handleRpcMessage, listEventDescriptors } from "../src/server";
import { config, assert, json, message, replay, test, transport } from "./helpers";

const CONFIG = config();

test("server/discover advertises the events extension", async () => {
  const response = await handleRpcMessage({ jsonrpc: "2.0", id: 1, method: "server/discover" }, { config: CONFIG });
  assert.ok(response);
  assert.equal(response.error, undefined);
  const result = response.result as Record<string, unknown>;
  assert.equal(result.resultType, "complete");
  assert.deepEqual(result.supportedVersions, ["2026-07-28"]);
  assert.deepEqual((result.capabilities as Record<string, unknown>).extensions, {
    "io.modelcontextprotocol/events": {},
  });
  assert.deepEqual(result._meta, {
    "io.modelcontextprotocol/serverInfo": { name: "agentinbox-ntfy-mcp", version: "0.3.0" },
  });
});

test("initialize falls back to the legacy protocol version", async () => {
  const response = await handleRpcMessage(
    { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-11-25" } },
    { config: CONFIG },
  );
  assert.ok(response);
  const result = response.result as Record<string, unknown>;
  assert.equal(result.protocolVersion, "2025-11-25");
  assert.deepEqual(result.capabilities, { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } });
});

test("notifications are accepted silently", async () => {
  assert.equal(await handleRpcMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, { config: CONFIG }), null);
});

test("malformed requests and unknown methods fail predictably", async () => {
  const invalid = await handleRpcMessage({ id: 1, method: "ping" }, { config: CONFIG });
  assert.equal(invalid?.error?.code, -32600);
  const missing = await handleRpcMessage({ jsonrpc: "2.0", id: 3, method: "nope" }, { config: CONFIG });
  assert.equal(missing?.error?.code, -32601);
});

test("events/list exposes the ntfy event", async () => {
  const response = await handleRpcMessage({ jsonrpc: "2.0", id: 4, method: "events/list" }, { config: CONFIG });
  assert.ok(response);
  const result = response.result as ReturnType<typeof listEventDescriptors>;
  assert.deepEqual(result.events.map((event) => event.name), ["ntfy.message.received"]);
  assert.deepEqual(result.events[0].delivery, ["poll"]);
});

test("unknown events use the SEP-3415 not-found code", async () => {
  const response = await handleRpcMessage(
    { jsonrpc: "2.0", id: 5, method: "events/poll", params: { name: "ntfy.other", arguments: { topic: "alerts" } } },
    { config: CONFIG },
  );
  assert.equal(response?.error?.code, -32023);
});

test("tools/list reflects the host publish policy", async () => {
  const disabled = await handleRpcMessage({ jsonrpc: "2.0", id: 6, method: "tools/list" }, { config: CONFIG });
  assert.deepEqual((disabled?.result as Record<string, unknown>).tools, []);
  const enabled = await handleRpcMessage(
    { jsonrpc: "2.0", id: 7, method: "tools/list" },
    { config: config({ publish: { tools: ["publish_message"], topics: ["alerts"], maxMessageBytes: 4096 } }) },
  );
  assert.deepEqual(((enabled?.result as Record<string, unknown>).tools as Array<{ name: string }>).map((tool) => tool.name), [
    "publish_message",
  ]);
});

test("events/poll loads host configuration lazily", async () => {
  const response = await handleRpcMessage(
    { jsonrpc: "2.0", id: 8, method: "events/poll", params: { name: "ntfy.message.received", arguments: { topic: "alerts" } } },
    { env: {} },
  );
  assert.equal(response?.error?.code, -32602);
  assert.match(String(response?.error?.message), /NTFY_BASE_URL/);
});

test("events/poll returns events and a resumable cursor", async () => {
  const fake = transport([
    { match: () => true, respond: () => replay([message("aa", 100)]) },
  ]);
  const response = await handleRpcMessage(
    {
      jsonrpc: "2.0",
      id: 9,
      method: "events/poll",
      params: { name: "ntfy.message.received", arguments: { topic: "alerts", initialFetchLimit: 5 }, maxEvents: 10 },
    },
    { config: CONFIG, api: fake.api },
  );
  assert.ok(response);
  assert.equal(response.error, undefined);
  const result = response.result as Record<string, unknown>;
  assert.equal(result.resultType, "complete");
  assert.equal(result.truncated, false);
  assert.equal(result.hasMore, false);
  assert.equal((result.events as Array<{ data: { messageId: string } }>)[0].data.messageId, "aa");
  assert.equal(typeof result.cursor, "string");
  assert.equal(result.nextPollMs, 30_000);
});

test("rate limits and HTTP failures keep their typed error data", async () => {
  const limited = transport([{ match: () => true, respond: () => json({ error: "rate" }, 429) }]);
  const response = await handleRpcMessage(
    { jsonrpc: "2.0", id: 10, method: "events/poll", params: { name: "ntfy.message.received", arguments: { topic: "alerts" } } },
    { config: CONFIG, api: limited.api },
  );
  assert.equal(response?.error?.code, -32000);
  assert.equal((response?.error?.data as Record<string, unknown>).kind, "ntfy_rate_limited");
  assert.equal((response?.error?.data as Record<string, unknown>).retryAfterMs, 60_000);

  const broken = transport([{ match: () => true, respond: () => json({ error: "boom" }, 500) }]);
  const failed = await handleRpcMessage(
    { jsonrpc: "2.0", id: 11, method: "events/poll", params: { name: "ntfy.message.received", arguments: { topic: "alerts" } } },
    { config: CONFIG, api: broken.api },
  );
  assert.equal((failed?.error?.data as Record<string, unknown>).kind, "ntfy_http_error");
  assert.equal((failed?.error?.data as Record<string, unknown>).status, 500);
});

test("http base URL emits non-blocking plaintext warning without leaking credentials or messages, and rejects redirects", async () => {
  const token = "tk_ntfy_secret_token_value";
  const secretBody = "private-alert-body-do-not-log";
  const logs: string[] = [];
  const fake = transport(
    [{ match: () => true, respond: () => replay([message("aa", 100, { message: secretBody })]) }],
    { base: new URL("http://ntfy.example.com"), token },
  );
  const env = {
    NTFY_BASE_URL: "http://ntfy.example.com",
    NTFY_TOPICS: "alerts",
    NTFY_ACCESS_TOKEN: token,
  };
  const response = await handleRpcMessage(
    {
      jsonrpc: "2.0",
      id: 12,
      method: "events/poll",
      params: { name: "ntfy.message.received", arguments: { topic: "alerts", initialFetchLimit: 5 } },
    },
    { env, api: fake.api, log: (m) => logs.push(m) },
  );
  assert.ok(response && !response.error);
  assert.equal(fake.requests[0].init.redirect, "error");
  assert.ok(logs.some((line) => /plaintext http/i.test(line)));
  assert.ok(!logs.join("\n").includes(token));
  assert.ok(!logs.join("\n").includes(secretBody));
});
