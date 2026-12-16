import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { FeishuEvents } from "../src/events";
import { FeishuClient, type ConnectionState, type LiveFeed } from "../src/feishu";
import { createServer } from "../src/server";

class FixtureFeed implements LiveFeed {
  receive!: (event: unknown) => void;
  transition!: (status: ConnectionState) => void;
  starts = 0;
  start(receive: FixtureFeed["receive"], transition: FixtureFeed["transition"]) {
    this.starts++;
    this.receive = receive;
    this.transition = transition;
    transition("connected");
  }
  close() {}
}

function message(id: string, chat = "oc_main", mentioned = false, type = "group") {
  return {
    event_id: `evt_${id}`,
    message: {
      message_id: `om_${id}`, chat_id: chat, chat_type: type, create_time: "1796454000000",
      content: '{"text":"hello"}', mentions: mentioned ? [{ id: { open_id: "ou_bot" } }] : [],
    },
  };
}

test("discovers MCP event and tool descriptors without credentials or network", async () => {
  const { handle } = createServer(() => { throw new Error("not used"); });
  const call = async (method: string, params = {}) => {
    const response = await handle({ jsonrpc: "2.0", id: 1, method, params });
    assert.ok(response && "result" in response);
    return response.result;
  };
  const discover = await call("server/discover");
  assert.deepEqual(discover, {
    resultType: "complete", supportedVersions: ["2026-07-28"],
    capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } },
    _meta: { "io.modelcontextprotocol/serverInfo": { name: "agentinbox-feishu-mcp", version: "0.1.0" } },
  });
  assert.match(JSON.stringify(await call("initialize")), /2025-11-25/);
  assert.match(JSON.stringify(await call("events/list")), /feishu\.mentions.*feishu\.chat\.messages/);
  assert.match(JSON.stringify(await call("tools/list")), /send_text.*send_post.*send_file/);
});

test("one live buffer supports independent chat and bot-mention subscriptions, paging, and retries", async () => {
  const feed = new FixtureFeed();
  let botRequests = 0;
  const events = new FeishuEvents(feed, { botOpenId: async () => { botRequests++; return "ou_bot"; } });
  const chat = { arguments: { chatId: "oc_main" }, maxEvents: 1 };
  const first = await events.poll("feishu.chat.messages", chat);
  feed.receive(message("before"));
  const mention = await events.poll("feishu.mentions", {});
  feed.receive(message("ignored", "oc_other"));
  feed.receive(message("hello", "oc_main", true));
  feed.receive(message("hello", "oc_main", true));
  feed.receive(message("dm", "oc_main", false, "p2p"));
  const one = await events.poll("feishu.chat.messages", { ...chat, cursor: first.cursor });
  const two = await events.poll("feishu.chat.messages", { ...chat, cursor: one.cursor });
  const three = await events.poll("feishu.chat.messages", { ...chat, cursor: two.cursor });
  assert.deepEqual(one.events.map((e) => e.data.messageId), ["om_before"]);
  assert.deepEqual(Object.keys(one.events[0]).sort(), ["_meta", "data", "eventId", "name", "timestamp"]);
  assert.equal(one.events[0].name, "feishu.chat.messages");
  assert.equal(one.events[0].timestamp, new Date(1796454000000).toISOString());
  assert.equal(one.events[0]._meta["io.holon.inbox"].wakeClass, "windowed");
  assert.equal(one.hasMore, true);
  assert.equal(one.truncated, false);
  assert.equal(two.events[0].eventId, "feishu:event:evt_hello");
  assert.deepEqual(await events.poll("feishu.chat.messages", { ...chat, cursor: one.cursor }), two);
  assert.equal(three.events[0]._meta["io.holon.inbox"].wakeClass, "immediate");
  assert.equal(three.hasMore, false);
  const matched = await events.poll("feishu.mentions", { cursor: mention.cursor });
  assert.deepEqual(matched.events.map((e) => e.eventId), [two.events[0].eventId]);
  assert.equal(matched.events[0].name, "feishu.mentions");
  assert.equal(matched.events[0]._meta["io.holon.inbox"].wakeClass, "immediate");
  assert.equal(botRequests, 2);
  assert.equal(feed.starts, 1);
});

