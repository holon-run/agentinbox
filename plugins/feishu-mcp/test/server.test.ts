import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  bindSubscription,
  encodePushCursor,
  FeishuEvents,
  INBOX_HINTS_META_KEY,
  normalizeLiveEvent,
  parseStreamRequest,
  SUBSCRIPTION_ID_META_KEY,
  type UnidentifiableEventDiagnostic,
} from "../src/events";
import {
  FeishuAuthError,
  FeishuClient,
  MESSAGE_EVENT,
  type ConnectionState,
  type LiveFeed,
  type VerifiedAppIdentity,
} from "../src/feishu";
import { createServer, parseDrainTimeoutMs, runStdio, type FeishuPluginClient } from "../src/server";
import { DirectFrameDispatcher, FairStdioWriter } from "../src/writer";

class FixtureFeed implements LiveFeed {
  receive!: (event: unknown) => void;
  transition!: (status: ConnectionState) => void;
  starts = 0;
  closes = 0;
  open = false;
  autoConnect = true;

  start(receive: FixtureFeed["receive"], transition: FixtureFeed["transition"]) {
    this.starts++;
    this.open = true;
    this.receive = receive;
    this.transition = transition;
    if (this.autoConnect) {
      transition("connected");
    }
  }

  close() {
    if (!this.open) return;
    this.open = false;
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

function fakeClient(
  feed: FixtureFeed,
  identity: VerifiedAppIdentity = DEFAULT_IDENTITY,
  env: NodeJS.ProcessEnv = {},
): FeishuPluginClient {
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

test("discovers push-only MCP event descriptors without credentials, pollIntervalSecs, or io.holon.consumption", async () => {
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
    assert.deepEqual(descriptor.delivery, ["push"]);
    assert.equal(descriptor._meta, undefined);
    const props = (descriptor.inputSchema as { properties: Record<string, unknown> }).properties;
    assert.equal(props.pollIntervalSecs, undefined);
  }
  assert.match(JSON.stringify(await call("tools/list")), /send_text.*send_post.*send_file/);

  // Legacy event methods and non-standard events/push are not registered.
  for (const removedMethod of ["events/resolve", "events/collect", "events/poll", "events/push"]) {
    const res = await handle({ jsonrpc: "2.0", id: 9, method: removedMethod, params: {} });
    assert.ok(res && "error" in res);
    assert.equal(res.error.code, -32601);
  }
});

test("events/stream validates arguments strictly and fails closed without opening WebSocket", async () => {
  const feed = new FixtureFeed();
  let verifyCalls = 0;
  const client = fakeClient(feed, DEFAULT_IDENTITY);
  client.verifyAppIdentity = async () => {
    verifyCalls++;
    return DEFAULT_IDENTITY;
  };
  const frames: Array<Record<string, unknown>> = [];
  const server = createServer(() => client, undefined, {}, { onStreamFrame: (f) => frames.push(f) });

  const open = (id: unknown, params: Record<string, unknown>) =>
    server.handle({ jsonrpc: "2.0", id, method: "events/stream", params });

  for (const [id, badParams, expectedCode, expectedScope] of [
    [null, { name: "feishu.chat.messages", arguments: { chatId: "oc_a" } }, "INVALID_ARGUMENTS", "protocol"],
    [1, { name: "feishu.unknown", arguments: {} }, "INVALID_ARGUMENTS", "subscription"],
    [2, { name: "feishu.chat.messages", arguments: {} }, "INVALID_ARGUMENTS", "subscription"],
    [3, { name: "feishu.chat.messages", arguments: { allChats: false } }, "INVALID_ARGUMENTS", "subscription"],
    [4, { name: "feishu.chat.messages", arguments: { chatIds: [] } }, "INVALID_ARGUMENTS", "subscription"],
    [5, { name: "feishu.chat.messages", arguments: { chatIds: ["oc_a", "oc_a"] } }, "INVALID_ARGUMENTS", "subscription"],
    [6, { name: "feishu.chat.messages", arguments: { chatId: " oc_a " } }, "INVALID_ARGUMENTS", "subscription"],
    [7, { name: "feishu.chat.messages", arguments: { chatId: "oc_a", allChats: true } }, "INVALID_ARGUMENTS", "subscription"],
    [8, { name: "feishu.chat.messages", arguments: { chatId: "oc_a", eventTypes: ["other"] } }, "INVALID_ARGUMENTS", "subscription"],
    [9, { name: "feishu.chat.messages", arguments: { chatId: "oc_a", pollIntervalSecs: 5 } }, "INVALID_ARGUMENTS", "subscription"],
    [10, { name: "feishu.mentions", arguments: { chatId: "oc_a", chatIds: ["oc_b"] } }, "INVALID_ARGUMENTS", "subscription"],
    [11, { name: "feishu.mentions", arguments: { pollIntervalSecs: 5 } }, "INVALID_ARGUMENTS", "subscription"],
    [12, { name: "feishu.chat.messages", arguments: { chatId: "oc_a" }, accountId: "bot_b" }, "INVALID_ARGUMENTS", "subscription"],
    [13, { name: "feishu.chat.messages", arguments: { chatId: "oc_a" }, cursor: "###bad!" }, "INVALID_CURSOR", "subscription"],
    [14, { name: "feishu.chat.messages", arguments: { chatId: "oc_a" }, cursor: "" }, "INVALID_CURSOR", "subscription"],
    [15, { name: "feishu.chat.messages", arguments: { chatId: "oc_a" }, heartbeatMs: 0 }, "INVALID_ARGUMENTS", "subscription"],
  ] as const) {
    const err = await open(id, badParams);
    assert.ok(err && "error" in err, `expected error for ${JSON.stringify(badParams)}`);
    assert.equal(err.error.data?.schemaVersion, 1);
    assert.equal(err.error.data?.code, expectedCode);
    assert.equal(err.error.data?.scope, expectedScope);
    assert.equal(err.error.data?.retryable, false);
  }

  assert.equal(verifyCalls, 0, "syntactic argument validation fails before calling verifyAppIdentity");
  assert.equal(feed.starts, 0, "invalid subscriptions must never open WebSocket");
  assert.equal(frames.length, 0);

  // Missing bot openId on default feishu.mentions fails closed without widening.
  const brokenBotClient = fakeClient(feed, { ...DEFAULT_IDENTITY, botOpenId: "" });
  const brokenServer = createServer(() => brokenBotClient);
  const brokenErr = await brokenServer.handle({
    jsonrpc: "2.0",
    id: 20,
    method: "events/stream",
    params: { name: "feishu.mentions", arguments: {} },
  });
  assert.ok(brokenErr && "error" in brokenErr);
  assert.equal(brokenErr.error.data?.code, "IDENTITY_UNAVAILABLE");
  assert.equal(brokenErr.error.data?.retryable, false);
  assert.equal(feed.starts, 0);
  server.close();
  brokenServer.close();
});

test("single shared WebSocket deduplicates once, routes per subscription, diagnoses unidentifiable events, and cleans up on last cancel", async () => {
  const feed = new FixtureFeed();
  feed.autoConnect = false;
  const diagnostics: UnidentifiableEventDiagnostic[] = [];
  const frames: Array<Record<string, unknown>> = [];
  const server = createServer(
    () => fakeClient(feed, DEFAULT_IDENTITY),
    undefined,
    { onDiagnostic: (d) => diagnostics.push(d), heartbeatMs: 50 },
    { onStreamFrame: (f) => frames.push(f) },
  );

  // Concurrent opens before WS connects must start only one feed.
  const [rA, rB, rC] = await Promise.all([
    server.handle({ jsonrpc: "2.0", id: "sub-A", method: "events/stream", params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" } } }),
    server.handle({ jsonrpc: "2.0", id: "sub-B", method: "events/stream", params: { name: "feishu.mentions", arguments: {} } }),
    server.handle({ jsonrpc: "2.0", id: "sub-C", method: "events/stream", params: { name: "feishu.chat.messages", arguments: { chatIds: ["oc_Y", "oc_X"] } } }),
  ]);
  assert.equal(rA, null);
  assert.equal(rB, null);
  assert.equal(rC, null);
  assert.equal(feed.starts, 1, "concurrent streams open only one WebSocket");
  assert.equal(frames.length, 0, "active notifications wait for connected state");

  // Duplicate active requestId is rejected cleanly without disturbing sub-A.
  const dupId = await server.handle({
    jsonrpc: "2.0", id: "sub-A", method: "events/stream",
    params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" } },
  });
  assert.ok(dupId && "error" in dupId);
  assert.equal(dupId.error.data?.code, "INVALID_ARGUMENTS");
  assert.equal(dupId.error.data?.scope, "protocol");

  // Connect -> all three emit notifications/events/active first.
  feed.transition("connected");
  assert.equal(frames.length, 3);
  for (const frame of frames) {
    assert.equal(frame.method, "notifications/events/active");
    const params = frame.params as Record<string, unknown>;
    assert.equal(params.truncated, false);
    assert.equal(params.heartbeatMs, 50);
    assert.ok(typeof params.cursor === "string" && params.cursor.length > 0);
  }
  assert.deepEqual(
    frames.map((f) => ((f.params as Record<string, unknown>)._meta as Record<string, unknown>)[SUBSCRIPTION_ID_META_KEY]),
    ["sub-A", "sub-B", "sub-C"],
  );

  frames.length = 0;

  // 1) Message in X mentioning bot -> hits A, B, C once each; duplicate event_id is deduplicated once at source.
  feed.receive(message("m1", "oc_X", [DEFAULT_IDENTITY.botOpenId, "ou_other"]));
  feed.receive(message("m1", "oc_X", [DEFAULT_IDENTITY.botOpenId, "ou_other"]));
  assert.equal(frames.length, 3);
  const bySub = new Map(
    frames.map((f) => [
      ((f.params as Record<string, unknown>)._meta as Record<string, unknown>)[SUBSCRIPTION_ID_META_KEY],
      f.params as Record<string, unknown>,
    ]),
  );
  assert.equal(bySub.get("sub-A")?.eventId, "feishu:event:evt_m1");
  assert.equal(bySub.get("sub-B")?.eventId, "feishu:event:evt_m1");
  assert.equal(bySub.get("sub-C")?.eventId, "feishu:event:evt_m1");
  assert.equal(bySub.get("sub-A")?.name, "feishu.chat.messages");
  assert.equal(bySub.get("sub-B")?.name, "feishu.mentions");
  assert.equal(bySub.get("sub-C")?.name, "feishu.chat.messages");
  assert.equal(
    ((bySub.get("sub-A")?._meta as Record<string, unknown>)[INBOX_HINTS_META_KEY] as Record<string, unknown>).wakeClass,
    "windowed",
  );
  assert.equal(
    ((bySub.get("sub-B")?._meta as Record<string, unknown>)[INBOX_HINTS_META_KEY] as Record<string, unknown>).wakeClass,
    "immediate",
  );

  // 2) Plain message in Y -> hits ONLY C; safe message_id fallback when event_id omitted.
  frames.length = 0;
  feed.receive(message("m2", "oc_Y", [], "p2p", { omitEventId: true }));
  assert.equal(frames.length, 1);
  const m2Params = frames[0].params as Record<string, unknown>;
  assert.equal((m2Params._meta as Record<string, unknown>)[SUBSCRIPTION_ID_META_KEY], "sub-C");
  assert.equal(m2Params.eventId, "feishu:message:om_m2");
  assert.equal(((m2Params._meta as Record<string, unknown>)[INBOX_HINTS_META_KEY] as Record<string, unknown>).wakeClass, "immediate");

  // 3) Unmatched chat Z & missing chat_id & unidentifiable events -> 0 deliveries, 2 diagnostics.
  frames.length = 0;
  feed.receive(message("m3", "oc_Z"));
  feed.receive(message("nochat", null));
  feed.receive(message("unsafe_type", "oc_X", [], "group", { omitEventId: true, eventType: "im.message.recalled_v1" }));
  feed.receive(message("noid", "oc_X", [], "group", { omitEventId: true, omitMessageId: true }));
  assert.equal(frames.length, 0);
  assert.equal(diagnostics.length, 2);
  assert.equal(diagnostics[0].reason, "missing_event_id_unsafe_fallback_type");
  assert.equal(diagnostics[1].reason, "missing_event_and_message_id");
  assert.ok(!JSON.stringify(diagnostics).includes("hello unsafe_type"));

  // 4) Idempotent cancel of A -> B & C stay active, WebSocket stays open.
  await server.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "sub-A" } });
  await server.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "sub-A" } });
  assert.equal(feed.closes, 0);
  frames.length = 0;
  feed.receive(message("m4", "oc_X", [DEFAULT_IDENTITY.botOpenId]));
  assert.deepEqual(
    frames.map((f) => ((f.params as Record<string, unknown>)._meta as Record<string, unknown>)[SUBSCRIPTION_ID_META_KEY]),
    ["sub-B", "sub-C"],
  );

  // 5) Cancel remaining streams -> last stream exit closes WebSocket; stale feed callback is ignored.
  await server.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "sub-B" } });
  assert.equal(feed.closes, 0);
  await server.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "sub-C" } });
  assert.equal(feed.closes, 1);
  assert.equal(server.diagnostics()?.liveStatus, "idle");
  assert.equal(server.diagnostics()?.activeStreams, 0);

  // Late callback from old generation is discarded.
  frames.length = 0;
  feed.receive(message("stale_after_stop", "oc_X", [DEFAULT_IDENTITY.botOpenId]));
  assert.equal(frames.length, 0);

  // 6) Cancel while verifyAppIdentity() is in flight (resolve OR reject) opens 0 WebSockets and emits 0 frames.
  let releaseVerify!: (id: VerifiedAppIdentity) => void;
  const slowFeed = new FixtureFeed();
  const slowClient = fakeClient(slowFeed, DEFAULT_IDENTITY);
  slowClient.verifyAppIdentity = () => new Promise<VerifiedAppIdentity>((resolve) => {
    releaseVerify = resolve;
  });
  const slowFrames: Array<Record<string, unknown>> = [];
  const slowServer = createServer(() => slowClient, undefined, {}, { onStreamFrame: (f) => slowFrames.push(f) });
  const pendingOpen = slowServer.handle({
    jsonrpc: "2.0", id: "cancel-in-flight", method: "events/stream",
    params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" } },
  });
  await slowServer.handle({
    jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "cancel-in-flight" },
  });
  releaseVerify(DEFAULT_IDENTITY);
  assert.equal(await pendingOpen, null);
  assert.equal(slowFeed.starts, 0);
  assert.equal(slowFrames.length, 0);
  slowServer.close();

  // Late auth failure after cancellation must NOT emit a JSON-RPC error response.
  let failVerify!: (err: Error) => void;
  let verifyAborted = false;
  const failingFeed = new FixtureFeed();
  const failingClient = fakeClient(failingFeed, DEFAULT_IDENTITY);
  failingClient.verifyAppIdentity = (signal?: AbortSignal) => new Promise<VerifiedAppIdentity>((_resolve, reject) => {
    failVerify = reject;
    signal?.addEventListener("abort", () => { verifyAborted = true; }, { once: true });
  });
  const failingServer = createServer(() => failingClient);
  const pendingFailingOpen = failingServer.handle({
    jsonrpc: "2.0", id: "cancel-then-fail", method: "events/stream",
    params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" } },
  });
  await failingServer.handle({
    jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "cancel-then-fail" },
  });
  failVerify(new FeishuAuthError("late auth failure"));
  assert.equal(await pendingFailingOpen, null);
  assert.equal(verifyAborted, true, "cancelling last opening stream aborts pending identity verification");
  assert.equal(failingFeed.starts, 0);
  failingServer.close();

  // 7) Reusing a cancelled requestId starts cleanly with no stale callbacks leaking into the new stream.
  const reuseFeed = new FixtureFeed();
  const reuseFrames: Array<Record<string, unknown>> = [];
  const reuseServer = createServer(
    () => fakeClient(reuseFeed, DEFAULT_IDENTITY),
    undefined,
    { heartbeatMs: 60_000 },
    { onStreamFrame: (f) => reuseFrames.push(f) },
  );
  await reuseServer.handle({
    jsonrpc: "2.0", id: "reused-id", method: "events/stream",
    params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" } },
  });
  const oldReceive = reuseFeed.receive;
  await reuseServer.handle({
    jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "reused-id" },
  });
  reuseFrames.length = 0;
  await reuseServer.handle({
    jsonrpc: "2.0", id: "reused-id", method: "events/stream",
    params: { name: "feishu.chat.messages", arguments: { chatId: "oc_Y" } },
  });
  assert.equal(reuseFrames.length, 1);
  assert.equal(reuseFrames[0].method, "notifications/events/active");
  reuseFrames.length = 0;
  // Stale callback from the previous generation must be dropped.
  oldReceive(message("stale_gen", "oc_Y"));
  assert.equal(reuseFrames.length, 0);
  // Fresh generation delivers only oc_Y, not oc_X.
  reuseFeed.receive(message("wrong_chat_x", "oc_X"));
  reuseFeed.receive(message("fresh_chat_y", "oc_Y"));
  assert.equal(reuseFrames.length, 1);
  assert.equal((reuseFrames[0].params as { eventId: string }).eventId, "feishu:event:evt_fresh_chat_y");
  reuseServer.close();

  server.close();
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

