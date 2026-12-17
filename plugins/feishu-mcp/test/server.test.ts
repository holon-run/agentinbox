import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
  computeIntakeScopeDigest,
  FeishuEvents,
  normalizeLiveEvent,
  resolveEvent,
  type CollectEventsResult,
  type UnidentifiableEventDiagnostic,
} from "../src/events";
import {
  FeishuClient,
  MESSAGE_EVENT,
  type ConnectionState,
  type LiveFeed,
  type VerifiedAppIdentity,
} from "../src/feishu";
import { createServer, type FeishuPluginClient } from "../src/server";

class FixtureFeed implements LiveFeed {
  receive!: (event: unknown) => void;
  transition!: (status: ConnectionState) => void;
  starts = 0;
  closes = 0;
  start(receive: FixtureFeed["receive"], transition: FixtureFeed["transition"]) {
    this.starts++;
    this.receive = receive;
    this.transition = transition;
    transition("connected");
  }
  close() {
    this.closes++;
  }
}

const DEFAULT_IDENTITY: VerifiedAppIdentity = {
  appId: "cli_example_app_01",
  environment: "open.feishu.cn",
  botOpenId: "ou_bot_example_01",
};

function message(
  id: string,
  chat: string | null = "oc_main",
  mentions: string[] = [],
  type = "group",
  options: { omitEventId?: boolean; omitMessageId?: boolean; eventType?: string; createTime?: string } = {},
) {
  return {
    ...(options.omitEventId ? {} : { event_id: `evt_${id}` }),
    ...(options.eventType ? { event_type: options.eventType } : {}),
    message: {
      ...(options.omitMessageId ? {} : { message_id: `om_${id}` }),
      ...(chat === null ? {} : { chat_id: chat }),
      chat_type: type,
      message_type: "text",
      ...(options.createTime === undefined ? { create_time: "1796454000000" } : { create_time: options.createTime }),
      content: `{"text":"hello ${id}"}`,
      mentions: mentions.map((open_id) => ({ id: { open_id } })),
    },
  };
}

function fakeClient(feed: FixtureFeed, identity: VerifiedAppIdentity = DEFAULT_IDENTITY, env: NodeJS.ProcessEnv = {}): FeishuPluginClient {
  return {
    env,
    environment: identity.environment,
    verifyAppIdentity: async () => identity,
    botOpenId: async () => identity.botOpenId,
    start: (receive, transition) => feed.start(receive, transition),
    close: () => feed.close(),
    send: async () => ({ messageId: "om_sent" }),
    upload: async () => "file_key",
    listChats: async () => ({ items: [], has_more: false }),
    getChat: async () => ({}),
    getMessage: async () => ({}),
    listMessages: async () => ({ items: [], has_more: false }),
    messageResource: async () => { throw new Error("unused"); },
    driveFile: async () => { throw new Error("unused"); },
    wikiDocument: async () => { throw new Error("unused"); },
    exportDocument: async () => { throw new Error("unused"); },
  };
}

test("discovers MCP event descriptors with exclusive live_only metadata without credentials or network", async () => {
  const { handle } = createServer(() => { throw new Error("not used"); });
  const call = async (method: string, params = {}) => {
    const response = await handle({ jsonrpc: "2.0", id: 1, method, params });
    assert.ok(response && "result" in response);
    return response.result as Record<string, unknown>;
  };
  const discover = await call("server/discover");
  assert.deepEqual(discover, {
    resultType: "complete",
    supportedVersions: ["2026-07-28"],
    capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } },
    _meta: { "io.modelcontextprotocol/serverInfo": { name: "agentinbox-feishu-mcp", version: "0.1.0" } },
  });
  assert.match(JSON.stringify(await call("initialize")), /2025-11-25/);
  const listed = await call("events/list");
  const descriptors = listed.events as Array<Record<string, unknown>>;
  assert.deepEqual(descriptors.map((d) => d.name), ["feishu.mentions", "feishu.chat.messages"]);
  for (const descriptor of descriptors) {
    assert.deepEqual(descriptor._meta, {
      "io.holon.consumption": {
        schemaVersion: 1,
        mode: "exclusive_single_consumer",
        recovery: "live_only",
      },
    });
  }
  assert.match(JSON.stringify(await call("tools/list")), /send_text.*send_post.*send_file/);
});

