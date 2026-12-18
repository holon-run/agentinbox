import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once, type EventEmitter } from "node:events";
import { createServer as createHttpServer, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { INBOX_HINTS_META_KEY, SUBSCRIPTION_ID_META_KEY } from "../src/events";
import { MESSAGE_EVENT } from "../src/feishu";

type Peer = {
  send(data: Buffer): void;
  terminate(): void;
  close(): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
};

const BUILT_SERVER = resolve(__dirname, "..", "dist", "src", "server.js");
const sdkRequire = createRequire(require.resolve("@larksuiteoapi/node-sdk"));
const { WebSocketServer } = sdkRequire("ws") as {
  WebSocketServer: new (options: { noServer: boolean }) => EventEmitter & {
    clients: Set<Peer>;
    handleUpgrade(req: unknown, socket: unknown, head: unknown, cb: (ws: Peer) => void): void;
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

function makeMessageFrame(
  id: string,
  chatId: string,
  mentionOpenIds: string[] = [],
  options: { chatType?: string; extraText?: string; createTime?: string } = {},
): Buffer {
  const headers = { type: "event", message_id: `frame_${id}`, trace_id: `trace_${id}`, sum: "1", seq: "0" };
  const text = options.extraText ? `hello ${id} ${options.extraText}` : `hello ${id}`;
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
          chat_type: options.chatType ?? "group",
          message_type: "text",
          ...(options.createTime === undefined ? {} : { create_time: options.createTime }),
          content: JSON.stringify({ text }),
          mentions: mentionOpenIds.map((open_id) => ({ id: { open_id } })),
        },
      },
    })),
  ]);
}

function assertClosedTerminalError(
  frame: Record<string, unknown>,
  expectedId: string | number,
  expectedCode: string,
  expectedScope: string,
): void {
  assert.equal(frame.jsonrpc, "2.0");
  assert.equal(frame.id, expectedId);
  assert.equal("result" in frame, false, "terminal error must not include result");
  const error = frame.error as { code: number; message: string; data: Record<string, unknown> };
  assert.equal(typeof error.code, "number");
  assert.equal(typeof error.message, "string");
  assert.deepEqual(Object.keys(error.data).sort(), ["code", "retryable", "schemaVersion", "scope"]);
  assert.deepEqual(error.data, {
    schemaVersion: 1,
    code: expectedCode,
    scope: expectedScope,
    retryable: false,
  });
}

interface BotFixture {
  appId: string;
  appSecret: string;
  botOpenId: string;
  token: string;
  wsDiscoveries: number;
  wsConnectionsTotal: number;
  activePeers: Set<Peer>;
  peerWaiters: Array<(peer: Peer) => void>;
}

interface MockFeishuHub {
  baseUrl: string;
  bots: Map<string, BotFixture>;
  waitForPeer(appId: string, expectedTotal?: number): Promise<Peer>;
  waitForActivePeers(appId: string, expectedActive: number, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

async function startMockFeishuHub(botSpecs: Array<{ appId: string; appSecret: string; botOpenId: string }>): Promise<MockFeishuHub> {
  const bots = new Map<string, BotFixture>();
  const tokenToBot = new Map<string, BotFixture>();
  for (const spec of botSpecs) {
    const token = `tok_${spec.appId}`;
    const fixture: BotFixture = {
      ...spec,
      token,
      wsDiscoveries: 0,
      wsConnectionsTotal: 0,
      activePeers: new Set(),
      peerWaiters: [],
    };
    bots.set(spec.appId, fixture);
    tokenToBot.set(token, fixture);
  }

  let port = 0;
  const json = (res: ServerResponse, value: object, status = 200) =>
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));

  const http: Server = createHttpServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8").on("data", (chunk: string) => { raw += chunk; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      const auth = req.headers.authorization?.replace(/^Bearer\s+/, "");
      const botByToken = auth ? tokenToBot.get(auth) : undefined;

      if (req.method === "POST" && req.url === "/open-apis/auth/v3/tenant_access_token/internal") {
        const bot = bots.get(String(body.app_id ?? ""));
        if (!bot || bot.appSecret !== body.app_secret) {
          return json(res, { code: 10003, msg: "invalid app credentials" }, 401);
        }
        return json(res, { code: 0, tenant_access_token: bot.token, expire: 7200 });
      }

      if (req.method === "GET" && req.url === "/open-apis/bot/v3/info") {
        if (!botByToken) return json(res, { code: 99991663, msg: "unauthorized" }, 401);
        return json(res, { code: 0, bot: { open_id: botByToken.botOpenId } });
      }

      if (req.method === "POST" && req.url === "/callback/ws/endpoint") {
        const bot = bots.get(String(body.AppID ?? ""));
        if (!bot || bot.appSecret !== body.AppSecret) {
          return json(res, { code: 10003, msg: "invalid ws credentials" }, 401);
        }
        bot.wsDiscoveries++;
        return json(res, {
          code: 0,
          data: {
            URL: `ws://127.0.0.1:${port}/ws/${bot.appId}?device_id=1&service_id=1`,
            ClientConfig: { PingInterval: 60, ReconnectCount: 2, ReconnectInterval: 0, ReconnectNonce: 0 },
          },
        });
      }

