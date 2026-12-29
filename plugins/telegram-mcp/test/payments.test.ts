import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { BotApiError, TelegramBotApi, type RecordValue } from "../src/bot_api";
import { EVENT_NAME, INBOX_HINTS_META_KEY, SUBSCRIPTION_ID_META_KEY } from "../src/events";
import { AttachmentStore } from "../src/files";
import {
  evaluatePreCheckoutQuery,
  TELEGRAM_STARS_SUBSCRIPTION_PERIOD_SECS,
  type ExpectedPaymentOrder,
} from "../src/payments";
import { createServer } from "../src/server";

const pluginRoot = resolve(__dirname, "..");
const TOKEN = "123456:fake-test-telegram-token";
const PROVIDER_TOKEN_DEFAULT = "284685063:TEST:fake-default-provider-secret";
const PROVIDER_TOKEN_STRIPE = "284685063:TEST:fake-stripe-provider-secret";
const BASE_ENV: NodeJS.ProcessEnv = {
  TELEGRAM_BOT_TOKEN: TOKEN,
  TELEGRAM_API_BASE: "http://localhost:3415/bot-api/",
};
const BOT_ME = { id: 123456, is_bot: true, username: "PayDemoBot", first_name: "Pay Demo" };
const fixtures = JSON.parse(readFileSync(join(pluginRoot, "test/fixtures/payment-updates.json"), "utf8"));

const rpc = (method: string, params: RecordValue = {}, id: string | number = 1) => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
});

function setupServer(
  transport: typeof fetch,
  envOverrides: NodeJS.ProcessEnv = {},
  onStreamFrame?: (frame: RecordValue) => void,
) {
  const fullEnv: NodeJS.ProcessEnv = { ...BASE_ENV, ...envOverrides };
  const server = createServer(
    () => new TelegramBotApi(fullEnv, transport),
    () => new AttachmentStore(fullEnv),
    { longPollTimeoutSecs: 0, heartbeatMs: 60_000, backoffInitialMs: 5, backoffMaxMs: 20 },
    { env: fullEnv, onStreamFrame },
  );
  const call = (method: string, params: RecordValue = {}, id: string | number = 1) =>
    server.handle(rpc(method, params, id));
  const callTool = async (name: string, args?: RecordValue) => {
    const params: RecordValue = args === undefined ? { name } : { name, arguments: args };
    const response = await call("tools/call", params);
    assert.ok(response);
    return response;
  };
  return { server, call, callTool };
}

