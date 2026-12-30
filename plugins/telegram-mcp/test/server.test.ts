import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { MAX_DOWNLOAD_BYTES, TelegramBotApi, type RecordValue } from "../src/bot_api";
import { GENERATED_TOOLS } from "../src/bot_api_tools";
import {
  computeSubscriptionCursorScope,
  encodePushCursor,
  EVENT_NAME,
  INBOX_HINTS_META_KEY,
  SUBSCRIPTION_ID_META_KEY,
  type TelegramEventsOptions,
} from "../src/events";
import { AttachmentStore, defaultAttachmentDir, MAX_PHOTO_UPLOAD_BYTES, MAX_UPLOAD_BYTES } from "../src/files";
import { createServer } from "../src/server";
import { FairStdioWriter } from "../src/writer";
import { EventEmitter } from "node:events";

const TOKEN = "123456:fake-test-telegram-token";
const NOW = 1_798_000_000_000;
const env = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_BASE: "http://localhost:3415/bot-api/" };
const BOT_ME = { id: 123456, is_bot: true, username: "bot_name" };

const rpc = (method: string, params = {}, id: string | number | null = 1) => ({ jsonrpc: "2.0", id, method, params });
const envelope = (result: unknown) => Response.json({ ok: true, result });

function message(id: number, chatId: number, type: string, text: string, extras = {}) {
  return {
    update_id: id,
    message: { date: Math.floor(NOW / 1000), message_id: id * 10, chat: { id: chatId, type }, text, ...extras },
  };
}

function withGetMe(handler: typeof fetch, me: unknown = BOT_ME): typeof fetch {
  return async (url, init) => {
    if (String(url).endsWith("/getMe")) return envelope(me);
    return handler(url, init);
  };
}

function createAbortableGate<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await sleep(5);
  }
}

function setup(
  transport: typeof fetch,
  overrides: NodeJS.ProcessEnv = env,
  eventOptions: TelegramEventsOptions = {},
) {
  const frames: RecordValue[] = [];
  const server = createServer(
    () => new TelegramBotApi(overrides, transport),
    () => new AttachmentStore(overrides),
    { now: () => NOW, backoffInitialMs: 10, backoffMaxMs: 40, longPollTimeoutSecs: 25, ...eventOptions },
    { onStreamFrame: (frame) => frames.push(frame) },
  );
  return {
    server,
    frames,
    call: async (method: string, params = {}, id: string | number | null = 1) => {
      const response = await server.handle(rpc(method, params, id));
      return response;
    },
    notify: async (method: string, params = {}) => server.handle({ jsonrpc: "2.0", method, params }),
  };
}

test("discovers push-only SEP events extension without legacy consumption metadata and removes legacy RPCs", async () => {
  let networkCalls = 0;
  const { call, server } = setup(async () => {
    networkCalls++;
    return assert.fail("discovery must never contact Telegram");
  }, {});
  try {
    const capabilities = { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } };
    assert.deepEqual((await call("server/discover"))?.result, {
      resultType: "complete",
      supportedVersions: ["2026-07-28"],
      capabilities,
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "agentinbox-telegram-mcp", version: "0.3.0" } },
    });
    assert.deepEqual((await call("initialize", { protocolVersion: "2025-11-25" }))?.result, {
      protocolVersion: "2025-11-25",
      capabilities,
      serverInfo: { name: "agentinbox-telegram-mcp", version: "0.3.0" },
    });
    assert.deepEqual((await call("ping"))?.result, {});

    const list = (await call("events/list"))?.result as any;
    assert.equal(list.resultType, "complete");
    assert.equal(list.events.length, 1);
    assert.equal(list.events[0].name, EVENT_NAME);
    assert.deepEqual(list.events[0].delivery, ["push"]);
    assert.equal(list.events[0]._meta, undefined);

    const tools = ((await call("tools/list"))?.result as any).tools;
    assert.deepEqual(tools.map((tool: any) => tool.name), [
      "send_message", "edit_message", "delete_message", "get_chat",
      "set_message_reaction", "send_document", "send_photo", "download_file",
      ...GENERATED_TOOLS.map((tool) => tool.name),
    ]);

    for (const removedMethod of ["events/resolve", "events/collect", "events/poll", "events/push"]) {
      const res = await call(removedMethod, { name: EVENT_NAME });
      assert.deepEqual(res?.error, { code: -32601, message: "Method not found." }, removedMethod);
    }
    assert.equal(networkCalls, 0);
  } finally {
    server.close();
  }
});

test("events/stream validates parameters, installation scope bounds, and identity failures without starting getUpdates", async () => {
  const methods: string[] = [];
  const api: typeof fetch = async (url) => {
    const method = String(url).split("/").at(-1)!;
    methods.push(method);
    if (method === "getMe") return envelope(BOT_ME);
    return assert.fail(`unexpected call: ${method}`);
  };

  const ctx = setup(api, { ...env, TELEGRAM_ALLOWED_UPDATES: "message, callback_query" });
  try {
    // Unknown event -> -32023 INVALID_ARGUMENTS/subscription
    const unknownEvent = await ctx.call("events/stream", { name: "telegram.unknown" }, "bad-name");
    assert.equal(unknownEvent?.error?.code, -32023);
    assert.deepEqual(unknownEvent?.error?.data, {
      schemaVersion: 1,
      code: "INVALID_ARGUMENTS",
      scope: "subscription",
      retryable: false,
    });

    // Mutually exclusive chatId/chatIds, unsupported keys, bad cursor, out-of-scope allowedUpdates
    for (const [id, params, expectedCode] of [
      ["bad-param", { name: EVENT_NAME, arguments: {}, ownerAgentId: "agent_a" }, "INVALID_ARGUMENTS"],
      ["both-chats", { name: EVENT_NAME, arguments: { chatId: 1, chatIds: [2] } }, "INVALID_ARGUMENTS"],
      ["empty-chatIds", { name: EVENT_NAME, arguments: { chatIds: [] } }, "INVALID_ARGUMENTS"],
      ["dup-chatIds", { name: EVENT_NAME, arguments: { chatIds: [100, "100"] } }, "INVALID_ARGUMENTS"],
      ["dup-allowed", { name: EVENT_NAME, arguments: { allowedUpdates: ["message", "message"] } }, "INVALID_ARGUMENTS"],
      ["bad-poll-secs", { name: EVENT_NAME, arguments: { pollIntervalSecs: 99 } }, "INVALID_ARGUMENTS"],
      ["bad-bot-user", { name: EVENT_NAME, arguments: { botUsername: "bad name!" } }, "INVALID_ARGUMENTS"],
      ["bad-cursor", { name: EVENT_NAME, arguments: {}, cursor: "not valid!" }, "INVALID_CURSOR"],
      ["out-of-scope", { name: EVENT_NAME, arguments: { allowedUpdates: ["edited_message"] } }, "INVALID_ARGUMENTS"],
    ] as const) {
      const res = await ctx.call("events/stream", params, id);
      assert.equal(res?.id, id);
      assert.equal(res?.error?.code, -32602);
      assert.deepEqual(res?.error?.data, {
        schemaVersion: 1,
        code: expectedCode,
        scope: "subscription",
        retryable: false,
      });
    }
    // None of the invalid requests touched getMe or getUpdates.
    assert.deepEqual(methods, []);

    // Null request id rejected with protocol scope
    const nullId = await ctx.call("events/stream", { name: EVENT_NAME, arguments: {} }, null);
    assert.deepEqual(nullId?.error?.data, {
      schemaVersion: 1,
      code: "INVALID_ARGUMENTS",
      scope: "protocol",
      retryable: false,
    });
  } finally {
    ctx.server.close();
  }

  // Invalid TELEGRAM_ALLOWED_UPDATES fails as host INVALID_ARGUMENTS
  const badInstall = setup(api, { ...env, TELEGRAM_ALLOWED_UPDATES: "NOT-VALID" });
  try {
    const res = await badInstall.call("events/stream", { name: EVENT_NAME, arguments: {} }, "s1");
    assert.deepEqual(res?.error?.data, {
      schemaVersion: 1,
      code: "INVALID_ARGUMENTS",
      scope: "host",
      retryable: false,
    });
  } finally {
    badInstall.server.close();
  }

  // getMe identity failures classify cleanly
  for (const [label, transport, expected] of [
    ["invalid is_bot", async () => envelope({ id: 123, is_bot: false }), { schemaVersion: 1, code: "IDENTITY_UNAVAILABLE", scope: "host", retryable: false }],
    ["401", async () => new Response("secret", { status: 401 }), { schemaVersion: 1, code: "AUTHENTICATION_FAILED", scope: "host", retryable: false }],
    ["403", async () => new Response("secret", { status: 403 }), { schemaVersion: 1, code: "PERMISSION_DENIED", scope: "host", retryable: false }],
    ["429", async () => new Response("secret", { status: 429, headers: { "retry-after": "3" } }), { schemaVersion: 1, code: "RATE_LIMITED", scope: "host", retryable: true, retryAfterMs: 3000 }],
    ["503", async () => new Response("secret", { status: 503 }), { schemaVersion: 1, code: "UPSTREAM_UNAVAILABLE", scope: "host", retryable: true }],
    ["transport", async () => { throw new Error(`https://api.telegram.org/bot${TOKEN}/getMe`); }, { schemaVersion: 1, code: "UPSTREAM_UNAVAILABLE", scope: "host", retryable: true }],
  ] as const) {
    const failed = setup(transport);
    try {
      const res = await failed.call("events/stream", { name: EVENT_NAME, arguments: {} }, label);
      assert.deepEqual(res?.error?.data, expected, label);
      assert.ok(!JSON.stringify(res).includes(TOKEN));
    } finally {
      failed.server.close();
    }
  }
});

