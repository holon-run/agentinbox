import assert from "node:assert/strict";
import { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import type { EventsListResult, EventsPollResult, JsonRpcResponse } from "../src/contract";

const SERVER_BIN = join(__dirname, "../dist/src/server.js");
const REPO = "demo/single";
const OTHER_REPO = "demo/other";
const SECRET_A = "ghp_mock_secret_alpha_do_not_leak";
const SECRET_B = "ghp_mock_secret_beta_do_not_leak";

interface RecordedRequest {
  method: string;
  url: string;
  pathname: string;
  search: string;
  authorization: string | null;
}

type MockHandler = (
  req: RecordedRequest,
  res: ServerResponse,
  rawReq: IncomingMessage,
) => void | Promise<void>;

interface MockGithubApi {
  url: string;
  requests: RecordedRequest[];
  countsByPathAndQuery(): Record<string, number>;
  count(pathAndQuery: string): number;
  resetCounts(): void;
  setHandler(handler: MockHandler): void;
  close(): Promise<void>;
}

async function startMockGithubApi(initialHandler: MockHandler): Promise<MockGithubApi> {
  let handler = initialHandler;
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((rawReq, res) => {
    const rawUrl = rawReq.url ?? "/";
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    const recorded: RecordedRequest = {
      method: rawReq.method ?? "GET",
      url: rawUrl,
      pathname: parsed.pathname,
      search: parsed.search,
      authorization: typeof rawReq.headers.authorization === "string" ? rawReq.headers.authorization : null,
    };
    requests.push(recorded);
    Promise.resolve(handler(recorded, res, rawReq)).catch((error: unknown) => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
      }
      res.end(JSON.stringify({ message: String(error) }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    countsByPathAndQuery() {
      const counts: Record<string, number> = {};
      for (const req of requests) {
        const key = `${req.pathname}${req.search}`;
        counts[key] = (counts[key] ?? 0) + 1;
      }
      return counts;
    },
    count(pathAndQuery: string) {
      return requests.filter((req) => `${req.pathname}${req.search}` === pathAndQuery).length;
    },
    resetCounts() {
      requests.length = 0;
    },
    setHandler(next: MockHandler) {
      handler = next;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function sendJson(res: ServerResponse, body: unknown, status = 200, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

class StdioMcpClient {
  private readonly pending = new Map<number | string, {
    resolve: (value: JsonRpcResponse) => void;
    reject: (error: Error) => void;
  }>();
  readonly stderrLines: string[] = [];
  private closed = false;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly secrets: string[],
  ) {
    const stdout = createInterface({ input: child.stdout, crlfDelay: Infinity });
    stdout.on("line", (line) => {
      for (const secret of this.secrets) {
        assert.ok(!line.includes(secret), "stdout MCP frame must never leak credentials");
      }
      const message = JSON.parse(line) as JsonRpcResponse;
      assert.equal(message.jsonrpc, "2.0");
      const entry = message.id !== null && message.id !== undefined ? this.pending.get(message.id) : undefined;
      if (entry) {
        this.pending.delete(message.id!);
        entry.resolve(message);
      }
    });
    const stderr = createInterface({ input: child.stderr, crlfDelay: Infinity });
    stderr.on("line", (line) => {
      for (const secret of this.secrets) {
        assert.ok(!line.includes(secret), "stderr diagnostic must never leak credentials");
      }
      this.stderrLines.push(line);
    });
    child.on("exit", (code, signal) => {
      this.closed = true;
      for (const [, entry] of this.pending) {
        entry.reject(new Error(`plugin process exited early (code=${code}, signal=${signal})`));
      }
      this.pending.clear();
    });
  }

  request(id: number | string, method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
    if (this.closed) {
      return Promise.reject(new Error("plugin process already closed"));
    }
    return new Promise<JsonRpcResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const payload = params === undefined
        ? { jsonrpc: "2.0", id, method }
        : { jsonrpc: "2.0", id, method, params };
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  async poll(
    id: number | string,
    name: string,
    args: Record<string, unknown>,
    cursor: string | null = null,
    extra: { maxEvents?: number; maxAgeMs?: number } = {},
  ): Promise<EventsPollResult> {
    const response = await this.request(id, "events/poll", { name, arguments: args, cursor, ...extra });
    assert.equal(response.id, id);
    assert.equal(response.error, undefined, `unexpected RPC error: ${JSON.stringify(response.error)}`);
    return response.result as EventsPollResult;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.child.stdin.end();
    this.child.kill("SIGTERM");
    await Promise.race([
      once(this.child, "exit"),
      sleep(2000),
    ]);
  }
}

function spawnPlugin(options: {
  baseUrl: string;
  token?: string | null;
  tracePath?: string;
}): StdioMcpClient {
  assert.ok(existsSync(SERVER_BIN), `built plugin missing at ${SERVER_BIN}; run npm run build first`);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    GITHUB_API_URL: options.baseUrl,
  };
  if (options.token) {
    env.GITHUB_TOKEN = options.token;
  }
  if (options.tracePath) {
    env.AGENTINBOX_MCP_TRACE = options.tracePath;
  }
  const child = spawn(process.execPath, [SERVER_BIN], { env, stdio: ["pipe", "pipe", "pipe"] });
  return new StdioMcpClient(child, options.token ? [options.token] : []);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForTraceCount(tracePath: string, expected: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(tracePath)) {
      const count = readFileSync(tracePath, "utf8").trim().split("\n").filter(Boolean).length;
      if (count >= expected) return;
    }
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${expected} trace lines in ${tracePath}`);
}

async function waitForSecondWindow(minMs: number, maxMs: number): Promise<void> {
  while (true) {
    const ms = Date.now() % 1000;
    if (ms >= minMs && ms <= maxMs) return;
    await sleep(15);
  }
}

function makeIssueCommentEvent(id: string, prNumber: number, createdAt: string, repo = REPO): Record<string, unknown> {
  return {
    id,
    type: "IssueCommentEvent",
    actor: { login: "alice" },
    repo: { id: 1001, name: repo },
    created_at: createdAt,
    payload: {
      action: "created",
      issue: {
        number: prNumber,
        title: `PR ${prNumber}`,
        html_url: `https://github.test/${repo}/pull/${prNumber}`,
        pull_request: { url: `https://api.github.test/repos/${repo}/pulls/${prNumber}` },
      },
      comment: { id: Number(id), body: `comment ${id}` },
    },
  };
}

function makePull(number: number, headSha = "abcdef1234567890", repo = REPO): Record<string, unknown> {
  return {
    number,
    state: "open",
    merged: false,
    draft: false,
    title: `PR #${number}`,
    body: "test PR",
    user: { login: "alice" },
    html_url: `https://github.test/${repo}/pull/${number}`,
    head: { ref: `branch-${number}`, sha: headSha, repo: { id: 1001, full_name: repo } },
    base: { ref: "main", repo: { id: 1001, full_name: repo } },
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-02T12:00:00Z",
  };
}

function makeWorkflowRun(id: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const nowIso = new Date().toISOString();
  return {
    id,
    workflow_id: 77,
    name: "Build",
    display_title: `run ${id}`,
    status: "completed",
    conclusion: "success",
    event: "push",
    head_sha: "abcdef1234567890",
    head_branch: "main",
    run_number: id,
    run_attempt: 1,
    created_at: nowIso,
    updated_at: nowIso,
    html_url: `https://github.test/${REPO}/actions/runs/${id}`,
    pull_requests: [],
    ...overrides,
  };
}

test("#378 stdio: discovery and events/list advertise all four GitHub planes as poll-only with cursor_replay", { timeout: 15_000 }, async (t) => {
  const api = await startMockGithubApi((_req, res) => sendJson(res, []));
  t.after(() => api.close());
  const client = spawnPlugin({ baseUrl: api.url, token: SECRET_A });
  t.after(() => client.close());

  const discover = await client.request(1, "server/discover");
  assert.equal(discover.error, undefined);
  const discoverRes = discover.result as Record<string, unknown>;
  assert.equal(discoverRes.resultType, "complete");
  assert.deepEqual(discoverRes.supportedVersions, ["2026-07-28"]);
  assert.deepEqual((discoverRes.capabilities as Record<string, unknown>).extensions, {
    "io.modelcontextprotocol/events": {},
  });

  const list = await client.request(2, "events/list");
  assert.equal(list.error, undefined);
  const eventsResult = list.result as EventsListResult;
  assert.deepEqual(
    eventsResult.events.map((e) => e.name),
    ["github.repo.events", "github.pr.activity", "github.pr.checks_settled", "github.repo.ci_runs"],
  );
  for (const descriptor of eventsResult.events) {
    assert.deepEqual(descriptor.delivery, ["poll"]);
    assert.deepEqual(descriptor._meta, {
      "io.holon.consumption": { schemaVersion: 1, mode: "replayable", recovery: "cursor_replay" },
    });
  }
  assert.equal(api.requests.length, 0);
});

test("#378 stdio: single-page single-GET cold starts (10 concurrent + 10 staggered within TTL) coalesce to 1 GET and reload after expiry", { timeout: 20_000 }, async (t) => {
  const workdir = mkdtempSync(join(tmpdir(), "github-mcp-378-"));
  t.after(() => rmSync(workdir, { recursive: true, force: true }));

  const feedPath = `/repos/${REPO}/events?per_page=100`;
  const baselineFeed = [makeIssueCommentEvent("100", 55, "2026-12-02T11:59:00Z")];
  let currentFeed = [...baselineFeed];
  let holdNextGet = false;
  let releaseHeldGet: (() => void) | null = null;
  let firstGetReached!: () => void;
  let firstGetReachedPromise = new Promise<void>((resolve) => { firstGetReached = resolve; });

  const api = await startMockGithubApi(async (req, res) => {
    assert.equal(req.pathname + req.search, feedPath);
    if (holdNextGet) {
      holdNextGet = false;
      firstGetReached();
      await new Promise<void>((resolve) => { releaseHeldGet = resolve; });
    }
    sendJson(res, currentFeed);
  });
  t.after(() => api.close());

  // Seed baseline cursor from a separate process so both test groups start completely cold.
  const seedClient = spawnPlugin({ baseUrl: api.url, token: SECRET_A });
  const baseline = await seedClient.poll("seed", "github.repo.events", { repo: REPO, compensatePrOpened: false }, null);
  await seedClient.close();
  assert.ok(baseline.cursor);

  // Inject event E1 before the two independent cold-start groups.
  currentFeed = [makeIssueCommentEvent("101", 55, "2026-12-02T12:00:10Z"), ...baselineFeed];

  // --- Cold-start Group 1: 10 concurrent events/poll requests while first GET is held ---
  api.resetCounts();
  holdNextGet = true;
  const tracePath1 = join(workdir, "concurrent.jsonl");
  const concurrentClient = spawnPlugin({ baseUrl: api.url, token: SECRET_A, tracePath: tracePath1 });
  t.after(() => concurrentClient.close());

  const concIds = Array.from({ length: 10 }, (_, idx) => `conc-${idx + 1}`);
  const concurrentPromises = concIds.map((id) =>
    concurrentClient.poll(id, "github.repo.events", { repo: REPO, compensatePrOpened: false }, baseline.cursor));
  await firstGetReachedPromise;
  await waitForTraceCount(tracePath1, 10);
  assert.equal(api.count(feedPath), 1);
  releaseHeldGet!();

  const concurrentResults = await Promise.all(concurrentPromises);
  assert.equal(new Set(concIds).size, 10);
  assert.equal(concurrentResults.length, 10);
  for (const res of concurrentResults) {
    assert.deepEqual(res.events.map((e) => e.eventId), [`github:${REPO}:event:101`]);
  }
  assert.equal(api.count(feedPath), 1, "10 concurrent equivalent polls must issue exactly 1 upstream GET");

  // Wait past the 1-second TTL, inject E2, and verify a fresh upstream GET reads it.
  await sleep(1_100);
  currentFeed = [
    makeIssueCommentEvent("102", 55, "2026-12-02T12:00:20Z"),
    makeIssueCommentEvent("101", 55, "2026-12-02T12:00:10Z"),
    ...baselineFeed,
  ];
  const afterConcurrentExpiry = await concurrentClient.poll(
    "conc-after-expiry",
    "github.repo.events",
    { repo: REPO, compensatePrOpened: false },
    concurrentResults[0].cursor,
  );
  assert.equal(api.count(feedPath), 2);
  assert.deepEqual(afterConcurrentExpiry.events.map((e) => e.eventId), [`github:${REPO}:event:102`]);
  await concurrentClient.close();

  // --- Cold-start Group 2: 10 staggered sequential events/poll requests within TTL ---
  api.resetCounts();
  currentFeed = [makeIssueCommentEvent("101", 55, "2026-12-02T12:00:10Z"), ...baselineFeed];
  const staggeredClient = spawnPlugin({ baseUrl: api.url, token: SECRET_A });
  t.after(() => staggeredClient.close());

  const startedAt = Date.now();
  const staggeredResults: EventsPollResult[] = [];
  for (let idx = 0; idx < 10; idx += 1) {
    const res = await staggeredClient.poll(
      `stag-${idx + 1}`,
      "github.repo.events",
      { repo: REPO, compensatePrOpened: false },
      baseline.cursor,
    );
    staggeredResults.push(res);
  }
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 1_000, `staggered group exceeded 1s TTL (${elapsedMs}ms)`);
  assert.equal(staggeredResults.length, 10);
  for (const res of staggeredResults) {
    assert.deepEqual(res.events.map((e) => e.eventId), [`github:${REPO}:event:101`]);
  }
  assert.equal(api.count(feedPath), 1, "10 staggered polls within TTL must issue exactly 1 upstream GET");

  // Wait past TTL, inject E2, and verify fresh upstream GET.
  await sleep(1_100);
  currentFeed = [
    makeIssueCommentEvent("102", 55, "2026-12-02T12:00:20Z"),
    makeIssueCommentEvent("101", 55, "2026-12-02T12:00:10Z"),
    ...baselineFeed,
  ];
  const afterStaggeredExpiry = await staggeredClient.poll(
    "stag-after-expiry",
    "github.repo.events",
    { repo: REPO, compensatePrOpened: false },
    staggeredResults[0].cursor,
  );
  assert.equal(api.count(feedPath), 2);
  assert.deepEqual(afterStaggeredExpiry.events.map((e) => e.eventId), [`github:${REPO}:event:102`]);
  await staggeredClient.close();
});

test("#378 stdio: github.repo.ci_runs coalesces concurrent & same-second staggered polls and separates cross-second queries", { timeout: 20_000 }, async (t) => {
  const workdir = mkdtempSync(join(tmpdir(), "github-mcp-378-ci-"));
  t.after(() => rmSync(workdir, { recursive: true, force: true }));

  let runs = [makeWorkflowRun(8001)];
  let holdFirst = false;
  let releaseFirst: (() => void) | null = null;
  let firstReached!: () => void;
  let firstReachedPromise = new Promise<void>((resolve) => { firstReached = resolve; });

  const api = await startMockGithubApi(async (req, res) => {
    assert.equal(req.pathname, `/repos/${REPO}/actions/runs`);
    if (holdFirst) {
      holdFirst = false;
      firstReached();
      await new Promise<void>((resolve) => { releaseFirst = resolve; });
    }
    sendJson(res, { total_count: runs.length, workflow_runs: runs });
  });
  t.after(() => api.close());

  // Seed baseline cursor
  const seed = spawnPlugin({ baseUrl: api.url, token: SECRET_A });
  const baseline = await seed.poll("ci-seed", "github.repo.ci_runs", { repo: REPO }, null);
  await seed.close();
  runs = [makeWorkflowRun(8001), makeWorkflowRun(8002, { conclusion: "failure" })];

  // Cold-start Group 1: 10 concurrent polls inside one second
  api.resetCounts();
  await waitForSecondWindow(50, 250);
  holdFirst = true;
  const tracePath = join(workdir, "ci-conc.jsonl");
  const concClient = spawnPlugin({ baseUrl: api.url, token: SECRET_A, tracePath });
  t.after(() => concClient.close());
  const concPromises = Array.from({ length: 10 }, (_, idx) =>
    concClient.poll(`ci-conc-${idx + 1}`, "github.repo.ci_runs", { repo: REPO }, baseline.cursor));
  await firstReachedPromise;
  await waitForTraceCount(tracePath, 10);
  assert.equal(api.requests.length, 1);
  releaseFirst!();
  const concResults = await Promise.all(concPromises);
  for (const res of concResults) {
    assert.deepEqual(res.events.map((e) => e.eventId), [`${REPO}:workflow_run:8002:1:completed:failure`]);
  }
  assert.equal(api.requests.length, 1);
  await concClient.close();

  // Cold-start Group 2: 10 staggered sequential polls within the same wall-clock second
  api.resetCounts();
  await waitForSecondWindow(20, 200);
  const stagClient = spawnPlugin({ baseUrl: api.url, token: SECRET_A });
  t.after(() => stagClient.close());
  const stagResults: EventsPollResult[] = [];
  for (let idx = 0; idx < 10; idx += 1) {
    stagResults.push(await stagClient.poll(`ci-stag-${idx + 1}`, "github.repo.ci_runs", { repo: REPO }, baseline.cursor));
  }
  assert.equal(api.requests.length, 1);
  for (const res of stagResults) {
    assert.deepEqual(res.events.map((e) => e.eventId), [`${REPO}:workflow_run:8002:1:completed:failure`]);
  }

  // Cross-second within < 1s TTL (cold cache): poll 1 late in second S, cross into S+1 (< 900ms elapsed), poll 2.
  await stagClient.close();
  const crossClient = spawnPlugin({ baseUrl: api.url, token: SECRET_A });
  t.after(() => crossClient.close());
  await waitForSecondWindow(780, 900);
  api.resetCounts();
  const t1 = Date.now();
  await crossClient.poll("ci-cross-1", "github.repo.ci_runs", { repo: REPO }, baseline.cursor);
  const firstSecond = Math.floor(t1 / 1000);
  while (Math.floor(Date.now() / 1000) === firstSecond) {
    await sleep(15);
  }
  const t2 = Date.now();
  assert.ok(t2 - t1 < 900, `cross-second check took too long (${t2 - t1}ms)`);
  await crossClient.poll("ci-cross-2", "github.repo.ci_runs", { repo: REPO }, baseline.cursor);
  assert.equal(api.requests.length, 2, "cross-second ci_runs polls have different createdSince queries and must not conflate");
  const createdParams = api.requests.map((r) => new URLSearchParams(r.search).get("created"));
  assert.notEqual(createdParams[0], createdParams[1]);

  // Post-expiry reload: after TTL elapses, inject a new run and confirm re-read delivers it.
  await sleep(1_100);
  runs = [...runs, makeWorkflowRun(8003, { conclusion: "success" })];
  const afterCiExpiry = await crossClient.poll("ci-after-expiry", "github.repo.ci_runs", { repo: REPO }, baseline.cursor);
  assert.equal(api.requests.length, 3);
  assert.deepEqual(afterCiExpiry.events.map((e) => e.eventId), [
    `${REPO}:workflow_run:8002:1:completed:failure`,
    `${REPO}:workflow_run:8003:1:completed:success`,
  ]);
  await crossClient.close();
});

test("#378 stdio: multi-endpoint and multi-page polls group upstream GETs by exact equivalence across all four planes", { timeout: 20_000 }, async (t) => {
  const page1Events = Array.from({ length: 100 }, (_, idx) =>
    makeIssueCommentEvent(String(1000 + idx), 55, "2026-12-02T11:59:00Z"));
  const page2Events = [makeIssueCommentEvent("1200", 55, "2026-12-02T12:00:05Z")];
  const ciPage1 = Array.from({ length: 100 }, (_, idx) => makeWorkflowRun(9000 + idx));
  const ciPage2 = [makeWorkflowRun(9100)];
  const pull55 = makePull(55, "sha-55-head");

  const api = await startMockGithubApi((req, res) => {
    const params = new URLSearchParams(req.search);
    const page = Number(params.get("page") ?? "1");
    if (req.pathname === `/repos/${REPO}/events`) {
      sendJson(res, page === 1 ? page1Events : page === 2 ? page2Events : []);
      return;
    }
    if (req.pathname === `/repos/${REPO}/pulls`) {
      sendJson(res, []);
      return;
    }
    if (req.pathname === `/repos/${REPO}/pulls/55`) {
      sendJson(res, pull55);
      return;
    }
    if (req.pathname === `/repos/${REPO}/actions/runs`) {
      if (params.has("created")) {
        sendJson(res, { total_count: 101, workflow_runs: page === 1 ? ciPage1 : ciPage2 });
        return;
      }
      if (params.get("head_sha") === "sha-55-head") {
        sendJson(res, { total_count: 1, workflow_runs: [makeWorkflowRun(9555, { head_sha: "sha-55-head", event: "pull_request" })] });
        return;
      }
      sendJson(res, { total_count: 1, workflow_runs: [makeWorkflowRun(9555, { head_sha: "sha-55-head", event: "pull_request" })] });
      return;
    }
    if (/^\/repos\/[^/]+\/[^/]+\/(?:issues|pulls)\/55\/(?:comments|reviews)$/.test(req.pathname)) {
      sendJson(res, []);
      return;
    }
    sendJson(res, { message: `unexpected ${req.pathname}${req.search}` }, 404);
  });
  t.after(() => api.close());

  // Seed baseline cursor for repo.events so /pulls compensation runs on follow-up poll.
  const seed = spawnPlugin({ baseUrl: api.url, token: SECRET_A });
  const repoBaseline = await seed.poll("seed-repo", "github.repo.events", { repo: REPO }, null);
  await seed.close();

  api.resetCounts();
  await waitForSecondWindow(50, 250);
  const client = spawnPlugin({ baseUrl: api.url, token: SECRET_A });
  t.after(() => client.close());

  // Fire 4 concurrent polls of EACH of the 4 event planes (16 independent RPCs total).
  const calls: Array<Promise<EventsPollResult>> = [];
  for (let i = 0; i < 4; i += 1) {
    calls.push(client.poll(`repo-${i}`, "github.repo.events", { repo: REPO }, repoBaseline.cursor));
    calls.push(client.poll(`pr-${i}`, "github.pr.activity", { repo: REPO, number: 55 }, null));
    calls.push(client.poll(`checks-${i}`, "github.pr.checks_settled", { repo: REPO, number: 55 }, null));
    calls.push(client.poll(`ci-${i}`, "github.repo.ci_runs", { repo: REPO }, null));
  }
  const results = await Promise.all(calls);
  assert.equal(results.length, 16);

  const counts = api.countsByPathAndQuery();
  // repo.events + pr.activity share both /events pages; repo.events reads /pulls once.
  assert.equal(counts[`/repos/${REPO}/events?per_page=100`], 1);
  assert.equal(counts[`/repos/${REPO}/events?per_page=100&page=2`], 1);
  assert.equal(counts[`/repos/${REPO}/pulls?state=all&sort=updated&direction=desc&per_page=50`], 1);
  // pr.activity + pr.checks_settled share /pulls/55 once.
  assert.equal(counts[`/repos/${REPO}/pulls/55`], 1);
  // pr.checks_settled shares head_sha runs + repo runs once each.
  assert.equal(counts[`/repos/${REPO}/actions/runs?head_sha=sha-55-head&per_page=100`], 1);
  assert.equal(counts[`/repos/${REPO}/actions/runs?per_page=100`], 1);
  // ci_runs reads page 1 and page 2 once each.
  const ciRunKeys = Object.keys(counts).filter((k) => k.startsWith(`/repos/${REPO}/actions/runs?per_page=100&page=`));
  assert.equal(ciRunKeys.length, 2);
  for (const key of ciRunKeys) {
    assert.equal(counts[key], 1);
  }
});

test("#378 stdio: independent continuation (E1, E2, E3) survives total cache loss / restart and pre-commit replay keeps stable IDs", { timeout: 20_000 }, async (t) => {
  const baselineAnchor = makeIssueCommentEvent("200", 55, new Date(Date.now() - 60_000).toISOString());
  let feed = [baselineAnchor];
  let ciRuns = [makeWorkflowRun(3000)];

  const api = await startMockGithubApi((req, res) => {
    if (req.pathname === `/repos/${REPO}/events`) {
      sendJson(res, feed);
      return;
    }
    if (req.pathname === `/repos/${REPO}/pulls/55`) {
      sendJson(res, makePull(55));
      return;
    }
    if (/^\/repos\/[^/]+\/[^/]+\/(?:issues|pulls)\/55\/(?:comments|reviews)$/.test(req.pathname)) {
      sendJson(res, []);
      return;
    }
    if (req.pathname === `/repos/${REPO}/actions/runs`) {
      sendJson(res, { total_count: ciRuns.length, workflow_runs: ciRuns });
      return;
    }
    sendJson(res, [], 200);
  });
  t.after(() => api.close());

  // Process 1: establish baselines on repo.events, pr.activity, and repo.ci_runs
  const proc1 = spawnPlugin({ baseUrl: api.url, token: SECRET_A });
  t.after(() => proc1.close());
  const repoBase = await proc1.poll("r-base", "github.repo.events", { repo: REPO, compensatePrOpened: false }, null);
  const prBase = await proc1.poll("p-base", "github.pr.activity", { repo: REPO, number: 55 }, null);
  const ciBase = await proc1.poll("c-base", "github.repo.ci_runs", { repo: REPO }, null);

  // Wait past cache TTL (and past pr.activity's baseline second) so Process 1 reads the new page with E1, E2, E3
  await sleep(1_100);
  const tEventBase = Date.now();
  const e1 = makeIssueCommentEvent("201", 55, new Date(tEventBase).toISOString());
  const e2 = makeIssueCommentEvent("202", 55, new Date(tEventBase + 1_000).toISOString());
  const e3 = makeIssueCommentEvent("203", 55, new Date(tEventBase + 2_000).toISOString());
  feed = [e3, e2, e1, baselineAnchor];
  const tNow = Date.now();
  ciRuns = [
    makeWorkflowRun(3000),
    makeWorkflowRun(3001, { updated_at: new Date(tNow - 3000).toISOString() }),
    makeWorkflowRun(3002, { updated_at: new Date(tNow - 2000).toISOString() }),
    makeWorkflowRun(3003, { updated_at: new Date(tNow - 1000).toISOString() }),
  ];

  // Subscriber A takes 1 event (E1); Subscriber B takes 2 events (E1, E2) — sharing the same raw GET!
  api.resetCounts();
  await waitForSecondWindow(50, 250);
  const [repoA1, repoB1, prA1, prB1, ciA1, ciB1] = await Promise.all([
    proc1.poll("r-a1", "github.repo.events", { repo: REPO, compensatePrOpened: false }, repoBase.cursor, { maxEvents: 1 }),
    proc1.poll("r-b1", "github.repo.events", { repo: REPO, compensatePrOpened: false }, repoBase.cursor, { maxEvents: 2 }),
    proc1.poll("p-a1", "github.pr.activity", { repo: REPO, number: 55 }, prBase.cursor, { maxEvents: 1 }),
    proc1.poll("p-b1", "github.pr.activity", { repo: REPO, number: 55 }, prBase.cursor, { maxEvents: 2 }),
    proc1.poll("c-a1", "github.repo.ci_runs", { repo: REPO }, ciBase.cursor, { maxEvents: 1 }),
    proc1.poll("c-b1", "github.repo.ci_runs", { repo: REPO }, ciBase.cursor, { maxEvents: 2 }),
  ]);

  assert.equal(api.count(`/repos/${REPO}/events?per_page=100`), 1, "repo.events + pr.activity A/B share 1 /events GET");
  assert.equal(api.requests.filter((r) => r.pathname === `/repos/${REPO}/actions/runs`).length, 1, "ci_runs A/B share 1 /actions/runs GET");

  assert.deepEqual(repoA1.events.map((e) => e.eventId), [`github:${REPO}:event:201`]);
  assert.equal(repoA1.hasMore, true);
  assert.deepEqual(repoB1.events.map((e) => e.eventId), [`github:${REPO}:event:201`, `github:${REPO}:event:202`]);
  assert.equal(repoB1.hasMore, true);

  assert.deepEqual(prA1.events.map((e) => e.eventId), [`github:${REPO}:event:201`]);
  assert.equal(prA1.hasMore, true);
  assert.deepEqual(prB1.events.map((e) => e.eventId), [`github:${REPO}:event:201`, `github:${REPO}:event:202`]);
  assert.equal(prB1.hasMore, true);

  assert.deepEqual(ciA1.events.map((e) => e.eventId), [`${REPO}:workflow_run:3001:1:completed:success`]);
  assert.equal(ciA1.hasMore, true);
  assert.deepEqual(ciB1.events.map((e) => e.eventId), [
    `${REPO}:workflow_run:3001:1:completed:success`,
    `${REPO}:workflow_run:3002:1:completed:success`,
  ]);
  assert.equal(ciB1.hasMore, true);

  // Kill Process 1 (total in-memory cache loss) and start cold Process 2
  await proc1.close();
  const proc2 = spawnPlugin({ baseUrl: api.url, token: SECRET_A });
  t.after(() => proc2.close());

  // After restart: A resumes from E2, B resumes from E3
  const repoA2 = await proc2.poll("r-a2", "github.repo.events", { repo: REPO, compensatePrOpened: false }, repoA1.cursor, { maxEvents: 10 });
  const repoB2 = await proc2.poll("r-b2", "github.repo.events", { repo: REPO, compensatePrOpened: false }, repoB1.cursor, { maxEvents: 10 });
  assert.deepEqual(repoA2.events.map((e) => e.eventId), [`github:${REPO}:event:202`, `github:${REPO}:event:203`]);
  assert.equal(repoA2.hasMore, false);
  assert.deepEqual(repoB2.events.map((e) => e.eventId), [`github:${REPO}:event:203`]);
  assert.equal(repoB2.hasMore, false);

  const prA2 = await proc2.poll("p-a2", "github.pr.activity", { repo: REPO, number: 55 }, prA1.cursor, { maxEvents: 10 });
  const prB2 = await proc2.poll("p-b2", "github.pr.activity", { repo: REPO, number: 55 }, prB1.cursor, { maxEvents: 10 });
  assert.deepEqual(prA2.events.map((e) => e.eventId), [`github:${REPO}:event:202`, `github:${REPO}:event:203`]);
  assert.equal(prA2.hasMore, false);
  assert.deepEqual(prB2.events.map((e) => e.eventId), [`github:${REPO}:event:203`]);
  assert.equal(prB2.hasMore, false);

  const ciA2 = await proc2.poll("c-a2", "github.repo.ci_runs", { repo: REPO }, ciA1.cursor, { maxEvents: 10 });
  const ciB2 = await proc2.poll("c-b2", "github.repo.ci_runs", { repo: REPO }, ciB1.cursor, { maxEvents: 10 });
  assert.deepEqual(ciA2.events.map((e) => e.eventId), [
    `${REPO}:workflow_run:3002:1:completed:success`,
    `${REPO}:workflow_run:3003:1:completed:success`,
  ]);
  assert.equal(ciA2.hasMore, false);
  assert.deepEqual(ciB2.events.map((e) => e.eventId), [`${REPO}:workflow_run:3003:1:completed:success`]);
  assert.equal(ciB2.hasMore, false);

  // Replay with pre-commit cursors yields identical stable eventIds
  const repoReplay = await proc2.poll("r-replay", "github.repo.events", { repo: REPO, compensatePrOpened: false }, repoBase.cursor, { maxEvents: 10 });
  assert.deepEqual(repoReplay.events.map((e) => e.eventId), [
    `github:${REPO}:event:201`,
    `github:${REPO}:event:202`,
    `github:${REPO}:event:203`,
  ]);
  const ciReplay = await proc2.poll("c-replay", "github.repo.ci_runs", { repo: REPO }, ciBase.cursor, { maxEvents: 10 });
  assert.deepEqual(ciReplay.events.map((e) => e.eventId), [
    `${REPO}:workflow_run:3001:1:completed:success`,
    `${REPO}:workflow_run:3002:1:completed:success`,
    `${REPO}:workflow_run:3003:1:completed:success`,
  ]);
});

test("#378 stdio: identity, query, cursor, and page-size boundaries stay isolated without leaking data", { timeout: 20_000 }, async (t) => {
  const api = await startMockGithubApi((req, res) => {
    if (req.pathname === `/repos/${REPO}/events`) {
      const tag = req.authorization === `Bearer ${SECRET_A}` ? "A"
        : req.authorization === `Bearer ${SECRET_B}` ? "B" : "ANON";
      const perPage = new URLSearchParams(req.search).get("per_page");
      sendJson(res, [
        makeIssueCommentEvent(tag === "A" ? "501" : tag === "B" ? "502" : "503", 55, "2026-12-02T12:00:01Z"),
        {
          id: perPage === "50" ? "650" : "600",
          type: "IssuesEvent",
          actor: { login: tag },
          repo: { id: 1001, name: REPO },
          created_at: "2026-12-02T12:00:02Z",
          payload: { action: "reopened", issue: { number: 9, title: `perPage=${perPage}` } },
        },
      ]);
      return;
    }
    if (req.pathname === `/repos/${OTHER_REPO}/events`) {
      sendJson(res, [makeIssueCommentEvent("701", 88, "2026-12-02T12:00:01Z", OTHER_REPO)]);
      return;
    }
    if (req.pathname === `/repos/${REPO}/pulls/55`) {
      sendJson(res, makePull(55));
      return;
    }
    if (req.pathname === `/repos/${REPO}/pulls/56`) {
      sendJson(res, makePull(56));
      return;
    }
    sendJson(res, []);
  });
  t.after(() => api.close());

  // Distinct credentials across processes hit distinct Authorization headers and never leak secrets.
  const procA = spawnPlugin({ baseUrl: api.url, token: SECRET_A });
  const procB = spawnPlugin({ baseUrl: api.url, token: SECRET_B });
  const procAnon = spawnPlugin({ baseUrl: api.url, token: null });
  t.after(() => Promise.all([procA.close(), procB.close(), procAnon.close()]));

  await Promise.all([
    procA.poll("a", "github.repo.events", { repo: REPO, compensatePrOpened: false }, null),
    procB.poll("b", "github.repo.events", { repo: REPO, compensatePrOpened: false }, null),
    procAnon.poll("anon", "github.repo.events", { repo: REPO, compensatePrOpened: false }, null),
  ]);
  const authHeaders = api.requests.map((r) => r.authorization).sort();
  assert.deepEqual(authHeaders, [`Bearer ${SECRET_A}`, `Bearer ${SECRET_B}`, null].sort());

  // Within a fresh cold process: different repo, different perPage (50 vs 100), different PR numbers (55 vs 56) stay isolated;
  // different eventTypes on same perPage share the GET while returning independently filtered outputs.
  api.resetCounts();
  const procIso = spawnPlugin({ baseUrl: api.url, token: SECRET_A });
  t.after(() => procIso.close());
  const baseIssues = await procIso.poll("base-i", "github.repo.events", { repo: REPO, eventTypes: ["IssuesEvent"], compensatePrOpened: false }, null);
  const baseComments = await procIso.poll("base-c", "github.repo.events", { repo: REPO, eventTypes: ["IssueCommentEvent"], compensatePrOpened: false }, null);
  const basePerPage50 = await procIso.poll("base-50", "github.repo.events", { repo: REPO, perPage: 50, compensatePrOpened: false }, null);
  const baseOtherRepo = await procIso.poll("base-other", "github.repo.events", { repo: OTHER_REPO, compensatePrOpened: false }, null);
  const pr55 = await procIso.poll("pr-55", "github.pr.activity", { repo: REPO, number: 55 }, null);
  const pr56 = await procIso.poll("pr-56", "github.pr.activity", { repo: REPO, number: 56 }, null);

  assert.ok(baseIssues.cursor && baseComments.cursor && basePerPage50.cursor && baseOtherRepo.cursor);
  assert.equal(pr55.events[0].data.number, 55);
  assert.equal(pr56.events[0].data.number, 56);

  // Verify exact GET grouping: per_page=100 shared by baseIssues, baseComments, pr55, pr56;
  // per_page=50, other repo, pulls/55, pulls/56 each separated.
  assert.equal(api.count(`/repos/${REPO}/events?per_page=100`), 1);
  assert.equal(api.count(`/repos/${REPO}/events?per_page=50`), 1);
  assert.equal(api.count(`/repos/${OTHER_REPO}/events?per_page=100`), 1);
  assert.equal(api.count(`/repos/${REPO}/pulls/55`), 1);
  assert.equal(api.count(`/repos/${REPO}/pulls/56`), 1);
});

test("#378 stdio: upstream failure, rate-limit backoff, history truncation, and invalid cursors fail explicitly without silent reset", { timeout: 20_000 }, async (t) => {
  let mode: "fail500" | "rateLimit" | "normal" | "truncatedFeed" | "ciCap" = "fail500";
  const api = await startMockGithubApi((req, res) => {
    if (req.pathname === `/repos/${REPO}/pulls/55`) {
      sendJson(res, makePull(55));
      return;
    }
    if (/^\/repos\/[^/]+\/[^/]+\/(?:issues|pulls)\/55\/(?:comments|reviews)$/.test(req.pathname)) {
      sendJson(res, []);
      return;
    }
    if (req.pathname === `/repos/${REPO}/events`) {
      if (mode === "fail500") {
        sendJson(res, { message: `internal error ${SECRET_A}` }, 500);
        return;
      }
      if (mode === "rateLimit") {
        sendJson(res, { message: "rate limited" }, 429, { "retry-after": "1" });
        return;
      }
      if (mode === "truncatedFeed") {
        const page = Number(new URLSearchParams(req.search).get("page") ?? "1");
        const base = 5000 + (page - 1) * 100;
        sendJson(res, Array.from({ length: 100 }, (_, idx) => ({
          id: String(base + idx),
          type: "PushEvent",
          actor: { login: "alice" },
          repo: { id: 1001, name: REPO },
          created_at: "2026-12-02T12:05:00Z",
          payload: {},
        })));
        return;
      }
      sendJson(res, [makeIssueCommentEvent("900", 55, "2026-12-02T12:00:00Z")]);
      return;
    }
    if (req.pathname === `/repos/${REPO}/actions/runs`) {
      if (mode === "ciCap") {
        sendJson(res, { total_count: 1000, workflow_runs: [makeWorkflowRun(1)] });
        return;
      }
      sendJson(res, { total_count: 0, workflow_runs: [] });
      return;
    }
    sendJson(res, []);
  });
  t.after(() => api.close());

  const client = spawnPlugin({ baseUrl: api.url, token: SECRET_A });
  t.after(() => client.close());

  // 1. Upstream HTTP 500 -> error -32000 (not empty success page), NOT cached; immediate retry succeeds.
  const err500 = await client.request("e1", "events/poll", {
    name: "github.repo.events", arguments: { repo: REPO, compensatePrOpened: false }, cursor: null,
  });
  assert.equal(err500.result, undefined);
  assert.equal(err500.error?.code, -32000);
  assert.match(err500.error?.message ?? "", /500/);
  mode = "normal";
  const recovered = await client.poll("e2", "github.repo.events", { repo: REPO, compensatePrOpened: false }, null);
  assert.ok(recovered.cursor);
  assert.equal(api.count(`/repos/${REPO}/events?per_page=100`), 2);

  // 2. Upstream HTTP 429 rate-limit backoff: cooldown suppresses upstream GETs, then recovers after Retry-After.
  await sleep(1_100);
  api.resetCounts();
  mode = "rateLimit";
  const rl1 = await client.request("rl1", "events/poll", {
    name: "github.repo.events", arguments: { repo: REPO, compensatePrOpened: false }, cursor: recovered.cursor,
  });
  assert.equal(rl1.result, undefined);
  assert.equal(rl1.error?.code, -32000);
  assert.equal((rl1.error?.data as Record<string, unknown>)?.kind, "github_rate_limited");
  assert.equal(api.count(`/repos/${REPO}/events?per_page=100`), 1);

  mode = "normal";
  const rlDuringCooldown = await client.request("rl2", "events/poll", {
    name: "github.repo.events", arguments: { repo: REPO, compensatePrOpened: false }, cursor: recovered.cursor,
  });
  assert.equal((rlDuringCooldown.error?.data as Record<string, unknown>)?.kind, "github_rate_limited");
  assert.equal(api.count(`/repos/${REPO}/events?per_page=100`), 1, "cooldown must prevent upstream calls");

  await sleep(1_100);
  const afterCooldown = await client.poll("rl3", "github.repo.events", { repo: REPO, compensatePrOpened: false }, recovered.cursor);
  assert.ok(afterCooldown.cursor);
  assert.equal(api.count(`/repos/${REPO}/events?per_page=100`), 2);

  // 3. History truncation:
  //    a) github.pr.activity non-overlapping 3-page window emits explicit ActivityGap (possibleGap: true)
  const prBase = await client.poll("gap-base", "github.pr.activity", { repo: REPO, number: 55 }, null);
  await sleep(1_100);
  mode = "truncatedFeed";
  const prGap = await client.poll("gap-check", "github.pr.activity", { repo: REPO, number: 55 }, prBase.cursor);
  const gapEvent = prGap.events.find((e) => e.data.reason === "repository_window_no_overlap");
  assert.ok(gapEvent, "non-overlapping saturated feed must emit an explicit activity gap");
  assert.equal(gapEvent.data.possibleGap, true);

  //    b) github.repo.ci_runs hitting GitHub's 1000-result search cap fails loudly without advancing cursor
  mode = "normal";
  const ciBase = await client.poll("cap-base", "github.repo.ci_runs", { repo: REPO }, null);
  await sleep(1_100);
  mode = "ciCap";
  const ciCapErr = await client.request("cap-check", "events/poll", {
    name: "github.repo.ci_runs", arguments: { repo: REPO }, cursor: ciBase.cursor,
  });
  assert.equal(ciCapErr.result, undefined);
  assert.equal(ciCapErr.error?.code, -32000);
  assert.match(ciCapErr.error?.message ?? "", /1000-run search limit/);

  // 4. Invalid cursors fail closed with -32602 (never silently reset to latest)
  const malformed = await client.request("inv-1", "events/poll", {
    name: "github.repo.events", arguments: { repo: REPO }, cursor: "!!!not-valid-base64!!!",
  });
  assert.equal(malformed.error?.code, -32602);
  assert.deepEqual(malformed.error?.data, { field: "cursor", reason: "malformed" });

  const wrongKind = await client.request("inv-2", "events/poll", {
    name: "github.pr.activity", arguments: { repo: REPO, number: 55 }, cursor: recovered.cursor,
  });
  assert.equal(wrongKind.error?.code, -32602);
  assert.deepEqual(wrongKind.error?.data, { field: "cursor", reason: "wrong_kind" });

  const wrongScope = await client.request("inv-3", "events/poll", {
    name: "github.repo.events", arguments: { repo: OTHER_REPO }, cursor: recovered.cursor,
  });
  assert.equal(wrongScope.error?.code, -32602);
  assert.deepEqual(wrongScope.error?.data, { field: "cursor", reason: "wrong_scope" });
});
