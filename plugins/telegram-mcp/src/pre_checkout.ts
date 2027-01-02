import { createHash, createHmac, randomBytes } from "node:crypto";
import https from "node:https";
import { performance } from "node:perf_hooks";
import { BotApiError, record, type RecordValue, type TelegramBotApi, type VerifiedBotIdentity } from "./bot_api";
import { StructuredRpcError } from "./errors";
import {
  evaluatePreCheckoutQueryDetailed,
  OrderLookupFailureError,
  PRE_CHECKOUT_ERROR_MESSAGES,
  preparePaymentRequest,
  type ExpectedPaymentOrder,
  type PreCheckoutDecision,
  type PreCheckoutEvaluationReasonCode,
} from "./payments";

export const PRE_CHECKOUT_ORDER_SOURCE_URL_ENV = "TELEGRAM_PRE_CHECKOUT_ORDER_SOURCE_URL";
export const PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV = "TELEGRAM_PRE_CHECKOUT_ORDER_SOURCE_TOKEN";

export const PRE_CHECKOUT_TOTAL_BUDGET_MS = 8_000;
export const PRE_CHECKOUT_LOOKUP_TIMEOUT_MS = 3_000;
export const PRE_CHECKOUT_DEDUPE_MIN_RETENTION_MS = 60_000;
export const DEFAULT_PRE_CHECKOUT_DEDUPE_CAPACITY = 1024;
export const DEFAULT_MAX_ORDER_SOURCE_RESPONSE_BYTES = 64 * 1024;

const MAX_ORDER_SOURCE_URL_LENGTH = 2048;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const ISO_CURRENCY_PATTERN = /^[A-Z]{3}$/;
const VALID_ORDER_STATUSES = new Set<string>(["pending", "paid", "canceled", "expired"]);

export interface PreCheckoutOrderSourceConfig {
  readonly url: URL;
  readonly token: string;
}

export interface PreCheckoutOrderSourceRequest {
  readonly url: URL;
  readonly method: "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: AbortSignal;
  readonly maxResponseBytes: number;
}

export interface PreCheckoutOrderSourceResponse {
  readonly status: number;
  readonly bodyText: string;
}

export type PreCheckoutOrderSourceTransport = (
  request: PreCheckoutOrderSourceRequest,
) => Promise<PreCheckoutOrderSourceResponse>;

export type PreCheckoutAuditReasonCode =
  | PreCheckoutEvaluationReasonCode
  | "budget_exhausted"
  | "duplicate_query"
  | "dedupe_capacity_exceeded"
  | "shutdown_aborted";

export type PreCheckoutSendOutcome = "sent" | "failed" | "unknown" | "not_sent";

export interface PreCheckoutAuditEntry {
  readonly event: "telegram.pre_checkout.auto_answer";
  readonly schemaVersion: 1;
  readonly correlationId: string;
  readonly decision: "approved" | "rejected" | "skipped" | "overloaded";
  readonly reasonCode: PreCheckoutAuditReasonCode;
  readonly dedupe: "accepted" | "duplicate" | "overloaded" | "bypassed";
  readonly sendOutcome: PreCheckoutSendOutcome;
  readonly durationMs: number;
  readonly lookupDurationMs?: number;
  readonly answerDurationMs?: number;
}

