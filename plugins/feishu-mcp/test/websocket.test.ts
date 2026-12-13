import assert from "node:assert/strict";
import { once, type EventEmitter } from "node:events";
import nodeHttp, { Agent, createServer as createHttpServer, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import type { FeishuEvents } from "../src/events";
import { FeishuClient, MESSAGE_EVENT } from "../src/feishu";
import { createServer } from "../src/server";

type Peer = { send(data: Buffer): void; terminate(): void };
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

function messageFrame(id: string): Buffer {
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
          message_id: `om_${id}`, chat_id: "oc_fixture", chat_type: "group",
          message_type: "text", content: '{"text":"hello from loopback"}',
        },
      },
    })),
  ]);
}

test("official SDK receives Feishu WS events, replies to the received ID, and signals a reconnect gap",
  { timeout: 10_000 }, async (t) => {
    const appId = "cli_0123456789abcdef";
    const appSecret = "loopback-fixture-secret";
    const token = "loopback-fixture-token";
    const chatId = "oc_fixture";
    const replyPath = "/open-apis/im/v1/messages/om_first/reply";
    const requests: { method?: string; url?: string; auth?: string; body: unknown }[] = [];
    let port: number;
    let discoveries = 0;
    let reconnectResponse: ServerResponse | undefined;
    const json = (res: ServerResponse, value: object, status = 200) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    const discover = (res: ServerResponse) => json(res, {
      code: 0,
      data: {
        URL: `ws://127.0.0.1:${port}/fixture?device_id=1&service_id=1`,
        ClientConfig: { PingInterval: 60, ReconnectCount: 2, ReconnectInterval: 1, ReconnectNonce: 0 },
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
        if (req.method === "POST") {
          switch (req.url) {
            case "/callback/ws/endpoint":
              // Keep the second discovery pending until the MCP client observes reconnecting.
              if (++discoveries === 2) { reconnectResponse = res; return; }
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
    const server = createServer(() => new FeishuClient({
      FEISHU_APP_ID: appId, FEISHU_APP_SECRET: appSecret, FEISHU_API_BASE: `http://127.0.0.1:${port}`,
    }));
    // Keep both axios environment proxies and a Node startup proxy off loopback.
    const proxyBypass = { no_proxy: process.env.no_proxy, NO_PROXY: process.env.NO_PROXY };
    const originalAgent = nodeHttp.globalAgent;
    const directAgent = new Agent();
    process.env.no_proxy = process.env.NO_PROXY = "127.0.0.1";
    nodeHttp.globalAgent = directAgent;
    t.after(async () => {
      server.close();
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

    async function rpc<T>(method: string, params: object): Promise<T> {
      const response = await server.handle({ jsonrpc: "2.0", id: 1, method, params });
      assert.ok(response && "result" in response, JSON.stringify(response));
      return response.result as T;
    }
    type Poll = Awaited<ReturnType<FeishuEvents["poll"]>>;
    const discovery = await rpc<{ structuredContent: { chats: { chatId: string }[] } }>("tools/call", {
      name: "search_chats", arguments: { query: "Fixture" },
    });
    const selected = discovery.structuredContent.chats[0].chatId;
    assert.equal(selected, chatId);
    const poll = (cursor: string | null) => rpc<Poll>("events/poll", {
      name: "feishu.chat.messages", arguments: { chatId: selected }, cursor,
    });
    const meta = (result: Poll) => result._meta["io.holon.feishu"];
    async function until(cursor: string, description: string, condition: (result: Poll) => boolean) {
      for (let attempt = 0; attempt < 200; attempt++) {
        const result = await poll(cursor);
        if (condition(result)) return result;
        await sleep(10, undefined, { signal: t.signal });
      }
      assert.fail(`Timed out waiting for ${description}`);
    }

    const accept = () => once(ws, "connection", { signal: t.signal }) as Promise<[Peer]>;
    const [[firstPeer], baseline] = await Promise.all([accept(), poll(null)]);
    assert.deepEqual(baseline.events, []);
    await until(baseline.cursor, "SDK ready", (result) => meta(result).liveStatus === "connected");
    firstPeer.send(messageFrame("first"));
    const received = await until(baseline.cursor, "first message", (result) => result.events.length > 0);
    assert.deepEqual(
      received.events.map(({ eventId, name, data }) => [eventId, name, data.eventType, data.chatId, data.messageId]),
      [["feishu:event:evt_first", "feishu.chat.messages", MESSAGE_EVENT, chatId, "om_first"]],
    );
    assert.ok(Number.isFinite(Date.parse(received.events[0].timestamp)));
    assert.equal(received.events[0].data.message.content, '{"text":"hello from loopback"}');
    assert.equal(received.truncated, false);

    const text = "Reply to the received event";
    const reply = await rpc<{ isError?: boolean; structuredContent?: unknown }>("tools/call", {
      name: "send_text", arguments: { replyToMessageId: received.events[0].data.messageId, text },
    });
    assert.equal(reply.isError, undefined);
    assert.deepEqual(reply.structuredContent, { messageId: "om_reply", chatId });
    assert.deepEqual(requests.find(({ url }) => url === replyPath), {
      method: "POST", url: replyPath, auth: `Bearer ${token}`,
      body: { msg_type: "text", content: JSON.stringify({ text }) },
    });

    firstPeer.terminate();
    const offline = await until(received.cursor, "reconnect discovery", () => reconnectResponse !== undefined);
    assert.deepEqual(meta(offline), {
      liveStatus: "reconnecting", warnings: ["live_reconnecting", "possible_disconnect_gap"],
    });
    assert.equal(offline.truncated, true);
    assert.ok(reconnectResponse);
    const reconnected = accept();
    discover(reconnectResponse);
    const [secondPeer] = await reconnected;
    await until(received.cursor, "SDK reconnected", (result) => meta(result).liveStatus === "connected");
    secondPeer.send(messageFrame("second"));
    const resumed = await until(received.cursor, "message on the new socket", (result) => result.events.length > 0);
    assert.deepEqual(resumed.events.map(({ data }) => data.messageId), ["om_second"]);
    assert.deepEqual(meta(resumed), { liveStatus: "connected", warnings: ["possible_disconnect_gap"] });
    assert.deepEqual(requests.filter(({ url }) => url === "/callback/ws/endpoint").map(({ body }) => body),
      [{ AppID: appId, AppSecret: appSecret }, { AppID: appId, AppSecret: appSecret }]);
  });
