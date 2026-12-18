import { GithubApi } from "../src/github_api";
import { MAX_CACHE_BYTES, MAX_CACHE_ENTRIES, READ_TTL_MS } from "../src/github_requests";
import { handleRpcMessage } from "../src/server";
import { assert, jsonResponse, pullRequest, repoEvent, test, workflowRun } from "./helpers";

const REPO = "example/playground";
const BASE_URL = "https://api.github.test";
const START = Date.parse("2026-12-02T12:00:00Z");
const ACTIVITY = "github.pr.activity";
const CHECKS = "github.pr.checks_settled";
const REPO_EVENTS = "github.repo.events";
const CI_RUNS = "github.repo.ci_runs";

function poll(
  api: GithubApi,
  name: string,
  args: Record<string, unknown>,
  cursor: string | null = null,
  maxEvents?: number,
  id: number | string = 1,
) {
  return handleRpcMessage({
    jsonrpc: "2.0", id, method: "events/poll",
    params: { name, arguments: { repo: REPO, ...args }, cursor, maxEvents },
  }, { api });
}

function pollResult(response: Awaited<ReturnType<typeof poll>>) {
  assert.ok(response);
  assert.equal(response.error, undefined);
  return response.result as import("../src/contract").EventsPollResult;
}

test("ten concurrent PR activity and CI polls share each feed page and repo run query without sharing progress", async () => {
  const numbers = Array.from({ length: 10 }, (_, index) => 55 + index);
  let time = START;
  let changed = false;
  const counts = new Map<string, number>();
  const opened = new Map(numbers.map((number) => [number, pullRequest({
    number, head: { sha: `sha-${number}` },
  })]));
  const prComment = (id: number, number: number) => repoEvent(String(id), {
    type: "IssueCommentEvent",
    created_at: new Date(START + (id === 415 ? 5_000 : 10_000)).toISOString(),
    payload: {
      action: "created",
      issue: { number, pull_request: { url: `${BASE_URL}/repos/${REPO}/pulls/${number}` } },
      comment: { id, body: `PR ${number}` },
    },
  });
  const transport = (record: boolean): typeof fetch => async (input) => {
    const url = new URL(String(input));
    const key = `${url.pathname}${url.search}`;
    if (record) counts.set(key, (counts.get(key) ?? 0) + 1);
    if (url.pathname.endsWith("/events")) {
      const page = Number(url.searchParams.get("page") ?? 1);
      if (!changed) return jsonResponse([]);
      if (page === 1) return jsonResponse(Array.from({ length: 100 }, (_, index) => repoEvent(String(100 + index))));
      if (page === 2) return jsonResponse([
        ...numbers.map((number) => prComment(300 + number, number)),
        ...Array.from({ length: 90 }, (_, index) => repoEvent(String(200 + index))),
      ]);
      return jsonResponse([prComment(415, 55)]);
    }
    if (url.pathname.endsWith("/runs")) {
      const sha = url.searchParams.get("head_sha");
      const run = sha ? workflowRun({ head_sha: sha }) : workflowRun();
      return jsonResponse({ workflow_runs: [run] });
    }
    if (/\/(?:issues|pulls)\/\d+\/(?:comments|reviews)$/.test(url.pathname)) {
      return jsonResponse([]);
    }
    const number = Number(url.pathname.split("/").at(-1));
    const pull = opened.get(number);
    assert.ok(pull);
    return jsonResponse(changed && number === 55 ? {
      ...pull, state: "closed", merged: true, merged_at: new Date(START + 20_000).toISOString(),
    } : pull);
  };
  const sharedFetch = transport(true);
  const makeApi = (shared: boolean) => new GithubApi({
    token: "shared-token", baseUrl: BASE_URL, fetchImpl: shared ? sharedFetch : transport(false), now: () => new Date(time),
  });
  const cursors = await Promise.all(numbers.map(async (number) =>
    pollResult(await poll(makeApi(false), ACTIVITY, { number })).cursor));
  time += 30_000;
  changed = true;
  const specs = numbers.flatMap((number, index) => [
    { name: ACTIVITY, number, cursor: cursors[index], limit: number === 55 ? 1 : 100 },
    { name: CHECKS, number, cursor: null, limit: 100 },
  ]);
  const run = async (shared: boolean) => Promise.all(specs.map(async ({ name, number, cursor, limit }) =>
    pollResult(await poll(makeApi(shared), name, { number }, cursor, limit))));
  const actual = await run(true);
  assert.deepEqual(actual, await run(false));
  const feed = `/repos/${REPO}/events?per_page=100`;
  assert.equal(counts.get(feed), 1);
  assert.equal(counts.get(`${feed}&page=2`), 1);
  assert.equal(counts.get(`${feed}&page=3`), 1);
  assert.equal(counts.get(`/repos/${REPO}/actions/runs?per_page=100`), 1);
  for (const number of numbers) {
    assert.equal(counts.get(`/repos/${REPO}/pulls/${number}`), 1);
    assert.equal(counts.get(`/repos/${REPO}/actions/runs?head_sha=sha-${number}&per_page=100`), 1);
  }
  assert.equal(actual[0].events.length, 1);
  assert.equal(actual[0].hasMore, true);
  assert.equal(actual[2].events.length, 1);
  assert.equal(actual[2].events[0].data.number, 56);
  assert.equal(actual[2].hasMore, false);
  const resumed = pollResult(await poll(makeApi(true), ACTIVITY, { number: 55 }, actual[0].cursor));
  assert.equal(resumed.events.length, 2);
  assert.equal(resumed.events[0].data.number, 55);
  assert.ok(resumed.events[1]._meta?.["io.holon.inbox"]?.lifecycle?.terminal);
  assert.equal(counts.get(`${feed}&page=3`), 1);
});

