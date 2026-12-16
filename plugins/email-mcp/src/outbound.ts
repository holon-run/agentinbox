import { randomUUID } from "node:crypto";
import { createTransport } from "nodemailer";
import { fields, goodId, type Mailbox } from "./events";
import { attachmentGrant, attachmentSchema, loadAttachments, type Attachment } from "./outbound-attachments";
import { InvalidParams, PluginError, record } from "./provider";

const text = { type: "string", minLength: 1, maxLength: 65536 };
const cc = {
  type: "array", minItems: 1, maxItems: 10, uniqueItems: true,
  description: "Optional Cc recipients; each must satisfy the same recipient policy as the destination.",
  items: { type: "string", maxLength: 254 },
};
const annotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const tools = [
  {
    name: "send_text", description: "Send plain text once to one host-allowed email address.", annotations,
    inputSchema: { type: "object", additionalProperties: false, required: ["to", "subject", "text"], properties: {
      to: { type: "string", maxLength: 254 }, subject: { type: "string", minLength: 1, maxLength: 256 }, text, cc,
    } },
  },
  {
    name: "reply_text", description: "Reply once to the original message's allowed Reply-To or From address.", annotations,
    inputSchema: { type: "object", additionalProperties: false, required: ["messageId", "text"], properties: {
      messageId: { type: "string", minLength: 1, maxLength: 2048 }, text, cc,
    } },
  },
];

interface Policy {
  kind: "smtp" | "jmap";
  from: string; recipients: string[] | "*"; grants: string[];
  attachments: ReturnType<typeof attachmentGrant>;
  // SMTP-only transport settings; a JMAP policy submits through the mailbox provider.
  host?: string; port?: number; user?: string; pass?: string;
}

// JMAP submission is the default when the mailbox itself is a JMAP account, because
// that server already holds the sending identity and no separate SMTP secret exists.
function transport(env: NodeJS.ProcessEnv): "smtp" | "jmap" {
  if (env.EMAIL_PROVIDER !== "jmap" || env.EMAIL_SMTP_HOST !== undefined) return "smtp";
  return "jmap";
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

function ccList(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > cc.maxItems) {
    throw new InvalidParams("Invalid email cc recipients.");
  }
  const list = value.map(address);
  const seen = new Set<string>();
  for (const item of list) {
    const key = item.toLowerCase();
    if (seen.has(key)) throw new InvalidParams("Duplicate email cc recipient.");
    seen.add(key);
  }
  return list;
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
  if (transport(env) !== "smtp") {
    // Submission is opt-in because every request must declare the capability;
    // without it the tools would only fail after their draft is already stored.
    if (env.EMAIL_JMAP_SUBMIT !== "true") {
      throw new PluginError("EMAIL_JMAP_SUBMIT=true is required for outbound on a JMAP mailbox.");
    }
    const from = setting("EMAIL_SMTP_FROM", () => address(env.EMAIL_SMTP_FROM));
    return { ...auth, kind: "jmap", from };
  }
  const { EMAIL_SMTP_HOST: host, EMAIL_SMTP_USERNAME: user, EMAIL_SMTP_PASSWORD: pass } = env;
  const port = Number(env.EMAIL_SMTP_PORT ?? 465);
  if (!host || !/^[a-z0-9._:-]+$/i.test(host)) throw new PluginError("Missing or invalid EMAIL_SMTP_HOST.");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PluginError("Invalid EMAIL_SMTP_PORT.");
  if (!user) throw new PluginError("Missing EMAIL_SMTP_USERNAME.");
  if (!pass) throw new PluginError("Missing EMAIL_SMTP_PASSWORD.");
  const from = setting("EMAIL_SMTP_FROM", () => address(env.EMAIL_SMTP_FROM));
  return { ...auth, kind: "smtp", host, port, user, pass, from };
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
  cc?: string[];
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
    const recipients = [letter.to, ...(letter.cc ?? [])];
    const result = await transport.sendMail({ ...letter, envelope: { from: letter.from, to: recipients } });
    if (result.accepted.length !== recipients.length || result.rejected.length) throw new Error();
  } finally {
    transport.close();
  }
}

