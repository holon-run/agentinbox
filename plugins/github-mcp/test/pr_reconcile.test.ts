import { GithubApi } from "../src/github_api";
import { pollPrActivity } from "../src/pr_activity";
import { handleRpcMessage } from "../src/server";
import { assert, decodeCursorJson, jsonResponse, pullRequest, repoEvent, test } from "./helpers";

const REPO = "example/playground";
const args = { repo: REPO, number: 55 };
const baselineAt = "2026-12-02T12:00:00Z";
const created = "2026-12-02T12:01:00Z";

function fixture() {
  const state = {
    now: baselineAt,
    feed: [] as Record<string, unknown>[],
    inline: [] as Record<string, unknown>[],
    comments: [] as Record<string, unknown>[],
    reviews: [] as Record<string, unknown>[],
    close: false,
    inlineStatus: 200,
    requests: [] as string[],
  };
  const api = () => new GithubApi({
    baseUrl: "https://api.github.test", token: null, now: () => new Date(state.now),
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      const page = Number(url.searchParams.get("page") ?? 1);
      state.requests.push(`${url.pathname}?${page}`);
      const limit = Number(url.searchParams.get("per_page") ?? 100);
      const slice = (rows: Record<string, unknown>[]) => rows.slice((page - 1) * limit, page * limit);
      switch (url.pathname) {
        case `/repos/${REPO}/events`:
          assert.ok(page <= 3, "the repository event feed must not use a fourth page");
          return jsonResponse(slice(state.feed));
        case `/repos/${REPO}/pulls/55`:
          return jsonResponse(pullRequest({
            updated_at: baselineAt,
            ...(state.close ? { state: "closed", merged: true, closed_at: created } : {}),
          }));
        case `/repos/${REPO}/issues/55/comments`:
          return jsonResponse(slice(state.comments));
        case `/repos/${REPO}/pulls/55/reviews`:
          return jsonResponse(slice(state.reviews));
        case `/repos/${REPO}/pulls/55/comments`:
          if (state.inlineStatus !== 200) {
            return new Response('{"message":"try again"}', { status: state.inlineStatus, headers: { "retry-after": "15" } });
          }
          assert.equal(url.searchParams.get("since"), new Date(baselineAt).toISOString());
          return jsonResponse(slice(state.inline));
        default:
          return jsonResponse({ message: "unexpected route" }, 404);
      }
    },
  });
  return {
    state, api,
    poll: (cursor: string | null, maxEvents?: number, extraArgs = {}) => pollPrActivity(api(), { ...args, ...extraArgs }, cursor, { maxEvents }),
  };
}

function rawInline(number?: number, url?: string) {
  return repoEvent("1", {
    type: "PullRequestReviewCommentEvent", created_at: created,
    payload: {
      action: "created",
      comment: { id: 99, body: "inline", ...(url ? { pull_request_url: url } : {}) },
      ...(number === undefined ? {} : { pull_request: { number } }),
    },
  });
}

function pushes(count: number) {
  return Array.from({ length: count }, (_, n) =>
    repoEvent(String(1000 + n), { type: "PushEvent", created_at: created, payload: {} }));
}

test("#336: REST recovery distinguishes conversation, review and inline comment summaries", async () => {
  const f = fixture();
  const baseline = await f.poll(null);
  f.state.now = created;
  f.state.comments = [{ id: 7691945324, user: { login: "jolestar" }, created_at: created }];
  f.state.reviews = [{ id: 8, state: "APPROVED", submitted_at: created }];
  f.state.inline = [{ id: 9, created_at: created }];
  const { events } = await f.poll(baseline.cursor);
  assert.deepEqual(events.map((event) => event._meta?.["io.holon.inbox"]?.summary), [
    "jolestar created a comment on PR #55",
    "submitted a review on PR #55",
    "created an inline comment on PR #55",
  ]);
  assert.equal(events[0].data.commentId, 7691945324);
  assert.equal(events[0]._meta?.["io.holon.inbox"]?.groupKey, `repo:${REPO}:pr:55:comments`);
});

test("#314: a raw review comment at position 300 is delivered and not duplicated by REST", async () => {
  const f = fixture();
  const baseline = await f.poll(null);
  f.state.now = created;
  f.state.feed = [...pushes(299), rawInline(55)];
  f.state.inline = [{ id: 99, body: "inline", created_at: created }];
  const result = await f.poll(baseline.cursor);
  assert.deepEqual(result.events.filter(({ data }) => data.commentId).map(({ eventId }) => eventId), [`github:${REPO}:event:1`]);
  assert.deepEqual((await f.poll(result.cursor)).events, []);
});

