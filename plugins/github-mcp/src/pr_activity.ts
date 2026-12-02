/**
 * `github.pr.activity` inbound event plane.
 *
 * PR-scoped view of the repository event feed, intended for task-scoped
 * subscriptions ("watch one PR until it merges or closes"):
 * - first poll emits a baseline snapshot fetched from the PR API, which
 *   compensates the missing `PullRequestEvent.opened` problem for PRs that
 *   predate the subscription (#221);
 * - subsequent polls re-use the repo feed full-page pull with a PR filter;
 * - PR closed/merged events carry `lifecycle.terminal` so the host can
 *   auto-retire the binding (RFC "Ephemeral Subscription Auto-Retirement"),
 *   with a one-shot synthetic terminal event as a safety net when the feed
 *   itself drops the closed event.
 */

import { invalidParams, PluginEvent } from "./contract";
import { GithubApi, GithubApiError } from "./github_api";
import { collectFreshFeedEvents, DEFAULT_REPO_EVENT_TYPES, highestFeedEventId, normalizeRepoEventItem } from "./repo_events";
import { asBoolean, asNumber, asRecord, asString, compareGithubEventIds, parseRepoRef, truncateText } from "./shared";

export const PR_ACTIVITY_EVENT_NAME = "github.pr.activity";

const DEFAULT_PR_POLL_INTERVAL_SECS = 30;

export interface PrActivityArguments {
  repo: string;
  number: number;
  eventTypes?: string[];
  pollIntervalSecs?: number;
}

