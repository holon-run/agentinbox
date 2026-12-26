import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { FeishuError, InvalidParams, nonEmpty, record, type RecordValue } from "./common";
import defaultCatalog from "./oapi-catalog.json";
import defaultPins from "./oapi-pins.json";

export type OapiTokenKind = "tenant" | "user";
export type OapiHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type OapiIdentityMode = "auto" | "tenant" | "user";

export type OapiErrorCategory =
  | "missing_permission"
  | "resource_not_shared"
  | "credential_invalid"
  | "identity_mismatch"
  | "metadata_unavailable"
  | "not_found"
  | "rate_limited"
  | "invalid_request"
  | "upstream_unavailable"
  | "unsafe_response"
  | "api_error";

export interface OapiFieldSpec {
  type?: string;
  location?: "path" | "query" | string;
  required?: boolean;
  description?: string;
  default?: unknown;
  example?: unknown;
  min?: string | number;
  max?: string | number;
  enum?: unknown[];
  options?: Array<{ value: unknown; description?: string }>;
  itemType?: string;
  properties?: Record<string, OapiFieldSpec>;
}

export interface OapiMethodSpec {
  id: string;
  path: string;
  httpMethod: string;
  description: string;
  risk?: string;
  docUrl?: string;
  danger?: boolean;
  scopes?: string[];
  requiredScopes?: string[];
  accessTokens?: string[];
  parameters?: Record<string, OapiFieldSpec>;
  requestBody?: Record<string, OapiFieldSpec>;
}

export interface OapiResourceSpec {
  methods?: Record<string, OapiMethodSpec>;
  resources?: Record<string, OapiResourceSpec>;
}

export interface OapiServiceSpec {
  name: string;
  version?: string;
  title?: string;
  description?: string;
  servicePath: string;
  resources?: Record<string, OapiResourceSpec>;
}

export interface OapiCatalogSpec {
  schema_version: number;
  provenance?: RecordValue;
  services: OapiServiceSpec[];
}

export interface JsonSchemaNode {
  type?: "object" | "array" | "string" | "integer" | "number" | "boolean";
  description?: string;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  additionalProperties?: boolean;
  items?: JsonSchemaNode;
}

export interface McpToolDescriptor {
  name: string;
  description: string;
  annotations?: { readOnlyHint?: boolean; openWorldHint?: boolean };
  inputSchema: JsonSchemaNode & { type: "object" };
}

export interface CompiledOapiEntry {
  module: string;
  toolName: string;
  methodId: string;
  httpMethod: OapiHttpMethod;
  pathTemplate: string;
  pathParams: string[];
  queryParams: string[];
  hasBody: boolean;
  risk: string;
  accessTokens: OapiTokenKind[];
  requiredScopes: string[];
  tool: McpToolDescriptor;
  digest: string;
}

export interface OapiCallRequest {
  method: OapiHttpMethod;
  path: string;
  query?: Record<string, string | number | boolean>;
  body?: RecordValue;
  identity: OapiTokenKind;
}

export interface OapiCallFailure {
  httpStatus?: number;
  apiCode?: number;
  isAuthTokenError?: boolean;
  isTransportError?: boolean;
}

export interface OapiCaller {
  readonly env: NodeJS.ProcessEnv;
  hasTenantAuth(): boolean;
  hasUserAuth(): boolean;
  callOapi(request: OapiCallRequest): Promise<RecordValue>;
}

export interface FeishuOapiOptions {
  catalog?: unknown;
  loadCatalog?: () => unknown;
  pins?: Record<string, string>;
}

export class FeishuOapiError extends FeishuError {
  constructor(
    message: string,
    readonly category: OapiErrorCategory,
    readonly details: {
      apiCode?: number;
      httpStatus?: number;
      identity?: OapiTokenKind;
      requiredScopes?: string[];
    } = {},
  ) {
    super(message);
  }

  toStructuredError(): RecordValue {
    return {
      ok: false,
      error: {
        category: this.category,
        message: this.message,
        ...(this.details.apiCode === undefined ? {} : { apiCode: this.details.apiCode }),
        ...(this.details.httpStatus === undefined ? {} : { httpStatus: this.details.httpStatus }),
        ...(this.details.identity === undefined ? {} : { identity: this.details.identity }),
        ...(this.details.requiredScopes && this.details.requiredScopes.length > 0
          ? { requiredScopes: this.details.requiredScopes }
          : {}),
      },
    };
  }
}

