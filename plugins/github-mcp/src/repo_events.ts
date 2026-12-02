/**
 * `github.repo.events` inbound event plane.
 *
 * Ports the AgentInbox `github_repo` source semantics as a stateless poll
 * cursor (#293 item 1):
 * - full 100-item page pull per poll, with bounded multi-page catch-up so a
 *   burst is not silently dropped between cycles (#282);
 * - PR-opened compensation via `/pulls?sort=updated` with an updated_at
 *   watermark and stable synthetic event ids (#221);
 * - event payload normalization identical in spirit to
 *   `normalizeGithubRepoEvent`, plus `_meta["io.holon.inbox"]` hints
 *   mirroring the daemon's notification grouping families.
 */

import { HolonInboxMeta, invalidParams, PluginEvent } from "./contract";
import { GithubApi, GithubApiError } from "./github_api";
import { asBoolean, asNumber, asRecord, asString, asStringArray, compareGithubEventIds, parseRepoRef, truncateText } from "./shared";

export const REPO_EVENTS_EVENT_NAME = "github.repo.events";

export const DEFAULT_REPO_EVENTS_PER_PAGE = 100;
const DEFAULT_REPO_EVENTS_POLL_INTERVAL_SECS = 30;
const MAX_PAGES_PER_POLL = 3;
const MAX_SEEN_PR_OPENED = 200;
const MAX_PULLS_PAGES_PER_POLL = 3;
const MAX_PULLS_PER_POLL = 50;

export interface RepoEventsArguments {
  repo: string;
  eventTypes?: string[];
  perPage?: number;
  /** #221 compensation enabled by default. */
  compensatePrOpened?: boolean;
  pollIntervalSecs?: number;
}

interface RepoEventsCursorState {
  v: 1;
  kind: "repo.events";
  lastEventId?: string;
  pullsWatermark?: string;
  seenPrOpened?: number[];
}

const HYDRATABLE_EVENT_TYPES = new Set(["PullRequestReviewEvent", "PullRequestReviewCommentEvent"]);

export const DEFAULT_REPO_EVENT_TYPES = [
  "IssuesEvent",
  "IssueCommentEvent",
  "PullRequestEvent",
  "PullRequestReviewEvent",
  "PullRequestReviewCommentEvent",
];

export interface RepoEventsPollOutcome {
  events: PluginEvent[];
  cursor: string | null;
  hasMore: boolean;
  nextPollMs: number;
}

/**
 * Poll one cycle. `cursor: null` starts from the subscription activation
 * point: the current feed head becomes the checkpoint without replaying
 * history, matching SEP-3415 "start from now" semantics.
 */
