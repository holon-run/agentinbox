import { basename } from "node:path";
import type { RecordValue, TelegramBotApi } from "./bot_api";
import {
  convertInlineKeyboardMarkup,
  convertReplyMarkup,
  FILE_ID_PATTERN,
  INLINE_KEYBOARD_MARKUP_SCHEMA,
  REPLY_MARKUP_SCHEMA,
} from "./bot_api_shapes";
import { InvalidParams } from "./errors";
import { isChatId, isPositiveId } from "./events";
import { isSafeFileName, MAX_PHOTO_UPLOAD_BYTES, type AttachmentStore } from "./files";

const ATTACHMENT_DIR_HINT =
  "default: a plugin-owned directory under the OS temp directory, override with TELEGRAM_ATTACHMENT_DIR";

export type ToolName =
  | "send_message" | "edit_message" | "delete_message" | "get_chat"
  | "set_message_reaction" | "send_document" | "send_photo" | "download_file";

export interface ToolDescriptor {
  name: ToolName;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: false;
  };
}

const chatId = { anyOf: [{ type: "string", minLength: 1 }, { type: "integer" }] };
const messageId = { type: "integer", minimum: 1 };
const parseMode = { enum: ["MarkdownV2", "HTML"] };
const disableNotification = { type: "boolean" };
const messageThreadId = { type: "integer", minimum: 1 };
const replyToMessageId = { type: "integer", minimum: 1 };

export const TOOLS: ToolDescriptor[] = [
  {
    name: "send_message",
    description: "Send with the installed Telegram bot. Use chatId, replyToMessageId, and (for forum topics) messageThreadId from the inbound event.",
    inputSchema: {
      type: "object",
      required: ["chatId", "text"],
      additionalProperties: false,
      properties: {
        chatId,
        text: { type: "string", minLength: 1 },
        replyToMessageId,
        messageThreadId,
        parseMode,
        disableNotification,
        replyMarkup: REPLY_MARKUP_SCHEMA,
      },
    },
  },
  {
    name: "edit_message",
    description: "Edit a message the installed bot sent. Telegram rejects edits of other users' messages.",
    inputSchema: {
      type: "object",
      required: ["chatId", "messageId", "text"],
      additionalProperties: false,
      properties: {
        chatId,
        messageId,
        text: { type: "string", minLength: 1 },
        parseMode,
        replyMarkup: INLINE_KEYBOARD_MARKUP_SCHEMA,
      },
    },
  },
  {
    name: "delete_message",
    description: "Delete a message the installed bot sent, or another message where the bot is an administrator with delete rights.",
    inputSchema: {
      type: "object",
      required: ["chatId", "messageId"],
      additionalProperties: false,
      properties: { chatId, messageId },
    },
  },
  {
    name: "get_chat",
    description: "Read a chat's type, title, username, description, forum flag, and member count when available.",
    inputSchema: {
      type: "object",
      required: ["chatId"],
      additionalProperties: false,
      properties: { chatId },
    },
  },
  {
    name: "set_message_reaction",
    description: "Set an emoji reaction on a message, or clear it by omitting emoji. Bots may set one reaction per message.",
    inputSchema: {
      type: "object",
      required: ["chatId", "messageId"],
      additionalProperties: false,
      properties: {
        chatId,
        messageId,
        emoji: { type: "string", minLength: 1, maxLength: 64 },
        isBig: { type: "boolean" },
      },
    },
  },
  {
    name: "send_document",
    description: `Upload a local file from the attachment directory (${ATTACHMENT_DIR_HINT}) with the installed bot, optionally as a reply.`,
    inputSchema: {
      type: "object",
      required: ["chatId", "filePath"],
      additionalProperties: false,
      properties: {
        chatId,
        filePath: { type: "string", minLength: 1 },
        caption: { type: "string", minLength: 1, maxLength: 1024 },
        replyToMessageId,
        messageThreadId,
        parseMode,
        disableNotification,
        replyMarkup: REPLY_MARKUP_SCHEMA,
      },
    },
  },
  {
    name: "send_photo",
    description: `Send a photo with the installed Telegram bot. Provide exactly one of photo (an existing Telegram file_id; remote URLs are rejected) or filePath (a local PNG/JPEG file inside the attachment directory; ${ATTACHMENT_DIR_HINT}).`,
    inputSchema: {
      type: "object",
      required: ["chatId"],
      additionalProperties: false,
      properties: {
        chatId,
        photo: {
          type: "string",
          minLength: 1,
          description: "Existing Telegram photo file_id (mutually exclusive with filePath; remote URLs and upload handles are rejected).",
        },
        filePath: {
          type: "string",
          minLength: 1,
          description: `Local photo file path inside the attachment directory (${ATTACHMENT_DIR_HINT}; mutually exclusive with photo).`,
        },
        caption: { type: "string", maxLength: 1024 },
        parseMode: { enum: ["MarkdownV2", "HTML", "Markdown"] },
        messageThreadId,
        showCaptionAboveMedia: { type: "boolean" },
        hasSpoiler: { type: "boolean" },
        disableNotification,
        protectContent: { type: "boolean" },
        replyMarkup: REPLY_MARKUP_SCHEMA,
      },
    },
  },
  {
    name: "download_file",
    description: `Download a Telegram file by file_id into the attachment directory (${ATTACHMENT_DIR_HINT}). The Bot API caps downloads at 20 MiB.`,
    inputSchema: {
      type: "object",
      required: ["fileId"],
      additionalProperties: false,
      properties: {
        fileId: { type: "string", minLength: 1, maxLength: 512 },
        fileName: { type: "string", minLength: 1, maxLength: 121 },
      },
    },
  },
];

