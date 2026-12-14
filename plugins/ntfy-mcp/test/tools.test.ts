import { callNtfyTool, listNtfyTools } from "../src/tools";
import { config, assert, json, test, transport } from "./helpers";

const POLICY = { tools: ["publish_message"], topics: ["alerts"], maxMessageBytes: 4096 };

function enabled() {
  return config({ publish: POLICY });
}

test("the publish tool is only advertised when the host grants it", () => {
  assert.deepEqual(listNtfyTools(undefined), []);
  const tools = listNtfyTools(POLICY);
  assert.deepEqual(tools.map((tool) => tool.name), ["publish_message"]);
  assert.deepEqual(tools[0].inputSchema.required, ["topic", "message"]);
});

test("publish_message posts the documented JSON payload and returns the message id", async () => {
  const fake = transport(
    [
      {
        match: (url, init) => url.pathname === "/" && init.method === "POST",
        respond: () => json({ id: "bb", time: 1_700_000_000, event: "message", topic: "alerts" }),
      },
    ],
    { token: "tk_secret" },
  );
  const result = await callNtfyTool(fake.api, enabled(), "publish_message", {
    topic: "alerts",
    message: "hello",
    title: "Deploy",
    priority: 4,
    tags: ["warning"],
    cache: false,
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    topic: "alerts",
    messageId: "bb",
    time: "2023-11-14T22:13:20.000Z",
  });
  const request = fake.requests[0];
  assert.deepEqual(JSON.parse(String(request.init.body)), {
    topic: "alerts",
    message: "hello",
    title: "Deploy",
    priority: 4,
    tags: ["warning"],
    cache: "no",
  });
  const headers = request.init.headers as Record<string, string>;
  assert.equal(headers.authorization, "Bearer tk_secret");
  assert.equal(headers["content-type"], "application/json");
});

test("publishing outside the host-authorized topic subset is a protocol error", async () => {
  const fake = transport([]);
  await assert.rejects(
    () => callNtfyTool(fake.api, enabled(), "publish_message", { topic: "other", message: "hi" }),
    /host-authorized publish topics/,
  );
  await assert.rejects(
    () => callNtfyTool(fake.api, config(), "publish_message", { topic: "alerts", message: "hi" }),
    /not enabled by the host/,
  );
  await assert.rejects(
    () => callNtfyTool(fake.api, enabled(), "send_message", { topic: "alerts", message: "hi" }),
    /Unknown tool/,
  );
});

test("message size, title, and tag validation stay local", async () => {
  const fake = transport([]);
  const call = (args: Record<string, unknown>) => callNtfyTool(fake.api, enabled(), "publish_message", args);
  await assert.rejects(() => call({ topic: "alerts", message: "x".repeat(4097) }), /host publish limit/);
  await assert.rejects(() => call({ topic: "alerts", message: "hi", title: "bad\nline" }), /title must be/);
  await assert.rejects(() => call({ topic: "alerts", message: "hi", tags: ["bad tag"] }), /tags must be/);
  await assert.rejects(() => call({ topic: "alerts", message: "hi", priority: 6 }), /priority must be/);
  assert.equal(fake.requests.length, 0);
});

test("upstream publish failures become tool errors", async () => {
  const limited = transport([{ match: () => true, respond: () => json({ error: "rate" }, 429) }]);
  const retry = await callNtfyTool(limited.api, enabled(), "publish_message", { topic: "alerts", message: "hi" });
  assert.equal(retry.isError, true);
  assert.match(retry.content[0].text, /rate limited/);

  const denied = transport([{ match: () => true, respond: () => json({ error: "denied" }, 401) }]);
  const unauthorized = await callNtfyTool(denied.api, enabled(), "publish_message", { topic: "alerts", message: "hi" });
  assert.equal(unauthorized.isError, true);
  assert.match(unauthorized.content[0].text, /NTFY_ACCESS_TOKEN/);
});
