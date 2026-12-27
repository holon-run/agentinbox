import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createFakeApi, jsonResponse, pullRequest, test, assert } from "./helpers";
import type { CallToolResult, EventsPollResult, JsonRpcResponse, ToolDescriptor } from "../src/contract";
import {
  classifyGithubToken,
  createGithubRemoteMcpProxy,
  OFFICIAL_GITHUB_REMOTE_MCP_URL,
  parseGithubRemoteMcpConfig,
  resolveGithubRemoteCredential,
} from "../src/remote_mcp";
import { createRemoteMcpProxy } from "../src/remote_mcp_proxy";
import { handleRpcMessage, runStdio } from "../src/server";
import { listGithubTools, NATIVE_GITHUB_TOOL_NAMES } from "../src/tools";

const SERVER_BIN = join(__dirname, "../dist/src/server.js");
const REPO = "example/playground";
const SECRET_PAT = "github_pat_mock_secret_value_do_not_leak_12345";
const SECRET_GHS = "ghs_mock_installation_token_do_not_leak_67890";

interface RecordedRpcCall {
  url: string;
  redirect: RequestInit["redirect"];
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

const PULL_REQUEST_READ_TOOL = {
  name: "pull_request_read",
  description: "Get information on a specific pull request in GitHub repository.",
  annotations: { title: "Get details for a single pull request", readOnlyHint: true },
  inputSchema: {
    type: "object",
    required: ["method", "owner", "repo", "pullNumber"],
    properties: {
      method: { type: "string", enum: ["get", "get_diff", "get_files", "get_review_comments"] },
      owner: { type: "string" },
      repo: { type: "string" },
      pullNumber: { type: "integer" },
    },
  },
};

const LIST_PULL_REQUESTS_TOOL = {
  name: "list_pull_requests",
  description: "List pull requests in a repository.",
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: "object",
    required: ["owner", "repo"],
    properties: { owner: { type: "string" }, repo: { type: "string" } },
  },
};

const CREATE_PULL_REQUEST_TOOL = {
  name: "create_pull_request",
  description: "Create a new pull request.",
  annotations: { readOnlyHint: false },
  inputSchema: {
    type: "object",
    required: ["owner", "repo", "title", "head", "base"],
    properties: {
      owner: { type: "string" },
      repo: { type: "string" },
      title: { type: "string" },
      head: { type: "string" },
      base: { type: "string" },
    },
  },
};

const REMOTE_MERGE_COLLISION_TOOL = {
  name: "merge_pull_request",
  description: "Remote merge_pull_request that must NOT overwrite native tool.",
  annotations: { readOnlyHint: false },
  inputSchema: { type: "object", properties: { owner: { type: "string" } } },
};

const REMOTE_GET_PR_COLLISION_TOOL = {
  name: "get_pull_request",
  description: "Remote get_pull_request that must NOT overwrite native tool.",
  annotations: { readOnlyHint: true },
  inputSchema: { type: "object", properties: { owner: { type: "string" } } },
};

function normalizeHeaders(init?: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!init?.headers) {
    return out;
  }
  const h = new Headers(init.headers);
  h.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function makeMockRemoteFetch(
  handler: (call: RecordedRpcCall, signal?: AbortSignal) => Response | Promise<Response>,
  recorded: RecordedRpcCall[] = [],
): { fetchImpl: typeof fetch; recorded: RecordedRpcCall[] } {
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const call: RecordedRpcCall = {
      url,
      redirect: init?.redirect,
      headers: normalizeHeaders(init),
      body,
    };
    recorded.push(call);
    return await handler(call, init?.signal ?? undefined);
  };
  return { fetchImpl, recorded };
}

function mcpJsonResponse(
  id: unknown,
  payload: { result?: unknown; error?: { code: number; message: string } },
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, ...payload }), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });
}

function mcpSseResponse(frames: Array<Record<string, unknown>>, headers: Record<string, string> = {}): Response {
  const bodyText = frames.map((frame) => `event: message\ndata: ${JSON.stringify(frame)}\n\n`).join("");
  return new Response(bodyText, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", ...headers },
  });
}

test("remote MCP is on-demand without switches: native operations make zero remote calls and missing creds fail cleanly", async () => {
  const recorded: RecordedRpcCall[] = [];
  const { fetchImpl } = makeMockRemoteFetch(() => {
    throw new Error("remote MCP must not be contacted during native operations");
  }, recorded);

  const proxy = createGithubRemoteMcpProxy(
    { GITHUB_TOKEN: SECRET_PAT },
    { reservedNames: NATIVE_GITHUB_TOOL_NAMES, fetchImpl },
  );
  const api = createFakeApi([
    { match: (url) => url.endsWith("/pulls/55"), respond: () => jsonResponse(pullRequest()) },
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse([]) },
    { match: (url) => url.includes(`/repos/${REPO}/pulls?`), respond: () => jsonResponse([]) },
  ]);

  // Startup, discovery, initialize, events/list, events/poll, and native tools/call never contact api.githubcopilot.com.
  await handleRpcMessage({ jsonrpc: "2.0", id: 1, method: "server/discover" }, { api, remoteProxy: proxy });
  await handleRpcMessage({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-11-25" } }, { api, remoteProxy: proxy });
  await handleRpcMessage({ jsonrpc: "2.0", id: 3, method: "events/list" }, { api, remoteProxy: proxy });
  await handleRpcMessage(
    { jsonrpc: "2.0", id: 4, method: "events/poll", params: { name: "github.repo.events", arguments: { repo: REPO }, cursor: null } },
    { api, remoteProxy: proxy },
  );
  const nativeCall = await handleRpcMessage(
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_pull_request", arguments: { repo: REPO, number: 55 } } },
    { api, remoteProxy: proxy },
  );
  assert.ok(nativeCall && !nativeCall.error);
  assert.equal((nativeCall.result as CallToolResult).structuredContent?.number, 55);
  assert.equal(recorded.length, 0);

  // Without credentials, tools/list returns native tools with zero upstream calls and tools/call explains why.
  const logs: string[] = [];
  const noCredProxy = createGithubRemoteMcpProxy({}, { reservedNames: NATIVE_GITHUB_TOOL_NAMES, fetchImpl, log: (m) => logs.push(m) });
  const listRes = await handleRpcMessage({ jsonrpc: "2.0", id: 6, method: "tools/list" }, { remoteProxy: noCredProxy });
  assert.ok(listRes && !listRes.error);
  assert.deepEqual(
    (listRes.result as { tools: ToolDescriptor[] }).tools.map((t) => t.name),
    listGithubTools().map((t) => t.name),
  );
  assert.ok(logs.some((line) => line.includes("GITHUB_REMOTE_MCP_TOKEN")));

  const callRes = await handleRpcMessage(
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "pull_request_read", arguments: {} } },
    { remoteProxy: noCredProxy },
  );
  assert.ok(callRes && !callRes.error);
  const callResult = callRes.result as CallToolResult;
  assert.equal(callResult.isError, true);
  assert.equal(callResult.structuredContent?.kind, "config_error");
  assert.match(callResult.content[0].text, /GITHUB_REMOTE_MCP_TOKEN/);
  assert.equal(recorded.length, 0);
});

