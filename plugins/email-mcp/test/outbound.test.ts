import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { Gmail } from "../src/gmail";
import { Graph } from "../src/graph";
import { type submit } from "../src/outbound";
import { createServer } from "../src/server";

const to = "peer@example.test";
const fresh = { to, subject: "hello", text: "测试" };
const reply = { messageId: "providerId", text: "received" };
const env = {
  EMAIL_SMTP_HOST: "smtp.example.test", EMAIL_SMTP_USERNAME: "test", EMAIL_SMTP_PASSWORD: "synthetic-password",
  EMAIL_SMTP_FROM: "sender@example.test",
  EMAIL_OUTBOUND_POLICY: JSON.stringify({ tools: ["send_text", "reply_text"], recipients: [to] }),
};
const headers = [
  { name: "From", value: "other@example.test" }, { name: "reply-to", value: `Peer <${to}>` },
  { name: "MESSAGE-ID", value: "<parent@example.test>" }, { name: "Subject", value: "Re: thread" },
  { name: "References", value: "<root@example.test>\r\n <mid@example.test>" },
];

function harness(config: NodeJS.ProcessEnv = env, original = headers, fail = false) {
  const sent: Parameters<typeof submit>[1][] = [];
  let lookups = 0;
  const provider = new Gmail("token", "INBOX", async url => {
    lookups++;
    return Response.json({ id: "providerId", labelIds: ["INBOX"], payload: { headers: original } });
  });
  const handle = createServer(config, () => ({ kind: "gmail", scope: "test", mailbox: "INBOX", provider }),
    Date.now, async (_, letter) => {
      sent.push(letter);
      if (fail) throw new Error(`SMTP ${env.EMAIL_SMTP_PASSWORD} ${letter.text} ${letter.to}`);
    });
  const call = async (name: string, args: unknown) => (await handle({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
  }))?.result as any;
  return { sent, call, lookups: () => lookups };
}

test("stdio lists only granted writes and rejects unlisted calls without leaking host details", () => {
  const config = { ...env, EMAIL_OUTBOUND_POLICY: JSON.stringify({ tools: ["send_text"], recipients: [to] }) };
  const proc = spawnSync(process.execPath, ["--require", "ts-node/register", join(__dirname, "../src/server.ts")], {
    input: [
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "reply_text", arguments: reply } },
    ].map(request => JSON.stringify(request)).join("\n") + "\n",
    env: { ...config, PATH: process.env.PATH }, encoding: "utf8", timeout: 15000,
  });
  assert.ifError(proc.error);
  assert.equal(proc.status, 0, proc.stderr);
  assert.equal(proc.stderr, "");
  assert.doesNotMatch(proc.stdout, /example\.test|synthetic-password/);
  const results = proc.stdout.trim().split("\n").map(line => JSON.parse(line)).sort((a, b) => a.id - b.id);
  const writes = results[0].result.tools.filter((t: any) => !t.annotations.readOnlyHint);
  assert.deepEqual(writes.map((t: any) => t.name), ["send_text"]);
  assert.equal(writes[0].annotations.idempotentHint, false);
  assert.match(results[1].result.content[0].text, /not authorized/);
});

test("new mail and replies submit once with host sender and independently resolved RFC thread", async () => {
  const h = harness();
  const first = await h.call("send_text", fresh);
  assert.equal(h.lookups(), 0);
  assert.equal(first.structuredContent.status, "accepted");
  assert.match(first.structuredContent.messageId, /^<[\da-f-]+@example\.test>$/);
  const second = await h.call("reply_text", reply);
  assert.equal(h.lookups(), 1);
  assert.notEqual(first.structuredContent.messageId, second.structuredContent.messageId);
  assert.deepEqual(h.sent, [
    { ...fresh, from: env.EMAIL_SMTP_FROM, messageId: first.structuredContent.messageId },
    { from: env.EMAIL_SMTP_FROM, to, subject: "Re: thread", text: reply.text, messageId: second.structuredContent.messageId,
      inReplyTo: "<parent@example.test>", references: ["<root@example.test>", "<mid@example.test>", "<parent@example.test>"] },
  ]);
  const fallback = harness(env, [{ name: "From", value: to }, headers[2], { name: "In-Reply-To", value: "<root@example.test>" }]);
  await fallback.call("reply_text", reply);
  assert.deepEqual(fallback.sent[0].references, ["<root@example.test>", "<parent@example.test>"]);
});

test("policy and strict tool inputs fail closed before lookup or submission", async () => {
  for (const config of [{}, { ...env, EMAIL_SMTP_HOST: "" }, { ...env, EMAIL_SMTP_PASSWORD: "" },
    { ...env, EMAIL_OUTBOUND_POLICY: '{"tools":["send_text"],"recipients":["*"]}' }]) {
    const h = harness(config);
    assert.equal((await h.call("send_text", fresh)).isError, true);
    assert.equal((await h.call("reply_text", reply)).isError, true);
    assert.equal(h.lookups() + h.sent.length, 0);
  }
  const h = harness();
  for (const patch of [{ to: "other@example.test" }, { to: `${to},other@example.test` }, { to: [to] },
    { to: `${to}\r\nBcc: other@example.test` }, { subject: "hello\nX: injected" }, { text: " " },
    { text: "中".repeat(22000) }, { smtpEndpoint: "smtp://other" }, { from: to }, { attachments: [] }, { bcc: to }]) {
    assert.equal((await h.call("send_text", { ...fresh, ...patch })).isError, true);
  }
  for (const patch of [{ to }, { inReplyTo: "injected" }, { messageId: "" }, { subject: "override" }]) {
    assert.equal((await h.call("reply_text", { ...reply, ...patch })).isError, true);
  }
  assert.equal(h.sent.length + h.lookups(), 0);
});

test("reject changed identity, unsafe or ambiguous thread and unapproved reply targets", async () => {
  for (const original of [headers.slice(2), headers.slice(0, 2), [...headers, headers[2]],
    [headers[0], headers[2]], [headers[1], headers[2], { name: "References", value: "<id@x>\r\nCc: other" }],
    [headers[2], { name: "Reply-To", value: `outside@example.test, ${to}` }]]) {
    const h = harness(env, original);
    assert.equal((await h.call("reply_text", reply)).isError, true);
    assert.equal(h.sent.length, 0);
  }
  const h = harness();
  assert.equal((await h.call("reply_text", { ...reply, messageId: "different" })).isError, true);
  assert.equal(h.sent.length, 0);
});

test("do not retry or disclose raw SMTP failures", async () => {
  const h = harness(env, headers, true);
  const response = await h.call("send_text", fresh);
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /acceptance unknown/);
  assert.doesNotMatch(JSON.stringify(response), /synthetic-password|example\.test|测试/);
  assert.equal(h.sent.length, 1);
});

test("Graph and Gmail check mailbox membership on reply lookup", async () => {
  const graph = new Graph("token", "INBOX", async url => Response.json(String(url).includes("mailFolders/")
    ? { id: "folder" } : { id: "m", parentFolderId: "folder", internetMessageHeaders: headers }));
  assert.deepEqual((await graph.replySource("m")).headers, headers);
  await assert.rejects(graph.replySource("wrong"));
  const gmail = new Gmail("token", "INBOX", async () => Response.json({ id: "m", labelIds: ["TRASH"], payload: { headers } }));
  await assert.rejects(gmail.replySource("m"));
});
