import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import test from "node:test";
import { MAX_DOWNLOAD_BYTES, TelegramBotApi, record, type RecordValue } from "../src/bot_api";
import {
  computeIntakeScopeDigest,
  computeStreamCursorScope,
  encodeStreamCursor,
  EVENT_NAME,
  STREAM_ID,
} from "../src/events";
import { AttachmentStore, defaultAttachmentDir } from "../src/files";
import { createServer } from "../src/server";

const TOKEN = "123456:fake-test-telegram-token";
const NOW = 1_798_000_000_000;
const env = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_BASE: "http://localhost:3415/bot-api/" };
const rpc = (method: string, params = {}) => ({ jsonrpc: "2.0", id: 1, method, params });
const envelope = (result: unknown) => Response.json({ ok: true, result });

function message(id: number, chatId: number, type: string, text: string, extras = {}) {
  return { update_id: id, message: { date: NOW / 1000, message_id: id * 10, chat: { id: chatId, type }, text, ...extras } };
}

function setup(transport: typeof fetch, overrides: NodeJS.ProcessEnv = env, now = NOW) {
  const server = createServer(() => new TelegramBotApi(overrides, transport), () => now);
  return {
    call: async (method: string, params = {}) => {
      const response = await server(rpc(method, params));
      assert.ok(response);
      return response;
    },
  };
}

const BOT_ME = { id: 123456, is_bot: true, username: "bot_name" };

function withGetMe(handler: typeof fetch, me: unknown = BOT_ME): typeof fetch {
  return async (url, init) => {
    if (String(url).endsWith("/getMe")) return envelope(me);
    return handler(url, init);
  };
}

test("discovers the SEP events extension, exclusive v1 consumption declaration, tools, and legacy handshake without credentials", async () => {
  const server = setup(async () => assert.fail("unexpected request"), {});
  const capabilities = { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } };
  assert.deepEqual((await server.call("server/discover")).result, {
    resultType: "complete", supportedVersions: ["2026-07-28"],
    capabilities,
    _meta: { "io.modelcontextprotocol/serverInfo": { name: "agentinbox-telegram-mcp", version: "0.1.0" } },
  });
  assert.deepEqual((await server.call("initialize", { protocolVersion: "2025-11-25" })).result, {
    protocolVersion: "2025-11-25", capabilities,
    serverInfo: { name: "agentinbox-telegram-mcp", version: "0.1.0" },
  });
  const list = (await server.call("events/list")).result as any;
  assert.equal(list.resultType, "complete");
  assert.equal(list.events.length, 1);
  assert.equal(list.events[0].name, EVENT_NAME);
  assert.deepEqual(list.events[0]._meta, {
    "io.holon.consumption": {
      schemaVersion: 1,
      mode: "exclusive_single_consumer",
      recovery: "offset",
    },
  });
  const tools = ((await server.call("tools/list")).result as any).tools;
  assert.deepEqual(tools.map((tool: any) => tool.name), [
    "send_message", "edit_message", "delete_message", "get_chat",
    "set_message_reaction", "send_document", "download_file",
  ]);
  assert.equal((await server.call("events/poll", { name: "bad" })).error?.code, -32023);
  const badVer = await server.call("events/resolve", { schemaVersion: 2, name: EVENT_NAME, arguments: {} });
  assert.equal(badVer.error?.code, -32602);
  assert.deepEqual(badVer.error?.data, {
    schemaVersion: 1,
    code: "UNSUPPORTED_CONTRACT_VERSION",
    scope: "protocol",
    retryable: false,
  });
});

