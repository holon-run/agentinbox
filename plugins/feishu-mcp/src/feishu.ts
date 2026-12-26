import { createReadStream } from "node:fs";
import { basename } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { Client, EventDispatcher, WSClient, withTenantToken, withUserAccessToken, type Logger } from "@larksuiteoapi/node-sdk";
import { FeishuError, nonEmpty, record, type RecordValue } from "./common";
import type { OapiCallFailure, OapiCallRequest, OapiCaller } from "./oapi";

export const MESSAGE_EVENT = "im.message.receive_v1";
const DEFAULT_BASE = "https://open.feishu.cn/open-apis";
const MAX_RETRY_AFTER_MS = 600_000;
const IDENTITY_REQUEST_TIMEOUT_MS = 10_000;
const OAPI_REQUEST_TIMEOUT_MS = 15_000;
const silentLogger: Logger = { error() {}, warn() {}, info() {}, debug() {}, trace() {} };

const AUTH_API_CODES = new Set([10003, 10014, 99991661, 99991663, 99991664, 99991668, 99991671, 99991677]);
const PERMISSION_API_CODES = new Set([99991672, 99991679]);
const CREDENTIAL_MARKERS = ["token", "secret", "bearer", "password", "api_key", "api-key", "apikey"];

export class FeishuAuthError extends FeishuError {}
export class FeishuPermissionError extends FeishuError {}
export class FeishuIdentityError extends FeishuError {}
export class FeishuTransportError extends FeishuError {}
export class FeishuRateLimitError extends FeishuError {
  constructor(message: string, readonly retryAfterMs?: number) {
    super(message);
  }
}

export interface VerifiedAppIdentity {
  appId: string;
  environment: string;
  botOpenId: string;
}

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "failed";
export interface LiveFeed {
  start(receive: (event: unknown) => void, transition: (status: ConnectionState) => void): void;
  close(): void;
}

export interface AppIdentityApi {
  readonly env: NodeJS.ProcessEnv;
  readonly environment: string;
  verifyAppIdentity(signal?: AbortSignal): Promise<VerifiedAppIdentity>;
}

export interface Outbound {
  botOpenId(): Promise<string>;
  send(destination: Destination, type: "text" | "post" | "file", content: string): Promise<RecordValue>;
  upload(path: string, fileName?: string, fileType?: UploadType): Promise<string>;
}

export const uploadTypes = ["opus", "mp4", "pdf", "doc", "xls", "ppt", "stream"] as const;
type UploadType = typeof uploadTypes[number];
export type Destination = { uuid?: string } & ({ chatId: string } | { replyToMessageId: string; replyInThread?: boolean });
export type ExportType = "doc" | "docx" | "sheet" | "bitable";
export type ExportFormat = "markdown" | "xlsx" | "csv" | "base";
type MessageListParams = NonNullable<Parameters<Client["im"]["message"]["list"]>[0]>["params"];
type Download = { getReadableStream(): Readable; headers: Record<string, unknown> };

export interface MessageApi {
  listChats(params: { page_size: number; page_token?: string }): Promise<RecordValue>;
  getChat(id: string): Promise<RecordValue>;
  getMessage(id: string): Promise<RecordValue>;
  listMessages(params: MessageListParams): Promise<RecordValue>;
  messageResource(messageId: string, key: string, type: "image" | "file"): Promise<Readable>;
  driveFile(token: string): Promise<Readable>;
  wikiDocument(token: string): Promise<{ type: "doc" | "docx"; token: string }>;
  exportDocument(type: ExportType, token: string, format: ExportFormat, subId?: string): Promise<Readable>;
}

