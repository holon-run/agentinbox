import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { test } from "node:test";
import { FeishuClient, type ConnectionState, type LiveFeed, type VerifiedAppIdentity } from "../src/feishu";
import { compileOapiCatalog, type OapiCatalogSpec } from "../src/oapi";
import bundledCatalog from "../src/oapi-catalog.json";
import bundledPins from "../src/oapi-pins.json";
import { createServer, runStdio, type FeishuPluginClient } from "../src/server";

const HANDWRITTEN_TOOLS = [
  "send_text",
  "send_post",
  "send_file",
  "list_chats",
  "search_chats",
  "get_chat",
  "list_recent_messages",
  "get_message_context",
  "list_message_attachments",
  "save_attachment",
];

type ServerInstance = ReturnType<typeof createServer>;
type ToolCallResult = {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
};

async function listTools(server: ServerInstance): Promise<Array<{ name: string; inputSchema: Record<string, unknown> }>> {
  const res = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.ok(res && "result" in res);
  const result = res.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> };
  return result.tools;
}

async function callTool(server: ServerInstance, name: string, args: Record<string, unknown>): Promise<ToolCallResult> {
  const res = await server.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name, arguments: args },
  });
  assert.ok(res && "result" in res);
  return res.result as ToolCallResult;
}

function errorCategory(res: ToolCallResult): string | undefined {
  return (res.structuredContent?.error as { category?: string } | undefined)?.category;
}

function errorApiCode(res: ToolCallResult): number | undefined {
  return (res.structuredContent?.error as { apiCode?: number } | undefined)?.apiCode;
}

function fixtureCatalog(): OapiCatalogSpec {
  return {
    schema_version: 1,
    services: [
      {
        name: "docx",
        version: "v1",
        servicePath: "/open-apis/docx/v1",
        resources: {
          document: {
            methods: {
              raw_content: {
                id: "docx.v1.document.raw_content",
                path: "documents/:document_id/raw_content",
                httpMethod: "GET",
                description: "Read plain text of a docx document.",
                risk: "read",
                requiredScopes: ["docx:document:readonly"],
                accessTokens: ["tenant", "user"],
                parameters: {
                  document_id: { type: "string", location: "path", required: true, description: "Doc token." },
                  lang: { type: "integer", location: "query", required: false, enum: [0, 1, 2] },
                },
              },
            },
          },
        },
      },
      {
        name: "personal",
        version: "v1",
        servicePath: "/open-apis/personal/v1",
        resources: {
          note: {
            methods: {
              get: {
                id: "personal.v1.note.get",
                path: "notes/:note_id",
                httpMethod: "GET",
                description: "Read a user-only private note.",
                risk: "read",
                requiredScopes: ["personal:note:readonly"],
                accessTokens: ["user"],
                parameters: {
                  note_id: { type: "string", location: "path", required: true, description: "Note ID." },
                },
              },
            },
          },
        },
      },
      {
        name: "tenantonly",
        version: "v1",
        servicePath: "/open-apis/tenantonly/v1",
        resources: {
          info: {
            methods: {
              get: {
                id: "tenantonly.v1.info.get",
                path: "items/:item_id",
                httpMethod: "GET",
                description: "Read a tenant-only record.",
                risk: "read",
                requiredScopes: ["tenantonly:item:readonly"],
                accessTokens: ["tenant"],
                parameters: {
                  item_id: { type: "string", location: "path", required: true, description: "Item ID." },
                },
              },
            },
          },
        },
      },
    ],
  };
}

function pinsFor(catalog: unknown): Record<string, string> {
  const compiled = compileOapiCatalog(catalog);
  return Object.fromEntries([...compiled.entries()].map(([name, entry]) => [name, entry.digest]));
}

async function startMockFeishu(
  t: test.TestContext,
  handler: (req: {
    method: string;
    path: string;
    query: URLSearchParams;
    body: Record<string, unknown>;
    auth?: string;
  }) => { status?: number; json: unknown },
) {
  const calls: Array<{ method: string; path: string; query: Record<string, string>; body: Record<string, unknown>; auth?: string }> = [];
  const http = createHttpServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw && req.headers["content-type"]?.includes("application/json") ? JSON.parse(raw) : {};
    const recordCall = {
      method: req.method ?? "GET",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      body,
      auth: req.headers.authorization,
    };
    calls.push(recordCall);
    const out = handler({ method: recordCall.method, path: recordCall.path, query: url.searchParams, body, auth: recordCall.auth });
    res.statusCode = out.status ?? 200;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(out.json));
  });
  http.listen(0, "127.0.0.1");
  t.after(() => http.close());
  await new Promise<void>((ready) => http.once("listening", ready));
  return {
    baseUrl: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    calls,
  };
}

