import assert from "node:assert/strict";
import test from "node:test";
import { gitea } from "../src/api";
import { handle } from "../src/server";

const pr = { repo: "demo/project", number: 7 };
async function call(name: string, args: object, api?: () => ReturnType<typeof gitea>) {
  const result = await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, api);
  assert.ok(result && "result" in result);
  return result.result as { structuredContent?: unknown; isError?: boolean; content: { text: string }[] };
}

test("offline follow tools never open an upstream client", async () => {
  let calls = 0;
  const offline = () => { calls++; throw new Error(); };
  assert.deepEqual((await call("follow_list", {}, offline)).structuredContent,
    { version: 1, templates: [{ name: "pr", target: "OWNER/REPO#NUMBER" }] });
  const common = { arguments: pr, policy: "coalesced", delivery: "poll", retire_on_terminal: true };
  assert.deepEqual((await call("follow_expand", { template: "pr", target: "demo/project#7" }, offline)).structuredContent,
    { version: 1, subscriptions: [
      { ...common, event_name: "gitea.pr.activity", quiet_window_ms: 60_000, max_hold_ms: 180_000 },
      { ...common, event_name: "gitea.pr.checks_settled" },
    ] });
  for (const target of ["../repo#1", "a/b#0", "a/b#1.2", "a/b#9007199254740992", "a/b/c#3"]) {
    assert.ok((await call("follow_expand", { template: "pr", target }, offline)).isError);
  }
  assert.equal(calls, 0);
});

test("invalid cursors are parameter errors, not transient poll failures", async () => {
  const result = await handle({ jsonrpc: "2.0", id: 2, method: "events/poll",
    params: { name: "gitea.pr.activity", arguments: pr, cursor: "invalid" } },
    () => gitea({ GITEA_URL: "https://example.test" }, async () => { throw new Error(); }));
  assert.ok(result && "error" in result);
  assert.equal(result.error.code, -32602);
});

test("deny insecure origins and writes by default; never retry unknown outcomes", async () => {
  assert.throws(() => gitea({ GITEA_URL: "http://example.test" }));
  const env = { GITEA_URL: "https://example.test/git/", GITEA_TOKEN: "fake" };
  let count = 0;
  const request = async (url: unknown, init?: RequestInit) => {
    count++;
    assert.equal(url, "https://example.test/git/api/v1/repos/demo/project/issues/7/comments");
    assert.equal(init?.redirect, "error");
    throw new Error("sensitive upstream message");
  };
  const args = { ...pr, body: "test" };
  const denied = await call("add_comment", args, () => gitea(env, request));
  assert.match(denied.content[0].text, /rejected/);
  assert.equal(count, 0);
  const unknown = await call("add_comment", args, () => gitea({ ...env, GITEA_ALLOW_COMMENTS: "true" }, request));
  assert.match(unknown.content[0].text, /unknown/);
  assert.doesNotMatch(JSON.stringify(unknown), /sensitive|fake/);
  assert.equal(count, 1);
});