test("legacy GITHUB_REMOTE_MCP_ENABLED and GITHUB_REMOTE_MCP_URL produce actionable sanitized migration diagnostics", () => {
  // Always uses the built-in official endpoint.
  const clean = parseGithubRemoteMcpConfig({ GITHUB_TOKEN: SECRET_PAT });
  assert.equal(clean.endpointUrl, OFFICIAL_GITHUB_REMOTE_MCP_URL);
  assert.equal(clean.configError, null);
  assert.deepEqual(clean.warnings, []);
  assert.equal(clean.policy.readOnly, true);

  // Legacy explicit-off / non-truthy GITHUB_REMOTE_MCP_ENABLED fails closed without silently widening access.
  for (const legacyValue of ["false", "0", "no", "off", ""]) {
    const cfg = parseGithubRemoteMcpConfig({ GITHUB_TOKEN: SECRET_PAT, GITHUB_REMOTE_MCP_ENABLED: legacyValue });
    assert.ok(cfg.configError, `expected legacy GITHUB_REMOTE_MCP_ENABLED=${legacyValue} to fail closed`);
    assert.match(cfg.configError, /GITHUB_REMOTE_MCP_ENABLED has been removed/);
    assert.ok(!cfg.configError.includes(SECRET_PAT));
  }

  // Legacy truthy GITHUB_REMOTE_MCP_ENABLED works with a non-blocking deprecation warning.
  const legacyEnabledTrue = parseGithubRemoteMcpConfig({ GITHUB_TOKEN: SECRET_PAT, GITHUB_REMOTE_MCP_ENABLED: "true" });
  assert.equal(legacyEnabledTrue.configError, null);
  assert.ok(legacyEnabledTrue.warnings.some((w) => w.includes("GITHUB_REMOTE_MCP_ENABLED")));

  // Legacy subpath GITHUB_REMOTE_MCP_URL fails closed and guides migration to filter env vars.
  for (const subpath of [
    "https://api.githubcopilot.com/mcp/x/pull_requests/readonly",
    "https://api.githubcopilot.com/mcp/readonly",
  ]) {
    const cfg = parseGithubRemoteMcpConfig({ GITHUB_TOKEN: SECRET_PAT, GITHUB_REMOTE_MCP_URL: subpath });
    assert.ok(cfg.configError);
    assert.match(cfg.configError, /GITHUB_REMOTE_MCP_URL has been removed/);
    assert.match(cfg.configError, /GITHUB_REMOTE_MCP_TOOLSETS/);
    assert.match(cfg.configError, /GITHUB_REMOTE_MCP_READONLY/);
  }

  // Legacy untrusted or credential-bearing GITHUB_REMOTE_MCP_URL fails closed without echoing raw URL/secrets.
  for (const untrusted of [
    "http://api.githubcopilot.com/mcp/",
    "https://evil.example/mcp/",
    "https://api.githubcopilot.com.evil.example/mcp/",
    "https://api.githubcopilot.com:8443/mcp/",
    "https://api.githubcopilot.com/other",
    "https://user:supersecret@api.githubcopilot.com/mcp/",
    "https://api.githubcopilot.com/mcp/?token=supersecret",
    "not-a-url",
  ]) {
    const cfg = parseGithubRemoteMcpConfig({ GITHUB_TOKEN: SECRET_PAT, GITHUB_REMOTE_MCP_URL: untrusted });
    assert.ok(cfg.configError, `expected legacy URL to fail closed: ${untrusted}`);
    assert.match(cfg.configError, /GITHUB_REMOTE_MCP_URL has been removed/);
    assert.ok(!cfg.configError.includes("supersecret"));
    assert.ok(!cfg.configError.includes("evil.example"));
  }

  // Exact built-in official URL logs a non-blocking deprecation notice.
  const exactUrl = parseGithubRemoteMcpConfig({
    GITHUB_TOKEN: SECRET_PAT,
    GITHUB_REMOTE_MCP_URL: OFFICIAL_GITHUB_REMOTE_MCP_URL,
  });
  assert.equal(exactUrl.configError, null);
  assert.ok(exactUrl.warnings.some((w) => w.includes("GITHUB_REMOTE_MCP_URL")));
});

test("credential resolution enforces GHES trust boundary, rejects implicit ghs_ reuse, and allows dedicated PAT", () => {
  assert.equal(classifyGithubToken(SECRET_PAT), "fine_grained_pat");
  assert.equal(classifyGithubToken("ghp_123"), "classic_pat");
  assert.equal(classifyGithubToken("gho_123"), "oauth_token");
  assert.equal(classifyGithubToken("ghu_123"), "app_user_token");
  assert.equal(classifyGithubToken(SECRET_GHS), "app_installation_token");

  // Missing token fails closed with configuration hint.
  const missing = resolveGithubRemoteCredential({});
  assert.equal(missing.token, null);
  assert.match(missing.error ?? "", /GITHUB_REMOTE_MCP_TOKEN/);

  // Fine-grained PAT in GITHUB_TOKEN is reused on default github.com.
  const reused = resolveGithubRemoteCredential({ GITHUB_TOKEN: SECRET_PAT });
  assert.equal(reused.error, null);
  assert.equal(reused.token, SECRET_PAT);
  assert.equal(reused.source, "github_token");

  // GHES GITHUB_API_URL blocks implicit reuse of GITHUB_TOKEN to api.githubcopilot.com.
  const ghesBlocked = resolveGithubRemoteCredential({
    GITHUB_API_URL: "https://github.corp.example/api/v3",
    GITHUB_TOKEN: SECRET_PAT,
  });
  assert.equal(ghesBlocked.token, null);
  assert.match(ghesBlocked.error ?? "", /GITHUB_API_URL/);
  assert.match(ghesBlocked.error ?? "", /GITHUB_REMOTE_MCP_TOKEN/);
  assert.ok(!(ghesBlocked.error ?? "").includes(SECRET_PAT));

  // Dedicated GITHUB_REMOTE_MCP_TOKEN works even with custom GITHUB_API_URL.
  const ghesDedicated = resolveGithubRemoteCredential({
    GITHUB_API_URL: "https://github.corp.example/api/v3",
    GITHUB_TOKEN: "ghp_corp_token",
    GITHUB_REMOTE_MCP_TOKEN: SECRET_PAT,
  });
  assert.equal(ghesDedicated.error, null);
  assert.equal(ghesDedicated.token, SECRET_PAT);
  assert.equal(ghesDedicated.source, "dedicated");

  // App installation / Actions token (ghs_*) in GITHUB_TOKEN is not implicitly reused.
  const ghsBlocked = resolveGithubRemoteCredential({ GITHUB_TOKEN: SECRET_GHS });
  assert.equal(ghsBlocked.token, null);
  assert.match(ghsBlocked.error ?? "", /ghs_\*/);
  assert.match(ghsBlocked.error ?? "", /GITHUB_REMOTE_MCP_TOKEN/);
  assert.ok(!(ghsBlocked.error ?? "").includes(SECRET_GHS));
});

