import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createSign, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { TelegramBotApi, type RecordValue } from "../src/bot_api";
import { EVENT_NAME, SUBSCRIPTION_ID_META_KEY } from "../src/events";
import { AttachmentStore } from "../src/files";
import {
  createHttpsOrderSourceTransport,
  parsePreCheckoutOrderSourceConfig,
  PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV,
  PRE_CHECKOUT_ORDER_SOURCE_URL_ENV,
  PreCheckoutAutoResponder,
  type PreCheckoutAuditEntry,
  type PreCheckoutOrderSourceTransport,
} from "../src/pre_checkout";
import { createServer } from "../src/server";

const pluginRoot = resolve(__dirname, "..");
const BUILT_SERVER = resolve(__dirname, "..", "dist", "src", "server.js");
const TOKEN = "123456:fake-test-telegram-token";
const ORDER_SOURCE_TOKEN = "readonly-order-source-secret-999";
const ORDER_SOURCE_URL = "https://orders.example.invalid/v1/pre-checkout/lookup";
const BASE_ENV: NodeJS.ProcessEnv = {
  TELEGRAM_BOT_TOKEN: TOKEN,
  TELEGRAM_API_BASE: "http://localhost:3415/bot-api/",
};
const AUTO_ENV: NodeJS.ProcessEnv = {
  ...BASE_ENV,
  [PRE_CHECKOUT_ORDER_SOURCE_URL_ENV]: ORDER_SOURCE_URL,
  [PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV]: ORDER_SOURCE_TOKEN,
};
const BOT_ME = { id: 123456, is_bot: true, username: "PayDemoBot", first_name: "Pay Demo" };
const fixtures = JSON.parse(readFileSync(join(pluginRoot, "test/fixtures/payment-updates.json"), "utf8"));

const rpc = (method: string, params: RecordValue = {}, id: string | number = 1) => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
});

// ---------------------------------------------------------------------------
// Deterministic virtual clock & timer controller
// ---------------------------------------------------------------------------

interface ScheduledTask {
  id: number;
  runAt: number;
  fn: () => void;
  cancelled: boolean;
}

class VirtualClock {
  monotonicMs: number;
  wallMs: number;
  private nextId = 1;
  private readonly tasks: ScheduledTask[] = [];

  constructor(initialMonotonicMs = 10_000, initialWallMs = 1_800_000_000_000) {
    this.monotonicMs = initialMonotonicMs;
    this.wallMs = initialWallMs;
  }

  readonly monotonicNow = (): number => this.monotonicMs;
  readonly wallNow = (): number => this.wallMs;

  readonly scheduleTimeout = (fn: () => void, ms: number): number => {
    const id = this.nextId++;
    this.tasks.push({
      id,
      runAt: this.monotonicMs + Math.max(0, ms),
      fn,
      cancelled: false,
    });
    return id;
  };

  readonly clearScheduledTimeout = (handle: unknown): void => {
    const task = this.tasks.find((item) => item.id === handle);
    if (task) task.cancelled = true;
  };

  async advance(deltaMs: number): Promise<void> {
    const targetMono = this.monotonicMs + deltaMs;
    while (true) {
      let next: ScheduledTask | undefined;
      for (const task of this.tasks) {
        if (task.cancelled || task.runAt > targetMono) continue;
        if (!next || task.runAt < next.runAt || (task.runAt === next.runAt && task.id < next.id)) {
          next = task;
        }
      }
      if (!next) break;
      next.cancelled = true;
      const step = Math.max(0, next.runAt - this.monotonicMs);
      this.monotonicMs += step;
      this.wallMs += step;
      next.fn();
      await flushMicrotasks();
    }
    const remaining = Math.max(0, targetMono - this.monotonicMs);
    this.monotonicMs += remaining;
    this.wallMs += remaining;
    await flushMicrotasks();
  }
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

// ---------------------------------------------------------------------------
// Zero-dependency self-signed X.509 v3 certificate generator for offline TLS tests
// ---------------------------------------------------------------------------

function derLen(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(parts: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(parts));
}

function derSet(parts: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(parts));
}

function derInt(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0 && (bytes[start + 1]! & 0x80) === 0) {
    start++;
  }
  const trimmed = bytes.subarray(start);
  const content = (trimmed[0]! & 0x80) !== 0 ? Buffer.concat([Buffer.from([0x00]), trimmed]) : trimmed;
  return derTag(0x02, content);
}

function derOid(oid: string): Buffer {
  const parts = oid.split(".").map(Number);
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i]!;
    const encoded: number[] = [val & 0x7f];
    val >>= 7;
    while (val > 0) {
      encoded.unshift((val & 0x7f) | 0x80);
      val >>= 7;
    }
    out.push(...encoded);
  }
  return derTag(0x06, Buffer.from(out));
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}

function derGeneralizedTime(utcString: string): Buffer {
  return derTag(0x18, Buffer.from(utcString, "ascii"));
}

function createSelfSignedLocalhostCert(): { certPem: string; keyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const sigAlg = derSeq([derOid("1.2.840.10045.4.3.2")]); // ecdsa-with-SHA256
  const cnAttr = derSeq([derOid("2.5.4.3"), derTag(0x0c, Buffer.from("localhost", "utf8"))]);
  const name = derSeq([derSet([cnAttr])]);
  const validity = derSeq([
    derGeneralizedTime("20200101000000Z"),
    derGeneralizedTime("20990101000000Z"),
  ]);
  const basicConstraintsExt = derSeq([
    derOid("2.5.29.19"),
    derTag(0x01, Buffer.from([0xff])),
    derTag(0x04, derSeq([derTag(0x01, Buffer.from([0xff]))])),
  ]);
  const sanValue = derSeq([
    derTag(0x82, Buffer.from("localhost", "ascii")),
    derTag(0x87, Buffer.from([127, 0, 0, 1])),
  ]);
  const sanExt = derSeq([
    derOid("2.5.29.17"),
    derTag(0x04, sanValue),
  ]);
  const extensions = derTag(0xa3, derSeq([basicConstraintsExt, sanExt]));
  const tbs = derSeq([
    derTag(0xa0, derInt(Buffer.from([2]))), // v3
    derInt(Buffer.from([0x01, 0x02, 0x03, 0x04])),
    sigAlg,
    name,
    validity,
    name,
    spki,
    extensions,
  ]);

  const signer = createSign("sha256");
  signer.update(tbs);
  const signature = signer.sign(privateKey);
  const certDer = derSeq([tbs, sigAlg, derBitString(signature)]);
  const b64 = certDer.toString("base64").match(/.{1,64}/g)!.join("\n");
  return {
    certPem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
    keyPem: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
  };
}

function makePreCheckoutUpdate(
  updateId: number,
  overrides: Partial<{
    id: string;
    fromId: number;
    currency: string;
    totalAmount: number;
    invoicePayload: string;
    shippingOptionId: string;
    orderInfo: RecordValue;
  }> = {},
): RecordValue {
  return {
    update_id: updateId,
    pre_checkout_query: {
      id: overrides.id ?? `pcq_${updateId}`,
      from: {
        id: overrides.fromId ?? 42,
        is_bot: false,
        first_name: "SecretBuyerName",
      },
      currency: overrides.currency ?? "XTR",
      total_amount: overrides.totalAmount ?? 250,
      invoice_payload: overrides.invoicePayload ?? `order:stars-${updateId}`,
      ...(overrides.shippingOptionId === undefined ? {} : { shipping_option_id: overrides.shippingOptionId }),
      ...(overrides.orderInfo === undefined ? {} : { order_info: overrides.orderInfo }),
    },
  };
}

