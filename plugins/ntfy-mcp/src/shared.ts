import { createHash } from "node:crypto";
import { Json, JsonRpcError, JsonRpcRequest, PluginRpcError } from "./contract";

export function asRecord(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "Expected a JSON object.");
  }
  return value as Json;
}

export function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  return request.jsonrpc === "2.0" && typeof request.method === "string";
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function intOption(value: unknown, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, `${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

export function fields(value: unknown, keys: readonly string[]): Json {
  const obj = asRecord(value);
  if (Object.keys(obj).some((key) => !keys.includes(key))) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "Unsupported argument.");
  }
  return obj;
}

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

const unsafe = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

function trimBrokenSurrogate(value: string): string {
  return value.replace(/[\uD800-\uDBFF]$/u, "");
}

/** Bound untrusted publisher text and strip control/bidi characters. */
export function cleanText(value: unknown, max: number, keepLines = false): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value
    .replace(/\r\n?/gu, "\n")
    .replace(unsafe, (char) => (keepLines && (char === "\n" || char === "\t") ? char : " "))
    .trim();
  return normalized ? trimBrokenSurrogate(normalized.slice(0, max)) : undefined;
}

export function oneLine(value: string, max: number): string {
  return trimBrokenSurrogate(value.replace(/\s+/gu, " ").trim().slice(0, max));
}

/**
 * Accept an https base URL, plus http only when the host explicitly allows a
 * trusted local instance. Credentials, query strings, fragments, and dot
 * segments are rejected so the request URL cannot be repurposed.
 */
export function secureBaseUrl(input: string, allowHttp: boolean): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "NTFY_BASE_URL is not a valid URL.");
  }
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
    throw new PluginRpcError(
      JsonRpcError.InvalidParams,
      "NTFY_BASE_URL must use HTTPS; set NTFY_ALLOW_INSECURE_HTTP=true only for a trusted local instance.",
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "NTFY_BASE_URL must not contain credentials, a query, or a fragment.");
  }
  const rawPath = url.pathname.replace(/\/+$/u, "");
  const segments = rawPath.split("/").slice(1);
  if (segments.some((segment) => segment === "." || segment === ".." || !/^[A-Za-z0-9._~-]+$/u.test(segment))) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "NTFY_BASE_URL path must be a plain path prefix.");
  }
  url.pathname = rawPath;
  return url;
}
