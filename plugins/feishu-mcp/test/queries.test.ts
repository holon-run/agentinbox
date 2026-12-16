import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { test } from "node:test";
import { FeishuClient } from "../src/feishu";
import { createServer, runStdio } from "../src/server";

test("stdio advertises read-only chat discovery and history without a message anchor", async () => {
  const output = new PassThrough();
  await runStdio(Readable.from(['{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n']), output);
  const { tools } = JSON.parse(output.read().toString()).result;
  for (const name of ["list_chats", "search_chats", "get_chat", "list_recent_messages"]) {
    const tool = tools.find((item: { name: string }) => item.name === name);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(!tool.inputSchema.properties.messageId);
  }
});

test("pages joined chats and unanchored history, preserves namesakes and redacts errors", async (t) => {
  const token = "test_only_tenant_token";
  const calls: URL[] = [];
  const http = createHttpServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const page = url.searchParams.get("page_token");
    calls.push(url);
    res.setHeader("Content-Type", "application/json");
    const ok = (data: object) => res.end(JSON.stringify({ code: 0, data }));
    if (req.method === "GET" && req.headers.authorization === `Bearer ${token}`) {
      switch (url.pathname) {
        case "/open-apis/im/v1/chats":
          if (page === "broken") return ok({ items: [], has_more: true });
          if (page === "next+/=") return ok({ items: [
            { chat_id: "oc_a", name: "Team" }, { chat_id: "oc_b", name: "Team", tenant_key: token },
          ], has_more: false });
          return ok({ items: [{ chat_id: "oc_other", name: "Other" }], has_more: true, page_token: "next+/=" });
        case "/open-apis/im/v1/chats/oc_b":
          return ok({ name: "Team", description: "Second room", user_count: "4", tenant_key: token });
        case "/open-apis/im/v1/messages":
          if (url.searchParams.get("container_id") !== "oc_b") break;
          if (page === "older") return ok({ items: [], has_more: false });
          return ok({ items: [{ message_id: "om_new" }], page_token: "older", has_more: true });
      }
    }
    if (url.pathname.endsWith("/messages")) res.statusCode = 403;
    res.end(JSON.stringify({ code: 99991672, msg: token }));
  });
  http.listen(0, "127.0.0.1");
  t.after(() => http.close());
  await new Promise<void>((ready) => http.once("listening", ready));
  const server = createServer(() => new FeishuClient({
    FEISHU_TENANT_ACCESS_TOKEN: token, FEISHU_API_BASE: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
  }));
  t.after(() => server.close());
  async function call(name: string, args: object, failure = false) {
    const response = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    assert.ok(response && "result" in response);
    const wire = JSON.stringify(response.result);
    assert.ok(!wire.includes(token));
    const result = JSON.parse(wire);
    assert.equal(!!result.isError, failure, wire);
    return result.structuredContent;
  }
  assert.deepEqual((await call("list_chats", {})).chats, [{ chatId: "oc_other", name: "Other" }]);
  assert.equal(calls[0].searchParams.get("page_size"), "20");
  const search = { query: " team ", limit: 2 };
  const first = await call("search_chats", search);
  assert.deepEqual(first, { chats: [], hasMore: true, pageToken: "next+/=" });
  const second = await call("search_chats", { ...search, pageToken: first.pageToken });
  assert.deepEqual(second, { chats: [{ chatId: "oc_a", name: "Team" }, { chatId: "oc_b", name: "Team" }], hasMore: false });
  assert.deepEqual(Object.fromEntries(calls[2].searchParams), { page_size: "2", page_token: first.pageToken });
  const { chatId } = second.chats[1];
  assert.deepEqual((await call("get_chat", { chatId })).chat, { chatId, name: "Team", description: "Second room", userCount: "4" });
  const history = { chatId, limit: 1, before: "1796454000" };
  const recent = await call("list_recent_messages", history);
  assert.deepEqual(recent, { chatId, messages: [{ message_id: "om_new" }], hasMore: true, pageToken: "older" });
  assert.deepEqual(Object.fromEntries(calls[4].searchParams), { container_id_type: "chat", container_id: chatId,
    sort_type: "ByCreateTimeDesc", end_time: history.before, page_size: "1" });
  assert.deepEqual(await call("list_recent_messages", { ...history, pageToken: recent.pageToken }),
    { chatId, messages: [], hasMore: false });
  await call("list_chats", { pageToken: "broken" }, true);
  await call("get_chat", { chatId: "oc_denied" }, true);
  await call("list_recent_messages", { chatId: "oc_denied" }, true);
  const count = calls.length;
  await call("search_chats", { query: " " }, true);
  await call("get_chat", { chatId: "../chats" }, true);
  await call("list_chats", { limit: 51 }, true);
  await call("list_chats", { pageToken: 1 }, true);
  await call("list_recent_messages", { chatId, before: "yesterday" }, true);
  await call("list_recent_messages", { chatId, messageId: "om_new" }, true);
  assert.equal(calls.length, count);
});