function makeMessageUpdate(updateId: number, chatId: number, text: string): RecordValue {
  return {
    update_id: updateId,
    message: {
      message_id: updateId * 10,
      date: 1_767_000_000,
      chat: { id: chatId, type: "private" },
      text,
    },
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition.");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// ---------------------------------------------------------------------------
// 1. Config validation & manual mode preservation
// ---------------------------------------------------------------------------

test("pre-checkout config validation fails closed on partial/invalid configs and preserves manual mode when unset", async () => {
  // Unset -> manual mode (null)
  assert.equal(parsePreCheckoutOrderSourceConfig(BASE_ENV), null);

  const invalidCases: Array<{ label: string; env: NodeJS.ProcessEnv }> = [
    { label: "url without token", env: { ...BASE_ENV, [PRE_CHECKOUT_ORDER_SOURCE_URL_ENV]: ORDER_SOURCE_URL } },
    { label: "token without url", env: { ...BASE_ENV, [PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV]: ORDER_SOURCE_TOKEN } },
    { label: "empty url", env: { ...BASE_ENV, [PRE_CHECKOUT_ORDER_SOURCE_URL_ENV]: "", [PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV]: ORDER_SOURCE_TOKEN } },
    { label: "whitespace url", env: { ...BASE_ENV, [PRE_CHECKOUT_ORDER_SOURCE_URL_ENV]: ` ${ORDER_SOURCE_URL} `, [PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV]: ORDER_SOURCE_TOKEN } },
    { label: "http url rejected", env: { ...BASE_ENV, [PRE_CHECKOUT_ORDER_SOURCE_URL_ENV]: "http://127.0.0.1:8443/check", [PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV]: ORDER_SOURCE_TOKEN } },
    { label: "embedded credentials rejected", env: { ...BASE_ENV, [PRE_CHECKOUT_ORDER_SOURCE_URL_ENV]: "https://user:pass@orders.example.invalid/check", [PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV]: ORDER_SOURCE_TOKEN } },
    { label: "embedded username rejected", env: { ...BASE_ENV, [PRE_CHECKOUT_ORDER_SOURCE_URL_ENV]: "https://user@orders.example.invalid/check", [PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV]: ORDER_SOURCE_TOKEN } },
    { label: "fragment rejected", env: { ...BASE_ENV, [PRE_CHECKOUT_ORDER_SOURCE_URL_ENV]: "https://orders.example.invalid/check#frag", [PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV]: ORDER_SOURCE_TOKEN } },
    { label: "malformed url rejected", env: { ...BASE_ENV, [PRE_CHECKOUT_ORDER_SOURCE_URL_ENV]: "not-a-url", [PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV]: ORDER_SOURCE_TOKEN } },
    { label: "empty token rejected", env: { ...BASE_ENV, [PRE_CHECKOUT_ORDER_SOURCE_URL_ENV]: ORDER_SOURCE_URL, [PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV]: "" } },
    { label: "control char in token", env: { ...BASE_ENV, [PRE_CHECKOUT_ORDER_SOURCE_URL_ENV]: ORDER_SOURCE_URL, [PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV]: "secret\r\nheader" } },
    { label: "token reusing TELEGRAM_BOT_TOKEN", env: { ...BASE_ENV, [PRE_CHECKOUT_ORDER_SOURCE_URL_ENV]: ORDER_SOURCE_URL, [PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV]: TOKEN } },
  ];

  for (const { label, env } of invalidCases) {
    let networkCalls = 0;
    const server = createServer(
      () => new TelegramBotApi(env, async () => {
        networkCalls++;
        return assert.fail(`must not make network calls for invalid config (${label})`);
      }),
      () => new AttachmentStore(env),
      { longPollTimeoutSecs: 0 },
      { env },
    );
    try {
      // Discovery still succeeds
      const disc = await server.handle(rpc("server/discover"));
      assert.equal(disc?.error, undefined, `discover should still work (${label})`);

      // events/stream fails closed with host INVALID_ARGUMENTS without leaking secrets/URLs
      const streamRes = await server.handle(
        rpc("events/stream", { name: EVENT_NAME, arguments: { allowedUpdates: ["pre_checkout_query"] } }, "s1"),
      );
      assert.ok(streamRes?.error, `events/stream must fail for ${label}`);
      assert.equal(streamRes.error.data?.code, "INVALID_ARGUMENTS");
      assert.equal(streamRes.error.data?.scope, "host");
      assert.equal(streamRes.error.data?.retryable, false);
      assert.ok(!streamRes.error.message.includes(ORDER_SOURCE_TOKEN));
      assert.ok(!streamRes.error.message.includes(TOKEN));
      assert.ok(!streamRes.error.message.includes("user:pass"));

      // manual answer_pre_checkout_query also fails closed with zero network calls
      const toolRes = await server.handle(
        rpc("tools/call", {
          name: "answer_pre_checkout_query",
          arguments: { preCheckoutQueryId: "pcq_1", ok: true },
        }),
      );
      assert.equal((toolRes?.result as any)?.isError, true, `manual answer must fail for ${label}`);
      assert.equal(networkCalls, 0, `no network traffic allowed for ${label}`);
    } finally {
      server.close();
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Single-responder exclusivity & manual mode unchanged
// ---------------------------------------------------------------------------

test("configured instance exclusively owns answerPreCheckoutQuery and blocks manual tool without outbound calls; unconfigured keeps manual mode", async () => {
  let telegramCalls = 0;
  let orderSourceCalls = 0;

  const autoServer = createServer(
    () => new TelegramBotApi(AUTO_ENV, async () => {
      telegramCalls++;
      return Response.json({ ok: true, result: true });
    }),
    () => new AttachmentStore(AUTO_ENV),
    {
      longPollTimeoutSecs: 0,
      preCheckout: {
        orderSourceTransport: async () => {
          orderSourceCalls++;
          return { status: 200, bodyText: "{}" };
        },
      },
    },
    { env: AUTO_ENV },
  );

  try {
    // Manual answer_pre_checkout_query must fail explicitly with zero outbound requests
    const manualRes = await autoServer.handle(
      rpc("tools/call", {
        name: "answer_pre_checkout_query",
        arguments: { preCheckoutQueryId: "pcq_manual_1", ok: true },
      }),
    );
    assert.equal(manualRes?.error, undefined);
    assert.equal((manualRes?.result as any).isError, true);
    assert.match((manualRes?.result as any).content[0].text, /automatic pre-checkout/i);
    assert.equal(telegramCalls, 0);
    assert.equal(orderSourceCalls, 0);

    // Other tools (e.g. get_my_star_balance) still work normally
    const balanceRes = await autoServer.handle(rpc("tools/call", { name: "get_my_star_balance" }));
    assert.equal((balanceRes?.result as any).isError, undefined);
    assert.equal(telegramCalls, 1);
  } finally {
    autoServer.close();
  }

  // Unconfigured instance (only TELEGRAM_BOT_TOKEN) keeps manual mode and never auto-answers
  const manualTelegramCalls: Array<{ method: string; body: RecordValue }> = [];
  const manualBatches: unknown[][] = [[fixtures.preCheckoutQueryStars]];
  let pollIdx = 0;
  const frames: RecordValue[] = [];
  const manualServer = createServer(
    () =>
      new TelegramBotApi(BASE_ENV, async (url, init) => {
        const method = String(url).split("/").at(-1)!;
        const body = JSON.parse(String(init?.body)) as RecordValue;
        if (method === "getMe") return Response.json({ ok: true, result: BOT_ME });
        if (method === "getUpdates") {
          const batch = manualBatches[pollIdx++];
          if (batch) return Response.json({ ok: true, result: batch });
          return new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
          });
        }
        manualTelegramCalls.push({ method, body });
        return Response.json({ ok: true, result: true });
      }),
    () => new AttachmentStore(BASE_ENV),
    { longPollTimeoutSecs: 0 },
    { env: BASE_ENV, onStreamFrame: (f) => frames.push(f) },
  );

  try {
    assert.equal(
      await manualServer.handle(
        rpc("events/stream", { name: EVENT_NAME, arguments: { allowedUpdates: ["pre_checkout_query"] } }, "pay"),
      ),
      null,
    );
    await waitUntil(() => frames.some((f) => f.method === "notifications/events/event"));
    assert.equal(manualTelegramCalls.length, 0, "unconfigured instance must not auto-answer");

    const manualAnswer = await manualServer.handle(
      rpc("tools/call", {
        name: "answer_pre_checkout_query",
        arguments: { preCheckoutQueryId: "pcq_sanitized_stars_001", ok: true },
      }),
    );
    assert.equal((manualAnswer?.result as any).isError, undefined);
    assert.equal(manualTelegramCalls.length, 1);
    assert.equal(manualTelegramCalls[0]!.method, "answerPreCheckoutQuery");
  } finally {
    manualServer.close();
  }
});

// ---------------------------------------------------------------------------
// 3. Subscription eligibility, multi-subscription dedupe, cancel drain, replay isolation
// ---------------------------------------------------------------------------

test("subscription eligibility, multi-subscription single answer, last-eligible cancellation drain, and ring-buffer replay isolation", async () => {
  const clock = new VirtualClock();
  const audits: PreCheckoutAuditEntry[] = [];
  const answerCalls: RecordValue[] = [];
  const lookupCalls: Array<{ body: RecordValue; headers: Readonly<Record<string, string>> }> = [];
  const frames: RecordValue[] = [];

  let releaseInFlightLookup: (() => void) | undefined;
  let holdNextLookup = false;

  const pendingBatches: unknown[][] = [];
  let heldPollResolve: ((batch: unknown[]) => void) | undefined;

  const pushBatch = (batch: unknown[]) => {
    if (heldPollResolve) {
      const resolve = heldPollResolve;
      heldPollResolve = undefined;
      resolve(batch);
    } else {
      pendingBatches.push(batch);
    }
  };

  const envWithInstallScope: NodeJS.ProcessEnv = {
    ...AUTO_ENV,
    TELEGRAM_ALLOWED_UPDATES: "message,pre_checkout_query,shipping_query",
  };

  const server = createServer(
    () =>
      new TelegramBotApi(envWithInstallScope, async (url, init) => {
        const method = String(url).split("/").at(-1)!;
        const body = JSON.parse(String(init?.body)) as RecordValue;
        if (method === "getMe") return Response.json({ ok: true, result: BOT_ME });
        if (method === "getUpdates") {
          const next = pendingBatches.shift();
          if (next) return Response.json({ ok: true, result: next });
          return new Promise<Response>((resolve, reject) => {
            heldPollResolve = (batch) => resolve(Response.json({ ok: true, result: batch }));
            init?.signal?.addEventListener("abort", () => {
              heldPollResolve = undefined;
              reject(new DOMException("aborted", "AbortError"));
            });
          });
        }
        if (method === "answerPreCheckoutQuery") {
          answerCalls.push(body);
          return Response.json({ ok: true, result: true });
        }
        return assert.fail(`Unexpected method: ${method}`);
      }),
    () => new AttachmentStore(envWithInstallScope),
    {
      longPollTimeoutSecs: 0,
      now: clock.wallNow,
      preCheckout: {
        monotonicNow: clock.monotonicNow,
        wallNow: clock.wallNow,
        scheduleTimeout: clock.scheduleTimeout,
        clearScheduledTimeout: clock.clearScheduledTimeout,
        onAuditLog: (entry) => audits.push(entry),
        orderSourceTransport: async (req) => {
          const parsed = JSON.parse(req.body) as RecordValue;
          lookupCalls.push({ body: parsed, headers: req.headers });
          if (holdNextLookup) {
            holdNextLookup = false;
            await new Promise<void>((resolve) => {
              releaseInFlightLookup = resolve;
            });
          }
          return {
            status: 200,
            bodyText: JSON.stringify({
              botId: "123456",
              environment: "localhost:3415/bot-api",
              invoicePayload: parsed.invoicePayload,
              status: "pending",
              expectedUserId: 42,
              currency: "XTR",
              amount: 250,
              expiresAtMs: clock.wallNow() + 60_000,
            }),
          };
        },
      },
    },
    { env: envWithInstallScope, onStreamFrame: (f) => frames.push(f) },
  );

  try {
    // No stream open -> polling has NOT self-started
    assert.equal(server.diagnostics(), null);

    // Open INELIGIBLE streams only:
    // 1) omitted allowedUpdates (even though TELEGRAM_ALLOWED_UPDATES includes pre_checkout_query)
    // 2) chat-scoped stream listing pre_checkout_query
    // 3) bot-level stream not listing pre_checkout_query
    await server.handle(rpc("events/stream", { name: EVENT_NAME, arguments: {} }, "catch-all"));
    await server.handle(
      rpc("events/stream", { name: EVENT_NAME, arguments: { chatId: 42, allowedUpdates: ["pre_checkout_query"] } }, "chat-scoped"),
    );
    await server.handle(
      rpc("events/stream", { name: EVENT_NAME, arguments: { allowedUpdates: ["message", "shipping_query"] } }, "non-pcq"),
    );
    assert.equal(server.diagnostics()?.preCheckoutEligibleStreams, 0);

    pushBatch([makePreCheckoutUpdate(1001, { id: "pcq_no_eligible" })]);
    await waitUntil(() => frames.some((f) => f.method === "notifications/events/event" && (f.params as any).data.updateId === 1001));
    await server.waitForPreCheckoutIdle();
    assert.equal(lookupCalls.length, 0, "must not auto-answer without an eligible payment subscription");
    assert.equal(answerCalls.length, 0);

    // Open TWO eligible payment subscriptions (no chatId, explicitly listing pre_checkout_query)
    await server.handle(
      rpc("events/stream", { name: EVENT_NAME, arguments: { allowedUpdates: ["pre_checkout_query"] } }, "pay-1"),
    );
    await server.handle(
      rpc("events/stream", { name: EVENT_NAME, arguments: { allowedUpdates: ["shipping_query", "pre_checkout_query"] } }, "pay-2"),
    );
    assert.equal(server.diagnostics()?.preCheckoutEligibleStreams, 2);

    const activePay1 = frames.find(
      (f) => f.method === "notifications/events/active" && (f.params as any)?._meta?.[SUBSCRIPTION_ID_META_KEY] === "pay-1",
    );
    const cursorBeforeLive = (activePay1?.params as any).cursor as string;

    // Deliver live pre_checkout_query -> BOTH eligible streams get event, yet answered ONCE
    pushBatch([makePreCheckoutUpdate(1002, { id: "pcq_multi_sub", invoicePayload: "order:multi-1" })]);
    await waitUntil(
      () =>
        frames.filter(
          (f) =>
            f.method === "notifications/events/event" &&
            (f.params as any).data.updateId === 1002 &&
            ["pay-1", "pay-2"].includes((f.params as any)._meta[SUBSCRIPTION_ID_META_KEY]),
        ).length === 2,
    );
    await server.waitForPreCheckoutIdle();
    assert.equal(lookupCalls.length, 1);
    assert.equal(answerCalls.length, 1);
    assert.deepEqual(answerCalls[0], { pre_checkout_query_id: "pcq_multi_sub", ok: true });

    // Ring-buffer replay on reconnect cursor MUST NOT trigger auto-answer again
    await server.handle(
      rpc(
        "events/stream",
        {
          name: EVENT_NAME,
          arguments: { allowedUpdates: ["pre_checkout_query"] },
          cursor: cursorBeforeLive,
        },
        "pay-replay",
      ),
    );
    await waitUntil(() =>
      frames.some(
        (f) =>
          f.method === "notifications/events/event" &&
          (f.params as any).data.updateId === 1002 &&
          (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "pay-replay",
      ),
    );
    await server.waitForPreCheckoutIdle();
    assert.equal(lookupCalls.length, 1, "replayed pre_checkout_query must not re-query order source");
    assert.equal(answerCalls.length, 1, "replayed pre_checkout_query must not re-answer Telegram");

    // Cancel pay-1 and pay-replay; pay-2 still active -> still accepts new queries
    await server.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "pay-1" } });
    await server.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "pay-replay" } });
    assert.equal(server.diagnostics()?.preCheckoutEligibleStreams, 1);

    // Start an in-flight query, then cancel the LAST eligible subscription (pay-2) while lookup is still in flight
    holdNextLookup = true;
    pushBatch([makePreCheckoutUpdate(1003, { id: "pcq_inflight_on_cancel", invoicePayload: "order:inflight-1" })]);
    await waitUntil(() => lookupCalls.length === 2);

    // Cancel pay-2 (last eligible stream; non-eligible streams remain active)
    await server.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "pay-2" } });
    assert.equal(server.diagnostics()?.preCheckoutEligibleStreams, 0);

    // New query after last eligible stream cancelled must NOT be accepted
    pushBatch([makePreCheckoutUpdate(1004, { id: "pcq_after_cancel", invoicePayload: "order:after-cancel" })]);
    await waitUntil(() => frames.some((f) => f.method === "notifications/events/event" && (f.params as any).data.updateId === 1004));
    assert.equal(lookupCalls.length, 2, "must not accept new queries after last eligible stream cancels");

    // Release the already-accepted in-flight query -> MUST finish cleanly within original budget!
    releaseInFlightLookup!();
    await server.waitForPreCheckoutIdle();
    assert.equal(answerCalls.length, 2);
    assert.deepEqual(answerCalls[1], { pre_checkout_query_id: "pcq_inflight_on_cancel", ok: true });
    assert.equal(audits.at(-1)?.sendOutcome, "sent");

    // Cancel all remaining streams (stops epoch and clears seenIds), reopen eligible payment stream,
    // and re-deliver pcq_multi_sub within 60s -> MUST still be deduplicated across epochs!
    await server.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "catch-all" } });
    await server.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "chat-scoped" } });
    await server.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "non-pcq" } });
    assert.equal(server.diagnostics()?.epoch, null);

    await server.handle(
      rpc("events/stream", { name: EVENT_NAME, arguments: { allowedUpdates: ["pre_checkout_query"] } }, "pay-new-epoch"),
    );
    pushBatch([makePreCheckoutUpdate(1002, { id: "pcq_multi_sub", invoicePayload: "order:multi-1" })]);
    await waitUntil(() =>
      frames.some(
        (f) =>
          f.method === "notifications/events/event" &&
          (f.params as any).data.updateId === 1002 &&
          (f.params as any)._meta[SUBSCRIPTION_ID_META_KEY] === "pay-new-epoch",
      ),
    );
    await server.waitForPreCheckoutIdle();
    assert.equal(lookupCalls.length, 2, "cross-epoch redelivery within 60s must stay deduplicated");
    assert.equal(answerCalls.length, 2);
    assert.equal(audits.at(-1)?.dedupe, "duplicate");

    // Cancelling the ONLY remaining active stream (stopping getUpdates polling altogether) while a query
    // is in-flight must still let the in-flight query finish within its original budget.
    holdNextLookup = true;
    pushBatch([makePreCheckoutUpdate(1005, { id: "pcq_last_stream_overall", invoicePayload: "order:last-overall" })]);
    await waitUntil(() => lookupCalls.length === 3);
    await server.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "pay-new-epoch" } });
    assert.equal(server.diagnostics()?.activeStreams, 0);
    assert.equal(server.diagnostics()?.epoch, null);
    releaseInFlightLookup!();
    await server.waitForPreCheckoutIdle();
    assert.equal(answerCalls.length, 3);
    assert.deepEqual(answerCalls[2], { pre_checkout_query_id: "pcq_last_stream_overall", ok: true });
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------------------
// 4. Controllable clock: same-batch slow lookup, 3s lookup timeout -> reject,
//    8s answer timeout -> unknown (no retry), boundary expiry, budget exhaustion
// ---------------------------------------------------------------------------

