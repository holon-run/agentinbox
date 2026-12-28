import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { installSmokeTarball } from "./mcp_plugin_install.mjs";

function fixture(plugin) {
  switch (plugin) {
    case "gitea":
      return {
        baseKey: "GITEA_URL",
        tool: { name: "get_pull_request", arguments: { repo: "demo/project", number: 7 } },
        route: "GET /api/v1/repos/demo/project/pulls/7",
        response: { number: 7, title: "Offline PR" }, expected: { title: "Offline PR" },
      };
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
    case "gitea":
      return {
        env: { GITEA_TOKEN: "fake" },
        tool: { name: "add_comment", arguments: { repo: "demo/project", number: 7, body: "test" } },
        route: "POST /api/v1/repos/demo/project/issues/7/comments",
        response: { id: 8 }, expected: { status: "sent", commentId: 8 },
      };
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
          EMAIL_SMTP_FROM: "sender@example.test",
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

// github-mcp replay contract (#376): every event plane runs through the
// installed stdio bin. Each rpc call is a new process, so cursor retry,
// restart resume, stable event IDs and maxEvents pagination boundaries are
// checked against real MCP frames and a loopback GitHub fixture.
async function checkGithubReplay(rpc, serve) {
  const poll = async (name, args, cursor, extra = {}) => {
    const page = await rpc("events/poll", { name, arguments: args, cursor, ...extra });
    assert.equal(page.resultType, "complete");
    assert.ok(typeof page.cursor === "string" && page.cursor.length > 0);
    assert.equal(page.truncated, false);
    return page;
  };
  const replayOnce = async (name, args, cursor, extra, count) => {
    const first = await poll(name, args, cursor, extra);
    assert.equal(first.events.length, count);
    const retry = await poll(name, args, cursor, extra);
    assert.deepEqual(retry.events.map((event) => event.eventId),
      first.events.map((event) => event.eventId));
    return first;
  };
  const now = Date.now();
  const at = (offsetMs) => new Date(now + offsetMs).toISOString();
  const issueEvent = (id, number, offsetMs) => ({
    id, type: "IssuesEvent", actor: { login: "demo" }, created_at: at(offsetMs),
    payload: { action: "opened", issue: { number, title: `issue ${number}` } },
  });
  const commentEvent = (id, commentId, offsetMs) => ({
    id, type: "IssueCommentEvent", actor: { login: "reviewer" }, created_at: at(offsetMs),
    payload: {
      action: "created",
      issue: { number: 7, title: "Offline PR",
        pull_request: { url: "https://api.github.test/repos/demo/project/pulls/7" } },
      comment: { id: commentId, body: `comment ${commentId}`, created_at: at(offsetMs) },
    },
  });

  // github.repo.events: baseline, two feed events, maxEvents pagination.
  {
    const feed = [];
    serve({
      "GET /repos/demo/project/events": () => feed,
      "GET /repos/demo/project/pulls": () => [],
    });
    const args = { repo: "demo/project" };
    const baseline = await poll("github.repo.events", args, null);
    assert.deepEqual(baseline.events, []);
    feed.push(issueEvent("101", 7, 1_000), issueEvent("102", 8, 2_000));
    const page1 = await replayOnce("github.repo.events", args, baseline.cursor, { maxEvents: 1 }, 1);
    assert.equal(page1.hasMore, true);
    const page2 = await poll("github.repo.events", args, page1.cursor, { maxEvents: 1 });
    assert.equal(page2.events.length, 1);
    assert.notEqual(page2.events[0].eventId, page1.events[0].eventId);
    // The delivery budget was fully consumed, so /pulls compensation could not
    // run yet; one drain poll proves the boundary and clears hasMore.
    const drained = await poll("github.repo.events", args, page2.cursor, { maxEvents: 1 });
    assert.deepEqual(drained.events, []);
    assert.equal(drained.hasMore, false);
  }

  // github.repo.events saturated-window gap (#390): a non-empty baseline,
  // then 320 upstream events with GitHub's 300-item visible cap. The
  // three-page scan shares no ID with the committed cursor, so draining
  // yields 300 distinct business events plus one possible-gap diagnostic.
  {
    const all = Array.from({ length: 320 }, (_, index) =>
      issueEvent(String(1000 + index), 1000 + index, index * 1_000));
    const visible = all.slice(0, 300);
    let feed = [issueEvent("100", 100, -60_000)];
    serve({
      "GET /repos/demo/project/events": (query) => {
        const page = Number(query.get("page") ?? "1");
        return feed.length <= 100 ? feed : visible.slice((page - 1) * 100, page * 100);
      },
      "GET /repos/demo/project/pulls": () => [],
    });
    const args = { repo: "demo/project" };
    const baseline = await poll("github.repo.events", args, null);
    assert.deepEqual(baseline.events, []);
    feed = visible;
    const business = new Set();
    const diagnostics = [];
    let cursor = baseline.cursor;
    let firstPage;
    for (let round = 0; round < 5; round += 1) {
      const page = await poll("github.repo.events", args, cursor, { maxEvents: 200 });
      if (round === 0) firstPage = page;
      for (const event of page.events) {
        if (event.data?.synthetic === true) diagnostics.push(event);
        else business.add(event.eventId);
      }
      cursor = page.cursor;
      if (!page.hasMore) break;
    }
    assert.equal(business.size, 300);
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].data.possibleGap, true);
    assert.equal(diagnostics[0].data.reason, "repository_window_no_overlap");
    const retried = await poll("github.repo.events", args, baseline.cursor, { maxEvents: 200 });
    assert.deepEqual(retried.events.map((event) => event.eventId),
      firstPage.events.map((event) => event.eventId));
    console.log("github: repo.events saturated-window gap diagnostic OK (300 business + 1 diagnostic)");
  }

  // github.pr.activity: baseline snapshot, two PR comments, pagination.
  {
    const pull = {
      number: 7, state: "open", merged: false, title: "Offline PR", body: "",
      user: { login: "demo" }, html_url: "https://github.test/demo/project/pull/7",
      head: { ref: "feature", sha: "abcdef1234567890" }, base: { ref: "main" },
      created_at: at(-60_000), updated_at: at(0),
    };
    const feed = [];
    serve({
      "GET /repos/demo/project/pulls/7": () => pull,
      "GET /repos/demo/project/events": () => feed,
      "GET /repos/demo/project/issues/7/comments": () => [],
      "GET /repos/demo/project/pulls/7/comments": () => [],
      "GET /repos/demo/project/pulls/7/reviews": () => [],
    });
    const args = { repo: "demo/project", number: 7 };
    const baseline = await poll("github.pr.activity", args, null);
    assert.equal(baseline.events.length, 1);
    assert.equal(baseline.events[0].data.action, "observed");
    feed.push(commentEvent("201", 501, 1_000), commentEvent("202", 502, 2_000));
    const page1 = await replayOnce("github.pr.activity", args, baseline.cursor, { maxEvents: 1 }, 1);
    assert.equal(page1.hasMore, true);
    const page2 = await poll("github.pr.activity", args, page1.cursor, { maxEvents: 1 });
    assert.equal(page2.events.length, 1);
    assert.notEqual(page2.events[0].eventId, page1.events[0].eventId);
    assert.equal(page2.hasMore, false);
  }

  // github.pr.checks_settled: closed PR yields settlement + terminal events.
  {
    const headSha = "abcdef1234567890";
    const closedAt = at(0);
    const pull = {
      number: 7, state: "closed", merged: true, merged_at: closedAt, closed_at: closedAt,
      title: "Offline PR", user: { login: "demo" },
      html_url: "https://github.test/demo/project/pull/7",
      head: { ref: "feature", sha: headSha }, base: { ref: "main" },
      created_at: at(-600_000), updated_at: at(0),
    };
    const runs = [{
      id: 9001, workflow_id: 77, name: "ci", display_title: "Offline PR", status: "completed",
      conclusion: "success", event: "pull_request", head_sha: headSha, head_branch: "feature",
      run_number: 1, run_attempt: 1, created_at: at(-300_000), updated_at: at(-60_000),
      html_url: "https://github.test/demo/project/actions/runs/9001", pull_requests: [{ number: 7 }],
    }];
    serve({
      "GET /repos/demo/project/pulls/7": () => pull,
      "GET /repos/demo/project/actions/runs": () => ({ total_count: runs.length, workflow_runs: runs }),
    });
    const args = { repo: "demo/project", number: 7 };
    const page1 = await poll("github.pr.checks_settled", args, null, { maxEvents: 1 });
    assert.equal(page1.events.length, 1);
    assert.equal(page1.hasMore, true);
    const page2 = await poll("github.pr.checks_settled", args, page1.cursor);
    assert.equal(page2.hasMore, false);
    assert.ok(page2.events.length >= 1);
    assert.notEqual(page2.events[0].eventId, page1.events[0].eventId);
    // #376 review: retrying the SAME older cursor (page1.cursor) must
    // re-derive the same candidate set, so the eventId list matches page2
    // exactly. This fails if the cursor decode/replay path is broken, which
    // a null retry would never catch.
    const page2Retry = await poll("github.pr.checks_settled", args, page1.cursor);
    assert.deepEqual(page2Retry.events.map((event) => event.eventId), page2.events.map((event) => event.eventId));
    assert.equal(page2Retry.hasMore, page2.hasMore);
  }

  // github.repo.ci_runs: one in-progress run changes and another completes.
  {
    const run = (overrides = {}) => ({
      id: 9001, run_attempt: 1, workflow_id: 902, name: "Build", head_branch: "main",
      head_sha: "abcdef123456789", event: "push", status: "in_progress", conclusion: null,
      html_url: "https://github.test/demo/project/actions/runs/9001", pull_requests: [],
      created_at: at(-60_000), updated_at: at(-30_000), ...overrides,
    });
    let runs = [run()];
    serve({
      "GET /repos/demo/project/actions/runs": () => ({ total_count: runs.length, workflow_runs: runs }),
    });
    const args = { repo: "demo/project" };
    const baseline = await poll("github.repo.ci_runs", args, null);
    assert.deepEqual(baseline.events, []);
    runs = [
      run({ status: "completed", conclusion: "success", updated_at: at(-10_000) }),
      run({ id: 9002, workflow_id: 903, name: "Lint", status: "completed", conclusion: "failure",
        html_url: "https://github.test/demo/project/actions/runs/9002", updated_at: at(-5_000) }),
    ];
    const page1 = await replayOnce("github.repo.ci_runs", args, baseline.cursor, { maxEvents: 1 }, 1);
    assert.equal(page1.hasMore, true);
    const page2 = await poll("github.repo.ci_runs", args, page1.cursor, { maxEvents: 1 });
    assert.equal(page2.events.length, 1);
    assert.notEqual(page2.events[0].eventId, page1.events[0].eventId);
    assert.equal(page2.hasMore, false);
  }

  console.log("github: four event planes replay, resume and paginate OK");
}