test("events/resolve verifies bot identity via getMe without consuming updates and compiles downstream routes", async () => {
  const methods: string[] = [];
  const api: typeof fetch = async (url) => {
    const method = String(url).split("/").at(-1)!;
    methods.push(method);
    if (method === "getMe") return envelope({ id: 7700112233, is_bot: true, username: "Ops_Bot" });
    return assert.fail(`events/resolve must never call ${method}`);
  };

  // Default Telegram API environment normalizes to "api.telegram.org".
  const defaultServer = setup(api, { TELEGRAM_BOT_TOKEN: "7700112233:fake-token-secret" });
  const resolvedChat = await defaultServer.call("events/resolve", {
    schemaVersion: 1,
    name: EVENT_NAME,
    arguments: { chatId: "-1001001", allowedUpdates: ["message"], pollIntervalSecs: 5, botUsername: "@ignored" },
    installationScope: { allowedUpdates: ["edited_message", "message"] },
    _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
  });
  assert.equal(resolvedChat.error, undefined);
  assert.deepEqual(resolvedChat.result, {
    schemaVersion: 1,
    consumption: { mode: "exclusive_single_consumer", recovery: "offset" },
    verifiedUpstream: {
      environment: "api.telegram.org",
      principalKind: "telegram_bot",
      principalId: "7700112233",
    },
    stream: {
      streamId: STREAM_ID,
      intakeScopeDigest: computeIntakeScopeDigest(["edited_message", "message"]),
      intakeArguments: { allowedUpdates: ["edited_message", "message"] },
    },
    route: {
      schemaVersion: 1,
      mode: "filtered",
      anyOf: [
        {
          allOf: [
            { key: "chat_id", op: "eq", values: ["-1001001"] },
            { key: "update_type", op: "eq", values: ["message"] },
          ],
        },
      ],
    },
  });

  // Second subscription with different chatIds and no update filter shares exact same intakeArguments & digest.
  const resolvedMulti = await defaultServer.call("events/resolve", {
    schemaVersion: 1,
    name: EVENT_NAME,
    arguments: { chatIds: ["-1002002", -1001001] },
    installationScope: { allowedUpdates: ["message", "edited_message"] },
  });
  assert.equal(resolvedMulti.error, undefined);
  assert.deepEqual((resolvedMulti.result as any).stream, (resolvedChat.result as any).stream);
  assert.deepEqual((resolvedMulti.result as any).route, {
    schemaVersion: 1,
    mode: "filtered",
    anyOf: [
      {
        allOf: [{ key: "chat_id", op: "in", values: ["-1001001", "-1002002"] }],
      },
    ],
  });

  // Unfiltered subscription compiles to explicit match_all with anyOf omitted.
  const resolvedAll = await defaultServer.call("events/resolve", {
    schemaVersion: 1,
    name: EVENT_NAME,
    arguments: {},
  });
  assert.equal(resolvedAll.error, undefined);
  assert.deepEqual((resolvedAll.result as any).route, { schemaVersion: 1, mode: "match_all" });
  assert.equal(Object.hasOwn((resolvedAll.result as any).route, "anyOf"), false);

  // Installation env TELEGRAM_ALLOWED_UPDATES drives stable intake scope when installationScope is omitted.
  const envScoped = setup(api, {
    TELEGRAM_BOT_TOKEN: "7700112233:fake-token-secret",
    TELEGRAM_API_BASE: "https://api.telegram.org/test",
    TELEGRAM_ALLOWED_UPDATES: "callback_query, message",
  });
  const testEnvRes = await envScoped.call("events/resolve", {
    schemaVersion: 1,
    name: EVENT_NAME,
    arguments: { chatId: -1003 },
  });
  assert.equal((testEnvRes.result as any).verifiedUpstream.environment, "api.telegram.org/test");
  assert.deepEqual((testEnvRes.result as any).stream, {
    streamId: STREAM_ID,
    intakeScopeDigest: computeIntakeScopeDigest(["callback_query", "message"]),
    intakeArguments: { allowedUpdates: ["callback_query", "message"] },
  });

  // Subscription requesting an update type excluded by explicit installation scope fails closed.
  const outOfScope = await envScoped.call("events/resolve", {
    schemaVersion: 1,
    name: EVENT_NAME,
    arguments: { allowedUpdates: ["edited_message"] },
  });
  assert.equal(outOfScope.error?.code, -32602);
  assert.deepEqual(outOfScope.error?.data, {
    schemaVersion: 1,
    code: "INVALID_ARGUMENTS",
    scope: "subscription",
    retryable: false,
  });

  // Rejects host-private keys, forbidden installationScope keys, both chatId+chatIds, and invalid getMe.
  for (const params of [
    { schemaVersion: 1, name: EVENT_NAME, arguments: {}, ownerAgentId: "agent_a" },
    { schemaVersion: 1, name: EVENT_NAME, arguments: { chatId: "-1", chatIds: ["-2"] } },
    { schemaVersion: 1, name: EVENT_NAME, arguments: {}, installationScope: { chatId: "-1" } },
  ]) {
    const err = await defaultServer.call("events/resolve", params);
    assert.equal(err.error?.code, -32602);
    assert.equal((err.error?.data as any)?.code, "INVALID_ARGUMENTS");
  }

  const badIdentity = await setup(async () => envelope({ id: 7700112233, is_bot: false }), env).call("events/resolve", {
    schemaVersion: 1,
    name: EVENT_NAME,
    arguments: {},
  });
  assert.equal(badIdentity.error?.code, -32000);
  assert.deepEqual(badIdentity.error?.data, {
    schemaVersion: 1,
    code: "IDENTITY_UNAVAILABLE",
    scope: "host",
    retryable: false,
  });

  assert.ok(methods.every((m) => m === "getMe"), `expected only getMe calls, got ${JSON.stringify(methods)}`);
});