test("bundled OAPI catalog pins match compiled entries and extension is disabled by default", async () => {
  const compiled = compileOapiCatalog(bundledCatalog);
  const expectedNames = [
    "bitable_fields_list",
    "bitable_records_batch_get",
    "bitable_records_search",
    "bitable_tables_list",
    "docx_document_blocks_list",
    "docx_document_get",
    "docx_document_raw_content",
  ];
  assert.deepEqual([...compiled.keys()].sort(), expectedNames);
  assert.deepEqual(Object.keys(bundledPins).sort(), expectedNames);
  for (const [name, entry] of compiled) {
    assert.equal((bundledPins as Record<string, string>)[name], entry.digest);
    assert.equal(entry.tool.annotations?.readOnlyHint, true);
    assert.equal(entry.tool.inputSchema.additionalProperties, false);
  }

  let clientCreated = 0;
  const server = createServer(
    () => {
      clientCreated++;
      throw new Error("should not instantiate client");
    },
    undefined,
    {},
    { env: {} },
  );
  const tools = await listTools(server);
  assert.deepEqual(tools.map((tool) => tool.name), HANDWRITTEN_TOOLS);
  assert.equal(clientCreated, 0);

  // Calling an OAPI tool directly while disabled fails closed without instantiating client.
  const denied = await callTool(server, "docx_document_raw_content", { path: { document_id: "doxcn_1" } });
  assert.equal(denied.isError, true);
  assert.equal(clientCreated, 0);
});

test("explicit module/tool allowlist blocks wildcards and prevents bypassing tools/list", async (t) => {
  const token = "fixture_tenant_token_allowlist";
  const mock = await startMockFeishu(t, () => ({ json: { code: 0, data: { content: "ok" } } }));

  // Wildcards and unknown names enable zero OAPI tools.
  for (const badEnv of [
    { FEISHU_OAPI_MODULES: "*" },
    { FEISHU_OAPI_MODULES: "calendar,task" },
    { FEISHU_OAPI_TOOLS: "docx_*" },
    { FEISHU_OAPI_TOOLS: "docx_document_create" },
  ]) {
    const server = createServer(
      () => new FeishuClient({ ...badEnv, FEISHU_TENANT_ACCESS_TOKEN: token, FEISHU_API_BASE: mock.baseUrl }),
      undefined,
      {},
      { env: badEnv },
    );
    assert.deepEqual((await listTools(server)).map((item) => item.name), HANDWRITTEN_TOOLS);
  }

  // Enable only docx module: bitable tools cannot be listed or invoked directly.
  const docxEnv = {
    FEISHU_OAPI_MODULES: "docx",
    FEISHU_TENANT_ACCESS_TOKEN: token,
    FEISHU_API_BASE: mock.baseUrl,
  };
  const docxServer = createServer(() => new FeishuClient(docxEnv), undefined, {}, { env: docxEnv });
  const docxToolNames = (await listTools(docxServer)).map((item) => item.name);
  assert.deepEqual(
    docxToolNames.slice(HANDWRITTEN_TOOLS.length),
    ["docx_document_get", "docx_document_raw_content", "docx_document_blocks_list"],
  );

  const bypass = await callTool(docxServer, "bitable_records_search", {
    path: { app_token: "bascn_1", table_id: "tbl_1" },
  });
  assert.equal(bypass.isError, true);
  assert.equal(mock.calls.length, 0);

  // Enable single tool only: sibling tools in same module cannot be called directly.
  const singleEnv = {
    FEISHU_OAPI_TOOLS: "bitable_records_search",
    FEISHU_TENANT_ACCESS_TOKEN: token,
    FEISHU_API_BASE: mock.baseUrl,
  };
  const singleServer = createServer(() => new FeishuClient(singleEnv), undefined, {}, { env: singleEnv });
  assert.deepEqual(
    (await listTools(singleServer)).map((item) => item.name).slice(HANDWRITTEN_TOOLS.length),
    ["bitable_records_search"],
  );
  const siblingBypass = await callTool(singleServer, "bitable_tables_list", { path: { app_token: "bascn_1" } });
  assert.equal(siblingBypass.isError, true);
  assert.equal(mock.calls.length, 0);
});

