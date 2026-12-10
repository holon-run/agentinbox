import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { NAME, type Mailbox } from "../src/events";
import { type Provider } from "../src/provider";
import { createServer } from "../src/server";

const item = { attachmentSelector: "part", filename: "../../outside.txt", contentType: "text/plain", size: 3 };
function harness(overrides: Partial<Provider> = {}, env: NodeJS.ProcessEnv = {}) {
  const box: Mailbox = {
    kind: "jmap", mailbox: "INBOX", scope: "test-mailbox", endpoint: "https://mail.example/jmap",
    provider: {
      async poll(state) {
        return { messages: state ? [] : [
          { messageId: "id-1", from: "Name <sender@example.org>", snippet: "preview ".repeat(120), subject: "hello\u0001world", attachments: [item] },
        ], state: { checkpoint: "state-1" } };
      },
      async inspect(messageId) { return { messageId, attachments: [item] }; },
      async body() { return "ab你好💌z"; },
      async download() { return Buffer.from("abc"); },
      ...overrides,
    },
  };
  const server = createServer(env, () => box, () => Date.UTC(2026, 11, 8));
  const call = (method: string, params = {}) => server({ jsonrpc: "2.0", id: 1, method, params });
  const tool = (name: string, args: object) => call("tools/call", { name, arguments: args });
  return { call, tool };
}
const args = { provider: "jmap" };

test("stdio transports discovery, initialization, events and tools as newline-delimited JSON", () => {
  const methods = ["server/discover", "initialize", "events/list", "tools/list"];
  const proc = spawnSync(process.execPath, ["--require", "ts-node/register", join(__dirname, "../src/server.ts")], {
    input: `${methods.map((method, id) => JSON.stringify({ jsonrpc: "2.0", id, method })).join("\n")}\n`,
    env: { PATH: process.env.PATH },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(proc.error);
  assert.equal(proc.status, 0, proc.stderr);
  assert.equal(proc.stderr, "");
  const replies = proc.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(replies.length, methods.length);
  assert.deepEqual(replies.map(r => r.id).sort(), [0, 1, 2, 3]);
  assert.ok(replies.every(r => r.jsonrpc === "2.0" && r.result && !r.error));
});

test("discovers SEP events and read-only tools without connecting", async () => {
  const { call } = harness();
  assert.deepEqual((await call("server/discover"))?.result, {
    resultType: "complete", supportedVersions: ["2026-07-28"],
    capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } },
    _meta: { "io.modelcontextprotocol/serverInfo": { name: "agentinbox-email-mcp", version: "0.1.0" } },
  });
  assert.match(JSON.stringify(await call("events/list")), /email.message.received/);
  assert.doesNotMatch(JSON.stringify(await call("tools/list")), /download_attachment|send_email/);
});

test("poll is restartable, scope-bound and limits exposed metadata", async () => {
  const { call } = harness();
  const request = { name: NAME, arguments: { ...args, addressAllowlist: ["sender@example.org"] } };
  const batch = (await call("events/poll", request))?.result as any;
  assert.equal(batch.events.length, 1);
  assert.equal(batch.events[0].data.subject, "hello world");
  assert.equal(batch.events[0].data.snippet.length, 280);
  assert.equal(batch.events[0]._meta["io.holon.inbox"].wakeClass, "windowed");
  assert.deepEqual((await harness().call("events/poll", { ...request, cursor: batch.cursor }))?.result, { ...batch, events: [] });
  assert.equal((await call("events/poll", { name: NAME, arguments: args, cursor: batch.cursor }))?.error?.code, -32602);
  assert.equal((await call("events/poll", { name: NAME, arguments: { ...args, endpoint: "https://other.example/jmap" } }))?.error?.code, -32602);
  const filtered = (await call("events/poll", { ...request, arguments: { ...args, addressAllowlist: ["other@example.org"] } }))?.result as any;
  assert.deepEqual(filtered.events, []);
  assert.ok(filtered.cursor);
});

test("body page respects UTF-8 boundaries and binds cursor to ID and format", async () => {
  const { tool } = harness();
  const options = { messageId: "id-1", maxBytes: 4 };
  const parts: string[] = [];
  let cursor: string | undefined;
  do {
    const result = (await tool("read_message_body", { ...options, cursor }))?.result as any;
    const page = result.structuredContent;
    assert.ok(page.bytes <= 4);
    parts.push(page.text);
    cursor = page.nextCursor;
    if (cursor) {
      assert.equal(((await tool("read_message_body", { ...options, cursor, format: "html" }))?.result as any).isError, true);
    }
  } while (cursor);
  assert.equal(parts.join(""), "ab你好💌z");
});

test("downloads require policy, safe output directory and append an audit without filenames", async () => {
  const root = await mkdtemp(join(tmpdir(), "email-mcp-"));
  try {
    const options = { messageId: "id-1", attachmentSelector: "part" };
    const env = { EMAIL_ATTACHMENT_DIR: root, EMAIL_ATTACHMENT_POLICY: '{"allowContentTypes":["text/*"]}' };
    assert.equal(((await harness().tool("download_attachment", options))?.result as any).isError, true);
    assert.equal(((await harness({}, { EMAIL_ATTACHMENT_DIR: root }).tool("download_attachment", options))?.result as any).isError, true);
    const { tool } = harness({}, env);
    const output = ((await tool("download_attachment", options))?.result as any).structuredContent;
    assert.equal(dirname(output.path), root);
    assert.equal(await readFile(output.path, "utf8"), "abc");
    const audit = await readFile(join(root, "attachment-audit.jsonl"), "utf8");
    assert.deepEqual(audit.trim().split("\n").map(line => JSON.parse(line).result), ["started", "stored"]);
    assert.doesNotMatch(audit, /outside\.txt|id-1/);
    const blockedEnv = { ...env, EMAIL_ATTACHMENT_POLICY: '{"allowContentTypes":["text/*"],"denyContentTypes":["text/plain"]}' };
    const blocked = await harness({}, blockedEnv).tool("inspect_attachment", options);
    assert.equal((blocked?.result as any).structuredContent.attachments[0].policyStatus, "content_type_blocked");
    assert.equal(((await harness({}, blockedEnv).tool("download_attachment", options))?.result as any).isError, true);
    const overflow = await harness({ async download() { return Buffer.from("abcdef"); } }, env).tool("download_attachment", options);
    assert.equal((overflow?.result as any).isError, true);
    const target = join(root, "target");
    const link = join(root, "link");
    await mkdir(target, { mode: 0o700 });
    await symlink(target, link, "dir");
    const escaped = await harness({}, { EMAIL_ATTACHMENT_DIR: link }).tool("download_attachment", options);
    assert.equal((escaped?.result as any).isError, true);
    assert.deepEqual(await readdir(target), []);
    assert.equal((await readdir(root)).filter(name => name.endsWith(".bin")).length, 1);
  } finally { await rm(root, { force: true, recursive: true }); }
});

test("raw provider errors do not disclose the credential or advance the cursor", async () => {
  const secret = "secret-canary-for-test";
  const { call } = harness({ async poll() { throw new Error(secret); } }, { EMAIL_ACCESS_TOKEN: secret });
  const response = await call("events/poll", { name: NAME, arguments: args });
  assert.equal(response?.error?.code, -32603);
  assert.equal(response?.result, undefined);
  assert.doesNotMatch(JSON.stringify(response), new RegExp(secret));
});
