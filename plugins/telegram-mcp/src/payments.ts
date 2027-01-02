import { BotApiError, record, type RecordValue } from "./bot_api";
import { InvalidParams } from "./errors";

export const TELEGRAM_STARS_CURRENCY = "XTR";
export const TELEGRAM_STARS_SUBSCRIPTION_PERIOD_SECS = 2_592_000;
export const TELEGRAM_STARS_MAX_SUBSCRIPTION_AMOUNT = 10_000;
export const DEFAULT_PRE_CHECKOUT_DEADLINE_MS = 8_000;
export const PROVIDER_TOKEN_REF_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const ISO_CURRENCY_PATTERN = /^[A-Z]{3}$/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

function isValidSecretToken(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim() && !CONTROL_CHAR_PATTERN.test(value);
}

/**
 * Parses installation-configured payment provider tokens from `TELEGRAM_PAYMENT_PROVIDER_TOKENS`.
 * Fails closed on invalid JSON, non-object payloads, unsafe reference names, or empty tokens
 * without echoing any secret values.
 */
function parseProviderTokenMap(raw: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BotApiError("TELEGRAM_PAYMENT_PROVIDER_TOKENS is invalid.");
  }
  const map = record(parsed);
  if (!map) {
    throw new BotApiError("TELEGRAM_PAYMENT_PROVIDER_TOKENS is invalid.");
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(map)) {
    if (!PROVIDER_TOKEN_REF_PATTERN.test(key) || !isValidSecretToken(value)) {
      throw new BotApiError("TELEGRAM_PAYMENT_PROVIDER_TOKENS is invalid.");
    }
    result[key] = value;
  }
  return result;
}

/**
 * Collects all syntactically valid payment provider secrets from host env so upstream responses
 * that accidentally echo any configured secret are dropped.
 */
export function collectPaymentSecrets(env: NodeJS.ProcessEnv): string[] {
  const secrets = new Set<string>();
  const single = env.TELEGRAM_PAYMENT_PROVIDER_TOKEN;
  if (isValidSecretToken(single)) {
    secrets.add(single);
  }
  const orderSourceToken = env.TELEGRAM_PRE_CHECKOUT_ORDER_SOURCE_TOKEN;
  if (isValidSecretToken(orderSourceToken)) {
    secrets.add(orderSourceToken);
  }
  const rawMap = env.TELEGRAM_PAYMENT_PROVIDER_TOKENS;
  if (rawMap !== undefined) {
    try {
      for (const token of Object.values(parseProviderTokenMap(rawMap))) {
        secrets.add(token);
      }
    } catch {
      // Invalid map configuration fails closed when a third-party payment tool resolves it.
    }
  }
  return [...secrets];
}

/**
 * Resolves a third-party payment provider token strictly from installation-side secret env.
 * Never accepts a raw token from MCP tool arguments and never echoes secrets in errors.
 */
export function resolvePaymentProviderToken(env: NodeJS.ProcessEnv, ref?: string): string {
  if (ref !== undefined) {
    if (!PROVIDER_TOKEN_REF_PATTERN.test(ref)) {
      throw new InvalidParams("Invalid providerTokenRef.");
    }
    const rawMap = env.TELEGRAM_PAYMENT_PROVIDER_TOKENS;
    if (rawMap === undefined) {
      throw new BotApiError("Payment provider token reference is not configured in TELEGRAM_PAYMENT_PROVIDER_TOKENS.");
    }
    const map = parseProviderTokenMap(rawMap);
    const resolved = map[ref];
    if (!resolved) {
      throw new BotApiError("Payment provider token reference is not configured in TELEGRAM_PAYMENT_PROVIDER_TOKENS.");
    }
    return resolved;
  }

  const single = env.TELEGRAM_PAYMENT_PROVIDER_TOKEN;
  if (single === undefined) {
    throw new BotApiError(
      "Third-party payment requires TELEGRAM_PAYMENT_PROVIDER_TOKEN or a configured providerTokenRef in TELEGRAM_PAYMENT_PROVIDER_TOKENS.",
    );
  }
  if (!isValidSecretToken(single)) {
    throw new BotApiError("TELEGRAM_PAYMENT_PROVIDER_TOKEN is invalid.");
  }
  return single;
}

interface LabeledPrice {
  label: string;
  amount: number;
}