test("shares one getUpdates loop across streams, enforces filters/dedup/payloads/wake hints, and aborts on last cancel", async () => {
  const getUpdatesCalls: Array<{ offset?: number; allowed_updates: string[]; timeout: number }> = [];
  let getMeCalls = 0;
  let pollStep = 0;
  let abortedLastPoll = false;
  const secondPollGate = createAbortableGate<Response>();

  const transport: typeof fetch = async (url, init) => {
    const method = String(url).split("/").at(-1)!;
    if (method === "getMe") {
      getMeCalls++;
      return envelope(BOT_ME);
    }
    assert.equal(method, "getUpdates");
    const body = JSON.parse(String(init?.body));
    getUpdatesCalls.push(body);
    pollStep++;
    if (pollStep === 1) {
      return envelope([
        // Matches chat 100 + message; mentions verified @bot_name (not spoofed @fake_bot)
        message(10, 100, "group", "ping @bot_name in chat 100"),
        // Duplicate update_id 10 in same batch -> deduplicated
        message(10, 100, "group", "duplicate 10"),
        // Matches chat 100 + spoofed @fake_bot -> windowed wakeClass
        message(11, 100, "group", "hello @fake_bot"),
        // Missing chat object -> never matches chat-filtered streams, still matches unfiltered
        { update_id: 12, message: { date: Math.floor(NOW / 1000), message_id: 120, text: "no chat" } },
        // Private chat 200 callback_query -> immediate wakeClass
        {
          update_id: 13,
          callback_query: { id: "cb1", message: { date: Math.floor(NOW / 1000), message_id: 130, chat: { id: 200, type: "private" }, text: "btn" } },
        },
      ]);
    }
    if (pollStep === 2) {
      // Cross-batch duplicate of 13 plus a new update 14
      return envelope([
        {
          update_id: 13,
          callback_query: { id: "cb1", message: { date: Math.floor(NOW / 1000), message_id: 130, chat: { id: 200, type: "private" }, text: "btn" } },
        },
        message(14, 300, "group", "chat 300 only"),
      ]);
    }
    return new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        abortedLastPoll = true;
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
      void secondPollGate.promise.then(resolve, reject);
    });
  };

  const ctx = setup(transport, { ...env, TELEGRAM_ALLOWED_UPDATES: '["message","callback_query"]' });
  try {
    // Open 3 streams with overlapping filters + ignored botUsername/pollIntervalSecs
    assert.equal(await ctx.call("events/stream", {
      name: EVENT_NAME,
      arguments: { chatId: 100, allowedUpdates: ["message"], botUsername: "@fake_bot", pollIntervalSecs: 60 },
    }, "sub-a"), null);
    assert.equal(await ctx.call("events/stream", {
      name: EVENT_NAME,
      arguments: { chatIds: [100, 200] },
    }, "sub-b"), null);
    assert.equal(await ctx.call("events/stream", {
      name: EVENT_NAME,
      arguments: {},
    }, "sub-all"), null);

    await waitUntil(() => ctx.frames.filter((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "sub-all").length === 5);

    const eventsFor = (id: string) =>
      ctx.frames
        .filter((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === id)
        .map((f) => f.params as any);

    // Every stream emitted active before events
    for (const id of ["sub-a", "sub-b", "sub-all"]) {
      const streamFrames = ctx.frames.filter((f) => (f.params as any)?._meta?.[SUBSCRIPTION_ID_META_KEY] === id);
      assert.equal(streamFrames[0]?.method, "notifications/events/active", id);
    }

    // sub-a: chat 100 + message -> updates 10, 11 (deduped 10 once)
    const aEvents = eventsFor("sub-a");
    assert.deepEqual(aEvents.map((e) => e.eventId), ["telegram:123456:10", "telegram:123456:11"]);
    assert.equal(aEvents[0]._meta[INBOX_HINTS_META_KEY].wakeClass, "immediate");
    assert.equal(aEvents[0]._meta[INBOX_HINTS_META_KEY].groupKey, "chat:100");
    assert.equal(aEvents[1]._meta[INBOX_HINTS_META_KEY].wakeClass, "windowed");

    // sub-b: chatIds [100, 200] + inherited [callback_query, message] -> 10, 11, 13 (NOT 12 missing chat, NOT 14 chat 300)
    const bEvents = eventsFor("sub-b");
    assert.deepEqual(bEvents.map((e) => e.eventId), ["telegram:123456:10", "telegram:123456:11", "telegram:123456:13"]);
    assert.equal(bEvents[2]._meta[INBOX_HINTS_META_KEY].wakeClass, "immediate");
    assert.equal(bEvents[2]._meta[INBOX_HINTS_META_KEY].groupKey, "chat:200");

    // sub-all: all 5 unique updates (10, 11, 12, 13, 14)
    const allEvents = eventsFor("sub-all");
    assert.deepEqual(allEvents.map((e) => e.eventId), [
      "telegram:123456:10",
      "telegram:123456:11",
      "telegram:123456:12",
      "telegram:123456:13",
      "telegram:123456:14",
    ]);

    // Single getMe, single polling loop, first poll omits offset (never negative!), subsequent offsets advance cleanly
    assert.equal(getMeCalls, 1);
    assert.equal(ctx.server.diagnostics()?.maxInFlightPolls, 1);
    assert.equal(getUpdatesCalls[0].offset, undefined);
    assert.deepEqual(getUpdatesCalls[0].allowed_updates, ["callback_query", "message"]);
    assert.equal(getUpdatesCalls[0].timeout, 25);
    assert.equal(getUpdatesCalls[1].offset, 14);
    assert.equal(getUpdatesCalls[2].offset, 15);

    // Cancel all streams idempotently -> aborts in-flight getUpdates and resets epoch
    await ctx.notify("notifications/cancelled", { requestId: "sub-a" });
    await ctx.notify("notifications/cancelled", { requestId: "sub-a" });
    await ctx.notify("notifications/cancelled", { requestId: "sub-b" });
    await ctx.notify("notifications/cancelled", { requestId: "sub-all" });

    await waitUntil(() => abortedLastPoll);
    assert.equal(ctx.server.diagnostics()?.activeStreams, 0);
    assert.equal(ctx.server.diagnostics()?.epoch, null);
    assert.equal(ctx.server.diagnostics()?.liveStatus, "idle");
  } finally {
    ctx.server.close();
  }
});

test("stops batch prefix at failed update without skipping, backs off on 429/503/200-ok-false, and stops on 409", async () => {
  const offsets: Array<number | undefined> = [];
  const methods: string[] = [];
  let attempt = 0;

  const transport: typeof fetch = async (url, init) => {
    const method = String(url).split("/").at(-1)!;
    methods.push(method);
    if (method === "getMe") return envelope(BOT_ME);
    assert.equal(method, "getUpdates");
    const body = JSON.parse(String(init?.body));
    offsets.push(body.offset);
    attempt++;
    switch (attempt) {
      case 1:
        // Item 2 has invalid update_id -> item 1 (20) processed (offset -> 21), item 3 (22) NOT processed!
        return envelope([
          message(20, 42, "private", "ok-20"),
          { update_id: "corrupt", message: { chat: { id: 42, type: "private" }, text: "bad" } },
          message(22, 42, "private", "must-not-skip-to-22"),
        ]);
      case 2:
        // 429 with JSON retry_after (header omitted)
        return new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 1 } }), {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      case 3:
        // 503 transient failure
        return new Response("upstream down", { status: 503 });
      case 4:
        // HTTP 200 ok:false with error_code 409 MUST NOT be classified as GET_UPDATES_CONFLICT
        return Response.json({ ok: false, error_code: 409, description: `secret ${TOKEN}` });
      case 5:
        // Recovery batch delivering 21 and 22
        return envelope([
          message(21, 42, "private", "ok-21"),
          message(22, 42, "private", "ok-22"),
        ]);
      case 6:
        // Real HTTP 409 conflict -> stops loop immediately without deleteWebhook
        return new Response(`conflict ${TOKEN}`, { status: 409 });
      default:
        return assert.fail(`unexpected poll attempt ${attempt} after 409`);
    }
  };

  const ctx = setup(transport, env, { backoffInitialMs: 5, backoffMaxMs: 20 });
  try {
    assert.equal(await ctx.call("events/stream", { name: EVENT_NAME, arguments: {} }, "s-1"), null);
    await waitUntil(() => ctx.frames.some((f) => f.id === "s-1" && "error" in f));
    // Give a brief tick to verify no extra polls happen after 409.
    await sleep(40);

    const events = ctx.frames
      .filter((f) => f.method === "notifications/events/event")
      .map((f) => (f.params as any).eventId);
    assert.deepEqual(events, ["telegram:123456:20", "telegram:123456:21", "telegram:123456:22"]);

    // Offsets: undefined -> 21 -> 21 -> 21 -> 21 -> 23 (never skipped 21, never negative)
    assert.deepEqual(offsets, [undefined, 21, 21, 21, 21, 23]);
    assert.equal(methods.includes("deleteWebhook"), false);

    const terminal = ctx.frames.find((f) => f.id === "s-1" && "error" in f) as any;
    assert.deepEqual(terminal, {
      jsonrpc: "2.0",
      id: "s-1",
      error: {
        code: -32000,
        message: "Telegram getUpdates failed (HTTP 409).",
        data: {
          schemaVersion: 1,
          code: "GET_UPDATES_CONFLICT",
          scope: "host",
          retryable: true,
          retryAfterMs: 2000,
        },
      },
    });
    assert.ok(!JSON.stringify(ctx.frames).includes(TOKEN));
    // No residual notifications after terminal error
    const termIdx = ctx.frames.indexOf(terminal);
    assert.equal(ctx.frames.slice(termIdx + 1).length, 0);
    assert.equal(ctx.server.diagnostics()?.maxInFlightPolls, 1);
    assert.equal(ctx.server.diagnostics()?.failedBatchCount, 1);
  } finally {
    ctx.server.close();
  }
});