test("cache isolates credentials, API origins, pages and queries; results are independent and expire", async () => {
  let requests = 0;
  let time = START;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const authorization = new Headers(init?.headers).get("authorization");
    return jsonResponse([{ read: ++requests, origin: url.origin, authorization }]);
  };
  const client = (token: string | null, baseUrl = BASE_URL) =>
    new GithubApi({ fetchImpl, now: () => new Date(time), baseUrl, token });
  const events = (api: GithubApi, page = 1, perPage = 100) => api.listRepoEvents("example", "playground", { page, perPage });

  const [a, joined, b, enterprise, anonymous, pageTwo, differentQuery] = await Promise.all([
    events(client("a")), events(client("a")), events(client("b")), events(client("a", "https://enterprise.test")),
    events(client(null)), events(client("a"), 2), events(client("a"), 1, 50),
  ]);
  assert.deepEqual([a, joined, b, enterprise, anonymous, pageTwo, differentQuery].map(([value]) => value.read), [1, 1, 2, 3, 4, 5, 6]);
  assert.equal(b[0].authorization, "Bearer b");
  assert.equal(enterprise[0].origin, "https://enterprise.test");
  assert.equal(anonymous[0].authorization, null);
  a[0].read = -1;
  assert.equal(joined[0].read, 1);
  time += 999;
  assert.equal((await events(client("a")))[0].read, 1);
  time += 1;
  assert.equal((await events(client("a")))[0].read, 7);
});

