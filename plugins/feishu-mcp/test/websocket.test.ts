import assert from "node:assert/strict";
import { once, type EventEmitter } from "node:events";
import nodeHttp, { Agent, createServer as createHttpServer, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { SUBSCRIPTION_ID_META_KEY } from "../src/events";
import { FeishuClient, MESSAGE_EVENT } from "../src/feishu";
import { createServer } from "../src/server";

type Peer = { send(data: Buffer): void; terminate(): void; readyState?: number };
// Resolve ws from the SDK that depends on it, not from npm's hoisted layout.
const sdkRequire = createRequire(require.resolve("@larksuiteoapi/node-sdk"));
const { WebSocketServer } = sdkRequire("ws") as {
  WebSocketServer: new (options: { server: Server; path: string }) => EventEmitter & {
    clients: Set<Peer>;
    close(): void;
  };
};

function varint(value: number): Buffer {
  const bytes: number[] = [];
  while (value >= 128) {
    bytes.push((value & 127) | 128);
    value >>>= 7;
  }
  return Buffer.from([...bytes, value]);
}

function delimited(field: number, value: string | Buffer): Buffer {
  const bytes = Buffer.from(value);
  return Buffer.concat([varint((field << 3) | 2), varint(bytes.length), bytes]);
}

function messageFrame(id: string, chatId = "oc_fixture", mentionOpenIds: string[] = []): Buffer {
  // SDK 1.77's internal pbbp2.Frame: SeqID, LogID, service, method (1 = data),
  // repeated Header (field 5) and a UTF-8 JSON payload (field 8). One fragment.
  const headers = { type: "event", message_id: `frame_${id}`, trace_id: `trace_${id}`, sum: "1", seq: "0" };
  return Buffer.concat([
    Buffer.from([8, 1, 16, 1, 24, 1, 32, 1]),
    ...Object.entries(headers).map(([key, value]) =>
      delimited(5, Buffer.concat([delimited(1, key), delimited(2, value)]))),
    delimited(8, JSON.stringify({
      schema: "2.0",
      header: { event_type: MESSAGE_EVENT, event_id: `evt_${id}` },
      event: {
        message: {
          message_id: `om_${id}`,
          chat_id: chatId,
          chat_type: "group",
          message_type: "text",
          content: `{"text":"hello ${id} from loopback"}`,
          mentions: mentionOpenIds.map((open_id) => ({ id: { open_id } })),
        },
      },
    })),
  ]);
}

test("official SDK: multi-connection competition splits events while Push shares one WS, invalidates epoch on disconnect, and closes on last exit",
  { timeout: 15_000 }, async (t) => {
    const appId = "cli_0123456789abcdef";
    const appSecret = "loopback-fixture-secret";
    const token = "loopback-fixture-token";
    const chatId = "oc_fixture";
    const botOpenId = "ou_loopback_bot";
    const replyPath = "/open-apis/im/v1/messages/om_first/reply";
    const requests: { method?: string; url?: string; auth?: string; body: unknown }[] = [];
    let port: number;
    let discoveries = 0;
    const json = (res: ServerResponse, value: object, status = 200) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    const discover = (res: ServerResponse) => json(res, {
      code: 0,
      data: {
        URL: `ws://127.0.0.1:${port}/fixture?device_id=1&service_id=1`,
        ClientConfig: { PingInterval: 60, ReconnectCount: 2, ReconnectInterval: 0, ReconnectNonce: 0 },
      },
    });
    const http = createHttpServer((req, res) => {
      let raw = "";
      req.setEncoding("utf8").on("data", (chunk: string) => { raw += chunk; });
      req.on("end", () => {
        let body: unknown;
        try {
          body = raw ? JSON.parse(raw) : undefined;
        } catch {
          return json(res, { code: 1, msg: "Malformed fixture request" }, 400);
        }
        requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
        if (req.method === "GET" && req.url?.startsWith("/open-apis/im/v1/chats?")) {
          return json(res, { code: 0, data: { items: [{ chat_id: chatId, name: "Fixture" }], has_more: false } });
        }
        if (req.method === "GET" && req.url === "/open-apis/bot/v3/info") {
          return json(res, { code: 0, bot: { open_id: botOpenId } });
        }
        if (req.method === "POST") {
          switch (req.url) {
            case "/callback/ws/endpoint":
              discoveries++;
              return discover(res);
            case "/open-apis/auth/v3/tenant_access_token/internal":
              return json(res, { code: 0, tenant_access_token: token, expire: 7200 });
            case replyPath:
              return json(res, { code: 0, data: { message_id: "om_reply", chat_id: chatId } });
          }
        }
        return json(res, { code: 1, msg: "Unexpected fixture route" }, 404);
      });
    });
    const ws = new WebSocketServer({ server: http, path: "/fixture" });
    const env = () => ({
      FEISHU_APP_ID: appId,
      FEISHU_APP_SECRET: appSecret,
      FEISHU_API_BASE: `http://127.0.0.1:${port}`,
    });

    // Keep both axios environment proxies and a Node startup proxy off loopback.
    const proxyBypass = { no_proxy: process.env.no_proxy, NO_PROXY: process.env.NO_PROXY };
    const originalAgent = nodeHttp.globalAgent;
    const directAgent = new Agent();
    process.env.no_proxy = process.env.NO_PROXY = "127.0.0.1";
    nodeHttp.globalAgent = directAgent;
    const cleanupServers: Array<() => void> = [];
    t.after(async () => {
      for (const fn of cleanupServers) fn();
      for (const peer of ws.clients) peer.terminate();
      ws.close();
      const closed = new Promise<void>((resolve) => http.close(() => resolve()));
      http.closeAllConnections();
      directAgent.destroy();
      nodeHttp.globalAgent = originalAgent;
      for (const [name, value] of Object.entries(proxyBypass)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await closed;
    });
    http.listen(0, "127.0.0.1");
    await once(http, "listening", { signal: t.signal });
    const address = http.address();
    assert.ok(address && typeof address !== "string");
    port = address.port;

    const accept = () => once(ws, "connection", { signal: t.signal }) as Promise<[Peer]>;

    // Part 1: Demonstrate why two competing WS receivers for one app split live events.
    const competingA = new FeishuClient(env());
    const competingB = new FeishuClient(env());
    cleanupServers.push(() => competingA.close(), () => competingB.close());
    const seenA: string[] = [];
    const seenB: string[] = [];
    let readyA = false;
    let readyB = false;
    const connA = accept();
    competingA.start(
      (ev) => seenA.push(String((ev as { event_id?: string }).event_id)),
      (status) => { if (status === "connected") readyA = true; },
    );
    const [peerA] = await connA;
    const connB = accept();
    competingB.start(
      (ev) => seenB.push(String((ev as { event_id?: string }).event_id)),
      (status) => { if (status === "connected") readyB = true; },
    );
    const [peerB] = await connB;
    for (let attempt = 0; attempt < 200 && (!readyA || !readyB); attempt++) {
      await sleep(10, undefined, { signal: t.signal });
    }
    assert.ok(readyA && readyB, "both competing SDK clients should reach connected state");
    const competingPeers = [peerA, peerB];
    for (let i = 0; i < 4; i++) {
      competingPeers[i % competingPeers.length].send(messageFrame(`split_${i}`));
    }
    for (let attempt = 0; attempt < 100 && seenA.length + seenB.length < 4; attempt++) {
      await sleep(10, undefined, { signal: t.signal });
    }
    assert.equal(seenA.length, 2, "competing connection A misses half the events");
    assert.equal(seenB.length, 2, "competing connection B misses half the events");
    competingA.close();
    competingB.close();
    peerA.terminate();
    peerB.terminate();
    for (let attempt = 0; attempt < 100 && ws.clients.size > 0; attempt++) {
      await sleep(10, undefined, { signal: t.signal });
    }

    // Part 2: Push path — discovery & tools open 0 WS connections; concurrent streams
    // share 1 WS connection, route to both subscriptions, invalidate epoch on disconnect
    // without silent reconnect masking the gap, and cleanly reopen on a fresh stream.
    const discoveriesBeforePush = discoveries;
    const frames: Array<Record<string, unknown>> = [];
    const server = createServer(() => new FeishuClient(env()), undefined, {}, {
      onStreamFrame: (frame) => frames.push(frame),
    });
    cleanupServers.push(() => server.close());

    async function rpc<T>(method: string, params: object, id = 1): Promise<T> {
      const response = await server.handle({ jsonrpc: "2.0", id, method, params });
      assert.ok(response && "result" in response, JSON.stringify(response));
      return response.result as T;
    }

    const discovery = await rpc<{ structuredContent: { chats: { chatId: string }[] } }>("tools/call", {
      name: "search_chats", arguments: { query: "Fixture" },
    });
    const selected = discovery.structuredContent.chats[0].chatId;
    assert.equal(selected, chatId);
    assert.equal(discoveries, discoveriesBeforePush, "tools/call must not open WS connections");

    const conn1 = accept();
    const [openChat, openMention] = await Promise.all([
      server.handle({ jsonrpc: "2.0", id: 10, method: "events/stream", params: { name: "feishu.chat.messages", arguments: { chatId: selected } } }),
      server.handle({ jsonrpc: "2.0", id: 11, method: "events/stream", params: { name: "feishu.mentions", arguments: {} } }),
    ]);
    assert.equal(openChat, null);
    assert.equal(openMention, null);
    const [firstPeer] = await conn1;
    assert.equal(discoveries, discoveriesBeforePush + 1, "exactly one WS receiver opened for both streams");
    assert.equal(ws.clients.size, 1);

    for (let attempt = 0; attempt < 200 && frames.length < 2; attempt++) {
      await sleep(10, undefined, { signal: t.signal });
    }
    assert.equal(frames.length, 2);
    assert.deepEqual(frames.map((f) => f.method), ["notifications/events/active", "notifications/events/active"]);
    const firstChatCursor = (frames[0].params as { cursor: string }).cursor;
    frames.length = 0;

    firstPeer.send(messageFrame("first", chatId, [botOpenId]));
    for (let attempt = 0; attempt < 200 && frames.length < 2; attempt++) {
      await sleep(10, undefined, { signal: t.signal });
    }
    assert.equal(frames.length, 2);
    const subIds = frames.map((f) => ((f.params as Record<string, unknown>)._meta as Record<string, unknown>)[SUBSCRIPTION_ID_META_KEY]);
    assert.deepEqual(subIds.sort(), [10, 11]);
    for (const f of frames) {
      assert.equal(f.method, "notifications/events/event");
      const p = f.params as { eventId: string; data: { chatId: string; messageId: string } };
      assert.equal(p.eventId, "feishu:event:evt_first");
      assert.equal(p.data.chatId, chatId);
      assert.equal(p.data.messageId, "om_first");
    }

    // Outbound reply via tools/call must not open a second WS connection.
    const reply = await rpc<{ isError?: boolean; structuredContent?: unknown }>("tools/call", {
      name: "send_text", arguments: { replyToMessageId: "om_first", text: "Reply to event" },
    }, 20);
    assert.equal(reply.isError, undefined);
    assert.deepEqual(reply.structuredContent, { messageId: "om_reply", chatId });
    assert.equal(ws.clients.size, 1);

    // Terminate socket -> epoch invalidated immediately, both streams get CURSOR_EXPIRED/stream,
    // and SDK does NOT silently reconnect behind our back.
    frames.length = 0;
    firstPeer.terminate();
    for (let attempt = 0; attempt < 200 && frames.length < 2; attempt++) {
      await sleep(10, undefined, { signal: t.signal });
    }
    assert.equal(frames.length, 2);
    assert.deepEqual(frames.map((f) => f.id).sort(), [10, 11]);
    for (const f of frames) {
      assert.deepEqual((f.error as { data: unknown }).data, {
        schemaVersion: 1,
        code: "CURSOR_EXPIRED",
        scope: "stream",
        retryable: false,
      });
    }
    await sleep(120, undefined, { signal: t.signal });
    assert.equal(discoveries, discoveriesBeforePush + 1, "disconnect must not auto-reconnect and mask gap");
    assert.equal(ws.clients.size, 0);

    // Reusing old cursor is rejected with CURSOR_EXPIRED/stream without opening WS.
    const staleRetry = await server.handle({
      jsonrpc: "2.0", id: 30, method: "events/stream",
      params: { name: "feishu.chat.messages", arguments: { chatId: selected }, cursor: firstChatCursor },
    });
    assert.ok(staleRetry && "error" in staleRetry);
    assert.deepEqual(staleRetry.error.data, {
      schemaVersion: 1,
      code: "CURSOR_EXPIRED",
      scope: "stream",
      retryable: false,
    });
    assert.equal(discoveries, discoveriesBeforePush + 1);

    // Opening a fresh stream (cursor: null) starts a new epoch on a fresh WebSocket.
    frames.length = 0;
    const conn2 = accept();
    const reopened = await server.handle({
      jsonrpc: "2.0", id: 31, method: "events/stream",
      params: { name: "feishu.chat.messages", arguments: { chatId: selected }, cursor: null },
    });
    assert.equal(reopened, null);
    const [secondPeer] = await conn2;
    assert.equal(discoveries, discoveriesBeforePush + 2);
    for (let attempt = 0; attempt < 200 && frames.length < 1; attempt++) {
      await sleep(10, undefined, { signal: t.signal });
    }
    assert.equal(frames[0].method, "notifications/events/active");

    frames.length = 0;
    secondPeer.send(messageFrame("second", chatId));
    for (let attempt = 0; attempt < 200 && frames.length < 1; attempt++) {
      await sleep(10, undefined, { signal: t.signal });
    }
    assert.equal((frames[0].params as { data: { messageId: string } }).data.messageId, "om_second");

    // Cancelling the last stream closes the WS cleanly and drops late frames.
    frames.length = 0;
    await server.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 31 } });
    for (let attempt = 0; attempt < 100 && ws.clients.size > 0; attempt++) {
      await sleep(10, undefined, { signal: t.signal });
    }
    assert.equal(ws.clients.size, 0);
    secondPeer.send(messageFrame("after_cancel", chatId));
    await sleep(30, undefined, { signal: t.signal });
    assert.equal(frames.length, 0);
    assert.ok(requests.some(({ url }) => url === "/open-apis/bot/v3/info"));
  });
