import { BotApiError, record, type RecordValue, type TelegramBotApi } from "./bot_api";
import {
  convertBotCommandScope,
  convertInlineKeyboardMarkup,
  convertInlineQueryResult,
  convertInlineQueryResultsButton,
  convertInputMediaGroupList,
  convertInputPaidMediaList,
  convertReplyMarkup,
  FILE_ID_PATTERN,
  prepareBotApiRequest,
} from "./bot_api_shapes";
import { InvalidParams } from "./errors";
import { PROVIDER_TOKEN_REF_PATTERN } from "./payments";
import { TOOL_BY_NAME } from "./tools";
import generatedCatalog from "./generated/bot-api-tools.json";

/**
 * Runtime half of the generated tools. `src/generated/bot-api-tools.json` is the only source of method
 * names, argument schemas, and request mappings; every reviewed generated tool is open by default,
 * validated against its reviewed schema, and forwarded without arbitrary API passthrough.
 */

export type RequestShape =
  | "string"
  | "integer"
  | "float"
  | "boolean"
  | "integer_or_string"
  | "file_id"
  | "provider_token_ref"
  | "inline_keyboard_markup"
  | "reply_markup"
  | "input_paid_media_list"
  | "input_media_group_list"
  | "inline_query_result"
  | "inline_query_results_button"
  | "bot_command_scope"
  | { array: RequestShape }
  | { object: RequestField[] };

export interface RequestField {
  /** Tool argument name (camelCase) and the Bot API parameter it is sent as. */
  name: string;
  api: string;
  required?: boolean;
  shape: RequestShape;
}

export interface GeneratedTool {
  name: string;
  method: string;
  kind: "read" | "write";
  description: string;
  inputSchema: {
    type: "object";
    additionalProperties: false;
    properties: Record<string, RecordValue>;
    required: string[];
  };
  request: RequestField[];
}

interface GeneratedCatalog {
  schemaVersion: 1;
  tools: GeneratedTool[];
}

const catalog = generatedCatalog as unknown as GeneratedCatalog;

/** All reviewed generated tools, exposed by default without environment feature switches. */
export const GENERATED_TOOLS: readonly GeneratedTool[] = catalog.tools.filter((tool) => !TOOL_BY_NAME.has(tool.name));
export const GENERATED_TOOL_BY_NAME: ReadonlyMap<string, GeneratedTool> = new Map(
  GENERATED_TOOLS.map((tool) => [tool.name, tool]),
);

/** Legacy environment variables retired in #422; kept only for secret-free migration diagnostics. */
export const LEGACY_TOOL_GRANT_VARIABLES = [
  "TELEGRAM_BOT_API_TOOLS",
  "TELEGRAM_BOT_API_TOOLS_WRITE",
] as const;

/**
 * Returns secret-free migration warnings when retired tool-gating environment variables are still set.
 * Never changes tool registration, visibility, or invocation.
 */
export function legacyToolGrantWarnings(env: NodeJS.ProcessEnv): readonly string[] {
  const warnings: string[] = [];
  for (const variable of LEGACY_TOOL_GRANT_VARIABLES) {
    if (env[variable] !== undefined) {
      warnings.push(
        `${variable} has been removed and no longer controls tool registration, visibility, or calls; ` +
          `all reviewed Bot API tools are open by default. Control tool access via host-level tool grants and remove ${variable}.`,
      );
    }
  }
  return warnings;
}

function convert(value: unknown, shape: RequestShape, path: string): unknown {
  if (typeof shape === "string") {
    switch (shape) {
      case "inline_keyboard_markup":
        return convertInlineKeyboardMarkup(value, path);
      case "reply_markup":
        return convertReplyMarkup(value, path);
      case "input_paid_media_list":
        return convertInputPaidMediaList(value, path);
      case "input_media_group_list":
        return convertInputMediaGroupList(value, path);
      case "inline_query_result":
        return convertInlineQueryResult(value, path);
      case "inline_query_results_button":
        return convertInlineQueryResultsButton(value, path);
      case "bot_command_scope":
        return convertBotCommandScope(value, path);
      default:
        break;
    }
    const valid = shape === "string" ? typeof value === "string"
      : shape === "integer" ? Number.isSafeInteger(value)
        : shape === "float" ? typeof value === "number" && Number.isFinite(value)
          : shape === "boolean" ? typeof value === "boolean"
            : shape === "integer_or_string" ? Number.isSafeInteger(value) || (typeof value === "string" && value.trim().length > 0)
              // A media reference must be an existing file_id; URLs and upload handles would make Telegram
              // fetch or accept other content.
              : shape === "file_id" ? typeof value === "string" && FILE_ID_PATTERN.test(value)
                // A provider token reference names an entry in TELEGRAM_PAYMENT_PROVIDER_TOKENS;
                // raw provider tokens (which contain colons/secrets) never pass this shape.
                : shape === "provider_token_ref" ? typeof value === "string" && PROVIDER_TOKEN_REF_PATTERN.test(value)
                  : false;
    if (!valid) throw new InvalidParams(`Invalid ${path}.`);
    return value;
  }
  if ("array" in shape) {
    if (!Array.isArray(value)) throw new InvalidParams(`Invalid ${path}.`);
    return value.map((item, index) => convert(item, shape.array, `${path}[${index}]`));
  }
  const input = record(value);
  if (!input) throw new InvalidParams(`Invalid ${path}.`);
  const fields = new Map(shape.object.map((field) => [field.name, field]));
  if (Object.keys(input).some((key) => !fields.has(key))) throw new InvalidParams(`Unsupported ${path} argument.`);
  const output: RecordValue = {};
  for (const field of shape.object) {
    const raw = input[field.name];
    if (raw === undefined) {
      if (field.required) throw new InvalidParams(`${path} requires ${field.name}.`);
      continue;
    }
    output[field.api] = convert(raw, field.shape, `${path}.${field.name}`);
  }
  // Mirrors minProperties: an empty object carries no parameter.
  if (Object.keys(output).length === 0) throw new InvalidParams(`Invalid ${path}.`);
  return output;
}

/** Validates tool arguments against the generated mapping and builds the Bot API request body. */
export function buildGeneratedRequest(tool: GeneratedTool, args: RecordValue): RecordValue {
  const fields = new Set(tool.request.map((field) => field.name));
  if (Object.keys(args).some((key) => !fields.has(key))) throw new InvalidParams(`Unsupported ${tool.name} argument.`);
  const body: RecordValue = {};
  for (const field of tool.request) {
    const raw = args[field.name];
    if (raw === undefined) {
      if (field.required) throw new InvalidParams(`${tool.name} requires ${field.name}.`);
      continue;
    }
    body[field.api] = convert(raw, field.shape, `${tool.name}.${field.name}`);
  }
  return body;
}

/**
 * Sends a generated tool request exactly once. When the request may have reached Telegram but no usable
 * answer came back, write tools report that delivery is unknown instead of letting the host assume the
 * operation was not applied.
 */
export async function callGeneratedTool(tool: GeneratedTool, args: RecordValue, api: TelegramBotApi): Promise<RecordValue> {
  const rawBody = buildGeneratedRequest(tool, args);
  const body = prepareBotApiRequest(tool.method, rawBody, (ref) => api.resolvePaymentProviderToken(ref));
  try {
    return await api.callGenerated(tool.method, body);
  } catch (error) {
    if (tool.kind === "write" && error instanceof BotApiError && error.deliveryUnknown) {
      throw new BotApiError(
        `${error.message.replace(/\.$/, "")}; delivery is unknown and the request was not retried.`,
        undefined,
        true,
      );
    }
    throw error;
  }
}
