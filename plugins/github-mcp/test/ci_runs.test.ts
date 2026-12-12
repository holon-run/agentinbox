import { GithubApi } from "../src/github_api";
import { EventsPollResult, JsonRpcError } from "../src/contract";
import { handleRpcMessage } from "../src/server";
import { assert, jsonResponse, test } from "./helpers";

const REPO = "example/service";
const NAME = "github.repo.ci_runs";
const BASE_TIME = "2026-12-02T12:00:00Z";
const NEXT_TIME = "2026-12-02T12:01:00Z";

function run(id: number, inputs: Record<string, unknown> = {}) {
  return {
    id,
    run_attempt: 1,
    workflow_id: 902,
    name: "Build",
    head_branch: "main",
    head_sha: "abcdef123456789",
    event: "push",
    status: "completed",
    conclusion: "failure",
    html_url: `https://github.test/${REPO}/actions/runs/${id}`,
    pull_requests: [],
    created_at: BASE_TIME,
    updated_at: NEXT_TIME,
    ...inputs,
  };
}

function fixture() {
  let now = new Date(NEXT_TIME);
  let pages: unknown[][] = [[]];
  let errorPage = 0;
  let totalCount: number | undefined;
  const queries: URLSearchParams[] = [];
  // Make a new API and call handler on every poll; only the serialized cursor
  // connects two invocations.
  const rpc = (args: Record<string, unknown>, cursor: string | null, options?: { maxEvents?: number; maxAgeMs?: number }) =>
    handleRpcMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "events/poll",
      params: { name: NAME, arguments: args, cursor, ...options },
    }, {
      api: new GithubApi({
        now: () => now,
        baseUrl: "https://api.github.test",
        token: null,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          assert.equal(url.pathname, `/repos/${REPO}/actions/runs`);
          queries.push(url.searchParams);
          const page = Number(url.searchParams.get("page"));
          if (page === errorPage) return jsonResponse({ message: "temporary error" }, 503);
          return jsonResponse({
            total_count: totalCount ?? pages.reduce((sum, items) => sum + items.length, 0),
            workflow_runs: pages[page - 1] ?? [],
          });
        },
      }),
    });
  return {
    queries,
    setPages(newPages: unknown[][]) { pages = newPages; },
    setTotalCount(value: number) { totalCount = value; },
    setTime(value: string) { now = new Date(value); },
    setErrorPage(value: number) { errorPage = value; },
    rpc,
    async poll(args: Record<string, unknown>, cursor: string | null = null, options?: { maxEvents?: number; maxAgeMs?: number }) {
      const response = await rpc(args, cursor, options);
      assert.equal(response?.error, undefined, JSON.stringify(response?.error));
      const result = response?.result as EventsPollResult;
      assert.equal(result.resultType, "complete");
      assert.equal(typeof result.cursor, "string");
      return result;
    },
  };
}

