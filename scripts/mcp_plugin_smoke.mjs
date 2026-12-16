import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readPluginManifest, verifyBundleChecksum } from "./bundle_mcp_plugin.mjs";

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

function createLoopbackImapServer() {
  return createNetServer((socket) => {
    socket.write("* OK IMAP4rev1 Service Ready\r\n");
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\r\n")) {
        const idx = buf.indexOf("\r\n");
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const m = /^(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
        if (!m) continue;
        const [, tag, rawCmd] = m;
        const cmd = rawCmd.toUpperCase();
        if (cmd === "CAPABILITY") {
          socket.write("* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n");
          socket.write(`${tag} OK CAPABILITY completed\r\n`);
        } else if (cmd === "LOGIN") {
          socket.write(`${tag} OK LOGIN completed\r\n`);
        } else if (cmd === "EXAMINE" || cmd === "SELECT") {
          socket.write("* 1 EXISTS\r\n");
          socket.write("* OK [UIDVALIDITY 42] UIDs valid\r\n");
          socket.write("* OK [UIDNEXT 2] Predicted next UID\r\n");
          socket.write(`${tag} OK [READ-ONLY] EXAMINE completed\r\n`);
        } else if (cmd === "UID") {
          if (/SEARCH/i.test(line)) {
            socket.write("* SEARCH 1\r\n");
            socket.write(`${tag} OK UID SEARCH completed\r\n`);
          } else if (/FETCH/i.test(line)) {
            socket.write(
              `* 1 FETCH (UID 1 INTERNALDATE "01-Jan-2026 00:00:00 +0000" ` +
              `ENVELOPE ("Thu, 01 Jan 2026 00:00:00 +0000" "Bundled IMAP" ` +
              `(("Sender" NIL "sender" "example.test")) NIL NIL ` +
              `(("Me" NIL "me" "example.test")) NIL NIL NIL "<m1@example.test>") ` +
              `BODYSTRUCTURE ("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 5 1))\r\n`,
            );
            socket.write(`${tag} OK UID FETCH completed\r\n`);
          }
        } else if (cmd === "LOGOUT") {
          socket.write("* BYE Logging out\r\n");
          socket.write(`${tag} OK LOGOUT completed\r\n`);
          socket.end();
        } else {
          socket.write(`${tag} OK ${cmd} completed\r\n`);
        }
      }
    });
  });
}

function createLoopbackSmtpServer(getMode, onSubmission) {
  return createNetServer((socket) => {
    socket.write("220 smtp.invalid ESMTP Ready\r\n");
    let buf = "";
    let inData = false;
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (inData) {
        const endIdx = buf.indexOf("\r\n.\r\n");
        if (endIdx !== -1) {
          buf = buf.slice(endIdx + 5);
          inData = false;
          onSubmission();
          const mode = getMode();
          if (mode === "disconnect") {
            socket.destroy();
            return;
          }
          if (mode === "reject") {
            socket.write("550 5.7.1 Rejected\r\n");
            return;
          }
          socket.write("250 2.0.0 OK queued\r\n");
        }
        return;
      }
      while (buf.includes("\r\n")) {
        const idx = buf.indexOf("\r\n");
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO")) {
          socket.write("250-smtp.invalid\r\n250 AUTH PLAIN LOGIN\r\n");
        } else if (upper.startsWith("AUTH")) {
          socket.write("235 2.7.0 Authentication successful\r\n");
        } else if (upper.startsWith("MAIL FROM") || upper.startsWith("RCPT TO")) {
          socket.write("250 2.1.0 OK\r\n");
        } else if (upper === "DATA") {
          inData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
          break;
        } else if (upper === "QUIT") {
          socket.write("221 Bye\r\n");
          socket.end();
        } else {
          socket.write("250 OK\r\n");
        }
      }
    });
  });
}

