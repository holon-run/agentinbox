import { FeedError } from "../src/feed_http";
import { parseFeedDocument, plain } from "../src/feed_parse";
import { assert, test } from "./helpers";
import { atom, items, jsonFeed, rss } from "./helpers";

function parseError(body: string | Buffer, type = "application/rss+xml"): FeedError {
  try {
    parseFeedDocument(Buffer.isBuffer(body) ? body : Buffer.from(body), type);
  } catch (error) {
    assert.ok(error instanceof FeedError, `expected FeedError, got ${String(error)}`);
    return error as FeedError;
  }
  throw new Error("expected parseFeedDocument to fail");
}

test("RSS entries keep GUID identity and bounded plain-text content", () => {
  const feed = parseFeedDocument(Buffer.from(rss([
    { guid: "tag:1", title: "A &amp; B", link: "https://example.test/a", published: "2026-01-02T03:04:05Z", summary: "<p>Hi <b>there</b> &amp; welcome</p><script>x()</script>" },
    { guid: "https://example.test/b", title: "Permalink GUID", link: "https://example.test/b" },
  ])), "application/rss+xml; charset=utf-8");
  assert.equal(feed.format, "rss");
  assert.equal(feed.title, "News");
  assert.equal(feed.entries[0].id, "tag:1");
  assert.equal(feed.entries[0].title, "A & B");
  assert.equal(feed.entries[0].published, "2026-01-02T03:04:05.000Z");
  assert.equal(feed.entries[0].summary, "Hi there & welcome");
  assert.equal(feed.entries[1].id, "https://example.test/b");
});

test("RSS without GUID falls back to the link, then to a content digest", () => {
  const feed = parseFeedDocument(Buffer.from(rss([
    { title: "No guid", link: "https://example.test/noguid" },
    { title: "Neither", summary: "only text" },
    { title: "Neither", summary: "only text" },
  ])), "application/rss+xml");
  assert.equal(feed.entries[0].id, "https://example.test/noguid");
  assert.match(feed.entries[1].id, /^sha256:/u);
  assert.equal(feed.entries[1].id, feed.entries[2].id, "identical content yields the same fallback identity");
  const reordered = parseFeedDocument(Buffer.from(rss([
    { title: "Neither", summary: "only text" },
    { title: "No guid", link: "https://example.test/noguid" },
  ])), "application/rss+xml");
  assert.equal(reordered.entries[0].id, feed.entries[1].id, "fallback identity does not depend on position");
});

test("Atom entries use the entry id and the alternate link", () => {
  const feed = parseFeedDocument(Buffer.from(atom([
    { id: "urn:uuid:1", title: "E&lt;b&gt;1&lt;/b&gt;", href: "https://example.test/e1", published: "2026-01-02T03:04:05Z", updated: "2026-01-03T00:00:00Z", summary: "s" },
  ])), "application/atom+xml");
  assert.equal(feed.format, "atom");
  assert.equal(feed.entries[0].id, "urn:uuid:1");
  assert.equal(feed.entries[0].title, "E1");
  assert.equal(feed.entries[0].link, "https://example.test/e1");
  assert.equal(feed.entries[0].published, "2026-01-02T03:04:05.000Z");
  assert.equal(feed.entries[0].updated, "2026-01-03T00:00:00.000Z");
});

test("JSON Feed 1.x entries are normalized", () => {
  const feed = parseFeedDocument(Buffer.from(jsonFeed([
    { id: "https://example.test/j1", url: "https://example.test/j1", title: "J1", content_html: "<p>c</p>", date_published: "2026-02-03T04:05:06Z" },
    { title: "No id", url: "https://example.test/j2" },
    { title: "Nothing" },
  ], { version: "https://jsonfeed.org/version/1" })), "application/feed+json");
  assert.equal(feed.format, "json");
  assert.deepEqual(feed.entries.map((entry) => entry.id), ["https://example.test/j1", "https://example.test/j2", feed.entries[2].id]);
  assert.match(feed.entries[2].id, /^sha256:/u);
  assert.equal(feed.entries[0].summary, "c");
  assert.equal(feed.entries[0].published, "2026-02-03T04:05:06.000Z");
});

test("non-http and malformed links are dropped rather than trusted", () => {
  const feed = parseFeedDocument(Buffer.from(rss([
    { guid: "1", title: "js", link: "javascript:alert(1)" },
    { guid: "2", title: "file", link: "file:///etc/passwd" },
    { guid: "3", title: "relative", link: "/path" },
    { guid: "4", title: "creds", link: "https://u:p@example.test/x" },
    { guid: "5", title: "ok", link: "https://example.test/ok" },
  ])), "application/rss+xml");
  assert.deepEqual(feed.entries.map((entry) => entry.link), [undefined, undefined, undefined, undefined, "https://example.test/ok"]);
});

