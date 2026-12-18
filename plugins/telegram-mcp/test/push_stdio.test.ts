import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import {
  EVENT_NAME,
  INBOX_HINTS_META_KEY,
  SUBSCRIPTION_ID_META_KEY,
} from "../src/events";

const BUILT_SERVER = resolve(__dirname, "..", "dist", "src", "server.js");

type JsonFrame = Record<string, unknown>;

function assertClosedTerminalError(
  frame: JsonFrame,
  expectedId: string | number,
  expectedCode: string,
  expectedScope: string,
  expectedRetryable = false,
): void {
  assert.equal(frame.jsonrpc, "2.0");
  assert.equal(frame.id, expectedId);
  assert.equal("result" in frame, false, "terminal error must not include result");
  const error = frame.error as { code: number; message: string; data: Record<string, unknown> };
  assert.equal(typeof error.code, "number");
  assert.equal(typeof error.message, "string");
  assert.equal(error.data.schemaVersion, 1);
  assert.equal(error.data.code, expectedCode);
  assert.equal(error.data.scope, expectedScope);
  assert.equal(error.data.retryable, expectedRetryable);
}

interface QueuedPollReply {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  rawBody?: string;
}

interface PendingPollRequest {
  req: IncomingMessage;
  res: ServerResponse;
  body: Record<string, unknown>;
  aborted: boolean;
}

interface MockBotState {
  token: string;
  botId: number;
  username: string;
  getMeCalls: number;
  deleteWebhookCalls: number;
  sendMessageCalls: Array<Record<string, unknown>>;
  getUpdatesRequests: Array<{ offset?: number; limit: number; timeout: number; allowed_updates: string[] }>;
  inFlightPolls: number;
  maxInFlightPolls: number;
  abortedPolls: number;
  /** Real Telegram-like pending queue mode (confirming updates < offset). */
  telegramQueueMode: boolean;
  pendingQueue: Array<Record<string, unknown>>;
  confirmedBelowOffset: number;
  /** Scripted replies (consumed FIFO before falling back to pendingQueue or holding long-poll). */
  scriptedReplies: QueuedPollReply[];
  /** Currently held long-poll request (if any). */
  heldPoll: PendingPollRequest | null;
  pollWaiters: Array<() => void>;
  abortWaiters: Array<() => void>;
}