test("rate limit pauses one instance and credential across repositories, honors the later deadline, then recovers", async () => {
  let time = START;
  let requests = 0;
  const fetchImpl: typeof fetch = async () => {
    if (++requests === 1) return new Response("do not echo test-secret", {
      status: 403,
      headers: { "Retry-After": "30", "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String((START + 45_000) / 1000) },
    });
    return jsonResponse([]);
  };
  const client = (token: string, baseUrl = BASE_URL) => new GithubApi({ fetchImpl, baseUrl, token, now: () => new Date(time) });
  const first = await poll(client("test-secret"), REPO_EVENTS, {});
  assert.equal(first?.result, undefined);
  assert.equal(first?.error?.code, -32000);
  assert.deepEqual(first?.error?.data, {
    kind: "github_rate_limited", status: 403, retryAt: new Date(START + 45_000).toISOString(), retryAfterMs: 45_000,
  });
  assert.ok(!JSON.stringify(first).includes("test-secret"));
  time += 30_000;
  const blocked = await poll(client("test-secret"), REPO_EVENTS, { repo: "example/other" });
  assert.equal(blocked?.result, undefined);
  assert.deepEqual(blocked?.error?.data, { ...(first?.error?.data as object), retryAfterMs: 15_000 });
  assert.equal(requests, 1);
  pollResult(await poll(client("other-token"), REPO_EVENTS, {}));
  pollResult(await poll(client("test-secret", "https://enterprise.test"), REPO_EVENTS, {}));
  assert.equal(requests, 3);
  time += 15_000;
  pollResult(await poll(client("test-secret"), REPO_EVENTS, {}));
  assert.equal(requests, 4);
});

test("secondary rate limits are not swallowed by CI discovery or PR compensation", async () => {
  let secondaryLimit = false;
  const retryAt = new Date(START + 90_000);
  const fetchImpl: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/pulls/55")) return jsonResponse(pullRequest());
    if (path.endsWith("/runs") && !String(input).includes("head_sha=")) {
      return new Response(null, { status: 429, headers: { "Retry-After": retryAt.toUTCString() } });
    }
    if (path.endsWith("/runs")) return jsonResponse({ workflow_runs: [] });
    if (path.endsWith("/pulls")) {
      return jsonResponse({ message: secondaryLimit
        ? "You have exceeded a secondary rate limit."
        : "Resource not accessible by integration" }, 403);
    }
    return jsonResponse([]);
  };
  const api = new GithubApi({ fetchImpl, now: () => new Date(START), baseUrl: BASE_URL, token: "ci" });
  const ci = await poll(api, CHECKS, { number: 55 });
  assert.equal(ci?.result, undefined);
  assert.deepEqual(ci?.error?.data, {
    kind: "github_rate_limited", status: 429, retryAt: retryAt.toISOString(), retryAfterMs: 90_000,
  });
  const repoApi = new GithubApi({ fetchImpl, now: () => new Date(START), baseUrl: BASE_URL, token: "repo" });
  const baseline = pollResult(await poll(repoApi, REPO_EVENTS, {}));
  pollResult(await poll(repoApi, REPO_EVENTS, {}, baseline.cursor)); // Ordinary permission denial is not a cooldown.
  secondaryLimit = true;
  const limited = await poll(repoApi, REPO_EVENTS, {}, baseline.cursor);
  assert.equal(limited?.result, undefined);
  assert.deepEqual(limited?.error?.data, {
    kind: "github_rate_limited", status: 403, retryAt: new Date(START + 60_000).toISOString(), retryAfterMs: 60_000,
  });
});

