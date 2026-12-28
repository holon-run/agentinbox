import { ALLOW_INSECURE_ENV, FEED_SOURCES_ENV, loadConfig, scopeFor } from "../src/config";
import { JsonRpcError, PluginRpcError } from "../src/contract";
import { assert, test } from "./helpers";

function invalid(env: NodeJS.ProcessEnv): PluginRpcError {
  try {
    loadConfig(env);
  } catch (error) {
    assert.ok(error instanceof PluginRpcError, `expected PluginRpcError, got ${String(error)}`);
    return error as PluginRpcError;
  }
  throw new Error("expected loadConfig to fail");
}

test("FEED_SOURCES is required and must be a JSON object", () => {
  assert.equal(invalid({}).code, JsonRpcError.InvalidParams);
  assert.match(invalid({ [FEED_SOURCES_ENV]: "" }).message, /FEED_SOURCES/u);
  assert.match(invalid({ [FEED_SOURCES_ENV]: "{" }).message, /not valid JSON/u);
  assert.match(invalid({ [FEED_SOURCES_ENV]: "[]" }).message, /JSON object/u);
});

test("aliases and URLs are validated without echoing the URL", () => {
  const bad = (sources: unknown) => invalid({ [FEED_SOURCES_ENV]: JSON.stringify(sources) }).message;
  assert.match(bad({}), /between 1 and 50/u);
  assert.match(bad({ "bad alias!": "https://e.test/feed" }), /alias 'bad alias!'/u);
  assert.match(bad({ a: "ftp://e.test/feed" }), /HTTP or HTTPS/u);
  assert.match(bad({ a: "not a url" }), /not a valid URL/u);
  assert.match(bad({ a: "https://user:secret@e.test/feed" }), /must not embed credentials/u);
  const tooMany = Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`s${index}`, `https://e.test/${index}`]));
  assert.match(bad(tooMany), /between 1 and 50/u);
  for (const message of ["not a url", "https://user:secret@e.test/feed"].map((url) => bad({ a: url }))) {
    assert.ok(!message.includes("secret"), "credential leaked into the error");
  }
});

test("plaintext http requires an explicit opt-in and then warns", () => {
  const sources = JSON.stringify({ a: "http://e.test/feed" });
  assert.match(invalid({ [FEED_SOURCES_ENV]: sources }).message, /FEED_ALLOW_INSECURE_HTTP=true/u);
  assert.match(invalid({ [FEED_SOURCES_ENV]: sources, [ALLOW_INSECURE_ENV]: "1" }).message, /FEED_ALLOW_INSECURE_HTTP=true/u);
  const allowed = loadConfig({ [FEED_SOURCES_ENV]: sources, [ALLOW_INSECURE_ENV]: "true" });
  assert.equal(allowed.sources.get("a")?.protocol, "http:");
  assert.equal(allowed.warnings?.length, 1);
  assert.match(allowed.warnings?.[0] ?? "", /plaintext/u);
});

test("URLs are normalized and fragments dropped; https sources load without warnings", () => {
  const loaded = loadConfig({
    [FEED_SOURCES_ENV]: JSON.stringify({ "Blog.v2_x-1": "HTTPS://E.TEST:443/a/./b?token=abc#frag" }),
  });
  assert.equal(loaded.sources.get("Blog.v2_x-1")?.href, "https://e.test/a/b?token=abc");
  assert.equal(loaded.warnings, undefined);
});

test("the cursor scope binds alias and normalized URL", () => {
  const a = new URL("https://e.test/a");
  assert.equal(scopeFor("x", a), scopeFor("x", new URL("https://e.test/a")));
  assert.notEqual(scopeFor("x", a), scopeFor("y", a));
  assert.notEqual(scopeFor("x", a), scopeFor("x", new URL("https://e.test/b")));
  assert.ok(!scopeFor("x", new URL("https://e.test/a?token=abc")).includes("abc"));
});
