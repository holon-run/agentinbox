/**
 * `github.pr.activity` inbound event plane.
 *
 * PR-scoped view of the repository event feed, intended for task-scoped
 * subscriptions ("watch one PR until it merges or closes"):
 * - first poll emits a baseline snapshot fetched from the PR API, which
 *   compensates the missing `PullRequestEvent.opened` problem for PRs that
 *   predate the subscription (#221);
 * - subsequent polls re-use the repo feed full-page pull with a PR filter;
 * - PR closed/merged events carry `lifecycle.terminal` when the PR is
 *   currently closed, so the host can auto-retire the binding,
 *   with a one-shot synthetic terminal event as a safety net when the feed
 *   itself drops the closed event.
 */

import { pullBaseRepoId, pullBusinessKeys } from "./business_keys";
import { encodeCursor, invalidParams, PluginEvent, PluginRpcError } from "./contract";
import { GithubApi, GithubApiError } from "./github_api";
import { DEFAULT_REPO_EVENT_TYPES, normalizeRepoEventItem } from "./repo_events";
import { checkpointFeedWindow, decodeSeenFeedIds, FeedEntry, readRepoFeedWindowInfo, unseenFeedEntries } from "./repo_feed";
import { activityKey, decodeReconcileState, newReconcileState, reconcilePrActivity, ReconcileState, rememberActivity } from "./pr_reconcile";
import {
  argumentScopeDigest,
  asBoolean,
  asNumber,
  asRecord,
  asString,
  maxIsoTimestamp,
  parseRepoRef,
  sortedUniqueStrings,
  truncateText,
} from "./shared";

export const PR_ACTIVITY_EVENT_NAME = "github.pr.activity";

const DEFAULT_PR_POLL_INTERVAL_SECS = 30;
const PENDING_TTL_MS = 5 * 60 * 1000;
const RECONCILE_INTERVAL_MS = 2 * 60 * 1000;
const MAX_PENDING = 600;

export interface PrActivityArguments {
  repo: string;
  number: number;
  eventTypes?: string[];
  pollIntervalSecs?: number;
  ownIssueCommentIds?: ReadonlySet<number>;
  ownReviewCommentIds?: ReadonlySet<number>;
}

interface PrActivityCursorState {
  v: 3;
  kind: "pr.activity";
  /**
   * Argument-scope digest (repo, number, filters, own-comment ids). A cursor
   * scoped to other arguments is rejected instead of leaking PR state.
   */
  scope?: string;
  seenEventIds: string[];
  baselineDone?: boolean;
  terminalFingerprint?: string;
  reconcile?: ReconcileState;
  feedHead?: string[];
  pending: Record<string, number>;
  gapReported?: boolean;
}

export interface PrActivityPollOutcome {
  events: PluginEvent[];
  cursor: string | null;
  hasMore: boolean;
  nextPollMs: number;
}

export function parsePrActivityArguments(raw: Record<string, unknown>): PrActivityArguments {
  const repo = asString(raw.repo);
  if (!repo) {
    throw invalidParams("github.pr.activity requires arguments.repo", { field: "repo" });
  }
  parseRepoRef(repo);
  const number = asNumber(raw.number);
  if (number === undefined || !Number.isInteger(number) || number <= 0) {
    throw invalidParams("github.pr.activity requires a positive integer arguments.number", { field: "number" });
  }
  const pollIntervalSecs = asNumber(raw.pollIntervalSecs);
  return {
    repo,
    number,
    ...(raw.eventTypes !== undefined ? { eventTypes: prEventTypes(raw.eventTypes) } : {}),
    ...(pollIntervalSecs && pollIntervalSecs > 0 ? { pollIntervalSecs } : {}),
    ownIssueCommentIds: ownCommentIds(raw, "ownIssueCommentIds"),
    ownReviewCommentIds: ownCommentIds(raw, "ownReviewCommentIds"),
  };
}