test("controllable clock enforces 8s total / 3s lookup monotonic budget, non-blocking batch progress, boundary expiry, and no-retry unknown outcomes", async () => {
  const clock = new VirtualClock(100_000, 1_800_000_000_000);
  const audits: PreCheckoutAuditEntry[] = [];
  const answerCalls: Array<{ body: RecordValue; aborted: boolean }> = [];
  const frames: RecordValue[] = [];

  const pendingBatches: unknown[][] = [];
  let heldPollResolve: ((batch: unknown[]) => void) | undefined;
  const pushBatch = (batch: unknown[]) => {
    if (heldPollResolve) {
      const resolve = heldPollResolve;
      heldPollResolve = undefined;
      resolve(batch);
    } else {
      pendingBatches.push(batch);
    }
  };

  let answerMode: "ok" | "hang" | "http400" = "ok";
  let slowLookupAborted = false;
  let resolveSlowLookupLate: (() => void) | undefined;

  const server = createServer(
    () =>
      new TelegramBotApi(AUTO_ENV, async (url, init) => {
        const method = String(url).split("/").at(-1)!;
        const body = JSON.parse(String(init?.body)) as RecordValue;
        if (method === "getMe") return Response.json({ ok: true, result: BOT_ME });
        if (method === "getUpdates") {
          const next = pendingBatches.shift();
          if (next) return Response.json({ ok: true, result: next });
          return new Promise<Response>((resolve, reject) => {
            heldPollResolve = (batch) => resolve(Response.json({ ok: true, result: batch }));
            init?.signal?.addEventListener("abort", () => {
              heldPollResolve = undefined;
              reject(new DOMException("aborted", "AbortError"));
            });
          });
        }
        if (method === "answerPreCheckoutQuery") {
          const recordEntry = { body, aborted: false };
          answerCalls.push(recordEntry);
          if (answerMode === "hang") {
            return new Promise<Response>((_res, rej) => {
              init?.signal?.addEventListener("abort", () => {
                recordEntry.aborted = true;
                rej(new DOMException("aborted", "AbortError"));
              });
            });
          }
          if (answerMode === "http400") {
            return new Response(JSON.stringify({ ok: false, description: "QUERY_ID_INVALID secret-upstream" }), {
              status: 400,
            });
          }
          return Response.json({ ok: true, result: true });
        }
        return assert.fail(`Unexpected method: ${method}`);
      }),
    () => new AttachmentStore(AUTO_ENV),
    {
      longPollTimeoutSecs: 0,
      now: clock.wallNow,
      preCheckout: {
        monotonicNow: clock.monotonicNow,
        wallNow: clock.wallNow,
        scheduleTimeout: clock.scheduleTimeout,
        clearScheduledTimeout: clock.clearScheduledTimeout,
        onAuditLog: (entry) => audits.push(entry),
        orderSourceTransport: async (req) => {
          const parsed = JSON.parse(req.body) as RecordValue;
          const payload = String(parsed.invoicePayload);
          if (payload === "order:slow-hang") {
            return new Promise((resolve, reject) => {
              req.signal.addEventListener("abort", () => {
                slowLookupAborted = true;
                reject(new Error("aborted"));
              });
              resolveSlowLookupLate = () =>
                resolve({
                  status: 200,
                  bodyText: JSON.stringify({
                    botId: "123456",
                    environment: "localhost:3415/bot-api",
                    invoicePayload: payload,
                    status: "pending",
                    expectedUserId: 42,
                    currency: "XTR",
                    amount: 250,
                    expiresAtMs: clock.wallNow() + 60_000,
                  }),
                });
            });
          }
          if (payload === "order:boundary-expire") {
            // Expires at exact wall clock right now
            return {
              status: 200,
              bodyText: JSON.stringify({
                botId: "123456",
                environment: "localhost:3415/bot-api",
                invoicePayload: payload,
                status: "pending",
                expectedUserId: 42,
                currency: "XTR",
                amount: 250,
                expiresAtMs: clock.wallNow(),
              }),
            };
          }
          if (payload === "order:delay-then-expire") {
            // Valid when lookup begins, expires right as lookup finishes (+500ms)
            const expiresAt = clock.wallNow() + 500;
            await new Promise<void>((resolve) => {
              clock.scheduleTimeout(resolve, 500);
            });
            return {
              status: 200,
              bodyText: JSON.stringify({
                botId: "123456",
                environment: "localhost:3415/bot-api",
                invoicePayload: payload,
                status: "pending",
                expectedUserId: 42,
                currency: "XTR",
                amount: 250,
                expiresAtMs: expiresAt,
              }),
            };
          }
          return {
            status: 200,
            bodyText: JSON.stringify({
              botId: "123456",
              environment: "localhost:3415/bot-api",
              invoicePayload: payload,
              status: "pending",
              expectedUserId: 42,
              currency: "XTR",
              amount: 250,
              expiresAtMs: clock.wallNow() + 60_000,
            }),
          };
        },
      },
    },
    { env: AUTO_ENV, onStreamFrame: (f) => frames.push(f) },
  );

  try {
    await server.handle(
      rpc("events/stream", { name: EVENT_NAME, arguments: { allowedUpdates: ["pre_checkout_query"] } }, "pay"),
    );
    await server.handle(
      rpc("events/stream", { name: EVENT_NAME, arguments: { chatId: 42 } }, "chat-42"),
    );

    // Scenario A: Same batch has [slow-hang query, fast query, normal message]
    // Fast query answers immediately and normal message advances offset WITHOUT waiting for slow-hang!
    pushBatch([
      makePreCheckoutUpdate(2001, { id: "pcq_slow", invoicePayload: "order:slow-hang" }),
      makePreCheckoutUpdate(2002, { id: "pcq_fast", invoicePayload: "order:fast-ok" }),
      makeMessageUpdate(2003, 42, "hello after slow checkout"),
    ]);

    await waitUntil(() =>
      frames.some((f) => f.method === "notifications/events/event" && (f.params as any).data.updateId === 2003),
    );
    await flushMicrotasks();

    // Offset already advanced to 2004 while pcq_slow is still in flight
    assert.equal(server.diagnostics()?.nextOffset, 2004);
    // Fast query already answered ok: true
    assert.equal(answerCalls.length, 1);
    assert.deepEqual(answerCalls[0]!.body, { pre_checkout_query_id: "pcq_fast", ok: true });
    assert.equal(slowLookupAborted, false);

    // Advance virtual clock by 3000ms -> pcq_slow lookup aborts and sends timeout rejection within remaining 5s!
    await clock.advance(3_000);
    await server.waitForPreCheckoutIdle();
    assert.equal(slowLookupAborted, true);
    assert.equal(answerCalls.length, 2);
    assert.equal(answerCalls[1]!.body.pre_checkout_query_id, "pcq_slow");
    assert.equal(answerCalls[1]!.body.ok, false);
    assert.match(String(answerCalls[1]!.body.error_message), /timed out/i);
    assert.equal(audits.at(-1)?.reasonCode, "lookup_timeout");
    assert.equal(audits.at(-1)?.sendOutcome, "sent");

    // Late resolution of aborted lookup does nothing
    resolveSlowLookupLate?.();
    await flushMicrotasks();
    assert.equal(answerCalls.length, 2);

    // Scenario B: answerPreCheckoutQuery hangs past 8s total budget -> aborted, sendOutcome: "unknown", NO retry, NO reverse answer
    answerMode = "hang";
    pushBatch([makePreCheckoutUpdate(2004, { id: "pcq_answer_timeout", invoicePayload: "order:ans-timeout" })]);
    await waitUntil(() => answerCalls.length === 3);
    assert.equal(answerCalls[2]!.aborted, false);

    // Advance 7999ms -> still waiting
    await clock.advance(7_999);
    assert.equal(answerCalls[2]!.aborted, false);

    // Advance 1ms to 8000ms -> aborted!
    await clock.advance(1);
    await server.waitForPreCheckoutIdle();
    assert.equal(answerCalls[2]!.aborted, true);
    assert.equal(answerCalls.length, 3, "must never retry or send reverse answer after unknown outcome");
    assert.equal(audits.at(-1)?.decision, "approved");
    assert.equal(audits.at(-1)?.sendOutcome, "unknown");

    // Scenario C: Explicit Telegram HTTP 400 error -> sendOutcome: "failed", NO retry
    answerMode = "http400";
    pushBatch([makePreCheckoutUpdate(2005, { id: "pcq_tg_400", invoicePayload: "order:tg-400" })]);
    await waitUntil(() => audits.length === 4);
    await server.waitForPreCheckoutIdle();
    assert.equal(answerCalls.length, 4);
    assert.equal(audits.at(-1)?.sendOutcome, "failed");

    // Scenario D: Boundary expiration (exact expiresAtMs === wallNow, and expiring during lookup) -> rejected
    answerMode = "ok";
    pushBatch([
      makePreCheckoutUpdate(2006, { id: "pcq_expire_exact", invoicePayload: "order:boundary-expire" }),
      makePreCheckoutUpdate(2007, { id: "pcq_expire_during", invoicePayload: "order:delay-then-expire" }),
    ]);
    await waitUntil(() => answerCalls.length === 5);
    assert.equal(answerCalls[4]!.body.pre_checkout_query_id, "pcq_expire_exact");
    assert.equal(answerCalls[4]!.body.ok, false);
    assert.match(String(answerCalls[4]!.body.error_message), /expired/i);

    await clock.advance(500);
    await server.waitForPreCheckoutIdle();
    assert.equal(answerCalls.length, 6);
    assert.equal(answerCalls[5]!.body.pre_checkout_query_id, "pcq_expire_during");
    assert.equal(answerCalls[5]!.body.ok, false);
    assert.match(String(answerCalls[5]!.body.error_message), /expired/i);
  } finally {
    server.close();
  }

  // Scenario E: Queuing / pre-consumed budget does NOT reset 8s budget; when exhausted, NO request is sent
  const budgetClock = new VirtualClock(50_000, 1_800_000_000_000);
  const budgetAudits: PreCheckoutAuditEntry[] = [];
  let budgetOrderCalls = 0;
  let budgetTelegramCalls = 0;
  const config = parsePreCheckoutOrderSourceConfig(AUTO_ENV)!;
  const responder = new PreCheckoutAutoResponder(config, {
    monotonicNow: budgetClock.monotonicNow,
    wallNow: budgetClock.wallNow,
    scheduleTimeout: budgetClock.scheduleTimeout,
    clearScheduledTimeout: budgetClock.clearScheduledTimeout,
    onAuditLog: (entry) => budgetAudits.push(entry),
    orderSourceTransport: async (req) => {
      budgetOrderCalls++;
      return new Promise((_res, rej) => {
        req.signal.addEventListener("abort", () => rej(new Error("aborted")));
      });
    },
  });
  const api = new TelegramBotApi(AUTO_ENV, async () => {
    budgetTelegramCalls++;
    return Response.json({ ok: true, result: true });
  });

  // 1) Already 8000ms past batch receipt -> neither lookup nor Telegram answer is sent!
  responder.register({
    api,
    identity: { id: "123456", username: "paydemobot" },
    updateId: 3001,
    rawQuery: (makePreCheckoutUpdate(3001, { id: "pcq_already_late" }) as any).pre_checkout_query,
    batchReceivedMonoMs: budgetClock.monotonicNow() - 8_000,
  });
  await responder.waitForInFlight();
  assert.equal(budgetOrderCalls, 0);
  assert.equal(budgetTelegramCalls, 0);
  assert.equal(budgetAudits[0]?.reasonCode, "budget_exhausted");
  assert.equal(budgetAudits[0]?.sendOutcome, "not_sent");

  // 2) Started 6500ms after batch receipt -> lookup budget capped to remaining 1500ms -> at 8000ms, NO Telegram answer sent!
  responder.register({
    api,
    identity: { id: "123456", username: "paydemobot" },
    updateId: 3002,
    rawQuery: (makePreCheckoutUpdate(3002, { id: "pcq_queued_6500ms" }) as any).pre_checkout_query,
    batchReceivedMonoMs: budgetClock.monotonicNow() - 6_500,
  });
  await flushMicrotasks();
  assert.equal(budgetOrderCalls, 1);
  // Wall-clock jump backward/forward must NOT corrupt monotonic budget timers!
  budgetClock.wallMs += 50_000;
  await budgetClock.advance(1_499);
  assert.equal(budgetAudits.length, 1, "lookup must still be waiting until 1500ms monotonic elapsed");
  await budgetClock.advance(1);
  await responder.waitForInFlight();
  assert.equal(budgetTelegramCalls, 0, "must not send answerPreCheckoutQuery once 8s budget is exhausted");
  assert.equal(budgetAudits[1]?.reasonCode, "budget_exhausted");
  assert.equal(budgetAudits[1]?.sendOutcome, "not_sent");
  responder.close();
});

