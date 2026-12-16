import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { Imap } from "../src/imap";
import { Jmap } from "../src/jmap";
import type { Mailbox } from "../src/events";
import type { Provider } from "../src/provider";
import { createServer } from "../src/server";
import { defaultAttachmentDirectory } from "../src/tools";

const PDF = Buffer.from("%PDF-1.7\n");
const NOTE = Buffer.from("hello");

interface Fixture {
  kind: "imap" | "jmap";
  messageId: string;
  provider: Provider;
  fetched: string[];
}

function jmapFixture(): Fixture {
  const fetched: string[] = [];
  const message = {
    id: "msg-1", threadId: "t1", from: [{ email: "sender@example.test" }], subject: "attachments",
    receivedAt: "2026-12-16T00:00:00Z",
    attachments: [
      { blobId: "blob-pdf", name: "../../evil.pdf", type: "application/octet-stream", size: PDF.length },
      { blobId: "blob-note", name: "note.txt", type: "text/plain", size: NOTE.length },
    ],
  };
  const fetcher: typeof fetch = async (input, init) => {
    const url = input instanceof URL ? input : new URL(String(input));
    if (init?.method === "POST") {
      assert.equal(url.href, "https://mail.example.test/jmap/api");
      const { methodCalls } = JSON.parse(String(init.body));
      assert.equal(methodCalls[0][0], "Email/get");
      return Response.json({ methodResponses: [["Email/get", { accountId: "acct1", list: [message], notFound: [] }, methodCalls[0][2]]] });
    }
    assert.equal(init?.method, "GET");
    fetched.push(url.href);
    if (url.pathname.endsWith("/blob-pdf/attachment")) return new Response(PDF);
    if (url.pathname.endsWith("/blob-note/attachment")) return new Response(NOTE);
    throw new Error("unexpected JMAP download");
  };
  return {
    kind: "jmap", messageId: "msg-1", fetched,
    provider: new Jmap("mock-token", "INBOX", {
      endpoint: "https://mail.example.test/jmap/api", accountId: "acct1",
      downloadUrl: "https://mail.example.test/download/{accountId}/{blobId}/{name}?type={type}",
      fetcher,
    }),
  };
}

function imapFixture(): Fixture {
  const fetched: string[] = [];
  const part = (selector: string, type: string, size: number, filename: string) =>
    ({ part: selector, type, size, disposition: "attachment", dispositionParameters: { filename } });
  const client = {
    on() {},
    async connect() {},
    close() {},
    mailbox: { uidValidity: 10n, uidNext: 2 },
    async getMailboxLock(_name: string, options: { readOnly: boolean }) {
      assert.equal(options.readOnly, true);
      return { release() {} };
    },
    async fetchOne(uid: string) {
      assert.equal(uid, "1");
      return { uid: 1, bodyStructure: { type: "multipart/mixed", childNodes: [
        part("1.1", "application/octet-stream", PDF.length, "../../evil.pdf"),
        part("1.2", "text/plain", NOTE.length, "note.txt"),
      ] } };
    },
    async search() { return []; },
    async fetchAll() { return []; },
    async download(uid: string, selector: string, options: { uid: boolean; maxBytes: number; decodeText: boolean }) {
      assert.equal(uid, "1");
      assert.equal(options.uid, true);
      assert.equal(options.decodeText, false);
      fetched.push(`${selector}:${options.maxBytes}`);
      if (selector === "1.1") return { content: Readable.from([PDF]) };
      if (selector === "1.2") return { content: Readable.from([NOTE]) };
      throw new Error("unexpected IMAP part");
    },
  };
  return { kind: "imap", messageId: "10:1", fetched, provider: new Imap({}, "INBOX", () => client as any) };
}

function serverFor(fixture: Fixture, env: NodeJS.ProcessEnv) {
  const box: Mailbox = { kind: fixture.kind, mailbox: "INBOX", scope: "fixture-scope", provider: fixture.provider };
  const server = createServer(env, () => box, () => Date.UTC(2026, 11, 16));
  const call = (method: string, params = {}) => server({ jsonrpc: "2.0", id: 1, method, params });
  const tool = (name: string, args: object) => call("tools/call", { name, arguments: args });
  return { call, tool };
}