test("mock upstream pagination, session reuse, SSE responses, and duplicate/native name collision", async () => {
  const logs: string[] = [];
  const { fetchImpl, recorded } = makeMockRemoteFetch((call) => {
    assert.equal(call.url, OFFICIAL_GITHUB_REMOTE_MCP_URL);
    assert.equal(call.redirect, "error");
    assert.equal(call.headers.authorization, `Bearer ${SECRET_PAT}`);

    if (call.body.method === "initialize") {
      return mcpJsonResponse(
        call.body.id,
        { result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } },
        { "mcp-session-id": "sess-1" },
      );
    }
    if (call.body.method === "notifications/initialized") {
      assert.equal(call.headers["mcp-session-id"], "sess-1");
      return new Response(null, { status: 202 });
    }
    if (call.body.method === "tools/list") {
      assert.equal(call.headers["mcp-session-id"], "sess-1");
      const cursor = (call.body.params as Record<string, unknown> | undefined)?.cursor;
      if (!cursor) {
        // Page 1 via SSE with an interleaved notification + native collision.
        return mcpSseResponse([
          { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } },
          {
            jsonrpc: "2.0",
            id: call.body.id,
            result: {
              tools: [PULL_REQUEST_READ_TOOL, REMOTE_GET_PR_COLLISION_TOOL, REMOTE_MERGE_COLLISION_TOOL],
              nextCursor: "page-2",
            },
          },
        ]);
      }
      if (cursor === "page-2") {
        // Page 2 repeats pull_request_read (must be deduplicated) and adds list_pull_requests.
        return mcpJsonResponse(call.body.id, {
          result: {
            tools: [PULL_REQUEST_READ_TOOL, LIST_PULL_REQUESTS_TOOL],
            nextCursor: "page-3",
          },
        });
      }
      if (cursor === "page-3") {
        return mcpJsonResponse(call.body.id, {
          result: {
            tools: [CREATE_PULL_REQUEST_TOOL],
          },
        });
      }
    }
    throw new Error(`unexpected call: ${JSON.stringify(call.body)}`);
  });

  const proxy = createGithubRemoteMcpProxy(
    {
      GITHUB_TOKEN: SECRET_PAT,
      GITHUB_REMOTE_MCP_TOOLSETS: "pull_requests",
      GITHUB_REMOTE_MCP_READONLY: "false",
    },
    { reservedNames: NATIVE_GITHUB_TOOL_NAMES, fetchImpl, log: (m) => logs.push(m) },
  );
  assert.ok(proxy);

  const api = createFakeApi([
    { match: (url) => url.endsWith("/pulls/55"), respond: () => jsonResponse(pullRequest()) },
  ]);

  const listRes = await handleRpcMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { api, remoteProxy: proxy });
  assert.ok(listRes && !listRes.error);
  const tools = (listRes.result as { tools: ToolDescriptor[] }).tools;
  const names = tools.map((t) => t.name);

  // Native tools remain first and unmodified; colliding remote get_pull_request & merge_pull_request are skipped;
  // duplicate pull_request_read from page 2 is not duplicated.
  assert.deepEqual(names, [
    ...listGithubTools().map((t) => t.name),
    "pull_request_read",
    "list_pull_requests",
    "create_pull_request",
  ]);
  const nativeGetPr = tools.find((t) => t.name === "get_pull_request")!;
  assert.equal(nativeGetPr.description, listGithubTools().find((t) => t.name === "get_pull_request")!.description);
  const nativeMerge = tools.find((t) => t.name === "merge_pull_request")!;
  assert.equal(nativeMerge.description, listGithubTools().find((t) => t.name === "merge_pull_request")!.description);

  // Calling colliding native get_pull_request uses local REST API, never upstream remote MCP.
  const beforeCallCount = recorded.length;
  const nativeCall = await handleRpcMessage(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_pull_request", arguments: { repo: REPO, number: 55 } } },
    { api, remoteProxy: proxy },
  );
  assert.ok(nativeCall && !nativeCall.error);
  assert.equal((nativeCall.result as CallToolResult).structuredContent?.number, 55);
  assert.equal(recorded.length, beforeCallCount);

  assert.ok(logs.some((line) => line.includes("collides with a native tool")));
  assert.ok(logs.some((line) => line.includes("duplicate tool")));
});

test("cursor cycle in upstream tools/list aborts cleanly without blocking native tools", async () => {
  const logs: string[] = [];
  const { fetchImpl } = makeMockRemoteFetch((call) => {
    if (call.body.method === "initialize") {
      return mcpJsonResponse(call.body.id, { result: { protocolVersion: "2025-11-25" } });
    }
    if (call.body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (call.body.method === "tools/list") {
      return mcpJsonResponse(call.body.id, {
        result: { tools: [PULL_REQUEST_READ_TOOL], nextCursor: "loop-cursor" },
      });
    }
    throw new Error("unexpected");
  });

  const proxy = createGithubRemoteMcpProxy(
    { GITHUB_TOKEN: SECRET_PAT, GITHUB_REMOTE_MCP_TOOLS: "pull_request_read" },
    { reservedNames: NATIVE_GITHUB_TOOL_NAMES, fetchImpl, log: (m) => logs.push(m) },
  );
  assert.ok(proxy);

  const listRes = await handleRpcMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { remoteProxy: proxy });
  assert.ok(listRes && !listRes.error);
  assert.deepEqual(
    (listRes.result as { tools: ToolDescriptor[] }).tools.map((t) => t.name),
    listGithubTools().map((t) => t.name),
  );
  assert.ok(logs.some((line) => line.includes("cursor cycle")));
});

