import { createFakeApi, jsonResponse, test, assert } from "./helpers";
import { handleRpcMessage } from "../src/server";
import { discoverResult, initializeResult } from "../src/contract";
import { listEventDescriptors } from "../src/server";

const REPO = "example/playground";

test("server/discover returns the modern handshake with the events extension", async () => {
  const response = await handleRpcMessage({ jsonrpc: "2.0", id: 1, method: "server/discover" });
  assert.ok(response);
  assert.equal(response.error, undefined);
  const result = response.result as Record<string, unknown>;
  assert.equal(result.resultType, "complete");
  assert.deepEqual(result.supportedVersions, ["2026-07-28"]);
  assert.deepEqual((result.capabilities as Record<string, unknown>).extensions, {
    "io.modelcontextprotocol/events": {},
  });
  assert.deepEqual(result._meta, {
    "io.modelcontextprotocol/serverInfo": { name: "agentinbox-github-mcp", version: "0.1.0" },
  });
  assert.equal(result.serverInfo, undefined);
  assert.deepEqual(discoverResult(), result);
});

test("initialize falls back to the legacy protocol version", async () => {
  const response = await handleRpcMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "uxc" } },
  });
  assert.ok(response);
  const result = response.result as Record<string, unknown>;
  assert.equal(result.protocolVersion, "2025-11-25");
  assert.ok((result.capabilities as Record<string, unknown>).tools);
  assert.deepEqual(initializeResult("2025-11-25"), result);
});

test("notifications never produce responses", async () => {
  const response = await handleRpcMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(response, null);
});

test("ping answers an empty result", async () => {
  const response = await handleRpcMessage({ jsonrpc: "2.0", id: 3, method: "ping" });
  assert.ok(response);
  assert.deepEqual(response.result, {});
});

test("events/list returns the four GitHub event descriptors with poll delivery", async () => {
  const response = await handleRpcMessage({ jsonrpc: "2.0", id: 4, method: "events/list" });
  assert.ok(response);
  const result = response.result as ReturnType<typeof listEventDescriptors>;
  assert.equal(result.resultType, "complete");
  assert.deepEqual(
    result.events.map((descriptor) => descriptor.name),
    ["github.repo.events", "github.pr.activity", "github.pr.checks_settled", "github.repo.ci_runs"],
  );
  for (const descriptor of result.events) {
    assert.deepEqual(descriptor.delivery, ["poll"]);
    assert.equal(descriptor.inputSchema.type, "object");
    assert.equal(descriptor.payloadSchema.type, "object");
    assert.ok(descriptor.description.length > 20);
  }
  const prActivity = result.events.find((descriptor) => descriptor.name === "github.pr.activity")!;
  assert.deepEqual(prActivity.inputSchema.required, ["repo", "number"]);
  const checks = result.events.find((descriptor) => descriptor.name === "github.pr.checks_settled")!;
  assert.deepEqual(checks.inputSchema.required, ["repo", "number"]);
  const ciRuns = result.events.find((descriptor) => descriptor.name === "github.repo.ci_runs")!;
  assert.deepEqual(ciRuns.inputSchema.required, ["repo"]);
  // The payload schema must accept every phase the poller actually emits,
  // including the record-only baseline snapshot.
  const schema = checks.payloadSchema as { properties?: { phase?: { enum?: string[] } } };
  assert.deepEqual(schema.properties?.phase?.enum, ["baseline", "first_failure", "settled", "incomplete", "terminal"]);
});

test("events/poll rejects malformed per-subscription wake arguments before polling GitHub", async () => {
  for (const [name, field, value] of [
    ["github.pr.checks_settled", "terminalWakeClass", "windowed"],
    ["github.pr.activity", "ownIssueCommentIds", [7, 7]],
    ["github.pr.activity", "ownReviewCommentIds", ["7"]],
    ["github.pr.activity", "ownReviewCommentIds", [Number.MAX_SAFE_INTEGER + 1]],
  ] as const) {
    const response = await handleRpcMessage({
      jsonrpc: "2.0", method: "events/poll", id: 5,
      params: { name, arguments: { repo: REPO, number: 55, [field]: value } },
    }, { api: createFakeApi([]) });
    assert.equal(response?.error?.code, -32602);
    assert.match(response?.error?.message ?? "", new RegExp(field));
  }
});