interface ShippingOption {
  id: string;
  title: string;
  prices: LabeledPrice[];
}

function assertPositiveInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new InvalidParams(`${label} must be a positive integer.`);
  }
  return value;
}

function assertNonEmptyText(value: unknown, label: string, maxLength?: number): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InvalidParams(`${label} must be a non-empty string.`);
  }
  if (maxLength !== undefined && value.length > maxLength) {
    throw new InvalidParams(`${label} must be at most ${maxLength} characters.`);
  }
  return value;
}

function validateHttpUrl(value: unknown, label: string): void {
  if (value === undefined) return;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InvalidParams(`Invalid ${label}.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new InvalidParams(`Invalid ${label}.`);
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new InvalidParams(`Invalid ${label}.`);
  }
}

function validateLabeledPrices(value: unknown, path: string): LabeledPrice[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new InvalidParams(`${path} must contain at least one price item.`);
  }
  const prices: LabeledPrice[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = record(value[i]);
    if (!item) throw new InvalidParams(`Invalid ${path}[${i}].`);
    const label = assertNonEmptyText(item.label, `${path}[${i}].label`);
    if (typeof item.amount !== "number" || !Number.isSafeInteger(item.amount)) {
      throw new InvalidParams(`${path}[${i}].amount must be an integer in the smallest currency unit.`);
    }
    prices.push({ label, amount: item.amount });
  }
  return prices;
}

function prepareInvoiceRequest(
  toolName: string,
  body: RecordValue,
  resolveProviderToken: (ref?: string) => string,
): RecordValue {
  const out: RecordValue = { ...body };
  assertNonEmptyText(out.title, `${toolName}.title`, 32);
  assertNonEmptyText(out.description, `${toolName}.description`, 255);
  const payload = assertNonEmptyText(out.payload, `${toolName}.payload`);
  if (Buffer.byteLength(payload, "utf8") > 128) {
    throw new InvalidParams(`${toolName}.payload must be at most 128 UTF-8 bytes.`);
  }
  if (typeof out.currency !== "string" || !ISO_CURRENCY_PATTERN.test(out.currency)) {
    throw new InvalidParams(`${toolName}.currency must be a three-letter uppercase ISO 4217 code (or "XTR" for Telegram Stars).`);
  }
  const prices = validateLabeledPrices(out.prices, `${toolName}.prices`);

  validateHttpUrl(out.photo_url, `${toolName}.photoUrl`);
  if (out.photo_size !== undefined) assertPositiveInt(out.photo_size, `${toolName}.photoSize`);
  if (out.photo_width !== undefined) assertPositiveInt(out.photo_width, `${toolName}.photoWidth`);
  if (out.photo_height !== undefined) assertPositiveInt(out.photo_height, `${toolName}.photoHeight`);
  if (out.message_thread_id !== undefined) assertPositiveInt(out.message_thread_id, `${toolName}.messageThreadId`);

  if (out.currency === TELEGRAM_STARS_CURRENCY) {
    if (prices.length !== 1) {
      throw new InvalidParams(`${toolName}.prices must contain exactly one item for Telegram Stars (XTR) payments.`);
    }
    if (prices[0].amount < 1) {
      throw new InvalidParams(`${toolName}.prices[0].amount must be a positive integer for Telegram Stars (XTR) payments.`);
    }
    if (out.provider_token !== undefined) {
      throw new InvalidParams(`${toolName}.providerTokenRef must be omitted for Telegram Stars (XTR) payments.`);
    }
    if (out.max_tip_amount !== undefined || out.suggested_tip_amounts !== undefined) {
      throw new InvalidParams(`Tips are not supported for Telegram Stars (XTR) payments.`);
    }
    if (out.is_flexible === true || out.need_shipping_address === true) {
      throw new InvalidParams(`Shipping address and flexible pricing are not supported for Telegram Stars (XTR) payments.`);
    }
    if (out.subscription_period !== undefined) {
      if (out.subscription_period !== TELEGRAM_STARS_SUBSCRIPTION_PERIOD_SECS) {
        throw new InvalidParams(
          `${toolName}.subscriptionPeriod must be ${TELEGRAM_STARS_SUBSCRIPTION_PERIOD_SECS} seconds (30 days) for Telegram Stars subscriptions.`,
        );
      }
      if (prices[0].amount > TELEGRAM_STARS_MAX_SUBSCRIPTION_AMOUNT) {
        throw new InvalidParams(
          `${toolName}.prices[0].amount must not exceed ${TELEGRAM_STARS_MAX_SUBSCRIPTION_AMOUNT} Telegram Stars for subscriptions.`,
        );
      }
    }
    // Bot API 10.5 specifies an empty provider_token for Telegram Stars payments.
    out.provider_token = "";
    return out;
  }

  if (out.subscription_period !== undefined) {
    throw new InvalidParams(`${toolName}.subscriptionPeriod is only supported for Telegram Stars (XTR) payments.`);
  }
  const total = prices.reduce((sum, item) => sum + item.amount, 0);
  if (!Number.isSafeInteger(total) || total <= 0) {
    throw new InvalidParams(`${toolName}.prices total must be a positive integer in the smallest currency unit.`);
  }
  if (out.max_tip_amount !== undefined) {
    if (typeof out.max_tip_amount !== "number" || !Number.isSafeInteger(out.max_tip_amount) || out.max_tip_amount < 0) {
      throw new InvalidParams(`${toolName}.maxTipAmount must be a non-negative integer.`);
    }
  }
  if (out.suggested_tip_amounts !== undefined) {
    const tips = out.suggested_tip_amounts;
    if (!Array.isArray(tips) || tips.length === 0 || tips.length > 4) {
      throw new InvalidParams(`${toolName}.suggestedTipAmounts must contain 1 to 4 integers.`);
    }
    const maxTip = typeof out.max_tip_amount === "number" ? out.max_tip_amount : 0;
    if (maxTip <= 0) {
      throw new InvalidParams(`${toolName}.maxTipAmount must be positive when suggestedTipAmounts is specified.`);
    }
    let previous = 0;
    for (let i = 0; i < tips.length; i += 1) {
      const tip = tips[i];
      if (typeof tip !== "number" || !Number.isSafeInteger(tip) || tip <= 0 || tip <= previous || tip > maxTip) {
        throw new InvalidParams(
          `${toolName}.suggestedTipAmounts must be positive integers in strictly increasing order not exceeding maxTipAmount.`,
        );
      }
      previous = tip;
    }
  }
  out.provider_token = resolveProviderToken(out.provider_token as string | undefined);
  return out;
}

/**
 * Validates Bot API 10.5 payment invariants and injects host-configured payment provider tokens
 * right before dispatching a reviewed generated payment call.
 */
export function preparePaymentRequest(
  method: string,
  body: RecordValue,
  resolveProviderToken: (ref?: string) => string,
): RecordValue {
  switch (method) {
    case "sendInvoice":
      return prepareInvoiceRequest("send_invoice", body, resolveProviderToken);
    case "createInvoiceLink":
      return prepareInvoiceRequest("create_invoice_link", body, resolveProviderToken);
    case "answerShippingQuery": {
      assertNonEmptyText(body.shipping_query_id, "answer_shipping_query.shippingQueryId");
      if (body.ok === true) {
        if (body.error_message !== undefined) {
          throw new InvalidParams("answer_shipping_query.errorMessage must be omitted when ok is true.");
        }
        if (!Array.isArray(body.shipping_options) || body.shipping_options.length === 0) {
          throw new InvalidParams("answer_shipping_query.shippingOptions is required when ok is true.");
        }
        const ids = new Set<string>();
        for (let i = 0; i < body.shipping_options.length; i += 1) {
          const option = record(body.shipping_options[i]) as ShippingOption | undefined;
          if (!option) throw new InvalidParams(`Invalid answer_shipping_query.shippingOptions[${i}].`);
          const id = assertNonEmptyText(option.id, `answer_shipping_query.shippingOptions[${i}].id`);
          if (ids.has(id)) {
            throw new InvalidParams(`Duplicate shipping option id "${id}" in answer_shipping_query.shippingOptions.`);
          }
          ids.add(id);
          assertNonEmptyText(option.title, `answer_shipping_query.shippingOptions[${i}].title`);
          const prices = validateLabeledPrices(option.prices, `answer_shipping_query.shippingOptions[${i}].prices`);
          const sum = prices.reduce((acc, item) => acc + item.amount, 0);
          if (!Number.isSafeInteger(sum) || sum < 0) {
            throw new InvalidParams(
              `answer_shipping_query.shippingOptions[${i}].prices total must be a non-negative integer.`,
            );
          }
        }
      } else {
        if (body.shipping_options !== undefined) {
          throw new InvalidParams("answer_shipping_query.shippingOptions must be omitted when ok is false.");
        }
        assertNonEmptyText(body.error_message, "answer_shipping_query.errorMessage");
      }
      return body;
    }
    case "answerPreCheckoutQuery": {
      assertNonEmptyText(body.pre_checkout_query_id, "answer_pre_checkout_query.preCheckoutQueryId");
      if (body.ok === true) {
        if (body.error_message !== undefined) {
          throw new InvalidParams("answer_pre_checkout_query.errorMessage must be omitted when ok is true.");
        }
      } else {
        assertNonEmptyText(body.error_message, "answer_pre_checkout_query.errorMessage");
      }
      return body;
    }
    case "getStarTransactions": {
      if (body.offset !== undefined) {
        if (typeof body.offset !== "number" || !Number.isSafeInteger(body.offset) || body.offset < 0) {
          throw new InvalidParams("get_star_transactions.offset must be a non-negative integer.");
        }
      }
      if (body.limit !== undefined) {
        if (typeof body.limit !== "number" || !Number.isSafeInteger(body.limit) || body.limit < 1 || body.limit > 100) {
          throw new InvalidParams("get_star_transactions.limit must be an integer between 1 and 100.");
        }
      }
      return body;
    }
    case "refundStarPayment":
      assertPositiveInt(body.user_id, "refund_star_payment.userId");
      assertNonEmptyText(body.telegram_payment_charge_id, "refund_star_payment.telegramPaymentChargeId");
      return body;
    case "editUserStarSubscription":
      assertPositiveInt(body.user_id, "edit_user_star_subscription.userId");
      assertNonEmptyText(body.telegram_payment_charge_id, "edit_user_star_subscription.telegramPaymentChargeId");
      return body;
    default:
      return body;
  }
}

export interface ExpectedPaymentOrder {
  status: "pending" | "paid" | "canceled" | "expired";
  currency: string;
  /** Expected total amount in smallest currency units (excluding flexible shipping add-ons). */
  amount: number;
  /** Expected Telegram payer user_id; when set (or required), mismatched payers are rejected. */
  expectedUserId?: number;
  /** Order expiration timestamp in wall-clock epoch ms; when set (or required), expired orders are rejected. */
  expiresAtMs?: number;
  /** Allowed flexible shipping option price deltas by shipping_option_id. */
  shippingOptionAmounts?: Readonly<Record<string, number>>;
}

export interface PreCheckoutDecision {
  preCheckoutQueryId: string;
  ok: boolean;
  errorMessage?: string;
}

export type PreCheckoutEvaluationReasonCode =
  | "approved"
  | "invalid_query"
  | "order_not_found"
  | "order_not_pending"
  | "order_expired"
  | "payer_mismatch"
  | "currency_mismatch"
  | "amount_mismatch"
  | "shipping_option_invalid"
  | "shipping_option_unexpected"
  | "binding_mismatch"
  | "invalid_order_response"
  | "order_source_http_error"
  | "order_source_error"
  | "lookup_timeout";

export interface PreCheckoutEvaluationResult {
  decision: PreCheckoutDecision;
  reasonCode: PreCheckoutEvaluationReasonCode;
  /** Validated order expiration timestamp (epoch ms) when present on the resolved order. */
  orderExpiresAtMs?: number;
}

/**
 * Classified lookup failure thrown by an order-source adapter so `evaluatePreCheckoutQueryDetailed`
 * preserves an accurate internal reason code while returning only fixed user-facing copy.
 */
export class OrderLookupFailureError extends Error {
  constructor(
    readonly reasonCode: PreCheckoutEvaluationReasonCode,
    message = "Order verification failed.",
  ) {
    super(message);
  }
}

export interface EvaluatePreCheckoutOptions {
  /** Timestamp when the pre_checkout_query update was observed (ms). */
  observedAtMs?: number;
  /** Current clock time (ms) for deterministic single-point checks; defaults to Date.now(). */
  nowMs?: number;
  /** Clock function (ms) evaluated before lookup and again before approval; overrides `nowMs`. */
  now?: () => number;
  /** Wall-clock function (ms) used to evaluate `order.expiresAtMs`; defaults to `now`/`nowMs`/`Date.now`. */
  wallNow?: () => number;
  /** Max elapsed time before rejecting as timed out; defaults to 8000ms inside Telegram's 10s limit. */
  deadlineMs?: number;
  /** Require `order.expectedUserId` to be present and bound to the payer. */
  requireExpectedUserId?: boolean;
  /** Require `order.expiresAtMs` to be present and unexpired before approving. */
  requireExpiresAtMs?: boolean;
  /** Optional timer scheduler for deterministic clock testing; defaults to `setTimeout`. */
  scheduleTimeout?: (fn: () => void, ms: number) => unknown;
  /** Optional timer clearer for deterministic clock testing; defaults to `clearTimeout`. */
  clearScheduledTimeout?: (handle: unknown) => void;
}

const VALID_ORDER_STATUSES = new Set<string>(["pending", "paid", "canceled", "expired"]);

export const PRE_CHECKOUT_ERROR_MESSAGES = {
  timeout: "Checkout verification timed out. Please retry your payment.",
  incompleteQuery: "Incomplete checkout details.",
  verificationFailed: "Order verification failed. Please retry your payment.",
  notFound: "Order was not found.",
  notPending: "Order is no longer available for payment.",
  expired: "Order has expired.",
  payerMismatch: "This invoice belongs to another user.",
  currencyMismatch: "Payment currency does not match the order.",
  invalidShippingOption: "Selected shipping option is not valid for this order.",
  unexpectedShippingOption: "Unexpected shipping option for this order.",
  amountMismatch: "Payment amount does not match the order.",
} as const;

/**
 * Deterministic, LLM-free pre-checkout verifier returning both the Telegram decision and a closed
 * internal reason code. Enforces safe integer math, optional/required payer and expiry bindings,
 * lookup timeout bounding, and pre-approval deadline re-checks.
 */
export async function evaluatePreCheckoutQueryDetailed(
  rawQuery: unknown,
  lookupOrder: (
    invoicePayload: string,
    signal?: AbortSignal,
  ) => ExpectedPaymentOrder | undefined | Promise<ExpectedPaymentOrder | undefined>,
  options: EvaluatePreCheckoutOptions = {},
): Promise<PreCheckoutEvaluationResult | null> {
  const query = record(rawQuery);
  const queryId = typeof query?.id === "string" && query.id.trim().length > 0 ? query.id : undefined;
  if (!query || !queryId) return null;

  const reject = (
    reasonCode: PreCheckoutEvaluationReasonCode,
    errorMessage: string,
  ): PreCheckoutEvaluationResult => ({
    decision: {
      preCheckoutQueryId: queryId,
      ok: false,
      errorMessage,
    },
    reasonCode,
  });

  const clock = options.now ?? (options.nowMs !== undefined ? () => options.nowMs! : Date.now);
  const wallClock = options.wallNow ?? clock;
  const scheduleTimeout = options.scheduleTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearScheduledTimeout =
    options.clearScheduledTimeout ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const deadlineMs = options.deadlineMs ?? DEFAULT_PRE_CHECKOUT_DEADLINE_MS;
  const startedAtMs = clock();
  if (
    !Number.isFinite(deadlineMs) ||
    deadlineMs <= 0 ||
    !Number.isFinite(startedAtMs) ||
    (options.observedAtMs !== undefined && !Number.isFinite(options.observedAtMs))
  ) {
    return reject("lookup_timeout", PRE_CHECKOUT_ERROR_MESSAGES.timeout);
  }
  const deadlineAtMs = (options.observedAtMs ?? startedAtMs) + deadlineMs;
  if (startedAtMs >= deadlineAtMs) {
    return reject("lookup_timeout", PRE_CHECKOUT_ERROR_MESSAGES.timeout);
  }

  const from = record(query.from);
  const payerId = typeof from?.id === "number" && Number.isSafeInteger(from.id) && from.id > 0
    ? from.id
    : undefined;
  const currency = typeof query.currency === "string" && query.currency.length > 0 ? query.currency : undefined;
  const totalAmount =
    typeof query.total_amount === "number" && Number.isSafeInteger(query.total_amount) && query.total_amount > 0
      ? query.total_amount
      : undefined;
  const invoicePayload = typeof query.invoice_payload === "string" && query.invoice_payload.length > 0
    ? query.invoice_payload
    : undefined;
  if (
    query.shipping_option_id !== undefined &&
    (typeof query.shipping_option_id !== "string" || query.shipping_option_id.length === 0)
  ) {
    return reject("invalid_query", PRE_CHECKOUT_ERROR_MESSAGES.incompleteQuery);
  }
  const shippingOptionId = typeof query.shipping_option_id === "string" ? query.shipping_option_id : undefined;

  if (payerId === undefined || !currency || totalAmount === undefined || !invoicePayload) {
    return reject("invalid_query", PRE_CHECKOUT_ERROR_MESSAGES.incompleteQuery);
  }

  const remainingMs = deadlineAtMs - clock();
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return reject("lookup_timeout", PRE_CHECKOUT_ERROR_MESSAGES.timeout);
  }

  const controller = new AbortController();
  const lookupPromise = Promise.resolve().then(() => lookupOrder(invoicePayload, controller.signal));
  // Prevent unhandled rejections if lookupOrder settles after the timeout wins the race.
  lookupPromise.catch(() => undefined);

  let timer: unknown;
  let lookupResult:
    | { status: "resolved"; order: ExpectedPaymentOrder | undefined }
    | { status: "timeout" }
    | { status: "error"; error: unknown };
  try {
    lookupResult = await Promise.race([
      lookupPromise.then(
        (order) => ({ status: "resolved" as const, order }),
        (error) => ({ status: "error" as const, error }),
      ),
      new Promise<{ status: "timeout" }>((resolve) => {
        timer = scheduleTimeout(() => {
          controller.abort();
          resolve({ status: "timeout" });
        }, Math.max(1, Math.ceil(remainingMs)));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearScheduledTimeout(timer);
  }

  if (lookupResult.status === "timeout") {
    return reject("lookup_timeout", PRE_CHECKOUT_ERROR_MESSAGES.timeout);
  }
  if (lookupResult.status === "error") {
    if (lookupResult.error instanceof OrderLookupFailureError) {
      if (lookupResult.error.reasonCode === "order_not_found") {
        return reject("order_not_found", PRE_CHECKOUT_ERROR_MESSAGES.notFound);
      }
      if (lookupResult.error.reasonCode === "lookup_timeout") {
        return reject("lookup_timeout", PRE_CHECKOUT_ERROR_MESSAGES.timeout);
      }
      return reject(lookupResult.error.reasonCode, PRE_CHECKOUT_ERROR_MESSAGES.verificationFailed);
    }
    return reject("order_source_error", PRE_CHECKOUT_ERROR_MESSAGES.verificationFailed);
  }

  const order = lookupResult.order;
  if (!order) {
    return reject("order_not_found", PRE_CHECKOUT_ERROR_MESSAGES.notFound);
  }
  if (typeof order.status !== "string" || !VALID_ORDER_STATUSES.has(order.status)) {
    return reject("invalid_order_response", PRE_CHECKOUT_ERROR_MESSAGES.verificationFailed);
  }
  if (order.status !== "pending") {
    return reject("order_not_pending", PRE_CHECKOUT_ERROR_MESSAGES.notPending);
  }
  if (options.requireExpectedUserId && order.expectedUserId === undefined) {
    return reject("invalid_order_response", PRE_CHECKOUT_ERROR_MESSAGES.verificationFailed);
  }
  if (order.expectedUserId !== undefined) {
    if (typeof order.expectedUserId !== "number" || !Number.isSafeInteger(order.expectedUserId) || order.expectedUserId <= 0) {
      return reject("invalid_order_response", PRE_CHECKOUT_ERROR_MESSAGES.verificationFailed);
    }
    if (order.expectedUserId !== payerId) {
      return reject("payer_mismatch", PRE_CHECKOUT_ERROR_MESSAGES.payerMismatch);
    }
  }
  if (typeof order.currency !== "string" || !ISO_CURRENCY_PATTERN.test(order.currency)) {
    return reject("invalid_order_response", PRE_CHECKOUT_ERROR_MESSAGES.verificationFailed);
  }
  if (order.currency !== currency) {
    return reject("currency_mismatch", PRE_CHECKOUT_ERROR_MESSAGES.currencyMismatch);
  }
  if (typeof order.amount !== "number" || !Number.isSafeInteger(order.amount) || order.amount <= 0) {
    return reject("invalid_order_response", PRE_CHECKOUT_ERROR_MESSAGES.verificationFailed);
  }

  let expectedTotal = order.amount;
  if (order.shippingOptionAmounts !== undefined) {
    const shippingMap = record(order.shippingOptionAmounts);
    if (!shippingMap) {
      return reject("invalid_order_response", PRE_CHECKOUT_ERROR_MESSAGES.verificationFailed);
    }
    for (const [key, delta] of Object.entries(shippingMap)) {
      if (key.length === 0 || typeof delta !== "number" || !Number.isSafeInteger(delta) || delta < 0) {
        return reject("invalid_order_response", PRE_CHECKOUT_ERROR_MESSAGES.verificationFailed);
      }
    }
    if (!shippingOptionId || !Object.hasOwn(shippingMap, shippingOptionId)) {
      return reject("shipping_option_invalid", PRE_CHECKOUT_ERROR_MESSAGES.invalidShippingOption);
    }
    const shippingDelta = shippingMap[shippingOptionId] as number;
    if (shippingDelta > Number.MAX_SAFE_INTEGER - order.amount) {
      return reject("invalid_order_response", PRE_CHECKOUT_ERROR_MESSAGES.verificationFailed);
    }
    expectedTotal = order.amount + shippingDelta;
    if (!Number.isSafeInteger(expectedTotal) || expectedTotal <= 0) {
      return reject("invalid_order_response", PRE_CHECKOUT_ERROR_MESSAGES.verificationFailed);
    }
  } else if (shippingOptionId !== undefined) {
    return reject("shipping_option_unexpected", PRE_CHECKOUT_ERROR_MESSAGES.unexpectedShippingOption);
  }

  if (totalAmount !== expectedTotal) {
    return reject("amount_mismatch", PRE_CHECKOUT_ERROR_MESSAGES.amountMismatch);
  }

  let validatedExpiresAtMs: number | undefined;
  if (options.requireExpiresAtMs && order.expiresAtMs === undefined) {
    return reject("invalid_order_response", PRE_CHECKOUT_ERROR_MESSAGES.verificationFailed);
  }
  if (order.expiresAtMs !== undefined) {
    if (typeof order.expiresAtMs !== "number" || !Number.isSafeInteger(order.expiresAtMs) || order.expiresAtMs <= 0) {
      return reject("invalid_order_response", PRE_CHECKOUT_ERROR_MESSAGES.verificationFailed);
    }
    validatedExpiresAtMs = order.expiresAtMs;
    const currentWallMs = wallClock();
    if (!Number.isFinite(currentWallMs) || currentWallMs >= validatedExpiresAtMs) {
      return reject("order_expired", PRE_CHECKOUT_ERROR_MESSAGES.expired);
    }
  }

  // Re-check remaining budget immediately before approving so a late lookup never returns ok: true.
  const finishedAtMs = clock();
  if (!Number.isFinite(finishedAtMs) || finishedAtMs >= deadlineAtMs) {
    return reject("lookup_timeout", PRE_CHECKOUT_ERROR_MESSAGES.timeout);
  }

  return {
    decision: { preCheckoutQueryId: queryId, ok: true },
    reasonCode: "approved",
    ...(validatedExpiresAtMs === undefined ? {} : { orderExpiresAtMs: validatedExpiresAtMs }),
  };
}

/**
 * Deterministic, LLM-free pre-checkout verifier for the 10-second Telegram pre_checkout_query window.
 * Never approves by default: bounds async order lookup to the remaining time budget, rejects on
 * timeout or lookup failure, re-checks the deadline before approving, and rejects unknown orders,
 * non-pending orders, payer/currency/amount mismatches, and unexpected shipping options.
 */
export async function evaluatePreCheckoutQuery(
  rawQuery: unknown,
  lookupOrder: (
    invoicePayload: string,
    signal?: AbortSignal,
  ) => ExpectedPaymentOrder | undefined | Promise<ExpectedPaymentOrder | undefined>,
  options: EvaluatePreCheckoutOptions = {},
): Promise<PreCheckoutDecision | null> {
  const result = await evaluatePreCheckoutQueryDetailed(rawQuery, lookupOrder, options);
  return result?.decision ?? null;
}
