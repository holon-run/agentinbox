import { createFakeApi, decodeCursorJson, jsonResponse, pullRequest, test, assert, workflowRun } from "./helpers";
import { checksSettledCursorScope, evaluateSettlement, pollChecksSettled } from "../src/ci_settled";
import { pollPrActivity } from "../src/pr_activity";

const REPO = "example/playground";

function runsRoute(runs: Array<Record<string, unknown>>) {
  return {
    match: (url: string) => url.includes("/actions/runs") && url.includes("head_sha="),
    respond: () => jsonResponse({ total_count: runs.length, workflow_runs: runs }),
  };
}

function repoRunsRoute(runs: Array<Record<string, unknown>>) {
  return {
    match: (url: string) => url.includes("/actions/runs"),
    respond: () => jsonResponse({ total_count: runs.length, workflow_runs: runs }),
  };
}

function pullRoute(pull: Record<string, unknown>) {
  return { match: (url: string) => url.endsWith("/pulls/55"), respond: () => jsonResponse(pull) };
}

function evidence(overrides: Record<string, unknown> = {}) {
  return {
    runId: 9001,
    workflowId: 77,
    event: "pull_request",
    attempt: 1,
    headSha: "abcdef1234567890",
    createdAt: "2026-12-02T10:00:00Z",
    updatedAt: "2026-12-02T10:05:00Z",
    status: "completed",
    conclusion: "success",
    name: "ci",
    htmlUrl: null,
    ...overrides,
  };
}

test("evaluateSettlement: no runs stays quiet", () => {
  assert.equal(
    evaluateSettlement({ runs: [], expected: undefined, state: {}, nowMs: 0, timeoutMs: 1000 }),
    null,
  );
});

test("evaluateSettlement: first actionable failure flushes immediately", () => {
  const outcome = evaluateSettlement({
    runs: [evidence({ conclusion: "failure", status: "completed" })],
    expected: [77],
    state: {},
    nowMs: Date.parse("2026-12-02T10:06:00Z"),
    timeoutMs: 3600_000,
  });
  assert.ok(outcome);
  assert.equal(outcome!.phase, "first_failure");
  assert.ok(outcome!.summary.includes("first failure"));
  assert.ok(outcome!.summary.includes("1 failed"));
});

test("evaluateSettlement: unknown expected set only completes when all observed runs succeeded", () => {
  const runs = [evidence({ conclusion: "success" }), evidence({ runId: 9002, workflowId: 78, name: "lint", conclusion: "success" })];
  const complete = evaluateSettlement({
    runs,
    expected: undefined,
    state: {},
    nowMs: Date.parse("2026-12-02T10:06:00Z"),
    timeoutMs: 3600_000,
  });
  assert.ok(complete);
  assert.equal(complete!.phase, "settled");
  assert.ok(complete!.summary.includes("observed set only"));

  const notComplete = evaluateSettlement({
    runs: [evidence({ conclusion: "success" }), evidence({ runId: 9002, workflowId: 78, name: "lint", conclusion: "failure" })],
    expected: undefined,
    state: {},
    nowMs: Date.parse("2026-12-02T10:06:00Z"),
    timeoutMs: 3600_000,
  });
  // A failure with an unknown expected set is not a completion claim; without
  // prior notification state it surfaces as first_failure instead.
  assert.ok(notComplete);
  assert.equal(notComplete!.phase, "first_failure");
});

test("evaluateSettlement: derived expected set requires every expected workflow", () => {
  const runs = [evidence({ conclusion: "success" })];
  const outcome = evaluateSettlement({
    runs,
    expected: [77, 78],
    state: {},
    nowMs: Date.parse("2026-12-02T10:06:00Z"),
    timeoutMs: 3600_000,
  });
  assert.equal(outcome, null);

  const timedOut = evaluateSettlement({
    runs,
    expected: [77, 78],
    state: { startedAt: "2026-12-02T09:00:00Z" },
    nowMs: Date.parse("2026-12-02T11:00:00Z"),
    timeoutMs: 3600_000,
  });
  assert.ok(timedOut);
  assert.equal(timedOut!.phase, "incomplete");
  assert.ok(timedOut!.summary.includes("missing workflows: 78"));
});

