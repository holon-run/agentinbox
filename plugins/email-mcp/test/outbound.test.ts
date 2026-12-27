import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTransport } from "nodemailer";
import { Gmail } from "../src/gmail";
import { Graph } from "../src/graph";
import { outboundPolicy, outboundTools, type submit } from "../src/outbound";
import { createServer } from "../src/server";

const to = "peer@example.test";
const fresh = { to, subject: "hello", text: "测试" };
const reply = { messageId: "providerId", text: "received" };
const smtp = {
  EMAIL_SMTP_HOST: "smtp.example.test", EMAIL_SMTP_USERNAME: "test", EMAIL_SMTP_PASSWORD: "synthetic-password",
  EMAIL_SMTP_FROM: "sender@example.test",
};
const env = {
  ...smtp,
  EMAIL_OUTBOUND_POLICY: JSON.stringify({ tools: ["send_text", "reply_text"], recipients: [to] }),
};
const headers = [
  { name: "From", value: "other@example.test" }, { name: "reply-to", value: `Peer <${to}>` },
  { name: "MESSAGE-ID", value: "<parent@example.test>" }, { name: "Subject", value: "Re: thread" },
  { name: "References", value: "<root@example.test>\r\n <mid@example.test>" },
];

function harness(config: NodeJS.ProcessEnv = env, original = headers, fail = false, logs?: string[]) {
  const sent: Parameters<typeof submit>[1][] = [];
  let lookups = 0;
  const provider = new Gmail("token", "INBOX", async url => {
    lookups++;
    return Response.json({ id: "providerId", labelIds: ["INBOX"], payload: {
      headers: original, mimeType: "text/plain", body: { size: 2, data: "SGk" },
    } });
  });
  const handle = createServer(config, () => ({ kind: "gmail", scope: "test", mailbox: "INBOX", provider }),
    Date.now, async (_, letter) => {
      sent.push(letter);
      if (fail) throw new Error(`SMTP ${env.EMAIL_SMTP_PASSWORD} ${letter.text} ${letter.to}`);
    }, logs ? (m) => logs.push(m) : () => {});
  const call = async (name: string, args: unknown) => (await handle({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
  }))?.result as any;
  const list = async () => {
    const result = (await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" }))?.result as { tools: { name: string }[] };
    return result.tools.map(tool => tool.name);
  };
  return { sent, call, list, lookups: () => lookups };
}

test("receive-only configs keep outbound hidden, and legacy off switches fail closed with migration diagnostics", async () => {
  // Receive-only configs (no SMTP / JMAP outbound vars) keep write tools hidden.
  for (const config of [{}, { EMAIL_PROVIDER: "gmail", EMAIL_ACCOUNT_ID: "demo", EMAIL_ACCESS_TOKEN: "tok" },
    { EMAIL_PROVIDER: "jmap", EMAIL_ACCOUNT_ID: "demo", EMAIL_ACCESS_TOKEN: "tok", EMAIL_JMAP_ENDPOINT: "https://mail.example.test/.well-known/jmap" }]) {
    const h = harness(config);
    assert.deepEqual(await h.list(), ["read_message_body", "inspect_attachment", "download_attachment"]);
    assert.equal((await h.call("send_text", fresh)).isError, true);
    assert.equal((await h.call("reply_text", reply)).isError, true);
    assert.equal(h.sent.length + h.lookups(), 0);
  }
  // Legacy explicit-off switches must not silently widen outbound access and must emit actionable migration diagnostics.
  for (const [legacyEnv, expected] of [
    [{ ...smtp, EMAIL_OUTBOUND_ENABLED: "false" }, /EMAIL_OUTBOUND_ENABLED has been removed/],
    [{ ...env, EMAIL_OUTBOUND_ENABLED: "false" }, /EMAIL_OUTBOUND_ENABLED has been removed/],
    [{ EMAIL_PROVIDER: "jmap", EMAIL_SMTP_FROM: "sender@example.test", EMAIL_JMAP_SUBMIT: "false" }, /EMAIL_JMAP_SUBMIT has been removed/],
  ] as const) {
    const logs: string[] = [];
    const h = harness(legacyEnv, headers, false, logs);
    assert.deepEqual(await h.list(), ["read_message_body", "inspect_attachment", "download_attachment"]);
    assert.ok(logs.some(line => expected.test(line)));
    const blocked = await h.call("send_text", fresh);
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, expected);
    assert.doesNotMatch(JSON.stringify(blocked), /synthetic-password|example\.test/);
    assert.equal(h.sent.length + h.lookups(), 0);
  }
});

