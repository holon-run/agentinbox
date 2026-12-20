/**
 * `github.repo.events` inbound event plane.
 *
 * Ports the AgentInbox `github_repo` source semantics as a stateless poll
 * cursor (#293 item 1):
 * - full 100-item page pull per poll, with bounded multi-page catch-up so a
 *   burst is not silently dropped between cycles (#282);
 * - PR-opened compensation via `/pulls?sort=updated` with an updated_at
 *   watermark and stable synthetic event ids (#221);
 * - #352: suppression of re-emitted `IssuesEvent.opened` events. GitHub
 *   republishes the opening of an old issue under a fresh event id, so the
 *   event-id dedup cannot see it; the suppression is per subscription and
 *   decided from the subscription's own delivery record plus the activation
 *   checkpoint, never from a hard-coded time threshold;
 * - #390: a saturated 3-page scan whose raw visible window shares no ID with
 *   the subscription's committed cursor emits one synthetic advisory event
 *   (`possibleGap: true`, `reason: "repository_window_no_overlap"`) instead
 *   of silently truncating history;
 * - event payload normalization identical in spirit to
 *   `normalizeGithubRepoEvent`, plus `_meta["io.holon.inbox"]` hints
 *   mirroring the daemon's notification grouping families.
 */

import { pullBaseRepoId, pullBusinessKeys, reviewCommentBusinessKeys } from "./business_keys";
import { encodeCursor, HolonInboxMeta, invalidParams, PluginEvent } from "./contract";
import { GithubApi, GithubApiError } from "./github_api";
import { GithubRateLimitError } from "./github_requests";
import { checkpointFeedWindow, decodeSeenFeedIds, MAX_REPO_FEED_PAGES, readRepoFeedWindowInfo, unseenFeedEntries } from "./repo_feed";
import {
  argumentScopeDigest,
  asBoolean,
  asNumber,
  asRecord,
  asString,
  asStringArray,
  canonicalIsoSecond,
  maxIsoTimestamp,
  parseRepoRef,
  sortedUniqueNumbers,
  truncateText,
} from "./shared";

export const REPO_EVENTS_EVENT_NAME = "github.repo.events";

const DEFAULT_REPO_EVENTS_POLL_INTERVAL_SECS = 30;
const EPOCH_ISO_SECOND = "1970-01-01T00:00:00Z";
const MAX_SEEN_PR_OPENED = 200;
/** #352: delivered `IssuesEvent.opened` issue numbers kept per subscription. */
const MAX_SEEN_ISSUE_OPENED = 500;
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
  v: 2;
  kind: "repo.events";
  seenEventIds: string[];
  /** Argument-scope digest; a cursor scoped to other arguments is rejected. */
  scope?: string;
  /** Fixed creation cutoff; older cursors only have the rolling update watermark. */
  pullsBaseline?: string;
  pullsWatermark?: string;
  seenPrOpened?: number[];
  /**
   * #352: issue numbers whose `IssuesEvent.opened` this subscription already
   * delivered. A republished opening carries a fresh event id, so the
   * event-id dedup cannot recognize it; this record is the proof that the
   * opening is a duplicate for this subscription.
   */
  seenIssueOpened?: number[];
  /**
   * #352: the instant this subscription started observing (or when the cursor
   * was first upgraded). Issues created before it were never new to this
   * subscription, so a later `opened` event for them cannot announce a new
   * issue.
   */
  issuesBaseline?: string;
  /** #352: repo this cursor belongs to; issue numbers are repo-scoped. */
  repo?: string;
  /** #352: last suppressed opening, so the filter reason stays traceable. */
  issueOpenedFiltered?: IssueOpenedFiltered;
  /**
   * #390: anchor of the last emitted repository-window gap diagnostic.
   * A retry with the same cursor and window derives the same anchor and
   * does not re-emit it; a different saturated non-overlapping window gets
   * a new anchor and a new advisory event.
   */
  gapAnchor?: string;
}

export type IssueOpenedFilterReason = "already_delivered" | "created_before_activation";

export interface IssueOpenedSuppression {
  reason: IssueOpenedFilterReason;
  /** Raw GitHub event id of the suppressed event. */
  eventId: string;
  issueNumber: number;
  eventCreatedAt?: string;
  issueCreatedAt?: string;
}