test("events/collect advances offset only via committed cursor, handles empty/full/expired pages, and rejects scope changes or legacy cursors", async () => {
  let queue = [
    message(31, -8, "supergroup", "a message"),
    message(32, -8, "supergroup", "😀 @Bot_Name", {
      entities: [{ type: "mention", offset: 3, length: 9 }], message_thread_id: 7,
    }),
    message(33, 99, "private", "private message"),
  ];
  const requests: Record<string, unknown>[] = [];
  const api = withGetMe(async (url, init) => {
    assert.equal(url, `http://localhost:3415/bot-api/bot${TOKEN}/getUpdates`);
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    if (body.offset !== undefined) queue = queue.filter((update) => update.update_id >= body.offset);
    return envelope(queue.slice(0, body.limit));
  });
  const baseParams = {
    schemaVersion: 1,
    streamId: STREAM_ID,
    intakeArguments: { allowedUpdates: [] },
    maxEvents: 2,
  };

  // First collect starts from unconfirmed queue (offset undefined), single getUpdates call.
  const s1 = setup(api);
  const first = (await s1.call("events/collect", { ...baseParams, cursor: null })).result as any;
  assert.deepEqual(requests[0], { limit: 2, timeout: 0, allowed_updates: [] });
  assert.equal(first.schemaVersion, 1);
  assert.equal(first.streamId, STREAM_ID);
  assert.equal(first.gap, null);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextPollMs, 0);
  assert.deepEqual(first.events.map((e: any) => e.sourceEventId), ["telegram:123456:31", "telegram:123456:32"]);
  assert.deepEqual(first.events.map((e: any) => e.inboxHints.wakeClass), ["windowed", "immediate"]);
  assert.deepEqual(first.events[1].routingKeys, {
    update_type: ["message"],
    chat_id: ["-8"],
    chat_type: ["supergroup"],
    message_thread_id: ["7"],
  });
  assert.deepEqual(first.events[1].eligibleDescriptors, [EVENT_NAME]);
  assert.equal(first.events[1].inboxHints.groupKey, "chat:-8");
  assert.equal(first.events[1].payload.messageThreadId, 7);
  assert.equal(first.events[1].payload.messageId, 320);

  // Re-collecting with null cursor (simulated pre-commit crash) replays identically without advancing upstream.
  const replay = (await setup(api).call("events/collect", { ...baseParams, cursor: null })).result as any;
  assert.deepEqual(replay, first);
  assert.equal(queue.length, 3);

  // Only after committed cursor is returned does offset = 33 get sent upstream.
  const resumed = (await s1.call("events/collect", { ...baseParams, cursor: first.cursor })).result as any;
  assert.equal(requests[2].offset, 33);
  assert.equal(resumed.events.length, 1);
  assert.equal(resumed.events[0].sourceEventId, "telegram:123456:33");
  assert.equal(resumed.events[0].inboxHints.wakeClass, "immediate");
  assert.equal(resumed.hasMore, false);
  assert.equal(resumed.nextPollMs, 2000);
  assert.equal(resumed.gap, null);

  // Empty page with prior cursor returns "" (explicitly unchanged).
  const drained = (await s1.call("events/collect", { ...baseParams, cursor: resumed.cursor })).result as any;
  assert.equal(requests[3].offset, 34);
  assert.deepEqual(drained.events, []);
  assert.equal(drained.cursor, "");
  assert.equal(drained.gap, null);

  // Empty page with no prior cursor returns null.
  const freshEmpty = (await setup(withGetMe(async () => envelope([]))).call("events/collect", {
    ...baseParams,
    cursor: null,
  })).result as any;
  assert.deepEqual(freshEmpty.events, []);
  assert.equal(freshEmpty.cursor, null);
  assert.equal(freshEmpty.gap, null);

  // Zero budget makes no getUpdates call and preserves cursor.
  const reqCountBeforeZero = requests.length;
  const zeroBudget = (await s1.call("events/collect", { ...baseParams, cursor: resumed.cursor, maxEvents: 0 })).result as any;
  assert.equal(requests.length, reqCountBeforeZero);
  assert.equal(zeroBudget.cursor, "");
  assert.equal(zeroBudget.gap, null);

  // Rejects per-subscription filter keys in intakeArguments.
  const badIntake = await s1.call("events/collect", {
    ...baseParams,
    intakeArguments: { chatId: "-8" },
    cursor: null,
  });
  assert.equal(badIntake.error?.code, -32602);
  assert.equal((badIntake.error?.data as any)?.code, "INVALID_ARGUMENTS");

  // Rejects legacy v1 per-chat cursor (no migration!) and installation scope change with INVALID_CURSOR.
  const legacyV1Cursor = Buffer.from(JSON.stringify([1, "legacy-scope", 33, NOW])).toString("base64url");
  const legacyRejected = await s1.call("events/collect", { ...baseParams, cursor: legacyV1Cursor });
  assert.equal(legacyRejected.error?.code, -32602);
  assert.deepEqual(legacyRejected.error?.data, {
    schemaVersion: 1,
    code: "INVALID_CURSOR",
    scope: "stream",
    retryable: false,
  });

  const scopeChanged = await s1.call("events/collect", {
    ...baseParams,
    intakeArguments: { allowedUpdates: ["message"] },
    cursor: resumed.cursor,
  });
  assert.equal(scopeChanged.error?.code, -32602);
  assert.deepEqual(scopeChanged.error?.data, {
    schemaVersion: 1,
    code: "INVALID_CURSOR",
    scope: "stream",
    retryable: false,
  });

  // Retention expired (>= 24h): omits offset, emits non-replayable gap, clears cursor to null on empty page,
  // and accepts a brand-new update_id sequence when updates arrive.
  const expiredEmpty = (await setup(withGetMe(async (_url, init) => {
    assert.equal(JSON.parse(String(init?.body)).offset, undefined);
    return envelope([]);
  }), env, NOW + 24 * 60 * 60 * 1000).call("events/collect", {
    ...baseParams,
    cursor: resumed.cursor,
  })).result as any;
  assert.deepEqual(expiredEmpty.events, []);
  assert.equal(expiredEmpty.cursor, null);
  assert.deepEqual(expiredEmpty.gap, {
    kind: "upstream_retention_exceeded",
    replayable: false,
    reason: "checkpoint_older_than_24h_retention",
    sinceCursor: resumed.cursor,
    observedAt: new Date(NOW + 24 * 60 * 60 * 1000).toISOString(),
  });

  const expiredWithNewSeq = (await setup(withGetMe(async (_url, init) => {
    assert.equal(JSON.parse(String(init?.body)).offset, undefined);
    return envelope([message(1, 42, "private", "new sequence")]);
  }), env, NOW + 7 * 24 * 60 * 60 * 1000).call("events/collect", {
    ...baseParams,
    cursor: resumed.cursor,
  })).result as any;
  assert.equal(expiredWithNewSeq.events[0].sourceEventId, "telegram:123456:1");
  assert.equal(expiredWithNewSeq.gap.kind, "upstream_retention_exceeded");
  assert.equal(expiredWithNewSeq.gap.replayable, false);
  assert.equal(typeof expiredWithNewSeq.cursor, "string");
  assert.notEqual(expiredWithNewSeq.cursor, resumed.cursor);
});