test("events/resolve verifies app identity without opening WebSocket and compiles bounded routes", async () => {
  const feed = new FixtureFeed();
  let verifyCalls = 0;
  const client = fakeClient(feed, DEFAULT_IDENTITY);
  client.verifyAppIdentity = async () => {
    verifyCalls++;
    return DEFAULT_IDENTITY;
  };
  const { handle } = createServer(() => client);

  const rpc = async (method: string, params: Record<string, unknown>) =>
    handle({ jsonrpc: "2.0", id: 1, method, params });

  const chatRes = await rpc("events/resolve", {
    schemaVersion: 1,
    name: "feishu.chat.messages",
    arguments: { chatId: "oc_alpha" },
    installationScope: {},
  });
  assert.ok(chatRes && "result" in chatRes);
  assert.deepEqual(chatRes.result, {
    schemaVersion: 1,
    consumption: { mode: "exclusive_single_consumer", recovery: "live_only" },
    verifiedUpstream: {
      environment: "open.feishu.cn",
      principalKind: "feishu_app",
      principalId: "cli_example_app_01",
    },
    stream: {
      streamId: "live_events",
      intakeScopeDigest: computeIntakeScopeDigest(),
      intakeArguments: {},
    },
    route: {
      schemaVersion: 1,
      mode: "filtered",
      anyOf: [{
        allOf: [
          { key: "event_type", op: "eq", values: [MESSAGE_EVENT] },
          { key: "chat_id", op: "eq", values: ["oc_alpha"] },
        ],
      }],
    },
  });

  const multiChat = await rpc("events/resolve", {
    schemaVersion: 1,
    name: "feishu.chat.messages",
    arguments: { chatIds: ["oc_gamma", "oc_alpha"] },
  });
  assert.ok(multiChat && "result" in multiChat);
  assert.deepEqual((multiChat.result as { route: unknown }).route, {
    schemaVersion: 1,
    mode: "filtered",
    anyOf: [{
      allOf: [
        { key: "event_type", op: "eq", values: [MESSAGE_EVENT] },
        { key: "chat_id", op: "in", values: ["oc_alpha", "oc_gamma"] },
      ],
    }],
  });

  const allChats = await rpc("events/resolve", {
    schemaVersion: 1,
    name: "feishu.chat.messages",
    arguments: { allChats: true },
  });
  assert.ok(allChats && "result" in allChats);
  assert.deepEqual((allChats.result as { route: unknown }).route, {
    schemaVersion: 1,
    mode: "match_all",
  });

  const mentionDefault = await rpc("events/resolve", {
    schemaVersion: 1,
    name: "feishu.mentions",
    arguments: {},
  });
  assert.ok(mentionDefault && "result" in mentionDefault);
  assert.deepEqual((mentionDefault.result as { route: unknown }).route, {
    schemaVersion: 1,
    mode: "filtered",
    anyOf: [{
      allOf: [
        { key: "event_type", op: "eq", values: [MESSAGE_EVENT] },
        { key: "mention_open_id", op: "eq", values: ["ou_bot_example_01"] },
      ],
    }],
  });

  const mentionScoped = await rpc("events/resolve", {
    schemaVersion: 1,
    name: "feishu.mentions",
    arguments: { openId: "ou_custom_user", chatId: "oc_alpha" },
  });
  assert.ok(mentionScoped && "result" in mentionScoped);
  assert.deepEqual((mentionScoped.result as { route: unknown }).route, {
    schemaVersion: 1,
    mode: "filtered",
    anyOf: [{
      allOf: [
        { key: "event_type", op: "eq", values: [MESSAGE_EVENT] },
        { key: "chat_id", op: "eq", values: ["oc_alpha"] },
        { key: "mention_open_id", op: "eq", values: ["ou_custom_user"] },
      ],
    }],
  });

  // Invalid / missing selections fail closed without widening or starting WS.
  for (const badParams of [
    { schemaVersion: 2, name: "feishu.chat.messages", arguments: { chatId: "oc_a" } },
    { schemaVersion: 1, name: "feishu.unknown", arguments: {} },
    { schemaVersion: 1, name: "feishu.chat.messages", arguments: {} },
    { schemaVersion: 1, name: "feishu.chat.messages", arguments: { allChats: false } },
    { schemaVersion: 1, name: "feishu.chat.messages", arguments: { chatIds: [] } },
    { schemaVersion: 1, name: "feishu.chat.messages", arguments: { chatIds: ["oc_a", "oc_a"] } },
    { schemaVersion: 1, name: "feishu.chat.messages", arguments: { chatId: " oc_a " } },
    { schemaVersion: 1, name: "feishu.chat.messages", arguments: { chatId: "oc_a", allChats: true } },
    { schemaVersion: 1, name: "feishu.chat.messages", arguments: { chatId: "oc_a", eventTypes: ["other"] } },
    { schemaVersion: 1, name: "feishu.mentions", arguments: { chatId: "oc_a", chatIds: ["oc_b"] } },
    { schemaVersion: 1, name: "feishu.chat.messages", arguments: { chatId: "oc_a" }, installationScope: { connector_id: "leak" } },
    { schemaVersion: 1, name: "feishu.chat.messages", arguments: { chatId: "oc_a" }, ownerAgentId: "agent_a" },
  ]) {
    const err = await rpc("events/resolve", badParams);
    assert.ok(err && "error" in err, `expected error for ${JSON.stringify(badParams)}`);
    assert.ok(err.error.data && typeof err.error.data.code === "string");
  }

  // Legacy events/poll is rejected and opens 0 receivers.
  const pollErr = await rpc("events/poll", { name: "feishu.chat.messages", arguments: { chatId: "oc_a" } });
  assert.ok(pollErr && "error" in pollErr);
  assert.equal(pollErr.error.data?.code, "INVALID_ARGUMENTS");

  assert.equal(verifyCalls, 5);
  assert.equal(feed.starts, 0);
});