export function validatePrincipalId(value: string): boolean {
  if (!value || Buffer.byteLength(value, "utf8") > 128 || /[\s@?#\x00-\x1f\x7f]/.test(value)) {
    return false;
  }
  const lower = value.toLowerCase();
  return !CREDENTIAL_MARKERS.some((marker) => lower.includes(marker));
}

function parseRetryAfterMs(headers: RecordValue | undefined): number | undefined {
  const raw = headers?.["retry-after"] ?? headers?.["Retry-After"];
  if (typeof raw !== "string" && typeof raw !== "number") return undefined;
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const seconds = Number(trimmed);
  if (!Number.isSafeInteger(seconds) || seconds < 0) return undefined;
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

function classifyUpstreamFailure(error: unknown): never {
  if (
    error instanceof FeishuAuthError ||
    error instanceof FeishuPermissionError ||
    error instanceof FeishuIdentityError ||
    error instanceof FeishuRateLimitError ||
    error instanceof FeishuTransportError
  ) {
    throw error;
  }
  const errObj = record(error);
  const response = record(errObj?.response);
  const status = typeof response?.status === "number" ? response.status : undefined;
  const data = record(response?.data);
  const apiCode = typeof data?.code === "number" ? data.code : undefined;

  if (status === 401 || (apiCode !== undefined && AUTH_API_CODES.has(apiCode))) {
    throw new FeishuAuthError("Feishu authentication failed.");
  }
  if (status === 403 || (apiCode !== undefined && PERMISSION_API_CODES.has(apiCode))) {
    throw new FeishuPermissionError("Feishu permission denied.");
  }
  if (status === 429) {
    throw new FeishuRateLimitError("Feishu upstream rate limited.", parseRetryAfterMs(record(response?.headers)));
  }
  if ((status !== undefined && status >= 500) || status === undefined) {
    throw new FeishuTransportError("Feishu upstream is unavailable.");
  }
  throw new FeishuIdentityError("Could not verify Feishu app identity.");
}

export class FeishuClient implements LiveFeed, AppIdentityApi, Outbound, MessageApi, OapiCaller {
  readonly env: NodeJS.ProcessEnv;
  readonly environment: string;
  private readonly domain: string;
  private readonly appId?: string;
  private readonly appSecret?: string;
  private readonly token?: string;
  private readonly userToken?: string;
  private readonly api: Client;
  private botIdentity?: Promise<string>;
  private verifiedApp?: Promise<VerifiedAppIdentity>;
  private ws?: WSClient;
  private liveGeneration = 0;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
    this.appId = nonEmpty(env.FEISHU_APP_ID);
    this.appSecret = nonEmpty(env.FEISHU_APP_SECRET);
    this.token = nonEmpty(env.FEISHU_TENANT_ACCESS_TOKEN);
    this.userToken = nonEmpty(env.FEISHU_USER_ACCESS_TOKEN);
    if (this.token && (this.appId || this.appSecret)) {
      throw new FeishuAuthError("Configure either a Feishu app credential pair or a tenant token, not both.");
    }
    if ((this.appId && !this.appSecret) || (!this.appId && this.appSecret)) {
      throw new FeishuAuthError("Configure both FEISHU_APP_ID and FEISHU_APP_SECRET.");
    }
    if (!this.appId && !this.token && !this.userToken) {
      throw new FeishuAuthError("Configure FEISHU_APP_ID and FEISHU_APP_SECRET, or FEISHU_TENANT_ACCESS_TOKEN for tools only.");
    }
    const parsed = parseDomain(env.FEISHU_API_BASE);
    this.domain = parsed.domain;
    this.environment = parsed.environment;
    this.api = new Client({
      // SDK construction requires an app pair even with token exchange disabled.
      // These sentinels are never sent; options supplies the explicit bearer token.
      appId: this.appId ?? "token-only", appSecret: this.appSecret ?? "unused",
      domain: this.domain, logger: silentLogger, disableTokenCache: !this.appId,
    });
  }

  private get options() {
    if (!this.hasTenantAuth()) {
      throw new FeishuAuthError("Feishu bot tools require FEISHU_APP_ID and FEISHU_APP_SECRET, or FEISHU_TENANT_ACCESS_TOKEN.");
    }
    return this.token ? withTenantToken(this.token) : undefined;
  }

  hasTenantAuth(): boolean {
    return Boolean((this.appId && this.appSecret) || this.token);
  }

  hasUserAuth(): boolean {
    return Boolean(this.userToken);
  }

  async callOapi(request: OapiCallRequest): Promise<RecordValue> {
    let requestOptions: ReturnType<typeof withTenantToken> | ReturnType<typeof withUserAccessToken> | undefined;
    if (request.identity === "user") {
      if (!this.userToken) {
        const failure: OapiCallFailure = { httpStatus: 401, isAuthTokenError: true };
        throw failure;
      }
      requestOptions = withUserAccessToken(this.userToken);
    } else {
      if (!this.hasTenantAuth()) {
        const failure: OapiCallFailure = { httpStatus: 401, isAuthTokenError: true };
        throw failure;
      }
      requestOptions = this.options;
    }

    let raw: unknown;
    try {
      raw = await this.api.request(
        {
          method: request.method,
          url: request.path,
          ...(request.query ? { params: request.query } : {}),
          ...(request.body ? { data: request.body } : {}),
          timeout: OAPI_REQUEST_TIMEOUT_MS,
        },
        requestOptions,
      );
    } catch (error) {
      throw extractOapiFailure(error);
    }

    const response = record(raw);
    const code = typeof response?.code === "number" ? response.code : undefined;
    if (code !== undefined && code !== 0) {
      const failure: OapiCallFailure = { httpStatus: 200, apiCode: code };
      throw failure;
    }
    const data = record(response?.data);
    if (code === 0 && data) {
      return data;
    }
    const failure: OapiCallFailure = { isTransportError: true };
    throw failure;
  }

  start(receive: (event: unknown) => void, transition: (status: ConnectionState) => void): void {
    if (!this.appId || !this.appSecret) {
      throw new FeishuAuthError("Live Feishu events require FEISHU_APP_ID and FEISHU_APP_SECRET.");
    }
    if (this.ws) return;
    const generation = ++this.liveGeneration;
    const safeReceive = (event: unknown) => {
      if (this.liveGeneration !== generation) return;
      const obj = record(event);
      if (obj && !nonEmpty(obj.event_type) && !nonEmpty(record(obj.header)?.event_type)) {
        receive({ ...obj, event_type: MESSAGE_EVENT });
        return;
      }
      receive(event);
    };
    const safeTransition = (status: ConnectionState) => {
      if (this.liveGeneration !== generation) return;
      transition(status);
    };
    const eventDispatcher = new EventDispatcher({ logger: silentLogger }).register({
      [MESSAGE_EVENT]: async (event) => { safeReceive(event); },
    });
    const ws = new WSClient({
      appId: this.appId, appSecret: this.appSecret, domain: this.domain, logger: silentLogger,
      autoReconnect: true, handshakeTimeoutMs: 10_000, wsConfig: { pingTimeout: 45 },
      onReady: () => safeTransition("connected"),
      onReconnecting: () => safeTransition("reconnecting"),
      onReconnected: () => safeTransition("connected"),
      onError: () => safeTransition("failed"),
    });
    this.ws = ws;
    safeTransition("connecting");
    void ws.start({ eventDispatcher }).catch(() => safeTransition("failed"));
  }

  close(): void {
    this.liveGeneration++;
    const ws = this.ws;
    this.ws = undefined;
    if (!ws) return;
    ws.close({ force: true });
    // If close() ran synchronously inside WSClient's onReconnecting callback,
    // reConnect() still schedules its reconnect timer immediately after returning;
    // closing again on the microtask clears that timer without reconnecting.
    queueMicrotask(() => {
      try {
        ws.close({ force: true });
      } catch {
        // Ignore duplicate close errors on an already terminated socket.
      }
    });
  }

  /**
   * Side-effect-free upstream app and environment verification for `events/stream`.
   * Verifies app credentials via `GET /open-apis/bot/v3/info` with a bounded
   * timeout without opening a WebSocket or consuming events.
   */
  verifyAppIdentity(signal?: AbortSignal): Promise<VerifiedAppIdentity> {
    if (!this.appId || !this.appSecret) {
      return Promise.reject(new FeishuAuthError("Live Feishu events require FEISHU_APP_ID and FEISHU_APP_SECRET."));
    }
    if (!validatePrincipalId(this.appId)) {
      return Promise.reject(new FeishuIdentityError("FEISHU_APP_ID is invalid."));
    }
    const appId = this.appId;
    if (this.verifiedApp) return this.verifiedApp;
    const lookup = this.fetchBotOpenId(signal)
      .then((botOpenId) => ({ appId, environment: this.environment, botOpenId }))
      .catch((error) => {
        if (this.verifiedApp === lookup) {
          this.verifiedApp = undefined;
        }
        throw error;
      });
    this.verifiedApp = lookup;
    return lookup;
  }

  botOpenId(): Promise<string> {
    this.botIdentity ??= this.fetchBotOpenId().catch(() => {
      this.botIdentity = undefined;
      throw new FeishuError("Could not resolve the Feishu bot open_id.");
    });
    return this.botIdentity;
  }

  private async fetchBotOpenId(signal?: AbortSignal): Promise<string> {
    let raw: unknown;
    try {
      raw = await this.api.request(
        {
          method: "GET",
          url: "/open-apis/bot/v3/info",
          timeout: IDENTITY_REQUEST_TIMEOUT_MS,
          ...(signal === undefined ? {} : { signal }),
        },
        this.options,
      );
    } catch (error) {
      classifyUpstreamFailure(error);
    }
    const response = record(raw);
    const code = response?.code;
    if (typeof code === "number" && code !== 0) {
      if (AUTH_API_CODES.has(code)) {
        throw new FeishuAuthError("Feishu authentication failed.");
      }
      if (PERMISSION_API_CODES.has(code)) {
        throw new FeishuPermissionError("Feishu permission denied.");
      }
      throw new FeishuIdentityError("Could not verify Feishu app identity.");
    }
    const bot = record(response?.bot ?? record(response?.data)?.bot);
    const id = nonEmpty(bot?.open_id);
    if (code !== 0 || !id) {
      throw new FeishuIdentityError("Could not resolve the Feishu bot open_id.");
    }
    return id;
  }

  async send(destination: Destination, type: "text" | "post" | "file", content: string): Promise<RecordValue> {
    const data = { msg_type: type, content, uuid: destination.uuid };
    const result = await apiResult("Feishu message delivery failed.", () =>
      "replyToMessageId" in destination
        ? this.api.im.message.reply({ path: { message_id: destination.replyToMessageId },
          data: { ...data, reply_in_thread: destination.replyInThread } }, this.options)
        : this.api.im.message.create({ params: { receive_id_type: "chat_id" }, data: { ...data, receive_id: destination.chatId } }, this.options));
    const messageId = nonEmpty(result.message_id);
    if (!messageId) throw new FeishuError("Feishu did not return a message ID.");
    return { messageId, chatId: nonEmpty(result.chat_id) ?? ("chatId" in destination ? destination.chatId : undefined) };
  }

  async upload(path: string, fileName = basename(path), fileType: UploadType = "stream"): Promise<string> {
    const file = createReadStream(path);
    try {
      const result = await apiResult("Feishu file upload failed.", () =>
        // The generated upload helper drops the API envelope; use the SDK's
        // generic request so upload failures are checked against the API code.
        this.api.request({ method: "POST", url: "/open-apis/im/v1/files",
          headers: { "Content-Type": "multipart/form-data" },
          data: { file_type: fileType, file_name: fileName, file } }, this.options));
      const key = nonEmpty(result.file_key);
      if (!key) throw new FeishuError("Feishu did not return a file key.");
      return key;
    } finally {
      file.destroy();
    }
  }

  listChats(params: { page_size: number; page_token?: string }): Promise<RecordValue> {
    return apiResult("Feishu chat listing failed. Check bot permissions.", () =>
      this.api.im.chat.list({ params }, this.options));
  }

  getChat(id: string): Promise<RecordValue> {
    return apiResult("Feishu chat lookup failed. Check bot access.", () =>
      this.api.im.chat.get({ path: { chat_id: id } }, this.options));
  }

  async getMessage(id: string): Promise<RecordValue> {
    const data = await apiResult("Feishu message lookup failed.", () =>
      this.api.im.message.get({ path: { message_id: id } }, this.options));
    const item = Array.isArray(data.items) ? data.items.map(record).find((row) => row?.message_id === id) : undefined;
    if (!item) throw new FeishuError("Feishu did not return the requested message.");
    return item;
  }

  listMessages(params: MessageListParams): Promise<RecordValue> {
    return apiResult("Feishu message history lookup failed.", () =>
      this.api.im.message.list({ params }, this.options));
  }

  messageResource(messageId: string, key: string, type: "image" | "file"): Promise<Readable> {
    return download(() => this.api.im.messageResource.get({
      path: { message_id: messageId, file_key: key }, params: { type },
    }, this.options));
  }

  driveFile(token: string): Promise<Readable> {
    return download(() => this.api.drive.file.download({ path: { file_token: token } }, this.options));
  }

  async wikiDocument(token: string): Promise<{ type: "doc" | "docx"; token: string }> {
    const data = await apiResult("Feishu wiki node lookup failed.", () =>
      this.api.wiki.space.getNode({ params: { token } }, this.options));
    const node = record(data.node);
    if ((node?.obj_type !== "doc" && node?.obj_type !== "docx") || !isApiId(node.obj_token)) {
      throw new FeishuError("Feishu wiki node does not reference a supported document.");
    }
    return { type: node.obj_type, token: node.obj_token };
  }

  async exportDocument(type: ExportType, token: string, format: ExportFormat, subId?: string): Promise<Readable> {
    // Like the official CLI, fetch Markdown directly instead of starting a Drive export job.
    if (format === "markdown") {
      const data = await apiResult("Feishu Markdown export failed.", () =>
        this.api.request({ method: "POST", url: `/open-apis/docs_ai/v1/documents/${token}/fetch`,
          data: { format: "markdown" } }, this.options));
      const content = record(data.document)?.content;
      if (typeof content !== "string") throw new FeishuError("Feishu did not return Markdown content.");
      return Readable.from([Buffer.from(content, "utf8")]);
    }
    const created = await apiResult("Feishu document export could not be started.", () =>
      this.api.drive.exportTask.create({ data: { type, token, file_extension: format, sub_id: subId } }, this.options));
    if (!isApiId(created.ticket)) throw new FeishuError("Feishu did not return an export ticket.");
    const ticket = created.ticket;
    for (let attempt = 0; attempt < 10; attempt++) {
      if (attempt > 0) await delay(1_000);
      const data = await apiResult("Feishu document export status lookup failed.", () =>
        this.api.drive.exportTask.get({ path: { ticket }, params: { token } }, this.options));
      const result = record(data.result);
      const status = result?.job_status;
      const fileToken = result?.file_token;
      if (status === 0 && isApiId(fileToken)) {
        return download(() => this.api.drive.exportTask.download({ path: { file_token: fileToken } }, this.options));
      }
      if (status !== 0 && status !== 1 && status !== 2) throw new FeishuError("Feishu document export failed.");
    }
    throw new FeishuError("Feishu document export is still pending; nothing was saved.");
  }
}

export function isApiId(value: unknown): value is string {
  // The SDK interpolates path parameters without escaping them.
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(value);
}

function extractOapiFailure(error: unknown): OapiCallFailure {
  const primary = Array.isArray(error) ? error[0] : error;
  const secondary = Array.isArray(error) ? record(error[1]) : undefined;
  const errObj = record(primary);
  const response = record(errObj?.response);
  const data = record(response?.data) ?? secondary;
  const isAuthTokenError =
    primary instanceof Error && (primary.name === "AccessTokenError" || primary.name === "ClientAssertionError");
  const status =
    typeof response?.status === "number"
      ? response.status
      : typeof errObj?.statusCode === "number"
        ? errObj.statusCode
        : undefined;
  const apiCode =
    typeof data?.code === "number"
      ? data.code
      : typeof errObj?.code === "number"
        ? errObj.code
        : undefined;
  return {
    httpStatus: status,
    apiCode,
    isAuthTokenError,
    isTransportError: status === undefined && apiCode === undefined && !isAuthTokenError,
  };
}

async function download(request: () => Promise<Download>): Promise<Readable> {
  try {
    const result = await request();
    const stream = result.getReadableStream();
    const contentType = String(result.headers?.["content-type"] ?? "");
    // JSON error envelopes can arrive with a successful HTTP status.
    if (/[/+]json(?:[;\s]|$)/i.test(contentType) && !result.headers?.["content-disposition"]) {
      stream.destroy();
      throw new Error();
    }
    return stream;
  } catch {
    throw new FeishuError("Feishu attachment download failed.");
  }
}

export async function apiResult(message: string, request: () => Promise<unknown>): Promise<RecordValue> {
  try {
    const response = record(await request());
    const data = record(response?.data);
    if (response?.code === 0 && data) return data;
  } catch {
    // SDK errors can include the complete request config (including credentials).
  }
  throw new FeishuError(message);
}

function parseDomain(raw: string | undefined): { domain: string; environment: string } {
  try {
    const url = new URL(raw ?? DEFAULT_BASE);
    if (url.username || url.password || url.search || url.hash ||
        !["/", "/open-apis", "/open-apis/"].includes(url.pathname) ||
        (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
      throw new Error();
    }
    const host = url.host.toLowerCase();
    const schemePrefix = url.protocol === "http:" && url.port === "" ? "http:" : "";
    const environment = `${schemePrefix}${host}`;
    if (!environment || Buffer.byteLength(environment, "utf8") > 128 || /[\s@?#\x00-\x1f\x7f]/.test(environment)) {
      throw new Error();
    }
    return { domain: url.origin, environment };
  } catch {
    throw new FeishuError("FEISHU_API_BASE must be an HTTPS origin or its /open-apis base (HTTP only for localhost tests).");
  }
}