test("events/collect classifies 401, 403, 409, 429, 503, and transport failures without leaking secrets", async () => {
  const secretBase = "http://localhost:3415/secret-path/";
  const secretEnv = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_BASE: secretBase };
  const cases: Array<{ label: string; transport: typeof fetch; expectedData: Record<string, unknown> }> = [
    {
      label: "409 conflict",
      transport: withGetMe(async () => new Response(TOKEN, { status: 409 })),
      expectedData: { schemaVersion: 1, code: "GET_UPDATES_CONFLICT", scope: "host", retryable: true, retryAfterMs: 2000 },
    },
    {
      label: "401 auth",
      transport: withGetMe(async () => new Response(TOKEN, { status: 401 })),
      expectedData: { schemaVersion: 1, code: "AUTHENTICATION_FAILED", scope: "host", retryable: false },
    },
    {
      label: "403 permission",
      transport: withGetMe(async () => new Response(TOKEN, { status: 403 })),
      expectedData: { schemaVersion: 1, code: "PERMISSION_DENIED", scope: "host", retryable: false },
    },
    {
      label: "429 rate limited",
      transport: withGetMe(async () => new Response(TOKEN, { status: 429, headers: { "retry-after": "7" } })),
      expectedData: { schemaVersion: 1, code: "RATE_LIMITED", scope: "host", retryable: true, retryAfterMs: 7000 },
    },
    {
      label: "503 unavailable",
      transport: withGetMe(async () => new Response(TOKEN, { status: 503 })),
      expectedData: { schemaVersion: 1, code: "UPSTREAM_UNAVAILABLE", scope: "host", retryable: true },
    },
    {
      label: "transport error",
      transport: withGetMe(async () => { throw new Error(`${secretBase}${TOKEN}`); }),
      expectedData: { schemaVersion: 1, code: "UPSTREAM_UNAVAILABLE", scope: "host", retryable: true },
    },
  ];
  for (const { label, transport, expectedData } of cases) {
    const res = await setup(transport, secretEnv).call("events/collect", {
      schemaVersion: 1,
      streamId: STREAM_ID,
      intakeArguments: { allowedUpdates: [] },
      cursor: null,
    });
    assert.equal(res.error?.code, -32000, label);
    assert.deepEqual(res.error?.data, expectedData, label);
    assert.ok(!JSON.stringify(res).includes(TOKEN), label);
    assert.ok(!JSON.stringify(res).includes(secretBase), label);
  }
});

test("legacy events/poll rejects per-chat filters and legacy v1 cursors while preserving smoke compatibility", async () => {
  const api: typeof fetch = async () => envelope([]);
  const server = setup(api);
  const perChat = await server.call("events/poll", { name: EVENT_NAME, arguments: { chatId: "-8" } });
  assert.equal(perChat.error?.code, -32602);
  const legacyCursor = Buffer.from(JSON.stringify([1, "legacy", 10, NOW])).toString("base64url");
  assert.equal((await server.call("events/poll", { name: EVENT_NAME, cursor: legacyCursor })).error?.code, -32602);
  const validScope = computeStreamCursorScope("localhost:3415/bot-api", "123456", []);
  const v2Cursor = encodeStreamCursor(validScope, 10, NOW);
  const ok = (await server.call("events/poll", { name: EVENT_NAME, cursor: v2Cursor })).result as any;
  assert.equal(ok.cursor, v2Cursor);
});