test("chat allowlists and explicit allChats share one feed but never share cursors", async () => {
  const feed = new FixtureFeed();
  const events = new FeishuEvents(feed, { botOpenId: async () => "ou_bot" });
  const poll = (args: object, cursor?: string, maxEvents = 10) =>
    events.poll("feishu.chat.messages", { arguments: args, cursor, maxEvents });
  for (const args of [{}, { allChats: false }, { chatIds: [] }, { chatIds: [" "] }, { chatIds: ["a", "a"] },
    { chatIds: [null] }, { chatId: "a", allChats: true }, { chatId: "a", chatIds: ["a"] }]) {
    await assert.rejects(poll(args), /chatId/);
  }
  assert.equal(feed.starts, 0);
  const list = { chatIds: ["a", "b"] };
  const first = await poll(list);
  const all = await poll({ allChats: true });
  feed.receive(message("1", "a"));
  feed.receive(message("2", "c"));
  feed.receive(message("3", "b"));
  const page = await poll({ chatIds: ["b", "a"] }, first.cursor, 1);
  assert.equal(page.hasMore, true);
  assert.equal(page.events[0].data.chatId, "a");
  assert.deepEqual((await poll(list, page.cursor)).events.map(e => e.data.chatId), ["b"]);
  assert.deepEqual((await poll({ allChats: true }, all.cursor)).events.map(e => e.data.chatId), ["a", "c", "b"]);
  for (const args of [{ chatIds: ["a"] }, { chatId: "a" }, { allChats: true }]) {
    await assert.rejects(poll(args, first.cursor), /different event or filter/);
  }
  assert.equal(feed.starts, 1);
});

test("maxAgeMs filters old events, advances the cursor, and uses the receipt time as a fallback", async () => {
  const feed = new FixtureFeed();
  const time = 1796454000000;
  let now = time;
  const events = new FeishuEvents(feed, { botOpenId: async () => "ou_bot" }, 512, () => now);
  const args = { arguments: { chatId: "oc_main" }, maxAgeMs: 100, maxEvents: 1 };
  const poll = (params = {}) => events.poll("feishu.chat.messages", { ...args, ...params });
  const first = await poll();
  const emit = (id: string, create_time?: string) => {
    const raw = message(id);
    feed.receive({ ...raw, message: { ...raw.message, create_time } });
  };
  emit("expired", String(time - 11));
  emit("boundary", String(time - 10));
  emit("expired_after_boundary", String(time - 11));
  emit("missing_time");
  now += 90;
  const page = await poll({ cursor: first.cursor });
  assert.deepEqual(page.events.map((event) => event.data.messageId), ["om_boundary"]);
  assert.equal(page.hasMore, true);
  assert.equal(page.truncated, false);
  const next = await poll({ cursor: page.cursor, maxAgeMs: undefined });
  assert.deepEqual(next.events.map((event) => [event.data.messageId, event.timestamp]), [
    ["om_missing_time", new Date(time).toISOString()],
  ]);
  assert.equal(next.hasMore, false);
  const expired = await poll({ cursor: first.cursor, maxAgeMs: 0 });
  assert.deepEqual(expired.events, []);
  assert.equal(expired.truncated, false);
  assert.deepEqual((await poll({ cursor: expired.cursor, maxAgeMs: undefined })).events, []);
  for (const maxAgeMs of [-1, 0.1, "100", null, Infinity]) {
    await assert.rejects(poll({ maxAgeMs }), /maxAgeMs/);
  }
});