test("evaluateSettlement: pending intermediate states stay silent", () => {
  const outcome = evaluateSettlement({
    runs: [evidence({ status: "in_progress", conclusion: null })],
    expected: [77],
    state: { startedAt: "2026-12-02T10:00:00Z" },
    nowMs: Date.parse("2026-12-02T10:10:00Z"),
    timeoutMs: 3600_000,
  });
  assert.equal(outcome, null);
});

test("evaluateSettlement: identical fingerprints do not re-notify", () => {
  const runs = [evidence({ conclusion: "failure" })];
  const first = evaluateSettlement({
    runs,
    expected: [77],
    state: {},
    nowMs: Date.parse("2026-12-02T10:06:00Z"),
    timeoutMs: 3600_000,
  });
  assert.ok(first);
  const fingerprint = JSON.stringify([
    runs[0].headSha,
    runs.map((run) => [run.workflowId, run.runId, run.attempt, run.status, run.conclusion]),
  ]);
  const second = evaluateSettlement({
    runs,
    expected: [77],
    state: { firstFingerprint: fingerprint, finalFingerprint: fingerprint, notifiedFailures: ["9001:1"] },
    nowMs: Date.parse("2026-12-02T10:07:00Z"),
    timeoutMs: 3600_000,
  });
  assert.equal(second, null);
});

test("poll: first poll on an already-settled generation delivers it immediately", async () => {
  const api = createFakeApi([
    pullRoute(pullRequest()),
    runsRoute([workflowRun()]),
    repoRunsRoute([workflowRun()]),
  ]);
  const outcome = await pollChecksSettled(api, { repo: REPO, number: 55 }, null, {});
  assert.equal(outcome.events.length, 1);
  assert.equal(outcome.events[0].data.phase, "settled");
  assert.equal(outcome.events[0]._meta?.["io.holon.inbox"]?.wakeClass, "immediate");
  assert.equal(outcome.hasMore, false);
  assert.equal(outcome.nextPollMs, 30000);
  const state = decodeCursorJson(outcome.cursor);
  assert.equal(state.kind, "pr.checks");
  assert.equal(state.headSha, "abcdef1234567890");
  assert.ok(state.observedWorkflowsByEvent);
  assert.deepEqual((state.observedWorkflowsByEvent as Record<string, number[]>).pull_request, [77]);
});

test("poll: first poll on a mid-flight generation records a record-only baseline", async () => {
  const api = createFakeApi([
    pullRoute(pullRequest()),
    runsRoute([workflowRun({ status: "in_progress", conclusion: null, created_at: "2026-12-02T11:55:00Z", updated_at: "2026-12-02T11:58:00Z" })]),
    repoRunsRoute([workflowRun({ status: "in_progress", conclusion: null, created_at: "2026-12-02T11:55:00Z", updated_at: "2026-12-02T11:58:00Z" })]),
  ]);
  const outcome = await pollChecksSettled(api, { repo: REPO, number: 55 }, null, {});
  assert.equal(outcome.events.length, 1);
  const baseline = outcome.events[0];
  assert.equal(baseline.data.phase, "baseline");
  const meta = baseline._meta?.["io.holon.inbox"];
  assert.ok(meta);
  assert.equal(meta!.wakeClass, "record_only");
  assert.ok(String(baseline.data.summary).includes("1 pending"));
  // Completion after the baseline still notifies immediately.
  const settled = await pollChecksSettled(
    createFakeApi([
      pullRoute(pullRequest()),
      runsRoute([workflowRun({ conclusion: "success" })]),
      repoRunsRoute([workflowRun({ conclusion: "success" })]),
    ]),
    { repo: REPO, number: 55 },
    outcome.cursor,
    {},
  );
  assert.equal(settled.events.length, 1);
  assert.equal(settled.events[0].data.phase, "settled");
  assert.equal(settled.events[0]._meta?.["io.holon.inbox"]?.wakeClass, "immediate");
});