export interface PreCheckoutAutoAnswerOptions {
  /** Total monotonic budget from batch receipt through `answerPreCheckoutQuery` completion (default 8000ms). */
  totalBudgetMs?: number;
  /** Maximum monotonic duration for the read-only order lookup (default 3000ms). */
  lookupTimeoutMs?: number;
  /** Bounded in-process dedupe table capacity (default 1024; never evicts unexpired entries). */
  dedupeCapacity?: number;
  /** Retention window after completion in monotonic ms (minimum & default 60000ms). */
  dedupeRetentionMs?: number;
  /** Maximum UTF-8 bytes accepted from the order-source HTTP response (default 64 KiB). */
  maxResponseBytes?: number;
  /** Monotonic clock in ms for budgets, durations, and dedupe retention; defaults to `performance.now`. */
  monotonicNow?: () => number;
  /** Wall-clock in ms for checking `order.expiresAtMs`; defaults to `Date.now`. */
  wallNow?: () => number;
  /** Optional timer scheduler for deterministic tests; defaults to `setTimeout`. */
  scheduleTimeout?: (fn: () => void, ms: number) => unknown;
  /** Optional timer clearer for deterministic tests; defaults to `clearTimeout`. */
  clearScheduledTimeout?: (handle: unknown) => void;
  /** Optional order-source transport override for deterministic offline unit tests. */
  orderSourceTransport?: PreCheckoutOrderSourceTransport;
  /** Optional custom CA bundle for offline real-HTTPS tests while keeping `rejectUnauthorized: true`. */
  tlsCa?: string | Buffer | Array<string | Buffer>;
  /** Optional structured audit sink; defaults to writing one redacted JSON line to `process.stderr`. */
  onAuditLog?: (entry: PreCheckoutAuditEntry) => void;
}

export interface PreCheckoutResponderDiagnostics {
  readonly inFlight: number;
  readonly dedupeSize: number;
  readonly dedupeCapacity: number;
}

type DedupeEntry =
  | { readonly state: "in_flight" }
  | { readonly state: "completed"; readonly expiresAtMonoMs: number };

function isValidToken(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim() && !CONTROL_CHAR_PATTERN.test(value);
}

/**
 * Parses and validates the optional read-only pre-checkout order-source configuration.
 * - Both variables unset -> returns `null` (existing manual mode).
 * - Partial or invalid configuration -> throws `StructuredRpcError` (fails closed, never leaks secrets or URLs).
 */
