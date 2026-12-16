import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

function fixture(plugin) {
  switch (plugin) {
    case "github":
      return {
        baseKey: "GITHUB_API_URL",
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
        baseKey: "FEISHU_API_BASE",
        env: { FEISHU_TENANT_ACCESS_TOKEN: "fake-token" },
        tool: { name: "get_chat", arguments: { chatId: "oc_demo" } },
        route: "GET /open-apis/im/v1/chats/oc_demo",
        response: { code: 0, data: { name: "Offline group" } },
        expected: { chat: { name: "Offline group" } },
      };
    case "ntfy":
      return {
        baseKey: "NTFY_BASE_URL",
        env: { NTFY_ALLOW_INSECURE_HTTP: "true" },
        tool: { name: "publish_message", arguments: { topic: "smoke", message: "test" } },
        route: "POST /",
        response: { id: "demo-id", time: 1700000000 },
        expected: { messageId: "demo-id" },
      };
    case "telegram":
      return {
        baseKey: "TELEGRAM_API_BASE",
        env: { TELEGRAM_BOT_TOKEN: "1:fake" },
        tool: { name: "get_chat", arguments: { chatId: 7 } },
        route: "POST /bot1:fake/getChat",
        response: { ok: true, result: { id: 7, type: "private", title: "Offline chat" } },
        countRoute: "POST /bot1:fake/getChatMemberCount",
        expected: { title: "Offline chat", memberCount: 2 },
      };
  }
}

function outboundFixture(plugin) {
  switch (plugin) {
    case "github":
      return {
        tool: { name: "add_comment", arguments: { repo: "demo/project", number: 7, body: "test" } },
        route: "POST /repos/demo/project/issues/7/comments",
        response: { id: 8 }, expected: { status: "sent", commentId: 8 },
      };
    case "email":
      return {
        env: {
          EMAIL_SMTP_HOST: "smtp.invalid", EMAIL_SMTP_USERNAME: "demo", EMAIL_SMTP_PASSWORD: "fake",
          EMAIL_SMTP_FROM: "sender@example.test", EMAIL_OUTBOUND_ENABLED: "true",
          EMAIL_OUTBOUND_RECIPIENTS: '["peer@example.test"]',
        },
        tool: { name: "send_text", arguments: { to: "peer@example.test", subject: "Demo", text: "test" } },
        route: "POST /submit", response: { accepted: ["peer@example.test"], rejected: [] },
        expected: { status: "accepted" },
      };
    case "feishu":
      return {
        tool: { name: "send_text", arguments: { replyToMessageId: "om_demo", text: "test" } },
        route: "POST /open-apis/im/v1/messages/om_demo/reply",
        response: { code: 0, data: { message_id: "om_reply" } }, expected: { messageId: "om_reply" },
      };
    case "ntfy":
      return fixture(plugin);
    case "telegram":
      return {
        tool: { name: "send_message", arguments: { chatId: 7, text: "test" } },
        route: "POST /bot1:fake/sendMessage",
        response: { ok: true, result: { message_id: 8 } }, expected: { messageId: 8 },
      };
  }
}

// Minimal implicit-TLS SMTP fixture for the bundled Email artifact. Nodemailer
// requires TLS and certificate verification, so the child trusts this fixture's
// ephemeral certificate through NODE_EXTRA_CA_CERTS.
function smtpConnectionHandler(state) {
  return (socket) => {
    state.connections++;
    socket.on("error", () => {});
    socket.write("220 127.0.0.1 ESMTP fixture\r\n");
    let buffer = "";
    let inData = false;
    let authStep = 0;
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) return;
          buffer = buffer.slice(end + 5);
          inData = false;
          if (state.mode === "disconnect") {
            socket.destroy();
            return;
          }
          socket.write(state.mode === "reject"
            ? "554 5.7.1 Message rejected\r\n"
            : "250 2.0.0 Ok: queued\r\n");
          continue;
        }
        const end = buffer.indexOf("\r\n");
        if (end === -1) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const upper = line.toUpperCase();
        if (authStep === 1) { authStep = 2; socket.write("334 UGFzc3dvcmQ6\r\n"); continue; }
        if (authStep === 2 || authStep === 3) {
          authStep = 0;
          socket.write("235 2.7.0 Authentication successful\r\n");
          continue;
        }
        if (upper.startsWith("EHLO")) socket.write("250-127.0.0.1\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n");
        else if (upper.startsWith("HELO")) socket.write("250 127.0.0.1\r\n");
        else if (upper.startsWith("AUTH PLAIN ")) socket.write("235 2.7.0 Authentication successful\r\n");
        else if (upper === "AUTH PLAIN") { authStep = 3; socket.write("334 \r\n"); }
        else if (upper === "AUTH LOGIN") { authStep = 1; socket.write("334 VXNlcm5hbWU6\r\n"); }
        else if (upper.startsWith("AUTH")) socket.write("504 Unsupported authentication\r\n");
        else if (upper.startsWith("MAIL FROM")) {
          socket.write(state.mode === "reject" ? "550 5.7.1 Sender rejected\r\n" : "250 2.1.0 OK\r\n");
        } else if (upper.startsWith("RCPT TO")) {
          socket.write(state.mode === "reject" ? "550 5.7.1 Recipient rejected\r\n" : "250 2.1.5 OK\r\n");
        } else if (upper === "DATA") {
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
          inData = true;
        } else if (upper === "QUIT") {
          socket.write("221 2.0.0 Bye\r\n");
          socket.end();
        } else {
          socket.write("250 OK\r\n");
        }
      }
    });
  };
}