test("main push and scheduled failures are independently filterable without PRs", async () => {
  const f = fixture();
  const pushArgs = { repo: "Example/Service", branches: ["main"], events: ["push"], workflows: ["Build"], conclusions: ["failure"] };
  const scheduleArgs = { repo: REPO, events: ["schedule"], workflows: [903, "Other"], conclusions: ["failure"] };
  f.setPages([[run(1)]]);
  const pushBaseline = await f.poll(pushArgs);
  assert.deepEqual(pushBaseline.events, []);
  const scheduleBaseline = await f.poll(scheduleArgs);
  assert.deepEqual(scheduleBaseline.events, []);
  f.setPages([[
    run(1),
    run(2),
    run(3, { head_branch: "dev" }),
    run(4, { name: "Nightly", workflow_id: 903, event: "schedule", head_branch: null }),
    run(5, { status: "in_progress", conclusion: null }),
    run(6, { conclusion: "success" }),
    run(7, { name: "Unrelated" }),
  ]]);
  const push = await f.poll(pushArgs, pushBaseline.cursor);
  assert.deepEqual(push.events.map((event) => event.data), [{
    repo: REPO, runId: 2, attempt: 1, workflowId: 902, workflowName: "Build",
    headSha: "abcdef123456789", branch: "main", event: "push", status: "completed",
    conclusion: "failure", url: `https://github.test/${REPO}/actions/runs/2`, pullRequests: [],
  }]);
  assert.equal(push.events[0]._meta?.["io.holon.inbox"]?.lifecycle, undefined);
  const schedule = await f.poll(scheduleArgs, scheduleBaseline.cursor);
  assert.deepEqual(schedule.events.map((event) => [event.data.runId, event.data.event, event.data.branch, event.data.pullRequests]),
    [[4, "schedule", null, []]]);
  assert.equal(f.queries[0].get("created"), ">=2026-12-01T12:01:00Z");
  assert.equal(f.queries[0].get("branch"), "main");
  assert.equal(f.queries[0].get("event"), "push");
  assert.equal(f.queries[1].get("branch"), null);
  assert.equal(f.queries[1].get("event"), "schedule");
  assert.equal(f.queries[0].get("status"), null);
});

test("one run emits observed transitions and retries with stable IDs across restarts", async () => {
  const f = fixture();
  const args = { repo: REPO, pollIntervalSecs: 9 };
  const result = await f.poll(args);
  assert.equal(result.nextPollMs, 9000);
  let cursor = result.cursor;
  const pr = { number: 7, url: `https://api.github.test/repos/${REPO}/pulls/7` };
  for (const [attempt, status, conclusion] of [
    [1, "in_progress", null],
    [1, "completed", "failure"],
    [2, "in_progress", null],
    [2, "completed", "success"],
    [3, "completed", "success"],
  ] as const) {
    f.setPages([[run(42, { run_attempt: attempt, status, conclusion, pull_requests: [pr] })]]);
    const next = await f.poll(args, cursor);
    assert.equal(next.events.length, 1);
    const [event] = next.events;
    assert.equal(event.name, NAME);
    assert.equal(event.eventId, `${REPO}:workflow_run:42:${attempt}:${status}:${conclusion ?? "-"}`);
    assert.deepEqual(event.data.pullRequests, [pr]);
    assert.equal(event._meta?.["io.holon.inbox"]?.lifecycle, undefined);
    // Both metadata-only updates and the same state on a new process are silent.
    f.setPages([[run(42, { run_attempt: attempt, status, conclusion, updated_at: "2026-12-02T12:02:00Z" })]]);
    const repeated = await f.poll(args, next.cursor);
    assert.deepEqual(repeated.events, []);
    cursor = repeated.cursor;
  }
});

test("a run already in progress at activation emits its later matching failure", async () => {
  const f = fixture();
  const args = { repo: REPO, conclusions: ["failure"] };
  f.setPages([[run(42, { status: "in_progress", conclusion: null })]]);
  const baseline = await f.poll(args);
  assert.deepEqual(baseline.events, []);
  f.setPages([[run(42)]]);
  const next = await f.poll(args, baseline.cursor);
  assert.equal(next.events[0]?.data.conclusion, "failure");
});