test("replays an uncommitted page across restart and acknowledges only a resumed cursor", async () => {
  let queue = [
    message(31, -8, "supergroup", "a message"),
    message(32, -8, "supergroup", "😀 @Bot_Name", {
      entities: [{ type: "mention", offset: 3, length: 9 }], message_thread_id: 7,
    }),
    message(33, 99, "private", "private message"),
  ];
  const requests: Record<string, unknown>[] = [];
  const api: typeof fetch = async (url, init) => {
    assert.equal(url, `http://localhost:3415/bot-api/bot${TOKEN}/getUpdates`);
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    if (body.offset !== undefined) queue = queue.filter((update) => update.update_id >= body.offset);
    return envelope(queue.slice(0, body.limit));
  };
  const poll = { name: EVENT_NAME, arguments: { botUsername: "@bot_name", pollIntervalSecs: 5 }, maxEvents: 2 };
  const first = (await setup(api).call("events/poll", poll)).result as any;
  assert.deepEqual(requests[0], { limit: 2, timeout: 0, allowed_updates: [] });
  assert.deepEqual(first.events.map((event: any) => event.eventId), ["telegram:123456:31", "telegram:123456:32"]);
  assert.deepEqual(first.events.map((event: any) => event._meta["io.holon.inbox"].wakeClass), ["windowed", "immediate"]);
  assert.equal(first.events[1]._meta["io.holon.inbox"].groupKey, "chat:-8");
  assert.equal(first.events[1].data.messageThreadId, 7);
  assert.equal(first.events[1].data.messageId, 320);
  assert.equal(first.hasMore, true);
  assert.equal(first.truncated, false);
  assert.deepEqual((await setup(api).call("events/poll", poll)).result, first);
  assert.equal(queue.length, 3);
  const resumed = (await setup(api).call("events/poll", { ...poll, cursor: first.cursor })).result as any;
  assert.equal(requests[2].offset, 33);
  assert.equal(resumed.events[0]._meta["io.holon.inbox"].wakeClass, "immediate");
  assert.equal(resumed.nextPollMs, 5000);
  assert.equal(resumed.hasMore, false);
  const drained = (await setup(api).call("events/poll", { ...poll, cursor: resumed.cursor })).result as any;
  assert.equal(requests[3].offset, 34);
  assert.deepEqual(drained.events, []);
  assert.equal(drained.cursor, resumed.cursor);
});

test("an absent checkpoint is omitted and an empty-string cursor round trips", async () => {
  const api: typeof fetch = async () => envelope([]);
  const result = (await setup(api).call("events/poll", { name: EVENT_NAME, maxEvents: 2 })).result as any;
  // uxc's PollEventsResult treats an absent or null cursor as None, so a fresh poll must not
  // invent "": echoing "" would replace a host's stored checkpoint with none on the next page.
  assert.equal(Object.hasOwn(result, "cursor"), false, "a fresh poll must omit the cursor");
  assert.deepEqual(result.events, []);
  // Round trip: the host replays "" as "no checkpoint" and must get "" back, not -32602.
  const roundTrip = (await setup(api).call("events/poll", { name: EVENT_NAME, cursor: "" })).result as any;
  assert.equal(roundTrip.cursor, "");
  assert.deepEqual(roundTrip.events, []);
});

test("an empty page after a non-empty page keeps the real checkpoint", async () => {
  const api: typeof fetch = async () => envelope([]);
  const pages = [
    [{ update_id: 5, message: message(5, 1, "private", "hello").message }],
    [],
  ];
  let index = 0;
  const sequenced: typeof fetch = async () => envelope(pages[index++] ?? []);
  const poll = { name: EVENT_NAME, maxEvents: 2 };
  const first = (await setup(sequenced).call("events/poll", poll)).result as any;
  assert.equal(first.events.length, 1);
  assert.equal(typeof first.cursor, "string");
  // The host only persists checkpoints from non-empty pages, so the empty follower must not
  // hand back "" and tempt a caller into clearing its offset.
  const follower = (await setup(sequenced).call("events/poll", { ...poll, cursor: first.cursor })).result as any;
  assert.equal(follower.events.length, 0);
  assert.equal(follower.cursor, first.cursor);
});

test("events/poll rejects scope changes across allowedUpdates and bot changes", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const api: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    return envelope(body.offset
      ? [{ update_id: 11, callback_query: { message: message(11, -8, "group", "callback").message } }]
      : [message(8, -8, "group", "first"), message(9, -9, "group", "second")]);
  };
  const args = { allowedUpdates: ["callback_query", "edited_message"] };
  const poll = { name: EVENT_NAME, arguments: args, maxEvents: 2 };
  const server = setup(api);
  const first = (await server.call("events/poll", poll)).result as any;
  assert.deepEqual(requests[0].allowed_updates, args.allowedUpdates);
  assert.equal(first.hasMore, true);
  const second = (await server.call("events/poll", { ...poll, cursor: first.cursor })).result as any;
  assert.equal(requests[1].offset, 10);
  assert.equal(second.events[0].data.updateType, "callback_query");
  assert.equal(second.events[0].data.chatId, "-8");
  assert.equal((await server.call("events/poll", { ...poll, arguments: { allowedUpdates: ["message"] }, cursor: second.cursor })).error?.code, -32602);
  assert.equal((await setup(api, { ...env, TELEGRAM_BOT_TOKEN: "987:other-test-token" })
    .call("events/poll", { ...poll, cursor: second.cursor })).error?.code, -32602);
  assert.equal(requests.length, 2);
});

