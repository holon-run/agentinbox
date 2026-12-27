import { randomUUID } from "node:crypto";
import { createTransport } from "nodemailer";
import { fields, goodId, type Mailbox } from "./events";
import { attachmentSchema, loadAttachments, type Attachment } from "./outbound-attachments";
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

export function outboundMigrationWarnings(env: NodeJS.ProcessEnv): string[] {
  const warnings: string[] = [];
  if (env.EMAIL_OUTBOUND_ENABLED === "true") {
    warnings.push(
      "EMAIL_OUTBOUND_ENABLED has been removed and is no longer required; remove it from the connector environment.",
    );
  }
  if (env.EMAIL_JMAP_SUBMIT === "true") {
    warnings.push(
      "EMAIL_JMAP_SUBMIT has been removed and is no longer required; remove it from the connector environment.",
    );
  }
  return warnings;
}

function hasAnySetting(env: NodeJS.ProcessEnv, names: readonly string[]): boolean {
  return names.some(name => env[name] !== undefined);
}

function authorization(env: NodeJS.ProcessEnv): Pick<Policy, "grants" | "recipients"> | undefined {
  const { EMAIL_OUTBOUND_ENABLED: enabled, EMAIL_JMAP_SUBMIT: jmapSubmit,
    EMAIL_OUTBOUND_POLICY: legacy, EMAIL_OUTBOUND_RECIPIENTS: recipients } = env;
  if (enabled !== undefined && enabled !== "true") {
    throw new PluginError(
      "EMAIL_OUTBOUND_ENABLED has been removed and is no longer a permission control; " +
        "tighten host tool grants or remove outbound credentials, then remove EMAIL_OUTBOUND_ENABLED.",
    );
  }
  if (jmapSubmit !== undefined && jmapSubmit !== "true") {
    throw new PluginError(
      "EMAIL_JMAP_SUBMIT has been removed and is no longer a permission control; " +
        "tighten host tool grants or remove EMAIL_SMTP_FROM, then remove EMAIL_JMAP_SUBMIT.",
    );
  }
  if (legacy !== undefined) {
    // Never silently replace a legacy tool subset or allowlist with broader defaults.
    if (enabled !== undefined || recipients !== undefined) {
      throw new PluginError("Remove EMAIL_OUTBOUND_POLICY before using new outbound settings.");
    }
    return setting("EMAIL_OUTBOUND_POLICY", () => {
      const policy = fields(JSON.parse(legacy), ["tools", "recipients"]);
      const grants = policy.tools;
      if (!Array.isArray(grants) || !grants.length || !grants.every(g => tools.some(t => t.name === g))) throw new Error();
      return { grants, recipients: allowlist(policy.recipients) };
    });
  }
  const parsedRecipients: string[] | "*" = recipients === undefined || recipients === "*"
    ? "*"
    : setting("EMAIL_OUTBOUND_RECIPIENTS", () => allowlist(JSON.parse(recipients)));

  const outboundAttempted = transport(env) === "jmap"
    ? hasAnySetting(env, [
        "EMAIL_SMTP_FROM", "EMAIL_SMTP_PORT", "EMAIL_SMTP_USERNAME", "EMAIL_SMTP_PASSWORD",
        "EMAIL_JMAP_OUTBOUND_ENDPOINT", "EMAIL_JMAP_OUTBOUND_MAILBOX",
        "EMAIL_OUTBOUND_RECIPIENTS", "EMAIL_OUTBOUND_ENABLED", "EMAIL_JMAP_SUBMIT",
      ])
    : hasAnySetting(env, [
        "EMAIL_SMTP_HOST", "EMAIL_SMTP_PORT", "EMAIL_SMTP_USERNAME", "EMAIL_SMTP_PASSWORD",
        "EMAIL_SMTP_FROM", "EMAIL_OUTBOUND_RECIPIENTS", "EMAIL_OUTBOUND_ENABLED",
      ]);
  if (!outboundAttempted) return;
  return { grants: tools.map(tool => tool.name), recipients: parsedRecipients };
}

export function outboundPolicy(env: NodeJS.ProcessEnv): Policy | undefined {
  const auth = authorization(env);
  if (!auth) return;
  if (transport(env) !== "smtp") {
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
  keys.push("attachments");
  const args = fields(input, keys);
  if (typeof args.text !== "string" || !args.text.trim() || args.text.includes("\0") || Buffer.byteLength(args.text) > 65536) {
    throw new InvalidParams("Invalid email text or byte limit exceeded.");
  }
  const ccRecipients = Object.hasOwn(args, "cc") ? ccList(args.cc) : undefined;
  const attachments = Object.hasOwn(args, "attachments") ? await loadAttachments(args.attachments) : undefined;
  let destination;
  let draftId;
  let provider;
  if (name === "reply_text") {
    if (!goodId(args.messageId)) throw new InvalidParams("Invalid original message ID.");
    provider = mailbox().provider;
    if (policy.kind === "jmap") {
      if (!provider.submissionSource || !provider.submit) throw new PluginError("Email replies unavailable.");
      const original = await provider.replySource?.(args.messageId);
      if (!original) throw new PluginError("Email replies unavailable.");
      destination = replyHeaders(original.headers, original.subject);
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
  if (name === "reply_text" && policy.kind === "jmap") {
    // Check recipients before storing a draft so an unauthorized reply target never writes to the mailbox.
    const source = await provider!.submissionSource!(args.messageId as string, policy.from, destination.to, ccRecipients, attachments);
    draftId = source.draftId;
  }
  const letter: Letter = { ...destination, from: policy.from, text: args.text, messageId: `<${randomUUID()}@${policy.from.split("@")[1]}>` };
  if (ccRecipients) letter.cc = ccRecipients;
  if (attachments) letter.attachments = attachments;
  try {
    // The mailbox server builds the MIME message for JMAP, so no RFC Message-ID exists here.
    if (policy.kind === "jmap") {
      const p = mailbox().provider;
      const submitDraft = p.submit;
      if (!p.submissionDraft || !submitDraft) throw new PluginError("Email sending unavailable.");
      if (!draftId) draftId = await p.submissionDraft({ from: letter.from, to: letter.to, subject: letter.subject, text: letter.text, cc: letter.cc, attachments: letter.attachments });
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