test("supports same-epoch cursor catch-up, maxAgeMs truncation, heartbeats, and rejects invalid/expired cursors", async () => {
  let clock = NOW;
  let pollStep = 0;
  const holdPoll = createAbortableGate<Response>();

  const transport = withGetMe(async (_url, init) => {
    pollStep++;
    if (pollStep === 1) {
      return envelope([
        { update_id: 1, message: { date: Math.floor((NOW - 10_000) / 1000), message_id: 1, chat: { id: 100, type: "private" }, text: "old-1" } },
        { update_id: 2, message: { date: Math.floor((NOW - 5_000) / 1000), message_id: 2, chat: { id: 100, type: "private" }, text: "mid-2" } },
        { update_id: 3, message: { date: Math.floor((NOW - 500) / 1000), message_id: 3, chat: { id: 100, type: "private" }, text: "fresh-3" } },
      ]);
    }
    return new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      void holdPoll.promise.then(resolve, reject);
    });
  });

  const ctx = setup(transport, env, { now: () => clock, capacity: 4, heartbeatMs: 25, cursorTtlMs: 60_000 });
  try {
    assert.equal(await ctx.call("events/stream", { name: EVENT_NAME, arguments: { chatId: 100 }, heartbeatMs: 25 }, "s1"), null);
    await waitUntil(() => ctx.frames.filter((f) => f.method === "notifications/events/event").length === 3);

    const s1Events = ctx.frames
      .filter((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "s1")
      .map((f) => f.params as any);
    const cursorAfter1 = s1Events[0].cursor as string;

    // Wait for a heartbeat
    await waitUntil(() => ctx.frames.some((f) => f.method === "notifications/events/heartbeat"));
    const hb = ctx.frames.find((f) => f.method === "notifications/events/heartbeat") as any;
    assert.equal(hb.params._meta[SUBSCRIPTION_ID_META_KEY], "s1");
    assert.equal(typeof hb.params.cursor, "string");

    // Same-epoch catch-up from cursorAfter1 -> delivers 2 and 3; active cursor stays at cursorAfter1 without skipping ahead!
    assert.equal(await ctx.call("events/stream", { name: EVENT_NAME, arguments: { chatId: 100 }, cursor: cursorAfter1 }, "s2"), null);
    const s2Active = ctx.frames.find((f) => f.method === "notifications/events/active" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "s2") as any;
    assert.equal(s2Active.params.truncated, false);
    const s2ActiveDecoded = JSON.parse(Buffer.from(s2Active.params.cursor, "base64url").toString("utf8"));
    assert.equal(s2ActiveDecoded[3], 1, "active.cursor must remain at submitted sequence 1 before replay frames");
    const s2Events = ctx.frames
      .filter((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "s2")
      .map((f) => (f.params as any).eventId);
    assert.deepEqual(s2Events, ["telegram:123456:2", "telegram:123456:3"]);

    // Same-epoch catch-up with maxAgeMs=1000 truncates mid-2, sets active.truncated=true,
    // preserves active.cursor at submitted sequence 1, and delivers only fresh-3.
    assert.equal(await ctx.call("events/stream", { name: EVENT_NAME, arguments: { chatId: 100 }, cursor: cursorAfter1, maxAgeMs: 1000 }, "s3"), null);
    const s3Active = ctx.frames.find((f) => f.method === "notifications/events/active" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "s3") as any;
    assert.equal(s3Active.params.truncated, true);
    const s3ActiveDecoded = JSON.parse(Buffer.from(s3Active.params.cursor, "base64url").toString("utf8"));
    assert.equal(s3ActiveDecoded[3], 1, "truncated active.cursor must stay at submitted resume sequence 1");
    const s3Events = ctx.frames
      .filter((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "s3")
      .map((f) => (f.params as any).eventId);
    assert.deepEqual(s3Events, ["telegram:123456:3"]);

    // Same-epoch stream with cursor: null advances active.cursor to registration boundary (seq 3) and receives NO prior buffered events.
    assert.equal(await ctx.call("events/stream", { name: EVENT_NAME, arguments: { chatId: 100 }, cursor: null }, "s-boundary"), null);
    const sBoundaryActive = ctx.frames.find((f) => f.method === "notifications/events/active" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "s-boundary") as any;
    const sBoundaryDecoded = JSON.parse(Buffer.from(sBoundaryActive.params.cursor, "base64url").toString("utf8"));
    assert.equal(sBoundaryDecoded[3], 3, "fresh stream active.cursor must match registration boundary sequence");
    const sBoundaryEvents = ctx.frames
      .filter((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "s-boundary");
    assert.deepEqual(sBoundaryEvents, []);

    // Cross-installation-scope cursor (different TELEGRAM_ALLOWED_UPDATES) -> INVALID_CURSOR / subscription
    const differentInstallScope = computeSubscriptionCursorScope(
      "localhost:3415/bot-api",
      "123456",
      ["message"],
      EVENT_NAME,
      { chatIds: ["100"], allowedUpdates: ["message"] },
    );
    const crossInstallCursor = encodePushCursor(differentInstallScope, ctx.server.diagnostics()!.epoch!, 1, clock);
    const crossInstall = await ctx.call("events/stream", { name: EVENT_NAME, arguments: { chatId: 100, allowedUpdates: ["message"] }, cursor: crossInstallCursor }, "s-install-scope");
    assert.deepEqual(crossInstall?.error?.data, {
      schemaVersion: 1,
      code: "INVALID_CURSOR",
      scope: "subscription",
      retryable: false,
    });

    // Cross-filter cursor -> INVALID_CURSOR / subscription
    const crossFilter = await ctx.call("events/stream", { name: EVENT_NAME, arguments: { chatId: 200 }, cursor: cursorAfter1 }, "s-cross");
    assert.deepEqual(crossFilter?.error?.data, {
      schemaVersion: 1,
      code: "INVALID_CURSOR",
      scope: "subscription",
      retryable: false,
    });

    // Cursor ahead of current process sequence -> INVALID_CURSOR / subscription
    const scope = computeSubscriptionCursorScope("localhost:3415/bot-api", "123456", [], EVENT_NAME, { chatIds: ["100"], allowedUpdates: [] });
    const aheadCursor = encodePushCursor(scope, ctx.server.diagnostics()!.epoch!, 999, clock);
    const ahead = await ctx.call("events/stream", { name: EVENT_NAME, arguments: { chatId: 100 }, cursor: aheadCursor }, "s-ahead");
    assert.deepEqual(ahead?.error?.data, {
      schemaVersion: 1,
      code: "INVALID_CURSOR",
      scope: "subscription",
      retryable: false,
    });

    // Old epoch cursor -> CURSOR_EXPIRED / stream
    const oldEpochCursor = encodePushCursor(scope, "old-epoch-id", 1, clock);
    const oldEpoch = await ctx.call("events/stream", { name: EVENT_NAME, arguments: { chatId: 100 }, cursor: oldEpochCursor }, "s-old");
    assert.deepEqual(oldEpoch?.error?.data, {
      schemaVersion: 1,
      code: "CURSOR_EXPIRED",
      scope: "stream",
      retryable: false,
    });

    // TTL expired cursor -> CURSOR_EXPIRED / stream
    clock += 60_000;
    const ttlExpired = await ctx.call("events/stream", { name: EVENT_NAME, arguments: { chatId: 100 }, cursor: cursorAfter1 }, "s-ttl");
    assert.deepEqual(ttlExpired?.error?.data, {
      schemaVersion: 1,
      code: "CURSOR_EXPIRED",
      scope: "stream",
      retryable: false,
    });
  } finally {
    ctx.server.close();
  }
});

test("never echoes upstream response bodies, network exceptions, or unexpected tool arguments", async () => {
  const rawUrl = `https://api.telegram.org/bot${TOKEN}/sendMessage`;
  for (const transport of [
    async () => new Response(rawUrl, { status: 401 }),
    async () => new Response(rawUrl),
    async () => Response.json({ ok: false, description: rawUrl }),
    async () => { throw new Error(rawUrl); },
  ]) {
    const ctx = setup(transport);
    try {
      const tool = await ctx.call("tools/call", { name: "send_message", arguments: { chatId: 1, text: "ok" } });
      assert.equal((tool?.result as any).isError, true);
      const stream = await ctx.call("events/stream", { name: EVENT_NAME, arguments: {} }, "s-err");
      assert.equal(stream?.error?.code, -32000);
      assert.ok(!JSON.stringify({ tool, stream }).includes(TOKEN));
    } finally {
      ctx.server.close();
    }
  }
  const ctx = setup(async () => assert.fail("unexpected request"), {});
  try {
    const result = await ctx.call("tools/call", { name: "send_message", arguments: { chatId: 1, text: "ok", botToken: TOKEN } });
    assert.equal((result?.result as any).isError, true);
    assert.ok(!JSON.stringify(result).includes(TOKEN));
  } finally {
    ctx.server.close();
  }
});

test("a client that closes its read side mid-session ends the server with code 0", async (t) => {
  // A client closing stdout surfaces an asynchronous EPIPE 'error' on the writable, which the
  // `.catch` on the handled response cannot observe; the server used to die with code 1.
  const child = spawn(process.execPath, ["--require", "ts-node/register", "src/server.ts"], {
    env: { ...process.env, TS_NODE_PROJECT: "tsconfig.json", TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_BASE: "http://127.0.0.1:9" },
  });
  t.after(() => child.kill());
  let stderrText = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderrText += chunk; });
  const first = once(child.stdout, "data");
  child.stdin.write(`${JSON.stringify(rpc("server/discover"))}\n`);
  await first;
  // Drop the read end after the first response and ask for a second one, so the next write
  // lands on a pipe whose reader is gone. Ending stdin afterwards is the client closing the
  // session; without the 'error' handler the pending write rejected with EPIPE and exited 1.
  child.stdout.destroy();
  child.stdin.write(`${JSON.stringify(rpc("tools/list", {}))}\n`);
  child.stdin.end();
  const exited = await Promise.race([
    once(child, "exit") as Promise<[number | null, string | null]>,
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("server did not exit")), 20_000)),
  ]);
  assert.equal(exited[0], 0, "a closed client read side must not make the server exit non-zero");
  assert.ok(!stderrText.includes("EPIPE"), "the EPIPE must be handled, not reported");
  assert.ok(!stderrText.includes(TOKEN));
});