test("caps the processed prefix, rejects malformed cursors, and needs no request for zero budget", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const api: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    return envelope(body.offset ? [message(7, 42, "private", "tail")] : [
      message(5, 42, "private", "first"), message(6, 42, "private", "second"), message(7, 42, "private", "tail"),
    ]);
  };
  const server = setup(api);
  const poll = { name: EVENT_NAME, maxEvents: 2 };
  const first = (await server.call("events/poll", poll)).result as any;
  assert.equal(first.events.length, 2);
  const noBudget = (await server.call("events/poll", { ...poll, cursor: first.cursor, maxEvents: 0 })).result as any;
  assert.equal(noBudget.cursor, first.cursor);
  assert.equal((await server.call("events/poll", { ...poll, cursor: "bad" })).error?.code, -32602);
  assert.equal(requests.length, 1);
  await server.call("events/poll", { ...poll, cursor: first.cursor });
  assert.equal(requests[1].offset, 7);
});

test("reports a gap when polling with an expired cursor and accepts a new Telegram ID sequence", async () => {
  const first = (await setup(async () => envelope([message(300, 42, "private", "old")]))
    .call("events/poll", { name: EVENT_NAME })).result as any;
  const poll = { name: EVENT_NAME, cursor: first.cursor };
  const afterRetention = setup(async (_url, init) => {
    assert.equal(JSON.parse(String(init?.body)).offset, undefined);
    return envelope([]);
  }, env, NOW + 86400_000);
  const noBudget = (await setup(async () => assert.fail("unexpected request"), env, NOW + 86400_000)
    .call("events/poll", { ...poll, maxEvents: 0 })).result as any;
  assert.equal(noBudget.cursor, first.cursor);
  assert.equal(noBudget.truncated, false);
  const empty = (await afterRetention.call("events/poll", poll)).result as any;
  assert.deepEqual(empty.events, []);
  assert.equal(empty.cursor, undefined);
  assert.equal(empty.truncated, true);
  const resumed = (await setup(async (_url, init) => {
    assert.equal(JSON.parse(String(init?.body)).offset, undefined);
    return envelope([message(1, 42, "private", "new")]);
  }, env, NOW + 7 * 86400_000).call("events/poll", poll)).result as any;
  assert.equal(resumed.events[0].eventId, "telegram:123456:1");
  assert.equal(resumed.truncated, true);
  assert.notEqual(resumed.cursor, first.cursor);
});

test("maps the same bot and exact reply target over real stdio and HTTP", async (t) => {
  const exec = promisify(execFile);
  const requests: Array<{ url: string | undefined; body: Record<string, unknown> }> = [];
  const api = createHttpServer(async (req, res) => {
    const data: Buffer[] = [];
    for await (const chunk of req) data.push(chunk);
    requests.push({ url: req.url, body: JSON.parse(Buffer.concat(data).toString()) });
    const result = req.url?.endsWith("getUpdates")
      ? [message(19, -20, "supergroup", "in topic", { message_thread_id: 9 })]
      : { message_id: 191, chat: { id: -20 }, message_thread_id: 9 };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result }));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  t.after(() => api.close());
  const address = api.address();
  assert.ok(address && typeof address !== "string");
  const cliEnv = { ...process.env, TS_NODE_PROJECT: "tsconfig.json", TELEGRAM_BOT_TOKEN: TOKEN,
    TELEGRAM_API_BASE: `http://127.0.0.1:${address.port}` };
  async function send(method: string, params = {}) {
    const result = exec(process.execPath, ["--require", "ts-node/register", "src/server.ts"], { env: cliEnv });
    result.child.stdin!.end(`${JSON.stringify(rpc(method, params))}\n`);
    const { stdout, stderr } = await result;
    assert.equal(stderr, "");
    return JSON.parse(stdout).result;
  }
  const incoming = (await send("events/poll", { name: EVENT_NAME })).events[0].data;
  const result = await send("tools/call", { name: "send_message", arguments: {
    chatId: incoming.chatId, text: "<b>hello</b>", replyToMessageId: incoming.messageId,
    messageThreadId: incoming.messageThreadId, parseMode: "HTML", disableNotification: false,
  } });
  assert.equal(requests[0].url, `/bot${TOKEN}/getUpdates`);
  assert.deepEqual(requests[1], { url: `/bot${TOKEN}/sendMessage`, body: {
    chat_id: "-20", text: "<b>hello</b>", reply_parameters: { message_id: 190, allow_sending_without_reply: false },
    message_thread_id: 9, parse_mode: "HTML", disable_notification: false,
  } });
  assert.deepEqual(result.structuredContent, { chatId: -20, messageId: 191, messageThreadId: 9 });
});