const VALID_HTTP_METHODS = new Set<OapiHttpMethod>(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const VALID_TOKEN_KINDS = new Set<OapiTokenKind>(["tenant", "user"]);
const IDENT_PATTERN = /^[a-z][a-z0-9_]*$/;
const API_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const PATH_TEMPLATE_PATTERN = /^\/open-apis(?:\/(?:[a-z0-9_]+|:[a-z][a-z0-9_]*))+$/;
const MAX_TREE_DEPTH = 8;
const MAX_SCHEMA_DEPTH = 16;

// Error codes aligned with Feishu OpenAPI & larksuite/cli internal/errclass.
const CREDENTIAL_INVALID_CODES = new Set([
  10003, 10014, 20026, 20037, 20064, 20073,
  99991543, 99991661, 99991663, 99991664, 99991668, 99991671, 99991677,
]);
const MISSING_PERMISSION_CODES = new Set([
  230027, 99991662, 99991672, 99991673, 99991676, 99991679,
]);
const RESOURCE_NOT_SHARED_CODES = new Set([
  91403, 1061004, 1063002, 1069902, 1254302, 1770032, 800020304, 800020812,
]);
const NOT_FOUND_CODES = new Set([1061007, 1254040, 1254041, 1254043, 1770002]);
const RATE_LIMIT_CODES = new Set([99991400]);
const INVALID_REQUEST_CODES = new Set([9499, 1254044, 1254045, 1770001, 99992402]);

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    const obj = record(item);
    if (!obj) return item;
    return Object.fromEntries(Object.keys(obj).sort().map((key) => [key, obj[key]]));
  });
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function parseFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const num = Number(value.trim());
    if (Number.isFinite(num)) return num;
  }
  return undefined;
}

function canonicalFieldType(raw: unknown): JsonSchemaNode["type"] | "file" | undefined {
  switch (raw) {
    case "string":
      return "string";
    case "int":
    case "int32":
    case "int64":
    case "integer":
      return "integer";
    case "number":
    case "float":
    case "double":
      return "number";
    case "bool":
    case "boolean":
      return "boolean";
    case "array":
    case "list":
      return "array";
    case "object":
    case "map":
      return "object";
    case "file":
      return "file";
    default:
      return undefined;
  }
}

function convertField(raw: unknown, depth: number): JsonSchemaNode {
  if (depth > MAX_SCHEMA_DEPTH) {
    throw new Error("OAPI field schema exceeds maximum nesting depth.");
  }
  const field = record(raw);
  if (!field) throw new Error("OAPI field definition must be an object.");

  const kind = canonicalFieldType(field.type);
  if (!kind || kind === "file") {
    throw new Error(`Unsupported OAPI field type: ${String(field.type ?? "missing")}`);
  }

  const node: JsonSchemaNode = { type: kind };
  if (typeof field.description === "string" && field.description.trim()) {
    node.description = field.description.trim();
  }

  const enumSource = Array.isArray(field.enum)
    ? field.enum
    : Array.isArray(field.options)
      ? field.options.map((opt) => record(opt)?.value).filter((value) => value !== undefined)
      : undefined;
  if (enumSource && enumSource.length > 0) {
    node.enum = [...enumSource];
  }

  const min = parseFiniteNumber(field.min);
  const max = parseFiniteNumber(field.max);
  if (kind === "integer" || kind === "number") {
    if (min !== undefined) node.minimum = min;
    if (max !== undefined) node.maximum = max;
  } else if (kind === "string") {
    if (min !== undefined && min >= 0) node.minLength = min;
    if (max !== undefined && max >= 0) node.maxLength = max;
  } else if (kind === "array") {
    if (min !== undefined && min >= 0) node.minItems = min;
    if (max !== undefined && max >= 0) node.maxItems = max;
  }

  const childMap = record(field.properties);
  if (kind === "array") {
    if (childMap && Object.keys(childMap).length > 0) {
      const { properties, required } = convertFieldMap(childMap, depth + 1);
      node.items = {
        type: "object",
        properties,
        ...(required.length > 0 ? { required } : {}),
        additionalProperties: false,
      };
    } else if (field.itemType !== undefined) {
      const itemKind = canonicalFieldType(field.itemType);
      if (!itemKind || itemKind === "file" || itemKind === "object" || itemKind === "array") {
        throw new Error(`Unsupported OAPI array itemType: ${String(field.itemType)}`);
      }
      node.items = { type: itemKind };
    } else {
      throw new Error("OAPI array field requires itemType or properties.");
    }
  } else if (kind === "object") {
    if (!childMap || Object.keys(childMap).length === 0) {
      throw new Error("OAPI object field requires explicit properties.");
    }
    const { properties, required } = convertFieldMap(childMap, depth + 1);
    node.properties = properties;
    if (required.length > 0) node.required = required;
    node.additionalProperties = false;
  }

  return node;
}

