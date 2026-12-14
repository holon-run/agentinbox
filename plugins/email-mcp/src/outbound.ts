import { randomUUID } from "node:crypto";
import { createTransport } from "nodemailer";
import { fields, goodId, type Mailbox } from "./events";
import { attachmentGrant, attachmentSchema, loadAttachments, type Attachment } from "./outbound-attachments";
import { InvalidParams, PluginError, record } from "./provider";

const text = { type: "string", minLength: 1, maxLength: 65536 };
const annotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const tools = [
  {
    name: "send_text", description: "Send plain text once to one host-allowed email address.", annotations,
    inputSchema: { type: "object", additionalProperties: false, required: ["to", "subject", "text"], properties: {
      to: { type: "string", maxLength: 254 }, subject: { type: "string", minLength: 1, maxLength: 256 }, text,
    } },
  },
  {
    name: "reply_text", description: "Reply once to the original message's allowed Reply-To or From address.", annotations,
    inputSchema: { type: "object", additionalProperties: false, required: ["messageId", "text"], properties: {
      messageId: { type: "string", minLength: 1, maxLength: 2048 }, text,
    } },
  },
];

interface Policy {
  host: string; port: number; user: string; pass: string;
  from: string; recipients: string[] | "*"; grants: string[];
  attachments: ReturnType<typeof attachmentGrant>;
}

// Accept a conservative subset of bare addresses. Never pass a display name,
// list or group to the transport; preserve local part case for authorization.
function address(value: unknown): string {
  if (typeof value === "string" && value.length <= 254) {
    const [local, domain, extra] = value.split("@");
    if (extra === undefined && local.length <= 64 && /^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*$/i.test(local) &&
        domain && domain.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
      return `${local}@${domain.toLowerCase()}`;
    }
  }
  throw new InvalidParams("Invalid email address.");
}

function setting<T>(name: string, parse: () => T): T {
  // JSON and address parser errors can contain private configuration values.
  try { return parse(); } catch { throw new PluginError(`Invalid host setting: ${name}.`); }
}

function allowlist(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 100) throw new Error();
  return value.map(address);
}

function authorization(env: NodeJS.ProcessEnv): Pick<Policy, "grants" | "recipients" | "attachments"> | undefined {
  const { EMAIL_OUTBOUND_ENABLED: enabled, EMAIL_OUTBOUND_POLICY: legacy,
    EMAIL_OUTBOUND_RECIPIENTS: recipients, EMAIL_OUTBOUND_ATTACHMENTS: attachments } = env;
  if (enabled === "false") return;
  if (legacy !== undefined) {
    // Never silently replace a legacy tool subset or allowlist with broader defaults.
    if (enabled !== undefined || recipients !== undefined || attachments !== undefined) {
      throw new PluginError("Remove EMAIL_OUTBOUND_POLICY before using new outbound settings.");
    }
    if (!legacy) return;
    return setting("EMAIL_OUTBOUND_POLICY", () => {
      const policy = fields(JSON.parse(legacy), ["tools", "recipients", "attachments"]);
      const grants = policy.tools;
      if (!Array.isArray(grants) || !grants.length || !grants.every(g => tools.some(t => t.name === g))) throw new Error();
      return { grants, recipients: allowlist(policy.recipients), attachments: attachmentGrant(policy.attachments, grants) };
    });
  }
  if (enabled === undefined) return;
  if (enabled !== "true") throw new PluginError("EMAIL_OUTBOUND_ENABLED must be true or false.");
  const grants = tools.map(tool => tool.name);
  return {
    grants,
    recipients: recipients === undefined || recipients === "*" ? "*"
      : setting("EMAIL_OUTBOUND_RECIPIENTS", () => allowlist(JSON.parse(recipients))),
    attachments: attachments === undefined ? undefined
      : setting("EMAIL_OUTBOUND_ATTACHMENTS", () => attachmentGrant(JSON.parse(attachments), grants)),
  };
}

export function outboundPolicy(env: NodeJS.ProcessEnv): Policy | undefined {
  const auth = authorization(env);
  if (!auth) return;
  const { EMAIL_SMTP_HOST: host, EMAIL_SMTP_USERNAME: user, EMAIL_SMTP_PASSWORD: pass } = env;
  const port = Number(env.EMAIL_SMTP_PORT ?? 465);
  if (!host || !/^[a-z0-9._:-]+$/i.test(host)) throw new PluginError("Missing or invalid EMAIL_SMTP_HOST.");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PluginError("Invalid EMAIL_SMTP_PORT.");
  if (!user) throw new PluginError("Missing EMAIL_SMTP_USERNAME.");
  if (!pass) throw new PluginError("Missing EMAIL_SMTP_PASSWORD.");
  const from = setting("EMAIL_SMTP_FROM", () => address(env.EMAIL_SMTP_FROM));
  return { ...auth, host, port, user, pass, from };
}

