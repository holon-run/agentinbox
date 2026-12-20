import { pollPrActivity, prActivityCursorScope } from "../src/pr_activity";
import { pollRepoEvents } from "../src/repo_events";
import {
  assert, createFakeApi, decodeCursorJson, encodeCursorJson, jsonResponse, pullRequest, repoEvent, test,
} from "./helpers";

const REPO = "example/playground";
const REPO_ARGS = { repo: REPO, compensatePrOpened: false };
const PR_ARGS = { repo: REPO, number: 55 };
const PUSH = repoEvent("99999999999999999", {
  type: "PushEvent", payload: {}, created_at: "2026-12-02T11:00:00Z",
});

/**
 * One `opened` event per issue: GitHub opens an issue once, so a second
 * `opened` event for the same issue is a republication and is suppressed
 * (#352). Distinct issue numbers keep these feed-window tests focused on
 * the window and budget behaviour.
 */
function issueOpened(id: string, createdAt?: string): Record<string, unknown> {
  return repoEvent(id, {
    ...(createdAt ? { created_at: createdAt } : {}),
    payload: { action: "opened", issue: { number: Number(id), title: `issue ${id}` } },
  });
}

function prComment(id: string, createdAt: string) {
  return repoEvent(id, {
    type: "IssueCommentEvent",
    created_at: createdAt,
    payload: {
      action: "created",
      issue: { number: 55, title: "PR", html_url: `https://github.test/${REPO}/pull/55` },
      comment: { id: 123, body: "PR comment" },
    },
  });
}

function feedApi(
  pages: Array<Array<Record<string, unknown>>>,
  pull = pullRequest({ updated_at: "2026-12-02T11:00:00Z" }),
) {
  return createFakeApi([
    ...pages.map((page, index) => ({
      match: (url: string) => url.includes(`/repos/${REPO}/events`)
        && Number(new URL(url).searchParams.get("page") ?? "1") === index + 1,
      respond: () => jsonResponse(page),
    })),
    {
      match: (url) => url.includes(`/repos/${REPO}/events`),
      respond: () => jsonResponse([]),
    },
    { match: (url) => url.endsWith(`/repos/${REPO}/pulls/55`), respond: () => jsonResponse(pull) },
    { match: (url) => /\/(?:issues|pulls)\/55\/(?:comments|reviews)\?/.test(url), respond: () => jsonResponse([]) },
  ], () => new Date("2026-12-02T11:00:00Z"));
}

test("#300: repo initialization snapshots all pages; later known pages do not stop the scan", async () => {
  const args = { ...REPO_ARGS, perPage: 2 };
  const history = issueOpened("100", "2026-12-02T10:59:00Z");
  const baseline = await pollRepoEvents(feedApi([[PUSH, history], [issueOpened("101")]]), args, null, {});
  assert.deepEqual(baseline.events, []);
  const feed = [[PUSH, history], [issueOpened("101"), prComment("12", "2026-12-02T11:01:00Z")],
    [prComment("12", "2026-12-02T11:01:00Z"), issueOpened("11", "2026-12-02T11:01:00Z")]];
  const first = await pollRepoEvents(feedApi(feed), args, baseline.cursor, {});
  assert.deepEqual(first.events.map(({ eventId }) => eventId), [
    `github:${REPO}:event:11`, `github:${REPO}:event:12`,
  ]);

  // A later poll can expose a newly visible ID with an older timestamp.
  feed[2] = [issueOpened("5", "2026-12-02T10:58:00Z")];
  const late = await pollRepoEvents(feedApi(feed), args, first.cursor, {});
  assert.deepEqual(late.events.map(({ eventId }) => eventId), [`github:${REPO}:event:5`]);
  const repeat = await pollRepoEvents(feedApi(feed), args, late.cursor, {});
  assert.deepEqual(repeat.events, []);
  assert.equal(repeat.cursor, late.cursor);
});

test("#300: PR snapshot does not suppress newer comments with lower feed IDs", async () => {
  const baseline = await pollPrActivity(feedApi([[PUSH]]), PR_ARGS, null, {});
  assert.deepEqual(baseline.events.map((event) => event.data.action), ["observed"]);
  const feed = [[prComment("1", "2026-12-02T11:03:00Z"), PUSH]];
  const next = await pollPrActivity(feedApi(feed), PR_ARGS, baseline.cursor, {});
  assert.deepEqual(next.events.map(({ eventId }) => eventId), [`github:${REPO}:event:1`]);
  assert.equal(next.events[0].name, "github.pr.activity");
  assert.deepEqual((await pollPrActivity(feedApi(feed), PR_ARGS, next.cursor, {})).events, []);
});

