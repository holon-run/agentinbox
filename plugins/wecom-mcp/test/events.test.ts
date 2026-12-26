import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { Bot } from "../src/bot";
import { Streams } from "../src/events";
import type { Data } from "../src/owner";
import { createServer } from "../src/server";

const params = { name: "wecom.aibot.messages", cursor: null };
const message = { headers: { req_id: "r" }, body: { msgid: "m", msgtype: "text", from: { userid: "user" },
  text: { content: "hello" }, response_url: "sensitive", aibotid: "sensitive", image: { aeskey: "sensitive" } } };

test("live push filters, deduplication, heartbeat, cancellation and restart gap", () => {
  const frames: Data[] = [];
  const stream = new Streams(f => frames.push(f));
  stream.add(1, params);
  stream.add("1", { ...params, arguments: { chatIds: ["other"] } });
  stream.activate();
  assert.equal(frames.length, 2);
  assert.partialDeepStrictEqual(frames[0], { params: { truncated: false } });
  stream.receive(message);
  stream.receive(message);
  assert.equal(frames.length, 3);
  assert.partialDeepStrictEqual(frames[2], { params: { eventId: "m", data: { chatid: "dm:user", content: "hello", reply: { reqId: "r" } } } });
  assert.doesNotMatch(JSON.stringify(frames), /sensitive/);
  const cursor = (frames[2].params as Data).cursor;
  stream.cancel(1);
  stream.tick(Date.now() + 60000);
  assert.equal(frames.length, 4);
  assert.equal(frames[3].method, "notifications/events/heartbeat");
  const restarted = new Streams(f => frames.push(f));
  restarted.add(2, { ...params, cursor });
  restarted.activate();
  assert.partialDeepStrictEqual(frames[4], { params: { truncated: true } });
  restarted.receive(message);
  assert.partialDeepStrictEqual(frames[5], { params: { eventId: "m" } });
});

test("invalid filters or cursors cannot widen the subscription", () => {
  const stream = new Streams(() => assert.fail());
  for (const bad of [{ cursor: "bad" }, { arguments: [] }, { arguments: { chatIds: [] } },
    { arguments: { chatIds: ["a", "a"] } }, { heartbeatMs: 1 }, { maxAgeMs: -1 }]) {
    assert.throws(() => stream.add(1, { ...params, ...bad }));
  }
  assert.equal(stream.size, 0);
});

class MockClient extends EventEmitter {
  writes = 0;
  connect() { this.emit("authenticated"); return this; }
  disconnect() {}
  async replyStream() { this.writes++; return { errcode: 0, headers: { req_id: "r" } }; }
  async sendMessage(): Promise<never> {
    if (++this.writes === 2) throw { errcode: 403, errmsg: "sensitive" };
    throw new Error("sensitive");
  }
}

test("one owner: tool sessions forward writes, report rejection vs unknown, never retry", async t => {
  const env = { WECOM_BOT_ID: `mock-${process.pid}`, WECOM_BOT_SECRET: "fixture-only" };
  const frames: Data[] = [];
  const client = new MockClient();
  const owner = new Bot(env, f => frames.push(f), () => client);
  const tools = new Bot(env, () => assert.fail(), () => assert.fail());
  t.after(() => owner.close());
  await owner.subscribe(1, params);
  await owner.subscribe(2, params);
  assert.equal(frames.length, 2);
  assert.equal((await tools.tool("get_status", {})).streams, 2);
  assert.equal((await tools.tool("reply_stream", { reqId: "r", content: "hello", finish: true })).ok, true);
  const args = { chatid: "c", content: "hi" };
  assert.deepEqual(await tools.tool("send_text", args), { ok: false, outcome: "rejected", code: 403 });
  const unknown = await tools.tool("send_markdown", args);
  assert.equal(unknown.outcome, "unknown");
  assert.doesNotMatch(JSON.stringify(unknown), /sensitive/);
  assert.equal((await tools.tool("send_text", { ...args, extra: true })).outcome, "not_sent");
  const foreign = new Bot({ ...env, WECOM_BOT_SECRET: "other" }, () => assert.fail());
  assert.equal((await foreign.tool("send_text", args)).ok, false);
  assert.equal(client.writes, 3);
  client.emit("disconnected", "sensitive");
  assert.equal(frames.length, 4);
  assert.partialDeepStrictEqual(frames[2], { id: 1, error: { data: { code: "UPSTREAM_UNAVAILABLE", retryable: true } } });
  assert.doesNotMatch(JSON.stringify(frames), /sensitive/);
});

test("unconfigured stdio handlers are offline and fail closed", async () => {
  const frames: Data[] = [];
  const server = createServer({}, f => frames.push(f));
  for (const method of ["tools/list", "events/stream", "tools/call"]) {
    await server.handle({ jsonrpc: "2.0", id: 1, method, params });
  }
  assert.equal(((frames[0].result as Data).tools as unknown[]).length, 5);
  assert.partialDeepStrictEqual(frames[1], { error: { data: { code: "AUTHENTICATION_FAILED" } } });
  assert.partialDeepStrictEqual(frames[2], { error: { code: -32602 } });
  await server.close();
});