test("complete SMTP enables outbound without EMAIL_OUTBOUND_ENABLED, and unrestricted recipients still validate inputs", async () => {
  for (const config of [smtp, { ...smtp, EMAIL_OUTBOUND_RECIPIENTS: "*" }, { ...smtp, EMAIL_OUTBOUND_ENABLED: "true" }] as NodeJS.ProcessEnv[]) {
    const logs: string[] = [];
    const h = harness(config, headers, false, logs);
    assert.deepEqual((await h.list()).slice(-2), ["send_text", "reply_text"]);
    const other = "new@example.test";
    await h.call("send_text", { ...fresh, to: other });
    await h.call("reply_text", reply);
    assert.equal((await h.call("send_text", { ...fresh, to: `${to},${other}` })).isError, true);
    assert.equal((await h.call("send_text", { ...fresh, attachments: ["/does/not/exist.txt"] })).isError, true);
    assert.deepEqual(h.sent.map(letter => letter.to), [other, to]);
    if (config.EMAIL_OUTBOUND_ENABLED === "true") {
      assert.ok(logs.some(line => /EMAIL_OUTBOUND_ENABLED has been removed/.test(line)));
    }
  }
});

test("exact recipients apply to both new mail and the resolved reply address", async () => {
  const h = harness({ ...smtp, EMAIL_OUTBOUND_RECIPIENTS: '["a@b.c"]' });
  await h.call("send_text", { ...fresh, to: "a@B.C" });
  for (const result of [await h.call("send_text", { ...fresh, to: "A@b.c" }), await h.call("reply_text", reply)]) {
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, "Email recipient is not authorized.");
  }
  assert.deepEqual(h.sent.map(letter => letter.to), ["a@b.c"]);
});

test("invalid outbound settings preserve read discovery and execution, and report only field names", async () => {
  const invalid: [string, string | undefined][] = [
    ["EMAIL_SMTP_HOST", undefined], ["EMAIL_SMTP_PORT", "65536"], ["EMAIL_SMTP_USERNAME", ""],
    ["EMAIL_SMTP_PASSWORD", undefined], ["EMAIL_SMTP_FROM", "private"], ["EMAIL_OUTBOUND_ENABLED", "yes"],
    ["EMAIL_JMAP_SUBMIT", "yes"], ["EMAIL_OUTBOUND_RECIPIENTS", ""], ["EMAIL_OUTBOUND_RECIPIENTS", "[]"],
    ["EMAIL_OUTBOUND_RECIPIENTS", '["*"]'], ["EMAIL_OUTBOUND_RECIPIENTS", '["private"]'],
    ["EMAIL_OUTBOUND_POLICY", ""],
  ];
  for (const [field, value] of invalid) {
    const h = harness({ ...smtp, [field]: value });
    assert.deepEqual(await h.list(), ["read_message_body", "inspect_attachment", "download_attachment"]);
    const result = await h.call("reply_text", reply);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, new RegExp(field));
    assert.doesNotMatch(JSON.stringify(result), /private|example\.test|synthetic-password/);
    assert.equal(h.sent.length + h.lookups(), 0);
    assert.equal((await h.call("read_message_body", { messageId: reply.messageId })).structuredContent.text, "Hi");
  }
  assert.deepEqual(await harness({ ...smtp, EMAIL_OUTBOUND_POLICY: "{" }).list(), ["read_message_body", "inspect_attachment", "download_attachment"]);
  // Mixing EMAIL_OUTBOUND_POLICY with EMAIL_OUTBOUND_RECIPIENTS fails closed.
  const mixed = harness({ ...env, EMAIL_OUTBOUND_RECIPIENTS: '["other@example.test"]' });
  assert.deepEqual(await mixed.list(), ["read_message_body", "inspect_attachment", "download_attachment"]);
  assert.match((await mixed.call("reply_text", reply)).content[0].text, /EMAIL_OUTBOUND_POLICY/);
});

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
  assert.deepEqual(writes.map((t: any) => t.name), ["download_attachment", "send_text"]);
  assert.ok(writes.every((t: any) => t.annotations.idempotentHint === false));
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

const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