function parseCli(argv) {
  if (argv[0] === "--bundle") {
    const rest = argv.slice(1);
    const plugin = rest[0];
    const target = rest[1];
    let sha256Path = null;
    for (let i = 2; i < rest.length; i++) {
      if (rest[i] === "--sha256") {
        sha256Path = rest[++i];
      } else {
        assert.fail(`Unexpected argument: ${rest[i]}`);
      }
    }
    assert.ok(
      /^(email|feishu|github|ntfy|telegram)$/.test(plugin) && target && (!rest.includes("--sha256") || sha256Path),
      "usage: node scripts/mcp_plugin_smoke.mjs --bundle <email|feishu|github|ntfy|telegram> <bundle.cjs> [--sha256 <bundle.cjs.sha256>]",
    );
    return { mode: "bundle", plugin, target: resolve(target), sha256Path: sha256Path ? resolve(sha256Path) : null };
  }
  const [plugin, archive, ...rest] = argv;
  assert.ok(
    /^(email|feishu|github|ntfy|telegram)$/.test(plugin) && archive && !rest.length,
    "usage: node scripts/mcp_plugin_smoke.mjs <email|feishu|github|ntfy|telegram> <tarball>\n" +
      "   or: node scripts/mcp_plugin_smoke.mjs --bundle <email|feishu|github|ntfy|telegram> <bundle.cjs> [--sha256 <bundle.cjs.sha256>]",
  );
  return { mode: "tarball", plugin, target: resolve(archive), sha256Path: null };
}

function assertOutsideRepo(dirPath) {
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const fromRepo = relative(repo, dirPath);
  assert.ok(
    isAbsolute(fromRepo) || fromRepo.startsWith(`..${sep}`),
    "Set TMPDIR to a directory outside the checkout for the smoke install",
  );
}

const cli = parseCli(process.argv.slice(2));
const { mode, plugin, target, sha256Path } = cli;
const name = `@holon-run/agentinbox-plugin-${plugin}`;
const bin = `agentinbox-${plugin}-mcp`;
const scratchRoot = mkdtempSync(join(realpathSync(tmpdir()), "agentinbox-mcp-smoke-"));

