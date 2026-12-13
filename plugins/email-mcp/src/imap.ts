import { ImapFlow, type FetchMessageObject, type ImapFlowOptions, type MessageStructureObject } from "imapflow";
import { PluginError, type Attachment, type Json, type Message, type Page, type Provider } from "./provider";

type Client = Pick<ImapFlow, "on" | "connect" | "close" | "getMailboxLock" | "mailbox" | "search" | "fetchAll" | "fetchOne" | "download">;
const UINT_MAX = 0xffffffff;
const isUid = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= UINT_MAX;
const isWatermark = (n: unknown): n is number => n === 0 || isUid(n);
const isEpoch = (s: unknown): s is string => typeof s === "string" && /^[1-9]\d{0,9}$/.test(s) && Number(s) <= UINT_MAX;
const stringPart = (s: unknown): s is string => typeof s === "string" && /^[1-9]\d{0,6}(?:\.[1-9]\d{0,6}){0,24}$/.test(s);
const structure = { envelope: true, internalDate: true, bodyStructure: true, emailId: true, threadId: true } as const;
const BODY_LIMIT = 16 * 1024 * 1024;
const UID_SCAN_SPAN = 10_000;

function parts(root: MessageStructureObject | undefined): MessageStructureObject[] {
  if (!root) return [];
  const pending = [root];
  const result: MessageStructureObject[] = [];
  let seen = 0;
  while (pending.length) {
    if (++seen > 500) throw new PluginError("IMAP MIME structure exceeds the part limit.");
    const node = pending.pop()!;
    if (!isAttachment(node) && node.type.startsWith("multipart/")) {
      for (let i = (node.childNodes?.length ?? 0) - 1; i >= 0; i--) pending.push(node.childNodes![i]);
    } else result.push(node);
  }
  return result;
}

function filename(node: MessageStructureObject) {
  return node.dispositionParameters?.filename ?? node.parameters?.name;
}
function isAttachment(node: MessageStructureObject) {
  return node.disposition?.toLowerCase() === "attachment" || !!filename(node) ||
    (node.disposition?.toLowerCase() === "inline" && !!node.id && !node.type.startsWith("text/"));
}
function normalize(row: FetchMessageObject, epoch: string): Message {
  const envelope = row.envelope;
  const date = row.internalDate ?? envelope?.date;
  const ms = date ? new Date(date).getTime() : NaN;
  const addresses = (items: { address?: string }[] | undefined) =>
    items?.flatMap(({ address }) => address ? [address] : []);
  const attachments: Attachment[] = parts(row.bodyStructure).flatMap(node => {
    const selector = node.part ?? "1";
    if (!isAttachment(node) || !stringPart(selector)) return [];
    // SIZE is transfer-encoded on IMAP; use it as a conservative upper bound.
    return [{
      attachmentSelector: selector, filename: filename(node) ?? "attachment",
      contentType: node.type, size: Number.isSafeInteger(node.size) && node.size! >= 0 ? node.size! : -1,
    }];
  });
  return {
    messageId: `${epoch}:${row.uid}`, threadId: row.threadId,
    from: addresses(envelope?.from)?.[0], to: addresses(envelope?.to), cc: addresses(envelope?.cc),
    subject: envelope?.subject, date: Number.isFinite(ms) ? new Date(ms).toISOString() : undefined,
    attachments,
  };
}

export class Imap implements Provider {
  constructor(
    private readonly options: ImapFlowOptions,
    private readonly mailboxName: string,
    private readonly clientFactory: (options: ImapFlowOptions) => Client = options => new ImapFlow(options),
  ) {}

  private async inMailbox<T>(work: (client: Client, epoch: string, high: number) => Promise<T>): Promise<T> {
    const client = this.clientFactory({
      ...this.options, secure: true, tls: { rejectUnauthorized: true }, logger: false, logRaw: false,
      disableAutoIdle: true, disableCompression: true, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
    });
    client.on("error", () => { /* command rejection is handled below; never log raw server replies */ });
    try {
      await client.connect();
      const lock = await client.getMailboxLock(this.mailboxName, { readOnly: true });
      try {
        const selected = client.mailbox;
        if (!selected || !isEpoch(String(selected.uidValidity)) || !isUid(selected.uidNext)) {
          throw new PluginError("IMAP did not return a valid UIDVALIDITY and UIDNEXT.");
        }
        return await work(client, String(selected.uidValidity), selected.uidNext - 1);
      } finally {
        lock.release();
      }
    } catch (error) {
      if (error instanceof PluginError) throw error;
      throw new PluginError("IMAP request failed.");
    } finally {
      client.close();
    }
  }

