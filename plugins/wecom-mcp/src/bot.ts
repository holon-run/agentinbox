import { WSClient, generateReqId } from "@wecom/aibot-node-sdk";
import { z } from "zod";
import { MAX_TEXT_BYTES } from "./descriptors";
import { Fault, identifier, record, Streams, type Id, type Output } from "./events";
import { serve, forward, type Credentials, type Data } from "./owner";

// The SDK's default logger writes to stdout and can include upstream payloads.
const noop = () => {};
const createClient = (creds: Credentials) => new WSClient({ ...creds, maxReconnectAttempts: 0,
  maxAuthFailureAttempts: 1, logger: { debug: noop, info: noop, warn: noop, error: noop } });
type Client = Pick<WSClient, "disconnect" | "replyStream" | "sendMessage"> & {
  connect(): void;
  on(event: "authenticated" | "disconnected" | "event.disconnected_event", cb: () => void): void;
  on(event: "message" | "event", cb: (frame: unknown) => void): void;
  on(event: "error", cb: (error: Error) => void): void;
};
const content = z.string().min(1).refine(s => Buffer.byteLength(s) <= MAX_TEXT_BYTES);
const reply = z.strictObject({ reqId: identifier, streamId: identifier.pipe(z.string().max(128)).optional(),
  content, finish: z.boolean().default(false) });
const send = z.strictObject({ chatid: identifier, content });
const unavailable = () => new Fault("WeCom connection unavailable.", "UPSTREAM_UNAVAILABLE", true);

function outcome(frame: unknown, detail: Data = {}): Data {
  const code = record(frame)?.errcode;
  if (code === 0) return { ok: true, ...detail };
  if (Number.isSafeInteger(code)) return { ok: false, outcome: "rejected", code };
  return { ok: false, outcome: "unknown", message: "Check delivery before retrying." };
}

export class Bot {
  private streams: Streams;
  private client?: Client;
  private channel?: Awaited<ReturnType<typeof serve>>;
  private timeout?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;
  private state: "idle" | "connecting" | "connected" = "idle";
  private disconnectCount = 0;
  private readonly credentials?: Credentials;
  constructor(env: NodeJS.ProcessEnv, private readonly emit: Output,
    private readonly factory: (creds: Credentials) => Client = createClient) {
    this.streams = new Streams(emit);
    const botId = env.WECOM_BOT_ID?.trim(), secret = env.WECOM_BOT_SECRET;
    if (botId && secret?.trim()) this.credentials = { botId, secret };
  }
  async subscribe(id: Id, params: Data) {
    if (!this.credentials) throw new Fault("Missing WeCom credentials.", "AUTHENTICATION_FAILED");
    const streams = this.streams;
    streams.add(id, params);
    if (this.state === "connected") return streams.activate();
    if (this.state === "connecting") return;
    this.state = "connecting";
    try {
      const channel = await serve(this.credentials, (name, args) => this.dispatch(name, args));
      if (streams !== this.streams) { channel.close(); return; }
      this.channel = channel;
      const client = this.client = this.factory(this.credentials);
      const fail = (error: Fault) => {
        if (streams !== this.streams) return;
        this.disconnectCount++;
        this.close();
        streams.fail(error);
      };
      this.timeout = setTimeout(() => fail(unavailable()), 60_000);
      client.on("authenticated", () => {
        if (streams !== this.streams || this.state !== "connecting") return;
        clearTimeout(this.timeout);
        this.state = "connected";
        this.heartbeat = setInterval(() => streams.tick(), 1000);
        streams.activate();
      });
      client.on("message", frame => streams.receive(frame));
      client.on("event", frame => streams.receive(frame));
      // Never keep heartbeating across an upstream collection gap. The next
      // subscription gets a new epoch, so a saved cursor reports truncation.
      client.on("event.disconnected_event", () => fail(new Fault("WeCom session displaced.", "UPSTREAM_UNAVAILABLE")));
      client.on("disconnected", () => fail(unavailable()));
      client.on("error", error => fail(/auth/i.test(error.name + error.message)
        ? new Fault("WeCom authentication failed.", "AUTHENTICATION_FAILED") : unavailable()));
      client.connect();
    } catch {
      if (this.streams === streams) { this.close(); streams.fail(unavailable()); }
    }
  }
  cancel(id: Id) {
    this.streams.cancel(id);
    if (!this.streams.size) this.close();
  }
  close() {
    this.streams = new Streams(this.emit);
    this.state = "idle";
    clearTimeout(this.timeout);
    clearInterval(this.heartbeat);
    this.channel?.close();
    this.channel = undefined;
    this.client?.disconnect();
    this.client = undefined;
  }
  private status() {
    return { status: this.state, disconnectCount: this.disconnectCount, ...this.streams.diagnostics() };
  }
  async tool(name: string, args: Data): Promise<Data> {
    if (name === "get_status" && Object.keys(args).length) throw new Fault("Unexpected arguments.");
    if (this.state !== "idle") return this.dispatch(name, args);
    if (!this.credentials) {
      if (name === "get_status") return this.status();
      throw new Fault("Missing WeCom credentials.", "AUTHENTICATION_FAILED");
    }
    try { return await forward(this.credentials, name, args); }
    catch (error) {
      if (name === "get_status") return this.status();
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ECONNREFUSED") return { ok: false, outcome: "not_sent", message: "No active subscription." };
      return outcome(undefined);
    }
  }
  private async dispatch(name: string, args: Data): Promise<Data> {
    if (name === "get_status") return this.status();
    const invalid = { ok: false, outcome: "not_sent", message: "Invalid tool arguments." };
    const client = this.client;
    if (!client || this.state !== "connected") return { ok: false, outcome: "not_sent" };
    try {
      if (name === "reply_stream") {
        const parsed = reply.safeParse(args);
        if (!parsed.success) return invalid;
        const { reqId, streamId = generateReqId("stream"), content, finish } = parsed.data;
        return outcome(await client.replyStream({ headers: { req_id: reqId } }, streamId, content, finish), { streamId, finish });
      }
      if (name !== "send_text" && name !== "send_markdown") return invalid;
      const parsed = send.safeParse(args);
      if (!parsed.success) return invalid;
      const { chatid, content: text } = parsed.data;
      const content = name === "send_text" ? text.replace(/[\\`*_{}[\]()#+.!<>|-]/g, "\\$&") : text;
      if (Buffer.byteLength(content) > MAX_TEXT_BYTES) return invalid;
      return outcome(await client.sendMessage(chatid, { msgtype: "markdown", markdown: { content } }), { chatid });
    } catch (error) { return outcome(error); } // SDK rejects with the ack frame or a transport error.
  }
}