test("cursor replay boundary, scope isolation, window eviction, TTL expiry, restart, and disconnect error semantics", () => {
  let now = 1_796_454_000_000;
  const feed = new FixtureFeed();
  const frames: Array<Record<string, unknown>> = [];
  const dispatcher = new DirectFrameDispatcher((f) => frames.push(f));
  const events = new FeishuEvents(feed, dispatcher, {}, { capacity: 2, cursorTtlMs: 60_000, now: () => now });

  const bind = (params: Record<string, unknown>, identity = DEFAULT_IDENTITY) =>
    bindSubscription(parseStreamRequest(params), identity);

  // Stream 1 opens on chat oc_alpha.
  events.openStream(1, bind({ name: "feishu.chat.messages", arguments: { chatId: "oc_alpha" } }));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].method, "notifications/events/active");
  const baseCursor = (frames[0].params as { cursor: string }).cursor;
  frames.length = 0;

  // Receive 2 messages in oc_alpha -> retained in buffer (capacity 2).
  feed.receive(message("e1", "oc_alpha"));
  feed.receive(message("e2", "oc_alpha"));
  assert.equal(frames.length, 2);
  const e1Cursor = (frames[0].params as { cursor: string }).cursor;
  frames.length = 0;

  // In-window resume from e1Cursor: active carries e1Cursor, replays e2, then live e3 without gap or dup.
  events.openStream(2, bind({ name: "feishu.chat.messages", arguments: { chatId: "oc_alpha" }, cursor: e1Cursor }));
  assert.equal(frames.length, 2);
  assert.equal(frames[0].method, "notifications/events/active");
  assert.equal((frames[0].params as { cursor: string }).cursor, e1Cursor);
  assert.equal(frames[1].method, "notifications/events/event");
  assert.equal((frames[1].params as { eventId: string }).eventId, "feishu:event:evt_e2");

  // Cross-filter, cross-event, and cross-bot cursor swaps fail closed with INVALID_CURSOR / subscription.
  for (const [params, identity] of [
    [{ name: "feishu.chat.messages", arguments: { chatId: "oc_beta" }, cursor: e1Cursor }, DEFAULT_IDENTITY],
    [{ name: "feishu.mentions", arguments: {}, cursor: e1Cursor }, DEFAULT_IDENTITY],
    [{ name: "feishu.chat.messages", arguments: { chatId: "oc_alpha" }, cursor: e1Cursor }, { ...DEFAULT_IDENTITY, appId: "cli_other_bot" }],
    [{ name: "feishu.chat.messages", arguments: { chatId: "oc_alpha" }, cursor: e1Cursor }, { ...DEFAULT_IDENTITY, environment: "open.larksuite.com" }],
  ] as const) {
    assert.throws(
      () => bind(params, identity),
      (err: unknown) => {
        const data = (err as { data?: Record<string, unknown> })?.data;
        return data?.code === "INVALID_CURSOR" && data?.scope === "subscription" && data?.retryable === false;
      },
    );
  }

  // Evict e1 from the capacity=2 ring buffer -> baseCursor falls outside window -> CURSOR_EXPIRED / stream.
  feed.receive(message("e3", "oc_alpha"));
  assert.throws(
    () => events.openStream(3, bind({ name: "feishu.chat.messages", arguments: { chatId: "oc_alpha" }, cursor: baseCursor })),
    (err: unknown) => {
      const data = (err as { data?: Record<string, unknown> })?.data;
      return data?.code === "CURSOR_EXPIRED" && data?.scope === "stream" && data?.retryable === false;
    },
  );

  // TTL expiry -> CURSOR_EXPIRED / stream.
  now += 65_000;
  assert.throws(
    () => events.openStream(4, bind({ name: "feishu.chat.messages", arguments: { chatId: "oc_alpha" }, cursor: e1Cursor })),
    (err: unknown) => {
      const data = (err as { data?: Record<string, unknown> })?.data;
      return data?.code === "CURSOR_EXPIRED" && data?.scope === "stream" && data?.retryable === false;
    },
  );

  // Upstream disconnect while streams 1 & 2 are running -> invalidates epoch, closes WS, emits one CURSOR_EXPIRED / stream per stream.
  frames.length = 0;
  const closesBefore = feed.closes;
  feed.transition("reconnecting");
  assert.equal(feed.closes, closesBefore + 1);
  assert.equal(events.diagnostics().liveStatus, "idle");
  assert.equal(events.diagnostics().activeStreams, 0);
  assert.equal(frames.length, 2);
  for (const frame of frames) {
    assert.ok(frame.id === 1 || frame.id === 2);
    const error = frame.error as { data: Record<string, unknown> };
    assert.deepEqual(error.data, {
      schemaVersion: 1,
      code: "CURSOR_EXPIRED",
      scope: "stream",
      retryable: false,
    });
  }

  // After disconnect or restart, reusing old cursor fails with CURSOR_EXPIRED / stream without starting WS.
  const startsBefore = feed.starts;
  now -= 65_000;
  assert.throws(
    () => events.openStream(5, bind({ name: "feishu.chat.messages", arguments: { chatId: "oc_alpha" }, cursor: e1Cursor })),
    (err: unknown) => {
      const data = (err as { data?: Record<string, unknown> })?.data;
      return data?.code === "CURSOR_EXPIRED" && data?.scope === "stream" && data?.retryable === false;
    },
  );
  assert.equal(feed.starts, startsBefore, "expired cursor on idle hub must not open WebSocket");

  events.close();
});