function ownCommentIds(raw: Record<string, unknown>, field: "ownIssueCommentIds" | "ownReviewCommentIds"): ReadonlySet<number> | undefined {
  const ids = raw[field];
  if (ids === undefined) return undefined;
  if (!Array.isArray(ids) || ids.some((id) => !Number.isSafeInteger(id) || id <= 0) || new Set(ids).size !== ids.length) {
    throw invalidParams(`${field} must be an array of unique positive safe integers`, { field });
  }
  return new Set(ids);
}

function applyOwnCommentWakeHint(item: PluginEvent, args: PrActivityArguments): void {
  if (item.data.action !== "created") return;
  const ids = item.data.eventType === "IssueCommentEvent" ? args.ownIssueCommentIds
    : item.data.eventType === "PullRequestReviewCommentEvent" ? args.ownReviewCommentIds
    : undefined;
  const commentId = asNumber(item.data.commentId);
  const inbox = item._meta?.["io.holon.inbox"];
  if (commentId !== undefined && ids?.has(commentId) && inbox) {
    item._meta = { ...item._meta, "io.holon.inbox": { ...inbox, wakeClass: "record_only" } };
  }
}

function prEventTypes(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const items = raw.filter((item): item is string => typeof item === "string" && item.length > 0);
  return items.length > 0 ? items : undefined;
}