test("poll: all green with derived expected set emits one settled event", async () => {
  const api = createFakeApi([
    pullRoute(pullRequest()),
    runsRoute([workflowRun()]),
    repoRunsRoute([workflowRun()]),
  ]);
  const first = await pollChecksSettled(api, { repo: REPO, number: 55 }, null, {});
  // State now has expected learned via observedWorkflowsByEvent; next poll
  // with all runs still green completes.
  const second = await pollChecksSettled(
    createFakeApi([
      pullRoute(pullRequest()),
      runsRoute([workflowRun({ conclusion: "success" })]),
      repoRunsRoute([workflowRun({ conclusion: "success" })]),
    ]),
    { repo: REPO, number: 55 },
    first.cursor,
    {},
  );
  assert.equal(second.events.length, 0);
  const event = first.events[0];
  assert.equal(event.name, "github.pr.checks_settled");
  assert.equal(event.data.phase, "settled");
  assert.equal(event.data.complete, true);
  assert.deepEqual(event.data.expectedWorkflowIds, [77]);
  const meta = event._meta?.["io.holon.inbox"];
  assert.ok(meta);
  assert.equal(meta!.groupKey, "repo:example/playground:pr:55:ci");
  assert.equal(meta!.wakeClass, "immediate");
  // Idempotent re-poll: no duplicate settled event.
  const third = await pollChecksSettled(
    createFakeApi([
      pullRoute(pullRequest()),
      runsRoute([workflowRun({ conclusion: "success" })]),
      repoRunsRoute([workflowRun({ conclusion: "success" })]),
    ]),
    { repo: REPO, number: 55 },
    second.cursor ?? first.cursor,
    {},
  );
  assert.deepEqual(third.events, []);
});

// #338: two workflows only run on paths changed by other PRs.
const history = [77, 78, 79, 80].map((workflow_id) => workflowRun({ workflow_id, id: 9000 + workflow_id }));
const green = history.slice(0, 2);

function pollHistory(
  cursor: string | null,
  seconds: number,
  runs = green,
  args: Record<string, unknown> = {},
  pull = pullRequest(),
  repoRuns = history,
) {
  const api = createFakeApi([
    pullRoute(pull), runsRoute(runs), repoRunsRoute(repoRuns),
  ], () => new Date(Date.parse("2026-12-02T10:06:00Z") + seconds * 1000));
  return pollChecksSettled(api, { repo: REPO, number: 55, ...args }, cursor, {});
}

test("poll: a stable green subset of historical workflows settles once before merge", async () => {
  const baseline = await pollHistory(null, 0, [green[0], { ...green[1], status: "in_progress", conclusion: null }]);
  assert.equal(baseline.events[0].data.phase, "baseline");
  assert.deepEqual(baseline.events[0].data.expectedWorkflowIds, [77, 78, 79, 80]);
  const first = await pollHistory(baseline.cursor, 60);
  assert.deepEqual(first.events, []);
  const early = await pollHistory(first.cursor, 89);
  assert.deepEqual(early.events, []);
  const settled = await pollHistory(early.cursor, 90, [...green].reverse());
  assert.equal(settled.events.length, 1);
  const [event] = settled.events;
  assert.equal(event.data.phase, "settled");
  assert.equal(event.data.complete, true);
  assert.equal(event.data.expectedSetKnown, false);
  assert.equal(event.data.expectedWorkflowIds, null);
  assert.deepEqual(event.data.counts, { total: 2, passed: 2, failed: 0, pending: 0 });
  assert.match(String(event.data.reason), /all observed runs/);
  assert.match(String(event.data.summary), /observed set only/);
  assert.equal(event._meta?.["io.holon.inbox"]?.wakeClass, "immediate");
  const repeat = await pollHistory(settled.cursor, 4000);
  assert.deepEqual(repeat.events, []);
  const merged = await pollHistory(repeat.cursor, 4030, green, {}, pullRequest({ state: "closed", merged: true }));
  assert.deepEqual(merged.events.map((e) => e.data.phase), ["terminal"]);
  assert.equal(merged.events[0]._meta?.["io.holon.inbox"]?.lifecycle?.terminal, true);
});

test("poll: explicit missing IDs still block stable green runs and time out once", async () => {
  const args = { expectedWorkflowIds: [77, 78, 79, 80] };
  const first = await pollHistory(null, 0, green, args);
  const second = await pollHistory(first.cursor, 60, green, args);
  assert.deepEqual(second.events, []);
  const timeout = await pollHistory(second.cursor, 4000, green, args);
  assert.equal(timeout.events[0].data.phase, "incomplete");
  assert.match(String(timeout.events[0].data.summary), /missing workflows: 79, 80/);
  assert.deepEqual((await pollHistory(timeout.cursor, 4100, green, args)).events, []);
});

