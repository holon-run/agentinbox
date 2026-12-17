import assert from "node:assert/strict";
import { once, type EventEmitter } from "node:events";
import nodeHttp, { Agent, createServer as createHttpServer, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import type { CollectEventsResult } from "../src/events";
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

test("official SDK: multi-connection competition splits events while exclusive v1 uses one WS receiver and reports reconnect gaps",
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
    let holdDiscoveryAt: number | undefined;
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
        if (req.method === "GET" && req.url === "/open-apis/bot/v3/info") {
          return json(res, { code: 0, bot: { open_id: botOpenId } });
        }
        if (req.method === "POST") {
          switch (req.url) {
            case "/callback/ws/endpoint":
              if (++discoveries === holdDiscoveryAt) { reconnectResponse = res; return; }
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
      FEISHU_POLL_INTERVAL_MS: "20",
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
    // Feishu pushes each event to at most one competing connection (round-robin).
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

    // Part 2: Exclusive Contract v1 path — resolve + tools open 0 WS connections,
    // collect opens exactly 1 WS connection for both descriptors, and reports reconnect gap.
    const discoveriesBeforeExclusive = discoveries;
    holdDiscoveryAt = discoveriesBeforeExclusive + 2;

    const server = createServer(() => new FeishuClient(env()));
    cleanupServers.push(() => server.close());

    async function rpc<T>(method: string, params: object): Promise<T> {
      const response = await server.handle({ jsonrpc: "2.0", id: 1, method, params });
      assert.ok(response && "result" in response, JSON.stringify(response));
      return response.result as T;
    }

    const discovery = await rpc<{ structuredContent: { chats: { chatId: string }[] } }>("tools/call", {
      name: "search_chats", arguments: { query: "Fixture" },
    });
    const selected = discovery.structuredContent.chats[0].chatId;
    assert.equal(selected, chatId);

    const resolvedChat = await rpc<{ stream: { streamId: string }; verifiedUpstream: { principalId: string } }>(
      "events/resolve",
      { schemaVersion: 1, name: "feishu.chat.messages", arguments: { chatId: selected } },
    );
    const resolvedMention = await rpc<{ stream: { streamId: string }; route: unknown }>(
      "events/resolve",
      { schemaVersion: 1, name: "feishu.mentions", arguments: {} },
    );
    assert.equal(resolvedChat.stream.streamId, "live_events");
    assert.equal(resolvedMention.stream.streamId, "live_events");
    assert.equal(resolvedChat.verifiedUpstream.principalId, appId);
    assert.equal(discoveries, discoveriesBeforeExclusive, "resolve and tools/call must not open WS connections");

    const collect = (cursor: string | null) => rpc<CollectEventsResult>("events/collect", {
      schemaVersion: 1, streamId: "live_events", intakeArguments: {}, cursor,
    });
    async function until(cursor: string, description: string, condition: (result: CollectEventsResult) => boolean) {
      for (let attempt = 0; attempt < 200; attempt++) {
        const result = await collect(cursor);
        if (condition(result)) return result;
        await sleep(10, undefined, { signal: t.signal });
      }
      assert.fail(`Timed out waiting for ${description}`);
    }

    const [[firstPeer], baseline] = await Promise.all([accept(), collect(null)]);
    assert.deepEqual(baseline.events, []);
    assert.equal(baseline.gap, null);
    assert.equal(discoveries, discoveriesBeforeExclusive + 1, "exactly one WS receiver opened");
    assert.equal(ws.clients.size, 1);
    for (let attempt = 0; attempt < 200 && server.diagnostics()?.liveStatus !== "connected"; attempt++) {
      await sleep(10, undefined, { signal: t.signal });
    }
    assert.equal(server.diagnostics()?.liveStatus, "connected");

    firstPeer.send(messageFrame("first", chatId, [botOpenId]));
    const received = await until(baseline.cursor!, "first message", (result) => result.events.length > 0);
    assert.deepEqual(
      received.events.map(({ sourceEventId, eventType, eligibleDescriptors, payload }) => [
        sourceEventId, eventType, eligibleDescriptors, payload.chatId, payload.messageId,
      ]),
      [["feishu:event:evt_first", MESSAGE_EVENT, ["feishu.chat.messages", "feishu.mentions"], chatId, "om_first"]],
    );
    assert.deepEqual(received.events[0].routingKeys.mention_open_id, [botOpenId]);
    assert.deepEqual(received.events[0].descriptorHints, { "feishu.mentions": { wakeClass: "immediate" } });
    assert.equal(received.gap, null);

    // Outbound reply via tools/call must not open a second WS connection.
    const text = "Reply to the received event";
    const reply = await rpc<{ isError?: boolean; structuredContent?: unknown }>("tools/call", {
      name: "send_text", arguments: { replyToMessageId: received.events[0].payload.messageId, text },
    });
    assert.equal(reply.isError, undefined);
    assert.deepEqual(reply.structuredContent, { messageId: "om_reply", chatId });
    assert.equal(ws.clients.size, 1);

    // Terminate socket -> live_disconnect gap surfaced -> reconnect resumes on new socket.
    firstPeer.terminate();
    const offline = await until(received.cursor!, "reconnect discovery", () => reconnectResponse !== undefined);
    assert.equal(offline.gap?.kind, "live_disconnect");
    assert.equal(offline.gap?.replayable, false);
    assert.equal(offline.gap?.sinceCursor, received.cursor);
    assert.ok(reconnectResponse);

    const reconnected = accept();
    discover(reconnectResponse);
    const [secondPeer] = await reconnected;
    for (let attempt = 0; attempt < 200 && server.diagnostics()?.liveStatus !== "connected"; attempt++) {
      await sleep(10, undefined, { signal: t.signal });
    }
    assert.equal(server.diagnostics()?.liveStatus, "connected");

    secondPeer.send(messageFrame("second", chatId));
    const resumed = await until(offline.cursor!, "message on the new socket", (result) => result.events.length > 0);
    assert.deepEqual(resumed.events.map(({ payload }) => payload.messageId), ["om_second"]);
    assert.equal(resumed.gap, null);

    // Closing server prevents late frames from entering buffer.
    server.close();
    secondPeer.send(messageFrame("after_close", chatId));
    await sleep(30, undefined, { signal: t.signal });
    assert.equal(ws.clients.size, 0);
    assert.ok(requests.some(({ url }) => url === "/open-apis/bot/v3/info"));
  });
