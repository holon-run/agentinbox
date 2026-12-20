import { createFakeApi, decodeCursorJson, encodeCursorJson, jsonResponse, repoEvent, test, assert } from "./helpers";
import { normalizeRepoEventItem, pollRepoEvents } from "../src/repo_events";

const REPO = "example/playground";

function pullsRoute(pulls: Array<Record<string, unknown>>) {
  return {
    match: (url: string) => url.includes(`/repos/${REPO}/pulls`),
    respond: () => jsonResponse(pulls),
  };
}

test("first poll with no cursor establishes the baseline without replaying history", async () => {
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse([repoEvent("100"), repoEvent("101")]) },
    pullsRoute([]),
  ]);
  const outcome = await pollRepoEvents(api, { repo: REPO }, null, {});
  assert.deepEqual(outcome.events, []);
  assert.equal(outcome.hasMore, false);
  assert.equal(outcome.nextPollMs, 30000);
  const state = decodeCursorJson(outcome.cursor);
  assert.equal(state.kind, "repo.events");
  assert.equal(state.v, 2);
  assert.deepEqual(state.seenEventIds, ["100", "101"]);
  assert.ok(typeof state.pullsWatermark === "string");
});

test("#376: a cursor scoped to different arguments fails closed with wrong_scope", async () => {
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse([repoEvent("100")]) },
    pullsRoute([]),
  ]);
  const first = await pollRepoEvents(api, { repo: REPO }, null, {});
  await assert.rejects(
    () => pollRepoEvents(api, { repo: REPO, eventTypes: ["IssuesEvent"] }, first.cursor, {}),
    (error: Error & { data?: Record<string, unknown> }) =>
      /wrong_scope/.test(error.message) || error.data?.reason === "wrong_scope",
  );
  // pollIntervalSecs is host scheduling tuning and must not invalidate scope.
  const same = await pollRepoEvents(api, { repo: REPO, pollIntervalSecs: 60 }, first.cursor, {});
  assert.deepEqual(same.events, []);
  const state = decodeCursorJson(same.cursor);
  assert.equal(state.scope, decodeCursorJson(first.cursor).scope);
});

test("#376: a legacy cursor from another repo falls back to a fresh activation, leaking no state", async () => {
  const legacy = encodeCursorJson({
    v: 2, kind: "repo.events", repo: "other/repo",
    seenEventIds: ["900"], seenPrOpened: [17], pullsWatermark: "2026-12-02T11:00:00Z",
  });
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse([repoEvent("100")]) },
    pullsRoute([]),
  ]);
  const outcome = await pollRepoEvents(api, { repo: REPO }, legacy, {});
  // Fresh activation snapshot: no replay, no inherited seen IDs or PR openings.
  assert.deepEqual(outcome.events, []);
  const state = decodeCursorJson(outcome.cursor);
  assert.deepEqual(state.seenEventIds, ["100"]);
  assert.deepEqual(state.seenPrOpened, []);
  assert.equal(state.repo, REPO);
});

test("subsequent polls emit new events oldest-first with inbox hints", async () => {
  let feed: Array<Record<string, unknown>> = [repoEvent("101")];
  let now = new Date("2026-12-02T12:00:00Z");
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(feed) },
    pullsRoute([]),
  ], () => now);
  const first = await pollRepoEvents(api, { repo: REPO }, null, {});
  feed = [
    repoEvent("103", {
      type: "IssueCommentEvent",
      payload: {
        action: "created",
        issue: { number: 42, title: "sample issue", html_url: "https://github.test/example/playground/issues/42" },
        comment: { id: 777, body: "hello @bob" },
      },
    }),
    repoEvent("102"),
  ];
  now = new Date("2026-12-02T12:00:30Z");
  const second = await pollRepoEvents(api, { repo: REPO }, first.cursor, {});
  assert.equal(second.events.length, 2);
  assert.equal(second.events[0].data.number, 42);
  assert.equal(second.events[0].eventId, "github:example/playground:event:102");
  assert.equal(second.events[1].data.eventType, "IssueCommentEvent");
  const meta = (second.events[1].data.number === 42 ? second.events[1] : second.events[0])._meta?.["io.holon.inbox"];
  assert.ok(meta);
  assert.ok(meta);
  assert.equal(meta.subject, "repo:example/playground:issue:42");
  assert.equal(meta.groupKey, "repo:example/playground:issue:42:comments");
  assert.equal(meta.wakeClass, "windowed");
  assert.deepEqual(second.events[1].data.mentions, ["bob"]);
  const state = decodeCursorJson(second.cursor);
  assert.deepEqual(new Set(state.seenEventIds as string[]), new Set(["101", "102", "103"]));
});

test("review comment events map to the review_comments family and carry commentId", async () => {
  const api = createFakeApi([
    {
      match: (url) => url.includes(`/repos/${REPO}/events`),
      respond: () =>
        jsonResponse([
          repoEvent("200", {
            type: "PullRequestReviewCommentEvent",
            payload: {
              action: "created",
              pull_request: { number: 55, title: "add plugin", html_url: "https://github.test/example/playground/pull/55" },
              comment: { id: 888, body: "nit", html_url: "https://github.test/example/playground/pull/55#discussion_r888" },
            },
          }),
        ]),
    },
    pullsRoute([]),
  ]);
  const baseline = await pollRepoEvents(api, { repo: REPO }, null, {});
  const outcome = await pollRepoEvents(
    api,
    { repo: REPO },
    baseline.cursor,
    {},
  );
  assert.equal(outcome.events.length, 0);
  // The baseline swallowed event 200; emit a new one and re-poll.
  const outcome2 = await pollRepoEvents(
    createFakeApi([
      {
        match: (url) => url.includes(`/repos/${REPO}/events`),
        respond: () =>
          jsonResponse([
            repoEvent("201", {
              type: "PullRequestReviewCommentEvent",
              payload: {
                action: "created",
                pull_request: { number: 55, title: "add plugin", html_url: "https://github.test/example/playground/pull/55" },
                comment: { id: 889, body: "nit", html_url: "https://github.test/example/playground/pull/55#discussion_r889" },
              },
            }),
          ]),
      },
      pullsRoute([]),
    ]),
    { repo: REPO },
    Buffer.from(JSON.stringify({ v: 1, kind: "repo.events", lastEventId: "200", pullsWatermark: "2026-12-02T11:00:00Z" })).toString("base64url"),
    {},
  );
  assert.equal(outcome2.events.length, 1);
  const event = outcome2.events[0];
  assert.equal(event.data.commentId, 889);
  const meta = event._meta?.["io.holon.inbox"];
  assert.ok(meta);
  assert.equal(meta.subject, "repo:example/playground:pr:55");
  assert.equal(meta.groupKey, "repo:example/playground:pr:55:review_comments");
  assert.equal(meta.wakeClass, "windowed");
});