// Each poll starts a new process. The host passes back only the opaque
// checkpoint, including the old one when simulating an interrupted commit.
async function checkRecovery(plugin, rpc, serve) {
  if (plugin === "github") return checkGithubReplay(rpc, serve);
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
    case "gitea": {
      const path = "GET /api/v1/repos/demo/project";
      const pull = { number: 7, state: "open", merged: false, head: { sha: "abc" },
        title: "Offline PR", updated_at: "2026-01-01T00:00:00Z" };
      serve({
        [`${path}/pulls/7`]: () => pull,
        [`${path}/issues/7/comments`]: () => [],
        [`${path}/pulls/7/reviews`]: () => [],
      });
      next = (cursor, count) => poll("gitea.pr.activity", { repo: "demo/project", number: 7 }, cursor, count);
      expected = { name: "gitea.pr.activity" };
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
    case "telegram":
      // Push-only stream (Issue #382): no replayable events/poll; workspace suite checks push delivery and gaps.
      return;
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

// feed-mcp replay contract (#420): the installed stdio bin polls a loopback RSS
// document through real MCP frames. Each call is a new process, so the host
// passes back only the opaque checkpoint: a baseline without replay, stable
// event IDs on replay, conditional requests, explicit upstream errors, the gap
// advisory, and the absence of tools.
async function checkFeedReplay(executable, cwd, env) {
  const feed = (ids, etag) => ({
    etag,
    body: '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Smoke</title>'
      + '<link>https://example.test/</link><description>d</description>'
      + ids.map((id) => `<item><guid isPermaLink="false">${id}</guid><title>${id}</title></item>`).join("")
      + "</channel></rss>",
  });
  let current = feed(["aa", "bb"], '"v1"');
  const validators = [];
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    if (new URL(req.url, "http://localhost").pathname === "/html") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end("<!DOCTYPE html><html><body>login</body></html>");
    }
    validators.push(req.headers["if-none-match"] ?? null);
    if (req.headers["if-none-match"] === current.etag) {
      res.writeHead(304);
      return res.end();
    }
    res.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8", etag: current.etag });
    res.end(current.body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  // Loopback is plaintext, which is exactly what the explicit opt-in is for.
  const childEnv = {
    ...env, FEED_ALLOW_INSECURE_HTTP: "true",
    FEED_SOURCES: JSON.stringify({ smoke: `${base}/feed.xml`, page: `${base}/html` }),
  };
  const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "pack-smoke", version: "1.0.0" },
  } };

  const exec = promisify(execFile);
  async function call(method, params) {
    const frames = [initialize, { jsonrpc: "2.0", method: "notifications/initialized" }];
    // JSON.stringify omits `params` when it is undefined, as the wire expects.
    const child = exec(executable, [], { cwd, env: childEnv, encoding: "utf8", timeout: 10_000 });
    child.child.stdin.end([...frames, { jsonrpc: "2.0", id: 4, method, params }].map(JSON.stringify).join("\n") + "\n");
    const { stdout } = await child;
    const replies = stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(replies.map((reply) => reply.id).sort(), [1, 4]);
    assert.equal(replies.find((reply) => reply.id === 1).result?.serverInfo?.name, "agentinbox-feed-mcp");
    return replies.find((reply) => reply.id === 4);
  }
  const poll = (args, cursor) => call("events/poll", { name: "feed.item.published", arguments: { feed: "smoke", ...args }, cursor });
  const page = (reply) => {
    assert.ok(reply.result && !reply.error, JSON.stringify(reply));
    assert.equal(reply.result.resultType, "complete");
    assert.equal(reply.result.truncated, false);
    return reply.result;
  };
  try {
    assert.deepEqual((await call("tools/list")).result, { tools: [] });
    hits.length = 0;
    const baseline = page(await poll({ initialFetchLimit: 0 }, null));
    assert.equal(baseline.events.length, 0);
    assert.equal(baseline.hasMore, false);
    assert.equal(hits.length, 1);

    current = feed(["aa", "bb", "cc"], '"v2"');
    const next = page(await poll({}, baseline.cursor));
    assert.equal(next.events.length, 1);
    assert.partialDeepStrictEqual(next.events[0], { name: "feed.item.published", data: { feed: "smoke", title: "cc" } });
    assert.equal(next.events[0]._meta["io.holon.inbox"].wakeClass, "windowed");
    assert.deepEqual(validators, [null, '"v1"'], "the stored ETag is sent as a conditional request");
    assert.equal(page(await poll({}, baseline.cursor)).events[0].eventId, next.events[0].eventId,
      "replaying the previous checkpoint must reproduce the same event ID");
    assert.equal(page(await poll({}, next.cursor)).events.length, 0, "the new checkpoint drains without a duplicate");
    assert.equal(validators.at(-1), '"v2"');

    const fresh = page(await poll({}, null));
    assert.deepEqual(fresh.events.map((event) => event.data.title), ["aa", "bb", "cc"], "default initial window");
    current = feed(["xx"], '"v3"');
    const lost = page(await poll({}, fresh.cursor));
    // The record-only advisory precedes the entries delivered in the same poll.
    assert.deepEqual(lost.events.map((event) => [event.data.title, event.data.possibleGap ?? false]), [[undefined, true], ["xx", false]]);
    assert.equal(lost.events[0].data.reason, "anchor_lost");
    assert.equal(lost.events[0]._meta["io.holon.inbox"].wakeClass, "record_only");

    const html = await call("events/poll", { name: "feed.item.published", arguments: { feed: "page" } });
    assert.equal(html.error?.code, -32603);
    assert.deepEqual(html.error.data, { kind: "feed_error" });
    assert.match(html.error.message, /HTML page/u);
    assert.equal((await poll({ feed: "missing" }, null)).error?.code, -32602);
    assert.ok(!JSON.stringify([html, next, lost]).includes(base), "the source URL stays out of events and errors");
  } finally {
    server.close();
  }
  console.log("feed: events/poll replay, conditional request, gap advisory and explicit errors OK");
}

