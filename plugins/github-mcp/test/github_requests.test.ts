import { GithubApi } from "../src/github_api";
import { handleRpcMessage } from "../src/server";
import { assert, jsonResponse, pullRequest, repoEvent, test, workflowRun } from "./helpers";

const REPO = "example/playground";
const BASE_URL = "https://api.github.test";
const START = Date.parse("2026-12-02T12:00:00Z");
const ACTIVITY = "github.pr.activity";
const CHECKS = "github.pr.checks_settled";
const REPO_EVENTS = "github.repo.events";

function poll(api: GithubApi, name: string, args: Record<string, unknown>, cursor: string | null = null, maxEvents?: number) {
  return handleRpcMessage({
    jsonrpc: "2.0", id: 1, method: "events/poll",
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