test("#334: only PullRequestEvent.merged implies a merge when the flag is missing", () => {
  for (const [type, action, flags, expected] of [
    ["PullRequestEvent", "merged", {}, true],
    ["PullRequestEvent", "merged", { merged: false }, false],
    ["PullRequestEvent", "closed", {}, false],
    ["PullRequestEvent", "closed", { merged: false }, false],
    ["PullRequestEvent", "closed", { merged: true }, true],
    ["PullRequestReviewEvent", "merged", {}, false],
  ] as const) {
    const item = normalizeRepoEventItem(REPO, repoEvent("23362235323", {
      type,
      payload: { action, pull_request: { number: 5340, ...flags } },
    }), {});
    assert.ok(item);
    assert.equal(item.eventId, `github:${REPO}:event:23362235323`);
    assert.equal(item.data.action, action);
    assert.equal(item.data.merged, expected, `${type}.${action} ${JSON.stringify(flags)}`);
  }
});

test("PullRequestEvent.closed is immediate and lifecycle-terminal", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "repo.events", lastEventId: "300", pullsWatermark: "2026-12-02T11:00:00Z" }),
  ).toString("base64url");
  const api = createFakeApi([
    {
      match: (url) => url.includes(`/repos/${REPO}/events`),
      respond: () =>
        jsonResponse([
          repoEvent("301", {
            type: "PullRequestEvent",
            payload: {
              action: "closed",
              pull_request: { number: 55, title: "add plugin", merged: true, html_url: "https://github.test/example/playground/pull/55" },
            },
          }),
        ]),
    },
    pullsRoute([]),
  ]);
  const outcome = await pollRepoEvents(api, { repo: REPO }, cursor, {});
  assert.equal(outcome.events.length, 1);
  const meta = outcome.events[0]._meta?.["io.holon.inbox"];
  assert.ok(meta);
  assert.equal(meta.wakeClass, "immediate");
  assert.equal(meta.groupKey, "repo:example/playground:pr:55:lifecycle");
});

test("eventTypes filtering drops non-allowlisted events but still advances the cursor", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "repo.events", lastEventId: "400", pullsWatermark: "2026-12-02T11:00:00Z" }),
  ).toString("base64url");
  const api = createFakeApi([
    {
      match: (url) => url.includes(`/repos/${REPO}/events`),
      respond: () => jsonResponse([repoEvent("401"), repoEvent("402", { type: "PushEvent", payload: {} })]),
    },
    pullsRoute([]),
  ]);
  const outcome = await pollRepoEvents(api, { repo: REPO, eventTypes: ["IssuesEvent"] }, cursor, {});
  assert.equal(outcome.events.length, 1);
  assert.deepEqual(new Set(decodeCursorJson(outcome.cursor).seenEventIds as string[]), new Set(["400", "401", "402"]));
});

test("#221: PRs updated past the watermark without a feed opened event get a stable synthetic opened", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "repo.events", lastEventId: "500", pullsWatermark: "2026-12-02T11:00:00Z" }),
  ).toString("base64url");
  const pulls = [
    {
      number: 71,
      state: "open",
      title: "missed by feed",
      user: { login: "alice" },
      html_url: "https://github.test/example/playground/pull/71",
      created_at: "2026-12-02T10:00:00Z",
      updated_at: "2026-12-02T11:45:00Z",
      head: { ref: "b1", sha: "1111111111111111" },
      labels: [],
    },
    {
      number: 70,
      state: "open",
      title: "already compensated",
      user: { login: "alice" },
      html_url: "https://github.test/example/playground/pull/70",
      created_at: "2026-12-02T09:00:00Z",
      updated_at: "2026-12-02T11:50:00Z",
      head: { ref: "b0", sha: "0000000000000000" },
      labels: [],
    },
  ];
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse([repoEvent("501")]) },
    pullsRoute(pulls),
  ]);
  const outcome = await pollRepoEvents(api, { repo: REPO }, cursor, {});
  const synthetic = outcome.events.filter((event) => event.data.synthetic === true);
  assert.equal(synthetic.length, 2);
  assert.equal(synthetic[0].eventId, "github:example/playground:pr_opened:71");
  assert.equal(synthetic[0].data.eventType, "PullRequestEvent");
  assert.equal(synthetic[0].data.action, "opened");
  assert.equal(synthetic[0].data.reason, "pulls_compensation");
  assert.equal(synthetic[0].timestamp, "2026-12-02T10:00:00Z");
  const state = decodeCursorJson(outcome.cursor);
  assert.deepEqual(state.seenPrOpened, [70, 71]);
  assert.equal(state.pullsWatermark, "2026-12-02T11:50:00Z");

  // Re-poll: both PRs are now seen, no further synthetic events.
  const again = await pollRepoEvents(
    createFakeApi([
      { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse([repoEvent("501")]) },
      pullsRoute(pulls),
    ]),
    { repo: REPO },
    outcome.cursor,
    {},
  );
  assert.equal(again.events.filter((event) => event.data.synthetic === true).length, 0);
});

test("#221: a PR whose real opened event was in the feed is not compensated", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "repo.events", lastEventId: "600", pullsWatermark: "2026-12-02T11:00:00Z" }),
  ).toString("base64url");
  const api = createFakeApi([
    {
      match: (url) => url.includes(`/repos/${REPO}/events`),
      respond: () =>
        jsonResponse([
          repoEvent("601", {
            type: "PullRequestEvent",
            payload: {
              action: "opened",
              pull_request: { number: 80, title: "seen in feed", html_url: "https://github.test/example/playground/pull/80" },
            },
          }),
        ]),
    },
    pullsRoute([
      {
        number: 80,
        state: "open",
        title: "seen in feed",
        user: { login: "alice" },
        html_url: "https://github.test/example/playground/pull/80",
        created_at: "2026-12-02T10:00:00Z",
        updated_at: "2026-12-02T11:40:00Z",
        head: { ref: "b", sha: "2222222222222222" },
        labels: [],
      },
    ]),
  ]);
  const outcome = await pollRepoEvents(api, { repo: REPO }, cursor, {});
  assert.equal(outcome.events.filter((event) => event.data.synthetic === true).length, 0);
  assert.equal(outcome.events.length, 1);
});