test("parameter mapping, strict validation, and arbitrary URL / path traversal rejection", async (t) => {
  const token = "fixture_tenant_token_params";
  const mock = await startMockFeishu(t, (req) => {
    assert.equal(req.auth, `Bearer ${token}`);
    if (req.method === "GET" && req.path === "/open-apis/docx/v1/documents/doxcn_alpha/raw_content") {
      return { json: { code: 0, data: { content: "Project Alpha Spec\n" } } };
    }
    if (req.method === "POST" && req.path === "/open-apis/bitable/v1/apps/bascn_1/tables/tbl_1/records/search") {
      return {
        json: {
          code: 0,
          data: {
            has_more: false,
            total: 1,
            items: [{ record_id: "rec_1", fields: { Title: "Launch", Status: "Open" } }],
          },
        },
      };
    }
    return { status: 404, json: { code: 1770002, msg: "not found" } };
  });

  const env = {
    FEISHU_OAPI_MODULES: "docx,bitable",
    FEISHU_TENANT_ACCESS_TOKEN: token,
    FEISHU_API_BASE: mock.baseUrl,
  };
  const server = createServer(() => new FeishuClient(env), undefined, {}, { env });

  // Valid docx read
  const docRes = await callTool(server, "docx_document_raw_content", {
    path: { document_id: "doxcn_alpha" },
    query: { lang: 0 },
  });
  assert.equal(docRes.isError, undefined);
  assert.deepEqual(docRes.structuredContent, {
    tool: "docx_document_raw_content",
    methodId: "docx.v1.document.raw_content",
    identity: "tenant",
    data: { content: "Project Alpha Spec\n" },
  });
  assert.deepEqual(mock.calls[0].query, { lang: "0" });

  // Valid bitable search with query + structured filter/sort body
  const searchBody = {
    field_names: ["Title", "Status"],
    sort: [{ field_name: "Title", desc: false }],
    filter: {
      conjunction: "and",
      conditions: [{ field_name: "Status", operator: "is", value: ["Open"] }],
    },
  };
  const bitableRes = await callTool(server, "bitable_records_search", {
    path: { app_token: "bascn_1", table_id: "tbl_1" },
    query: { page_size: 20, user_id_type: "open_id" },
    body: searchBody,
  });
  assert.equal(bitableRes.isError, undefined);
  assert.equal(mock.calls[1].method, "POST");
  assert.deepEqual(mock.calls[1].query, { page_size: "20", user_id_type: "open_id" });
  assert.deepEqual(mock.calls[1].body, searchBody);

  // Reject arbitrary URL overrides, path traversal, and invalid schema values with 0 new HTTP calls.
  const before = mock.calls.length;
  const badCalls: Array<[string, Record<string, unknown>]> = [
    ["docx_document_raw_content", { path: { document_id: "doxcn_alpha" }, url: "https://evil.invalid/" }],
    ["docx_document_raw_content", { path: { document_id: "doxcn_alpha" }, baseUrl: "https://evil.invalid/" }],
    ["docx_document_raw_content", { path: { document_id: "../im/v1/messages" } }],
    ["docx_document_raw_content", { path: { document_id: "https://evil.invalid/x" } }],
    ["docx_document_raw_content", { path: { document_id: "doc?extra=1" } }],
    ["docx_document_raw_content", { path: { document_id: "doxcn_alpha" }, query: { lang: 9 } }],
    ["bitable_records_search", { path: { app_token: "bascn_1", table_id: "tbl_1" }, query: { page_size: 501 } }],
    ["bitable_records_search", { path: { app_token: "bascn_1", table_id: "tbl_1" }, body: { filter: { conjunction: "xor" } } }],
    ["bitable_records_batch_get", { path: { app_token: "bascn_1", table_id: "tbl_1" }, body: { record_ids: [] } }],
  ];
  for (const [name, args] of badCalls) {
    const res = await callTool(server, name, args);
    assert.equal(res.isError, true, JSON.stringify({ name, args }));
  }
  assert.equal(mock.calls.length, before);
});