export async function pollRepoEvents(
  api: GithubApi,
  rawArgs: Record<string, unknown>,
  rawCursor: string | null | undefined,
  options: { maxEvents?: number; maxAgeMs?: number },
): Promise<RepoEventsPollOutcome> {
  const args = parseRepoEventsArguments(rawArgs);
  const { owner, name: repo } = parseRepoRef(args.repo);
  const cursorState = decodeCursorState(rawCursor);
  const nextPollMs = Math.max(5, (args.pollIntervalSecs ?? DEFAULT_REPO_EVENTS_POLL_INTERVAL_SECS) * 1000);
  const maxEvents = clampMaxEvents(options.maxEvents);

  if (!cursorState) {
    const feed = await api.listRepoEvents(owner, repo, { perPage: args.perPage });
    const pullsWatermark = newestPullsWatermark(feed, api.now());
    const state: RepoEventsCursorState = {
      v: 1,
      kind: "repo.events",
      lastEventId: highestEventId(feed),
      pullsWatermark,
      seenPrOpened: [],
    };
    return { events: [], cursor: encodeState(state), hasMore: false, nextPollMs };
  }

  const state: RepoEventsCursorState = {
    v: 1,
    kind: "repo.events",
    lastEventId: cursorState.lastEventId,
    pullsWatermark: cursorState.pullsWatermark,
    seenPrOpened: [...(cursorState.seenPrOpened ?? [])],
  };
  const seenPrOpened = new Set(state.seenPrOpened ?? []);

  const { collected, highestId: fetchedHighest } = await collectFreshFeedEvents(
    api, owner, repo, state.lastEventId, args.perPage,
  );

  // Oldest first so downstream wake gates observe cause before effect.
  collected.sort((left, right) =>
    compareGithubEventIds(asString(asRecord(left).id) ?? "0", asString(asRecord(right).id) ?? "0"),
  );

  // Candidates are events that passed every projection filter and are
  // therefore deliverable. Events dropped by `eventTypes` or `maxAgeMs` are
  // intentionally filtered; the checkpoint may advance past them.
  const candidates: PluginEvent[] = [];
  const candidateIds: string[] = [];
  for (const raw of collected) {
    let event = raw;
    if (needsHydration(event)) {
      event = await hydrateRepoEvent(api, owner, repo, args.perPage, event);
    }
    const item = normalizeRepoEventItem(args.repo, event, {
      eventTypes: args.eventTypes,
    });
    if (!item) {
      continue;
    }
    if (options.maxAgeMs !== undefined && isOlderThan(item.timestamp, options.maxAgeMs, api.now())) {
      continue;
    }
    const number = asNumber(item.data.number);
    if (number !== undefined && isPrOpenedItem(item) && seenPrOpened.has(number)) {
      // This opening was already delivered - usually via the #221 pulls
      // compensation in an earlier cursor. Suppress the duplicate so both
      // paths share one semantic identity per PR opening.
      continue;
    }
    candidates.push(item);
    candidateIds.push(asString(asRecord(event).id) ?? "");
    if (number !== undefined && isPrOpenedItem(item)) {
      seenPrOpened.add(number as number);
    }
  }

  let hasMore = false;
  let events = candidates;
  if (candidates.length > maxEvents) {
    events = candidates.slice(0, maxEvents);
    hasMore = true;
  }

  // Checkpoint advance: past intentionally filtered events only when the
  // full candidate list was returned. Under truncation the checkpoint stops
  // at the last delivered id so the next poll resumes the undelivered
  // remainder instead of skipping it.
  const checkpointId = hasMore ? candidateIds[maxEvents - 1] : fetchedHighest;
  if (checkpointId && (!state.lastEventId || compareGithubEventIds(checkpointId, state.lastEventId) > 0)) {
    state.lastEventId = checkpointId;
  }

  // #221 compensation applies the same projection and shares one delivery
  // budget with the feed events; it never checkpoints undelivered PRs.
  if (args.compensatePrOpened !== false) {
    const remaining = maxEvents - events.length;
    const compensation = remaining > 0
      ? await compensateMissingPrOpened(api, owner, repo, state, seenPrOpened, {
          eventTypes: args.eventTypes,
          maxAgeMs: options.maxAgeMs,
          budget: remaining,
          now: api.now(),
        })
      : { events: [], hasMore: true };
    events = events.concat(compensation.events);
    hasMore = hasMore || compensation.hasMore;
  }

  state.seenPrOpened = boundSeenPrOpened(seenPrOpened);
  return { events, cursor: encodeState(state), hasMore, nextPollMs };
}


/**
 * Shared feed pull: fetch up to three pages and return only events newer than
 * the checkpoint id, oldest-first. Used by both the repo-wide and PR-scoped
 * event planes so #282 full-page semantics stay identical.
 */
export async function collectFreshFeedEvents(
  api: GithubApi,
  owner: string,
  repo: string,
  lastEventId: string | undefined,
  perPage: number | undefined,
): Promise<{ collected: Array<Record<string, unknown>>; highestId: string | undefined }> {
  const collected: Array<Record<string, unknown>> = [];
  let highestId: string | undefined;
  for (let page = 1; page <= MAX_PAGES_PER_POLL; page += 1) {
    const feed = await api.listRepoEvents(owner, repo, { perPage, page });
    const fresh = feed.filter((event) => {
      const id = asString(asRecord(event).id);
      if (!id) {
        return false;
      }
      if (!highestId || compareGithubEventIds(id, highestId) > 0) {
        highestId = id;
      }
      return !lastEventId || compareGithubEventIds(id, lastEventId) > 0;
    });
    collected.push(...fresh);
    if (fresh.length === 0 || feed.length < (perPage ?? DEFAULT_REPO_EVENTS_PER_PAGE)) {
      break;
    }
  }
  collected.sort((left, right) =>
    compareGithubEventIds(asString(asRecord(left).id) ?? "0", asString(asRecord(right).id) ?? "0"),
  );
  return { collected, highestId };
}