test("#314: a comment at position 301 is recovered, history is not replayed, and late raw does not duplicate it", async () => {
  const f = fixture();
  const baseline = await f.poll(null);
  f.state.now = created;
  f.state.feed = [...pushes(300), rawInline(55)];
  f.state.inline = [
    { id: 98, body: "history edited later", created_at: "2026-12-02T11:59:59Z", updated_at: created },
    { id: 99, body: "inline", created_at: created },
  ];
  const result = await f.poll(baseline.cursor);
  assert.deepEqual(result.events.map(({ data }) => data.reason), [
    "pr_activity_reconciliation", "repository_window_no_overlap",
  ]);
  assert.deepEqual(result.events.filter(({ data }) => data.commentId).map(({ data }) => data.commentId), [99]);
  f.state.feed = [...pushes(299), rawInline(55)];
  assert.deepEqual((await f.poll(result.cursor)).events, []);
});

test("only explicitly known comment creation IDs change wake hints, including REST recovery", async () => {
  const f = fixture();
  const configured = { ownIssueCommentIds: [99], ownReviewCommentIds: [200] };
  const baseline = await f.poll(null);
  // #376: the cursor is scoped to the full argument set, so the filtered
  // subscription needs its own baseline (taken at the same instant).
  const filteredBaseline = await f.poll(null, undefined, configured);
  f.state.now = created;
  const issueEvent = (id: string, commentId: number | undefined, action = "created") =>
    repoEvent(id, {
      type: "IssueCommentEvent", created_at: created, actor: { login: "shared" },
      payload: {
        action, issue: { number: 55, pull_request: {} },
        comment: { id: commentId, body: "conversation", user: { login: "shared" } },
      },
    });
  f.state.feed = [issueEvent("2", 99), issueEvent("3", 100), issueEvent("4", 99, "edited"), issueEvent("5", undefined)];
  f.state.inline = [
    { id: 99, body: "different comment namespace", user: { login: "shared" }, created_at: created },
    { id: 200, body: "known review reply", user: { login: "shared" }, created_at: created },
  ];
  const [normal, filtered] = await Promise.all([f.poll(baseline.cursor), f.poll(filteredBaseline.cursor, undefined, configured)]);
  const changed: string[] = [];
  assert.deepEqual(filtered.events.map((event) => {
    const meta = event._meta?.["io.holon.inbox"];
    if (meta?.wakeClass !== "record_only") return event;
    changed.push(`${event.data.eventType}:${event.data.commentId}:${event.data.action}`);
    return { ...event, _meta: { ...event._meta, "io.holon.inbox": { ...meta, wakeClass: "windowed" } } };
  }), normal.events);
  assert.deepEqual(changed.sort(), ["IssueCommentEvent:99:created", "PullRequestReviewCommentEvent:200:created"]);
  const { scope: _filteredScope, ...filteredState } = decodeCursorJson(filtered.cursor);
  const { scope: _normalScope, ...normalState } = decodeCursorJson(normal.cursor);
  assert.deepEqual(filteredState, normalState);
  f.state.feed.push(rawInline(55));
  assert.deepEqual((await f.poll(filtered.cursor, undefined, configured)).events, []);
});

test("#314: a missing overlap reports uncertainty even if REST has not indexed the comment yet", async () => {
  const f = fixture();
  const baseline = await f.poll(null);
  f.state.now = created;
  f.state.feed = pushes(300);
  const gap = await f.poll(baseline.cursor);
  assert.deepEqual(gap.events.map(({ data }) => [data.reason, data.possibleGap]), [["repository_window_no_overlap", true]]);
  f.state.inline = [{ id: 99, created_at: created }];
  assert.deepEqual((await f.poll(gap.cursor)).events, []);
  f.state.now = "2026-12-02T12:03:00Z";
  const recovered = await f.poll(gap.cursor);
  assert.deepEqual(recovered.events.map(({ data }) => [data.reason, data.commentId]), [["pr_activity_reconciliation", 99]]);
});