test("metadata drift, unreviewed methods, unsafe paths, and reserved name collisions fail closed", async (t) => {
  const baseCatalog = fixtureCatalog();
  const basePins = pinsFor(baseCatalog);
  const env = { FEISHU_OAPI_MODULES: "docx,personal,tenantonly", FEISHU_TENANT_ACCESS_TOKEN: "tok", FEISHU_USER_ACCESS_TOKEN: "utok" };

  // Drift in path, method, description, params, scopes, or accessTokens drops the tool.
  const mutations: Array<(c: OapiCatalogSpec) => void> = [
    (c) => { c.services[0].resources!.document.methods!.raw_content.path = "documents/:document_id/other"; },
    (c) => { c.services[0].resources!.document.methods!.raw_content.httpMethod = "POST"; },
    (c) => { c.services[0].resources!.document.methods!.raw_content.description = "Unreviewed description"; },
    (c) => { c.services[0].resources!.document.methods!.raw_content.parameters!.extra = { type: "string", location: "query" }; },
    (c) => { c.services[0].resources!.document.methods!.raw_content.requiredScopes = ["docx:document:write"]; },
    (c) => { c.services[0].resources!.document.methods!.raw_content.accessTokens = ["user"]; },
  ];
  for (const mutate of mutations) {
    const mutated = structuredClone(baseCatalog);
    mutate(mutated);
    const server = createServer(() => { throw new Error("should not call client"); }, undefined, {}, {
      env,
      oapiOptions: { catalog: mutated, pins: basePins },
    });
    const names = (await listTools(server)).map((item) => item.name);
    assert.ok(!names.includes("docx_document_raw_content"));

    const callRes = await callTool(server, "docx_document_raw_content", { path: { document_id: "doxcn_1" } });
    assert.equal(callRes.isError, true);
  }

  // Unreviewed newly added method is ignored even inside enabled module.
  const withNew = structuredClone(baseCatalog);
  withNew.services[0].resources!.document.methods!.delete = {
    id: "docx.v1.document.delete",
    path: "documents/:document_id",
    httpMethod: "DELETE",
    description: "Unreviewed delete",
    risk: "write",
    requiredScopes: ["docx:document"],
    accessTokens: ["tenant"],
    parameters: { document_id: { type: "string", location: "path", required: true } },
  };
  const newMethodServer = createServer(() => { throw new Error("should not call"); }, undefined, {}, {
    env: { FEISHU_OAPI_MODULES: "docx", FEISHU_TENANT_ACCESS_TOKEN: "tok" },
    oapiOptions: { catalog: withNew, pins: basePins },
  });
  assert.ok(!(await listTools(newMethodServer)).some((item) => item.name === "docx_document_delete"));
  assert.equal((await callTool(newMethodServer, "docx_document_delete", { path: { document_id: "doxcn_1" } })).isError, true);

  // Reserved handwritten tool collision: reserved names are stripped during compilation.
  const collisionCatalog: OapiCatalogSpec = {
    schema_version: 1,
    services: [
      {
        name: "get",
        version: "v1",
        servicePath: "/open-apis/get/v1",
        resources: {
          chat: {
            methods: {
              info: {
                id: "get.v1.chat.info",
                path: "chats/:chat_id",
                httpMethod: "GET",
                description: "Colliding tool",
                risk: "read",
                accessTokens: ["tenant"],
                parameters: { chat_id: { type: "string", location: "path", required: true } },
              },
            },
          },
        },
      },
    ],
  };
  assert.equal(compileOapiCatalog(collisionCatalog, new Set(["get_chat_info"])).size, 0);

  // Duplicate generated tool names drop both (ambiguous fail closed).
  const dupCatalog: OapiCatalogSpec = {
    schema_version: 1,
    services: [
      {
        name: "dup",
        version: "v1",
        servicePath: "/open-apis/dup/v1",
        resources: {
          a_b: {
            methods: {
              get: {
                id: "dup.1",
                path: "x/:id",
                httpMethod: "GET",
                description: "One",
                risk: "read",
                accessTokens: ["tenant"],
                parameters: { id: { type: "string", location: "path", required: true } },
              },
            },
          },
          a: {
            resources: {
              b: {
                methods: {
                  get: {
                    id: "dup.2",
                    path: "y/:id",
                    httpMethod: "GET",
                    description: "Two",
                    risk: "read",
                    accessTokens: ["tenant"],
                    parameters: { id: { type: "string", location: "path", required: true } },
                  },
                },
              },
            },
          },
        },
      },
    ],
  };
  assert.equal(compileOapiCatalog(dupCatalog).size, 0);

  // Unsafe catalog path throws at compile time.
  const unsafePath = structuredClone(baseCatalog);
  unsafePath.services[0].resources!.document.methods!.raw_content.path = "../../evil/:document_id";
  assert.throws(() => compileOapiCatalog(unsafePath));

  // Verify handwritten send_text cannot be shadowed even if enabled in FEISHU_OAPI_TOOLS.
  const mock = await startMockFeishu(t, (req) => {
    if (req.path === "/open-apis/im/v1/messages/om_1/reply") {
      return { json: { code: 0, data: { message_id: "om_reply_1", chat_id: "oc_1" } } };
    }
    return { status: 404, json: { code: 404 } };
  });
  const collidingServer = createServer(
    () => new FeishuClient({ FEISHU_TENANT_ACCESS_TOKEN: "tok", FEISHU_API_BASE: mock.baseUrl }),
    undefined,
    {},
    {
      env: { FEISHU_OAPI_TOOLS: "send_text", FEISHU_TENANT_ACCESS_TOKEN: "tok", FEISHU_API_BASE: mock.baseUrl },
      oapiOptions: { catalog: baseCatalog, pins: { ...basePins, send_text: "0".repeat(64) } },
    },
  );
  const reply = await callTool(collidingServer, "send_text", { replyToMessageId: "om_1", text: "still works" });
  assert.equal(reply.isError, undefined);
  assert.deepEqual(reply.structuredContent, { messageId: "om_reply_1", chatId: "oc_1" });
});

