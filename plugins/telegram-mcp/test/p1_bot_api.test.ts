import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { TelegramBotApi, type RecordValue } from "../src/bot_api";
import { EVENT_NAME, INBOX_HINTS_META_KEY, SUBSCRIPTION_ID_META_KEY } from "../src/events";
import { AttachmentStore } from "../src/files";
import { TELEGRAM_STARS_SUBSCRIPTION_PERIOD_SECS } from "../src/payments";
import { createServer } from "../src/server";

const pluginRoot = resolve(__dirname, "..");
const TOKEN = "123456:fake-test-telegram-token";
const BASE_ENV: NodeJS.ProcessEnv = {
  TELEGRAM_BOT_TOKEN: TOKEN,
  TELEGRAM_API_BASE: "http://localhost:3415/bot-api/",
};
const BOT_ME = { id: 123456, is_bot: true, username: "PayDemoBot", first_name: "Pay Demo" };
const fixtures = JSON.parse(readFileSync(join(pluginRoot, "test/fixtures/payment-updates.json"), "utf8"));

const rpc = (method: string, params: RecordValue = {}, id: string | number = 1) => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
});

function setup(
  transport: typeof fetch,
  envOverrides: NodeJS.ProcessEnv = {},
  onStreamFrame?: (frame: RecordValue) => void,
) {
  const env: NodeJS.ProcessEnv = { ...BASE_ENV, ...envOverrides };
  const server = createServer(
    () => new TelegramBotApi(env, transport),
    () => new AttachmentStore(env),
    { longPollTimeoutSecs: 0, heartbeatMs: 60_000, backoffInitialMs: 5, backoffMaxMs: 20 },
    { env, onStreamFrame },
  );
  const call = (method: string, params: RecordValue = {}, id: string | number = 1) =>
    server.handle(rpc(method, params, id));
  const callTool = async (name: string, args?: RecordValue) => {
    const response = await call("tools/call", args === undefined ? { name } : { name, arguments: args });
    assert.ok(response);
    return response;
  };
  return { server, call, callTool };
}