// Each poll starts a new process. The host passes back only the opaque
// checkpoint, including the old one when simulating an interrupted commit.
async function checkRecovery(plugin, rpc, serve) {
  const poll = async (name, args, cursor, count) => {
    const page = await rpc("events/poll", { name, arguments: args, cursor });
    assert.equal(page.resultType, "complete");
    assert.equal(page.events.length, count);
    if ("truncated" in page) assert.equal(page.truncated, false);
    assert.equal(page.hasMore, false);
    assert.ok(typeof page.cursor === "string" && page.cursor.length > 0);
    return page;
  };
  let checkpoint = null;
  let next;
  let expected;
  switch (plugin) {
    case "github": {
      const feed = [];
      serve({
        "GET /repos/demo/project/events": () => feed,
        "GET /repos/demo/project/pulls": () => [],
      });
      next = (cursor, count) => poll("github.repo.events", { repo: "demo/project" }, cursor, count);
      checkpoint = (await next(null, 0)).cursor;
      feed.push({ id: "101", type: "IssuesEvent", actor: { login: "demo" },
        created_at: "2026-01-01T00:00:00Z", payload: { action: "opened", issue: { number: 7, title: "Test" } } });
      expected = { eventId: "github:demo/project:event:101" };
      break;
    }
    case "email": {
      const prefix = "GET /gmail/v1/users/me";
      serve({
        [`${prefix}/profile`]: () => ({ historyId: "10" }),
        [`${prefix}/history`]: (query) => ({
          historyId: "11",
          history: query.get("startHistoryId") === "10"
            ? [{ id: "11", messagesAdded: [{ message: { id: "abc", labelIds: ["INBOX"] } }] }] : [],
        }),
        [`${prefix}/messages/abc`]: () => fixture("email").response,
      });
      next = (cursor, count) => poll("email.message.received",
        { provider: "gmail", initialFetchLimit: 0 }, cursor, count);
      checkpoint = (await next(null, 0)).cursor;
      expected = { data: { messageId: "abc" } };
      break;
    }
    case "ntfy": {
      const messages = ["aa", "bb"].map((id) =>
        JSON.stringify({ event: "message", topic: "smoke", id, time: 1700000000, message: id }));
      // Same-second cache replay includes the anchor itself.
      serve({ "GET /smoke/json": (query) => query.get("since") === "latest" ? messages[0] : messages.join("\n") });
      next = (cursor, count) => poll("ntfy.message.received",
        { topic: "smoke", initialFetchLimit: 0 }, cursor, count);
      checkpoint = (await next(null, 0)).cursor;
      expected = { data: { messageId: "bb" } };
      break;
    }
    case "telegram": {
      const update = { update_id: 31, message: { message_id: 7, date: 1700000000,
        chat: { id: 7, type: "private" }, text: "hello" } };
      serve({ "POST /bot1:fake/getUpdates": (_, body) =>
        ({ ok: true, result: JSON.parse(body).offset === 32 ? [] : [update] }) });
      next = (cursor, count) => poll("telegram.bot.updates", {}, cursor, count);
      expected = { eventId: "telegram:1:31" };
      break;
    }
    case "feishu":
      // Live socket only: the workspace suite checks restart gaps, not replay.
      return;
  }
  const page = await next(checkpoint, 1);
  assert.notEqual(page.cursor, checkpoint);
  assert.partialDeepStrictEqual(page.events[0], expected);
  const id = page.events[0].eventId;
  assert.ok(typeof id === "string" && id.length > 0);
  assert.equal((await next(checkpoint, 1)).events[0].eventId, id);
  await next(page.cursor, 0);
  console.log(`${plugin}: events/poll replay and resume OK`);
}

