// WeCom CLI gateway -> MCP. Public discovery metadata is never an access grant.
import { createHash, randomBytes } from "node:crypto";
import { fromJSONSchema } from "zod";
import pins from "./gateway-pins.json";

const ORIGIN = "https://qyapi.weixin.qq.com";
const DISCOVERY = "/cli/service/discovery";
const AUTH = "/cgi-bin/aibot/cli/get_cli_config";
const reviewed = new Map<string, string>(Object.entries(pins));

type Data = Record<string, unknown>;
type Request = (path: string, body: Data, token?: string, signal?: AbortSignal) => Promise<Data>;
type Tool = { name: string; description: string; inputSchema: Data & { type: "object" } };
type Entry = { path: string; tool: Tool; digest: string };
type Catalog = Map<string, Entry & { validator: ReturnType<typeof fromJSONSchema> }>;
type Result = { isError?: boolean; content: [{ type: "text"; text: string }] };

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const toolName = (path: string) => path.slice(1).replaceAll("/", "_");
const object = (value: unknown): value is Data =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// Even downloads can enqueue work. Never automatically replay writes or unknown actions.
export function canRetryExpired(path: string): boolean {
  return reviewed.has(path) && /\/(list|get|search|whoami)$/.test(path);
}

// Pin the complete generated descriptor, including descriptions, independent of key order.
function fingerprint(tool: Tool): string {
  return sha(JSON.stringify(tool, (_, value: unknown) => object(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    : value));
}

function resolve(request: Data, schemas: unknown): Data {
  // Retain references so recursive schemas stay finite; inline only the MCP object root.
  const refs = new Set<string>();
  const defs: Data = Object.create(null);
  function lookup(name: unknown): Data {
    if (typeof name !== "string" || !/^[A-Za-z0-9_]+$/.test(name) || !object(schemas)
        || !Object.hasOwn(schemas, name) || !object(schemas[name])) throw new Error("Missing schema");
    return schemas[name];
  }
  function copy(schema: Data): Data {
    return JSON.parse(JSON.stringify(schema, (key, value: unknown) => {
      // WeCom discovery emits doubly escaped regexes (e.g. literal \\d for dates).
      if (key === "pattern" && typeof value === "string") return value.replaceAll("\\\\", "\\");
      if (key !== "$ref") return value;
      if (typeof value !== "string") throw new Error("Invalid schema reference");
      lookup(value);
      refs.add(value);
      return `#/$defs/${value}`;
    }));
  }
  const { $ref, ...rest } = request;
  const root = copy($ref === undefined ? rest : { ...lookup($ref), ...rest });
  for (const name of refs) defs[name] = copy(lookup(name));
  if (refs.size) root.$defs = defs;
  return root;
}

export function compile(service: Data): Entry[] {
  const entries: Entry[] = [];
  function walk(node: unknown, depth: number) {
    if (!object(node) || depth > 16) throw new Error("Invalid resource tree");
    for (const method of Object.values(object(node.methods) ? node.methods : {})) {
      if (!object(method)) continue;
      const { path, http_method, description, request } = method;
      if (http_method !== "POST" || typeof path !== "string" || !path.startsWith(`/${service.name}/`)
          || !/^(?:\/[a-z0-9_]+)+$/.test(path) || path.length > 129 || !object(request)) continue;
      const schema = resolve(request, service.schemas);
      if (schema.type !== "object" || typeof description !== "string") continue;
      const tool: Tool = {
        name: toolName(path), description,
        inputSchema: { ...schema, type: "object", additionalProperties: false },
      };
      entries.push({ path, tool, digest: fingerprint(tool) });
    }
    if (object(node.resources)) {
      for (const child of Object.values(node.resources)) walk(child, depth + 1);
    }
  }
  walk(service, 0);
  return entries;
}

function parse(value: unknown): Data {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      // SyntaxError messages can include fragments of the upstream payload.
      throw new Error("Invalid gateway JSON");
    }
  }
  if (!object(value)) throw new Error("Invalid gateway response");
  return value;
}

const post: Request = async (path, body, token, signal) => {
  const timeout = AbortSignal.timeout(8000);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(ORIGIN + path, {
    method: "POST", headers, redirect: "error", body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok || !response.body) throw new Error("Gateway HTTP failure");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) throw new Error("Oversized gateway response");
    chunks.push(chunk);
  }
  return parse(Buffer.concat(chunks).toString());
};

const safeCode = (code: unknown) => Number.isSafeInteger(code) ? code : "unknown";
class BusinessError extends Error {
  constructor(value: unknown) {
    const code = object(value) ? value.errcode ?? value.code : value;
    super(`WeCom business request failed (${safeCode(code)}).`);
  }
}

function unpack(envelope: Data): Data {
  if (envelope.errcode !== 0) throw new Error("Gateway rejected request");
  const inner = parse(envelope.results_json);
  if (inner.error) throw new BusinessError(inner.error);
  const result = parse(inner.result);
  if (result.error || result.errcode) throw new BusinessError(result.errcode || result.error);
  return result;
}

