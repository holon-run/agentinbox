import { digest, kinds, type Kind, type Mailbox } from "./events";
import { Gmail } from "./gmail";
import { Graph } from "./graph";
import { Imap } from "./imap";
import { Jmap } from "./jmap";
import { PluginError, secureUrl } from "./provider";

export function configuredMailbox(env: NodeJS.ProcessEnv): Mailbox {
  const kind = env.EMAIL_PROVIDER as Kind;
  const mailbox = env.EMAIL_MAILBOX ?? "INBOX";
  const account = env.EMAIL_ACCOUNT_ID ?? (kind === "imap" ? env.EMAIL_USERNAME : undefined);
  if (!kinds.includes(kind) || !account || account.length > 256 || !mailbox || mailbox.length > 512 || /[\p{Cc}]/u.test(mailbox)) {
    throw new PluginError("Configure EMAIL_PROVIDER, a stable EMAIL_ACCOUNT_ID and a valid EMAIL_MAILBOX on the host.");
  }
  const token = env.EMAIL_ACCESS_TOKEN;
  const scope = (binding: string) => digest(JSON.stringify([kind, account, mailbox, binding]));
  if (kind === "imap") {
    const host = env.EMAIL_IMAP_HOST;
    const port = Number(env.EMAIL_IMAP_PORT ?? 993);
    const user = env.EMAIL_USERNAME;
    const pass = env.EMAIL_PASSWORD;
    if (!host || !user || !(token || pass) || !Number.isInteger(port) || port < 1 || port > 65535 ||
        !/^[a-zA-Z0-9._:-]+$/.test(host)) throw new PluginError("Configure the host, TLS port and IMAP credentials on the host.");
    const auth = token ? { user, accessToken: token } : { user, pass };
    return { kind, mailbox, scope: scope(JSON.stringify([host, port, user])), provider: new Imap({ host, port, auth }, mailbox) };
  }
  if (!token) throw new PluginError("EMAIL_ACCESS_TOKEN must be injected by the host.");
  if (kind === "jmap") {
    const endpoint = env.EMAIL_JMAP_ENDPOINT;
    if (!endpoint) throw new PluginError("Configure EMAIL_JMAP_ENDPOINT on the host.");
    const url = secureUrl(endpoint);
    if (url.search) throw new PluginError("EMAIL_JMAP_ENDPOINT must not contain a query string.");
    const outboundEndpoint = env.EMAIL_JMAP_OUTBOUND_ENDPOINT;
    const outboundMailbox = env.EMAIL_JMAP_OUTBOUND_MAILBOX;
    if ((outboundEndpoint === undefined) !== (outboundMailbox === undefined)) {
      throw new PluginError("Set EMAIL_JMAP_OUTBOUND_ENDPOINT and EMAIL_JMAP_OUTBOUND_MAILBOX together.");
    }
    const outboundUrl = outboundEndpoint === undefined ? undefined : secureUrl(outboundEndpoint);
    if (outboundUrl?.search) throw new PluginError("EMAIL_JMAP_OUTBOUND_ENDPOINT must not contain a query string.");
    if (outboundMailbox !== undefined && (!outboundMailbox || outboundMailbox.length > 512 || /[\p{Cc}]/u.test(outboundMailbox))) {
      throw new PluginError("Invalid EMAIL_JMAP_OUTBOUND_MAILBOX.");
    }
    const accountId = env.EMAIL_JMAP_ACCOUNT_ID;
    if (outboundUrl && accountId !== undefined) {
      throw new PluginError("Remove EMAIL_JMAP_ACCOUNT_ID before using EMAIL_JMAP_OUTBOUND_ENDPOINT.");
    }
    const downloadUrl = env.EMAIL_JMAP_DOWNLOAD_URL;
    // A mailbox that can submit may create drafts and submit them; otherwise keep the
    // narrow mail-only request so an unsupported capability cannot break reads.
    const submit = env.EMAIL_JMAP_SUBMIT === "true";
    return { kind, mailbox, endpoint, scope: scope(JSON.stringify([url.href, accountId])),
      provider: new Jmap(token, mailbox, { endpoint, accountId, downloadUrl, submit,
        outboundEndpoint: outboundUrl?.href, outboundMailbox }) };
  }
  return { kind, mailbox, scope: scope("me"), provider: kind === "gmail" ? new Gmail(token, mailbox) : new Graph(token, mailbox) };
}