function clampMaxEvents(maxEvents: number | undefined): number {
  if (typeof maxEvents !== "number" || !Number.isFinite(maxEvents) || maxEvents <= 0) {
    return 50;
  }
  return Math.min(Math.floor(maxEvents), 200);
}

function decodeCursorState(rawCursor: string | null | undefined): RepoEventsCursorState | null {
  if (rawCursor === null || rawCursor === undefined || rawCursor === "") {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(rawCursor, "base64url").toString("utf8"));
  } catch {
    throw invalidParams("repo.events cursor is malformed", { field: "cursor", reason: "malformed" });
  }
  const record = asRecord(value);
  if (record.kind !== "repo.events") {
    throw invalidParams("cursor does not belong to github.repo.events", { field: "cursor", reason: "wrong_kind" });
  }
  return record as unknown as RepoEventsCursorState;
}

function encodeState(state: RepoEventsCursorState): string {
  return Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
}

export function parseRepoEventsArguments(raw: Record<string, unknown>): RepoEventsArguments {
  const repo = asString(raw.repo);
  if (!repo) {
    throw new Error("github.repo.events requires arguments.repo");
  }
  parseRepoRef(repo);
  const eventTypes = asStringArray(raw.eventTypes) ?? DEFAULT_REPO_EVENT_TYPES;
  const perPage = asNumber(raw.perPage);
  return {
    repo,
    eventTypes,
    ...(perPage && perPage > 0 && perPage <= 100 ? { perPage } : {}),
    ...(raw.compensatePrOpened === undefined ? {} : { compensatePrOpened: asBoolean(raw.compensatePrOpened) }),
    ...(asNumber(raw.pollIntervalSecs) && (asNumber(raw.pollIntervalSecs) as number) > 0
      ? { pollIntervalSecs: asNumber(raw.pollIntervalSecs) as number }
      : {}),
  };
}

/** Highest (newest) GitHub feed event id within a fetched page. */
export function highestFeedEventId(feed: Array<Record<string, unknown>>): string | undefined {
  let highest: string | undefined;
  for (const raw of feed) {
    const id = asString(asRecord(raw).id);
    if (id && (!highest || compareGithubEventIds(id, highest) > 0)) {
      highest = id;
    }
  }
  return highest;
}

function highestEventId(feed: Array<Record<string, unknown>>): string | undefined {
  return highestFeedEventId(feed);
}

function newestPullsWatermark(feed: Array<Record<string, unknown>>, now: Date): string {
  const created = feed
    .map((raw) => asString(asRecord(raw).created_at))
    .filter((value): value is string => Boolean(value))
    .sort();
  const newest = created[created.length - 1];
  return newest && newest > now.toISOString() ? newest : now.toISOString();
}

function isOlderThan(timestamp: string, maxAgeMs: number, now: Date): boolean {
  const eventMs = Date.parse(timestamp);
  const nowMs = now.getTime();
  return Number.isFinite(eventMs) && Number.isFinite(nowMs) && nowMs - eventMs > maxAgeMs;
}

function needsHydration(raw: Record<string, unknown>): boolean {
  const eventType = asString(raw.type);
  if (!eventType || !HYDRATABLE_EVENT_TYPES.has(eventType)) {
    return false;
  }
  return resolveEventNumber(raw) === undefined;
}

/**
 * Review events occasionally arrive from the public events feed without the
 * PR number. Re-read the feed (bounded pages) and reuse the first copy of the
 * same event id that does carry the number. Ports
 * `hydrateGithubRepoEventIfNeeded` from the daemon.
 */
async function hydrateRepoEvent(
  api: GithubApi,
  owner: string,
  repo: string,
  perPage: number | undefined,
  raw: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const eventId = asString(raw.id);
  if (!eventId) {
    return raw;
  }
  for (let page = 1; page <= MAX_PAGES_PER_POLL; page += 1) {
    let feed: Array<Record<string, unknown>>;
    try {
      feed = await api.listRepoEvents(owner, repo, { perPage, page });
    } catch {
      return raw;
    }
    for (const candidate of feed) {
      if (asString(asRecord(candidate).id) === eventId) {
        return resolveEventNumber(candidate) !== undefined ? candidate : raw;
      }
    }
    if (feed.length === 0) {
      break;
    }
  }
  return raw;
}