test("failures are explicit errors, never an empty feed", () => {
  assert.match(parseError("<!DOCTYPE html><html><head><title>Error</title></head><body>404</body></html>", "text/html").message, /HTML page/u);
  assert.match(parseError("<html><body>oops</body></html>", "text/plain").message, /HTML page/u);
  assert.match(parseError("", "application/rss+xml").message, /not a recognizable/u);
  assert.match(parseError("just text", "text/plain").message, /not a recognizable/u);
  assert.match(parseError("<?xml version=\"1.0\"?><foo><bar/></foo>").message, /not a recognizable/u);
  assert.match(parseError("{\"version\":\"https://jsonfeed.org/version/9\"}", "application/feed+json").message, /JSON Feed 1.x/u);
  assert.match(parseError("{\"version\":\"https://jsonfeed.org/version/1.1\"}", "application/feed+json").message, /'items' array/u);
  assert.match(parseError("{not json", "application/feed+json").message, /not valid JSON/u);
  assert.match(parseError("[1,2]", "application/feed+json").message, /Feed document is not an object/u);
});

test("malformed XML is rejected even though the parser library tolerates it", () => {
  const unclosed = items(3).replace("</channel></rss>", "</rss>");
  assert.match(parseError(unclosed).message, /well-formed/u);
  assert.match(parseError('<?xml version="1.0"?><rss version="2.0"></rss>').message, /could not be parsed/u);
  assert.match(parseError(items(2).replace("<item>", "[1,2]"), "text/xml").message, /well-formed|parsed/u);
});

test("DTD declarations are rejected before any parsing", () => {
  const external = items(1).replace("<rss", '<!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><rss').replace("Item 1", "&xxe;");
  const internal = items(1).replace("<rss", '<!DOCTYPE rss [<!ENTITY a "aaaa">]><rss').replace("Item 1", "&a;");
  const legacy = items(1).replace("<rss", '<!DOCTYPE rss PUBLIC "-//Netscape Communications//DTD RSS 0.91//EN" "http://x.test/rss.dtd"><rss');
  for (const body of [external, internal, legacy]) {
    assert.match(parseError(body).message, /DTD/u);
  }
  assert.match(parseError('<?xml version="1.0"?><!DOCTYPE feed><feed xmlns="http://www.w3.org/2005/Atom"/>', "application/atom+xml").message, /DTD/u);
});

test("RDF (RSS 1.0) feeds are reported as unsupported", () => {
  const rdf = '<?xml version="1.0"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/"><channel><title>R</title></channel></rdf:RDF>';
  assert.match(parseError(rdf).message, /RDF \(RSS 1.0\) feeds are not supported/u);
});

test("declared charsets are honored and invalid bytes fail instead of being replaced", () => {
  const latin = Buffer.concat([Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?><rss version="2.0"><channel><title>caf\xe9</title></channel></rss>', "latin1")]);
  assert.equal(parseFeedDocument(latin, "application/rss+xml").title, "café");
  const fromType = Buffer.from('<?xml version="1.0"?><rss version="2.0"><channel><title>caf\xe9</title></channel></rss>', "latin1");
  assert.equal(parseFeedDocument(fromType, "application/rss+xml; charset=iso-8859-1").title, "café");
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(items(1), "utf16le")]);
  assert.equal(parseFeedDocument(utf16, "application/rss+xml").entries.length, 1);
  assert.match(parseError(Buffer.from([0xff, 0xfe, 0xfd]), "application/rss+xml").message, /not valid text/u);
  assert.match(parseError(Buffer.from("x"), "application/rss+xml; charset=no-such-charset").message, /unsupported charset/u);
  const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(items(1))]);
  assert.equal(parseFeedDocument(withBom, "application/rss+xml").entries.length, 1);
});

test("entry count is bounded", () => {
  assert.match(parseError(items(5001)).message, /entry limit/u);
});

test("plain() strips markup and decodes common entities without fetching", () => {
  assert.equal(plain("<p>A &amp; B &#169; &nbsp;&mdash;</p><!-- c --><style>s</style>"), "A & B © —");
  assert.equal(plain(undefined), undefined);
  assert.equal(plain("x".repeat(5000))?.length, 2000);
});
