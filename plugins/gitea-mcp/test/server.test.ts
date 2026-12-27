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

test("deny insecure origins; allow comments with valid token without switch; never retry unknown outcomes", async () => {
  assert.throws(() => gitea({ GITEA_URL: "http://example.test" }));
  const args = { ...pr, body: "test" };

  // Missing token fails explicitly with zero upstream requests.
  let count = 0;
  const missingToken = await call("add_comment", args, () => gitea({ GITEA_URL: "https://example.test/git/" }, async () => {
    count++;
    return new Response("{}", { status: 201 });
  }));
  assert.equal(missingToken.isError, true);
  assert.match(missingToken.content[0].text, /rejected.*GITEA_TOKEN/i);
  assert.equal(count, 0);

  // Valid token posts directly without GITEA_ALLOW_COMMENTS.
  const env = { GITEA_URL: "https://example.test/git/", GITEA_TOKEN: "synthetic-gitea-secret" };
  const ok = await call("add_comment", args, () => gitea(env, async (url, init) => {
    count++;
    assert.equal(url, "https://example.test/git/api/v1/repos/demo/project/issues/7/comments");
    assert.equal(init?.redirect, "error");
    assert.equal((init?.headers as Record<string, string>).Authorization, "token synthetic-gitea-secret");
    return new Response(JSON.stringify({ id: 42 }), { status: 201, headers: { "content-type": "application/json" } });
  }));
  assert.equal(ok.isError, undefined);
  assert.deepEqual(ok.structuredContent, { status: "sent", commentId: 42 });
  assert.equal(count, 1);

  // Server 403 rejection fails explicitly with rejected outcome and zero retries.
  count = 0;
  const forbidden = await call("add_comment", args, () => gitea(env, async () => {
    count++;
    return new Response(JSON.stringify({ message: "forbidden" }), { status: 403 });
  }));
  assert.equal(forbidden.isError, true);
  assert.match(forbidden.content[0].text, /rejected/);
  assert.doesNotMatch(JSON.stringify(forbidden), /synthetic-gitea-secret/);
  assert.equal(count, 1);

  // Transport/unknown failure is never automatically retried and stays sanitized.
  count = 0;
  const unknown = await call("add_comment", args, () => gitea(env, async () => {
    count++;
    throw new Error("sensitive upstream message synthetic-gitea-secret");
  }));
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /unknown/);
  assert.doesNotMatch(JSON.stringify(unknown), /sensitive|synthetic-gitea-secret/);
  assert.equal(count, 1);
});

test("legacy GITEA_ALLOW_COMMENTS emits actionable migration diagnostics and keeps tools/list consistent", async () => {
  const args = { ...pr, body: "test" };
  const baseEnv = { GITEA_URL: "https://example.test/git/", GITEA_TOKEN: "synthetic-gitea-secret" };

  // Legacy false/non-true fails closed on both tools/list and tools/call without silently widening writes.
  for (const legacyValue of ["false", "0", ""]) {
    const logs: string[] = [];
    const legacyEnv = { ...baseEnv, GITEA_ALLOW_COMMENTS: legacyValue };
    const listed = await handle({ jsonrpc: "2.0", id: 10, method: "tools/list" }, undefined, legacyEnv, (m) => logs.push(m));
    assert.ok(listed && "result" in listed);
    const toolNames = ((listed.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    assert.ok(!toolNames.includes("add_comment"));
    assert.ok(toolNames.includes("get_pull_request"));
    assert.ok(logs.some((line) => line.includes("GITEA_ALLOW_COMMENTS") && !line.includes("synthetic-gitea-secret")));

    let writeAttempts = 0;
    const blocked = await handle(
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "add_comment", arguments: args } },
      () => gitea(legacyEnv, async () => { writeAttempts++; return new Response("{}", { status: 201 }); }),
      legacyEnv,
      (m) => logs.push(m),
    );
    assert.ok(blocked && "result" in blocked);
    const callResult = blocked.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(callResult.isError, true);
    assert.match(callResult.content[0].text, /GITEA_ALLOW_COMMENTS/);
    assert.doesNotMatch(JSON.stringify(callResult), /synthetic-gitea-secret/);
    assert.equal(writeAttempts, 0);
  }

  // Legacy true continues to work and emits a non-blocking deprecation notice.
  const trueLogs: string[] = [];
  const trueEnv = { ...baseEnv, GITEA_ALLOW_COMMENTS: "true" };
  const listedTrue = await handle({ jsonrpc: "2.0", id: 12, method: "tools/list" }, undefined, trueEnv, (m) => trueLogs.push(m));
  assert.ok(listedTrue && "result" in listedTrue);
  assert.ok(((listedTrue.result as { tools: Array<{ name: string }> }).tools).some((t) => t.name === "add_comment"));
  assert.ok(trueLogs.some((line) => line.includes("GITEA_ALLOW_COMMENTS") && line.includes("removed")));

  const sent = await handle(
    { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "add_comment", arguments: args } },
    () => gitea(trueEnv, async () => new Response(JSON.stringify({ id: 9 }), { status: 201 }), (m) => trueLogs.push(m)),
    trueEnv,
    (m) => trueLogs.push(m),
  );
  assert.ok(sent && "result" in sent);
  assert.deepEqual((sent.result as { structuredContent?: unknown }).structuredContent, { status: "sent", commentId: 9 });
});