test("maxAgeMs truncation, replay queue overflow, cursor ahead, connecting-state cursors, and initial connect failure", () => {
  const now = 1_796_454_010_000;
  const feed = new FixtureFeed();
  const frames: Array<Record<string, unknown>> = [];
  const dispatcher = new DirectFrameDispatcher((f) => frames.push(f));
  const events = new FeishuEvents(feed, dispatcher, {}, {
    capacity: 8,
    streamQueueCapacity: 2,
    cursorTtlMs: 60_000,
    now: () => now,
  });
  const bind = (params: Record<string, unknown>) => bindSubscription(parseStreamRequest(params), DEFAULT_IDENTITY);

  events.openStream(1, bind({ name: "feishu.chat.messages", arguments: { chatId: "oc_alpha" } }));
  frames.length = 0;

  // Push seq1 (fresh), seq2 (old: 20s before now), seq3 (fresh: 1s before now).
  feed.receive(message("m1", "oc_alpha", [], "group", { createTime: String(now - 500) }));
  const seq1Cursor = (frames[0].params as { cursor: string }).cursor;
  feed.receive(message("m2_old", "oc_alpha", [], "group", { createTime: String(now - 20_000) }));
  feed.receive(message("m3_new", "oc_alpha", [], "group", { createTime: String(now - 1_000) }));

  // Path A: maxAgeMs skips seq2 (matching!) and replays seq3 -> active.truncated === true and cursor stays at seq1.
  frames.length = 0;
  events.openStream(2, bind({ name: "feishu.chat.messages", arguments: { chatId: "oc_alpha" }, cursor: seq1Cursor, maxAgeMs: 5_000 }));
  assert.equal(frames.length, 2);
  assert.equal(frames[0].method, "notifications/events/active");
  assert.equal((frames[0].params as { truncated: boolean }).truncated, true);
  assert.equal((frames[0].params as { cursor: string }).cursor, seq1Cursor);
  assert.equal(frames[1].method, "notifications/events/event");
  assert.equal((frames[1].params as { eventId: string }).eventId, "feishu:event:evt_m3_new");

  // Path B: maxAgeMs skips ALL matching events (seq2 & seq3) -> active.truncated === true and cursor stays at seq1 (not boundarySeq).
  frames.length = 0;
  events.openStream(3, bind({ name: "feishu.chat.messages", arguments: { chatId: "oc_alpha" }, cursor: seq1Cursor, maxAgeMs: 500 }));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].method, "notifications/events/active");
  assert.equal((frames[0].params as { truncated: boolean }).truncated, true);
  assert.equal((frames[0].params as { cursor: string }).cursor, seq1Cursor);

  // Replay queue overflow (streamQueueCapacity=2, 3 matching events since seq1) -> CURSOR_EXPIRED / subscription.
  feed.receive(message("m4_new", "oc_alpha", [], "group", { createTime: String(now - 200) }));
  assert.throws(
    () => events.openStream(4, bind({ name: "feishu.chat.messages", arguments: { chatId: "oc_alpha" }, cursor: seq1Cursor })),
    (err: unknown) => {
      const data = (err as { data?: Record<string, unknown> })?.data;
      return data?.code === "CURSOR_EXPIRED" && data?.scope === "subscription" && data?.retryable === false;
    },
  );
  // Healthy streams and active epoch remain unaffected.
  assert.equal(events.diagnostics().activeStreams, 3);

  // Cursor ahead of current process sequence in same epoch -> INVALID_CURSOR / subscription.
  const subAlpha = bind({ name: "feishu.chat.messages", arguments: { chatId: "oc_alpha" } });
  const futureCursor = encodePushCursor(subAlpha.scope, events.diagnostics().epoch!, 999, now);
  assert.throws(
    () => events.openStream(5, bind({ name: "feishu.chat.messages", arguments: { chatId: "oc_alpha" }, cursor: futureCursor })),
    (err: unknown) => {
      const data = (err as { data?: Record<string, unknown> })?.data;
      return data?.code === "INVALID_CURSOR" && data?.scope === "subscription" && data?.retryable === false;
    },
  );
  events.close();

  // Connecting-state cursor checks + initial connect failure -> UPSTREAM_UNAVAILABLE / host / retryable: true.
  const slowFeed = new FixtureFeed();
  slowFeed.autoConnect = false;
  const connFrames: Array<Record<string, unknown>> = [];
  const connEvents = new FeishuEvents(slowFeed, new DirectFrameDispatcher((f) => connFrames.push(f)), {}, { now: () => now });
  connEvents.openStream(10, bind({ name: "feishu.chat.messages", arguments: { chatId: "oc_alpha" } }));
  assert.equal(connEvents.diagnostics().liveStatus, "connecting");

  const connectingEpoch = connEvents.diagnostics().epoch!;
  const sameEpochAhead = encodePushCursor(subAlpha.scope, connectingEpoch, 5, now);
  const diffEpochCursor = encodePushCursor(subAlpha.scope, "deadbeef", 0, now);
  assert.throws(
    () => connEvents.openStream(11, bind({ name: "feishu.chat.messages", arguments: { chatId: "oc_alpha" }, cursor: sameEpochAhead })),
    (err: unknown) => (err as { data?: { code?: string; scope?: string } })?.data?.code === "INVALID_CURSOR",
  );
  assert.throws(
    () => connEvents.openStream(12, bind({ name: "feishu.chat.messages", arguments: { chatId: "oc_alpha" }, cursor: diffEpochCursor })),
    (err: unknown) => {
      const data = (err as { data?: Record<string, unknown> })?.data;
      return data?.code === "CURSOR_EXPIRED" && data?.scope === "stream" && data?.retryable === false;
    },
  );

  // Initial connect failure before reaching connected emits UPSTREAM_UNAVAILABLE / host / retryable: true.
  slowFeed.transition("failed");
  assert.equal(connFrames.length, 1);
  assert.equal(connFrames[0].id, 10);
  assert.deepEqual((connFrames[0].error as { data: unknown }).data, {
    schemaVersion: 1,
    code: "UPSTREAM_UNAVAILABLE",
    scope: "host",
    retryable: true,
  });
  assert.equal(connEvents.diagnostics().liveStatus, "idle");
  connEvents.close();
});

