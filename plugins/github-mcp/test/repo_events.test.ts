import { createFakeApi, decodeCursorJson, jsonResponse, repoEvent, test, assert } from "./helpers";
import { pollRepoEvents } from "../src/repo_events";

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
  assert.equal(state.lastEventId, "101");
  assert.ok(typeof state.pullsWatermark === "string");
});

test("subsequent polls emit new events oldest-first with inbox hints", async () => {
  let feed: Array<Record<string, unknown>> = [repoEvent("101")];
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(feed) },
    pullsRoute([]),
  ]);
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
  assert.equal(state.lastEventId, "103");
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
  assert.equal(decodeCursorJson(outcome.cursor).lastEventId, "402");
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
  assert.deepEqual(state.seenPrOpened, [71, 70]);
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

test("maxEvents truncates with hasMore and keeps the cursor advanced only to the last returned id", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "repo.events", lastEventId: "800", pullsWatermark: "2026-12-02T11:00:00Z" }),
  ).toString("base64url");
  const feed = [803, 802, 801].map((id) => repoEvent(String(id)));
  const api = createFakeApi([
    { match: (url) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(feed) },
    pullsRoute([]),
  ]);
  const outcome = await pollRepoEvents(api, { repo: REPO }, cursor, { maxEvents: 2 });
  assert.equal(outcome.events.length, 2);
  assert.equal(outcome.hasMore, true);
  assert.equal(outcome.events[0].eventId.endsWith(":event:801"), true);
  // Checkpoint still advanced to the full fetch boundary: a truncated follow
  // up would re-read 803 from the feed and deliver it.
  assert.equal(decodeCursorJson(outcome.cursor).lastEventId, "803");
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