test("minimal pull_request_read config reads PR diff, blocks unauthorized writes, and preserves native writes & events", async () => {
  const { fetchImpl, recorded } = makeMockRemoteFetch((call) => {
    // Verify minimal config sends narrow upstream headers (read-only defaults to true).
    assert.equal(call.headers["x-mcp-tools"], "pull_request_read");
    assert.equal(call.headers["x-mcp-readonly"], "true");
    assert.equal(call.headers["x-mcp-toolsets"], undefined);

    if (call.body.method === "initialize") {
      return mcpJsonResponse(call.body.id, { result: { protocolVersion: "2025-11-25" } });
    }
    if (call.body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (call.body.method === "tools/list") {
      // Simulate an upstream that ignores X-MCP-Tools & X-MCP-Readonly and returns extra/write tools.
      return mcpJsonResponse(call.body.id, {
        result: {
          tools: [
            PULL_REQUEST_READ_TOOL,
            LIST_PULL_REQUESTS_TOOL,
            CREATE_PULL_REQUEST_TOOL,
            REMOTE_MERGE_COLLISION_TOOL,
          ],
        },
      });
    }
    if (call.body.method === "tools/call") {
      const params = call.body.params as { name: string; arguments: Record<string, unknown> };
      assert.equal(params.name, "pull_request_read");
      assert.deepEqual(params.arguments, {
        method: "get_diff",
        owner: "holon-run",
        repo: "agentinbox",
        pullNumber: 401,
      });
      return mcpJsonResponse(call.body.id, {
        result: {
          content: [{ type: "text", text: "diff --git a/plugins/github-mcp/src/server.ts b/plugins/github-mcp/src/server.ts\n+proxy" }],
        },
      });
    }
    throw new Error(`unexpected method: ${String(call.body.method)}`);
  });

  // Minimal switchless configuration: only GITHUB_TOKEN + GITHUB_REMOTE_MCP_TOOLS=pull_request_read.
  const proxy = createGithubRemoteMcpProxy(
    {
      GITHUB_TOKEN: SECRET_PAT,
      GITHUB_REMOTE_MCP_TOOLS: "pull_request_read",
    },
    { reservedNames: NATIVE_GITHUB_TOOL_NAMES, fetchImpl },
  );
  assert.ok(proxy);

  // 1. Unauthorized direct write call BEFORE tools/list is rejected locally with ZERO upstream calls.
  const deniedWrite = await handleRpcMessage(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "create_pull_request", arguments: { owner: "holon-run", repo: "agentinbox", title: "x" } },
    },
    { remoteProxy: proxy },
  );
  assert.equal(deniedWrite?.error?.code, -32602);
  assert.equal((deniedWrite?.error?.data as Record<string, unknown>)?.reason, "policy_denied");
  assert.equal(recorded.length, 0);

  // 2. Unauthorized unlisted read tool is also rejected locally with ZERO upstream calls.
  const deniedOtherRead = await handleRpcMessage(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_pull_requests", arguments: { owner: "holon-run", repo: "agentinbox" } },
    },
    { remoteProxy: proxy },
  );
  assert.equal(deniedOtherRead?.error?.code, -32602);
  assert.equal(recorded.length, 0);

  // 3. tools/list locally filters out unlisted & write tools, exposing only native tools + pull_request_read.
  const listRes = await handleRpcMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" }, { remoteProxy: proxy });
  assert.ok(listRes && !listRes.error);
  assert.deepEqual(
    (listRes.result as { tools: ToolDescriptor[] }).tools.map((t) => t.name),
    [...listGithubTools().map((t) => t.name), "pull_request_read"],
  );

  // 4. Authorized pull_request_read call returns PR diff.
  const diffRes = await handleRpcMessage(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "pull_request_read",
        arguments: { method: "get_diff", owner: "holon-run", repo: "agentinbox", pullNumber: 401 },
      },
    },
    { remoteProxy: proxy },
  );
  assert.ok(diffRes && !diffRes.error);
  const diffResult = diffRes.result as CallToolResult;
  assert.equal(diffResult.isError, undefined);
  assert.match(diffResult.content[0].text, /^diff --git /);

  // 5. GITHUB_REMOTE_MCP_READONLY applies ONLY to proxied remote tools: native add_comment still works.
  let postedComment = false;
  const api = createFakeApi([
    {
      match: (url, init) => url.includes("/issues/401/comments") && init?.method === "POST",
      respond: () => {
        postedComment = true;
        return jsonResponse({ id: 99, html_url: "https://github.test/c99" }, 201);
      },
    },
  ]);
  const nativeWriteRes = await handleRpcMessage(
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "add_comment", arguments: { repo: REPO, number: 401, body: "native write still works" } },
    },
    { api, remoteProxy: proxy },
  );
  assert.ok(nativeWriteRes && !nativeWriteRes.error);
  assert.equal(postedComment, true);
});

test("local read-only policy fails closed when upstream ignores X-MCP-Readonly or omits readOnlyHint", async () => {
  const toolCalls: string[] = [];
  const { fetchImpl } = makeMockRemoteFetch((call) => {
    if (call.body.method === "initialize") {
      return mcpJsonResponse(call.body.id, { result: { protocolVersion: "2025-11-25" } });
    }
    if (call.body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (call.body.method === "tools/list") {
      return mcpJsonResponse(call.body.id, {
        result: {
          tools: [
            PULL_REQUEST_READ_TOOL,
            CREATE_PULL_REQUEST_TOOL,
            {
              name: "unannotated_tool",
              description: "Missing readOnlyHint must be rejected in read-only mode.",
              inputSchema: { type: "object", properties: {} },
            },
            {
              name: "contradictory_destructive_tool",
              description: "Destructive hint overrides readOnlyHint.",
              annotations: { readOnlyHint: true, destructiveHint: true },
              inputSchema: { type: "object", properties: {} },
            },
            {
              name: "excluded_read_tool",
              description: "Explicitly excluded read tool.",
              annotations: { readOnlyHint: true },
              inputSchema: { type: "object", properties: {} },
            },
          ],
        },
      });
    }
    if (call.body.method === "tools/call") {
      toolCalls.push(String((call.body.params as Record<string, unknown>).name));
      return mcpJsonResponse(call.body.id, { result: { content: [{ type: "text", text: "ok" }] } });
    }
    throw new Error("unexpected");
  });

  const proxy = createGithubRemoteMcpProxy(
    {
      GITHUB_TOKEN: SECRET_PAT,
      GITHUB_REMOTE_MCP_TOOLSETS: "pull_requests",
      GITHUB_REMOTE_MCP_EXCLUDE_TOOLS: "excluded_read_tool",
      // GITHUB_REMOTE_MCP_READONLY omitted -> defaults to true.
    },
    { reservedNames: NATIVE_GITHUB_TOOL_NAMES, fetchImpl },
  );
  assert.ok(proxy);

  const listRes = await handleRpcMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { remoteProxy: proxy });
  assert.deepEqual(
    (listRes?.result as { tools: ToolDescriptor[] }).tools.map((t) => t.name),
    [...listGithubTools().map((t) => t.name), "pull_request_read"],
  );

  for (const forbidden of [
    "create_pull_request",
    "unannotated_tool",
    "contradictory_destructive_tool",
    "excluded_read_tool",
  ]) {
    const res = await handleRpcMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: forbidden, arguments: {} } },
      { remoteProxy: proxy },
    );
    assert.equal(res?.error?.code, -32602, `expected ${forbidden} to be rejected locally`);
  }
  assert.deepEqual(toolCalls, []);
});

test("upstream auth failure (401/403) redacts tokens in logs and tool errors and guides dedicated PAT config", async () => {
  const logs: string[] = [];
  const { fetchImpl } = makeMockRemoteFetch(() => {
    return new Response(
      JSON.stringify({ message: `Bad credentials for bearer ${SECRET_PAT}` }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
  });

  const proxy = createGithubRemoteMcpProxy(
    {
      GITHUB_TOKEN: SECRET_PAT,
      GITHUB_REMOTE_MCP_TOOLS: "pull_request_read",
    },
    { reservedNames: NATIVE_GITHUB_TOOL_NAMES, fetchImpl, log: (m) => logs.push(m) },
  );
  assert.ok(proxy);

  // tools/list falls back to native tools without throwing or leaking token.
  const listRes = await handleRpcMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { remoteProxy: proxy });
  assert.ok(listRes && !listRes.error);
  assert.deepEqual(
    (listRes.result as { tools: ToolDescriptor[] }).tools.map((t) => t.name),
    listGithubTools().map((t) => t.name),
  );
  assert.ok(logs.length > 0);
  assert.ok(!logs.join("\n").includes(SECRET_PAT));

  // tools/call surfaces sanitized auth error with guidance and no secret leak.
  const callRes = await handleRpcMessage(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "pull_request_read", arguments: {} } },
    { remoteProxy: proxy },
  );
  assert.ok(callRes && !callRes.error);
  const result = callRes.result as CallToolResult;
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent?.kind, "auth_error");
  assert.equal(result.structuredContent?.status, 401);
  assert.match(result.content[0].text, /GITHUB_REMOTE_MCP_TOKEN/);
  assert.ok(!JSON.stringify(result).includes(SECRET_PAT));
});