test("poll reports reconnects, expired in-process data, and restart gaps", async () => {
  const feed = new FixtureFeed();
  const api = { botOpenId: async () => "ou_bot" };
  const events = new FeishuEvents(feed, api, 1);
  const args = { arguments: { chatId: "oc_main" } };
  const poll = (value: FeishuEvents, cursor?: string) => value.poll("feishu.chat.messages", { ...args, cursor });
  const first = await poll(events);
  feed.transition("reconnecting");
  const disconnected = await poll(events, first.cursor);
  assert.deepEqual(disconnected._meta["io.holon.feishu"].warnings, ["live_reconnecting", "possible_disconnect_gap"]);
  assert.equal(disconnected.truncated, true);
  assert.equal(disconnected.hasMore, false);
  assert.equal((await poll(events, disconnected.cursor)).truncated, false);
  feed.transition("connected");
  feed.receive(message("removed"));
  feed.receive(message("retained"));
  const resumed = await poll(events, first.cursor);
  assert.deepEqual(resumed._meta["io.holon.feishu"].warnings, ["possible_disconnect_gap", "buffer_overflow"]);
  assert.deepEqual(resumed.events.map((event) => event.data.messageId), ["om_retained"]);
  assert.equal(resumed.truncated, true);
  const overflow = await poll(events, disconnected.cursor);
  assert.deepEqual(overflow._meta["io.holon.feishu"].warnings, ["buffer_overflow"]);
  assert.equal(overflow.truncated, true);
  const restarted = await poll(new FeishuEvents(new FixtureFeed(), api), resumed.cursor);
  assert.deepEqual(restarted._meta["io.holon.feishu"].warnings, ["cursor_reset_process_restart"]);
  assert.deepEqual(restarted.events, []);
  assert.equal(restarted.truncated, true);
  assert.equal(restarted.hasMore, false);
});

test("official SDK obtains an app token, resolves bot identity, and routes create/reply without exposing error bodies", async (t) => {
  const token = "fixture_app_token";
  const secret = "fixture_app_secret";
  const seen: Array<{ url: string; auth?: string; body: Record<string, unknown> }> = [];
  const http = createHttpServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = req.url ?? "";
    const body = raw ? JSON.parse(raw) : {};
    seen.push({ url, auth: req.headers.authorization, body });
    const result = url.includes("/tenant_access_token/internal") ? { code: 0, tenant_access_token: token, expire: 7200 }
      : url.endsWith("/bot/v3/info") ? { code: 0, bot: { open_id: "ou_bot" } }
        : url.endsWith("/om_error/reply") ? { code: 1, msg: `${token} ${secret}` }
          : { code: 0, data: { message_id: "om_sent", chat_id: "oc_main" } };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(result));
  });
  http.listen(0, "127.0.0.1");
  t.after(() => http.close());
  await new Promise<void>((ready) => http.once("listening", ready));
  const client = new FeishuClient({
    FEISHU_APP_ID: "cli_fixture", FEISHU_APP_SECRET: secret,
    FEISHU_API_BASE: `http://127.0.0.1:${(http.address() as AddressInfo).port}/open-apis`,
  });
  assert.equal(await client.botOpenId(), "ou_bot");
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
  assert.equal(seen.filter((entry) => entry.url.includes("/tenant_access_token/internal")).length, 1);
  assert.ok(seen.slice(1).every((entry) => entry.auth === `Bearer ${token}`));
  assert.equal(seen[2].url, "/open-apis/im/v1/messages/om_anchor/reply");
  assert.deepEqual(seen.slice(2, 5).map((entry) => entry.body.msg_type), ["text", "post", "file"]);
  assert.deepEqual(seen[2].body, { msg_type: "text", content: '{"text":"hello"}' });
  await call("send_text", { replyToMessageId: "om_anchor", text: "thread", replyInThread: true, uuid: "reply-1" });
  assert.deepEqual(seen.at(-1)?.body, { msg_type: "text", content: '{"text":"thread"}', reply_in_thread: true, uuid: "reply-1" });
  await call("send_post", { chatId: "oc_main", post: { en_us: { content: [] } }, uuid: "create-1" });
  assert.equal(seen.at(-1)?.body.uuid, "create-1");
  const count = seen.length;
  for (const invalid of [
    { chatId: "oc_main", replyInThread: true }, { replyToMessageId: "om_anchor", replyInThread: "false" },
    { chatId: "oc_main", uuid: " " }, { chatId: "oc_main", fileName: "ignored" },
  ]) {
    assert.match(JSON.stringify(await call("send_file", { ...invalid, fileKey: "file_key" })), /"isError":true/);
  }
  assert.equal(seen.length, count);
});
