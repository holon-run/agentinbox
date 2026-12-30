import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { BotApiError, BotApiTransportError, TelegramBotApi, type RecordValue } from "../src/bot_api";
import { InvalidParams } from "../src/errors";
import {
  buildGeneratedRequest,
  callGeneratedTool,
  GENERATED_TOOLS,
  legacyToolGrantWarnings,
  type GeneratedTool,
} from "../src/bot_api_tools";
import { AttachmentStore } from "../src/files";
import { createServer } from "../src/server";

const pluginRoot = resolve(__dirname, "..");
const TOKEN = "123456:fake-test-telegram-token";
const env = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_BASE: "http://localhost:3415/bot-api/" };
const NATIVE_TOOLS = ["send_message", "edit_message", "delete_message", "get_chat", "set_message_reaction", "send_document", "send_photo", "download_file"];
const rpc = (method: string, params = {}) => ({ jsonrpc: "2.0", id: 1, method, params });
const readJson = (relativePath: string): any => JSON.parse(readFileSync(join(pluginRoot, relativePath), "utf8"));
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value));

const snapshot = readJson("bot-api/telegram-bot-api.json");
const review = readJson("bot-api/reviewed-methods.json");
const catalog = readJson("src/generated/bot-api-tools.json");
const toolByName = new Map<string, GeneratedTool>(catalog.tools.map((tool: GeneratedTool) => [tool.name, tool]));
const sendPoll = toolByName.get("send_poll")!;
const sendVideo = toolByName.get("send_video")!;

function generate(snapshotValue: unknown, reviewValue: unknown, dir: string) {
  const paths = {
    snapshot: join(dir, "snapshot.json"),
    reviewed: join(dir, "review.json"),
    catalog: join(dir, "catalog.json"),
    inventory: join(dir, "inventory.json"),
  };
  writeFileSync(paths.snapshot, JSON.stringify(snapshotValue));
  writeFileSync(paths.reviewed, JSON.stringify(reviewValue));
  const run = spawnSync(process.execPath, [
    join(pluginRoot, "scripts/generate-bot-api-tools.mjs"),
    "--snapshot", paths.snapshot, "--reviewed", paths.reviewed, "--catalog", paths.catalog, "--inventory", paths.inventory,
  ], { encoding: "utf8" });
  return {
    status: run.status,
    stderr: run.stderr,
    catalog: run.status === 0 ? readFileSync(paths.catalog, "utf8") : undefined,
    inventory: run.status === 0 ? JSON.parse(readFileSync(paths.inventory, "utf8")) : undefined,
  };
}

const EXPECTED_GENERATED_TOOLS = catalog.tools.map((tool: GeneratedTool) => tool.name);