function convertFieldMap(
  fields: RecordValue,
  depth: number,
): { properties: Record<string, JsonSchemaNode>; required: string[] } {
  const properties: Record<string, JsonSchemaNode> = {};
  const required: string[] = [];
  for (const name of Object.keys(fields).sort()) {
    if (!IDENT_PATTERN.test(name)) {
      throw new Error(`Invalid OAPI field name: ${name}`);
    }
    const spec = record(fields[name]);
    if (!spec) throw new Error(`Invalid OAPI field spec for ${name}`);
    properties[name] = convertField(spec, depth);
    if (spec.required === true) required.push(name);
  }
  return { properties, required };
}

function normalizePath(servicePath: string, methodPath: string): string {
  const base = servicePath.trim().replace(/\/+$/, "");
  const suffix = methodPath.trim().replace(/^\/+/, "");
  const full = suffix.startsWith("open-apis/")
    ? `/${suffix}`
    : base.startsWith("/open-apis/")
      ? `${base}/${suffix}`
      : `/${base.replace(/^\/+/, "")}/${suffix}`;
  if (full.length > 256 || full.includes("..") || !PATH_TEMPLATE_PATTERN.test(full)) {
    throw new Error(`Invalid OAPI path template: ${full}`);
  }
  return full;
}

function extractPathPlaceholders(pathTemplate: string): string[] {
  const placeholders: string[] = [];
  for (const segment of pathTemplate.split("/")) {
    if (!segment.startsWith(":")) continue;
    const name = segment.slice(1);
    if (!IDENT_PATTERN.test(name) || placeholders.includes(name)) {
      throw new Error(`Invalid or duplicate path placeholder in ${pathTemplate}`);
    }
    placeholders.push(name);
  }
  return placeholders;
}

function normalizeTokenList(raw: unknown): OapiTokenKind[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("OAPI method must declare at least one accessToken.");
  }
  const tokens = new Set<OapiTokenKind>();
  for (const item of raw) {
    if (typeof item !== "string" || !VALID_TOKEN_KINDS.has(item as OapiTokenKind)) {
      throw new Error(`Unsupported accessToken: ${String(item)}`);
    }
    tokens.add(item as OapiTokenKind);
  }
  return [...tokens].sort();
}

function normalizeScopes(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("OAPI scopes must be an array.");
  const scopes = new Set<string>();
  for (const item of raw) {
    const scope = nonEmpty(item);
    if (!scope || !/^[a-z0-9:._-]+$/i.test(scope)) {
      throw new Error(`Invalid OAPI scope: ${String(item)}`);
    }
    scopes.add(scope);
  }
  return [...scopes].sort();
}

function buildToolName(serviceName: string, resourcePath: string[], methodName: string): string {
  const parts = [serviceName, ...resourcePath, methodName]
    .flatMap((part) => part.split(/[./-]+/))
    .filter(Boolean);
  const name = parts.join("_").toLowerCase();
  if (!IDENT_PATTERN.test(name) || name.length > 96) {
    throw new Error(`Invalid generated OAPI tool name: ${name}`);
  }
  return name;
}

export function computeEntryDigest(entry: Omit<CompiledOapiEntry, "digest">): string {
  return sha256Hex(canonicalJson({
    module: entry.module,
    toolName: entry.toolName,
    methodId: entry.methodId,
    httpMethod: entry.httpMethod,
    pathTemplate: entry.pathTemplate,
    pathParams: entry.pathParams,
    queryParams: entry.queryParams,
    hasBody: entry.hasBody,
    risk: entry.risk,
    accessTokens: entry.accessTokens,
    requiredScopes: entry.requiredScopes,
    tool: entry.tool,
  }));
}