export function parsePreCheckoutOrderSourceConfig(env: NodeJS.ProcessEnv): PreCheckoutOrderSourceConfig | null {
  const rawUrl = env[PRE_CHECKOUT_ORDER_SOURCE_URL_ENV];
  const rawToken = env[PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV];

  if (rawUrl === undefined && rawToken === undefined) {
    return null;
  }

  if (rawUrl === undefined || rawToken === undefined) {
    throw new StructuredRpcError(
      -32602,
      `${PRE_CHECKOUT_ORDER_SOURCE_URL_ENV} and ${PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV} must both be configured.`,
      "INVALID_ARGUMENTS",
      "host",
      false,
    );
  }

  if (
    rawUrl.length === 0 ||
    rawUrl !== rawUrl.trim() ||
    rawUrl.length > MAX_ORDER_SOURCE_URL_LENGTH ||
    CONTROL_CHAR_PATTERN.test(rawUrl)
  ) {
    throw new StructuredRpcError(
      -32602,
      `${PRE_CHECKOUT_ORDER_SOURCE_URL_ENV} must be a valid HTTPS URL without embedded credentials.`,
      "INVALID_ARGUMENTS",
      "host",
      false,
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new StructuredRpcError(
      -32602,
      `${PRE_CHECKOUT_ORDER_SOURCE_URL_ENV} must be a valid HTTPS URL without embedded credentials.`,
      "INVALID_ARGUMENTS",
      "host",
      false,
    );
  }

  if (
    parsedUrl.protocol !== "https:" ||
    parsedUrl.hostname.length === 0 ||
    parsedUrl.username.length > 0 ||
    parsedUrl.password.length > 0 ||
    parsedUrl.hash.length > 0
  ) {
    throw new StructuredRpcError(
      -32602,
      `${PRE_CHECKOUT_ORDER_SOURCE_URL_ENV} must be a valid HTTPS URL without embedded credentials.`,
      "INVALID_ARGUMENTS",
      "host",
      false,
    );
  }

  if (!isValidToken(rawToken) || (env.TELEGRAM_BOT_TOKEN !== undefined && rawToken === env.TELEGRAM_BOT_TOKEN)) {
    throw new StructuredRpcError(
      -32602,
      `${PRE_CHECKOUT_ORDER_SOURCE_TOKEN_ENV} is invalid or must be distinct from TELEGRAM_BOT_TOKEN.`,
      "INVALID_ARGUMENTS",
      "host",
      false,
    );
  }

  return {
    url: parsedUrl,
    token: rawToken,
  };
}

/**
 * Default strict HTTPS transport for the fixed read-only order source.
 * Enforces `rejectUnauthorized: true`, never follows redirects, enforces a strict byte cap
 * during streaming, and destroys the request immediately on `signal` abort.
 */
export function createHttpsOrderSourceTransport(
  tlsCa?: string | Buffer | Array<string | Buffer>,
): PreCheckoutOrderSourceTransport {
  return (request) =>
    new Promise<PreCheckoutOrderSourceResponse>((resolve, reject) => {
      if (request.url.protocol !== "https:") {
        reject(new OrderLookupFailureError("order_source_error"));
        return;
      }
      if (request.signal.aborted) {
        reject(new OrderLookupFailureError("lookup_timeout"));
        return;
      }

      const bodyBuffer = Buffer.from(request.body, "utf8");
      let settled = false;
      const finishResolve = (response: PreCheckoutOrderSourceResponse) => {
        if (settled) return;
        settled = true;
        resolve(response);
      };
      const finishReject = (error: OrderLookupFailureError) => {
        if (settled) return;
        settled = true;
        reject(error);
      };

      const req = https.request(
        {
          protocol: "https:",
          hostname: request.url.hostname,
          port: request.url.port ? Number(request.url.port) : 443,
          path: `${request.url.pathname}${request.url.search}`,
          method: "POST",
          headers: {
            ...request.headers,
            "content-length": String(bodyBuffer.byteLength),
          },
          rejectUnauthorized: true,
          ...(tlsCa === undefined ? {} : { ca: tlsCa }),
          signal: request.signal,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status !== 200) {
            // Never follow redirects (3xx) and never buffer/forward upstream error bodies.
            res.destroy();
            finishResolve({ status, bodyText: "" });
            return;
          }

          const declaredLengthHeader = res.headers["content-length"];
          const declaredLength =
            typeof declaredLengthHeader === "string" ? Number(declaredLengthHeader.trim()) : Number.NaN;
          if (Number.isFinite(declaredLength) && declaredLength > request.maxResponseBytes) {
            finishReject(new OrderLookupFailureError("invalid_order_response"));
            res.destroy();
            req.destroy();
            return;
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on("data", (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.byteLength;
            if (totalBytes > request.maxResponseBytes) {
              finishReject(new OrderLookupFailureError("invalid_order_response"));
              res.destroy();
              req.destroy();
              return;
            }
            chunks.push(buf);
          });
          res.on("end", () => {
            if (settled) return;
            finishResolve({
              status,
              bodyText: Buffer.concat(chunks, totalBytes).toString("utf8"),
            });
          });
          res.on("error", () => {
            finishReject(
              new OrderLookupFailureError(request.signal.aborted ? "lookup_timeout" : "order_source_error"),
            );
          });
          res.on("aborted", () => {
            finishReject(
              new OrderLookupFailureError(request.signal.aborted ? "lookup_timeout" : "order_source_error"),
            );
          });
        },
      );

      req.on("error", () => {
        finishReject(
          new OrderLookupFailureError(request.signal.aborted ? "lookup_timeout" : "order_source_error"),
        );
      });

      req.end(bodyBuffer);
    });
}

/**
 * Parses and strictly validates the 200 JSON payload from the read-only order source,
 * verifying all three echoed context bindings (`botId`, `environment`, `invoicePayload`)
 * and all required order fields before passing the order into `src/payments.ts`.
 */
export function parseOrderSourceResponse(
  rawText: string,
  expected: { botId: string; environment: string; invoicePayload: string },
): ExpectedPaymentOrder {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new OrderLookupFailureError("invalid_order_response");
  }
  const obj = record(parsed);
  if (!obj) {
    throw new OrderLookupFailureError("invalid_order_response");
  }

  if (
    typeof obj.botId !== "string" ||
    typeof obj.environment !== "string" ||
    typeof obj.invoicePayload !== "string"
  ) {
    throw new OrderLookupFailureError("invalid_order_response");
  }
  if (
    obj.botId !== expected.botId ||
    obj.environment !== expected.environment ||
    obj.invoicePayload !== expected.invoicePayload
  ) {
    throw new OrderLookupFailureError("binding_mismatch");
  }

  if (typeof obj.status !== "string" || !VALID_ORDER_STATUSES.has(obj.status)) {
    throw new OrderLookupFailureError("invalid_order_response");
  }
  if (
    typeof obj.expectedUserId !== "number" ||
    !Number.isSafeInteger(obj.expectedUserId) ||
    obj.expectedUserId <= 0
  ) {
    throw new OrderLookupFailureError("invalid_order_response");
  }
  if (typeof obj.currency !== "string" || !ISO_CURRENCY_PATTERN.test(obj.currency)) {
    throw new OrderLookupFailureError("invalid_order_response");
  }
  if (typeof obj.amount !== "number" || !Number.isSafeInteger(obj.amount) || obj.amount <= 0) {
    throw new OrderLookupFailureError("invalid_order_response");
  }
  if (typeof obj.expiresAtMs !== "number" || !Number.isSafeInteger(obj.expiresAtMs) || obj.expiresAtMs <= 0) {
    throw new OrderLookupFailureError("invalid_order_response");
  }

  let shippingOptionAmounts: Record<string, number> | undefined;
  if (obj.shippingOptionAmounts !== undefined) {
    const rawShipping = record(obj.shippingOptionAmounts);
    if (!rawShipping) {
      throw new OrderLookupFailureError("invalid_order_response");
    }
    const cleanShipping: Record<string, number> = Object.create(null) as Record<string, number>;
    for (const [key, value] of Object.entries(rawShipping)) {
      if (key.length === 0 || typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new OrderLookupFailureError("invalid_order_response");
      }
      cleanShipping[key] = value;
    }
    shippingOptionAmounts = cleanShipping;
  }

  return {
    status: obj.status as ExpectedPaymentOrder["status"],
    expectedUserId: obj.expectedUserId,
    currency: obj.currency,
    amount: obj.amount,
    expiresAtMs: obj.expiresAtMs,
    ...(shippingOptionAmounts === undefined ? {} : { shippingOptionAmounts }),
  };
}