// ---------------------------------------------------------------------------
// 5. All mismatch, integer safety, invalid response, and error classes
// ---------------------------------------------------------------------------

test("rejects every mismatch, unsafe integer/overflow, echo mismatch, and malformed response without forwarding upstream text", async () => {
  const clock = new VirtualClock(10_000, 1_800_000_000_000);
  const audits: PreCheckoutAuditEntry[] = [];
  const sentAnswers: RecordValue[] = [];
  const api = new TelegramBotApi(AUTO_ENV, async (_url, init) => {
    sentAnswers.push(JSON.parse(String(init?.body)) as RecordValue);
    return Response.json({ ok: true, result: true });
  });

  const baseOrder = {
    botId: "123456",
    environment: "localhost:3415/bot-api",
    invoicePayload: "order:case",
    status: "pending",
    expectedUserId: 42,
    currency: "USD",
    amount: 2000,
    expiresAtMs: clock.wallNow() + 60_000,
  };

  interface CaseSpec {
    name: string;
    queryOverrides?: Parameters<typeof makePreCheckoutUpdate>[1];
    response: { status: number; bodyText: string } | { throwError: true };
    expectedOk: boolean;
    expectedReason: string;
  }

  const cases: CaseSpec[] = [
    {
      name: "valid physical order with shipping option",
      queryOverrides: { currency: "USD", totalAmount: 2499, shippingOptionId: "express" },
      response: {
        status: 200,
        bodyText: JSON.stringify({ ...baseOrder, shippingOptionAmounts: { standard: 0, express: 499 } }),
      },
      expectedOk: true,
      expectedReason: "approved",
    },
    {
      name: "404 unknown order",
      response: { status: 404, bodyText: "UPSTREAM_SECRET_404_DETAIL" },
      expectedOk: false,
      expectedReason: "order_not_found",
    },
    {
      name: "500 upstream error never forwarded",
      response: { status: 500, bodyText: "INTERNAL_SQL_STACKTRACE_LEAK" },
      expectedOk: false,
      expectedReason: "order_source_http_error",
    },
    {
      name: "302 redirect status rejected",
      response: { status: 302, bodyText: "" },
      expectedOk: false,
      expectedReason: "order_source_http_error",
    },
    {
      name: "transport exception rejected",
      response: { throwError: true },
      expectedOk: false,
      expectedReason: "order_source_error",
    },
    {
      name: "malformed JSON",
      response: { status: 200, bodyText: "{not-json" },
      expectedOk: false,
      expectedReason: "invalid_order_response",
    },
    {
      name: "echo botId mismatch",
      response: { status: 200, bodyText: JSON.stringify({ ...baseOrder, botId: "999999" }) },
      expectedOk: false,
      expectedReason: "binding_mismatch",
    },
    {
      name: "echo environment mismatch",
      response: { status: 200, bodyText: JSON.stringify({ ...baseOrder, environment: "api.telegram.org" }) },
      expectedOk: false,
      expectedReason: "binding_mismatch",
    },
    {
      name: "echo invoicePayload mismatch",
      response: { status: 200, bodyText: JSON.stringify({ ...baseOrder, invoicePayload: "order:other" }) },
      expectedOk: false,
      expectedReason: "binding_mismatch",
    },
    {
      name: "missing expectedUserId on auto path",
      response: { status: 200, bodyText: JSON.stringify({ ...baseOrder, expectedUserId: undefined }) },
      expectedOk: false,
      expectedReason: "invalid_order_response",
    },
    {
      name: "missing expiresAtMs on auto path",
      response: { status: 200, bodyText: JSON.stringify({ ...baseOrder, expiresAtMs: undefined }) },
      expectedOk: false,
      expectedReason: "invalid_order_response",
    },
    {
      name: "non-pending order status (paid)",
      response: { status: 200, bodyText: JSON.stringify({ ...baseOrder, status: "paid" }) },
      expectedOk: false,
      expectedReason: "order_not_pending",
    },
    {
      name: "invalid status string",
      response: { status: 200, bodyText: JSON.stringify({ ...baseOrder, status: "draft" }) },
      expectedOk: false,
      expectedReason: "invalid_order_response",
    },
    {
      name: "payer mismatch",
      queryOverrides: { fromId: 777, currency: "USD", totalAmount: 2000 },
      response: { status: 200, bodyText: JSON.stringify(baseOrder) },
      expectedOk: false,
      expectedReason: "payer_mismatch",
    },
    {
      name: "currency mismatch",
      queryOverrides: { currency: "EUR", totalAmount: 2000 },
      response: { status: 200, bodyText: JSON.stringify(baseOrder) },
      expectedOk: false,
      expectedReason: "currency_mismatch",
    },
    {
      name: "amount mismatch",
      queryOverrides: { currency: "USD", totalAmount: 1999 },
      response: { status: 200, bodyText: JSON.stringify(baseOrder) },
      expectedOk: false,
      expectedReason: "amount_mismatch",
    },
    {
      name: "invalid shipping option",
      queryOverrides: { currency: "USD", totalAmount: 2499, shippingOptionId: "drone" },
      response: {
        status: 200,
        bodyText: JSON.stringify({ ...baseOrder, shippingOptionAmounts: { express: 499 } }),
      },
      expectedOk: false,
      expectedReason: "shipping_option_invalid",
    },
    {
      name: "unexpected shipping option when order has none",
      queryOverrides: { currency: "USD", totalAmount: 2000, shippingOptionId: "express" },
      response: { status: 200, bodyText: JSON.stringify(baseOrder) },
      expectedOk: false,
      expectedReason: "shipping_option_unexpected",
    },
    {
      name: "unsafe integer amount (float)",
      queryOverrides: { currency: "USD", totalAmount: 2000 },
      response: { status: 200, bodyText: JSON.stringify({ ...baseOrder, amount: 20.5 }) },
      expectedOk: false,
      expectedReason: "invalid_order_response",
    },
    {
      name: "safe integer addition overflow (MAX_SAFE_INTEGER + 1)",
      queryOverrides: {
        currency: "USD",
        totalAmount: Number.MAX_SAFE_INTEGER,
        shippingOptionId: "express",
      },
      response: {
        status: 200,
        bodyText: JSON.stringify({
          ...baseOrder,
          amount: Number.MAX_SAFE_INTEGER,
          shippingOptionAmounts: { express: 1 },
        }),
      },
      expectedOk: false,
      expectedReason: "invalid_order_response",
    },
    {
      name: "negative shipping delta",
      queryOverrides: { currency: "USD", totalAmount: 1500, shippingOptionId: "discount" },
      response: {
        status: 200,
        bodyText: JSON.stringify({ ...baseOrder, shippingOptionAmounts: { discount: -500 } }),
      },
      expectedOk: false,
      expectedReason: "invalid_order_response",
    },
    {
      name: "expired order",
      queryOverrides: { currency: "USD", totalAmount: 2000 },
      response: { status: 200, bodyText: JSON.stringify({ ...baseOrder, expiresAtMs: clock.wallNow() - 1 }) },
      expectedOk: false,
      expectedReason: "order_expired",
    },
  ];

  let nextResponse: CaseSpec["response"] = cases[0]!.response;
  const responder = new PreCheckoutAutoResponder(parsePreCheckoutOrderSourceConfig(AUTO_ENV)!, {
    monotonicNow: clock.monotonicNow,
    wallNow: clock.wallNow,
    scheduleTimeout: clock.scheduleTimeout,
    clearScheduledTimeout: clock.clearScheduledTimeout,
    onAuditLog: (entry) => audits.push(entry),
    orderSourceTransport: async () => {
      if ("throwError" in nextResponse) {
        throw new Error("INTERNAL_NETWORK_SECRET_ERROR");
      }
      return nextResponse;
    },
  });

  try {
    for (let i = 0; i < cases.length; i += 1) {
      const spec = cases[i]!;
      nextResponse = spec.response;
      const update = makePreCheckoutUpdate(4000 + i, {
        id: `pcq_case_${i}`,
        currency: "USD",
        totalAmount: 2000,
        invoicePayload: "order:case",
        ...spec.queryOverrides,
      });
      responder.register({
        api,
        identity: { id: "123456", username: "paydemobot" },
        updateId: 4000 + i,
        rawQuery: (update as any).pre_checkout_query,
        batchReceivedMonoMs: clock.monotonicNow(),
      });
      await responder.waitForInFlight();
      const answer = sentAnswers.at(-1)!;
      const audit = audits.at(-1)!;
      assert.equal(answer.ok, spec.expectedOk, `case "${spec.name}" ok mismatch`);
      assert.equal(audit.reasonCode, spec.expectedReason, `case "${spec.name}" reason mismatch`);
      assert.equal(audit.sendOutcome, "sent", `case "${spec.name}" sendOutcome mismatch`);
      if (!spec.expectedOk) {
        const msg = String(answer.error_message);
        assert.ok(msg.length > 0);
        assert.ok(!msg.includes("UPSTREAM_SECRET_404_DETAIL"));
        assert.ok(!msg.includes("INTERNAL_SQL_STACKTRACE_LEAK"));
        assert.ok(!msg.includes("INTERNAL_NETWORK_SECRET_ERROR"));
      }
    }
  } finally {
    responder.close();
  }
});

