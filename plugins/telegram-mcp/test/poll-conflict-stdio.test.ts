import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import conflictFixture from "./fixtures/get-updates-conflict.json";

test("built Telegram MCP classifies exclusive events/collect conflicts and auth errors over stdio", { timeout: 20_000 }, async (t) => {
  const token = "123456:fake-stdio-test-token";
  const upstreamOnly = "private mock upstream description";
  const envelope = (id: number) => JSON.stringify({
    ok: true,
    result: [{ update_id: id, message: { date: Math.floor(Date.now() / 1000), message_id: id, chat: { id: 42, type: "private" }, text: "test" } }],
  });
  const getMeBody = JSON.stringify({ ok: true, result: { id: 123456, is_bot: true, username: "demo_bot" } });
  const getUpdatesResponses: Array<{ status: number; body?: string }> = [
    { status: 200, body: envelope(20) },
    { status: 409 },
    { status: 200, body: envelope(21) },
    { status: 401 },
    { status: 200, body: JSON.stringify({ ok: false, error_code: 409, description: upstreamOnly }) },
    { status: 200 },
  ];
  const requests: Array<{ method: string; url: string | undefined; body: string }> = [];
  let getUpdatesIdx = 0;
  const api = createServer((req, res) => {
    req.setEncoding("utf8");
    let body = "";
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      const method = req.url?.split("/").at(-1) ?? "";
      requests.push({ method, url: req.url, body });
      if (method === "getMe") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(getMeBody);
        return;
      }
      if (method === "sendMessage") {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(`${upstreamOnly} ${token} ${req.url}`);
        return;
      }
      const response = getUpdatesResponses[getUpdatesIdx++] ?? { status: 500 };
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
  const collect = (id: number, cursor: string | null) => rpc(id, "events/collect", {
    schemaVersion: 1,
    streamId: "updates",
    intakeArguments: { allowedUpdates: ["message"] },
    cursor,
    maxEvents: 2,
  });

  const first = await collect(1, null);
  assert.equal(first.error, undefined);
  assert.deepEqual(first.result.events.map((event: { sourceEventId: string }) => event.sourceEventId), ["telegram:123456:20"]);
  const cursor = first.result.cursor;
  assert.equal(typeof cursor, "string");
  assert.deepEqual(requests.map((r) => r.method), ["getMe", "getUpdates"]);

  // Immediate structured 409 conflict on events/collect so the host owns connection-level backoff.
  assert.deepEqual(await collect(2, cursor), conflictFixture);
  assert.equal(getUpdatesIdx, 2);

  // Next collect with the same committed cursor recovers cleanly.
  const recovered = await collect(3, cursor);
  assert.equal(recovered.error, undefined);
  assert.deepEqual(recovered.result.events.map((event: { sourceEventId: string }) => event.sourceEventId), ["telegram:123456:21"]);
  assert.equal(typeof recovered.result.cursor, "string");
  assert.notEqual(recovered.result.cursor, cursor);
  assert.equal(getUpdatesIdx, 3);

  // HTTP 401 -> structured AUTHENTICATION_FAILED.
  const unauth = await collect(4, recovered.result.cursor);
  assert.deepEqual(unauth.error, {
    code: -32000,
    message: "Telegram getUpdates failed (HTTP 401).",
    data: { schemaVersion: 1, code: "AUTHENTICATION_FAILED", scope: "host", retryable: false },
  });

  // HTTP 200 ok:false (even with error_code 409) and invalid JSON MUST NOT be classified as GET_UPDATES_CONFLICT.
  for (const [id, message] of [
    [5, "Telegram getUpdates was rejected."],
    [6, "Telegram getUpdates returned invalid JSON."],
  ] as const) {
    const reply = await collect(id, recovered.result.cursor);
    assert.equal(reply.result, undefined);
    assert.deepEqual(reply.error, { code: -32000, message });
  }

  const sent = await rpc(7, "tools/call", { name: "send_message", arguments: { chatId: 42, text: "test" } });
  assert.equal(sent.error, undefined);
  assert.deepEqual(sent.result, { isError: true, content: [{ type: "text", text: "Telegram sendMessage failed (HTTP 409)." }] });

  const updateReqs = requests.filter((r) => r.method === "getUpdates");
  assert.equal(updateReqs.length, getUpdatesResponses.length);
  for (const [index, request] of updateReqs.entries()) {
    const offset = index === 0 ? {} : { offset: index < 3 ? 21 : 22 };
    assert.deepEqual(JSON.parse(request.body), { ...offset, limit: 2, timeout: 0, allowed_updates: ["message"] });
  }
});