function setupWithFiles(transport: typeof fetch, overrides: NodeJS.ProcessEnv) {
  const server = createServer(
    () => new TelegramBotApi(overrides, transport),
    () => new AttachmentStore(overrides),
    { now: () => NOW },
  );
  return async (method: string, params = {}) => {
    const response = await server.handle(rpc(method, params));
    assert.ok(response);
    return response;
  };
}

test("maps message action tools onto Bot API calls and rejects unknown arguments", async () => {
  const requests: Array<{ method: string; body: RecordValue }> = [];
  const api: typeof fetch = async (url, init) => {
    const method = String(url).split("/").pop()!;
    requests.push({ method, body: JSON.parse(String(init?.body)) });
    switch (method) {
      case "editMessageText": return envelope({ message_id: 77, chat: { id: -5 } });
      case "deleteMessage": return envelope(true);
      case "getChat": return envelope({
        id: -5, type: "supergroup", title: "Demo", username: "demo", description: "desc",
        is_forum: true,
      });
      case "getChatMemberCount": return envelope(12);
      case "setMessageReaction": return envelope(true);
      default: return assert.fail(method);
    }
  };
  const call = setupWithFiles(api, env);
  const edit = await call("tools/call", { name: "edit_message", arguments: { chatId: "-5", messageId: 77, text: "fixed" } });
  assert.deepEqual((edit.result as any).structuredContent, { chatId: -5, messageId: 77 });
  assert.deepEqual(requests[0], { method: "editMessageText", body: { chat_id: "-5", message_id: 77, text: "fixed" } });
  const deleted = await call("tools/call", { name: "delete_message", arguments: { chatId: "-5", messageId: 77 } });
  assert.deepEqual((deleted.result as any).structuredContent, { chatId: "-5", messageId: 77, deleted: true });
  assert.deepEqual(requests[1], { method: "deleteMessage", body: { chat_id: "-5", message_id: 77 } });
  const chat = await call("tools/call", { name: "get_chat", arguments: { chatId: "-5" } });
  assert.deepEqual((chat.result as any).structuredContent, {
    chatId: -5, type: "supergroup", title: "Demo", username: "demo", description: "desc",
    memberCount: 12, isForum: true,
  });
  assert.deepEqual(requests[2], { method: "getChat", body: { chat_id: "-5" } });
  assert.deepEqual(requests[3], { method: "getChatMemberCount", body: { chat_id: -5 } });
  const reacted = await call("tools/call", {
    name: "set_message_reaction", arguments: { chatId: "-5", messageId: 77, emoji: "👍", isBig: true },
  });
  assert.deepEqual((reacted.result as any).structuredContent, { chatId: "-5", messageId: 77, reactions: ["👍"] });
  assert.deepEqual(requests[4], {
    method: "setMessageReaction",
    body: { chat_id: "-5", message_id: 77, reaction: [{ type: "emoji", emoji: "👍" }], is_big: true },
  });
  const cleared = await call("tools/call", { name: "set_message_reaction", arguments: { chatId: "-5", messageId: 77 } });
  assert.deepEqual((cleared.result as any).structuredContent, { chatId: "-5", messageId: 77, reactions: [] });
  assert.deepEqual(requests[5], { method: "setMessageReaction", body: { chat_id: "-5", message_id: 77, reaction: [] } });
  const unsupported = await call("tools/call", {
    name: "edit_message", arguments: { chatId: "-5", messageId: 77, text: "x", botToken: TOKEN },
  });
  assert.equal((unsupported.result as any).isError, true);
  assert.ok(!JSON.stringify(unsupported).includes(TOKEN));
  assert.equal((await call("tools/call", { name: "send_now", arguments: {} })).error?.code, -32602);
  assert.equal(requests.length, 6);
});

test("get_chat preserves chat details when the member count is unavailable", async () => {
  const cases: Array<[string, () => Response]> = [
    ["rejected", () => Response.json({ ok: false }, { status: 403 })],
    ["negative", () => envelope(-1)],
    ["non-integer", () => envelope(1.5)],
    ["non-numeric", () => envelope("12")],
  ];
  for (const [label, countResponse] of cases) {
    const methods: string[] = [];
    const call = setupWithFiles(async (url) => {
      const method = String(url).split("/").pop()!;
      methods.push(method);
      if (method === "getChat") return envelope({ id: -5, title: "Demo", type: "supergroup" });
      assert.equal(method, "getChatMemberCount");
      return countResponse();
    }, env);
    const { result } = await call("tools/call", { name: "get_chat", arguments: { chatId: "-5" } });
    assert.deepEqual((result as any).structuredContent, { chatId: -5, title: "Demo", type: "supergroup" }, label);
    assert.deepEqual(methods, ["getChat", "getChatMemberCount"], label);
  }
});

test("uploads a document from the attachment directory and refuses other paths", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "telegram-upload-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "notes.txt"), "hello upload");
  const forms: FormData[] = [];
  const api: typeof fetch = async (url, init) => {
    assert.equal(url, `http://localhost:3415/bot-api/bot${TOKEN}/sendDocument`);
    assert.ok(init?.body instanceof FormData);
    forms.push(init.body);
    return envelope({ message_id: 88, chat: { id: 9 }, message_thread_id: 3, document: { file_id: "FILE-1" } });
  };
  const overrides = { ...env, TELEGRAM_ATTACHMENT_DIR: root };
  const call = setupWithFiles(api, overrides);
  const sent = await call("tools/call", {
    name: "send_document",
    arguments: { chatId: 9, filePath: "notes.txt", caption: "log", replyToMessageId: 21, messageThreadId: 3 },
  });
  assert.deepEqual((sent.result as any).structuredContent, {
    chatId: 9, messageId: 88, messageThreadId: 3, documentFileId: "FILE-1", fileName: "notes.txt",
  });
  const form = forms[0];
  assert.equal(form.get("chat_id"), "9");
  assert.equal(form.get("caption"), "log");
  assert.equal(form.get("message_thread_id"), "3");
  assert.deepEqual(JSON.parse(String(form.get("reply_parameters"))), { message_id: 21, allow_sending_without_reply: false });
  const document = form.get("document") as File;
  assert.equal(document.name, "notes.txt");
  assert.equal(await document.text(), "hello upload");
  for (const filePath of ["../escape.txt", join(root, "missing.txt"), join(root, "notes.txt", "..", "..", "escape.txt")]) {
    const rejected = await call("tools/call", { name: "send_document", arguments: { chatId: 9, filePath } });
    assert.equal((rejected.result as any).isError, true, filePath);
    const errorText = (rejected.result as any).content[0].text as string;
    assert.ok(!errorText.includes(root), `error must not leak attachment directory path: ${errorText}`);
    assert.ok(!errorText.includes(TOKEN), `error must not leak bot token: ${errorText}`);
  }
  assert.equal(forms.length, 1);
});

