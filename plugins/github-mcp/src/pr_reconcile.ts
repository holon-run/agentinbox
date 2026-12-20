import { PluginEvent, PluginRpcError, invalidParams } from "./contract";
import { GithubApi, GithubApiError } from "./github_api";
import { normalizeRepoEventItem } from "./repo_events";
import { asNumber, asRecord, asString } from "./shared";

const SOURCES = [
  { resource: "issue-comments", type: "IssueCommentEvent", field: "comment", action: "created", time: "created_at" },
  { resource: "reviews", type: "PullRequestReviewEvent", field: "review", action: "submitted", time: "submitted_at" },
  { resource: "review-comments", type: "PullRequestReviewCommentEvent", field: "comment", action: "created", time: "created_at" },
] as const;
const PAGE_SIZE = 100;
// Never evict a delivered key while a scan or delayed feed event can still
// refer to it. An explicit overflow error is preferable to silent duplicates.
const MAX_DELIVERED = 8192;

interface PageState {
  page: number;
  after: number;
}

export interface ReconcileState {
  since: string;
  keys: string[];
  pages: Partial<Record<typeof SOURCES[number]["resource"], PageState | "done">>;
  nextScanAt?: number;
  checkedTerminal?: string;
}

const EPOCH_RECONCILE_SINCE = "1970-01-01T00:00:00.000Z";

export function newReconcileState(sinceIso: string | undefined): ReconcileState {
  // REST creation/submission times are second-resolution. Anchor reconciliation
  // strictly on upstream PR timestamps (never local wall clock) so equivalent
  // subscriptions produce identical cursors.
  const ms = sinceIso ? Date.parse(sinceIso) : Number.NaN;
  const since = Number.isFinite(ms)
    ? new Date(Math.floor(ms / 1000) * 1000).toISOString()
    : EPOCH_RECONCILE_SINCE;
  return { since, keys: [], pages: {} };
}

export function decodeReconcileState(value: unknown): ReconcileState {
  const record = asRecord(value);
  const since = asString(record.since);
  const keys: unknown = record.keys;
  if (!since || !Number.isFinite(Date.parse(since)) || !Array.isArray(keys)
      || keys.length > MAX_DELIVERED || !keys.every((key) => typeof key === "string" && /^[0-2]:\d+$/.test(key))) {
    throw invalidParams("Invalid GitHub PR reconciliation cursor", { field: "cursor", reason: "invalid_state" });
  }
  const pages: ReconcileState["pages"] = {};
  for (const { resource } of SOURCES) {
    const raw = asRecord(record.pages)[resource];
    if (raw === undefined) continue;
    if (raw === "done") {
      pages[resource] = raw;
      continue;
    }
    const { page, after } = asRecord(raw);
    if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 2
        || typeof after !== "number" || !Number.isSafeInteger(after) || after <= 0) {
      throw invalidParams("Invalid GitHub PR reconciliation page", { field: "cursor", reason: "invalid_state" });
    }
    pages[resource] = { page, after };
  }
  const nextScanAt = asNumber(record.nextScanAt);
  return { since, keys, pages, nextScanAt, checkedTerminal: asString(record.checkedTerminal) };
}

export function activityKey(item: PluginEvent): string | undefined {
  const index = SOURCES.findIndex(({ type, action }) => item.data.eventType === type && item.data.action === action);
  if (index < 0) return undefined;
  const id = asNumber(item.data[SOURCES[index].field === "review" ? "reviewId" : "commentId"]);
  return id && Number.isSafeInteger(id) && id > 0 ? `${index}:${id}` : undefined;
}

export function rememberActivity(keys: Set<string>, key: string): void {
  if (!keys.has(key) && keys.size >= MAX_DELIVERED) {
    throw new PluginRpcError(-32001, "GitHub PR activity cursor exceeded its reconciliation capacity", {
      reason: "activity_checkpoint_capacity", possibleGap: true, retryable: false,
    });
  }
  keys.add(key);
}