export async function pollPrActivity(
  api: GithubApi,
  rawArgs: Record<string, unknown>,
  rawCursor: string | null | undefined,
  options: { maxEvents?: number; maxAgeMs?: number; log?: (message: string) => void },
): Promise<PrActivityPollOutcome> {
  const args = parsePrActivityArguments(rawArgs);
  const { owner, name: repo } = parseRepoRef(args.repo);
  const argsScope = prActivityCursorScope(args);
  const decoded = decodeCursorState(rawCursor, args, argsScope);
  const cursorState = decoded.state;
  if (decoded.diagnostic) {
    options.log?.(decoded.diagnostic);
  }
  const now = api.now();
  const nextPollMs = Math.max(5, (args.pollIntervalSecs ?? DEFAULT_PR_POLL_INTERVAL_SECS) * 1000);

  const pull = await api.getPull(owner, repo, args.number).catch((error: unknown) => {
    if (error instanceof GithubApiError && error.status === 404) {
      throw invalidParams(`pull request ${args.repo}#${args.number} does not exist`, { status: 404 });
    }
    throw error;
  });
  const prState = asString(pull.state) ?? "unknown";
  const prMerged = asBoolean(pull.merged) ?? false;
  const repoId = pull.number === args.number ? pullBaseRepoId(pull) : undefined;
  const prKeys = pullBusinessKeys(api.businessInstance, repoId, pull.number);
  const fingerprint = terminalFingerprint(pull);
  const { entries: window, saturated } = await readRepoFeedWindowInfo(api, owner, repo);
  const eventTypes = args.eventTypes ?? DEFAULT_REPO_EVENT_TYPES.filter((type) => type.startsWith("PullRequest") || type === "IssueCommentEvent");
  const upstreamReconcileSince = derivePrReconcileSince(pull, window, args, eventTypes, api.businessInstance);

  if (!cursorState) {
    // Baseline poll: capture the feed head without replaying history, then
    // deliver one observed snapshot so a late subscriber immediately learns
    // the PR's current state (#221 compensation for pre-existing PRs).
    const baseline: PrActivityCursorState = {
      v: 3,
      kind: "pr.activity",
      scope: argsScope,
      baselineDone: true,
      seenEventIds: window.map(({ id }) => id),
      feedHead: window.map(({ id }) => id),
      reconcile: newReconcileState(upstreamReconcileSince),
      pending: {},
      terminalFingerprint: fingerprint,
    };
    return {
      events: [{ ...baselineEvent(args.repo, args.number, pull), ...prKeys }],
      cursor: encodeState(baseline),
      hasMore: false,
      nextPollMs,
    };
  }

  const state = cursorState;
  const seen = new Set(state.seenEventIds);
  const previous = new Set(state.feedHead ?? state.seenEventIds);
  const overlap = window.some(({ id }) => previous.has(id));
  const possibleGap = !overlap && (saturated || (state.feedHead !== undefined && previous.size > 0));
  // Legacy v1/v2 cursors lack a reconciliation watermark; derive one
  // deterministically from upstream PR state instead of local wall clock.
  if (state.reconcile === undefined) {
    options.log?.(`github.pr.activity legacy cursor compatibility reason=legacy_missing_reconcile repo=${args.repo} number=${args.number}`);
  }
  const reconcile = state.reconcile ?? newReconcileState(upstreamReconcileSince);
  const keys = new Set(reconcile.keys);
  const maxEvents = clampPrMaxEvents(options.maxEvents);
  const events: PluginEvent[] = [];
  let hasMore = false;
  const add = (item: PluginEvent) => {
    if (events.length >= maxEvents) {
      hasMore = true;
      return false;
    }
    applyOwnCommentWakeHint(item, args);
    events.push(item);
    return true;
  };
  const terminal: PluginEvent[] = [];
  for (const { id, raw } of unseenFeedEntries(window, seen)) {
    const item = normalizeRepoEventItem(args.repo, raw, { eventTypes, instance: api.businessInstance });
    const attribution = item ? attributeToPull(item, raw, args) : "other";
    if (attribution === "unknown"
        && (options.maxAgeMs === undefined || !isOlderThan(item!.timestamp, options.maxAgeMs, now))) {
      if (state.pending[id] === undefined && Object.keys(state.pending).length >= MAX_PENDING) {
        throw new PluginRpcError(-32001, "GitHub PR activity has too many unattributed feed entries", {
          reason: "activity_attribution_capacity", possibleGap: true,
        });
      }
      state.pending[id] ??= now.getTime();
      continue;
    }
    if (!item || attribution !== "target"
        || (options.maxAgeMs !== undefined && isOlderThan(item.timestamp, options.maxAgeMs, now))) {
      seen.add(id);
      delete state.pending[id];
      continue;
    }
    // Re-normalize enriched payloads so inbox grouping and summary carry the
    // same PR attribution as the delivered data. Business keys stay based on
    // the original structured IDs, not this subscription's inferred number.
    const enriched = item.data.number !== args.number || item.data.isPullRequest !== true
      ? {
          ...enrichPrAttribution(args, raw, eventTypes),
          ...(item.entityKey ? { entityKey: item.entityKey } : {}),
          ...(item.operationKey ? { operationKey: item.operationKey } : {}),
        }
      : item;
    const key = activityKey(enriched);
    if (key && (keys.has(key) || (state.reconcile !== undefined && predatesBaseline(enriched, raw, reconcile.since)))) {
      seen.add(id);
      delete state.pending[id];
      continue;
    }
    enriched.name = PR_ACTIVITY_EVENT_NAME;
    if (!add(enriched)) continue;
    if (key) rememberActivity(keys, key);
    // Replayed or late close events must not retire a now-open PR's binding.
    if (prState === "closed" && enriched.data.eventType === "PullRequestEvent"
        && (enriched.data.action === "closed" || enriched.data.action === "merged")) {
      terminal.push(enriched);
    }
    seen.add(id);
    delete state.pending[id];
  }

  // A v1/v2 cursor has no time watermark. Preserve raw replay behaviour for
  // that poll, then persist a watermark for future reconciliation.
  const checkTerminal = prState === "closed" && fingerprint !== state.terminalFingerprint && fingerprint !== reconcile.checkedTerminal;
  if ((possibleGap && !state.gapReported)
      || (state.reconcile && (checkTerminal || now.getTime() >= (reconcile.nextScanAt ?? 0)))) {
    reconcile.nextScanAt = undefined;
    const more = await reconcilePrActivity(api, owner, repo, args.repo, args.number, reconcile, keys, eventTypes, (item) => {
      item.name = PR_ACTIVITY_EVENT_NAME;
      return add(item);
    }, options.maxAgeMs, now, repoId);
    hasMore ||= more;
    if (!more) {
      reconcile.nextScanAt = nextReconcileBucketMs(now.getTime(), RECONCILE_INTERVAL_MS);
      if (checkTerminal) reconcile.checkedTerminal = fingerprint;
    }
  }
  reconcile.keys = sortedUniqueStrings(keys);
  state.reconcile = reconcile;

  const expired = Object.entries(state.pending).filter(([, first]) => now.getTime() - first >= PENDING_TTL_MS);
  if (expired.length && add(gapEvent(args, "pr_attribution_expired", expired[0][0], now, expired.length))) {
    for (const [id] of expired) {
      seen.add(id);
      delete state.pending[id];
    }
  }
  if (!possibleGap) {
    state.gapReported = false;
  } else if (!state.gapReported && add(gapEvent(args, "repository_window_no_overlap", stableGapAnchor(window, state, pull), now))) {
    state.gapReported = true;
  }

  // Don't retire the binding before recoverable comments or diagnostics have
  // drained. The safety net will carry terminal metadata on a later poll.
  if (!hasMore && Object.keys(state.pending).length === 0) {
    for (const item of terminal) {
      item._meta = { ...(item._meta ?? {}), "io.holon.inbox": withTerminalLifecycle(item._meta?.["io.holon.inbox"], prMerged ? "merged" : "closed") };
    }
    if (prState === "closed" && fingerprint && state.terminalFingerprint !== fingerprint
        && add({ ...syntheticTerminalEvent(args.repo, args.number, pull), ...prKeys })) {
      state.terminalFingerprint = fingerprint;
    }
  }

  // Keep the old comparison window until a possible gap has been surfaced,
  // and across pagination so one gap does not generate alerts for every page.
  if (!hasMore) state.feedHead = window.map(({ id }) => id);
  state.seenEventIds = checkpointFeedWindow(window, seen);
  return { events, cursor: encodeState(state), hasMore, nextPollMs };
}