test("compensation can be disabled per subscription", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "repo.events", lastEventId: "700", pullsWatermark: "2026-12-02T11:00:00Z" }),
  ).toString("base64url");
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse([]) },
    {
      match: (url) => url.includes(`/repos/${REPO}/pulls`),
      respond: () =>
        jsonResponse([
          {
            number: 90,
            state: "open",
            title: "x",
            created_at: "2026-12-02T10:00:00Z",
            updated_at: "2026-12-02T11:40:00Z",
            user: {},
            head: {},
            labels: [],
          },
        ]),
    },
  ]);
  const outcome = await pollRepoEvents(api, { repo: REPO, compensatePrOpened: false }, cursor, {});
  assert.deepEqual(outcome.events, []);
});

test("maxEvents truncates with hasMore and leaves undelivered IDs uncheckpointed", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "repo.events", lastEventId: "800", pullsWatermark: "2026-12-02T11:00:00Z" }),
  ).toString("base64url");
  // Distinct issues: GitHub opens an issue once, so a second `opened` event
  // for the same issue is a republication and gets suppressed (#352).
  const feed = [803, 802, 801].map((id) => repoEvent(String(id), {
    payload: { action: "opened", issue: { number: id, title: `issue ${id}` } },
  }));
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(feed) },
    pullsRoute([]),
  ]);
  const outcome = await pollRepoEvents(api, { repo: REPO }, cursor, { maxEvents: 2 });
  assert.equal(outcome.events.length, 2);
  assert.equal(outcome.hasMore, true);
  assert.equal(outcome.events[0].eventId.endsWith(":event:801"), true);
  assert.deepEqual(new Set(decodeCursorJson(outcome.cursor).seenEventIds as string[]), new Set(["800", "801", "802"]));

  // Follow-up poll delivers the truncated remainder.
  const next = await pollRepoEvents(
    createFakeApi([
      { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(feed) },
      pullsRoute([]),
    ]),
    { repo: REPO },
    outcome.cursor,
    { maxEvents: 2 },
  );
  assert.equal(next.events.length, 1);
  assert.equal(next.events[0].eventId.endsWith(":event:803"), true);
  assert.equal(next.hasMore, false);
  assert.ok((decodeCursorJson(next.cursor).seenEventIds as string[]).includes("803"));
});

function compPull(number: number, updatedAt: string): Record<string, unknown> {
  return {
    number,
    state: "open",
    title: `pr ${number}`,
    user: { login: "alice" },
    html_url: `https://github.test/example/playground/pull/${number}`,
    created_at: "2026-12-02T10:00:00Z",
    updated_at: updatedAt,
    head: { ref: "b", sha: `${number}00000000000000` },
    labels: [],
  };
}

test("#340: later updates cannot turn pre-baseline PRs into new openings", async () => {
  const feed = { match: (url: string) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse([]) };
  const args = { repo: REPO };
  const start = createFakeApi([feed], () => new Date("2026-12-14T09:00:48.250Z"));
  const baseline = await pollRepoEvents(start, args, null, {});
  const updated = "2026-12-14T09:02:13Z";
  const pulls = [
    { ...compPull(333, updated), created_at: "2026-12-14T07:17:40Z", state: "closed", merged_at: "2026-12-14T08:36:47Z" },
    { ...compPull(334, updated), created_at: "2026-12-14T09:00:47Z" },
    { ...compPull(335, updated), created_at: "2026-12-14T09:00:48Z" },
    { ...compPull(336, updated), created_at: "2026-12-14T09:00:48.900Z" },
    { ...compPull(337, updated), created_at: undefined },
    { ...compPull(338, updated), created_at: "invalid" },
  ];
  const api = createFakeApi([feed, pullsRoute(pulls)], () => new Date("2026-12-14T09:03:20Z"));
  const result = await pollRepoEvents(api, args, baseline.cursor, { maxEvents: 1 });
  assert.deepEqual(result.events.map((event) => event.data.number), []);
  assert.equal(result.hasMore, false);
  assert.equal(decodeCursorJson(result.cursor).pullsWatermark, updated);
  assert.deepEqual(decodeCursorJson(result.cursor).seenPrOpened, []);
});

test("#340: compensate quick closes and delayed merges once, even across a watermark advance", async () => {
  const args = { repo: REPO };
  const anchor = repoEvent("10", { type: "PushEvent", created_at: "2026-12-02T12:00:00Z", payload: {} });
  const feed = { match: (url: string) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse([anchor]) };
  const baseline = await pollRepoEvents(createFakeApi([feed]), args, null, {});
  const closed = { ...compPull(91, "2026-12-02T12:01:00Z"), state: "closed", created_at: "2026-12-02T12:00:01Z" };
  const pollApi = (pulls: Record<string, unknown>[]) =>
    createFakeApi([feed, pullsRoute(pulls)], () => new Date("2026-12-02T12:05:00Z"));
  const first = await pollRepoEvents(pollApi([closed]), args, baseline.cursor, {});
  assert.deepEqual(first.events.map((event) => event.data.number), [91]);
  assert.equal(decodeCursorJson(first.cursor).pullsWatermark, "2026-12-02T12:01:00Z");

  // Created before the rolling watermark, but after activation. First visible after merge.
  const merged = {
    ...compPull(92, "2026-12-02T12:02:00Z"), state: "closed",
    created_at: "2026-12-02T12:00:02Z", merged_at: "2026-12-02T12:01:59Z",
  };
  const old = compPull(90, "2026-12-02T12:03:00Z");
  const next = pollApi([old, merged, closed]);
  const second = await pollRepoEvents(next, args, first.cursor, { maxEvents: 1 });
  assert.deepEqual(second.events.map((event) => event.data.number), [92]);
  assert.equal(second.hasMore, false);
  assert.equal(decodeCursorJson(second.cursor).pullsWatermark, old.updated_at);
  const repeated = pollApi([{ ...merged, updated_at: "2026-12-02T12:04:00Z" }]);
  assert.deepEqual((await pollRepoEvents(repeated, args, second.cursor, {})).events, []);
});

