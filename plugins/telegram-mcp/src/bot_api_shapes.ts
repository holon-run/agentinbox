import { record, type RecordValue } from "./bot_api";
import { InvalidParams } from "./errors";
import { isChatId, isPositiveId } from "./events";
import {
  preparePaymentRequest,
  TELEGRAM_STARS_SUBSCRIPTION_PERIOD_SECS,
} from "./payments";

/** Telegram issues file_id values as opaque base64url text; upload handles, URLs, and padding never match. */
export const FILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;

const BOT_COMMAND_PATTERN = /^[a-z0-9_]{1,32}$/;
const START_PARAMETER_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const CHAT_ACTIONS = new Set([
  "typing",
  "upload_photo",
  "record_video",
  "upload_video",
  "record_voice",
  "upload_voice",
  "upload_document",
  "choose_sticker",
  "find_location",
  "record_video_note",
  "upload_video_note",
]);
const PARSE_MODES = new Set(["MarkdownV2", "HTML", "Markdown"]);

function assertNoUnknownKeys(input: RecordValue, allowed: ReadonlySet<string>, path: string): void {
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new InvalidParams(`Unsupported ${path} argument.`);
  }
}

function assertNonEmptyString(value: unknown, path: string, maxLength?: number): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InvalidParams(`Invalid ${path}.`);
  }
  if (maxLength !== undefined && value.length > maxLength) {
    throw new InvalidParams(`${path} must be at most ${maxLength} characters.`);
  }
  return value;
}

function assertUtf8Bytes(value: unknown, path: string, minBytes: number, maxBytes: number): string {
  if (typeof value !== "string") throw new InvalidParams(`Invalid ${path}.`);
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes < minBytes || bytes > maxBytes) {
    throw new InvalidParams(`${path} must be between ${minBytes} and ${maxBytes} UTF-8 bytes.`);
  }
  return value;
}

function assertFileId(value: unknown, path: string): string {
  if (typeof value !== "string" || !FILE_ID_PATTERN.test(value)) {
    throw new InvalidParams(`Invalid ${path}.`);
  }
  return value;
}

