import { createFakeApi, decodeCursorJson, jsonResponse, pullRequest, repoEvent, test, assert } from "./helpers";
import { pollPrActivity, prActivityCursorScope } from "../src/pr_activity";

const REPO = "example/playground";

function eventsRoute(events: Array<Record<string, unknown>>) {
  return { match: (url: string) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(events) };
}

function pullRoute(pull: Record<string, unknown>) {
  return { match: (url: string) => url.endsWith(`/pulls/55`), respond: () => jsonResponse(pull) };
}

const EMPTY_RECONCILIATION = {
  match: (url: string) => /\/(?:issues|pulls)\/55\/(?:comments|reviews)\?/.test(url),
  respond: () => jsonResponse([]),
};

test("first poll emits a baseline snapshot and captures the feed head", async () => {
  const api = createFakeApi([pullRoute(pullRequest()), eventsRoute([repoEvent("100")])]);
  const outcome = await pollPrActivity(api, { repo: REPO, number: 55 }, null, {});
  assert.equal(outcome.events.length, 1);
  const baseline = outcome.events[0];
  assert.equal(baseline.data.action, "observed");
  assert.equal(baseline.data.number, 55);
  assert.equal(baseline.data.state, "open");
  assert.equal(baseline.data.headSha, "abcdef1234567890");
  assert.equal(baseline.data.synthetic, true);
  assert.equal(baseline.data.reason, "baseline_snapshot");
  const meta = baseline._meta?.["io.holon.inbox"];
  assert.ok(meta);
  assert.equal(meta!.subject, "repo:example/playground:pr:55");
  assert.equal(meta!.wakeClass, "immediate");
  assert.equal(meta!.lifecycle, undefined);
  const state = decodeCursorJson(outcome.cursor);
  assert.equal(state.kind, "pr.activity");
  assert.equal(state.v, 3);
  assert.deepEqual(state.seenEventIds, ["100"]);
  assert.equal(state.baselineDone, true);
});

test("first poll on an already-closed PR emits a terminal baseline", async () => {
  const api = createFakeApi([
    pullRoute(pullRequest({ state: "closed", merged: true, merged_at: "2026-12-02T10:00:00Z", closed_at: "2026-12-02T10:00:00Z" })),
    eventsRoute([]),
  ]);
  const outcome = await pollPrActivity(api, { repo: REPO, number: 55 }, null, {});
  const meta = outcome.events[0]._meta?.["io.holon.inbox"];
  assert.ok(meta);
  assert.equal(meta!.lifecycle!.terminal, true);
  assert.equal(meta!.lifecycle!.result, "merged");
});

test("subsequent polls scope feed events to the target PR", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "pr.activity", scope: prActivityCursorScope({ repo: REPO, number: 55 }), lastEventId: "200", baselineDone: true, terminalFingerprint: undefined }),
  ).toString("base64url");
  const api = createFakeApi([
    pullRoute(pullRequest()),
    eventsRoute([
      repoEvent("201", {
        type: "IssueCommentEvent",
        payload: {
          action: "created",
          issue: { number: 9, title: "other issue", html_url: "https://github.test/example/playground/issues/9" },
          comment: { id: 1, body: "elsewhere" },
        },
      }),
      repoEvent("202", {
        type: "PullRequestEvent",
        payload: {
          action: "synchronize",
          pull_request: { number: 55, title: "add plugin", html_url: "https://github.test/example/playground/pull/55" },
        },
      }),
    ]),
  ]);
  const outcome = await pollPrActivity(api, { repo: REPO, number: 55 }, cursor, {});
  assert.equal(outcome.events.length, 1);
  assert.equal(outcome.events[0].data.number, 55);
  assert.equal(outcome.events[0].data.action, "synchronize");
  assert.deepEqual(new Set(decodeCursorJson(outcome.cursor).seenEventIds as string[]), new Set(["200", "201", "202"]));
});