test("queries chat and thread context, lists messages' attachments, and saves through official SDK APIs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "feishu-queries-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const secret = "fixture_tenant_token";
  const rawBytes = Buffer.from([0, 7, 255, 23]);
  const row = (message_id: string, create_time: string) => ({ message_id, create_time });
  const anchor = { ...row("om_anchor", "1796454000500"), chat_id: "oc_chat", thread_id: "omt_thread", body: { content: JSON.stringify([
    { image_key: "img_key" }, { file_key: "file_key", file_name: "../../example.bin" },
    "https://example.feishu.cn/docx/doc_token https://example.feishu.cn/wiki/wiki_token https://example.feishu.cn/sheets/sheet_token https://example.larksuite.com/base/base_token",
    "https://not-feishu.cn/docx/fake https://example.feishu.cn/file/drive_token",
  ]) } };
  const uploads: string[] = [];
  const calls: { path: string; query: URLSearchParams; body: Record<string, unknown>; auth?: string }[] = [];
  const http = createHttpServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const path = url.pathname;
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw && req.headers["content-type"]?.startsWith("application/json") ? JSON.parse(raw) : {};
    calls.push({ path, query: url.searchParams, body, auth: req.headers.authorization });
    const json = (data: unknown) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(data)); };
    const binary = () => { res.setHeader("Content-Type", "application/octet-stream"); res.end(rawBytes); };
    const ok = (data: unknown) => json({ code: 0, data });
    if (path.endsWith("/messages/om_anchor")) return ok({ items: [anchor] });
    if (path.endsWith("/messages") && req.method === "GET") {
      if (url.searchParams.get("container_id_type") === "thread") {
        return ok({ items: [row("om_thread", "1796454001000"), anchor], has_more: true });
      }
      if (url.searchParams.get("sort_type") === "ByCreateTimeDesc") {
        return ok({ items: [row("om_after", "1796454000800"), anchor, row("om_before", "1796454000250")] });
      }
      return ok({ items: [anchor, row("om_after", "1796454000800")] });
    }
    if (path.endsWith("/resources/img_key") || path.endsWith("/files/drive_token/download")) return binary();
    if (path.endsWith("/resources/file_key")) return json({ code: 7, msg: secret });
    if (path.endsWith("/spaces/get_node")) return ok({ node: { obj_type: "docx", obj_token: "resolved_wiki" } });
    if (path.endsWith("/fetch")) return ok({ document: { content: "# Markdown from Feishu\n" } });
    if (path.endsWith("/export_tasks")) return ok({ ticket: "ticket_1" });
    if (path.endsWith("/export_tasks/ticket_1")) return ok({ result: { job_status: 0, file_token: "exported" } });
    if (path.endsWith("/export_tasks/file/exported/download")) return binary();
    if (path.endsWith("/files") && req.method === "POST") {
      assert.match(raw, /name="file"; filename="upload.txt"/);
      uploads.push(raw);
      assert.match(raw, /fixture upload data/);
      return ok({ file_key: "uploaded_file" });
    }
    if (path.endsWith("/om_anchor/reply")) return ok({ message_id: "om_file_sent", chat_id: "oc_chat" });
    return json({ code: 7, msg: secret });
  });
  http.listen(0, "127.0.0.1");
  t.after(() => http.close());
  await new Promise<void>((ready) => http.once("listening", ready));
  const { handle } = createServer(() => new FeishuClient({
    FEISHU_TENANT_ACCESS_TOKEN: secret, FEISHU_API_BASE: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
  }), root);
  const call = async (name: string, args: object) => {
    const response = await handle({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: args } });
    assert.ok(response && "result" in response && response.result && typeof response.result === "object");
    return response.result as { structuredContent?: unknown; isError?: boolean };
  };
  const contextResult = await call("get_message_context", { messageId: "om_anchor", windowBefore: 1, windowAfter: 1 });
  assert.ok(contextResult.structuredContent, JSON.stringify({ result: contextResult, paths: calls.map(({ path }) => path) }));
  const context = contextResult.structuredContent as {
    anchorMessage: unknown; chatWindowMessages: { message_id: string }[]; threadMessages: { message_id: string }[]; warnings: { code: string }[];
  };
  assert.deepEqual(context.anchorMessage, anchor);
  assert.deepEqual(context.chatWindowMessages.map((row) => row.message_id), ["om_before", "om_after"]);
  assert.deepEqual(context.threadMessages.map((row) => row.message_id), ["om_anchor", "om_thread"]);
  assert.deepEqual(context.warnings.map((warning) => warning.code), ["thread_truncated"]);
  assert.equal(calls.find((call) => call.query.has("start_time"))?.query.get("start_time"), "1796454000");
  const listed = (await call("list_message_attachments", { messageId: "om_anchor" })).structuredContent as {
    attachments: { kind: string; attachmentId: string }[];
  };
  assert.deepEqual(listed.attachments.map(({ kind }) => kind).sort(), ["bitable", "docx", "drive_file", "file", "image", "sheet", "wiki"]);
  const save = (kind: string, args: object) => call("save_attachment", {
    messageId: "om_anchor", attachmentId: listed.attachments.find((item) => item.kind === kind)!.attachmentId, ...args,
  });
  assert.ok((await save("image", { outputDir: "." })).structuredContent);
  assert.deepEqual(await readFile(join(root, "img_key")), rawBytes);
  assert.equal(calls.find((call) => call.path.endsWith("/resources/img_key"))?.query.get("type"), "image");
  assert.ok((await save("image", { outputDir: "." })).isError);
  assert.ok((await save("image", { outputDir: ".", overwrite: true })).structuredContent);
  assert.ok((await save("drive_file", { outputDir: "." })).structuredContent);
  for (const [kind, token] of [["docx", "doc_token"], ["wiki", "wiki_token"]]) {
    const saved = await save(kind, { outputDir: "." });
    assert.ok(saved.structuredContent, JSON.stringify(saved));
    assert.equal(await readFile(join(root, `${token}.md`), "utf8"), "# Markdown from Feishu\n");
  }
  assert.ok(calls.some((call) => call.path.endsWith("/documents/resolved_wiki/fetch") && call.body.format === "markdown"));
  assert.ok((await save("sheet", { outputDir: "." })).structuredContent);
  assert.ok((await save("bitable", { outputDir: ".", format: "csv" })).isError);
  assert.ok((await save("bitable", { outputDir: ".", format: "csv", subId: "tbl_1" })).structuredContent);
  assert.ok((await save("sheet", { outputDir: ".", format: "base" })).isError);
  assert.ok((await save("bitable", { outputDir: ".", format: "base" })).structuredContent);
  assert.deepEqual(calls.filter((call) => call.path.endsWith("/export_tasks")).map((call) => call.body), [
    { token: "sheet_token", type: "sheet", file_extension: "xlsx" },
    { token: "base_token", type: "bitable", file_extension: "csv", sub_id: "tbl_1" },
    { token: "base_token", type: "bitable", file_extension: "base" },
  ]);
  assert.deepEqual(await readFile(join(root, "sheet_token.xlsx")), rawBytes);
  assert.deepEqual(await readFile(join(root, "base_token.csv")), rawBytes);
  assert.deepEqual(await readFile(join(root, "base_token.base")), rawBytes);
  const failed = await save("file", { outputPath: "failed.bin" });
  assert.equal(failed.isError, true);
  assert.ok(!JSON.stringify(failed).includes(secret));
  assert.ok((await save("image", { outputPath: "../escaped.bin" })).isError);
  await symlink(dirname(root), join(root, "outside"), "dir");
  assert.ok((await save("image", { outputPath: "outside/escaped.bin" })).isError);
  await symlink(join(root, "img_key"), join(root, "symlink.bin"));
  assert.ok((await save("image", { outputPath: "symlink.bin", overwrite: true })).isError);
  assert.ok((await call("get_message_context", { messageId: "om_/unsafe?x" })).isError);
  const files = await readdir(root);
  assert.ok(!files.includes("failed.bin") && !files.some((file) => file.startsWith(".feishu-")));
  await writeFile(join(root, "upload.txt"), "fixture upload data");
  assert.ok((await call("send_file", { replyToMessageId: "om_anchor", filePath: "upload.txt" })).structuredContent);
  assert.deepEqual(calls.at(-1)?.body, { msg_type: "file", content: '{"file_key":"uploaded_file"}' });
  const upload = { replyToMessageId: "om_anchor", filePath: "upload.txt", fileName: "report.pdf", fileType: "pdf" };
  assert.ok((await call("send_file", { ...upload, replyInThread: false, uuid: "f1" })).structuredContent);
  assert.equal(uploads.length, 2);
  assert.match(uploads[0], /name="file_type"\r\n\r\nstream\r\n/);
  assert.match(uploads[1], /name="file_type"\r\n\r\npdf\r\n/);
  assert.match(uploads[1], /name="file_name"\r\n\r\nreport\.pdf\r\n/);
  assert.deepEqual(calls.at(-1)?.body, { msg_type: "file", content: '{"file_key":"uploaded_file"}', reply_in_thread: false, uuid: "f1" });
  const count = calls.length;
  assert.ok((await call("send_file", { ...upload, fileType: "other" })).isError);
  assert.ok((await call("send_file", { ...upload, fileName: "../hidden" })).isError);
  assert.ok((await call("get_message_context", { messageId: "om_anchor", windowAfter: 51 })).isError);
  assert.equal(calls.length, count);
  assert.ok((await call("get_message_context", { messageId: "om_anchor", windowBefore: 50, windowAfter: 50 })).structuredContent);
  assert.ok((await call("send_file", { chatId: "oc_chat", filePath: "outside/other.txt" })).isError);
  assert.ok(calls.every(({ auth }) => auth === `Bearer ${secret}`));
});