interface MockBotHub {
  baseUrl: string;
  bots: Map<string, MockBotState>;
  enqueueUpdate(token: string, update: Record<string, unknown>): void;
  enqueueScriptedReply(token: string, reply: QueuedPollReply): void;
  waitForHeldPoll(token: string, timeoutMs?: number): Promise<PendingPollRequest>;
  waitForPollCount(token: string, count: number, timeoutMs?: number): Promise<void>;
  waitForAbortedPolls(token: string, count: number, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

function makeTextUpdate(
  updateId: number,
  chatId: number,
  text: string,
  options: { chatType?: string; messageId?: number; threadId?: number; dateSec?: number } = {},
): Record<string, unknown> {
  return {
    update_id: updateId,
    message: {
      message_id: options.messageId ?? updateId * 10,
      date: options.dateSec ?? Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: options.chatType ?? "group" },
      text,
      ...(options.threadId === undefined ? {} : { message_thread_id: options.threadId }),
    },
  };
}

function makeCallbackUpdate(
  updateId: number,
  chatId: number,
  text: string,
  chatType = "private",
): Record<string, unknown> {
  return {
    update_id: updateId,
    callback_query: {
      id: `cb_${updateId}`,
      message: {
        message_id: updateId * 10,
        date: Math.floor(Date.now() / 1000),
        chat: { id: chatId, type: chatType },
        text,
      },
    },
  };
}

async function startMockBotHub(
  specs: Array<{ token: string; botId: number; username: string; telegramQueueMode?: boolean }>,
): Promise<MockBotHub> {
  const bots = new Map<string, MockBotState>();
  for (const spec of specs) {
    bots.set(spec.token, {
      token: spec.token,
      botId: spec.botId,
      username: spec.username,
      getMeCalls: 0,
      deleteWebhookCalls: 0,
      sendMessageCalls: [],
      getUpdatesRequests: [],
      inFlightPolls: 0,
      maxInFlightPolls: 0,
      abortedPolls: 0,
      telegramQueueMode: spec.telegramQueueMode ?? false,
      pendingQueue: [],
      confirmedBelowOffset: 0,
      scriptedReplies: [],
      heldPoll: null,
      pollWaiters: [],
      abortWaiters: [],
    });
  }

  function flushPollWaiters(bot: MockBotState) {
    while (bot.pollWaiters.length > 0) {
      bot.pollWaiters.shift()?.();
    }
  }

  function flushAbortWaiters(bot: MockBotState) {
    while (bot.abortWaiters.length > 0) {
      bot.abortWaiters.shift()?.();
    }
  }

  function finishPoll(bot: MockBotState, held: PendingPollRequest, reply: QueuedPollReply): void {
    if (bot.heldPoll === held) bot.heldPoll = null;
    if (held.aborted || held.res.writableEnded) return;
    const status = reply.status ?? 200;
    const headers = { "content-type": "application/json", ...reply.headers };
    const payload = reply.rawBody ?? JSON.stringify(reply.body ?? { ok: true, result: [] });
    held.res.writeHead(status, headers).end(payload);
  }

  function tryServeHeldPoll(bot: MockBotState): void {
    const held = bot.heldPoll;
    if (!held || held.aborted) return;
    if (bot.scriptedReplies.length > 0) {
      finishPoll(bot, held, bot.scriptedReplies.shift()!);
      return;
    }
    if (bot.pendingQueue.length > 0) {
      const batch = bot.telegramQueueMode
        ? [...bot.pendingQueue]
        : bot.pendingQueue.splice(0, bot.pendingQueue.length);
      finishPoll(bot, held, { status: 200, body: { ok: true, result: batch } });
    }
  }

  const http: Server = createHttpServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { raw += chunk; });
    req.on("end", () => {
      const match = req.url?.match(/^\/bot([^/]+)\/([A-Za-z]+)$/);
      if (!match) {
        res.writeHead(404).end();
        return;
      }
      const [, token, method] = match;
      const bot = bots.get(token);
      if (!bot) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error_code: 401 }));
        return;
      }
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};

      if (method === "getMe") {
        bot.getMeCalls++;
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ ok: true, result: { id: bot.botId, is_bot: true, username: bot.username } }),
        );
        return;
      }

      if (method === "deleteWebhook") {
        bot.deleteWebhookCalls++;
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: true }));
        return;
      }

      if (method === "sendMessage") {
        bot.sendMessageCalls.push(body);
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            ok: true,
            result: {
              message_id: 900 + bot.sendMessageCalls.length,
              chat: { id: body.chat_id },
              ...(body.message_thread_id === undefined ? {} : { message_thread_id: body.message_thread_id }),
            },
          }),
        );
        return;
      }

      if (method === "getChat") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ ok: true, result: { id: Number(body.chat_id) || 100, type: "supergroup", title: "Mock Chat" } }),
        );
        return;
      }

      if (method === "getChatMemberCount") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: 5 }));
        return;
      }

      if (method !== "getUpdates") {
        res.writeHead(404).end();
        return;
      }

      bot.inFlightPolls++;
      if (bot.inFlightPolls > bot.maxInFlightPolls) {
        bot.maxInFlightPolls = bot.inFlightPolls;
      }
      const offset = typeof body.offset === "number" ? body.offset : undefined;
      bot.getUpdatesRequests.push({
        ...(offset === undefined ? {} : { offset }),
        limit: Number(body.limit),
        timeout: Number(body.timeout),
        allowed_updates: Array.isArray(body.allowed_updates) ? body.allowed_updates as string[] : [],
      });

      // In real Telegram queue mode, passing offset N permanently confirms & discards all updates with update_id < N.
      if (bot.telegramQueueMode && offset !== undefined) {
        bot.confirmedBelowOffset = Math.max(bot.confirmedBelowOffset, offset);
        bot.pendingQueue = bot.pendingQueue.filter(
          (item) => typeof item.update_id !== "number" || item.update_id >= offset,
        );
      }

      const held: PendingPollRequest = { req, res, body, aborted: false };
      let settled = false;
      const onDone = () => {
        if (settled) return;
        settled = true;
        bot.inFlightPolls = Math.max(0, bot.inFlightPolls - 1);
        if (bot.heldPoll === held) bot.heldPoll = null;
      };
      res.on("finish", onDone);
      res.on("close", () => {
        if (!res.writableEnded) {
          held.aborted = true;
          bot.abortedPolls++;
          flushAbortWaiters(bot);
        }
        onDone();
      });

      bot.heldPoll = held;
      flushPollWaiters(bot);
      tryServeHeldPoll(bot);
    });
  });

  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  assert.ok(address && typeof address !== "string");

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    bots,
    enqueueUpdate(token, update) {
      const bot = bots.get(token)!;
      bot.pendingQueue.push(update);
      tryServeHeldPoll(bot);
    },
    enqueueScriptedReply(token, reply) {
      const bot = bots.get(token)!;
      bot.scriptedReplies.push(reply);
      tryServeHeldPoll(bot);
    },
    async waitForHeldPoll(token, timeoutMs = 5_000) {
      const bot = bots.get(token)!;
      const deadline = Date.now() + timeoutMs;
      while (!bot.heldPoll || bot.heldPoll.aborted) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for held poll on ${token}`);
        await Promise.race([
          new Promise<void>((r) => bot.pollWaiters.push(r)),
          sleep(20),
        ]);
      }
      return bot.heldPoll;
    },
    async waitForPollCount(token, count, timeoutMs = 5_000) {
      const bot = bots.get(token)!;
      const deadline = Date.now() + timeoutMs;
      while (bot.getUpdatesRequests.length < count) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for ${count} getUpdates calls (have ${bot.getUpdatesRequests.length})`);
        }
        await Promise.race([
          new Promise<void>((r) => bot.pollWaiters.push(r)),
          sleep(20),
        ]);
      }
    },
    async waitForAbortedPolls(token, count, timeoutMs = 5_000) {
      const bot = bots.get(token)!;
      const deadline = Date.now() + timeoutMs;
      while (bot.abortedPolls < count) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for ${count} aborted polls (have ${bot.abortedPolls})`);
        }
        await Promise.race([
          new Promise<void>((r) => bot.abortWaiters.push(r)),
          sleep(20),
        ]);
      }
    },
    async close() {
      for (const bot of bots.values()) {
        if (bot.heldPoll && !bot.heldPoll.res.writableEnded) {
          bot.heldPoll.res.destroy();
        }
      }
      http.close();
      http.closeAllConnections();
    },
  };
}

class BuiltStdioClient {
  readonly child: ChildProcessWithoutNullStreams;
  readonly frames: JsonFrame[] = [];
  stderr = "";
  private readonly waiters: Array<() => void> = [];
  private buffer = "";

  constructor(envOverrides: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, [BUILT_SERVER], {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        TELEGRAM_BACKOFF_INITIAL_MS: "15",
        TELEGRAM_BACKOFF_MAX_MS: "40",
        TELEGRAM_LONG_POLL_TIMEOUT_SECS: "25",
        ...envOverrides,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      while (true) {
        const nl = this.buffer.indexOf("\n");
        if (nl === -1) break;
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        this.frames.push(JSON.parse(line) as JsonFrame);
        while (this.waiters.length > 0) this.waiters.shift()?.();
      }
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => { this.stderr += chunk; });
  }

  send(frame: JsonFrame): void {
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  async waitFor(predicate: (frames: JsonFrame[]) => boolean, timeoutMs = 8_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(this.frames)) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for stdio frames. Have ${this.frames.length} frames:\n${JSON.stringify(this.frames.slice(-10), null, 2)}`);
      }
      await Promise.race([
        new Promise<void>((r) => this.waiters.push(r)),
        sleep(20),
      ]);
    }
  }

  async closeClean(timeoutMs = 5_000): Promise<number | null> {
    if (this.child.exitCode !== null) return this.child.exitCode;
    this.child.stdin.end();
    const [code] = await Promise.race([
      once(this.child, "exit") as Promise<[number | null, NodeJS.Signals | null]>,
      new Promise<never>((_r, reject) => setTimeout(() => reject(new Error("child did not exit cleanly")), timeoutMs)),
    ]);
    return code;
  }

  kill(): void {
    if (this.child.exitCode === null) {
      this.child.kill("SIGKILL");
    }
  }
}