export function compileOapiCatalog(
  rawCatalog: unknown,
  reservedNames: ReadonlySet<string> = new Set(),
): Map<string, CompiledOapiEntry> {
  const catalog = record(rawCatalog);
  if (!catalog || catalog.schema_version !== 1 || !Array.isArray(catalog.services)) {
    throw new Error("Invalid OAPI catalog envelope.");
  }

  const routes = new Map<string, CompiledOapiEntry | null>();

  function walkResource(
    serviceName: string,
    servicePath: string,
    resourcePath: string[],
    rawResource: unknown,
    depth: number,
  ): void {
    if (depth > MAX_TREE_DEPTH) throw new Error("OAPI resource tree exceeds maximum depth.");
    const res = record(rawResource);
    if (!res) throw new Error("OAPI resource entry must be an object.");

    const methods = record(res.methods);
    if (methods) {
      for (const methodKey of Object.keys(methods).sort()) {
        if (!IDENT_PATTERN.test(methodKey)) continue;
        const method = record(methods[methodKey]);
        if (!method) continue;

        const methodId = nonEmpty(method.id);
        const description = nonEmpty(method.description);
        const httpMethod = typeof method.httpMethod === "string" ? method.httpMethod.toUpperCase() : "";
        const rawPath = nonEmpty(method.path);
        if (!methodId || !description || !rawPath || !VALID_HTTP_METHODS.has(httpMethod as OapiHttpMethod)) {
          continue;
        }

        const pathTemplate = normalizePath(servicePath, rawPath);
        const placeholders = extractPathPlaceholders(pathTemplate);
        const accessTokens = normalizeTokenList(method.accessTokens);
        const requiredScopes = normalizeScopes(method.requiredScopes ?? method.scopes);
        const risk = nonEmpty(method.risk) ?? "unknown";
        const toolName = buildToolName(serviceName, resourcePath, methodKey);

        if (reservedNames.has(toolName)) {
          continue;
        }

        const rawParams = record(method.parameters) ?? {};
        const pathFields: RecordValue = {};
        const queryFields: RecordValue = {};
        for (const key of Object.keys(rawParams).sort()) {
          const spec = record(rawParams[key]);
          if (!spec) throw new Error(`Invalid parameter spec ${key} on ${toolName}`);
          if (spec.location === "path") {
            pathFields[key] = spec;
          } else if (spec.location === "query") {
            queryFields[key] = spec;
          } else {
            throw new Error(`Unsupported parameter location on ${toolName}.${key}`);
          }
        }

        const sortedPlaceholders = [...placeholders].sort();
        const declaredPathKeys = Object.keys(pathFields).sort();
        if (JSON.stringify(sortedPlaceholders) !== JSON.stringify(declaredPathKeys)) {
          throw new Error(`Path parameter mismatch on ${toolName}`);
        }
        for (const key of declaredPathKeys) {
          const spec = record(pathFields[key]);
          if (spec?.type !== "string" || spec.required !== true) {
            throw new Error(`Path parameter ${key} on ${toolName} must be a required string.`);
          }
        }

        const topProperties: Record<string, JsonSchemaNode> = {};
        const topRequired: string[] = [];

        if (declaredPathKeys.length > 0) {
          const pathSchema = convertFieldMap(pathFields, 1);
          for (const key of Object.keys(pathSchema.properties)) {
            pathSchema.properties[key] = {
              ...pathSchema.properties[key],
              minLength: 1,
              maxLength: 256,
              pattern: "^[A-Za-z0-9_-]{1,256}$",
            };
          }
          topProperties.path = {
            type: "object",
            description: "Path parameters interpolated into the reviewed Feishu OpenAPI endpoint.",
            properties: pathSchema.properties,
            required: pathSchema.required,
            additionalProperties: false,
          };
          topRequired.push("path");
        }

        const queryKeys = Object.keys(queryFields).sort();
        if (queryKeys.length > 0) {
          const querySchema = convertFieldMap(queryFields, 1);
          topProperties.query = {
            type: "object",
            description: "Query string parameters for the Feishu OpenAPI request.",
            properties: querySchema.properties,
            ...(querySchema.required.length > 0 ? { required: querySchema.required } : {}),
            additionalProperties: false,
          };
          if (querySchema.required.length > 0) topRequired.push("query");
        }

        const rawBody = record(method.requestBody) ?? {};
        const bodyKeys = Object.keys(rawBody).sort();
        if (bodyKeys.length > 0) {
          const bodySchema = convertFieldMap(rawBody, 1);
          topProperties.body = {
            type: "object",
            description: "JSON request body for the Feishu OpenAPI request.",
            properties: bodySchema.properties,
            ...(bodySchema.required.length > 0 ? { required: bodySchema.required } : {}),
            additionalProperties: false,
          };
          if (bodySchema.required.length > 0) topRequired.push("body");
        }

        topProperties.identity = {
          type: "string",
          description:
            accessTokens.length > 1
              ? `Caller identity (${accessTokens.join(" or ")}). Defaults to app tenant identity unless configured otherwise; never falls back silently.`
              : `Caller identity (${accessTokens[0]} only). Never falls back silently.`,
          enum: [...accessTokens],
        };

        const scopeNote = requiredScopes.length > 0 ? ` Scopes: ${requiredScopes.join(", ")}.` : "";
        const identityNote = ` Identity: ${accessTokens.join("|")}.`;
        const tool: McpToolDescriptor = {
          name: toolName,
          description: `${description}${identityNote}${scopeNote}`,
          ...(risk === "read" ? { annotations: { readOnlyHint: true, openWorldHint: true } } : {}),
          inputSchema: {
            type: "object",
            properties: topProperties,
            ...(topRequired.length > 0 ? { required: topRequired.sort() } : {}),
            additionalProperties: false,
          },
        };

        const unsigned: Omit<CompiledOapiEntry, "digest"> = {
          module: serviceName,
          toolName,
          methodId,
          httpMethod: httpMethod as OapiHttpMethod,
          pathTemplate,
          pathParams: sortedPlaceholders,
          queryParams: queryKeys,
          hasBody: bodyKeys.length > 0,
          risk,
          accessTokens,
          requiredScopes,
          tool,
        };
        const entry: CompiledOapiEntry = { ...unsigned, digest: computeEntryDigest(unsigned) };
        routes.set(toolName, routes.has(toolName) ? null : entry);
      }
    }

    const subResources = record(res.resources);
    if (subResources) {
      for (const childKey of Object.keys(subResources).sort()) {
        walkResource(serviceName, servicePath, [...resourcePath, childKey], subResources[childKey], depth + 1);
      }
    }
  }

  for (const rawService of catalog.services) {
    const service = record(rawService);
    if (!service) throw new Error("OAPI service entry must be an object.");
    const serviceName = nonEmpty(service.name);
    const servicePath = nonEmpty(service.servicePath);
    if (!serviceName || !IDENT_PATTERN.test(serviceName) || !servicePath) {
      throw new Error("OAPI service requires valid name and servicePath.");
    }
    const resources = record(service.resources);
    if (!resources) continue;
    for (const resourceKey of Object.keys(resources).sort()) {
      walkResource(serviceName, servicePath, [resourceKey], resources[resourceKey], 0);
    }
  }

  const compiled = new Map<string, CompiledOapiEntry>();
  for (const [name, entry] of routes) {
    if (entry !== null) compiled.set(name, entry);
  }
  return compiled;
}