test("poll: late pending evidence blocks fallback even if temporarily absent; full coverage settles immediately", async () => {
  const first = await pollHistory(null, 0);
  assert.equal(first.events[0].data.phase, "baseline");
  const pending = [...green, { ...history[2], status: "queued", conclusion: null }];
  const late = await pollHistory(first.cursor, 30, pending);
  assert.deepEqual(late.events, []);
  const partial = await pollHistory(late.cursor, 60);
  assert.deepEqual(partial.events, []);
  const repeat = await pollHistory(partial.cursor, 90);
  assert.deepEqual(repeat.events, []);
  const full = await pollHistory(repeat.cursor, 120, history);
  assert.equal(full.events[0].data.phase, "settled");
  assert.equal(full.events[0].data.expectedSetKnown, true);
  assert.deepEqual(full.events[0].data.expectedWorkflowIds, [77, 78, 79, 80]);
});

const pushRun = workflowRun({ workflow_id: 81, id: 9081, event: "push" });
const queuedPush = { ...pushRun, status: "queued", conclusion: null };

for (const [label, repoRuns] of [
  ["partial", [...history, pushRun]],
  ["fully covered", [...green, pushRun]],
  ["unknown", []],
] as const) {
  test(`poll: missing trigger blocks ${label} inference until its queued run returns`, async () => {
    const first = await pollHistory(null, 0, [...green, queuedPush], {}, pullRequest(), [...repoRuns]);
    assert.equal(first.events[0].data.phase, "baseline");
    const partial = await pollHistory(first.cursor, 30, green, {}, pullRequest(), [...repoRuns]);
    assert.equal(partial.events.length, 0);
    const repeat = await pollHistory(partial.cursor, 60, green, {}, pullRequest(), [...repoRuns]);
    assert.equal(repeat.events.length, 0);
    const failed = [...green, { ...pushRun, conclusion: "failure" }];
    const returned = await pollHistory(repeat.cursor, 90, failed, {}, pullRequest(), [...repoRuns]);
    assert.equal(returned.events[0].data.phase, "first_failure");
  });
}

test("poll: a missing trigger times out as incomplete without claiming a known expected set", async () => {
  const first = await pollHistory(null, 0, [...green, queuedPush], {}, pullRequest(), []);
  const timeout = await pollHistory(first.cursor, 4000, green, {}, pullRequest(), []);
  const [event] = timeout.events;
  assert.equal(event.data.phase, "incomplete");
  assert.equal(event.data.complete, false);
  assert.equal(event.data.expectedSetKnown, false);
  assert.match(String(event.data.summary), /previously observed runs missing: workflow:81/);
});

test("poll: explicit IDs do not inherit an extra trigger from a previous listing", async () => {
  const args = { expectedWorkflowIds: [77, 78] };
  const first = await pollHistory(null, 0, [...green, queuedPush], args);
  const second = await pollHistory(first.cursor, 30, green, args);
  assert.equal(second.events[0].data.phase, "settled");
  assert.equal(second.events[0].data.expectedSetKnown, true);
});

test("poll: late failure after observed success notifies; each retry needs fresh stable evidence", async () => {
  const first = await pollHistory(null, 0);
  const settled = await pollHistory(first.cursor, 30);
  const failed = [...green, { ...history[2], conclusion: "failure" }];
  const failure = await pollHistory(settled.cursor, 60, failed);
  assert.equal(failure.events[0].data.phase, "first_failure");
  const repeat = await pollHistory(failure.cursor, 90, failed);
  assert.deepEqual(repeat.events, []);
  const retry = await pollHistory(repeat.cursor, 120, [...green, { ...history[2], run_attempt: 2 }]);
  assert.deepEqual(retry.events, []);
  const retried = [...green, { ...history[2], run_attempt: 3 }];
  const next = await pollHistory(retry.cursor, 150, retried);
  assert.deepEqual(next.events, []);
  const recovered = await pollHistory(next.cursor, 180, retried);
  assert.equal(recovered.events[0].data.phase, "settled");
  assert.equal(recovered.events[0].data.expectedSetKnown, false);
  assert.notEqual(recovered.events[0].eventId, settled.events[0].eventId);
});

