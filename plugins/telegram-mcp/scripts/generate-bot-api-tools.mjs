#!/usr/bin/env node
// Generates the reviewed Bot API tool catalog from the pinned document snapshot.
// Offline and deterministic: the same snapshot and review record always produce
// byte-identical output, and nothing outside the review record is ever exposed.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(here, "..");
const DEFAULTS = {
  snapshot: resolve(pluginRoot, "bot-api/telegram-bot-api.json"),
  reviewed: resolve(pluginRoot, "bot-api/reviewed-methods.json"),
  catalog: resolve(pluginRoot, "src/generated/bot-api-tools.json"),
  inventory: resolve(pluginRoot, "bot-api/methods.generated.json"),
  deferredDoc: resolve(pluginRoot, "bot-api/deferred-methods.md"),
};
const CATALOG_SCHEMA_VERSION = 1;
const KINDS = new Set(["read", "write"]);
const PRIMITIVES = new Map([["Integer", "integer"], ["Float", "float"], ["String", "string"], ["Boolean", "boolean"]]);
const CHAT_ID = "Integer or String";
const TYPE_OVERRIDES = new Set([
  "FileId",
  "ProviderTokenRef",
  "LabeledPriceList",
  "ShippingOptionList",
  "InlineKeyboardMarkup",
  "ReplyMarkup",
  "InputPaidMediaList",
  "InputMediaGroupList",
  "InlineQueryResult",
  "InlineQueryResultList",
  "InlineQueryResultsButton",
  "BotCommandScope",
]);
const FILE_ID_DESCRIPTION = "Only a file_id of a file that already exists on the Telegram servers is accepted; uploads and URLs are rejected.";
const PROVIDER_TOKEN_REF_DESCRIPTION =
  "Optional reference key for a host-configured third-party payment provider token in TELEGRAM_PAYMENT_PROVIDER_TOKENS " +
  "(omit to use TELEGRAM_PAYMENT_PROVIDER_TOKEN for non-XTR currencies; omit for Telegram Stars XTR). Raw provider tokens are rejected.";

const LABELED_PRICE_SHAPE = {
  object: [
    { name: "label", api: "label", required: true, shape: "string" },
    { name: "amount", api: "amount", required: true, shape: "integer" },
  ],
};
const LABELED_PRICE_LIST_SCHEMA = {
  type: "array",
  minItems: 1,
  items: {
    type: "object",
    additionalProperties: false,
    minProperties: 2,
    properties: {
      label: { type: "string", minLength: 1 },
      amount: { type: "integer" },
    },
    required: ["label", "amount"],
  },
};
const SHIPPING_OPTION_SHAPE = {
  object: [
    { name: "id", api: "id", required: true, shape: "string" },
    { name: "title", api: "title", required: true, shape: "string" },
    { name: "prices", api: "prices", required: true, shape: { array: LABELED_PRICE_SHAPE } },
  ],
};
const SHIPPING_OPTION_LIST_SCHEMA = {
  type: "array",
  minItems: 1,
  items: {
    type: "object",
    additionalProperties: false,
    minProperties: 3,
    properties: {
      id: { type: "string", minLength: 1 },
      title: { type: "string", minLength: 1 },
      prices: LABELED_PRICE_LIST_SCHEMA,
    },
    required: ["id", "title", "prices"],
  },
};

const WEB_APP_INFO_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["url"],
  properties: { url: { type: "string", minLength: 1 } },
};

const INLINE_KEYBOARD_MARKUP_SCHEMA = {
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
            webApp: WEB_APP_INFO_SCHEMA,
            switchInlineQuery: { type: "string" },
            switchInlineQueryCurrentChat: { type: "string" },
            copyText: {
              type: "object",
              additionalProperties: false,
              required: ["text"],
              properties: { text: { type: "string", minLength: 1, maxLength: 256 } },
            },
            pay: { type: "boolean" },
            style: { type: "string", minLength: 1 },
            iconCustomEmojiId: { type: "string", minLength: 1 },
          },
        },
      },
    },
  },
};