const [plugin, archive, ...rest] = process.argv.slice(2);
assert.ok(/^(email|feishu|github|ntfy|telegram)$/.test(plugin) && archive && !rest.length,
  "usage: node scripts/mcp_plugin_smoke.mjs <email|feishu|github|ntfy|telegram> <tarball-or-single-file.js>");
const tarball = resolve(archive);
const singleFile = tarball.endsWith(".js");
assert.ok(singleFile || tarball.endsWith(".tgz"),
  "The smoke artifact must be an npm tarball (.tgz) or a single-file bundle (.js)");
const singleFileVersion = singleFile
  ? new RegExp(`^agentinbox-${plugin}-mcp-([0-9A-Za-z.+-]+)\\.js$`).exec(basename(tarball))?.[1]
  : undefined;
assert.ok(!singleFile || singleFileVersion, `Expected agentinbox-${plugin}-mcp-<version>.js`);
const name = `@holon-run/agentinbox-plugin-${plugin}`;
const bin = `agentinbox-${plugin}-mcp`;
const cwd = mkdtempSync(join(realpathSync(tmpdir()),
  singleFile ? "agentinbox-mcp-single-file-" : "agentinbox-mcp-smoke-"));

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
  let executable;
  let executableArgs = [];
  let pkgVersion;
  if (singleFile) {
    // The artifact must run from a clean directory without node_modules or repo files.
    const artifactName = basename(tarball);
    copyFileSync(tarball, join(cwd, artifactName));
    assert.deepEqual(readdirSync(cwd), [artifactName]);
    executable = process.execPath;
    executableArgs = [join(cwd, artifactName)];
    pkgVersion = singleFileVersion;
  } else {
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
    executable = join(modules, ".bin", bin);
    assert.equal(realpathSync(executable), join(installed, pkg.bin[bin]));
    pkgVersion = pkg.version;
  }

  const protocolVersion = "2025-11-25";
  const requests = [
    { id: 1, method: "initialize", params: {
      protocolVersion, capabilities: {}, clientInfo: { name: "pack-smoke", version: "1.0.0" },
    } },
    { method: "notifications/initialized" },
    { id: 2, method: "events/list" },
    { id: 3, method: "tools/list" },
  ];
  const probe = spawnSync(executable, executableArgs, {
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
  if (singleFile) assert.equal(initialize?.serverInfo?.version, pkgVersion);
  assert.ok(initialize?.capabilities?.extensions?.["io.modelcontextprotocol/events"]);
  const events = replies.get(2);
  assert.equal(events?.resultType, "complete");
  assert.ok(Array.isArray(events?.events) && events.events.length > 0, "missing event descriptors");
  const tools = replies.get(3)?.tools;
  assert.ok(Array.isArray(tools) && tools.length > 0, "missing tool descriptors");
  // Keep the unconfigured discovery check above. Exercise the installed bin
  // again with synthetic credentials and a loopback-only provider.
  const test = fixture(plugin);
  const routes = [];
  let writeMode;
  let handlers = { [test.route]: () => test.response };
  if (test.countRoute) handlers[test.countRoute] = () => ({ ok: true, result: 2 });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const route = `${req.method} ${url.pathname}`;
    routes.push(route);
    if (!handlers[route]) return res.writeHead(404).end();
    let input = "";
    for await (const chunk of req) input += chunk;
    // Drop the acknowledgement only after the complete write reached us.
    if (writeMode === "disconnect") return res.destroy();
    if (writeMode === "reject") {
      return res.writeHead(403, { "content-type": "application/json" }).end('{"message":"Forbidden"}');
    }
    const body = handlers[route](url.searchParams, input);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(typeof body === "string" ? body + "\n" : JSON.stringify(body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const childEnv = { ...env, ...test.env };
  if (test.baseKey) childEnv[test.baseKey] = base;

  const smtpState = { mode: "success", connections: 0 };
  let smtpServer;
  let smtpPort;
  let smtpCertPath;
  if (singleFile && plugin === "email") {
    const keyPath = join(cwd, "smtp-key.pem");
    smtpCertPath = join(cwd, "smtp-cert.pem");
    const generated = spawnSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", keyPath, "-out", smtpCertPath, "-days", "2",
      "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1",
    ], { encoding: "utf8", timeout: 30_000 });
    if (generated.error) throw generated.error;
    assert.equal(generated.status, 0, generated.stderr || "openssl failed to create the TLS fixture");
    smtpServer = createTlsServer({
      key: readFileSync(keyPath),
      cert: readFileSync(smtpCertPath),
    }, smtpConnectionHandler(smtpState));
    smtpServer.on("tlsClientError", () => {});
    smtpServer.listen(0, "127.0.0.1");
    await once(smtpServer, "listening");
    smtpPort = smtpServer.address().port;
  }

  try {
    assert.ok(tools.some((t) => t.name === test.tool.name), `missing ${test.tool.name}`);
    if (plugin === "email") {
      // Gmail's production origin is fixed. Redirect fetch only in this test child.
      const transportImport = singleFile ? "" : 'import { createRequire } from "node:module";';
      const transportStub = singleFile ? "" : `
        // Stub the mail transport at the installed plugin's dependency boundary.
        const require = createRequire(${JSON.stringify(realpathSync(executable))});
        require("nodemailer").createTransport = () => ({
          async sendMail(letter) {
            const response = await request("${base}/submit", {
              method: "POST", body: JSON.stringify(letter.envelope),
            });
            if (!response.ok) return { accepted: [], rejected: letter.envelope.to };
            return response.json();
          },
          close() {},
        });
      `;
      writeFileSync(join(cwd, "gmail-fixture.mjs"), `
        ${transportImport}
        const request = globalThis.fetch;
        globalThis.fetch = (input, init) => {
          const url = new URL(input);
          if (url.origin !== "https://gmail.googleapis.com") throw new Error("unexpected origin");
          return request("${base}" + url.pathname + url.search, init);
        };
        ${transportStub}
      `);
    }
    async function rpc(method, params, expectToolError = false) {
      const call = promisify(execFile)(executable, executableArgs, { cwd, env: childEnv, timeout: 10_000 });
      const frames = [...requests.slice(0, 2), { id: 4, method, params }];
      call.child.stdin.end(frames.map((r) => JSON.stringify({ jsonrpc: "2.0", ...r })).join("\n") + "\n");
      const { stdout } = await call;
      const responses = stdout.trim().split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(responses.map((r) => r.id).sort(), [1, 4]);
      for (const reply of responses) {
        assert.equal(reply.jsonrpc, "2.0");
        assert.ok(reply.result && !reply.error, JSON.stringify(reply));
        assert.equal(reply.result.isError ?? false, reply.id === 4 && expectToolError, JSON.stringify(reply));
      }
      return responses.find((r) => r.id === 4).result;
    }
    const result = await rpc("tools/call", test.tool);
    assert.partialDeepStrictEqual(result.structuredContent, test.expected);
    assert.deepEqual(routes, [test.route, test.countRoute].filter(Boolean));
    await checkRecovery(plugin, rpc, (next) => { handlers = next; });

    const write = outboundFixture(plugin);
    Object.assign(childEnv, write.env);
    handlers = { [write.route]: () => write.response };
    const smtpWrite = singleFile && plugin === "email";
    if (smtpWrite) {
      Object.assign(childEnv, {
        EMAIL_SMTP_HOST: "127.0.0.1",
        EMAIL_SMTP_PORT: String(smtpPort),
        NODE_EXTRA_CA_CERTS: smtpCertPath,
      });
    }
    if (plugin === "email") {
      routes.length = 0;
      const before = smtpState.connections;
      const denied = await rpc("tools/call", { ...write.tool,
        arguments: { ...write.tool.arguments, to: "blocked@example.test" } }, true);
      assert.match(denied.content[0].text, /recipient is not authorized/i);
      assert.deepEqual(routes, []);
      if (smtpWrite) assert.equal(smtpState.connections, before, "blocked recipient reached SMTP");
    }
    for (const mode of ["success", "reject", "disconnect"]) {
      writeMode = mode;
      routes.length = 0;
      smtpState.mode = mode;
      const before = smtpState.connections;
      const reply = await rpc("tools/call", write.tool, mode !== "success");
      if (smtpWrite) {
        assert.equal(smtpState.connections, before + 1, `${plugin} ${mode}: expected one SMTP connection`);
        assert.deepEqual(routes, [], `${plugin} ${mode}: expected no HTTP writes`);
      } else {
        assert.deepEqual(routes, [write.route], `${plugin} ${mode}: expected exactly one write`);
      }
      if (mode === "success") {
        assert.partialDeepStrictEqual(reply.structuredContent, write.expected);
      } else {
        assert.ok(reply.content[0].text.trim());
        if (plugin === "email") assert.match(reply.content[0].text, /acceptance unknown/i);
      }
    }
    console.log(`${plugin}: ${write.tool.name} acknowledgement, rejection and lost response OK`);
  } finally {
    server.close();
    smtpServer?.close();
  }
  console.log(`${name}@${pkgVersion}: ${singleFile ? "single-file artifact in empty dir" : "installed bin"}, `
    + `initialize, events/list, tools/list and ${test.tool.name} OK`);
} finally {
  rmSync(cwd, { force: true, recursive: true });
}
