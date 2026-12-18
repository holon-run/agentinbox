import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { EVENT_NAME } from "../src/events";
import conflictFixture from "./fixtures/get-updates-conflict.json";

test("built Telegram MCP classifies Push 409 conflicts, 401 auth errors, and redacts secrets over stdio", { timeout: 20_000 }, async (t) => {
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
    { status: 200, body: JSON.stringify({ ok: false, error_code: 409, description: upstreamOnly }) },
    { status: 200, body: envelope(21) },
    { status: 401 },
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
    env: {
      ...process.env,
      TELEGRAM_API_BASE: base,
      TELEGRAM_BOT_TOKEN: token,
      TELEGRAM_ALLOWED_UPDATES: '["message"]',
      TELEGRAM_BACKOFF_INITIAL_MS: "10",
      TELEGRAM_BACKOFF_MAX_MS: "20",
      TELEGRAM_LONG_POLL_TIMEOUT_SECS: "5",
    },
  });
  const stdout = createInterface({ input: child.stdout, crlfDelay: Infinity });
  t.after(() => { stdout.close(); child.kill(); });
  const lines = stdout[Symbol.asyncIterator]();

  const nextFrame = async () => {
    const line = await lines.next();
    assert.ok(!line.done, "server exited unexpectedly");
    for (const secret of [token, base, "/upstream", upstreamOnly]) {
      assert.ok(!line.value.includes(secret), "frame must not include upstream request or body data");
    }
    return JSON.parse(line.value) as Record<string, any>;
  };

  // Stream id=2 receives active, update 20, then HTTP 409 terminal error matching fixture.
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "events/stream", params: { name: EVENT_NAME, arguments: {} } })}\n`);
  const active1 = await nextFrame();
  assert.equal(active1.method, "notifications/events/active");
  const evt20 = await nextFrame();
  assert.equal(evt20.method, "notifications/events/event");
  assert.equal(evt20.params.eventId, "telegram:123456:20");
  const conflict = await nextFrame();
  assert.deepEqual(conflict, conflictFixture);
  assert.equal(getUpdatesIdx, 2);

  // Reopen stream id=3: HTTP 200 ok:false (error_code 409) backs off instead of 409 conflict,
  // recovers update 21, then HTTP 401 terminates with AUTHENTICATION_FAILED.
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "events/stream", params: { name: EVENT_NAME, arguments: {} } })}\n`);
  const active2 = await nextFrame();
  assert.equal(active2.method, "notifications/events/active");
  const evt21 = await nextFrame();
  assert.equal(evt21.method, "notifications/events/event");
  assert.equal(evt21.params.eventId, "telegram:123456:21");
  const unauth = await nextFrame();
  assert.deepEqual(unauth, {
    jsonrpc: "2.0",
    id: 3,
    error: {
      code: -32000,
      message: "Telegram getUpdates failed (HTTP 401).",
      data: { schemaVersion: 1, code: "AUTHENTICATION_FAILED", scope: "host", retryable: false },
    },
  });

  // send_message tool error never leaks token or upstream body.
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "send_message", arguments: { chatId: 42, text: "test" } } })}\n`);
  const sent = await nextFrame();
  assert.equal(sent.id, 7);
  assert.deepEqual(sent.result, { isError: true, content: [{ type: "text", text: "Telegram sendMessage failed (HTTP 409)." }] });

  // Never called deleteWebhook; every getUpdates carried installation allowed_updates.
  assert.equal(requests.some((r) => r.method === "deleteWebhook"), false);
  const updateReqs = requests.filter((r) => r.method === "getUpdates");
  assert.equal(updateReqs.length, getUpdatesResponses.length);
  assert.deepEqual(updateReqs.map((r) => JSON.parse(r.body).offset), [undefined, 21, undefined, undefined, 22]);
  for (const r of updateReqs) {
    assert.deepEqual(JSON.parse(r.body).allowed_updates, ["message"]);
  }
});