export interface IssueOpenedFiltered extends IssueOpenedSuppression {
  /** Cumulative number of openings this subscription suppressed. */
  count: number;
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
  options: { maxEvents?: number; maxAgeMs?: number; log?: (message: string) => void },
): Promise<RepoEventsPollOutcome> {
  const args = parseRepoEventsArguments(rawArgs);
  const { owner, name: repo } = parseRepoRef(args.repo);
  const argsScope = repoEventsCursorScope(args);
  const decoded = decodeCursorState(rawCursor, args, argsScope);
  const cursorState = decoded.state;
  if (decoded.diagnostic) {
    options.log?.(decoded.diagnostic);
  }
  const nextPollMs = Math.max(5, (args.pollIntervalSecs ?? DEFAULT_REPO_EVENTS_POLL_INTERVAL_SECS) * 1000);
  const maxEvents = clampMaxEvents(options.maxEvents);
  const { entries: window, saturated } = await readRepoFeedWindowInfo(api, owner, repo, args.perPage);

  if (!cursorState) {
    const newestFeedAt = newestFeedCreatedAt(window);
    const compensationEnabled = args.compensatePrOpened !== false
      && (args.eventTypes ?? DEFAULT_REPO_EVENT_TYPES).includes("PullRequestEvent");
    // Derive all baseline timestamps strictly from upstream repository state
    // (never `api.now()`), so independently created subscriptions observing the
    // same upstream state serialize to byte-identical cursors. When the feed
    // window is completely empty, `/pulls` compensation seeds its watermark on
    // its first scan without replaying historical PRs.
    const pullsBaseline = compensationEnabled ? newestFeedAt : undefined;
    const pullsWatermark = compensationEnabled ? newestFeedAt : undefined;
    const issuesBaseline = newestFeedAt;
    const state: RepoEventsCursorState = {
      v: 2,
      kind: "repo.events",
      seenEventIds: window.map(({ id }) => id),
      ...(pullsBaseline !== undefined ? { pullsBaseline } : {}),
      ...(pullsWatermark !== undefined ? { pullsWatermark } : {}),
      seenPrOpened: [],
      ...(issuesBaseline !== undefined ? { issuesBaseline } : {}),
      seenIssueOpened: [],
      repo: args.repo,
      scope: argsScope,
    };
    return { events: [], cursor: encodeState(state), hasMore: false, nextPollMs };
  }

  const state = cursorState;
  state.repo = args.repo;
  const seenPrOpened = new Set(state.seenPrOpened ?? []);
  const seenIssueOpened = new Set(state.seenIssueOpened ?? []);
  const activationSecond = toEpochSecond(state.issuesBaseline);
  const seen = new Set(state.seenEventIds);
  // #390: compare the raw visible window against this subscription's own
  // committed IDs (v1 anchor or v2 seenEventIds) before any business filter.
  // A saturated scan with a comparable baseline and zero overlap means the
  // upstream may have moved past items this subscription never saw.
  const committed = new Set(state.seenEventIds);
  const overlap = window.some(({ id }) => committed.has(id));
  const possibleGap = saturated && committed.size > 0 && !overlap;
  const gapAnchor = possibleGap ? stableRepoGapAnchor(window, state) : undefined;
  const gapDue = gapAnchor !== undefined && state.gapAnchor !== gapAnchor;
  // Reserve one delivery slot for the diagnostic so a full event budget can
  // never starve it (including maxEvents=1 continuation drains).
  const eventBudget = gapDue ? Math.max(0, maxEvents - 1) : maxEvents;
  let hasMore = false;
  let events: PluginEvent[] = [];
  for (const { id, raw } of unseenFeedEntries(window, seen)) {
    let event = raw;
    if (needsHydration(event)) {
      event = await hydrateRepoEvent(api, owner, repo, args.perPage, event);
    }
    const item = normalizeRepoEventItem(args.repo, event, {
      eventTypes: args.eventTypes,
      instance: api.businessInstance,
    });
    if (!item || (options.maxAgeMs !== undefined && isOlderThan(item.timestamp, options.maxAgeMs, api.now()))) {
      seen.add(id);
      continue;
    }
    const number = asNumber(item.data.number);
    const prOpenedNumber = isPrOpenedItem(item) ? number : undefined;
    if (prOpenedNumber !== undefined && seenPrOpened.has(prOpenedNumber)) {
      // This opening was already delivered - usually via the #221 pulls
      // compensation in an earlier cursor. Suppress the duplicate so both
      // paths share one semantic identity per PR opening.
      seen.add(id);
      continue;
    }
    const openedIssueNumber = issueOpenedNumber(item);
    const suppression = openedIssueNumber === undefined
      ? undefined
      : issueOpenedSuppression(event, openedIssueNumber, {
          delivered: seenIssueOpened,
          activationSecond,
        });
    if (suppression) {
      // #352: GitHub republishes the opening of an old issue under a fresh
      // event id, so the event-id dedup cannot see it. Suppress the wakeup
      // here: either this subscription already delivered the opening, or the
      // issue predates the activation checkpoint and was never new to it.
      seen.add(id);
      state.issueOpenedFiltered = recordIssueOpenedFilter(state.issueOpenedFiltered, suppression);
      options.log?.(describeIssueOpenedSuppression(suppression));
      continue;
    }
    if (events.length >= eventBudget) {
      hasMore = true;
      continue;
    }
    events.push(item);
    seen.add(id);
    if (prOpenedNumber !== undefined) {
      seenPrOpened.add(prOpenedNumber);
    }
    if (openedIssueNumber !== undefined) {
      seenIssueOpened.add(openedIssueNumber);
    }
  }

  if (gapDue && gapAnchor !== undefined) {
    // Emit the advisory diagnostic without marking any window ID as handled:
    // it must never advance the checkpoint past undelivered business events.
    events.push(repoGapEvent(args, gapAnchor, api.now()));
    state.gapAnchor = gapAnchor;
  }

  state.seenEventIds = checkpointFeedWindow(window, seen);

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
  state.seenIssueOpened = boundSeenIssueOpened(seenIssueOpened);
  return { events, cursor: encodeState(state), hasMore, nextPollMs };
}