test("identity enforcement separates tenant and user tokens without silent fallback", async (t) => {
  const tenantToken = "fixture_tenant_identity_tok";
  const userToken = "fixture_user_identity_tok";
  const catalog = fixtureCatalog();
  const pins = pinsFor(catalog);
  const mock = await startMockFeishu(t, (req) => ({
    json: { code: 0, data: { path: req.path, usedAuth: req.auth === `Bearer ${userToken}` ? "user" : "tenant" } },
  }));

  // 1. App credentials only (no user OAuth): user-only tool omitted from tools/list and rejected on direct call.
  const appOnlyEnv = {
    FEISHU_OAPI_MODULES: "docx,personal,tenantonly",
    FEISHU_TENANT_ACCESS_TOKEN: tenantToken,
    FEISHU_API_BASE: mock.baseUrl,
  };
  const appOnlyServer = createServer(() => new FeishuClient(appOnlyEnv), undefined, {}, {
    env: appOnlyEnv,
    oapiOptions: { catalog, pins },
  });
  const appOnlyNames = (await listTools(appOnlyServer)).map((item) => item.name);
  assert.ok(appOnlyNames.includes("docx_document_raw_content"));
  assert.ok(appOnlyNames.includes("tenantonly_info_get"));
  assert.ok(!appOnlyNames.includes("personal_note_get"), "user-only tool must be unavailable without user OAuth");

  // Direct call to user-only tool fails closed with identity_mismatch, 0 HTTP requests, no fallback to tenant.
  const userOnlyDenied = await callTool(appOnlyServer, "personal_note_get", { path: { note_id: "note_1" } });
  assert.equal(userOnlyDenied.isError, true);
  assert.equal(errorCategory(userOnlyDenied), "identity_mismatch");
  assert.equal(mock.calls.length, 0);

  // Explicit user identity on dual-identity tool fails closed without user OAuth (no fallback to tenant).
  const explicitUserDenied = await callTool(appOnlyServer, "docx_document_raw_content", {
    path: { document_id: "doc_1" },
    identity: "user",
  });
  assert.equal(explicitUserDenied.isError, true);
  assert.equal(errorCategory(explicitUserDenied), "identity_mismatch");
  assert.equal(mock.calls.length, 0);

  // 2. Both app credentials and user OAuth configured:
  const bothEnv = {
    FEISHU_OAPI_MODULES: "docx,personal,tenantonly",
    FEISHU_TENANT_ACCESS_TOKEN: tenantToken,
    FEISHU_USER_ACCESS_TOKEN: userToken,
    FEISHU_API_BASE: mock.baseUrl,
  };
  const bothServer = createServer(() => new FeishuClient(bothEnv), undefined, {}, {
    env: bothEnv,
    oapiOptions: { catalog, pins },
  });
  assert.ok((await listTools(bothServer)).some((item) => item.name === "personal_note_get"));

  // Dual-identity tool prefers app (tenant) credentials by default.
  const defaultDual = await callTool(bothServer, "docx_document_raw_content", { path: { document_id: "doc_1" } });
  assert.equal(defaultDual.isError, undefined);
  assert.equal(defaultDual.structuredContent?.identity, "tenant");
  assert.equal(mock.calls.at(-1)?.auth, `Bearer ${tenantToken}`);

  // Dual-identity tool with explicit identity: "user" uses user OAuth token.
  const userDual = await callTool(bothServer, "docx_document_raw_content", {
    path: { document_id: "doc_1" },
    identity: "user",
  });
  assert.equal(userDual.isError, undefined);
  assert.equal(userDual.structuredContent?.identity, "user");
  assert.equal(mock.calls.at(-1)?.auth, `Bearer ${userToken}`);

  // User-only tool succeeds with user token, and rejects identity: "tenant" without fallback.
  const userOnlyOk = await callTool(bothServer, "personal_note_get", { path: { note_id: "note_1" } });
  assert.equal(userOnlyOk.isError, undefined);
  assert.equal(mock.calls.at(-1)?.auth, `Bearer ${userToken}`);

  const callsBeforeMismatch = mock.calls.length;
  const userOnlyWithTenant = await callTool(bothServer, "personal_note_get", {
    path: { note_id: "note_1" },
    identity: "tenant",
  });
  assert.equal(userOnlyWithTenant.isError, true);
  assert.equal(errorCategory(userOnlyWithTenant), "identity_mismatch");

  // Tenant-only tool rejects identity: "user" without fallback.
  const tenantOnlyWithUser = await callTool(bothServer, "tenantonly_info_get", {
    path: { item_id: "item_1" },
    identity: "user",
  });
  assert.equal(tenantOnlyWithUser.isError, true);
  assert.equal(errorCategory(tenantOnlyWithUser), "identity_mismatch");
  assert.equal(mock.calls.length, callsBeforeMismatch);
});

