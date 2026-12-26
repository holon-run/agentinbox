import assert from "node:assert/strict";
import test from "node:test";
import { gitea } from "../src/api";
import { InvalidCursorError, poll } from "../src/events";

const activity = "gitea.pr.activity";
const checks = "gitea.pr.checks_settled";
const target = { repo: "owner/repo", number: 7 };
const at = "2026-01-02T03:04:05Z";
const later = "2026-01-02T03:04:06Z";
const comment = (id: number) => ({ id, body: "untrusted upstream text", created_at: at, user: { login: "alice" } });
const review = { id: 2, state: "APPROVED", submitted_at: later, dismissed: false };
const status = (id: number, context: string, value: string) => ({ id, context, status: value, updated_at: at });

function fixture() {
  const pull = { number: 7, state: "open", merged: false, head: { sha: "abc" }, updated_at: at };
  const lists: Record<string, unknown[]> = { "issues/7/comments": [], "pulls/7/reviews": [], "statuses/abc": [] };
  const requests: string[] = [];
  const api = {
    instance: "https://forge.example",
    async get(path: string) {
      requests.push(path);
      if (path === "/repos/owner/repo/pulls/7") return pull;
      if (path.startsWith("/repos/owner/repo/issues/7/comments")) return lists["issues/7/comments"];
      const match = /^\/repos\/owner\/repo\/(.+)\?page=(\d+)&limit=50$/.exec(path);
      assert.ok(match && lists[match[1]], `Unexpected request ${path}`);
      // Simulate an instance clamping the requested page size to one.
      const page = Number(match[2]);
      return lists[match[1]].slice(page - 1, page);
    },
  };
  return { pull, lists, api, requests };
}

test("issue comments ignore pagination and are bounded as one complete list", async () => {
  const { api, lists, requests } = fixture();
  const comments = lists["issues/7/comments"];
  comments.push(comment(1));
  const baseline = await poll(activity, target, null, 1, api);
  assert.deepEqual(requests.filter(path => path.includes("/comments")), ["/repos/owner/repo/issues/7/comments"]);
  comments.push(...Array.from({ length: 50 }, (_, i) => comment(i + 2)));
  const result = await poll(activity, target, baseline.cursor, 50, api);
  assert.equal(result.events.length, 50);
  comments.push(...Array.from({ length: 450 }, (_, i) => comment(i + 52)));
  await assert.rejects(poll(activity, target, result.cursor, 1, api), /comment limit/);
});

test("a hidden review can leave page one empty before a public review and closure", async () => {
  const { pull, api } = fixture();
  const baseline = await poll(activity, target, null, 1, api);
  Object.assign(pull, { state: "closed", closed_at: later });
  const pages: string[] = [];
  const client = gitea({ GITEA_URL: api.instance }, async input => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith("/reviews")) return Response.json(await api.get(url.pathname.slice(7)));
    const page = url.searchParams.get("page")!;
    pages.push(page);
    return Response.json(page === "2" ? [review] : [], { headers: { "X-Total-Count": "2" } });
  });
  const result = await poll(activity, target, baseline.cursor, 2, client);
  assert.deepEqual(pages, ["1", "2"]);
  assert.equal(result.events[0].data.reviewId, review.id);
  assert.equal(result.events[1]._meta["io.holon.inbox"].lifecycle?.terminal, true);
});