test("send_photo uploads local PNG and JPEG files via multipart/form-data with all photo options", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "telegram-photo-upload-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const pngPath = join(root, "preview.png");
  const jpegPath = join(root, "photo.jpg");
  await writeFile(pngPath, pngBytes);
  await writeFile(jpegPath, jpegBytes);

  const forms: FormData[] = [];
  let seq = 100;
  const api: typeof fetch = async (url, init) => {
    assert.equal(url, `http://localhost:3415/bot-api/bot${TOKEN}/sendPhoto`);
    assert.ok(init?.body instanceof FormData, "send_photo filePath must send multipart/form-data");
    forms.push(init.body);
    seq += 1;
    return envelope({
      message_id: seq,
      chat: { id: 9 },
      ...(seq === 101 ? { message_thread_id: 3 } : {}),
      photo: [
        { file_id: `PHOTO-SMALL-${seq}`, width: 90, height: 90 },
        { file_id: `PHOTO-LARGE-${seq}`, width: 800, height: 600 },
      ],
    });
  };

  const call = setupWithFiles(api, { ...env, TELEGRAM_ATTACHMENT_DIR: root });

  // PNG upload via relative path with all supported sendPhoto options
  const pngSent = await call("tools/call", {
    name: "send_photo",
    arguments: {
      chatId: 9,
      filePath: "preview.png",
      caption: "设计预览",
      parseMode: "HTML",
      messageThreadId: 3,
      showCaptionAboveMedia: true,
      hasSpoiler: true,
      disableNotification: true,
      protectContent: true,
      replyMarkup: { inlineKeyboard: [[{ text: "Approve", callbackData: "approve:1" }]] },
    },
  });
  assert.equal((pngSent.result as any).isError, undefined);
  assert.deepEqual((pngSent.result as any).structuredContent, {
    message_id: 101,
    chat: { id: 9 },
    message_thread_id: 3,
    photo: [
      { file_id: "PHOTO-SMALL-101", width: 90, height: 90 },
      { file_id: "PHOTO-LARGE-101", width: 800, height: 600 },
    ],
    chatId: 9,
    messageId: 101,
    messageThreadId: 3,
    photoFileId: "PHOTO-LARGE-101",
    fileName: "preview.png",
  });
  const pngForm = forms[0];
  assert.equal(pngForm.get("chat_id"), "9");
  assert.equal(pngForm.get("caption"), "设计预览");
  assert.equal(pngForm.get("parse_mode"), "HTML");
  assert.equal(pngForm.get("message_thread_id"), "3");
  assert.equal(pngForm.get("show_caption_above_media"), "true");
  assert.equal(pngForm.get("has_spoiler"), "true");
  assert.equal(pngForm.get("disable_notification"), "true");
  assert.equal(pngForm.get("protect_content"), "true");
  assert.deepEqual(JSON.parse(String(pngForm.get("reply_markup"))), {
    inline_keyboard: [[{ text: "Approve", callback_data: "approve:1" }]],
  });
  const pngPart = pngForm.get("photo");
  assert.ok(pngPart instanceof File, "photo field must be uploaded file bytes, not a path string");
  assert.equal(pngPart.name, "preview.png");
  assert.equal(pngPart.type, "image/png");
  assert.deepEqual(Buffer.from(await pngPart.arrayBuffer()), pngBytes);

  // JPEG upload via absolute path inside attachment directory
  const jpegSent = await call("tools/call", {
    name: "send_photo",
    arguments: {
      chatId: "@design_channel",
      filePath: jpegPath,
      caption: "JPEG preview",
    },
  });
  assert.equal((jpegSent.result as any).isError, undefined);
  assert.deepEqual((jpegSent.result as any).structuredContent, {
    message_id: 102,
    chat: { id: 9 },
    photo: [
      { file_id: "PHOTO-SMALL-102", width: 90, height: 90 },
      { file_id: "PHOTO-LARGE-102", width: 800, height: 600 },
    ],
    chatId: 9,
    messageId: 102,
    photoFileId: "PHOTO-LARGE-102",
    fileName: "photo.jpg",
  });
  const jpegForm = forms[1];
  assert.equal(jpegForm.get("chat_id"), "@design_channel");
  assert.equal(jpegForm.get("caption"), "JPEG preview");
  const jpegPart = jpegForm.get("photo");
  assert.ok(jpegPart instanceof File, "photo field must be uploaded file bytes, not a path string");
  assert.equal(jpegPart.name, "photo.jpg");
  assert.equal(jpegPart.type, "image/jpeg");
  assert.deepEqual(Buffer.from(await jpegPart.arrayBuffer()), jpegBytes);
  assert.equal(forms.length, 2);
});

test("send_photo supports file_id regression, enforces photo/filePath mutual exclusivity, and rejects remote URLs", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "telegram-photo-args-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "preview.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const requests: Array<{ url: string; contentType: string | null; body: RecordValue }> = [];
  const api: typeof fetch = async (url, init) => {
    assert.ok(!(init?.body instanceof FormData), "file_id mode must use JSON request body");
    const headers = new Headers(init?.headers);
    requests.push({
      url: String(url),
      contentType: headers.get("content-type"),
      body: JSON.parse(String(init?.body)) as RecordValue,
    });
    return envelope({
      message_id: 201,
      chat: { id: -100999, type: "channel" },
      message_thread_id: 7,
      caption: "Existing photo",
      photo: [
        { file_id: "AgADBQAD-small", width: 90, height: 90 },
        { file_id: "AgADBQAD-x_9", width: 640, height: 480 },
      ],
    });
  };

  const call = setupWithFiles(api, { ...env, TELEGRAM_ATTACHMENT_DIR: root });

  // Existing file_id regression: both legacy Telegram Message fields and normalized fields are readable
  const sent = await call("tools/call", {
    name: "send_photo",
    arguments: {
      chatId: "@channel",
      photo: "AgADBQAD-x_9",
      caption: "Existing photo",
      parseMode: "Markdown",
      messageThreadId: 7,
      showCaptionAboveMedia: false,
      hasSpoiler: true,
      disableNotification: true,
      protectContent: true,
      replyMarkup: { forceReply: true, selective: true },
    },
  });
  assert.equal((sent.result as any).isError, undefined);
  const content = (sent.result as any).structuredContent;
  assert.deepEqual(content, {
    message_id: 201,
    chat: { id: -100999, type: "channel" },
    message_thread_id: 7,
    caption: "Existing photo",
    photo: [
      { file_id: "AgADBQAD-small", width: 90, height: 90 },
      { file_id: "AgADBQAD-x_9", width: 640, height: 480 },
    ],
    chatId: -100999,
    messageId: 201,
    messageThreadId: 7,
    photoFileId: "AgADBQAD-x_9",
  });
  // Verify both legacy and normalized field access on the same response
  assert.equal(content.message_id, 201);
  assert.equal(content.messageId, 201);
  assert.equal(content.chat.id, -100999);
  assert.equal(content.chatId, -100999);
  assert.equal(content.photo[1].file_id, "AgADBQAD-x_9");
  assert.equal(content.photoFileId, "AgADBQAD-x_9");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, `http://localhost:3415/bot-api/bot${TOKEN}/sendPhoto`);
  assert.equal(requests[0].contentType, "application/json");
  assert.deepEqual(requests[0].body, {
    chat_id: "@channel",
    photo: "AgADBQAD-x_9",
    caption: "Existing photo",
    parse_mode: "Markdown",
    message_thread_id: 7,
    show_caption_above_media: false,
    has_spoiler: true,
    disable_notification: true,
    protect_content: true,
    reply_markup: { force_reply: true, selective: true },
  });

  // Mutual exclusivity, URLs, upload handles, and invalid options rejected before hitting Bot API
  for (const [label, args] of [
    ["both photo and filePath", { chatId: 9, photo: "AgADBQAD-x_9", filePath: "preview.png" }],
    ["neither photo nor filePath", { chatId: 9 }],
    ["https URL", { chatId: 9, photo: "https://example.com/preview.png" }],
    ["http URL", { chatId: 9, photo: "http://example.com/preview.jpg" }],
    ["upload handle", { chatId: 9, photo: "attach://photo" }],
    ["padded URL", { chatId: 9, photo: " https://example.com/preview.png" }],
    ["empty photo", { chatId: 9, photo: "" }],
    ["oversized file_id", { chatId: 9, photo: "a".repeat(513) }],
    ["empty filePath", { chatId: 9, filePath: "   " }],
    ["invalid parseMode", { chatId: 9, photo: "AgADBQAD-x_9", parseMode: "PlainText" }],
    ["caption too long", { chatId: 9, photo: "AgADBQAD-x_9", caption: "x".repeat(1025) }],
    ["unsupported arg", { chatId: 9, photo: "AgADBQAD-x_9", botToken: TOKEN }],
  ] as const) {
    const rejected = await call("tools/call", { name: "send_photo", arguments: args });
    assert.equal((rejected.result as any).isError, true, label);
    const errorText = (rejected.result as any).content[0].text as string;
    assert.ok(!errorText.includes(TOKEN), `${label}: must not leak token`);
    assert.ok(!errorText.includes(root), `${label}: must not leak host path`);
  }
  assert.equal(requests.length, 1);

  // Full secret check also rejects leaked tokens in any Message field for legacy photo (file_id) calls
  const leakyCall = setupWithFiles(
    async () => envelope({ message_id: 202, chat: { id: 9 }, caption: `leaked ${TOKEN}` }),
    { ...env, TELEGRAM_ATTACHMENT_DIR: root },
  );
  const leakyRes = await leakyCall("tools/call", {
    name: "send_photo",
    arguments: { chatId: 9, photo: "AgADBQAD-x_9" },
  });
  assert.equal((leakyRes.result as any).isError, true);
  assert.match((leakyRes.result as any).content[0].text, /sendPhoto returned an unsafe result/);
  assert.ok(!(leakyRes.result as any).content[0].text.includes(TOKEN));
});