test("repeated pages do not block later pages, and observed undelivered states survive a restart", async () => {
  const f = fixture();
  const args = { repo: REPO, workflows: ["Build"] };
  const baseline = await f.poll(args);
  const irrelevant = Array.from({ length: 99 }, (_, index) => run(1000 + index, { name: "Other" }));
  const repeated = [run(7, { status: "in_progress", conclusion: null }), ...irrelevant];
  f.setPages([repeated, repeated, [run(7), run(8)]]);
  const first = await f.poll(args, baseline.cursor, { maxEvents: 1 });
  assert.deepEqual(f.queries.map((q) => q.get("page")), ["1", "1", "2", "3"]);
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.events.map((event) => [event.data.runId, event.data.status]), [[7, "in_progress"]]);

  f.setPages([[run(7, { run_attempt: 2, conclusion: "success" })]]);
  const drained = await f.poll(args, first.cursor, { maxEvents: 2 });
  assert.equal(f.queries.length, 4);
  assert.deepEqual(drained.events.map((event) => [event.data.runId, event.data.attempt, event.data.status]),
    [[7, 1, "completed"], [8, 1, "completed"]]);
  assert.equal(drained.hasMore, false);
  const newer = await f.poll(args, drained.cursor);
  assert.deepEqual(newer.events.map((event) => [event.data.runId, event.data.attempt, event.data.conclusion]),
    [[7, 2, "success"]]);
  f.setPages([[run(7), run(8)]]);
  assert.deepEqual((await f.poll(args, newer.cursor)).events, []);
});

test("age filtering and the lookback window are enforced without replaying on the next poll", async () => {
  const f = fixture();
  const args = { repo: REPO, lookbackHours: 1 };
  const baseline = await f.poll(args);
  f.setTime("2026-12-02T12:02:00Z");
  f.setPages([[run(1), run(2, { created_at: "2026-12-02T11:00:00Z", updated_at: "2026-12-02T12:02:00Z" })]]);
  const aged = await f.poll(args, baseline.cursor, { maxAgeMs: 1000 });
  assert.deepEqual(aged.events, []);
  assert.deepEqual((await f.poll(args, aged.cursor)).events, []);
});

test("invalid filters are rejected before polling without silently broadening scope", async () => {
  const f = fixture();
  for (const [field, value] of [
    ["repo", "example/service?other"],
    ["repo", "example/.."],
    ["number", 19],
    ["branches", ["main", ""]],
    ["branches", "main"],
    ["events", ["puhs"]],
    ["workflows", [0]],
    ["workflows", []],
    ["conclusions", [null]],
    ["conclusions", ["errored"]],
    ["lookbackHours", 169],
    ["pollIntervalSecs", 4],
  ] as const) {
    const response = await f.rpc({ repo: REPO, [field]: value }, null);
    assert.equal(response?.error?.code, JsonRpcError.InvalidParams);
    assert.deepEqual(response?.error?.data, { field });
  }
  assert.equal(f.queries.length, 0);
});

test("cursor scope is canonical but changing filters fails explicitly", async () => {
  const f = fixture();
  const baseline = await f.poll({ repo: REPO, events: ["push", "schedule"] });
  await f.poll({ repo: REPO.toUpperCase(), events: ["schedule", "push", "push"], pollIntervalSecs: 120 }, baseline.cursor);
  for (const cursor of [baseline.cursor, "not-a-cursor"]) {
    const response = await f.rpc({ repo: REPO, events: ["push"] }, cursor);
    assert.equal(response?.error?.code, JsonRpcError.InvalidParams);
    assert.deepEqual(response?.error?.data, { field: "cursor" });
  }
  assert.equal(f.queries.length, 2);
});

test("search saturation and later page failure both fail without committing partial delivery", async () => {
  const f = fixture();
  const args = { repo: REPO, branches: ["main"] };
  const baseline = await f.poll(args);
  f.setTotalCount(1000);
  const saturated = await f.rpc(args, baseline.cursor);
  assert.match(saturated?.error?.message ?? "", /1000-run search limit/);
  assert.equal(saturated?.result, undefined);
  f.setTotalCount(101);
  f.setPages([Array.from({ length: 100 }, () => run(11)), [run(12)]]);
  f.setErrorPage(2);
  const failed = await f.rpc(args, baseline.cursor);
  assert.ok(failed?.error);
  assert.equal(failed?.result, undefined);
  f.setErrorPage(0);
  assert.deepEqual((await f.poll(args, baseline.cursor)).events.map((event) => event.data.runId), [11, 12]);
});
