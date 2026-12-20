/**
 * Cross-repo cursor determinism, canonical serialization, equivalence,
 * legacy cursor compatibility, and rollback readability tests
 * (holon-run/holon#5632, Option A).
 */

import { encodeCursor } from "../src/contract";
import { pollCiRuns } from "../src/ci_runs";
import { checksSettledCursorScope, pollChecksSettled } from "../src/ci_settled";
import { pollPrActivity, prActivityCursorScope } from "../src/pr_activity";
import { pollRepoEvents, repoEventsCursorScope } from "../src/repo_events";
import { assert, createFakeApi, decodeCursorJson, encodeCursorJson, jsonResponse, pullRequest, repoEvent, test, workflowRun } from "./helpers";

const REPO = "demo/shared";

test("#5632: encodeCursor produces byte-identical tokens regardless of key insertion order or undefined fields", () => {
  const nullProto = Object.create(null) as Record<string, unknown>;
  nullProto.b = 2;
  nullProto.a = 1;
  nullProto.ignored = undefined;

  const left = encodeCursor({
    z: { second: 2, first: 1, empty: undefined },
    a: [1, { d: 4, c: 3 }],
    m: nullProto,
    undef: undefined,
  });
  const right = encodeCursor({
    m: { a: 1, b: 2 },
    a: [1, { c: 3, d: 4 }],
    z: { first: 1, second: 2 },
  });
  assert.equal(left, right);
});

test("#5632 repo.events: staggered independent subscriptions produce byte-identical cursors on non-empty and empty feeds", async () => {
  const feed = [
    repoEvent("1002", { created_at: "2026-12-20T04:20:00Z" }),
    repoEvent("1001", { created_at: "2026-12-20T04:19:00Z" }),
    repoEvent("1000", { created_at: "2026-12-20T04:18:00Z" }),
  ];
  const makeApi = (iso: string, events = feed) => createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(events) },
    { match: (url) => url.includes(`/repos/${REPO}/pulls`), respond: () => jsonResponse([]) },
  ], () => new Date(iso));

  const a1 = await pollRepoEvents(makeApi("2026-12-20T04:22:52.746Z"), { repo: REPO, pollIntervalSecs: 5 }, null, {});
  const a2 = await pollRepoEvents(makeApi("2026-12-20T04:22:54.280Z"), { repo: REPO, pollIntervalSecs: 5 }, null, {});
  assert.equal(a1.cursor, a2.cursor);
  const state = decodeCursorJson(a1.cursor);
  assert.equal(state.v, 2);
  assert.equal(state.kind, "repo.events");
  assert.equal(state.pullsBaseline, "2026-12-20T04:20:00Z");
  assert.equal(state.pullsWatermark, "2026-12-20T04:20:00Z");
  assert.equal(state.issuesBaseline, "2026-12-20T04:20:00Z");

  // Empty feed also never injects api.now(), and follow-up /pulls seed stays identical.
  const empty1 = await pollRepoEvents(makeApi("2026-12-20T04:22:52.746Z", []), { repo: REPO }, null, {});
  const empty2 = await pollRepoEvents(makeApi("2026-12-20T04:22:54.280Z", []), { repo: REPO }, null, {});
  assert.equal(empty1.cursor, empty2.cursor);
  const seeded1 = await pollRepoEvents(makeApi("2026-12-20T04:22:58.111Z", []), { repo: REPO }, empty1.cursor, {});
  const seeded2 = await pollRepoEvents(makeApi("2026-12-20T04:22:59.999Z", []), { repo: REPO }, empty2.cursor, {});
  assert.equal(seeded1.cursor, seeded2.cursor);
  assert.equal(decodeCursorJson(seeded1.cursor).pullsWatermark, "1970-01-01T00:00:00Z");
});