test("built stdio: 10 streams share 1 long-poll loop, cross-filter, reject out-of-scope, dedup, cancel independently, and abort on last exit", { timeout: 25_000 }, async (t) => {
  const token = "111000:fake-bot-a-token";
  const hub = await startMockBotHub([{ token, botId: 111000, username: "alpha_bot" }]);
  t.after(() => hub.close());

  const client = new BuiltStdioClient({
    TELEGRAM_API_BASE: hub.baseUrl,
    TELEGRAM_BOT_TOKEN: token,
    TELEGRAM_ALLOWED_UPDATES: '["message","callback_query"]',
  });
  t.after(() => client.kill());

  // 1. Discovery, tools, and removed methods NEVER start getUpdates.
  client.send({ jsonrpc: "2.0", id: "disc", method: "server/discover" });
  client.send({ jsonrpc: "2.0", id: "list", method: "events/list" });
  client.send({ jsonrpc: "2.0", id: "tool-chat", method: "tools/call", params: { name: "get_chat", arguments: { chatId: 100 } } });
  for (const [reqId, method] of [["rem-res", "events/resolve"], ["rem-col", "events/collect"], ["rem-pol", "events/poll"], ["rem-psh", "events/push"]] as const) {
    client.send({ jsonrpc: "2.0", id: reqId, method, params: { name: EVENT_NAME } });
  }
  // Out-of-scope subscription allowedUpdates rejected before starting getUpdates.
  client.send({ jsonrpc: "2.0", id: "oos", method: "events/stream", params: { name: EVENT_NAME, arguments: { allowedUpdates: ["edited_message"] } } });

  await client.waitFor((fs) => fs.length >= 8);
  const byId = (id: string) => client.frames.find((f) => f.id === id) as any;
  assert.deepEqual(byId("list").result.events[0].delivery, ["push"]);
  assert.equal(byId("list").result.events[0]._meta, undefined);
  assert.equal(byId("tool-chat").result.structuredContent.title, "Mock Chat");
  for (const reqId of ["rem-res", "rem-col", "rem-pol", "rem-psh"]) {
    assert.deepEqual(byId(reqId).error, { code: -32601, message: "Method not found." });
  }
  assertClosedTerminalError(byId("oos"), "oos", "INVALID_ARGUMENTS", "subscription", false);

  const bot = hub.bots.get(token)!;
  assert.equal(bot.getUpdatesRequests.length, 0, "discovery, tools, and rejected streams must not start getUpdates");

  // 2. Open 10 concurrent streams on 1 Bot instance with overlapping filters.
  const streamSpecs: Array<{ id: string; args: Record<string, unknown> }> = [
    { id: "s1", args: { chatId: 100, allowedUpdates: ["message"], botUsername: "@spoofed", pollIntervalSecs: 60 } },
    { id: "s2", args: { chatIds: [100, 200] } },
    { id: "s3", args: { allowedUpdates: ["callback_query"] } },
    { id: "s4", args: {} },
    { id: "s5", args: { chatId: 200 } },
    { id: "s6", args: { chatId: 300 } },
    { id: "s7", args: { chatIds: [100, 300], allowedUpdates: ["message"] } },
    { id: "s8", args: { chatId: 100 } },
    { id: "s9", args: { allowedUpdates: ["message"] } },
    { id: "s10", args: {} },
  ];
  for (const spec of streamSpecs) {
    client.send({ jsonrpc: "2.0", id: spec.id, method: "events/stream", params: { name: EVENT_NAME, arguments: spec.args } });
  }

  // All 10 emit notifications/events/active while only 1 getUpdates long-poll is held!
  await client.waitFor((fs) => fs.filter((f) => f.method === "notifications/events/active").length === 10);
  await hub.waitForHeldPoll(token);
  assert.equal(bot.getMeCalls, 1);
  assert.equal(bot.getUpdatesRequests.length, 1);
  assert.equal(bot.maxInFlightPolls, 1);
  assert.equal(bot.getUpdatesRequests[0].offset, undefined);
  assert.deepEqual(bot.getUpdatesRequests[0].allowed_updates, ["callback_query", "message"]);
  assert.equal(bot.getUpdatesRequests[0].timeout, 25);

  // 3. Interleave tools/call + ping while delivering cross-filtered updates + duplicate + missing-chat update.
  client.send({ jsonrpc: "2.0", id: "ping-1", method: "ping" });
  client.send({ jsonrpc: "2.0", id: "send-1", method: "tools/call", params: { name: "send_message", arguments: { chatId: 100, text: "hi" } } });

  hub.enqueueScriptedReply(token, {
    status: 200,
    body: {
      ok: true,
      result: [
        // u10: message in chat 100 mentioning @alpha_bot -> matches s1, s2, s4, s7, s8, s9, s10 (7 streams)
        makeTextUpdate(10, 100, "hello @alpha_bot"),
        // duplicate u10 -> deduplicated (0 deliveries)
        makeTextUpdate(10, 100, "duplicate u10"),
        // u11: callback_query in private chat 200 -> matches s2, s3, s4, s5, s10 (5 streams)
        makeCallbackUpdate(11, 200, "pressed", "private"),
        // u12: message missing chat field -> matches only non-chat-filtered streams: s4, s9, s10 (3 streams)
        { update_id: 12, message: { date: Math.floor(Date.now() / 1000), message_id: 120, text: "no chat @spoofed" } },
      ],
    },
  });

  // Total expected event notifications = 7 + 5 + 3 = 15, plus ping-1 and send-1 responses.
  await client.waitFor(
    (fs) =>
      fs.filter((f) => f.method === "notifications/events/event").length === 15 &&
      fs.some((f) => f.id === "ping-1") &&
      fs.some((f) => f.id === "send-1"),
  );
  // Wait for next held poll and verify offset advanced automatically to 13 without any downstream ACK.
  await hub.waitForPollCount(token, 2);
  assert.equal(bot.getUpdatesRequests[1].offset, 13);
  assert.equal(bot.maxInFlightPolls, 1);

  const eventIdsFor = (subId: string) =>
    client.frames
      .filter((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === subId)
      .map((f) => (f.params as any).eventId);

  assert.deepEqual(eventIdsFor("s1"), ["telegram:111000:10"]);
  assert.deepEqual(eventIdsFor("s2"), ["telegram:111000:10", "telegram:111000:11"]);
  assert.deepEqual(eventIdsFor("s3"), ["telegram:111000:11"]);
  assert.deepEqual(eventIdsFor("s4"), ["telegram:111000:10", "telegram:111000:11", "telegram:111000:12"]);
  assert.deepEqual(eventIdsFor("s5"), ["telegram:111000:11"]);
  assert.deepEqual(eventIdsFor("s6"), []);
  assert.deepEqual(eventIdsFor("s7"), ["telegram:111000:10"]);
  assert.deepEqual(eventIdsFor("s8"), ["telegram:111000:10"]);
  assert.deepEqual(eventIdsFor("s9"), ["telegram:111000:10", "telegram:111000:12"]);
  assert.deepEqual(eventIdsFor("s10"), ["telegram:111000:10", "telegram:111000:11", "telegram:111000:12"]);

  // Verify active precedes events for every stream, and wake hints match verified username (not spoofed).
  for (const spec of streamSpecs) {
    const streamFrames = client.frames.filter((f) => (f.params as any)?._meta?.[SUBSCRIPTION_ID_META_KEY] === spec.id);
    assert.equal(streamFrames[0]?.method, "notifications/events/active", spec.id);
  }
  const s1Evt = client.frames.find((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "s1") as any;
  assert.equal(s1Evt.params._meta[INBOX_HINTS_META_KEY].wakeClass, "immediate");
  const s9NoChat = client.frames.find((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "s9" && (f.params as any).eventId === "telegram:111000:12") as any;
  assert.equal(s9NoChat.params._meta[INBOX_HINTS_META_KEY].wakeClass, "windowed");

  // 4. Independent idempotent cancel of s1 -> s1 stops receiving while s8 (same chat 100) still receives u13.
  client.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "s1" } });
  client.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "s1" } });
  client.send({ jsonrpc: "2.0", id: "ping-after-cancel", method: "ping" });
  await client.waitFor((fs) => fs.some((f) => f.id === "ping-after-cancel"));

  hub.enqueueUpdate(token, makeTextUpdate(13, 100, "after s1 cancel"));
  await client.waitFor((fs) => eventIdsFor("s8").includes("telegram:111000:13"));
  assert.deepEqual(eventIdsFor("s1"), ["telegram:111000:10"], "cancelled s1 must receive nothing further");

  // 5. Last-stream exit aborts in-flight long-poll immediately and stops polling.
  await hub.waitForHeldPoll(token);
  const pollsBeforeLastCancel = bot.getUpdatesRequests.length;
  for (const spec of streamSpecs.slice(1)) {
    client.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: spec.id } });
  }
  await hub.waitForAbortedPolls(token, 1);
  await sleep(60);
  assert.equal(bot.getUpdatesRequests.length, pollsBeforeLastCancel, "no new getUpdates after last stream cancelled");

  const code = await client.closeClean();
  assert.equal(code, 0);
  assert.equal(client.stderr, "");
});