test("never echoes upstream response bodies, network exceptions, or unexpected tool arguments", async () => {
  const rawUrl = `https://api.telegram.org/bot${TOKEN}/sendMessage`;
  for (const transport of [
    async () => new Response(rawUrl, { status: 401 }),
    async () => new Response(rawUrl),
    async () => Response.json({ ok: false, description: rawUrl }),
    async () => { throw new Error(rawUrl); },
  ]) {
    const server = setup(transport);
    const tool = await server.call("tools/call", { name: "send_message", arguments: { chatId: 1, text: "ok" } });
    assert.equal((tool.result as any).isError, true);
    const poll = await server.call("events/poll", { name: EVENT_NAME });
    assert.equal(poll.error?.code, -32000);
    assert.ok(!JSON.stringify({ tool, poll }).includes(TOKEN));
  }
  const server = setup(async () => assert.fail("unexpected request"), {});
  const result = await server.call("tools/call", { name: "send_message", arguments: { chatId: 1, text: "ok", botToken: TOKEN } });
  assert.equal((result.result as any).isError, true);
  assert.ok(!JSON.stringify(result).includes(TOKEN));
});
test("serializes overlapping polls instead of failing the replacement collector", async () => {
  let call = 0;
  let markEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  const draining = new Promise<void>((resolve) => { release = resolve; });
  const transport: typeof fetch = async () => {
    call++;
    if (call === 1) {
      markEntered();
      await draining;
    }
    return envelope([]);
  };
  const poll = { name: EVENT_NAME };
  const first = setup(transport).call("events/poll", poll);
  await entered;
  // The host stopped waiting for poll 1 and created a new server to poll the same bot.
  const second = setup(transport).call("events/poll", poll);
  let otherCalls = 0;
  const other = setup(async () => { otherCalls++; return envelope([]); },
    { ...env, TELEGRAM_BOT_TOKEN: "987654:another-test-bot" }).call("events/poll", poll);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const callsWhileDraining = [call, otherCalls];
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(callsWhileDraining, [1, 1], "only a poll for a different bot may overlap");
  assert.equal(a.error, undefined);
  assert.equal(b.error, undefined, "a replacement collector must not be failed with -32000");
  assert.equal((await other).error, undefined);
  assert.equal(call, 2, "both polls reached the bot, in arrival order");
});

test("retries a transient getUpdates conflict with the original checkpoint and deadline", async () => {
  const request = { name: EVENT_NAME, arguments: { allowedUpdates: ["message"] }, maxEvents: 2 };
  const first = (await setup(async () => envelope([message(20, 42, "private", "old")]))
    .call("events/poll", request)).result as RecordValue;
  const attempts: Array<{ body: unknown; signal: AbortSignal | null | undefined }> = [];
  const response = await setup(async (_url, init) => {
    attempts.push({ body: JSON.parse(String(init?.body)), signal: init?.signal });
    if (attempts.length === 1) return new Response(`upstream detail ${TOKEN}`, { status: 409 });
    return envelope([message(21, 42, "private", "new")]);
  }).call("events/poll", { ...request, cursor: first.cursor });
  assert.equal(response.error, undefined);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0].body, { offset: 21, limit: 2, timeout: 0, allowed_updates: ["message"] });
  assert.deepEqual(attempts[1].body, attempts[0].body);
  assert.ok(attempts[0].signal);
  assert.equal(attempts[1].signal, attempts[0].signal);
  const result = response.result as { events: Array<{ eventId: string }>; cursor: string };
  assert.deepEqual(result.events.map((event) => event.eventId), ["telegram:123456:21"]);
  assert.notEqual(result.cursor, first.cursor);
});

test("bounds persistent conflicts, redacts the error and releases the bot queue", async () => {
  let attempts = 0;
  const poll = { name: EVENT_NAME };
  const first = setup(async () => {
    attempts++;
    return new Response(TOKEN, { status: 409 });
  }).call("events/poll", poll);
  let attemptsAtNextPoll = 0;
  const second = setup(async () => {
    attemptsAtNextPoll = attempts;
    return envelope([]);
  }).call("events/poll", poll);
  const [failure, success] = await Promise.all([first, second]);
  assert.equal(attempts, 3);
  assert.equal(attemptsAtNextPoll, 3, "the replacement must wait through conflict retries");
  assert.deepEqual(failure.error, {
    code: -32000,
    message: "Telegram getUpdates failed (HTTP 409).",
    data: { schemaVersion: 1, code: "GET_UPDATES_CONFLICT", scope: "host", retryable: true, retryAfterMs: 2000 },
  });
  assert.equal(success.error, undefined);
});

test("an abort during conflict backoff does not mark the poll as exhausted", async (t) => {
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => controller.signal);
  let requests = 0;
  const response = await setup(async () => {
    requests++;
    setImmediate(() => controller.abort(new Error(TOKEN)));
    return new Response(TOKEN, { status: 409 });
  }).call("events/poll", { name: EVENT_NAME });
  assert.equal(requests, 1);
  assert.deepEqual(response.error, { code: -32000, message: "Telegram getUpdates failed (HTTP 409)." });
});