test("#378: controlled clock distinguishes in-flight coalescing, post-completion cache hit, expiry reload, and slow reads", async () => {
  let time = START;
  let gets = 0;
  let feed: Array<Record<string, unknown>> = [repoEvent("100", { created_at: "2026-12-02T11:59:00Z" })];
  let releaseFirstGet: (() => void) | null = null;
  let fetchImpl!: typeof fetch;
  const firstGetStarted = new Promise<void>((resolve) => {
    fetchImpl = async () => {
      gets += 1;
      if (gets === 1) {
        resolve();
        await new Promise<void>((release) => { releaseFirstGet = release; });
      }
      return jsonResponse(feed);
    };
  });
  const makeApi = () => new GithubApi({ fetchImpl, baseUrl: BASE_URL, token: "clock-token", now: () => new Date(time) });

  // Group 1 (in-flight coalescing): hold the first GET while 10 concurrent polls join.
  const baseline = pollResult(await poll(new GithubApi({
    fetchImpl: async () => jsonResponse(feed),
    baseUrl: BASE_URL,
    token: "seed-token",
    now: () => new Date(time),
  }), REPO_EVENTS, { compensatePrOpened: false }));
  feed = [
    repoEvent("101", { created_at: "2026-12-02T12:00:01Z", payload: { action: "opened", issue: { number: 101, created_at: "2026-12-02T12:00:01Z" } } }),
    ...feed,
  ];
  const concurrentPromises = Array.from({ length: 10 }, (_, idx) =>
    poll(makeApi(), REPO_EVENTS, { compensatePrOpened: false }, baseline.cursor, undefined, idx + 1));
  await firstGetStarted;
  assert.equal(gets, 1);
  // Advance 200ms while still in flight; TTL is measured from request start (START).
  time += 200;
  releaseFirstGet!();
  const concurrentResponses = await Promise.all(concurrentPromises);
  assert.deepEqual(concurrentResponses.map((r) => r?.id), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  for (const response of concurrentResponses) {
    assert.deepEqual(pollResult(response).events.map((e) => e.eventId), [`github:${REPO}:event:101`]);
  }
  assert.equal(gets, 1);

  // Group 2 (post-completion cache hit): staggered sequential calls before START + READ_TTL_MS.
  time = START + READ_TTL_MS - 1;
  for (let idx = 0; idx < 10; idx += 1) {
    const response = await poll(makeApi(), REPO_EVENTS, { compensatePrOpened: false }, baseline.cursor, undefined, 100 + idx);
    assert.equal(response?.id, 100 + idx);
    assert.deepEqual(pollResult(response).events.map((e) => e.eventId), [`github:${REPO}:event:101`]);
  }
  assert.equal(gets, 1);

  // Expiry at START + READ_TTL_MS: inject a new event and verify upstream re-read.
  time = START + READ_TTL_MS;
  feed = [
    repoEvent("102", { created_at: "2026-12-02T12:00:02Z", payload: { action: "opened", issue: { number: 102, created_at: "2026-12-02T12:00:02Z" } } }),
    ...feed,
  ];
  const reloaded = pollResult(await poll(makeApi(), REPO_EVENTS, { compensatePrOpened: false }, baseline.cursor, undefined, 200));
  assert.equal(gets, 2);
  assert.deepEqual(reloaded.events.map((e) => e.eventId), [`github:${REPO}:event:101`, `github:${REPO}:event:102`]);

  // Slow GET (>= READ_TTL_MS): concurrent callers coalesce while in-flight,
  // but the completed response is already expired and must not be cached.
  let slowGets = 0;
  let slowTime = START;
  let releaseSlow: (() => void) | null = null;
  let slowStarted!: () => void;
  const slowStartedPromise = new Promise<void>((resolve) => { slowStarted = resolve; });
  const slowFetch: typeof fetch = async () => {
    slowGets += 1;
    if (slowGets === 1) {
      slowStarted();
      await new Promise<void>((resolve) => { releaseSlow = resolve; });
    }
    return jsonResponse([{ id: String(slowGets) }]);
  };
  const slowApi = () => new GithubApi({ fetchImpl: slowFetch, baseUrl: BASE_URL, token: "slow", now: () => new Date(slowTime) });
  const slowPair = [slowApi().listRepoEvents("example", "playground"), slowApi().listRepoEvents("example", "playground")];
  await slowStartedPromise;
  slowTime += READ_TTL_MS;
  releaseSlow!();
  const [s1, s2] = await Promise.all(slowPair);
  assert.equal(slowGets, 1);
  assert.deepEqual(s1, [{ id: "1" }]);
  assert.deepEqual(s2, [{ id: "1" }]);
  const afterSlow = await slowApi().listRepoEvents("example", "playground");
  assert.equal(slowGets, 2);
  assert.deepEqual(afterSlow, [{ id: "2" }]);
});

test("#378: bounded cache enforces entry limit (128) and byte budget (16 MiB)", async () => {
  let time = START;
  let gets = 0;
  const fetchImpl: typeof fetch = async (input) => {
    gets += 1;
    const url = new URL(String(input));
    const prNum = Number(url.pathname.split("/").at(-1));
    return jsonResponse({ number: prNum, read: gets });
  };
  const api = () => new GithubApi({ fetchImpl, baseUrl: BASE_URL, token: "bounds", now: () => new Date(time) });

  // Fill MAX_CACHE_ENTRIES + 2 distinct entries at the same timestamp.
  for (let n = 1; n <= MAX_CACHE_ENTRIES + 2; n += 1) {
    await api().getPull("example", "playground", n);
  }
  assert.equal(gets, MAX_CACHE_ENTRIES + 2);
  // Newest entries remain cached.
  const recent = await api().getPull("example", "playground", MAX_CACHE_ENTRIES + 2);
  assert.equal(recent.read, MAX_CACHE_ENTRIES + 2);
  assert.equal(gets, MAX_CACHE_ENTRIES + 2);
  // Oldest entry (1) was evicted to respect MAX_CACHE_ENTRIES.
  const evicted = await api().getPull("example", "playground", 1);
  assert.equal(evicted.read, MAX_CACHE_ENTRIES + 3);
  assert.equal(gets, MAX_CACHE_ENTRIES + 3);

  // Byte budget: responses of ~4.5 MiB JSON text (~9 MiB UTF-16 estimate each)
  // can hold at most 1 entry inside MAX_CACHE_BYTES (16 MiB).
  let bigGets = 0;
  const payload = "x".repeat(Math.floor(MAX_CACHE_BYTES / 3.5));
  const bigFetch: typeof fetch = async (input) => {
    bigGets += 1;
    const prNum = Number(new URL(String(input)).pathname.split("/").at(-1));
    return jsonResponse({ number: prNum, read: bigGets, body: payload });
  };
  const bigApi = () => new GithubApi({ fetchImpl: bigFetch, baseUrl: BASE_URL, token: "big", now: () => new Date(time) });
  await bigApi().getPull("example", "playground", 1);
  await bigApi().getPull("example", "playground", 2);
  assert.equal(bigGets, 2);
  // Entry 2 is cached, entry 1 was evicted by byte budget.
  assert.equal((await bigApi().getPull("example", "playground", 2)).read, 2);
  assert.equal(bigGets, 2);
  assert.equal((await bigApi().getPull("example", "playground", 1)).read, 3);
  assert.equal(bigGets, 3);
});

test("#378: github.repo.ci_runs shares within the same createdSince second, splits across seconds and upstream query params", async () => {
  let time = Date.parse("2026-12-02T12:00:00.100Z");
  const seenQueries: string[] = [];
  const runs = [
    {
      id: 7001, run_attempt: 1, workflow_id: 10, name: "Build",
      head_branch: "main", head_sha: "aaa1111", event: "push",
      status: "completed", conclusion: "failure",
      html_url: `https://github.test/${REPO}/actions/runs/7001`, pull_requests: [],
      created_at: "2026-12-02T11:55:00Z", updated_at: "2026-12-02T11:59:00Z",
    },
    {
      id: 7002, run_attempt: 1, workflow_id: 20, name: "Lint",
      head_branch: "dev", head_sha: "bbb2222", event: "schedule",
      status: "completed", conclusion: "success",
      html_url: `https://github.test/${REPO}/actions/runs/7002`, pull_requests: [],
      created_at: "2026-12-02T11:56:00Z", updated_at: "2026-12-02T11:59:30Z",
    },
  ];
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    seenQueries.push(`${url.pathname}${url.search}`);
    return jsonResponse({ total_count: runs.length, workflow_runs: runs });
  };
  const api = () => new GithubApi({ fetchImpl, baseUrl: BASE_URL, token: "ci-token", now: () => new Date(time) });

  // Same wall-clock second (12:00:00.100Z and 12:00:00.800Z): different
  // client-side filters (workflows, conclusions) and maxEvents produce the
  // exact same upstream GET and share 1 request.
  const [buildBase, lintBase] = await Promise.all([
    poll(api(), CI_RUNS, { workflows: ["Build"], conclusions: ["failure"] }, null, 1, 1),
    poll(api(), CI_RUNS, { workflows: ["Lint"], conclusions: ["success"] }, null, 10, 2),
  ]);
  assert.equal(seenQueries.length, 1);
  assert.equal(seenQueries[0], `/repos/${REPO}/actions/runs?per_page=100&page=1&created=%3E%3D2026-12-01T12%3A00%3A00Z`);

  time = Date.parse("2026-12-02T12:00:00.800Z"); // +700ms, still same second
  const sameSecond = pollResult(await poll(api(), CI_RUNS, { workflows: ["Build"], conclusions: ["failure"] }, pollResult(buildBase).cursor, 1, 3));
  assert.deepEqual(sameSecond.events, []);
  assert.equal(seenQueries.length, 1);

  // Cross-second within < 1s TTL (12:00:00.800Z -> 12:00:01.100Z, only +300ms):
  // createdSince rolls by 1 second, so the upstream query differs and MUST NOT
  // be conflated or have its `created` parameter stripped.
  time = Date.parse("2026-12-02T12:00:01.100Z");
  pollResult(await poll(api(), CI_RUNS, { workflows: ["Lint"], conclusions: ["success"] }, pollResult(lintBase).cursor, 10, 4));
  assert.equal(seenQueries.length, 2);
  assert.equal(seenQueries[1], `/repos/${REPO}/actions/runs?per_page=100&page=1&created=%3E%3D2026-12-01T12%3A00%3A01Z`);

  // Upstream-query-altering filters (single branch, single event, lookbackHours)
  // each produce distinct upstream GETs.
  await poll(api(), CI_RUNS, { branches: ["main"] }, null, undefined, 5);
  await poll(api(), CI_RUNS, { events: ["push"] }, null, undefined, 6);
  await poll(api(), CI_RUNS, { lookbackHours: 12 }, null, undefined, 7);
  assert.equal(seenQueries.length, 5);
  assert.ok(seenQueries[2].includes("branch=main"));
  assert.ok(seenQueries[3].includes("event=push"));
  assert.ok(seenQueries[4].includes("created=%3E%3D2026-12-02T00%3A00%3A01Z"));
});