async function verifyZeroConfig(fixture: Fixture) {
  const root = await mkdtemp(join(tmpdir(), "email-mcp-tmpdir-"));
  try {
    const env = { TMPDIR: root };
    const { call, tool } = serverFor(fixture, env);
    const tools = ((await call("tools/list"))?.result as any).tools.map((entry: any) => entry.name);
    assert.ok(tools.includes("read_message_body"));
    assert.ok(tools.includes("inspect_attachment"));
    assert.ok(tools.includes("download_attachment"));

    // Metadata inspection never fetches content or writes files.
    const inspected = ((await tool("inspect_attachment", { messageId: fixture.messageId }))?.result as any).structuredContent;
    assert.equal(inspected.attachments.length, 2);
    assert.deepEqual(inspected.attachments.map((a: any) => a.contentType), ["application/octet-stream", "text/plain"]);
    assert.deepEqual(inspected.attachments.map((a: any) => a.filename), ["../../evil.pdf", "note.txt"]);
    assert.deepEqual(inspected.attachments.map((a: any) => a.policyStatus), ["allowed", "allowed"]);
    const refused = await tool("download_attachment", { messageId: fixture.messageId });
    assert.equal((refused?.result as any).isError, true);
    const selected = ((await tool("inspect_attachment", {
      messageId: fixture.messageId, attachmentSelector: inspected.attachments[0].attachmentSelector,
    }))?.result as any).structuredContent;
    assert.equal(selected.attachments.length, 1);
    assert.equal(selected.attachments[0].attachmentSelector, inspected.attachments[0].attachmentSelector);
    assert.deepEqual(await readdir(root), []);
    assert.deepEqual(fixture.fetched, []);

    // Only the explicitly selected attachment is requested and written.
    const downloaded = ((await tool("download_attachment", {
      messageId: fixture.messageId, attachmentSelector: selected.attachments[0].attachmentSelector,
    }))?.result as any).structuredContent;
    const directory = defaultAttachmentDirectory(env);
    assert.equal(directory, join(root, `agentinbox-email-mcp-${process.getuid!()}`));
    assert.equal(dirname(downloaded.path), directory);
    assert.match(basename(downloaded.path), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.bin$/);
    assert.equal(downloaded.bytes, PDF.length);
    assert.deepEqual(await readFile(downloaded.path), PDF);
    const stored = await readdir(directory);
    assert.equal(stored.filter(name => name.endsWith(".bin")).length, 1);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal((await stat(downloaded.path)).mode & 0o777, 0o600);
    const audit = await readFile(join(directory, "attachment-audit.jsonl"), "utf8");
    assert.deepEqual(audit.trim().split("\n").map(line => JSON.parse(line).result), ["started", "stored"]);
    assert.ok(!audit.includes("evil.pdf") && !audit.includes("note.txt"));
    assert.equal(fixture.fetched.length, 1);
    if (fixture.kind === "jmap") assert.match(fixture.fetched[0], /blob-pdf/);
    else assert.equal(fixture.fetched[0], `1.1:${PDF.length + 1}`);
  } finally { await rm(root, { recursive: true, force: true }); }
}

test("IMAP fixture inspects and downloads one selected attachment with no attachment configuration", async () => {
  await verifyZeroConfig(imapFixture());
});

test("JMAP fixture inspects and downloads one selected attachment with no attachment configuration", async () => {
  await verifyZeroConfig(jmapFixture());
});