function defaultAuditWriter(entry: PreCheckoutAuditEntry): void {
  process.stderr.write(`${JSON.stringify(entry)}\n`);
}

function composeAbortSignals(signals: AbortSignal[]): AbortSignal {
  return signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
}

/**
 * In-process automatic pre-checkout responder that reuses the shared single `getUpdates`
 * loop, enforces strict 8s total / 3s lookup monotonic budgets, maintains bounded non-evicting
 * dedupe (>=60s post-completion retention), and emits strictly redacted structured stderr audit logs.
 */
export class PreCheckoutAutoResponder {
  private readonly dedupe = new Map<string, DedupeEntry>();
  private readonly inFlightControllers = new Set<AbortController>();
  private readonly inFlightTasks = new Set<Promise<void>>();
  private readonly logSalt = randomBytes(32);
  private readonly totalBudgetMs: number;
  private readonly lookupTimeoutMs: number;
  private readonly dedupeCapacity: number;
  private readonly dedupeRetentionMs: number;
  private readonly maxResponseBytes: number;
  private readonly monotonicNow: () => number;
  private readonly wallNow: () => number;
  private readonly scheduleTimeout: (fn: () => void, ms: number) => unknown;
  private readonly clearScheduledTimeout: (handle: unknown) => void;
  private readonly transport: PreCheckoutOrderSourceTransport;
  private readonly onAuditLog: (entry: PreCheckoutAuditEntry) => void;
  private closed = false;

