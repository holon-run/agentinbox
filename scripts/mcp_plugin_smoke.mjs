import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

function fixture(plugin, base) {
  switch (plugin) {
    case "github":
      return {
        env: { GITHUB_API_URL: base },
        tool: { name: "get_pull_request", arguments: { repo: "demo/project", number: 7 } },
        route: "GET /repos/demo/project/pulls/7",
        response: { number: 7, title: "Offline PR" },
        expected: { title: "Offline PR" },
      };
    case "email":
      return {
        env: { EMAIL_PROVIDER: "gmail", EMAIL_ACCOUNT_ID: "demo", EMAIL_ACCESS_TOKEN: "fake-token",
          NODE_OPTIONS: "--import=./gmail-fixture.mjs" },
        tool: { name: "read_message_body", arguments: { messageId: "abc" } },
        route: "GET /gmail/v1/users/me/messages/abc",
        response: { id: "abc", labelIds: ["INBOX"], payload: { mimeType: "text/plain",
          body: { size: 5, data: Buffer.from("hello").toString("base64url") } } },
        expected: { text: "hello" },
      };
    case "feishu":
      return {
        env: { FEISHU_API_BASE: base, FEISHU_TENANT_ACCESS_TOKEN: "fake-token" },
        tool: { name: "get_chat", arguments: { chatId: "oc_demo" } },
        route: "GET /open-apis/im/v1/chats/oc_demo",
        response: { code: 0, data: { name: "Offline group" } },
        expected: { chat: { name: "Offline group" } },
      };
    case "ntfy":
      return {
        env: { NTFY_BASE_URL: base, NTFY_ALLOW_INSECURE_HTTP: "true" },
        tool: { name: "publish_message", arguments: { topic: "smoke", message: "test" } },
        route: "POST /",
        response: { id: "demo-id", time: 1700000000 },
        expected: { messageId: "demo-id" },
      };
    case "telegram":
      return {
        env: { TELEGRAM_API_BASE: base, TELEGRAM_BOT_TOKEN: "1:fake" },
        tool: { name: "get_chat", arguments: { chatId: 7 } },
        route: "POST /bot1:fake/getChat",
        response: { ok: true, result: { id: 7, type: "private", title: "Offline chat" } },
        countRoute: "POST /bot1:fake/getChatMemberCount",
        expected: { title: "Offline chat", memberCount: 2 },
      };
  }
}

const [plugin, archive, ...rest] = process.argv.slice(2);
assert.ok(/^(email|feishu|github|ntfy|telegram)$/.test(plugin) && archive && !rest.length,
  "usage: node scripts/mcp_plugin_smoke.mjs <email|feishu|github|ntfy|telegram> <tarball>");
const tarball = resolve(archive);
const name = `@holon-run/agentinbox-plugin-${plugin}`;
const bin = `agentinbox-${plugin}-mcp`;
const cwd = mkdtempSync(join(realpathSync(tmpdir()), "agentinbox-mcp-smoke-"));