test("built stdio: two Bots run as isolated plugin instances and reject cross-Bot cursors", { timeout: 20_000 }, async (t) => {
  const tokenA = "200001:fake-bot-alpha";
  const tokenB = "200002:fake-bot-beta";
  const hub = await startMockBotHub([
    { token: tokenA, botId: 200001, username: "bot_a" },
    { token: tokenB, botId: 200002, username: "bot_b" },
  ]);
  t.after(() => hub.close());

  const clientA = new BuiltStdioClient({ TELEGRAM_API_BASE: hub.baseUrl, TELEGRAM_BOT_TOKEN: tokenA });
  const clientB = new BuiltStdioClient({ TELEGRAM_API_BASE: hub.baseUrl, TELEGRAM_BOT_TOKEN: tokenB });
  t.after(() => { clientA.kill(); clientB.kill(); });

  clientA.send({ jsonrpc: "2.0", id: "a1", method: "events/stream", params: { name: EVENT_NAME, arguments: { chatId: 77 } } });
  clientA.send({ jsonrpc: "2.0", id: "a2", method: "events/stream", params: { name: EVENT_NAME, arguments: {} } });
  clientB.send({ jsonrpc: "2.0", id: "b1", method: "events/stream", params: { name: EVENT_NAME, arguments: { chatId: 77 } } });

  await Promise.all([
    clientA.waitFor((fs) => fs.filter((f) => f.method === "notifications/events/active").length === 2),
    clientB.waitFor((fs) => fs.filter((f) => f.method === "notifications/events/active").length === 1),
    hub.waitForHeldPoll(tokenA),
    hub.waitForHeldPoll(tokenB),
  ]);

  // Same update_id=500 on both bots is delivered independently with distinct bot-scoped eventIds.
  hub.enqueueUpdate(tokenA, makeTextUpdate(500, 77, "from bot A"));
  hub.enqueueUpdate(tokenB, makeTextUpdate(500, 77, "from bot B"));

  await Promise.all([
    clientA.waitFor((fs) => fs.filter((f) => f.method === "notifications/events/event").length === 2),
    clientB.waitFor((fs) => fs.filter((f) => f.method === "notifications/events/event").length === 1),
  ]);

  const evtA = clientA.frames.find((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "a1") as any;
  const evtB = clientB.frames.find((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "b1") as any;
  assert.equal(evtA.params.eventId, "telegram:200001:500");
  assert.equal(evtB.params.eventId, "telegram:200002:500");
  assert.equal(hub.bots.get(tokenA)!.maxInFlightPolls, 1);
  assert.equal(hub.bots.get(tokenB)!.maxInFlightPolls, 1);

  // Cross-Bot cursor swap -> INVALID_CURSOR / subscription (retryable: false).
  clientB.send({
    jsonrpc: "2.0",
    id: "cross-bot",
    method: "events/stream",
    params: { name: EVENT_NAME, arguments: { chatId: 77 }, cursor: evtA.params.cursor },
  });
  await clientB.waitFor((fs) => fs.some((f) => f.id === "cross-bot"));
  assertClosedTerminalError(
    clientB.frames.find((f) => f.id === "cross-bot")!,
    "cross-bot",
    "INVALID_CURSOR",
    "subscription",
    false,
  );

  assert.equal(await clientA.closeClean(), 0);
  assert.equal(await clientB.closeClean(), 0);
});

test("built stdio: slow/overflowing stream terminates with CURSOR_EXPIRED/subscription while sibling stream continues", { timeout: 20_000 }, async (t) => {
  const token = "300001:fake-overflow-bot";
  const hub = await startMockBotHub([{ token, botId: 300001, username: "overflow_bot" }]);
  t.after(() => hub.close());

  const client = new BuiltStdioClient({
    TELEGRAM_API_BASE: hub.baseUrl,
    TELEGRAM_BOT_TOKEN: token,
    TELEGRAM_STREAM_QUEUE_CAPACITY: "3",
  });
  t.after(() => client.kill());

  client.send({ jsonrpc: "2.0", id: "slow-all", method: "events/stream", params: { name: EVENT_NAME, arguments: {} } });
  client.send({ jsonrpc: "2.0", id: "sibling-200", method: "events/stream", params: { name: EVENT_NAME, arguments: { chatId: 200 } } });

  await client.waitFor((fs) => fs.filter((f) => f.method === "notifications/events/active").length === 2);
  await hub.waitForHeldPoll(token);

  // Deliver a single batch of 5 updates (exceeding slow-all queue bound of 3 in one synchronous fan-out):
  // 4 updates for chat 100 overflow slow-all on item 4; item 5 for chat 200 still delivers to sibling-200!
  hub.enqueueScriptedReply(token, {
    status: 200,
    body: {
      ok: true,
      result: [
        makeTextUpdate(1, 100, "burst-1"),
        makeTextUpdate(2, 100, "burst-2"),
        makeTextUpdate(3, 100, "burst-3"),
        makeTextUpdate(4, 100, "burst-4-overflows"),
        makeTextUpdate(5, 200, "sibling-ok-5"),
      ],
    },
  });

  await client.waitFor(
    (fs) =>
      fs.some((f) => f.id === "slow-all" && "error" in f) &&
      fs.some((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "sibling-200" && (f.params as any).eventId === "telegram:300001:5"),
  );

  const terminalIdx = client.frames.findIndex((f) => f.id === "slow-all" && "error" in f);
  assert.ok(terminalIdx >= 0);
  assertClosedTerminalError(client.frames[terminalIdx], "slow-all", "CURSOR_EXPIRED", "subscription", false);

  // Confirm shared loop keeps running for sibling-200 and emits ZERO residual notifications for slow-all.
  await hub.waitForPollCount(token, 2);
  assert.equal(hub.bots.get(token)!.getUpdatesRequests[1].offset, 6);
  hub.enqueueUpdate(token, makeTextUpdate(6, 200, "sibling-ok-6"));
  await client.waitFor(
    (fs) => fs.some((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "sibling-200" && (f.params as any).eventId === "telegram:300001:6"),
  );

  const residualSlow = client.frames
    .slice(terminalIdx + 1)
    .filter((f) => (f.params as any)?._meta?.[SUBSCRIPTION_ID_META_KEY] === "slow-all");
  assert.deepEqual(residualSlow, [], "no residual notifications after terminal overflow error");

  assert.equal(await client.closeClean(), 0);
});

test("built stdio: records sequential offsets without ACK, never skips mid-batch failure, backs off on 429/503, and stops on 409", { timeout: 20_000 }, async (t) => {
  const token = "400001:fake-offset-bot";
  const hub = await startMockBotHub([{ token, botId: 400001, username: "offset_bot" }]);
  t.after(() => hub.close());

  const client = new BuiltStdioClient({
    TELEGRAM_API_BASE: hub.baseUrl,
    TELEGRAM_BOT_TOKEN: token,
    TELEGRAM_BACKOFF_INITIAL_MS: "15",
    TELEGRAM_BACKOFF_MAX_MS: "40",
  });
  t.after(() => client.kill());

  // Script exact poll sequence:
  // 1. [u10, bad_u11, u12] -> delivers u10, stops at bad_u11, next offset = 11 (does NOT skip to 13!)
  // 2. 429 Retry-After: 1 (capped by TELEGRAM_BACKOFF_MAX_MS=40) -> retries offset 11
  // 3. 503 -> backs off, retries offset 11
  // 4. [u11, u12] -> delivers u11 and u12, next offset = 13 (without any downstream ACK)
  // 5. 409 -> stops polling immediately, never calls deleteWebhook, emits GET_UPDATES_CONFLICT
  hub.enqueueScriptedReply(token, {
    status: 200,
    body: {
      ok: true,
      result: [
        makeTextUpdate(10, 42, "good-10"),
        { update_id: -5, message: { chat: { id: 42, type: "private" }, text: "invalid-id" } },
        makeTextUpdate(12, 42, "must-not-run-yet"),
      ],
    },
  });
  hub.enqueueScriptedReply(token, { status: 429, headers: { "retry-after": "1" }, rawBody: "rate limited" });
  hub.enqueueScriptedReply(token, { status: 503, rawBody: "service unavailable" });
  hub.enqueueScriptedReply(token, {
    status: 200,
    body: { ok: true, result: [makeTextUpdate(11, 42, "good-11"), makeTextUpdate(12, 42, "good-12")] },
  });
  hub.enqueueScriptedReply(token, { status: 409, rawBody: "conflict from external consumer" });

  client.send({ jsonrpc: "2.0", id: "off-1", method: "events/stream", params: { name: EVENT_NAME, arguments: {} } });
  await client.waitFor((fs) => fs.some((f) => f.id === "off-1" && "error" in f));
  await sleep(60);

  const bot = hub.bots.get(token)!;
  assert.deepEqual(
    bot.getUpdatesRequests.map((r) => r.offset),
    [undefined, 11, 11, 11, 13],
    "offset must start undefined (never negative), stop at mid-batch failure, retry on 429/503, and advance without ACK",
  );
  assert.equal(bot.maxInFlightPolls, 1);
  assert.equal(bot.deleteWebhookCalls, 0);

  const deliveredIds = client.frames
    .filter((f) => f.method === "notifications/events/event")
    .map((f) => (f.params as any).eventId);
  assert.deepEqual(deliveredIds, ["telegram:400001:10", "telegram:400001:11", "telegram:400001:12"]);

  const conflictFrame = client.frames.find((f) => f.id === "off-1" && "error" in f)!;
  assertClosedTerminalError(conflictFrame, "off-1", "GET_UPDATES_CONFLICT", "host", true);
  assert.equal((conflictFrame.error as any).data.retryAfterMs, 2000);

  assert.equal(await client.closeClean(), 0);
});

test("built stdio: same-epoch catch-up, invalid cursor, restart out-of-window, and best-effort unrecoverable kill window", { timeout: 25_000 }, async (t) => {
  const token = "500001:fake-recovery-bot";
  // Enable real Telegram offset confirmation semantics on the mock Bot API!
  const hub = await startMockBotHub([{ token, botId: 500001, username: "recovery_bot", telegramQueueMode: true }]);
  t.after(() => hub.close());

  const envBase = {
    TELEGRAM_API_BASE: hub.baseUrl,
    TELEGRAM_BOT_TOKEN: token,
    TELEGRAM_LIVE_BUFFER_CAPACITY: "4",
  };

  // --- Phase 1: Same-epoch catch-up, invalid cursor, and ring-buffer out-of-window ---
  const proc1 = new BuiltStdioClient(envBase);
  t.after(() => proc1.kill());

  proc1.send({ jsonrpc: "2.0", id: "live-1", method: "events/stream", params: { name: EVENT_NAME, arguments: { chatId: 100 } } });
  await proc1.waitFor((fs) => fs.some((f) => f.method === "notifications/events/active"));
  await hub.waitForHeldPoll(token);

  hub.enqueueUpdate(token, makeTextUpdate(100, 100, "msg-100"));
  await proc1.waitFor((fs) => fs.some((f) => f.method === "notifications/events/event" && (f.params as any).eventId === "telegram:500001:100"));
  await hub.waitForPollCount(token, 2);

  hub.enqueueUpdate(token, makeTextUpdate(101, 100, "msg-101"));
  await proc1.waitFor((fs) => fs.some((f) => f.method === "notifications/events/event" && (f.params as any).eventId === "telegram:500001:101"));
  await hub.waitForPollCount(token, 3);

  const cursorAfter100 = (proc1.frames.find((f) => f.method === "notifications/events/event" && (f.params as any).eventId === "telegram:500001:100")!.params as any).cursor as string;
  const cursorAfter101 = (proc1.frames.find((f) => f.method === "notifications/events/event" && (f.params as any).eventId === "telegram:500001:101")!.params as any).cursor as string;

  // Same-epoch catch-up from cursorAfter100 -> replays 101 then catches live 102 without skips or duplicates!
  proc1.send({ jsonrpc: "2.0", id: "resume-1", method: "events/stream", params: { name: EVENT_NAME, arguments: { chatId: 100 }, cursor: cursorAfter100 } });
  await proc1.waitFor((fs) => fs.some((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "resume-1" && (f.params as any).eventId === "telegram:500001:101"));

  hub.enqueueUpdate(token, makeTextUpdate(102, 100, "msg-102"));
  await proc1.waitFor((fs) => fs.some((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "resume-1" && (f.params as any).eventId === "telegram:500001:102"));
  const resumedIds = proc1.frames
    .filter((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "resume-1")
    .map((f) => (f.params as any).eventId);
  assert.deepEqual(resumedIds, ["telegram:500001:101", "telegram:500001:102"]);

  // Invalid / malformed / cross-filter cursors -> INVALID_CURSOR / subscription
  proc1.send({ jsonrpc: "2.0", id: "bad-cur", method: "events/stream", params: { name: EVENT_NAME, arguments: { chatId: 100 }, cursor: "not-a-valid-cursor" } });
  proc1.send({ jsonrpc: "2.0", id: "cross-filter", method: "events/stream", params: { name: EVENT_NAME, arguments: { chatId: 999 }, cursor: cursorAfter100 } });
  await proc1.waitFor((fs) => fs.some((f) => f.id === "bad-cur") && fs.some((f) => f.id === "cross-filter"));
  assertClosedTerminalError(proc1.frames.find((f) => f.id === "bad-cur")!, "bad-cur", "INVALID_CURSOR", "subscription", false);
  assertClosedTerminalError(proc1.frames.find((f) => f.id === "cross-filter")!, "cross-filter", "INVALID_CURSOR", "subscription", false);

  // Evict 100 from 4-entry ring buffer by delivering 103, 104, 105 -> cursorAfter100 is now out-of-window!
  for (const id of [103, 104, 105]) {
    await hub.waitForHeldPoll(token);
    hub.enqueueUpdate(token, makeTextUpdate(id, 100, `msg-${id}`));
    await proc1.waitFor((fs) => fs.some((f) => f.method === "notifications/events/event" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "live-1" && (f.params as any).eventId === `telegram:500001:${id}`));
  }
  proc1.send({ jsonrpc: "2.0", id: "oob-cur", method: "events/stream", params: { name: EVENT_NAME, arguments: { chatId: 100 }, cursor: cursorAfter100 } });
  await proc1.waitFor((fs) => fs.some((f) => f.id === "oob-cur"));
  assertClosedTerminalError(proc1.frames.find((f) => f.id === "oob-cur")!, "oob-cur", "CURSOR_EXPIRED", "stream", false);

  // --- Phase 2: Best-effort unrecoverable window (upstream confirmed, host has NOT committed) ---
  // Wait for held poll, deliver u106, wait until plugin sends NEXT getUpdates with offset=107
  // (confirming & discarding u106 on the Telegram mock!), then SIGKILL plugin before host commits u106.
  const bot = hub.bots.get(token)!;
  await hub.waitForHeldPoll(token);
  const pollsBefore106 = bot.getUpdatesRequests.length;
  hub.enqueueUpdate(token, makeTextUpdate(106, 100, "confirmed-before-crash-106"));
  await proc1.waitFor((fs) => fs.some((f) => f.method === "notifications/events/event" && (f.params as any).eventId === "telegram:500001:106"));
  await hub.waitForPollCount(token, pollsBefore106 + 1);
  assert.equal(bot.getUpdatesRequests.at(-1)!.offset, 107, "plugin advances offset to 107 without waiting for host commit");
  assert.equal(bot.confirmedBelowOffset, 107, "mock Telegram has permanently confirmed & discarded u106");

  // Simulate crash after upstream confirmation and before host durable commit:
  proc1.kill();
  await once(proc1.child, "exit");

  // Restart fresh plugin instance:
  // 1) Old cursor from previous process fails closed with CURSOR_EXPIRED / stream (never silently skips!).
  // 2) Reopening with cursor: null only sees subsequent u107 — u106 is permanently unrecoverable (best-effort!).
  const proc2 = new BuiltStdioClient(envBase);
  t.after(() => proc2.kill());

  proc2.send({ jsonrpc: "2.0", id: "restart-cur", method: "events/stream", params: { name: EVENT_NAME, arguments: { chatId: 100 }, cursor: cursorAfter101 } });
  await proc2.waitFor((fs) => fs.some((f) => f.id === "restart-cur"));
  assertClosedTerminalError(proc2.frames.find((f) => f.id === "restart-cur")!, "restart-cur", "CURSOR_EXPIRED", "stream", false);

  proc2.send({ jsonrpc: "2.0", id: "fresh-after-crash", method: "events/stream", params: { name: EVENT_NAME, arguments: { chatId: 100 }, cursor: null } });
  await proc2.waitFor((fs) => fs.some((f) => f.method === "notifications/events/active" && (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "fresh-after-crash"));
  await hub.waitForHeldPoll(token);
  assert.equal(bot.getUpdatesRequests.at(-1)!.offset, undefined, "new loop starts without negative offset");

  hub.enqueueUpdate(token, makeTextUpdate(107, 100, "after-crash-107"));
  await proc2.waitFor((fs) => fs.some((f) => f.method === "notifications/events/event" && (f.params as any).eventId === "telegram:500001:107"));

  const postRestartEventIds = proc2.frames
    .filter((f) => f.method === "notifications/events/event")
    .map((f) => (f.params as any).eventId);
  // Best-effort guarantee: u106 was confirmed to Telegram prior to crash and is NOT redelivered.
  assert.deepEqual(postRestartEventIds, ["telegram:500001:107"]);

  assert.equal(await proc2.closeClean(), 0);
});

test("built stdio: broken stdout pipe (EPIPE) with an active stream aborts in-flight getUpdates and exits 0", { timeout: 20_000 }, async (t) => {
  const token = "600001:fake-epipe-bot";
  const hub = await startMockBotHub([{ token, botId: 600001, username: "epipe_bot" }]);
  t.after(() => hub.close());

  const client = new BuiltStdioClient({
    TELEGRAM_API_BASE: hub.baseUrl,
    TELEGRAM_BOT_TOKEN: token,
  });
  t.after(() => client.kill());

  client.send({ jsonrpc: "2.0", id: "epipe-1", method: "events/stream", params: { name: EVENT_NAME, arguments: {} } });
  await client.waitFor((fs) => fs.some((f) => f.method === "notifications/events/active"));
  await hub.waitForHeldPoll(token);

  // Drop reader side of stdout while a long-poll getUpdates is in flight, then trigger an event write.
  client.child.stdout.destroy();
  hub.enqueueUpdate(token, makeTextUpdate(601, 42, "hits broken stdout"));
  client.child.stdin.end();

  const [code] = await Promise.race([
    once(client.child, "exit") as Promise<[number | null, NodeJS.Signals | null]>,
    new Promise<never>((_r, reject) => setTimeout(() => reject(new Error("server did not exit after EPIPE")), 10_000)),
  ]);
  assert.equal(code, 0, "server must exit cleanly with code 0 on stdout EPIPE during active stream");
  assert.ok(!client.stderr.includes("EPIPE"));
  assert.ok(!client.stderr.includes(token));
});

test("built stdio contract: terminal errors use original events/stream request id with closed error.data and emit no /error or /terminated notifications", { timeout: 20_000 }, async (t) => {
  const token = "700001:fake-contract-bot";
  const hub = await startMockBotHub([{ token, botId: 700001, username: "contract_bot" }]);
  t.after(() => hub.close());

  const client = new BuiltStdioClient({
    TELEGRAM_API_BASE: hub.baseUrl,
    TELEGRAM_BOT_TOKEN: token,
    TELEGRAM_STREAM_QUEUE_CAPACITY: "1",
  });
  t.after(() => client.kill());

  // 1. Opening rejection (INVALID_CURSOR / subscription, retryable: false).
  client.send({ jsonrpc: "2.0", id: "open-invalid", method: "events/stream", params: { name: EVENT_NAME, arguments: {}, cursor: "bad!" } });
  await client.waitFor((fs) => fs.some((f) => f.id === "open-invalid"));
  const openInvalid = client.frames.find((f) => f.id === "open-invalid")!;
  assertClosedTerminalError(openInvalid, "open-invalid", "INVALID_CURSOR", "subscription", false);
  assert.deepEqual(Object.keys((openInvalid.error as any).data).sort(), ["code", "retryable", "schemaVersion", "scope"]);

  // 2. Active-stream single-stream overflow termination (CURSOR_EXPIRED / subscription, retryable: false),
  // followed by fatal host auth error on sibling stream (AUTHENTICATION_FAILED / host, retryable: false).
  client.send({ jsonrpc: "2.0", id: "active-overflow", method: "events/stream", params: { name: EVENT_NAME, arguments: {} } });
  client.send({ jsonrpc: "2.0", id: "active-sibling", method: "events/stream", params: { name: EVENT_NAME, arguments: { chatId: 999 } } });
  await client.waitFor((fs) => fs.filter((f) => f.method === "notifications/events/active").length === 2);
  await hub.waitForHeldPoll(token);

  hub.enqueueScriptedReply(token, {
    status: 200,
    body: {
      ok: true,
      result: [
        makeTextUpdate(701, 100, "fills-queue-1"),
        makeTextUpdate(702, 100, "overflows-active-overflow"),
      ],
    },
  });
  hub.enqueueScriptedReply(token, { status: 401, rawBody: "revoked" });

  await client.waitFor(
    (fs) =>
      fs.some((f) => f.id === "active-overflow" && "error" in f) &&
      fs.some((f) => f.id === "active-sibling" && "error" in f),
  );

  const overflowErr = client.frames.find((f) => f.id === "active-overflow" && "error" in f)!;
  assertClosedTerminalError(overflowErr, "active-overflow", "CURSOR_EXPIRED", "subscription", false);
  assert.deepEqual(Object.keys((overflowErr.error as any).data).sort(), ["code", "retryable", "schemaVersion", "scope"]);

  const authErr = client.frames.find((f) => f.id === "active-sibling" && "error" in f)!;
  assertClosedTerminalError(authErr, "active-sibling", "AUTHENTICATION_FAILED", "host", false);
  assert.deepEqual(Object.keys((authErr.error as any).data).sort(), ["code", "retryable", "schemaVersion", "scope"]);

  // Contract invariant (#379/#382): only active/event/heartbeat notifications exist;
  // never emit notifications/events/error or notifications/events/terminated.
  const forbiddenMethods = client.frames
    .map((f) => f.method)
    .filter((m) => m === "notifications/events/error" || m === "notifications/events/terminated");
  assert.deepEqual(forbiddenMethods, []);

  assert.equal(await client.closeClean(), 0);
});