  async poll(state: Json | undefined, initialFetchLimit: number, maxEvents: number): Promise<Page> {
    return this.inMailbox(async (client, epoch, high) => {
      let through = state?.through ?? 0;
      let pending: number[];
      if (state && (state.epoch !== epoch || !isWatermark(through) || through > high)) {
        throw new PluginError("IMAP cursor is invalid or UIDVALIDITY changed; reset the subscription explicitly.");
      }
      if (state?.pending !== undefined) {
        if (!Array.isArray(state.pending) || state.pending.length > 100 ||
            !state.pending.every((n, i) => isUid(n) && n <= (through as number) && (!i || n > (state.pending as number[])[i - 1]))) {
          throw new PluginError("Invalid IMAP snapshot cursor.");
        }
        pending = state.pending;
      } else {
        const upper = state ? Math.min(high, (through as number) + UID_SCAN_SPAN) : high;
        const lower = (through as number) + 1;
        pending = [];
        if (upper >= lower && (state || initialFetchLimit > 0)) {
          const found = await client.search({ uid: `${lower}:${upper}` }, { uid: true });
          if (!Array.isArray(found) || found.some(n => !isUid(n) || n < lower || n > upper)) {
            throw new PluginError("IMAP UID search did not return a valid result.");
          }
          pending = [...new Set(found)].sort((a, b) => a - b);
        }
        if (!state) {
          pending = initialFetchLimit ? pending.slice(-initialFetchLimit) : [];
          through = high;
        } else {
          through = pending.length > maxEvents ? pending[maxEvents - 1] : upper;
        }
      }
      const ids = pending.slice(0, maxEvents);
      const rows = ids.length ? await client.fetchAll(ids, structure, { uid: true }) : [];
      const byUid = new Map(rows.map(row => [row.uid, row]));
      // Missing UIDs can be expunged between SEARCH and FETCH.
      const messages = ids.flatMap(uid => {
        const row = byUid.get(uid);
        return row ? [normalize(row, epoch)] : [];
      });
      const rest = !state || state.pending !== undefined ? pending.slice(ids.length) : [];
      return {
        messages, state: { epoch, through, ...(rest.length ? { pending: rest } : {}) },
        hasMore: rest.length > 0 || (through as number) < high,
      };
    });
  }

  private withMessage<T>(id: string, work: (client: Client, row: FetchMessageObject, epoch: string) => Promise<T>, headers?: string[]): Promise<T> {
    const [uidValidity, uidText, extra] = id.split(":");
    const uid = Number(uidText);
    if (extra !== undefined || !isEpoch(uidValidity) || !isUid(uid) || String(uid) !== uidText) {
      throw new PluginError("Invalid IMAP message ID.");
    }
    return this.inMailbox(async (client, epoch) => {
      if (epoch !== uidValidity) throw new PluginError("IMAP message belongs to an earlier mailbox generation.");
      const row = await client.fetchOne(String(uid), headers ? { envelope: true, headers } : structure, { uid: true });
      if (!row || row.uid !== uid) throw new PluginError("IMAP message is no longer available.");
      return work(client, row, epoch);
    });
  }

  replySource(id: string) {
    return this.withMessage(id, async (_client, row) => {
      if (!row.headers || row.headers.length > 65536) throw new PluginError("Invalid IMAP reply headers.");
      const lines = row.headers.toString("utf8").replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
      const headers = lines.filter(Boolean).map(line => {
        const colon = line.indexOf(":");
        if (colon < 1) throw new PluginError("Invalid IMAP reply headers.");
        return { name: line.slice(0, colon), value: line.slice(colon + 1) };
      });
      return { headers, subject: row.envelope?.subject };
    }, ["From", "Reply-To", "Message-ID", "References", "In-Reply-To", "Subject"]);
  }

  inspect(id: string): Promise<Message> {
    return this.withMessage(id, async (_client, row, epoch) => normalize(row, epoch));
  }

  body(id: string, format: "text" | "html"): Promise<string> {
    return this.withMessage(id, async (client, row) => {
      const type = format === "text" ? "text/plain" : "text/html";
      const body = parts(row.bodyStructure).find(node => node.type === type && !isAttachment(node));
      if (!body) return "";
      return (await this.getPart(client, row.uid, body.part ?? "1", BODY_LIMIT, true)).toString("utf8");
    });
  }

  download(id: string, attachment: Attachment, maxBytes: number): Promise<Buffer> {
    return this.withMessage(id, async (client, row, epoch) => {
      const current = normalize(row, epoch).attachments?.find(item => item.attachmentSelector === attachment.attachmentSelector);
      if (!current || current.size !== attachment.size || current.contentType !== attachment.contentType) {
        throw new PluginError("IMAP attachment metadata changed.");
      }
      return this.getPart(client, row.uid, current.attachmentSelector, maxBytes, false);
    });
  }

  private async getPart(client: Client, uid: number, part: string, maxBytes: number, decodeText: boolean) {
    if (!stringPart(part)) throw new PluginError("Invalid IMAP MIME part.");
    const { content } = await client.download(String(uid), part, { uid: true, maxBytes: maxBytes + 1, decodeText });
    if (!content) throw new PluginError("IMAP MIME part is no longer available.");
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of content) {
      total += chunk.length;
      if (total > maxBytes) throw new PluginError("IMAP MIME part exceeds the byte limit.");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  }
}