test("#378: failed and malformed GETs are never cached as empty success pages; fresh reads and writes bypass cache", async () => {
  const time = START;
  let attempts = 0;
  const responses: Array<() => Response> = [
    () => jsonResponse({ message: "upstream boom" }, 500),
    () => new Response(null, { status: 204 }),
    () => new Response("<html>not json</html>", { status: 200 }),
    () => jsonResponse({ not: "an array" }, 200),
    () => jsonResponse([repoEvent("500", { created_at: "2026-12-02T12:00:00Z" })], 200),
  ];
  const fetchImpl: typeof fetch = async () => {
    const next = responses[attempts] ?? responses[responses.length - 1];
    attempts += 1;
    return next();
  };
  const api = () => new GithubApi({ fetchImpl, baseUrl: BASE_URL, token: "err-token", now: () => new Date(time) });

  // All 4 bad responses fail without caching; immediate retries at the same timestamp re-fetch.
  for (let i = 0; i < 4; i += 1) {
    const res = await poll(api(), REPO_EVENTS, { compensatePrOpened: false }, null, undefined, i + 1);
    assert.equal(res?.result, undefined);
    assert.equal(res?.error?.code, -32000);
  }
  assert.equal(attempts, 4);
  // 5th attempt succeeds immediately at the exact same timestamp.
  const ok = pollResult(await poll(api(), REPO_EVENTS, { compensatePrOpened: false }, null, undefined, 5));
  assert.equal(attempts, 5);
  assert.ok(ok.cursor);

  // Missing workflow_runs on /actions/runs fails with 502 instead of becoming an empty cached page.
  let runsAttempts = 0;
  const runsFetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/pulls/55")) return jsonResponse(pullRequest());
    runsAttempts += 1;
    if (runsAttempts === 1) return jsonResponse({});
    return jsonResponse({ workflow_runs: [workflowRun()] });
  };
  const ciApi = () => new GithubApi({ fetchImpl: runsFetch, baseUrl: BASE_URL, token: "ci-bad", now: () => new Date(time) });
  const badCi = await poll(ciApi(), CHECKS, { number: 55, expectedWorkflowIds: [77] }, null, undefined, 10);
  assert.equal(badCi?.result, undefined);
  assert.equal(badCi?.error?.code, -32000);
  const goodCi = pollResult(await poll(ciApi(), CHECKS, { number: 55, expectedWorkflowIds: [77] }, null, undefined, 11));
  assert.equal(goodCi.events.length, 1);
  assert.equal(runsAttempts, 2);

  // Concurrent failure: 10 callers join 1 failing in-flight GET -> 1 GET, all 10 fail, next retry recovers.
  let failOnce = true;
  let concurrentAttempts = 0;
  let releaseFail!: () => void;
  let failStarted!: () => void;
  const failStartedPromise = new Promise<void>((resolve) => { failStarted = resolve; });
  const concurrentFailFetch: typeof fetch = async () => {
    concurrentAttempts += 1;
    if (failOnce) {
      failStarted();
      await new Promise<void>((resolve) => { releaseFail = resolve; });
      return jsonResponse({ message: "temporary 503" }, 503);
    }
    return jsonResponse([]);
  };
  const cfApi = () => new GithubApi({ fetchImpl: concurrentFailFetch, baseUrl: BASE_URL, token: "cf", now: () => new Date(time) });
  const ten = Array.from({ length: 10 }, (_, idx) => poll(cfApi(), REPO_EVENTS, { compensatePrOpened: false }, null, undefined, idx + 1));
  await failStartedPromise;
  releaseFail();
  const tenResults = await Promise.all(ten);
  assert.equal(concurrentAttempts, 1);
  for (const r of tenResults) {
    assert.equal(r?.result, undefined);
    assert.equal(r?.error?.code, -32000);
  }
  failOnce = false;
  pollResult(await poll(cfApi(), REPO_EVENTS, { compensatePrOpened: false }, null, undefined, 11));
  assert.equal(concurrentAttempts, 2);

  // Explicit fresh tool reads and write tools bypass the read cache and never coalesce.
  let toolGets = 0;
  let toolPosts = 0;
  const toolFetch: typeof fetch = async (input, init) => {
    const method = init?.method ?? "GET";
    if (method === "POST") {
      toolPosts += 1;
      return jsonResponse({ id: toolPosts, html_url: `https://github.test/c/${toolPosts}` }, 201);
    }
    toolGets += 1;
    return jsonResponse(pullRequest({ title: `read-${toolGets}` }));
  };
  const toolApi = () => new GithubApi({ fetchImpl: toolFetch, baseUrl: BASE_URL, token: "tool", now: () => new Date(time) });
  // Seed cache via normal poll read
  await toolApi().getPull("example", "playground", 55);
  assert.equal(toolGets, 1);
  // tools/call get_pull_request uses fresh: true -> bypasses cache
  const toolRead = await handleRpcMessage({
    jsonrpc: "2.0", id: 20, method: "tools/call",
    params: { name: "get_pull_request", arguments: { repo: REPO, number: 55 } },
  }, { api: toolApi() });
  assert.equal(toolGets, 2);
  assert.equal((toolRead?.result as { structuredContent?: { title?: string } }).structuredContent?.title, "read-2");
  // Concurrent add_comment writes must never coalesce
  await Promise.all([
    handleRpcMessage({
      jsonrpc: "2.0", id: 21, method: "tools/call",
      params: { name: "add_comment", arguments: { repo: REPO, number: 55, body: "one" } },
    }, { api: toolApi() }),
    handleRpcMessage({
      jsonrpc: "2.0", id: 22, method: "tools/call",
      params: { name: "add_comment", arguments: { repo: REPO, number: 55, body: "one" } },
    }, { api: toolApi() }),
  ]);
  assert.equal(toolPosts, 2);
});
