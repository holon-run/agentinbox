import { XMLValidator } from "fast-xml-parser";
import { detectFeed, parseFeed } from "feedsmith";
import { FeedError } from "./feed_http";
import { cleanText, digest } from "./shared";

export type FeedFormat = "rss" | "atom" | "json";

export interface FeedEntry {
  /** Stable identity chosen by the fallback chain in `entryId`. */
  id: string;
  title?: string;
  link?: string;
  published?: string;
  updated?: string;
  summary?: string;
}

export interface FeedDocument {
  format: FeedFormat;
  title?: string;
  entries: FeedEntry[];
}

const MAX_ENTRIES = 5_000;
const MAX_ID_LENGTH = 2048;
const JSON_FEED_VERSION = /^https:\/\/jsonfeed\.org\/version\/1(?:\.1)?$/u;
const DTD = /<!DOCTYPE|<!ENTITY/iu;
const HTML_DOCUMENT = /<!doctype\s+html|<html[\s>]/iu;
const XML_ENCODING = /<\?xml[^>]*?encoding\s*=\s*["']([A-Za-z0-9][A-Za-z0-9._-]*)["']/iu;
const CHARSET_PARAM = /;\s*charset\s*=\s*["']?([A-Za-z0-9][A-Za-z0-9._-]*)/iu;

interface Item {
  format: FeedFormat;
  /** Identity of the containing feed, used only by the content-digest fallback. */
  feedId: string;
  record: Record<string, unknown>;
}

/**
 * Turn a fetched body into normalized entries. Every failure is explicit: an
 * HTML page, a DTD, malformed XML, an unsupported version, or an unrecognizable
 * document is an error, never an empty feed.
 */
export function parseFeedDocument(bytes: Buffer, contentType: string | null): FeedDocument {
  const params = (contentType ?? "").toLowerCase();
  const mime = params.split(";")[0].trim();
  const text = decodeBody(bytes, params, mime);
  // An HTML error page is reported as such, even when it opens with its own doctype.
  if (mime === "text/html" || mime === "application/xhtml+xml" || /^\uFEFF?\s*<!doctype\s+html/iu.test(text)) {
    throw new FeedError("feed URL returned an HTML page instead of a feed.");
  }
  if (DTD.test(text)) {
    throw new FeedError("feed contains a DTD declaration, which is not allowed.");
  }
  let format: string | undefined;
  try {
    format = detectFeed(text);
  } catch {
    format = undefined;
  }
  if (format === "rdf") {
    throw new FeedError("RDF (RSS 1.0) feeds are not supported; use the RSS 2.0 or Atom URL.");
  }
  const isJsonType = isJson(mime);
  // A JSON-typed response is reported through the JSON path so a broken body gets an exact error.
  if (format === "json" || (format === undefined && isJsonType)) return build(jsonItems(text), "json");
  if (format === "rss" || format === "atom") return build(xmlItems(text, format), format);
  if (HTML_DOCUMENT.test(text.slice(0, 2048))) {
    throw new FeedError("feed URL returned an HTML page instead of a feed.");
  }
  throw new FeedError("feed response is not a recognizable RSS, Atom, or JSON Feed document.");
}

function isJson(mime: string): boolean {
  return mime === "application/feed+json" || mime === "application/json" || mime.endsWith("+json");
}

function decodeBody(bytes: Buffer, params: string, mime: string): string {
  // A UTF-16 document cannot be read by the byte-oriented declaration sniff, so its BOM decides first.
  const bom = !isJson(mime) && bytes.length >= 2 ? utf16Bom(bytes[0], bytes[1]) : undefined;
  const label = isJson(mime)
    ? undefined
    : (bom ?? CHARSET_PARAM.exec(params)?.[1] ?? XML_ENCODING.exec(bytes.subarray(0, 512).toString("latin1"))?.[1]);
  try {
    // `fatal` makes invalid byte sequences an error instead of silent U+FFFD replacement.
    return new TextDecoder(label ?? "utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    const unknown = error instanceof RangeError;
    throw new FeedError(unknown && label ? `feed declares an unsupported charset '${label}'.` : "feed body is not valid text in its declared charset.");
  }
}

function utf16Bom(first: number, second: number): string | undefined {
  if (first === 0xff && second === 0xfe) return "utf-16le";
  if (first === 0xfe && second === 0xff) return "utf-16be";
  return undefined;
}

function limit(count: number): void {
  if (count > MAX_ENTRIES) throw new FeedError("feed exceeds the entry limit.");
}

function jsonItems(source: string): { items: Item[]; title?: string } {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new FeedError("feed response is not valid JSON.");
  }
  const feed = record(value, "Feed document");
  if (typeof feed.version !== "string" || !JSON_FEED_VERSION.test(feed.version)) {
    throw new FeedError("feed response is not a JSON Feed 1.x document (missing or unsupported 'version').");
  }
  if (!Array.isArray(feed.items)) {
    throw new FeedError("JSON Feed is missing its required 'items' array.");
  }
  limit(feed.items.length);
  const feedId = text(feed.feed_url ?? feed.home_page_url ?? feed.title) ?? "";
  return {
    title: cleanText(text(feed.title), 256),
    items: feed.items.map((item, index) => ({ format: "json", feedId, record: record(item, `Feed entry ${index + 1}`) })),
  };
}

function xmlItems(source: string, format: "rss" | "atom"): { items: Item[]; title?: string } {
  if (XMLValidator.validate(source) !== true) {
    throw new FeedError("feed is not well-formed XML.");
  }
  let parsed: ReturnType<typeof parseFeed>;
  try {
    parsed = parseFeed(source);
  } catch {
    throw new FeedError("feed XML could not be parsed as RSS or Atom.");
  }
  if (parsed.format !== "rss" && parsed.format !== "atom") {
    throw new FeedError("feed response is not a recognizable RSS or Atom document.");
  }
  const feedRecord = parsed.feed as unknown as Record<string, unknown>;
  const rawItems = parsed.format === "rss" ? feedRecord.items : feedRecord.entries;
  if (rawItems !== undefined && !Array.isArray(rawItems)) throw new FeedError("feed entries are not a list.");
  const list = (rawItems as unknown[] | undefined) ?? [];
  limit(list.length);
  const feedId = text(parsed.format === "rss" ? feedRecord.link : feedRecord.id) ?? "";
  return {
    title: cleanText(text(feedRecord.title), 256),
    items: list.map((item, index) => ({
      format: parsed.format,
      feedId,
      record: record(item, `Feed entry ${index + 1}`),
    })),
  };
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new FeedError(`${what} is not an object.`);
  }
  return value as Record<string, unknown>;
}

/** RSS values are strings; Atom text constructs and RSS GUIDs are `{ value }` objects. */
function text(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return text((value as Record<string, unknown>).value);
  }
  return undefined;
}