test("send_photo enforces attachment directory bounds without leaking local paths or bot token", async (t) => {
  const outer = await realpath(await mkdtemp(join(tmpdir(), "telegram-photo-bounds-")));
  t.after(() => rm(outer, { recursive: true, force: true }));
  const root = join(outer, "attachments");
  await mkdir(root);
  const outsideFile = join(outer, "secret-outside.png");
  await writeFile(outsideFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(join(root, "empty.png"), Buffer.alloc(0));
  const overPhotoLimitPath = join(root, "oversized-10mib.png");
  await writeFile(overPhotoLimitPath, Buffer.alloc(0));
  await truncate(overPhotoLimitPath, MAX_PHOTO_UPLOAD_BYTES + 1);
  const twelveMiBPath = join(root, "twelve-mib.png");
  await writeFile(twelveMiBPath, Buffer.alloc(0));
  await truncate(twelveMiBPath, 12 * 1024 * 1024);
  const oversizedDocPath = join(root, "oversized-50mib.bin");
  await writeFile(oversizedDocPath, Buffer.alloc(0));
  await truncate(oversizedDocPath, MAX_UPLOAD_BYTES + 1);
  await mkdir(join(root, "subdir"));
  let symlinkCreated = false;
  try {
    await symlink(outsideFile, join(root, "escape-link.png"));
    symlinkCreated = true;
  } catch {
    // Symlinks unavailable in this environment; still test all other boundary cases.
  }

  let networkCalls = 0;
  const call = setupWithFiles(async () => {
    networkCalls += 1;
    return assert.fail("boundary rejections must happen before any network request");
  }, { ...env, TELEGRAM_ATTACHMENT_DIR: root });

  const cases: Array<[string, string]> = [
    ["relative traversal", "../secret-outside.png"],
    ["absolute outside path", outsideFile],
    ["missing file", "missing.png"],
    ["empty file", "empty.png"],
    ["oversized >10 MiB photo", "oversized-10mib.png"],
    ["12 MiB photo rejected before upload", "twelve-mib.png"],
    ["oversized >50 MiB file", "oversized-50mib.bin"],
    ["directory path", "subdir"],
    ["remote URL in filePath", "https://example.com/preview.png"],
  ];
  if (symlinkCreated) {
    cases.push(["symlink escape", "escape-link.png"]);
  }

  for (const [label, filePath] of cases) {
    const rejected = await call("tools/call", { name: "send_photo", arguments: { chatId: 9, filePath } });
    assert.equal((rejected.result as any).isError, true, label);
    const errorText = (rejected.result as any).content[0].text as string;
    assert.match(errorText, /10 MiB/, `${label}: photo limit should report 10 MiB`);
    assert.ok(!errorText.includes(root), `${label}: must not leak attachment directory (${errorText})`);
    assert.ok(!errorText.includes(outer), `${label}: must not leak parent directory (${errorText})`);
    assert.ok(!errorText.includes("secret-outside.png"), `${label}: must not leak target filename (${errorText})`);
    assert.ok(!errorText.includes(TOKEN), `${label}: must not leak bot token (${errorText})`);
  }
  assert.equal(networkCalls, 0);

  // Document uploads keep the 50 MiB limit: 12 MiB is allowed for send_document, >50 MiB is still rejected.
  const store = new AttachmentStore({ ...env, TELEGRAM_ATTACHMENT_DIR: root });
  assert.equal(await store.uploadPath("twelve-mib.png"), twelveMiBPath);
  const docOver50 = await call("tools/call", { name: "send_document", arguments: { chatId: 9, filePath: "oversized-50mib.bin" } });
  assert.equal((docOver50.result as any).isError, true);
  assert.match((docOver50.result as any).content[0].text, /50 MiB/);
  assert.ok(!(docOver50.result as any).content[0].text.includes(root));
  assert.equal(networkCalls, 0);
});

test("send_photo reports upload failures without leaking secrets or falling back to sendDocument", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "telegram-photo-fail-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const photoPath = join(root, "preview.png");
  await writeFile(photoPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const cases: Array<[string, typeof fetch, RegExp]> = [
    [
      "HTTP 500",
      async () => new Response(`upstream failed for ${TOKEN} at ${photoPath}`, { status: 500 }),
      /sendPhoto failed \(HTTP 500\)/,
    ],
    [
      "ok:false rejection",
      async () => Response.json({ ok: false, description: `bad photo ${TOKEN} ${photoPath}` }),
      /sendPhoto was rejected/,
    ],
    [
      "transport error (ambiguous delivery)",
      async () => { throw new Error(`socket reset https://api.telegram.org/bot${TOKEN}/sendPhoto ${photoPath}`); },
      /sendPhoto transport failed; delivery is unknown and the request was not retried\./,
    ],
    [
      "unreadable response body (ambiguous delivery)",
      async () => new Response(new ReadableStream<Uint8Array>({
        pull(controller) { controller.error(new TypeError("terminated")); },
      }), { status: 200 }),
      /sendPhoto response body could not be read; delivery is unknown and the request was not retried\./,
    ],
    [
      "invalid JSON (ambiguous delivery)",
      async () => new Response("not-json", { status: 200 }),
      /sendPhoto returned invalid JSON; delivery is unknown and the request was not retried\./,
    ],
    [
      "missing message_id acknowledgement",
      async () => envelope({ chat: { id: 9 } }),
      /sendPhoto returned an invalid message acknowledgement/,
    ],
    [
      "unsafe response echoing token in photo file_id",
      async () => envelope({ message_id: 99, chat: { id: 9 }, photo: [{ file_id: `echo-${TOKEN}` }] }),
      /sendPhoto returned an unsafe result/,
    ],
    [
      "unsafe response echoing token in message caption",
      async () => envelope({ message_id: 99, chat: { id: 9 }, caption: `secret ${TOKEN}` }),
      /sendPhoto returned an unsafe result/,
    ],
  ];

  for (const [label, handler, expectedMessage] of cases) {
    const methods: string[] = [];
    const call = setupWithFiles(async (url, init) => {
      methods.push(String(url).split("/").at(-1)!);
      return handler(url, init);
    }, { ...env, TELEGRAM_ATTACHMENT_DIR: root });
    const response = await call("tools/call", {
      name: "send_photo",
      arguments: { chatId: 9, filePath: photoPath, caption: "Preview" },
    });
    const result = response.result as any;
    assert.equal(result.isError, true, label);
    assert.equal(result.structuredContent, undefined, label);
    const errorText = result.content[0].text as string;
    assert.match(errorText, expectedMessage, label);
    assert.ok(!errorText.includes(TOKEN), `${label}: error must not leak bot token`);
    assert.ok(!errorText.includes(root), `${label}: error must not leak local path`);
    assert.deepEqual(methods, ["sendPhoto"], `${label}: must attempt sendPhoto once and never fall back to sendDocument`);
  }
});

test("file tools use and create a default attachment directory when none is configured", async (t) => {
  const tempRoot = await realpath(await mkdtemp(join(tmpdir(), "telegram-temp-")));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const uploads: FormData[] = [];
  const api: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/getFile")) return envelope({ file_path: "documents/file_1.txt" });
    if (init?.body instanceof FormData) {
      uploads.push(init.body);
      return envelope({ message_id: 5, chat: { id: 9 }, document: { file_id: "FILE-2" } });
    }
    return new Response("hello");
  };
  // No HOME involved: the plugin-owned default belongs to the OS temp directory.
  const call = setupWithFiles(api, { ...env, TMPDIR: tempRoot, HOME: join(tempRoot, "home") });
  const directory = defaultAttachmentDir({ TMPDIR: tempRoot });
  const downloaded = (await call("tools/call", { name: "download_file", arguments: { fileId: "FILE-1" } })).result as any;
  assert.equal(downloaded.isError, undefined);
  assert.equal(downloaded.structuredContent.path, join(directory, "file_1.txt"));
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal(await readFile(downloaded.structuredContent.path, "utf8"), "hello");
  const uploaded = (await call("tools/call", {
    name: "send_document", arguments: { chatId: 9, filePath: downloaded.structuredContent.path },
  })).result as any;
  assert.equal(uploaded.isError, undefined);
  assert.equal((uploads[0].get("document") as File).name, "file_1.txt");
});

test("the default attachment directory refuses a symlink that escapes the temp root", async (t) => {
  const tempRoot = await realpath(await mkdtemp(join(tmpdir(), "telegram-temp-link-")));
  const outside = await realpath(await mkdtemp(join(tmpdir(), "telegram-outside-")));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  t.after(() => rm(outside, { recursive: true, force: true }));
  try {
    await symlink(outside, defaultAttachmentDir({ TMPDIR: tempRoot }), "dir");
  } catch (error) {
    t.skip(`symlinks unavailable: ${String(error)}`);
    return;
  }
  let requests = 0;
  const call = setupWithFiles(async (url) => {
    requests++;
    return String(url).endsWith("/getFile")
      ? envelope({ file_path: "documents/file_1.txt" })
      : new Response("hello");
  }, { ...env, TMPDIR: tempRoot });
  const { result } = await call("tools/call", { name: "download_file", arguments: { fileId: "FILE-1" } });
  assert.equal((result as any).isError, true);
  assert.match((result as any).content[0].text, /default attachment directory/);
  assert.ok(!(result as any).content[0].text.includes(tempRoot));
  assert.equal(requests, 0);
});