try {
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const fromRepo = relative(repo, cwd);
  assert.ok(isAbsolute(fromRepo) || fromRepo.startsWith(`..${sep}`),
    "Set TMPDIR to a directory outside the checkout for the smoke install");

  // Don't inherit provider credentials, npm config, NODE_PATH, or NODE_OPTIONS.
  // The ntfy plugin exposes its publish tool only under an explicit host policy,
  // and handshake smoke tests must never contact a real server.
  const pluginEnv = plugin === "ntfy"
    ? { NTFY_BASE_URL: "https://ntfy.invalid", NTFY_TOPICS: "smoke",
        NTFY_PUBLISH_POLICY: '{"tools":["publish_message"],"topics":["smoke"]}' }
    : {};
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: cwd, ...pluginEnv };
  writeFileSync(join(cwd, "package.json"), '{"name":"mcp-smoke","private":true}\n');
  const install = spawnSync("npm", [
    "install", "--engine-strict", "--omit=dev", "--no-audit", "--no-fund",
    "--registry=https://registry.npmjs.org", tarball,
  ], { cwd, env, stdio: "inherit", timeout: 120_000 });
  if (install.error) throw install.error;
  assert.equal(install.status, 0, `npm install failed for ${tarball}`);

  const modules = join(cwd, "node_modules");
  const installed = join(modules, name);
  const pkg = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  assert.equal(pkg.name, name);
  assert.equal(pkg.bin?.[bin], "dist/src/server.js");
  assert.equal(realpathSync(installed), installed);
  const executable = join(modules, ".bin", bin);
  assert.equal(realpathSync(executable), join(installed, pkg.bin[bin]));

  const protocolVersion = "2025-11-25";
  const requests = [
    { id: 1, method: "initialize", params: {
      protocolVersion, capabilities: {}, clientInfo: { name: "pack-smoke", version: "1.0.0" },
    } },
    { method: "notifications/initialized" },
    { id: 2, method: "events/list" },
    { id: 3, method: "tools/list" },
  ];
  const probe = spawnSync(executable, {
    cwd, env, encoding: "utf8", timeout: 10_000,
    input: requests.map((request) => JSON.stringify({ jsonrpc: "2.0", ...request })).join("\n") + "\n",
  });
  if (probe.error) throw probe.error;
  assert.equal(probe.status, 0, probe.stderr);
  const replies = new Map();
  for (const line of probe.stdout.trim().split("\n")) {
    const reply = JSON.parse(line);
    assert.equal(reply.jsonrpc, "2.0");
    assert.ok(!replies.has(reply.id), `duplicate response id ${reply.id}`);
    assert.ok(reply.result && !reply.error, line);
    replies.set(reply.id, reply.result);
  }
  assert.equal(replies.size, 3);
  const initialize = replies.get(1);
  assert.equal(initialize?.protocolVersion, protocolVersion);
  assert.equal(initialize?.serverInfo?.name, bin);
  assert.ok(initialize?.capabilities?.extensions?.["io.modelcontextprotocol/events"]);
  const events = replies.get(2);
  assert.equal(events?.resultType, "complete");
  assert.ok(Array.isArray(events?.events) && events.events.length > 0, "missing event descriptors");
  const tools = replies.get(3)?.tools;
  assert.ok(Array.isArray(tools) && tools.length > 0, "missing tool descriptors");
  // Keep the unconfigured discovery check above. Exercise the installed bin
  // again with synthetic credentials and a loopback-only provider.
  const routes = [];
  const server = createServer((req, res) => {
    const route = `${req.method} ${req.url.split("?")[0]}`;
    routes.push(route);
    req.resume();
    const body = route === test.countRoute ? { ok: true, result: 2 } : test.response;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const test = fixture(plugin, base);
  try {
    assert.ok(tools.some((t) => t.name === test.tool.name), `missing ${test.tool.name}`);
    if (plugin === "email") {
      // Gmail's production origin is fixed. Redirect fetch only in this test child.
      writeFileSync(join(cwd, "gmail-fixture.mjs"), `
        const request = globalThis.fetch;
        globalThis.fetch = (input, init) => {
          const url = new URL(input);
          if (url.origin !== "https://gmail.googleapis.com") throw new Error("unexpected origin");
          return request("${base}" + url.pathname + url.search, init);
        };
      `);
    }
    const call = promisify(execFile)(executable, [], { cwd, env: { ...env, ...test.env }, timeout: 10_000 });
    const frames = [...requests.slice(0, 2), { id: 4, method: "tools/call", params: test.tool }];
    call.child.stdin.end(frames.map((r) => JSON.stringify({ jsonrpc: "2.0", ...r })).join("\n") + "\n");
    const { stdout } = await call;
    const responses = stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(responses.map((r) => r.id).sort(), [1, 4]);
    const reply = responses.find((r) => r.id === 4);
    assert.equal(reply.jsonrpc, "2.0");
    assert.ok(reply.result && !reply.error && !reply.result.isError, JSON.stringify(reply));
    assert.partialDeepStrictEqual(reply.result.structuredContent, test.expected);
    assert.deepEqual(routes, [test.route, test.countRoute].filter(Boolean));
  } finally {
    server.close();
  }
  console.log(`${name}@${pkg.version}: installed bin, initialize, events/list, tools/list and ${test.tool.name} OK`);
} finally {
  rmSync(cwd, { force: true, recursive: true });
}