test("v1 replay delivers a historical close and reopen without retiring an open PR", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "pr.activity", scope: prActivityCursorScope({ repo: REPO, number: 55 }), lastEventId: "900", baselineDone: true }),
  ).toString("base64url");
  const closedAt = "2026-12-02T11:10:00Z";
  const feed = [
    repoEvent("200", {
      type: "PullRequestEvent",
      created_at: "2026-12-02T11:20:00Z",
      payload: { action: "reopened", pull_request: pullRequest() },
    }),
    repoEvent("300", {
      type: "PullRequestEvent",
      created_at: closedAt,
      payload: { action: "closed", pull_request: pullRequest({ state: "closed", closed_at: closedAt }) },
    }),
  ];
  const api = createFakeApi([pullRoute(pullRequest()), eventsRoute(feed), EMPTY_RECONCILIATION]);
  const args = { repo: REPO, number: 55 };
  const first = await pollPrActivity(api, args, cursor, { maxEvents: 1 });
  assert.deepEqual(first.events.map(({ data }) => data.action), ["closed"]);
  assert.equal(first.events[0]._meta?.["io.holon.inbox"]?.lifecycle, undefined);
  assert.equal(first.hasMore, true);

  const second = await pollPrActivity(api, args, first.cursor, { maxEvents: 1 });
  assert.deepEqual(second.events.map(({ data }) => data.action), ["reopened"]);
  assert.equal(second.events[0]._meta?.["io.holon.inbox"]?.lifecycle, undefined);
  assert.equal(second.hasMore, false);
});

test("closed PR adds lifecycle.terminal to the feed closed event and a one-shot safety net", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "pr.activity", scope: prActivityCursorScope({ repo: REPO, number: 55 }), lastEventId: "300", baselineDone: true }),
  ).toString("base64url");
  const closedPull = pullRequest({ state: "closed", merged: false, closed_at: "2026-12-02T11:50:00Z" });
  const api = createFakeApi([
    pullRoute(closedPull),
    eventsRoute([
      repoEvent("301", {
        type: "PullRequestEvent",
        payload: {
          action: "closed",
          pull_request: { number: 55, title: "add plugin", merged: false, html_url: "https://github.test/example/playground/pull/55" },
        },
      }),
    ]),
  ]);
  const outcome = await pollPrActivity(api, { repo: REPO, number: 55 }, cursor, {});
  assert.equal(outcome.events.length, 2);
  const feedClosed = outcome.events[0];
  const feedMeta = feedClosed._meta?.["io.holon.inbox"];
  assert.ok(feedMeta);
  assert.equal(feedMeta!.lifecycle!.terminal, true);
  assert.equal(feedMeta!.lifecycle!.result, "closed");
  const safetyNet = outcome.events[1];
  assert.equal(safetyNet.data.reason, "terminal_safety_net");
  assert.equal(safetyNet._meta?.["io.holon.inbox"]?.lifecycle?.result, "closed");

  // Re-poll with the same closed state: no further terminal events.
  const again = await pollPrActivity(
    createFakeApi([pullRoute(closedPull), eventsRoute([repoEvent("301")]), EMPTY_RECONCILIATION]),
    { repo: REPO, number: 55 },
    outcome.cursor,
    {},
  );
  assert.deepEqual(again.events, []);
});

test("maxEvents truncation resumes after the last delivered feed event", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "pr.activity", scope: prActivityCursorScope({ repo: REPO, number: 55 }), lastEventId: "900", baselineDone: true }),
  ).toString("base64url");
  const prFeedEvent = (id: string) => repoEvent(id, {
    type: "PullRequestEvent",
    payload: {
      action: "synchronize",
      pull_request: { number: 55, title: "add plugin", html_url: "https://github.test/example/playground/pull/55" },
    },
  });
  const feed = [prFeedEvent("903"), prFeedEvent("902"), prFeedEvent("901")];
  const first = await pollPrActivity(
    createFakeApi([pullRoute(pullRequest()), eventsRoute(feed)]),
    { repo: REPO, number: 55 },
    cursor,
    { maxEvents: 2 },
  );
  assert.equal(first.events.length, 2);
  assert.equal(first.hasMore, true);
  assert.equal(first.events[0].name, "github.pr.activity");
  assert.equal(first.events[1].name, "github.pr.activity");
  assert.deepEqual(new Set(decodeCursorJson(first.cursor).seenEventIds as string[]), new Set(["900", "901", "902"]));

  const second = await pollPrActivity(
    createFakeApi([pullRoute(pullRequest()), eventsRoute(feed), EMPTY_RECONCILIATION]),
    { repo: REPO, number: 55 },
    first.cursor,
    { maxEvents: 2 },
  );
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0].eventId.endsWith(":event:903"), true);
  assert.equal(second.hasMore, false);
  assert.ok((decodeCursorJson(second.cursor).seenEventIds as string[]).includes("903"));
});