function clampMaxEvents(maxEvents: number | undefined): number {
  if (typeof maxEvents !== "number" || !Number.isFinite(maxEvents) || maxEvents <= 0) {
    return 50;
  }
  return Math.min(Math.floor(maxEvents), 200);
}

interface DecodedRepoEventsCursor {
  state: RepoEventsCursorState | null;
  diagnostic?: string;
}

function hasSubsecondTimestamp(value: string | undefined): boolean {
  return value !== undefined && /\.\d+Z$/i.test(value);
}

function decodeCursorState(
  rawCursor: string | null | undefined,
  args: RepoEventsArguments,
  scope: string,
): DecodedRepoEventsCursor {
  if (rawCursor === null || rawCursor === undefined || rawCursor === "") {
    return { state: null };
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
  const recordScope = asString(record.scope);
  if (recordScope !== undefined) {
    if (recordScope !== scope) {
      throw invalidParams("cursor does not belong to these arguments", { field: "cursor", reason: "wrong_scope" });
    }
  } else if (asString(record.repo) !== undefined && record.repo !== args.repo) {
    // Legacy cursor (pre-scope) from another repository: never partially
    // reuse it. Fall back to a fresh activation snapshot so seen IDs,
    // baselines and PR-opening records of the old repo do not leak.
    return {
      state: null,
      diagnostic: `github.repo.events legacy cursor reset reason=legacy_repo_mismatch repo=${args.repo}`,
    };
  }
  const pullsBaseline = asString(record.pullsBaseline);
  const pullsWatermark = asString(record.pullsWatermark);
  const issuesBaseline = asString(record.issuesBaseline);
  const legacyReasons: string[] = [];
  if (record.v === 1) {
    legacyReasons.push("legacy_v1_cursor");
  }
  if (recordScope === undefined) {
    legacyReasons.push("legacy_missing_scope");
  }
  if (
    hasSubsecondTimestamp(pullsBaseline)
    || hasSubsecondTimestamp(pullsWatermark)
    || hasSubsecondTimestamp(issuesBaseline)
  ) {
    // Preserve legacy wall-clock baseline values verbatim instead of guessing a
    // migration: unproven equivalence must remain isolated per binding under
    // host exact-match partitioning.
    legacyReasons.push("legacy_wall_clock_baseline_preserved");
  }
  const diagnostic = legacyReasons.length > 0
    ? `github.repo.events legacy cursor compatibility reason=${legacyReasons.join(",")} repo=${args.repo}`
    : undefined;
  return {
    state: {
      v: 2,
      kind: "repo.events",
      scope,
      seenEventIds: decodeSeenFeedIds(record),
      pullsBaseline,
      pullsWatermark,
      seenPrOpened: Array.isArray(record.seenPrOpened) ? record.seenPrOpened : undefined,
      seenIssueOpened: decodeSeenIssueNumbers(record.seenIssueOpened),
      issuesBaseline,
      repo: asString(record.repo),
      issueOpenedFiltered: decodeIssueOpenedFilter(record.issueOpenedFiltered),
      gapAnchor: asString(record.gapAnchor),
    },
    diagnostic,
  };
}

function encodeState(state: RepoEventsCursorState): string {
  return encodeCursor(state);
}

function newestFeedCreatedAt(window: Array<{ raw: Record<string, unknown> }>): string | undefined {
  return maxIsoTimestamp(...window.map(({ raw }) => asString(asRecord(raw).created_at)));
}

export function repoEventsCursorScope(args: RepoEventsArguments): string {
  return argumentScopeDigest({ ...args });
}

export function parseRepoEventsArguments(raw: Record<string, unknown>): RepoEventsArguments {
  const repo = asString(raw.repo);
  if (!repo) {
    throw invalidParams("github.repo.events requires arguments.repo", { field: "repo" });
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

function isTimestampAtOrBefore(left: string, right: string): boolean {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) {
    return leftMs <= rightMs;
  }
  return left <= right;
}

function isTimestampAfter(left: string, right: string): boolean {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) {
    return leftMs > rightMs;
  }
  return left > right;
}

function isOlderThan(timestamp: string, maxAgeMs: number, now: Date): boolean {
  const eventMs = Date.parse(timestamp);
  const nowMs = now.getTime();
  return Number.isFinite(eventMs) && Number.isFinite(nowMs) && nowMs - eventMs > maxAgeMs;
}

const REPO_WINDOW_GAP_REASON = "repository_window_no_overlap";

/**
 * #390: advisory diagnostic for a saturated repository feed scan whose raw
 * window shares no ID with the committed cursor. It reports the possibility
 * of a gap only: no lost count is guessed and nothing is promised to replay.
 */
function repoGapEvent(args: RepoEventsArguments, anchor: string, now: Date): PluginEvent {
  return {
    eventId: `github:${args.repo}:repo-gap:${REPO_WINDOW_GAP_REASON}:${anchor}`,
    name: REPO_EVENTS_EVENT_NAME,
    timestamp: now.toISOString(),
    data: {
      repo: args.repo,
      eventType: "RepoEventsGap",
      action: "events_gap",
      reason: REPO_WINDOW_GAP_REASON,
      possibleGap: true,
      synthetic: true,
    },
    _meta: { "io.holon.inbox": {
      subject: `repo:${args.repo}`,
      summary: `Repository ${args.repo}: possible GitHub event gap (${REPO_WINDOW_GAP_REASON})`,
      wakeClass: "immediate",
    } },
  };
}

/**
 * #390: keep the diagnostic eventId stable across retries of the same cursor.
 * Anchor on the current feed window, then the last checkpointed feed ID,
 * never the wall clock.
 */
function stableRepoGapAnchor(window: Array<{ id: string }>, state: RepoEventsCursorState): string {
  if (window[0]?.id !== undefined) return window[0].id;
  const lastSeen = state.seenEventIds[state.seenEventIds.length - 1];
  if (lastSeen !== undefined) return lastSeen;
  return "unknown";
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
  for (let page = 1; page <= MAX_REPO_FEED_PAGES; page += 1) {
    let feed: Array<Record<string, unknown>>;
    try {
      feed = await api.listRepoEvents(owner, repo, { perPage, page, fresh: true });
    } catch (error) {
      if (error instanceof GithubRateLimitError) throw error;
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
 * #352: the issue number of an `IssuesEvent.opened` for a plain issue.
 * Pull-request shaped issues keep their own delivery path and are never
 * suppressed here, and other actions (`reopened`, `closed`, ...) are not
 * openings at all.
 */
function issueOpenedNumber(item: PluginEvent): number | undefined {
  if (item.data.eventType !== "IssuesEvent" || item.data.action !== "opened") {
    return undefined;
  }
  if (item.data.isPullRequest === true) {
    return undefined;
  }
  return asNumber(item.data.number);
}

/**
 * #352: decide whether a republished `IssuesEvent.opened` may wake this
 * subscription.
 *
 * Two criteria, both derived from this subscription's own state:
 * - `already_delivered`: the opening of that issue was already delivered
 *   here, so a fresh event id for the same opening is a duplicate by proof;
 * - `created_before_activation`: the issue was created before this
 *   subscription started observing, so its opening was either checkpointed
 *   at activation or is plain history and cannot be a new issue notice.
 *
 * The age of the event is never a criterion: a late event is not proof of a
 * duplicate, so no time threshold is applied. When neither criterion can be
 * evaluated (no payload timestamp, no activation baseline) the event is
 * delivered, so a real first opening never regresses.
 */
function issueOpenedSuppression(
  raw: Record<string, unknown>,
  issueNumber: number,
  context: { delivered: ReadonlySet<number>; activationSecond?: number },
): IssueOpenedSuppression | undefined {
  const issue = asRecord(asRecord(raw.payload).issue);
  const eventId = asString(raw.id);
  if (!eventId) {
    return undefined;
  }
  const eventCreatedAt = asString(raw.created_at);
  const issueCreatedAt = asString(issue.created_at);
  const detail = {
    eventId,
    issueNumber,
    ...(eventCreatedAt ? { eventCreatedAt } : {}),
    ...(issueCreatedAt ? { issueCreatedAt } : {}),
  };
  if (context.delivered.has(issueNumber)) {
    return { reason: "already_delivered", ...detail };
  }
  const createdSecond = toEpochSecond(issueCreatedAt);
  if (createdSecond !== undefined && context.activationSecond !== undefined
      && createdSecond < context.activationSecond) {
    return { reason: "created_before_activation", ...detail };
  }
  return undefined;
}

function recordIssueOpenedFilter(
  previous: IssueOpenedFiltered | undefined,
  suppression: IssueOpenedSuppression,
): IssueOpenedFiltered {
  return { ...suppression, count: (previous?.count ?? 0) + 1 };
}

function describeIssueOpenedSuppression(suppression: IssueOpenedSuppression): string {
  return [
    "github.repo.events suppressed a republished IssuesEvent.opened",
    `reason=${suppression.reason}`,
    `issue=${suppression.issueNumber}`,
    `event=${suppression.eventId}`,
    `event_created_at=${suppression.eventCreatedAt ?? "unknown"}`,
    `issue_created_at=${suppression.issueCreatedAt ?? "unknown"}`,
  ].join(" ");
}

function boundSeenIssueOpened(seen: Set<number>): number[] {
  return sortedUniqueNumbers(seen).slice(-MAX_SEEN_ISSUE_OPENED);
}

function decodeSeenIssueNumbers(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const numbers = raw.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return numbers.length > 0 ? numbers : undefined;
}

function decodeIssueOpenedFilter(raw: unknown): IssueOpenedFiltered | undefined {
  const record = asRecord(raw);
  const reason = asString(record.reason);
  if (reason !== "already_delivered" && reason !== "created_before_activation") {
    return undefined;
  }
  const issueNumber = asNumber(record.issueNumber);
  const eventId = asString(record.eventId);
  if (issueNumber === undefined || !eventId) {
    return undefined;
  }
  const eventCreatedAt = asString(record.eventCreatedAt);
  const issueCreatedAt = asString(record.issueCreatedAt);
  return {
    reason,
    eventId,
    issueNumber,
    ...(eventCreatedAt ? { eventCreatedAt } : {}),
    ...(issueCreatedAt ? { issueCreatedAt } : {}),
    count: asNumber(record.count) ?? 1,
  };
}

function toEpochSecond(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : undefined;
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
  options: { eventTypes?: string[]; instance?: string },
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
  const repoId = asRecord(raw.repo).id;
  const businessKeys = eventType === "PullRequestReviewCommentEvent"
    ? reviewCommentBusinessKeys(options.instance, repoId, comment.id, action === "created")
    : eventType === "PullRequestEvent"
      ? pullBusinessKeys(options.instance, repoId, pullRequest.number ?? payload.number, action === "opened")
      : {};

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
    merged: asBoolean(pullRequest.merged) ?? (eventType === "PullRequestEvent" && action === "merged"),
    ...(asNumber(comment.id) ? { commentId: asNumber(comment.id) } : {}),
    ...(asNumber(review.id) ? { reviewId: asNumber(review.id) } : {}),
  };

  return {
    eventId: `github:${repoRef}:event:${eventId}`,
    ...businessKeys,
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
  const summary = buildEventSummary(author, eventType, action, isPullRequest, number, title);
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
  eventType: string,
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
  const actionObject = eventType === "IssueCommentEvent" ? "a comment"
    : eventType === "PullRequestReviewCommentEvent" ? "an inline comment"
    : eventType === "PullRequestReviewEvent" ? "a review"
    : null;
  if (actionObject) {
    parts.push(actionObject);
  }
  if (number !== undefined) {
    if (actionObject) {
      parts.push("on");
    }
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
  // Compensation only synthesizes PullRequestEvent.opened; a projection that
  // excludes that type has nothing to deliver, so the scan is skipped.
  if (!(options.eventTypes ?? DEFAULT_REPO_EVENT_TYPES).includes("PullRequestEvent")) {
    return { events: [], hasMore: false };
  }
  const watermark = state.pullsWatermark;
  if (!watermark) {
    // Baseline feed was empty so no upstream timestamp was available yet.
    // Seed the pulls watermark/baseline from page 1 of /pulls without replaying
    // historical PRs; an empty /pulls list proves no prior PRs exist.
    let pulls: Array<Record<string, unknown>>;
    try {
      pulls = await api.listPulls(owner, repo, {
        state: "all",
        sort: "updated",
        direction: "desc",
        perPage: MAX_PULLS_PER_POLL,
        page: 1,
      });
    } catch (error) {
      if (error instanceof GithubApiError && (error.status === 403 || error.status === 404)) {
        return { events: [], hasMore: false };
      }
      throw error;
    }
    const newestUpdated = maxIsoTimestamp(...pulls.map((raw) => asString(asRecord(raw).updated_at)));
    const newestCreated = maxIsoTimestamp(...pulls.map((raw) => asString(asRecord(raw).created_at)));
    state.pullsWatermark = newestUpdated ?? EPOCH_ISO_SECOND;
    if (newestCreated !== undefined) {
      state.pullsBaseline = newestCreated;
    }
    return { events: [], hasMore: false };
  }
  // Never infer activation from a legacy watermark: it may have advanced
  // past the creation of a PR that is only now visible in /pulls.
  const baselineSecond = state.pullsBaseline === undefined
    ? undefined
    : Math.floor(Date.parse(state.pullsBaseline) / 1000);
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
      if (updatedAt && (!newestUpdated || isTimestampAfter(updatedAt, newestUpdated))) {
        newestUpdated = updatedAt;
      }
      // Sorted by updated desc: the first pull at or before the watermark
      // closes the eligible window for this scan.
      if (updatedAt && isTimestampAtOrBefore(updatedAt, watermark)) {
        windowExhausted = true;
        break scan;
      }
      if (!number || !updatedAt || seenPrOpened.has(number)) {
        continue;
      }
      const createdAt = asString(pull.created_at);
      if (baselineSecond !== undefined) {
        // GitHub timestamps have second precision. Require positive evidence
        // of a later creation, irrespective of the PR's current state.
        const createdSecond = Math.floor(Date.parse(createdAt ?? "") / 1000);
        if (!(createdSecond > baselineSecond)) {
          continue;
        }
      }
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
      events.push(syntheticPrOpenedEvent(`${owner}/${repo}`, pull, api.businessInstance));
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
  if (scanComplete && newestUpdated && isTimestampAfter(newestUpdated, watermark)) {
    state.pullsWatermark = canonicalIsoSecond(newestUpdated) ?? newestUpdated;
  }
  return { events, hasMore: !scanComplete };
}

function syntheticPrOpenedEvent(repoRef: string, pull: Record<string, unknown>, instance: string | undefined): PluginEvent {
  const number = asNumber(pull.number) as number;
  const user = asRecord(pull.user);
  const head = asRecord(pull.head);
  const title = asString(pull.title) ?? null;
  return {
    eventId: `github:${repoRef}:pr_opened:${number}`,
    ...pullBusinessKeys(instance, pullBaseRepoId(pull), pull.number, true),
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
  return sortedUniqueNumbers(seen).slice(-MAX_SEEN_PR_OPENED);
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