test("#221: a budget-exhausted compensation scan keeps the watermark and resumes next poll", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "repo.events", lastEventId: "820", pullsWatermark: "2026-12-02T11:00:00Z" }),
  ).toString("base64url");
  const pulls = [
    compPull(83, "2026-12-02T11:50:00Z"),
    compPull(82, "2026-12-02T11:40:00Z"),
    compPull(81, "2026-12-02T11:30:00Z"),
  ];
  // One feed event consumes the single-event budget; the compensation scan
  // is skipped and the watermark must not advance over unprocessed PRs.
  const first = await pollRepoEvents(
    createFakeApi([
      { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse([repoEvent("821")]) },
      pullsRoute(pulls),
    ]),
    { repo: REPO },
    cursor,
    { maxEvents: 1 },
  );
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].eventId.endsWith(":event:821"), true);
  assert.equal(first.hasMore, true);
  assert.equal(decodeCursorJson(first.cursor).pullsWatermark, "2026-12-02T11:00:00Z");

  // Next poll: the feed is quiet, the whole budget goes to compensation.
  const second = await pollRepoEvents(
    createFakeApi([
      { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse([repoEvent("821")]) },
      pullsRoute(pulls),
    ]),
    { repo: REPO },
    first.cursor,
    { maxEvents: 1 },
  );
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0].eventId, "github:example/playground:pr_opened:83");
  assert.equal(second.hasMore, true);
  assert.equal(decodeCursorJson(second.cursor).pullsWatermark, "2026-12-02T11:00:00Z");
});

test("#221: compensation is skipped when the projection excludes PullRequestEvent", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "repo.events", lastEventId: "840", pullsWatermark: "2026-12-02T11:00:00Z" }),
  ).toString("base64url");
  let pullsFetched = false;
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse([repoEvent("841")]) },
    {
      match: (url) => {
        if (url.includes(`/repos/${REPO}/pulls`)) {
          pullsFetched = true;
        }
        return false;
      },
      respond: () => jsonResponse([]),
    },
  ]);
  const outcome = await pollRepoEvents(api, { repo: REPO, eventTypes: ["IssuesEvent"] }, cursor, {});
  assert.equal(pullsFetched, false);
  assert.equal(outcome.events.length, 1);
  assert.equal(outcome.hasMore, false);
});

test("#221: compensation respects maxAgeMs and does not deliver stale openings", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "repo.events", lastEventId: "850", pullsWatermark: "2026-12-02T11:00:00Z" }),
  ).toString("base64url");
  const stale = { ...compPull(86, "2026-12-02T11:50:00Z"), created_at: "2026-12-01T09:00:00Z" };
  const outcome = await pollRepoEvents(
    createFakeApi([
      { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse([]) },
      pullsRoute([stale]),
    ]),
    { repo: REPO },
    cursor,
    { maxAgeMs: 60 * 60 * 1000 },
  );
  assert.deepEqual(outcome.events, []);
  assert.equal(decodeCursorJson(outcome.cursor).pullsWatermark, "2026-12-02T11:50:00Z");
});

test("#221: a real opened event is suppressed when the opening was already compensated", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "repo.events", lastEventId: "860", pullsWatermark: "2026-12-02T10:00:00Z", seenPrOpened: [87] }),
  ).toString("base64url");
  const api = createFakeApi([
    {
      match: (url) => url.includes(`/repos/${REPO}/events`),
      respond: () => jsonResponse([
        repoEvent("861", {
          type: "PullRequestEvent",
          payload: {
            action: "opened",
            pull_request: { number: 87, title: "already known", html_url: "https://github.test/example/playground/pull/87" },
          },
        }),
        repoEvent("862"),
      ]),
    },
    pullsRoute([]),
  ]);
  const outcome = await pollRepoEvents(api, { repo: REPO }, cursor, {});
  assert.deepEqual(outcome.events.map((event) => event.data.number), [42]);
});

test("IssueCommentEvent on a PR conversation classifies as PR activity", () => {
  const item = normalizeRepoEventItem(REPO, repoEvent("870", {
    type: "IssueCommentEvent",
    payload: {
      action: "created",
      issue: {
        number: 87,
        title: "pr title",
        html_url: "https://github.test/example/playground/pull/87",
        pull_request: { url: "https://api.github.test/repos/example/playground/pulls/87" },
      },
      comment: { id: 5, body: "conversation" },
    },
  }), {});
  assert.ok(item);
  assert.equal(item!.data.isPullRequest, true);
  assert.equal(item!.data.number, 87);
  const meta = item!._meta?.["io.holon.inbox"];
  assert.equal(meta!.subject, "repo:example/playground:pr:87");
  assert.equal(meta!.groupKey, "repo:example/playground:pr:87:comments");
  assert.equal(meta!.wakeClass, "windowed");
  assert.equal(meta!.summary, "alice created a comment on PR #87: pr title");
});

test("#336: comment and review actions describe their object, not the parent lifecycle", () => {
  const issue = { number: 42, title: "sample" };
  const pull_request = { number: 55 };
  for (const [type, payload, expected] of [
    ["IssueCommentEvent", { action: "edited", issue }, "alice edited a comment on issue #42: sample"],
    ["IssueCommentEvent", { action: "deleted", issue }, "alice deleted a comment on issue #42: sample"],
    ["PullRequestReviewCommentEvent", { action: "deleted", pull_request }, "alice deleted an inline comment on PR #55"],
    ["PullRequestReviewEvent", { action: "dismissed", pull_request }, "alice dismissed a review on PR #55"],
    ["PullRequestReviewCommentEvent", { action: "created" }, "alice created an inline comment"],
    ["IssuesEvent", { action: "edited", issue }, "alice edited issue #42: sample"],
    ["PullRequestEvent", { action: "opened", pull_request }, "alice opened PR #55"],
  ] as const) {
    const item = normalizeRepoEventItem(REPO, repoEvent("1", { type, payload }), {});
    assert.equal(item?._meta?.["io.holon.inbox"]?.summary, expected);
  }
});

test("maxAgeMs filters stale events", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "repo.events", lastEventId: "900", pullsWatermark: "2026-12-02T11:00:00Z" }),
  ).toString("base64url");
  const api = createFakeApi([
    {
      match: (url) => url.includes(`/repos/${REPO}/events`),
      respond: () => jsonResponse([repoEvent("901", { created_at: "2026-12-02T08:00:00Z" })]),
    },
    pullsRoute([]),
  ]);
  const outcome = await pollRepoEvents(api, { repo: REPO }, cursor, { maxAgeMs: 1000 });
  assert.equal(outcome.events.length, 0);
});

test("invalid repo argument fails", async () => {
  const api = createFakeApi([]);
  await assert.rejects(() => pollRepoEvents(api, {}, null, {}), /repo/);
  await assert.rejects(() => pollRepoEvents(api, { repo: "not-a-full-ref" }, null, {}), /owner\/name/);
});

// ---------------------------------------------------------------------------
// #352: GitHub republishes the opening of an old issue under a fresh event
// id, so the event-id dedup cannot see it. The suppression below is decided
// per subscription, never from a hard-coded time threshold.
// ---------------------------------------------------------------------------