function resolveEventNumber(raw: Record<string, unknown>): number | undefined {
  const payload = asRecord(raw.payload);
  const issue = asRecord(payload.issue);
  const pullRequest = asRecord(payload.pull_request);
  const fromUrl = extractNumberFromUrl(extractEventUrl(raw));
  return asNumber(issue.number) ?? asNumber(pullRequest.number) ?? asNumber(payload.number) ?? fromUrl;
}

/** True when the normalized item represents a `PullRequestEvent.opened`. */
function isPrOpenedItem(item: PluginEvent): boolean {
  return item.data.eventType === "PullRequestEvent" && item.data.action === "opened";
}

/**
 * Issue-shaped payloads (IssueCommentEvent) fire for pull request
 * conversation comments too: GitHub marks those issues with a nested
 * pull_request object and a /pull/ html_url. Classify them as PR activity
 * so PR comment group keys and PR-scoped subscriptions match.
 */
function isIssueOnPullRequest(issue: Record<string, unknown>): boolean {
  if (Object.keys(asRecord(issue.pull_request)).length > 0) {
    return true;
  }
  const issueUrl = asString(issue.html_url);
  return Boolean(issueUrl && issueUrl.includes("/pull/"));
}

function extractEventUrl(raw: Record<string, unknown>): string | undefined {
  const payload = asRecord(raw.payload);
  return (
    asString(asRecord(payload.issue).html_url)
    ?? asString(asRecord(payload.pull_request).html_url)
    ?? asString(asRecord(payload.review).html_url)
    ?? asString(asRecord(payload.comment).html_url)
    ?? undefined
  );
}