try {
  assertOutsideRepo(scratchRoot);

  // Don't inherit provider credentials, npm config, NODE_PATH, or NODE_OPTIONS.
  // The ntfy plugin exposes its publish tool only under an explicit host policy,
  // and handshake smoke tests must never contact a real server.
  const pluginEnv = plugin === "ntfy"
    ? { NTFY_BASE_URL: "https://ntfy.invalid", NTFY_TOPICS: "smoke",
        NTFY_PUBLISH_POLICY: '{"tools":["publish_message"],"topics":["smoke"]}' }
    : {};

  let cwd = scratchRoot;
  let spawnCmd;
  let spawnArgs;
  let expectedVersion;
  let fixtureDir = scratchRoot;
  let executableRealpath;

  if (mode === "tarball") {
    const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: cwd, ...pluginEnv };
    writeFileSync(join(cwd, "package.json"), '{"name":"mcp-smoke","private":true}\n');
    const install = spawnSync("npm", [
      "install", "--engine-strict", "--omit=dev", "--no-audit", "--no-fund",
      "--registry=https://registry.npmjs.org", target,
    ], { cwd, env, stdio: "inherit", timeout: 120_000 });
    if (install.error) throw install.error;
    assert.equal(install.status, 0, `npm install failed for ${target}`);

    const modules = join(cwd, "node_modules");
    const installed = join(modules, name);
    const pkg = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
    assert.equal(pkg.name, name);
    assert.equal(pkg.bin?.[bin], "dist/src/server.js");
    assert.equal(realpathSync(installed), installed);
    const executable = join(modules, ".bin", bin);
    executableRealpath = join(installed, pkg.bin[bin]);
    assert.equal(realpathSync(executable), executableRealpath);
    spawnCmd = executable;
    spawnArgs = [];
    expectedVersion = pkg.version;
  } else {
    const manifest = readPluginManifest(plugin);
    expectedVersion = manifest.version;

    const stat = lstatSync(target);
    assert.ok(stat.isFile() && !stat.isSymbolicLink(), `Bundle must be a regular non-symlink file: ${target}`);
    assert.ok(readFileSync(target, "utf8").startsWith("#!/usr/bin/env node\n"), "Bundle must start with node shebang");
    if (sha256Path) {
      const verified = verifyBundleChecksum(target, sha256Path);
      console.log(`${verified.filename}: SHA-256 verified (${verified.sha256})`);
    }

    // Keep the execution working directory completely empty (zero files, zero node_modules),
    // and place ONLY the copied single-file bundle inside artifactDir.
    cwd = join(scratchRoot, "empty-cwd");
    const artifactDir = join(scratchRoot, "artifact");
    fixtureDir = join(scratchRoot, "fixture");
    mkdirSync(cwd);
    mkdirSync(artifactDir);
    mkdirSync(fixtureDir);

    const copiedBundle = join(artifactDir, basename(target));
    copyFileSync(target, copiedBundle);
    chmodSync(copiedBundle, 0o755);
    assert.deepEqual(readdirSync(cwd), [], "Expected empty working directory before bundle run");
    assert.deepEqual(readdirSync(artifactDir), [basename(target)], "Expected only single-file bundle in artifactDir");

    executableRealpath = copiedBundle;
    spawnCmd = process.execPath;
    spawnArgs = [copiedBundle];
  }

  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: cwd, ...pluginEnv };
  const protocolVersion = "2025-11-25";
  const requests = [
    { id: 1, method: "initialize", params: {
      protocolVersion, capabilities: {}, clientInfo: { name: "pack-smoke", version: "1.0.0" },
    } },
    { method: "notifications/initialized" },
    { id: 2, method: "events/list" },
    { id: 3, method: "tools/list" },
  ];
  const discoveryRequests = [{ id: 0, method: "server/discover" }, ...requests];
  const probeInput = discoveryRequests.map((request) => JSON.stringify({ jsonrpc: "2.0", ...request })).join("\n") + "\n";

  const checkDiscovery = (cmd, args) => {
    const probe = spawnSync(cmd, args, { cwd, env, encoding: "utf8", timeout: 10_000, input: probeInput });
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
    assert.equal(replies.size, 4);
    const discover = replies.get(0);
    assert.equal(discover?.resultType, "complete");
    assert.ok(discover?.capabilities?.extensions?.["io.modelcontextprotocol/events"]);
    assert.deepEqual(discover?._meta?.["io.modelcontextprotocol/serverInfo"], {
      name: bin,
      version: expectedVersion,
    });
    const initialize = replies.get(1);
    assert.equal(initialize?.protocolVersion, protocolVersion);
    assert.equal(initialize?.serverInfo?.name, bin);
    assert.equal(initialize?.serverInfo?.version, expectedVersion);
    assert.ok(initialize?.capabilities?.extensions?.["io.modelcontextprotocol/events"]);
    const events = replies.get(2);
    assert.equal(events?.resultType, "complete");
    assert.ok(Array.isArray(events?.events) && events.events.length > 0, "missing event descriptors");
    const tools = replies.get(3)?.tools;
    assert.ok(Array.isArray(tools) && tools.length > 0, "missing tool descriptors");
    return tools;
  };

  const tools = checkDiscovery(spawnCmd, spawnArgs);
  if (mode === "bundle") {
    // Also verify direct shebang execution from the empty working directory.
    checkDiscovery(executableRealpath, []);
    if (plugin === "github") {
      const ver = spawnSync(process.execPath, [executableRealpath, "--version"], {
        cwd, env, encoding: "utf8", timeout: 10_000,
      });
      if (ver.error) throw ver.error;
      assert.equal(ver.status, 0, ver.stderr);
      assert.equal(ver.stdout.trim(), expectedVersion);
    }
  }

  // Keep the unconfigured discovery check above. Exercise the artifact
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

  let imapServer = null;
  let smtpServer = null;
  let smtpSubmissions = 0;

  try {
    assert.ok(tools.some((t) => t.name === test.tool.name), `missing ${test.tool.name}`);
    if (plugin === "email") {
      if (mode === "tarball") {
        // Gmail's production origin is fixed. Redirect fetch only in this test child.
        writeFileSync(join(fixtureDir, "gmail-fixture.mjs"), `
          import { createRequire } from "node:module";
          const request = globalThis.fetch;
          globalThis.fetch = (input, init) => {
            const url = new URL(input);
            if (url.origin !== "https://gmail.googleapis.com") throw new Error("unexpected origin");
            return request("${base}" + url.pathname + url.search, init);
          };
          // Stub the mail transport at the installed plugin's dependency boundary.
          const require = createRequire(${JSON.stringify(executableRealpath)});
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
        `);
      } else {
        // In single-file bundle mode there is no node_modules to require("nodemailer").
        // Exercise the real bundled imapflow and nodemailer transports over loopback sockets.
        imapServer = createLoopbackImapServer();
        smtpServer = createLoopbackSmtpServer(() => writeMode, () => { smtpSubmissions += 1; });
        imapServer.listen(0, "127.0.0.1");
        smtpServer.listen(0, "127.0.0.1");
        await Promise.all([once(imapServer, "listening"), once(smtpServer, "listening")]);
        const imapPort = imapServer.address().port;
        const smtpPort = smtpServer.address().port;
        const fixturePath = join(fixtureDir, "email-bundle-fixture.mjs");
        writeFileSync(fixturePath, `
          import { createRequire } from "node:module";
          const request = globalThis.fetch;
          globalThis.fetch = (input, init) => {
            const url = new URL(input);
            if (url.origin !== "https://gmail.googleapis.com") throw new Error("unexpected origin");
            return request("${base}" + url.pathname + url.search, init);
          };
          const require = createRequire(import.meta.url);
          const tls = require("node:tls");
          const net = require("node:net");
          const origConnect = tls.connect.bind(tls);
          const allowedPorts = new Set([${imapPort}, ${smtpPort}]);
          tls.connect = function(opts, cb) {
            if (opts && opts.host === "127.0.0.1" && allowedPorts.has(Number(opts.port))) {
              const sock = net.connect({ host: "127.0.0.1", port: Number(opts.port) }, () => {
                sock.authorized = true;
                if (typeof cb === "function") cb();
                sock.emit("secureConnect");
              });
              return sock;
            }
            return origConnect(opts, cb);
          };
        `);
        childEnv.NODE_OPTIONS = `--import=${fixturePath}`;
      }
    }

    async function rpc(method, params, expectToolError = false, envOverride = childEnv) {
      const call = promisify(execFile)(spawnCmd, spawnArgs, { cwd, env: envOverride, timeout: 10_000 });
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

    if (mode === "bundle" && plugin === "email") {
      // Explicitly verify the bundled imapflow runtime dependency in the empty directory.
      const imapEnv = {
        ...env,
        NODE_OPTIONS: childEnv.NODE_OPTIONS,
        EMAIL_PROVIDER: "imap",
        EMAIL_IMAP_HOST: "127.0.0.1",
        EMAIL_IMAP_PORT: String(imapServer.address().port),
        EMAIL_USERNAME: "demo",
        EMAIL_PASSWORD: "secret",
      };
      const imapPage = await rpc("events/poll", {
        name: "email.message.received",
        arguments: { provider: "imap", initialFetchLimit: 1 },
        cursor: null,
      }, false, imapEnv);
      assert.equal(imapPage.resultType, "complete");
      assert.equal(imapPage.events.length, 1);
      assert.partialDeepStrictEqual(imapPage.events[0], {
        data: { messageId: "42:1", subject: "Bundled IMAP", from: "sender@example.test" },
      });
      const drained = await rpc("events/poll", {
        name: "email.message.received",
        arguments: { provider: "imap", initialFetchLimit: 1 },
        cursor: imapPage.cursor,
      }, false, imapEnv);
      assert.equal(drained.events.length, 0);
      console.log("email: bundled imapflow events/poll OK");
    }

    const write = outboundFixture(plugin);
    Object.assign(childEnv, write.env);
    if (mode === "bundle" && plugin === "email") {
      childEnv.EMAIL_SMTP_HOST = "127.0.0.1";
      childEnv.EMAIL_SMTP_PORT = String(smtpServer.address().port);
    }
    handlers = { [write.route]: () => write.response };
    if (plugin === "email") {
      routes.length = 0;
      smtpSubmissions = 0;
      const denied = await rpc("tools/call", { ...write.tool,
        arguments: { ...write.tool.arguments, to: "blocked@example.test" } }, true);
      assert.match(denied.content[0].text, /recipient is not authorized/i);
      assert.deepEqual(routes, []);
      assert.equal(smtpSubmissions, 0);
    }
    for (const outcome of ["success", "reject", "disconnect"]) {
      writeMode = outcome;
      routes.length = 0;
      smtpSubmissions = 0;
      const reply = await rpc("tools/call", write.tool, outcome !== "success");
      if (mode === "bundle" && plugin === "email") {
        assert.equal(smtpSubmissions, 1, `email ${outcome}: expected exactly one SMTP submission`);
      } else {
        assert.deepEqual(routes, [write.route], `${plugin} ${outcome}: expected exactly one write`);
      }
      if (outcome === "success") {
        assert.partialDeepStrictEqual(reply.structuredContent, write.expected);
      } else {
        assert.ok(reply.content[0].text.trim());
        if (plugin === "email") assert.match(reply.content[0].text, /acceptance unknown/i);
      }
    }
    console.log(`${plugin}: ${write.tool.name} acknowledgement, rejection and lost response OK`);

    if (mode === "bundle") {
      assert.deepEqual(readdirSync(cwd), [], "Single-file bundle must not create files in empty working directory");
    }
  } finally {
    server.close();
    if (imapServer) imapServer.close();
    if (smtpServer) smtpServer.close();
  }
  const label = mode === "bundle" ? `${basename(target)} (single-file bundle)` : `${name}@${expectedVersion} (installed bin)`;
  console.log(`${label}: initialize, events/list, tools/list and ${test.tool.name} OK`);
} finally {
  rmSync(scratchRoot, { force: true, recursive: true });
}