export function validateAgainstSchema(
  schema: JsonSchemaNode,
  value: unknown,
  path = "arguments",
  depth = 0,
): void {
  if (depth > MAX_SCHEMA_DEPTH) {
    throw new InvalidParams(`${path} exceeds maximum nesting depth.`);
  }
  if (schema.enum && !schema.enum.some((candidate) => candidate === value)) {
    throw new InvalidParams(`${path} must be one of the allowed values.`);
  }
  switch (schema.type) {
    case "object": {
      const obj = record(value);
      if (!obj) throw new InvalidParams(`${path} must be an object.`);
      const properties = schema.properties ?? {};
      if (schema.additionalProperties === false) {
        for (const key of Object.keys(obj)) {
          if (!Object.hasOwn(properties, key)) {
            throw new InvalidParams(`Unexpected argument at ${path}.${key}.`);
          }
        }
      }
      for (const reqKey of schema.required ?? []) {
        if (obj[reqKey] === undefined) {
          throw new InvalidParams(`Missing required argument ${path}.${reqKey}.`);
        }
      }
      for (const [key, propSchema] of Object.entries(properties)) {
        if (obj[key] !== undefined) {
          validateAgainstSchema(propSchema, obj[key], `${path}.${key}`, depth + 1);
        }
      }
      return;
    }
    case "array": {
      if (!Array.isArray(value)) throw new InvalidParams(`${path} must be an array.`);
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        throw new InvalidParams(`${path} must contain at least ${schema.minItems} item(s).`);
      }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        throw new InvalidParams(`${path} must contain at most ${schema.maxItems} item(s).`);
      }
      if (schema.items) {
        for (let i = 0; i < value.length; i++) {
          validateAgainstSchema(schema.items, value[i], `${path}[${i}]`, depth + 1);
        }
      }
      return;
    }
    case "string": {
      if (typeof value !== "string") throw new InvalidParams(`${path} must be a string.`);
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        throw new InvalidParams(`${path} is too short.`);
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        throw new InvalidParams(`${path} is too long.`);
      }
      if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
        throw new InvalidParams(`${path} has an invalid format.`);
      }
      return;
    }
    case "integer": {
      if (typeof value !== "number" || !Number.isSafeInteger(value)) {
        throw new InvalidParams(`${path} must be an integer.`);
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        throw new InvalidParams(`${path} must be >= ${schema.minimum}.`);
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        throw new InvalidParams(`${path} must be <= ${schema.maximum}.`);
      }
      return;
    }
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new InvalidParams(`${path} must be a finite number.`);
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        throw new InvalidParams(`${path} must be >= ${schema.minimum}.`);
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        throw new InvalidParams(`${path} must be <= ${schema.maximum}.`);
      }
      return;
    }
    case "boolean": {
      if (typeof value !== "boolean") throw new InvalidParams(`${path} must be a boolean.`);
      return;
    }
    default:
      throw new InvalidParams(`Unsupported schema rule at ${path}.`);
  }
}

