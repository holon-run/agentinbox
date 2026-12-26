import { createFakeApi, jsonResponse, pullRequest, test, assert } from "./helpers";
import { callGithubTool, listGithubTools } from "../src/tools";
import { handleRpcMessage } from "../src/server";

const REPO = "example/playground";

function captureRoute(method: string, pathSuffix: string, body: unknown, captured: Array<Record<string, unknown>>) {
  let lastUrl = "";
  let lastBody: unknown = null;
  return {
    match: (url: string, init?: RequestInit) => {
      const matched = url.includes(pathSuffix) && (init?.method ?? "GET") === method;
      if (matched) {
        lastUrl = url;
        lastBody = initBody(init);
      }
      return matched;
    },
    respond: () => {
      captured.push({ url: lastUrl, body: lastBody });
      return jsonResponse(body, method === "PUT" ? 200 : 201);
    },
  };
}

function initBody(init?: RequestInit): unknown {
  if (!init?.body) {
    return null;
  }
  try {
    return JSON.parse(String(init.body));
  } catch {
    return null;
  }
}

test("tools/list exposes follow templates and the existing GitHub tools", () => {
  const tools = listGithubTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["follow_list", "follow_expand", "get_pull_request", "add_comment", "reply_to_review_comment", "update_issue_state", "merge_pull_request"],
  );
});

test("offline follow template preserves legacy follow-pr defaults", async () => {
  const api = createFakeApi([]);
  assert.deepEqual((await callGithubTool(api, "follow_list", {})).structuredContent,
    { version: 1, templates: [{ name: "pr", target: "OWNER/REPO#NUMBER" }] });
  const plan = await callGithubTool(api, "follow_expand", { template: "pr", target: `${REPO}#55` });
  const common = { arguments: { repo: REPO, number: 55 }, delivery: "poll", policy: "coalesced", retire_on_terminal: true };
  assert.deepEqual(plan.structuredContent, { version: 1, subscriptions: [
    { ...common, event_name: "github.pr.activity", quiet_window_ms: 60_000, max_hold_ms: 180_000 },
    { ...common, event_name: "github.pr.checks_settled" },
  ] });
  for (const target of ["a/b#0", "a/b#1.2", "a/b#9007199254740992", "../b#2", "a/b#1#2"]) {
    assert.ok((await callGithubTool(api, "follow_expand", { template: "pr", target })).isError);
  }
});

test("get_pull_request returns a normalized PR snapshot", async () => {
  const api = createFakeApi([
    { match: (url) => url.endsWith("/pulls/55"), respond: () => jsonResponse(pullRequest()) },
  ]);
  const result = await callGithubTool(api, "get_pull_request", { repo: REPO, number: 55 });
  assert.equal(result.isError, undefined);
  const structured = result.structuredContent as Record<string, unknown>;
  assert.equal(structured.number, 55);
  assert.equal(structured.state, "open");
  assert.equal(structured.headSha, "abcdef1234567890");
  assert.equal(structured.headRepository, "example/playground");
  assert.deepEqual(structured.labels, []);
  assert.ok(result.content[0].text.length > 10);
});

test("add_comment posts to the issues comments endpoint with owner/name split", async () => {
  const captured: Array<Record<string, unknown>> = [];
  const api = createFakeApi([captureRoute("POST", "/issues/55/comments", { id: 1, html_url: "https://github.test/c1" }, captured)]);
  const result = await callGithubTool(api, "add_comment", { repo: REPO, number: 55, body: "hello" });
  assert.equal(result.isError, undefined);
  assert.equal((result.structuredContent as Record<string, unknown>).url, "https://github.test/c1");
  assert.equal(result.structuredContent?.commentId, 1);
  assert.equal(captured.length, 1);
  assert.ok(String(captured[0].url).startsWith("https://api.github.test/repos/example/playground/issues/55/comments"));
  assert.deepEqual(captured[0].body, { body: "hello" });
});

test("reply_to_review_comment posts to the review comment replies endpoint", async () => {
  const captured: Array<Record<string, unknown>> = [];
  const api = createFakeApi([
    captureRoute("POST", "/pulls/55/comments/888/replies", { id: 2, html_url: "https://github.test/r1" }, captured),
  ]);
  const result = await callGithubTool(api, "reply_to_review_comment", { repo: REPO, number: 55, commentId: 888, body: "done" });
  assert.equal(result.structuredContent?.commentId, 2);
  assert.ok(String(captured[0].url).includes("/pulls/55/comments/888/replies"));
  assert.deepEqual(captured[0].body, { body: "done" });
});

test("comment result omits unknown or unsafe IDs", async () => {
  for (const id of [undefined, "123", Number.MAX_SAFE_INTEGER + 1]) {
    const api = createFakeApi([captureRoute("POST", "/issues/55/comments", { id }, [])]);
    const result = await callGithubTool(api, "add_comment", { repo: REPO, number: 55, body: "hello" });
    assert.equal(result.structuredContent?.status, "sent");
    assert.equal(result.structuredContent?.commentId, undefined);
  }
});

test("update_issue_state PATCHes the issue state", async () => {
  const captured: Array<Record<string, unknown>> = [];
  const api = createFakeApi([captureRoute("PATCH", "/issues/55", { state: "closed" }, captured)]);
  await callGithubTool(api, "update_issue_state", { repo: REPO, number: 55, state: "closed" });
  assert.deepEqual(captured[0].body, { state: "closed" });
});

test("merge_pull_request PUTs the merge endpoint with options", async () => {
  const captured: Array<Record<string, unknown>> = [];
  const api = createFakeApi([captureRoute("PUT", "/pulls/55/merge", { merged: true }, captured)]);
  await callGithubTool(api, "merge_pull_request", { repo: REPO, number: 55, mergeMethod: "squash", commitTitle: "t" });
  assert.deepEqual(captured[0].body, { merge_method: "squash", commit_title: "t" });
});

test("GitHub API failures become isError tool results, not protocol errors", async () => {
  const api = createFakeApi([
    { match: (url) => url.endsWith("/pulls/55/merge"), respond: () => jsonResponse({ message: "Pull Request is not mergeable" }, 405) },
  ]);
  const result = await callGithubTool(api, "merge_pull_request", { repo: REPO, number: 55 });
  assert.equal(result.isError, true);
  assert.ok(result.content[0].text.includes("405"));
  assert.ok(result.content[0].text.includes("not mergeable"));
});

test("missing required arguments fail with invalid params through the server", async () => {
  const response = await handleRpcMessage(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "add_comment", arguments: { repo: REPO } } },
    { api: createFakeApi([]) },
  );
  assert.ok(response);
  assert.equal(response.error?.code, -32602);
});

test("tools/call flows through the stdio server dispatcher", async () => {
  const response = await handleRpcMessage(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "get_pull_request", arguments: { repo: REPO, number: 55 } },
    },
    { api: createFakeApi([{ match: (url) => url.endsWith("/pulls/55"), respond: () => jsonResponse(pullRequest()) }]) },
  );
  assert.ok(response);
  const result = response.result as Record<string, unknown>;
  assert.ok(Array.isArray(result.content));
  assert.equal(result.isError, undefined);
});
