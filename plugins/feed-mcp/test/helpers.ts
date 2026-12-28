import assert from "node:assert/strict";
import test from "node:test";
import { Config } from "../src/config";
import { FetchImpl, FeedApi } from "../src/feed_http";
import { FeedEntry, FeedFormat } from "../src/feed_parse";

export const NOW = Date.parse("2026-12-28T12:00:00Z");

export function configFor(entries: Record<string, string> = { news: "https://feeds.test/news.xml" }): Config {
  const sources = new Map<string, URL>();
  for (const [alias, url] of Object.entries(entries)) sources.set(alias, new URL(url));
  return { sources };
}

export function rss(items: Array<Partial<FeedEntry> & { guid?: string }>, title = "News"): string {
  const body = items.map((item) => [
    "<item>",
    item.title !== undefined ? `<title>${item.title}</title>` : "",
    item.link !== undefined ? `<link>${item.link}</link>` : "",
    item.guid !== undefined ? `<guid isPermaLink="false">${item.guid}</guid>` : "",
    item.published !== undefined ? `<pubDate>${new Date(item.published).toUTCString()}</pubDate>` : "",
    item.summary !== undefined ? `<description><![CDATA[${item.summary}]]></description>` : "",
    "</item>",
  ].join("")).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${title}</title><link>https://example.test/</link><description>d</description>${body}</channel></rss>`;
}

export function atom(entries: Array<{ id: string; title?: string; href?: string; published?: string; updated?: string; summary?: string }>): string {
  const body = entries.map((entry) => [
    "<entry>",
    `<id>${entry.id}</id>`,
    entry.title !== undefined ? `<title type="html">${entry.title}</title>` : "",
    entry.href !== undefined ? `<link rel="alternate" href="${entry.href}"/>` : "",
    entry.published !== undefined ? `<published>${entry.published}</published>` : "",
    `<updated>${entry.updated ?? entry.published ?? "2026-01-01T00:00:00Z"}</updated>`,
    entry.summary !== undefined ? `<summary>${entry.summary}</summary>` : "",
    "</entry>",
  ].join("")).join("");
  return `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title><id>urn:uuid:feed</id><updated>2026-01-01T00:00:00Z</updated>${body}</feed>`;
}

export function jsonFeed(items: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ version: "https://jsonfeed.org/version/1.1", title: "JSON", ...extra, items });
}

export interface Served {
  status?: number;
  headers?: Record<string, string>;
  body: string | Buffer;
}

export type Router = (url: URL, init: RequestInit) => Served | Promise<Served>;

/** In-process transport: no sockets, records every request. */
export function transport(router: Router): { api: FeedApi; calls: Array<{ url: URL; init: RequestInit }> } {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    calls.push({ url, init });
    const served = await router(url, init);
    const headers = new Headers(served.headers ?? {});
    const status = served.status ?? 200;
    // Null-body statuses reject any non-null body in the Response constructor.
    const body = (status === 204 || status === 205 || status === 304) ? null : served.body;
    return new Response(body, { status, headers });
  };
  return { api: new FeedApi({ fetchImpl }), calls };
}

export function document(body: string, headers: Record<string, string> = {}): Served {
  return { status: 200, headers: { "content-type": "application/rss+xml", ...headers }, body };
}

export function items(count: number, start = 1, format: FeedFormat = "rss"): string {
  const list = Array.from({ length: count }, (_, index) => {
    const number = start + index;
    return format === "json"
      ? { id: `https://example.test/${number}`, url: `https://example.test/${number}`, title: `Item ${number}` }
      : { guid: `tag:${number}`, title: `Item ${number}`, link: `https://example.test/${number}` };
  });
  return format === "json" ? jsonFeed(list) : format === "atom" ? atom(list.map((item) => ({ id: item.guid!, title: item.title }))) : rss(list);
}

export { test, assert };
