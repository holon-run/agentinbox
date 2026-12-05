import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { promisify } from "node:util";
import test from "node:test";
import { TelegramBotApi } from "../src/bot_api";
import { EVENT_NAME } from "../src/events";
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

test("discovers the SEP events extension, tool, and legacy handshake without credentials", async () => {
  const server = setup(async () => assert.fail("unexpected request"), {});
  const capabilities = { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } };
  assert.deepEqual((await server.call("server/discover")).result, {
    resultType: "complete", supportedVersions: ["2026-07-28"],
    capabilities, serverInfo: { name: "agentinbox-telegram-mcp", version: "0.1.0" },
  });
  assert.deepEqual((await server.call("initialize", { protocolVersion: "2025-11-25" })).result, {
    protocolVersion: "2025-11-25", capabilities,
    serverInfo: { name: "agentinbox-telegram-mcp", version: "0.1.0" },
  });
  assert.match(JSON.stringify(await server.call("events/list")), /telegram\.bot\.updates.*pending queue/);
  assert.match(JSON.stringify(await server.call("tools/list")), /send_message/);
  assert.equal((await server.call("events/poll", { name: "bad" })).error?.code, -32023);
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

test("filters entries locally but advances through filtered pages and rejects scope changes", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const api: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    return envelope(body.offset
      ? [{ update_id: 11, callback_query: { message: message(11, -8, "group", "callback").message } }]
      : [{ ...message(8, -8, "group", "wrong type") }, { ...message(9, -9, "group", "wrong chat") }]);
  };
  const args = { allowedUpdates: ["callback_query", "edited_message"], chatId: "-8" };
  const poll = { name: EVENT_NAME, arguments: args, maxEvents: 2 };
  const server = setup(api);
  const first = (await server.call("events/poll", poll)).result as any;
  assert.deepEqual(requests[0].allowed_updates, args.allowedUpdates);
  assert.deepEqual(first.events, []);
  assert.equal(first.hasMore, true);
  const second = (await server.call("events/poll", { ...poll, cursor: first.cursor })).result as any;
  assert.equal(requests[1].offset, 10);
  assert.equal(second.events[0].data.updateType, "callback_query");
  assert.equal(second.events[0].data.chatId, "-8");
  assert.equal((await server.call("events/poll", { ...poll, arguments: { ...args, chatId: "-9" }, cursor: second.cursor })).error?.code, -32602);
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
  assert.equal(empty.cursor, first.cursor);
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