export const TOOL_BY_NAME: ReadonlyMap<string, ToolDescriptor> = new Map(TOOLS.map((tool) => [tool.name, tool]));

function onlyKeys(tool: ToolDescriptor, args: RecordValue): void {
  if (Object.keys(args).some((key) => !Object.hasOwn(tool.inputSchema.properties, key))) {
    throw new InvalidParams(`Unsupported ${tool.name} argument.`);
  }
}

function text(value: unknown, tool: string): string {
  if (typeof value !== "string" || !value.trim()) throw new InvalidParams(`${tool} requires text.`);
  return value;
}

function parse(value: unknown): "MarkdownV2" | "HTML" | undefined {
  if (value !== undefined && value !== "MarkdownV2" && value !== "HTML") throw new InvalidParams("Invalid parseMode.");
  return value;
}

export async function callTool(name: ToolName, args: RecordValue, api: TelegramBotApi, files: AttachmentStore): Promise<RecordValue> {
  const tool = TOOL_BY_NAME.get(name)!;
  onlyKeys(tool, args);
  switch (name) {
    case "send_message": {
      const { chatId: chat, replyToMessageId: reply, messageThreadId: thread } = args;
      if (!isChatId(chat)) throw new InvalidParams("send_message requires a valid chatId.");
      if (reply !== undefined && !isPositiveId(reply)) throw new InvalidParams("Invalid replyToMessageId.");
      if (thread !== undefined && !isPositiveId(thread)) throw new InvalidParams("Invalid messageThreadId.");
      const mode = parse(args.parseMode);
      if (args.disableNotification !== undefined && typeof args.disableNotification !== "boolean") {
        throw new InvalidParams("Invalid disableNotification.");
      }
      const replyMarkup = args.replyMarkup === undefined
        ? undefined
        : convertReplyMarkup(args.replyMarkup, "send_message.replyMarkup");
      return api.sendMessage({
        chat_id: chat,
        text: text(args.text, "send_message"),
        ...(reply === undefined ? {} : { reply_parameters: { message_id: reply, allow_sending_without_reply: false } }),
        ...(thread === undefined ? {} : { message_thread_id: thread }),
        ...(mode === undefined ? {} : { parse_mode: mode }),
        ...(args.disableNotification === undefined ? {} : { disable_notification: args.disableNotification }),
        ...(replyMarkup === undefined ? {} : { reply_markup: replyMarkup }),
      });
    }
    case "edit_message": {
      const chat = args.chatId;
      if (!isChatId(chat)) throw new InvalidParams("edit_message requires a valid chatId.");
      if (!isPositiveId(args.messageId)) throw new InvalidParams("edit_message requires a valid messageId.");
      const mode = parse(args.parseMode);
      const replyMarkup = args.replyMarkup === undefined
        ? undefined
        : convertInlineKeyboardMarkup(args.replyMarkup, "edit_message.replyMarkup");
      return api.editMessageText({
        chat_id: chat,
        message_id: args.messageId,
        text: text(args.text, "edit_message"),
        ...(mode === undefined ? {} : { parse_mode: mode }),
        ...(replyMarkup === undefined ? {} : { reply_markup: replyMarkup }),
      });
    }
    case "delete_message": {
      const chat = args.chatId;
      if (!isChatId(chat)) throw new InvalidParams("delete_message requires a valid chatId.");
      if (!isPositiveId(args.messageId)) throw new InvalidParams("delete_message requires a valid messageId.");
      return api.deleteMessage(chat, args.messageId);
    }
    case "get_chat": {
      if (!isChatId(args.chatId)) throw new InvalidParams("get_chat requires a valid chatId.");
      return api.getChat(args.chatId);
    }
    case "set_message_reaction": {
      const chat = args.chatId;
      if (!isChatId(chat)) throw new InvalidParams("set_message_reaction requires a valid chatId.");
      if (!isPositiveId(args.messageId)) throw new InvalidParams("set_message_reaction requires a valid messageId.");
      const emoji = args.emoji;
      if (emoji !== undefined && (typeof emoji !== "string" || !emoji.trim() || emoji.length > 64)) {
        throw new InvalidParams("Invalid emoji.");
      }
      if (args.isBig !== undefined && typeof args.isBig !== "boolean") throw new InvalidParams("Invalid isBig.");
      const result = await api.setMessageReaction({
        chat_id: chat,
        message_id: args.messageId,
        reaction: emoji === undefined ? [] : [{ type: "emoji", emoji }],
        ...(args.isBig === undefined ? {} : { is_big: args.isBig }),
      });
      return { ...result, reactions: emoji === undefined ? [] : [emoji] };
    }
    case "send_document": {
      const chat = args.chatId;
      if (!isChatId(chat)) throw new InvalidParams("send_document requires a valid chatId.");
      if (typeof args.filePath !== "string" || !args.filePath.trim()) throw new InvalidParams("send_document requires filePath.");
      const caption = args.caption;
      if (caption !== undefined && (typeof caption !== "string" || !caption.trim() || caption.length > 1024)) {
        throw new InvalidParams("Invalid caption.");
      }
      if (args.replyToMessageId !== undefined && !isPositiveId(args.replyToMessageId)) throw new InvalidParams("Invalid replyToMessageId.");
      if (args.messageThreadId !== undefined && !isPositiveId(args.messageThreadId)) throw new InvalidParams("Invalid messageThreadId.");
      const mode = parse(args.parseMode);
      if (args.disableNotification !== undefined && typeof args.disableNotification !== "boolean") {
        throw new InvalidParams("Invalid disableNotification.");
      }
      const replyMarkup = args.replyMarkup === undefined
        ? undefined
        : convertReplyMarkup(args.replyMarkup, "send_document.replyMarkup");
      const file = await files.uploadPath(args.filePath);
      return {
        ...await api.sendDocument(file, {
          chat_id: chat,
          ...(caption === undefined ? {} : { caption }),
          ...(args.replyToMessageId === undefined ? {} : {
            reply_parameters: { message_id: args.replyToMessageId, allow_sending_without_reply: false },
          }),
          ...(args.messageThreadId === undefined ? {} : { message_thread_id: args.messageThreadId }),
          ...(mode === undefined ? {} : { parse_mode: mode }),
          ...(args.disableNotification === undefined ? {} : { disable_notification: args.disableNotification }),
          ...(replyMarkup === undefined ? {} : { reply_markup: replyMarkup }),
        }),
        fileName: basename(file),
      };
    }
    case "send_photo": {
      const chat = args.chatId;
      if (!isChatId(chat)) throw new InvalidParams("send_photo requires a valid chatId.");
      const hasPhoto = args.photo !== undefined;
      const hasFilePath = args.filePath !== undefined;
      if (hasPhoto === hasFilePath) {
        throw new InvalidParams("send_photo requires exactly one of photo or filePath.");
      }
      if (hasPhoto && (typeof args.photo !== "string" || !FILE_ID_PATTERN.test(args.photo))) {
        throw new InvalidParams("Invalid send_photo.photo.");
      }
      if (hasFilePath && (typeof args.filePath !== "string" || !args.filePath.trim())) {
        throw new InvalidParams("Invalid send_photo.filePath.");
      }
      const caption = args.caption;
      if (caption !== undefined && (typeof caption !== "string" || caption.length > 1024)) {
        throw new InvalidParams("Invalid caption.");
      }
      const mode = args.parseMode;
      if (mode !== undefined && mode !== "MarkdownV2" && mode !== "HTML" && mode !== "Markdown") {
        throw new InvalidParams("Invalid parseMode.");
      }
      if (args.messageThreadId !== undefined && !isPositiveId(args.messageThreadId)) {
        throw new InvalidParams("Invalid messageThreadId.");
      }
      if (args.showCaptionAboveMedia !== undefined && typeof args.showCaptionAboveMedia !== "boolean") {
        throw new InvalidParams("Invalid showCaptionAboveMedia.");
      }
      if (args.hasSpoiler !== undefined && typeof args.hasSpoiler !== "boolean") {
        throw new InvalidParams("Invalid hasSpoiler.");
      }
      if (args.disableNotification !== undefined && typeof args.disableNotification !== "boolean") {
        throw new InvalidParams("Invalid disableNotification.");
      }
      if (args.protectContent !== undefined && typeof args.protectContent !== "boolean") {
        throw new InvalidParams("Invalid protectContent.");
      }
      const replyMarkup = args.replyMarkup === undefined
        ? undefined
        : convertReplyMarkup(args.replyMarkup, "send_photo.replyMarkup");
      const options: RecordValue = {
        chat_id: chat,
        ...(caption === undefined ? {} : { caption }),
        ...(mode === undefined ? {} : { parse_mode: mode }),
        ...(args.messageThreadId === undefined ? {} : { message_thread_id: args.messageThreadId }),
        ...(args.showCaptionAboveMedia === undefined ? {} : { show_caption_above_media: args.showCaptionAboveMedia }),
        ...(args.hasSpoiler === undefined ? {} : { has_spoiler: args.hasSpoiler }),
        ...(args.disableNotification === undefined ? {} : { disable_notification: args.disableNotification }),
        ...(args.protectContent === undefined ? {} : { protect_content: args.protectContent }),
        ...(replyMarkup === undefined ? {} : { reply_markup: replyMarkup }),
      };
      if (hasPhoto) {
        return api.sendPhoto({ ...options, photo: args.photo });
      }
      const file = await files.uploadPath(args.filePath as string, MAX_PHOTO_UPLOAD_BYTES);
      return {
        ...await api.sendPhotoFile(file, options),
        fileName: basename(file),
      };
    }
    case "download_file": {
      if (typeof args.fileId !== "string" || !args.fileId.trim() || args.fileId.length > 512) {
        throw new InvalidParams("download_file requires fileId.");
      }
      if (args.fileName !== undefined && (typeof args.fileName !== "string" || !isSafeFileName(args.fileName))) {
        throw new InvalidParams("Invalid fileName.");
      }
      await files.checkDownloadDirectory();
      const remote = await api.getFile(args.fileId);
      const bytes = await api.downloadFile(String(remote.filePath));
      const path = await files.save(args.fileName, String(remote.filePath), bytes);
      return {
        path,
        size: bytes.byteLength,
        fileId: args.fileId,
        ...(typeof remote.fileUniqueId === "string" ? { fileUniqueId: remote.fileUniqueId } : {}),
      };
    }
  }
}