function alternateLink(record: Record<string, unknown>): string | undefined {
  const links = record.links;
  if (!Array.isArray(links)) return undefined;
  for (const link of links) {
    if (!link || typeof link !== "object" || Array.isArray(link)) continue;
    const entry = link as Record<string, unknown>;
    if (entry.rel === undefined || entry.rel === "alternate") return text(entry.href);
  }
  return undefined;
}

function rawLink(item: Item): string | undefined {
  if (item.format === "atom") return text(alternateLink(item.record));
  return text(item.record.link ?? item.record.url);
}

function clip(value: string): string {
  return value.length > MAX_ID_LENGTH ? `sha256:${digest(value)}` : value;
}

/**
 * Identity fallback chain: GUID / Atom id / JSON id, then the entry link, then
 * a deterministic digest of the entry's own content. Position and timestamps
 * are never used as identity.
 */
function entryId(item: Item): string {
  const explicit = item.format === "rss" ? text(item.record.guid) : text(item.record.id);
  if (explicit) return clip(explicit);
  const link = rawLink(item);
  if (link) return clip(link);
  const record = item.record;
  return `sha256:${digest(JSON.stringify([
    item.format,
    item.feedId,
    text(record.title),
    link,
    text(record.description ?? record.summary ?? record.content ?? record.content_text ?? record.content_html),
  ]))}`;
}

function safeLink(item: Item): string | undefined {
  const raw = rawLink(item);
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password && url.href.length <= 2048
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

function iso(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  const time = Date.parse(raw);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function build(source: { items: Item[]; title?: string }, format: FeedFormat): FeedDocument {
  return {
    format,
    ...(source.title !== undefined ? { title: source.title } : {}),
    entries: source.items.map((item) => {
      const record = item.record;
      const title = cleanText(plain(text(record.title)), 512);
      const link = safeLink(item);
      const published = iso(record.pubDate ?? record.published ?? record.date_published);
      const updated = iso(record.updated ?? record.date_modified);
      const summary = plain(record.description ?? record.summary ?? record.content ?? record.content_text ?? record.content_html);
      return {
        id: entryId(item),
        ...(title !== undefined ? { title } : {}),
        ...(link !== undefined ? { link } : {}),
        ...(published !== undefined ? { published } : {}),
        ...(updated !== undefined ? { updated } : {}),
        ...(summary !== undefined ? { summary } : {}),
      };
    }),
  };
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  hellip: "…", mdash: "—", ndash: "–", copy: "©", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“",
};

/** Reduce embedded HTML or plain text to bounded plain text. Nothing is fetched. */
export function plain(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  const stripped = raw
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, " ")
    .replace(/<!--[\s\S]*?-->/gu, " ")
    // Block-level markup separates text; inline markup such as <b> does not introduce spaces.
    .replace(/<\/?(?:p|div|br|li|tr|td|th|h[1-6]|blockquote|pre|section|article|table|ul|ol|dd|dt|hr)\b[^>]*>/giu, " ")
    .replace(/<[^>]*>/gu, "");
  const decoded = stripped.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/giu, (whole: string, entity: string) => {
    if (entity[0] === "#") {
      const code = entity[1].toLowerCase() === "x" ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? whole;
  });
  return cleanText(decoded.replace(/[\t \u00a0]+/gu, " "), 2000, true);
}