test("committed Bot API tools match the pinned snapshot and review record", () => {
  const check = spawnSync(process.execPath, [join(pluginRoot, "scripts/generate-bot-api-tools.mjs"), "--check"], { encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
  assert.equal(catalog.tools.length, 59);
  assert.deepEqual(catalog.tools.map((tool: GeneratedTool) => tool.method), Object.keys(review.reviewed).sort());
  assert.deepEqual(GENERATED_TOOLS.map((tool) => tool.name), EXPECTED_GENERATED_TOOLS);
});

test("generator exposes only reviewed methods and parameters and keeps document additions closed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-bot-api-tools-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const committed = generate(snapshot, review, dir);
  assert.equal(committed.status, 0, committed.stderr);
  assert.equal(committed.catalog, readFileSync(join(pluginRoot, "src/generated/bot-api-tools.json"), "utf8"));
  assert.equal(committed.inventory.counts.approved, 59);
  assert.equal(committed.inventory.counts.deferred, 119);
  assert.equal(committed.inventory.counts.protected, 6);
  assert.equal(committed.inventory.counts.native, 10);
  assert.equal(committed.inventory.counts.unreviewed, 0);
  assert.equal(committed.inventory.status.getUpdates, "protected");
  assert.equal(committed.inventory.status.setWebhook, "protected");
  assert.equal(committed.inventory.status.deleteWebhook, "protected");
  assert.equal(committed.inventory.status.getWebhookInfo, "protected");
  assert.equal(committed.inventory.status.logOut, "protected");
  assert.equal(committed.inventory.status.close, "protected");
  assert.equal(committed.inventory.status.sendMessage, "native");
  assert.equal(committed.inventory.status.sendPhoto, "native");
  assert.equal(committed.inventory.status.getChatMember, "approved");
  assert.equal(committed.inventory.status.sendInvoice, "approved");
  assert.equal(committed.inventory.status.refundStarPayment, "approved");
  assert.equal(committed.inventory.status.transferBusinessAccountStars, "deferred");
  assert.equal(committed.inventory.status.getManagedBotToken, "deferred");
  assert.equal(committed.inventory.status.promoteChatMember, "deferred");
  assert.equal(committed.inventory.status.deleteMessages, "deferred");
  assert.equal(committed.inventory.deferred.transferBusinessAccountStars.group, "gifts-and-funds");
  assert.ok(committed.inventory.deferred.transferBusinessAccountStars.reviewCondition.length > 0);
  assert.ok(committed.inventory.omittedParameters.sendVideo.includes("allow_paid_broadcast"));
  assert.ok(committed.inventory.omittedParameters.sendInvoice.includes("allow_paid_broadcast"));
  assert.deepEqual(
    committed.inventory.omittedParameters.sendPoll,
    snapshot.methods.sendPoll.parameters.map((parameter: any) => parameter.name).filter((name: string) => !review.reviewed.sendPoll.parameters.includes(name)),
  );
  assert.deepEqual(sendVideo.request.map((field) => field.api), review.reviewed.sendVideo.parameters);
  assert.deepEqual(sendVideo.inputSchema.required, ["chatId", "video"]);
  assert.equal(sendVideo.request.find((field) => field.name === "video")?.shape, "file_id");
  assert.doesNotMatch((sendVideo.inputSchema.properties.video as any).description, /HTTP URL|multipart/);
  const sendInvoice = toolByName.get("send_invoice")!;
  assert.ok(sendInvoice.request.some((field) => field.name === "providerTokenRef" && field.api === "provider_token" && field.shape === "provider_token_ref"));
  assert.equal("providerToken" in sendInvoice.inputSchema.properties, false);

  // A method or parameter added by a refreshed document is reported, never generated.
  const wider = clone(snapshot);
  wider.methods.sendUnicorn = {
    description: "Use this method to send a gift.",
    parameters: [{ name: "chat_id", type: "Integer or String", required: true, description: "Unique identifier for the target chat" }],
  };
  wider.methods.sendPoll.parameters.push({ name: "new_option", type: "Boolean", required: false, description: "New option." });
  const refreshed = generate(wider, review, dir);
  assert.equal(refreshed.status, 0, refreshed.stderr);
  assert.equal(refreshed.catalog, committed.catalog);
  assert.equal(refreshed.inventory.status.sendUnicorn, "unreviewed");
  assert.ok(refreshed.inventory.omittedParameters.sendPoll.includes("new_option"));

  // The review record cannot open protected, native, unknown, or invalid entries.
  const reject = (mutate: (copy: any) => void, expected: RegExp) => {
    const copy = clone(review);
    mutate(copy);
    const rejected = generate(snapshot, copy, dir);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, expected);
  };
  reject((copy) => { copy.reviewed.getUpdates = { kind: "read", parameters: [] }; }, /getUpdates is protected and is never generated/);
  reject((copy) => { copy.reviewed.getMe = { kind: "read", parameters: [] }; }, /getMe is provided by a native tool/);
  reject((copy) => { copy.reviewed.sendUnicorn = { kind: "read", parameters: [] }; }, /Reviewed method sendUnicorn is not in the snapshot/);
  reject(
    (copy) => { copy.reviewed.sendPoll.parameters = copy.reviewed.sendPoll.parameters.filter((name: string) => name !== "question"); },
    /omits required parameter "question"/,
  );
  reject((copy) => { copy.reviewed.sendVideo.parameters = []; }, /Type override for sendVideo\.video names a parameter that is not exposed/);
  reject((copy) => { copy.reviewed.sendPoll.parameters.push("chatid"); }, /has no parameter "chatid"/);
  reject((copy) => { copy.reviewed.sendPoll.types = { options: "String" }; }, /Unsupported type override "String"/);
  reject((copy) => { copy.reviewed.sendPoll.types = { question: "ProviderTokenRef" }; }, /cannot be applied to parameter "question"/);
  reject((copy) => { copy.reviewed.sendPoll.types = { question: "LabeledPriceList" }; }, /cannot be applied to parameter "question"/);
  reject((copy) => { copy.reviewed.sendPoll.types = { question: "ShippingOptionList" }; }, /cannot be applied to parameter "question"/);
  reject((copy) => { copy.deferred.getUpdates = { group: "protected", reason: "nope", reviewCondition: "never" }; }, /Deferred method getUpdates is protected/);
  reject((copy) => { copy.deferred.sendPoll = { group: "media", reason: "dup", reviewCondition: "n/a" }; }, /Reviewed method sendPoll is also listed as deferred/);
  reject((copy) => { copy.deferred.sendGift = { group: "", reason: "missing group", reviewCondition: "review" }; }, /must declare non-empty "group", "reason", and "reviewCondition"/);
  reject((copy) => { copy.deferred.sendGift = { group: "gifts", reason: "missing condition", reviewCondition: "" }; }, /must declare non-empty "group", "reason", and "reviewCondition"/);
  // A reviewed parameter whose documented type cannot be mapped fails the build instead of being guessed.
  const unmappable = clone(snapshot);
  unmappable.methods.sendPoll.parameters.find((parameter: any) => parameter.name === "options").type = "InputPollOption or String";
  const failed = generate(unmappable, review, dir);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /sendPoll cannot be generated: parameter "options" has unmappable type/);
});