test("#5632 repo.events: divergent progress stays distinct and re-converges to byte-identical cursors after catch-up", async () => {
  const initialFeed = [
    repoEvent("1002", { created_at: "2026-12-20T04:20:00Z" }),
    repoEvent("1001", { created_at: "2026-12-20T04:19:00Z" }),
  ];
  const updatedFeed = [
    repoEvent("1004", {
      created_at: "2026-12-20T04:23:02Z",
      payload: { action: "opened", issue: { number: 104, title: "new 104", created_at: "2026-12-20T04:23:01Z" } },
    }),
    repoEvent("1003", {
      created_at: "2026-12-20T04:23:01Z",
      payload: { action: "opened", issue: { number: 103, title: "new 103", created_at: "2026-12-20T04:23:00Z" } },
    }),
    ...initialFeed,
  ];
  const makeApi = (iso: string, events: Array<Record<string, unknown>>) => createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(events) },
    { match: (url) => url.includes(`/repos/${REPO}/pulls`), respond: () => jsonResponse([]) },
  ], () => new Date(iso));

  const a1Base = await pollRepoEvents(makeApi("2026-12-20T04:22:52.746Z", initialFeed), { repo: REPO }, null, {});
  const a2Base = await pollRepoEvents(makeApi("2026-12-20T04:22:54.280Z", initialFeed), { repo: REPO }, null, {});
  assert.equal(a1Base.cursor, a2Base.cursor);

  // a1 advances only 1 event (maxEvents=1); a2 advances both events.
  const a1Partial = await pollRepoEvents(makeApi("2026-12-20T04:23:10.000Z", updatedFeed), { repo: REPO }, a1Base.cursor, { maxEvents: 1 });
  const a2Caught = await pollRepoEvents(makeApi("2026-12-20T04:23:11.500Z", updatedFeed), { repo: REPO }, a2Base.cursor, {});
  assert.notEqual(a1Partial.cursor, a2Caught.cursor);

  // Once a1 drains the remaining event (and pulls compensation budget), both
  // cursors become byte-identical again.
  const a1Caught = await pollRepoEvents(makeApi("2026-12-20T04:23:12.900Z", updatedFeed), { repo: REPO }, a1Partial.cursor, { maxEvents: 10 });
  assert.equal(a1Caught.hasMore, false);
  assert.equal(a1Caught.cursor, a2Caught.cursor);
});

test("#5632 repo.events: legacy wall-clock cursors stay readable, preserve unproved baseline isolation, and log observable diagnostics", async () => {
  const args = { repo: REPO, eventTypes: ["IssuesEvent", "IssueCommentEvent", "PullRequestEvent", "PullRequestReviewEvent", "PullRequestReviewCommentEvent"] };
  const feed = [repoEvent("1002", { created_at: "2026-12-20T04:20:00Z" })];
  const makeApi = (iso: string) => createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(feed) },
    { match: (url) => url.includes(`/repos/${REPO}/pulls`), respond: () => jsonResponse([]) },
  ], () => new Date(iso));

  // New canonical cursor at 04:20:00Z.
  const fresh = await pollRepoEvents(makeApi("2026-12-20T04:22:54.280Z"), { repo: REPO }, null, {});

  // Candidate 15b6af2 cursor carrying wall-clock millisecond baselines: cannot be
  // proved equivalent to 04:20:00Z, so baselines are preserved verbatim and stay
  // distinct from `fresh.cursor` under host exact-match.
  const legacyCandidate = encodeCursorJson({
    v: 2,
    kind: "repo.events",
    scope: repoEventsCursorScope(args),
    repo: REPO,
    seenEventIds: ["1002"],
    pullsBaseline: "2026-12-20T04:22:52.746Z",
    pullsWatermark: "2026-12-20T04:22:52.746Z",
    issuesBaseline: "2026-12-20T04:22:52.746Z",
    seenPrOpened: [],
    seenIssueOpened: [],
  });
  const logs: string[] = [];
  const legacyNext = await pollRepoEvents(
    makeApi("2026-12-20T04:23:00.000Z"),
    { repo: REPO },
    legacyCandidate,
    { log: (msg) => logs.push(msg) },
  );
  assert.notEqual(legacyNext.cursor, fresh.cursor);
  assert.equal(decodeCursorJson(legacyNext.cursor).pullsBaseline, "2026-12-20T04:22:52.746Z");
  assert.equal(decodeCursorJson(legacyNext.cursor).issuesBaseline, "2026-12-20T04:22:52.746Z");
  assert.ok(logs.some((line) => line.includes("legacy_wall_clock_baseline_preserved")));

  // Published 0.1.0 cursor (no scope field) for same repo: readable + observable log.
  const legacy010 = encodeCursorJson({
    v: 2,
    kind: "repo.events",
    repo: REPO,
    seenEventIds: ["1002"],
    pullsBaseline: "2026-12-20T04:22:52.746Z",
    pullsWatermark: "2026-12-20T04:22:52.746Z",
    issuesBaseline: "2026-12-20T04:22:52.746Z",
  });
  const logs010: string[] = [];
  const legacy010Next = await pollRepoEvents(
    makeApi("2026-12-20T04:23:00.000Z"),
    { repo: REPO },
    legacy010,
    { log: (msg) => logs010.push(msg) },
  );
  assert.notEqual(legacy010Next.cursor, fresh.cursor);
  assert.ok(logs010.some((line) => line.includes("legacy_missing_scope")));
});