const REPLY_MARKUP_SCHEMA = {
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
                webApp: WEB_APP_INFO_SCHEMA,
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

const INPUT_PAID_MEDIA_LIST_SCHEMA = {
  type: "array",
  minItems: 1,
  maxItems: 10,
  items: {
    type: "object",
    additionalProperties: false,
    required: ["type", "media"],
    properties: {
      type: { enum: ["photo", "video"] },
      media: { type: "string", minLength: 1 },
      thumbnail: { type: "string", minLength: 1 },
      cover: { type: "string", minLength: 1 },
      startTimestamp: { type: "integer", minimum: 0 },
      width: { type: "integer", minimum: 1 },
      height: { type: "integer", minimum: 1 },
      duration: { type: "integer", minimum: 1 },
      supportsStreaming: { type: "boolean" },
    },
  },
};

const INPUT_MEDIA_GROUP_LIST_SCHEMA = {
  type: "array",
  minItems: 2,
  maxItems: 10,
  items: {
    type: "object",
    additionalProperties: false,
    required: ["type", "media"],
    properties: {
      type: { enum: ["photo", "video", "audio", "document"] },
      media: { type: "string", minLength: 1 },
      caption: { type: "string", maxLength: 1024 },
      parseMode: { enum: ["MarkdownV2", "HTML", "Markdown"] },
      showCaptionAboveMedia: { type: "boolean" },
      hasSpoiler: { type: "boolean" },
      thumbnail: { type: "string", minLength: 1 },
      cover: { type: "string", minLength: 1 },
      startTimestamp: { type: "integer", minimum: 0 },
      width: { type: "integer", minimum: 1 },
      height: { type: "integer", minimum: 1 },
      duration: { type: "integer", minimum: 1 },
      supportsStreaming: { type: "boolean" },
      performer: { type: "string", minLength: 1 },
      title: { type: "string", minLength: 1 },
      disableContentTypeDetection: { type: "boolean" },
    },
  },
};

const INPUT_TEXT_MESSAGE_CONTENT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["messageText"],
  properties: {
    messageText: { type: "string", minLength: 1, maxLength: 4096 },
    parseMode: { enum: ["MarkdownV2", "HTML", "Markdown"] },
  },
};

const INLINE_QUERY_RESULT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["type", "id"],
  properties: {
    type: { enum: ["article", "photo", "video", "audio", "voice", "document"] },
    id: { type: "string", minLength: 1, maxLength: 64 },
    title: { type: "string", minLength: 1 },
    description: { type: "string", minLength: 1 },
    url: { type: "string", minLength: 1 },
    thumbnailUrl: { type: "string", minLength: 1 },
    thumbnailWidth: { type: "integer", minimum: 1 },
    thumbnailHeight: { type: "integer", minimum: 1 },
    photoFileId: { type: "string", minLength: 1 },
    videoFileId: { type: "string", minLength: 1 },
    audioFileId: { type: "string", minLength: 1 },
    voiceFileId: { type: "string", minLength: 1 },
    documentFileId: { type: "string", minLength: 1 },
    caption: { type: "string", maxLength: 1024 },
    parseMode: { enum: ["MarkdownV2", "HTML", "Markdown"] },
    showCaptionAboveMedia: { type: "boolean" },
    replyMarkup: INLINE_KEYBOARD_MARKUP_SCHEMA,
    inputMessageContent: INPUT_TEXT_MESSAGE_CONTENT_SCHEMA,
  },
};

const INLINE_QUERY_RESULTS_BUTTON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["text"],
  properties: {
    text: { type: "string", minLength: 1 },
    webApp: WEB_APP_INFO_SCHEMA,
    startParameter: { type: "string", minLength: 1, maxLength: 64 },
  },
};

const BOT_COMMAND_SCOPE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["type"],
  properties: {
    type: {
      enum: [
        "default",
        "all_private_chats",
        "all_group_chats",
        "all_chat_administrators",
        "chat",
        "chat_administrators",
        "chat_member",
      ],
    },
    chatId: { anyOf: [{ type: "integer" }, { type: "string", minLength: 1 }] },
    userId: { type: "integer", minimum: 1 },
  },
};

// Methods that consume updates or change how updates are delivered would compete
// with the plugin's own getUpdates subscription and are never generated.
const PROTECTED_METHOD = /^(getUpdates|logOut|close)$/;