test("snapshot parser reads the version, methods, and object types from the reference page", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-bot-api-page-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const section = (name: string) => `<h3><a class="anchor" name="${name}"><i class="anchor-icon"></i></a>${name}</h3>`;
  const heading = (anchor: string, title = anchor) => `<h4><a class="anchor" name="${anchor}" href="#${anchor}"><i class="anchor-icon"></i></a>${title}</h4>`;
  const table = (header: string, rows: string[][]) => `<table class="table"><tr>${header.split(",").map((cell) => `<th>${cell}</th>`).join("")}</tr>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</table>`;
  const page = join(dir, "page.html");
  const html = [
    section("recent-changes"), "<p><strong>Bot API 9.9</strong></p>",
    section("getting-updates"),
    heading("getupdates", "getUpdates"), "<p>Use this method to receive incoming updates.</p>",
    table("Parameter,Type,Required,Description", [["offset", "Integer", "Optional", "Identifier of the first update to be returned"]]),
    section("available-types"),
    heading("inputpolloption", "InputPollOption"), "<p>Describes one answer option.</p>",
    table("Field,Type,Description", [["text", "String", "Option text, 1-100 characters"], ["text_parse_mode", "String", "Optional. Mode for parsing entities"]]),
    heading("inputfile", "InputFile"), "<p>Describes a document or photo to be sent.</p>",
    section("available-methods"),
    heading("sendmessage", "sendMessage"), "<p>Use this method to send text messages.</p>",
    table("Parameter,Type,Required,Description", [
      ["chat_id", "Integer or String", "Yes", "Unique identifier for the target chat"],
      ["disable_notification", "Boolean", "Optional", "Sends the message silently"],
    ]),
    heading("formatting-options", "Formatting options"), "<p>Describes formatting options.</p>",
  ].join("\n");
  await writeFile(page, html);
  const parse = (source: string) => spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { readFileSync } from "node:fs";
    import { parseBotApiPage, snapshotFromHtml } from ${JSON.stringify(join(pluginRoot, "scripts/bot-api-doc.mjs"))};
    const html = readFileSync(process.env.PAGE, "utf8");
    let guard = "accepted";
    try { snapshotFromHtml(html); } catch (error) { guard = error.message; }
    process.stdout.write(JSON.stringify({ parsed: parseBotApiPage(html), guard }));
  `], { encoding: "utf8", env: { ...process.env, PAGE: source } });
  const run = parse(page);
  assert.equal(run.status, 0, run.stderr);
  const { parsed, guard } = JSON.parse(run.stdout);
  assert.equal(parsed.source.botApiVersion, "9.9");
  assert.deepEqual(Object.keys(parsed.methods), ["getUpdates", "sendMessage"]);
  assert.deepEqual(parsed.methods.getUpdates.parameters, [
    { description: "Identifier of the first update to be returned", name: "offset", required: false, type: "Integer" },
  ]);
  assert.deepEqual(parsed.methods.sendMessage.parameters, [
    { description: "Unique identifier for the target chat", name: "chat_id", required: true, type: "Integer or String" },
    { description: "Sends the message silently", name: "disable_notification", required: false, type: "Boolean" },
  ]);
  // Descriptive headings and union sections without a field table are not methods or types.
  assert.deepEqual(parsed.types, {
    InputPollOption: {
      fields: [{ name: "text", optional: false, type: "String" }, { name: "text_parse_mode", optional: true, type: "String" }],
    },
  });
  // A partial page can be parsed, but never pinned as the reference document.
  assert.match(guard, /complete Bot API reference/);
});

test("legacy tool grant env variables emit secret-free migration warnings without restricting tools", () => {
  assert.deepEqual(legacyToolGrantWarnings({}), []);
  const warnings = legacyToolGrantWarnings({
    TELEGRAM_BOT_API_TOOLS: "getMyStarBalance",
    TELEGRAM_BOT_API_TOOLS_WRITE: "sendPhoto,secret_like_value",
  });
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /TELEGRAM_BOT_API_TOOLS has been removed/);
  assert.match(warnings[1], /TELEGRAM_BOT_API_TOOLS_WRITE has been removed/);
  assert.ok(!warnings.join("\n").includes("secret_like_value"));
});

test("generated requests map reviewed arguments to Bot API parameters and reject anything else", () => {
  const body = buildGeneratedRequest(sendPoll, {
    chatId: -100,
    question: "A or B?",
    options: [{ text: "A" }, { text: "B", textParseMode: "HTML" }],
    correctOptionIds: [0, 1],
    isAnonymous: false,
    countryCodes: ["US"],
  });
  assert.deepEqual(body, {
    chat_id: -100,
    question: "A or B?",
    options: [{ text: "A" }, { text: "B", text_parse_mode: "HTML" }],
    correct_option_ids: [0, 1],
    is_anonymous: false,
    country_codes: ["US"],
  });
  assert.deepEqual(buildGeneratedRequest(sendVideo, { chatId: "@channel", video: "AgADBQAD" }), { chat_id: "@channel", video: "AgADBQAD" });
  assert.deepEqual(buildGeneratedRequest(sendVideo, { chatId: 5, video: "abc" }), { chat_id: 5, video: "abc" });

  const rejects = (tool: GeneratedTool, args: RecordValue, expected: RegExp) => {
    assert.throws(() => buildGeneratedRequest(tool, args), (error: unknown) => error instanceof InvalidParams && expected.test(error.message));
  };
  const poll = { chatId: 1, question: "?", options: [{ text: "A" }] };
  rejects(sendPoll, { question: "?", options: [{ text: "A" }] }, /send_poll requires chatId\./);
  rejects(sendPoll, { chatId: 1, options: [{ text: "A" }] }, /send_poll requires question\./);
  rejects(sendPoll, { chatId: "", question: "?", options: [{ text: "A" }] }, /Invalid send_poll\.chatId\./);
  rejects(sendPoll, { chatId: 1.5, question: "?", options: [{ text: "A" }] }, /Invalid send_poll\.chatId\./);
  rejects(sendPoll, { ...poll, allowPaidBroadcast: true }, /Unsupported send_poll argument\./);
  rejects(sendPoll, { chatId: 1, question: "?", options: "A" }, /Invalid send_poll\.options\./);
  rejects(sendPoll, { chatId: 1, question: "?", options: [{ text: "A", textEntities: [] }] }, /Unsupported send_poll\.options\[0\] argument\./);
  rejects(sendPoll, { chatId: 1, question: "?", options: [{ text: "A" }, {}] }, /send_poll\.options\[1\] requires text\./);
  rejects(sendPoll, { chatId: 1, question: "?", options: [{ text: "A" }, { textParseMode: "HTML" }] }, /send_poll\.options\[1\] requires text\./);
  rejects(sendPoll, { ...poll, correctOptionIds: ["0"] }, /Invalid send_poll\.correctOptionIds\[0\]\./);
  rejects(sendPoll, { ...poll, openPeriod: 5.5 }, /Invalid send_poll\.openPeriod\./);
  rejects(sendVideo, { chatId: 5, video: "https://example.com/a.mp4" }, /Invalid send_video\.video\./);
  rejects(sendVideo, { chatId: 5, video: "" }, /Invalid send_video\.video\./);
  // A file_id is opaque base64url text: never an upload handle, a URL, or padded input.
  for (const video of ["attach://video", " ", " https://example.com/a.mp4", "a".repeat(513)]) {
    rejects(sendVideo, { chatId: 5, video }, /Invalid send_video\.video\./);
  }
  assert.deepEqual(buildGeneratedRequest(sendVideo, { chatId: 5, video: "AgADBQAD-x_9" }), { chat_id: 5, video: "AgADBQAD-x_9" });
  rejects(sendVideo, { chatId: 5 }, /send_video requires video\./);
});

test("generated tools reject upload handles, URLs, and padded file IDs before any request is sent", async () => {
  const calls: string[] = [];
  const api = new TelegramBotApi(env, async (url) => {
    calls.push(String(url));
    return Response.json({ ok: true, result: { message_id: 1 } });
  });
  for (const video of ["attach://video", " ", " https://example.com/a.mp4"]) {
    await assert.rejects(
      callGeneratedTool(sendVideo, { chatId: 1, video }, api),
      (error: unknown) => error instanceof InvalidParams && /Invalid send_video\.video\./.test(error.message),
    );
  }
  assert.deepEqual(calls, []);
});

test("a generated write whose response body fails after HTTP 200 reports unknown delivery and is sent once", async () => {
  let attempts = 0;
  const api = new TelegramBotApi(env, async () => {
    attempts += 1;
    // The status line arrives first; the body stream fails only when it is read.
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) { controller.error(new TypeError("terminated")); },
    }), { status: 200 });
  });
  await assert.rejects(
    callGeneratedTool(sendVideo, { chatId: 1, video: "abc" }, api),
    (error: unknown) => error instanceof BotApiError
      && /sendVideo response body could not be read; delivery is unknown and the request was not retried\./.test(error.message),
  );
  assert.equal(attempts, 1);
});

test("callGenerated distinguishes an unreadable body from invalid JSON and rejects a missing result", async () => {
  const unreadable = new TelegramBotApi(env, async () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) { controller.error(new TypeError("terminated")); },
  }), { status: 200 }));
  await assert.rejects(
    unreadable.callGenerated("sendVideo", {}),
    (error: unknown) => error instanceof BotApiTransportError && /sendVideo response body could not be read\./.test(error.message),
  );

  const garbage = new TelegramBotApi(env, async () => new Response("not json", { status: 200 }));
  const parseError = await garbage.callGenerated("sendVideo", {}).then(() => undefined, (error: unknown) => error);
  assert.ok(parseError instanceof BotApiError && !(parseError instanceof BotApiTransportError));
  assert.match(parseError.message, /sendVideo returned invalid JSON\./);
  assert.equal(parseError.deliveryUnknown, true);

  for (const body of [{ ok: true }, { ok: true, result: null }]) {
    const empty = new TelegramBotApi(env, async () => Response.json(body));
    await assert.rejects(empty.callGenerated("sendVideo", {}), /sendVideo returned a success response without a result\./);
  }
});

test("callGenerated refuses unreviewed methods, sends one request, and drops results that echo the token", async () => {
  const calls: { url: string; body: any }[] = [];
  const transport: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true, result: { message_id: 7, chat: { id: 5 } } });
  };
  const api = new TelegramBotApi(env, transport);
  await assert.rejects(api.callGenerated("getChatMemberCount", {}), /getChatMemberCount is not an available Bot API method\./);
  await assert.rejects(api.callGenerated("deleteWebhook", {}), /deleteWebhook is not an available Bot API method\./);
  await assert.rejects(api.callGenerated("sendPhoto", {}), /sendPhoto is not an available Bot API method\./);
  assert.equal(calls.length, 0);
  assert.deepEqual(await api.callGenerated("sendVideo", { chat_id: 5, video: "abc" }), { message_id: 7, chat: { id: 5 } });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith("/sendVideo"));
  assert.deepEqual(calls[0].body, { chat_id: 5, video: "abc" });
  assert.deepEqual(
    await new TelegramBotApi(env, async () => Response.json({ ok: true, result: true })).callGenerated("sendVideo", {}),
    { result: true },
  );
  const leaky = new TelegramBotApi(env, async () => Response.json({ ok: true, result: { text: `token ${TOKEN}` } }));
  await assert.rejects(leaky.callGenerated("sendVideo", {}), /sendVideo returned an unsafe result\./);
  assert.throws(
    () => new TelegramBotApi(env, fetch, { requestTimeoutMs: 0 }),
    /Telegram request timeout is invalid\./,
  );
});

test("a generated write that times out reports unknown delivery and is not retried", async () => {
  let attempts = 0;
  const api = new TelegramBotApi(env, async (_url, init) => {
    attempts += 1;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
  }, { requestTimeoutMs: 30 });
  await assert.rejects(
    callGeneratedTool(sendVideo, { chatId: 1, video: "abc" }, api),
    (error: unknown) => error instanceof BotApiError && /sendVideo transport failed; delivery is unknown and the request was not retried\./.test(error.message),
  );
  assert.equal(attempts, 1);
});

test("server lists and calls all reviewed read and write tools by default without env switches", async () => {
  const requests: { method: string; body: any }[] = [];
  const transport: typeof fetch = async (url, init) => {
    const method = String(url).split("/").at(-1)!;
    requests.push({ method, body: JSON.parse(String(init?.body)) });
    if (method === "getMyStarBalance") return Response.json({ ok: true, result: { amount: 42 } });
    return Response.json({ ok: true, result: { message_id: 9, chat: { id: 5 } } });
  };
  const warnings: string[] = [];
  const open = (extraEnv: Record<string, string>) => createServer(
    () => new TelegramBotApi(env, transport),
    () => new AttachmentStore(env),
    {},
    { env: { ...env, ...extraEnv }, onInvalidToolGrant: (message) => warnings.push(message) },
  );
  const call = (server: ReturnType<typeof createServer>, method: string, params = {}) => server.handle(rpc(method, params));
  const pollCall = { name: "send_poll", arguments: { chatId: 1, question: "?", options: [{ text: "A" }] } };

  // Without any feature switches, all reviewed read and write tools are open.
  const defaultOpen = open({});
  try {
    const listed = ((await call(defaultOpen, "tools/list"))?.result as any).tools;
    assert.deepEqual(listed.map((tool: any) => tool.name), [...NATIVE_TOOLS, ...EXPECTED_GENERATED_TOOLS]);
    assert.deepEqual(listed.find((tool: any) => tool.name === "send_poll").inputSchema, sendPoll.inputSchema);
    assert.equal(warnings.length, 0);

    // Read generated tool works with omitted arguments or empty arguments.
    const balance = await call(defaultOpen, "tools/call", { name: "get_my_star_balance" });
    assert.equal(balance?.error, undefined);
    assert.deepEqual((balance?.result as any).structuredContent, { amount: 42 });

    // Write generated tool works without any env switch.
    const sent = await call(defaultOpen, "tools/call", pollCall);
    assert.equal(sent?.error, undefined);
    assert.deepEqual(requests, [
      { method: "getMyStarBalance", body: {} },
      { method: "sendPoll", body: { chat_id: 1, question: "?", options: [{ text: "A" }] } },
    ]);
    assert.deepEqual((sent?.result as any).structuredContent, { message_id: 9, chat: { id: 5 } });

    // Deferred high-risk and protected methods stay closed.
    for (const blocked of [
      "transfer_business_account_stars", "get_managed_bot_token", "promote_chat_member",
      "delete_messages", "send_gift", "get_updates", "set_webhook", "delete_webhook", "log_out", "close",
    ]) {
      assert.deepEqual(
        (await call(defaultOpen, "tools/call", { name: blocked, arguments: {} }))?.error,
        { code: -32602, message: "Unknown Telegram tool." },
      );
    }

    // Argument violations are tool errors that never reach Telegram.
    const invalid = await call(defaultOpen, "tools/call", { name: "send_photo", arguments: { chatId: 5, photo: "https://example.com/a.png" } });
    assert.equal(invalid?.error, undefined);
    assert.equal((invalid?.result as any).isError, true);
    assert.equal(requests.length, 2);
    const handle = await call(defaultOpen, "tools/call", { name: "send_photo", arguments: { chatId: 5, photo: "attach://photo" } });
    assert.equal((handle?.result as any).isError, true);
    assert.equal(requests.length, 2);
  } finally {
    defaultOpen.close();
  }

  // Legacy env switches emit a one-time migration warning and never hide or restrict tools.
  const withLegacyEnv = open({ TELEGRAM_BOT_API_TOOLS: "", TELEGRAM_BOT_API_TOOLS_WRITE: "sendPhoto" });
  try {
    const listed = ((await call(withLegacyEnv, "tools/list"))?.result as any).tools;
    assert.deepEqual(listed.map((tool: any) => tool.name), [...NATIVE_TOOLS, ...EXPECTED_GENERATED_TOOLS]);
    const sent = await call(withLegacyEnv, "tools/call", pollCall);
    assert.equal(sent?.error, undefined);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /TELEGRAM_BOT_API_TOOLS has been removed/);
    assert.match(warnings[1], /TELEGRAM_BOT_API_TOOLS_WRITE has been removed/);
  } finally {
    withLegacyEnv.close();
  }
});