function clampPrMaxEvents(maxEvents: number | undefined): number {
  if (typeof maxEvents !== "number" || !Number.isFinite(maxEvents) || maxEvents <= 0) {
    return 50;
  }
  return Math.floor(maxEvents);
}

function attributeToPull(item: PluginEvent, raw: Record<string, unknown>, args: PrActivityArguments): "target" | "other" | "unknown" {
  const type = asString(item.data.eventType) ?? "";
  const payload = asRecord(raw.payload);
  const issue = asRecord(payload.issue);
  const pull = asRecord(payload.pull_request);
  const comment = asRecord(payload.comment);
  const review = asRecord(payload.review);
  const number = asNumber(pull.number) ?? asNumber(issue.number) ?? asNumber(payload.number);
  if (!type.startsWith("PullRequest") && type !== "IssueCommentEvent") {
    return item.data.number === args.number && item.data.isPullRequest === true ? "target" : "other";
  }
  if (number !== undefined) return number === args.number ? "target" : "other";
  for (const candidate of [
    pull.url, pull.html_url, issue.url, issue.html_url, comment.pull_request_url,
    comment.issue_url, comment.html_url, review.pull_request_url, review.html_url,
  ]) {
    const url = asString(candidate);
    if (!url) continue;
    const match = url.match(/\/([^/?#]+\/[^/?#]+)\/(?:pulls?|issues)\/(\d+)(?:[/?#]|$)/i);
    if (match) {
      return match[1].toLowerCase() === args.repo.toLowerCase() && Number(match[2]) === args.number ? "target" : "other";
    }
  }
  return "unknown";
}

function enrichPrAttribution(args: PrActivityArguments, raw: Record<string, unknown>, eventTypes: string[]): PluginEvent {
  const payload = asRecord(raw.payload);
  const issue = asRecord(payload.issue);
  return normalizeRepoEventItem(args.repo, {
    ...raw,
    payload: {
      ...payload,
      pull_request: { ...asRecord(payload.pull_request), number: args.number },
      ...(raw.type === "IssueCommentEvent" ? {
        issue: { ...issue, number: args.number, pull_request: { url: `/pulls/${args.number}` } },
      } : {}),
    },
  }, { eventTypes })!;
}

function predatesBaseline(item: PluginEvent, raw: Record<string, unknown>, since: string): boolean {
  const payload = asRecord(raw.payload);
  const timestamp = item.data.eventType === "PullRequestReviewEvent"
    ? asString(asRecord(payload.review).submitted_at) : asString(asRecord(payload.comment).created_at);
  return Date.parse(timestamp ?? item.timestamp) < Date.parse(since);
}

function gapEvent(args: PrActivityArguments, reason: string, anchor: string, now: Date, count?: number): PluginEvent {
  return {
    eventId: `github:${args.repo}:pr:${args.number}:activity-gap:${reason}:${anchor}`,
    name: PR_ACTIVITY_EVENT_NAME,
    timestamp: now.toISOString(),
    data: {
      repo: args.repo, number: args.number, isPullRequest: true,
      eventType: "ActivityGap", action: "activity_gap", reason, possibleGap: true, synthetic: true,
      ...(count === undefined ? {} : { unresolvedCount: count }),
    },
    _meta: { "io.holon.inbox": {
      subject: `repo:${args.repo}:pr:${args.number}`,
      summary: `PR #${args.number}: possible GitHub activity gap (${reason})`,
      wakeClass: "immediate",
    } },
  };
}

function terminalFingerprint(pull: Record<string, unknown>): string | undefined {
  const state = asString(pull.state);
  if (!state) {
    return undefined;
  }
  const closedAt = asString(pull.closed_at) ?? asString(pull.merged_at) ?? "";
  const merged = asBoolean(pull.merged) ?? false;
  return `${state}:${merged}:${closedAt}`;
}

function withTerminalLifecycle(
  existing: import("./contract").HolonInboxMeta | undefined,
  result: "merged" | "closed",
): import("./contract").HolonInboxMeta {
  return {
    ...(existing ?? { subject: "" }),
    wakeClass: "immediate",
    lifecycle: { terminal: true, state: "closed", result },
  };
}

function baselineEvent(repoRef: string, number: number, pull: Record<string, unknown>): PluginEvent {
  const head = asRecord(pull.head);
  const base = asRecord(pull.base);
  const user = asRecord(pull.user);
  const state = asString(pull.state) ?? "unknown";
  const merged = asBoolean(pull.merged) ?? false;
  const title = asString(pull.title) ?? null;
  const headSha = asString(head.sha);
  const eventId = `github:${repoRef}:pr:${number}:observed:${state}:${merged ? "merged" : "open"}:${headSha ?? "unknown"}`;
  const data: Record<string, unknown> = {
    repo: repoRef,
    eventType: "PullRequestEvent",
    action: "observed",
    number,
    isPullRequest: true,
    author: asString(user.login) ?? null,
    title,
    body: asString(pull.body) ?? null,
    url: asString(pull.html_url) ?? null,
    state,
    merged,
    draft: asBoolean(pull.draft) ?? false,
    ...(asString(head.ref) ? { headBranch: asString(head.ref) } : {}),
    ...(headSha ? { headSha } : {}),
    ...(asString(base.ref) ? { baseBranch: asString(base.ref) } : {}),
    ...(asString(pull.merged_at) ? { mergedAt: asString(pull.merged_at) } : {}),
    ...(asString(pull.closed_at) ? { closedAt: asString(pull.closed_at) } : {}),
    ...(asString(pull.updated_at) ? { updatedAt: asString(pull.updated_at) } : {}),
    synthetic: true,
    reason: "baseline_snapshot",
  };
  const meta: import("./contract").HolonInboxMeta = {
    subject: `repo:${repoRef}:pr:${number}`,
    summary: `PR #${number} ${state}${merged ? " (merged)" : ""}: ${truncateText(title, 120) ?? "no title"}`,
    wakeClass: "immediate",
  };
  if (state === "closed") {
    meta.lifecycle = { terminal: true, state: "closed", result: merged ? "merged" : "closed" };
  }
  return { eventId, name: PR_ACTIVITY_EVENT_NAME, timestamp: asString(pull.updated_at) ?? new Date().toISOString(), data, _meta: { "io.holon.inbox": meta } };
}

function syntheticTerminalEvent(repoRef: string, number: number, pull: Record<string, unknown>): PluginEvent {
  const merged = asBoolean(pull.merged) ?? false;
  // #376 review: keep the terminal eventId stable across cursor retries even
  // when GitHub omits closed_at/merged_at; fall back to updated_at, not now.
  const closedAt = asString(pull.closed_at) ?? asString(pull.merged_at) ?? asString(pull.updated_at) ?? "";
  return {
    eventId: `github:${repoRef}:pr:${number}:terminal:${merged ? "merged" : "closed"}:${closedAt}`,
    name: PR_ACTIVITY_EVENT_NAME,
    timestamp: closedAt,
    data: {
      repo: repoRef,
      eventType: "PullRequestEvent",
      action: "closed",
      number,
      isPullRequest: true,
      state: "closed",
      merged,
      url: asString(pull.html_url) ?? null,
      ...(asString(pull.merged_at) ? { mergedAt: asString(pull.merged_at) } : {}),
      synthetic: true,
      reason: "terminal_safety_net",
    },
    _meta: {
      "io.holon.inbox": {
        subject: `repo:${repoRef}:pr:${number}`,
        summary: `PR #${number} ${merged ? "merged" : "closed"}`,
        wakeClass: "immediate",
        lifecycle: { terminal: true, state: "closed", result: merged ? "merged" : "closed" },
      },
    },
  };
}

interface DecodedPrActivityCursor {
  state: PrActivityCursorState | null;
  diagnostic?: string;
}

function derivePrReconcileSince(
  pull: Record<string, unknown>,
  window: FeedEntry[],
  args: PrActivityArguments,
  eventTypes: string[],
  instance: string | undefined,
): string | undefined {
  const timestamps: Array<string | undefined> = [
    asString(pull.updated_at),
    asString(pull.closed_at),
    asString(pull.merged_at),
    asString(pull.created_at),
  ];
  for (const { raw } of window) {
    const item = normalizeRepoEventItem(args.repo, raw, { eventTypes, instance });
    if (item && attributeToPull(item, raw, args) === "target") {
      timestamps.push(asString(raw.created_at));
    }
  }
  return maxIsoTimestamp(...timestamps);
}

function nextReconcileBucketMs(nowMs: number, intervalMs: number): number {
  return Math.floor(nowMs / intervalMs + 1) * intervalMs;
}

function decodeCursorState(
  rawCursor: string | null | undefined,
  args: PrActivityArguments,
  scope: string,
): DecodedPrActivityCursor {
  if (rawCursor === null || rawCursor === undefined || rawCursor === "") {
    return { state: null };
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(rawCursor, "base64url").toString("utf8"));
  } catch {
    throw invalidParams("pr.activity cursor is malformed", { field: "cursor", reason: "malformed" });
  }
  const record = asRecord(value);
  if (record.kind !== "pr.activity") {
    throw invalidParams("cursor does not belong to github.pr.activity", { field: "cursor", reason: "wrong_kind" });
  }
  const recordScope = asString(record.scope);
  if (recordScope === undefined) {
    // Legacy cursor (pre-scope): it records neither repo nor number, so its
    // terminal fingerprints, reconciliation and pending state cannot be
    // attributed safely. Fall back to a fresh baseline poll.
    return {
      state: null,
      diagnostic: `github.pr.activity legacy cursor reset reason=legacy_missing_scope repo=${args.repo} number=${args.number}`,
    };
  }
  if (recordScope !== scope) {
    throw invalidParams("cursor does not belong to these arguments", { field: "cursor", reason: "wrong_scope" });
  }
  const modern = record.v === 3;
  const pending: Record<string, number> = Object.create(null);
  if (modern) {
    const entries = Object.entries(asRecord(record.pending));
    if (entries.length > MAX_PENDING || entries.some(([id, first]) => !/^\d+$/.test(id)
      || typeof first !== "number" || !Number.isSafeInteger(first))) {
      throw invalidParams("Invalid GitHub PR attribution cursor", { field: "cursor", reason: "invalid_state" });
    }
    for (const [id, first] of entries) pending[id] = first as number;
  }
  return {
    state: {
      v: 3,
      kind: "pr.activity",
      scope,
      seenEventIds: decodeSeenFeedIds(modern ? { ...record, v: 2 } : record),
      baselineDone: asBoolean(record.baselineDone),
      terminalFingerprint: asString(record.terminalFingerprint),
      ...(modern ? {
        reconcile: decodeReconcileState(record.reconcile),
        feedHead: record.feedHead === undefined ? undefined : decodeSeenFeedIds({ v: 2, seenEventIds: record.feedHead }),
        gapReported: asBoolean(record.gapReported),
      } : {}),
      pending,
    },
    ...(modern ? {} : {
      diagnostic: `github.pr.activity legacy cursor compatibility reason=legacy_pre_v3_cursor repo=${args.repo} number=${args.number}`,
    }),
  };
}

function encodeState(state: PrActivityCursorState): string {
  return encodeCursor(state);
}

function isOlderThan(timestamp: string, maxAgeMs: number, now: Date): boolean {
  const eventMs = Date.parse(timestamp);
  const nowMs = now.getTime();
  return Number.isFinite(eventMs) && Number.isFinite(nowMs) && nowMs - eventMs > maxAgeMs;
}

/** JSON-safe view of the scope-defining arguments for the cursor digest. */
export function prActivityCursorScope(args: PrActivityArguments): string {
  return argumentScopeDigest(prActivityScopeArguments(args));
}

function prActivityScopeArguments(args: PrActivityArguments): Record<string, unknown> {
  return {
    repo: args.repo,
    number: args.number,
    ...(args.eventTypes ? { eventTypes: [...args.eventTypes] } : {}),
    ...(args.ownIssueCommentIds ? { ownIssueCommentIds: [...args.ownIssueCommentIds].sort((a, b) => a - b) } : {}),
    ...(args.ownReviewCommentIds ? { ownReviewCommentIds: [...args.ownReviewCommentIds].sort((a, b) => a - b) } : {}),
  };
}

/**
 * #376 review: the activity-gap eventId anchor must be stable across retries
 * of the same cursor. Prefer the oldest id of the current feed window; when
 * the window is empty, fall back to the newest checkpointed feed id and
 * finally the PR's updated_at - never the wall clock.
 */
function stableGapAnchor(
  window: Array<{ id: string }>,
  state: PrActivityCursorState,
  pull: Record<string, unknown>,
): string {
  if (window[0]?.id !== undefined) return window[0].id;
  const lastHead = state.feedHead?.[state.feedHead.length - 1];
  if (lastHead !== undefined) return lastHead;
  const lastSeen = state.seenEventIds[state.seenEventIds.length - 1];
  if (lastSeen !== undefined) return lastSeen;
  return asString(pull.updated_at) ?? "unknown";
}