test("FairStdioWriter handles write() === false backpressure, fair scheduling, single-stream overflow, and output failure", async () => {
  // Part 1: Backpressure + single-stream overflow isolates overflowing stream while keeping healthy sibling + RPC intact.
  const writtenLines: string[] = [];
  let paused = false;
  const output = new Writable({
    write(chunk, _enc, cb) {
      writtenLines.push(chunk.toString("utf8"));
      cb();
    },
  });
  const originalWrite = output.write.bind(output);
  output.write = ((chunk: unknown) => {
    originalWrite(chunk as string);
    return !paused;
  }) as typeof output.write;

  const input = new PassThrough();
  const feed = new FixtureFeed();
  const stdioTask = runStdio(input, output, {
    createClient: () => fakeClient(feed, DEFAULT_IDENTITY),
    eventOptions: { streamQueueCapacity: 2, heartbeatMs: 60_000 },
    writerOptions: { drainTimeoutMs: 5_000 },
  });

  // Open stream A (chat X) and stream B (chat Y).
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: "streamA", method: "events/stream", params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" } } })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: "streamB", method: "events/stream", params: { name: "feishu.chat.messages", arguments: { chatId: "oc_Y" } } })}\n`);
  for (let i = 0; i < 50 && writtenLines.length < 2; i++) await sleep(5);
  assert.equal(writtenLines.length, 2);

  // Engage stdout backpressure on the next write.
  paused = true;
  // Trigger one write (enters waitingDrain), then flood stream A past streamQueueCapacity=2 while sending 1 event to stream B and 1 ping RPC.
  feed.receive(message("x1", "oc_X"));
  for (let i = 0; i < 50 && writtenLines.length < 3; i++) await sleep(5);
  assert.equal(writtenLines.length, 3, "first frame written and triggered backpressure pause");

  // Now writer is paused awaiting drain.
  feed.receive(message("x2", "oc_X")); // queued (1/2)
  feed.receive(message("x3", "oc_X")); // queued (2/2)
  feed.receive(message("y1", "oc_Y")); // queued on B (1/2)
  feed.receive(message("x4", "oc_X")); // overflows A! A terminated with CURSOR_EXPIRED/subscription; B intact!
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: "rpc-ping", method: "ping" })}\n`);
  await sleep(20);
  // While paused, no additional frames were written.
  assert.equal(writtenLines.length, 3);

  // Release backpressure via drain.
  paused = false;
  output.emit("drain");
  for (let i = 0; i < 50 && writtenLines.length < 6; i++) await sleep(5);

  const parsed = writtenLines.slice(3).map((line) => JSON.parse(line) as Record<string, unknown>);
  const streamAError = parsed.find((f) => f.id === "streamA");
  assert.ok(streamAError && "error" in streamAError, `expected terminal error for streamA: ${JSON.stringify(parsed)}`);
  assert.deepEqual((streamAError.error as { data: unknown }).data, {
    schemaVersion: 1,
    code: "CURSOR_EXPIRED",
    scope: "subscription",
    retryable: false,
  });
  // No residual streamA notifications after overflow!
  assert.equal(
    parsed.some((f) => (f.params as { _meta?: Record<string, unknown> } | undefined)?._meta?.[SUBSCRIPTION_ID_META_KEY] === "streamA"),
    false,
  );
  // Healthy stream B received y1, and interleaved ping RPC received its response!
  assert.ok(parsed.some((f) => f.id === "rpc-ping" && "result" in f));
  assert.ok(
    parsed.some(
      (f) =>
        f.method === "notifications/events/event" &&
        (f.params as { _meta: Record<string, unknown>; eventId: string })._meta[SUBSCRIPTION_ID_META_KEY] === "streamB" &&
        (f.params as { eventId: string }).eventId === "feishu:event:evt_y1",
    ),
  );
  // Shared WS stayed alive on same epoch for stream B!
  assert.equal(feed.closes, 0);
  feed.receive(message("y2", "oc_Y"));
  for (let i = 0; i < 50 && writtenLines.length < 7; i++) await sleep(5);
  const y2 = JSON.parse(writtenLines[6]) as { method: string; params: { eventId: string } };
  assert.equal(y2.method, "notifications/events/event");
  assert.equal(y2.params.eventId, "feishu:event:evt_y2");

  // Closing stdin tears down remaining stream B and closes WebSocket.
  input.end();
  await stdioTask;
  assert.equal(feed.closes, 1);

  // Part 2: Permanent output stall triggers drainTimeoutMs failure and tears down all streams & WS.
  const stalledOutput = new Writable({ write(_chunk, _enc, cb) { cb(); } });
  stalledOutput.write = (() => false) as typeof stalledOutput.write;
  const stalledInput = new PassThrough();
  const stalledFeed = new FixtureFeed();
  const stalledRun = runStdio(stalledInput, stalledOutput, {
    createClient: () => fakeClient(stalledFeed, DEFAULT_IDENTITY),
    writerOptions: { drainTimeoutMs: 40 },
  });
  stalledInput.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "events/stream", params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" } } })}\n`);
  await stalledRun;
  assert.equal(stalledFeed.closes, 1, "stalled stdout must tear down WS instead of buffering unboundedly");

  // Part 3: Output error closes streams and tears down WS cleanly.
  const errOutput = new PassThrough();
  const errInput = new PassThrough();
  const errFeed = new FixtureFeed();
  const errRun = runStdio(errInput, errOutput, {
    createClient: () => fakeClient(errFeed, DEFAULT_IDENTITY),
  });
  errInput.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "events/stream", params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" } } })}\n`);
  await sleep(20);
  errOutput.emit("error", new Error("EPIPE"));
  await errRun;
  assert.equal(errFeed.closes, 1, "output error must close WS");

  // Part 4: Round-robin fairness between two equally busy streams.
  const fairLines: string[] = [];
  const fairOut = new Writable({
    write(chunk, _enc, cb) {
      fairLines.push(chunk.toString("utf8"));
      cb();
    },
  });
  const writer = new FairStdioWriter(fairOut);
  const queues = new Map<string, Array<Record<string, unknown>>>([
    ["s1", [{ s: 1, n: 1 }, { s: 1, n: 2 }, { s: 1, n: 3 }]],
    ["s2", [{ s: 2, n: 1 }, { s: 2, n: 2 }, { s: 2, n: 3 }]],
  ]);
  writer.setStreamPuller((key) => {
    const q = queues.get(key);
    if (!q || q.length === 0) return null;
    const frame = q.shift()!;
    return { frame, hasMore: q.length > 0 };
  });
  writer.notifyStreamReady("s1");
  writer.notifyStreamReady("s2");
  await writer.flushAndClose();
  assert.deepEqual(
    fairLines.map((l) => JSON.parse(l)),
    [{ s: 1, n: 1 }, { s: 2, n: 1 }, { s: 1, n: 2 }, { s: 2, n: 2 }, { s: 1, n: 3 }, { s: 2, n: 3 }],
  );

  // Part 5: FEISHU_STDOUT_DRAIN_TIMEOUT_MS bounds, malformed JSON (-32700), and stdin EOF aborting hung identity lookup.
  assert.equal(parseDrainTimeoutMs({ FEISHU_STDOUT_DRAIN_TIMEOUT_MS: "1" }), 1);
  assert.equal(parseDrainTimeoutMs({ FEISHU_STDOUT_DRAIN_TIMEOUT_MS: "2147483647" }), 2_147_483_647);
  for (const badVal of ["0", "-1", "2147483648", "abc"]) {
    assert.throws(() => parseDrainTimeoutMs({ FEISHU_STDOUT_DRAIN_TIMEOUT_MS: badVal }));
  }

  const badJsonOut = new PassThrough();
  const badJsonIn = new PassThrough();
  const hungFeed = new FixtureFeed();
  const hungClient = fakeClient(hungFeed, DEFAULT_IDENTITY);
  hungClient.verifyAppIdentity = () => new Promise<VerifiedAppIdentity>(() => {}); // never resolves
  const hungRun = runStdio(badJsonIn, badJsonOut, { createClient: () => hungClient });
  badJsonIn.write("{not-valid-json\n");
  badJsonIn.write(`${JSON.stringify({ jsonrpc: "2.0", id: "hung-1", method: "events/stream", params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" } } })}\n`);
  await sleep(15);
  // Closing stdin must abort the hung identity verification and exit promptly without hanging.
  badJsonIn.end();
  await hungRun;
  const badJsonFrame = JSON.parse(badJsonOut.read().toString("utf8").trim()) as { id: unknown; error: { code: number } };
  assert.equal(badJsonFrame.id, null);
  assert.equal(badJsonFrame.error.code, -32700);
});