function issueOpenedEvent(options: {
  id: string;
  issueNumber: number;
  issueCreatedAt: string;
  eventCreatedAt: string;
  action?: string;
  pullRequest?: boolean;
}): Record<string, unknown> {
  const issue: Record<string, unknown> = {
    number: options.issueNumber,
    title: `issue ${options.issueNumber}`,
    html_url: `https://github.test/example/playground/issues/${options.issueNumber}`,
    created_at: options.issueCreatedAt,
  };
  if (options.pullRequest) {
    issue.pull_request = { number: 55 };
  }
  return repoEvent(options.id, {
    type: "IssuesEvent",
    created_at: options.eventCreatedAt,
    payload: { action: options.action ?? "opened", issue },
  });
}

function commentEvent(id: string, issueNumber: number, createdAt: string): Record<string, unknown> {
  return repoEvent(id, {
    type: "IssueCommentEvent",
    created_at: createdAt,
    payload: {
      action: "created",
      issue: { number: issueNumber, title: `issue ${issueNumber}` },
      comment: { id: Number(id), body: "ping" },
    },
  });
}

function baselineAnchor(createdAt: string): Record<string, unknown> {
  return repoEvent("1", { type: "PushEvent", created_at: createdAt, payload: {} });
}

test("#352: an opening this subscription already delivered is not delivered again", async () => {
  let feed: Array<Record<string, unknown>> = [baselineAnchor("2026-12-14T12:00:00Z")];
  let now = new Date("2026-12-14T12:00:00Z");
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(feed) },
    pullsRoute([]),
  ], () => now);

  // Activation: the subscription starts from the upstream feed head and replays nothing.
  const activated = await pollRepoEvents(api, { repo: REPO }, null, {});
  assert.equal(activated.events.length, 0);
  assert.equal(decodeCursorJson(activated.cursor).issuesBaseline, "2026-12-14T12:00:00Z");

  // The genuine opening of issue #42 arrives after the activation point.
  feed = [issueOpenedEvent({
    id: "501",
    issueNumber: 42,
    issueCreatedAt: "2026-12-14T12:00:10Z",
    eventCreatedAt: "2026-12-14T12:00:12Z",
  })];
  now = new Date("2026-12-14T12:00:30Z");
  const opened = await pollRepoEvents(api, { repo: REPO }, activated.cursor, {});
  assert.equal(opened.events.length, 1);
  assert.equal(opened.events[0].data.number, 42);
  assert.equal(opened.events[0].data.action, "opened");
  assert.deepEqual(decodeCursorJson(opened.cursor).seenIssueOpened, [42]);

  // GitHub republishes the same opening under a fresh event id.
  feed = [
    issueOpenedEvent({
      id: "501",
      issueNumber: 42,
      issueCreatedAt: "2026-12-14T12:00:10Z",
      eventCreatedAt: "2026-12-14T12:00:12Z",
    }),
    issueOpenedEvent({
      id: "502",
      issueNumber: 42,
      issueCreatedAt: "2026-12-14T12:00:10Z",
      eventCreatedAt: "2026-12-14T13:40:00Z",
    }),
  ];
  now = new Date("2026-12-14T13:40:10Z");
  const republished = await pollRepoEvents(api, { repo: REPO }, opened.cursor, {});
  assert.equal(republished.events.length, 0);
  const state = decodeCursorJson(republished.cursor);
  const filtered = state.issueOpenedFiltered as Record<string, unknown>;
  assert.equal(filtered.reason, "already_delivered");
  assert.equal(filtered.issueNumber, 42);
  assert.equal(filtered.eventId, "502");
  assert.equal(filtered.count, 1);
  // The filtered event still advances the source cursor.
  assert.ok(new Set(state.seenEventIds as string[]).has("502"));
});

test("#352: an issue created before the subscription started is not announced as new", async () => {
  let feed: Array<Record<string, unknown>> = [baselineAnchor("2026-12-14T16:00:00Z")];
  let now = new Date("2026-12-14T16:00:00Z");
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(feed) },
    pullsRoute([]),
  ], () => now);
  const activated = await pollRepoEvents(api, { repo: REPO }, null, {});
  assert.equal(activated.events.length, 0);

  // GitHub publishes an `opened` event for an issue that was created before
  // the subscription started observing, with a fresh event id.
  feed = [issueOpenedEvent({
    id: "23415934093",
    issueNumber: 5367,
    issueCreatedAt: "2026-12-14T15:06:31Z",
    eventCreatedAt: "2026-12-14T16:17:40Z",
  })];
  now = new Date("2026-12-14T16:20:00Z");
  const outcome = await pollRepoEvents(api, { repo: REPO }, activated.cursor, {});
  assert.equal(outcome.events.length, 0);
  const filtered = decodeCursorJson(outcome.cursor).issueOpenedFiltered as Record<string, unknown>;
  assert.equal(filtered.reason, "created_before_activation");
  assert.equal(filtered.issueNumber, 5367);
  assert.equal(filtered.eventId, "23415934093");
  assert.equal(filtered.issueCreatedAt, "2026-12-14T15:06:31Z");
  assert.equal(filtered.eventCreatedAt, "2026-12-14T16:17:40Z");
});

test("#352: a late event is not proof of a duplicate, so a genuine first opening is still delivered", async () => {
  let feed: Array<Record<string, unknown>> = [];
  let now = new Date("2026-12-14T12:00:00Z");
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(feed) },
    pullsRoute([]),
  ], () => now);
  const activated = await pollRepoEvents(api, { repo: REPO }, null, {});

  // The issue was created after the activation point, but GitHub published
  // the opening hours later. Age alone never suppresses it.
  feed = [issueOpenedEvent({
    id: "601",
    issueNumber: 43,
    issueCreatedAt: "2026-12-14T12:00:10Z",
    eventCreatedAt: "2026-12-14T18:33:07Z",
  })];
  now = new Date("2026-12-14T18:34:00Z");
  const outcome = await pollRepoEvents(api, { repo: REPO }, activated.cursor, {});
  assert.equal(outcome.events.length, 1);
  assert.equal(outcome.events[0].data.number, 43);
  assert.equal(outcome.events[0].eventId, `github:${REPO}:event:601`);
});

