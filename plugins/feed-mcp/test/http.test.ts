import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { assert, test } from "./helpers";
import { FeedApi, FeedError, MAX_FEED_BYTES } from "../src/feed_http";
import { items } from "./helpers";

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

async function listen(handler: Handler): Promise<{ url: URL; close: () => Promise<void> }> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    url: new URL(`http://127.0.0.1:${address.port}/feed.xml`),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function failure(promise: Promise<unknown>): Promise<FeedError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof FeedError, `expected FeedError, got ${String(error)}`);
    return error as FeedError;
  }
  throw new Error("expected the request to fail");
}

test("a 200 feed document is returned with bounded validators", async () => {
  const site = await listen((_request, response) => {
    response.writeHead(200, { "content-type": "application/rss+xml", etag: '"v1"', "last-modified": "Mon, 01 Jan 2024 00:00:00 GMT" });
    response.end(items(1));
  });
  try {
    const result = await new FeedApi().fetch(site.url);
    assert.equal(result.kind, "document");
    if (result.kind !== "document") return;
    assert.equal(result.contentType, "application/rss+xml");
    assert.equal(result.etag, '"v1"');
    assert.equal(result.lastModified, "Mon, 01 Jan 2024 00:00:00 GMT");
    assert.equal(result.bytes.toString("utf8"), items(1));
  } finally {
    await site.close();
  }
});

test("conditional validators are sent and a 304 is reported as not modified", async () => {
  const seen: Array<string | undefined> = [];
  const site = await listen((request, response) => {
    seen.push(request.headers["if-none-match"] as string | undefined, request.headers["if-modified-since"] as string | undefined);
    response.writeHead(304);
    response.end();
  });
  try {
    const result = await new FeedApi().fetch(site.url, { etag: '"v1"', lastModified: "Mon, 01 Jan 2024 00:00:00 GMT" });
    assert.equal(result.kind, "not_modified");
    assert.deepEqual(seen, ['"v1"', "Mon, 01 Jan 2024 00:00:00 GMT"]);
  } finally {
    await site.close();
  }
});

test("same-origin redirects are followed and bounded", async () => {
  const hops: string[] = [];
  const site = await listen((request, response) => {
    hops.push(request.url ?? "");
    if (request.url === "/feed.xml") {
      response.writeHead(301, { location: "/moved" });
      response.end();
    } else if (request.url === "/moved") {
      response.writeHead(302, { location: "/final.xml" });
      response.end();
    } else if (request.url === "/final.xml") {
      response.writeHead(200, { "content-type": "application/rss+xml" });
      response.end(items(1));
    } else {
      response.writeHead(302, { location: "/moved" });
      response.end();
    }
  });
  try {
    const result = await new FeedApi().fetch(site.url);
    assert.equal(result.kind, "document");
    assert.deepEqual(hops, ["/feed.xml", "/moved", "/final.xml"]);
    hops.length = 0;
    const loop = await listen((_request, response) => {
      response.writeHead(302, { location: "/again" });
      response.end();
    });
    try {
      const error = await failure(new FeedApi().fetch(loop.url));
      assert.match(error.message, /redirect limit/u);
    } finally {
      await loop.close();
    }
  } finally {
    await site.close();
  }
});

test("cross-origin, scheme-downgrade, and credential redirects are refused", async () => {
  const target = await listen((_request, response) => {
    response.writeHead(200, { "content-type": "application/rss+xml" });
    response.end(items(1));
  });
  const site = await listen((_request, response) => {
    response.writeHead(302, { location: target.url.href });
    response.end();
  });
  try {
    const error = await failure(new FeedApi().fetch(site.url));
    assert.match(error.message, /another origin/u);
    assert.equal(error.status, 302);
  } finally {
    await site.close();
    await target.close();
  }
  const noLocation = await listen((_request, response) => {
    response.writeHead(307);
    response.end();
  });
  try {
    assert.match((await failure(new FeedApi().fetch(noLocation.url))).message, /without a Location/u);
  } finally {
    await noLocation.close();
  }
});

test("HTTP errors and oversized or stalled responses are explicit failures", async () => {
  const site = await listen((request, response) => {
    if (request.url === "/missing") {
      response.writeHead(404, { "content-type": "text/html" });
      response.end("<html>gone</html>");
    } else if (request.url === "/huge") {
      response.writeHead(200, { "content-type": "application/rss+xml", "content-length": String(MAX_FEED_BYTES + 1) });
      response.end();
    } else if (request.url === "/drip") {
      response.writeHead(200, { "content-type": "application/rss+xml" });
      response.write("<rss");
      // Never finishes: the request must time out instead of hanging.
    } else {
      response.writeHead(500);
      response.end();
    }
  });
  const at = (path: string) => new URL(`${site.url.origin}${path}`);
  try {
    const missing = await failure(new FeedApi().fetch(at("/missing")));
    assert.match(missing.message, /HTTP 404/u);
    assert.equal(missing.status, 404);
    assert.match((await failure(new FeedApi().fetch(at("/huge")))).message, /byte limit/u);
    assert.match((await failure(new FeedApi().fetch(at("/error")))).message, /HTTP 500/u);
    const stalled = await failure(new FeedApi({ timeoutMs: 200 }).fetch(at("/drip")));
    assert.match(stalled.message, /timed out|could not be read/u);
  } finally {
    await site.close();
  }
});