test("distinguishes missing permission, resource not shared, invalid credentials, and redacts secrets", async (t) => {
  const tenantToken = "secret_tenant_token_999";
  const scenarios: Array<{
    docId: string;
    status: number;
    code: number;
    expectedCategory: string;
    extraCheck?: RegExp;
  }> = [
    { docId: "missing_scope", status: 403, code: 99991672, expectedCategory: "missing_permission", extraCheck: /docx:document:readonly/ },
    { docId: "not_shared_acl", status: 403, code: 1770032, expectedCategory: "resource_not_shared", extraCheck: /not shared/i },
    { docId: "not_shared_http", status: 403, code: 1061004, expectedCategory: "resource_not_shared", extraCheck: /not shared/i },
    { docId: "expired_cred", status: 401, code: 99991663, expectedCategory: "credential_invalid", extraCheck: /invalid or expired/i },
  ];

  const mock = await startMockFeishu(t, (req) => {
    if (req.path.includes("echo_secret")) {
      return { json: { code: 0, data: { content: `leaked ${tenantToken}` } } };
    }
    const found = scenarios.find((s) => req.path.includes(s.docId));
    assert.ok(found);
    return {
      status: found.status,
      json: { code: found.code, msg: `raw upstream message leaking ${tenantToken}` },
    };
  });

  const env = {
    FEISHU_OAPI_MODULES: "docx",
    FEISHU_TENANT_ACCESS_TOKEN: tenantToken,
    FEISHU_API_BASE: mock.baseUrl,
  };
  const server = createServer(() => new FeishuClient(env), undefined, {}, { env });

  for (const scenario of scenarios) {
    const res = await callTool(server, "docx_document_raw_content", { path: { document_id: scenario.docId } });
    assert.equal(res.isError, true);
    const wire = JSON.stringify(res);
    assert.ok(!wire.includes(tenantToken), "must never leak token");
    assert.ok(!wire.includes("raw upstream message"), "must never leak raw upstream error message");
    assert.equal(errorCategory(res), scenario.expectedCategory);
    assert.equal(errorApiCode(res), scenario.code);
    if (scenario.extraCheck) {
      assert.match(res.content[0].text, scenario.extraCheck);
    }
  }

  // Secret echo guard on HTTP 200 success payload.
  const reflected = await callTool(server, "docx_document_raw_content", { path: { document_id: "echo_secret" } });
  assert.equal(reflected.isError, true);
  assert.ok(!JSON.stringify(reflected).includes(tenantToken));
  assert.equal(errorCategory(reflected), "unsafe_response");
});