test("events/poll with an unknown event name fails with -32023", async () => {
  const response = await handleRpcMessage({
    jsonrpc: "2.0",
    id: 5,
    method: "events/poll",
    params: { name: "github.nope", cursor: null },
  });
  assert.ok(response);
  assert.equal(response.error?.code, -32023);
});

test("events/poll without a name fails with -32602", async () => {
  const response = await handleRpcMessage({ jsonrpc: "2.0", id: 6, method: "events/poll", params: { cursor: null } });
  assert.ok(response);
  assert.equal(response.error?.code, -32602);
});

test("events/poll with a malformed cursor fails with -32602", async () => {
  const response = await handleRpcMessage({
    jsonrpc: "2.0",
    id: 7,
    method: "events/poll",
    params: { name: "github.repo.events", arguments: { repo: REPO }, cursor: "###not-base64url" },
  });
  assert.ok(response);
  assert.equal(response.error?.code, -32602);
  assert.deepEqual(response.error?.data, { field: "cursor", reason: "malformed" });
});

test("events/poll with a cursor from another event kind fails closed", async () => {
  const response = await handleRpcMessage({
    jsonrpc: "2.0",
    id: 8,
    method: "events/poll",
    params: {
      name: "github.pr.activity",
      arguments: { repo: REPO, number: 55 },
      cursor: Buffer.from(JSON.stringify({ v: 1, kind: "repo.events" })).toString("base64url"),
    },
  });
  assert.ok(response);
  assert.equal(response.error?.code, -32602);
  assert.deepEqual(response.error?.data, { field: "cursor", reason: "wrong_kind" });
});

test("tools/call with an unknown tool fails with -32602", async () => {
  const response = await handleRpcMessage({
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: { name: "nope", arguments: {} },
  });
  assert.ok(response);
  assert.equal(response.error?.code, -32602);
});

test("upstream GitHub failures surface as sanitized -32000 errors", async () => {
  const api = createFakeApi([
    {
      match: (url) => url.includes(`/repos/${REPO.split("/")[0]}/${REPO.split("/")[1]}/events`),
      respond: () => jsonResponse({ message: "Bad credentials" }, 401),
    },
  ]);
  const response = await handleRpcMessage(
    { jsonrpc: "2.0", id: 10, method: "events/poll", params: { name: "github.repo.events", arguments: { repo: REPO }, cursor: null } },
    { api },
  );
  assert.ok(response);
  assert.equal(response.error?.code, -32000);
  assert.ok(response.error?.message.includes("401"));
  assert.ok(!response.error?.message.includes("test-token"));
});

test("unknown methods fail with -32601", async () => {
  const response = await handleRpcMessage({ jsonrpc: "2.0", id: 11, method: "resources/list" });
  assert.ok(response);
  assert.equal(response.error?.code, -32601);
});

test("non-JSON-RPC input fails with -32600", async () => {
  const response = await handleRpcMessage({ hello: "world" });
  assert.ok(response);
  assert.equal(response.error?.code, -32600);
});

test("github.pr.activity 404 pull request surfaces as invalid params", async () => {
  const api = createFakeApi([
    { match: (url) => url.endsWith("/pulls/999"), respond: () => jsonResponse({ message: "Not Found" }, 404) },
  ]);
  const response = await handleRpcMessage(
    {
      jsonrpc: "2.0",
      id: 12,
      method: "events/poll",
      params: { name: "github.pr.activity", arguments: { repo: REPO, number: 999 }, cursor: null },
    },
    { api },
  );
  assert.ok(response);
  assert.equal(response.error?.code, -32602);
});