const [plugin, archive, ...rest] = process.argv.slice(2);
assert.ok(/^(email|feed|feishu|gitea|github|ntfy|telegram|wecom)$/.test(plugin) && archive && !rest.length,
  "usage: node scripts/mcp_plugin_smoke.mjs <email|feed|feishu|gitea|github|ntfy|telegram|wecom> <tarball>");
const tarball = resolve(archive);
const name = `@holon-run/agentinbox-plugin-${plugin}`;
const bin = `agentinbox-${plugin}-mcp`;
const cwd = mkdtempSync(join(realpathSync(tmpdir()), "agentinbox-mcp-smoke-"));

try {
  await smoke();
} finally {
  rmSync(cwd, { force: true, recursive: true });
}

async function smoke() {
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const fromRepo = relative(repo, cwd);
  assert.ok(isAbsolute(fromRepo) || fromRepo.startsWith(`..${sep}`),
    "Set TMPDIR to a directory outside the checkout for the smoke install");

  // Don't inherit provider credentials, npm config, NODE_PATH, or NODE_OPTIONS.
  // The ntfy plugin exposes its publish tool only under an explicit host policy,
  // and handshake smoke tests must never contact a real server.
  // Like ntfy, feed-mcp answers the handshake only with a valid host configuration,
  // so the unconfigured probe gets a source that resolves to nothing.
  const pluginEnv = plugin === "ntfy"
    ? { NTFY_BASE_URL: "https://ntfy.invalid", NTFY_TOPICS: "smoke",
        NTFY_PUBLISH_POLICY: '{"tools":["publish_message"],"topics":["smoke"]}' }
    : plugin === "feed"
      ? { FEED_SOURCES: '{"smoke":"https://feeds.invalid/smoke.xml"}' }
      : {};
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: cwd, ...pluginEnv };
  writeFileSync(join(cwd, "package.json"), '{"name":"mcp-smoke","private":true}\n');
  installSmokeTarball({ tarball, cwd, env });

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
  const removedMethods = [
    { id: 4, method: "events/resolve", params: {} },
    { id: 5, method: "events/collect", params: {} },
  ];
  const discoveryRequests = [{ id: 0, method: "server/discover" }, ...requests, ...removedMethods];
  const probe = spawnSync(executable, {
    cwd, env, encoding: "utf8", timeout: 10_000,
    input: discoveryRequests.map((request) => JSON.stringify({ jsonrpc: "2.0", ...request })).join("\n") + "\n",
  });
  if (probe.error) throw probe.error;
  assert.equal(probe.status, 0, probe.stderr);
  const replies = new Map();
  const errors = new Map();
  const removedById = new Map(removedMethods.map((request) => [request.id, request.method]));
  for (const line of probe.stdout.trim().split("\n")) {
    const reply = JSON.parse(line);
    assert.equal(reply.jsonrpc, "2.0");
    assert.ok(!replies.has(reply.id) && !errors.has(reply.id), `duplicate response id ${reply.id}`);
    if (removedById.has(reply.id)) {
      assert.ok(!("result" in reply) && reply.error && typeof reply.error === "object",
        `expected JSON-RPC error for removed method ${removedById.get(reply.id)}: ${line}`);
      assert.equal(reply.error.code, -32601,
        `expected JSON-RPC -32601 for removed method ${removedById.get(reply.id)}: ${line}`);
      errors.set(reply.id, reply.error);
      continue;
    }
    assert.ok(reply.result && !reply.error, line);
    replies.set(reply.id, reply.result);
  }
  assert.equal(replies.size, 4);
  assert.equal(errors.size, removedMethods.length);
  console.log(`${plugin}: legacy events/resolve and events/collect return -32601 OK`);
  const discover = replies.get(0);
  assert.equal(discover?.resultType, "complete");
  assert.ok(discover?.capabilities?.extensions?.["io.modelcontextprotocol/events"]);
  assert.deepEqual(discover?._meta?.["io.modelcontextprotocol/serverInfo"], {
    name: bin,
    version: pkg.version,
  });
  const initialize = replies.get(1);
  assert.equal(initialize?.protocolVersion, protocolVersion);
  assert.equal(initialize?.serverInfo?.name, bin);
  assert.equal(initialize?.serverInfo?.version, pkg.version);
  assert.ok(initialize?.capabilities?.extensions?.["io.modelcontextprotocol/events"]);
  const events = replies.get(2);
  assert.equal(events?.resultType, "complete");
  assert.ok(Array.isArray(events?.events) && events.events.length > 0, "missing event descriptors");
  if (plugin === "github") {
    assert.deepEqual(
      events.events.map((descriptor) => descriptor.name).sort(),
      ["github.pr.activity", "github.pr.checks_settled", "github.repo.ci_runs", "github.repo.events"],
    );
    for (const descriptor of events.events) {
      assert.deepEqual(descriptor._meta?.["io.holon.consumption"], {
        schemaVersion: 1, mode: "replayable", recovery: "cursor_replay",
      }, `missing replayable consumption declaration on ${descriptor.name}`);
    }
  }
  if (plugin === "telegram") {
    assert.deepEqual(
      events.events.map((descriptor) => descriptor.name),
      ["telegram.bot.updates"],
    );
    assert.deepEqual(events.events[0].delivery, ["push"]);
    assert.equal(events.events[0]._meta?.["io.holon.consumption"], undefined);
  }
  const tools = replies.get(3)?.tools;
  assert.ok(Array.isArray(tools), "missing tool descriptors");
  if (plugin === "feed") {
    // Issue #420: events only. The plugin exposes no tools and never writes anywhere.
    assert.deepEqual(tools, []);
    assert.equal(initialize?.capabilities?.tools, undefined);
    assert.deepEqual(events.events.map((descriptor) => descriptor.name), ["feed.item.published"]);
    assert.deepEqual(events.events[0].delivery, ["poll"]);
  } else {
    assert.ok(tools.length > 0, "missing tool descriptors");
  }
  if (plugin === "wecom") {
    // The bot SDK uses a fixed WebSocket endpoint, not an HTTP API base.
    assert.deepEqual(events.events.map(e => e.name), ["wecom.aibot.messages"]);
    assert.deepEqual(events.events[0].delivery, ["push"]);
    assert.deepEqual(tools.map(t => t.name).sort(),
      ["get_status", "probe_office", "reply_stream", "send_markdown", "send_text"]);
    const stream = spawnSync(executable, {
      cwd, env, encoding: "utf8", timeout: 10_000,
      input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "events/stream",
        params: { name: "wecom.aibot.messages" } }) + "\n",
    });
    assert.equal(stream.status, 0, stream.stderr);
    assert.equal(JSON.parse(stream.stdout).error.data.code, "AUTHENTICATION_FAILED");
    console.log(`${name}@${pkg.version}: installed bin, discovery and missing credentials OK`);
    return;
  }

  if (plugin === "feed") {
    await checkFeedReplay(executable, cwd, env);
    console.log(`${name}@${pkg.version}: installed bin, discovery and tool-free handshake OK`);
    return;
  }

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
  try {
    assert.ok(tools.some((t) => t.name === test.tool.name), `missing ${test.tool.name}`);
    if (plugin === "email") {
      // Gmail's production origin is fixed. Redirect fetch only in this test child.
      writeFileSync(join(cwd, "gmail-fixture.mjs"), `
        import { createRequire } from "node:module";
        const request = globalThis.fetch;
        globalThis.fetch = (input, init) => {
          const url = new URL(input);
          if (url.origin !== "https://gmail.googleapis.com") throw new Error("unexpected origin");
          return request("${base}" + url.pathname + url.search, init);
        };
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
      `);
    }
    async function rpc(method, params, expectToolError = false) {
      const call = promisify(execFile)(executable, [], { cwd, env: childEnv, timeout: 10_000 });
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
    if (plugin === "email") {
      routes.length = 0;
      const denied = await rpc("tools/call", { ...write.tool,
        arguments: { ...write.tool.arguments, to: "blocked@example.test" } }, true);
      assert.match(denied.content[0].text, /recipient is not authorized/i);
      assert.deepEqual(routes, []);
    }
    for (const outcome of ["success", "reject", "disconnect"]) {
      writeMode = outcome;
      routes.length = 0;
      const reply = await rpc("tools/call", write.tool, outcome !== "success");
      assert.deepEqual(routes, [write.route], `${plugin} ${outcome}: expected exactly one write`);
      if (outcome === "success") {
        assert.partialDeepStrictEqual(reply.structuredContent, write.expected);
      } else {
        assert.ok(reply.content[0].text.trim());
        if (plugin === "email") assert.match(reply.content[0].text, /acceptance unknown/i);
      }
    }
    console.log(`${plugin}: ${write.tool.name} acknowledgement, rejection and lost response OK`);
  } finally {
    server.close();
  }
  console.log(`${name}@${pkg.version}: installed bin, initialize, events/list, tools/list and ${test.tool.name} OK`);
}