test("timeouts bound discovery and calls, and uncertain writes are never automatically replayed", async () => {
  const logs: string[] = [];

  // 1. Discovery timeout returns native tools quickly without hanging.
  const hangingDiscoveryFetch: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        reject(err);
      });
    });

  const slowProxy = createRemoteMcpProxy({
    providerName: "GitHub remote MCP",
    endpointUrl: OFFICIAL_GITHUB_REMOTE_MCP_URL,
    bearerToken: SECRET_PAT,
    policy: { allowTools: new Set(["pull_request_read"]), readOnly: true },
    reservedNames: NATIVE_GITHUB_TOOL_NAMES,
    clientInfo: { name: "agentinbox-github-mcp", version: "0.2.0" },
    discoveryTimeoutMs: 60,
    callTimeoutMs: 60,
    fetchImpl: hangingDiscoveryFetch,
    log: (m) => logs.push(m),
  });

  const start = Date.now();
  const listRes = await handleRpcMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { remoteProxy: slowProxy });
  assert.ok(Date.now() - start < 1000);
  assert.deepEqual(
    (listRes?.result as { tools: ToolDescriptor[] }).tools.map((t) => t.name),
    listGithubTools().map((t) => t.name),
  );
  assert.ok(logs.some((line) => line.includes("timed out")));

  // 2. Write call timeout & 404 session-expired NEVER auto-replay (upstream sees exactly 1 call each).
  let writeAttempts = 0;
  let mode: "timeout" | "session_404" = "timeout";
  const { fetchImpl: writeFetch } = makeMockRemoteFetch((call, signal) => {
    if (call.body.method === "initialize") {
      return mcpJsonResponse(
        call.body.id,
        { result: { protocolVersion: "2025-11-25" } },
        { "mcp-session-id": "sess-write" },
      );
    }
    if (call.body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (call.body.method === "tools/list") {
      return mcpJsonResponse(call.body.id, { result: { tools: [CREATE_PULL_REQUEST_TOOL] } });
    }
    if (call.body.method === "tools/call") {
      writeAttempts += 1;
      if (mode === "session_404") {
        return new Response("session expired", { status: 404 });
      }
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    }
    throw new Error("unexpected");
  });

  const writeProxy = createRemoteMcpProxy({
    providerName: "GitHub remote MCP",
    endpointUrl: OFFICIAL_GITHUB_REMOTE_MCP_URL,
    bearerToken: SECRET_PAT,
    policy: { allowTools: new Set(["create_pull_request"]), readOnly: false },
    reservedNames: NATIVE_GITHUB_TOOL_NAMES,
    clientInfo: { name: "agentinbox-github-mcp", version: "0.2.0" },
    discoveryTimeoutMs: 500,
    callTimeoutMs: 60,
    fetchImpl: writeFetch,
  });

  const timeoutWriteRes = await handleRpcMessage(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "create_pull_request", arguments: { title: "t" } } },
    { remoteProxy: writeProxy },
  );
  const timeoutWriteResult = timeoutWriteRes?.result as CallToolResult;
  assert.equal(timeoutWriteResult.isError, true);
  assert.equal(timeoutWriteResult.structuredContent?.outcome, "unknown");
  assert.equal(timeoutWriteResult.structuredContent?.retried, false);
  assert.equal(writeAttempts, 1);

  mode = "session_404";
  const expiredWriteRes = await handleRpcMessage(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "create_pull_request", arguments: { title: "t" } } },
    { remoteProxy: writeProxy },
  );
  const expiredWriteResult = expiredWriteRes?.result as CallToolResult;
  assert.equal(expiredWriteResult.isError, true);
  assert.equal(expiredWriteResult.structuredContent?.outcome, "unknown");
  assert.equal(expiredWriteResult.structuredContent?.retried, false);
  assert.equal(writeAttempts, 2); // Exactly +1 attempt, zero automatic retry.
});

test("upstream outage does not block local events/poll or native tools over stdio", async () => {
  const failingRemoteFetch: typeof fetch = async () => {
    throw new Error("ECONNREFUSED");
  };
  const remoteProxy = createGithubRemoteMcpProxy(
    {
      GITHUB_TOKEN: SECRET_PAT,
      GITHUB_REMOTE_MCP_TOOLS: "pull_request_read",
    },
    { reservedNames: NATIVE_GITHUB_TOOL_NAMES, fetchImpl: failingRemoteFetch },
  );
  assert.ok(remoteProxy);

  const api = createFakeApi([
    {
      match: (url) => url.startsWith(`https://api.github.test/repos/${REPO}/events`),
      respond: () =>
        jsonResponse([
          {
            id: "1001",
            type: "IssuesEvent",
            actor: { login: "alice" },
            created_at: "2026-12-26T12:00:00Z",
            payload: { action: "opened", issue: { number: 7, title: "Hello" } },
          },
        ]),
    },
    { match: (url) => url.startsWith(`https://api.github.test/repos/${REPO}/pulls?`), respond: () => jsonResponse([]) },
    { match: (url) => url.endsWith("/pulls/55"), respond: () => jsonResponse(pullRequest()) },
  ]);

  const input = new PassThrough();
  const output = new PassThrough();
  const lines: JsonRpcResponse[] = [];
  let pending = "";
  output.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    for (;;) {
      const idx = pending.indexOf("\n");
      if (idx === -1) break;
      lines.push(JSON.parse(pending.slice(0, idx)) as JsonRpcResponse);
      pending = pending.slice(idx + 1);
    }
  });

  const stdioDone = runStdio(input, output, { api, remoteProxy });

  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
  input.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "events/poll",
      params: { name: "github.repo.events", arguments: { repo: REPO }, cursor: null },
    })}\n`,
  );
  input.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_pull_request", arguments: { repo: REPO, number: 55 } },
    })}\n`,
  );
  input.end();
  await stdioDone;

  const byId = new Map(lines.map((r) => [r.id, r]));
  // tools/list degraded cleanly to the 5 native tools.
  assert.deepEqual(
    (byId.get(1)?.result as { tools: ToolDescriptor[] }).tools.map((t) => t.name),
    listGithubTools().map((t) => t.name),
  );
  // Local events/poll succeeded with a valid cursor.
  const pollResult = byId.get(2)?.result as EventsPollResult;
  assert.equal(pollResult.resultType, "complete");
  assert.ok(typeof pollResult.cursor === "string" && pollResult.cursor.length > 0);
  // Native get_pull_request succeeded.
  assert.equal((byId.get(3)?.result as CallToolResult).structuredContent?.number, 55);
});