test("#352: reopened and other issue actions are never suppressed", async () => {
  let feed: Array<Record<string, unknown>> = [];
  let now = new Date("2026-12-14T16:00:00Z");
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(feed) },
    pullsRoute([]),
  ], () => now);
  const activated = await pollRepoEvents(api, { repo: REPO }, null, {});

  feed = [
    issueOpenedEvent({
      id: "701",
      issueNumber: 5367,
      issueCreatedAt: "2026-12-14T15:06:31Z",
      eventCreatedAt: "2026-12-14T16:17:40Z",
      action: "reopened",
    }),
    issueOpenedEvent({
      id: "702",
      issueNumber: 5367,
      issueCreatedAt: "2026-12-14T15:06:31Z",
      eventCreatedAt: "2026-12-14T16:18:40Z",
      action: "closed",
    }),
  ];
  now = new Date("2026-12-14T16:20:00Z");
  const outcome = await pollRepoEvents(api, { repo: REPO }, activated.cursor, {});
  assert.equal(outcome.events.length, 2);
  assert.deepEqual(outcome.events.map((event) => event.data.action), ["reopened", "closed"]);
  assert.deepEqual(decodeCursorJson(outcome.cursor).seenIssueOpened, []);
});

test("#352: pull-request shaped issues keep their delivery", async () => {
  let feed: Array<Record<string, unknown>> = [];
  let now = new Date("2026-12-14T16:00:00Z");
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(feed) },
    pullsRoute([]),
  ], () => now);
  const activated = await pollRepoEvents(api, { repo: REPO }, null, {});

  // The very same shape would be suppressed for a plain issue, but a pull
  // request keeps its own delivery path.
  feed = [issueOpenedEvent({
    id: "801",
    issueNumber: 900,
    issueCreatedAt: "2026-12-14T15:06:31Z",
    eventCreatedAt: "2026-12-14T16:17:40Z",
    pullRequest: true,
  })];
  now = new Date("2026-12-14T16:20:00Z");
  const outcome = await pollRepoEvents(api, { repo: REPO }, activated.cursor, {});
  assert.equal(outcome.events.length, 1);
  assert.equal(outcome.events[0].data.isPullRequest, true);
  assert.deepEqual(decodeCursorJson(outcome.cursor).seenIssueOpened, []);
});

test("#352: a republished opening does not drop the other events of the same page", async () => {
  let feed: Array<Record<string, unknown>> = [baselineAnchor("2026-12-14T16:00:00Z")];
  let now = new Date("2026-12-14T16:00:00Z");
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(feed) },
    pullsRoute([]),
  ], () => now);
  const activated = await pollRepoEvents(api, { repo: REPO }, null, {});

  feed = [
    issueOpenedEvent({
      id: "901",
      issueNumber: 5367,
      issueCreatedAt: "2026-12-14T15:06:31Z",
      eventCreatedAt: "2026-12-14T16:17:40Z",
    }),
    commentEvent("902", 5367, "2026-12-14T16:18:00Z"),
  ];
  now = new Date("2026-12-14T16:20:00Z");
  const outcome = await pollRepoEvents(api, { repo: REPO }, activated.cursor, {});
  assert.equal(outcome.events.length, 1);
  assert.equal(outcome.events[0].data.eventType, "IssueCommentEvent");
  const state = decodeCursorJson(outcome.cursor);
  assert.ok(new Set(state.seenEventIds as string[]).has("901"));
  assert.ok(new Set(state.seenEventIds as string[]).has("902"));
});

test("#352: a fully filtered page still advances the source cursor", async () => {
  let feed: Array<Record<string, unknown>> = [baselineAnchor("2026-12-14T16:00:00Z")];
  let now = new Date("2026-12-14T16:00:00Z");
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(feed) },
    pullsRoute([]),
  ], () => now);
  const activated = await pollRepoEvents(api, { repo: REPO }, null, {});

  feed = [issueOpenedEvent({
    id: "1001",
    issueNumber: 5367,
    issueCreatedAt: "2026-12-14T15:06:31Z",
    eventCreatedAt: "2026-12-14T16:17:40Z",
  })];
  now = new Date("2026-12-14T16:20:00Z");
  const outcome = await pollRepoEvents(api, { repo: REPO }, activated.cursor, {});
  assert.equal(outcome.events.length, 0);
  assert.equal(outcome.hasMore, false);
  assert.ok(new Set(decodeCursorJson(outcome.cursor).seenEventIds as string[]).has("1001"));
});

test("#352: the suppression survives a cursor round trip", async () => {
  let feed: Array<Record<string, unknown>> = [baselineAnchor("2026-12-14T16:00:00Z")];
  let now = new Date("2026-12-14T16:00:00Z");
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(feed) },
    pullsRoute([]),
  ], () => now);
  const activated = await pollRepoEvents(api, { repo: REPO }, null, {});
  feed = [issueOpenedEvent({
    id: "1101",
    issueNumber: 5367,
    issueCreatedAt: "2026-12-14T15:06:31Z",
    eventCreatedAt: "2026-12-14T16:17:40Z",
  })];
  now = new Date("2026-12-14T16:20:00Z");
  const filtered = await pollRepoEvents(api, { repo: REPO }, activated.cursor, {});
  assert.equal(filtered.events.length, 0);

  // A restart persists the cursor and reads it back unchanged.
  const reloaded = encodeCursorJson(decodeCursorJson(filtered.cursor));
  const afterRestart = await pollRepoEvents(api, { repo: REPO }, reloaded, {});
  assert.equal(afterRestart.events.length, 0);
  const state = decodeCursorJson(afterRestart.cursor);
  assert.equal((state.issueOpenedFiltered as Record<string, unknown>).reason, "created_before_activation");
  assert.ok(new Set(state.seenEventIds as string[]).has("1101"));
});

test("#352: delivered-opening records do not leak across repositories", async () => {
  const other = "example/other";
  const cursor = encodeCursorJson({
    v: 2,
    kind: "repo.events",
    seenEventIds: ["500"],
    repo: REPO,
    seenIssueOpened: [42],
    issuesBaseline: "2026-12-14T00:00:00.000Z",
  });
  let feed: Array<Record<string, unknown>> = [];
  let now = new Date("2026-12-14T10:01:00Z");
  const otherApi = createFakeApi([
    { match: (url) => url.includes(`/repos/${other}/events`), respond: () => jsonResponse(feed) },
    { match: (url) => url.includes(`/repos/${other}/pulls`), respond: () => jsonResponse([]) },
  ], () => now);

  // The repository switch resets the issue-scoped records.
  const switched = await pollRepoEvents(otherApi, { repo: other }, cursor, {});
  assert.equal(switched.events.length, 0);
  assert.equal(decodeCursorJson(switched.cursor).repo, other);

  feed = [issueOpenedEvent({
    id: "1201",
    issueNumber: 42,
    issueCreatedAt: "2026-12-14T10:02:00Z",
    eventCreatedAt: "2026-12-14T10:02:05Z",
  })];
  now = new Date("2026-12-14T10:05:00Z");
  const outcome = await pollRepoEvents(otherApi, { repo: other }, switched.cursor, {});
  assert.equal(outcome.events.length, 1);
  assert.equal(outcome.events[0].data.number, 42);
});