test("activity snapshots once, then replays a bounded prefix after restart, terminal last", async () => {
  const f = fixture();
  f.lists["issues/7/comments"] = [comment(1), comment(2)];
  const baseline = await poll(activity, target, null, 1, f.api);
  assert.deepEqual(baseline.events.map(e => e.data.action), ["observed"]);
  assert.equal("entityKey" in baseline.events[0], false);
  assert.match(baseline.events[0]._meta["io.holon.inbox"].subject, /^gitea:[^:]+:owner\/repo:pr:7$/);
  assert.equal(baseline.hasMore, false);
  assert.equal(Buffer.from(baseline.cursor, "base64url").toString().includes("untrusted upstream text"), false);
  const restarted = fixture();
  restarted.lists["issues/7/comments"] = [comment(2), comment(1)];
  assert.deepEqual(await poll(activity, target, null, 1, restarted.api), baseline);
  const unchanged = await poll(activity, target, baseline.cursor, 1, restarted.api);
  assert.deepEqual(unchanged.events, []);
  assert.equal(unchanged.cursor, baseline.cursor);

  restarted.lists["issues/7/comments"].push(comment(3));
  restarted.lists["pulls/7/reviews"].push(review);
  Object.assign(restarted.pull, { state: "closed", merged: true, merged_at: later });
  const read = (cursor: string, max = 1) => poll(activity, target, cursor, max, restarted.api);
  const first = await read(baseline.cursor);
  assert.deepEqual(first, await read(baseline.cursor));
  assert.equal(first.events[0].data.commentId, 3);
  assert.equal(first.events[0].data.author, "alice");
  const second = await read(first.cursor);
  assert.equal(second.events[0].data.reviewId, review.id);
  assert.equal(second.events[0].data.state, "APPROVED");
  const third = await read(second.cursor);
  assert.deepEqual(third.events[0]._meta["io.holon.inbox"].lifecycle, {
    terminal: true, state: "closed", result: "merged",
  });
  assert.deepEqual([first, second, third].map(r => r.hasMore), [true, true, false]);
  const all = await read(baseline.cursor, 10);
  assert.deepEqual(all.events, [first.events[0], second.events[0], third.events[0]]);
  assert.equal(all.cursor, third.cursor);
  assert.deepEqual((await read(third.cursor)).events, []);
});

test("comment edits, review dismissals and head changes are distinct and replayable", async () => {
  const { api, lists, pull } = fixture();
  lists["issues/7/comments"] = [comment(2)];
  lists["pulls/7/reviews"] = [review];
  const { cursor } = await poll(activity, target, null, 10, api);
  lists["issues/7/comments"] = [{ ...comment(2), updated_at: later, body: "edited" }];
  lists["pulls/7/reviews"] = [{ ...review, dismissed: true }];
  pull.head.sha = "def";
  const page = await poll(activity, target, cursor, 10, api);
  assert.equal(page.events[0].data.body, "edited");
  assert.equal(page.events[1].data.dismissed, true);
  assert.equal(page.events[2].data.headSha, "def");
  assert.equal(new Set(page.events.map(e => e.eventId)).size, 3);
  assert.deepEqual((await poll(activity, target, page.cursor, 10, api)).events, []);
});

for (const name of [activity, checks]) {
  test(`${name}: revisiting a SHA emits a distinct transition, retries are stable`, async () => {
    const { api, lists, pull } = fixture();
    lists["statuses/abc"] = [status(1, "unit", "success")];
    lists["statuses/def"] = [status(2, "unit", "success")];
    const read = (cursor: string | null) => poll(name, target, cursor, 1, api);
    let cursor: string | null = null;
    const ids: string[] = [];
    for (const sha of ["abc", "def", "abc", "def"]) {
      pull.head.sha = sha;
      pull.updated_at = new Date(Date.parse(at) + ids.length * 1000).toISOString();
      const page = await read(cursor);
      assert.deepEqual(page.events.map(e => e.data.headSha), [sha]);
      assert.deepEqual(await read(cursor), page);
      ids.push(page.events[0].eventId);
      cursor = page.cursor;
      const unchanged = await read(cursor);
      assert.deepEqual(unchanged.events, []);
      assert.equal(unchanged.cursor, cursor);
    }
    assert.notEqual(ids[1], ids[3]);
    assert.equal(new Set(ids).size, 4);
  });
}

