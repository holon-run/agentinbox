import { JsonRpcError, PluginRpcError } from "./contract";
import { asRecord, digest } from "./shared";

export const FEED_SOURCES_ENV = "FEED_SOURCES";
export const ALLOW_INSECURE_ENV = "FEED_ALLOW_INSECURE_HTTP";

const MAX_SOURCES = 50;
const MAX_URL_LENGTH = 2048;
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

export interface Config {
  /** Alias -> normalized public feed URL. */
  sources: Map<string, URL>;
  warnings?: string[];
}

function invalid(message: string): PluginRpcError {
  return new PluginRpcError(JsonRpcError.InvalidParams, message);
}

/**
 * Normalize one configured source URL. The fragment is dropped; credentials
 * are rejected. Query strings are kept because public feeds commonly key them.
 */
function sourceUrl(alias: string, raw: unknown, allowInsecure: boolean): { url: URL; warning?: string } {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_URL_LENGTH) {
    throw invalid(`${FEED_SOURCES_ENV}['${alias}'] must be a URL string of at most ${MAX_URL_LENGTH} characters.`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid(`${FEED_SOURCES_ENV}['${alias}'] is not a valid URL.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw invalid(`${FEED_SOURCES_ENV}['${alias}'] must use HTTP or HTTPS.`);
  }
  if (url.username || url.password) {
    throw invalid(`${FEED_SOURCES_ENV}['${alias}'] must not embed credentials.`);
  }
  if (url.href.length > MAX_URL_LENGTH) {
    throw invalid(`${FEED_SOURCES_ENV}['${alias}'] is too long after normalization.`);
  }
  url.hash = "";
  if (url.protocol === "http:") {
    if (!allowInsecure) {
      throw invalid(
        `${FEED_SOURCES_ENV}['${alias}'] uses plaintext http://; set ${ALLOW_INSECURE_ENV}=true to allow it.`,
      );
    }
    return { url, warning: `${FEED_SOURCES_ENV}['${alias}'] uses plaintext http://; feed content is not authenticated.` };
  }
  return { url };
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const raw = env[FEED_SOURCES_ENV];
  if (raw === undefined || raw.trim() === "") {
    throw invalid(`${FEED_SOURCES_ENV} must be a JSON object mapping aliases to public feed URLs.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalid(`${FEED_SOURCES_ENV} is not valid JSON.`);
  }
  const record = asRecord(parsed);
  const aliases = Object.keys(record);
  if (aliases.length === 0 || aliases.length > MAX_SOURCES) {
    throw invalid(`${FEED_SOURCES_ENV} must define between 1 and ${MAX_SOURCES} sources.`);
  }
  const allowInsecure = env[ALLOW_INSECURE_ENV] === "true";
  const sources = new Map<string, URL>();
  const warnings: string[] = [];
  for (const alias of aliases) {
    if (!ALIAS.test(alias)) {
      throw invalid(`${FEED_SOURCES_ENV} alias '${oneLine(alias, 32)}' must match ${ALIAS.source}.`);
    }
    const entry = sourceUrl(alias, record[alias], allowInsecure);
    sources.set(alias, entry.url);
    if (entry.warning) warnings.push(entry.warning);
  }
  return { sources, ...(warnings.length ? { warnings } : {}) };
}

/** A cursor scope binds the alias and the normalized URL, so a cursor is never replayed against another source. */
export function scopeFor(alias: string, url: URL): string {
  return digest(JSON.stringify([alias, url.href]));
}

function oneLine(value: string, max: number): string {
  return value.replace(/\s+/gu, " ").trim().slice(0, max);
}