  constructor(
    private readonly config: PreCheckoutOrderSourceConfig,
    options: PreCheckoutAutoAnswerOptions = {},
  ) {
    const totalBudgetMs = options.totalBudgetMs ?? PRE_CHECKOUT_TOTAL_BUDGET_MS;
    const lookupTimeoutMs = options.lookupTimeoutMs ?? PRE_CHECKOUT_LOOKUP_TIMEOUT_MS;
    const dedupeCapacity = options.dedupeCapacity ?? DEFAULT_PRE_CHECKOUT_DEDUPE_CAPACITY;
    const dedupeRetentionMs = options.dedupeRetentionMs ?? PRE_CHECKOUT_DEDUPE_MIN_RETENTION_MS;
    const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_ORDER_SOURCE_RESPONSE_BYTES;

    if (!Number.isSafeInteger(totalBudgetMs) || totalBudgetMs <= 0) {
      throw new RangeError("totalBudgetMs must be a positive integer.");
    }
    if (!Number.isSafeInteger(lookupTimeoutMs) || lookupTimeoutMs <= 0) {
      throw new RangeError("lookupTimeoutMs must be a positive integer.");
    }
    if (!Number.isSafeInteger(dedupeCapacity) || dedupeCapacity <= 0) {
      throw new RangeError("dedupeCapacity must be a positive integer.");
    }
    if (!Number.isSafeInteger(dedupeRetentionMs) || dedupeRetentionMs < PRE_CHECKOUT_DEDUPE_MIN_RETENTION_MS) {
      throw new RangeError(`dedupeRetentionMs must be at least ${PRE_CHECKOUT_DEDUPE_MIN_RETENTION_MS}ms.`);
    }
    if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
      throw new RangeError("maxResponseBytes must be a positive integer.");
    }

