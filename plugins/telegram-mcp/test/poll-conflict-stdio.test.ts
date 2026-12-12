import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import conflictFixture from "./fixtures/get-updates-conflict.json";

test("built Telegram MCP classifies only exhausted getUpdates HTTP conflicts over stdio", { timeout: 20_000 }, async (t) => {
  const token = "123456:fake-stdio-test-token";
  const upstreamOnly = "private mock upstream description";
  const envelope = (id: number) => JSON.stringify({
    ok: true,
    result: [{ update_id: id, message: { date: Math.floor(Date.now() / 1000), message_id: id, chat: { id: 42, type: "private" }, text: "test" } }],
  });
  const conflict = { status: 409 };
  const responses: Array<{ status: number; body?: string }> = [
    conflict, { status: 200, body: envelope(20) },
    conflict, conflict, conflict, { status: 200, body: envelope(21) },
    conflict, { status: 401 },
    { status: 200, body: JSON.stringify({ ok: false, error_code: 409, description: upstreamOnly }) },
    { status: 200 },
    conflict, // sendMessage
  ];
  const requests: Array<{ url: string | undefined; body: string }> = [];
  const api = createServer((req, res) => {
    req.setEncoding("utf8");
    let body = "";
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      const response = responses[requests.length] ?? { status: 500 };
      requests.push({ url: req.url, body });
      res.writeHead(response.status, { "content-type": "application/json" });
      res.end(response.body ?? `${upstreamOnly} ${token} ${req.url}`);
    });
  });
  t.after(() => { api.close(); api.closeAllConnections(); });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const address = api.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}/upstream`;
  const child = spawn(process.execPath, [join(__dirname, "../dist/src/server.js")], {
    env: { ...process.env, TELEGRAM_API_BASE: base, TELEGRAM_BOT_TOKEN: token },
  });
  const stdout = createInterface({ input: child.stdout, crlfDelay: Infinity });
  t.after(() => { stdout.close(); child.kill(); });
  const lines = stdout[Symbol.asyncIterator]();
  const rpc = async (id: number, method: string, params: Record<string, unknown>) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const line = await lines.next();
    assert.ok(!line.done, `server exited before answering request ${id}`);
    for (const secret of [token, base, "/upstream", upstreamOnly]) {
      assert.ok(!line.value.includes(secret), "response must not include upstream request or body data");
    }
    const reply = JSON.parse(line.value);
    assert.equal(reply.jsonrpc, "2.0");
    assert.equal(reply.id, id);
    return reply;
  };
  const poll = (id: number, cursor?: string) => rpc(id, "events/poll", {
    name: "telegram.bot.updates", cursor, maxEvents: 2, arguments: { allowedUpdates: ["message"] },
  });

  const first = await poll(1);
  assert.equal(first.error, undefined);
  assert.deepEqual(first.result.events.map((event: { eventId: string }) => event.eventId), ["telegram:123456:20"]);
  const cursor = first.result.cursor;
  assert.equal(typeof cursor, "string");
  assert.equal(requests.length, 2);

  assert.deepEqual(await poll(2, cursor), conflictFixture);
  assert.equal(requests.length, 5);
  const recovered = await poll(3, cursor);
  assert.equal(recovered.error, undefined);
  assert.deepEqual(recovered.result.events.map((event: { eventId: string }) => event.eventId), ["telegram:123456:21"]);
  assert.equal(typeof recovered.result.cursor, "string");
  assert.notEqual(recovered.result.cursor, cursor);
  assert.equal(requests.length, 6);

  for (const [id, message, count] of [
    [4, "Telegram getUpdates failed (HTTP 401).", 8], // a 409 followed by a different status
    [5, "Telegram getUpdates was rejected.", 9], // HTTP 200 with error_code=409
    [6, "Telegram getUpdates returned invalid JSON.", 10],
  ] as const) {
    const reply = await poll(id, recovered.result.cursor);
    assert.equal(reply.result, undefined);
    assert.deepEqual(reply.error, { code: -32000, message });
    assert.equal(requests.length, count);
  }
  const sent = await rpc(7, "tools/call", { name: "send_message", arguments: { chatId: 42, text: "test" } });
  assert.equal(sent.error, undefined);
  assert.deepEqual(sent.result, { isError: true, content: [{ type: "text", text: "Telegram sendMessage failed (HTTP 409)." }] });
  assert.equal(requests.length, responses.length);
  assert.deepEqual(requests.map(({ url }) => url?.split("/").at(-1)), [
    ...Array(10).fill("getUpdates"), "sendMessage",
  ]);
  for (const [index, request] of requests.slice(0, 10).entries()) {
    const offset = index < 2 ? {} : { offset: index < 6 ? 21 : 22 };
    assert.deepEqual(JSON.parse(request.body), { ...offset, limit: 2, timeout: 0, allowed_updates: ["message"] });
  }
});