      if (req.method === "GET" && req.url?.startsWith("/open-apis/im/v1/chats?")) {
        if (!botByToken) return json(res, { code: 99991663, msg: "unauthorized" }, 401);
        return json(res, {
          code: 0,
          data: {
            items: [
              { chat_id: "oc_X", name: "Group X" },
              { chat_id: "oc_Y", name: "Group Y" },
            ],
            has_more: false,
          },
        });
      }

      if (req.method === "POST" && req.url?.startsWith("/open-apis/im/v1/messages")) {
        if (!botByToken) return json(res, { code: 99991663, msg: "unauthorized" }, 401);
        return json(res, { code: 0, data: { message_id: "om_reply_ok", chat_id: "oc_X" } });
      }

      return json(res, { code: 1, msg: `unexpected route ${req.method} ${req.url}` }, 404);
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  http.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const match = /^\/ws\/([^/]+)$/.exec(url.pathname);
    const bot = match ? bots.get(match[1]) : undefined;
    if (!bot) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (peer) => {
      bot.wsConnectionsTotal++;
      bot.activePeers.add(peer);
      peer.on("close", () => {
        bot.activePeers.delete(peer);
      });
      const waiter = bot.peerWaiters.shift();
      if (waiter) waiter(peer);
    });
  });

  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const addr = http.address();
  assert.ok(addr && typeof addr !== "string");
  port = addr.port;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    bots,
    async waitForPeer(appId: string, expectedTotal?: number): Promise<Peer> {
      const bot = bots.get(appId);
      assert.ok(bot, `unknown bot ${appId}`);
      if (bot.activePeers.size > 0 && (expectedTotal === undefined || bot.wsConnectionsTotal >= expectedTotal)) {
        return [...bot.activePeers][bot.activePeers.size - 1];
      }
      return new Promise<Peer>((resolvePeer, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for WS peer for ${appId}`)), 5_000);
        bot.peerWaiters.push((peer) => {
          clearTimeout(timer);
          resolvePeer(peer);
        });
      });
    },
    async waitForActivePeers(appId: string, expectedActive: number, timeoutMs = 5_000): Promise<void> {
      const bot = bots.get(appId);
      assert.ok(bot);
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (bot.activePeers.size === expectedActive) return;
        await sleep(15);
      }
      assert.equal(bot.activePeers.size, expectedActive, `active WS peers for ${appId}`);
    },
    async close() {
      for (const bot of bots.values()) {
        for (const peer of bot.activePeers) peer.terminate();
      }
      wss.close();
      const closed = new Promise<void>((res) => http.close(() => res()));
      http.closeAllConnections();
      await closed;
    },
  };
}

interface StdioHarness {
  child: ChildProcessWithoutNullStreams;
  frames: Array<Record<string, unknown>>;
  stderr: string;
  send(message: Record<string, unknown>): void;
  waitFor(predicate: (frame: Record<string, unknown>) => boolean, label: string, timeoutMs?: number): Promise<Record<string, unknown>>;
  waitForCount(predicate: (frame: Record<string, unknown>) => boolean, count: number, label: string, timeoutMs?: number): Promise<Array<Record<string, unknown>>>;
  rpc(id: string | number, method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  pauseStdout(): void;
  resumeStdout(): void;
  endStdinAndWait(timeoutMs?: number): Promise<number | null>;
  kill(): void;
}

function spawnPlugin(env: Record<string, string>): StdioHarness {
  const child = spawn(process.execPath, [BUILT_SERVER], {
    env: {
      PATH: process.env.PATH ?? "",
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const frames: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  let buffer = "";
  let stderr = "";

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newlineIndex: number;
    while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!line) continue;
      frames.push(JSON.parse(line) as Record<string, unknown>);
      for (const notify of waiters.splice(0)) notify();
    }
  });

  const waitForCondition = async <T>(
    check: () => T | undefined,
    label: string,
    timeoutMs = 5_000,
  ): Promise<T> => {
    const immediate = check();
    if (immediate !== undefined) return immediate;
    return new Promise<T>((resolveValue, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for ${label}. Frames=${JSON.stringify(frames.slice(-10))} stderr=${stderr}`));
      }, timeoutMs);
      const onUpdate = () => {
        const found = check();
        if (found !== undefined) {
          clearTimeout(timer);
          resolveValue(found);
        } else {
          waiters.push(onUpdate);
        }
      };
      waiters.push(onUpdate);
    });
  };

  return {
    child,
    frames,
    get stderr() {
      return stderr;
    },
    send(message) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    },
    waitFor(predicate, label, timeoutMs) {
      return waitForCondition(() => frames.find(predicate), label, timeoutMs);
    },
    waitForCount(predicate, count, label, timeoutMs) {
      return waitForCondition(() => {
        const matched = frames.filter(predicate);
        return matched.length >= count ? matched : undefined;
      }, label, timeoutMs);
    },
    async rpc(id, method, params) {
      this.send({ id, method, ...(params === undefined ? {} : { params }) });
      return this.waitFor((f) => f.id === id, `rpc response id=${String(id)} (${method})`);
    },
    pauseStdout() {
      child.stdout.pause();
    },
    resumeStdout() {
      child.stdout.resume();
    },
    async endStdinAndWait(timeoutMs = 5_000) {
      if (child.exitCode !== null) return child.exitCode;
      child.stdin.end();
      const [code] = await Promise.race([
        once(child, "exit") as Promise<[number | null]>,
        sleep(timeoutMs).then(() => { throw new Error(`Child process did not exit within ${timeoutMs}ms`); }),
      ]);
      return code;
    },
    kill() {
      if (child.exitCode === null) child.kill("SIGKILL");
    },
  };
}