function interpolatePath(template: string, pathArgs: RecordValue | undefined): string {
  return template.replace(/:([a-z][a-z0-9_]*)/g, (_match, key: string) => {
    const value = pathArgs?.[key];
    if (typeof value !== "string" || !API_ID_PATTERN.test(value)) {
      throw new InvalidParams(`Invalid path parameter ${key}.`);
    }
    return value;
  });
}

function parseExplicitList(raw: string | undefined): Set<string> {
  const result = new Set<string>();
  if (!raw) return result;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || !IDENT_PATTERN.test(trimmed)) continue;
    result.add(trimmed);
  }
  return result;
}

function parseIdentityMode(raw: string | undefined): OapiIdentityMode | "invalid" {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed || trimmed === "auto") return "auto";
  if (trimmed === "tenant" || trimmed === "user") return trimmed;
  return "invalid";
}

function configuredSecrets(env: NodeJS.ProcessEnv): string[] {
  return [
    env.FEISHU_APP_SECRET,
    env.FEISHU_TENANT_ACCESS_TOKEN,
    env.FEISHU_USER_ACCESS_TOKEN,
  ]
    .map((value) => nonEmpty(value))
    .filter((value): value is string => Boolean(value));
}

function leaksSecret(serialized: string, secrets: string[]): boolean {
  for (const secret of secrets) {
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (serialized.includes(secret) || serialized.includes(escaped)) {
      return true;
    }
  }
  return false;
}

export function classifyOapiFailure(
  failure: OapiCallFailure,
  identity: OapiTokenKind,
  requiredScopes: string[],
): FeishuOapiError {
  const code = typeof failure.apiCode === "number" && Number.isSafeInteger(failure.apiCode)
    ? failure.apiCode
    : undefined;
  const status = typeof failure.httpStatus === "number" && Number.isSafeInteger(failure.httpStatus)
    ? failure.httpStatus
    : undefined;
  const codeLabel = code !== undefined ? `code ${code}` : status !== undefined ? `HTTP ${status}` : "unknown";
  const details = { apiCode: code, httpStatus: status, identity, requiredScopes };

  if (failure.isAuthTokenError || status === 401 || (code !== undefined && CREDENTIAL_INVALID_CODES.has(code))) {
    return new FeishuOapiError(
      `Feishu ${identity} credentials are invalid or expired (${codeLabel}). Re-authenticate before retrying.`,
      "credential_invalid",
      details,
    );
  }
  if (code !== undefined && MISSING_PERMISSION_CODES.has(code)) {
    const scopeHint = requiredScopes.length > 0 ? ` [${requiredScopes.join(", ")}]` : "";
    return new FeishuOapiError(
      `Feishu API permission missing (${codeLabel}). Grant required scope(s)${scopeHint} for the ${identity} identity.`,
      "missing_permission",
      details,
    );
  }
  if (status === 403 || (code !== undefined && RESOURCE_NOT_SHARED_CODES.has(code))) {
    return new FeishuOapiError(
      `Feishu resource is not shared with the current ${identity} identity or access is forbidden (${codeLabel}). Share the document or Bitable with the app/bot or authorized user.`,
      "resource_not_shared",
      details,
    );
  }
  if (status === 429 || (code !== undefined && RATE_LIMIT_CODES.has(code))) {
    return new FeishuOapiError(
      `Feishu office API rate limited (${codeLabel}). Retry later.`,
      "rate_limited",
      details,
    );
  }
  if (status === 404 || (code !== undefined && NOT_FOUND_CODES.has(code))) {
    return new FeishuOapiError(
      `Feishu resource was not found (${codeLabel}).`,
      "not_found",
      details,
    );
  }
  if (status === 400 || (code !== undefined && INVALID_REQUEST_CODES.has(code))) {
    return new FeishuOapiError(
      `Feishu rejected the office API request parameters (${codeLabel}).`,
      "invalid_request",
      details,
    );
  }
  if (failure.isTransportError || (status !== undefined && status >= 500) || (status === undefined && code === undefined)) {
    return new FeishuOapiError(
      "Feishu office API request failed; upstream is unavailable.",
      "upstream_unavailable",
      details,
    );
  }
  return new FeishuOapiError(
    `Feishu office API request failed (${codeLabel}).`,
    "api_error",
    details,
  );
}

export interface FeishuOapiExtension {
  readonly enabled: boolean;
  list(): McpToolDescriptor[];
  hasReviewedTool(name: string): boolean;
  call(name: string, args: RecordValue, getApi: () => OapiCaller): Promise<RecordValue>;
}