test("#5632 pr.activity: staggered baselines and follow-up reconciliations produce byte-identical cursors and converge across bucket edges", async () => {
  const pull = pullRequest({ updated_at: "2026-12-20T04:20:00Z" });
  const feed = [repoEvent("1002", { created_at: "2026-12-20T04:20:00Z" })];
  const makeApi = (iso: string) => createFakeApi([
    { match: (url) => url.endsWith("/pulls/55"), respond: () => jsonResponse(pull) },
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(feed) },
    { match: (url) => /\/(?:issues|pulls)\/55\/(?:comments|reviews)\?/.test(url), respond: () => jsonResponse([]) },
  ], () => new Date(iso));

  const a1Base = await pollPrActivity(makeApi("2026-12-20T04:22:52.746Z"), { repo: REPO, number: 55 }, null, {});
  const a2Base = await pollPrActivity(makeApi("2026-12-20T04:22:54.280Z"), { repo: REPO, number: 55 }, null, {});
  assert.equal(a1Base.cursor, a2Base.cursor);
  const baseState = decodeCursorJson(a1Base.cursor);
  assert.equal(baseState.v, 3);
  assert.equal((baseState.reconcile as Record<string, unknown>).since, "2026-12-20T04:20:00.000Z");

  // Follow-up polls within the same 2-minute bucket yield identical nextScanAt.
  const a1Follow = await pollPrActivity(makeApi("2026-12-20T04:23:01.100Z"), { repo: REPO, number: 55 }, a1Base.cursor, {});
  const a2Follow = await pollPrActivity(makeApi("2026-12-20T04:23:02.600Z"), { repo: REPO, number: 55 }, a2Base.cursor, {});
  assert.equal(a1Follow.cursor, a2Follow.cursor);

  // Polls straddling a 2-minute boundary (04:23:59.500Z vs 04:24:00.500Z) differ
  // briefly, then converge on the first poll at or after 04:24:00Z.
  const edgeA = await pollPrActivity(makeApi("2026-12-20T04:23:59.500Z"), { repo: REPO, number: 55 }, a1Base.cursor, {});
  const edgeB = await pollPrActivity(makeApi("2026-12-20T04:24:00.500Z"), { repo: REPO, number: 55 }, a2Base.cursor, {});
  assert.notEqual(edgeA.cursor, edgeB.cursor);
  const edgeAConverged = await pollPrActivity(makeApi("2026-12-20T04:24:05.000Z"), { repo: REPO, number: 55 }, edgeA.cursor, {});
  assert.equal(edgeAConverged.cursor, edgeB.cursor);

  // Legacy 0.1.0 cursor (no scope) resets cleanly with observable diagnostic.
  const logs: string[] = [];
  const legacy010 = encodeCursorJson({
    v: 3, kind: "pr.activity", seenEventIds: ["1002"], feedHead: ["1002"], pending: {},
    reconcile: { since: "2026-12-20T04:22:52.000Z", keys: [], pages: {} },
  });
  const reset = await pollPrActivity(
    makeApi("2026-12-20T04:24:10.000Z"),
    { repo: REPO, number: 55 },
    legacy010,
    { log: (msg) => logs.push(msg) },
  );
  assert.equal(reset.cursor, a1Base.cursor);
  assert.ok(logs.some((line) => line.includes("legacy_missing_scope")));

  // Legacy 15b6af2 cursor with wall-clock reconcile.since keeps its watermark.
  const legacyScoped = encodeCursorJson({
    v: 3, kind: "pr.activity", scope: prActivityCursorScope({ repo: REPO, number: 55 }),
    seenEventIds: ["1002"], feedHead: ["1002"], pending: {}, baselineDone: true,
    terminalFingerprint: "open:false:",
    reconcile: { since: "2026-12-20T04:22:52.000Z", keys: [], pages: {} },
  });
  const preserved = await pollPrActivity(makeApi("2026-12-20T04:24:10.000Z"), { repo: REPO, number: 55 }, legacyScoped, {});
  assert.notEqual(preserved.cursor, edgeB.cursor);
  assert.equal((decodeCursorJson(preserved.cursor).reconcile as Record<string, unknown>).since, "2026-12-20T04:22:52.000Z");
});