test("send_invoice and create_invoice_link validate Stars (XTR) single price item, minor-unit integers, and subscription rules", async () => {
  const calls: Array<{ method: string; body: RecordValue }> = [];
  const { server, callTool } = setupServer(async (url, init) => {
    const method = String(url).split("/").at(-1)!;
    const body = JSON.parse(String(init?.body)) as RecordValue;
    calls.push({ method, body });
    if (method === "sendInvoice") return Response.json({ ok: true, result: { message_id: 101, chat: { id: 42 } } });
    if (method === "createInvoiceLink") return Response.json({ ok: true, result: "https://t.me/$fake_stars_link" });
    return assert.fail(`Unexpected method: ${method}`);
  });

  try {
    // Valid Stars one-time invoice: sends explicit empty provider_token
    const sent = await callTool("send_invoice", {
      chatId: 42,
      title: "Pro Credits",
      description: "250 Telegram Stars credit pack",
      payload: "order:stars-1001",
      currency: "XTR",
      prices: [{ label: "250 Stars", amount: 250 }],
    });
    assert.equal(sent.error, undefined);
    assert.equal((sent.result as any).isError, undefined);
    assert.deepEqual((sent.result as any).structuredContent, { message_id: 101, chat: { id: 42 } });
    assert.deepEqual(calls[0], {
      method: "sendInvoice",
      body: {
        chat_id: 42,
        title: "Pro Credits",
        description: "250 Telegram Stars credit pack",
        payload: "order:stars-1001",
        currency: "XTR",
        prices: [{ label: "250 Stars", amount: 250 }],
        provider_token: "",
      },
    });

    // Valid Stars 30-day subscription link
    const link = await callTool("create_invoice_link", {
      title: "Monthly Plan",
      description: "30-day Stars subscription",
      payload: "order:sub-1001",
      currency: "XTR",
      prices: [{ label: "Monthly", amount: 500 }],
      subscriptionPeriod: TELEGRAM_STARS_SUBSCRIPTION_PERIOD_SECS,
    });
    assert.equal(link.error, undefined);
    assert.deepEqual((link.result as any).structuredContent, { result: "https://t.me/$fake_stars_link" });
    assert.equal(calls[1].body.subscription_period, TELEGRAM_STARS_SUBSCRIPTION_PERIOD_SECS);
    assert.equal(calls[1].body.provider_token, "");

    const beforeInvalid = calls.length;
    const expectToolError = async (tool: string, args: RecordValue, pattern: RegExp) => {
      const res = await callTool(tool, args);
      assert.equal(res.error, undefined);
      assert.equal((res.result as any).isError, true, `expected isError for ${tool}`);
      assert.match((res.result as any).content[0].text, pattern);
    };

    // XTR must have exactly one price item
    await expectToolError("send_invoice", {
      chatId: 42,
      title: "Two Items",
      description: "Invalid for XTR",
      payload: "order:bad-1",
      currency: "XTR",
      prices: [{ label: "A", amount: 100 }, { label: "B", amount: 50 }],
    }, /exactly one item for Telegram Stars/);

    // Amounts must be integer minor units (reject float, zero, negative)
    await expectToolError("send_invoice", {
      chatId: 42,
      title: "Float Price",
      description: "Invalid float",
      payload: "order:bad-2",
      currency: "XTR",
      prices: [{ label: "Float", amount: 12.5 }],
    }, /Invalid send_invoice\.prices\[0\]\.amount/);

    await expectToolError("send_invoice", {
      chatId: 42,
      title: "Zero Price",
      description: "Invalid zero",
      payload: "order:bad-3",
      currency: "XTR",
      prices: [{ label: "Zero", amount: 0 }],
    }, /positive integer for Telegram Stars/);

    // Reject raw providerToken argument and providerTokenRef on XTR
    await expectToolError("send_invoice", {
      chatId: 42,
      title: "Raw Token",
      description: "Must reject raw providerToken",
      payload: "order:bad-4",
      currency: "XTR",
      prices: [{ label: "Stars", amount: 10 }],
      providerToken: PROVIDER_TOKEN_DEFAULT,
    }, /Unsupported send_invoice argument/);

    await expectToolError("send_invoice", {
      chatId: 42,
      title: "Ref on XTR",
      description: "No provider ref for Stars",
      payload: "order:bad-5",
      currency: "XTR",
      prices: [{ label: "Stars", amount: 10 }],
      providerTokenRef: "stripe",
    }, /providerTokenRef must be omitted for Telegram Stars/);

    // Reject tips and flexible shipping on XTR
    await expectToolError("send_invoice", {
      chatId: 42,
      title: "Tips on XTR",
      description: "Not supported",
      payload: "order:bad-6",
      currency: "XTR",
      prices: [{ label: "Stars", amount: 10 }],
      maxTipAmount: 50,
    }, /Tips are not supported for Telegram Stars/);

    await expectToolError("send_invoice", {
      chatId: 42,
      title: "Shipping on XTR",
      description: "Not supported",
      payload: "order:bad-7",
      currency: "XTR",
      prices: [{ label: "Stars", amount: 10 }],
      isFlexible: true,
    }, /Shipping address and flexible pricing are not supported/);

    // Subscription validation: period must be 2592000 and amount <= 10000
    await expectToolError("create_invoice_link", {
      title: "Bad Period",
      description: "Not 30 days",
      payload: "order:bad-8",
      currency: "XTR",
      prices: [{ label: "Sub", amount: 100 }],
      subscriptionPeriod: 86400,
    }, /2592000 seconds/);

    await expectToolError("create_invoice_link", {
      title: "Too Expensive",
      description: "Exceeds 10000 XTR",
      payload: "order:bad-9",
      currency: "XTR",
      prices: [{ label: "Sub", amount: 10001 }],
      subscriptionPeriod: TELEGRAM_STARS_SUBSCRIPTION_PERIOD_SECS,
    }, /10000 Telegram Stars/);

    // Payload > 128 UTF-8 bytes
    await expectToolError("send_invoice", {
      chatId: 42,
      title: "Long Payload",
      description: "Exceeds 128 bytes",
      payload: "x".repeat(129),
      currency: "XTR",
      prices: [{ label: "Stars", amount: 10 }],
    }, /128 UTF-8 bytes/);

    assert.equal(calls.length, beforeInvalid, "invalid requests must fail before hitting Bot API");
  } finally {
    server.close();
  }
});