test("#314: a temporarily unattributed ID remains retryable across calls; another repo's URL is not accepted", async () => {
  const f = fixture();
  const baseline = await f.poll(null);
  f.state.now = created;
  f.state.feed = [rawInline(), { ...rawInline(undefined, "https://api.github.test/repos/other/repo/pulls/55"), id: "2" }];
  const first = await f.poll(baseline.cursor);
  assert.deepEqual(first.events, []);
  const cursor = decodeCursorJson(first.cursor);
  assert.deepEqual(cursor.pending, { 1: Date.parse(created) });
  assert.deepEqual(cursor.seenEventIds, ["2"]);
  f.state.feed = [rawInline(undefined, `https://api.github.test/repos/${REPO}/pulls/55`)];
  const second = await f.poll(first.cursor);
  assert.deepEqual(second.events.map(({ data }) => data.number), [55]);
  assert.equal(second.events[0]._meta?.["io.holon.inbox"]?.groupKey, `repo:${REPO}:pr:55:review_comments`);
  assert.deepEqual((await f.poll(second.cursor)).events, []);
});

test("#314: attribution expiry is reported once, not treated as an empty poll", async () => {
  const f = fixture();
  const baseline = await f.poll(null);
  f.state.now = created;
  f.state.feed = [rawInline()];
  const first = await f.poll(baseline.cursor);
  f.state.now = "2026-12-02T12:06:01Z";
  const expired = await f.poll(first.cursor);
  assert.equal(expired.events[0].data.reason, "pr_attribution_expired");
  assert.equal(expired.events[0].data.possibleGap, true);
  assert.deepEqual((await f.poll(expired.cursor)).events, []);
});

test("#314: page and delivery budgets resume across API instances and rate limits; terminal drains last", async () => {
  const f = fixture();
  const baseline = await f.poll(null);
  f.state.now = created;
  f.state.close = true;
  f.state.comments = [{ id: 99, body: "conversation", created_at: created }];
  f.state.reviews = [
    { id: 99, body: "review", state: "APPROVED", submitted_at: created },
    { id: 100, body: "draft", state: "PENDING" },
  ];
  f.state.inline = [
    ...Array.from({ length: 100 }, (_, id) => ({ id: 1000 + id, created_at: "2026-12-02T11:59:59Z" })),
    { id: 99, body: "inline", created_at: created },
  ];
  const first = await f.poll(baseline.cursor, 1);
  assert.deepEqual(first.events.map(({ data }) => data.eventType), ["IssueCommentEvent"]);
  assert.equal(first.hasMore, true);
  const api = f.api();
  const pollNext = () => handleRpcMessage({
    jsonrpc: "2.0", id: 1, method: "events/poll",
    params: { name: "github.pr.activity", arguments: args, cursor: first.cursor, maxEvents: 1 },
  }, { api });
  f.state.inlineStatus = 503;
  const unavailable = await pollNext();
  assert.equal(unavailable?.error?.code, -32001);
  assert.deepEqual(unavailable?.error?.data, {
    reason: "activity_reconciliation_failed", resource: "review-comments", page: 1, possibleGap: true,
    status: 503, retryAfterMs: 15_000,
  });
  assert.equal(unavailable?.result, undefined);
  f.state.inlineStatus = 429;
  const limited = await pollNext();
  const retryAt = new Date(Date.parse(created) + 15_000).toISOString();
  assert.deepEqual(limited?.error?.data, {
    kind: "github_rate_limited", status: 429, retryAt, retryAfterMs: 15_000,
  });
  assert.equal(limited?.result, undefined);
  f.state.inlineStatus = 200;
  const readsDuringCooldown = f.state.requests.length;
  assert.deepEqual((await pollNext())?.error?.data, limited?.error?.data);
  assert.equal(f.state.requests.length, readsDuringCooldown);
  f.state.now = retryAt;
  const second = await pollPrActivity(api, args, first.cursor, { maxEvents: 1 });
  assert.deepEqual(second.events.map(({ data }) => data.eventType), ["PullRequestReviewEvent"]);
  const third = await f.poll(second.cursor, 1);
  assert.deepEqual(third.events.map(({ data }) => data.eventType), ["PullRequestReviewCommentEvent"]);
  const fourth = await f.poll(third.cursor, 1);
  assert.equal(fourth.events[0].data.reason, "terminal_safety_net");
  assert.equal(fourth.events[0]._meta?.["io.holon.inbox"]?.lifecycle?.result, "merged");
  assert.equal(fourth.hasMore, false);
  assert.ok(f.state.requests.includes(`/repos/${REPO}/pulls/55/comments?2`));
});