test("a truncated response drops the terminal safety net without persisting its marker", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "pr.activity", scope: prActivityCursorScope({ repo: REPO, number: 55 }), lastEventId: "950", baselineDone: true }),
  ).toString("base64url");
  const closedPull = pullRequest({ state: "closed", merged: false, closed_at: "2026-12-02T11:50:00Z" });
  const feedClosed = repoEvent("951", {
    type: "PullRequestEvent",
    payload: {
      action: "closed",
      pull_request: { number: 55, title: "add plugin", merged: false, html_url: "https://github.test/example/playground/pull/55" },
    },
  });
  const first = await pollPrActivity(
    createFakeApi([pullRoute(closedPull), eventsRoute([feedClosed])]),
    { repo: REPO, number: 55 },
    cursor,
    { maxEvents: 1 },
  );
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].eventId.endsWith(":event:951"), true);
  assert.equal(first.hasMore, true);
  // The dropped terminal event must re-derive on the next poll instead of
  // being permanently suppressed.
  assert.equal(decodeCursorJson(first.cursor).terminalFingerprint, undefined);

  const second = await pollPrActivity(
    createFakeApi([pullRoute(closedPull), eventsRoute([]), EMPTY_RECONCILIATION]),
    { repo: REPO, number: 55 },
    first.cursor,
    {},
  );
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0].data.reason, "terminal_safety_net");
  assert.equal(second.events[0]._meta?.["io.holon.inbox"]?.lifecycle?.terminal, true);
  assert.equal(second.hasMore, false);
});

test("PR conversation comments (IssueCommentEvent on the PR) are delivered", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "pr.activity", scope: prActivityCursorScope({ repo: REPO, number: 55 }), lastEventId: "970", baselineDone: true }),
  ).toString("base64url");
  const api = createFakeApi([
    pullRoute(pullRequest()),
    eventsRoute([
      repoEvent("971", {
        type: "IssueCommentEvent",
        payload: {
          action: "created",
          issue: {
            number: 55,
            title: "add plugin",
            html_url: "https://github.test/example/playground/pull/55",
            pull_request: { url: "https://api.github.test/repos/example/playground/pulls/55" },
          },
          comment: { id: 9, body: "conversation on the PR" },
        },
      }),
    ]),
  ]);
  const outcome = await pollPrActivity(api, { repo: REPO, number: 55 }, cursor, {});
  assert.equal(outcome.events.length, 1);
  assert.equal(outcome.events[0].name, "github.pr.activity");
  assert.equal(outcome.events[0].data.isPullRequest, true);
  assert.equal(outcome.events[0].data.number, 55);
  assert.equal(outcome.events[0]._meta?.["io.holon.inbox"]?.groupKey, "repo:example/playground:pr:55:comments");
});

test("missing number or malformed repo fails", async () => {
  const api = createFakeApi([]);
  await assert.rejects(() => pollPrActivity(api, { repo: REPO }, null, {}), /number/);
  await assert.rejects(() => pollPrActivity(api, { repo: "bad" }, null, {}), /owner\/name/);
});

test("#376: a cursor scoped to a different PR fails closed with wrong_scope", async () => {
  const api = createFakeApi([pullRoute(pullRequest()), eventsRoute([])]);
  const first = await pollPrActivity(api, { repo: REPO, number: 55 }, null, {});
  const other = createFakeApi([pullRoute(pullRequest()), eventsRoute([])]);
  await assert.rejects(
    () => pollPrActivity(other, { repo: REPO, number: 56 }, first.cursor, {}),
    (error: Error & { data?: Record<string, unknown> }) =>
      /wrong_scope/.test(error.message) || error.data?.reason === "wrong_scope",
  );
});

test("#376: an activity gap on an empty window keeps a stable eventId across cursor retries", async () => {
  const scope = prActivityCursorScope({ repo: REPO, number: 55 });
  const cursor = Buffer.from(JSON.stringify({
    v: 3, kind: "pr.activity", scope, baselineDone: true,
    seenEventIds: ["300"], feedHead: ["300"], pending: {},
    reconcile: { since: "2026-12-02T12:00:00Z", keys: [], pages: {} },
  })).toString("base64url");
  const poll = () => pollPrActivity(
    createFakeApi([pullRoute(pullRequest()), eventsRoute([]), EMPTY_RECONCILIATION]),
    { repo: REPO, number: 55 },
    cursor,
    {},
  );
  const first = await poll();
  const second = await poll();
  const gap = (outcome: Awaited<ReturnType<typeof poll>>) =>
    outcome.events.find((event) => event.data.reason === "repository_window_no_overlap");
  assert.ok(gap(first));
  assert.ok(gap(second));
  // The anchor must derive from the checkpointed feed position, not the
  // wall clock, so retrying the same cursor re-emits the same eventId.
  assert.equal(gap(second)!.eventId, gap(first)!.eventId);
});
