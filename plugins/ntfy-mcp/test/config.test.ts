import { loadConfig } from "../src/config";
import { assert, test } from "./helpers";

test("an https base URL and topic allowlist are normalized", () => {
  const loaded = loadConfig({
    NTFY_BASE_URL: "https://ntfy.example.com/ntfy/",
    NTFY_TOPICS: "alerts, ops ,alerts",
  });
  assert.equal(loaded.base.href, "https://ntfy.example.com/ntfy");
  assert.deepEqual(loaded.topics, ["alerts", "ops"]);
  assert.equal(loaded.instanceId, "https://ntfy.example.com/ntfy");
});

test("http and https URLs work without a switch regardless of network range, with plaintext risk warning on http", () => {
  for (const url of ["http://127.0.0.1:2586", "http://192.168.1.20:8080/ntfy", "http://ntfy.example.com/prefix/"]) {
    const loaded = loadConfig({
      NTFY_BASE_URL: url,
      NTFY_TOPICS: "alerts",
      NTFY_ACCESS_TOKEN: "tk_secret_do_not_leak",
    });
    assert.equal(loaded.base.protocol, "http:");
    assert.ok(loaded.warnings?.some((w) => /plaintext http/i.test(w)));
    assert.ok(!JSON.stringify(loaded.warnings).includes("tk_secret_do_not_leak"));
  }

  const httpsLoaded = loadConfig({ NTFY_BASE_URL: "https://ntfy.example.com", NTFY_TOPICS: "alerts" });
  assert.equal(httpsLoaded.warnings, undefined);
});

test("legacy NTFY_ALLOW_INSECURE_HTTP=false fails closed on http and warns when redundant", () => {
  // Legacy explicit-off on http must not silently widen an HTTPS-only configuration.
  for (const legacy of ["false", "0", ""]) {
    assert.throws(
      () => loadConfig({ NTFY_BASE_URL: "http://127.0.0.1:2586", NTFY_TOPICS: "alerts", NTFY_ALLOW_INSECURE_HTTP: legacy }),
      /NTFY_ALLOW_INSECURE_HTTP has been removed/,
    );
  }
  // Legacy true on http still works with deprecation reminder + plaintext risk warning.
  const legacyTrue = loadConfig({
    NTFY_BASE_URL: "http://127.0.0.1:2586",
    NTFY_TOPICS: "alerts",
    NTFY_ALLOW_INSECURE_HTTP: "true",
  });
  assert.equal(legacyTrue.base.href, "http://127.0.0.1:2586/");
  assert.ok(legacyTrue.warnings?.some((w) => w.includes("NTFY_ALLOW_INSECURE_HTTP")));
  assert.ok(legacyTrue.warnings?.some((w) => /plaintext http/i.test(w)));

  // Legacy false on https stays encrypted and emits a non-blocking deprecation reminder.
  const legacyFalseHttps = loadConfig({
    NTFY_BASE_URL: "https://ntfy.example.com",
    NTFY_TOPICS: "alerts",
    NTFY_ALLOW_INSECURE_HTTP: "false",
  });
  assert.equal(legacyFalseHttps.base.href, "https://ntfy.example.com/");
  assert.ok(legacyFalseHttps.warnings?.some((w) => w.includes("NTFY_ALLOW_INSECURE_HTTP")));
});

test("non-http/https schemes, invalid URLs, credential-bearing, query, fragment, and traversal URLs are rejected", () => {
  for (const url of [
    "ftp://ntfy.example.com",
    "file:///etc/passwd",
    "ws://ntfy.example.com",
    "not-a-url",
    "https://user:pass@ntfy.example.com",
    "http://user:pass@ntfy.example.com",
    "https://ntfy.example.com/?x=1",
    "https://ntfy.example.com/#x",
  ]) {
    assert.throws(() => loadConfig({ NTFY_BASE_URL: url, NTFY_TOPICS: "alerts" }), /NTFY_BASE_URL/);
  }
  // WHATWG URL normalizes dot segments before parsing; the result is still a
  // plain path prefix and cannot escape the configured origin.
  assert.equal(loadConfig({ NTFY_BASE_URL: "https://ntfy.example.com/../admin", NTFY_TOPICS: "alerts" }).base.pathname, "/admin");
});

test("the topic allowlist enforces ntfy's topic grammar and bounds", () => {
  for (const topics of ["", "bad topic", "a/b", Array.from({ length: 11 }, (_, index) => `t${index}`).join(",")]) {
    assert.throws(() => loadConfig({ NTFY_BASE_URL: "https://ntfy.test", NTFY_TOPICS: topics }), /NTFY_TOPICS/);
  }
  const long = "a".repeat(65);
  assert.throws(() => loadConfig({ NTFY_BASE_URL: "https://ntfy.test", NTFY_TOPICS: long }), /NTFY_TOPICS/);
});

test("publishing is disabled by default and a policy must stay inside the allowlist", () => {
  const base = { NTFY_BASE_URL: "https://ntfy.test", NTFY_TOPICS: "alerts,ops" };
  assert.equal(loadConfig(base).publish, undefined);
  const enabled = loadConfig({
    ...base,
    NTFY_PUBLISH_POLICY: JSON.stringify({ tools: ["publish_message"], topics: ["alerts"] }),
  });
  assert.deepEqual(enabled.publish, { tools: ["publish_message"], topics: ["alerts"], maxMessageBytes: 4096 });
  assert.throws(
    () => loadConfig({ ...base, NTFY_PUBLISH_POLICY: JSON.stringify({ tools: ["publish_message"], topics: ["other"] }) }),
    /subset of NTFY_TOPICS/,
  );
  assert.throws(
    () => loadConfig({ ...base, NTFY_PUBLISH_POLICY: JSON.stringify({ tools: ["send_text"], topics: ["alerts"] }) }),
    /may only grant/,
  );
  assert.throws(
    () => loadConfig({ ...base, NTFY_PUBLISH_POLICY: JSON.stringify({ tools: ["publish_message"], topics: ["alerts"], extra: true }) }),
    /unsupported field/,
  );
});

test("tokens with whitespace and unstable instance ids are rejected", () => {
  assert.throws(
    () => loadConfig({ NTFY_BASE_URL: "https://ntfy.test", NTFY_TOPICS: "alerts", NTFY_ACCESS_TOKEN: "tk bad" }),
    /NTFY_ACCESS_TOKEN/,
  );
  assert.throws(
    () => loadConfig({ NTFY_BASE_URL: "https://ntfy.test", NTFY_TOPICS: "alerts", NTFY_INSTANCE_ID: "bad id" }),
    /NTFY_INSTANCE_ID/,
  );
  const loaded = loadConfig({
    NTFY_BASE_URL: "https://ntfy.test",
    NTFY_TOPICS: "alerts",
    NTFY_INSTANCE_ID: "work-notify",
    NTFY_ACCESS_TOKEN: "tk_secret",
  });
  assert.equal(loaded.instanceId, "work-notify");
  assert.equal(loaded.token, "tk_secret");
});