test("#5632 pr.checks_settled: staggered empty-run baselines and post-grace settled cursors are byte-identical", async () => {
  const pull = pullRequest({ updated_at: "2026-12-20T04:20:00Z" });
  const makeApi = (iso: string, runs: Array<Record<string, unknown>>, repoRuns: Array<Record<string, unknown>> = runs) => createFakeApi([
    { match: (url) => url.endsWith("/pulls/55"), respond: () => jsonResponse(pull) },
    { match: (url) => url.includes("/actions/runs") && url.includes("head_sha="), respond: () => jsonResponse({ total_count: runs.length, workflow_runs: runs }) },
    { match: (url) => url.includes("/actions/runs"), respond: () => jsonResponse({ total_count: repoRuns.length, workflow_runs: repoRuns }) },
  ], () => new Date(iso));

  // No runs yet: startedAt is omitted rather than stamped with api.now().
  const empty1 = await pollChecksSettled(makeApi("2026-12-20T04:22:52.746Z", []), { repo: REPO, number: 55 }, null, {});
  const empty2 = await pollChecksSettled(makeApi("2026-12-20T04:22:54.280Z", []), { repo: REPO, number: 55 }, null, {});
  assert.equal(empty1.cursor, empty2.cursor);
  assert.equal(decodeCursorJson(empty1.cursor).startedAt, undefined);

  // Historical conditional workflow grace window: distinct during grace, then
  // clears observedSuccess and converges to byte-identical cursors once settled.
  const history = [77, 78, 79].map((workflow_id) => workflowRun({ workflow_id, id: 9000 + workflow_id }));
  const green = history.slice(0, 2);
  const g1Start = await pollChecksSettled(makeApi("2026-12-20T04:23:00.000Z", green, history), { repo: REPO, number: 55 }, null, {});
  const g2Start = await pollChecksSettled(makeApi("2026-12-20T04:23:02.000Z", [...green].reverse(), [...history].reverse()), { repo: REPO, number: 55 }, null, {});
  assert.notEqual(g1Start.cursor, g2Start.cursor);

  const g1Settled = await pollChecksSettled(makeApi("2026-12-20T04:23:31.000Z", green, history), { repo: REPO, number: 55 }, g1Start.cursor, {});
  const g2Settled = await pollChecksSettled(makeApi("2026-12-20T04:23:33.000Z", green, history), { repo: REPO, number: 55 }, g2Start.cursor, {});
  assert.equal(g1Settled.events[0]?.data.phase, "settled");
  assert.equal(g2Settled.events[0]?.data.phase, "settled");
  assert.equal(g1Settled.cursor, g2Settled.cursor);
  assert.equal(decodeCursorJson(g1Settled.cursor).observedSuccess, undefined);

  // Legacy 0.1.0 cursor (no scope) resets with observable diagnostic.
  const logs: string[] = [];
  const legacy010 = encodeCursorJson({ v: 1, kind: "pr.checks", headSha: "abcdef1234567890" });
  await pollChecksSettled(
    makeApi("2026-12-20T04:24:00.000Z", []),
    { repo: REPO, number: 55 },
    legacy010,
    { log: (msg) => logs.push(msg) },
  );
  assert.ok(logs.some((line) => line.includes("legacy_missing_scope")));
  assert.equal(decodeCursorJson(empty1.cursor).scope, checksSettledCursorScope({ repo: REPO, number: 55 }));
});