test("events/stream rejects tenant-token-only mode and redacts upstream auth/permission/rate/transport failures", async (t) => {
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

  // Tenant-token-only mode cannot open live event streams.
  const tokenOnlyServer = createServer(() => new FeishuClient({
    FEISHU_TENANT_ACCESS_TOKEN: token,
    FEISHU_API_BASE: base,
  }));
  t.after(() => tokenOnlyServer.close());
  const tokenOnlyRes = await tokenOnlyServer.handle({
    jsonrpc: "2.0", id: 1, method: "events/stream",
    params: { name: "feishu.chat.messages", arguments: { chatId: "oc_main" } },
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
    try {
      const res = await srv.handle({
        jsonrpc: "2.0", id: 1, method: "events/stream",
        params: { name: "feishu.mentions", arguments: {} },
      });
      assert.ok(res && "error" in res);
      assert.equal(res.error.data?.code, expectedCode);
      assert.equal(res.error.data?.retryable, expectedRetryable);
      assert.ok(!JSON.stringify(res).includes(token));
      assert.ok(!JSON.stringify(res).includes(secret));
    } finally {
      srv.close();
    }
  }

  // Happy path: verifyAppIdentity + outbound tool calls with redaction.
  mode = "ok";
  const client = new FeishuClient({
    FEISHU_APP_ID: "cli_fixture", FEISHU_APP_SECRET: secret, FEISHU_API_BASE: base,
  });
  t.after(() => client.close());
  const identity = await client.verifyAppIdentity();
  assert.equal(identity.appId, "cli_fixture");
  assert.equal(identity.environment, `127.0.0.1:${(http.address() as AddressInfo).port}`);
  assert.equal(identity.botOpenId, "ou_bot");

  const happyServer = createServer(() => client);
  t.after(() => happyServer.close());
  const { handle } = happyServer;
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