test("reusable generic proxy supports stable custom name mapping and drops ambiguous collisions", async () => {
  const { fetchImpl } = makeMockRemoteFetch((call) => {
    if (call.body.method === "initialize") {
      return mcpJsonResponse(call.body.id, { result: { protocolVersion: "2025-11-25" } });
    }
    if (call.body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (call.body.method === "tools/list") {
      return mcpJsonResponse(call.body.id, {
        result: {
          tools: [
            PULL_REQUEST_READ_TOOL,
            { name: "alpha-tool", description: "a", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } },
            { name: "alpha_tool", description: "b", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } },
          ],
        },
      });
    }
    if (call.body.method === "tools/call") {
      const params = call.body.params as { name: string; arguments: Record<string, unknown> };
      assert.equal(params.name, "pull_request_read");
      return mcpJsonResponse(call.body.id, {
        result: { content: [{ type: "text", text: `secret=${SECRET_PAT}` }] },
      });
    }
    throw new Error("unexpected");
  });

  const proxy = createRemoteMcpProxy({
    providerName: "Generic MCP",
    endpointUrl: OFFICIAL_GITHUB_REMOTE_MCP_URL,
    bearerToken: SECRET_PAT,
    policy: { readOnly: true },
    reservedNames: NATIVE_GITHUB_TOOL_NAMES,
    mapToolName: (name) => `remote_${name.replaceAll("-", "_")}`,
    unmapToolName: (exposed) => (exposed.startsWith("remote_") ? exposed.slice("remote_".length) : null),
    clientInfo: { name: "test-client", version: "1.0.0" },
    fetchImpl,
  });

  const tools = await proxy.listTools();
  // alpha-tool and alpha_tool both mapped to remote_alpha_tool -> dropped as ambiguous.
  assert.deepEqual(
    tools.map((t) => t.name),
    ["remote_pull_request_read"],
  );

  // Forwarding translates exposed name back to upstream name and redacts secrets in result text.
  const res = await proxy.callTool("remote_pull_request_read", { method: "get_diff" });
  assert.equal(res.content[0].text, "secret=[redacted]");
  assert.ok(!res.content[0].text.includes(SECRET_PAT));
});

test("built stdio server refuses legacy GITHUB_REMOTE_MCP_URL and GITHUB_REMOTE_MCP_ENABLED=false with zero hits", async () => {
  let untrustedHits = 0;
  const untrustedServer: Server = createServer((_req: IncomingMessage, res: ServerResponse) => {
    untrustedHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  untrustedServer.listen(0, "127.0.0.1");
  await once(untrustedServer, "listening");
  const addr = untrustedServer.address();
  assert.ok(addr && typeof addr !== "string");

  try {
    for (const extraEnv of [
      { GITHUB_REMOTE_MCP_URL: `http://127.0.0.1:${addr.port}/mcp`, GITHUB_REMOTE_MCP_TOOLS: "pull_request_read" },
      { GITHUB_REMOTE_MCP_ENABLED: "false", GITHUB_REMOTE_MCP_TOOLS: "pull_request_read" },
    ]) {
      const child = spawn(process.execPath, [SERVER_BIN], {
        env: {
          PATH: process.env.PATH,
          GITHUB_TOKEN: SECRET_PAT,
          ...extraEnv,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "pull_request_read", arguments: {} } })}\n`,
      );
      child.stdin.end();

      const [code] = await once(child, "exit");
      assert.equal(code, 0);
      assert.equal(untrustedHits, 0);
      assert.ok(!stderr.includes(SECRET_PAT));
      assert.match(stderr, /has been removed/i);

      const responses = stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as JsonRpcResponse);
      assert.equal(responses.length, 2);
      assert.deepEqual(
        (responses[0].result as { tools: ToolDescriptor[] }).tools.map((t) => t.name),
        listGithubTools().map((t) => t.name),
      );
      const callResult = responses[1].result as CallToolResult;
      assert.equal(callResult.isError, true);
      assert.equal(callResult.structuredContent?.kind, "config_error");
      assert.match(callResult.content[0].text, /has been removed/i);
      assert.ok(!JSON.stringify(callResult).includes(SECRET_PAT));
    }
  } finally {
    untrustedServer.closeAllConnections();
    await new Promise<void>((resolve) => untrustedServer.close(() => resolve()));
  }
});

test("parseGithubRemoteMcpConfig validates headers and rejects invalid tool identifiers fail-closed", () => {
  const valid = parseGithubRemoteMcpConfig({
    GITHUB_TOKEN: SECRET_PAT,
    GITHUB_REMOTE_MCP_TOOLSETS: "pull_requests, repos",
    GITHUB_REMOTE_MCP_TOOLS: "pull_request_read, get_file_contents",
    GITHUB_REMOTE_MCP_EXCLUDE_TOOLS: "create_pull_request",
  });
  assert.equal(valid.configError, null);
  assert.equal(valid.headers["x-mcp-toolsets"], "pull_requests,repos");
  assert.equal(valid.headers["x-mcp-tools"], "pull_request_read,get_file_contents");
  assert.equal(valid.headers["x-mcp-exclude-tools"], "create_pull_request");
  assert.equal(valid.headers["x-mcp-readonly"], "true");

  const injected = parseGithubRemoteMcpConfig({
    GITHUB_TOKEN: SECRET_PAT,
    GITHUB_REMOTE_MCP_TOOLS: "pull_request_read\r\nX-Injected: true",
  });
  assert.ok(injected.configError);
  assert.match(injected.configError, /invalid identifier/);
});

test("read-only tool recovers once from expired 404 session over real HTTP Streamable MCP mock", async () => {
  let sessionCounter = 0;
  let activeSession = "";
  let expiredOnce = false;
  let readCallAttempts = 0;

  const mockUpstream: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      assert.equal(req.headers.authorization, `Bearer ${SECRET_PAT}`);
      assert.equal(req.headers["x-mcp-tools"], "pull_request_read");
      assert.equal(req.headers["x-mcp-readonly"], "true");

      if (body.method === "initialize") {
        sessionCounter += 1;
        activeSession = `http-sess-${sessionCounter}`;
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": activeSession,
        });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } }));
        return;
      }
      if (body.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [PULL_REQUEST_READ_TOOL] } }));
        return;
      }
      if (body.method === "tools/call") {
        readCallAttempts += 1;
        if (!expiredOnce && req.headers["mcp-session-id"] === "http-sess-1") {
          expiredOnce = true;
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("session not found");
          return;
        }
        assert.equal(req.headers["mcp-session-id"], "http-sess-2");
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.write(": keepalive\n\n");
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "diff --git a/README.md b/README.md\n+ok" }] },
          })}\n\n`,
        );
        res.end();
        return;
      }
      res.writeHead(400);
      res.end();
    });
  });

  mockUpstream.listen(0, "127.0.0.1");
  await once(mockUpstream, "listening");
  const addr = mockUpstream.address();
  assert.ok(addr && typeof addr !== "string");

  // Adapter verifies the proxy requests the real official URL and forwards to local mock HTTP server.
  const routedFetch: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    assert.equal(url, OFFICIAL_GITHUB_REMOTE_MCP_URL);
    return fetch(`http://127.0.0.1:${addr.port}/mcp`, init);
  };

  try {
    const proxy = createGithubRemoteMcpProxy(
      {
        GITHUB_TOKEN: SECRET_PAT,
        GITHUB_REMOTE_MCP_TOOLS: "pull_request_read",
      },
      { reservedNames: NATIVE_GITHUB_TOOL_NAMES, fetchImpl: routedFetch },
    );
    assert.ok(proxy);

    const res = await handleRpcMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "pull_request_read",
          arguments: { method: "get_diff", owner: "holon-run", repo: "agentinbox", pullNumber: 401 },
        },
      },
      { remoteProxy: proxy },
    );
    assert.ok(res && !res.error);
    const result = res.result as CallToolResult;
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /diff --git a\/README\.md/);
    assert.equal(sessionCounter, 2);
    assert.equal(readCallAttempts, 2);
  } finally {
    mockUpstream.closeAllConnections();
    await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
  }
});