test("poll: an incomplete inferred set with non-successful runs cannot fall back", async () => {
  for (const conclusion of ["skipped", "cancelled", "neutral", null]) {
    const runs = [green[0], { ...green[1], conclusion }];
    const first = await pollHistory(null, 0, runs);
    const second = await pollHistory(first.cursor, 60, runs);
    assert.deepEqual(second.events, []);
    const timeout = await pollHistory(second.cursor, 4000, runs);
    assert.equal(timeout.events[0].data.phase, "incomplete");
  }
});

test("poll: failure emits first_failure event with failed workflow details", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "pr.checks", scope: checksSettledCursorScope({ repo: REPO, number: 55 }), headSha: "abcdef1234567890", startedAt: "2026-12-02T10:00:00Z" }),
  ).toString("base64url");
  const api = createFakeApi([
    pullRoute(pullRequest()),
    runsRoute([workflowRun({ conclusion: "failure" })]),
    repoRunsRoute([workflowRun({ conclusion: "failure" })]),
  ]);
  const outcome = await pollChecksSettled(api, { repo: REPO, number: 55 }, cursor, {});
  assert.equal(outcome.events.length, 1);
  assert.equal(outcome.events[0].data.phase, "first_failure");
  assert.deepEqual(outcome.events[0].data.failedWorkflows, [
    { workflowId: 77, runId: 9001, name: "ci", status: "completed", conclusion: "failure", attempt: 1, event: "pull_request", htmlUrl: "https://github.test/example/playground/actions/runs/9001" },
  ]);
  const counts = outcome.events[0].data.counts as Record<string, number>;
  assert.equal(counts.failed, 1);
});

test("poll: merged PR emits a terminal event that retires the subscription", async () => {
  const mergedPull = pullRequest({ state: "closed", merged: true, merged_at: "2026-12-02T11:55:00Z", closed_at: "2026-12-02T11:55:00Z" });
  const api = createFakeApi([
    pullRoute(mergedPull),
    runsRoute([workflowRun({ conclusion: "success" })]),
    repoRunsRoute([workflowRun({ conclusion: "success" })]),
  ]);
  const first = await pollChecksSettled(api, { repo: REPO, number: 55 }, null, {});
  const second = await pollChecksSettled(
    createFakeApi([
      pullRoute(mergedPull),
      runsRoute([workflowRun({ conclusion: "success" })]),
      repoRunsRoute([workflowRun({ conclusion: "success" })]),
    ]),
    { repo: REPO, number: 55 },
    first.cursor,
    {},
  );
  const terminal = first.events.find((event) => event.data.phase === "terminal");
  assert.ok(terminal);
  assert.equal(terminal!.data.merged, true);
  const meta = terminal!._meta?.["io.holon.inbox"];
  assert.ok(meta);
  assert.equal(meta!.lifecycle!.terminal, true);
  assert.equal(meta!.lifecycle!.result, "merged");
  // Subsequent polls on the dead PR stay quiet.
  const third = await pollChecksSettled(
    createFakeApi([
      pullRoute(mergedPull),
      runsRoute([workflowRun({ conclusion: "success" })]),
      repoRunsRoute([workflowRun({ conclusion: "success" })]),
    ]),
    { repo: REPO, number: 55 },
    second.cursor ?? first.cursor,
    {},
  );
  assert.deepEqual(third.events, []);
});