const snake = (name) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
const camel = (name) => name.replace(/_([a-z0-9])/g, (_, letter) => letter.toUpperCase());

function isProtected(method) {
  return PROTECTED_METHOD.test(method) || /webhook/i.test(method);
}

/** Maps a documented type to a request shape and JSON schema, or null when it cannot be mapped safely. */
function mapType(type, snapshot, depth = 0) {
  if (PRIMITIVES.has(type)) {
    const shape = PRIMITIVES.get(type);
    return { shape, schema: { type: shape === "float" ? "number" : shape } };
  }
  if (type === CHAT_ID) {
    return { shape: "integer_or_string", schema: { anyOf: [{ type: "integer" }, { type: "string", minLength: 1 }] } };
  }
  const array = type.match(/^Array of (.+)$/);
  if (array) {
    const items = mapType(array[1], snapshot, depth);
    return items && { shape: { array: items.shape }, schema: { type: "array", items: items.schema } };
  }
  const definition = snapshot.types[type];
  // Nested objects expose only primitive fields: deeper structures need explicit review.
  if (definition && depth === 0) {
    const object = [];
    const properties = {};
    const required = [];
    for (const field of definition.fields) {
      const primitive = PRIMITIVES.get(field.type) ?? (field.type === CHAT_ID ? "integer_or_string" : undefined);
      if (!primitive || snake(camel(field.name)) !== field.name) continue;
      const name = camel(field.name);
      object.push({ name, api: field.name, required: !field.optional, shape: primitive });
      properties[name] = primitive === "integer_or_string"
        ? { anyOf: [{ type: "integer" }, { type: "string", minLength: 1 }] }
        : { type: primitive === "float" ? "number" : primitive };
      if (!field.optional) required.push(name);
    }
    if (object.length) {
      return {
        shape: { object },
        schema: { type: "object", additionalProperties: false, minProperties: 1, properties, required },
      };
    }
  }
  return null;
}

