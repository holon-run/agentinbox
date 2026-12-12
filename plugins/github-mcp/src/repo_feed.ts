import { invalidParams } from "./contract";
import { GithubApi } from "./github_api";
import { asString } from "./shared";

const DEFAULT_REPO_EVENTS_PER_PAGE = 100;
export const MAX_REPO_FEED_PAGES = 3;
// Keep the full visible window plus one window's worth of recently absent IDs.
const MAX_SEEN_FEED_IDS = 2 * MAX_REPO_FEED_PAGES * DEFAULT_REPO_EVENTS_PER_PAGE;

export interface FeedEntry {
  id: string;
  raw: Record<string, unknown>;
}

export async function readRepoFeedWindow(
  api: GithubApi,
  owner: string,
  repo: string,
  perPage = DEFAULT_REPO_EVENTS_PER_PAGE,
): Promise<FeedEntry[]> {
  return (await readRepoFeedWindowInfo(api, owner, repo, perPage)).entries;
}

export async function readRepoFeedWindowInfo(
  api: GithubApi,
  owner: string,
  repo: string,
  perPage = DEFAULT_REPO_EVENTS_PER_PAGE,
): Promise<{ entries: FeedEntry[]; saturated: boolean }> {
  const entries = new Map<string, FeedEntry>();
  for (let page = 1; page <= MAX_REPO_FEED_PAGES; page += 1) {
    const feed = await api.listRepoEvents(owner, repo, { perPage, page });
    for (const raw of feed) {
      const id = asString(raw.id);
      if (id && !entries.has(id)) {
        entries.set(id, { id, raw });
      }
    }
    // A full page of known IDs does not imply that later pages are also known.
    if (feed.length < perPage) return { entries: [...entries.values()], saturated: false };
  }
  return { entries: [...entries.values()], saturated: true };
}

export function decodeSeenFeedIds(record: Record<string, unknown>): string[] {
  if (record.v === 1) {
    // V1 only tells us that this exact ID was checkpointed, not whether any
    // other ID in the visible window was delivered. Rescan without renaming
    // events so the host can deduplicate replays against its own ledger.
    const anchor = asString(record.lastEventId);
    return anchor ? [anchor] : [];
  }
  if (record.v === 2 && Array.isArray(record.seenEventIds)
      && record.seenEventIds.length <= MAX_SEEN_FEED_IDS
      && record.seenEventIds.every((id: unknown) => typeof id === "string" && id.length > 0)) {
    return record.seenEventIds;
  }
  throw invalidParams("Invalid GitHub feed cursor state", { field: "cursor", reason: "invalid_state" });
}

export function unseenFeedEntries(window: FeedEntry[], seen: ReadonlySet<string>): FeedEntry[] {
  return window.filter(({ id }) => !seen.has(id))
    .map((entry) => ({ entry, time: Date.parse(asString(entry.raw.created_at) ?? "") || 0 }))
    .sort((left, right) => left.time - right.time
      // Deterministic tie-break only: IDs never impose a checkpoint order.
      || (left.entry.id < right.entry.id ? -1 : left.entry.id > right.entry.id ? 1 : 0))
    .map(({ entry }) => entry);
}

export function checkpointFeedWindow(window: FeedEntry[], seen: Set<string>): string[] {
  // Refresh only handled IDs. Undelivered entries left behind by maxEvents
  // must still be eligible in the next poll.
  for (const { id } of window) {
    if (seen.delete(id)) {
      seen.add(id);
    }
  }
  return [...seen].slice(-MAX_SEEN_FEED_IDS);
}