export async function reconcilePrActivity(
  api: GithubApi, owner: string, repo: string, repoRef: string, number: number,
  state: ReconcileState, keys: Set<string>, eventTypes: string[],
  add: (item: PluginEvent) => boolean, maxAgeMs: number | undefined, now: Date, repoId: unknown,
): Promise<boolean> {
  let hasMore = false;
  for (const source of SOURCES) {
    if (!eventTypes.includes(source.type)) continue;
    const { resource } = source;
    const saved = state.pages[resource];
    if (saved === "done") continue;
    let page = saved?.page ?? 1;
    const read = async (n: number) => {
      try {
        return await api.listPullActivity(owner, repo, number, resource, n, state.since);
      } catch (error) {
        if (!(error instanceof GithubApiError)) throw error;
        throw new PluginRpcError(-32001, `GitHub PR activity reconciliation failed for ${resource} (${error.status}): ${error.message}`, {
          reason: "activity_reconciliation_failed", resource, page: n, possibleGap: true,
          ...error.details, status: error.status,
        });
      }
    };
    if (page > 1) {
      // REST pagination is by offset. If a deletion or a changing listing
      // shifted the boundary, restart from page 1 without redelivery.
      const previous = await read(page - 1);
      if (asNumber(previous[PAGE_SIZE - 1]?.id) !== saved?.after) {
        delete state.pages[resource];
        page = 1;
      }
    }
    const rows = await read(page);
    let blocked = false;
    for (const raw of rows) {
      const row = asRecord(raw);
      // Draft reviews do not have a submission occurrence yet.
      if (resource === "reviews" && asString(row.state)?.toUpperCase() === "PENDING") continue;
      const id = asNumber(row.id);
      const timestamp = asString(row[source.time]) ?? "";
      const time = Date.parse(timestamp);
      if (!id || id <= 0 || !Number.isSafeInteger(id) || !Number.isFinite(time)) {
        throw new PluginRpcError(-32001, `GitHub PR activity reconciliation returned an incomplete ${resource} record`, {
          reason: "activity_reconciliation_incomplete", resource, page, possibleGap: true,
        });
      }
      if (time <= Date.parse(state.since) || (maxAgeMs !== undefined && now.getTime() - time > maxAgeMs)) continue;
      const item = normalizeRepoEventItem(repoRef, {
        id: String(id),
        repo: { id: repoId },
        type: source.type,
        created_at: timestamp,
        actor: row.user,
        payload: {
          action: source.action,
          ...(resource === "issue-comments" ? { issue: { number, pull_request: { url: `/pulls/${number}` } } } : { pull_request: { number } }),
          [source.field]: row,
        },
      }, { eventTypes, instance: api.businessInstance });
      const key = item && activityKey(item);
      if (!item || !key || keys.has(key)) continue;
      item.eventId = `github:${repoRef}:pr:${number}:${resource}:${id}`;
      item.data.synthetic = true;
      item.data.reason = "pr_activity_reconciliation";
      if (!add(item)) {
        blocked = true;
        break;
      }
      rememberActivity(keys, key);
    }
    if (blocked) {
      hasMore = true; // Re-read this page; emitted keys are already checkpointed.
    } else if (rows.length === PAGE_SIZE) {
      const after = asNumber(rows[PAGE_SIZE - 1]?.id);
      if (!after || !Number.isSafeInteger(after) || after <= 0) {
        throw new PluginRpcError(-32001, "GitHub PR activity reconciliation cannot checkpoint the page boundary", {
          reason: "activity_reconciliation_incomplete", resource, page, possibleGap: true,
        });
      }
      state.pages[resource] = { page: page + 1, after };
      hasMore = true;
    } else {
      state.pages[resource] = "done";
    }
  }
  if (!hasMore) state.pages = {};
  return hasMore;
}