test("#300: a v1 repo cursor rescans visible IDs under the delivery budget", async () => {
  const anchor = issueOpened("800", "2026-12-02T11:00:00Z");
  const cursor = encodeCursorJson({
    v: 1, kind: "repo.events", lastEventId: anchor.id, seenPrOpened: [17],
    pullsWatermark: "2026-12-02T11:00:00Z",
  });
  const feed = [[issueOpened("1", "2026-12-02T11:02:00Z"),
    issueOpened("2", "2026-12-02T11:01:00Z"), anchor]];
  const first = await pollRepoEvents(feedApi(feed), REPO_ARGS, cursor, { maxEvents: 1 });
  assert.deepEqual(first.events.map(({ eventId }) => eventId), [`github:${REPO}:event:2`]);
  assert.equal(first.hasMore, true);
  const state = decodeCursorJson(first.cursor);
  assert.equal(state.v, 2);
  assert.deepEqual(new Set(state.seenEventIds as string[]), new Set(["800", "2"]));
  assert.deepEqual(state.seenPrOpened, [17]);
  assert.equal(state.pullsWatermark, "2026-12-02T11:00:00Z");
  const next = await pollRepoEvents(feedApi(feed), REPO_ARGS, first.cursor, { maxEvents: 1 });
  assert.deepEqual(next.events.map(({ eventId }) => eventId), [`github:${REPO}:event:1`]);
  assert.equal(next.hasMore, false);
});

test("#300: a v1 PR cursor keeps existing baseline and terminal markers", async () => {
  const closedAt = "2026-12-02T11:06:00Z";
  const fingerprint = `closed:false:${closedAt}`;
  const cursor = encodeCursorJson({
    v: 1, kind: "pr.activity", scope: prActivityCursorScope({ repo: REPO, number: 55 }), lastEventId: PUSH.id, baselineDone: true, terminalFingerprint: fingerprint,
  });
  const feed = [[prComment("7", "2026-12-02T11:05:00Z"), PUSH]];
  const api = feedApi(feed, pullRequest({ state: "closed", closed_at: closedAt }));
  const next = await pollPrActivity(api, PR_ARGS, cursor, {});
  assert.deepEqual(next.events.map(({ eventId }) => eventId), [`github:${REPO}:event:7`]);
  const state = decodeCursorJson(next.cursor);
  assert.equal(state.terminalFingerprint, fingerprint);
  assert.equal(state.baselineDone, true);
  assert.equal(state.v, 3);
});

test("a PR opening beyond the budget is not marked delivered", async () => {
  const baseline = await pollRepoEvents(feedApi([[PUSH]]), REPO_ARGS, null, {});
  const opened = repoEvent("2", {
    type: "PullRequestEvent",
    created_at: "2026-12-02T11:02:00Z",
    payload: { action: "opened", pull_request: { number: 55, title: "PR" } },
  });
  const feed = [[opened, repoEvent("1", { created_at: "2026-12-02T11:01:00Z" }), PUSH]];
  const first = await pollRepoEvents(feedApi(feed), REPO_ARGS, baseline.cursor, { maxEvents: 1 });
  assert.equal(first.hasMore, true);
  assert.deepEqual(decodeCursorJson(first.cursor).seenPrOpened, []);
  const second = await pollRepoEvents(feedApi(feed), REPO_ARGS, first.cursor, { maxEvents: 1 });
  assert.deepEqual(second.events.map(({ eventId }) => eventId), [`github:${REPO}:event:2`]);
  assert.deepEqual(decodeCursorJson(second.cursor).seenPrOpened, [55]);
});

test("the cursor retains at most two windows and keeps all handled IDs in the current window", async () => {
  const poll = (base: number, cursor: string | null) => {
    const pages = Array.from({ length: 3 }, (_, page) =>
      Array.from({ length: 100 }, (_, index) => ({ ...PUSH, id: String(base + 100 * page + index) })));
    return pollRepoEvents(feedApi(pages), REPO_ARGS, cursor, {});
  };
  const first = await poll(1000, null);
  const second = await poll(2000, first.cursor);
  const third = await poll(3000, second.cursor);
  const seen = new Set(decodeCursorJson(third.cursor).seenEventIds as string[]);
  assert.equal(seen.size, 600);
  assert.equal(seen.has("1000"), false);
  assert.ok(Array.from({ length: 300 }, (_, index) => seen.has(String(3000 + index))).every(Boolean));
  assert.equal((await poll(3000, third.cursor)).cursor, third.cursor);
});