test("explicit attachment directory and policy settings stay independent", async () => {
  const root = await mkdtemp(join(tmpdir(), "email-mcp-tmpdir-"));
  const explicit = await mkdtemp(join(tmpdir(), "email-mcp-explicit-"));
  try {
    // EMAIL_ATTACHMENT_DIR alone keeps the default limits and empty MIME allowlist.
    const directoryOnly = jmapFixture();
    const first = serverFor(directoryOnly, { TMPDIR: root, EMAIL_ATTACHMENT_DIR: explicit });
    const inspected = ((await first.tool("inspect_attachment", { messageId: directoryOnly.messageId }))?.result as any).structuredContent;
    const stored = ((await first.tool("download_attachment", {
      messageId: directoryOnly.messageId, attachmentSelector: inspected.attachments[0].attachmentSelector,
    }))?.result as any).structuredContent;
    assert.equal(dirname(stored.path), explicit);
    assert.deepEqual(await readFile(stored.path), PDF);
    assert.deepEqual(await readdir(root), []);

    // EMAIL_ATTACHMENT_POLICY alone uses the temporary directory and enforces its allowlist.
    const policyOnly = jmapFixture();
    const second = serverFor(policyOnly, {
      TMPDIR: root, EMAIL_ATTACHMENT_POLICY: '{"allowContentTypes":["text/plain"]}',
    });
    const restricted = ((await second.tool("inspect_attachment", { messageId: policyOnly.messageId }))?.result as any).structuredContent;
    assert.deepEqual(restricted.attachments.map((a: any) => a.policyStatus), ["content_type_blocked", "allowed"]);
    const blocked = await second.tool("download_attachment", {
      messageId: policyOnly.messageId, attachmentSelector: restricted.attachments[0].attachmentSelector,
    });
    assert.equal((blocked?.result as any).isError, true);
    assert.deepEqual(policyOnly.fetched, []);
    const allowed = ((await second.tool("download_attachment", {
      messageId: policyOnly.messageId, attachmentSelector: restricted.attachments[1].attachmentSelector,
    }))?.result as any).structuredContent;
    assert.equal(dirname(allowed.path), defaultAttachmentDirectory({ TMPDIR: root }));
    assert.deepEqual(await readFile(allowed.path), NOTE);
    assert.equal(policyOnly.fetched.length, 1);
    assert.match(policyOnly.fetched[0], /blob-note/);

    // An explicit deny list applies even without an allowlist.
    const denied = jmapFixture();
    const third = serverFor(denied, { TMPDIR: root, EMAIL_ATTACHMENT_POLICY: '{"denyContentTypes":["application/octet-stream"]}' });
    const deniedStatus = ((await third.tool("inspect_attachment", { messageId: denied.messageId }))?.result as any).structuredContent;
    assert.deepEqual(deniedStatus.attachments.map((a: any) => a.policyStatus), ["content_type_blocked", "allowed"]);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(explicit, { recursive: true, force: true });
  }
});

test("invalid explicit attachment settings fail closed without writing", async () => {
  const root = await mkdtemp(join(tmpdir(), "email-mcp-tmpdir-"));
  try {
    for (const env of [
      { TMPDIR: root, EMAIL_ATTACHMENT_DIR: "relative/dir" },
      { TMPDIR: root, EMAIL_ATTACHMENT_DIR: " " },
      { TMPDIR: root, EMAIL_ATTACHMENT_DIR: `${root}/` },
      { TMPDIR: root, EMAIL_ATTACHMENT_DIR: join(root, "missing") },
      { TMPDIR: root, EMAIL_ATTACHMENT_POLICY: "{" },
      { TMPDIR: root, EMAIL_ATTACHMENT_POLICY: " " },
      { TMPDIR: root, EMAIL_ATTACHMENT_POLICY: '{"allowContentTypes":"application/pdf"}' },
    ]) {
      const fixture = jmapFixture();
      const { call, tool } = serverFor(fixture, env);
      const attempt = await tool("download_attachment", { messageId: fixture.messageId, attachmentSelector: "part" });
      assert.equal((attempt?.result as any).isError, true);
      assert.deepEqual(fixture.fetched, []);
      assert.deepEqual(await readdir(root), []);
      if (env.EMAIL_ATTACHMENT_DIR !== join(root, "missing")) {
        assert.equal((await call("tools/list"))?.error?.code, -32000);
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("failed default downloads leave no attachment file behind", async () => {
  const root = await mkdtemp(join(tmpdir(), "email-mcp-tmpdir-"));
  try {
    const attachment = { attachmentSelector: "part", filename: "../../evil.pdf", contentType: "application/octet-stream", size: 3 };
    let fail = false;
    const box: Mailbox = {
      kind: "jmap", mailbox: "INBOX", scope: "fixture-scope", endpoint: "https://mail.example.test/jmap",
      provider: {
        async poll() { return { messages: [], state: {} }; },
        async inspect(messageId) { return { messageId, attachments: [attachment] }; },
        async body() { return ""; },
        async download() {
          if (fail) throw new Error("upstream failure");
          return Buffer.from("abcdef");
        },
      },
    };
    const server = createServer({ TMPDIR: root }, () => box, () => Date.UTC(2026, 11, 16));
    const options = { messageId: "msg-1", attachmentSelector: "part" };
    const tool = (name: string, args: object) => server({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    assert.equal(((await tool("download_attachment", options))?.result as any).isError, true);
    fail = true;
    assert.equal(((await tool("download_attachment", options))?.result as any).isError, true);
    const directory = defaultAttachmentDirectory({ TMPDIR: root });
    assert.deepEqual(await readdir(directory), ["attachment-audit.jsonl"]);
    const audit = await readFile(join(directory, "attachment-audit.jsonl"), "utf8");
    assert.deepEqual(audit.trim().split("\n").map(line => JSON.parse(line).result), ["started", "failed", "started", "failed"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
