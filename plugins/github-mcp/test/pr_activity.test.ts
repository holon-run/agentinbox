import { createFakeApi, decodeCursorJson, jsonResponse, pullRequest, repoEvent, test, assert } from "./helpers";
import { pollPrActivity } from "../src/pr_activity";

const REPO = "example/playground";

function eventsRoute(events: Array<Record<string, unknown>>) {
  return { match: (url: string) => url.includes(`/repos/${REPO}/events`), respond: () => jsonResponse(events) };
}

function pullRoute(pull: Record<string, unknown>) {
  return { match: (url: string) => url.endsWith(`/pulls/55`), respond: () => jsonResponse(pull) };
}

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
  assert.equal(state.lastEventId, "100");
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
    JSON.stringify({ v: 1, kind: "pr.activity", lastEventId: "200", baselineDone: true, terminalFingerprint: undefined }),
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
  assert.equal(decodeCursorJson(outcome.cursor).lastEventId, "202");
});

test("closed PR adds lifecycle.terminal to the feed closed event and a one-shot safety net", async () => {
  const cursor = Buffer.from(
    JSON.stringify({ v: 1, kind: "pr.activity", lastEventId: "300", baselineDone: true }),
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
    createFakeApi([pullRoute(closedPull), eventsRoute([])]),
    { repo: REPO, number: 55 },
    outcome.cursor,
    {},
  );
  assert.deepEqual(again.events, []);
});

test("missing number or malformed repo fails", async () => {
  const api = createFakeApi([]);
  await assert.rejects(() => pollPrActivity(api, { repo: REPO }, null, {}), /number/);
  await assert.rejects(() => pollPrActivity(api, { repo: "bad" }, null, {}), /owner\/name/);
});