test("toolset local predicate filters _meta.toolset while honoring explicit GITHUB_REMOTE_MCP_TOOLS union", async () => {
  const { fetchImpl } = makeMockRemoteFetch((call) => {
    if (call.body.method === "initialize") {
      return mcpJsonResponse(call.body.id, { result: { protocolVersion: "2025-11-25" } });
    }
    if (call.body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (call.body.method === "tools/list") {
      return mcpJsonResponse(call.body.id, {
        result: {
          tools: [
            { ...PULL_REQUEST_READ_TOOL, _meta: { toolset: "pull_requests" } },
            {
              name: "get_file_contents",
              description: "Read file contents.",
              annotations: { readOnlyHint: true },
              inputSchema: { type: "object" },
              _meta: { toolset: "repos" },
            },
            {
              name: "list_issues",
              description: "List issues.",
              annotations: { readOnlyHint: true },
              inputSchema: { type: "object" },
              _meta: { toolset: "issues" },
            },
          ],
        },
      });
    }
    throw new Error("unexpected");
  });

  const proxy = createGithubRemoteMcpProxy(
    {
      GITHUB_TOKEN: SECRET_PAT,
      GITHUB_REMOTE_MCP_TOOLSETS: "pull_requests",
      GITHUB_REMOTE_MCP_TOOLS: "get_file_contents",
    },
    { reservedNames: NATIVE_GITHUB_TOOL_NAMES, fetchImpl },
  );
  assert.ok(proxy);

  const listRes = await handleRpcMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { remoteProxy: proxy });
  assert.deepEqual(
    (listRes?.result as { tools: ToolDescriptor[] }).tools.map((t) => t.name),
    [...listGithubTools().map((t) => t.name), "pull_request_read", "get_file_contents"],
  );
});

test("invalid remote CallToolResult shapes fail as unknown write outcome while valid empty content succeeds", async () => {
  let writeAttempts = 0;
  let nextResult: unknown = null;

  const { fetchImpl } = makeMockRemoteFetch((call) => {
    if (call.body.method === "initialize") {
      return mcpJsonResponse(call.body.id, { result: { protocolVersion: "2025-11-25" } });
    }
    if (call.body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (call.body.method === "tools/list") {
      return mcpJsonResponse(call.body.id, { result: { tools: [CREATE_PULL_REQUEST_TOOL] } });
    }
    if (call.body.method === "tools/call") {
      writeAttempts += 1;
      return mcpJsonResponse(call.body.id, { result: nextResult });
    }
    throw new Error("unexpected");
  });

  const proxy = createRemoteMcpProxy({
    providerName: "GitHub remote MCP",
    endpointUrl: OFFICIAL_GITHUB_REMOTE_MCP_URL,
    bearerToken: SECRET_PAT,
    policy: { allowTools: new Set(["create_pull_request"]), readOnly: false },
    reservedNames: NATIVE_GITHUB_TOOL_NAMES,
    clientInfo: { name: "agentinbox-github-mcp", version: "0.2.0" },
    fetchImpl,
  });

  // 1. Matching-ID `result: null` must be rejected as protocol failure (unknown write outcome, no retry).
  nextResult = null;
  const nullRes = await handleRpcMessage(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_pull_request", arguments: { title: "a" } } },
    { remoteProxy: proxy },
  );
  const nullResult = nullRes?.result as CallToolResult;
  assert.equal(writeAttempts, 1);
  assert.equal(nullResult.isError, true);
  assert.equal(nullResult.structuredContent?.outcome, "unknown");
  assert.equal(nullResult.structuredContent?.retried, false);
  assert.equal(nullResult.structuredContent?.reason, "protocol");

  // 2. Matching-ID `result: {}` (missing `content` array) must also be rejected as unknown write outcome.
  nextResult = {};
  const emptyObjRes = await handleRpcMessage(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "create_pull_request", arguments: { title: "b" } } },
    { remoteProxy: proxy },
  );
  const emptyObjResult = emptyObjRes?.result as CallToolResult;
  assert.equal(writeAttempts, 2);
  assert.equal(emptyObjResult.isError, true);
  assert.equal(emptyObjResult.structuredContent?.outcome, "unknown");
  assert.equal(emptyObjResult.structuredContent?.retried, false);
  assert.equal(emptyObjResult.structuredContent?.reason, "protocol");

  // 3. Invalid non-text content blocks (missing required MCP fields or unknown type) fail as unknown write outcome.
  for (const [index, badResult] of [
    { content: [{ type: "image" }] },
    { content: [{ type: "resource" }] },
    { content: [{ type: "resource", resource: { uri: "repo://file.ts" } }] },
    { content: [{ type: "resource", resource: { uri: "repo://file.ts", text: "a", blob: "AQID" } }] },
    { content: [{ type: "audio", data: "AQID" }] },
    { content: [{ type: "resource_link", uri: "https://github.com/holon-run/agentinbox/pull/404" }] },
    { content: [{ type: "unsupported_custom" }] },
  ].entries()) {
    const before: number = writeAttempts;
    nextResult = badResult;
    const badRes = await handleRpcMessage(
      { jsonrpc: "2.0", id: 10 + index, method: "tools/call", params: { name: "create_pull_request", arguments: { title: "bad" } } },
      { remoteProxy: proxy },
    );
    const badCallResult = badRes?.result as CallToolResult;
    assert.equal(writeAttempts, before + 1);
    assert.equal(badCallResult.isError, true);
    assert.equal(badCallResult.structuredContent?.outcome, "unknown");
    assert.equal(badCallResult.structuredContent?.retried, false);
    assert.equal(badCallResult.structuredContent?.reason, "protocol");
  }

  // 4. Valid non-text MCP content blocks (image, audio, resource text/blob, resource_link) succeed.
  for (const [index, goodResult] of [
    { content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] },
    { content: [{ type: "audio", data: "AQID", mimeType: "audio/mpeg" }] },
    { content: [{ type: "resource", resource: { uri: "repo://a.ts", text: "export const a = 1;" } }] },
    { content: [{ type: "resource", resource: { uri: "repo://b.bin", blob: "AQID", mimeType: "application/octet-stream" } }] },
    { content: [{ type: "resource_link", uri: "https://github.com/holon-run/agentinbox/pull/404", name: "PR #404" }] },
  ].entries()) {
    nextResult = goodResult;
    const goodRes = await handleRpcMessage(
      { jsonrpc: "2.0", id: 30 + index, method: "tools/call", params: { name: "create_pull_request", arguments: { title: "good" } } },
      { remoteProxy: proxy },
    );
    const goodCallResult = goodRes?.result as CallToolResult;
    assert.equal(goodCallResult.isError, undefined);
    assert.equal(goodCallResult.content.length, 1);
    assert.ok(goodCallResult.content[0].text.length > 0);
  }

  // 5. Valid empty `content: []` remains a successful CallToolResult.
  nextResult = { content: [] };
  const validEmptyRes = await handleRpcMessage(
    { jsonrpc: "2.0", id: 50, method: "tools/call", params: { name: "create_pull_request", arguments: { title: "c" } } },
    { remoteProxy: proxy },
  );
  const validEmptyResult = validEmptyRes?.result as CallToolResult;
  assert.equal(validEmptyResult.isError, undefined);
  assert.deepEqual(validEmptyResult.content, []);
});