test("third-party fiat invoices resolve provider_token from host config, never accept raw secrets, and redact leaked tokens", async () => {
  const calls: Array<{ method: string; body: RecordValue }> = [];
  let leakSecretInResponse = false;

  const { server, callTool } = setupServer(
    async (url, init) => {
      const method = String(url).split("/").at(-1)!;
      const body = JSON.parse(String(init?.body)) as RecordValue;
      calls.push({ method, body });
      if (leakSecretInResponse) {
        return Response.json({ ok: true, result: { message_id: 202, leaked: PROVIDER_TOKEN_STRIPE } });
      }
      return Response.json({ ok: true, result: { message_id: 201, chat: { id: 42 } } });
    },
    {
      TELEGRAM_PAYMENT_PROVIDER_TOKEN: PROVIDER_TOKEN_DEFAULT,
      TELEGRAM_PAYMENT_PROVIDER_TOKENS: JSON.stringify({ stripe: PROVIDER_TOKEN_STRIPE }),
    },
  );

  try {
    // Uses default host TELEGRAM_PAYMENT_PROVIDER_TOKEN when providerTokenRef is omitted
    const defaultFiat = await callTool("send_invoice", {
      chatId: 42,
      title: "T-Shirt",
      description: "Physical shirt with shipping",
      payload: "order:physical-1001",
      currency: "USD",
      prices: [
        { label: "Shirt", amount: 2500 },
        { label: "Promo discount", amount: -500 },
      ],
      maxTipAmount: 500,
      suggestedTipAmounts: [100, 300, 500],
      needName: true,
      needShippingAddress: true,
      isFlexible: true,
    });
    assert.equal((defaultFiat.result as any).isError, undefined);
    assert.equal(calls[0].body.provider_token, PROVIDER_TOKEN_DEFAULT);

    // Uses named host TELEGRAM_PAYMENT_PROVIDER_TOKENS reference
    const namedFiat = await callTool("send_invoice", {
      chatId: 42,
      title: "Hoodie",
      description: "Physical hoodie via stripe ref",
      payload: "order:physical-1002",
      currency: "USD",
      prices: [{ label: "Hoodie", amount: 4500 }],
      providerTokenRef: "stripe",
    });
    assert.equal((namedFiat.result as any).isError, undefined);
    assert.equal(calls[1].body.provider_token, PROVIDER_TOKEN_STRIPE);

    // Raw token passed into providerTokenRef (contains colons) is rejected before network
    const rawInRef = await callTool("send_invoice", {
      chatId: 42,
      title: "Raw Ref",
      description: "Must fail validation",
      payload: "order:physical-bad-ref",
      currency: "USD",
      prices: [{ label: "Item", amount: 1000 }],
      providerTokenRef: PROVIDER_TOKEN_STRIPE,
    });
    assert.equal((rawInRef.result as any).isError, true);
    assert.ok(!String((rawInRef.result as any).content[0].text).includes(PROVIDER_TOKEN_STRIPE));
    assert.equal(calls.length, 2);

    // Unknown providerTokenRef fails closed without leaking configured tokens
    const unknownRef = await callTool("send_invoice", {
      chatId: 42,
      title: "Unknown Ref",
      description: "Missing ref",
      payload: "order:physical-missing-ref",
      currency: "USD",
      prices: [{ label: "Item", amount: 1000 }],
      providerTokenRef: "nonexistent",
    });
    assert.equal((unknownRef.result as any).isError, true);
    const unknownText = String((unknownRef.result as any).content[0].text);
    assert.match(unknownText, /TELEGRAM_PAYMENT_PROVIDER_TOKENS/);
    assert.ok(!unknownText.includes(PROVIDER_TOKEN_STRIPE));
    assert.ok(!unknownText.includes(PROVIDER_TOKEN_DEFAULT));
    assert.equal(calls.length, 2);

    // Upstream response echoing a provider token is dropped as unsafe
    leakSecretInResponse = true;
    const leaky = await callTool("send_invoice", {
      chatId: 42,
      title: "Leak Check",
      description: "Must drop echoed secret",
      payload: "order:physical-leak",
      currency: "USD",
      prices: [{ label: "Item", amount: 1000 }],
      providerTokenRef: "stripe",
    });
    assert.equal((leaky.result as any).isError, true);
    const leakyText = String((leaky.result as any).content[0].text);
    assert.match(leakyText, /unsafe result/);
    assert.ok(!leakyText.includes(PROVIDER_TOKEN_STRIPE));
    assert.ok(!leakyText.includes(TOKEN));
  } finally {
    server.close();
  }

  // Missing or malformed provider token config fails closed for non-XTR without leaking values
  const unconfigured = setupServer(async () => assert.fail("must not reach network"), {
    TELEGRAM_PAYMENT_PROVIDER_TOKENS: "{broken-secret-json",
  });
  try {
    const missing = await unconfigured.callTool("send_invoice", {
      chatId: 42,
      title: "No Provider",
      description: "Missing provider config",
      payload: "order:no-provider",
      currency: "USD",
      prices: [{ label: "Item", amount: 1000 }],
    });
    assert.equal((missing.result as any).isError, true);
    assert.match((missing.result as any).content[0].text, /TELEGRAM_PAYMENT_PROVIDER_TOKEN/);

    const malformed = await unconfigured.callTool("send_invoice", {
      chatId: 42,
      title: "Bad Map",
      description: "Broken JSON",
      payload: "order:bad-map",
      currency: "USD",
      prices: [{ label: "Item", amount: 1000 }],
      providerTokenRef: "stripe",
    });
    assert.equal((malformed.result as any).isError, true);
    assert.match((malformed.result as any).content[0].text, /TELEGRAM_PAYMENT_PROVIDER_TOKENS is invalid/);
    assert.ok(!String((malformed.result as any).content[0].text).includes("broken-secret-json"));
  } finally {
    unconfigured.server.close();
  }
});