test("terminal wake is opt-in without changing lifecycle or CI notifications", async () => {
  for (const merged of [true, false]) {
    const closedAt = "2026-12-02T11:55:00Z";
    const pull = pullRequest({ state: "closed", merged, closed_at: closedAt, ...(merged ? { merged_at: closedAt } : {}) });
    const args = { repo: REPO, number: 55, expectedWorkflowIds: [17] };
    const runs = [workflowRun({ workflow_id: 17, conclusion: merged ? "success" : "failure" })];
    const api = () => createFakeApi([
      pullRoute(pull),
      runsRoute(runs),
      { match: (url: string) => new URL(url).pathname.endsWith("/events"), respond: () => jsonResponse([]) },
    ]);
    const ciOnly = await pollChecksSettled(api(), args, null, {});
    const combinedArgs = { ...args, terminalWakeClass: "record_only" };
    const combined = await pollChecksSettled(api(), combinedArgs, null, {});
    const activity = await pollPrActivity(api(), { repo: REPO, number: 55 }, null, {});
    const terminal = ciOnly.events.find(({ data }) => data.phase === "terminal");
    const ciMeta = terminal?._meta?.["io.holon.inbox"];
    assert.ok(ciMeta);
    assert.equal(ciMeta.wakeClass, "immediate");
    const activityMeta = activity.events[0]._meta?.["io.holon.inbox"];
    assert.equal(activityMeta?.wakeClass, "immediate");
    for (const meta of [ciMeta, activityMeta]) {
      assert.equal(meta?.lifecycle?.terminal, true);
      assert.equal(meta?.lifecycle?.result, merged ? "merged" : "closed");
    }
    assert.ok(ciOnly.events.some(({ data, _meta }) => data.phase === (merged ? "settled" : "first_failure")
      && _meta?.["io.holon.inbox"]?.wakeClass === "immediate"));
    assert.deepEqual(combined.events, ciOnly.events.map((event) => event === terminal
      ? { ...event, _meta: { ...event._meta, "io.holon.inbox": { ...ciMeta, wakeClass: "record_only" } } }
      : event));
    // #376: terminalWakeClass is part of the cursor scope, so the encoded
    // cursors differ only in the scope digest.
    const { scope: _combinedScope, ...combinedState } = decodeCursorJson(combined.cursor);
    const { scope: _ciOnlyScope, ...ciOnlyState } = decodeCursorJson(ciOnly.cursor);
    assert.deepEqual(combinedState, ciOnlyState);
    assert.deepEqual((await pollChecksSettled(api(), combinedArgs, combined.cursor, {})).events, []);
  }
});

test("poll: a new head sha resets the generation so the new push can notify again", async () => {
  const first = await pollChecksSettled(
    createFakeApi([
      pullRoute(pullRequest()),
      runsRoute([workflowRun({ conclusion: "success" })]),
      repoRunsRoute([workflowRun({ conclusion: "success" })]),
    ]),
    { repo: REPO, number: 55 },
    null,
    {},
  );
  const settled = await pollChecksSettled(
    createFakeApi([
      pullRoute(pullRequest()),
      runsRoute([workflowRun({ conclusion: "success" })]),
      repoRunsRoute([workflowRun({ conclusion: "success" })]),
    ]),
    { repo: REPO, number: 55 },
    first.cursor,
    {},
  );
  assert.equal(settled.events.length, 0);
  const newPull = pullRequest({ head: { ref: "feature-2", sha: "1234567890abcdef", repo: { full_name: "example/playground" } } });
  const rebased = await pollChecksSettled(
    createFakeApi([
      pullRoute(newPull),
      runsRoute([workflowRun({ head_sha: "1234567890abcdef", conclusion: "success" })]),
      repoRunsRoute([workflowRun({ head_sha: "1234567890abcdef", conclusion: "success" })]),
    ]),
    { repo: REPO, number: 55 },
    settled.cursor,
    {},
  );
  assert.equal(rebased.events.length, 1);
  assert.equal(rebased.events[0].data.phase, "settled");
  assert.equal(rebased.events[0].data.headSha, "1234567890abcdef");
});

test("poll: retries of one workflow collapse to the newest attempt", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "pr.checks", scope: checksSettledCursorScope({ repo: REPO, number: 55 }), headSha: "abcdef1234567890", startedAt: "2026-12-02T10:00:00Z" }),
  ).toString("base64url");
  const api = createFakeApi([
    pullRoute(pullRequest()),
    runsRoute([
      workflowRun({ run_attempt: 1, conclusion: "failure", created_at: "2026-12-02T10:00:00Z" }),
      workflowRun({ run_attempt: 2, conclusion: "success", created_at: "2026-12-02T10:30:00Z" }),
    ]),
    repoRunsRoute([]),
  ]);
  const outcome = await pollChecksSettled(api, { repo: REPO, number: 55 }, cursor, {});
  assert.equal(outcome.events.length, 1);
  assert.equal(outcome.events[0].data.phase, "settled");
  assert.deepEqual(outcome.events[0].data.counts, { total: 1, passed: 1, failed: 0, pending: 0 });
});