export function outboundTools(policy: Policy | undefined) {
  return tools.filter(tool => policy?.grants.includes(tool.name)).map(tool => {
    if (!policy?.attachments?.tools.includes(tool.name)) return tool;
    const { inputSchema } = tool;
    return { ...tool, inputSchema: { ...inputSchema, properties: { ...inputSchema.properties, attachments: attachmentSchema } } };
  });
}

function subject(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) {
    throw new InvalidParams("Invalid email subject.");
  }
  return value.trim();
}

function replyHeaders(headers: unknown, decodedSubject?: string) {
  const invalid = () => new PluginError("Missing or unsafe original email headers.");
  if (!Array.isArray(headers) || headers.length > 1000) throw invalid();
  const selected = new Map<string, string>();
  for (const raw of headers) {
    const { name, value } = record(raw);
    if (typeof name !== "string") throw invalid();
    const key = name.toLowerCase();
    if (!["message-id", "references", "in-reply-to", "from", "reply-to", "subject"].includes(key)) continue;
    if (selected.has(key) || typeof value !== "string" || value.length > 8192) throw invalid();
    const unfolded = value.replace(/\r\n[ \t]+/g, " ").replace(/\t/g, " ");
    if (/[\p{Cc}]/u.test(unfolded)) throw invalid();
    selected.set(key, unfolded.trim());
  }
  const target = selected.get("reply-to") ?? selected.get("from") ?? "";
  const to = address(/^[^<>@,;:]*<([^<>]+)>$/.exec(target)?.[1] ?? target);
  const inReplyTo = selected.get("message-id");
  const prior = selected.get("references") ?? selected.get("in-reply-to");
  const ids = prior === undefined ? [] : prior.split(/ +/);
  const valid = (id: string) => id.length <= 512 && /^<[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9._-]+>$/i.test(id);
  if (!inReplyTo || !valid(inReplyTo) || ids.length > 100 || !ids.every(valid)) throw invalid();
  const base = (decodedSubject ?? selected.get("subject")) || "(no subject)";
  return { to, subject: subject(/^re:/i.test(base) ? base : `Re: ${base}`),
    inReplyTo, references: [...ids.filter(id => id !== inReplyTo), inReplyTo] };
}

interface Letter {
  from: string; to: string; subject: string; text: string; messageId: string;
  inReplyTo?: string; references?: string[];
  attachments?: Attachment[];
}

export async function submit(policy: Policy, letter: Letter): Promise<void> {
  const transport = createTransport({
    host: policy.host, port: policy.port, secure: true, tls: { rejectUnauthorized: true },
    auth: { user: policy.user, pass: policy.pass }, disableFileAccess: true, disableUrlAccess: true,
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 25000,
  });
  try {
    const result = await transport.sendMail({ ...letter, envelope: { from: letter.from, to: [letter.to] } });
    if (result.accepted.length !== 1 || result.rejected.length) throw new Error();
  } finally {
    transport.close();
  }
}

export async function send(
  policy: Policy | undefined, name: "send_text" | "reply_text", input: unknown,
  mailbox: () => Mailbox, deliver: typeof submit,
) {
  if (!policy?.grants.includes(name)) throw new PluginError("Email outbound tool is not authorized.");
  const keys = name === "send_text" ? ["to", "subject", "text"] : ["messageId", "text"];
  if (policy.attachments?.tools.includes(name)) keys.push("attachments");
  const args = fields(input, keys);
  if (typeof args.text !== "string" || !args.text.trim() || args.text.includes("\0") || Buffer.byteLength(args.text) > 65536) {
    throw new InvalidParams("Invalid email text or byte limit exceeded.");
  }
  let destination;
  if (name === "reply_text") {
    if (!goodId(args.messageId)) throw new InvalidParams("Invalid original message ID.");
    const provider = mailbox().provider;
    if (!provider.replySource) throw new PluginError("Email replies unavailable.");
    const source = await provider.replySource(args.messageId);
    destination = replyHeaders(source.headers, source.subject);
  } else {
    destination = { to: address(args.to), subject: subject(args.subject) };
  }
  if (policy.recipients !== "*" && !policy.recipients.includes(destination.to)) {
    throw new PluginError("Email recipient is not authorized.");
  }
  const letter: Letter = { ...destination, from: policy.from, text: args.text, messageId: `<${randomUUID()}@${policy.from.split("@")[1]}>` };
  if (Object.hasOwn(args, "attachments")) letter.attachments = await loadAttachments(policy.attachments, args.attachments);
  try {
    await deliver(policy, letter);
  } catch {
    throw new PluginError("SMTP acceptance unknown. Verify delivery before retrying.");
  }
  return { status: "accepted", messageId: letter.messageId };
}