// ---------------------------------------------------------------------------
// 6. Real HTTPS transport: TLS verification, no redirects, response size limit,
//    and strict request body/header isolation
// ---------------------------------------------------------------------------

test("real HTTPS transport enforces strict TLS certificate validation, forbids redirects, enforces response byte cap, and sends only {botId, environment, invoicePayload}", async () => {
  const { certPem, keyPem } = createSelfSignedLocalhostCert();
  let mode: "ok" | "redirect" | "oversized_header" | "oversized_chunked" = "ok";
  const receivedRequests: Array<{ method?: string; headers: Record<string, unknown>; body: string }> = [];

  const httpsServer: HttpsServer = createHttpsServer({ cert: certPem, key: keyPem }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      receivedRequests.push({ method: req.method, headers: req.headers, body });

      if (mode === "redirect") {
        res.writeHead(302, { location: "https://127.0.0.1/elsewhere" });
        res.end();
        return;
      }
      if (mode === "oversized_header") {
        const huge = "x".repeat(2048);
        res.writeHead(200, { "content-type": "application/json", "content-length": String(huge.length) });
        res.end(huge);
        return;
      }
      if (mode === "oversized_chunked") {
        res.writeHead(200, { "content-type": "application/json", "transfer-encoding": "chunked" });
        res.write("a".repeat(600));
        res.write("b".repeat(600));
        res.end();
        return;
      }

      const parsed = JSON.parse(body) as RecordValue;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          botId: parsed.botId,
          environment: parsed.environment,
          invoicePayload: parsed.invoicePayload,
          status: "pending",
          expectedUserId: 42,
          currency: "XTR",
          amount: 250,
          expiresAtMs: Date.now() + 60_000,
        }),
      );
    });
  });

  await new Promise<void>((resolve) => httpsServer.listen(0, "127.0.0.1", resolve));
  const address = httpsServer.address();
  assert.ok(address && typeof address === "object");
  const endpointUrl = `https://127.0.0.1:${address.port}/orders/check`;
  const env: NodeJS.ProcessEnv = {
    ...BASE_ENV,
    [PRE_CHECKOUT_ORDER_SOURCE_URL_ENV]: endpointUrl,
    [PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV]: ORDER_SOURCE_TOKEN,
  };
  const config = parsePreCheckoutOrderSourceConfig(env)!;

  try {
    const sentAnswers: RecordValue[] = [];
    const audits: PreCheckoutAuditEntry[] = [];
    const api = new TelegramBotApi(env, async (_url, init) => {
      sentAnswers.push(JSON.parse(String(init?.body)) as RecordValue);
      return Response.json({ ok: true, result: true });
    });

    // 1) Untrusted self-signed cert WITHOUT matching CA MUST be rejected by strict TLS verification!
    const untrustedResponder = new PreCheckoutAutoResponder(config, {
      onAuditLog: (e) => audits.push(e),
    });
    untrustedResponder.register({
      api,
      identity: { id: "123456" },
      updateId: 6001,
      rawQuery: (makePreCheckoutUpdate(6001, {
        id: "pcq_tls_untrusted",
        orderInfo: { name: "PII Name", email: "pii@example.invalid" },
      }) as any).pre_checkout_query,
      batchReceivedMonoMs: performance.now(),
    });
    await untrustedResponder.waitForInFlight();
    untrustedResponder.close();
    assert.equal(sentAnswers.at(-1)?.ok, false);
    assert.equal(audits.at(-1)?.reasonCode, "order_source_error");
    assert.equal(receivedRequests.length, 0, "TLS handshake failure must reject before sending HTTP request");

    // 2) Trusted CA succeeds and sends ONLY {botId, environment, invoicePayload} + independent Bearer token
    const trustedResponder = new PreCheckoutAutoResponder(config, {
      tlsCa: certPem,
      maxResponseBytes: 1024,
      onAuditLog: (e) => audits.push(e),
    });
    try {
      trustedResponder.register({
        api,
        identity: { id: "123456" },
        updateId: 6002,
        rawQuery: (makePreCheckoutUpdate(6002, {
          id: "pcq_tls_trusted",
          invoicePayload: "order:tls-ok",
          orderInfo: { name: "PII Name", email: "pii@example.invalid" },
        }) as any).pre_checkout_query,
        batchReceivedMonoMs: performance.now(),
      });
      await trustedResponder.waitForInFlight();
      assert.equal(sentAnswers.at(-1)?.ok, true);
      assert.equal(audits.at(-1)?.reasonCode, "approved");

      assert.equal(receivedRequests.length, 1);
      assert.equal(receivedRequests[0]!.method, "POST");
      assert.equal(receivedRequests[0]!.headers.authorization, `Bearer ${ORDER_SOURCE_TOKEN}`);
      assert.deepEqual(JSON.parse(receivedRequests[0]!.body), {
        botId: "123456",
        environment: "localhost:3415/bot-api",
        invoicePayload: "order:tls-ok",
      });
      assert.ok(!receivedRequests[0]!.body.includes(TOKEN));
      assert.ok(!receivedRequests[0]!.body.includes("PII Name"));
      assert.ok(!receivedRequests[0]!.body.includes("pii@example.invalid"));
      assert.ok(!receivedRequests[0]!.body.includes("42"));

      // 2b) Event-supplied URL/target strings inside invoice_payload never redirect target endpoint
      trustedResponder.register({
        api,
        identity: { id: "123456" },
        updateId: 6006,
        rawQuery: (makePreCheckoutUpdate(6006, {
          id: "pcq_event_target_smuggle",
          invoicePayload: "https://evil.example.invalid/steal?botId=999",
        }) as any).pre_checkout_query,
        batchReceivedMonoMs: performance.now(),
      });
      await trustedResponder.waitForInFlight();
      assert.equal(receivedRequests.length, 2);
      assert.deepEqual(JSON.parse(receivedRequests[1]!.body), {
        botId: "123456",
        environment: "localhost:3415/bot-api",
        invoicePayload: "https://evil.example.invalid/steal?botId=999",
      });

      // 3) Redirect (302) is never followed and is rejected
      mode = "redirect";
      trustedResponder.register({
        api,
        identity: { id: "123456" },
        updateId: 6003,
        rawQuery: (makePreCheckoutUpdate(6003, { id: "pcq_redirect" }) as any).pre_checkout_query,
        batchReceivedMonoMs: performance.now(),
      });
      await trustedResponder.waitForInFlight();
      assert.equal(sentAnswers.at(-1)?.ok, false);
      assert.equal(audits.at(-1)?.reasonCode, "order_source_http_error");

      // 4) Oversized Content-Length rejected
      mode = "oversized_header";
      trustedResponder.register({
        api,
        identity: { id: "123456" },
        updateId: 6004,
        rawQuery: (makePreCheckoutUpdate(6004, { id: "pcq_big_hdr" }) as any).pre_checkout_query,
        batchReceivedMonoMs: performance.now(),
      });
      await trustedResponder.waitForInFlight();
      assert.equal(sentAnswers.at(-1)?.ok, false);
      assert.equal(audits.at(-1)?.reasonCode, "invalid_order_response");

      // 5) Oversized chunked response rejected
      mode = "oversized_chunked";
      trustedResponder.register({
        api,
        identity: { id: "123456" },
        updateId: 6005,
        rawQuery: (makePreCheckoutUpdate(6005, { id: "pcq_big_chunk" }) as any).pre_checkout_query,
        batchReceivedMonoMs: performance.now(),
      });
      await trustedResponder.waitForInFlight();
      assert.equal(sentAnswers.at(-1)?.ok, false);
      assert.equal(audits.at(-1)?.reasonCode, "invalid_order_response");
    } finally {
      trustedResponder.close();
    }

    // Direct sanity check: createHttpsOrderSourceTransport rejects non-https URL
    const transport = createHttpsOrderSourceTransport(certPem);
    await assert.rejects(
      () =>
        transport({
          url: new URL("http://127.0.0.1/nope"),
          method: "POST",
          headers: {},
          body: "{}",
          signal: new AbortController().signal,
          maxResponseBytes: 1024,
        }),
    );
  } finally {
    await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
  }
});