test("poll: explicit expectedWorkflowIds skip the learning fetch", async () => {
  let repoRunsFetched = false;
  const api = createFakeApi([
    pullRoute(pullRequest()),
    runsRoute([workflowRun({ conclusion: "failure" })]),
    {
      match: (url) => {
        if (url.includes("/actions/runs") && !url.includes("head_sha=")) {
          repoRunsFetched = true;
        }
        return false;
      },
      respond: () => jsonResponse({ workflow_runs: [] }),
    },
  ]);
  const first = await pollChecksSettled(api, { repo: REPO, number: 55, expectedWorkflowIds: [77] }, null, {});
  assert.equal(repoRunsFetched, false);
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].data.phase, "first_failure");
  assert.deepEqual(first.events[0].data.expectedWorkflowIds, [77]);
  const second = await pollChecksSettled(
    createFakeApi([pullRoute(pullRequest()), runsRoute([workflowRun({ conclusion: "failure" })])]),
    { repo: REPO, number: 55, expectedWorkflowIds: [77] },
    first.cursor,
    {},
  );
  assert.deepEqual(second.events, []);
});

test("poll: duplicate workflow ids in expectedWorkflowIds are rejected", async () => {
  const api = createFakeApi([]);
  await assert.rejects(
    () => pollChecksSettled(api, { repo: REPO, number: 55, expectedWorkflowIds: [77, 77] }, null, {}),
    /duplicates/,
  );
});

test("#376: a malformed cursor fails with invalid params, not an internal error", async () => {
  const malformed = Buffer.from(JSON.stringify({
    v: 1, kind: "pr.checks", scope: checksSettledCursorScope({ repo: REPO, number: 55 }),
    selected: { "ci:1": { runId: "not-a-number", attempt: 1, createdAt: "x", updatedAt: "y" } },
  })).toString("base64url");
  const api = createFakeApi([]);
  await assert.rejects(
    () => pollChecksSettled(api, { repo: REPO, number: 55 }, malformed, {}),
    (error: Error & { code?: number; data?: Record<string, unknown> }) =>
      error.code === -32602 || /invalid_state|malformed/.test(error.message),
  );
});

test("#376: a cursor scoped to different arguments fails closed with wrong_scope", async () => {
  const api = createFakeApi([pullRoute(pullRequest()), runsRoute([]), repoRunsRoute([])]);
  const first = await pollChecksSettled(api, { repo: REPO, number: 55 }, null, {});
  await assert.rejects(
    () => pollChecksSettled(api, { repo: REPO, number: 55, expectedWorkflowIds: [77] }, first.cursor, {}),
    (error: Error & { data?: Record<string, unknown> }) =>
      /wrong_scope/.test(error.message) || error.data?.reason === "wrong_scope",
  );
});

test("poll: a truncated response drops the terminal event without persisting its marker", async () => {
  const mergedPull = pullRequest({ state: "closed", merged: true, merged_at: "2026-12-02T11:55:00Z", closed_at: "2026-12-02T11:55:00Z" });
  const api = createFakeApi([
    pullRoute(mergedPull),
    runsRoute([workflowRun()]),
    repoRunsRoute([workflowRun()]),
  ]);
  const first = await pollChecksSettled(api, { repo: REPO, number: 55 }, null, { maxEvents: 1 });
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].data.phase, "settled");
  assert.equal(first.hasMore, true);
  // The dropped terminal event must re-derive on the next poll instead of
  // being permanently suppressed by a persisted marker.
  assert.equal(decodeCursorJson(first.cursor).terminalFingerprint, undefined);

  const second = await pollChecksSettled(
    createFakeApi([
      pullRoute(mergedPull),
      runsRoute([workflowRun()]),
      repoRunsRoute([workflowRun()]),
    ]),
    { repo: REPO, number: 55 },
    first.cursor,
    {},
  );
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0].data.phase, "terminal");
  assert.equal(second.events[0].data.merged, true);
  assert.equal(second.events[0]._meta?.["io.holon.inbox"]?.lifecycle?.terminal, true);
  assert.equal(second.hasMore, false);
});

