#!/usr/bin/env node
/**
 * Offline reproduction for agentinbox#390 (github.repo.events visible-window gap).
 *
 * Spawns the built stdio plugin (plugins/github-mcp/dist/src/server.js) against
 * a loopback mock GitHub API with request counters and GitHub's 300-item
 * visible-window cap. No production credentials are read or sent.
 *
 * Scenario:
 * 1. Seed a non-empty baseline (1 visible event) and poll with a null cursor.
 * 2. Publish 320 new events; only the newest 300 are reachable via the
 *    three-page scan.
 * 3. Drain `events/poll` and count distinct business events and diagnostics.
 *
 * Usage: npm run build --workspace plugins/github-mcp && node scripts/repo_events_gap_repro.mjs
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "demo/project";
const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "plugins", "github-mcp", "dist", "src", "server.js");
const GENERATED = 320;
const VISIBLE_CAP = 300;

function event(id, number, offsetMs) {
  return {
    id: String(id),
    type: "IssuesEvent",
    actor: { login: "demo" },
    created_at: new Date(Date.UTC(2026, 11, 19, 12, 0, 0) + offsetMs).toISOString(),
    payload: {
      action: "opened",
      issue: { number, title: `issue ${number}`, html_url: `https://github.test/${REPO}/issues/${number}` },
    },
  };
}

async function main() {
  let feed = [event(100, 100, -60_000)];
  const counts = { events: 0, pulls: 0 };
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://fixture.invalid");
    if (url.pathname === `/repos/${REPO}/events`) {
      counts.events += 1;
      const perPage = Number(url.searchParams.get("per_page") ?? "100");
      const page = Number(url.searchParams.get("page") ?? "1");
      const body = feed.length <= perPage ? feed : feed.slice((page - 1) * perPage, page * perPage);
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
      return;
    }
    if (url.pathname === `/repos/${REPO}/pulls`) {
      counts.pulls += 1;
      response.writeHead(200, { "content-type": "application/json" }).end("[]");
      return;
    }
    response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;

  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/tmp", GITHUB_API_URL: base },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  let buffer = "";
  const pending = new Map();
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.id !== undefined) {
        pending.get(message.id)?.(message);
        pending.delete(message.id);
      }
    }
  });
  const send = (frame) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  let nextId = 1;
  const call = (method, params) => new Promise((resolvePromise, reject) => {
    const id = nextId;
    nextId += 1;
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}\n${stderr}`)), 15_000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolvePromise(message.result);
    });
    send({ id, method, params });
  });

  try {
    await call("initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "gap-repro", version: "1.0.0" },
    });
    send({ method: "notifications/initialized" });
    const poll = async (cursor, extra = {}) => {
      const result = await call("events/poll",
        { name: "github.repo.events", arguments: { repo: REPO }, cursor, ...extra });
      assert.equal(result.resultType, "complete");
      return result;
    };

    const baseline = await poll(null);
    assert.deepEqual(baseline.events, []);
    // Let the plugin's one-second GET cache expire before the feed changes.
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_100));
    // 320 upstream events exist; GitHub exposes only the newest 300.
    feed = Array.from({ length: GENERATED }, (_, index) => event(1000 + index, 1000 + index, index * 1000))
      .slice(0, VISIBLE_CAP);

    const business = new Set();
    const diagnostics = [];
    let cursor = baseline.cursor;
    for (let round = 0; round < 10; round += 1) {
      const page = await poll(cursor, { maxEvents: 200 });
      for (const item of page.events) {
        if (item.data?.synthetic === true) diagnostics.push(item);
        else business.add(item.eventId);
      }
      cursor = page.cursor;
      if (!page.hasMore) break;
    }

    assert.equal(business.size, VISIBLE_CAP);
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].data.possibleGap, true);
    assert.equal(diagnostics[0].data.reason, "repository_window_no_overlap");
    console.log(JSON.stringify({
      issue: "#390",
      generatedUpstreamEvents: GENERATED,
      visibleWindowCap: VISIBLE_CAP,
      baselineEvents: 1,
      upstreamEventsRequests: counts.events,
      upstreamPullsRequests: counts.pulls,
      businessEvents: business.size,
      distinctBusinessEvents: business.size,
      gapDiagnostics: diagnostics.length,
      diagnostic: {
        eventIdPrefix: "github:demo/project:repo-gap:repository_window_no_overlap:",
        possibleGap: diagnostics[0].data.possibleGap,
        reason: diagnostics[0].data.reason,
        synthetic: diagnostics[0].data.synthetic,
      },
    }, null, 2));
  } finally {
    child.kill();
    server.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
