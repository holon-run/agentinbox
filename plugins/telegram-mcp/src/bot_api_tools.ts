import { BotApiError, record, type RecordValue, type TelegramBotApi } from "./bot_api";
import { InvalidParams } from "./errors";
import { TOOL_BY_NAME } from "./tools";
import generatedCatalog from "./generated/bot-api-tools.json";

/** Telegram issues file_id values as opaque base64url text; upload handles, URLs, and padding never match. */
const FILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;

/**
 * Runtime half of the generated tools. `src/generated/bot-api-tools.json` is the only source of method
 * names, argument schemas, and request mappings; this module grants, validates, and forwards.
 */

export type RequestShape =
  | "string" | "integer" | "float" | "boolean" | "integer_or_string" | "file_id"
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
const GENERATED_TOOLS: readonly GeneratedTool[] = catalog.tools;
const GENERATED_METHODS: ReadonlyMap<string, GeneratedTool> = new Map(GENERATED_TOOLS.map((tool) => [tool.method, tool]));

/** Environment variables that grant reviewed methods; write methods need their own explicit variable. */
export const TOOL_GRANT_VARIABLES = {
  read: "TELEGRAM_BOT_API_TOOLS",
  write: "TELEGRAM_BOT_API_TOOLS_WRITE",
} as const;
type ToolKind = keyof typeof TOOL_GRANT_VARIABLES;

export interface GeneratedToolGrants {
  /** Granted tools in catalog order. */
  tools: readonly GeneratedTool[];
  /** Operator mistakes that were ignored; never contain the granted values. */
  warnings: readonly string[];
}

/** Lists reviewed methods by method name; unknown or misfiled entries are dropped with a warning. */
export function parseGeneratedToolGrants(env: NodeJS.ProcessEnv): GeneratedToolGrants {
  const granted = new Set<GeneratedTool>();
  const warnings: string[] = [];
  const grant = (kind: ToolKind) => {
    const variable = TOOL_GRANT_VARIABLES[kind];
    const value = env[variable];
    if (value === undefined) return;
    for (const entry of value.split(",")) {
      const method = entry.trim();
      if (!method) continue;
      const tool = GENERATED_METHODS.get(method);
      if (!tool) {
        warnings.push(`${variable} lists ${method}, which is not a reviewed Bot API method; it is ignored.`);
      } else if (TOOL_BY_NAME.has(tool.name)) {
        warnings.push(`${variable} lists ${method}, whose tool name is reserved by a native tool; it is ignored.`);
      } else if (tool.kind !== kind) {
        warnings.push(`${variable} lists ${method}, which is a ${tool.kind} method; grant it with ${TOOL_GRANT_VARIABLES[tool.kind]} instead.`);
      } else {
        granted.add(tool);
      }
    }
  };
  grant("read");
  grant("write");
  return { tools: GENERATED_TOOLS.filter((tool) => granted.has(tool)), warnings };
}

function convert(value: unknown, shape: RequestShape, path: string): unknown {
  if (typeof shape === "string") {
    const valid = shape === "string" ? typeof value === "string"
      : shape === "integer" ? Number.isSafeInteger(value)
        : shape === "float" ? typeof value === "number" && Number.isFinite(value)
          : shape === "boolean" ? typeof value === "boolean"
            : shape === "integer_or_string" ? Number.isSafeInteger(value) || (typeof value === "string" && value.trim().length > 0)
                // A media reference must be an existing file_id; URLs and upload handles would make Telegram
                // fetch or accept other content.
                : shape === "file_id" ? typeof value === "string" && FILE_ID_PATTERN.test(value)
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
 * message was not sent.
 */
export async function callGeneratedTool(tool: GeneratedTool, args: RecordValue, api: TelegramBotApi): Promise<RecordValue> {
  const body = buildGeneratedRequest(tool, args);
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