test("404 session expiry invalidates stale session for subsequent writes without replaying or clobbering concurrent refresh", async () => {
  // Part A: Sequential — write hitting 404 is not replayed, but invalidates stale session so the next
  // independent write re-initializes even when the tool catalog cache hits.
  let seqInitCount = 0;
  let seqListCount = 0;
  let seqWriteCalls: Array<string | undefined> = [];

  const { fetchImpl: seqFetch } = makeMockRemoteFetch((call) => {
    if (call.body.method === "initialize") {
      seqInitCount += 1;
      return mcpJsonResponse(
        call.body.id,
        { result: { protocolVersion: "2025-11-25" } },
        { "mcp-session-id": `seq-sess-${seqInitCount}` },
      );
    }
    if (call.body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (call.body.method === "tools/list") {
      seqListCount += 1;
      return mcpJsonResponse(call.body.id, { result: { tools: [CREATE_PULL_REQUEST_TOOL] } });
    }
    if (call.body.method === "tools/call") {
      const sid = call.headers["mcp-session-id"];
      seqWriteCalls.push(sid);
      if (sid === "seq-sess-1") {
        return new Response("session expired", { status: 404 });
      }
      return mcpJsonResponse(call.body.id, { result: { content: [{ type: "text", text: "created" }] } });
    }
    throw new Error("unexpected");
  });

  const seqProxy = createRemoteMcpProxy({
    providerName: "GitHub remote MCP",
    endpointUrl: OFFICIAL_GITHUB_REMOTE_MCP_URL,
    bearerToken: SECRET_PAT,
    policy: { allowTools: new Set(["create_pull_request"]), readOnly: false },
    reservedNames: NATIVE_GITHUB_TOOL_NAMES,
    clientInfo: { name: "agentinbox-github-mcp", version: "0.2.0" },
    discoveryCacheTtlMs: 60_000,
    fetchImpl: seqFetch,
  });

  // First write hits 404 on seq-sess-1 -> not retried.
  const firstWrite = (await seqProxy.callTool("create_pull_request", { title: "one" })) as CallToolResult;
  assert.equal(firstWrite.isError, true);
  assert.equal(firstWrite.structuredContent?.outcome, "unknown");
  assert.equal(firstWrite.structuredContent?.retried, false);
  assert.deepEqual(seqWriteCalls, ["seq-sess-1"]);
  assert.equal(seqInitCount, 1);
  assert.equal(seqListCount, 1);

  // Second independent write hits cached catalog, re-initializes to seq-sess-2, and succeeds.
  const secondWrite = (await seqProxy.callTool("create_pull_request", { title: "two" })) as CallToolResult;
  assert.equal(secondWrite.isError, undefined);
  assert.equal(secondWrite.content[0].text, "created");
  assert.deepEqual(seqWriteCalls, ["seq-sess-1", "seq-sess-2"]);
  assert.equal(seqInitCount, 2);
  assert.equal(seqListCount, 1);

  // Part B: Concurrency — a delayed 404 from an older request using conc-sess-1 must NOT clear
  // conc-sess-2 already established by a concurrent request.
  let concInitCount = 0;
  let releaseDelayedWrite404!: () => void;
  const delayedWrite404Gate = new Promise<void>((resolve) => {
    releaseDelayedWrite404 = resolve;
  });
  let delayedWriteStarted!: () => void;
  const delayedWriteStartedPromise = new Promise<void>((resolve) => {
    delayedWriteStarted = resolve;
  });
  const concCallSessions: Array<{ name: string; session: string | undefined }> = [];

  const { fetchImpl: concFetch } = makeMockRemoteFetch(async (call) => {
    if (call.body.method === "initialize") {
      concInitCount += 1;
      return mcpJsonResponse(
        call.body.id,
        { result: { protocolVersion: "2025-11-25" } },
        { "mcp-session-id": `conc-sess-${concInitCount}` },
      );
    }
    if (call.body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (call.body.method === "tools/list") {
      return mcpJsonResponse(call.body.id, {
        result: { tools: [PULL_REQUEST_READ_TOOL, CREATE_PULL_REQUEST_TOOL] },
      });
    }
    if (call.body.method === "tools/call") {
      const params = call.body.params as { name: string };
      const sid = call.headers["mcp-session-id"];
      concCallSessions.push({ name: params.name, session: sid });
      if (params.name === "create_pull_request" && sid === "conc-sess-1") {
        delayedWriteStarted();
        await delayedWrite404Gate;
        return new Response("stale session expired", { status: 404 });
      }
      if (params.name === "pull_request_read" && sid === "conc-sess-1") {
        return new Response("session expired", { status: 404 });
      }
      return mcpJsonResponse(call.body.id, { result: { content: [{ type: "text", text: `ok:${sid}` }] } });
    }
    throw new Error("unexpected");
  });

  const concProxy = createRemoteMcpProxy({
    providerName: "GitHub remote MCP",
    endpointUrl: OFFICIAL_GITHUB_REMOTE_MCP_URL,
    bearerToken: SECRET_PAT,
    policy: { allowTools: new Set(["pull_request_read", "create_pull_request"]), readOnly: false },
    reservedNames: NATIVE_GITHUB_TOOL_NAMES,
    clientInfo: { name: "agentinbox-github-mcp", version: "0.2.0" },
    discoveryCacheTtlMs: 60_000,
    fetchImpl: concFetch,
  });

  // Prime session conc-sess-1 + catalog cache.
  await concProxy.listTools();
  assert.equal(concInitCount, 1);

  // Start Write A on conc-sess-1 (held before returning 404).
  const writeAPromise = concProxy.callTool("create_pull_request", { title: "delayed" });
  await delayedWriteStartedPromise;

  // Read B hits 404 on conc-sess-1, refreshes to conc-sess-2, retries once, and succeeds.
  const readB = await concProxy.callTool("pull_request_read", { method: "get_diff" });
  assert.equal(readB.isError, undefined);
  assert.equal(readB.content[0].text, "ok:conc-sess-2");
  assert.equal(concInitCount, 2);

  // Now release Write A's delayed 404 for stale conc-sess-1.
  releaseDelayedWrite404();
  const writeA = await writeAPromise;
  assert.equal(writeA.isError, true);
  assert.equal(writeA.structuredContent?.outcome, "unknown");
  assert.equal(writeA.structuredContent?.retried, false);

  // Next independent Write C MUST reuse conc-sess-2 without a 3rd initialize!
  const writeC = await concProxy.callTool("create_pull_request", { title: "after-refresh" });
  assert.equal(writeC.isError, undefined);
  assert.equal(writeC.content[0].text, "ok:conc-sess-2");
  assert.equal(concInitCount, 2);
  assert.deepEqual(concCallSessions, [
    { name: "create_pull_request", session: "conc-sess-1" },
    { name: "pull_request_read", session: "conc-sess-1" },
    { name: "pull_request_read", session: "conc-sess-2" },
    { name: "create_pull_request", session: "conc-sess-2" },
  ]);
});
