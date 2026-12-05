import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { FeishuClient } from "../src/feishu";
import { createServer } from "../src/server";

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
  assert.deepEqual(calls.filter((call) => call.path.endsWith("/export_tasks")).map((call) => call.body), [
    { token: "sheet_token", type: "sheet", file_extension: "xlsx" },
    { token: "base_token", type: "bitable", file_extension: "csv", sub_id: "tbl_1" },
  ]);
  assert.deepEqual(await readFile(join(root, "sheet_token.xlsx")), rawBytes);
  assert.deepEqual(await readFile(join(root, "base_token.csv")), rawBytes);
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
  assert.ok((await call("send_file", { chatId: "oc_chat", filePath: "outside/other.txt" })).isError);
  assert.ok(calls.every(({ auth }) => auth === `Bearer ${secret}`));
});