function assertHttpUrl(value: unknown, path: string, httpsOnly = false): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InvalidParams(`Invalid ${path}.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new InvalidParams(`Invalid ${path}.`);
  }
  const allowedProtocols = httpsOnly ? ["https:"] : ["http:", "https:"];
  if (!allowedProtocols.includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new InvalidParams(`Invalid ${path}.`);
  }
  return value;
}

function assertWebAppInfo(value: unknown, path: string): RecordValue {
  const input = record(value);
  if (!input) throw new InvalidParams(`Invalid ${path}.`);
  assertNoUnknownKeys(input, new Set(["url"]), path);
  return { url: assertHttpUrl(input.url, `${path}.url`, true) };
}

const INLINE_BUTTON_KEYS = new Set([
  "text",
  "url",
  "callbackData",
  "webApp",
  "switchInlineQuery",
  "switchInlineQueryCurrentChat",
  "copyText",
  "pay",
  "style",
  "iconCustomEmojiId",
]);

function convertInlineKeyboardButton(value: unknown, path: string): RecordValue {
  const input = record(value);
  if (!input) throw new InvalidParams(`Invalid ${path}.`);
  assertNoUnknownKeys(input, INLINE_BUTTON_KEYS, path);
  const out: RecordValue = { text: assertNonEmptyString(input.text, `${path}.text`) };
  const actionCount = [
    input.url !== undefined,
    input.callbackData !== undefined,
    input.webApp !== undefined,
    input.switchInlineQuery !== undefined,
    input.switchInlineQueryCurrentChat !== undefined,
    input.copyText !== undefined,
    input.pay !== undefined,
  ].filter(Boolean).length;
  if (actionCount !== 1) {
    throw new InvalidParams(
      `${path} must specify exactly one action (url, callbackData, webApp, switchInlineQuery, switchInlineQueryCurrentChat, copyText, or pay).`,
    );
  }
  if (input.url !== undefined) out.url = assertHttpUrl(input.url, `${path}.url`);
  if (input.callbackData !== undefined) {
    out.callback_data = assertUtf8Bytes(input.callbackData, `${path}.callbackData`, 1, 64);
  }
  if (input.webApp !== undefined) out.web_app = assertWebAppInfo(input.webApp, `${path}.webApp`);
  if (input.switchInlineQuery !== undefined) {
    if (typeof input.switchInlineQuery !== "string") throw new InvalidParams(`Invalid ${path}.switchInlineQuery.`);
    out.switch_inline_query = input.switchInlineQuery;
  }
  if (input.switchInlineQueryCurrentChat !== undefined) {
    if (typeof input.switchInlineQueryCurrentChat !== "string") {
      throw new InvalidParams(`Invalid ${path}.switchInlineQueryCurrentChat.`);
    }
    out.switch_inline_query_current_chat = input.switchInlineQueryCurrentChat;
  }
  if (input.copyText !== undefined) {
    const copy = record(input.copyText);
    if (!copy) throw new InvalidParams(`Invalid ${path}.copyText.`);
    assertNoUnknownKeys(copy, new Set(["text"]), `${path}.copyText`);
    out.copy_text = { text: assertNonEmptyString(copy.text, `${path}.copyText.text`, 256) };
  }
  if (input.pay !== undefined) {
    if (input.pay !== true) throw new InvalidParams(`${path}.pay must be true.`);
    out.pay = true;
  }
  if (input.style !== undefined) {
    out.style = assertNonEmptyString(input.style, `${path}.style`, 64);
  }
  if (input.iconCustomEmojiId !== undefined) {
    out.icon_custom_emoji_id = assertNonEmptyString(input.iconCustomEmojiId, `${path}.iconCustomEmojiId`, 128);
  }
  return out;
}

export function convertInlineKeyboardMarkup(value: unknown, path: string): RecordValue {
  const input = record(value);
  if (!input) throw new InvalidParams(`Invalid ${path}.`);
  assertNoUnknownKeys(input, new Set(["inlineKeyboard"]), path);
  if (!Array.isArray(input.inlineKeyboard)) {
    throw new InvalidParams(`Invalid ${path}.inlineKeyboard.`);
  }
  const rows = input.inlineKeyboard.map((row, rowIndex) => {
    if (!Array.isArray(row) || row.length === 0) {
      throw new InvalidParams(`Invalid ${path}.inlineKeyboard[${rowIndex}].`);
    }
    return row.map((button, colIndex) =>
      convertInlineKeyboardButton(button, `${path}.inlineKeyboard[${rowIndex}][${colIndex}]`),
    );
  });
  return { inline_keyboard: rows };
}

const KEYBOARD_BUTTON_KEYS = new Set(["text", "requestContact", "requestLocation", "webApp"]);

function convertKeyboardButton(value: unknown, path: string): RecordValue {
  const input = record(value);
  if (!input) throw new InvalidParams(`Invalid ${path}.`);
  assertNoUnknownKeys(input, KEYBOARD_BUTTON_KEYS, path);
  const out: RecordValue = { text: assertNonEmptyString(input.text, `${path}.text`) };
  if (input.requestContact !== undefined) {
    if (typeof input.requestContact !== "boolean") throw new InvalidParams(`Invalid ${path}.requestContact.`);
    out.request_contact = input.requestContact;
  }
  if (input.requestLocation !== undefined) {
    if (typeof input.requestLocation !== "boolean") throw new InvalidParams(`Invalid ${path}.requestLocation.`);
    out.request_location = input.requestLocation;
  }
  if (input.webApp !== undefined) out.web_app = assertWebAppInfo(input.webApp, `${path}.webApp`);
  return out;
}

export function convertReplyMarkup(value: unknown, path: string): RecordValue {
  const input = record(value);
  if (!input) throw new InvalidParams(`Invalid ${path}.`);
  const modes = [
    input.inlineKeyboard !== undefined,
    input.keyboard !== undefined,
    input.removeKeyboard !== undefined,
    input.forceReply !== undefined,
  ].filter(Boolean).length;
  if (modes !== 1) {
    throw new InvalidParams(
      `${path} must specify exactly one of inlineKeyboard, keyboard, removeKeyboard, or forceReply.`,
    );
  }
  if (input.inlineKeyboard !== undefined) {
    return convertInlineKeyboardMarkup(input, path);
  }
  if (input.keyboard !== undefined) {
    assertNoUnknownKeys(
      input,
      new Set(["keyboard", "isPersistent", "resizeKeyboard", "oneTimeKeyboard", "inputFieldPlaceholder", "selective"]),
      path,
    );
    if (!Array.isArray(input.keyboard) || input.keyboard.length === 0) {
      throw new InvalidParams(`Invalid ${path}.keyboard.`);
    }
    const out: RecordValue = {
      keyboard: input.keyboard.map((row, rowIndex) => {
        if (!Array.isArray(row) || row.length === 0) {
          throw new InvalidParams(`Invalid ${path}.keyboard[${rowIndex}].`);
        }
        return row.map((button, colIndex) =>
          convertKeyboardButton(button, `${path}.keyboard[${rowIndex}][${colIndex}]`),
        );
      }),
    };
    if (input.isPersistent !== undefined) {
      if (typeof input.isPersistent !== "boolean") throw new InvalidParams(`Invalid ${path}.isPersistent.`);
      out.is_persistent = input.isPersistent;
    }
    if (input.resizeKeyboard !== undefined) {
      if (typeof input.resizeKeyboard !== "boolean") throw new InvalidParams(`Invalid ${path}.resizeKeyboard.`);
      out.resize_keyboard = input.resizeKeyboard;
    }
    if (input.oneTimeKeyboard !== undefined) {
      if (typeof input.oneTimeKeyboard !== "boolean") throw new InvalidParams(`Invalid ${path}.oneTimeKeyboard.`);
      out.one_time_keyboard = input.oneTimeKeyboard;
    }
    if (input.inputFieldPlaceholder !== undefined) {
      out.input_field_placeholder = assertNonEmptyString(input.inputFieldPlaceholder, `${path}.inputFieldPlaceholder`, 64);
    }
    if (input.selective !== undefined) {
      if (typeof input.selective !== "boolean") throw new InvalidParams(`Invalid ${path}.selective.`);
      out.selective = input.selective;
    }
    return out;
  }
  if (input.removeKeyboard !== undefined) {
    assertNoUnknownKeys(input, new Set(["removeKeyboard", "selective"]), path);
    if (input.removeKeyboard !== true) throw new InvalidParams(`${path}.removeKeyboard must be true.`);
    const out: RecordValue = { remove_keyboard: true };
    if (input.selective !== undefined) {
      if (typeof input.selective !== "boolean") throw new InvalidParams(`Invalid ${path}.selective.`);
      out.selective = input.selective;
    }
    return out;
  }
  assertNoUnknownKeys(input, new Set(["forceReply", "inputFieldPlaceholder", "selective"]), path);
  if (input.forceReply !== true) throw new InvalidParams(`${path}.forceReply must be true.`);
  const out: RecordValue = { force_reply: true };
  if (input.inputFieldPlaceholder !== undefined) {
    out.input_field_placeholder = assertNonEmptyString(input.inputFieldPlaceholder, `${path}.inputFieldPlaceholder`, 64);
  }
  if (input.selective !== undefined) {
    if (typeof input.selective !== "boolean") throw new InvalidParams(`Invalid ${path}.selective.`);
    out.selective = input.selective;
  }
  return out;
}

export function convertInputPaidMediaList(value: unknown, path: string): RecordValue[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 10) {
    throw new InvalidParams(`${path} must contain 1 to 10 paid media items.`);
  }
  return value.map((entry, index) => {
    const itemPath = `${path}[${index}]`;
    const input = record(entry);
    if (!input) throw new InvalidParams(`Invalid ${itemPath}.`);
    const type = input.type;
    if (type === "photo") {
      assertNoUnknownKeys(input, new Set(["type", "media"]), itemPath);
      return { type: "photo", media: assertFileId(input.media, `${itemPath}.media`) };
    }
    if (type === "video") {
      assertNoUnknownKeys(
        input,
        new Set(["type", "media", "thumbnail", "cover", "startTimestamp", "width", "height", "duration", "supportsStreaming"]),
        itemPath,
      );
      const out: RecordValue = { type: "video", media: assertFileId(input.media, `${itemPath}.media`) };
      if (input.thumbnail !== undefined) out.thumbnail = assertFileId(input.thumbnail, `${itemPath}.thumbnail`);
      if (input.cover !== undefined) out.cover = assertFileId(input.cover, `${itemPath}.cover`);
      if (input.startTimestamp !== undefined) {
        if (!Number.isSafeInteger(input.startTimestamp) || (input.startTimestamp as number) < 0) {
          throw new InvalidParams(`Invalid ${itemPath}.startTimestamp.`);
        }
        out.start_timestamp = input.startTimestamp;
      }
      if (input.width !== undefined) {
        if (!isPositiveId(input.width)) throw new InvalidParams(`Invalid ${itemPath}.width.`);
        out.width = input.width;
      }
      if (input.height !== undefined) {
        if (!isPositiveId(input.height)) throw new InvalidParams(`Invalid ${itemPath}.height.`);
        out.height = input.height;
      }
      if (input.duration !== undefined) {
        if (!isPositiveId(input.duration)) throw new InvalidParams(`Invalid ${itemPath}.duration.`);
        out.duration = input.duration;
      }
      if (input.supportsStreaming !== undefined) {
        if (typeof input.supportsStreaming !== "boolean") throw new InvalidParams(`Invalid ${itemPath}.supportsStreaming.`);
        out.supports_streaming = input.supportsStreaming;
      }
      return out;
    }
    throw new InvalidParams(`${itemPath}.type must be "photo" or "video".`);
  });
}

export function convertInputMediaGroupList(value: unknown, path: string): RecordValue[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > 10) {
    throw new InvalidParams(`${path} must contain 2 to 10 media items.`);
  }
  const seenKinds = new Set<string>();
  const converted = value.map((entry, index) => {
    const itemPath = `${path}[${index}]`;
    const input = record(entry);
    if (!input) throw new InvalidParams(`Invalid ${itemPath}.`);
    const type = input.type;
    if (type !== "photo" && type !== "video" && type !== "audio" && type !== "document") {
      throw new InvalidParams(`${itemPath}.type must be "photo", "video", "audio", or "document".`);
    }
    seenKinds.add(type);
    const allowed = new Set<string>(["type", "media", "caption", "parseMode"]);
    if (type === "photo" || type === "video") {
      allowed.add("showCaptionAboveMedia");
      allowed.add("hasSpoiler");
    }
    if (type === "video") {
      allowed.add("thumbnail");
      allowed.add("cover");
      allowed.add("startTimestamp");
      allowed.add("width");
      allowed.add("height");
      allowed.add("duration");
      allowed.add("supportsStreaming");
    }
    if (type === "audio") {
      allowed.add("thumbnail");
      allowed.add("duration");
      allowed.add("performer");
      allowed.add("title");
    }
    if (type === "document") {
      allowed.add("thumbnail");
      allowed.add("disableContentTypeDetection");
    }
    assertNoUnknownKeys(input, allowed, itemPath);

    const out: RecordValue = { type, media: assertFileId(input.media, `${itemPath}.media`) };
    if (input.caption !== undefined) {
      if (typeof input.caption !== "string" || input.caption.length > 1024) {
        throw new InvalidParams(`Invalid ${itemPath}.caption.`);
      }
      out.caption = input.caption;
    }
    if (input.parseMode !== undefined) {
      if (typeof input.parseMode !== "string" || !PARSE_MODES.has(input.parseMode)) {
        throw new InvalidParams(`Invalid ${itemPath}.parseMode.`);
      }
      out.parse_mode = input.parseMode;
    }
    if (input.showCaptionAboveMedia !== undefined) {
      if (typeof input.showCaptionAboveMedia !== "boolean") {
        throw new InvalidParams(`Invalid ${itemPath}.showCaptionAboveMedia.`);
      }
      out.show_caption_above_media = input.showCaptionAboveMedia;
    }
    if (input.hasSpoiler !== undefined) {
      if (typeof input.hasSpoiler !== "boolean") throw new InvalidParams(`Invalid ${itemPath}.hasSpoiler.`);
      out.has_spoiler = input.hasSpoiler;
    }
    if (input.thumbnail !== undefined) out.thumbnail = assertFileId(input.thumbnail, `${itemPath}.thumbnail`);
    if (input.cover !== undefined) out.cover = assertFileId(input.cover, `${itemPath}.cover`);
    if (input.startTimestamp !== undefined) {
      if (!Number.isSafeInteger(input.startTimestamp) || (input.startTimestamp as number) < 0) {
        throw new InvalidParams(`Invalid ${itemPath}.startTimestamp.`);
      }
      out.start_timestamp = input.startTimestamp;
    }
    if (input.width !== undefined) {
      if (!isPositiveId(input.width)) throw new InvalidParams(`Invalid ${itemPath}.width.`);
      out.width = input.width;
    }
    if (input.height !== undefined) {
      if (!isPositiveId(input.height)) throw new InvalidParams(`Invalid ${itemPath}.height.`);
      out.height = input.height;
    }
    if (input.duration !== undefined) {
      if (!isPositiveId(input.duration)) throw new InvalidParams(`Invalid ${itemPath}.duration.`);
      out.duration = input.duration;
    }
    if (input.supportsStreaming !== undefined) {
      if (typeof input.supportsStreaming !== "boolean") throw new InvalidParams(`Invalid ${itemPath}.supportsStreaming.`);
      out.supports_streaming = input.supportsStreaming;
    }
    if (input.performer !== undefined) out.performer = assertNonEmptyString(input.performer, `${itemPath}.performer`);
    if (input.title !== undefined) out.title = assertNonEmptyString(input.title, `${itemPath}.title`);
    if (input.disableContentTypeDetection !== undefined) {
      if (typeof input.disableContentTypeDetection !== "boolean") {
        throw new InvalidParams(`Invalid ${itemPath}.disableContentTypeDetection.`);
      }
      out.disable_content_type_detection = input.disableContentTypeDetection;
    }
    return out;
  });

  if (seenKinds.has("audio") && seenKinds.size > 1) {
    throw new InvalidParams(`${path} cannot mix audio with other media types.`);
  }
  if (seenKinds.has("document") && seenKinds.size > 1) {
    throw new InvalidParams(`${path} cannot mix documents with other media types.`);
  }
  return converted;
}

function convertInputTextMessageContent(value: unknown, path: string): RecordValue {
  const input = record(value);
  if (!input) throw new InvalidParams(`Invalid ${path}.`);
  assertNoUnknownKeys(input, new Set(["messageText", "parseMode"]), path);
  const out: RecordValue = {
    message_text: assertNonEmptyString(input.messageText, `${path}.messageText`, 4096),
  };
  if (input.parseMode !== undefined) {
    if (typeof input.parseMode !== "string" || !PARSE_MODES.has(input.parseMode)) {
      throw new InvalidParams(`Invalid ${path}.parseMode.`);
    }
    out.parse_mode = input.parseMode;
  }
  return out;
}

export function convertInlineQueryResult(value: unknown, path: string): RecordValue {
  const input = record(value);
  if (!input) throw new InvalidParams(`Invalid ${path}.`);
  const type = input.type;
  const id = assertUtf8Bytes(input.id, `${path}.id`, 1, 64);

  if (type === "article") {
    assertNoUnknownKeys(
      input,
      new Set([
        "type", "id", "title", "inputMessageContent", "replyMarkup", "url",
        "description", "thumbnailUrl", "thumbnailWidth", "thumbnailHeight",
      ]),
      path,
    );
    const out: RecordValue = {
      type: "article",
      id,
      title: assertNonEmptyString(input.title, `${path}.title`),
      input_message_content: convertInputTextMessageContent(input.inputMessageContent, `${path}.inputMessageContent`),
    };
    if (input.replyMarkup !== undefined) {
      out.reply_markup = convertInlineKeyboardMarkup(input.replyMarkup, `${path}.replyMarkup`);
    }
    if (input.url !== undefined) out.url = assertHttpUrl(input.url, `${path}.url`);
    if (input.description !== undefined) out.description = assertNonEmptyString(input.description, `${path}.description`);
    if (input.thumbnailUrl !== undefined) out.thumbnail_url = assertHttpUrl(input.thumbnailUrl, `${path}.thumbnailUrl`);
    if (input.thumbnailWidth !== undefined) {
      if (!isPositiveId(input.thumbnailWidth)) throw new InvalidParams(`Invalid ${path}.thumbnailWidth.`);
      out.thumbnail_width = input.thumbnailWidth;
    }
    if (input.thumbnailHeight !== undefined) {
      if (!isPositiveId(input.thumbnailHeight)) throw new InvalidParams(`Invalid ${path}.thumbnailHeight.`);
      out.thumbnail_height = input.thumbnailHeight;
    }
    return out;
  }

  const cachedKinds: Record<string, { arg: string; api: string; titleRequired: boolean }> = {
    photo: { arg: "photoFileId", api: "photo_file_id", titleRequired: false },
    video: { arg: "videoFileId", api: "video_file_id", titleRequired: true },
    audio: { arg: "audioFileId", api: "audio_file_id", titleRequired: false },
    voice: { arg: "voiceFileId", api: "voice_file_id", titleRequired: true },
    document: { arg: "documentFileId", api: "document_file_id", titleRequired: true },
  };
  const spec = typeof type === "string" ? cachedKinds[type] : undefined;
  if (!spec) {
    throw new InvalidParams(`${path}.type must be "article", "photo", "video", "audio", "voice", or "document".`);
  }
  const allowed = new Set<string>([
    "type", "id", spec.arg, "title", "description", "caption", "parseMode",
    "showCaptionAboveMedia", "replyMarkup", "inputMessageContent",
  ]);
  assertNoUnknownKeys(input, allowed, path);

  const out: RecordValue = {
    type,
    id,
    [spec.api]: assertFileId(input[spec.arg], `${path}.${spec.arg}`),
  };
  if (spec.titleRequired || input.title !== undefined) {
    out.title = assertNonEmptyString(input.title, `${path}.title`);
  }
  if (input.description !== undefined) out.description = assertNonEmptyString(input.description, `${path}.description`);
  if (input.caption !== undefined) {
    if (typeof input.caption !== "string" || input.caption.length > 1024) {
      throw new InvalidParams(`Invalid ${path}.caption.`);
    }
    out.caption = input.caption;
  }
  if (input.parseMode !== undefined) {
    if (typeof input.parseMode !== "string" || !PARSE_MODES.has(input.parseMode)) {
      throw new InvalidParams(`Invalid ${path}.parseMode.`);
    }
    out.parse_mode = input.parseMode;
  }
  if (input.showCaptionAboveMedia !== undefined) {
    if (typeof input.showCaptionAboveMedia !== "boolean") {
      throw new InvalidParams(`Invalid ${path}.showCaptionAboveMedia.`);
    }
    out.show_caption_above_media = input.showCaptionAboveMedia;
  }
  if (input.replyMarkup !== undefined) {
    out.reply_markup = convertInlineKeyboardMarkup(input.replyMarkup, `${path}.replyMarkup`);
  }
  if (input.inputMessageContent !== undefined) {
    out.input_message_content = convertInputTextMessageContent(input.inputMessageContent, `${path}.inputMessageContent`);
  }
  return out;
}

export function convertInlineQueryResultsButton(value: unknown, path: string): RecordValue {
  const input = record(value);
  if (!input) throw new InvalidParams(`Invalid ${path}.`);
  assertNoUnknownKeys(input, new Set(["text", "webApp", "startParameter"]), path);
  const out: RecordValue = { text: assertNonEmptyString(input.text, `${path}.text`) };
  const hasWebApp = input.webApp !== undefined;
  const hasStart = input.startParameter !== undefined;
  if (hasWebApp === hasStart) {
    throw new InvalidParams(`${path} must specify exactly one of webApp or startParameter.`);
  }
  if (hasWebApp) out.web_app = assertWebAppInfo(input.webApp, `${path}.webApp`);
  if (hasStart) {
    if (typeof input.startParameter !== "string" || !START_PARAMETER_PATTERN.test(input.startParameter)) {
      throw new InvalidParams(`Invalid ${path}.startParameter.`);
    }
    out.start_parameter = input.startParameter;
  }
  return out;
}

export function convertBotCommandScope(value: unknown, path: string): RecordValue {
  const input = record(value);
  if (!input) throw new InvalidParams(`Invalid ${path}.`);
  const type = input.type;
  if (
    type === "default" ||
    type === "all_private_chats" ||
    type === "all_group_chats" ||
    type === "all_chat_administrators"
  ) {
    assertNoUnknownKeys(input, new Set(["type"]), path);
    return { type };
  }
  if (type === "chat" || type === "chat_administrators") {
    assertNoUnknownKeys(input, new Set(["type", "chatId"]), path);
    if (!isChatId(input.chatId)) throw new InvalidParams(`Invalid ${path}.chatId.`);
    return { type, chat_id: input.chatId };
  }
  if (type === "chat_member") {
    assertNoUnknownKeys(input, new Set(["type", "chatId", "userId"]), path);
    if (!isChatId(input.chatId)) throw new InvalidParams(`Invalid ${path}.chatId.`);
    if (!isPositiveId(input.userId)) throw new InvalidParams(`Invalid ${path}.userId.`);
    return { type, chat_id: input.chatId, user_id: input.userId };
  }
  throw new InvalidParams(`Invalid ${path}.type.`);
}

function assertMessageOrInlineTarget(toolName: string, body: RecordValue): void {
  const hasInline = body.inline_message_id !== undefined;
  const hasChat = body.chat_id !== undefined;
  const hasMessage = body.message_id !== undefined;
  if (hasInline) {
    if (hasChat || hasMessage) {
      throw new InvalidParams(`${toolName} cannot combine inlineMessageId with chatId or messageId.`);
    }
    assertNonEmptyString(body.inline_message_id, `${toolName}.inlineMessageId`);
    return;
  }
  if (!hasChat || !hasMessage) {
    throw new InvalidParams(`${toolName} requires either inlineMessageId or both chatId and messageId.`);
  }
  if (!isPositiveId(body.message_id)) {
    throw new InvalidParams(`${toolName}.messageId must be a positive integer.`);
  }
}

function assertMessageIdsArray(toolName: string, value: unknown): void {
  if (!Array.isArray(value) || value.length === 0 || value.length > 100 || !value.every(isPositiveId)) {
    throw new InvalidParams(`${toolName}.messageIds must contain 1 to 100 positive integers.`);
  }
  for (let i = 1; i < value.length; i += 1) {
    if ((value[i] as number) <= (value[i - 1] as number)) {
      throw new InvalidParams(`${toolName}.messageIds must be in strictly increasing order.`);
    }
  }
}

/**
 * Validates method-specific Bot API 10.5 invariants across P0 payments and P1 operational/interactive tools
 * before any HTTP request is issued.
 */
export function prepareBotApiRequest(
  method: string,
  body: RecordValue,
  resolveProviderToken: (ref?: string) => string,
): RecordValue {
  switch (method) {
    case "sendInvoice":
    case "createInvoiceLink":
    case "answerShippingQuery":
    case "answerPreCheckoutQuery":
    case "getMyStarBalance":
    case "getStarTransactions":
    case "refundStarPayment":
    case "editUserStarSubscription":
      return preparePaymentRequest(method, body, resolveProviderToken);
    case "sendPaidMedia": {
      if (!Number.isSafeInteger(body.star_count) || (body.star_count as number) < 1 || (body.star_count as number) > 25_000) {
        throw new InvalidParams("send_paid_media.starCount must be an integer between 1 and 25000.");
      }
      if (body.payload !== undefined) {
        assertUtf8Bytes(body.payload, "send_paid_media.payload", 0, 128);
      }
      if (body.message_thread_id !== undefined && !isPositiveId(body.message_thread_id)) {
        throw new InvalidParams("Invalid send_paid_media.messageThreadId.");
      }
      return body;
    }
    case "createChatSubscriptionInviteLink": {
      if (body.subscription_period !== TELEGRAM_STARS_SUBSCRIPTION_PERIOD_SECS) {
        throw new InvalidParams(
          `create_chat_subscription_invite_link.subscriptionPeriod must be ${TELEGRAM_STARS_SUBSCRIPTION_PERIOD_SECS} seconds (30 days).`,
        );
      }
      if (
        !Number.isSafeInteger(body.subscription_price) ||
        (body.subscription_price as number) < 1 ||
        (body.subscription_price as number) > 10_000
      ) {
        throw new InvalidParams("create_chat_subscription_invite_link.subscriptionPrice must be between 1 and 10000.");
      }
      if (body.name !== undefined && (typeof body.name !== "string" || body.name.length > 32)) {
        throw new InvalidParams("create_chat_subscription_invite_link.name must be at most 32 characters.");
      }
      return body;
    }
    case "editChatSubscriptionInviteLink": {
      assertNonEmptyString(body.invite_link, "edit_chat_subscription_invite_link.inviteLink");
      if (body.name !== undefined && (typeof body.name !== "string" || body.name.length > 32)) {
        throw new InvalidParams("edit_chat_subscription_invite_link.name must be at most 32 characters.");
      }
      return body;
    }
    case "answerCallbackQuery": {
      assertNonEmptyString(body.callback_query_id, "answer_callback_query.callbackQueryId");
      if (body.text !== undefined && (typeof body.text !== "string" || body.text.length > 200)) {
        throw new InvalidParams("answer_callback_query.text must be at most 200 characters.");
      }
      if (body.url !== undefined) assertHttpUrl(body.url, "answer_callback_query.url");
      if (body.cache_time !== undefined && (!Number.isSafeInteger(body.cache_time) || (body.cache_time as number) < 0)) {
        throw new InvalidParams("answer_callback_query.cacheTime must be a non-negative integer.");
      }
      return body;
    }
    case "editMessageReplyMarkup":
      assertMessageOrInlineTarget("edit_message_reply_markup", body);
      return body;
    case "editMessageCaption":
      assertMessageOrInlineTarget("edit_message_caption", body);
      return body;
    case "answerInlineQuery": {
      assertNonEmptyString(body.inline_query_id, "answer_inline_query.inlineQueryId");
      if (!Array.isArray(body.results) || body.results.length > 50) {
        throw new InvalidParams("answer_inline_query.results must contain at most 50 items.");
      }
      if (body.next_offset !== undefined) {
        assertUtf8Bytes(body.next_offset, "answer_inline_query.nextOffset", 0, 64);
      }
      if (body.cache_time !== undefined && (!Number.isSafeInteger(body.cache_time) || (body.cache_time as number) < 0)) {
        throw new InvalidParams("answer_inline_query.cacheTime must be a non-negative integer.");
      }
      return body;
    }
    case "answerWebAppQuery":
      assertNonEmptyString(body.web_app_query_id, "answer_web_app_query.webAppQueryId");
      return body;
    case "sendChatAction":
      if (typeof body.action !== "string" || !CHAT_ACTIONS.has(body.action)) {
        throw new InvalidParams("Invalid send_chat_action.action.");
      }
      return body;
    case "copyMessage":
    case "forwardMessage":
      if (!isPositiveId(body.message_id)) {
        throw new InvalidParams(`Invalid ${method === "copyMessage" ? "copy_message" : "forward_message"}.messageId.`);
      }
      return body;
    case "copyMessages":
      assertMessageIdsArray("copy_messages", body.message_ids);
      return body;
    case "forwardMessages":
      assertMessageIdsArray("forward_messages", body.message_ids);
      return body;
    case "getChatMember":
    case "getUserChatBoosts":
    case "getUserProfilePhotos":
      if (!isPositiveId(body.user_id)) {
        throw new InvalidParams(`Invalid userId for ${method}.`);
      }
      return body;
    case "setMyCommands": {
      if (!Array.isArray(body.commands) || body.commands.length > 100) {
        throw new InvalidParams("set_my_commands.commands must contain at most 100 commands.");
      }
      for (let i = 0; i < body.commands.length; i += 1) {
        const entry = record(body.commands[i]);
        if (!entry || typeof entry.command !== "string" || !BOT_COMMAND_PATTERN.test(entry.command)) {
          throw new InvalidParams(`Invalid set_my_commands.commands[${i}].command.`);
        }
        assertNonEmptyString(entry.description, `set_my_commands.commands[${i}].description`, 256);
      }
      return body;
    }
    case "stopPoll":
    case "pinChatMessage":
    case "unpinChatMessage":
      if (body.message_id !== undefined && !isPositiveId(body.message_id)) {
        throw new InvalidParams(`Invalid messageId for ${method}.`);
      }
      return body;
    case "createForumTopic":
      assertNonEmptyString(body.name, "create_forum_topic.name", 128);
      return body;
    case "editForumTopic":
    case "closeForumTopic":
    case "reopenForumTopic":
    case "deleteForumTopic":
      if (!isPositiveId(body.message_thread_id)) {
        throw new InvalidParams(`Invalid messageThreadId for ${method}.`);
      }
      if (body.name !== undefined) {
        assertNonEmptyString(body.name, "edit_forum_topic.name", 128);
      }
      return body;
    case "editGeneralForumTopic":
      assertNonEmptyString(body.name, "edit_general_forum_topic.name", 128);
      return body;
    default:
      return body;
  }
}

export const INLINE_KEYBOARD_MARKUP_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["inlineKeyboard"],
  properties: {
    inlineKeyboard: {
      type: "array",
      items: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["text"],
          properties: {
            text: { type: "string", minLength: 1 },
            url: { type: "string", minLength: 1 },
            callbackData: { type: "string", minLength: 1, maxLength: 64 },
            webApp: {
              type: "object",
              additionalProperties: false,
              required: ["url"],
              properties: { url: { type: "string", minLength: 1 } },
            },
            switchInlineQuery: { type: "string" },
            switchInlineQueryCurrentChat: { type: "string" },
            copyText: {
              type: "object",
              additionalProperties: false,
              required: ["text"],
              properties: { text: { type: "string", minLength: 1, maxLength: 256 } },
            },
            pay: { const: true },
            style: { type: "string", minLength: 1 },
            iconCustomEmojiId: { type: "string", minLength: 1 },
          },
        },
      },
    },
  },
};

export const REPLY_MARKUP_SCHEMA = {
  anyOf: [
    INLINE_KEYBOARD_MARKUP_SCHEMA,
    {
      type: "object",
      additionalProperties: false,
      required: ["keyboard"],
      properties: {
        keyboard: {
          type: "array",
          minItems: 1,
          items: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["text"],
              properties: {
                text: { type: "string", minLength: 1 },
                requestContact: { type: "boolean" },
                requestLocation: { type: "boolean" },
                webApp: {
                  type: "object",
                  additionalProperties: false,
                  required: ["url"],
                  properties: { url: { type: "string", minLength: 1 } },
                },
              },
            },
          },
        },
        isPersistent: { type: "boolean" },
        resizeKeyboard: { type: "boolean" },
        oneTimeKeyboard: { type: "boolean" },
        inputFieldPlaceholder: { type: "string", minLength: 1, maxLength: 64 },
        selective: { type: "boolean" },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["removeKeyboard"],
      properties: {
        removeKeyboard: { const: true },
        selective: { type: "boolean" },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["forceReply"],
      properties: {
        forceReply: { const: true },
        inputFieldPlaceholder: { type: "string", minLength: 1, maxLength: 64 },
        selective: { type: "boolean" },
      },
    },
  ],
};