test("#5632 repo.ci_runs: staggered subscriptions and out-of-order observations converge to byte-identical cursors", async () => {
  const run1 = workflowRun({
    id: 5001, created_at: "2026-12-20T04:10:00Z", updated_at: "2026-12-20T04:11:00Z",
    pull_requests: [{ number: 20, html_url: "https://github.test/demo/shared/pull/20" }, { number: 10, html_url: "https://github.test/demo/shared/pull/10" }],
  });
  const run2 = workflowRun({
    id: 5002, created_at: "2026-12-20T04:12:00Z", updated_at: "2026-12-20T04:13:00Z",
    pull_requests: [{ number: 10, html_url: "https://github.test/demo/shared/pull/10" }, { number: 20, html_url: "https://github.test/demo/shared/pull/20" }],
  });
  const makeApi = (iso: string, runs: Array<Record<string, unknown>>) => createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/actions/runs`), respond: () => jsonResponse({ total_count: runs.length, workflow_runs: runs }) },
  ], () => new Date(iso));

  // Staggered creation with runs in opposite API order produces identical cursor.
  const a1 = await pollCiRuns(makeApi("2026-12-20T04:22:52.746Z", [run1, run2]), { repo: REPO }, null, {});
  const a2 = await pollCiRuns(makeApi("2026-12-20T04:22:54.280Z", [run2, run1]), { repo: REPO }, null, {});
  assert.equal(a1.cursor, a2.cursor);

  // Catch-up from an earlier single-run baseline converges byte-for-byte with a2.
  const lagging = await pollCiRuns(makeApi("2026-12-20T04:11:30.000Z", [run1]), { repo: REPO }, null, {});
  assert.notEqual(lagging.cursor, a2.cursor);
  const caughtUp = await pollCiRuns(makeApi("2026-12-20T04:22:55.000Z", [run2, run1]), { repo: REPO }, lagging.cursor, {});
  assert.equal(caughtUp.events.length, 1);
  assert.equal(caughtUp.cursor, a2.cursor);

  // Legacy 0.1.0 cursor with unsorted seen entries converges identically.
  const state = decodeCursorJson(a2.cursor);
  const unsortedLegacy = encodeCursorJson({
    pending: [],
    seen: [...(state.seen as Array<[string, number]>)].reverse(),
    scope: state.scope,
    kind: state.kind,
    v: 1,
  });
  assert.notEqual(unsortedLegacy, a2.cursor);
  const upgraded = await pollCiRuns(makeApi("2026-12-20T04:22:56.000Z", [run1, run2]), { repo: REPO }, unsortedLegacy, {});
  assert.equal(upgraded.cursor, a2.cursor);
});