function extractNumberFromUrl(url: string | undefined): number | undefined {
  if (!url) {
    return undefined;
  }
  const match = url.match(/\/(?:issues|pull)\/(\d+)(?:[/?#]|$)/);
  return match ? Number(match[1]) : undefined;
}

/**
 * Normalize one raw feed event into a plugin event. Returns null when the
 * event is outside the configured eventTypes allowlist or lacks a usable id.
 */
export function normalizeRepoEventItem(
  repoRef: string,
  raw: Record<string, unknown>,
  options: { eventTypes?: string[] },
): PluginEvent | null {
  const eventType = asString(raw.type);
  if (!eventType || !(options.eventTypes ?? DEFAULT_REPO_EVENT_TYPES).includes(eventType)) {
    return null;
  }
  const eventId = asString(raw.id);
  if (!eventId || !/^\d+$/.test(eventId)) {
    return null;
  }
  const payload = asRecord(raw.payload);
  const actor = asRecord(raw.actor);
  const issue = asRecord(payload.issue);
  const pullRequest = asRecord(payload.pull_request);
  const review = asRecord(payload.review);
  const comment = asRecord(payload.comment);
  const action = asString(payload.action) ?? "observed";
  const url = extractEventUrl(raw);
  const number = resolveEventNumber(raw);
  const isPullRequest = eventType.startsWith("PullRequest") || isIssueOnPullRequest(issue);
  const title = asString(issue.title) ?? asString(pullRequest.title) ?? null;
  const body = asString(comment.body) ?? asString(review.body) ?? asString(issue.body) ?? asString(pullRequest.body) ?? null;
  const labels = extractLabels(issue.labels);
  const mentions = extractMentions(title, body);
  const author = asString(actor.login) ?? null;
  const reviewState = asString(review.state) ?? null;

  const data: Record<string, unknown> = {
    repo: repoRef,
    eventType,
    action,
    ...(number !== undefined ? { number } : {}),
    isPullRequest,
    author,
    title,
    body,
    url: url ?? null,
    labels,
    mentions,
    ...(reviewState ? { reviewState } : {}),
    merged: asBoolean(pullRequest.merged) ?? false,
    ...(asNumber(comment.id) ? { commentId: asNumber(comment.id) } : {}),
    ...(asNumber(review.id) ? { reviewId: asNumber(review.id) } : {}),
  };

  return {
    eventId: `github:${repoRef}:event:${eventId}`,
    name: REPO_EVENTS_EVENT_NAME,
    timestamp: asString(raw.created_at) ?? new Date().toISOString(),
    data,
    _meta: { "io.holon.inbox": repoEventInboxMeta(repoRef, eventType, action, number, isPullRequest, author, title) },
  };
}

function repoEventInboxMeta(
  repoRef: string,
  eventType: string,
  action: string,
  number: number | undefined,
  isPullRequest: boolean,
  author: string | null,
  title: string | null,
): HolonInboxMeta {
  const subject = number !== undefined
    ? isPullRequest
      ? `repo:${repoRef}:pr:${number}`
      : `repo:${repoRef}:issue:${number}`
    : `repo:${repoRef}`;
  const meta: HolonInboxMeta = { subject };
  const summary = buildEventSummary(author, action, isPullRequest, number, title);
  if (summary) {
    meta.summary = summary;
  }
  const variant = `${eventType}.${action}`;
  if (number !== undefined) {
    if (variant.startsWith("PullRequestReviewCommentEvent.")) {
      meta.groupKey = `repo:${repoRef}:pr:${number}:review_comments`;
      meta.wakeClass = "windowed";
    } else if (variant.startsWith("PullRequestReviewEvent.")) {
      meta.groupKey = `repo:${repoRef}:pr:${number}:reviews`;
      meta.wakeClass = "windowed";
    } else if (variant.startsWith("IssueCommentEvent.")) {
      meta.groupKey = isPullRequest
        ? `repo:${repoRef}:pr:${number}:comments`
        : `repo:${repoRef}:issue:${number}:comments`;
      meta.wakeClass = "windowed";
    } else if (variant.startsWith("PullRequestEvent.closed") || variant.startsWith("PullRequestEvent.merged")) {
      meta.groupKey = `repo:${repoRef}:pr:${number}:lifecycle`;
      meta.wakeClass = "immediate";
    }
  }
  if (!meta.wakeClass) {
    meta.wakeClass = "immediate";
  }
  return meta;
}

function buildEventSummary(
  author: string | null,
  action: string,
  isPullRequest: boolean,
  number: number | undefined,
  title: string | null,
): string | null {
  const parts: string[] = [];
  if (author) {
    parts.push(author);
  }
  parts.push(action);
  if (number !== undefined) {
    parts.push(isPullRequest ? `PR #${number}` : `issue #${number}`);
  }
  const summary = parts.join(" ");
  const suffix = truncateText(title, 120);
  return suffix ? `${summary}: ${suffix}` : summary;
}

/**
 * #221 compensation: scan recently updated PRs and synthesize a stable
 * `PullRequestEvent.opened` for any PR whose opened event never appeared in
 * the public events feed. Stops at the updated_at watermark so a healthy
 * subscription never scans history. The scan applies the same eventTypes /
 * maxAgeMs projection as the feed, shares its delivery budget, and advances
 * the watermark only after the complete eligible window was processed.
 */
async function compensateMissingPrOpened(
  api: GithubApi,
  owner: string,
  repo: string,
  state: RepoEventsCursorState,
  seenPrOpened: Set<number>,
  options: { eventTypes?: string[]; maxAgeMs?: number; budget: number; now: Date },
): Promise<{ events: PluginEvent[]; hasMore: boolean }> {
  const watermark = state.pullsWatermark;
  if (!watermark) {
    return { events: [], hasMore: false };
  }
  // Compensation only synthesizes PullRequestEvent.opened; a projection that
  // excludes that type has nothing to deliver, so the scan is skipped.
  if (!(options.eventTypes ?? DEFAULT_REPO_EVENT_TYPES).includes("PullRequestEvent")) {
    return { events: [], hasMore: false };
  }
  const events: PluginEvent[] = [];
  let remaining = Math.max(0, options.budget);
  let truncated = false;
  let windowExhausted = false;
  let newestUpdated: string | undefined;
  scan: for (let page = 1; page <= MAX_PULLS_PAGES_PER_POLL; page += 1) {
    let pulls: Array<Record<string, unknown>>;
    try {
      pulls = await api.listPulls(owner, repo, {
        state: "all",
        sort: "updated",
        direction: "desc",
        perPage: MAX_PULLS_PER_POLL,
        page,
      });
    } catch (error) {
      if (error instanceof GithubApiError && (error.status === 403 || error.status === 404)) {
        return { events, hasMore: false };
      }
      throw error;
    }
    for (const raw of pulls) {
      const pull = asRecord(raw);
      const number = asNumber(pull.number);
      const updatedAt = asString(pull.updated_at);
      if (updatedAt && (!newestUpdated || updatedAt > newestUpdated)) {
        newestUpdated = updatedAt;
      }
      // Sorted by updated desc: the first pull at or before the watermark
      // closes the eligible window for this scan.
      if (updatedAt && updatedAt <= watermark) {
        windowExhausted = true;
        break scan;
      }
      if (!number || !updatedAt || seenPrOpened.has(number)) {
        continue;
      }
      const createdAt = asString(pull.created_at);
      if (createdAt && options.maxAgeMs !== undefined && isOlderThan(createdAt, options.maxAgeMs, options.now)) {
        // A stale opening is intentionally filtered, like a feed event past
        // maxAgeMs: skip without delivery.
        continue;
      }
      if (remaining <= 0) {
        truncated = true;
        break scan;
      }
      seenPrOpened.add(number);
      events.push(syntheticPrOpenedEvent(`${owner}/${repo}`, pull));
      remaining -= 1;
    }
    if (pulls.length < MAX_PULLS_PER_POLL) {
      windowExhausted = true;
      break;
    }
  }
  // The watermark advances only after the complete eligible window was
  // processed. An interrupted scan (budget exhausted or the pagination
  // bound reached) keeps it in place so the next poll resumes the walk.
  const scanComplete = windowExhausted && !truncated;
  if (scanComplete && newestUpdated && newestUpdated > watermark) {
    state.pullsWatermark = newestUpdated;
  }
  return { events, hasMore: !scanComplete };
}

function syntheticPrOpenedEvent(repoRef: string, pull: Record<string, unknown>): PluginEvent {
  const number = asNumber(pull.number) as number;
  const user = asRecord(pull.user);
  const head = asRecord(pull.head);
  const title = asString(pull.title) ?? null;
  return {
    eventId: `github:${repoRef}:pr_opened:${number}`,
    name: REPO_EVENTS_EVENT_NAME,
    timestamp: asString(pull.created_at) ?? new Date().toISOString(),
    data: {
      repo: repoRef,
      eventType: "PullRequestEvent",
      action: "opened",
      number,
      isPullRequest: true,
      author: asString(user.login) ?? null,
      title,
      body: asString(pull.body) ?? null,
      url: asString(pull.html_url) ?? null,
      labels: extractLabels(pull.labels),
      mentions: extractMentions(title, asString(pull.body) ?? null),
      merged: false,
      state: asString(pull.state) ?? null,
      ...(asString(head.ref) ? { headBranch: asString(head.ref) } : {}),
      ...(asString(head.sha) ? { headSha: asString(head.sha) } : {}),
      synthetic: true,
      reason: "pulls_compensation",
    },
    _meta: {
      "io.holon.inbox": {
        subject: `repo:${repoRef}:pr:${number}`,
        summary: `PR #${number} opened (compensated via pulls poll): ${truncateText(title, 120) ?? "no title"}`,
        wakeClass: "immediate",
      },
    },
  };
}

function boundSeenPrOpened(seen: Set<number>): number[] {
  return Array.from(seen).slice(-MAX_SEEN_PR_OPENED);
}

function extractLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .map((value) => asRecord(value))
    .map((value) => asString(value.name))
    .filter((value): value is string => Boolean(value));
}

function extractMentions(...values: Array<string | null>): string[] {
  const seen = new Set<string>();
  for (const value of values) {
    if (!value) {
      continue;
    }
    const matches = value.match(/@([a-zA-Z0-9_-]+)/g) ?? [];
    for (const match of matches) {
      seen.add(match.slice(1));
    }
  }
  return Array.from(seen.values()).sort();
}