test("uploads accept a path that reaches the attachment directory through a symlink", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "telegram-alias-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = join(root, "attachments");
  await mkdir(base);
  await writeFile(join(base, "probe.txt"), "hello");
  await symlink(base, join(root, "link"), "dir");
  const store = new AttachmentStore({ ...env, TELEGRAM_ATTACHMENT_DIR: base });
  assert.equal(await store.uploadPath(join(root, "link", "probe.txt")), join(base, "probe.txt"));
  await writeFile(join(root, "outside.txt"), "outside");
  await assert.rejects(store.uploadPath(join(root, "outside.txt")));
});

test("download_file rejects invalid attachment directories without making a network request", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "telegram-download-preflight-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "regular-file");
  await writeFile(file, "not a directory");
  for (const directory of ["relative-path", join(root, "missing"), file]) {
    let requests = 0;
    const call = setupWithFiles(async (url) => {
      requests++;
      return String(url).endsWith("/getFile")
        ? envelope({ file_path: "documents/file_1.txt" })
        : new Response("hello");
    }, { ...env, TELEGRAM_ATTACHMENT_DIR: directory });
    const { result } = await call("tools/call", { name: "download_file", arguments: { fileId: "FILE-1" } });
    assert.equal((result as any).isError, true, directory);
    assert.match((result as any).content[0].text, /TELEGRAM_ATTACHMENT_DIR/);
    assert.equal(requests, 0, directory);
  }
});

test("download_file checks the attachment directory again before saving", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "telegram-download-recheck-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const call = setupWithFiles(async (url) => {
    if (String(url).endsWith("/getFile")) return envelope({ file_path: "documents/file_1.txt" });
    await rm(root, { recursive: true });
    return new Response("hello");
  }, { ...env, TELEGRAM_ATTACHMENT_DIR: root });
  const { result } = await call("tools/call", { name: "download_file", arguments: { fileId: "FILE-1" } });
  assert.equal((result as any).isError, true);
  assert.match((result as any).content[0].text, /TELEGRAM_ATTACHMENT_DIR must be an existing directory/);
});

test("downloads files into the attachment directory and rejects unsafe names, paths, and sizes", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "telegram-download-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const downloads: string[] = [];
  const api: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/getFile")) return envelope({
      file_id: "FILE-1", file_unique_id: "UNIQ", file_size: 5, file_path: "documents/file_1.txt",
    });
    assert.equal(init?.method, "GET");
    downloads.push(String(url));
    return new Response("hello", { status: 200, headers: { "content-type": "text/plain" } });
  };
  const overrides = { ...env, TELEGRAM_ATTACHMENT_DIR: root };
  const call = setupWithFiles(api, overrides);
  const first = (await call("tools/call", { name: "download_file", arguments: { fileId: "FILE-1" } })).result as any;
  assert.equal(first.structuredContent.size, 5);
  assert.equal(first.structuredContent.fileId, "FILE-1");
  assert.equal(first.structuredContent.fileUniqueId, "UNIQ");
  assert.equal(await readFile(first.structuredContent.path, "utf8"), "hello");
  assert.equal(downloads[0], `http://localhost:3415/bot-api/file/bot${TOKEN}/documents/file_1.txt`);
  const named = (await call("tools/call", { name: "download_file", arguments: { fileId: "FILE-1", fileName: "custom.txt" } })).result as any;
  assert.equal(await readFile(named.structuredContent.path, "utf8"), "hello");
  const again = (await call("tools/call", { name: "download_file", arguments: { fileId: "FILE-1", fileName: "custom.txt" } })).result as any;
  assert.notEqual(again.structuredContent.path, named.structuredContent.path);
  assert.equal(await readFile(again.structuredContent.path, "utf8"), "hello");
  for (const fileName of ["../escape.txt", "sub/custom.txt", ".hidden"]) {
    const rejected = await call("tools/call", { name: "download_file", arguments: { fileId: "FILE-1", fileName } });
    assert.equal((rejected.result as any).isError, true, fileName);
  }
  const unsafePath = setupWithFiles(async (url) => {
    assert.ok(String(url).endsWith("/getFile"));
    return envelope({ file_path: "../bot123/secret" });
  }, overrides);
  const pathRejected = await unsafePath("tools/call", { name: "download_file", arguments: { fileId: "FILE-1" } });
  assert.equal((pathRejected.result as any).isError, true);
  const oversized = setupWithFiles(async (url) => String(url).endsWith("/getFile")
    ? envelope({ file_path: "documents/large.bin" })
    : new Response("x", { headers: { "content-length": String(MAX_DOWNLOAD_BYTES + 1) } }), overrides);
  const tooBig = await oversized("tools/call", { name: "download_file", arguments: { fileId: "FILE-1" } });
  assert.equal((tooBig.result as any).isError, true);
  assert.match((tooBig.result as any).content[0].text, /20 MiB/);
  const failing = setupWithFiles(async (url) => {
    if (String(url).endsWith("/getFile")) return envelope({ file_path: "documents/file_1.txt" });
    throw new Error(String(url));
  }, overrides);
  const failed = await failing("tools/call", { name: "download_file", arguments: { fileId: "FILE-1" } });
  assert.equal((failed.result as any).isError, true);
  assert.ok(!JSON.stringify(failed).includes(TOKEN));
  assert.equal(downloads.length, 3);
});

test("ignores late getUpdates response that resolves after last-stream cancellation", async () => {
  const lateGate = createAbortableGate<Response>();
  let pollCalls = 0;
  const transport = withGetMe(async () => {
    pollCalls++;
    // Intentionally ignore AbortSignal to simulate a late response arriving after cancellation.
    return lateGate.promise;
  });

  const ctx = setup(transport, env);
  try {
    assert.equal(await ctx.call("events/stream", { name: EVENT_NAME, arguments: {} }, "s-late"), null);
    await waitUntil(() => pollCalls === 1);
    await ctx.notify("notifications/cancelled", { requestId: "s-late" });
    assert.equal(ctx.server.diagnostics()?.activeStreams, 0);
    assert.equal(ctx.server.diagnostics()?.epoch, null);

    // Resolving the stale poll after cancellation must emit zero event notifications and not advance anything.
    lateGate.resolve(envelope([message(99, 42, "private", "stale late update")]));
    await sleep(30);
    assert.equal(ctx.frames.filter((f) => f.method === "notifications/events/event").length, 0);
    assert.equal(pollCalls, 1);
  } finally {
    ctx.server.close();
  }
});

test("FairStdioWriter handles write backpressure, round-robin fairness, and drain timeout", async () => {
  class MockWritable extends EventEmitter {
    readonly lines: string[] = [];
    pauseNext = false;
    write(chunk: string): boolean {
      this.lines.push(chunk);
      if (this.pauseNext) {
        this.pauseNext = false;
        return false;
      }
      return true;
    }
  }

  const out = new MockWritable();
  const streamQueues: Record<string, Array<RecordValue>> = {
    a: [{ kind: "a1" }, { kind: "a2" }],
    b: [{ kind: "b1" }],
  };
  const writer = new FairStdioWriter(out as unknown as NodeJS.WritableStream, { drainTimeoutMs: 500 });
  writer.setStreamPuller((key) => {
    const q = streamQueues[key];
    if (!q || q.length === 0) return null;
    const frame = q.shift()!;
    return { frame, hasMore: q.length > 0 };
  });

  out.pauseNext = true;
  writer.sendControl({ kind: "ctrl-1" });
  writer.sendControl({ kind: "ctrl-2" });
  writer.notifyStreamReady("a");
  writer.notifyStreamReady("b");

  await waitUntil(() => out.lines.length === 1);
  // Blocked awaiting drain: must not write further until drain fires.
  await sleep(20);
  assert.equal(out.lines.length, 1);

  out.emit("drain");
  await writer.flushAndClose();
  const parsed = out.lines.map((line) => JSON.parse(line).kind);
  // Control frames alternate fairly with round-robin streams a, b.
  assert.deepEqual(parsed, ["ctrl-1", "a1", "ctrl-2", "b1", "a2"]);

  // Drain timeout triggers failure callback and marks writer unhealthy.
  const stuck = new MockWritable();
  stuck.pauseNext = true;
  let failed = false;
  const timedWriter = new FairStdioWriter(stuck as unknown as NodeJS.WritableStream, {
    drainTimeoutMs: 25,
    onFailure: () => { failed = true; },
  });
  timedWriter.sendControl({ kind: "stuck" });
  await waitUntil(() => failed);
  assert.equal(timedWriter.isHealthy(), false);

  // Control queue overflow triggers failure callback and marks writer unhealthy.
  const overflowOut = new MockWritable();
  let overflowFailed = false;
  const smallCtrlWriter = new FairStdioWriter(overflowOut as unknown as NodeJS.WritableStream, {
    maxControlQueue: 2,
    onFailure: () => { overflowFailed = true; },
  });
  smallCtrlWriter.sendControl({ kind: "c1" });
  smallCtrlWriter.sendControl({ kind: "c2" });
  assert.equal(overflowFailed, false);
  smallCtrlWriter.sendControl({ kind: "c3-overflow" });
  assert.equal(overflowFailed, true);
  assert.equal(smallCtrlWriter.isHealthy(), false);
});