test("answer_shipping_query and answer_pre_checkout_query validate options, rejection reasons, and LLM-free fast verification", async () => {
  const calls: Array<{ method: string; body: RecordValue }> = [];
  const { server, callTool } = setupServer(async (url, init) => {
    const method = String(url).split("/").at(-1)!;
    calls.push({ method, body: JSON.parse(String(init?.body)) as RecordValue });
    return Response.json({ ok: true, result: true });
  });

  try {
    // Physical shipping query approval with multiple options (including free pickup)
    const shipOk = await callTool("answer_shipping_query", {
      shippingQueryId: "sq_sanitized_001",
      ok: true,
      shippingOptions: [
        { id: "standard", title: "Standard Shipping", prices: [{ label: "Standard", amount: 0 }] },
        { id: "express", title: "Express Courier", prices: [{ label: "Courier", amount: 499 }] },
      ],
    });
    assert.equal((shipOk.result as any).isError, undefined);
    assert.deepEqual((shipOk.result as any).structuredContent, { result: true });
    assert.equal(calls[0].method, "answerShippingQuery");

    // Physical shipping query rejection
    const shipNo = await callTool("answer_shipping_query", {
      shippingQueryId: "sq_sanitized_002",
      ok: false,
      errorMessage: "Delivery to this region is unavailable.",
    });
    assert.equal((shipNo.result as any).isError, undefined);

    // Invalid shipping answers fail before hitting Bot API
    const beforeBadShip = calls.length;
    for (const badArgs of [
      { shippingQueryId: "sq_1", ok: true },
      { shippingQueryId: "sq_1", ok: true, shippingOptions: [{ id: "a", title: "A", prices: [{ label: "A", amount: 100 }] }], errorMessage: "nope" },
      {
        shippingQueryId: "sq_1",
        ok: true,
        shippingOptions: [
          { id: "dup", title: "A", prices: [{ label: "A", amount: 100 }] },
          { id: "dup", title: "B", prices: [{ label: "B", amount: 200 }] },
        ],
      },
      { shippingQueryId: "sq_1", ok: false },
      { shippingQueryId: "sq_1", ok: false, errorMessage: "no", shippingOptions: [{ id: "a", title: "A", prices: [{ label: "A", amount: 100 }] }] },
    ]) {
      const res = await callTool("answer_shipping_query", badArgs);
      assert.equal((res.result as any).isError, true);
    }
    assert.equal(calls.length, beforeBadShip);

    // Invalid pre-checkout answers fail before hitting Bot API
    for (const badArgs of [
      { preCheckoutQueryId: "pcq_1", ok: false },
      { preCheckoutQueryId: "pcq_1", ok: true, errorMessage: "should not be set" },
    ]) {
      const res = await callTool("answer_pre_checkout_query", badArgs);
      assert.equal((res.result as any).isError, true);
    }
    assert.equal(calls.length, beforeBadShip);

    // Deterministic LLM-free pre-checkout verifier (<10s deadline; never defaults to ok: true)
    const orders = new Map<string, ExpectedPaymentOrder>([
      ["order:stars-1001", { status: "pending", currency: "XTR", amount: 250, expectedUserId: 42 }],
      [
        "order:physical-1001",
        {
          status: "pending",
          currency: "USD",
          amount: 2000,
          expectedUserId: 42,
          shippingOptionAmounts: { standard: 0, express: 499 },
        },
      ],
      ["order:already-paid", { status: "paid", currency: "XTR", amount: 250, expectedUserId: 42 }],
    ]);
    const lookup = (payload: string) => orders.get(payload);

    // 1. Valid Stars pre-checkout within 8s deadline
    const approvedStars = await evaluatePreCheckoutQuery(fixtures.preCheckoutQueryStars.pre_checkout_query, lookup, {
      observedAtMs: 1_000,
      nowMs: 1_050,
    });
    assert.deepEqual(approvedStars, { preCheckoutQueryId: "pcq_sanitized_stars_001", ok: true });
    const answeredOk = await callTool("answer_pre_checkout_query", approvedStars! as unknown as RecordValue);
    assert.equal((answeredOk.result as any).isError, undefined);

    // 2. Valid physical pre-checkout with matching shipping option add-on (2000 + 499 = 2499)
    const approvedPhysical = await evaluatePreCheckoutQuery(
      fixtures.preCheckoutQueryPhysical.pre_checkout_query,
      lookup,
      { observedAtMs: 1_000, nowMs: 1_100 },
    );
    assert.deepEqual(approvedPhysical, { preCheckoutQueryId: "pcq_sanitized_physical_001", ok: true });

    // 3. Reject unknown order, already-paid order, wrong payer, wrong currency, wrong amount, wrong shipping option, and timeout
    const negativeCases = [
      { ...fixtures.preCheckoutQueryStars.pre_checkout_query, invoice_payload: "order:unknown" },
      { ...fixtures.preCheckoutQueryStars.pre_checkout_query, invoice_payload: "order:already-paid" },
      { ...fixtures.preCheckoutQueryStars.pre_checkout_query, from: { id: 999, is_bot: false, first_name: "Other" } },
      { ...fixtures.preCheckoutQueryStars.pre_checkout_query, currency: "USD" },
      { ...fixtures.preCheckoutQueryStars.pre_checkout_query, total_amount: 249 },
      { ...fixtures.preCheckoutQueryPhysical.pre_checkout_query, shipping_option_id: "overnight" },
    ];
    for (const query of negativeCases) {
      const decision = await evaluatePreCheckoutQuery(query, lookup, { observedAtMs: 1_000, nowMs: 1_100 });
      assert.equal(decision?.ok, false);
      assert.ok(decision?.errorMessage && decision.errorMessage.length > 0);
      const res = await callTool("answer_pre_checkout_query", decision as unknown as RecordValue);
      assert.equal((res.result as any).isError, undefined);
    }

    // 4. Reject expired pre-checkout query (exceeds 8s safety margin inside Telegram's 10s window)
    const expired = await evaluatePreCheckoutQuery(fixtures.preCheckoutQueryStars.pre_checkout_query, lookup, {
      observedAtMs: 1_000,
      nowMs: 9_500,
    });
    assert.equal(expired?.ok, false);
    assert.match(expired!.errorMessage!, /timed out/i);

    // 5. Lookup that starts within budget (e.g. 7s elapsed of 8s budget) but crosses the deadline before finishing
    let simulatedClock = 8_000;
    const crossedDeadline = await evaluatePreCheckoutQuery(
      fixtures.preCheckoutQueryStars.pre_checkout_query,
      async (payload) => {
        simulatedClock = 9_500;
        return lookup(payload);
      },
      { observedAtMs: 1_000, now: () => simulatedClock, deadlineMs: 8_000 },
    );
    assert.equal(crossedDeadline?.ok, false);
    assert.match(crossedDeadline!.errorMessage!, /timed out/i);

    // 6. Slow async lookup exceeding remaining wall-clock budget times out promptly and late resolution never approves
    let lateResolve!: (order: ExpectedPaymentOrder | undefined) => void;
    let sawAbort = false;
    const beforeSlowCalls = calls.length;
    const slowDecision = await evaluatePreCheckoutQuery(
      fixtures.preCheckoutQueryStars.pre_checkout_query,
      (_payload, signal) =>
        new Promise<ExpectedPaymentOrder | undefined>((resolve) => {
          signal?.addEventListener("abort", () => { sawAbort = true; }, { once: true });
          lateResolve = resolve;
        }),
      { observedAtMs: Date.now() - 40, deadlineMs: 70 },
    );
    assert.equal(slowDecision?.ok, false);
    assert.match(slowDecision!.errorMessage!, /timed out/i);
    assert.equal(sawAbort, true);
    const slowAnswer = await callTool("answer_pre_checkout_query", slowDecision as unknown as RecordValue);
    assert.equal((slowAnswer.result as any).isError, undefined);
    // Late resolution after timeout must never trigger an approval or extra Bot API call
    lateResolve(orders.get("order:stars-1001"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(calls.length, beforeSlowCalls + 1);
    assert.equal(calls.at(-1)!.body.ok, false);

    // 7. Hanging lookup that never resolves still returns a rejection within budget even when observedAtMs is omitted
    const hangingDecision = await evaluatePreCheckoutQuery(
      fixtures.preCheckoutQueryStars.pre_checkout_query,
      () => new Promise<ExpectedPaymentOrder | undefined>(() => {}),
      { deadlineMs: 30 },
    );
    assert.equal(hangingDecision?.ok, false);
    assert.match(hangingDecision!.errorMessage!, /timed out/i);

    // 8. Sync throw and async rejection from lookupOrder return a clean rejection decision (never throw or approve)
    const syncThrow = await evaluatePreCheckoutQuery(
      fixtures.preCheckoutQueryStars.pre_checkout_query,
      () => { throw new Error("db connection lost"); },
      { observedAtMs: 1_000, nowMs: 1_050 },
    );
    assert.equal(syncThrow?.ok, false);
    assert.match(syncThrow!.errorMessage!, /verification failed/i);

    const asyncReject = await evaluatePreCheckoutQuery(
      fixtures.preCheckoutQueryStars.pre_checkout_query,
      async () => { throw new Error("lookup backend 503"); },
      { observedAtMs: 1_000, nowMs: 1_050 },
    );
    assert.equal(asyncReject?.ok, false);
    assert.match(asyncReject!.errorMessage!, /verification failed/i);

    // Late rejection after timeout must be safely absorbed without an unhandled rejection
    let lateReject!: (error: Error) => void;
    const timeoutThenReject = await evaluatePreCheckoutQuery(
      fixtures.preCheckoutQueryStars.pre_checkout_query,
      () => new Promise<ExpectedPaymentOrder | undefined>((_resolve, rejectPromise) => {
        lateReject = rejectPromise;
      }),
      { deadlineMs: 25 },
    );
    assert.equal(timeoutThenReject?.ok, false);
    lateReject(new Error("late db failure"));
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    server.close();
  }
});

test("balance, transactions, refunds, subscription edits, write timeouts (no retry), and HTTP 403 permission errors", async () => {
  let attempts = 0;
  let mode: "ok" | "timeout" | "forbidden" | "rejected" = "ok";

  const apiFactory = () =>
    new TelegramBotApi(
      BASE_ENV,
      async (url, init) => {
        attempts += 1;
        const method = String(url).split("/").at(-1)!;
        const body = JSON.parse(String(init?.body)) as RecordValue;
        if (mode === "timeout") {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          });
        }
        if (mode === "forbidden") {
          return new Response(JSON.stringify({ ok: false, description: `Forbidden secret ${TOKEN}` }), { status: 403 });
        }
        if (mode === "rejected") {
          return Response.json({ ok: false, error_code: 400, description: `CHARGE_ALREADY_REFUNDED ${TOKEN}` });
        }
        if (method === "getMyStarBalance") return Response.json({ ok: true, result: { amount: 750, nanostar_amount: 0 } });
        if (method === "getStarTransactions") {
          return Response.json({
            ok: true,
            result: {
              transactions: [
                {
                  id: "tg_charge_sanitized_001",
                  amount: 250,
                  date: 1767000000,
                  source: { type: "user", user: { id: 42, is_bot: false, first_name: "TestBuyer" }, invoice_payload: "order:stars-1001" },
                },
              ],
              _echoedArgs: body,
            },
          });
        }
        if (method === "refundStarPayment" || method === "editUserStarSubscription") {
          return Response.json({ ok: true, result: true });
        }
        return assert.fail(`Unexpected method: ${method}`);
      },
      { requestTimeoutMs: 30 },
    );

  const server = createServer(apiFactory, () => new AttachmentStore(BASE_ENV), {}, { env: BASE_ENV });
  const callTool = async (name: string, args?: RecordValue) => {
    const res = await server.handle(rpc("tools/call", args === undefined ? { name } : { name, arguments: args }));
    assert.ok(res);
    return res;
  };

  try {
    const balance = await callTool("get_my_star_balance");
    assert.deepEqual((balance.result as any).structuredContent, { amount: 750, nanostar_amount: 0 });

    const tx = await callTool("get_star_transactions", { offset: 0, limit: 50 });
    assert.equal((tx.result as any).isError, undefined);
    assert.equal((tx.result as any).structuredContent.transactions[0].id, "tg_charge_sanitized_001");

    // Pagination validation fails locally
    assert.equal(((await callTool("get_star_transactions", { offset: -1 })).result as any).isError, true);
    assert.equal(((await callTool("get_star_transactions", { limit: 101 })).result as any).isError, true);

    // Refund and subscription cancel/restore
    const refunded = await callTool("refund_star_payment", {
      userId: 42,
      telegramPaymentChargeId: "tg_charge_sanitized_001",
    });
    assert.deepEqual((refunded.result as any).structuredContent, { result: true });

    const canceled = await callTool("edit_user_star_subscription", {
      userId: 42,
      telegramPaymentChargeId: "tg_charge_sub_sanitized_001",
      isCanceled: true,
    });
    assert.deepEqual((canceled.result as any).structuredContent, { result: true });

    const restored = await callTool("edit_user_star_subscription", {
      userId: 42,
      telegramPaymentChargeId: "tg_charge_sub_sanitized_001",
      isCanceled: false,
    });
    assert.deepEqual((restored.result as any).structuredContent, { result: true });

    // Timeout on refundStarPayment and editUserStarSubscription reports unknown delivery and NEVER retries
    mode = "timeout";
    for (const [tool, args] of [
      ["refund_star_payment", { userId: 42, telegramPaymentChargeId: "tg_charge_sanitized_001" }],
      ["edit_user_star_subscription", { userId: 42, telegramPaymentChargeId: "tg_charge_sub_sanitized_001", isCanceled: true }],
    ] as const) {
      const before = attempts;
      const res = await callTool(tool, args);
      assert.equal(attempts - before, 1, `${tool} must be sent exactly once on timeout`);
      assert.equal((res.result as any).isError, true);
      assert.match((res.result as any).content[0].text, /delivery is unknown and the request was not retried/);
    }

    // Telegram HTTP 403 permission denied never leaks upstream body or token
    mode = "forbidden";
    const forbidden = await callTool("refund_star_payment", {
      userId: 42,
      telegramPaymentChargeId: "tg_charge_sanitized_001",
    });
    assert.equal((forbidden.result as any).isError, true);
    const forbiddenText = String((forbidden.result as any).content[0].text);
    assert.match(forbiddenText, /HTTP 403/);
    assert.ok(!forbiddenText.includes(TOKEN));
    assert.ok(!forbiddenText.includes("Forbidden secret"));

    // Upstream ok:false rejection never leaks upstream error description or token
    mode = "rejected";
    const rejected = await callTool("refund_star_payment", {
      userId: 42,
      telegramPaymentChargeId: "tg_charge_sanitized_001",
    });
    assert.equal((rejected.result as any).isError, true);
    const rejectedText = String((rejected.result as any).content[0].text);
    assert.match(rejectedText, /refundStarPayment was rejected/);
    assert.ok(!rejectedText.includes(TOKEN));
    assert.ok(!rejectedText.includes("CHARGE_ALREADY_REFUNDED"));
  } finally {
    server.close();
  }
});