test("single live stream deduplicates once, builds cross-descriptor envelopes, omits missing routing keys, and diagnoses unidentifiable events", async () => {
  const feed = new FixtureFeed();
  const diagnostics: UnidentifiableEventDiagnostic[] = [];
  const events = new FeishuEvents(feed, {}, { onDiagnostic: (d) => diagnostics.push(d) });
  const collect = (params: Record<string, unknown> = {}): CollectEventsResult =>
    events.collect({ schemaVersion: 1, streamId: "live_events", intakeArguments: {}, ...params }, DEFAULT_IDENTITY);

  const baseline = collect({ cursor: null });
  assert.deepEqual(baseline.events, []);
  assert.equal(baseline.gap, null);
  assert.ok(typeof baseline.cursor === "string" && baseline.cursor.length > 0);
  assert.equal(feed.starts, 1);

  // Duplicate event_id is deduplicated once at the source.
  feed.receive(message("dup1", "oc_alpha", ["ou_bot_example_01", "ou_other"]));
  feed.receive(message("dup1", "oc_alpha", ["ou_bot_example_01", "ou_other"]));
  // Safe namespaced message_id fallback for im.message.receive_v1 when event_id is absent.
  feed.receive(message("fallback1", "oc_beta", [], "p2p", { omitEventId: true }));
  // Missing chat_id keeps event with fail-closed routingKeys (chat_id omitted).
  feed.receive(message("nochat", null, [], "group"));
  // Unidentifiable events: unsafe fallback type without event_id, and missing both IDs.
  feed.receive(message("unsafe_type", "oc_alpha", [], "group", { omitEventId: true, eventType: "im.message.recalled_v1" }));
  feed.receive(message("noid", "oc_alpha", [], "group", { omitEventId: true, omitMessageId: true }));

  // Paging with maxEvents: 1 and pre-commit retry with the same cursor.
  const p1 = collect({ cursor: baseline.cursor, maxEvents: 1 });
  assert.equal(p1.hasMore, true);
  assert.equal(p1.gap, null);
  assert.equal(p1.events.length, 1);
  assert.equal(p1.events[0].sourceEventId, "feishu:event:evt_dup1");
  assert.deepEqual(p1.events[0].eligibleDescriptors, ["feishu.chat.messages", "feishu.mentions"]);
  assert.deepEqual(p1.events[0].routingKeys, {
    event_type: [MESSAGE_EVENT],
    chat_id: ["oc_alpha"],
    chat_type: ["group"],
    message_type: ["text"],
    mention_open_id: ["ou_bot_example_01", "ou_other"],
  });
  assert.equal(p1.events[0].inboxHints.wakeClass, "windowed");
  assert.deepEqual(p1.events[0].descriptorHints, { "feishu.mentions": { wakeClass: "immediate" } });
  // Pre-commit retry returns the same event before cursor advances.
  assert.deepEqual(collect({ cursor: baseline.cursor, maxEvents: 1 }).events, p1.events);

  const p2 = collect({ cursor: p1.cursor, maxEvents: 10 });
  assert.equal(p2.hasMore, false);
  assert.deepEqual(p2.events.map((e) => e.sourceEventId), [
    "feishu:message:om_fallback1",
    "feishu:event:evt_nochat",
  ]);
  assert.deepEqual(p2.events[0].eligibleDescriptors, ["feishu.chat.messages"]);
  assert.equal(p2.events[0].inboxHints.wakeClass, "immediate");
  assert.equal(p2.events[0].descriptorHints, undefined);
  // Missing chat_id omits chat_id and groupKey so filtered routes fail closed.
  assert.equal(p2.events[1].routingKeys.chat_id, undefined);
  assert.equal(p2.events[1].inboxHints.groupKey, undefined);

  // Quiet healthy poll leaves committed cursor unchanged (`""`).
  const idle = collect({ cursor: p2.cursor });
  assert.deepEqual(idle.events, []);
  assert.equal(idle.cursor, "");
  assert.equal(idle.gap, null);

  // Unidentifiable events were quarantined & diagnosed without fabricating random IDs or leaking payload.
  assert.equal(diagnostics.length, 2);
  assert.equal(diagnostics[0].reason, "missing_event_id_unsafe_fallback_type");
  assert.equal(diagnostics[0].eventType, "im.message.recalled_v1");
  assert.equal(diagnostics[1].reason, "missing_event_and_message_id");
  assert.equal(events.diagnostics().unidentifiableEventCount, 2);
  assert.ok(!JSON.stringify(diagnostics).includes("hello unsafe_type"));
  assert.ok(!JSON.stringify(diagnostics).includes("hello noid"));
  assert.equal(feed.starts, 1);
});