export function createOapiExtension(
  env: NodeJS.ProcessEnv,
  reservedNames: ReadonlySet<string>,
  options: FeishuOapiOptions = {},
): FeishuOapiExtension {
  const enabledModules = parseExplicitList(env.FEISHU_OAPI_MODULES);
  const enabledTools = parseExplicitList(env.FEISHU_OAPI_TOOLS);
  const enabled = enabledModules.size > 0 || enabledTools.size > 0;
  const identityMode = parseIdentityMode(env.FEISHU_OAPI_IDENTITY);
  const pins = new Map<string, string>(Object.entries(options.pins ?? defaultPins));

  let loaded = false;
  let loadFailed = false;
  let approvedEntries = new Map<string, CompiledOapiEntry>();

  function loadOnce(): void {
    if (loaded) return;
    loaded = true;
    if (!enabled) return;
    try {
      let rawCatalog: unknown;
      if (options.loadCatalog) {
        rawCatalog = options.loadCatalog();
      } else if (options.catalog !== undefined) {
        rawCatalog = options.catalog;
      } else if (nonEmpty(env.FEISHU_OAPI_METADATA_FILE)) {
        const text = readFileSync(env.FEISHU_OAPI_METADATA_FILE!.trim(), "utf8");
        rawCatalog = JSON.parse(text);
      } else {
        rawCatalog = defaultCatalog;
      }

      const compiled = compileOapiCatalog(rawCatalog, reservedNames);
      const approved = new Map<string, CompiledOapiEntry>();
      for (const [name, entry] of compiled) {
        const isAllowlisted = enabledTools.has(name) || enabledModules.has(entry.module);
        if (!isAllowlisted) continue;
        const expectedDigest = pins.get(name);
        if (!expectedDigest || expectedDigest !== entry.digest) continue;
        approved.set(name, entry);
      }
      approvedEntries = approved;
    } catch {
      loadFailed = true;
      approvedEntries = new Map();
    }
  }

  function availableIdentitiesForDiscovery(): Set<OapiTokenKind> {
    if (identityMode === "invalid") return new Set();
    const hasUserToken = Boolean(nonEmpty(env.FEISHU_USER_ACCESS_TOKEN));
    const hasAppCreds =
      Boolean(nonEmpty(env.FEISHU_APP_ID) && nonEmpty(env.FEISHU_APP_SECRET)) ||
      Boolean(nonEmpty(env.FEISHU_TENANT_ACCESS_TOKEN));

    if (identityMode === "user") {
      return hasUserToken ? new Set<OapiTokenKind>(["user"]) : new Set();
    }
    if (identityMode === "tenant") {
      return new Set<OapiTokenKind>(["tenant"]);
    }
    // auto mode: tenant identity is available unless only user token was explicitly configured.
    const available = new Set<OapiTokenKind>();
    if (hasAppCreds || !hasUserToken) available.add("tenant");
    if (hasUserToken) available.add("user");
    return available;
  }

  function resolveCallIdentity(
    entry: CompiledOapiEntry,
    requested: unknown,
    api: OapiCaller,
  ): OapiTokenKind {
    if (identityMode === "invalid") {
      throw new FeishuOapiError(
        "FEISHU_OAPI_IDENTITY must be one of auto, tenant, or user.",
        "identity_mismatch",
        { requiredScopes: entry.requiredScopes },
      );
    }

    const supportsTenant = entry.accessTokens.includes("tenant");
    const supportsUser = entry.accessTokens.includes("user");
    const hasTenant = api.hasTenantAuth();
    const hasUser = api.hasUserAuth();

    let chosen: OapiTokenKind;
    if (requested !== undefined) {
      if (requested !== "tenant" && requested !== "user") {
        throw new InvalidParams("arguments.identity must be 'tenant' or 'user'.");
      }
      if (identityMode !== "auto" && requested !== identityMode) {
        throw new FeishuOapiError(
          `Requested identity "${requested}" conflicts with configured FEISHU_OAPI_IDENTITY="${identityMode}"; no fallback is allowed.`,
          "identity_mismatch",
          { identity: requested, requiredScopes: entry.requiredScopes },
        );
      }
      chosen = requested;
    } else if (identityMode === "user") {
      chosen = "user";
    } else if (identityMode === "tenant") {
      chosen = "tenant";
    } else if (supportsTenant && supportsUser) {
      // Prefer existing app credentials (tenant) unless only user auth is configured.
      chosen = hasTenant || !hasUser ? "tenant" : "user";
    } else if (supportsUser) {
      chosen = "user";
    } else {
      chosen = "tenant";
    }

    if (!entry.accessTokens.includes(chosen)) {
      throw new FeishuOapiError(
        `Feishu tool "${entry.toolName}" only permits ${entry.accessTokens.join("/")} identity; "${chosen}" identity is not allowed and will not fall back.`,
        "identity_mismatch",
        { identity: chosen, requiredScopes: entry.requiredScopes },
      );
    }
    if (chosen === "user" && !hasUser) {
      throw new FeishuOapiError(
        `Feishu tool "${entry.toolName}" requires user OAuth (FEISHU_USER_ACCESS_TOKEN) and cannot silently fall back to app identity.`,
        "identity_mismatch",
        { identity: "user", requiredScopes: entry.requiredScopes },
      );
    }
    if (chosen === "tenant" && !hasTenant) {
      throw new FeishuOapiError(
        `Feishu tool "${entry.toolName}" requires app credentials (FEISHU_APP_ID/FEISHU_APP_SECRET or FEISHU_TENANT_ACCESS_TOKEN) and cannot silently fall back to user identity.`,
        "identity_mismatch",
        { identity: "tenant", requiredScopes: entry.requiredScopes },
      );
    }
    return chosen;
  }

  return {
    enabled,
    list(): McpToolDescriptor[] {
      loadOnce();
      if (!enabled || loadFailed) return [];
      const available = availableIdentitiesForDiscovery();
      const tools: McpToolDescriptor[] = [];
      for (const entry of approvedEntries.values()) {
        if (entry.accessTokens.some((token) => available.has(token))) {
          tools.push(entry.tool);
        }
      }
      return tools;
    },
    hasReviewedTool(name: string): boolean {
      loadOnce();
      return approvedEntries.has(name);
    },
    async call(name: string, args: RecordValue, getApi: () => OapiCaller): Promise<RecordValue> {
      loadOnce();
      if (!enabled) {
        throw new InvalidParams("Unknown Feishu tool.");
      }
      if (loadFailed) {
        throw new FeishuOapiError(
          "Feishu OAPI metadata is unavailable or invalid; office tools are disabled.",
          "metadata_unavailable",
        );
      }
      const entry = approvedEntries.get(name);
      if (!entry) {
        throw new InvalidParams("Unknown or disabled Feishu tool.");
      }

      const requestedIdentity = args.identity;
      if (requestedIdentity !== undefined && requestedIdentity !== "tenant" && requestedIdentity !== "user") {
        throw new InvalidParams("arguments.identity must be 'tenant' or 'user'.");
      }
      if (identityMode === "invalid") {
        throw new FeishuOapiError(
          "FEISHU_OAPI_IDENTITY must be one of auto, tenant, or user.",
          "identity_mismatch",
          { requiredScopes: entry.requiredScopes },
        );
      }
      if (requestedIdentity !== undefined && !entry.accessTokens.includes(requestedIdentity)) {
        throw new FeishuOapiError(
          `Feishu tool "${entry.toolName}" only permits ${entry.accessTokens.join("/")} identity; "${requestedIdentity}" identity is not allowed and will not fall back.`,
          "identity_mismatch",
          { identity: requestedIdentity, requiredScopes: entry.requiredScopes },
        );
      }

      const api = getApi();
      const identity = resolveCallIdentity(entry, requestedIdentity, api);

      validateAgainstSchema(entry.tool.inputSchema, args, "arguments");

      const path = interpolatePath(entry.pathTemplate, record(args.path));
      const rawQuery = record(args.query);
      let query: Record<string, string | number | boolean> | undefined;
      if (rawQuery) {
        query = {};
        for (const key of entry.queryParams) {
          const val = rawQuery[key];
          if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
            query[key] = val;
          }
        }
      }
      const body = entry.hasBody ? record(args.body) : undefined;

      try {
        const data = await api.callOapi({
          method: entry.httpMethod,
          path,
          ...(query && Object.keys(query).length > 0 ? { query } : {}),
          ...(body ? { body } : {}),
          identity,
        });
        const responsePayload: RecordValue = {
          tool: entry.toolName,
          methodId: entry.methodId,
          identity,
          data,
        };
        const secrets = [...new Set([...configuredSecrets(env), ...configuredSecrets(api.env)])];
        if (secrets.length > 0 && leaksSecret(JSON.stringify(responsePayload), secrets)) {
          throw new FeishuOapiError(
            "Feishu office API response contained a configured credential and was blocked.",
            "unsafe_response",
            { identity, requiredScopes: entry.requiredScopes },
          );
        }
        return responsePayload;
      } catch (error) {
        if (error instanceof FeishuOapiError || error instanceof InvalidParams) {
          throw error;
        }
        const failure = record(error) as OapiCallFailure | undefined;
        throw classifyOapiFailure(
          {
            httpStatus: typeof failure?.httpStatus === "number" ? failure.httpStatus : undefined,
            apiCode: typeof failure?.apiCode === "number" ? failure.apiCode : undefined,
            isAuthTokenError: failure?.isAuthTokenError === true,
            isTransportError: failure?.isTransportError === true,
          },
          identity,
          entry.requiredScopes,
        );
      }
    },
  };
}