test("metadata unavailability and office API denial do not disrupt live subscriptions or message replies", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "feishu-oapi-broken-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const brokenFile = join(dir, "broken.json");
  await writeFile(brokenFile, "{ not valid json", "utf8");

  class StubFeed implements LiveFeed {
    receive!: (event: unknown) => void;
    transition!: (status: ConnectionState) => void;
    start(receive: StubFeed["receive"], transition: StubFeed["transition"]) {
      this.receive = receive;
      this.transition = transition;
      transition("connected");
    }
    close() {}
  }

  const feed = new StubFeed();
  const identity: VerifiedAppIdentity = { appId: "cli_resilience", environment: "open.feishu.cn", botOpenId: "ou_bot" };
  const frames: Array<Record<string, unknown>> = [];

  const createStubClient = (env: NodeJS.ProcessEnv): FeishuPluginClient => ({
    env,
    environment: identity.environment,
    verifyAppIdentity: async () => identity,
    botOpenId: async () => identity.botOpenId,
    start: (receive, transition) => feed.start(receive, transition),
    close: () => feed.close(),
    send: async () => ({ messageId: "om_reply_ok", chatId: "oc_chat_1" }),
    upload: async () => "file_key",
    listChats: async () => ({ items: [], has_more: false }),
    getChat: async () => ({ name: "Room" }),
    getMessage: async () => ({}),
    listMessages: async () => ({ items: [], has_more: false }),
    messageResource: async () => { throw new Error("unused"); },
    driveFile: async () => { throw new Error("unused"); },
    wikiDocument: async () => { throw new Error("unused"); },
    exportDocument: async () => { throw new Error("unused"); },
    hasTenantAuth: () => true,
    hasUserAuth: () => false,
    callOapi: async () => {
      throw { httpStatus: 403, apiCode: 1254302 };
    },
  });

  // Case A: corrupted metadata file.
  const brokenEnv = { FEISHU_OAPI_MODULES: "docx,bitable", FEISHU_OAPI_METADATA_FILE: brokenFile };
  const brokenServer = createServer(() => createStubClient(brokenEnv), undefined, {}, {
    env: brokenEnv,
    onStreamFrame: (frame) => frames.push(frame),
  });
  t.after(() => brokenServer.close());

  assert.deepEqual((await listTools(brokenServer)).map((item) => item.name), HANDWRITTEN_TOOLS);

  const callBrokenOapi = await callTool(brokenServer, "docx_document_raw_content", { path: { document_id: "doc_1" } });
  assert.equal(callBrokenOapi.isError, true);
  assert.equal(errorCategory(callBrokenOapi), "metadata_unavailable");

  // Live subscription and reply still work normally!
  assert.equal(
    await brokenServer.handle({
      jsonrpc: "2.0",
      id: "sub-1",
      method: "events/stream",
      params: { name: "feishu.chat.messages", arguments: { chatId: "oc_chat_1" }, cursor: null },
    }),
    null,
  );
  feed.receive({
    event_id: "evt_after_broken_meta",
    event_type: "im.message.receive_v1",
    message: {
      message_id: "om_live_1",
      chat_id: "oc_chat_1",
      chat_type: "group",
      message_type: "text",
      create_time: "1796454000000",
      content: '{"text":"hello"}',
    },
  });
  assert.equal(frames.some((f) => f.method === "notifications/events/active"), true);
  assert.equal(frames.some((f) => f.method === "notifications/events/event"), true);

  const replyAfterBroken = await callTool(brokenServer, "send_text", { replyToMessageId: "om_live_1", text: "ack" });
  assert.equal(replyAfterBroken.isError, undefined);

  // Case B: valid metadata, office API denied (403 resource_not_shared) -> subscription & reply still healthy.
  const deniedFrames: Array<Record<string, unknown>> = [];
  const validEnv = { FEISHU_OAPI_MODULES: "bitable" };
  const validServer = createServer(() => createStubClient(validEnv), undefined, {}, {
    env: validEnv,
    onStreamFrame: (frame) => deniedFrames.push(frame),
  });
  t.after(() => validServer.close());

  assert.equal(
    await validServer.handle({
      jsonrpc: "2.0",
      id: "sub-2",
      method: "events/stream",
      params: { name: "feishu.chat.messages", arguments: { chatId: "oc_chat_1" }, cursor: null },
    }),
    null,
  );
  const deniedBitable = await callTool(validServer, "bitable_records_search", {
    path: { app_token: "bascn_1", table_id: "tbl_1" },
  });
  assert.equal(deniedBitable.isError, true);
  assert.equal(errorCategory(deniedBitable), "resource_not_shared");

  feed.receive({
    event_id: "evt_after_denied_office",
    event_type: "im.message.receive_v1",
    message: {
      message_id: "om_live_2",
      chat_id: "oc_chat_1",
      chat_type: "group",
      message_type: "text",
      create_time: "1796454001000",
      content: '{"text":"still receiving"}',
    },
  });
  assert.equal(deniedFrames.some((f) => f.method === "notifications/events/event"), true);
  const replyAfterDenied = await callTool(validServer, "send_text", { replyToMessageId: "om_live_2", text: "still replying" });
  assert.equal(replyAfterDenied.isError, undefined);
});