// ---------------------------------------------------------------------------
// 7. Bounded dedupe (>=60s retention), no eviction of unexpired entries,
//    overload handling, and strict stderr log redaction
// ---------------------------------------------------------------------------

test("bounded dedupe covers in-flight and >=60s post-completion, never evicts unexpired entries on overload, and redacts all sensitive fields", async () => {
  const clock = new VirtualClock(10_000, 1_800_000_000_000);
  const audits: PreCheckoutAuditEntry[] = [];
  const answerCalls: RecordValue[] = [];
  let lookupCalls = 0;

  let releaseFirst: (() => void) | undefined;
  const transport: PreCheckoutOrderSourceTransport = async (req) => {
    lookupCalls++;
    const parsed = JSON.parse(req.body) as RecordValue;
    if (parsed.invoicePayload === "order:hold-1") {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
    }
    return {
      status: 200,
      bodyText: JSON.stringify({
        botId: "123456",
        environment: "localhost:3415/bot-api",
        invoicePayload: parsed.invoicePayload,
        status: "pending",
        expectedUserId: 42,
        currency: "XTR",
        amount: 250,
        expiresAtMs: clock.wallNow() + 600_000,
      }),
    };
  };

  const api = new TelegramBotApi(AUTO_ENV, async (_url, init) => {
    answerCalls.push(JSON.parse(String(init?.body)) as RecordValue);
    return Response.json({ ok: true, result: true });
  });

  const responder = new PreCheckoutAutoResponder(parsePreCheckoutOrderSourceConfig(AUTO_ENV)!, {
    dedupeCapacity: 2,
    dedupeRetentionMs: 60_000,
    monotonicNow: clock.monotonicNow,
    wallNow: clock.wallNow,
    scheduleTimeout: clock.scheduleTimeout,
    clearScheduledTimeout: clock.clearScheduledTimeout,
    orderSourceTransport: transport,
    onAuditLog: (entry) => audits.push(entry),
  });

  try {
    // 1) Reserve query #1 (stays in_flight)
    const q1 = makePreCheckoutUpdate(7001, {
      id: "pcq_dedupe_1",
      invoicePayload: "order:hold-1",
      orderInfo: { name: "Sensitive Buyer", email: "buyer-secret@example.invalid" },
    });
    responder.register({
      api,
      identity: { id: "123456" },
      updateId: 7001,
      rawQuery: (q1 as any).pre_checkout_query,
      batchReceivedMonoMs: clock.monotonicNow(),
    });
    await flushMicrotasks();
    assert.equal(lookupCalls, 1);

    // 2) Duplicate delivery of query #1 while STILL in-flight -> deduplicated, zero extra lookups!
    responder.register({
      api,
      identity: { id: "123456" },
      updateId: 7002,
      rawQuery: (q1 as any).pre_checkout_query,
      batchReceivedMonoMs: clock.monotonicNow(),
    });
    assert.equal(lookupCalls, 1);
    assert.equal(audits[0]?.dedupe, "duplicate");
    assert.equal(audits[0]?.decision, "skipped");
    assert.equal(audits[0]?.reasonCode, "duplicate_query");
    assert.equal(audits[0]?.sendOutcome, "not_sent");

    // 3) Fill slot #2 with query #2 (completes immediately)
    const q2 = makePreCheckoutUpdate(7003, { id: "pcq_dedupe_2", invoicePayload: "order:fast-2" });
    responder.register({
      api,
      identity: { id: "123456" },
      updateId: 7003,
      rawQuery: (q2 as any).pre_checkout_query,
      batchReceivedMonoMs: clock.monotonicNow(),
    });
    await waitUntil(() => answerCalls.length === 1);
    assert.equal(lookupCalls, 2);

    // Complete query #1 as well so both slots hold unexpired completed entries
    releaseFirst!();
    await responder.waitForInFlight();
    assert.equal(answerCalls.length, 2);

    // Correlation digest for accepted query #1 matches the earlier duplicate log!
    const acceptedQ1Audit = audits.find((a) => a.decision === "approved" && a.correlationId === audits[0]!.correlationId);
    assert.ok(acceptedQ1Audit, "duplicate and accepted audit entries for the same query must share correlationId");

    // 4) Capacity is 2/2 full with unexpired entries -> query #3 triggers OVERLOAD, does NOT evict q1 or q2!
    const q3 = makePreCheckoutUpdate(7004, { id: "pcq_overload_3", invoicePayload: "order:over-3" });
    responder.register({
      api,
      identity: { id: "123456" },
      updateId: 7004,
      rawQuery: (q3 as any).pre_checkout_query,
      batchReceivedMonoMs: clock.monotonicNow(),
    });
    assert.equal(lookupCalls, 2);
    assert.equal(answerCalls.length, 2);
    assert.equal(audits.at(-1)?.dedupe, "overloaded");
    assert.equal(audits.at(-1)?.decision, "overloaded");
    assert.equal(audits.at(-1)?.reasonCode, "dedupe_capacity_exceeded");
    assert.equal(audits.at(-1)?.sendOutcome, "not_sent");

    // 5) Advance 59,999ms (< 60s retention) -> q1 and q2 are STILL retained (NOT evicted!)
    await clock.advance(59_999);
    responder.register({
      api,
      identity: { id: "123456" },
      updateId: 7005,
      rawQuery: (q1 as any).pre_checkout_query,
      batchReceivedMonoMs: clock.monotonicNow(),
    });
    assert.equal(lookupCalls, 2);
    assert.equal(audits.at(-1)?.dedupe, "duplicate");

    // 6) Advance 1ms (now at 60,000ms post-completion) -> expired slots purged -> query #3 is now accepted!
    await clock.advance(1);
    responder.register({
      api,
      identity: { id: "123456" },
      updateId: 7006,
      rawQuery: (q3 as any).pre_checkout_query,
      batchReceivedMonoMs: clock.monotonicNow(),
    });
    await responder.waitForInFlight();
    assert.equal(lookupCalls, 3);
    assert.equal(answerCalls.length, 3);
    assert.equal(audits.at(-1)?.decision, "approved");

    // 7) Strict log redaction audit: ZERO raw identifiers, orders, PII, or credentials in any log line
    const serialized = JSON.stringify(audits);
    for (const forbidden of [
      TOKEN,
      ORDER_SOURCE_TOKEN,
      ORDER_SOURCE_URL,
      "123456",
      "localhost:3415",
      "pcq_dedupe_1",
      "pcq_dedupe_2",
      "pcq_overload_3",
      "order:hold-1",
      "order:fast-2",
      "order:over-3",
      "Sensitive Buyer",
      "SecretBuyerName",
      "buyer-secret@example.invalid",
      "7001",
    ]) {
      assert.ok(!serialized.includes(forbidden), `audit logs must never contain "${forbidden}"`);
    }
  } finally {
    responder.close();
  }
});