export async function discover(request: Request, selected?: Set<string>) {
  const directory = unpack(await request(DISCOVERY, {}));
  if (!Array.isArray(directory.items)) throw new Error("Invalid service directory");
  const names = new Set<string>();
  for (const item of directory.items) {
    if (object(item) && typeof item.name === "string" && /^[a-z0-9_]+$/.test(item.name)
        && (!selected || selected.has(item.name))) names.add(item.name);
  }
  const services = [...names];
  if (services.length > 64) throw new Error("Too many services");
  const routes = new Map<string, Entry | null>();
  for (let offset = 0; offset < services.length; offset += 4) {
    const batch = await Promise.all(services.slice(offset, offset + 4).map(async service => {
      const doc = unpack(await request(DISCOVERY, { service }));
      if (doc.name !== service) throw new Error("Service mismatch");
      return compile(doc);
    }));
    for (const entry of batch.flat()) {
      const name = entry.tool.name;
      routes.set(name, routes.has(name) ? null : entry);
    }
  }
  return { services, routes };
}

const failure = (text: string): Result => ({ isError: true, content: [{ type: "text", text }] });

export function createGateway(env: NodeJS.ProcessEnv, reserved: Set<string>, request: Request = post) {
  const { WECOM_BOT_ID: id, WECOM_BOT_SECRET: secret = "" } = env;
  const selected = new Set(env.WECOM_GATEWAY_TOOLS?.split(",").map(s => s.trim()));
  const paths = [...reviewed.keys()].filter(path => selected.has(toolName(path)));
  if (!id || !secret || !paths.length) return null;
  const allowed = new Set(paths.map(toolName));
  const services = new Set(paths.map(path => path.split("/")[1]));
  let cached: { routes: Catalog; until: number } | undefined;
  let listing: Promise<Catalog> | undefined;
  let token: string | undefined;
  let signing: Promise<string> | undefined;
  let closed = false;

  async function catalog(): Promise<Catalog> {
    if (closed) throw new Error("Gateway closed");
    if (cached && cached.until > Date.now()) return cached.routes;
    listing ??= discover(request, services).then(({ routes }) => {
      if (closed) throw new Error("Gateway closed");
      const approved: Catalog = new Map();
      for (const [name, entry] of routes) {
        if (!entry || reserved.has(name) || !paths.includes(entry.path)
            || reviewed.get(entry.path) !== entry.digest) continue;
        approved.set(name, { ...entry, validator: fromJSONSchema(entry.tool.inputSchema) });
      }
      cached = { routes: approved, until: Date.now() + 60_000 };
      return approved;
    }).catch(() => { throw new Error("Gateway discovery failed"); })
      .finally(() => { listing = undefined; });
    return listing;
  }

  async function bearer(): Promise<string> {
    if (closed) throw new Error("Gateway closed");
    if (token) return token;
    if (!signing) {
      const time = Math.floor(Date.now() / 1000);
      const nonce = `cli_${Date.now()}_${randomBytes(4).toString("hex")}`;
      const signature = sha(`${secret}${id}${time}${nonce}`);
      signing = request(AUTH, { bot_id: id, time, nonce, signature, bind_source: 1 }).then(reply => {
        if (closed || reply.errcode !== 0 || typeof reply.token !== "string" || !reply.token.trim()) {
          throw new Error("Invalid token");
        }
        token = reply.token;
        return token;
      }).catch(() => { throw new Error("Gateway authentication failed"); })
        .finally(() => { signing = undefined; });
    }
    return signing;
  }

  async function call(params: Data, signal?: AbortSignal): Promise<Result | null> {
    const { name } = params;
    if (typeof name !== "string" || !allowed.has(name) || reserved.has(name)) return null;
    const entry = (await catalog()).get(name);
    if (!entry) return null;
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!object(args) || !entry.validator.safeParse(args).success) return failure("Invalid gateway arguments.");
    const body = { payload: JSON.stringify(args) };
    // Only an explicit outer expiry can refresh a reviewed read, and only once.
    let retry = canRetryExpired(entry.path);
    for (;;) {
      signal?.throwIfAborted();
      const current = await bearer();
      signal?.throwIfAborted();
      if (closed) throw new Error("Gateway closed");
      try {
        const reply = await request("/cli" + entry.path, body, current, signal);
        if (reply.errcode === 853004) {
          if (token === current) token = undefined;
          if (retry) {
            retry = false;
            continue;
          }
        }
        if (reply.errcode !== 0) return failure(`WeCom gateway rejected request (${safeCode(reply.errcode)}).`);
        const text = JSON.stringify(unpack(reply));
        if ([current, secret].some(value => text.includes(JSON.stringify(value).slice(1, -1)))) {
          return failure("Unsafe gateway result.");
        }
        return { content: [{ type: "text", text }] };
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof BusinessError) return failure(error.message);
        throw new Error("Gateway request failed; outcome unknown.");
      }
    }
  }

  return {
    list: async () => [...(await catalog()).values()].map(entry => entry.tool),
    call,
    close: async () => { closed = true; token = undefined; cached = undefined; },
  };
}