test("normalizeLiveEvent never allows message_id fallback for non-safe event types", () => {
  const recalled = normalizeLiveEvent({
    header: { event_type: "im.message.recalled_v1" },
    event: { message: { message_id: "om_1", chat_id: "oc_1" } },
  }, 1796454000000);
  assert.equal(recalled.ok, false);
  if (!recalled.ok) assert.equal(recalled.reason, "missing_event_id_unsafe_fallback_type");

  const withEventIdUnsupported = normalizeLiveEvent({
    header: { event_type: "im.message.reaction.created_v1", event_id: "ev_r1" },
    event: { message: { message_id: "om_1", chat_id: "oc_1" } },
  }, 1796454000000);
  assert.equal(withEventIdUnsupported.ok, false);
  if (!withEventIdUnsupported.ok) assert.equal(withEventIdUnsupported.reason, "unsupported_event_type");
});

test("events/collect reports live_disconnect, buffer_overflow, process_restart, cursor_expired, and rejects invalid cursors", () => {
  let now = 1_796_454_000_000;
  const feed = new FixtureFeed();
  const events = new FeishuEvents(feed, {}, { capacity: 1, cursorTtlMs: 60_000, now: () => now });
  const collect = (instance: FeishuEvents, cursor: string | null) =>
    instance.collect({ schemaVersion: 1, streamId: "live_events", intakeArguments: {}, cursor }, DEFAULT_IDENTITY);

  const baseline = collect(events, null);
  assert.equal(baseline.gap, null);

  // 1) Live disconnect produces non-replayable gap even on empty page.
  now += 1_000;
  feed.transition("reconnecting");
  const disconnected = collect(events, baseline.cursor);
  assert.equal(disconnected.events.length, 0);
  assert.deepEqual(disconnected.gap, {
    kind: "live_disconnect",
    replayable: false,
    reason: "long_connection_disconnected",
    sinceCursor: baseline.cursor,
    observedAt: new Date(now).toISOString(),
  });
  // After committing the gap cursor, the next healthy collect clears the gap.
  feed.transition("connected");
  assert.equal(collect(events, disconnected.cursor).gap, null);

  // 2) Ring buffer overflow produces buffer_overflow gap and returns retained tail.
  now += 1_000;
  feed.receive(message("evicted", "oc_alpha"));
  feed.receive(message("retained", "oc_alpha"));
  const overflow = collect(events, disconnected.cursor);
  assert.equal(overflow.gap?.kind, "buffer_overflow");
  assert.equal(overflow.gap?.replayable, false);
  assert.equal(overflow.gap?.sinceCursor, disconnected.cursor);
  assert.deepEqual(overflow.events.map((e) => e.sourceEventId), ["feishu:event:evt_retained"]);
  assert.equal(collect(events, overflow.cursor).gap, null);

  // 3) Cursor expiration after TTL window reports cursor_expired and skips to live tail.
  now += 65_000;
  const expired = collect(events, overflow.cursor);
  assert.equal(expired.gap?.kind, "cursor_expired");
  assert.equal(expired.gap?.replayable, false);
  assert.equal(expired.gap?.sinceCursor, overflow.cursor);
  assert.equal(collect(events, expired.cursor).gap, null);

  // 4) Active quiet polling past half-TTL refreshes cursor so it never falsely expires.
  now += 35_000;
  const refreshed = collect(events, expired.cursor);
  assert.equal(refreshed.gap, null);
  assert.ok(refreshed.cursor && refreshed.cursor.length > 0);
  now += 35_000;
  assert.equal(collect(events, refreshed.cursor).gap, null);

  // 5) Process restart (new epoch) reports process_restart and transitions to new epoch.
  const restarted = new FeishuEvents(new FixtureFeed(), {}, { capacity: 8, now: () => now });
  const restartPage = collect(restarted, refreshed.cursor);
  assert.equal(restartPage.gap?.kind, "process_restart");
  assert.equal(restartPage.gap?.replayable, false);
  assert.equal(restartPage.gap?.sinceCursor, refreshed.cursor);
  assert.deepEqual(restartPage.events, []);
  assert.equal(collect(restarted, restartPage.cursor).gap, null);

  // 6) Malformed or mismatched-app cursor fails closed with INVALID_CURSOR.
  assert.throws(
    () => collect(restarted, "not-a-valid-cursor!!"),
    (err: unknown) => err instanceof Error && "data" in err && (err as { data: { code: string } }).data.code === "INVALID_CURSOR",
  );
  assert.throws(
    () => restarted.collect(
      { schemaVersion: 1, streamId: "live_events", intakeArguments: {}, cursor: restartPage.cursor },
      { ...DEFAULT_IDENTITY, environment: "open.larksuite.com" },
    ),
    (err: unknown) => err instanceof Error && "data" in err && (err as { data: { code: string } }).data.code === "INVALID_CURSOR",
  );
});