test("poll: an older run with more attempts never masks a newer run", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "pr.checks", scope: checksSettledCursorScope({ repo: REPO, number: 55 }), headSha: "abcdef1234567890", startedAt: "2026-12-02T10:00:00Z" }),
  ).toString("base64url");
  const api = createFakeApi([
    pullRoute(pullRequest()),
    runsRoute([
      // Newer run of workflow 77, first attempt, failed.
      workflowRun({ id: 9002, run_attempt: 1, conclusion: "failure", created_at: "2026-12-02T10:30:00Z", updated_at: "2026-12-02T10:35:00Z" }),
      // Older run of the same workflow with a higher attempt and success.
      workflowRun({ id: 9001, run_attempt: 3, conclusion: "success", created_at: "2026-12-02T10:00:00Z" }),
    ]),
    repoRunsRoute([]),
  ]);
  const outcome = await pollChecksSettled(api, { repo: REPO, number: 55 }, cursor, {});
  assert.equal(outcome.events.length, 1);
  assert.equal(outcome.events[0].data.phase, "first_failure");
  assert.deepEqual(outcome.events[0].data.counts, { total: 1, passed: 0, failed: 1, pending: 0 });
});

test("poll: a same-sha retry starts a new generation and notifies again", async () => {
  const pendingLint = { id: 9002, workflow_id: 78, name: "lint", status: "in_progress", conclusion: null };
  const first = await pollChecksSettled(
    createFakeApi([
      pullRoute(pullRequest()),
      runsRoute([workflowRun({ conclusion: "failure" }), workflowRun(pendingLint)]),
      repoRunsRoute([]),
    ]),
    { repo: REPO, number: 55, expectedWorkflowIds: [77, 78] },
    null,
    {},
  );
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].data.phase, "first_failure");
  assert.equal(decodeCursorJson(first.cursor).startedAt, "2026-12-02T10:00:00Z");

  // Workflow 77 re-ran on the same sha (attempt 2) and failed again: the
  // retry must notify again and restart the settle timer.
  const second = await pollChecksSettled(
    createFakeApi([
      pullRoute(pullRequest()),
      runsRoute([
        workflowRun({ run_attempt: 2, conclusion: "failure", updated_at: "2026-12-02T11:58:00Z" }),
        workflowRun(pendingLint),
      ]),
      repoRunsRoute([]),
    ]),
    { repo: REPO, number: 55, expectedWorkflowIds: [77, 78] },
    first.cursor,
    {},
  );
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0].data.phase, "first_failure");
  assert.equal(decodeCursorJson(second.cursor).startedAt, "2026-12-02T11:58:00Z");
});

test("poll: settled with remaining failures describes terminal completion, not success", async () => {
  const first = await pollChecksSettled(
    createFakeApi([
      pullRoute(pullRequest()),
      runsRoute([
        workflowRun({ conclusion: "failure" }),
        workflowRun({ id: 9002, workflow_id: 78, name: "lint", status: "in_progress", conclusion: null }),
      ]),
      repoRunsRoute([]),
    ]),
    { repo: REPO, number: 55, expectedWorkflowIds: [77, 78] },
    null,
    {},
  );
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].data.phase, "first_failure");

  // Workflow 78 finishes; 77 stays failed. The set is complete but not
  // green, and the settled summary must not claim success.
  const second = await pollChecksSettled(
    createFakeApi([
      pullRoute(pullRequest()),
      runsRoute([
        workflowRun({ conclusion: "failure" }),
        workflowRun({ id: 9002, workflow_id: 78, name: "lint", conclusion: "success" }),
      ]),
      repoRunsRoute([]),
    ]),
    { repo: REPO, number: 55, expectedWorkflowIds: [77, 78] },
    first.cursor,
    {},
  );
  assert.equal(second.events.length, 1);
  const settled = second.events[0];
  assert.equal(settled.data.phase, "settled");
  assert.equal(settled.data.complete, true);
  assert.ok(!String(settled.data.summary).includes("all expected workflows succeeded"));
  assert.ok(String(settled.data.summary).includes("all expected workflows terminal"));
  assert.ok(String(settled.data.reason).includes("not all successful"));
  const counts = settled.data.counts as Record<string, number>;
  assert.equal(counts.failed, 1);
});