test("checks require a nonempty terminal set, taking the latest status per context across all pages", async () => {
  const { lists, api, pull } = fixture();
  const read = (cursor: string | null) => poll(checks, target, cursor, 1, api);
  const empty = await read(null);
  assert.deepEqual(empty.events, []);
  lists["statuses/abc"] = [status(2, "unit", "success"), status(1, "unit", "pending"), status(3, "lint", "pending")];
  const pending = await read(empty.cursor);
  assert.deepEqual(pending.events, []);
  lists["statuses/abc"].push(status(4, "lint", "failure"));
  const failed = await read(pending.cursor);
  assert.equal(failed.events[0].data.state, "failure");
  assert.equal(failed.events[0]._meta["io.holon.inbox"].lifecycle, undefined);
  lists["statuses/abc"].reverse();
  assert.deepEqual(await read(pending.cursor), failed);
  assert.deepEqual((await read(failed.cursor)).events, []);
  lists["statuses/abc"].push(status(5, "lint", "success"));
  const fixed = await read(failed.cursor);
  assert.equal(fixed.events[0].data.state, "success");
  assert.notEqual(fixed.events[0].eventId, failed.events[0].eventId);
  pull.head.sha = "def";
  lists["statuses/def"] = [status(6, "lint", "pending")];
  assert.deepEqual((await read(fixed.cursor)).events, []);
});

test("closed PRs signal terminal on initial observation for both events, without consulting CI", async () => {
  const { pull, api, requests } = fixture();
  pull.state = "closed";
  for (const name of [activity, checks]) {
    const first = await poll(name, target, null, 1, api);
    assert.deepEqual(first.events[0]._meta["io.holon.inbox"].lifecycle, {
      terminal: true, state: "closed", result: "closed",
    });
    pull.updated_at = later;
    assert.deepEqual((await poll(name, target, first.cursor, 1, api)).events, []);
  }
  assert.ok(!requests.some(r => r.includes("/statuses/")));
});

test("malformed or foreign cursors fail before I/O, and instances namespace event IDs", async () => {
  const { api, requests } = fixture();
  const first = await poll(activity, target, null, 1, api);
  const other = { ...api, instance: "https://forge.example/other" };
  assert.notEqual((await poll(activity, target, null, 1, other)).events[0].eventId, first.events[0].eventId);
  requests.length = 0;
  const { cursor } = first;
  const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString());
  for (const sequence of [-1, 0.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
    const invalid = Buffer.from(JSON.stringify({ ...parsed, sequence })).toString("base64url");
    await assert.rejects(poll(activity, target, invalid, 1, api), InvalidCursorError);
  }
  for (const bad of ["", "not-json", cursor + "=", Buffer.from(JSON.stringify({ ...parsed, seen: [1] })).toString("base64url")]) {
    await assert.rejects(poll(activity, target, bad, 1, api), InvalidCursorError);
  }
  await assert.rejects(poll(checks, target, cursor, 1, api), InvalidCursorError);
  await assert.rejects(poll(activity, target, cursor, 1, other), InvalidCursorError);
  await assert.rejects(poll(activity, { ...target, number: 8 }, cursor, 1, api), InvalidCursorError);
  await assert.rejects(poll(activity, { ...target, repo: "a/b" }, cursor, 1, api), InvalidCursorError);
  assert.deepEqual(requests, []);
});

test("upstream errors, malformed pages and excessive history never commit partial progress", async () => {
  const { api, lists, requests, pull } = fixture();
  const { cursor } = await poll(activity, target, null, 10, api);
  lists["issues/7/comments"] = [comment(1)];
  lists["pulls/7/reviews"] = [review];
  lists["statuses/abc"] = [status(1, "unit", "success")];
  const broken = {
    ...api, get(path: string) {
      if (path.includes("page=2")) throw new Error("offline fixture unavailable");
      return api.get(path);
    },
  };
  await assert.rejects(poll(activity, target, cursor, 10, broken), /fixture unavailable/);
  await assert.rejects(poll(checks, target, null, 10, broken), /fixture unavailable/);
  assert.equal((await poll(activity, target, cursor, 10, api)).events[0].data.commentId, 1);
  lists["pulls/7/reviews"] = [{}];
  await assert.rejects(poll(activity, target, cursor, 10, api), /item ID/);
  lists["statuses/abc"] = Array.from({ length: 11 }, (_, i) => status(i + 1, "unit", "success"));
  requests.length = 0;
  await assert.rejects(poll(checks, target, null, 10, api), /page limit/);
  assert.equal(requests.length, 12);
  pull.head.sha = "../other";
  await assert.rejects(poll(checks, target, null, 10, api), /head/);
  assert.equal(requests.length, 13);
});