test("P1 monetization: send_paid_media, subscription invite links, and purchased_paid_media event", async () => {
  const calls: Array<{ method: string; body: RecordValue }> = [];
  const frames: RecordValue[] = [];
  let sentUpdates = false;

  const { server, call, callTool } = setup(
    async (url, init) => {
      const method = String(url).split("/").at(-1)!;
      if (method === "getMe") return Response.json({ ok: true, result: BOT_ME });
      if (method === "getUpdates") {
        if (!sentUpdates) {
          sentUpdates = true;
          return Response.json({ ok: true, result: [fixtures.successfulPaymentStars, fixtures.purchasedPaidMedia] });
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        });
      }
      const body = JSON.parse(String(init?.body)) as RecordValue;
      calls.push({ method, body });
      if (method === "sendPaidMedia") return Response.json({ ok: true, result: { message_id: 501, chat: { id: 42 } } });
      if (method === "createChatSubscriptionInviteLink" || method === "editChatSubscriptionInviteLink") {
        return Response.json({ ok: true, result: { invite_link: "https://t.me/+sub_link", name: body.name } });
      }
      return assert.fail(`Unexpected method: ${method}`);
    },
    {},
    (frame) => frames.push(frame),
  );

  try {
    // send_paid_media valid photo + video by file_id
    const paid = await callTool("send_paid_media", {
      chatId: 42,
      starCount: 150,
      payload: "paid-media:album-1001",
      caption: "Exclusive set",
      media: [
        { type: "photo", media: "AgADPhotoFileId_1" },
        { type: "video", media: "BAADVideoFileId_2", duration: 30, supportsStreaming: true },
      ],
      replyMarkup: { inlineKeyboard: [[{ text: "Details", callbackData: "paid:album-1001" }]] },
    });
    assert.equal((paid.result as any).isError, undefined);
    assert.equal(calls[0].method, "sendPaidMedia");
    assert.deepEqual(calls[0].body.media, [
      { type: "photo", media: "AgADPhotoFileId_1" },
      { type: "video", media: "BAADVideoFileId_2", duration: 30, supports_streaming: true },
    ]);
    assert.deepEqual(calls[0].body.reply_markup, {
      inline_keyboard: [[{ text: "Details", callback_data: "paid:album-1001" }]],
    });

    // Subscription invite link create + edit
    const created = await callTool("create_chat_subscription_invite_link", {
      chatId: -100123456,
      name: "VIP Monthly",
      subscriptionPeriod: TELEGRAM_STARS_SUBSCRIPTION_PERIOD_SECS,
      subscriptionPrice: 500,
    });
    assert.equal((created.result as any).isError, undefined);
    assert.equal(calls[1].method, "createChatSubscriptionInviteLink");

    const edited = await callTool("edit_chat_subscription_invite_link", {
      chatId: -100123456,
      inviteLink: "https://t.me/+sub_link",
      name: "VIP Pro",
    });
    assert.equal((edited.result as any).isError, undefined);
    assert.equal(calls[2].method, "editChatSubscriptionInviteLink");

    // Validation rejections never reach Bot API
    const beforeInvalid = calls.length;
    for (const [tool, args] of [
      ["send_paid_media", { chatId: 42, starCount: 0, media: [{ type: "photo", media: "AgAD1" }] }],
      ["send_paid_media", { chatId: 42, starCount: 25001, media: [{ type: "photo", media: "AgAD1" }] }],
      ["send_paid_media", { chatId: 42, starCount: 10, media: [{ type: "photo", media: "https://evil.test/x.jpg" }] }],
      ["send_paid_media", { chatId: 42, starCount: 10, payload: "x".repeat(129), media: [{ type: "photo", media: "AgAD1" }] }],
      ["create_chat_subscription_invite_link", { chatId: -100, subscriptionPeriod: 86400, subscriptionPrice: 500 }],
      ["create_chat_subscription_invite_link", { chatId: -100, subscriptionPeriod: TELEGRAM_STARS_SUBSCRIPTION_PERIOD_SECS, subscriptionPrice: 10001 }],
    ] as const) {
      const res = await callTool(tool, args as RecordValue);
      assert.equal((res.result as any).isError, true, `expected rejection for ${tool}`);
    }
    assert.equal(calls.length, beforeInvalid);

    // purchased_paid_media event delivered to chatless stream and isolated from chat-filtered stream
    assert.equal(
      await call(
        "events/stream",
        { name: EVENT_NAME, arguments: { allowedUpdates: ["purchased_paid_media"] } },
        "paid-media-stream",
      ),
      null,
    );
    assert.equal(
      await call("events/stream", { name: EVENT_NAME, arguments: { chatId: 42 } }, "chat-42"),
      null,
    );

    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const events = frames.filter((f) => f.method === "notifications/events/event");
      if (events.length >= 2) break;
      await new Promise((r) => setTimeout(r, 10));
    }

    const paidEvents = frames.filter(
      (f) =>
        f.method === "notifications/events/event" &&
        (f.params as any)?._meta?.[SUBSCRIPTION_ID_META_KEY] === "paid-media-stream",
    );
    assert.equal(paidEvents.length, 1);
    const ev = paidEvents[0].params as any;
    assert.equal(ev.data.updateType, "purchased_paid_media");
    assert.equal(ev.data.chatId, undefined);
    assert.deepEqual(ev.data.payment, {
      kind: "purchased_paid_media",
      fromUserId: 42,
      paidMediaPayload: "paid-media:album-1001",
    });
    assert.equal(ev._meta[INBOX_HINTS_META_KEY].wakeClass, "immediate");

    const chatEvents = frames.filter(
      (f) =>
        f.method === "notifications/events/event" &&
        (f.params as any)?._meta?.[SUBSCRIPTION_ID_META_KEY] === "chat-42",
    );
    assert.equal(chatEvents.length, 1);
    assert.equal((chatEvents[0].params as any).data.payment.kind, "successful_payment");
  } finally {
    server.close();
  }
});