test("stdio end-to-end executes both documented read-only examples (docx read + bitable search)", async (t) => {
  const token = "fixture_stdio_tenant_token";
  const mock = await startMockFeishu(t, (req) => {
    assert.equal(req.auth, `Bearer ${token}`);
    if (req.method === "GET" && req.path === "/open-apis/docx/v1/documents/doxcnExample123/raw_content") {
      return { json: { code: 0, data: { content: "# Release Checklist\n- Ship PR\n" } } };
    }
    if (req.method === "POST" && req.path === "/open-apis/bitable/v1/apps/bascnExample123/tables/tblExample123/records/search") {
      return {
        json: {
          code: 0,
          data: {
            has_more: false,
            total: 1,
            items: [{ record_id: "recExample1", fields: { Task: "Review #402", Status: "Ready" } }],
          },
        },
      };
    }
    return { status: 404, json: { code: 1770002 } };
  });

  const env = {
    FEISHU_OAPI_MODULES: "docx,bitable",
    FEISHU_TENANT_ACCESS_TOKEN: token,
    FEISHU_API_BASE: mock.baseUrl,
  };
  const input = Readable.from([
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "docx_document_raw_content", arguments: { path: { document_id: "doxcnExample123" }, query: { lang: 0 } } },
    }) + "\n",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "bitable_records_search",
        arguments: {
          path: { app_token: "bascnExample123", table_id: "tblExample123" },
          query: { page_size: 20 },
          body: {
            field_names: ["Task", "Status"],
            filter: { conjunction: "and", conditions: [{ field_name: "Status", operator: "is", value: ["Ready"] }] },
          },
        },
      },
    }) + "\n",
  ]);
  const output = new PassThrough();
  const outputChunks: Buffer[] = [];
  output.on("data", (chunk: Buffer | string) => {
    outputChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  await runStdio(input, output, { env });

  const replies = Buffer.concat(outputChunks)
    .toString("utf8")
    .trim()
    .split("\n")
    .map((line: string) => JSON.parse(line) as { id: number; result: Record<string, unknown> });
  assert.equal(replies.length, 3);
  const byId = new Map<number, Record<string, unknown>>(replies.map((r: { id: number; result: Record<string, unknown> }) => [r.id, r.result]));
  assert.equal((byId.get(1)!.tools as unknown[]).length, HANDWRITTEN_TOOLS.length + 7);
  const docResult = byId.get(2)! as ToolCallResult;
  assert.equal(docResult.isError, undefined);
  assert.equal((docResult.structuredContent?.data as { content: string }).content, "# Release Checklist\n- Ship PR\n");
  const bitableResult = byId.get(3)! as ToolCallResult;
  assert.equal(bitableResult.isError, undefined);
  const items = (bitableResult.structuredContent?.data as { items: Array<{ fields: { Task: string } }> }).items;
  assert.equal(items[0].fields.Task, "Review #402");
});