test("#352: the filter reason is logged for traceability", async () => {
  let feed: Array<Record<string, unknown>> = [baselineAnchor("2026-12-14T16:00:00Z")];
  let now = new Date("2026-12-14T16:00:00Z");
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(feed) },
    pullsRoute([]),
  ], () => now);
  const activated = await pollRepoEvents(api, { repo: REPO }, null, {});
  feed = [issueOpenedEvent({
    id: "23415934093",
    issueNumber: 5367,
    issueCreatedAt: "2026-12-14T15:06:31Z",
    eventCreatedAt: "2026-12-14T16:17:40Z",
  })];
  now = new Date("2026-12-14T16:20:00Z");
  const lines: string[] = [];
  await pollRepoEvents(api, { repo: REPO }, activated.cursor, { log: (message) => lines.push(message) });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /reason=created_before_activation/);
  assert.match(lines[0], /issue=5367/);
  assert.match(lines[0], /event=23415934093/);
});

// --- #390: saturated repository window with no overlap reports possible gap ---

function gapFeedEvent(id: string): Record<string, unknown> {
  return repoEvent(id, {
    payload: { action: "opened", issue: { number: Number(id), title: `issue ${id}` } },
  });
}

function pagedEventsApi(
  pages: Array<Array<Record<string, unknown>>>,
  counts?: { events: number },
): ReturnType<typeof createFakeApi> {
  return createFakeApi([
    ...pages.map((page, index) => ({
      match: (url: string) => url.includes(`/repos/${REPO}/events`)
        && Number(new URL(url).searchParams.get("page") ?? "1") === index + 1,
      respond: () => {
        if (counts) counts.events += 1;
        return jsonResponse(page);
      },
    })),
    {
      match: (url) => url.includes(`/repos/${REPO}/events`),
      respond: () => {
        if (counts) counts.events += 1;
        return jsonResponse([]);
      },
    },
    pullsRoute([]),
  ]);
}

/**
 * 320 upstream events with GitHub's 300-item visible window: only the newest
 * three 100-item pages are reachable, mirroring the S4-A acceptance feed.
 */
function cappedFeedEvents(): Array<Array<Record<string, unknown>>> {
  const all = Array.from({ length: 320 }, (_, index) => gapFeedEvent(String(1000 + index)));
  return [all.slice(0, 100), all.slice(100, 200), all.slice(200, 300)];
}

async function baselineCursorFor(feed: Array<Record<string, unknown>>): Promise<string> {
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(feed) },
    pullsRoute([]),
  ]);
  const baseline = await pollRepoEvents(api, { repo: REPO }, null, {});
  assert.deepEqual(baseline.events, []);
  assert.ok(typeof baseline.cursor === "string");
  return baseline.cursor as string;
}

function isGapDiagnostic(event: { eventId: string; data: Record<string, unknown> }): boolean {
  return event.data.synthetic === true && event.data.reason === "repository_window_no_overlap";
}

test("#390: saturated window with no overlap delivers the 300 business events plus one gap diagnostic", async () => {
  const cursor = await baselineCursorFor([gapFeedEvent("100")]);
  const pages = cappedFeedEvents();
  const api = pagedEventsApi(pages);

  const business: string[] = [];
  const diagnostics: Array<{ eventId: string; data: Record<string, unknown> }> = [];
  let current = cursor;
  let hasMore = true;
  let polls = 0;
  while (hasMore) {
    const outcome = await pollRepoEvents(api, { repo: REPO }, current, {});
    polls += 1;
    assert.ok(outcome.events.length <= 50, `poll ${polls} exceeded the default maxEvents budget`);
    for (const event of outcome.events) {
      if (isGapDiagnostic(event)) {
        diagnostics.push(event);
      } else {
        business.push(event.eventId);
      }
    }
    current = outcome.cursor as string;
    hasMore = outcome.hasMore;
    assert.ok(polls < 20, "saturated gap drain did not converge");
  }

  assert.equal(business.length, 300);
  assert.equal(new Set(business).size, 300);
  assert.equal(diagnostics.length, 1);
  const [diagnostic] = diagnostics;
  assert.equal(diagnostic.data.possibleGap, true);
  assert.equal(diagnostic.data.synthetic, true);
  assert.equal(diagnostic.data.reason, "repository_window_no_overlap");
  assert.equal(diagnostic.data.eventType, "RepoEventsGap");
  assert.equal(diagnostic.eventId, `github:${REPO}:repo-gap:repository_window_no_overlap:1000`);
  const meta = (diagnostic as { _meta?: Record<string, { subject?: string; wakeClass?: string }> })._meta?.["io.holon.inbox"];
  assert.equal(meta?.subject, `repo:${REPO}`);
  assert.equal(meta?.wakeClass, "immediate");
  const state = decodeCursorJson(current);
  assert.ok((state.seenEventIds as string[]).includes("1299"));
});

test("#390: first baseline, unsaturated scans and any overlapping ID do not report a gap", async () => {
  // First poll over a saturated window establishes the baseline silently.
  const saturatedApi = pagedEventsApi(cappedFeedEvents());
  const baseline = await pollRepoEvents(saturatedApi, { repo: REPO }, null, {});
  assert.deepEqual(baseline.events, []);
  assert.equal(decodeCursorJson(baseline.cursor).gapAnchor, undefined);
  // Re-polling the same window overlaps the committed IDs: no diagnostic.
  const same = await pollRepoEvents(saturatedApi, { repo: REPO }, baseline.cursor, {});
  assert.deepEqual(same.events, []);

  // Unsaturated scan (a short page ends the window): no diagnostic.
  const shortCursor = await baselineCursorFor([gapFeedEvent("100")]);
  const shortApi = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse([gapFeedEvent("101"), gapFeedEvent("102")]) },
    pullsRoute([]),
  ]);
  const short = await pollRepoEvents(shortApi, { repo: REPO }, shortCursor, {});
  assert.equal(short.events.length, 2);
  assert.equal(short.events.every((event) => !isGapDiagnostic(event)), true);

  // One overlapping ID is enough, even when it is only visible before the
  // business eventTypes filter drops it.
  const pages = cappedFeedEvents();
  const overlapApi = pagedEventsApi(pages);
  const overlapCursor = encodeCursorJson({
    v: 2, kind: "repo.events", repo: REPO,
    seenEventIds: ["1050"], pullsWatermark: "2026-12-02T11:00:00Z",
  });
  const filtered = await pollRepoEvents(overlapApi, { repo: REPO, eventTypes: ["PullRequestEvent"] }, overlapCursor, {});
  assert.deepEqual(filtered.events, []);

  const overlap = await pollRepoEvents(overlapApi, { repo: REPO }, overlapCursor, { maxEvents: 20 });
  assert.equal(overlap.events.every((event) => !isGapDiagnostic(event)), true);
  assert.ok(overlap.events.length > 0);

  // A v1 cursor's anchor is the comparable baseline ID.
  const v1Overlap = encodeCursorJson({
    v: 1, kind: "repo.events", lastEventId: "1050", pullsWatermark: "2026-12-02T11:00:00Z",
  });
  const anchorOverlap = await pollRepoEvents(pagedEventsApi(pages), { repo: REPO }, v1Overlap, { maxEvents: 20 });
  assert.equal(anchorOverlap.events.every((event) => !isGapDiagnostic(event)), true);
});

