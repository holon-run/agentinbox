import { createReadStream } from "node:fs";
import { basename } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { Client, EventDispatcher, WSClient, withTenantToken, type Logger } from "@larksuiteoapi/node-sdk";
import { FeishuError, nonEmpty, record, type RecordValue } from "./common";

export const MESSAGE_EVENT = "im.message.receive_v1";
const DEFAULT_BASE = "https://open.feishu.cn/open-apis";
const silentLogger: Logger = { error() {}, warn() {}, info() {}, debug() {}, trace() {} };

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "failed";
export interface LiveFeed {
  start(receive: (event: unknown) => void, transition: (status: ConnectionState) => void): void;
  close(): void;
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

export class FeishuClient implements LiveFeed, Outbound, MessageApi {
  private readonly domain: string;
  private readonly appId?: string;
  private readonly appSecret?: string;
  private readonly token?: string;
  private readonly api: Client;
  private botIdentity?: Promise<string>;
  private ws?: WSClient;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.appId = nonEmpty(env.FEISHU_APP_ID);
    this.appSecret = nonEmpty(env.FEISHU_APP_SECRET);
    this.token = nonEmpty(env.FEISHU_TENANT_ACCESS_TOKEN);
    if (this.token && (this.appId || this.appSecret)) {
      throw new FeishuError("Configure either a Feishu app credential pair or a tenant token, not both.");
    }
    if ((!this.appId || !this.appSecret) && !this.token) {
      throw new FeishuError("Configure FEISHU_APP_ID and FEISHU_APP_SECRET, or FEISHU_TENANT_ACCESS_TOKEN for tools only.");
    }
    this.domain = parseDomain(env.FEISHU_API_BASE);
    this.api = new Client({
      // SDK construction requires an app pair even with token exchange disabled.
      // These sentinels are never sent; options supplies the explicit bearer token.
      appId: this.appId ?? "tenant-token-only", appSecret: this.appSecret ?? "unused",
      domain: this.domain, logger: silentLogger, disableTokenCache: Boolean(this.token),
    });
  }

  private get options() {
    return this.token ? withTenantToken(this.token) : undefined;
  }

  start(receive: (event: unknown) => void, transition: (status: ConnectionState) => void): void {
    if (!this.appId || !this.appSecret) throw new FeishuError("Live Feishu events require FEISHU_APP_ID and FEISHU_APP_SECRET.");
    if (this.ws) return;
    const eventDispatcher = new EventDispatcher({ logger: silentLogger }).register({
      [MESSAGE_EVENT]: async (event) => { receive(event); },
    });
    const ws = new WSClient({
      appId: this.appId, appSecret: this.appSecret, domain: this.domain, logger: silentLogger,
      autoReconnect: true, handshakeTimeoutMs: 10_000, wsConfig: { pingTimeout: 45 },
      onReady: () => transition("connected"),
      onReconnecting: () => transition("reconnecting"),
      onReconnected: () => transition("connected"),
      onError: () => transition("failed"),
    });
    this.ws = ws;
    transition("connecting");
    void ws.start({ eventDispatcher }).catch(() => transition("failed"));
  }

  close(): void {
    this.ws?.close({ force: true });
  }

  botOpenId(): Promise<string> {
    this.botIdentity ??= this.resolveBot().catch(() => {
      this.botIdentity = undefined;
      throw new FeishuError("Could not resolve the Feishu bot open_id.");
    });
    return this.botIdentity;
  }

  private async resolveBot(): Promise<string> {
    const response = record(await this.api.request({ method: "GET", url: "/open-apis/bot/v3/info" }, this.options));
    const id = nonEmpty(record(response?.bot ?? record(response?.data)?.bot)?.open_id);
    if (response?.code !== 0 || !id) throw new FeishuError("Could not resolve the Feishu bot open_id.");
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

function parseDomain(raw: string | undefined): string {
  try {
    const url = new URL(raw ?? DEFAULT_BASE);
    if (url.username || url.password || url.search || url.hash ||
        !["/", "/open-apis", "/open-apis/"].includes(url.pathname) ||
        (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
      throw new Error();
    }
    return url.origin;
  } catch {
    throw new FeishuError("FEISHU_API_BASE must be an HTTPS origin or its /open-apis base (HTTP only for localhost tests).");
  }
}