function mapParameter(parameter, override, snapshot) {
  if (override !== undefined) {
    if (!TYPE_OVERRIDES.has(override)) throw new Error(`Unsupported type override "${override}".`);
    switch (override) {
      case "FileId":
        return { shape: "file_id", schema: { type: "string", minLength: 1 }, note: FILE_ID_DESCRIPTION };
      case "ProviderTokenRef":
        if (parameter.name !== "provider_token" || parameter.type !== "String") {
          throw new Error(`Type override "ProviderTokenRef" cannot be applied to parameter "${parameter.name}" (${parameter.type}).`);
        }
        return {
          argumentName: "providerTokenRef",
          shape: "provider_token_ref",
          schema: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9_-]+$" },
          description: PROVIDER_TOKEN_REF_DESCRIPTION,
        };
      case "LabeledPriceList":
        if (parameter.type !== "Array of LabeledPrice") {
          throw new Error(`Type override "LabeledPriceList" cannot be applied to parameter "${parameter.name}" (${parameter.type}).`);
        }
        return { shape: { array: LABELED_PRICE_SHAPE }, schema: LABELED_PRICE_LIST_SCHEMA };
      case "ShippingOptionList":
        if (parameter.type !== "Array of ShippingOption") {
          throw new Error(`Type override "ShippingOptionList" cannot be applied to parameter "${parameter.name}" (${parameter.type}).`);
        }
        return { shape: { array: SHIPPING_OPTION_SHAPE }, schema: SHIPPING_OPTION_LIST_SCHEMA };
      case "InlineKeyboardMarkup":
        if (parameter.type !== "InlineKeyboardMarkup") {
          throw new Error(`Type override "InlineKeyboardMarkup" cannot be applied to parameter "${parameter.name}" (${parameter.type}).`);
        }
        return { shape: "inline_keyboard_markup", schema: INLINE_KEYBOARD_MARKUP_SCHEMA };
      case "ReplyMarkup":
        if (parameter.type !== "InlineKeyboardMarkup or ReplyKeyboardMarkup or ReplyKeyboardRemove or ForceReply") {
          throw new Error(`Type override "ReplyMarkup" cannot be applied to parameter "${parameter.name}" (${parameter.type}).`);
        }
        return { shape: "reply_markup", schema: REPLY_MARKUP_SCHEMA };
      case "InputPaidMediaList":
        if (parameter.type !== "Array of InputPaidMedia") {
          throw new Error(`Type override "InputPaidMediaList" cannot be applied to parameter "${parameter.name}" (${parameter.type}).`);
        }
        return {
          shape: "input_paid_media_list",
          schema: INPUT_PAID_MEDIA_LIST_SCHEMA,
          note: FILE_ID_DESCRIPTION,
        };
      case "InputMediaGroupList":
        if (!parameter.type.startsWith("Array of InputMedia")) {
          throw new Error(`Type override "InputMediaGroupList" cannot be applied to parameter "${parameter.name}" (${parameter.type}).`);
        }
        return {
          shape: "input_media_group_list",
          schema: INPUT_MEDIA_GROUP_LIST_SCHEMA,
          note: FILE_ID_DESCRIPTION,
        };
      case "InlineQueryResult":
        if (parameter.type !== "InlineQueryResult") {
          throw new Error(`Type override "InlineQueryResult" cannot be applied to parameter "${parameter.name}" (${parameter.type}).`);
        }
        return { shape: "inline_query_result", schema: INLINE_QUERY_RESULT_SCHEMA };
      case "InlineQueryResultList":
        if (parameter.type !== "Array of InlineQueryResult") {
          throw new Error(`Type override "InlineQueryResultList" cannot be applied to parameter "${parameter.name}" (${parameter.type}).`);
        }
        return {
          shape: { array: "inline_query_result" },
          schema: { type: "array", maxItems: 50, items: INLINE_QUERY_RESULT_SCHEMA },
        };
      case "InlineQueryResultsButton":
        if (parameter.type !== "InlineQueryResultsButton") {
          throw new Error(`Type override "InlineQueryResultsButton" cannot be applied to parameter "${parameter.name}" (${parameter.type}).`);
        }
        return { shape: "inline_query_results_button", schema: INLINE_QUERY_RESULTS_BUTTON_SCHEMA };
      case "BotCommandScope":
        if (parameter.type !== "BotCommandScope") {
          throw new Error(`Type override "BotCommandScope" cannot be applied to parameter "${parameter.name}" (${parameter.type}).`);
        }
        return { shape: "bot_command_scope", schema: BOT_COMMAND_SCOPE_SCHEMA };
    }
  }
  return mapType(parameter.type, snapshot);
}

function buildTool(method, review, snapshot) {
  const definition = snapshot.methods[method];
  const documented = new Map(definition.parameters.map((parameter) => [parameter.name, parameter]));
  const hasInlineMessageId = review.parameters.includes("inline_message_id");
  const request = [];
  const properties = {};
  const required = [];
  for (const name of review.parameters) {
    const parameter = documented.get(name);
    const mapped = mapParameter(parameter, review.types?.[name], snapshot);
    if (!mapped) {
      throw new Error(`${method} cannot be generated: parameter "${name}" has unmappable type "${parameter.type}". Review a type override or remove it.`);
    }
    if (snake(camel(name)) !== name) throw new Error(`${method} parameter "${name}" cannot be mapped to a tool argument.`);
    const argument = mapped.argumentName ?? camel(name);
    // The chat is explicit unless the method targets an inline_message_id directly.
    const isRequired = (name === "chat_id" && !hasInlineMessageId) || parameter.required;
    request.push({ name: argument, api: name, required: isRequired, shape: mapped.shape });
    // An override replaces the documented forms (URLs, uploads, raw tokens) that the tool does not accept.
    const lead = parameter.description.split(/(?<=\.)\s/)[0];
    properties[argument] = {
      ...mapped.schema,
      description: mapped.description ?? (mapped.note ? `${lead} ${mapped.note}` : parameter.description),
    };
    if (isRequired) required.push(argument);
  }
  return {
    name: snake(method),
    method,
    kind: review.kind,
    description: definition.description,
    inputSchema: { type: "object", additionalProperties: false, properties, required },
    request,
  };
}