test("#390: a v1 cursor without a usable anchor has no comparable baseline and reports no gap", async () => {
  const legacy = encodeCursorJson({ v: 1, kind: "repo.events", pullsWatermark: "2026-12-02T11:00:00Z" });
  const outcome = await pollRepoEvents(pagedEventsApi(cappedFeedEvents()), { repo: REPO }, legacy, { maxEvents: 10 });
  assert.equal(outcome.events.every((event) => !isGapDiagnostic(event)), true);
  assert.equal(outcome.events.length, 10);
});

test("#390: an upstream failure stays a failure, reports no gap and does not advance the cursor", async () => {
  const cursor = await baselineCursorFor([gapFeedEvent("100")]);
  const failing = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse({ message: "boom" }, 500) },
    pullsRoute([]),
  ]);
  await assert.rejects(() => pollRepoEvents(failing, { repo: REPO }, cursor, {}), /boom/);

  // Retrying the unchanged cursor still detects the gap once the feed is readable.
  const recovered = await pollRepoEvents(pagedEventsApi(cappedFeedEvents()), { repo: REPO }, cursor, { maxEvents: 50 });
  assert.equal(recovered.events.filter(isGapDiagnostic).length, 1);
});

test("#390: maxEvents=1 drains the saturated window without ever exceeding the budget", async () => {
  const cursor = await baselineCursorFor([gapFeedEvent("100")]);
  const api = pagedEventsApi(cappedFeedEvents());
  let current = cursor;
  const business: string[] = [];
  let diagnosticId: string | undefined;
  let first = true;
  for (let polls = 0; polls < 400; polls += 1) {
    const outcome = await pollRepoEvents(api, { repo: REPO }, current, { maxEvents: 1 });
    assert.ok(outcome.events.length <= 1, `poll ${polls + 1} exceeded maxEvents=1`);
    for (const event of outcome.events) {
      if (isGapDiagnostic(event)) {
        assert.equal(diagnosticId, undefined);
        diagnosticId = event.eventId;
      } else {
        business.push(event.eventId);
      }
    }
    if (first) {
      // The diagnostic alone must not checkpoint undelivered business events.
      const seen = decodeCursorJson(outcome.cursor).seenEventIds as string[];
      assert.deepEqual(seen, ["100"]);
      assert.equal(decodeCursorJson(outcome.cursor).gapAnchor, "1000");
      first = false;
    }
    current = outcome.cursor as string;
    if (!outcome.hasMore) break;
  }

  assert.equal(business.length, 300);
  assert.equal(new Set(business).size, 300);
  assert.ok(diagnosticId);
  assert.equal(decodeCursorJson(current).seenEventIds instanceof Array, true);
  assert.equal((decodeCursorJson(current).seenEventIds as string[]).length, 301);
});

test("#390: gap event IDs are stable across retries and the committed window is not re-enqueued", async () => {
  const cursor = await baselineCursorFor([gapFeedEvent("100")]);
  const api = pagedEventsApi(cappedFeedEvents());
  const first = await pollRepoEvents(api, { repo: REPO }, cursor, { maxEvents: 200 });
  const firstDiag = first.events.find(isGapDiagnostic);
  assert.ok(firstDiag);
  // The gap diagnostic took one slot, so the shared /pulls compensation
  // budget was exhausted on this poll.
  assert.equal(first.hasMore, true);
  // Same cursor, same upstream window: replay yields identical IDs.
  const retry = await pollRepoEvents(api, { repo: REPO }, cursor, { maxEvents: 200 });
  assert.deepEqual(retry.events.map((event) => event.eventId), first.events.map((event) => event.eventId));

  const business = first.events.filter((event) => !isGapDiagnostic(event)).map((event) => event.eventId);
  assert.equal(business.length, 199);
  // Committing the diagnostic cursor and re-polling the same window delivers
  // only the remaining business events, never the diagnostic again.
  const second = await pollRepoEvents(api, { repo: REPO }, first.cursor, { maxEvents: 200 });
  assert.equal(second.events.some(isGapDiagnostic), false);
  assert.equal(second.events.length, 101);
  assert.equal(new Set([...business, ...second.events.map((event) => event.eventId)]).size, 300);
  const settled = await pollRepoEvents(api, { repo: REPO }, second.cursor, { maxEvents: 200 });
  assert.deepEqual(settled.events, []);
  assert.equal(settled.hasMore, false);
});

test("#390: two cursors sharing one cached window produce independent gap results", async () => {
  const counts = { events: 0 };
  const api = pagedEventsApi(cappedFeedEvents(), counts);
  const overlapCursor = encodeCursorJson({
    v: 2, kind: "repo.events", repo: REPO,
    seenEventIds: ["1050"], pullsWatermark: "2026-12-02T11:00:00Z",
  });
  const gapCursor = encodeCursorJson({
    v: 2, kind: "repo.events", repo: REPO,
    seenEventIds: ["100"], pullsWatermark: "2026-12-02T11:00:00Z",
  });
  const withOverlap = await pollRepoEvents(api, { repo: REPO }, overlapCursor, { maxEvents: 5 });
  const withoutOverlap = await pollRepoEvents(api, { repo: REPO }, gapCursor, { maxEvents: 5 });
  assert.equal(withOverlap.events.some(isGapDiagnostic), false);
  assert.equal(withoutOverlap.events.some(isGapDiagnostic), true);
  // Three feed pages were fetched once and served to both polls.
  assert.equal(counts.events, 3);
});