function subIdOf(frame: Record<string, unknown>): unknown {
  return ((frame.params as Record<string, unknown> | undefined)?._meta as Record<string, unknown> | undefined)?.[SUBSCRIPTION_ID_META_KEY];
}

test("built stdio: discovery, 10 concurrent streams on 1 WS, interleaved tools RPCs, and legacy method rejection", { timeout: 20_000 }, async (t) => {
  const hub = await startMockFeishuHub([
    { appId: "cli_000000000000000a", appSecret: "sec_bot_a", botOpenId: "ou_bot_a" },
  ]);
  t.after(() => hub.close());

  const proc = spawnPlugin({
    FEISHU_APP_ID: "cli_000000000000000a",
    FEISHU_APP_SECRET: "sec_bot_a",
    FEISHU_API_BASE: hub.baseUrl,
    FEISHU_HEARTBEAT_MS: "80",
  });
  t.after(() => proc.kill());

  // 1) Discovery, initialize, events/list, tools/list, and tools/call open 0 WebSockets.
  const discover = await proc.rpc(1, "server/discover");
  assert.equal((discover.result as Record<string, unknown>).resultType, "complete");
  const init = await proc.rpc(2, "initialize", { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal((init.result as Record<string, unknown>).protocolVersion, "2026-07-28");
  proc.send({ method: "notifications/initialized" });

  const listed = await proc.rpc(3, "events/list");
  const descriptors = (listed.result as { events: Array<Record<string, unknown>> }).events;
  assert.deepEqual(descriptors.map((d) => d.name), ["feishu.mentions", "feishu.chat.messages"]);
  for (const d of descriptors) {
    assert.deepEqual(d.delivery, ["push"]);
    assert.equal(d._meta, undefined);
    assert.equal((d.inputSchema as { properties: Record<string, unknown> }).properties.pollIntervalSecs, undefined);
  }

  // Legacy methods and events/push are rejected with -32601.
  for (const [reqId, method] of [[4, "events/resolve"], [5, "events/collect"], [6, "events/poll"], [7, "events/push"]] as const) {
    const err = await proc.rpc(reqId, method, {});
    assert.ok("error" in err);
    assert.equal((err.error as { code: number }).code, -32601);
  }

  // Tool RPC works before any stream is opened, still 0 WebSockets.
  const searchRes = await proc.rpc(8, "tools/call", { name: "search_chats", arguments: { query: "Group" } });
  assert.equal((searchRes.result as { isError?: boolean }).isError, undefined);
  const botA = hub.bots.get("cli_000000000000000a")!;
  assert.equal(botA.wsDiscoveries, 0);
  assert.equal(botA.wsConnectionsTotal, 0);

  // 2) Open 10 concurrent streams over the single stdio MCP connection -> exactly 1 WebSocket!
  const peerPromise = hub.waitForPeer("cli_000000000000000a", 1);
  for (let i = 1; i <= 10; i++) {
    proc.send({
      id: `stream-${i}`,
      method: "events/stream",
      params: i <= 5
        ? { name: "feishu.chat.messages", arguments: { chatId: "oc_X" } }
        : { name: "feishu.mentions", arguments: {} },
    });
  }
  const peer = await peerPromise;
  const actives = await proc.waitForCount((f) => f.method === "notifications/events/active", 10, "10 active confirmations");
  assert.equal(actives.length, 10);
  assert.equal(botA.wsDiscoveries, 1, "10 concurrent streams must trigger exactly 1 WS discovery");
  assert.equal(botA.wsConnectionsTotal, 1, "10 concurrent streams must open exactly 1 WebSocket");
  assert.equal(botA.activePeers.size, 1);

  // 3) Interleave live events and tool RPCs; responses route by id, notifications route by subscriptionId.
  peer.send(makeMessageFrame("concurrent_1", "oc_X", ["ou_bot_a"]));
  const replyRpc = proc.rpc("rpc-reply-1", "tools/call", { name: "send_text", arguments: { chatId: "oc_X", text: "pong" } });
  const pingRpc = proc.rpc("rpc-ping-1", "ping");
  const [replyRes, pingRes, delivered] = await Promise.all([
    replyRpc,
    pingRpc,
    proc.waitForCount((f) => f.method === "notifications/events/event", 10, "10 stream deliveries"),
  ]);
  assert.equal((replyRes.result as { structuredContent: { messageId: string } }).structuredContent.messageId, "om_reply_ok");
  assert.deepEqual(pingRes.result, {});
  assert.equal(delivered.length, 10);
  const deliveredSubIds = delivered.map(subIdOf).sort();
  assert.deepEqual(
    deliveredSubIds,
    Array.from({ length: 10 }, (_, idx) => `stream-${idx + 1}`).sort(),
  );
  // Active came before any event for every stream.
  for (let i = 1; i <= 10; i++) {
    const sid = `stream-${i}`;
    const activeIdx = proc.frames.findIndex((f) => f.method === "notifications/events/active" && subIdOf(f) === sid);
    const eventIdx = proc.frames.findIndex((f) => f.method === "notifications/events/event" && subIdOf(f) === sid);
    assert.ok(activeIdx >= 0 && eventIdx > activeIdx, `active must precede event for ${sid}`);
  }

  // Heartbeat notification arrives with subscriptionId and cursor.
  const hb = await proc.waitFor((f) => f.method === "notifications/events/heartbeat", "heartbeat notification");
  assert.ok(typeof (hb.params as { cursor: string }).cursor === "string");
  assert.equal(botA.wsConnectionsTotal, 1);

  // Clean shutdown on stdin EOF closes WebSocket and exits 0.
  const exitCode = await proc.endStdinAndWait();
  assert.equal(exitCode, 0);
  await hub.waitForActivePeers("cli_000000000000000a", 0);
});

test("built stdio: A/B/C routing, source dedup, unmatched, invalid args, idempotent cancel, and last-stream WS cleanup", { timeout: 20_000 }, async (t) => {
  const hub = await startMockFeishuHub([
    { appId: "cli_000000000000000a", appSecret: "sec_bot_a", botOpenId: "ou_bot_a" },
  ]);
  t.after(() => hub.close());

  const proc = spawnPlugin({
    FEISHU_APP_ID: "cli_000000000000000a",
    FEISHU_APP_SECRET: "sec_bot_a",
    FEISHU_API_BASE: hub.baseUrl,
  });
  t.after(() => proc.kill());

  const peerPromise = hub.waitForPeer("cli_000000000000000a", 1);
  proc.send({ id: "A", method: "events/stream", params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" } } });
  proc.send({ id: "B", method: "events/stream", params: { name: "feishu.mentions", arguments: {} } });
  proc.send({ id: "C", method: "events/stream", params: { name: "feishu.chat.messages", arguments: { chatIds: ["oc_X", "oc_Y"] } } });
  const peer = await peerPromise;
  const actives = await proc.waitForCount((f) => f.method === "notifications/events/active", 3, "A/B/C active");
  const cursorA = (actives.find((f) => subIdOf(f) === "A")!.params as { cursor: string }).cursor;

  // X message mentioning bot -> delivered once to A, B, C; duplicate event_id is deduplicated once at source.
  peer.send(makeMessageFrame("x_mention", "oc_X", ["ou_bot_a"]));
  peer.send(makeMessageFrame("x_mention", "oc_X", ["ou_bot_a"]));
  const firstBatch = await proc.waitForCount(
    (f) => f.method === "notifications/events/event" && (f.params as { eventId: string }).eventId === "feishu:event:evt_x_mention",
    3,
    "A/B/C mention delivery",
  );
  await sleep(40);
  const totalForXMention = proc.frames.filter(
    (f) => f.method === "notifications/events/event" && (f.params as { eventId: string }).eventId === "feishu:event:evt_x_mention",
  );
  assert.equal(totalForXMention.length, 3, "duplicate event_id must be delivered once per matching stream");
  assert.deepEqual(firstBatch.map(subIdOf).sort(), ["A", "B", "C"]);
  const bEvent = firstBatch.find((f) => subIdOf(f) === "B")!.params as Record<string, unknown>;
  assert.equal(((bEvent._meta as Record<string, unknown>)[INBOX_HINTS_META_KEY] as Record<string, unknown>).wakeClass, "immediate");

  // Plain message in Y -> delivered ONLY to C; message in Z -> delivered to none.
  peer.send(makeMessageFrame("y_plain", "oc_Y"));
  peer.send(makeMessageFrame("z_unmatched", "oc_Z"));
  await proc.waitFor(
    (f) => f.method === "notifications/events/event" && (f.params as { eventId: string }).eventId === "feishu:event:evt_y_plain",
    "Y plain delivery to C",
  );
  await sleep(40);
  const yEvents = proc.frames.filter(
    (f) => f.method === "notifications/events/event" && (f.params as { eventId: string }).eventId === "feishu:event:evt_y_plain",
  );
  assert.deepEqual(yEvents.map(subIdOf), ["C"]);
  assert.equal(
    proc.frames.some((f) => f.method === "notifications/events/event" && (f.params as { eventId: string }).eventId === "feishu:event:evt_z_unmatched"),
    false,
  );

  // Invalid subscription parameters are rejected cleanly without disrupting A/B/C.
  const badArg = await proc.rpc("bad-arg", "events/stream", {
    name: "feishu.chat.messages",
    arguments: { chatId: "oc_X", pollIntervalSecs: 5 },
  });
  assert.deepEqual((badArg.error as { data: unknown }).data, {
    schemaVersion: 1,
    code: "INVALID_ARGUMENTS",
    scope: "subscription",
    retryable: false,
  });

  // Idempotent cancel of A -> B & C continue; late events in X never go to A.
  proc.send({ method: "notifications/cancelled", params: { requestId: "A" } });
  proc.send({ method: "notifications/cancelled", params: { requestId: "A" } });
  // Ensure cancel has been processed by round-tripping ping.
  await proc.rpc("sync-after-cancel-a", "ping");
  peer.send(makeMessageFrame("x_after_a_cancel", "oc_X", ["ou_bot_a"]));
  const afterCancel = await proc.waitForCount(
    (f) => f.method === "notifications/events/event" && (f.params as { eventId: string }).eventId === "feishu:event:evt_x_after_a_cancel",
    2,
    "B/C receive after A cancel",
  );
  await sleep(40);
  assert.deepEqual(afterCancel.map(subIdOf).sort(), ["B", "C"]);

  // Cancel B & C -> last stream exit closes upstream WebSocket!
  proc.send({ method: "notifications/cancelled", params: { requestId: "B" } });
  proc.send({ method: "notifications/cancelled", params: { requestId: "C" } });
  await hub.waitForActivePeers("cli_000000000000000a", 0);

  // Resuming with old cursor after last stream stopped -> CURSOR_EXPIRED / stream, 0 new WS.
  const botA = hub.bots.get("cli_000000000000000a")!;
  const totalBefore = botA.wsConnectionsTotal;
  const expiredAfterIdle = await proc.rpc("resume-after-idle", "events/stream", {
    name: "feishu.chat.messages",
    arguments: { chatId: "oc_X" },
    cursor: cursorA,
  });
  assertClosedTerminalError(expiredAfterIdle, "resume-after-idle", "CURSOR_EXPIRED", "stream");
  assert.equal(proc.frames.some((f) => subIdOf(f) === "resume-after-idle"), false);
  assert.equal(botA.wsConnectionsTotal, totalBefore);

  assert.equal(await proc.endStdinAndWait(), 0);
});

test("built stdio: two bots (3+2 streams) use 2 WSs, do not cross-dedup, and reject swapped cursors", { timeout: 20_000 }, async (t) => {
  const hub = await startMockFeishuHub([
    { appId: "cli_000000000000000a", appSecret: "sec_bot_a", botOpenId: "ou_bot_a" },
    { appId: "cli_000000000000000b", appSecret: "sec_bot_b", botOpenId: "ou_bot_b" },
  ]);
  t.after(() => hub.close());

  const procA = spawnPlugin({ FEISHU_APP_ID: "cli_000000000000000a", FEISHU_APP_SECRET: "sec_bot_a", FEISHU_API_BASE: hub.baseUrl });
  const procB = spawnPlugin({ FEISHU_APP_ID: "cli_000000000000000b", FEISHU_APP_SECRET: "sec_bot_b", FEISHU_API_BASE: hub.baseUrl });
  t.after(() => { procA.kill(); procB.kill(); });

  const peerAPromise = hub.waitForPeer("cli_000000000000000a", 1);
  const peerBPromise = hub.waitForPeer("cli_000000000000000b", 1);

  // Bot A: 3 streams; Bot B: 2 streams -> exactly 2 upstream WebSockets.
  procA.send({ id: "a1", method: "events/stream", params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" } } });
  procA.send({ id: "a2", method: "events/stream", params: { name: "feishu.mentions", arguments: {} } });
  procA.send({ id: "a3", method: "events/stream", params: { name: "feishu.chat.messages", arguments: { allChats: true } } });

  procB.send({ id: "b1", method: "events/stream", params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" } } });
  procB.send({ id: "b2", method: "events/stream", params: { name: "feishu.mentions", arguments: {} } });

  const [peerA, peerB] = await Promise.all([peerAPromise, peerBPromise]);
  const [activesA, activesB] = await Promise.all([
    procA.waitForCount((f) => f.method === "notifications/events/active", 3, "Bot A 3 actives"),
    procB.waitForCount((f) => f.method === "notifications/events/active", 2, "Bot B 2 actives"),
  ]);

  assert.equal(hub.bots.get("cli_000000000000000a")!.wsConnectionsTotal, 1);
  assert.equal(hub.bots.get("cli_000000000000000b")!.wsConnectionsTotal, 1);
  assert.equal(hub.bots.get("cli_000000000000000a")!.activePeers.size + hub.bots.get("cli_000000000000000b")!.activePeers.size, 2);

  // Same event_id / message_id sent to both bots -> delivered independently (no cross-bot dedup).
  peerA.send(makeMessageFrame("shared_id_1", "oc_X", ["ou_bot_a"]));
  peerB.send(makeMessageFrame("shared_id_1", "oc_X", ["ou_bot_b"]));
  const [eventsA, eventsB] = await Promise.all([
    procA.waitForCount((f) => f.method === "notifications/events/event", 3, "Bot A 3 events"),
    procB.waitForCount((f) => f.method === "notifications/events/event", 2, "Bot B 2 events"),
  ]);
  assert.equal(eventsA.length, 3);
  assert.equal(eventsB.length, 2);

  // Swapping Bot A's cursor into Bot B is rejected with INVALID_CURSOR / subscription.
  const cursorA1 = (activesA.find((f) => subIdOf(f) === "a1")!.params as { cursor: string }).cursor;
  const cursorB1 = (activesB.find((f) => subIdOf(f) === "b1")!.params as { cursor: string }).cursor;
  const crossBotErr = await procB.rpc("swap-a-to-b", "events/stream", {
    name: "feishu.chat.messages",
    arguments: { chatId: "oc_X" },
    cursor: cursorA1,
  });
  assertClosedTerminalError(crossBotErr, "swap-a-to-b", "INVALID_CURSOR", "subscription");
  assert.equal(procB.frames.some((f) => subIdOf(f) === "swap-a-to-b"), false);

  // Swapping filter or event name on same Bot is rejected with INVALID_CURSOR / subscription.
  const crossFilterErr = await procA.rpc("swap-filter", "events/stream", {
    name: "feishu.chat.messages",
    arguments: { chatId: "oc_Y" },
    cursor: cursorA1,
  });
  assertClosedTerminalError(crossFilterErr, "swap-filter", "INVALID_CURSOR", "subscription");
  assert.equal(procA.frames.some((f) => subIdOf(f) === "swap-filter"), false);
  const crossEventErr = await procB.rpc("swap-event", "events/stream", {
    name: "feishu.mentions",
    arguments: {},
    cursor: cursorB1,
  });
  assertClosedTerminalError(crossEventErr, "swap-event", "INVALID_CURSOR", "subscription");
  assert.equal(procB.frames.some((f) => subIdOf(f) === "swap-event"), false);

  // Pre-active rejections must not affect active sibling streams on either connection.
  peerA.send(makeMessageFrame("after_swap_a", "oc_X", ["ou_bot_a"]));
  peerB.send(makeMessageFrame("after_swap_b", "oc_X", ["ou_bot_b"]));
  await Promise.all([
    procA.waitForCount(
      (f) => f.method === "notifications/events/event" && (f.params as { eventId: string }).eventId === "feishu:event:evt_after_swap_a",
      3,
      "Bot A siblings healthy after pre-active rejection",
    ),
    procB.waitForCount(
      (f) => f.method === "notifications/events/event" && (f.params as { eventId: string }).eventId === "feishu:event:evt_after_swap_b",
      2,
      "Bot B siblings healthy after pre-active rejection",
    ),
  ]);

  assert.equal(await procA.endStdinAndWait(), 0);
  assert.equal(await procB.endStdinAndWait(), 0);
});

test("built stdio: in-window replay, out-of-window, TTL expiry, restart, disconnect, and single-stream overflow", { timeout: 25_000 }, async (t) => {
  const hub = await startMockFeishuHub([
    { appId: "cli_000000000000000a", appSecret: "sec_bot_a", botOpenId: "ou_bot_a" },
  ]);
  t.after(() => hub.close());

  // 1) In-window replay + out-of-window expiry + disconnect gap + reopen on new epoch.
  const proc = spawnPlugin({
    FEISHU_APP_ID: "cli_000000000000000a",
    FEISHU_APP_SECRET: "sec_bot_a",
    FEISHU_API_BASE: hub.baseUrl,
    FEISHU_LIVE_BUFFER_CAPACITY: "2",
  });
  t.after(() => proc.kill());

  const peer1Promise = hub.waitForPeer("cli_000000000000000a", 1);
  proc.send({ id: "s1", method: "events/stream", params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" } } });
  const peer1 = await peer1Promise;
  const s1Active = await proc.waitFor((f) => f.method === "notifications/events/active" && subIdOf(f) === "s1", "s1 active");
  const baseCursor = (s1Active.params as { cursor: string }).cursor;

  peer1.send(makeMessageFrame("r1", "oc_X"));
  peer1.send(makeMessageFrame("r2", "oc_X"));
  const s1Events = await proc.waitForCount((f) => f.method === "notifications/events/event" && subIdOf(f) === "s1", 2, "s1 r1/r2");
  const r1Cursor = (s1Events[0].params as { cursor: string }).cursor;

  // In-window resume from r1Cursor -> active stays at r1's sequence (does not skip r2), replays r2, then receives live r3 without gap/dup!
  proc.send({ id: "s2", method: "events/stream", params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" }, cursor: r1Cursor } });
  const s2Active = await proc.waitFor((f) => f.method === "notifications/events/active" && subIdOf(f) === "s2", "s2 active");
  const decodedR1 = JSON.parse(Buffer.from(r1Cursor, "base64url").toString("utf8")) as unknown[];
  const decodedS2Active = JSON.parse(Buffer.from((s2Active.params as { cursor: string }).cursor, "base64url").toString("utf8")) as unknown[];
  assert.deepEqual(decodedS2Active.slice(0, 4), decodedR1.slice(0, 4), "active cursor must keep resume sequence until replay is delivered");
  await proc.waitFor(
    (f) => f.method === "notifications/events/event" && subIdOf(f) === "s2" && (f.params as { eventId: string }).eventId === "feishu:event:evt_r2",
    "s2 replayed r2",
  );
  peer1.send(makeMessageFrame("r3", "oc_X"));
  await proc.waitFor(
    (f) => f.method === "notifications/events/event" && subIdOf(f) === "s2" && (f.params as { eventId: string }).eventId === "feishu:event:evt_r3",
    "s2 live r3",
  );
  const s2Ids = proc.frames
    .filter((f) => f.method === "notifications/events/event" && subIdOf(f) === "s2")
    .map((f) => (f.params as { eventId: string }).eventId);
  assert.deepEqual(s2Ids, ["feishu:event:evt_r2", "feishu:event:evt_r3"]);

  // baseCursor (seq 0) was evicted from capacity=2 buffer (only r2 & r3 retained) -> CURSOR_EXPIRED / stream.
  const outOfWindow = await proc.rpc("s-oow", "events/stream", {
    name: "feishu.chat.messages",
    arguments: { chatId: "oc_X" },
    cursor: baseCursor,
  });
  assertClosedTerminalError(outOfWindow, "s-oow", "CURSOR_EXPIRED", "stream");
  assert.equal(
    proc.frames.some((f) => subIdOf(f) === "s-oow"),
    false,
    "pre-active rejection must emit zero stream notifications",
  );
  // Pre-active rejection must not disturb active sibling streams s1/s2 on the same connection.
  peer1.send(makeMessageFrame("r4_after_oow", "oc_X"));
  await proc.waitForCount(
    (f) => f.method === "notifications/events/event" && (f.params as { eventId: string }).eventId === "feishu:event:evt_r4_after_oow",
    2,
    "s1 and s2 stay healthy after pre-active rejection",
  );

  // Upstream WS disconnect terminates s1 and s2 with CURSOR_EXPIRED / stream and zero residual notifications.
  peer1.terminate();
  const disconnectErrors = await proc.waitForCount(
    (f) => (f.id === "s1" || f.id === "s2") && "error" in f,
    2,
    "disconnect terminal errors for s1 and s2",
  );
  assert.deepEqual(disconnectErrors.map((f) => f.id).sort(), ["s1", "s2"]);
  for (const errFrame of disconnectErrors) {
    assertClosedTerminalError(errFrame, errFrame.id as string, "CURSOR_EXPIRED", "stream");
  }
  const errEndIdx = proc.frames.length;
  await sleep(120);
  // Zero residual notifications for s1/s2 after terminal errors, no notifications/events/terminated, and no silent reconnect!
  assert.equal(
    proc.frames.slice(errEndIdx).some((f) => subIdOf(f) === "s1" || subIdOf(f) === "s2"),
    false,
  );
  assert.equal(
    proc.frames.some((f) => f.method === "notifications/events/terminated"),
    false,
    "Option B (#379): must not emit notifications/events/terminated",
  );
  assert.equal(hub.bots.get("cli_000000000000000a")!.activePeers.size, 0);
  assert.equal(await proc.endStdinAndWait(), 0);

  // 2) Process restart with previous cursor -> CURSOR_EXPIRED / stream, 0 WS opened.
  const wsBeforeRestart = hub.bots.get("cli_000000000000000a")!.wsConnectionsTotal;
  const restarted = spawnPlugin({
    FEISHU_APP_ID: "cli_000000000000000a",
    FEISHU_APP_SECRET: "sec_bot_a",
    FEISHU_API_BASE: hub.baseUrl,
  });
  t.after(() => restarted.kill());
  const restartErr = await restarted.rpc("after-restart", "events/stream", {
    name: "feishu.chat.messages",
    arguments: { chatId: "oc_X" },
    cursor: r1Cursor,
  });
  assertClosedTerminalError(restartErr, "after-restart", "CURSOR_EXPIRED", "stream");
  assert.equal(restarted.frames.some((f) => subIdOf(f) === "after-restart"), false);
  assert.equal(hub.bots.get("cli_000000000000000a")!.wsConnectionsTotal, wsBeforeRestart);
  assert.equal(await restarted.endStdinAndWait(), 0);

  // 3) TTL-expired cursor on active epoch -> CURSOR_EXPIRED / stream.
  const ttlProc = spawnPlugin({
    FEISHU_APP_ID: "cli_000000000000000a",
    FEISHU_APP_SECRET: "sec_bot_a",
    FEISHU_API_BASE: hub.baseUrl,
    FEISHU_CURSOR_TTL_MS: "50",
  });
  t.after(() => ttlProc.kill());
  const peerTtlPromise = hub.waitForPeer("cli_000000000000000a", wsBeforeRestart + 1);
  ttlProc.send({ id: "ttl1", method: "events/stream", params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" } } });
  await peerTtlPromise;
  const ttlActive = await ttlProc.waitFor((f) => f.method === "notifications/events/active" && subIdOf(f) === "ttl1", "ttl1 active");
  const ttlCursor = (ttlActive.params as { cursor: string }).cursor;
  await sleep(80);
  const ttlErr = await ttlProc.rpc("ttl2", "events/stream", {
    name: "feishu.chat.messages",
    arguments: { chatId: "oc_X" },
    cursor: ttlCursor,
  });
  assertClosedTerminalError(ttlErr, "ttl2", "CURSOR_EXPIRED", "stream");
  assert.equal(ttlProc.frames.some((f) => subIdOf(f) === "ttl2"), false);
  assert.equal(await ttlProc.endStdinAndWait(), 0);

  // 4) Single-stream queue overflow over real built stdio (OS pipe backpressure):
  //    overflowing stream gets CURSOR_EXPIRED / subscription with zero residual
  //    notifications after error, while healthy sibling & shared WS stay alive!
  const ovProc = spawnPlugin({
    FEISHU_APP_ID: "cli_000000000000000a",
    FEISHU_APP_SECRET: "sec_bot_a",
    FEISHU_API_BASE: hub.baseUrl,
    FEISHU_STREAM_QUEUE_CAPACITY: "2",
  });
  t.after(() => ovProc.kill());
  const peerOvPromise = hub.waitForPeer("cli_000000000000000a", wsBeforeRestart + 2);
  ovProc.send({ id: "ov-noisy", method: "events/stream", params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" } } });
  ovProc.send({ id: "ov-quiet", method: "events/stream", params: { name: "feishu.chat.messages", arguments: { chatId: "oc_Y" } } });
  const peerOv = await peerOvPromise;
  await ovProc.waitForCount((f) => f.method === "notifications/events/active", 2, "ov actives");

  // Pause parent stdout reader and send large messages to fill OS pipe buffer -> child stdout write() === false.
  ovProc.pauseStdout();
  const bigPad = "P".repeat(32 * 1024);
  for (let i = 0; i < 24; i++) {
    peerOv.send(makeMessageFrame(`ov_x_${i}`, "oc_X", [], { extraText: bigPad }));
  }
  peerOv.send(makeMessageFrame("ov_y_1", "oc_Y"));
  await sleep(150);
  ovProc.resumeStdout();

  const ovErr = await ovProc.waitFor((f) => f.id === "ov-noisy" && "error" in f, "ov-noisy overflow error");
  assertClosedTerminalError(ovErr, "ov-noisy", "CURSOR_EXPIRED", "subscription");
  const ovErrIdx = ovProc.frames.indexOf(ovErr);
  // Healthy sibling ov-quiet receives both queued ov_y_1 and a brand-new live ov_y_2 on the same WS!
  await ovProc.waitFor(
    (f) => f.method === "notifications/events/event" && subIdOf(f) === "ov-quiet" && (f.params as { eventId: string }).eventId === "feishu:event:evt_ov_y_1",
    "ov-quiet receives ov_y_1",
  );
  peerOv.send(makeMessageFrame("ov_y_2", "oc_Y"));
  await ovProc.waitFor(
    (f) => f.method === "notifications/events/event" && subIdOf(f) === "ov-quiet" && (f.params as { eventId: string }).eventId === "feishu:event:evt_ov_y_2",
    "ov-quiet receives ov_y_2 on same WS",
  );
  // Zero residual notifications for ov-noisy after its terminal error and no notifications/events/terminated!
  assert.equal(
    ovProc.frames.slice(ovErrIdx + 1).some((f) => subIdOf(f) === "ov-noisy"),
    false,
    "no residual notifications after single-stream overflow error",
  );
  assert.equal(
    ovProc.frames.some((f) => f.method === "notifications/events/terminated"),
    false,
  );
  assert.equal(hub.bots.get("cli_000000000000000a")!.activePeers.size, 1);
  assert.equal(await ovProc.endStdinAndWait(), 0);

  // 5) Built stdio maxAgeMs replay truncation: active sets truncated=true and keeps resume cursor without skipping.
  const ageProc = spawnPlugin({
    FEISHU_APP_ID: "cli_000000000000000a",
    FEISHU_APP_SECRET: "sec_bot_a",
    FEISHU_API_BASE: hub.baseUrl,
  });
  t.after(() => ageProc.kill());
  const peerAgePromise = hub.waitForPeer("cli_000000000000000a", wsBeforeRestart + 3);
  ageProc.send({ id: "age-base", method: "events/stream", params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" } } });
  const peerAge = await peerAgePromise;
  await ageProc.waitFor((f) => f.method === "notifications/events/active" && subIdOf(f) === "age-base", "age-base active");

  const nowMs = Date.now();
  peerAge.send(makeMessageFrame("age_1", "oc_X", [], { createTime: String(nowMs - 500) }));
  const age1Evt = await ageProc.waitFor(
    (f) => f.method === "notifications/events/event" && subIdOf(f) === "age-base" && (f.params as { eventId: string }).eventId === "feishu:event:evt_age_1",
    "age_1 event",
  );
  const age1Cursor = (age1Evt.params as { cursor: string }).cursor;
  const decodedAge1 = JSON.parse(Buffer.from(age1Cursor, "base64url").toString("utf8")) as unknown[];

  // Push one old matching event (60s old) and one fresh matching event (1s old).
  peerAge.send(makeMessageFrame("age_2_old", "oc_X", [], { createTime: String(nowMs - 60_000) }));
  peerAge.send(makeMessageFrame("age_3_fresh", "oc_X", [], { createTime: String(nowMs - 1_000) }));
  await ageProc.waitFor(
    (f) => f.method === "notifications/events/event" && subIdOf(f) === "age-base" && (f.params as { eventId: string }).eventId === "feishu:event:evt_age_3_fresh",
    "age_3_fresh event",
  );

  // Path A (partial skip): maxAgeMs=10000 omits age_2_old, replays age_3_fresh -> active.truncated=true, cursor stays at age_1 seq.
  ageProc.send({
    id: "age-partial",
    method: "events/stream",
    params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" }, cursor: age1Cursor, maxAgeMs: 10_000 },
  });
  const partialActive = await ageProc.waitFor(
    (f) => f.method === "notifications/events/active" && subIdOf(f) === "age-partial",
    "age-partial active",
  );
  assert.equal((partialActive.params as { truncated: boolean }).truncated, true);
  assert.deepEqual(
    (JSON.parse(Buffer.from((partialActive.params as { cursor: string }).cursor, "base64url").toString("utf8")) as unknown[]).slice(0, 4),
    decodedAge1.slice(0, 4),
  );
  const partialReplay = await ageProc.waitFor(
    (f) => f.method === "notifications/events/event" && subIdOf(f) === "age-partial",
    "age-partial replayed fresh event",
  );
  assert.equal((partialReplay.params as { eventId: string }).eventId, "feishu:event:evt_age_3_fresh");

  // Path B (full skip): maxAgeMs=100 omits both age_2_old and age_3_fresh -> active.truncated=true, cursor stays at age_1 seq.
  ageProc.send({
    id: "age-full-skip",
    method: "events/stream",
    params: { name: "feishu.chat.messages", arguments: { chatId: "oc_X" }, cursor: age1Cursor, maxAgeMs: 100 },
  });
  const fullSkipActive = await ageProc.waitFor(
    (f) => f.method === "notifications/events/active" && subIdOf(f) === "age-full-skip",
    "age-full-skip active",
  );
  assert.equal((fullSkipActive.params as { truncated: boolean }).truncated, true);
  assert.deepEqual(
    (JSON.parse(Buffer.from((fullSkipActive.params as { cursor: string }).cursor, "base64url").toString("utf8")) as unknown[]).slice(0, 4),
    decodedAge1.slice(0, 4),
  );
  assert.equal(await ageProc.endStdinAndWait(), 0);
});