function validateReview(review, snapshot) {
  const native = review.native ?? {};
  const reviewed = review.reviewed ?? {};
  const deferred = review.deferred ?? {};
  for (const [method, entry] of Object.entries(reviewed)) {
    if (!(method in snapshot.methods)) throw new Error(`Reviewed method ${method} is not in the snapshot.`);
    if (isProtected(method)) throw new Error(`Reviewed method ${method} is protected and is never generated.`);
    if (method in native) throw new Error(`Reviewed method ${method} is provided by a native tool.`);
    if (method in deferred) throw new Error(`Reviewed method ${method} is also listed as deferred.`);
    if (!KINDS.has(entry?.kind)) throw new Error(`Reviewed method ${method} needs kind "read" or "write".`);
    const parameters = entry.parameters ?? [];
    if (new Set(parameters).size !== parameters.length) throw new Error(`Reviewed method ${method} lists a parameter twice.`);
    for (const name of parameters) {
      if (!snapshot.methods[method].parameters.some((parameter) => parameter.name === name)) {
        throw new Error(`Reviewed method ${method} has no parameter "${name}" in the snapshot.`);
      }
    }
    for (const name of Object.keys(entry.types ?? {})) {
      if (!parameters.includes(name)) throw new Error(`Type override for ${method}.${name} names a parameter that is not exposed.`);
    }
    const hasInlineMessageId = parameters.includes("inline_message_id");
    for (const parameter of snapshot.methods[method].parameters) {
      const mustInclude = parameter.required || (parameter.name === "chat_id" && !hasInlineMessageId);
      if (mustInclude && !parameters.includes(parameter.name)) {
        throw new Error(`Reviewed method ${method} omits required parameter "${parameter.name}".`);
      }
    }
  }
  for (const [method, entry] of Object.entries(deferred)) {
    if (!(method in snapshot.methods)) throw new Error(`Deferred method ${method} is not in the snapshot.`);
    if (isProtected(method)) throw new Error(`Deferred method ${method} is protected and must not be listed under deferred.`);
    if (method in native) throw new Error(`Deferred method ${method} is provided by a native tool.`);
    if (
      typeof entry?.group !== "string" || !entry.group.trim() ||
      typeof entry?.reason !== "string" || !entry.reason.trim() ||
      typeof entry?.reviewCondition !== "string" || !entry.reviewCondition.trim()
    ) {
      throw new Error(`Deferred method ${method} must declare non-empty "group", "reason", and "reviewCondition".`);
    }
  }
  for (const method of Object.keys(native)) {
    if (!(method in snapshot.methods)) throw new Error(`Native method ${method} is not in the snapshot.`);
  }
}

