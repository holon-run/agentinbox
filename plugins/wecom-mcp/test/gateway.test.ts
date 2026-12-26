import assert from "node:assert/strict";
import test from "node:test";
import { canRetryExpired, compile, createGateway } from "../src/gateway";
import pins from "../src/gateway-pins.json";

type Data = Record<string, unknown>;
const name = "message_aibot_sessions_list";
const env = { WECOM_BOT_ID: "fixture", WECOM_BOT_SECRET: "fixture-secret", WECOM_GATEWAY_TOOLS: name };
const wrap = (result: Data) => ({ errcode: 0, results_json: JSON.stringify({ result: JSON.stringify(result) }) });
const method = {
  path: "/message/aibot/sessions/list", http_method: "POST", request: { $ref: "ListReq" },
  description: "获取智能机器人最近的会话列表，按最后一条消息时间倒序返回最多 20 个会话",
};
const doc = {
  name: "message",
  resources: { sessions: { methods: { list: method } } },
  schemas: { ListReq: {
    type: "object", properties: {},
    description: "无入参：固定返回最近的最多 20 个会话，不支持分页与过滤\n群聊会话会先做有效性校验：群已解散 / 已封禁 / 全员群已关闭 / 机器人已被移出群聊的会话不返回",
  } },
};

function mock(catalog: Data = doc, replies: (Data | Error)[] = [], reserved = new Set<string>()) {
  const calls: string[] = [];
  const gateway = createGateway(env, reserved, async (path, body, token) => {
    calls.push(path);
    if (path === "/cli/service/discovery") {
      assert.equal(token, undefined);
      if (body.service) assert.equal(body.service, "message");
      return wrap(body.service ? catalog : { items: [{ name: "message" }, { name: "doc" }] });
    }
    if (path === "/cgi-bin/aibot/cli/get_cli_config") {
      assert.equal(token, undefined);
      assert.equal(body.bot_id, env.WECOM_BOT_ID);
      assert.match(String(body.signature), /^[0-9a-f]{64}$/);
      assert.ok(!JSON.stringify(body).includes(env.WECOM_BOT_SECRET));
      return { errcode: 0, token: "fixture-token" };
    }
    assert.equal(path, "/cli/message/aibot/sessions/list");
    assert.equal(token, "fixture-token");
    assert.deepEqual(body, { payload: "{}" });
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply ?? wrap({ sessions: [] });
  });
  assert.ok(gateway);
  return { gateway, calls };
}

test("gateway needs credentials and explicitly named reviewed tools", () => {
  assert.equal(Object.keys(pins).length, 101);
  assert.equal(compile(doc)[0].digest, pins["/message/aibot/sessions/list"]);
  for (const value of [undefined, "", "*", "message_*", "unreviewed"]) {
    assert.equal(createGateway({ ...env, WECOM_GATEWAY_TOOLS: value }, new Set()), null);
  }
  assert.equal(createGateway({ ...env, WECOM_BOT_SECRET: "" }, new Set()), null);
  assert.equal(createGateway({ ...env, WECOM_BOT_ID: "" }, new Set()), null);
});

test("recursive schema stays finite, foreign refs and paths never used", () => {
  const d = structuredClone(doc);
  const properties = { items: { type: "array", items: { $ref: "ListReq" } } };
  d.schemas.ListReq.properties = properties;
  assert.deepEqual(structuredClone(compile(d)[0].tool.inputSchema.$defs), {
    ListReq: { ...d.schemas.ListReq, properties: { items: { type: "array", items: { $ref: "#/$defs/ListReq" } } } },
  });
  properties.items.items.$ref = "https://example.invalid/";
  assert.throws(() => compile(d));
  d.resources.sessions.methods.list.path = "/message/../other";
  assert.deepEqual(compile(d), []);
});

test("schema or description drift, naming collisions and reserved names fail closed", async () => {
  const changed = structuredClone(doc);
  changed.schemas.ListReq.properties = { extra: { type: "string" } };
  const renamed = structuredClone(doc);
  renamed.resources.sessions.methods.list.description = "unreviewed";
  const duplicate = { ...doc, methods: { other: { ...method, path: "/message/aibot_sessions/list" } } };
  for (const { gateway, calls } of [mock(changed), mock(renamed), mock(duplicate), mock(doc, [], new Set([name]))]) {
    assert.deepEqual(await gateway.list(), []);
    assert.equal(await gateway.call({ name }), null);
    assert.equal(calls.length, 2);
  }
});

test("only reviewed arguments reach the gateway, list and auth are single-flight", async () => {
  const { gateway, calls } = mock();
  const lists = await Promise.all([gateway.list(), gateway.list()]);
  for (const list of lists) assert.deepEqual(list.map(t => t.name), [name]);
  assert.equal(await gateway.call({ name: "message_send" }), null);
  const invalid = await gateway.call({ name, arguments: { path: "/message/send" } });
  assert.equal(invalid?.isError, true);
  assert.equal(calls.length, 2);
  const results = await Promise.all([gateway.call({ name }), gateway.call({ name, arguments: {} })]);
  for (const result of results) {
    assert.ok(result);
    assert.deepEqual(JSON.parse(result.content[0].text), { sessions: [] });
  }
  assert.equal(calls.length, 5);
  await gateway.close();
  await assert.rejects(gateway.list());
});

test("writes, downloads and unreviewed reads cannot be replayed", () => {
  assert.ok(canRetryExpired(method.path));
  for (const path of ["/message/send", "/doc/create", "/disk/files/download", "/other/list"]) {
    assert.equal(canRetryExpired(path), false);
  }
});

test("only explicit expiry refreshes once; other failures do not leak or replay", async () => {
  const expired = { errcode: 853004, errmsg: "fixture-secret" };
  const { gateway, calls } = mock(doc, [expired, expired, { errcode: 42, errmsg: "fixture-token" }, new Error("fixture-secret")]);
  const failure = await gateway.call({ name });
  assert.equal(failure?.isError, true);
  assert.doesNotMatch(JSON.stringify(failure), /fixture/);
  assert.equal(calls.length, 6);
  const denied = await gateway.call({ name });
  assert.ok(denied?.isError);
  assert.match(denied.content[0].text, /42/);
  assert.doesNotMatch(JSON.stringify(denied), /fixture/);
  await assert.rejects(gateway.call({ name }), { message: "Gateway request failed; outcome unknown." });
  assert.equal(calls.length, 9);
});

test("nested business failures expose only numeric codes and never trigger a replay", async () => {
  const { gateway, calls } = mock(doc, [
    { errcode: 0, results_json: { error: { code: 853004, message: "fixture-token" } } },
    wrap({ errcode: 42, errmsg: "fixture-secret" }),
    wrap({ error: "fixture-secret" }),
  ]);
  for (const code of ["853004", "42", "unknown"]) {
    const response = await gateway.call({ name });
    assert.ok(response?.isError);
    assert.ok(response.content[0].text.includes(`(${code})`));
    assert.doesNotMatch(JSON.stringify(response), /fixture/);
  }
  assert.equal(calls.length, 6);
});

test("even successful responses cannot echo the token or secret", async () => {
  const { gateway } = mock(doc, [wrap({ text: "fixture-token" }), wrap({ nested: ["fixture-secret"] })]);
  for (let i = 0; i < 2; i++) {
    const result = await gateway.call({ name });
    assert.ok(result?.isError);
    assert.doesNotMatch(JSON.stringify(result), /fixture/);
  }
});

test("aborted call does not sign or dispatch", async () => {
  const { gateway, calls } = mock();
  await assert.rejects(gateway.call({ name }, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(calls.length, 2);
});