test("cancelling an opening stream during in-flight getMe aborts getMe and emits nothing", async () => {
  let getMeAborted = false;
  let getUpdatesCalled = false;
  const getMeStarted = createAbortableGate<void>();

  const transport: typeof fetch = async (url, init) => {
    const method = String(url).split("/").at(-1)!;
    if (method === "getUpdates") {
      getUpdatesCalled = true;
      return envelope([]);
    }
    assert.equal(method, "getMe");
    getMeStarted.resolve();
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        getMeAborted = true;
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    });
  };

  const ctx = setup(transport, env);
  try {
    const openingPromise = ctx.call("events/stream", { name: EVENT_NAME, arguments: {} }, "open-cancel");
    await getMeStarted.promise;
    await ctx.notify("notifications/cancelled", { requestId: "open-cancel" });
    const response = await openingPromise;
    assert.equal(response, null);
    await waitUntil(() => getMeAborted);
    assert.equal(getUpdatesCalled, false);
    assert.deepEqual(ctx.frames, []);
  } finally {
    ctx.server.close();
  }
});

test("same-process last-stream cancel and immediate reopen drains prior poll, preserves nextOffset, and tolerates transient post-abort 409", async () => {
  const firstPollGate = createAbortableGate<Response>();
  const offsets: Array<number | undefined> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let pollStep = 0;

  const transport = withGetMe(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    offsets.push(body.offset);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    pollStep++;
    try {
      if (pollStep === 1) {
        return envelope([message(50, 100, "private", "before-cancel")]);
      }
      if (pollStep === 2) {
        // Hold second poll (ignoring abort until manually released) to prove single-flight drain!
        return await firstPollGate.promise;
      }
      if (pollStep === 3) {
        // Simulate transient upstream 409 right after local abort -> must retry within grace window.
        return new Response("draining previous long-poll", { status: 409 });
      }
      if (pollStep === 4) {
        return envelope([message(51, 100, "private", "after-reopen")]);
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    } finally {
      inFlight--;
    }
  });

  const ctx = setup(transport, env, { postAbortConflictDelaysMs: [10, 15] });
  try {
    assert.equal(await ctx.call("events/stream", { name: EVENT_NAME, arguments: {} }, "s-1"), null);
    await waitUntil(() => pollStep === 2);

    // Cancel last stream while poll #2 is in-flight, then immediately reopen s-2 BEFORE poll #2 finishes!
    await ctx.notify("notifications/cancelled", { requestId: "s-1" });
    assert.equal(await ctx.call("events/stream", { name: EVENT_NAME, arguments: {} }, "s-2"), null);
    await sleep(25);
    assert.equal(pollStep, 2, "new epoch must wait for prior in-flight poll to unwind before issuing getUpdates");
    assert.equal(maxInFlight, 1);

    // Release prior poll #2 -> new epoch runs poll #3 (transient 409 -> retried!) then poll #4 (msg 51).
    firstPollGate.resolve(envelope([]));
    await waitUntil(() =>
      ctx.frames.some((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "s-2" && (f.params as any).eventId === "telegram:123456:51"),
    );

    assert.equal(maxInFlight, 1, "strictly at most 1 in-flight getUpdates across cancel/reopen");
    assert.equal(ctx.server.diagnostics()?.maxInFlightPolls, 1);
    // Offset preserved at 51 across clean cancel/reopen so msg 50 is NOT redelivered!
    assert.deepEqual(offsets.slice(0, 4), [undefined, 51, 51, 51]);
    const s2EventIds = ctx.frames
      .filter((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "s-2")
      .map((f) => (f.params as any).eventId);
    assert.deepEqual(s2EventIds, ["telegram:123456:51"]);
  } finally {
    ctx.server.close();
  }
});

test("429 Retry-After greater than backoffMaxMs is respected rather than truncated", async () => {
  const timestamps: number[] = [];
  let attempt = 0;

  const transport = withGetMe(async (_url, init) => {
    timestamps.push(Date.now());
    attempt++;
    if (attempt === 1) {
      return new Response("flood wait", { status: 429, headers: { "retry-after": "1" } });
    }
    if (attempt === 2) {
      return envelope([message(70, 42, "private", "after-flood-wait")]);
    }
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
  });

  // backoffMaxMs=30ms is far smaller than Retry-After: 1 (1000ms).
  const ctx = setup(transport, env, { backoffInitialMs: 10, backoffMaxMs: 30 });
  try {
    assert.equal(await ctx.call("events/stream", { name: EVENT_NAME, arguments: {} }, "s-429"), null);
    await waitUntil(() =>
      ctx.frames.some((f) => f.method === "notifications/events/event" && (f.params as any).eventId === "telegram:123456:70"),
    );
    const elapsedMs = timestamps[1] - timestamps[0];
    assert.ok(elapsedMs >= 850, `expected Retry-After (~1000ms) not truncated to 30ms, got ${elapsedMs}ms`);
  } finally {
    ctx.server.close();
  }
});

test("empty TELEGRAM_ALLOWED_UPDATES forwards [] upstream, filters default types locally, and rejects opt-in types unless configured", async () => {
  const upstreamAllowed: string[][] = [];
  let step = 0;

  const transport = withGetMe(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    upstreamAllowed.push(body.allowed_updates);
    step++;
    if (step === 1) {
      return envelope([
        message(80, 100, "group", "plain message"),
        { update_id: 81, edited_message: { edit_date: Math.floor(NOW / 1000), message_id: 810, chat: { id: 100, type: "group" }, text: "edited" } },
      ]);
    }
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
  });

  // TELEGRAM_ALLOWED_UPDATES intentionally unset -> upstream receives [].
  const ctx = setup(transport, env);
  try {
    // Opt-in-only Telegram update types excluded by default MUST fail closed when TELEGRAM_ALLOWED_UPDATES is empty.
    for (const optIn of ["chat_member", "message_reaction", "message_reaction_count"]) {
      const rejected = await ctx.call("events/stream", { name: EVENT_NAME, arguments: { allowedUpdates: [optIn] } }, `opt-${optIn}`);
      assert.equal(rejected?.error?.code, -32602, optIn);
      assert.deepEqual(rejected?.error?.data, {
        schemaVersion: 1,
        code: "INVALID_ARGUMENTS",
        scope: "subscription",
        retryable: false,
      }, optIn);
    }

    assert.equal(await ctx.call("events/stream", { name: EVENT_NAME, arguments: { allowedUpdates: ["message"] } }, "s-msg-only"), null);
    assert.equal(await ctx.call("events/stream", { name: EVENT_NAME, arguments: {} }, "s-all"), null);
    await waitUntil(() =>
      ctx.frames.filter((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "s-all").length === 2,
    );
    assert.deepEqual(upstreamAllowed[0], []);
    assert.deepEqual(
      ctx.frames
        .filter((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "s-msg-only")
        .map((f) => (f.params as any).eventId),
      ["telegram:123456:80"],
    );
  } finally {
    ctx.server.close();
  }

  // Explicitly listing opt-in types in TELEGRAM_ALLOWED_UPDATES allows subscribing to them.
  const optInAllowed = setup(withGetMe(async (_url, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
  })), { ...env, TELEGRAM_ALLOWED_UPDATES: "message,chat_member" });
  try {
    assert.equal(await optInAllowed.call("events/stream", { name: EVENT_NAME, arguments: { allowedUpdates: ["chat_member"] } }, "s-opt-ok"), null);
    assert.equal(optInAllowed.frames[0]?.method, "notifications/events/active");
  } finally {
    optInAllowed.server.close();
  }
});

test("exhausted post-abort 409 grace retries still report GET_UPDATES_CONFLICT and stop polling without deleteWebhook", async () => {
  const methods: string[] = [];
  let pollStep = 0;

  const transport: typeof fetch = async (url, init) => {
    const method = String(url).split("/").at(-1)!;
    methods.push(method);
    if (method === "getMe") return envelope(BOT_ME);
    pollStep++;
    if (pollStep === 1) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    }
    return new Response("external consumer holds lock", { status: 409 });
  };

  const ctx = setup(transport, env, { postAbortConflictDelaysMs: [5, 10] });
  try {
    assert.equal(await ctx.call("events/stream", { name: EVENT_NAME, arguments: {} }, "s-first"), null);
    await waitUntil(() => pollStep === 1);
    await ctx.notify("notifications/cancelled", { requestId: "s-first" });

    assert.equal(await ctx.call("events/stream", { name: EVENT_NAME, arguments: {} }, "s-second"), null);
    await waitUntil(() => ctx.frames.some((f) => f.id === "s-second" && "error" in f));
    await sleep(30);

    // 1 aborted initial poll + 1 initial attempt + 2 grace retries = 4 total getUpdates calls, then stopped!
    assert.equal(pollStep, 4);
    assert.equal(methods.includes("deleteWebhook"), false);
    const err = ctx.frames.find((f) => f.id === "s-second" && "error" in f) as any;
    assert.deepEqual(err.error.data, {
      schemaVersion: 1,
      code: "GET_UPDATES_CONFLICT",
      scope: "host",
      retryable: true,
      retryAfterMs: 2000,
    });
  } finally {
    ctx.server.close();
  }
});