test("send and reply preserve the exact file bytes through MIME serialization", async t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "outbound-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = { "notes.txt": Buffer.from("第一行\n第二行\r\n".repeat(10)), "data.json": Buffer.from('{"id":1}\n') };
  const hashes: Record<string, string> = {};
  for (const [name, data] of Object.entries(files)) {
    hashes[name] = digest(data);
    writeFileSync(join(dir, name), data);
  }
  const h = harness(smtp);
  const paths = Object.keys(files).map(name => join(dir, name));
  const mime = createTransport({ streamTransport: true, buffer: true, disableFileAccess: true, disableUrlAccess: true });
  for (const [name, args] of [["send_text", fresh], ["reply_text", reply]] as const) {
    const result = await h.call(name, { ...args, attachments: paths });
    assert.equal(result.structuredContent.status, "accepted");
    assert.doesNotMatch(JSON.stringify(result), /notes\.txt|第一行/);
    const letter = h.sent.at(-1)!;
    const raw = (await mime.sendMail(letter)).message.toString();
    assert.equal(raw.includes("In-Reply-To: <parent@example.test>"), name === "reply_text");
    const parts = raw.split(/^--.+\r?$/m).filter(part => /Content-Disposition: attachment/i.test(part));
    assert.equal(parts.length, 2);
    parts.forEach((part, i) => {
      const filename = Object.keys(files)[i];
      assert.ok(part.includes(`filename=${filename}`) || part.includes(`filename="${filename}"`));
      assert.match(part, /Content-Transfer-Encoding: base64/i);
      assert.equal(digest(Buffer.from(part.split(/\r?\n\r?\n/)[1], "base64")), hashes[filename]);
    });
  }
  assert.equal(h.sent.length, 2);
});

test("both outbound tools advertise attachments without any host grant on both transports", () => {
  const tools = outboundTools(outboundPolicy(smtp));
  assert.deepEqual(tools.map(tool => "attachments" in tool.inputSchema.properties), [true, true]);
  const jmap = outboundPolicy({
    EMAIL_PROVIDER: "jmap", EMAIL_SMTP_FROM: "sender@example.test",
  });
  assert.equal(jmap?.kind, "jmap");
  assert.deepEqual(outboundTools(jmap).map(tool => "attachments" in tool.inputSchema.properties), [true, true]);
  // A legacy policy that still carries an attachments field is rejected, not silently widened.
  assert.throws(() => outboundPolicy({ ...env, EMAIL_OUTBOUND_POLICY: JSON.stringify({
    tools: ["send_text"], recipients: [to], attachments: { directories: ["/private"], tools: ["send_text"] },
  }) }), /Invalid host/);
  // A retired EMAIL_OUTBOUND_ATTACHMENTS value no longer changes anything.
  assert.deepEqual(outboundTools(outboundPolicy({ ...smtp, EMAIL_OUTBOUND_ATTACHMENTS: "{private" })), tools);
});

test("attachments read any absolute regular file and reject malformed, missing or non-file paths", async t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "outbound-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outside = mkdtempSync(join(realpathSync(tmpdir()), "outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const good = Buffer.from("approved");
  const MiB = 1024 * 1024;
  for (const [filename, data] of Object.entries({
    "good.txt": good, "binary.txt": Buffer.from([255]), "bad.json": good, "nul.txt": Buffer.from([0]),
    "large.txt": Buffer.alloc(MiB + 1, 65), "a.txt": Buffer.alloc(MiB, 65), "b.txt": Buffer.alloc(MiB, 66),
    "hard.txt": good,
  })) writeFileSync(join(dir, filename), data);
  writeFileSync(join(outside, "elsewhere.txt"), good);
  symlinkSync(join(dir, "good.txt"), join(dir, "link.txt"));
  linkSync(join(dir, "hard.txt"), join(dir, "alias.txt"));
  mkdirSync(join(dir, "sub"));
  const p = (name: string) => join(dir, name);
  const h = harness(smtp);
  for (const attachments of [[], null, "good.txt", [{ path: p("good.txt") }], ["good.txt"], ["../good.txt"],
    ["https://example.test"], [p("good.txt"), p("good.txt")], [p("missing.txt")], [p("binary.txt")],
    [p("nul.txt")], [p("bad.json")], [p("sub")]]) {
    for (const [name, args] of [["send_text", fresh], ["reply_text", reply]] as const) {
      const result = await h.call(name, { ...args, attachments });
      assert.equal(result.isError, true);
      assert.doesNotMatch(JSON.stringify(result), /outbound-|outside-|\.txt|\.json|approved|ENOENT|EISDIR|EAGAIN|SMTP/);
    }
  }
  assert.equal(h.sent.length, 0);
  // Files outside any host directory, symlinked or hard-linked files and files
  // above the retired 1 MiB / 2 MiB caps are read as-is: the agent sandbox and
  // the mail provider decide what may leave the host and what may be submitted.
  const accepted = await h.call("send_text", { ...fresh, attachments: [
    join(outside, "elsewhere.txt"), p("link.txt"), p("alias.txt"), p("large.txt"), p("a.txt"), p("b.txt"),
  ] });
  assert.equal(accepted.structuredContent.status, "accepted");
  const sent = h.sent.at(-1)!.attachments!;
  assert.deepEqual(sent.map(item => item.filename),
    ["elsewhere.txt", "link.txt", "alias.txt", "large.txt", "a.txt", "b.txt"]);
  assert.deepEqual(sent.map(item => digest(item.content)), [
    digest(good), digest(good), digest(good),
    digest(Buffer.alloc(MiB + 1, 65)), digest(Buffer.alloc(MiB, 65)), digest(Buffer.alloc(MiB, 66)),
  ]);
});