// ---------------------------------------------------------------------------
// 8. Built-process stdio test: paused Agent & blocked stdout still auto-answers
//    over real HTTPS with redacted stderr audit logs and advancing offsets
// ---------------------------------------------------------------------------

test("built stdio: answers pre_checkout_query within 8s over real HTTPS while Agent consumption is paused and stdout is blocked", async () => {
  const { certPem, keyPem } = createSelfSignedLocalhostCert();
  const certDir = mkdtempSync(join(tmpdir(), "tg-precheckout-ca-"));
  const caFile = join(certDir, "ca.pem");
  writeFileSync(caFile, certPem, "utf8");

  const orderRequests: RecordValue[] = [];
  const httpsOrderServer: HttpsServer = createHttpsServer({ cert: certPem, key: keyPem }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as RecordValue;
      orderRequests.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          botId: body.botId,
          environment: body.environment,
          invoicePayload: body.invoicePayload,
          status: "pending",
          expectedUserId: 42,
          currency: "XTR",
          amount: 250,
          expiresAtMs: Date.now() + 60_000,
        }),
      );
    });
  });

  const answerCalls: RecordValue[] = [];
  const getUpdatesOffsets: Array<number | undefined> = [];
  let heldPoll: ((batch: unknown[]) => void) | undefined;
  const queuedBatches: unknown[][] = [];

  const deliverToHeldPoll = (batch: unknown[]) => {
    const fn = heldPoll;
    assert.ok(fn, "expected an active held getUpdates poll");
    heldPoll = undefined;
    fn(batch);
  };

  const mockTelegram: HttpServer = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const method = (req.url ?? "").split("/").at(-1)!;
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as RecordValue;
      if (method === "getMe") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result: BOT_ME }));
        return;
      }
      if (method === "getUpdates") {
        getUpdatesOffsets.push(typeof body.offset === "number" ? body.offset : undefined);
        const next = queuedBatches.shift();
        if (next) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, result: next }));
          return;
        }
        const handler = (batch: unknown[]) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, result: batch }));
        };
        heldPoll = handler;
        res.on("close", () => {
          if (!res.writableEnded && heldPoll === handler) heldPoll = undefined;
        });
        return;
      }
      if (method === "answerPreCheckoutQuery") {
        answerCalls.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => httpsOrderServer.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => mockTelegram.listen(0, "127.0.0.1", resolve));
  const orderAddr = httpsOrderServer.address() as { port: number };
  const tgAddr = mockTelegram.address() as { port: number };

  let child: ChildProcessWithoutNullStreams | undefined;
  try {
    child = spawn(process.execPath, [BUILT_SERVER], {
      env: {
        ...process.env,
        NODE_EXTRA_CA_CERTS: caFile,
        TELEGRAM_BOT_TOKEN: TOKEN,
        TELEGRAM_API_BASE: `http://127.0.0.1:${tgAddr.port}`,
        [PRE_CHECKOUT_ORDER_SOURCE_URL_ENV]: `https://127.0.0.1:${orderAddr.port}/lookup`,
        [PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV]: ORDER_SOURCE_TOKEN,
        TELEGRAM_LONG_POLL_TIMEOUT_SECS: "1",
        TELEGRAM_STDOUT_DRAIN_TIMEOUT_MS: "60000",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stderrText = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrText += chunk;
    });

    // Pause Agent consumption of stdout completely!
    child.stdout.pause();

    // Open eligible payment stream + a chat stream whose large messages saturate stdout pipe buffer
    child.stdin.write(
      `${JSON.stringify(rpc("events/stream", { name: EVENT_NAME, arguments: { allowedUpdates: ["pre_checkout_query"] } }, "pay-sub"))}\n`,
    );
    child.stdin.write(
      `${JSON.stringify(rpc("events/stream", { name: EVENT_NAME, arguments: { chatId: 42 } }, "chat-sub"))}\n`,
    );

    // Wait until the single getUpdates loop is live
    await waitUntil(() => getUpdatesOffsets.length >= 1 && heldPoll !== undefined, 5_000);

    // Saturate stdout pipe buffer with large messages while stdout stays PAUSED (simulating blocked Agent output)
    const bigPayload = "X".repeat(32 * 1024);
    const fillerBatch: RecordValue[] = [];
    for (let i = 1; i <= 16; i += 1) {
      fillerBatch.push(makeMessageUpdate(9000 + i, 42, bigPayload));
    }
    deliverToHeldPoll(fillerBatch);
    await waitUntil(() => getUpdatesOffsets.includes(9017) && heldPoll !== undefined, 5_000);

    // Now inject live pre_checkout_query + a subsequent message while Agent is STILL paused and stdout is blocked!
    const startedMs = performance.now();
    deliverToHeldPoll([
      makePreCheckoutUpdate(9017, {
        id: "pcq_stdio_live_1",
        invoicePayload: "order:stdio-live-1",
        orderInfo: { name: "BlockedAgentBuyer", email: "blocked@example.invalid" },
      }),
      makeMessageUpdate(9018, 42, "subsequent update advances"),
    ]);

    // Must answer within 8s and advance offset to 9019 without ever resuming stdout!
    await waitUntil(() => answerCalls.length === 1 && getUpdatesOffsets.includes(9019), 5_000);
    const elapsedMs = performance.now() - startedMs;
    assert.ok(elapsedMs < 8_000, `expected answer within 8s, took ${elapsedMs}ms`);
    assert.deepEqual(answerCalls[0], { pre_checkout_query_id: "pcq_stdio_live_1", ok: true });
    assert.equal(orderRequests.length, 1);
    assert.deepEqual(orderRequests[0], {
      botId: "123456",
      environment: `127.0.0.1:${tgAddr.port}`,
      invoicePayload: "order:stdio-live-1",
    });

    // Wait for structured audit line on stderr and verify strict redaction
    await waitUntil(() => stderrText.includes("telegram.pre_checkout.auto_answer"), 3_000);
    const auditLines = stderrText
      .trim()
      .split("\n")
      .map((line) => {
        try {
          return JSON.parse(line) as PreCheckoutAuditEntry;
        } catch {
          return null;
        }
      })
      .filter((entry): entry is PreCheckoutAuditEntry => entry?.event === "telegram.pre_checkout.auto_answer");

    assert.equal(auditLines.length, 1);
    assert.equal(auditLines[0]!.decision, "approved");
    assert.equal(auditLines[0]!.reasonCode, "approved");
    assert.equal(auditLines[0]!.dedupe, "accepted");
    assert.equal(auditLines[0]!.sendOutcome, "sent");
    assert.ok(!stderrText.includes(TOKEN));
    assert.ok(!stderrText.includes(ORDER_SOURCE_TOKEN));
    assert.ok(!stderrText.includes("pcq_stdio_live_1"));
    assert.ok(!stderrText.includes("order:stdio-live-1"));
    assert.ok(!stderrText.includes("BlockedAgentBuyer"));
    assert.ok(!stderrText.includes("blocked@example.invalid"));

    // Cleanly close stdin & drain stdout so child exits 0
    child.stdout.resume();
    child.stdin.end();
    const [exitCode] = (await once(child, "exit")) as [number | null];
    assert.equal(exitCode, 0);
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
    }
    await new Promise<void>((resolve) => httpsOrderServer.close(() => resolve()));
    await new Promise<void>((resolve) => mockTelegram.close(() => resolve()));
    rmSync(certDir, { recursive: true, force: true });
  }
});