test("timeout and unexpected exception text never determine the poll error code", async () => {
  const text = `Telegram getUpdates failed (HTTP 409). ${TOKEN}`;
  const timeout = await setup(async () => {
    throw new DOMException(text, "TimeoutError");
  }).call("events/poll", { name: EVENT_NAME });
  assert.deepEqual(timeout.error, { code: -32000, message: "Telegram getUpdates transport failed." });
  const unexpected = await createServer(() => { throw new Error(text); })(rpc("events/poll", { name: EVENT_NAME }));
  assert.deepEqual(unexpected?.error, { code: -32603, message: "Internal Telegram plugin error." });
});

test("does not retry unrelated poll failures or sendMessage conflicts", async () => {
  const methods: string[] = [];
  const server = setup(async (url) => {
    const method = String(url).split("/").at(-1)!;
    methods.push(method);
    return new Response(TOKEN, { status: method === "getUpdates" ? 401 : 409 });
  });
  const poll = await server.call("events/poll", { name: EVENT_NAME });
  const send = await server.call("tools/call", { name: "send_message", arguments: { chatId: 42, text: "ok" } });
  assert.deepEqual(methods, ["getUpdates", "sendMessage"]);
  assert.deepEqual(poll.error, { code: -32000, message: "Telegram getUpdates failed (HTTP 401)." });
  assert.deepEqual(send.result, { isError: true, content: [{ type: "text", text: "Telegram sendMessage failed (HTTP 409)." }] });
});

test("a poll abandoned by its client never wedges later polls over real stdio", async (t) => {
  // Production repro: the host drops a poll RPC whose getUpdates is still pending upstream, then
  // its replacement collector polls again. The interlock used to answer the newcomer with -32000
  // until the abandoned poll drained, which the host records as a degraded binding.
  let requests = 0;
  let answered = 0;
  const hung = createHttpServer((req, res) => {
    requests++;
    if (requests === 2) {
      // Simulate Telegram still holding the old request after the local client timed out.
      res.writeHead(409).end();
    } else if (requests > 2) {
      answered++;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: [] }));
    }
    // Request 1 never answers: the abandoned poll hangs until its 10s transport timeout.
  });
  hung.listen(0, "127.0.0.1");
  await once(hung, "listening");
  t.after(() => { hung.closeAllConnections(); hung.close(); });
  const address = hung.address();
  assert.ok(address && typeof address !== "string");
  const cliEnv = { ...process.env, TS_NODE_PROJECT: "tsconfig.json", TELEGRAM_BOT_TOKEN: TOKEN,
    TELEGRAM_API_BASE: `http://127.0.0.1:${address.port}` };
  const child = spawn(process.execPath, ["--require", "ts-node/register", "src/server.ts"], { env: cliEnv });
  t.after(() => child.kill());
  let stderrText = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderrText += chunk; });
  type Line = { id: unknown; result?: RecordValue; error?: { code?: number } };
  const lines: Line[] = [];
  createInterface({ input: child.stdout }).on("line", (line: string) => {
    if (line.trim()) lines.push(record(JSON.parse(line)) as Line);
  });
  const read = async (id: number, timeoutMs = 20_000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = lines.findIndex((line) => line.id === id);
      if (index >= 0) return lines.splice(index, 1)[0];
      assert.ok(Date.now() < deadline, `timed out waiting for the response to poll ${id}`);
      assert.equal(child.exitCode, null, "server exited before answering the poll");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const send = (body: unknown) => child.stdin.write(`${JSON.stringify(body)}\n`);
  send({ jsonrpc: "2.0", id: 1, method: "events/poll", params: { name: EVENT_NAME } });
  for (let waited = 0; requests === 0 && waited < 10_000; waited += 50) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(requests, 1, "the abandoned poll must still be awaiting the bot");
  // The replacement collector polls while the abandoned poll 1 is still draining upstream.
  send({ jsonrpc: "2.0", id: 2, method: "events/poll", params: { name: EVENT_NAME } });
  const second = await read(2);
  assert.equal(second.error, undefined, "a replacement collector must not be failed with -32000");
  assert.equal((second.result as any)?.resultType, "complete");
  assert.equal(requests, 3, "the replacement recovered after its first upstream attempt conflicted");
  assert.equal(answered, 1);
  send({ jsonrpc: "2.0", id: 3, method: "events/poll", params: { name: EVENT_NAME } });
  const third = await read(3);
  assert.equal(third.error, undefined);
  assert.equal((third.result as any)?.resultType, "complete", "the drained slot keeps serving polls");
  assert.equal(requests, 4);
  assert.ok(!JSON.stringify(lines).includes(TOKEN));
  assert.equal(stderrText, "");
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
  const server = createServer(() => new TelegramBotApi(overrides, transport), () => NOW, undefined,
    () => new AttachmentStore(overrides));
  return async (method: string, params = {}) => {
    const response = await server(rpc(method, params));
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
  }
  assert.equal(forms.length, 1);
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