test("P1 buttons & interactive: native replyMarkup, callback/inline/webapp queries, and edit_message_reply_markup", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-p1-markup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const docPath = join(dir, "sample.txt");
  await writeFile(docPath, "hello");

  const calls: Array<{ method: string; body: RecordValue | string }> = [];
  const { server, callTool } = setup(
    async (url, init) => {
      const method = String(url).split("/").at(-1)!;
      if (init?.body instanceof FormData) {
        calls.push({ method, body: String(init.body.get("reply_markup") ?? "") });
        return Response.json({ ok: true, result: { message_id: 603, chat: { id: 42 }, document: { file_id: "DocId1" } } });
      }
      const body = JSON.parse(String(init?.body)) as RecordValue;
      calls.push({ method, body });
      if (method === "sendMessage" || method === "editMessageText" || method === "editMessageReplyMarkup") {
        return Response.json({ ok: true, result: { message_id: 601, chat: { id: 42 } } });
      }
      if (method === "answerWebAppQuery") {
        return Response.json({ ok: true, result: { inline_message_id: "inline_msg_1" } });
      }
      return Response.json({ ok: true, result: true });
    },
    { TELEGRAM_ATTACHMENT_DIR: dir },
  );

  try {
    // Native send_message with reply keyboard
    const msg = await callTool("send_message", {
      chatId: 42,
      text: "Choose an option",
      replyMarkup: {
        keyboard: [[{ text: "Option A" }, { text: "Option B" }]],
        resizeKeyboard: true,
        oneTimeKeyboard: true,
      },
    });
    assert.equal((msg.result as any).isError, undefined);
    assert.deepEqual((calls[0].body as RecordValue).reply_markup, {
      keyboard: [[{ text: "Option A" }, { text: "Option B" }]],
      resize_keyboard: true,
      one_time_keyboard: true,
    });

    // Native edit_message with inline keyboard
    const edited = await callTool("edit_message", {
      chatId: 42,
      messageId: 601,
      text: "Updated",
      replyMarkup: {
        inlineKeyboard: [[{ text: "Confirm", callbackData: "confirm:1" }, { text: "Docs", url: "https://example.test" }]],
      },
    });
    assert.equal((edited.result as any).isError, undefined);
    assert.deepEqual((calls[1].body as RecordValue).reply_markup, {
      inline_keyboard: [[{ text: "Confirm", callback_data: "confirm:1" }, { text: "Docs", url: "https://example.test" }]],
    });

    // Native send_document with replyMarkup (removeKeyboard)
    const doc = await callTool("send_document", {
      chatId: 42,
      filePath: docPath,
      replyMarkup: { removeKeyboard: true, selective: true },
    });
    assert.equal((doc.result as any).isError, undefined);
    assert.equal(calls[2].body, JSON.stringify({ remove_keyboard: true, selective: true }));

    // answer_callback_query
    const cb = await callTool("answer_callback_query", {
      callbackQueryId: "cbq_1",
      text: "Confirmed!",
      showAlert: false,
      cacheTime: 5,
    });
    assert.equal((cb.result as any).isError, undefined);

    // edit_message_reply_markup supports both (chatId + messageId) and inlineMessageId
    const editChatMarkup = await callTool("edit_message_reply_markup", {
      chatId: 42,
      messageId: 601,
      replyMarkup: { inlineKeyboard: [] },
    });
    assert.equal((editChatMarkup.result as any).isError, undefined);

    const editInlineMarkup = await callTool("edit_message_reply_markup", {
      inlineMessageId: "inline_msg_1",
      replyMarkup: {
        inlineKeyboard: [[
          { text: "Refreshed", callbackData: "refresh" },
          { text: "Search", switchInlineQuery: "" },
          { text: "Search Here", switchInlineQueryCurrentChat: "" },
          { text: "Pay", pay: true },
        ]],
      },
    });
    assert.equal((editInlineMarkup.result as any).isError, undefined);
    assert.deepEqual((calls.at(-1)!.body as RecordValue).reply_markup, {
      inline_keyboard: [[
        { text: "Refreshed", callback_data: "refresh" },
        { text: "Search", switch_inline_query: "" },
        { text: "Search Here", switch_inline_query_current_chat: "" },
        { text: "Pay", pay: true },
      ]],
    });

    // answer_inline_query with article + cached photo + button
    const inline = await callTool("answer_inline_query", {
      inlineQueryId: "iq_1",
      results: [
        {
          type: "article",
          id: "art_1",
          title: "Result 1",
          inputMessageContent: { messageText: "Hello inline", parseMode: "HTML" },
          replyMarkup: { inlineKeyboard: [[{ text: "Open", url: "https://example.test" }]] },
        },
        {
          type: "photo",
          id: "ph_1",
          photoFileId: "AgADPhotoInline_1",
          caption: "Preview",
        },
      ],
      button: { text: "Open Mini App", webApp: { url: "https://app.example.test" } },
      isPersonal: true,
    });
    assert.equal((inline.result as any).isError, undefined);

    // answer_web_app_query
    const webApp = await callTool("answer_web_app_query", {
      webAppQueryId: "waq_1",
      result: {
        type: "article",
        id: "wa_1",
        title: "Order summary",
        inputMessageContent: { messageText: "Order #1 confirmed" },
      },
    });
    assert.equal((webApp.result as any).isError, undefined);
    assert.deepEqual((webApp.result as any).structuredContent, { inline_message_id: "inline_msg_1" });

    // Negative validations: bad URLs, non-inline on edit_message, ambiguous edit_message_reply_markup target, URL as photoFileId
    const beforeBad = calls.length;
    for (const [tool, args] of [
      ["send_message", { chatId: 42, text: "x", replyMarkup: { inlineKeyboard: [[{ text: "XSS", url: "javascript:alert(1)" }]] } }],
      ["send_message", { chatId: 42, text: "x", replyMarkup: { inlineKeyboard: [[{ text: "NoAction" }]] } }],
      ["send_message", { chatId: 42, text: "x", replyMarkup: { inlineKeyboard: [[{ text: "StyledOnly", style: "primary", iconCustomEmojiId: "123" }]] } }],
      ["send_message", { chatId: 42, text: "x", replyMarkup: { inlineKeyboard: [[{ text: "DualAction", url: "https://example.org", callbackData: "confirm" }]] } }],
      ["send_message", { chatId: 42, text: "x", replyMarkup: { inlineKeyboard: [[{ text: "DualEmptyQuery", switchInlineQuery: "", callbackData: "confirm" }]] } }],
      ["send_message", { chatId: 42, text: "x", replyMarkup: { inlineKeyboard: [[{ text: "PayFalse", pay: false }]] } }],
      ["send_message", { chatId: 42, text: "x", replyMarkup: { inlineKeyboard: [[{ text: "TooLong", callbackData: "a".repeat(65) }]] } }],
      ["send_message", { chatId: 42, text: "x", replyMarkup: { removeKeyboard: true, forceReply: true } }],
      ["edit_message", { chatId: 42, messageId: 1, text: "x", replyMarkup: { removeKeyboard: true } }],
      ["edit_message_reply_markup", { replyMarkup: { inlineKeyboard: [] } }],
      ["edit_message_reply_markup", { chatId: 42, messageId: 1, inlineMessageId: "dup" }],
      ["answer_callback_query", { callbackQueryId: "cbq_1", url: "javascript:void(0)" }],
      ["answer_inline_query", { inlineQueryId: "iq_1", results: [{ type: "photo", id: "1", photoFileId: "https://evil.test/a.jpg" }] }],
      ["answer_inline_query", { inlineQueryId: "iq_1", results: [], nextOffset: "x".repeat(65) }],
      ["answer_inline_query", { inlineQueryId: "iq_1", results: [], button: { text: "Bad", webApp: { url: "https://a.test" }, startParameter: "x" } }],
    ] as const) {
      const res = await callTool(tool, args as RecordValue);
      assert.equal((res.result as any).isError, true, `expected error for ${tool}`);
    }
    assert.equal(calls.length, beforeBad);
  } finally {
    server.close();
  }
});