test("resolveEvent rejects tenant-token-only mode and redacts upstream auth/permission failures", async (t) => {
  const token = "fixture_app_token_secret";
  const secret = "fixture_app_secret_value";
  let mode: "ok" | "auth401" | "perm403" | "rate429" | "down503" = "ok";
  const seen: Array<{ url: string; auth?: string; body: Record<string, unknown> }> = [];
  const http = createHttpServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = req.url ?? "";
    const body = raw ? JSON.parse(raw) : {};
    seen.push({ url, auth: req.headers.authorization, body });
    res.setHeader("Content-Type", "application/json");
    if (url.includes("/tenant_access_token/internal")) {
      return res.end(JSON.stringify({ code: 0, tenant_access_token: token, expire: 7200 }));
    }
    if (url.endsWith("/bot/v3/info")) {
      if (mode === "auth401") {
        res.statusCode = 401;
        return res.end(JSON.stringify({ code: 99991663, msg: `${token} ${secret}` }));
      }
      if (mode === "perm403") {
        res.statusCode = 403;
        return res.end(JSON.stringify({ code: 99991672, msg: `${token} ${secret}` }));
      }
      if (mode === "rate429") {
        res.statusCode = 429;
        res.setHeader("Retry-After", "3");
        return res.end(JSON.stringify({ code: 99991400, msg: `${token} ${secret}` }));
      }
      if (mode === "down503") {
        res.statusCode = 503;
        return res.end(JSON.stringify({ msg: `${token} ${secret}` }));
      }
      return res.end(JSON.stringify({ code: 0, bot: { open_id: "ou_bot" } }));
    }
    if (url.endsWith("/om_error/reply")) {
      return res.end(JSON.stringify({ code: 1, msg: `${token} ${secret}` }));
    }
    return res.end(JSON.stringify({ code: 0, data: { message_id: "om_sent", chat_id: "oc_main" } }));
  });
  http.listen(0, "127.0.0.1");
  t.after(() => http.close());
  await new Promise<void>((ready) => http.once("listening", ready));
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}/open-apis`;

  // Tenant-token-only mode cannot resolve live events.
  const tokenOnlyServer = createServer(() => new FeishuClient({
    FEISHU_TENANT_ACCESS_TOKEN: token,
    FEISHU_API_BASE: base,
  }));
  const tokenOnlyRes = await tokenOnlyServer.handle({
    jsonrpc: "2.0", id: 1, method: "events/resolve",
    params: { schemaVersion: 1, name: "feishu.chat.messages", arguments: { chatId: "oc_main" } },
  });
  assert.ok(tokenOnlyRes && "error" in tokenOnlyRes);
  assert.equal(tokenOnlyRes.error.data?.code, "AUTHENTICATION_FAILED");
  assert.ok(!JSON.stringify(tokenOnlyRes).includes(token));

  // App credentials verify identity and classify HTTP errors cleanly without leaking secrets.
  for (const [m, expectedCode, expectedRetryable] of [
    ["auth401", "AUTHENTICATION_FAILED", false],
    ["perm403", "PERMISSION_DENIED", false],
    ["rate429", "RATE_LIMITED", true],
    ["down503", "UPSTREAM_UNAVAILABLE", true],
  ] as const) {
    mode = m;
    const srv = createServer(() => new FeishuClient({
      FEISHU_APP_ID: "cli_fixture", FEISHU_APP_SECRET: secret, FEISHU_API_BASE: base,
    }));
    const res = await srv.handle({
      jsonrpc: "2.0", id: 1, method: "events/resolve",
      params: { schemaVersion: 1, name: "feishu.mentions", arguments: {} },
    });
    assert.ok(res && "error" in res);
    assert.equal(res.error.data?.code, expectedCode);
    assert.equal(res.error.data?.retryable, expectedRetryable);
    assert.ok(!JSON.stringify(res).includes(token));
    assert.ok(!JSON.stringify(res).includes(secret));
  }

  // Happy path: resolveEvent + outbound tool calls with redaction.
  mode = "ok";
  const client = new FeishuClient({
    FEISHU_APP_ID: "cli_fixture", FEISHU_APP_SECRET: secret, FEISHU_API_BASE: base,
  });
  const resolved = await resolveEvent(client, {
    schemaVersion: 1, name: "feishu.mentions", arguments: {},
  });
  assert.equal(resolved.result.verifiedUpstream.principalId, "cli_fixture");
  assert.equal(resolved.result.verifiedUpstream.environment, `127.0.0.1:${(http.address() as AddressInfo).port}`);
  assert.equal(resolved.identity.botOpenId, "ou_bot");

  const { handle } = createServer(() => client);
  const call = (name: string, args: object) => handle({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
  });
  assert.match(JSON.stringify(await call("send_text", { replyToMessageId: "om_anchor", text: "hello" })), /om_sent/);
  assert.match(JSON.stringify(await call("send_post", { chatId: "oc_main", post: { en_us: { content: [] } } })), /om_sent/);
  assert.match(JSON.stringify(await call("send_file", { chatId: "oc_main", fileKey: "file_key" })), /om_sent/);
  const failed = JSON.stringify(await call("send_text", { replyToMessageId: "om_error", text: "hello" }));
  assert.match(failed, /"isError":true/);
  assert.ok(!failed.includes(token) && !failed.includes(secret));
  await call("send_text", { replyToMessageId: "om_anchor", text: "thread", replyInThread: true, uuid: "reply-1" });
  assert.deepEqual(seen.at(-1)?.body, { msg_type: "text", content: '{"text":"thread"}', reply_in_thread: true, uuid: "reply-1" });
});