test("telegram.bot.updates delivers all 4 payment update types with full fields, preserves chat isolation, and supports end-to-end Stars lifecycle", async () => {
  const frames: RecordValue[] = [];
  const toolCalls: Array<{ method: string; body: RecordValue }> = [];
  const batches: unknown[][] = [
    [
      fixtures.shippingQuery,
      fixtures.preCheckoutQueryStars,
      fixtures.preCheckoutQueryPhysical,
      fixtures.successfulPaymentStars,
      // Duplicate update_id re-sent by Telegram must be deduplicated by telegram.bot.updates
      fixtures.successfulPaymentStars,
      fixtures.successfulPaymentSubscription,
      fixtures.refundedPaymentStars,
      fixtures.otherChatSuccessfulPayment,
    ],
  ];
  let pollIndex = 0;

  const { server, call, callTool } = setupServer(
    async (url, init) => {
      const method = String(url).split("/").at(-1)!;
      const body = JSON.parse(String(init?.body)) as RecordValue;
      if (method === "getMe") return Response.json({ ok: true, result: BOT_ME });
      if (method === "getUpdates") {
        const next = batches[pollIndex++];
        if (next) return Response.json({ ok: true, result: next });
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        });
      }
      toolCalls.push({ method, body });
      if (method === "sendInvoice") return Response.json({ ok: true, result: { message_id: 900, chat: { id: 42 } } });
      if (method === "answerPreCheckoutQuery") return Response.json({ ok: true, result: true });
      if (method === "getMyStarBalance") return Response.json({ ok: true, result: { amount: 750, nanostar_amount: 0 } });
      if (method === "getStarTransactions") {
        return Response.json({
          ok: true,
          result: {
            transactions: [
              { id: "tg_charge_sanitized_001", amount: 250, date: 1767000000 },
              { id: "tg_charge_sub_sanitized_001", amount: 500, date: 1767000060 },
            ],
          },
        });
      }
      if (method === "refundStarPayment") return Response.json({ ok: true, result: true });
      return assert.fail(`Unexpected method: ${method}`);
    },
    {},
    (frame) => frames.push(frame),
  );

  try {
    // Stream 1: Dedicated bot-wide stream for chatless payment queries (no chatId)
    assert.equal(
      await call(
        "events/stream",
        { name: EVENT_NAME, arguments: { allowedUpdates: ["shipping_query", "pre_checkout_query"] } },
        "pay-queries",
      ),
      null,
    );
    // Stream 2: Chat-isolated stream for buyer chat 42 (receives message payments only, never chatless queries or chat 99)
    assert.equal(
      await call("events/stream", { name: EVENT_NAME, arguments: { chatId: 42 } }, "chat-42"),
      null,
    );

    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const eventFrames = frames.filter((f) => f.method === "notifications/events/event");
      if (eventFrames.length >= 6) break;
      await new Promise((r) => setTimeout(r, 10));
    }

    const eventsFor = (subId: string) =>
      frames.filter(
        (f) => f.method === "notifications/events/event" && (f.params as any)?._meta?.[SUBSCRIPTION_ID_META_KEY] === subId,
      );

    const queryEvents = eventsFor("pay-queries");
    assert.equal(queryEvents.length, 3);
    assert.deepEqual(
      queryEvents.map((e) => (e.params as any).data.updateType),
      ["shipping_query", "pre_checkout_query", "pre_checkout_query"],
    );

    // Verify shipping_query preserves query ID, payload, shipping_address, has no chatId, immediate wake, and no PII in summary
    const sq = queryEvents[0].params as any;
    assert.equal(sq.data.chatId, undefined);
    assert.equal(sq.data.payment.kind, "shipping_query");
    assert.equal(sq.data.payment.queryId, "sq_sanitized_001");
    assert.equal(sq.data.payment.invoicePayload, "order:physical-1001");
    assert.equal(sq.data.payment.shippingAddress.country_code, "US");
    assert.equal(sq._meta[INBOX_HINTS_META_KEY].wakeClass, "immediate");
    assert.equal(sq._meta[INBOX_HINTS_META_KEY].groupKey, undefined);
    assert.ok(!String(sq._meta[INBOX_HINTS_META_KEY].summary).includes("100 Example Ave"));

    // Verify pre_checkout_query preserves query ID, currency, totalAmount, payload, shippingOptionId, orderInfo, no PII in summary
    const pcqPhys = queryEvents[2].params as any;
    assert.equal(pcqPhys.data.chatId, undefined);
    assert.equal(pcqPhys.data.payment.kind, "pre_checkout_query");
    assert.equal(pcqPhys.data.payment.queryId, "pcq_sanitized_physical_001");
    assert.equal(pcqPhys.data.payment.currency, "USD");
    assert.equal(pcqPhys.data.payment.totalAmount, 2499);
    assert.equal(pcqPhys.data.payment.shippingOptionId, "express");
    assert.equal(pcqPhys._meta[INBOX_HINTS_META_KEY].wakeClass, "immediate");
    assert.ok(!String(pcqPhys._meta[INBOX_HINTS_META_KEY].summary).includes("redacted@example.invalid"));

    // Chat 42 stream receives ONLY chat 42's message payment events (deduplicated), never chatless queries or chat 99
    const chat42Events = eventsFor("chat-42");
    assert.equal(chat42Events.length, 3);
    assert.deepEqual(
      chat42Events.map((e) => (e.params as any).data.payment.kind),
      ["successful_payment", "successful_payment", "refunded_payment"],
    );
    assert.ok(chat42Events.every((e) => (e.params as any).data.chatId === "42"));

    // Verify subscription recurring fields are preserved on successful_payment
    const subPaid = chat42Events[1].params as any;
    assert.equal(subPaid.data.payment.telegramPaymentChargeId, "tg_charge_sub_sanitized_001");
    assert.equal(subPaid.data.payment.subscriptionExpirationDate, 1769592060);
    assert.equal(subPaid.data.payment.isRecurring, true);
    assert.equal(subPaid.data.payment.isFirstRecurring, true);
    assert.equal(subPaid._meta[INBOX_HINTS_META_KEY].wakeClass, "immediate");

    // Verify refunded_payment preserves charge IDs and amount
    const refundedEvent = chat42Events[2].params as any;
    assert.equal(refundedEvent.data.payment.telegramPaymentChargeId, "tg_charge_sanitized_001");
    assert.equal(refundedEvent.data.payment.providerPaymentChargeId, "prov_charge_sanitized_001");
    assert.equal(refundedEvent.data.payment.totalAmount, 250);

    // End-to-end Stars lifecycle: invoice -> pre_checkout (NOT settled) -> successful_payment -> idempotent fulfillment -> reconcile -> refund
    const orders = new Map<string, ExpectedPaymentOrder>([
      ["order:stars-1001", { status: "pending", currency: "XTR", amount: 250, expectedUserId: 42 }],
    ]);
    const fulfilledCharges = new Set<string>();
    const fulfillOnce = (chargeId: string): boolean => {
      if (fulfilledCharges.has(chargeId)) return false;
      fulfilledCharges.add(chargeId);
      return true;
    };

    await callTool("send_invoice", {
      chatId: 42,
      title: "Pro Credits",
      description: "250 Stars",
      payload: "order:stars-1001",
      currency: "XTR",
      prices: [{ label: "250 Stars", amount: 250 }],
    });

    const starsPreCheckout = (queryEvents[1].params as any).data.update.pre_checkout_query;
    const decision = await evaluatePreCheckoutQuery(starsPreCheckout, (p) => orders.get(p), {
      observedAtMs: 1_000,
      nowMs: 1_050,
    });
    assert.equal(decision?.ok, true);
    await callTool("answer_pre_checkout_query", decision as unknown as RecordValue);
    // Approving pre_checkout_query does NOT settle or fulfill the order!
    assert.equal(fulfilledCharges.size, 0);

    const paid = (chat42Events[0].params as any).data.payment;
    assert.equal(fulfillOnce(paid.telegramPaymentChargeId), true);
    // Replayed or duplicate notification with the same charge ID is idempotently ignored
    assert.equal(fulfillOnce(paid.telegramPaymentChargeId), false);
    assert.equal(fulfilledCharges.size, 1);

    // Reconcile balance and transaction ledger, then refund
    const bal = await callTool("get_my_star_balance");
    assert.equal((bal.result as any).structuredContent.amount, 750);
    const ledger = await callTool("get_star_transactions", { offset: 0, limit: 20 });
    assert.ok(
      (ledger.result as any).structuredContent.transactions.some(
        (tx: any) => tx.id === paid.telegramPaymentChargeId,
      ),
    );
    const refund = await callTool("refund_star_payment", {
      userId: 42,
      telegramPaymentChargeId: paid.telegramPaymentChargeId,
    });
    assert.deepEqual((refund.result as any).structuredContent, { result: true });
    assert.deepEqual(
      toolCalls.map((c) => c.method),
      ["sendInvoice", "answerPreCheckoutQuery", "getMyStarBalance", "getStarTransactions", "refundStarPayment"],
    );
  } finally {
    server.close();
  }
});