export async function send(
  policy: Policy | undefined, name: "send_text" | "reply_text", input: unknown,
  mailbox: () => Mailbox, deliver: typeof submit,
) {
  if (!policy?.grants.includes(name)) throw new PluginError("Email outbound tool is not authorized.");
  const keys = name === "send_text" ? ["to", "subject", "text", "cc"] : ["messageId", "text", "cc"];
  if (policy.attachments?.tools.includes(name)) keys.push("attachments");
  const args = fields(input, keys);
  if (typeof args.text !== "string" || !args.text.trim() || args.text.includes("\0") || Buffer.byteLength(args.text) > 65536) {
    throw new InvalidParams("Invalid email text or byte limit exceeded.");
  }
  const ccRecipients = Object.hasOwn(args, "cc") ? ccList(args.cc) : undefined;
  // Attachments are refused up front on JMAP: the plugin composes those drafts itself,
  // so accepting the parameter would silently send plain text only.
  if (Object.hasOwn(args, "attachments") && policy.kind === "jmap") {
    throw new PluginError("Attachments are unavailable for this mailbox transport.");
  }
  let destination;
  let draftId;
  let provider;
  if (name === "reply_text") {
    if (!goodId(args.messageId)) throw new InvalidParams("Invalid original message ID.");
    provider = mailbox().provider;
    if (policy.kind === "jmap") {
      if (!provider.submissionSource || !provider.submit) throw new PluginError("Email replies unavailable.");
      // The reply target comes from the original, but the draft must already carry
      // it: a server may submit the stored draft and refuse one without a recipient.
      const original = await provider.replySource?.(args.messageId);
      if (!original) throw new PluginError("Email replies unavailable.");
      destination = replyHeaders(original.headers, original.subject);
      const source = await provider.submissionSource(args.messageId, policy.from, destination.to, ccRecipients);
      draftId = source.draftId;
    } else {
      if (!provider.replySource) throw new PluginError("Email replies unavailable.");
      const source = await provider.replySource(args.messageId);
      destination = replyHeaders(source.headers, source.subject);
    }
  } else {
    destination = { to: address(args.to), subject: subject(args.subject) };
  }
  if (policy.recipients !== "*" && !policy.recipients.includes(destination.to)) {
    throw new PluginError("Email recipient is not authorized.");
  }
  if (ccRecipients) {
    if (ccRecipients.some(item => item.toLowerCase() === destination.to.toLowerCase())) {
      throw new InvalidParams("Duplicate email recipient.");
    }
    const allowed = policy.recipients;
    if (allowed !== "*" && ccRecipients.some(item => !allowed.includes(item))) throw new PluginError("Email recipient is not authorized.");
  }
  const letter: Letter = { ...destination, from: policy.from, text: args.text, messageId: `<${randomUUID()}@${policy.from.split("@")[1]}>` };
  if (ccRecipients) letter.cc = ccRecipients;
  if (Object.hasOwn(args, "attachments")) letter.attachments = await loadAttachments(policy.attachments, args.attachments);
  try {
    // The mailbox server builds the MIME message for JMAP, so no RFC Message-ID exists here.
    if (policy.kind === "jmap") {
      const p = mailbox().provider;
      const submitDraft = p.submit;
      if (!p.submissionDraft || !submitDraft) throw new PluginError("Email sending unavailable.");
      if (!draftId) draftId = await p.submissionDraft({ from: letter.from, to: letter.to, subject: letter.subject, text: letter.text, cc: letter.cc });
      const submissionId = await submitDraft.call(p, draftId, letter.from);
      // A server-composed message has no plugin-chosen RFC Message-ID to report.
      return { status: "accepted", submissionId };
    }
    await deliver(policy as Policy & { kind: "smtp" }, letter);
  } catch (error) {
    // A local plugin refusal is a definite failure; only a transport exception
    // leaves delivery unproven, so keep the two apart.
    if (error instanceof PluginError) throw error;
    throw new PluginError("Email acceptance unknown. Verify delivery before retrying.");
  }
  return { status: "accepted", messageId: letter.messageId };
}