    this.totalBudgetMs = totalBudgetMs;
    this.lookupTimeoutMs = Math.min(lookupTimeoutMs, totalBudgetMs);
    this.dedupeCapacity = dedupeCapacity;
    this.dedupeRetentionMs = dedupeRetentionMs;
    this.maxResponseBytes = maxResponseBytes;
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.wallNow = options.wallNow ?? Date.now;
    this.scheduleTimeout = options.scheduleTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearScheduledTimeout =
      options.clearScheduledTimeout ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.transport = options.orderSourceTransport ?? createHttpsOrderSourceTransport(options.tlsCa);
    this.onAuditLog = options.onAuditLog ?? defaultAuditWriter;
  }

  /**
   * Synchronously reserves `(environment, botId, queryId)` and launches asynchronous
   * read-only lookup + `answerPreCheckoutQuery` without blocking `processBatch` or event fan-out.
   */
  register(params: {
    api: TelegramBotApi;
    identity: VerifiedBotIdentity;
    updateId: number;
    rawQuery: unknown;
    batchReceivedMonoMs: number;
  }): void {
    if (this.closed) return;

    const query = record(params.rawQuery);
    const queryId = typeof query?.id === "string" && query.id.trim().length > 0 ? query.id : undefined;
    const nowMono = this.monotonicNow();

    if (!query || !queryId) {
      this.emitAudit({
        event: "telegram.pre_checkout.auto_answer",
        schemaVersion: 1,
        correlationId: this.correlationDigest([params.api.environment, params.identity.id, "invalid", params.updateId]),
        decision: "rejected",
        reasonCode: "invalid_query",
        dedupe: "bypassed",
        sendOutcome: "not_sent",
        durationMs: this.elapsedMs(params.batchReceivedMonoMs, nowMono),
      });
      return;
    }

    const identityTuple = [params.api.environment, params.identity.id, queryId] as const;
    const dedupeKey = createHash("sha256").update(JSON.stringify(identityTuple)).digest("hex");
    const correlationId = this.correlationDigest(identityTuple);

    this.purgeExpiredDedupe(nowMono);

    if (this.dedupe.has(dedupeKey)) {
      this.emitAudit({
        event: "telegram.pre_checkout.auto_answer",
        schemaVersion: 1,
        correlationId,
        decision: "skipped",
        reasonCode: "duplicate_query",
        dedupe: "duplicate",
        sendOutcome: "not_sent",
        durationMs: this.elapsedMs(params.batchReceivedMonoMs, nowMono),
      });
      return;
    }

    if (this.dedupe.size >= this.dedupeCapacity) {
      this.emitAudit({
        event: "telegram.pre_checkout.auto_answer",
        schemaVersion: 1,
        correlationId,
        decision: "overloaded",
        reasonCode: "dedupe_capacity_exceeded",
        dedupe: "overloaded",
        sendOutcome: "not_sent",
        durationMs: this.elapsedMs(params.batchReceivedMonoMs, nowMono),
      });
      return;
    }

    // Reserve synchronously BEFORE launching any async I/O.
    this.dedupe.set(dedupeKey, { state: "in_flight" });

    const task = this.executeQuery({
      api: params.api,
      identity: params.identity,
      rawQuery: query,
      queryId,
      correlationId,
      batchReceivedMonoMs: params.batchReceivedMonoMs,
    })
      .catch(() => undefined)
      .finally(() => {
        this.inFlightTasks.delete(task);
        this.dedupe.set(dedupeKey, {
          state: "completed",
          expiresAtMonoMs: this.monotonicNow() + this.dedupeRetentionMs,
        });
      });

    this.inFlightTasks.add(task);
  }

  /** Aborts all in-flight tasks on process/server shutdown. Not called on stream cancellation. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const controller of this.inFlightControllers) {
      controller.abort();
    }
    this.inFlightControllers.clear();
  }

  diagnostics(): PreCheckoutResponderDiagnostics {
    this.purgeExpiredDedupe(this.monotonicNow());
    return {
      inFlight: this.inFlightTasks.size,
      dedupeSize: this.dedupe.size,
      dedupeCapacity: this.dedupeCapacity,
    };
  }

  async waitForInFlight(): Promise<void> {
    await Promise.allSettled([...this.inFlightTasks]);
  }

  private async executeQuery(params: {
    api: TelegramBotApi;
    identity: VerifiedBotIdentity;
    rawQuery: RecordValue;
    queryId: string;
    correlationId: string;
    batchReceivedMonoMs: number;
  }): Promise<void> {
    const totalDeadlineMonoMs = params.batchReceivedMonoMs + this.totalBudgetMs;
    const beforeLookupMonoMs = this.monotonicNow();
    if (this.closed) {
      this.emitAudit({
        event: "telegram.pre_checkout.auto_answer",
        schemaVersion: 1,
        correlationId: params.correlationId,
        decision: "skipped",
        reasonCode: "shutdown_aborted",
        dedupe: "accepted",
        sendOutcome: "not_sent",
        durationMs: this.elapsedMs(params.batchReceivedMonoMs, beforeLookupMonoMs),
      });
      return;
    }

    const remainingBeforeLookupMs = totalDeadlineMonoMs - beforeLookupMonoMs;
    if (!Number.isFinite(remainingBeforeLookupMs) || remainingBeforeLookupMs <= 0) {
      this.emitAudit({
        event: "telegram.pre_checkout.auto_answer",
        schemaVersion: 1,
        correlationId: params.correlationId,
        decision: "skipped",
        reasonCode: "budget_exhausted",
        dedupe: "accepted",
        sendOutcome: "not_sent",
        durationMs: this.elapsedMs(params.batchReceivedMonoMs, beforeLookupMonoMs),
      });
      return;
    }

    const shutdownController = new AbortController();
    this.inFlightControllers.add(shutdownController);

    let lookupDurationMs: number | undefined;
    try {
      const lookupBudgetMs = Math.min(this.lookupTimeoutMs, remainingBeforeLookupMs);
      const evaluation = await evaluatePreCheckoutQueryDetailed(
        params.rawQuery,
        async (invoicePayload, lookupSignal) => {
          const lookupStart = this.monotonicNow();
          try {
            const combinedSignal = lookupSignal
              ? composeAbortSignals([lookupSignal, shutdownController.signal])
              : shutdownController.signal;
            return await this.lookupOrderFromSource(
              {
                botId: params.identity.id,
                environment: params.api.environment,
                invoicePayload,
              },
              combinedSignal,
            );
          } finally {
            lookupDurationMs = this.elapsedMs(lookupStart, this.monotonicNow());
          }
        },
        {
          observedAtMs: beforeLookupMonoMs,
          deadlineMs: lookupBudgetMs,
          now: this.monotonicNow,
          wallNow: this.wallNow,
          requireExpectedUserId: true,
          requireExpiresAtMs: true,
          scheduleTimeout: this.scheduleTimeout,
          clearScheduledTimeout: this.clearScheduledTimeout,
        },
      );

      const afterEvalMonoMs = this.monotonicNow();
      if (this.closed) {
        this.emitAudit({
          event: "telegram.pre_checkout.auto_answer",
          schemaVersion: 1,
          correlationId: params.correlationId,
          decision: "skipped",
          reasonCode: "shutdown_aborted",
          dedupe: "accepted",
          sendOutcome: "not_sent",
          durationMs: this.elapsedMs(params.batchReceivedMonoMs, afterEvalMonoMs),
          ...(lookupDurationMs === undefined ? {} : { lookupDurationMs }),
        });
        return;
      }

      if (!evaluation) {
        this.emitAudit({
          event: "telegram.pre_checkout.auto_answer",
          schemaVersion: 1,
          correlationId: params.correlationId,
          decision: "rejected",
          reasonCode: "invalid_query",
          dedupe: "accepted",
          sendOutcome: "not_sent",
          durationMs: this.elapsedMs(params.batchReceivedMonoMs, afterEvalMonoMs),
          ...(lookupDurationMs === undefined ? {} : { lookupDurationMs }),
        });
        return;
      }

      const remainingForAnswerMs = totalDeadlineMonoMs - afterEvalMonoMs;
      if (!Number.isFinite(remainingForAnswerMs) || remainingForAnswerMs <= 0) {
        this.emitAudit({
          event: "telegram.pre_checkout.auto_answer",
          schemaVersion: 1,
          correlationId: params.correlationId,
          decision: "skipped",
          reasonCode: "budget_exhausted",
          dedupe: "accepted",
          sendOutcome: "not_sent",
          durationMs: this.elapsedMs(params.batchReceivedMonoMs, afterEvalMonoMs),
          ...(lookupDurationMs === undefined ? {} : { lookupDurationMs }),
        });
        return;
      }

      // Final pre-send expiration guard right before issuing answerPreCheckoutQuery.
      let decision: PreCheckoutDecision = evaluation.decision;
      let reasonCode: PreCheckoutAuditReasonCode = evaluation.reasonCode;
      if (decision.ok) {
        const wallMs = this.wallNow();
        if (
          evaluation.orderExpiresAtMs === undefined ||
          !Number.isFinite(wallMs) ||
          wallMs >= evaluation.orderExpiresAtMs
        ) {
          decision = {
            preCheckoutQueryId: params.queryId,
            ok: false,
            errorMessage: PRE_CHECKOUT_ERROR_MESSAGES.expired,
          };
          reasonCode = "order_expired";
        }
      }

      const body = preparePaymentRequest(
        "answerPreCheckoutQuery",
        decision.ok
          ? { pre_checkout_query_id: decision.preCheckoutQueryId, ok: true }
          : {
              pre_checkout_query_id: decision.preCheckoutQueryId,
              ok: false,
              error_message: decision.errorMessage!,
            },
        () => {
          throw new BotApiError("Provider token is not used for answerPreCheckoutQuery.");
        },
      );

      const answerAbort = new AbortController();
      const answerSignal = composeAbortSignals([answerAbort.signal, shutdownController.signal]);
      const answerStartMonoMs = this.monotonicNow();
      const answerTimeoutHandle = this.scheduleTimeout(
        () => answerAbort.abort(),
        Math.max(1, Math.ceil(remainingForAnswerMs)),
      );

      let sendOutcome: PreCheckoutSendOutcome;
      try {
        await params.api.answerPreCheckoutQuery(body, answerSignal);
        sendOutcome = "sent";
      } catch (error) {
        if (error instanceof BotApiError && !error.deliveryUnknown) {
          sendOutcome = "failed";
        } else {
          sendOutcome = "unknown";
        }
      } finally {
        this.clearScheduledTimeout(answerTimeoutHandle);
      }

      const finishedMonoMs = this.monotonicNow();
      this.emitAudit({
        event: "telegram.pre_checkout.auto_answer",
        schemaVersion: 1,
        correlationId: params.correlationId,
        decision: decision.ok ? "approved" : "rejected",
        reasonCode,
        dedupe: "accepted",
        sendOutcome,
        durationMs: this.elapsedMs(params.batchReceivedMonoMs, finishedMonoMs),
        ...(lookupDurationMs === undefined ? {} : { lookupDurationMs }),
        answerDurationMs: this.elapsedMs(answerStartMonoMs, finishedMonoMs),
      });
    } finally {
      this.inFlightControllers.delete(shutdownController);
    }
  }

  private async lookupOrderFromSource(
    requestFields: { botId: string; environment: string; invoicePayload: string },
    signal: AbortSignal,
  ): Promise<ExpectedPaymentOrder> {
    if (signal.aborted) {
      throw new OrderLookupFailureError("lookup_timeout");
    }

    const requestBody = JSON.stringify({
      botId: requestFields.botId,
      environment: requestFields.environment,
      invoicePayload: requestFields.invoicePayload,
    });

    let response: PreCheckoutOrderSourceResponse;
    try {
      response = await this.transport({
        url: this.config.url,
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${this.config.token}`,
        },
        body: requestBody,
        signal,
        maxResponseBytes: this.maxResponseBytes,
      });
    } catch (error) {
      if (error instanceof OrderLookupFailureError) {
        throw error;
      }
      throw new OrderLookupFailureError(signal.aborted ? "lookup_timeout" : "order_source_error");
    }

    if (response.status === 404) {
      throw new OrderLookupFailureError("order_not_found");
    }
    if (response.status !== 200) {
      throw new OrderLookupFailureError("order_source_http_error");
    }
    if (Buffer.byteLength(response.bodyText, "utf8") > this.maxResponseBytes) {
      throw new OrderLookupFailureError("invalid_order_response");
    }

    return parseOrderSourceResponse(response.bodyText, requestFields);
  }

  private purgeExpiredDedupe(nowMono: number): void {
    for (const [key, entry] of this.dedupe.entries()) {
      if (entry.state === "completed" && entry.expiresAtMonoMs <= nowMono) {
        this.dedupe.delete(key);
      }
    }
  }

  private correlationDigest(parts: readonly (string | number)[]): string {
    return createHmac("sha256", this.logSalt)
      .update(JSON.stringify(parts))
      .digest("hex")
      .slice(0, 16);
  }

  private elapsedMs(startMonoMs: number, endMonoMs: number): number {
    const delta = endMonoMs - startMonoMs;
    return Number.isFinite(delta) && delta > 0 ? Math.round(delta) : 0;
  }

  private emitAudit(entry: PreCheckoutAuditEntry): void {
    try {
      this.onAuditLog(entry);
    } catch {
      // Audit logging must never disrupt event processing.
    }
  }
}
