import { readFileSync } from "node:fs";
import { githubWebInstance, pullBusinessKeys, workflowRunBusinessKeys } from "../src/business_keys";
import { pollChecksSettled } from "../src/ci_settled";
import type { PluginEvent } from "../src/contract";
import { GithubApi } from "../src/github_api";
import { pollPrActivity } from "../src/pr_activity";
import { normalizeRepoEventItem, pollRepoEvents } from "../src/repo_events";
import { assert, jsonResponse, test, workflowRun } from "./helpers";

const vectors = JSON.parse(readFileSync(`${__dirname}/fixtures/business_keys_v1.json`, "utf8"));
const repo = "example/playground";
const args = { repo, number: 7 };
const baseline = "2026-12-02T12:00:00Z";
const happened = "2026-12-02T12:01:00Z";
const pr = {
  number: 7, state: "open", created_at: happened, updated_at: happened,
  base: { repo: { id: 42 } }, head: { repo: { id: 101 }, sha: "abcdef1234567890" },
};
const reviewComment = { id: 99, created_at: happened, body: "edited text does not define identity" };
const rawOpened = {
  id: "501", type: "PullRequestEvent", repo: { id: 42 }, created_at: happened,
  payload: { action: "opened", pull_request: pr },
};
const rawComment = {
  id: "502", type: "PullRequestReviewCommentEvent", repo: { id: 42 }, created_at: happened,
  payload: { action: "created", pull_request: { number: 7 }, comment: reviewComment },
};

function keys({ entityKey, operationKey }: PluginEvent) {
  return { ...(entityKey !== undefined ? { entityKey } : {}), ...(operationKey !== undefined ? { operationKey } : {}) };
}

function fixture() {
  const state = {
    now: Date.parse(baseline), feed: [] as Record<string, unknown>[], pulls: [] as Record<string, unknown>[],
    inline: [] as Record<string, unknown>[], runs: [workflowRun()],
  };
  const api = new GithubApi({
    baseUrl: "https://api.github.com", token: null, now: () => new Date(state.now),
    fetchImpl: async (input) => {
      switch (new URL(String(input)).pathname) {
        case `/repos/${repo}/events`: return jsonResponse(state.feed);
        case `/repos/${repo}/pulls`: return jsonResponse(state.pulls);
        case `/repos/${repo}/pulls/7`: {
          const at = new Date(state.now).toISOString().replace(".000Z", "Z");
          return jsonResponse({ ...pr, created_at: baseline, updated_at: at });
        }
        case `/repos/${repo}/pulls/7/comments`: return jsonResponse(state.inline);
        case `/repos/${repo}/pulls/7/reviews`:
        case `/repos/${repo}/issues/7/comments`: return jsonResponse([]);
        case `/repos/${repo}/actions/runs`: return jsonResponse({ workflow_runs: state.runs });
        default: throw new Error("unexpected lookup from business key generation");
      }
    },
  });
  // Model separate poll ticks so each changed upstream snapshot outlives the read cache.
  const nextTick = () => { state.now += 60_000; };
  return { state, api, nextTick };
}

test("#316: feed and pulls compensation correlate without sharing eventId or cursor", async () => {
  const f = fixture();
  f.state.feed = [{ id: "500", type: "PushEvent", repo: { id: 42 }, created_at: baseline, payload: {} }];
  const [feed, repair] = await Promise.all([
    pollRepoEvents(f.api, { repo, compensatePrOpened: false }, null, {}),
    pollRepoEvents(f.api, { repo }, null, {}),
  ]);
  f.nextTick();
  f.state.pulls = [pr];
  const compensated = await pollRepoEvents(f.api, { repo }, repair.cursor, {});
  f.nextTick();
  f.state.feed = [rawOpened];
  const raw = await pollRepoEvents(f.api, { repo, compensatePrOpened: false }, feed.cursor, {});
  assert.deepEqual(raw.events.map(keys), [vectors.pullOpened]);
  assert.deepEqual(compensated.events.map(keys), [vectors.pullOpened]);
  assert.equal(raw.events[0].eventId, `github:${repo}:event:501`);
  assert.equal(compensated.events[0].eventId, `github:${repo}:pr_opened:7`);
  assert.deepEqual((await pollRepoEvents(f.api, { repo }, compensated.cursor, {})).events, []);
});

test("#316: repo feed, PR feed and resource compensation deliver the same review comment operation", async () => {
  const f = fixture();
  const repoArgs = { repo, compensatePrOpened: false };
  const [repoBaseline, prBaseline] = await Promise.all([
    pollRepoEvents(f.api, repoArgs, null, {}),
    pollPrActivity(f.api, args, null, {}),
  ]);
  assert.deepEqual(prBaseline.events.map(keys), [{ entityKey: vectors.pullOpened.entityKey }]);
  f.nextTick();
  f.state.feed = [rawComment];
  const [repoPoll, prPoll, replay] = await Promise.all([
    pollRepoEvents(f.api, repoArgs, repoBaseline.cursor, {}),
    pollPrActivity(f.api, args, prBaseline.cursor, {}),
    pollPrActivity(f.api, args, prBaseline.cursor, {}),
  ]);
  f.nextTick();
  f.state.feed = [];
  f.state.inline = [reviewComment];
  const repair = await pollPrActivity(f.api, args, prBaseline.cursor, {});
  for (const result of [repoPoll, prPoll, replay, repair]) {
    assert.deepEqual(result.events.map(keys), [vectors.reviewCommentCreated]);
  }
  assert.equal(repoPoll.events[0].eventId, `github:${repo}:event:502`);
  assert.equal(prPoll.events[0].eventId, `github:${repo}:event:502`);
  assert.equal(repair.events[0].eventId, `github:${repo}:pr:7:review-comments:99`);
  f.nextTick();
  f.state.feed = [rawComment];
  assert.deepEqual((await pollPrActivity(f.api, args, repair.cursor, {})).events, []);
});