interface PrActivityCursorState {
  v: 1;
  kind: "pr.activity";
  lastEventId?: string;
  baselineDone?: boolean;
  terminalFingerprint?: string;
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
    throw new Error("github.pr.activity requires arguments.repo");
  }
  parseRepoRef(repo);
  const number = asNumber(raw.number);
  if (number === undefined || !Number.isInteger(number) || number <= 0) {
    throw new Error("github.pr.activity requires a positive integer arguments.number");
  }
  const pollIntervalSecs = asNumber(raw.pollIntervalSecs);
  return {
    repo,
    number,
    ...(raw.eventTypes !== undefined ? { eventTypes: prEventTypes(raw.eventTypes) } : {}),
    ...(pollIntervalSecs && pollIntervalSecs > 0 ? { pollIntervalSecs } : {}),
  };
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
  options: { maxEvents?: number; maxAgeMs?: number },
): Promise<PrActivityPollOutcome> {
  const args = parsePrActivityArguments(rawArgs);
  const { owner, name: repo } = parseRepoRef(args.repo);
  const cursorState = decodeCursorState(rawCursor);
  const nextPollMs = Math.max(5, (args.pollIntervalSecs ?? DEFAULT_PR_POLL_INTERVAL_SECS) * 1000);

  const pull = await api.getPull(owner, repo, args.number).catch((error: unknown) => {
    if (error instanceof GithubApiError && error.status === 404) {
      throw invalidParams(`pull request ${args.repo}#${args.number} does not exist`, { status: 404 });
    }
    throw error;
  });
  const prState = asString(pull.state) ?? "unknown";
  const prMerged = asBoolean(pull.merged) ?? false;

  if (!cursorState) {
    // Baseline poll: capture the feed head without replaying history, then
    // deliver one observed snapshot so a late subscriber immediately learns
    // the PR's current state (#221 compensation for pre-existing PRs).
    const feed = await api.listRepoEvents(owner, repo, { perPage: 100 });
    const baseline: PrActivityCursorState = {
      v: 1,
      kind: "pr.activity",
      baselineDone: true,
      lastEventId: highestFeedEventId(feed),
      terminalFingerprint: terminalFingerprint(pull),
    };
    return {
      events: [baselineEvent(args.repo, args.number, pull)],
      cursor: encodeState(baseline),
      hasMore: false,
      nextPollMs,
    };
  }

  const state: PrActivityCursorState = {
    v: 1,
    kind: "pr.activity",
    lastEventId: cursorState.lastEventId,
    baselineDone: cursorState.baselineDone,
    terminalFingerprint: cursorState.terminalFingerprint,
  };

  const eventTypes = args.eventTypes ?? DEFAULT_REPO_EVENT_TYPES.filter((type) => type.startsWith("PullRequest") || type === "IssueCommentEvent");
  const { collected, highestId } = await collectFreshFeedEvents(api, owner, repo, state.lastEventId, 100);

  const maxEvents = clampPrMaxEvents(options.maxEvents);

  // Candidates are feed events for this PR that passed every projection
  // filter. Each carries this plane's event name so consumers can identify
  // the subscribed event, not the repo-wide one.
  const candidates: PluginEvent[] = [];
  const candidateIds: string[] = [];
  for (const raw of collected) {
    const item = normalizeRepoEventItem(args.repo, raw, { eventTypes });
    if (!item) {
      continue;
    }
    if (item.data.number !== args.number || item.data.isPullRequest !== true) {
      continue;
    }
    if (options.maxAgeMs !== undefined && isOlderThan(item.timestamp, options.maxAgeMs, api.now())) {
      continue;
    }
    if (item.data.eventType === "PullRequestEvent" && (item.data.action === "closed" || item.data.action === "merged")) {
      item._meta = { ...(item._meta ?? {}), "io.holon.inbox": withTerminalLifecycle(item._meta?.["io.holon.inbox"], prMerged ? "merged" : "closed") };
    }
    item.name = PR_ACTIVITY_EVENT_NAME;
    candidates.push(item);
    candidateIds.push(asString(asRecord(raw).id) ?? "");
  }

  // Safety net: the public feed sometimes drops the closed event entirely
  // (#221). One synthetic terminal candidate per close transition joins the
  // same delivery budget as the feed events.
  const fingerprint = terminalFingerprint(pull);
  const terminalCandidate = prState === "closed" && fingerprint && state.terminalFingerprint !== fingerprint
    ? syntheticTerminalEvent(args.repo, args.number, pull)
    : null;

  const combined = terminalCandidate ? [...candidates, terminalCandidate] : candidates;
  let hasMore = false;
  let events = combined;
  if (combined.length > maxEvents) {
    events = combined.slice(0, maxEvents);
    hasMore = true;
  }

  // Checkpoint: advance past intentionally filtered feed events only when
  // nothing was truncated; under truncation stop at the last delivered id so
  // the next poll resumes the undelivered remainder.
  const checkpointId = hasMore ? candidateIds[maxEvents - 1] : highestId;
  if (checkpointId && (!state.lastEventId || compareGithubEventIds(checkpointId, state.lastEventId) > 0)) {
    state.lastEventId = checkpointId;
  }

  // Persist the terminal marker only when the terminal event was actually
  // returned: a dropped event must re-derive on the next poll instead of
  // being permanently suppressed.
  if (terminalCandidate && fingerprint && events.includes(terminalCandidate)) {
    state.terminalFingerprint = fingerprint;
  }

  return { events, cursor: encodeState(state), hasMore, nextPollMs };
}

function clampPrMaxEvents(maxEvents: number | undefined): number {
  if (typeof maxEvents !== "number" || !Number.isFinite(maxEvents) || maxEvents <= 0) {
    return 50;
  }
  return Math.floor(maxEvents);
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
  const closedAt = asString(pull.closed_at) ?? asString(pull.merged_at) ?? new Date().toISOString();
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

function decodeCursorState(rawCursor: string | null | undefined): PrActivityCursorState | null {
  if (rawCursor === null || rawCursor === undefined || rawCursor === "") {
    return null;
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
  return record as unknown as PrActivityCursorState;
}

function encodeState(state: PrActivityCursorState): string {
  return Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
}

function isOlderThan(timestamp: string, maxAgeMs: number, now: Date): boolean {
  const eventMs = Date.parse(timestamp);
  const nowMs = now.getTime();
  return Number.isFinite(eventMs) && Number.isFinite(nowMs) && nowMs - eventMs > maxAgeMs;
}