export function generate(snapshot, review) {
  if (snapshot.schemaVersion !== 1) throw new Error(`Unsupported snapshot schema version ${snapshot.schemaVersion}.`);
  validateReview(review, snapshot);
  const methods = Object.keys(snapshot.methods).sort();
  const status = {};
  const counts = { approved: 0, deferred: 0, native: 0, protected: 0, unreviewed: 0 };
  const omittedParameters = {};
  const deferredReasons = {};
  const tools = [];
  for (const method of methods) {
    const reviewEntry = review.reviewed?.[method];
    const deferredEntry = review.deferred?.[method];
    let state;
    if (reviewEntry) {
      state = "approved";
      tools.push(buildTool(method, reviewEntry, snapshot));
      omittedParameters[method] = snapshot.methods[method].parameters
        .map((parameter) => parameter.name)
        .filter((name) => !reviewEntry.parameters.includes(name));
    } else if (isProtected(method)) {
      state = "protected";
    } else if (review.native?.[method]) {
      state = "native";
    } else if (deferredEntry) {
      state = "deferred";
      deferredReasons[method] = {
        group: deferredEntry.group,
        reason: deferredEntry.reason,
        reviewCondition: deferredEntry.reviewCondition,
      };
    } else {
      state = "unreviewed";
    }
    status[method] = state;
    counts[state] += 1;
  }
  const source = snapshot.source;
  tools.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  const catalog = { schemaVersion: CATALOG_SCHEMA_VERSION, source, tools };
  const inventory = { schemaVersion: CATALOG_SCHEMA_VERSION, source, counts, status, omittedParameters, deferred: deferredReasons };
  const deferredEntries = Object.entries(deferredReasons);
  const deferredLines = [
    "# Deferred Telegram Bot API Methods",
    "",
    `Generated from \`bot-api/reviewed-methods.json\` against pinned Bot API \`${source.botApiVersion}\` (\`${source.sha256.slice(0, 12)}…\`).`,
    "",
    `Total Bot API methods: \`${methods.length}\` (\`native: ${counts.native}\`, \`protected: ${counts.protected}\`, \`approved: ${counts.approved}\`, \`deferred: ${counts.deferred}\`, \`unreviewed: ${counts.unreviewed}\`).`,
    "",
    "Deferred methods are audited and intentionally excluded from `src/generated/bot-api-tools.json`. High-risk fund transfers, credential APIs, admin/moderation mutations, Business delegation, and private-message reads are never opened by method-name prefix and require individual review under the listed condition.",
    "",
    "| Method | Group | Deferral Reason | Review Condition |",
    "| --- | --- | --- | --- |",
    ...deferredEntries.map(
      ([method, entry]) =>
        `| \`${method}\` | \`${entry.group}\` | ${entry.reason.replace(/\|/g, "\\|")} | ${entry.reviewCondition.replace(/\|/g, "\\|")} |`,
    ),
    "",
  ];
  return {
    catalog: `${JSON.stringify(catalog, null, 2)}\n`,
    inventory: `${JSON.stringify(inventory, null, 2)}\n`,
    deferredDoc: deferredLines.join("\n"),
  };
}

export function parseArguments(argv) {
  const paths = { ...DEFAULTS };
  let check = false;
  let customOutput = false;
  let explicitDeferredDoc = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--check") {
      check = true;
    } else if (argument === "--deferred-doc" && argv[index + 1] !== undefined) {
      paths.deferredDoc = argv[index + 1];
      explicitDeferredDoc = true;
      index += 1;
    } else if (argument.startsWith("--") && argument.slice(2) in paths && argv[index + 1] !== undefined) {
      const key = argument.slice(2);
      paths[key] = argv[index + 1];
      if (key === "catalog" || key === "inventory") customOutput = true;
      if (key === "deferredDoc") explicitDeferredDoc = true;
      index += 1;
    } else {
      throw new Error(`Unexpected argument "${argument}".`);
    }
  }
  return { paths, check, includeDeferredDoc: explicitDeferredDoc || !customOutput };
}

const main = () => {
  const { paths, check, includeDeferredDoc } = parseArguments(process.argv.slice(2));
  const output = generate(JSON.parse(readFileSync(paths.snapshot, "utf8")), JSON.parse(readFileSync(paths.reviewed, "utf8")));
  const targets = [
    [paths.catalog, output.catalog],
    [paths.inventory, output.inventory],
    ...(includeDeferredDoc ? [[paths.deferredDoc, output.deferredDoc]] : []),
  ];
  if (check) {
    const stale = targets.filter(([path, text]) => {
      try {
        return readFileSync(path, "utf8") !== text;
      } catch {
        return true;
      }
    });
    for (const [path] of stale) console.error(`Out of date: ${path}`);
    if (stale.length) {
      console.error("Run `npm run bot-api:generate` inside plugins/telegram-mcp and review the differences.");
      process.exit(1);
    }
    console.log("Generated Bot API tools match the pinned snapshot and review record.");
    return;
  }
  for (const [path] of targets) mkdirSync(dirname(path), { recursive: true });
  for (const [path, text] of targets) writeFileSync(path, text);
  const { tools } = JSON.parse(output.catalog);
  console.log(`Generated ${tools.length} reviewed Bot API tools (${tools.map((tool) => tool.method).join(", ")}) from Bot API ${JSON.parse(readFileSync(paths.snapshot, "utf8")).source.botApiVersion}.`);
  console.error(`Review the differences with: git diff -- ${Object.values(DEFAULTS).map((path) => path.slice(pluginRoot.length + 1)).join(" ")}`);
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`generate-bot-api-tools: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