test("P1 delivery, operations, commands, and forum tools validate inputs and block deferred high-risk methods", async () => {
  const calls: Array<{ method: string; body: RecordValue }> = [];
  const { server, callTool } = setup(async (url, init) => {
    const method = String(url).split("/").at(-1)!;
    const body = JSON.parse(String(init?.body)) as RecordValue;
    calls.push({ method, body });
    if (method === "getMyCommands") return Response.json({ ok: true, result: [{ command: "start", description: "Start" }] });
    if (method === "getChatAdministrators") return Response.json({ ok: true, result: [{ status: "creator", user: { id: 1 } }] });
    if (method === "getChatMember") return Response.json({ ok: true, result: { status: "member", user: { id: 42 } } });
    if (method === "createForumTopic") return Response.json({ ok: true, result: { message_thread_id: 77, name: body.name } });
    return Response.json({ ok: true, result: true });
  });

  try {
    // Media group, video, audio, voice
    assert.equal(
      ((await callTool("send_media_group", {
        chatId: 42,
        media: [
          { type: "photo", media: "AgADMedia_1", caption: "First" },
          { type: "video", media: "BAADMedia_2", supportsStreaming: true },
        ],
      })).result as any).isError,
      undefined,
    );
    assert.equal(((await callTool("send_video", { chatId: 42, video: "BAADVid_1", thumbnail: "AgADThumb_1" })).result as any).isError, undefined);
    assert.equal(((await callTool("send_audio", { chatId: 42, audio: "CQADAud_1", performer: "Artist" })).result as any).isError, undefined);
    assert.equal(((await callTool("send_voice", { chatId: 42, voice: "AwADVoice_1", duration: 12 })).result as any).isError, undefined);

    // Copy / forward / chat action / chat reads
    assert.equal(((await callTool("copy_message", { chatId: 42, fromChatId: -100, messageId: 10 })).result as any).isError, undefined);
    assert.equal(((await callTool("copy_messages", { chatId: 42, fromChatId: -100, messageIds: [10, 11] })).result as any).isError, undefined);
    assert.equal(((await callTool("forward_message", { chatId: 42, fromChatId: -100, messageId: 10 })).result as any).isError, undefined);
    assert.equal(((await callTool("forward_messages", { chatId: 42, fromChatId: -100, messageIds: [10, 11] })).result as any).isError, undefined);
    assert.equal(((await callTool("send_chat_action", { chatId: 42, action: "typing" })).result as any).isError, undefined);
    assert.equal(((await callTool("get_chat_member", { chatId: -100, userId: 42 })).result as any).isError, undefined);
    assert.equal(((await callTool("get_chat_administrators", { chatId: -100 })).result as any).isError, undefined);

    // Commands with BotCommandScope
    assert.equal(
      ((await callTool("set_my_commands", {
        commands: [{ command: "pay", description: "Create a Stars invoice" }],
        scope: { type: "chat_member", chatId: -100, userId: 42 },
        languageCode: "en",
      })).result as any).isError,
      undefined,
    );
    assert.deepEqual(calls.at(-1)!.body.scope, { type: "chat_member", chat_id: -100, user_id: 42 });
    assert.equal(((await callTool("get_my_commands", { scope: { type: "default" } })).result as any).isError, undefined);
    assert.equal(((await callTool("delete_my_commands")).result as any).isError, undefined);

    // Forum topic lifecycle
    assert.equal(((await callTool("create_forum_topic", { chatId: -100, name: "Billing" })).result as any).isError, undefined);
    assert.equal(((await callTool("close_forum_topic", { chatId: -100, messageThreadId: 77 })).result as any).isError, undefined);

    // Invalid P1 arguments rejected before hitting Bot API
    const beforeBad = calls.length;
    for (const [tool, args] of [
      ["send_media_group", { chatId: 42, media: [{ type: "photo", media: "AgAD1" }] }],
      ["send_media_group", { chatId: 42, media: [{ type: "audio", media: "CQAD1" }, { type: "photo", media: "AgAD1" }] }],
      ["send_media_group", { chatId: 42, media: [{ type: "photo", media: "https://evil.test/1.jpg" }, { type: "photo", media: "AgAD2" }] }],
      ["send_video", { chatId: 42, video: "attach://vid.mp4" }],
      ["send_chat_action", { chatId: 42, action: "dance" }],
      ["copy_messages", { chatId: 42, fromChatId: -100, messageIds: [] }],
      ["copy_messages", { chatId: 42, fromChatId: -100, messageIds: [10, 10] }],
      ["forward_messages", { chatId: 42, fromChatId: -100, messageIds: [12, 11] }],
      ["set_my_commands", { commands: [{ command: "BAD-CMD", description: "Invalid" }] }],
      ["set_my_commands", { commands: Array.from({ length: 101 }, (_, i) => ({ command: `cmd_${i}`, description: "d" })) }],
      ["get_my_commands", { scope: { type: "chat_member", chatId: -100 } }],
    ] as const) {
      const res = await callTool(tool, args as RecordValue);
      assert.equal((res.result as any).isError, true, `expected error for ${tool}`);
    }
    assert.equal(calls.length, beforeBad);

    // High-risk deferred methods cannot be called via callGenerated either
    const rawApi = new TelegramBotApi(BASE_ENV, async () => assert.fail("must not reach network"));
    for (const deferred of [
      "transferBusinessAccountStars",
      "getManagedBotToken",
      "replaceManagedBotToken",
      "promoteChatMember",
      "banChatMember",
      "deleteMessages",
      "getUserPersonalChatMessages",
      "setPassportDataErrors",
      "sendGift",
      "giftPremiumSubscription",
    ]) {
      await assert.rejects(rawApi.callGenerated(deferred, {}), /not an available Bot API method/);
    }
  } finally {
    server.close();
  }
});