test("#316: missing or malformed identity downgrades without dropping events; edits never borrow creation revisions", () => {
  const options = { instance: "github.com" };
  for (const id of [undefined, 0, Number.MAX_SAFE_INTEGER + 1, "repo:42", "42\n"]) {
    const raw = normalizeRepoEventItem(repo, { ...rawComment, repo: { id } }, options)!;
    assert.equal(raw.eventId, `github:${repo}:event:502`);
    assert.deepEqual(keys(raw), {});
  }
  for (const id of ["503", "504"]) {
    const edit = normalizeRepoEventItem(repo, { ...rawComment, id, payload: { ...rawComment.payload, action: "edited" } }, options)!;
    assert.equal(edit.eventId, `github:${repo}:event:${id}`);
    assert.deepEqual(keys(edit), vectors.reviewCommentEditedWithoutRevision);
  }
  const noCommentId = normalizeRepoEventItem(repo, { ...rawComment, payload: { ...rawComment.payload, comment: {} } }, options)!;
  assert.deepEqual(keys(noCommentId), {});
  const urlOnly = normalizeRepoEventItem(repo, {
    ...rawOpened, payload: { action: "opened", pull_request: { html_url: `https://github.com/${repo}/pull/7` } },
  }, options)!;
  assert.deepEqual(keys(urlOnly), {});
  const reopened = normalizeRepoEventItem(repo, { ...rawOpened, payload: { ...rawOpened.payload, action: "reopened" } }, options)!;
  assert.deepEqual(keys(reopened), { entityKey: vectors.pullOpened.entityKey });
  const differentComment = normalizeRepoEventItem(repo, {
    ...rawComment, payload: { ...rawComment.payload, comment: { ...reviewComment, id: 100 } },
  }, options)!;
  assert.notEqual(differentComment.operationKey, vectors.reviewCommentCreated.operationKey);
});

test("#316: instance and immutable repo ID bound correlation, and limits are measured on encoded keys", () => {
  assert.equal(githubWebInstance("https://API.GITHUB.COM:443"), "github.com");
  assert.equal(githubWebInstance("https://api.example.ghe.com"), "example.ghe.com");
  const enterprise = githubWebInstance("https://GIT.Example.test:8443/api/v3/");
  assert.deepEqual(pullBusinessKeys(enterprise, 42, 7, true), {
    entityKey: "v1:github:git.example.test%3A8443:42:pr:7",
    operationKey: "v1:github:git.example.test%3A8443:42:pr:7:opened:1",
  });
  for (const url of ["https://user:example@git.example.test/api/v3", "https://git.example.test/api/v3?token=example", "https://unknown.example", "ftp://api.github.com"]) {
    assert.deepEqual(pullBusinessKeys(githubWebInstance(url), 42, 7, true), {});
  }
  assert.deepEqual(pullBusinessKeys("github.com", "00042", "007", true), vectors.pullOpened);
  assert.notEqual(pullBusinessKeys("github.com", 43, 7, true).operationKey, vectors.pullOpened.operationKey);
  const renamed = normalizeRepoEventItem("new-owner/new-name", rawOpened, { instance: "github.com" })!;
  assert.deepEqual(keys(renamed), vectors.pullOpened);
  const scope = "9".repeat(512 - "v1:github:github.com::pr:7".length);
  const long = pullBusinessKeys("github.com", scope, 7, true);
  assert.equal(long.entityKey?.length, 512);
  assert.equal(long.operationKey, undefined);
  assert.deepEqual(pullBusinessKeys("github.com", `${scope}9`, 7, true), {});
});

test("#316: individual CI runs separate attempts; aggregate check events get only the PR entity", async () => {
  assert.deepEqual(workflowRunBusinessKeys("github.com", 42, workflowRun()), vectors.workflowRunAttempt1);
  const rerun = workflowRun({ run_attempt: 2 });
  assert.deepEqual(workflowRunBusinessKeys("github.com", 42, rerun), vectors.workflowRunAttempt2);
  assert.deepEqual(workflowRunBusinessKeys("github.com", 42, workflowRun({ run_attempt: undefined })), {
    entityKey: vectors.workflowRunAttempt1.entityKey,
  });
  const f = fixture();
  const ciArgs = { ...args, expectedWorkflowIds: [77] };
  const first = await pollChecksSettled(f.api, ciArgs, null, {});
  f.nextTick();
  f.state.runs = [rerun];
  const second = await pollChecksSettled(f.api, ciArgs, first.cursor, {});
  assert.deepEqual(first.events.map(keys), [{ entityKey: vectors.pullOpened.entityKey }]);
  assert.deepEqual(second.events.map(keys), [{ entityKey: vectors.pullOpened.entityKey }]);
  assert.notEqual(first.events[0].eventId, second.events[0].eventId);
});