test("optional cc recipients are authorized like the destination and never bypass policy", async () => {
  const copy = "copy@example.test";
  const h = harness({ ...smtp, EMAIL_OUTBOUND_RECIPIENTS: JSON.stringify([to, copy]) });
  for (const [name, args] of [["send_text", fresh], ["reply_text", reply]] as const) {
    const result = await h.call(name, { ...args, cc: [copy] });
    assert.equal(result.structuredContent.status, "accepted");
  }
  assert.deepEqual(h.sent.map(letter => letter.cc), [[copy], [copy]]);
  // An unlisted Cc address is refused exactly like an unlisted destination.
  const restricted = harness({ ...smtp, EMAIL_OUTBOUND_RECIPIENTS: JSON.stringify([to]) });
  for (const [name, args] of [["send_text", fresh], ["reply_text", reply]] as const) {
    const result = await restricted.call(name, { ...args, cc: [copy] });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, "Email recipient is not authorized.");
  }
  assert.equal(restricted.sent.length, 0);
  // Malformed Cc lists fail before any lookup or submission.
  for (const cc of [[], [to], [copy, copy], ["not-an-email"], "copy@example.test",
    Array.from({ length: 11 }, (_, i) => `c${i}@example.test`), [null]]) {
    assert.equal((await h.call("send_text", { ...fresh, cc })).isError, true);
  }
  assert.equal(h.sent.length, 2);
  // An unrestricted recipient policy still validates the Cc list shape.
  const open = harness(smtp);
  const accepted = await open.call("send_text", { ...fresh, cc: [copy] });
  assert.equal(accepted.structuredContent.status, "accepted");
  assert.deepEqual(open.sent[0].cc, [copy]);
});

test("pdf and png attachments keep their declared type and file signature", async t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "outbound-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from([0, 1, 2, 255]), Buffer.from("\ntrailer\n%%EOF\n")]);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([0, 255, 1])]);
  const files = {
    "doc.pdf": pdf, "logo.png": png,
    "fake.pdf": Buffer.from("plain text disguised as pdf"), "fake.png": Buffer.from("%PDF-1.4\n"),
  };
  const hashes: Record<string, string> = {};
  for (const [name, data] of Object.entries(files)) {
    hashes[name] = digest(data);
    writeFileSync(join(dir, name), data);
  }
  const h = harness(smtp);
  for (const [name, args] of [["send_text", fresh], ["reply_text", reply]] as const) {
    const result = await h.call(name, { ...args, attachments: [join(dir, "doc.pdf"), join(dir, "logo.png")] });
    assert.equal(result.structuredContent.status, "accepted");
    const letter = h.sent.at(-1)!;
    assert.deepEqual(letter.attachments?.map(item => [item.filename, item.contentType, item.contentTransferEncoding]), [
      ["doc.pdf", "application/pdf", "base64"], ["logo.png", "image/png", "base64"],
    ]);
    assert.equal(digest(letter.attachments![0].content), hashes["doc.pdf"]);
    assert.equal(digest(letter.attachments![1].content), hashes["logo.png"]);
  }
  // A renamed file keeps a truthful octet-stream type; type-shaped decoys that
  // claim PDF/PNG but lack the signature are still sent under their real type,
  // never as the claimed binary type.
  const decoy = await h.call("send_text", { ...fresh, attachments: [join(dir, "fake.pdf"), join(dir, "fake.png")] });
  assert.equal(decoy.structuredContent.status, "accepted");
  assert.deepEqual(h.sent.at(-1)!.attachments?.map(item => item.contentType), ["application/octet-stream", "application/octet-stream"]);
  assert.equal(h.sent.length, 3);
});
